# Sidecar plugin — Calendar (`plugin.calendar`)

A standalone, **zero-rebuild, full-stack** Sidecar runtime plugin (SDK 1.1). It owns a personal calendar inside its own
private database schema: events, all-day dates, optional reminder offsets, a month/list page, a dashboard widget, a scoped
HTTP API and an AI context provider.

| File | Purpose |
| --- | --- |
| `sidecar.plugin.json` | Manifest: id, version, `sidecarCompat: ^1.1.0`, `permissions`, `storage`, `pages`, `apiRoutes`, declarative `extensions` (`nav`, `dashboardWidgets`). |
| `index.tsx` | Client half, bundled to `dist/client.mjs`: the `CalendarPage` (`calendar-home`) and the `CalendarSummaryWidget` (`calendar-summary`). Imports only `react`. |
| `server.ts` | Server half, bundled to `dist/server.mjs`: the five API handlers and the `calendar-context` AI provider. Imports only `zod`. |
| `migrations/0001_init.sql` | The plugin's `calendar_events` table plus a `(user_id, starts_at)` index, unqualified SQL in its own schema. |

## What it contributes

- **Navigation** — `calendar-nav` → `/p/plugin.calendar`.
- **Page** — `/p/plugin.calendar`: month grid and list view, create/edit/delete form (title, all-day toggle or start/end,
  location, notes, reminder offset), upcoming sidebar and an **Import legacy data** button.
- **Dashboard widget** — `calendar-summary` (placement `main`, span `1`, needs `read`): the next five upcoming events with
  a link to the page.
- **AI context** — `calendar-context`: at most 15 upcoming events of the signed-in user, never notes or locations.
- **API** — under `/api/p/plugin.calendar`:

| Method | Path | Permission | Behaviour |
| --- | --- | --- | --- |
| `GET` | `events` | `read` | The acting user's events, ascending. Optional `?from=` / `?to=` ISO bounds. |
| `POST` | `events` | `write_personal` | Create one event (`201`). |
| `PATCH` | `events/:id` | `write_personal` | Patch one of the caller's events (merged then re-validated). |
| `DELETE` | `events/:id` | `write_personal` | Delete one of the caller's events. |
| `POST` | `import-legacy` | `write_personal` | Copy the caller's in-app calendar events once; `{ "imported": n }`. |

## Privacy

A calendar is personal. **Every** statement — list, create, update, delete, legacy import and the AI projection — is
scoped to `ctx.actor.userId` in SQL, and the actor comes from the host session, never from request input. There is no
route that accepts a user id. `GET events` with someone else's event id returns nothing; `PATCH`/`DELETE` return `404`
exactly as for a missing row.

## Event shape

An event is either all-day or timed, never both:

- all-day → `is_all_day = true`, `all_day_date = 'YYYY-MM-DD'`, `starts_at`/`ends_at = NULL`;
- timed → `is_all_day = false`, `all_day_date = NULL`, `starts_at <= ends_at`.

`time_zone` defaults to `UTC`; the UI writes the viewer's zone and displays instants locally. Reminder offsets are stored
as minutes (`NULL` = none); the canonical options are 0, 5, 15, 30, 60 and 1440.

## Install

1. Sign in as an administrator and open **Settings → Modules**.
2. **Install Plugin → Local folder**, pointing at this folder. The manifest `id` identifies it; it is installed as
   `plugin.calendar` and seeded **disabled**.
3. Enable it. `migrations/0001_init.sql` runs the first time the plugin's schema is opened (`plg_calendar_<hash>`).
4. Open **Calendar** in the navigation or go to `/p/plugin.calendar`.

Reinstall the folder after edits; bump `version` when behaviour changes. Add `0002_*.sql` for new migrations — never edit
an applied one.

## Import legacy data

`POST import-legacy` calls `ctx.host.legacy.readCalendar()` (host-scoped to the acting user), normalises each row and
inserts it with `ON CONFLICT (id) DO NOTHING` in batches. Importing twice is therefore safe and imports nothing new;
neither the host's tables nor another account's rows are touched.

## Honest limits

- A plugin is trusted code: `permissions` is review metadata, not a sandbox.
- The client bundle may import only `react`; icons are inline SVG, dates use `Intl`/`Date`, and no npm package is
  available at runtime.
- The host enforces the permission gate, authentication, the 15 s deadline and the SQL deny-list. Failures return fixed
  `{ "error": "<code>" }` bodies — never SQL text or driver messages.
