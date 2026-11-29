// `allod serve`: the long-running Allod server. For now it answers health checks, reports the
// state of the libraries it hosts, and shows a status page. Sync, sharing and the web apps
// come here next (see PLAN.md, "Order of work").

import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { PhotoLibrary } from "@allod/photos-server";

export interface ServeOptions {
  port: number;
  host: string;
  /** Photos library to host; none if not set. */
  photos?: string;
  log?: (line: string) => void;
}

const VERSION = (
  JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
    version: string;
  }
).version;

const MARK = `<svg viewBox="0 0 64 64" width="56" height="56" aria-hidden="true"><path d="M14 4H41L60 23V50A10 10 0 0 1 50 60H14A10 10 0 0 1 4 50V14A10 10 0 0 1 14 4Z" fill="#C4532F"/><path d="M41 4V15A8 8 0 0 0 49 23H60Z" fill="#8E3518"/><g fill="none" stroke="#FFF8EE" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"><path d="M15 49L32 21.5L49 49"/><path d="M24.5 49L32 37L39.5 49"/></g></svg>`;

function escapeHtml(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function statusPage(status: Status): string {
  const photos = status.apps.photos;
  const rows = photos
    ? `<dl>
        <div><dt>Photos and videos</dt><dd>${photos.files.toLocaleString("en-US")}</dd></div>
        <div><dt>In the timeline</dt><dd>${(photos.areas.library ?? 0).toLocaleString("en-US")}</dd></div>
        <div><dt>Waiting for a date</dt><dd>${(photos.areas.undated ?? 0).toLocaleString("en-US")}</dd></div>
        <div><dt>Received</dt><dd>${(photos.areas.received ?? 0).toLocaleString("en-US")}</dd></div>
      </dl>
      <p class="path">${escapeHtml(photos.library)}</p>`
    : `<p>No Photos library configured. Set <code>ALLOD_PHOTOS</code> or pass <code>--photos</code>.</p>`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Allod server</title>
<style>
:root{color-scheme:light dark;--paper:#f4eee3;--card:#fbf8f2;--ink:#1e1a15;--muted:#7a6f60;--line:rgb(30 26 21/.12);--accent:#c4532f}
@media (prefers-color-scheme:dark){:root{--paper:#15120e;--card:#211c16;--ink:#f1e9dc;--muted:#9c907e;--line:rgb(241 233 220/.1);--accent:#e0754b}}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--paper);color:var(--ink);font:16px/1.6 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif}
main{width:min(520px,100% - 32px);background:var(--card);border:1px solid var(--line);border-radius:20px;padding:36px;box-shadow:0 30px 60px -30px rgb(60 40 20/.35)}
h1{font:500 30px/1.1 Georgia,"Iowan Old Style",serif;margin:18px 0 6px;letter-spacing:-.01em}
.ok{display:inline-flex;align-items:center;gap:8px;color:var(--muted);font-size:14px}
.ok i{width:9px;height:9px;border-radius:50%;background:#5f9e4a;box-shadow:0 0 0 4px rgb(95 158 74/.18)}
dl{margin:26px 0 0;display:grid;gap:2px}
dl div{display:flex;justify-content:space-between;padding:10px 0;border-bottom:1px solid var(--line)}
dt{color:var(--muted)}dd{margin:0;font-variant-numeric:tabular-nums;font-weight:600}
.path,footer{color:var(--muted);font:13px ui-monospace,Menlo,monospace;margin-top:16px;word-break:break-all}
footer{margin-top:28px}code{font-family:ui-monospace,Menlo,monospace;color:var(--accent)}
a{color:var(--accent)}
</style></head><body><main>
${MARK}
<h1>Allod server</h1>
<span class="ok"><i></i>Running · version ${escapeHtml(status.version)}</span>
${rows}
<footer>The web apps come next. <a href="https://andiwand.github.io/allod/">allod</a> · <a href="/api/status">/api/status</a></footer>
</main></body></html>`;
}

interface Status {
  version: string;
  apps: {
    photos?: { library: string; files: number; areas: Record<string, number> };
  };
}

export async function serve(options: ServeOptions): Promise<() => Promise<void>> {
  const log = options.log ?? ((line: string) => process.stdout.write(`${line}\n`));
  const photos = options.photos ? await PhotoLibrary.open(options.photos) : undefined;

  const status = (): Status => ({
    version: VERSION,
    apps: photos ? { photos: { library: photos.root, ...photos.stats() } } : {},
  });

  const send = (res: ServerResponse, code: number, type: string, body: string) => {
    res.writeHead(code, {
      "content-type": type,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    });
    res.end(body);
  };

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (req.method !== "GET" && req.method !== "HEAD") {
      return send(res, 405, "text/plain; charset=utf-8", "method not allowed\n");
    }
    try {
      switch (url.pathname) {
        case "/healthz":
          return send(res, 200, "text/plain; charset=utf-8", "ok\n");
        case "/api/status":
          return send(res, 200, "application/json", `${JSON.stringify(status(), null, 2)}\n`);
        case "/":
          return send(res, 200, "text/html; charset=utf-8", statusPage(status()));
        default:
          return send(res, 404, "text/plain; charset=utf-8", "not found\n");
      }
    } catch (error) {
      log(`error ${url.pathname}: ${(error as Error).message}`);
      return send(res, 500, "text/plain; charset=utf-8", "internal error\n");
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.host, resolve);
  });
  log(`Allod ${VERSION} listening on http://${options.host}:${options.port}`);
  if (photos) log(`Photos library: ${photos.root} (${photos.stats().files} files)`);

  return async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await photos?.close();
  };
}
