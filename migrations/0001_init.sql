-- Personal calendar events owned by this plugin.
-- Unqualified names only: the host sets search_path to plg_<slug>_<hash> for every statement.
CREATE TABLE IF NOT EXISTS calendar_events (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    title TEXT NOT NULL,
    notes TEXT NOT NULL DEFAULT '',
    location TEXT NOT NULL DEFAULT '',
    is_all_day BOOLEAN NOT NULL DEFAULT FALSE,
    all_day_date TEXT,
    starts_at TIMESTAMPTZ,
    ends_at TIMESTAMPTZ,
    time_zone TEXT NOT NULL DEFAULT 'UTC',
    reminder_offset_minutes INTEGER,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS calendar_events_user_starts_idx ON calendar_events (user_id, starts_at);
