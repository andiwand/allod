// Reads documents' text in a thread of its own (see TextReader in text.ts): the renderer works
// synchronously, so on the server's own thread a folder of documents would hold up every request.

import { parentPort } from "node:worker_threads";
import { DocumentRenderer } from "./render.ts";

const renderer = new DocumentRenderer();

parentPort?.on("message", async (m: { id: number; bytes: Uint8Array; name: string }) => {
  const text = await renderer.text(m.bytes, m.name).catch(() => undefined);
  parentPort?.postMessage({ id: m.id, text });
});
