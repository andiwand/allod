// Connecting an app through the browser: the app asks, the user allows it while signed in, the
// app gets an app password once, which ends 90 days after its last use.

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { serve } from "../src/serve.ts";

let work: string;
let base: string;
let server: Awaited<ReturnType<typeof serve>>;
const logs: string[] = [];

beforeAll(async () => {
  work = await mkdtemp(join(tmpdir(), "allod-connect-"));
  server = await serve({
    port: 0,
    host: "127.0.0.1",
    dataDir: join(work, "data"),
    webDir: join(work, "no-web"),
    log: (line) => logs.push(line),
  });
  base = `http://127.0.0.1:${server.port}`;
});

afterAll(async () => {
  await server.close();
  await rm(work, { recursive: true, force: true });
});

let cookie = "";
async function call(method: string, path: string, body?: unknown, session = true) {
  const res = await fetch(base + path, {
    method,
    headers: {
      "content-type": "application/json",
      "x-allod": "1",
      ...(session && cookie ? { cookie } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const set = res.headers.get("set-cookie");
  if (set) cookie = set.split(";")[0] ?? "";
  return { status: res.status, data: (await res.json()) as Record<string, unknown> };
}

const davStatus = async (auth: string) =>
  (
    await fetch(`${base}/dav/`, {
      method: "PROPFIND",
      headers: { authorization: `Basic ${Buffer.from(auth).toString("base64")}`, depth: "0" },
    })
  ).status;

it("gives an app allowed in the browser a password that ends unless used", async () => {
  const code = /code (\d{6})/.exec(logs.join("\n"))?.[1];
  await call("POST", "/api/setup", { code, username: "root", password: "long enough" });

  // The app asks, without signing in.
  const asked = await call("POST", "/api/connect", { name: "Phone backup on laptop" }, false);
  expect(asked.data.code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  expect(asked.data.page).toBe(`/connect?code=${asked.data.code}`);
  const secret = asked.data.secret as string;
  const answer = () => call("POST", "/api/connect-answer", { secret }, false);
  expect((await answer()).data).toEqual({ state: "waiting" });

  // Only someone signed in sees and answers it; typed in lower case it is the same code.
  const page = `/api/connect/${String(asked.data.code).toLowerCase()}`;
  expect((await call("GET", page, undefined, false)).status).toBe(401);
  expect((await call("GET", page)).data).toEqual({ name: "Phone backup on laptop" });
  expect((await call("POST", page, { approve: true })).status).toBe(200);
  expect((await call("POST", page, { approve: true })).status).toBe(409);

  const got = await answer();
  expect(got.data.state).toBe("approved");
  expect(got.data.username).toBe("root");
  const password = got.data.password as string;
  // Given once.
  expect((await answer()).status).toBe(404);

  expect(await davStatus(`root:${password}`)).toBe(207);
  const listed = (await call("GET", "/api/me/app-passwords")).data.passwords as {
    name: string;
    expiresAt: string | null;
  }[];
  expect(listed[0]?.name).toBe("Phone backup on laptop");
  const days = (Date.parse(listed[0]?.expiresAt ?? "") - Date.now()) / 86_400_000;
  expect(days).toBeGreaterThan(89.9);
  expect(days).toBeLessThanOrEqual(90);

  // Unused for 90 days, it ends.
  const db = (server.context.state as unknown as { db: { exec(sql: string): void } }).db;
  db.exec("UPDATE app_passwords SET last_used_at = '2020-01-01T00:00:00.000Z'");
  expect(await davStatus(`root:${password}`)).toBe(401);

  // Not allowed: the app hears so.
  const other = await call("POST", "/api/connect", { name: "Someone else" }, false);
  await call("POST", `/api/connect/${other.data.code}`, { approve: false });
  expect(
    (await call("POST", "/api/connect-answer", { secret: other.data.secret }, false)).data,
  ).toEqual({
    state: "denied",
  });
});
