# AGENTS.md

Orientation for agents: what this is, the rules, and the conventions. The plan is in
[`PLAN.md`](PLAN.md), the user documentation in [`README.md`](README.md).

## What this is

Allod is a set of open-source, local-first apps that replace everyday Google services: Calendar
(with tasks), Contacts, Photos, Notes, Documents, and two archives, Mail and Messages. Every app
works offline on one device with no account; a self-hosted server adds sync and sharing. The
project is early: Photos (Takeout and plain-file imports, folders read in place, tags, stacks,
the web gallery), the Messages archive (WhatsApp, Telegram, Signal, Threema), the Mail archive
(IMAP, Google Takeout's mbox; Maildir on disk), Files (the server's folders as they are),
Documents and the server with its web app exist. MIT licence. The name may
change.

The first app is Photos: its server part and web UI in TypeScript, phone apps in Swift and
Kotlin (see "Technology" in PLAN.md). Formats are defined in `spec/`, not by the code.

## Rules

- **Files are the truth.** Data lives as plain files in open formats (iCalendar, vCard, `.eml`,
  Markdown, JSON Lines, original photos plus sidecars). Indexes, thumbnails and sync state are
  disposable caches in `.allod/`. No database is the source of truth.
- **Each app stands alone.** Apps depend on `spec` and shared `packages/`, never on each other. Links between
  apps use open identifiers (email addresses, UIDs, URLs) and degrade gracefully when the other
  app is missing.
- **The server is optional.** Nothing may require it for one user on one device.
- **Out of scope:** a mail server, a messenger, maps. See "Borders" in PLAN.md. Passwords is a
  stretch goal (see "Directions for later"), not part of the first apps.
- **Standards at the edges:** CalDAV, CardDAV, WebDAV, IMAP wherever they fit.
- No telemetry. AI runs locally by default, in pluggable model slots; a cloud model only when the
  user connects one. Machine output is a cache, what the user confirms goes into the files. See
  "Search and AI" in PLAN.md.

## Layout

One monorepo: `spec/` (with `spec/api/`), `packages/`,
`apps/<app>/{server,web,ios,android}/`, `sources/`, `browser-extension/` (planned), `server/`,
`desktop/` (the phone backup, Tauri 2: the window in `src/`, Svelte; Rust in `src-tauri/`), `website/` (GitHub Pages), `brand/` (logos, colours, type; `website/img/`
and `server/web/public/brand/` hold copies to keep in sync). `Dockerfile` and
`compose.yaml` build and run the server; CI in `.github/workflows/` (ci, image, pages, desktop). All
TypeScript is one pnpm workspace; native apps share no code with it and follow `spec/api/`.

## Development

- Node 24 or later; pnpm through corepack (`corepack enable`, then `pnpm install`). Node runs
  the TypeScript directly (type stripping), so there is no build step: only erasable syntax (no enums, no
  parameter properties), and imports end in `.ts`.
- `pnpm test` (Vitest), `pnpm check` (Biome, `tsc`, svelte-check), `pnpm format`, `pnpm build`
  (the web app). Keep them clean. `pnpm dev:web` runs the web app with hot reload against a
  server on :8080.
- The web app is Svelte 5 with Vite: `packages/web-ui` (tokens, icons, API client),
  `apps/<app>/web` (each app's views), `server/web` (shell, sign-in, imports, admin). Biome
  formats `.svelte` but doesn't lint them; svelte-check does. In effects, call loaders inside
  `untrack` when they read state they also write.
- pnpm installs only package versions that are a week old (`minimumReleaseAge`).
- The phone backup (`desktop/`, see `spec/desktop.md`) needs Rust: `pnpm --filter @allod/desktop
  dev` runs it (a running adb server, e.g. Android Studio's, is used instead of USB); `cargo test` in
  `desktop/src-tauri`. Guides are data (`desktop/src/guides/`), their engine is tested with
  Vitest. **Test against an emulator only, never a real phone**:
  `desktop/scripts/seed-emulator.sh emulator-5554`, then `ALLOD_TEST_PHONE=emulator-5554
  ALLOD_TEST_ADB_PORT=5555 cargo test -- --ignored` (the port is the emulator's + 1); with
  `ALLOD_TEST_DAV="<url> <user> <app password> <folder>"` (a local server of your own) also the
  server as the target, and with `ALLOD_TEST_CONNECT="<url> <session cookie>"` connecting. Keep the `@tauri-apps/*` npm packages on the minor
  versions of their Rust crates (`~2.12.5` for `tauri` 2.12): `tauri build` fails in CI otherwise.
- The Dockerfile lists every workspace package by hand (its `package.json`, then its `src/`): a
  new package goes there too, or the image doesn't start. Check with `docker build` and a run.
- Tests build their own fixtures (real JPEGs and MP4s, Takeouts as folder, `.zip`, `.tgz`);
  never commit personal photos or exports. `/data/` is ignored for local test data.

## Conventions

- Remote: `git@github.com:andiwand/allod.git` (`origin`). Push only when asked.
- Releases are made by tags: `vX.Y.Z` the server (image workflow), `desktop-vX.Y.Z` the phone
  backup (desktop-release workflow: installers for macOS, Windows, Linux; notes from
  `desktop/CHANGELOG.md`, not marked latest). Run desktop-release by hand to only build.
- Keep PLAN.md current: move decisions out of "Open questions" when they are made.
- Specs live in `spec/` (one Markdown file per topic). Keep them in step with PLAN.md.
