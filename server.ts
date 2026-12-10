/**
 * "Calendar" — SERVER-ONLY HALF (`server.ts`) of the standalone `plugin.calendar` runtime plugin.
 *
 * Bundled to `dist/server.mjs` at install time and imported ONLY by the host's runtime server loader, and only while the
 * plugin's persisted lifecycle row is `enabled`. It runs in the Sidecar process with the application's own privileges.
 *
 * Host contract (SDK 1.1 runtime server):
 *  - `ctx.db.query(text, params)` — parameterized SQL against THIS plugin's private schema, executed inside a transaction
 *    whose `search_path` is `plg_<slug>_<hash>`. Table names are therefore UNQUALIFIED (`calendar_events`). One statement
 *    per call; writes are denied while the plugin is disabled.
 *  - `ctx.actor` (`{ userId, securityLevel, displayName }`) established by the host session — never by request input.
 *  - `ctx.params` (`events/:id`), `ctx.query` (string map), `ctx.body` (parsed JSON, write methods only) and `ctx.host`
 *    (read-only host services, here `legacy.readCalendar()` for the one-time import).
 *  - An AI context provider is called as `read(actor, input, { db, store, host })`, after the migrations have run.
 *
 * PRIVACY RULE OF THIS PLUGIN: a calendar is personal. EVERY query and mutation below — list, create, update, delete,
 * legacy import and the AI context projection — is scoped to `ctx.actor.userId` in the SQL itself (or, for an insert, in
 * the values written). There is no route that accepts a user id from request input, so one account can never read or
 * modify another account's events.
 *
 * Bundler import rules are strict: only RELATIVE files and `zod` may be imported — no `node:*`, no npm packages, no
 * dynamic `import()`, no `require`. That is why the event id is produced from the global Web Crypto API instead of
 * `node:crypto`.
 *
 * Failures return fixed `{ error: '<code>' }` bodies only: never SQL text, driver messages or row dumps.
 */
import { z } from 'zod';

/* -------------------------------------------------------------------------- */
/* Host-provided context (documented shape, narrowed defensively)             */
/* -------------------------------------------------------------------------- */

type SqlDatabase = {
    query<Row extends Record<string, unknown> = Record<string, unknown>>(
        text: string,
        params?: readonly unknown[],
    ): Promise<Row[]>;
};

/** The host-established actor: `{ userId, securityLevel, displayName }`. */
type Actor = { userId?: string; id?: string; displayName?: string; securityLevel?: string } | null | undefined;

type StoreRecord<T> = { data: T };

type PluginStore = {
    get<T = unknown>(collection: string, key: string, options?: { personal?: boolean }): Promise<StoreRecord<T> | null>;
    set<T = unknown>(collection: string, key: string, data: T, options?: { personal?: boolean }): Promise<StoreRecord<T>>;
};

/** Read-only host services. `legacy.readCalendar()` is already filtered to the acting user by the host. */
type HostApi = {
    legacy?: {
        readCalendar?: () => Promise<unknown>;
    };
};

type RouteContext = {
    readonly pluginId?: string;
    readonly method?: string;
    readonly path?: string;
    readonly params?: Record<string, string | undefined>;
    readonly query?: Record<string, string | undefined>;
    readonly body?: unknown;
    readonly actor?: Actor;
    readonly db?: SqlDatabase;
    readonly store?: PluginStore;
    readonly host?: HostApi;
};

/** A handler may answer with plain JSON (200) or with `{ status, body }`. */
const ok = (body: unknown, status = 200) => ({ status, body });
const fail = (status: number, code: string) => ({ status, body: { error: code } });

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

/** `ctx` is typed `unknown` by the host, so every field is narrowed instead of assumed. */
const asContext = (value: unknown): RouteContext => (isRecord(value) ? (value as RouteContext) : {});

