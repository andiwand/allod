// What folders show of others over WebDAV, and the folders by label.

import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { serve } from "../src/serve.ts";

let work: string;
let base: string;
let server: Awaited<ReturnType<typeof serve>>;
let cookie = "";
let password = "";

const anna = {
  async call(method: string, path: string, body?: unknown) {
    const res = await fetch(base + path, {
      method,
      headers: {
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...(method !== "GET" ? { "x-allod": "1" } : {}),
        ...(cookie ? { cookie } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const set = res.headers.get("set-cookie");
    if (set) cookie = set.split(";")[0] ?? "";
    return { status: res.status, data: (await res.json()) as Record<string, unknown> };
  },
};

beforeAll(async () => {
  const logs: string[] = [];
  work = await mkdtemp(join(tmpdir(), "allod-dav-places-"));
  server = await serve({
    port: 0,
    host: "127.0.0.1",
    dataDir: join(work, "data"),
    webDir: join(work, "no-web"),
    log: (line) => logs.push(line),
  });
  base = `http://127.0.0.1:${server.port}`;
  const code = /code (\d{6})/.exec(logs.join("\n"))?.[1];
  await anna.call("POST", "/api/setup", { code, username: "anna", password: "long enough" });
  const made = await anna.call("POST", "/api/me/app-passwords", { name: "Laptop" });
  password = made.data.password as string;
});

afterAll(async () => {
  await server.close();
  await rm(work, { recursive: true, force: true });
});

async function dav(
  method: string,
  path: string,
  options: { body?: string; headers?: Record<string, string> } = {},
) {
  const res = await fetch(base + path, {
    method,
    headers: {
      authorization: `Basic ${Buffer.from(`anna:${password}`).toString("base64")}`,
      ...options.headers,
    },
    ...(options.body !== undefined ? { body: options.body } : {}),
  });
  return { status: res.status, headers: res.headers, text: await res.text() };
}

/** The hrefs in a multistatus answer, decoded. */
const hrefs = (xml: string) =>
  [...xml.matchAll(/<D:href>([^<]*)<\/D:href>/g)].map((m) => decodeURIComponent(m[1] ?? ""));

const at = (path: string) => `/dav/My%20files/${path.split("/").map(encodeURIComponent).join("/")}`;
const root = () => join(work, "data", "users", "anna", "files");
const read = (path: string) => readFile(join(root(), path), "utf8").catch(() => undefined);
const list = async (path: string) =>
  hrefs((await dav("PROPFIND", at(path), { headers: { depth: "1" } })).text)
    .slice(1)
    .map((h) => h.slice("/dav/My files/".length));
const to = (path: string, headers = {}) => ({
  headers: { destination: base + at(path), ...headers },
});
let id = 0;
const show = (path: string, folder: string) =>
  anna.call("POST", `/api/files/${id}/places`, { paths: [path], to: folder });

it("lists them, and reads and writes the thing itself", async () => {
  const places = (await anna.call("GET", "/api/files")).data.places as {
    id: number;
    kind: string;
  }[];
  id = places.find((p) => p.kind === "files")?.id ?? 0;
  for (const [path, text] of [
    ["S/Taxes/Invoice.txt", "one"],
    ["S/Taxes/2024/Return.txt", "return"],
    ["S/Other/Invoice.txt", "other"],
    ["S/Club/Minutes.txt", "minutes"],
  ] as const) {
    await mkdir(join(root(), path, ".."), { recursive: true });
    await writeFile(join(root(), path), text);
  }
  for (const path of ["S/Taxes/Invoice.txt", "S/Other/Invoice.txt", "S/Taxes/2024"])
    expect((await show(path, "S/Club")).status).toBe(200);
  // Two of a name get different ones, the same each time.
  expect((await list("S/Club")).sort()).toEqual([
    "S/Club/2024/",
    "S/Club/Invoice (2).txt",
    "S/Club/Invoice.txt",
    "S/Club/Minutes.txt",
  ]);
  expect((await dav("GET", at("S/Club/Invoice (2).txt"))).text).toBe("one");
  expect(await list("S/Club/2024")).toEqual(["S/Club/2024/Return.txt"]);
  expect((await dav("GET", at("S/Club/2024/Return.txt"))).text).toBe("return");
  expect((await dav("PUT", at("S/Club/Invoice (2).txt"), { body: "two" })).status).toBe(204);
  expect(await read("S/Taxes/Invoice.txt")).toBe("two");
  expect(await read("S/Club/Invoice (2).txt")).toBeUndefined();
  // Saved by a temporary file put in its place.
  await dav("PUT", at("S/Club/save.tmp"), { body: "three" });
  expect((await dav("MOVE", at("S/Club/save.tmp"), to("S/Club/Invoice (2).txt"))).status).toBe(204);
  expect(await read("S/Taxes/Invoice.txt")).toBe("three");
  // Or by deleting it first.
  expect((await dav("DELETE", at("S/Club/Invoice (2).txt"))).status).toBe(204);
  expect(await read("S/Taxes/Invoice.txt")).toBe("three");
  expect((await dav("PUT", at("S/Club/Invoice (2).txt"), { body: "four" })).status).toBe(204);
  expect(await read("S/Taxes/Invoice.txt")).toBe("four");
  expect(await list("S/Club")).toHaveLength(4);
});

it("never touches what is in a shown folder, nor puts anything over it", async () => {
  for (const [method, path] of [
    ["DELETE", "S/Club/2024/Return.txt"],
    ["PUT", "S/Club/2024/Return.txt"],
    ["PUT", "S/Club/2024/new.txt"],
    ["MKCOL", "S/Club/2024/new"],
  ] as const)
    expect(
      (await dav(method, at(path), method === "PUT" ? { body: "x" } : {})).status,
      `${method} ${path}`,
    ).toBe(403);
  expect((await dav("MOVE", at("S/Club/2024/Return.txt"), to("S/Club/x.txt"))).status).toBe(403);
  for (const method of ["MOVE", "COPY"]) {
    expect((await dav(method, at("S/Club/Minutes.txt"), to("S/Club/2024"))).status).toBe(403);
    expect((await dav(method, at("S/Other"), to("S/Club/2024"))).status).toBe(403);
    expect((await dav(method, at("S/Club/Minutes.txt"), to("S/Club/2024/m.txt"))).status).toBe(403);
  }
  expect(await read("S/Taxes/2024/Return.txt")).toBe("return");
  expect(await read("S/Club/Minutes.txt")).toBe("minutes");
  // Two folders that show each other: no way down without end.
  await show("S/Club", "S/Taxes/2024");
  expect(await list("S/Club/2024")).toEqual(["S/Club/2024/Return.txt"]);
  expect(await list("S/Taxes/2024/Club")).not.toContain("S/Taxes/2024/Club/2024/");
});

it("moves only which folder shows it, and takes out only the entry", async () => {
  expect((await dav("MOVE", at("S/Club/Invoice.txt"), to("S/Club/Bill.txt"))).status).toBe(403);
  expect((await dav("MOVE", at("S/Club/Invoice.txt"), to("S/Taxes/Invoice.txt"))).status).toBe(412);
  await dav("MKCOL", at("S/Desk"));
  expect((await dav("MOVE", at("S/Club/Invoice.txt"), to("S/Desk/Invoice.txt"))).status).toBe(201);
  expect(await list("S/Desk")).toEqual(["S/Desk/Invoice.txt"]);
  expect(await read("S/Other/Invoice.txt")).toBe("other");
  expect((await dav("DELETE", at("S/Club/2024"))).status).toBe(204);
  expect(await read("S/Taxes/2024/Return.txt")).toBe("return");
  // The thing itself moved into a folder that shows it: there once.
  expect(
    (await dav("MOVE", at("S/Other/Invoice.txt"), to("S/Desk/Invoice.txt"))).status,
  ).toBeLessThan(300);
  expect(await read("S/Desk/Invoice.txt")).toBe("other");
  expect(await list("S/Desk")).toEqual(["S/Desk/Invoice.txt"]);
  // A copy is a file of its own.
  await dav("COPY", at("S/Club/Invoice.txt"), to("S/Desk/Copy.txt"));
  await dav("PUT", at("S/Desk/Copy.txt"), { body: "copy" });
  expect(await read("S/Taxes/Invoice.txt")).toBe("four");
});
