# AGENTS.md

Orientation for agents: what this is, the rules, and the conventions. The plan is in
[`PLAN.md`](PLAN.md), the user documentation in [`README.md`](README.md).

## What this is

Allod is a set of open-source, local-first apps that replace everyday Google services: Calendar
(with tasks), Contacts, Photos, Notes, Documents, and two archives, Mail and Messages. Every app
works offline on one device with no account; a self-hosted server adds sync and sharing. The
project is at the idea stage: there is no code yet. The name may change.

The first app is Photos, the first shell the server with its website, both in TypeScript (see
"Technology" in PLAN.md). Formats are defined in `spec/`, not by the code.

## Rules

- **Files are the truth.** Data lives as plain files in open formats (iCalendar, vCard, `.eml`,
  Markdown, JSON Lines, original photos plus sidecars). Indexes, thumbnails and sync state are
  disposable caches in `.allod/`. No database is the source of truth.
- **Each app stands alone.** Apps depend on `core` and `spec`, never on each other. Links between
  apps use open identifiers (email addresses, UIDs, URLs) and degrade gracefully when the other
  app is missing.
- **The server is optional.** Nothing may require it for one user on one device.
- **Out of scope:** a mail server, a messenger, maps. See "Borders" in PLAN.md. Passwords is a
  stretch goal (see "Directions for later"), not part of the first apps.
- **Standards at the edges:** CalDAV, CardDAV, WebDAV, IMAP wherever they fit.
- No telemetry, no cloud AI.

## Layout

Planned, see "Repository layout" in PLAN.md: `spec/`, `core/`, `apps/<app>/`, `server/`,
`shells/{web,desktop,mobile}/`, `sources/`, `website/`.

## Conventions

- Remote: `git@github.com:andiwand/allod.git` (`origin`). Push only when asked.
- Keep PLAN.md current: move decisions out of "Open questions" when they are made.
- Specs live in `spec/` (one Markdown file per topic). Keep them in step with PLAN.md.