/** The acting user id, as the host established it. Never read from the request. */
const actorId = (actor: Actor): string | null => {
    const id = actor?.userId ?? actor?.id;
    return typeof id === 'string' && id.trim().length > 0 ? id.trim().slice(0, 128) : null;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/* -------------------------------------------------------------------------- */
/* Columns and shapes                                                         */
/* -------------------------------------------------------------------------- */

/** Instants are emitted as UTC ISO-8601 strings and dates as `YYYY-MM-DD`, independent of the session time zone. */
const COLUMNS = `id, title, notes, location, is_all_day,
    all_day_date,
    to_char(starts_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS starts_at,
    to_char(ends_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS ends_at,
    time_zone, reminder_offset_minutes,
    to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at,
    to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS updated_at`;

/** Columns needed to merge a partial update onto the stored row. */
const STORED = `id, title, notes, location, is_all_day,
    all_day_date,
    starts_at, ends_at, time_zone, reminder_offset_minutes`;

const MAX_TITLE = 200;
const MAX_NOTES = 10000;
const MAX_LOCATION = 300;
const MAX_TIME_ZONE = 64;
const MAX_REMINDER_MINUTES = 10080;
const LIST_LIMIT = 500;
const AI_LIMIT = 15;

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

const isDateOnly = (value: unknown): value is string => {
    if (typeof value !== 'string' || !DATE_ONLY.test(value)) return false;
    const parsed = new Date(`${value}T00:00:00.000Z`);
    // Round-trip rejects impossible dates (2026-02-30) instead of letting the driver roll them over.
    return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
};

/** A stored value may arrive as a `Date` (timestamptz) or a string, depending on the driver. */
const instant = (value: unknown): string | null => {
    if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
    if (typeof value === 'string') {
        const time = Date.parse(value);
        return Number.isFinite(time) ? new Date(time).toISOString() : null;
    }
    return null;
};

const dateOnly = (value: unknown): string | null => {
    if (isDateOnly(value)) return value;
    const asInstant = instant(value);
    return asInstant ? asInstant.slice(0, 10) : null;
};

const isoInstantSchema = z.string().trim().min(1).max(64).refine(value => Number.isFinite(Date.parse(value)), 'Invalid instant.');

const createEventSchema = z.object({
    title: z.string().trim().min(1).max(MAX_TITLE),
    notes: z.string().max(MAX_NOTES).optional(),
    location: z.string().max(MAX_LOCATION).optional(),
    isAllDay: z.boolean().optional(),
    allDayDate: z.string().trim().max(10).nullable().optional(),
    startsAt: isoInstantSchema.nullable().optional(),
    endsAt: isoInstantSchema.nullable().optional(),
    timeZone: z.string().trim().min(1).max(MAX_TIME_ZONE).optional(),
    reminderOffsetMinutes: z.number().int().min(0).max(MAX_REMINDER_MINUTES).nullable().optional(),
}).strict();

const updateEventSchema = createEventSchema.partial();

type WriteFields = {
    title: string;
    notes: string;
    location: string;
    isAllDay: boolean;
    allDayDate: string | null;
    startsAt: string | null;
    endsAt: string | null;
    timeZone: string;
    reminderOffsetMinutes: number | null;
};

type ParsedWrite = z.infer<typeof updateEventSchema>;

/**
 * Resolves a create/patch payload (merged onto the stored row for a patch) into a single legal event shape:
 * all-day events carry a date only, timed events carry two instants with `ends_at >= starts_at`.
 * Returns `null` when the merge cannot produce a legal shape.
 */
const buildWrite = (input: ParsedWrite, base?: WriteFields): WriteFields | null => {
    const title = (input.title ?? base?.title ?? '').trim().slice(0, MAX_TITLE);
    if (title.length === 0) return null;

    const notes = (input.notes ?? base?.notes ?? '').slice(0, MAX_NOTES);
    const location = (input.location ?? base?.location ?? '').slice(0, MAX_LOCATION);
    const timeZone = ((input.timeZone ?? base?.timeZone ?? 'UTC').trim() || 'UTC').slice(0, MAX_TIME_ZONE);
    const reminderOffsetMinutes = input.reminderOffsetMinutes === undefined
        ? base?.reminderOffsetMinutes ?? null
        : input.reminderOffsetMinutes;

    const isAllDay = input.isAllDay ?? base?.isAllDay ?? false;

    if (isAllDay) {
        const candidate = dateOnly(input.allDayDate)
            ?? (base?.isAllDay ? dateOnly(base.allDayDate) : null)
            ?? (typeof input.startsAt === 'string' ? dateOnly(input.startsAt) : null);
        if (!candidate) return null;
        return {
            title, notes, location, isAllDay: true, allDayDate: candidate,
            startsAt: null, endsAt: null, timeZone, reminderOffsetMinutes,
        };
    }

    const startsAt = instant(input.startsAt ?? (base && !base.isAllDay ? base.startsAt : null));
    const endsAt = instant(input.endsAt ?? (base && !base.isAllDay ? base.endsAt : null));
    if (!startsAt || !endsAt) return null;
    if (Date.parse(endsAt) < Date.parse(startsAt)) return null;

    return {
        title, notes, location, isAllDay: false, allDayDate: null,
        startsAt, endsAt, timeZone, reminderOffsetMinutes,
    };
};

/** Reads a stored row (already scoped to the acting user) back into the writable shape. */
const storedAsWrite = (row: Record<string, unknown>): WriteFields | null => {
    const title = typeof row.title === 'string' ? row.title.trim().slice(0, MAX_TITLE) : '';
    if (title.length === 0) return null;
    const reminder = typeof row.reminder_offset_minutes === 'number' ? row.reminder_offset_minutes : null;
    const timeZone = typeof row.time_zone === 'string' && row.time_zone.trim().length > 0
        ? row.time_zone.trim().slice(0, MAX_TIME_ZONE)
        : 'UTC';
    if (row.is_all_day === true) {
        const allDayDate = dateOnly(row.all_day_date);
        if (!allDayDate) return null;
        return {
            title,
            notes: typeof row.notes === 'string' ? row.notes.slice(0, MAX_NOTES) : '',
            location: typeof row.location === 'string' ? row.location.slice(0, MAX_LOCATION) : '',
            isAllDay: true, allDayDate, startsAt: null, endsAt: null, timeZone, reminderOffsetMinutes: reminder,
        };
    }
    const startsAt = instant(row.starts_at);
    const endsAt = instant(row.ends_at);
    if (!startsAt || !endsAt) return null;
    return {
        title,
        notes: typeof row.notes === 'string' ? row.notes.slice(0, MAX_NOTES) : '',
        location: typeof row.location === 'string' ? row.location.slice(0, MAX_LOCATION) : '',
        isAllDay: false, allDayDate: null, startsAt, endsAt, timeZone, reminderOffsetMinutes: reminder,
    };
};

/** `crypto.randomUUID()` from the global Web Crypto API (no `node:crypto` import is allowed here). */
const newEventId = (): string => {
    const source = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
    if (typeof source?.randomUUID === 'function') return source.randomUUID();
    // Fallback keeps the id shape valid even on an exotic runtime without Web Crypto.
    const hex = '0123456789abcdef';
    let out = '';
    for (let index = 0; index < 32; index += 1) {
        out += hex[Math.floor(Math.random() * 16)];
        if (index === 7 || index === 11 || index === 15 || index === 19) out += '-';
    }
    return out;
};

/* -------------------------------------------------------------------------- */
/* Routes (ids match `apiRoutes[].id` in sidecar.plugin.json, exactly)         */
/* -------------------------------------------------------------------------- */

/** GET events — the acting user's events, ascending, optionally narrowed by `?from=` / `?to=` ISO bounds. */
const listEvents = async (raw: unknown) => {
    const ctx = asContext(raw);
    const database = ctx.db;
    if (!database) return fail(503, 'unavailable');
    const userId = actorId(ctx.actor);
    if (!userId) return fail(401, 'unauthorized');

    const bound = (value: unknown): { ok: true; value: string | null } | { ok: false } => {
        if (value === undefined || value === null || value === '') return { ok: true, value: null };
        if (typeof value !== 'string' || value.length > 64) return { ok: false };
        const parsed = Date.parse(value);
        return Number.isFinite(parsed) ? { ok: true, value: new Date(parsed).toISOString() } : { ok: false };
    };

    const from = bound(ctx.query?.from);
    const to = bound(ctx.query?.to);
    if (from.ok === false || to.ok === false) return fail(400, 'invalid_request');

    const params: unknown[] = [userId];
    const filters: string[] = [];
    if (from.value) {
        params.push(from.value);
        filters.push(`COALESCE(starts_at, all_day_date::timestamptz) >= $${params.length}::timestamptz`);
    }
    if (to.value) {
        params.push(to.value);
        filters.push(`COALESCE(starts_at, all_day_date::timestamptz) <= $${params.length}::timestamptz`);
    }

    const where = filters.length > 0 ? ` AND ${filters.join(' AND ')}` : '';
    // `user_id = $1` is the privacy boundary: this statement can never return another account's rows.
    const sql = `SELECT ${COLUMNS} FROM calendar_events WHERE user_id = $1${where}
        ORDER BY COALESCE(starts_at, all_day_date::timestamptz) ASC, created_at ASC
        LIMIT ${LIST_LIMIT}`;

    try {
        const rows = await database.query(sql, params);
        return ok({ items: rows });
    } catch {
        return fail(503, 'unavailable');
    }
};

/** POST events — create one event for the acting user. `user_id` comes from the host actor only. */
const createEvent = async (raw: unknown) => {
    const ctx = asContext(raw);
    const database = ctx.db;
    if (!database) return fail(503, 'unavailable');
    const userId = actorId(ctx.actor);
    if (!userId) return fail(401, 'unauthorized');

    const parsed = createEventSchema.safeParse(ctx.body);
    if (!parsed.success) return fail(400, 'invalid_request');

    const write = buildWrite(parsed.data);
    if (!write) return fail(400, 'invalid_request');

    try {
        const rows = await database.query(
            `INSERT INTO calendar_events
                (id, user_id, title, notes, location, is_all_day, all_day_date, starts_at, ends_at, time_zone, reminder_offset_minutes)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
             RETURNING ${COLUMNS}`,
            [
                newEventId(), userId, write.title, write.notes, write.location, write.isAllDay,
                write.allDayDate, write.startsAt, write.endsAt, write.timeZone, write.reminderOffsetMinutes,
            ],
        );
        return ok({ item: rows[0] ?? null }, 201);
    } catch {
        return fail(503, 'unavailable');
    }
};

/** PATCH events/:id — merge the patch onto the caller's own row, re-validate the shape, then write it back. */
const updateEvent = async (raw: unknown) => {
    const ctx = asContext(raw);
    const database = ctx.db;
    if (!database) return fail(503, 'unavailable');
    const userId = actorId(ctx.actor);
    if (!userId) return fail(401, 'unauthorized');

    const id = ctx.params?.id;
    if (typeof id !== 'string' || !UUID.test(id)) return fail(400, 'invalid_request');

    const parsed = updateEventSchema.safeParse(ctx.body);
    if (!parsed.success) return fail(400, 'invalid_request');
    if (Object.keys(parsed.data).length === 0) return fail(400, 'invalid_request');

    try {
        // Both statements carry `user_id = $2`: a foreign id is indistinguishable from a missing one (404).
        const existing = await database.query(
            `SELECT ${STORED} FROM calendar_events WHERE id = $1 AND user_id = $2`,
            [id, userId],
        );
        const row = existing[0];
        if (!row) return fail(404, 'not_found');

        const base = storedAsWrite(row);
        if (!base) return fail(409, 'invalid_request');

        const write = buildWrite(parsed.data, base);
        if (!write) return fail(400, 'invalid_request');

        const rows = await database.query(
            `UPDATE calendar_events
                SET title = $3, notes = $4, location = $5, is_all_day = $6, all_day_date = $7,
                    starts_at = $8, ends_at = $9, time_zone = $10, reminder_offset_minutes = $11, updated_at = now()
              WHERE id = $1 AND user_id = $2
              RETURNING ${COLUMNS}`,
            [
                id, userId, write.title, write.notes, write.location, write.isAllDay,
                write.allDayDate, write.startsAt, write.endsAt, write.timeZone, write.reminderOffsetMinutes,
            ],
        );
        return rows[0] ? ok({ item: rows[0] }) : fail(404, 'not_found');
    } catch {
        return fail(503, 'unavailable');
    }
};

/** DELETE events/:id — remove one of the caller's own events. */
const deleteEvent = async (raw: unknown) => {
    const ctx = asContext(raw);
    const database = ctx.db;
    if (!database) return fail(503, 'unavailable');
    const userId = actorId(ctx.actor);
    if (!userId) return fail(401, 'unauthorized');

    const id = ctx.params?.id;
    if (typeof id !== 'string' || !UUID.test(id)) return fail(400, 'invalid_request');

    try {
        const rows = await database.query(
            'DELETE FROM calendar_events WHERE id = $1 AND user_id = $2 RETURNING id',
            [id, userId],
        );
        return rows[0] ? ok({ deleted: String(rows[0].id ?? id) }) : fail(404, 'not_found');
    } catch {
        return fail(503, 'unavailable');
    }
};

/* -------------------------------------------------------------------------- */
/* One-time import of the previous in-app calendar                             */
/* -------------------------------------------------------------------------- */

const MAX_IMPORT_ROWS = 2000;
const IMPORT_BATCH = 200;
const LEGACY_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type LegacyEventRow = WriteFields & { id: string };

/**
 * Normalises one host legacy event into this plugin's shape. Returns `null` for anything that cannot be represented
 * legally (missing title, no usable date, an event that belongs to somebody else).
 */
const toLegacyRow = (value: unknown, userId: string, reminders: ReadonlyMap<string, number>): LegacyEventRow | null => {
    if (!isRecord(value)) return null;

    // Defence in depth: the host already filters by the acting user, and anything foreign is skipped anyway.
    const owner = value.userId ?? value.user_id;
    if (typeof owner === 'string' && owner !== userId) return null;

    const id = typeof value.id === 'string' ? value.id.trim().toLowerCase() : '';
    if (!LEGACY_ID.test(id)) return null;

    const title = typeof value.title === 'string' ? value.title.trim().slice(0, MAX_TITLE) : '';
    if (title.length === 0) return null;

    const notes = typeof value.notes === 'string' ? value.notes.slice(0, MAX_NOTES) : '';
    const location = typeof value.location === 'string' ? value.location.slice(0, MAX_LOCATION) : '';
    const timeZone = typeof value.timeZone === 'string' && value.timeZone.trim().length > 0
        ? value.timeZone.trim().slice(0, MAX_TIME_ZONE)
        : 'UTC';
    const offset = reminders.get(id);
    const reminderOffsetMinutes = typeof offset === 'number' && Number.isFinite(offset) && offset >= 0 && offset <= MAX_REMINDER_MINUTES
        ? Math.trunc(offset)
        : null;

    if (value.isAllDay === true) {
        const allDayDate = dateOnly(value.allDayDate) ?? dateOnly(value.startsAt);
        if (!allDayDate) return null;
        return {
            id, title, notes, location, isAllDay: true, allDayDate,
            startsAt: null, endsAt: null, timeZone, reminderOffsetMinutes,
        };
    }

    const startsAt = instant(value.startsAt);
    const endsAt = instant(value.endsAt) ?? startsAt;
    if (!startsAt || !endsAt) return null;
    if (Date.parse(endsAt) < Date.parse(startsAt)) return null;

    return {
        id, title, notes, location, isAllDay: false, allDayDate: null,
        startsAt, endsAt, timeZone, reminderOffsetMinutes,
    };
};

/** One multi-row INSERT per batch; `ON CONFLICT (id) DO NOTHING` makes a repeated import idempotent. */
const insertLegacyBatch = async (database: SqlDatabase, userId: string, batch: readonly LegacyEventRow[]): Promise<number> => {
    const params: unknown[] = [];
    const tuples = batch.map((row, index) => {
        const start = index * 11;
        params.push(
            row.id, userId, row.title, row.notes, row.location, row.isAllDay,
            row.allDayDate, row.startsAt, row.endsAt, row.timeZone, row.reminderOffsetMinutes,
        );
        return `(${Array.from({ length: 11 }, (_, offset) => `$${start + offset + 1}`).join(', ')})`;
    });
    const rows = await database.query(
        `INSERT INTO calendar_events
            (id, user_id, title, notes, location, is_all_day, all_day_date, starts_at, ends_at, time_zone, reminder_offset_minutes)
         VALUES ${tuples.join(', ')}
         ON CONFLICT (id) DO NOTHING
         RETURNING id`,
        params,
    );
    return rows.length;
};

/** POST import-legacy — copies the caller's in-app calendar events into this plugin, once. */
const importLegacy = async (raw: unknown) => {
    const ctx = asContext(raw);
    const database = ctx.db;
    if (!database) return fail(503, 'unavailable');
    const userId = actorId(ctx.actor);
    if (!userId) return fail(401, 'unauthorized');

    const readCalendar = ctx.host?.legacy?.readCalendar;
    if (typeof readCalendar !== 'function') return fail(503, 'unavailable');

    let legacy: unknown;
    try {
        legacy = await readCalendar.call(ctx.host?.legacy);
    } catch {
        return fail(503, 'unavailable');
    }

    const container = isRecord(legacy) ? legacy : {};
    const source = Array.isArray(container.events) ? container.events.slice(0, MAX_IMPORT_ROWS) : [];
    const reminderRows = Array.isArray(container.reminders) ? container.reminders : [];

    // At most one reminder per legacy event; keep the closest-to-start offset if several exist.
    const reminders = new Map<string, number>();
    for (const entry of reminderRows) {
        if (!isRecord(entry)) continue;
        const eventId = typeof entry.eventId === 'string' ? entry.eventId.trim().toLowerCase()
            : typeof entry.event_id === 'string' ? entry.event_id.trim().toLowerCase() : '';
        const offset = typeof entry.offsetMinutes === 'number' ? entry.offsetMinutes
            : typeof entry.offset_minutes === 'number' ? entry.offset_minutes : null;
        if (!LEGACY_ID.test(eventId) || offset === null || !Number.isFinite(offset)) continue;
        const previous = reminders.get(eventId);
        if (previous === undefined || offset < previous) reminders.set(eventId, offset);
    }

    const rows: LegacyEventRow[] = [];
    const seen = new Set<string>();
    for (const entry of source) {
        const row = toLegacyRow(entry, userId, reminders);
        if (!row || seen.has(row.id)) continue;
        seen.add(row.id);
        rows.push(row);
    }

    if (rows.length === 0) return ok({ imported: 0 });

    try {
        let imported = 0;
        for (let index = 0; index < rows.length; index += IMPORT_BATCH) {
            imported += await insertLegacyBatch(database, userId, rows.slice(index, index + IMPORT_BATCH));
        }
        return ok({ imported });
    } catch {
        return fail(503, 'unavailable');
    }
};

/* -------------------------------------------------------------------------- */
/* AI context provider                                                        */
/* -------------------------------------------------------------------------- */

/** A bounded projection: at most 15 upcoming events of the acting user, no notes, no location. */
const calendarContextColumns = `id, title, is_all_day,
    all_day_date,
    to_char(starts_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS starts_at,
    to_char(ends_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS ends_at,
    reminder_offset_minutes`;

const calendarContextProvider = {
    id: 'calendar-context',
    label: 'Calendar',
    scope: 'custom' as const,
    description: 'The signed-in user\'s next upcoming calendar events, stored by the Calendar plugin.',
    /** Validated by the host BEFORE `read` runs; this provider takes no input. */
    inputSchema: z.object({}).strict(),
    /**
     * Authorisation is decided from the host-established actor, never from input. Any failure degrades to a fixed
     * reason instead of leaking driver text.
     */
    async read(actor: Actor, _input: unknown, ctx?: RouteContext) {
        const userId = actorId(actor);
        if (!userId) return { data: { available: false, reason: 'unauthenticated' } };
        const database = ctx?.db;
        if (!database) return { data: { available: false, reason: 'unavailable' } };
        try {
            const rows = await database.query(
                `SELECT ${calendarContextColumns} FROM calendar_events
                  WHERE user_id = $1
                    AND ((is_all_day = TRUE AND all_day_date >= to_char(CURRENT_DATE, 'YYYY-MM-DD'))
                      OR (is_all_day = FALSE AND starts_at >= now()))
                  ORDER BY COALESCE(starts_at, all_day_date::timestamptz) ASC
                  LIMIT ${AI_LIMIT}`,
                [userId],
            );
            return {
                data: {
                    available: true,
                    upcomingCount: rows.length,
                    upcoming: rows.map(row => ({
                        id: String(row.id ?? ''),
                        title: String(row.title ?? '').slice(0, MAX_TITLE),
                        isAllDay: row.is_all_day === true,
                        date: row.is_all_day === true ? row.all_day_date ?? null : row.starts_at ?? null,
                        startsAt: row.starts_at ?? null,
                        endsAt: row.ends_at ?? null,
                    })),
                },
                sources: [{ type: 'plugin', label: 'Calendar', ref: 'plugin.calendar' }],
            };
        } catch {
            return { data: { available: false, reason: 'unavailable' } };
        }
    },
};

/** SDK 1.1 server entry: route ids MUST match `apiRoutes[].id`; method, path and permission come from the manifest. */
export const routes = [
    { id: 'list-events', handler: listEvents },
    { id: 'create-event', handler: createEvent },
    { id: 'update-event', handler: updateEvent },
    { id: 'delete-event', handler: deleteEvent },
    { id: 'import-legacy', handler: importLegacy },
];

export const aiContextProviders = [calendarContextProvider];

export default { routes, aiContextProviders };
