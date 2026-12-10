/**
 * "Calendar" — CLIENT HALF (`index.tsx`) of the standalone `plugin.calendar` runtime plugin.
 *
 * Bundled to `dist/client.mjs` at install time and imported in the browser from this app's own
 * `/api/plugins/plugin.calendar/assets/client.mjs`. The installer rewrites `react` and `react/jsx-runtime` to shims so the
 * components share the host's single React instance — and the bundle may import ONLY `react` and its own relative files:
 * no app modules, no `node:*`, no npm packages. Icons are therefore inline SVG, and all metadata lives in
 * `sidecar.plugin.json`.
 *
 * Two contributions:
 *  - `pages`: the full-screen calendar at `/p/plugin.calendar` (`{ subpath, apiBase }`), with a month/list toggle, a
 *    create/edit/delete form and a one-time legacy import;
 *  - `dashboardWidgets`: a compact "next five events" card on the dashboard.
 *
 * Every data call is same-origin `fetch` against `/api/p/plugin.calendar/...`, i.e. this plugin's own `server.ts` behind
 * the host's permission gate. The server scopes each query to the signed-in user, so the page never sends a user id.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';

/* -------------------------------------------------------------------------- */
/* Shapes                                                                     */
/* -------------------------------------------------------------------------- */

type CalendarEvent = {
    id: string;
    title: string;
    notes: string;
    location: string;
    is_all_day: boolean;
    all_day_date: string | null;
    starts_at: string | null;
    ends_at: string | null;
    time_zone: string;
    reminder_offset_minutes: number | null;
    created_at: string;
    updated_at: string;
};

type PageProps = { subpath?: string; apiBase?: string };
type WidgetProps = { accountDisplayName?: string };

const DEFAULT_API_BASE = '/api/p/plugin.calendar';
const PLUGIN_PAGE_HREF = '/p/plugin.calendar';
const MAX_TITLE = 200;

const REMINDER_OPTIONS: readonly { value: string; label: string }[] = [
    { value: '', label: 'No reminder' },
    { value: '0', label: 'At start time' },
    { value: '5', label: '5 minutes before' },
    { value: '15', label: '15 minutes before' },
    { value: '30', label: '30 minutes before' },
    { value: '60', label: '1 hour before' },
    { value: '1440', label: '1 day before' },
];

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

/** Defensive read of the plugin's own API: an unexpected shape yields an empty list, never a crash. */
const parseEvent = (value: unknown): CalendarEvent | null => {
    if (!isRecord(value) || typeof value.id !== 'string' || typeof value.title !== 'string') return null;
    const text = (key: string): string => (typeof value[key] === 'string' ? (value[key] as string) : '');
    const instantOf = (key: string): string | null => (typeof value[key] === 'string' ? (value[key] as string) : null);
    return {
        id: value.id,
        title: value.title,
        notes: text('notes'),
        location: text('location'),
        is_all_day: value.is_all_day === true,
        all_day_date: typeof value.all_day_date === 'string' ? value.all_day_date : null,
        starts_at: instantOf('starts_at'),
        ends_at: instantOf('ends_at'),
        time_zone: typeof value.time_zone === 'string' && value.time_zone ? value.time_zone : 'UTC',
        reminder_offset_minutes: typeof value.reminder_offset_minutes === 'number' ? value.reminder_offset_minutes : null,
        created_at: text('created_at'),
        updated_at: text('updated_at'),
    };
};

const parseItems = (body: unknown): { items: CalendarEvent[]; error: string | null } => {
    if (!isRecord(body)) return { items: [], error: 'unavailable' };
    const error = typeof body.error === 'string' ? body.error : null;
    const items = Array.isArray(body.items)
        ? body.items.map(parseEvent).filter((item): item is CalendarEvent => item !== null)
        : [];
    return { items, error };
};

/** Same-origin JSON call; the session cookie is what authorises the request. */
const call = async (url: string, init?: RequestInit): Promise<unknown> => {
    const response = await fetch(url, {
        ...init,
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { accept: 'application/json', ...(init?.body ? { 'content-type': 'application/json' } : {}), ...init?.headers },
    });
    return response.json().catch(() => null) as Promise<unknown>;
};

const ERROR_COPY: Readonly<Record<string, string>> = Object.freeze({
    unavailable: 'The calendar database is unavailable right now.',
    invalid_request: 'That request was rejected. Check the title and the date range.',
    not_found: 'That event no longer exists. Refresh the calendar.',
    forbidden: 'You do not have permission to change calendar events.',
    unauthorized: 'Your session ended. Sign in again to continue.',
});

