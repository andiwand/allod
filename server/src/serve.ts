// `allod serve`: the Allod server. It serves the web app (server/web, built with Vite), its API
// (api.ts), and /healthz. The first visit sets up the first admin with a code from the log.
// Optionally a second port, for the internet: share links and nothing else (see "A port for the
// internet" in spec/sharing.md).

import { randomInt } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildApi } from "./api.ts";
import { Context, type ContextOptions } from "./context.ts";
import { buildDav, DAV_PREFIX } from "./dav.ts";
import { HttpError, type Request, sendFile, sendJson } from "./http.ts";

export interface ServeOptions extends ContextOptions {
  port: number;
  host: string;
  /** The built web app (default: server/web/dist next to this file). */
  webDir?: string;
  /** How long WebDAV uploads into Photos wait for the sending to pause (tests make it short). */
  davQuietMs?: number;
  /** A second port that opens share links only, to put on the internet (0: any free port). */
  publicPort?: number;
  /** Where that port listens (default: `host`). */
  publicHost?: string;
}

/**
 * What the port for the internet answers besides the web app's own files: a link's page, its
 * API, and documents written in through one (/api/live/<key>, a key given to who opened it).
 */
const isPublicPath = (path: string) =>
  path === "/healthz" ||
  /^\/s\/[^/]+\/?$/.test(path) ||
  path.startsWith("/api/public/") ||
  path.startsWith("/api/live/");

export const VERSION = (
  JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
    version: string;
  }
).version;

const DEFAULT_WEB = fileURLToPath(new URL("../web/dist", import.meta.url));

const SECURITY_HEADERS = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "same-origin",
  "x-frame-options": "DENY",
  "content-security-policy":
    "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'",
};

const NOT_BUILT = `<!doctype html><meta charset="utf-8"><title>Allod</title>
<body style="font:16px/1.6 system-ui;background:#f4eee3;color:#1e1a15;display:grid;place-items:center;min-height:100vh;margin:0">
<main style="max-width:480px;padding:32px"><h1 style="font-family:Georgia,serif;font-weight:500">Allod server</h1>
<p>The server is running, but the web app isn't built. Run <code>pnpm --filter @allod/web build</code>,
or use the Docker image, which contains it.</p><p><a href="/api/session">/api/session</a></p></main>`;

