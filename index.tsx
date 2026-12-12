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
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';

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

/** Monday-first, matching the month grid below. */
const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'] as const;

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
    const body: unknown = await response.json();
    if (!isRecord(body) || (!response.ok && typeof body.error !== 'string')) throw new Error('unavailable');
    return body;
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
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.8,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
    'aria-hidden': true,
};

const ChevronLeftIcon = () => (
    <svg width={16} height={16} {...iconProps}><path d="m15 18-6-6 6-6" /></svg>
);
const ChevronRightIcon = () => (
    <svg width={16} height={16} {...iconProps}><path d="m9 18 6-6-6-6" /></svg>
);
const PlusIcon = () => (
    <svg width={16} height={16} {...iconProps}><path d="M12 5v14M5 12h14" /></svg>
);
const CalendarIcon = () => (
    <svg width={16} height={16} {...iconProps}>
        <rect x="3" y="5" width="18" height="16" rx="2" />
        <path d="M8 3v4M16 3v4M3 11h18" />
    </svg>
);
const ClockIcon = () => (
    <svg width={16} height={16} {...iconProps}><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></svg>
);
const MapPinIcon = () => (
    <svg width={16} height={16} {...iconProps}><path d="M12 21s7-5.1 7-11a7 7 0 1 0-14 0c0 5.9 7 11 7 11Z" /><circle cx="12" cy="10" r="2.5" /></svg>
);
const TrashIcon = () => (
    <svg width={16} height={16} {...iconProps}><path d="M4 7h16M9 7V5h6v2M6 7l1 13h10l1-13M10 11v6M14 11v6" /></svg>
);
const CloseIcon = () => (
    <svg width={16} height={16} {...iconProps}><path d="M6 6l12 12M18 6L6 18" /></svg>
);
const ImportIcon = () => (
    <svg width={16} height={16} {...iconProps}><path d="M12 3v12" /><path d="m7 10 5 5 5-5" /><path d="M5 21h14" /></svg>
);
const PencilIcon = () => (
    <svg width={16} height={16} {...iconProps}><path d="M12 20h9" /><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" /></svg>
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

// Native modality keeps focus inside the editor and makes the page inert.
const EditorDialog = ({ labelledBy, busy, dismiss, children }: {
    labelledBy: string;
    busy: boolean;
    dismiss: () => void;
    children: ReactNode;
}) => {
    const ref = useRef<HTMLDialogElement>(null);
    useEffect(() => {
        const dialog = ref.current!;
        const opener = document.activeElement;
        dialog.showModal();
        dialog.querySelector<HTMLElement>('input, button[data-cancel]')?.focus();
        return () => {
            dialog.close();
            if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
        };
    }, []);

    return (
        <dialog
            ref={ref}
            aria-labelledby={labelledBy}
            aria-busy={busy}
            className="fixed inset-0 w-full bg-black/70 p-4 backdrop-blur-sm"
            style={{ height: '100dvh', maxHeight: 'none', maxWidth: 'none', color: 'inherit', overscrollBehavior: 'contain' }}
            onCancel={event => { event.preventDefault(); if (!busy) dismiss(); }}
            onClick={event => { if (!busy && event.target === event.currentTarget) dismiss(); }}
        >
            <div className="flex h-full items-center justify-center" style={{ pointerEvents: 'none' }}>
                <div className="app-panel w-full max-w-lg overflow-y-auto p-5"
                    style={{ maxHeight: '100%', pointerEvents: 'auto', overscrollBehavior: 'contain', overflowWrap: 'anywhere' }}>
                    <fieldset className="min-w-0" disabled={busy}>{children}</fieldset>
                </div>
            </div>
        </dialog>
    );
};

const EventForm = ({ form, busy, error, onChange, onSave, onCancel, onDelete }: EventFormProps) => {
    const fieldClass = 'app-control h-10 min-w-0 w-full px-3 text-sm';
    const labelClass = 'flex flex-col gap-1 text-[11px] font-medium uppercase tracking-wide text-zinc-400';
    const [confirmDelete, setConfirmDelete] = useState(false);
    const canSave = form.title.trim().length > 0 && !busy && !confirmDelete;

    return (
        <EditorDialog labelledBy="calendar-form-title" busy={busy} dismiss={onCancel}>
            <form
                data-calendar-form={form.mode}
                onSubmit={event => {
                    event.preventDefault();
                    if (canSave) onSave();
                }}
            >
                <div className="flex items-start justify-between gap-3">
                    <div className="flex min-w-0 flex-col gap-1">
                        <p className="text-xs font-semibold uppercase tracking-wide text-zinc-400">{form.mode === 'edit' ? 'Edit event' : 'New event'}</p>
                        <h3 id="calendar-form-title" className="truncate text-base font-semibold text-zinc-900 dark:text-zinc-100">
                            {form.mode === 'edit' ? form.title || 'Untitled event' : 'Add to your calendar'}
                        </h3>
                    </div>
                    <button
                        type="button"
                        onClick={onCancel}
                        disabled={busy}
                        aria-label="Close event form"
                        className="app-secondary-button app-touch-target shrink-0"
                        data-calendar-form-close
                    >
                        <CloseIcon />
                    </button>
                </div>

                <div className="mt-4 flex flex-col gap-3">
                    <label className={labelClass}>
                        Title
                        <input
                            value={form.title}
                            onChange={event => onChange({ title: event.target.value })}
                            maxLength={MAX_TITLE}
                            required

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
                                className={`app-touch-target rounded-lg border px-3 py-1.5 text-xs font-semibold transition ${
                                    form.isAllDay === option.value
                                        ? 'border-blue-500/40 bg-blue-500/10 text-blue-700 dark:text-blue-300'
                                        : 'border-zinc-700 text-zinc-300 hover:bg-zinc-800'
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
                            className={fieldClass}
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
                </div>

                <div className="mt-4 flex flex-wrap items-center justify-between gap-2">
                    <div>
                        {form.mode === 'edit' && (
                            <button
                                type="button"
                                onClick={() => confirmDelete ? onDelete() : setConfirmDelete(true)}
                                disabled={busy}
                                className="app-danger-button app-touch-target"
                                data-calendar-form-delete
                            >
                                <TrashIcon /> {confirmDelete ? 'Confirm deletion' : 'Delete'}
                            </button>
                        )}
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                        <button type="button" disabled={busy} onClick={() => confirmDelete ? setConfirmDelete(false) : onCancel()} className="app-secondary-button app-touch-target" data-calendar-form-cancel>
                            Cancel
                        </button>
                        <button type="submit" disabled={!canSave} className="app-primary-button app-touch-target" data-calendar-form-save>
                            {busy ? (confirmDelete ? 'Deleting…' : 'Saving…') : form.mode === 'edit' ? 'Save changes' : 'Create event'}
                        </button>
                    </div>
                </div>
            </form>
        </EditorDialog>
    );
};


/* -------------------------------------------------------------------------- */
/* pages — full-screen calendar                                               */
/* -------------------------------------------------------------------------- */

export const CalendarPage = ({ subpath, apiBase = DEFAULT_API_BASE }: PageProps) => {
    const base = typeof apiBase === 'string' && apiBase.startsWith('/api/p/') ? apiBase : DEFAULT_API_BASE;

    const [view, setView] = useState<'month' | 'list'>('month');
    const [selectedKey, setSelectedKey] = useState<string>(() => dateKey(new Date()));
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
    const loadVersion = useRef(0);
    const [loadFailed, setLoadFailed] = useState(false);
    const load = useCallback(async () => {
        const version = ++loadVersion.current;
        setLoading(true);
        setLoadFailed(false);
        setError(null);
        try {
            const windowStart = new Date(cursor.getFullYear(), cursor.getMonth() - 1, 1);
            const query = `?from=${encodeURIComponent(windowStart.toISOString())}`;
            const parsed = parseItems(await call(`${base}/events${query}`));
            if (version !== loadVersion.current) return;
            setEvents(parsed.items);
            const copy = errorCopy(parsed.error);
            if (copy) { setLoadFailed(true); setError(copy); }
        } catch {
            if (version === loadVersion.current) {
                setLoadFailed(true);
                setError(ERROR_COPY.unavailable);
            }
        } finally {
            if (version === loadVersion.current) setLoading(false);
        }
    }, [base, cursor]);

    useEffect(() => {
        void load();
        return () => { loadVersion.current++; };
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
        // Monday-first grid: Sunday (0) becomes the sixth trailing column.
        const leading = (first.getDay() + 6) % 7;
        return Array.from({ length: 42 }, (_, index) => new Date(cursor.getFullYear(), cursor.getMonth(), 1 - leading + index));
    }, [cursor]);

    const monthLabel = cursor.toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
    const todayKey = dateKey(new Date());

    const openCreate = (dayKey: string) => {
        setFormError(null);
        setNotice(null);
        setSelectedKey(dayKey);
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
        const next = new Date(cursor.getFullYear(), cursor.getMonth() + offset, 1);
        setCursor(next);
        setSelectedKey(dateKey(next));
    };

    return (
        <div
            className="space-y-6"
            data-plugin-extension="calendar-home"
            data-calendar-subpath={typeof subpath === 'string' ? subpath : ''}
        >
            {/* Personal writes are permitted for viewers. The shared-write visibility hook would hide their calendar actions. */}
            <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <div className="flex items-center gap-1">
                        <button
                            type="button"
                            onClick={() => shiftMonth(-1)}
                            aria-label="Previous month"
                            className="app-secondary-button app-touch-target"
                            data-calendar-prev-month
                        >
                            <ChevronLeftIcon />
                        </button>
                        <button
                            type="button"
                            onClick={() => {
                                const now = new Date();
                                setCursor(new Date(now.getFullYear(), now.getMonth(), 1));
                                setSelectedKey(todayKey);
                            }}
                            className="app-secondary-button app-touch-target"
                            data-calendar-today
                        >
                            Today
                        </button>
                        <button
                            type="button"
                            onClick={() => shiftMonth(1)}
                            aria-label="Next month"
                            className="app-secondary-button app-touch-target"
                            data-calendar-next-month
                        >
                            <ChevronRightIcon />
                        </button>
                    </div>
                    <h2
                        aria-live="polite" className="ml-1 truncate text-base font-semibold tracking-tight text-zinc-900 dark:text-zinc-100"
                        data-calendar-month-label
                    >
                        {monthLabel}
                    </h2>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                    <div className="flex items-center gap-1" role="group" aria-label="Calendar view">
                        {(['month', 'list'] as const).map(option => (
                            <button
                                key={option}
                                type="button"
                                onClick={() => setView(option)}
                                aria-pressed={view === option}
                                className={`app-touch-target rounded-lg border px-2.5 py-1 text-[11px] font-semibold capitalize transition ${
                                    view === option
                                        ? 'border-zinc-900 bg-zinc-900 text-white dark:border-white dark:bg-white dark:text-zinc-950'
                                        : 'border-zinc-700 text-zinc-300 hover:bg-zinc-800'
                                }`}
                                data-calendar-view={option}
                            >
                                {option}
                            </button>
                        ))}
                    </div>
                    <button
                        type="button"
                        onClick={() => { void importLegacy(); }}
                        disabled={pending !== null}
                        className="app-secondary-button app-touch-target"
                        data-calendar-import
                    >
                        <ImportIcon /> {pending === 'import' ? 'Importing…' : 'Import legacy'}
                    </button>
                    <button
                        type="button"
                        onClick={() => openCreate(selectedKey)}
                        className="app-primary-button app-touch-target"
                        data-calendar-new
                    >
                        <PlusIcon /> New event
                    </button>
                </div>
            </div>

            {error && (
                <p role="alert" data-calendar-error className="rounded-lg border border-red-500/30 bg-red-500/10 px-2.5 py-2 text-xs leading-5 text-red-700 dark:text-red-300">
                    {error}
                    <button type="button" className="app-secondary-button app-touch-target ml-2" onClick={() => void load()}>Refresh</button>
                </p>
            )}
            {notice && !error && (
                <p role="status" data-calendar-notice className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-2 text-xs leading-5 text-emerald-700 dark:text-emerald-300">
                    {notice}
                </p>
            )}

            <div hidden={loadFailed} className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_22rem]">
                <div className="min-w-0">
                    {loading ? (
                        <div className="app-panel p-3 sm:p-4">
                            <p role="status" className="app-empty-state" data-calendar-loading>Loading events…</p>
                        </div>
                    ) : view === 'month' ? (
                        <div className="app-panel p-2 sm:p-4" data-calendar-month>
                            <style>{`
                                [data-calendar-month] { container-type: inline-size; }
                                [data-calendar-day-add], [data-calendar-chip], [data-calendar-more] { display: none; }
                                @container (min-width: 34rem) {
                                    [data-calendar-day-add], [data-calendar-chip], [data-calendar-more] { display: flex; }
                                    [data-calendar-count] { display: none; }
                                }
                            `}</style>
                            <div className="grid grid-cols-7 gap-1">
                                {WEEKDAYS.map(day => (
                                    <div
                                        key={day}
                                        className="pb-2 text-center text-[10px] font-semibold uppercase tracking-wider text-zinc-400"
                                    >
                                        {day}
                                    </div>
                                ))}
                                {monthCells.map(cell => {
                                    const key = dateKey(cell);
                                    const inMonth = cell.getMonth() === cursor.getMonth();
                                    const dayEvents = groupedByDay.get(key) ?? [];
                                    const isToday = key === todayKey;
                                    const isSelected = key === selectedKey;
                                    return (
                                        <div
                                            key={key}
                                            className={`relative flex min-w-0 flex-col gap-1 rounded-lg border p-1 transition ${
                                                isSelected ? 'border-blue-600 bg-blue-950/30' : 'border-zinc-800 hover:bg-zinc-900/70'
                                            }`}
                                            style={{ minHeight: '3.5rem' }}
                                        >
                                            <button
                                                type="button"
                                                className="absolute inset-0 rounded-lg"
                                                onClick={() => setSelectedKey(key)}
                                                aria-pressed={isSelected}
                                                aria-current={isToday ? 'date' : undefined}
                                                aria-label={`${formatDayLabel(key)}, ${dayEvents.length} events`}
                                                data-calendar-day={key}
                                            />
                                            <div className="pointer-events-none relative flex items-center justify-between">
                                                <span className={`flex h-5 w-5 items-center justify-center rounded-full text-xs font-medium ${
                                                    isToday ? 'bg-blue-600 text-white' : inMonth ? 'text-zinc-100' : 'text-zinc-400'
                                                }`}>{cell.getDate()}</span>
                                                <button
                                                    type="button"
                                                    style={{ pointerEvents: 'auto' }}
                                                    aria-label={`Add an event on ${formatDayLabel(key)}`}
                                                    onClick={() => openCreate(key)}
                                                    className="rounded p-1 text-zinc-400 hover:bg-zinc-800"
                                                    data-calendar-day-add={key}
                                                >
                                                    <PlusIcon />
                                                </button>
                                            </div>
                                            {dayEvents.length > 0 && (
                                                <span data-calendar-count className="pointer-events-none relative text-center text-[11px] font-semibold text-blue-400">
                                                    {dayEvents.length}
                                                </span>
                                            )}
                                            {dayEvents.slice(0, 2).map(event => (
                                                <button
                                                    key={event.id}
                                                    type="button"
                                                    title={event.title}
                                                    onClick={() => openEdit(event)}
                                                    className="relative min-w-0 rounded bg-zinc-800 px-1 py-1 text-left text-[11px] text-zinc-200 hover:bg-blue-600/30"
                                                    data-calendar-chip={event.id}
                                                >
                                                    <span className="truncate">{event.is_all_day ? '' : `${formatTime(event.starts_at)} `}{event.title}</span>
                                                </button>
                                            ))}
                                            {dayEvents.length > 2 && (
                                                <span data-calendar-more className="pointer-events-none relative text-[11px] text-zinc-400">+{dayEvents.length - 2} more</span>
                                            )}
                                        </div>
                                    );
                                })}
                            </div>
                        </div>
                    ) : (
                        <div className="app-panel flex flex-col gap-2 p-3 sm:p-4" data-calendar-list>
                            {events.length === 0 ? (
                                <p className="app-empty-state p-4">No events yet. Create one to get started.</p>
                            ) : (
                                Array.from(groupedByDay.entries()).map(([key, dayEvents]) => (
                                    <div key={key} className="app-panel-muted flex flex-col gap-1.5 p-2.5">
                                        <p className="text-xs font-semibold uppercase tracking-wide text-zinc-400">
                                            {formatDayLabel(key)}
                                            {key === todayKey ? ' · Today' : ''}
                                        </p>
                                        <ul className="flex flex-col gap-1">
                                            {dayEvents.map(event => (
                                                <li key={event.id}>
                                                    <button
                                                        type="button"
                                                        onClick={() => openEdit(event)}
                                                        className="app-touch-target flex w-full flex-wrap items-center gap-2 rounded-lg px-2 py-1.5 text-left transition hover:bg-white/5"
                                                        data-calendar-row={event.id}
                                                    >
                                                        <span className="shrink-0 text-xs tabular-nums text-zinc-400">
                                                            {eventTimeLabel(event)}
                                                        </span>
                                                        <span className="min-w-0 flex-1 break-words text-sm text-zinc-900 dark:text-zinc-100">
                                                            {event.title}
                                                        </span>
                                                        {event.location && (
                                                            <span className="hidden min-w-0 items-center gap-1 text-xs text-zinc-400 sm:flex" style={{ maxWidth: '35%', overflowWrap: 'anywhere' }}>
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

                <aside hidden={loading} className="min-w-0 space-y-4">
                    <div className="app-panel p-4" data-calendar-selected-day>
                        <div className="flex items-start justify-between gap-2 border-b border-zinc-800 pb-2">
                            <div className="flex min-w-0 flex-col gap-1">
                                <p className="text-xs font-semibold uppercase tracking-wide text-zinc-400">Selected day</p>
                                <p className="text-sm font-semibold text-zinc-900 dark:text-zinc-100" data-calendar-selected-label>
                                    {formatDayLabel(selectedKey)}{selectedKey === todayKey ? ' · Today' : ''}
                                </p>
                            </div>
                            <button
                                type="button"
                                onClick={() => openCreate(selectedKey)}
                                className="app-secondary-button app-touch-target shrink-0"
                                data-calendar-selected-new
                            >
                                <PlusIcon /> Add
                            </button>
                        </div>
                        {(groupedByDay.get(selectedKey) ?? []).length === 0 ? (
                            <div className="app-empty-state mt-3 px-3 text-xs" data-calendar-selected-empty>
                                Nothing scheduled for this day.
                            </div>
                        ) : (
                            <ul className="mt-3 flex flex-col gap-2">
                                {(groupedByDay.get(selectedKey) ?? []).map(event => (
                                    <li key={event.id}>
                                        <button
                                            type="button"
                                            onClick={() => openEdit(event)}
                                            className="app-panel-muted app-panel-interactive flex w-full min-w-0 flex-col gap-1 p-2.5 text-left"
                                            data-calendar-selected-event={event.id}
                                        >
                                            <span className="flex items-center gap-1 text-[10px] font-semibold uppercase tracking-wide text-blue-700 dark:text-blue-400">
                                                <ClockIcon />
                                                {eventTimeLabel(event)}
                                            </span>
                                            <span className="block break-words text-sm font-medium text-zinc-900 dark:text-zinc-100">
                                                {event.title}
                                            </span>
                                            {event.location && (
                                                <span className="flex min-w-0 items-center gap-1 text-xs text-zinc-400" style={{ overflowWrap: 'anywhere' }}>
                                                    <MapPinIcon /> {event.location}
                                                </span>
                                            )}
                                        </button>
                                    </li>
                                ))}
                            </ul>
                        )}
                    </div>

                    <div className="app-panel p-4" data-calendar-upcoming>
                        <div className="flex flex-col gap-1 border-b border-zinc-800 pb-2">
                            <p className="text-xs font-semibold uppercase tracking-wide text-zinc-400">Upcoming</p>
                            <p className="text-xs text-zinc-400" data-calendar-upcoming-count>
                                {upcoming.length === 0
                                    ? 'Nothing scheduled.'
                                    : `${upcoming.length} event${upcoming.length === 1 ? '' : 's'} ahead`}
                            </p>
                        </div>
                        {upcoming.length === 0 ? (
                            <div className="app-empty-state mt-3 px-3 text-xs">Nothing scheduled. Enjoy the quiet.</div>
                        ) : (
                            <ul className="mt-3 flex flex-col gap-1">
                                {upcoming.slice(0, 8).map(event => (
                                    <li key={event.id}>
                                        <button
                                            type="button"
                                            onClick={() => openEdit(event)}
                                            className="flex w-full flex-col gap-0.5 rounded-lg px-2 py-1.5 text-left transition hover:bg-white/5"
                                            data-calendar-upcoming-row={event.id}
                                        >
                                            <span className="flex items-center gap-1 text-[10px] uppercase tracking-wide text-blue-700 dark:text-blue-400">
                                                <ClockIcon />
                                                {event.is_all_day ? 'All day' : formatTime(event.starts_at)}
                                                {event.all_day_date ? ` · ${event.all_day_date.slice(5)}` : ''}
                                            </span>
                                            <span className="truncate text-sm text-zinc-900 dark:text-zinc-100">{event.title}</span>
                                        </button>
                                    </li>
                                ))}
                            </ul>
                        )}
                        <button
                            type="button"
                            onClick={() => openCreate(selectedKey)}
                            className="app-secondary-button app-touch-target mt-3 w-full"
                            data-calendar-upcoming-new
                        >
                            <PlusIcon /> Add event
                        </button>
                    </div>
                </aside>
            </div>

            <p className="flex items-center gap-1.5 text-[11px] text-zinc-400">
                <CalendarIcon />
                {events.length === 0 ? 'No events in view' : `${events.length} event${events.length === 1 ? '' : 's'} loaded`}
                {' · '}Times shown in {localTimeZone()}
            </p>

            {form && (
                <EventForm
                    form={form}
                    busy={pending === 'save' || pending === 'delete'}
                    error={formError}
                    onChange={changeForm}
                    onSave={() => { void save(); }}
                    onCancel={() => { setForm(null); setFormError(null); }}
                    onDelete={() => { void remove(); }}
                />
            )}
        </div>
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
        <section className="app-panel flex h-full min-w-0 flex-col gap-3 p-4" style={{ overflowWrap: 'anywhere' }} data-plugin-extension="calendar-summary">
            <header className="flex flex-col gap-0.5">
                <p className="text-xs font-semibold uppercase tracking-wide text-zinc-400">Calendar</p>
                <h3 className="text-base font-semibold text-zinc-900 dark:text-zinc-100">Next up</h3>
            </header>
            {failed ? (
                <p role="alert" className="text-sm text-zinc-400">Your calendar is unavailable right now.</p>
            ) : items === null ? (
                <p role="status" className="text-sm text-zinc-400" data-calendar-summary-loading>Loading…</p>
            ) : items.length === 0 ? (
                <p className="text-sm text-zinc-400" data-calendar-summary-empty>Nothing scheduled for {who}.</p>
            ) : (
                <ul className="flex flex-col gap-1.5" data-calendar-summary-list>
                    {items.map(event => {
                        const day = eventDayKey(event);
                        return (
                            <li key={event.id} className="flex items-start gap-2">
                                <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-blue-500" aria-hidden />
                                <span className="min-w-0 flex-1">
                                    <span className="block truncate text-xs font-medium text-zinc-900 dark:text-zinc-100">{event.title}</span>
                                    <span className="block truncate text-[10px] text-zinc-400">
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