const errorCopy = (code: string | null): string | null => (code ? ERROR_COPY[code] ?? 'The request failed. Try again.' : null);

/* -------------------------------------------------------------------------- */
/* Date helpers (no date library: the bundle may only import react)            */
/* -------------------------------------------------------------------------- */

const pad2 = (value: number): string => String(value).padStart(2, '0');

const dateKey = (date: Date): string =>
    `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;

const dateKeyOf = (value: string | null): string | null => {
    if (!value) return null;
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : dateKey(parsed);
};

const parseDateKey = (value: string): Date => {
    const [year, month, day] = value.split('-').map(part => Number(part));
    return new Date(year, (month || 1) - 1, day || 1);
};

/** `datetime-local` input value from a stored UTC instant, in the viewer's local time. */
const toLocalInput = (iso: string | null): string => {
    if (!iso) return '';
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return '';
    return `${dateKey(date)}T${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
};

/** A `datetime-local` value back to a UTC instant, or `null` when it is not a valid local date-time. */
const fromLocalInput = (value: string): string | null => {
    if (!value) return null;
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
};

const startOfToday = (): Date => {
    const now = new Date();
    return new Date(now.getFullYear(), now.getMonth(), now.getDate());
};

/** Milliseconds used to sort an event: all-day events sort at their local midnight. */
const eventSortValue = (event: CalendarEvent): number => {
    if (event.is_all_day) {
        const date = event.all_day_date ? parseDateKey(event.all_day_date) : null;
        return date ? date.getTime() : Number.POSITIVE_INFINITY;
    }
    const parsed = Date.parse(event.starts_at ?? event.ends_at ?? '');
    return Number.isFinite(parsed) ? parsed : Number.POSITIVE_INFINITY;
};

const eventDayKey = (event: CalendarEvent): string | null => {
    if (event.is_all_day) return event.all_day_date;
    return dateKeyOf(event.starts_at) ?? dateKeyOf(event.ends_at);
};

const isUpcoming = (event: CalendarEvent): boolean => {
    if (event.is_all_day) {
        if (!event.all_day_date) return false;
        return parseDateKey(event.all_day_date).getTime() >= startOfToday().getTime();
    }
    const end = Date.parse(event.ends_at ?? event.starts_at ?? '');
    return Number.isFinite(end) ? end >= Date.now() : false;
};

const formatDayLabel = (key: string): string =>
    parseDateKey(key).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });

const formatTime = (iso: string | null): string => {
    if (!iso) return '';
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return '';
    return date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
};

const eventTimeLabel = (event: CalendarEvent): string =>
    event.is_all_day ? 'All day' : `${formatTime(event.starts_at)} – ${formatTime(event.ends_at)}`;

const localTimeZone = (): string => {
    try {
        return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    } catch {
        return 'UTC';
    }
};

/* -------------------------------------------------------------------------- */
/* Inline icons (no icon package is importable in a runtime bundle)            */
/* -------------------------------------------------------------------------- */

const iconProps = {
    width: 16,
    height: 16,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.8,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
    'aria-hidden': true,
};

const ChevronLeftIcon = () => (
    <svg {...iconProps}><path d="m15 18-6-6 6-6" /></svg>
);
const ChevronRightIcon = () => (
    <svg {...iconProps}><path d="m9 18 6-6-6-6" /></svg>
);
const PlusIcon = () => (
    <svg {...iconProps}><path d="M12 5v14M5 12h14" /></svg>
);
const CalendarIcon = () => (
    <svg {...iconProps}>
        <rect x="3" y="5" width="18" height="16" rx="2" />
        <path d="M8 3v4M16 3v4M3 11h18" />
    </svg>
);
const ClockIcon = () => (
    <svg {...iconProps}><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></svg>
);
const MapPinIcon = () => (
    <svg {...iconProps}><path d="M12 21s7-5.1 7-11a7 7 0 1 0-14 0c0 5.9 7 11 7 11Z" /><circle cx="12" cy="10" r="2.5" /></svg>
);
const TrashIcon = () => (
    <svg {...iconProps}><path d="M4 7h16M9 7V5h6v2M6 7l1 13h10l1-13M10 11v6M14 11v6" /></svg>
);
const CloseIcon = () => (
    <svg {...iconProps}><path d="M6 6l12 12M18 6L6 18" /></svg>
);
const ImportIcon = () => (
    <svg {...iconProps}><path d="M12 3v12" /><path d="m7 10 5 5 5-5" /><path d="M5 21h14" /></svg>
);
const PencilIcon = () => (
    <svg {...iconProps}><path d="M12 20h9" /><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" /></svg>
);

/* -------------------------------------------------------------------------- */
/* Event form                                                                 */
/* -------------------------------------------------------------------------- */

