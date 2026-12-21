// sendFile while the file is replaced (written beside it, renamed over it), as details of a
// photo are while it is looked at: each answer is one version whole, never one cut to another's
// length.

import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Request, sendFile } from "../src/http.ts";

let work: string;
let base: string;
let server: ReturnType<typeof createServer>;
const path = () => join(work, "details.bin");

beforeAll(async () => {
  work = await mkdtemp(join(tmpdir(), "allod-send-file-"));
  await writeFile(path(), "a".repeat(1000));
  server = createServer((raw, res) => {
    void sendFile({ raw, res, method: raw.method ?? "GET" } as unknown as Request, path()).catch(
      () => {
        if (!res.headersSent) res.writeHead(404);
        res.end();
      },
    );
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterAll(async () => {
  await new Promise((r) => server.close(r));
  await rm(work, { recursive: true, force: true });
});

it("sends a file replaced meanwhile whole, the old one or the new one", async () => {
  const versions = new Set<string>(["a".repeat(1000)]);
  let replacing = true;
  const replace = (async () => {
    for (let i = 0; replacing; i++) {
      const body = String.fromCharCode(98 + (i % 20)).repeat(1000 + ((i * 37) % 500));
      versions.add(body);
      await writeFile(`${path()}.tmp`, body);
      await rename(`${path()}.tmp`, path());
    }
  })();
  const bodies: string[] = [];
  for (let round = 0; round < 40; round++)
    bodies.push(
      ...(await Promise.all(Array.from({ length: 10 }, () => fetch(base).then((r) => r.text())))),
    );
  replacing = false;
  await replace;
  const cut = bodies.filter((b) => !versions.has(b));
  expect(cut).toEqual([]);
});
