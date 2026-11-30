import { describe, expect, it } from "vitest";
import { joinPieces } from "../src/upload.ts";

describe("joinPieces", () => {
  it("moves on over what joins up, and keeps the rest sorted and merged", () => {
    expect(joinPieces(0, [], [[8, 16]])).toEqual({ received: 0, ahead: [[8, 16]] });
    expect(
      joinPieces(
        0,
        [[8, 16]],
        [
          [24, 32],
          [16, 24],
        ],
      ),
    ).toEqual({ received: 0, ahead: [[8, 32]] });
    expect(joinPieces(0, [[8, 32]], [[0, 8]])).toEqual({ received: 32, ahead: [] });
    // Pieces sent again overlap what is there.
    expect(
      joinPieces(
        16,
        [[24, 40]],
        [
          [4, 20],
          [30, 36],
        ],
      ),
    ).toEqual({ received: 20, ahead: [[24, 40]] });
  });
});

describe("upload", () => {
  it("sends a few pieces at once, in any order, and tries a lost one again", async () => {
    const { upload } = await import("../src/upload.ts");
    const size = 40 * 1024 * 1024 + 123;
    const source = new Uint8Array(size);
    for (let i = 0; i < size; i += 4096) source[i] = (i / 4096) % 251;
    // A server that answers in any order and drops one connection.
    const stored = new Uint8Array(size);
    let state = { received: 0, ahead: [] as [number, number][] };
    let open = 0;
    let most = 0;
    let dropped = false;
    const real = globalThis.fetch;
    globalThis.fetch = (async (_path: string, init: RequestInit) => {
      const [, a, b] = /bytes (\d+)-(\d+)\//.exec(
        (init.headers as Record<string, string>)["content-range"] ?? "",
      ) as RegExpExecArray;
      const start = Number(a);
      const end = Number(b) + 1;
      open++;
      most = Math.max(most, open);
      try {
        await new Promise((r) => setTimeout(r, 5 + ((start / 1024) % 37)));
        if (start === 8 * 1024 * 1024 && !dropped) {
          dropped = true;
          throw new TypeError("network");
        }
        stored.set(init.body as Uint8Array, start);
        state = joinPieces(state.received, state.ahead, [[start, end]]);
        return new Response(JSON.stringify({ upload: { id: "u", name: "f", size, ...state } }), {
          headers: { "content-type": "application/json" },
        });
      } finally {
        open--;
      }
    }) as typeof fetch;
    try {
      const seen: number[] = [];
      const done = await upload(
        { name: "f", size, lastModified: 0, slice: (s, e) => source.slice(s, e) },
        { id: "u", name: "f", size, received: 0 },
        (n) => seen.push(n),
      );
      expect(done.received).toBe(size);
      expect(Buffer.from(stored).equals(Buffer.from(source))).toBe(true);
      expect(most).toBeGreaterThan(1);
      expect(most).toBeLessThanOrEqual(4);
      expect(seen.at(-1)).toBe(size);
    } finally {
      globalThis.fetch = real;
    }
  });
});