type FormState = {
    mode: 'create' | 'edit';
    id: string | null;
    title: string;
    notes: string;
    location: string;
    isAllDay: boolean;
    allDayDate: string;
    start: string;
    end: string;
    timeZone: string;
    reminder: string;
};

const emptyForm = (dayKey: string): FormState => ({
    mode: 'create',
    id: null,
    title: '',
    notes: '',
    location: '',
    isAllDay: false,
    allDayDate: dayKey,
    start: `${dayKey}T09:00`,
    end: `${dayKey}T10:00`,
    timeZone: localTimeZone(),
    reminder: '15',
});

const formForEvent = (event: CalendarEvent): FormState => {
    const fallbackDay = eventDayKey(event) ?? dateKey(new Date());
    return {
        mode: 'edit',
        id: event.id,
        title: event.title,
        notes: event.notes,
        location: event.location,
        isAllDay: event.is_all_day,
        allDayDate: event.all_day_date ?? fallbackDay,
        start: toLocalInput(event.starts_at) || `${fallbackDay}T09:00`,
        end: toLocalInput(event.ends_at) || `${fallbackDay}T10:00`,
        timeZone: event.time_zone || localTimeZone(),
        reminder: event.reminder_offset_minutes === null ? '' : String(event.reminder_offset_minutes),
    };
};

type EventFormProps = {
    form: FormState;
    busy: boolean;
    error: string | null;
    onChange: (patch: Partial<FormState>) => void;
    onSave: () => void;
    onCancel: () => void;
    onDelete: () => void;
};

const EventForm = ({ form, busy, error, onChange, onSave, onCancel, onDelete }: EventFormProps) => {
    const fieldClass = 'app-control h-9 w-full px-3 text-sm';
    const labelClass = 'flex flex-col gap-1 text-[11px] font-medium uppercase tracking-wide text-zinc-500';
    const canSave = form.title.trim().length > 0 && !busy;

    return (
        <form
            className="app-panel flex flex-col gap-3 p-4"
            data-calendar-form={form.mode}
            onSubmit={event => {
                event.preventDefault();
                if (canSave) onSave();
            }}
        >
            <div className="flex items-start justify-between gap-2">
                <div>
                    <p className="app-eyebrow">{form.mode === 'edit' ? 'Edit event' : 'New event'}</p>
                    <h3 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
                        {form.mode === 'edit' ? form.title || 'Untitled event' : 'Add to your calendar'}
                    </h3>
                </div>
                <button
                    type="button"
                    onClick={onCancel}
                    aria-label="Close event form"
                    className="app-secondary-button text-xs"
                    style={{ minHeight: '2rem', padding: '0.25rem 0.5rem' }}
                    data-calendar-form-close
                >
                    <CloseIcon />
                </button>
            </div>

            <label className={labelClass}>
                Title
                <input
                    value={form.title}
                    onChange={event => onChange({ title: event.target.value })}
                    maxLength={MAX_TITLE}
                    required
                    autoFocus
                    placeholder="Event title"
                    className={fieldClass}
                    data-calendar-form-title
                />
            </label>

            <div className="flex items-center gap-1.5" role="group" aria-label="Event type">
                {[
                    { value: false, label: 'Timed' },
                    { value: true, label: 'All day' },
                ].map(option => (
                    <button
                        key={option.label}
                        type="button"
                        onClick={() => onChange({ isAllDay: option.value })}
                        aria-pressed={form.isAllDay === option.value}
                        className={`rounded-full border px-2.5 py-1 text-[11px] font-medium transition ${
                            form.isAllDay === option.value
                                ? 'border-blue-500/40 bg-blue-500/10 text-blue-700 dark:text-blue-300'
                                : 'border-zinc-200 text-zinc-600 hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-400 dark:hover:bg-zinc-800'
                        }`}
                    >
                        {option.label}
                    </button>
                ))}
            </div>

            {form.isAllDay ? (
                <label className={labelClass}>
                    Date
                    <input
                        type="date"
                        value={form.allDayDate}
                        onChange={event => onChange({ allDayDate: event.target.value })}
                        required
                        className={fieldClass}
                        data-calendar-form-date
                    />
                </label>
            ) : (
                <div className="grid gap-2 sm:grid-cols-2">
                    <label className={labelClass}>
                        Starts
                        <input
                            type="datetime-local"
                            value={form.start}
                            onChange={event => onChange({ start: event.target.value })}
                            required
                            className={fieldClass}
                            data-calendar-form-start
                        />
                    </label>
                    <label className={labelClass}>
                        Ends
                        <input
                            type="datetime-local"
                            value={form.end}
                            onChange={event => onChange({ end: event.target.value })}
                            required
                            className={fieldClass}
                            data-calendar-form-end
                        />
                    </label>
                </div>
            )}

            <label className={labelClass}>
                Location
                <input
                    value={form.location}
                    onChange={event => onChange({ location: event.target.value })}
                    maxLength={300}
                    placeholder="Optional location"
                    className={fieldClass}
                    data-calendar-form-location
                />
            </label>

            <label className={labelClass}>
                Reminder
                <select
                    value={form.reminder}
                    onChange={event => onChange({ reminder: event.target.value })}
                    className={`${fieldClass} h-9`}
                    data-calendar-form-reminder
                >
                    {REMINDER_OPTIONS.map(option => (
                        <option key={option.value || 'none'} value={option.value}>{option.label}</option>
                    ))}
                </select>
            </label>

            <label className={labelClass}>
                Notes
                <textarea
                    value={form.notes}
                    onChange={event => onChange({ notes: event.target.value })}
                    maxLength={10000}
                    rows={3}
                    placeholder="Optional notes"
                    className="app-control w-full px-3 py-2 text-sm"
                    data-calendar-form-notes
                />
            </label>

            {error && (
                <p role="alert" className="rounded-lg border border-red-500/30 bg-red-500/10 px-2.5 py-2 text-xs leading-5 text-red-700 dark:text-red-300" data-calendar-form-error>
                    {error}
                </p>
            )}

            <div className="flex flex-wrap items-center gap-2">
                <button type="submit" disabled={!canSave} className="app-primary-button text-xs" data-calendar-form-save>
                    {busy ? 'Saving…' : form.mode === 'edit' ? 'Save changes' : 'Create event'}
                </button>
                <button type="button" onClick={onCancel} className="app-secondary-button text-xs" data-calendar-form-cancel>
                    Cancel
                </button>
                {form.mode === 'edit' && (
                    <button
                        type="button"
                        onClick={onDelete}
                        disabled={busy}
                        className="app-danger-button ml-auto text-xs"
                        data-calendar-form-delete
                    >
                        <TrashIcon /> Delete
                    </button>
                )}
            </div>
        </form>
    );
};