export async function serve(options: ServeOptions): Promise<{
  close: () => Promise<void>;
  context: Context;
  port: number;
  /** The port for the internet, if there is one. */
  publicPort?: number;
}> {
  const log = options.log ?? ((line: string) => process.stdout.write(`${line}\n`));
  const ctx = new Context({ ...options, log });
  const webDir = resolve(options.webDir ?? DEFAULT_WEB);
  const hasWeb = existsSync(join(webDir, "index.html"));

  let setupCode: string | undefined;
  if (ctx.state.countUsers() === 0) {
    setupCode = String(randomInt(100000, 1000000));
    log(
      `No users yet. Open the server in a browser and set up the first admin with code ${setupCode}`,
    );
  }
  const api = buildApi(ctx, () => (ctx.state.countUsers() === 0 ? setupCode : undefined));
  const dav = buildDav(
    ctx,
    options.davQuietMs === undefined ? {} : { quietMs: options.davQuietMs },
  );
  // Folders read in place may have changed while the server was off.
  ctx.scanFolders().catch((e: Error) => log(`reading folders: ${e.message}`));
  ctx.ensureOwnFiles().catch((e: Error) => log(`files folders: ${e.message}`));
  // What has been in a bin for 30 days goes for good: now, and once a day.
  const purgeBins = () => {
    ctx.purgeBins().catch((e: Error) => log(`bins: ${e.message}`));
    ctx.purgeUploads().catch((e: Error) => log(`uploads: ${e.message}`));
  };
  purgeBins();
  const binTimer = setInterval(purgeBins, 86_400_000);
  binTimer.unref();
  ctx.ensureOwnMail().catch((e: Error) => log(`mail archives: ${e.message}`));
  ctx.ensureOwn("notes", "Notes").catch((e: Error) => log(`notes: ${e.message}`));
  ctx.ensureOwn("calendar", "Calendar").catch((e: Error) => log(`calendar: ${e.message}`));
  ctx.ensureOwn("contacts", "Contacts").catch((e: Error) => log(`contacts: ${e.message}`));
  ctx.startMailSchedule();

  /** The web app's own files; any other path is its index (it routes itself), or not found. */
  const webFile = async (req: Request, index: boolean) => {
    if (req.method !== "GET" && req.method !== "HEAD")
      throw new HttpError(405, "method not allowed");
    if (!hasWeb) {
      if (!index) throw new HttpError(404, "not found");
      req.res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      req.res.end(NOT_BUILT);
      return;
    }
    let file: string;
    try {
      file = join(webDir, decodeURIComponent(req.path));
    } catch {
      throw new HttpError(400, "malformed path");
    }
    const rel = relative(webDir, file);
    if (rel && !rel.startsWith("..") && statSync(file, { throwIfNoEntry: false })?.isFile()) {
      const immutable = req.path.startsWith("/assets/");
      await sendFile(req, file, {
        cache: immutable ? "public, max-age=31536000, immutable" : "no-cache",
      });
      return;
    }
    if (!index) throw new HttpError(404, "not found");
    await sendFile(req, join(webDir, "index.html"), { cache: "no-cache" });
  };

  const healthz = (res: ServerResponse) => {
    res.writeHead(200, {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
    });
    res.end("ok\n");
  };

  /** A request as the routes see it, and its errors as answers. */
  const listener =
    (route: (req: Request) => Promise<void>, outside = false) =>
    async (raw: IncomingMessage, res: ServerResponse) => {
      for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
      const url = new URL(raw.url ?? "/", "http://localhost");
      const req: Request = {
        raw,
        res,
        method: raw.method ?? "GET",
        path: url.pathname,
        query: url.searchParams,
        params: {},
        ...(outside ? { outside } : {}),
      };
      try {
        await route(req);
      } catch (error) {
        if (res.headersSent) {
          res.destroy();
          return;
        }
        if (error instanceof HttpError) {
          sendJson(res, error.status, { error: error.message });
          return;
        }
        log(`error ${req.method} ${req.path}: ${(error as Error).stack ?? error}`);
        sendJson(res, 500, { error: "something went wrong on the server" });
      }
    };

  const server = createServer(
    listener(async (req) => {
      const res = req.res;
      if (req.path === "/healthz") return healthz(res);
      if (req.path === "/api/version") {
        sendJson(res, 200, { version: VERSION });
        return;
      }
      // Where calendars and contacts are (RFC 6764): phones ask here first.
      if (req.path === "/.well-known/caldav" || req.path === "/.well-known/carddav") {
        res.writeHead(301, { location: `${DAV_PREFIX}/`, "content-length": 0 });
        res.end();
        return;
      }
      // WebDAV, with its own sign-in (app passwords); Windows asks the root for OPTIONS first.
      if (
        req.path === DAV_PREFIX ||
        req.path.startsWith(`${DAV_PREFIX}/`) ||
        (req.method === "OPTIONS" && req.path === "/")
      ) {
        await dav(req);
        return;
      }
      if (req.path.startsWith("/api/")) {
        if (!(await api(req))) throw new HttpError(404, "no such API");
        return;
      }
      await webFile(req, true);
    }),
  );

  // The port for the internet: share links, the files their page is made of, nothing else. No
  // signing in, no session read: whoever comes here is a guest.
  const outside = (req: Request) => {
    req.res.setHeader("x-robots-tag", "noindex, nofollow");
    if (req.path === "/healthz") return Promise.resolve(healthz(req.res));
    if (req.path.startsWith("/api/")) {
      if (!isPublicPath(req.path)) throw new HttpError(404, "not found");
      return api(req).then((found) => {
        if (!found) throw new HttpError(404, "not found");
      });
    }
    return webFile(req, isPublicPath(req.path));
  };
  const publicServer =
    options.publicPort === undefined
      ? undefined
      : createServer(listener(async (req) => outside(req), true));

  for (const s of [server, publicServer]) {
    if (!s) continue;
    s.requestTimeout = 0; // uploads and video streams take their time
    s.headersTimeout = 60_000;
  }

  const listen = (s: typeof server, port: number, host: string) =>
    new Promise<number>((resolve, reject) => {
      s.once("error", reject);
      s.listen(port, host, () => {
        const address = s.address();
        resolve(typeof address === "object" && address ? address.port : port);
      });
    });
  const port = await listen(server, options.port, options.host);
  log(`Allod ${VERSION} listening on http://${options.host}:${port}`);
  let publicPort: number | undefined;
  if (publicServer) {
    const host = options.publicHost ?? options.host;
    try {
      publicPort = await listen(publicServer, options.publicPort ?? 0, host);
    } catch (error) {
      clearInterval(binTimer);
      server.closeAllConnections();
      server.close();
      await ctx.close();
      throw error;
    }
    log(
      `Share links only on http://${host}:${publicPort}${ctx.publicUrl ? `, as ${ctx.publicUrl}` : ""}`,
    );
  }
  log(`Data in ${ctx.dataDir}, config in ${ctx.configDir}`);
  if (!hasWeb) log(`The web app is not built (${webDir}); serving the API only`);

  return {
    context: ctx,
    port,
    ...(publicPort === undefined ? {} : { publicPort }),
    close: async () => {
      clearInterval(binTimer);
      await Promise.all(
        [server, publicServer].map(
          (s) =>
            s &&
            new Promise<void>((resolve) => {
              s.closeAllConnections();
              s.close(() => resolve());
            }),
        ),
      );
      await ctx.close();
    },
  };
}
