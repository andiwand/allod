// Calendar and contacts accounts: added (signed in and checked first), synced as a job, the
// password kept encrypted and never sent back, the calendars read only here, removed.

import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { serve } from "../src/serve.ts";

let work: string;
let base: string;
let server: Awaited<ReturnType<typeof serve>>;
const logs: string[] = [];

function client() {
  let cookie = "";
  return async (method: string, path: string, body?: unknown) => {
    const res = await fetch(base + path, {
      method,
      headers: {
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...(method !== "GET" ? { "x-allod": "1" } : {}),
        ...(cookie ? { cookie } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const set = res.headers.get("set-cookie");
    if (set) cookie = set.split(";")[0] ?? "";
    const text = await res.text();
    // biome-ignore lint/suspicious/noExplicitAny: test data
    let data: any = {};
    try {
      data = JSON.parse(text);
    } catch {}
    return { status: res.status, data, text };
  };
}

beforeAll(async () => {
  work = await mkdtemp(join(tmpdir(), "allod-dav-accounts-"));
  server = await serve({
    port: 0,
    host: "127.0.0.1",
    dataDir: join(work, "data"),
    vision: {
      model: "fake",
      look: async () => ({ scores: {}, vector: new Float32Array(8) }),
      text: async () => new Float32Array(8),
    },
    webDir: join(work, "no-web"),
    log: (line) => logs.push(line),
  });
  base = `http://127.0.0.1:${server.port}`;
});
afterAll(async () => {
  await server.close();
  await rm(work, { recursive: true, force: true });
});

it("keeps a calendar in step with an account elsewhere", async () => {
  const anna = client();
  const ben = client();
  const code = /code (\d{6})/.exec(logs.join("\n"))?.[1];
  await anna("POST", "/api/setup", { code, username: "anna", password: "long enough" });
  await anna("POST", "/api/admin/users", { username: "ben", password: "ben password" });
  await ben("POST", "/api/login", { username: "ben", password: "ben password" });
  // Ben's calendar stands in for iCloud.
  const benLib = (await ben("GET", "/api/me")).data.libraries.find(
    (l: { app: string }) => l.app === "calendar",
  ).id;
  const benCal = (await ben("GET", `/api/calendar/${benLib}`)).data.calendars[0].id;
  await ben("POST", `/api/calendar/${benLib}/event`, {
    calendar: benCal,
    summary: "Ben's dentist",
    start: "2024-06-03T08:00:00Z",
    end: "2024-06-03T09:00:00Z",
  });
  const appPassword = (await ben("POST", "/api/me/app-passwords", { name: "Anna's Allod" })).data
    .password as string;

  const lib = (await anna("GET", "/api/me")).data.libraries.find(
    (l: { app: string }) => l.app === "calendar",
  ).id;
  expect(
    (await anna("GET", `/api/calendar/${lib}/accounts`)).data.presets.map(
      (p: { label: string }) => p.label,
    ),
  ).toContain("iCloud");
  const wrong = await anna("POST", `/api/calendar/${lib}/accounts`, {
    name: "Ben",
    url: `${base}/`,
    username: "ben",
    password: "nope",
  });
  expect(wrong.status).toBe(400);
  expect(wrong.data.error).toMatch(/app password/);
  const added = await anna("POST", `/api/calendar/${lib}/accounts`, {
    name: "Ben",
    url: `${base}/`,
    username: "ben",
    password: appPassword,
    every: 30,
  });
  expect(added.status).toBe(200);
  expect(added.text).not.toContain(appPassword);
  await server.context.idle();

  const listed = (await anna("GET", `/api/calendar/${lib}/accounts`)).data.accounts;
  expect(listed[0]).toMatchObject({
    name: "Ben",
    hasPassword: true,
    lastError: null,
    job: { status: "done" },
  });
  expect(JSON.stringify(listed)).not.toContain(appPassword);
  expect(
    await readFile(join(work, "data", "users", "anna", "calendar", "accounts.toml"), "utf8"),
  ).not.toContain(appPassword);
  const cals = (await anna("GET", `/api/calendar/${lib}`)).data.calendars as {
    id: string;
    source?: string;
  }[];
  const mirrored = cals.find((c) => c.source === "Ben");
  expect(mirrored).toBeDefined();
  const events = (
    await anna(
      "GET",
      `/api/calendar/${lib}/events?from=2024-06-01T00:00:00Z&to=2024-07-01T00:00:00Z`,
    )
  ).data.events;
  expect(events.map((e: { summary: string }) => e.summary)).toEqual(["Ben's dentist"]);
  // Read only here.
  const mine = await anna("POST", `/api/calendar/${lib}/event`, {
    calendar: mirrored?.id,
    summary: "Mine",
    start: "2024-06-04T08:00:00Z",
    end: "2024-06-04T09:00:00Z",
  });
  expect(mine.status).toBe(403);
  // Only admins may use a server that isn't https.
  await anna("POST", "/api/admin/users", { username: "cleo", password: "cleo password" });
  const cleo = client();
  await cleo("POST", "/api/login", { username: "cleo", password: "cleo password" });
  const cleoLib = (await cleo("GET", "/api/me")).data.libraries.find(
    (l: { app: string }) => l.app === "calendar",
  ).id;
  const plain = await cleo("POST", `/api/calendar/${cleoLib}/accounts`, {
    url: `${base}/`,
    username: "ben",
    password: appPassword,
  });
  expect(plain.data.error).toMatch(/https/);
  // Removed: the calendar stays, now Anna's own to change.
  expect((await anna("DELETE", `/api/calendar/${lib}/accounts/Ben`)).status).toBe(200);
  const after = (await anna("GET", `/api/calendar/${lib}`)).data.calendars as {
    id: string;
    source?: string;
  }[];
  expect(after.find((c) => c.id === mirrored?.id)?.source).toBeUndefined();
  expect(server.context.vault.has(server.context.davSecret(lib, "Ben"))).toBe(false);
});
