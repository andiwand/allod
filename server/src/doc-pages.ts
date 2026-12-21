// Documents as pages in a frame of the app: their own sandbox, scripts only their own, no network.
// `allow-modals` lets the page print itself (the browser ignores a sandboxed frame's print without).

import type { Request } from "./http.ts";

/** Sends a document's page. Its editor brings WebAssembly (formulas, merging edits). */
export function sendPage(req: Request, html: string): void {
  req.res.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "private, no-store",
    "x-frame-options": "SAMEORIGIN",
    "content-security-policy":
      "sandbox allow-scripts allow-modals; default-src 'none'; script-src 'unsafe-inline' 'wasm-unsafe-eval'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; frame-ancestors 'self'",
    "content-length": Buffer.byteLength(html),
  });
  req.res.end(html);
}

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** A page that only says something, to the reader and (as a message) to the app around it. */
export const notice = (message: Record<string, unknown>, text: string) =>
  `<!doctype html><meta charset="utf-8"><body style="font:15px system-ui;color:#6b6157;display:grid;place-items:center;height:96vh;margin:0">${escapeHtml(text)}<script>parent.postMessage(${JSON.stringify({ ...message, allodDocument: true })},"*")</script>`;
