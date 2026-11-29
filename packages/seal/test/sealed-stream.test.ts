import { generateHybridIdentity, identityToRecipient } from "age-encryption";
import { beforeAll, describe, expect, it } from "vitest";
import { CHUNK, encryptBytes, parseRange, SealedStream, sealedStreamUrl } from "../src/index.ts";

let identity: string;
let sealed: Uint8Array;
const plain = new Uint8Array(5 * CHUNK + 321).map((_, i) => (i * 13) & 255);

beforeAll(async () => {
  identity = await generateHybridIdentity();
  sealed = await encryptBytes([await identityToRecipient(identity)], plain);
});

/** A server that serves the age file with ranges, like Allod's file routes. */
function server(log: string[] = []): typeof fetch {
  return (async (_input: string | URL | Request, init?: RequestInit) => {
    const range = new Headers(init?.headers).get("range") ?? "";
    log.push(range);
    const m = /^bytes=(\d+)-(\d+)$/.exec(range);
    if (!m) return new Response(sealed as Uint8Array<ArrayBuffer>, { status: 200 });
    const start = Number(m[1]);
    const end = Math.min(Number(m[2]), sealed.length - 1);
    return new Response(sealed.slice(start, end + 1) as Uint8Array<ArrayBuffer>, {
      status: 206,
      headers: { "content-range": `bytes ${start}-${end}/${sealed.length}`, etag: '"v1"' },
    });
  }) as typeof fetch;
}

const base = "https://allod.example";
const url = sealedStreamUrl("/api/files/1/file?path=x/abc.age", "Holiday video.mp4", "video/mp4");

describe("the service worker's sealed streams", () => {
  it("answers ranges with plain bytes and the plain size", async () => {
    const log: string[] = [];
    let key: string | undefined = identity;
    const handler = new SealedStream({ identity: async () => key, fetch: server(log) });
    expect(url).toMatch(/^\/sealed-stream\/Holiday%20video\.mp4\?src=/);
    expect(SealedStream.handles(new URL(url, base))).toBe(true);

    const res = await handler.respond(
      new Request(base + url, { headers: { range: `bytes=${CHUNK * 2}-${CHUNK * 2 + 99}` } }),
    );
    expect(res.status).toBe(206);
    expect(res.headers.get("content-range")).toBe(
      `bytes ${CHUNK * 2}-${CHUNK * 2 + 99}/${plain.length}`,
    );
    expect(res.headers.get("content-type")).toBe("video/mp4");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(
      plain.slice(CHUNK * 2, CHUNK * 2 + 100),
    );

    // The header is read once; then one request per range.
    log.length = 0;
    const tail = await handler.respond(
      new Request(base + url, { headers: { range: "bytes=-10" } }),
    );
    expect(new Uint8Array(await tail.arrayBuffer())).toEqual(plain.slice(-10));
    expect(log).toHaveLength(1);

    const whole = await handler.respond(new Request(base + url));
    expect(whole.status).toBe(200);
    expect(whole.headers.get("content-length")).toBe(String(plain.length));
    expect(new Uint8Array(await whole.arrayBuffer())).toEqual(plain);

    const bad = await handler.respond(
      new Request(base + url, { headers: { range: `bytes=${plain.length + 5}-` } }),
    );
    expect(bad.status).toBe(416);

    // Locked: nothing is decrypted.
    key = undefined;
    const locked = await handler.respond(new Request(base + url));
    expect(locked.status).toBe(423);
  });

  it("refuses other origins and someone else's files", async () => {
    const handler = new SealedStream({ identity: async () => identity, fetch: server() });
    for (const src of ["//evil.example/x", "/\\evil.example/x", "https://evil.example/x"]) {
      const evil = `${base}/sealed-stream/x?src=${encodeURIComponent(src)}`;
      expect((await handler.respond(new Request(evil))).status).toBe(400);
    }
    const stranger = new SealedStream({
      identity: async () => generateHybridIdentity(),
      fetch: server(),
    });
    expect((await stranger.respond(new Request(base + url))).status).toBe(403);
  });

  it("shows only pictures, video and sound; anything that could run is a download", async () => {
    const handler = new SealedStream({ identity: async () => identity, fetch: server() });
    for (const type of [
      "text/html",
      "image/svg+xml",
      "application/javascript",
      "video/mp4,text/html",
      "",
    ]) {
      const u = sealedStreamUrl("/api/files/1/file?path=x/abc.age", "page.html", type);
      const res = await handler.respond(new Request(base + u));
      expect(res.headers.get("content-type")).toBe("application/octet-stream");
      expect(res.headers.get("content-disposition")).toMatch(/^attachment/);
      expect(res.headers.get("content-security-policy")).toContain("sandbox");
      await res.body?.cancel();
    }
    const pic = await handler.respond(
      new Request(
        base + sealedStreamUrl("/api/files/1/file?path=x/abc.age", "a.jpg", "image/jpeg"),
      ),
    );
    expect(pic.headers.get("content-type")).toBe("image/jpeg");
    expect(pic.headers.get("content-disposition")).toBeNull();
    await pic.body?.cancel();
  });

  it("parses ranges", () => {
    expect(parseRange(null, 100)).toBeUndefined();
    expect(parseRange("bytes=0-", 100)).toEqual([0, 100]);
    expect(parseRange("bytes=10-19", 100)).toEqual([10, 20]);
    expect(parseRange("bytes=90-200", 100)).toEqual([90, 100]);
    expect(parseRange("bytes=-5", 100)).toEqual([95, 100]);
    expect(parseRange("bytes=100-", 100)).toBe("bad");
    expect(parseRange("bytes=0-1,5-6", 100)).toBeUndefined();
  });
});