/* -------------------------------------------------------------------------- */
/* pages — full-screen calendar                                               */
/* -------------------------------------------------------------------------- */

export const CalendarPage = ({ subpath, apiBase = DEFAULT_API_BASE }: PageProps) => {
    const base = typeof apiBase === 'string' && apiBase.startsWith('/api/p/') ? apiBase : DEFAULT_API_BASE;

    const [view, setView] = useState<'month' | 'list'>('month');
    const [cursor, setCursor] = useState<Date>(() => {
        const now = new Date();
        return new Date(now.getFullYear(), now.getMonth(), 1);
    });
    const [events, setEvents] = useState<CalendarEvent[]>([]);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const [notice, setNotice] = useState<string | null>(null);
    const [form, setForm] = useState<FormState | null>(null);
    const [pending, setPending] = useState<'save' | 'delete' | 'import' | null>(null);
    const [formError, setFormError] = useState<string | null>(null);

    /** Loads the viewed month (plus a leading month for the grid's spill-over days) and every later event. */
    const load = useCallback(async () => {
        setLoading(true);
        setError(null);
        try {
            const windowStart = new Date(cursor.getFullYear(), cursor.getMonth() - 1, 1);
            const query = `?from=${encodeURIComponent(windowStart.toISOString())}`;
            const parsed = parseItems(await call(`${base}/events${query}`));
            setEvents(parsed.items);
            const copy = errorCopy(parsed.error);
            if (copy) setError(copy);
        } catch {
            setError(ERROR_COPY.unavailable);
        } finally {
            setLoading(false);
        }
    }, [base, cursor]);

    useEffect(() => {
        void load();
    }, [load]);

    const upcoming = useMemo(
        () => events.filter(isUpcoming).sort((left, right) => eventSortValue(left) - eventSortValue(right)),
        [events],
    );

    const groupedByDay = useMemo(() => {
        const grouped = new Map<string, CalendarEvent[]>();
        for (const event of [...events].sort((left, right) => eventSortValue(left) - eventSortValue(right))) {
            const key = eventDayKey(event);
            if (!key) continue;
            const list = grouped.get(key);
            if (list) list.push(event);
            else grouped.set(key, [event]);
        }
        return grouped;
    }, [events]);

    const monthCells = useMemo(() => {
        const first = new Date(cursor.getFullYear(), cursor.getMonth(), 1);
        const leading = first.getDay();
        return Array.from({ length: 42 }, (_, index) => new Date(cursor.getFullYear(), cursor.getMonth(), 1 - leading + index));
    }, [cursor]);

    const monthLabel = cursor.toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
    const todayKey = dateKey(new Date());

    const openCreate = (dayKey: string) => {
        setFormError(null);
        setNotice(null);
        setForm(emptyForm(dayKey));
    };

    const openEdit = (event: CalendarEvent) => {
        setFormError(null);
        setNotice(null);
        setForm(formForEvent(event));
    };

    const changeForm = (patch: Partial<FormState>) => {
        setForm(current => (current ? { ...current, ...patch } : current));
        setFormError(null);
    };

    const save = async () => {
        if (!form) return;
        const title = form.title.trim();
        if (title.length === 0) {
            setFormError('A title is required.');
            return;
        }

        const payload: Record<string, unknown> = {
            title,
            notes: form.notes,
            location: form.location,
            isAllDay: form.isAllDay,
            timeZone: form.timeZone || localTimeZone(),
            reminderOffsetMinutes: form.reminder === '' ? null : Number(form.reminder),
        };

        if (form.isAllDay) {
            if (!form.allDayDate) {
                setFormError('Pick a date for an all-day event.');
                return;
            }
            payload.allDayDate = form.allDayDate;
        } else {
            const startsAt = fromLocalInput(form.start);
            const endsAt = fromLocalInput(form.end);
            if (!startsAt || !endsAt) {
                setFormError('Pick a valid start and end date-time.');
                return;
            }
            if (Date.parse(endsAt) < Date.parse(startsAt)) {
                setFormError('The event must end after it starts.');
                return;
            }
            payload.startsAt = startsAt;
            payload.endsAt = endsAt;
        }

        setPending('save');
        setFormError(null);
        try {
            const url = form.mode === 'edit' && form.id
                ? `${base}/events/${encodeURIComponent(form.id)}`
                : `${base}/events`;
            const body = await call(url, {
                method: form.mode === 'edit' ? 'PATCH' : 'POST',
                body: JSON.stringify(payload),
            });
            const record = isRecord(body) ? body : {};
            if (typeof record.error === 'string') {
                setFormError(errorCopy(record.error));
                return;
            }
            setForm(null);
            setNotice(form.mode === 'edit' ? 'Event updated.' : 'Event created.');
            await load();
        } catch {
            setFormError(ERROR_COPY.unavailable);
        } finally {
            setPending(null);
        }
    };

    const remove = async () => {
        if (!form || !form.id) return;
        setPending('delete');
        setFormError(null);
        try {
            const body = await call(`${base}/events/${encodeURIComponent(form.id)}`, { method: 'DELETE' });
            const record = isRecord(body) ? body : {};
            if (typeof record.error === 'string') {
                setFormError(errorCopy(record.error));
                return;
            }
            setForm(null);
            setNotice('Event deleted.');
            await load();
        } catch {
            setFormError(ERROR_COPY.unavailable);
        } finally {
            setPending(null);
        }
    };

    const importLegacy = async () => {
        setPending('import');
        setError(null);
        setNotice(null);
        try {
            const body = await call(`${base}/import-legacy`, { method: 'POST', body: JSON.stringify({}) });
            const record = isRecord(body) ? body : {};
            if (typeof record.error === 'string') {
                setError(errorCopy(record.error));
                return;
            }
            const imported = typeof record.imported === 'number' ? record.imported : 0;
            setNotice(imported === 0 ? 'Nothing new to import.' : `Imported ${imported} event${imported === 1 ? '' : 's'}.`);
            await load();
        } catch {
            setError(ERROR_COPY.unavailable);
        } finally {
            setPending(null);
        }
    };

    const shiftMonth = (offset: number) => {
        setCursor(current => new Date(current.getFullYear(), current.getMonth() + offset, 1));
    };

    return (
        <section
            className="app-panel flex flex-col gap-4 p-4 sm:p-5"
            data-plugin-extension="calendar-home"
            data-calendar-subpath={typeof subpath === 'string' ? subpath : ''}
        >
            <header className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
                <div className="flex flex-col gap-1">
                    <p className="app-eyebrow">Calendar</p>
                    <h2 className="app-title">Your calendar</h2>
                    <p className="app-subtitle">
                        Personal events and reminders, stored in this plugin’s own database schema. Only you can see them.
                    </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                    <button
                        type="button"
                        onClick={() => { void importLegacy(); }}
                        disabled={pending !== null}
                        className="app-secondary-button text-xs"
                        data-calendar-import
                    >
                        <ImportIcon /> {pending === 'import' ? 'Importing…' : 'Import legacy data'}
                    </button>
                    <button
                        type="button"
                        onClick={() => openCreate(todayKey)}
                        className="app-primary-button text-xs"
                        data-calendar-new
                    >
                        <PlusIcon /> New event
                    </button>
                </div>
            </header>

            {error && (
                <p role="alert" data-calendar-error className="rounded-lg border border-red-500/30 bg-red-500/10 px-2.5 py-2 text-xs leading-5 text-red-700 dark:text-red-300">
                    {error}
                </p>
            )}
            {notice && !error && (
                <p role="status" data-calendar-notice className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-2 text-xs leading-5 text-emerald-700 dark:text-emerald-300">
                    {notice}
                </p>
            )}

            <div className="flex flex-wrap gap-4">
                <div className="flex min-w-0 flex-col gap-3" style={{ flex: '1 1 22rem' }}>
                    <div className="flex flex-wrap items-center gap-2">
                        <div className="flex items-center gap-1">
                            <button
                                type="button"
                                onClick={() => shiftMonth(-1)}
                                aria-label="Previous month"
                                className="app-secondary-button text-xs"
                                style={{ minHeight: '2rem', padding: '0.25rem 0.5rem' }}
                                data-calendar-prev-month
                            >
                                <ChevronLeftIcon />
                            </button>
                            <button
                                type="button"
                                onClick={() => shiftMonth(1)}
                                aria-label="Next month"
                                className="app-secondary-button text-xs"
                                style={{ minHeight: '2rem', padding: '0.25rem 0.5rem' }}
                                data-calendar-next-month
                            >
                                <ChevronRightIcon />
                            </button>
                            <button
                                type="button"
                                onClick={() => setCursor(new Date(new Date().getFullYear(), new Date().getMonth(), 1))}
                                className="app-secondary-button text-[11px]"
                                style={{ minHeight: '2rem', padding: '0.25rem 0.5rem' }}
                                data-calendar-today
                            >
                                Today
                            </button>
                        </div>
                        <p className="text-sm font-semibold text-zinc-900 dark:text-zinc-100" data-calendar-month-label>
                            {monthLabel}
                        </p>
                        <div className="ml-auto flex items-center gap-1" role="group" aria-label="Calendar view">
                            {(['month', 'list'] as const).map(option => (
                                <button
                                    key={option}
                                    type="button"
                                    onClick={() => setView(option)}
                                    aria-pressed={view === option}
                                    className={`rounded-full border px-2.5 py-1 text-[11px] font-medium capitalize transition ${
                                        view === option
                                            ? 'border-blue-500/40 bg-blue-500/10 text-blue-700 dark:text-blue-300'
                                            : 'border-zinc-200 text-zinc-600 hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-400 dark:hover:bg-zinc-800'
                                    }`}
                                    data-calendar-view={option}
                                >
                                    {option}
                                </button>
                            ))}
                        </div>
                    </div>

                    {loading ? (
                        <p className="text-xs leading-5 text-zinc-500" data-calendar-loading>Loading events…</p>
                    ) : view === 'month' ? (
                        <div className="overflow-hidden rounded-xl border border-zinc-200 dark:border-zinc-800" data-calendar-month>
                            <div className="grid" style={{ gridTemplateColumns: 'repeat(7, minmax(0, 1fr))' }}>
                                {WEEKDAYS.map(day => (
                                    <div
                                        key={day}
                                        className="border-b border-zinc-200 bg-zinc-50 px-2 py-1.5 text-center text-[10px] font-semibold uppercase tracking-wide text-zinc-500 dark:border-zinc-800 dark:bg-zinc-900"
                                    >
                                        {day}
                                    </div>
                                ))}
                                {monthCells.map(cell => {
                                    const key = dateKey(cell);
                                    const inMonth = cell.getMonth() === cursor.getMonth();
                                    const dayEvents = groupedByDay.get(key) ?? [];
                                    const isToday = key === todayKey;
                                    return (
                                        <div
                                            key={key}
                                            onClick={() => openCreate(key)}
                                            className="flex cursor-pointer flex-col gap-1 border-b border-r border-zinc-200 p-1.5 align-top transition hover:bg-zinc-50 dark:border-zinc-800 dark:hover:bg-zinc-900"
                                            style={{
                                                minHeight: '5.5rem',
                                                opacity: inMonth ? 1 : 0.45,
                                                ...(isToday ? { boxShadow: 'inset 0 0 0 1.5px rgba(59,130,246,0.55)' } : null),
                                            }}
                                            data-calendar-day={key}
                                        >
                                            <span className="flex items-center justify-between text-[11px] font-medium text-zinc-500">
                                                <span className={isToday ? 'text-blue-600 dark:text-blue-400' : ''}>{cell.getDate()}</span>
                                                <button
                                                    type="button"
                                                    onClick={clickEvent => {
                                                        clickEvent.stopPropagation();
                                                        openCreate(key);
                                                    }}
                                                    aria-label={`Add an event on ${formatDayLabel(key)}`}
                                                    className="rounded p-0.5 text-zinc-400 transition hover:text-blue-600 dark:hover:text-blue-300"
                                                    data-calendar-day-add={key}
                                                >
                                                    <PlusIcon />
                                                </button>
                                            </span>
                                            {dayEvents.slice(0, 3).map(event => (
                                                <button
                                                    key={event.id}
                                                    type="button"
                                                    onClick={clickEvent => {
                                                        clickEvent.stopPropagation();
                                                        openEdit(event);
                                                    }}
                                                    className="truncate rounded border border-blue-500/30 bg-blue-500/10 px-1.5 py-0.5 text-left text-[10px] font-medium text-blue-800 dark:text-blue-200"
                                                    title={event.title}
                                                    data-calendar-chip={event.id}
                                                >
                                                    {event.is_all_day ? '' : `${formatTime(event.starts_at)} `}
                                                    {event.title}
                                                </button>
                                            ))}
                                            {dayEvents.length > 3 && (
                                                <span className="text-[10px] text-zinc-500">+{dayEvents.length - 3} more</span>
                                            )}
                                        </div>
                                    );
                                })}
                            </div>
                        </div>
                    ) : (
                        <div className="flex flex-col gap-2" data-calendar-list>
                            {events.length === 0 ? (
                                <p className="text-xs leading-5 text-zinc-500">No events yet. Create one to get started.</p>
                            ) : (
                                Array.from(groupedByDay.entries()).map(([key, dayEvents]) => (
                                    <div key={key} className="app-panel-muted flex flex-col gap-1.5 p-2.5">
                                        <p className="text-[11px] font-semibold uppercase tracking-wide text-zinc-500">
                                            {formatDayLabel(key)}
                                            {key === todayKey ? ' · Today' : ''}
                                        </p>
                                        <ul className="flex flex-col gap-1">
                                            {dayEvents.map(event => (
                                                <li key={event.id}>
                                                    <button
                                                        type="button"
                                                        onClick={() => openEdit(event)}
                                                        className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left transition hover:bg-zinc-100 dark:hover:bg-zinc-800"
                                                        data-calendar-row={event.id}
                                                    >
                                                        <span className="w-28 shrink-0 text-[11px] tabular-nums text-zinc-500">
                                                            {eventTimeLabel(event)}
                                                        </span>
                                                        <span className="min-w-0 flex-1 truncate text-sm text-zinc-900 dark:text-zinc-100">
                                                            {event.title}
                                                        </span>
                                                        {event.location && (
                                                            <span className="hidden items-center gap-1 truncate text-[11px] text-zinc-500 sm:flex" style={{ maxWidth: '10rem' }}>
                                                                <MapPinIcon /> {event.location}
                                                            </span>
                                                        )}
                                                        <PencilIcon />
                                                    </button>
                                                </li>
                                            ))}
                                        </ul>
                                    </div>
                                ))
                            )}
                        </div>
                    )}
                </div>

                <aside className="flex min-w-0 flex-col gap-3" style={{ flex: '0 1 18rem' }}>
                    {form ? (
                        <EventForm
                            form={form}
                            busy={pending === 'save' || pending === 'delete'}
                            error={formError}
                            onChange={changeForm}
                            onSave={() => { void save(); }}
                            onCancel={() => { setForm(null); setFormError(null); }}
                            onDelete={() => { void remove(); }}
                        />
                    ) : (
                        <div className="app-panel-muted flex flex-col gap-2 p-3" data-calendar-upcoming>
                            <p className="app-eyebrow">Upcoming</p>
                            {upcoming.length === 0 ? (
                                <p className="text-xs leading-5 text-zinc-500">Nothing scheduled. Enjoy the quiet.</p>
                            ) : (
                                <ul className="flex flex-col gap-1.5">
                                    {upcoming.slice(0, 8).map(event => (
                                        <li key={event.id}>
                                            <button
                                                type="button"
                                                onClick={() => openEdit(event)}
                                                className="flex w-full flex-col gap-0.5 rounded-lg border border-transparent px-2 py-1.5 text-left transition hover:border-zinc-200 hover:bg-white dark:hover:border-zinc-700 dark:hover:bg-zinc-900"
                                            >
                                                <span className="flex items-center gap-1 text-[10px] uppercase tracking-wide text-blue-600 dark:text-blue-400">
                                                    <ClockIcon />
                                                    {event.is_all_day ? 'All day' : formatTime(event.starts_at)}
                                                    {event.all_day_date ? ` · ${event.all_day_date.slice(5)}` : ''}
                                                </span>
                                                <span className="truncate text-sm text-zinc-900 dark:text-zinc-100">{event.title}</span>
                                                {event.location && (
                                                    <span className="flex items-center gap-1 truncate text-[11px] text-zinc-500">
                                                        <MapPinIcon /> {event.location}
                                                    </span>
                                                )}
                                            </button>
                                        </li>
                                    ))}
                                </ul>
                            )}
                            <button
                                type="button"
                                onClick={() => openCreate(todayKey)}
                                className="app-secondary-button mt-1 text-xs"
                                data-calendar-upcoming-new
                            >
                                <PlusIcon /> Add event
                            </button>
                        </div>
                    )}
                </aside>
            </div>

            <p className="flex items-center gap-1.5 text-[11px] text-zinc-500">
                <CalendarIcon />
                {events.length === 0 ? 'No events in view' : `${events.length} event${events.length === 1 ? '' : 's'} loaded`}
                {' · '}Times shown in {localTimeZone()}
            </p>
        </section>
    );
};

