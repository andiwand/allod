// `allod serve`: the Allod server. It serves the web app (server/web, built with Vite), its API
// (api.ts), and /healthz. The first visit sets up the first admin with a code from the log.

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
}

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

export async function serve(
  options: ServeOptions,
): Promise<{ close: () => Promise<void>; context: Context; port: number }> {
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

  const server = createServer(async (raw: IncomingMessage, res: ServerResponse) => {
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
    const url = new URL(raw.url ?? "/", "http://localhost");
    const req: Request = {
      raw,
      res,
      method: raw.method ?? "GET",
      path: url.pathname,
      query: url.searchParams,
      params: {},
    };
    try {
      if (req.path === "/healthz") {
        res.writeHead(200, {
          "content-type": "text/plain; charset=utf-8",
          "cache-control": "no-store",
        });
        res.end("ok\n");
        return;
      }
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
      if (req.method !== "GET" && req.method !== "HEAD")
        throw new HttpError(405, "method not allowed");
      if (!hasWeb) {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(NOT_BUILT);
        return;
      }
      // Static files of the web app; everything else is the app's index (it routes itself).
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
      await sendFile(req, join(webDir, "index.html"), { cache: "no-cache" });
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
  });
  server.requestTimeout = 0; // uploads and video streams take their time
  server.headersTimeout = 60_000;

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.host, resolve);
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : options.port;
  log(`Allod ${VERSION} listening on http://${options.host}:${port}`);
  log(`Data in ${ctx.dataDir}, config in ${ctx.configDir}`);
  if (!hasWeb) log(`The web app is not built (${webDir}); serving the API only`);

  return {
    context: ctx,
    port,
    close: async () => {
      clearInterval(binTimer);
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await ctx.close();
    },
  };
}