/* -------------------------------------------------------------------------- */
/* dashboardWidgets — next five events                                        */
/* -------------------------------------------------------------------------- */

export const CalendarSummaryWidget = ({ accountDisplayName }: WidgetProps) => {
    const [items, setItems] = useState<CalendarEvent[] | null>(null);
    const [failed, setFailed] = useState(false);

    useEffect(() => {
        let cancelled = false;
        const from = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
        void call(`${DEFAULT_API_BASE}/events?from=${encodeURIComponent(from)}`)
            .then(body => {
                if (cancelled) return;
                const parsed = parseItems(body);
                if (parsed.error) {
                    setFailed(true);
                    return;
                }
                setItems(
                    parsed.items
                        .filter(isUpcoming)
                        .sort((left, right) => eventSortValue(left) - eventSortValue(right))
                        .slice(0, 5),
                );
            })
            .catch(() => { if (!cancelled) setFailed(true); });
        return () => { cancelled = true; };
    }, []);

    const who = typeof accountDisplayName === 'string' && accountDisplayName.trim().length > 0
        ? accountDisplayName.trim().slice(0, 80)
        : 'you';

    return (
        <section className="app-panel flex h-full flex-col gap-2 p-4" data-plugin-extension="calendar-summary">
            <header className="flex flex-col gap-0.5">
                <p className="app-eyebrow">Calendar</p>
                <h3 className="app-title">Next up</h3>
            </header>
            {failed ? (
                <p className="app-subtitle">Your calendar is unavailable right now.</p>
            ) : items === null ? (
                <p className="app-subtitle" data-calendar-summary-loading>Loading…</p>
            ) : items.length === 0 ? (
                <p className="app-subtitle" data-calendar-summary-empty>Nothing scheduled for {who}.</p>
            ) : (
                <ul className="flex flex-col gap-1.5" data-calendar-summary-list>
                    {items.map(event => {
                        const day = eventDayKey(event);
                        return (
                            <li key={event.id} className="flex items-start gap-2">
                                <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-blue-500" aria-hidden />
                                <span className="min-w-0 flex-1">
                                    <span className="block truncate text-xs font-medium text-zinc-900 dark:text-zinc-100">{event.title}</span>
                                    <span className="block truncate text-[10px] text-zinc-500">
                                        {day ? formatDayLabel(day) : ''}
                                        {event.is_all_day ? ' · All day' : event.starts_at ? ` · ${formatTime(event.starts_at)}` : ''}
                                    </span>
                                </span>
                            </li>
                        );
                    })}
                </ul>
            )}
            <a href={PLUGIN_PAGE_HREF} className="mt-auto text-xs font-medium text-blue-600 underline-offset-2 hover:underline dark:text-blue-400">
                Open calendar
            </a>
        </section>
    );
};

/* -------------------------------------------------------------------------- */
/* Runtime bundle export                                                      */
/* -------------------------------------------------------------------------- */

/**
 * The documented runtime bundle shape: `export default { extensions: { <kind>: [{ id, component }] } }`. Ids match
 * `sidecar.plugin.json` (`pages[].id`, `extensions.dashboardWidgets[].id`); the host resolves the component and mounts it
 * inside its own error boundary.
 */
export const extensions = {
    pages: [{ id: 'calendar-home', component: CalendarPage }],
    dashboardWidgets: [{ id: 'calendar-summary', component: CalendarSummaryWidget }],
};

export default { extensions };
