import { describe, expect, it } from "vitest";
import { androidGuides } from "../src/guides/android.ts";
import {
  advance,
  type Context,
  current,
  expand,
  hintsFor,
  pickPhone,
  type RemoteStat,
} from "../src/guides/engine.ts";

const whatsapp = androidGuides.find((g) => g.id === "android-whatsapp");
const signal = androidGuides.find((g) => g.id === "android-signal");
if (!whatsapp || !signal) throw new Error("guides missing");

const WA = "/sdcard/Android/media/com.whatsapp/WhatsApp/Databases";

function ctx(over: Partial<Context> & { files?: Record<string, number> } = {}): Context {
  const files = over.files ?? {};
  return {
    phones: [],
    phone: { id: "p", state: "ready", model: "Pixel" },
    vars: {},
    target: undefined,
    copied: false,
    startedAt: 1_000_000,
    now: 1_000_000,
    stat: async (path): Promise<RemoteStat | null> => {
      const mtime = files[path];
      return mtime === undefined ? null : { path, size: 1, mtime };
    },
    findDir: async (name) =>
      name === "SignalBackups" && files["/sdcard/SignalBackups"] ? "/sdcard/SignalBackups" : null,
    ...over,
  };
}

describe("guides", () => {
  it("wait for a phone", async () => {
    const done = new Set<string>();
    await advance(whatsapp, done, ctx({ phone: undefined }));
    expect(current(whatsapp, done)?.id).toBe("usb-debugging");
    await advance(whatsapp, done, ctx({ phone: { id: "p", state: "unauthorized", model: null } }));
    expect(current(whatsapp, done)?.id).toBe("allow");
  });

  it("skip what is already done", async () => {
    const done = new Set<string>();
    const c = ctx({ files: { [`${WA}/msgstore.db.crypt15`]: 1_000_000 - 600 } });
    await advance(whatsapp, done, c);
    // A backup ten minutes old is fresh; no folder chosen yet.
    expect(current(whatsapp, done)?.id).toBe("target");
  });

  it("wait for a fresh backup, and tell an old one", async () => {
    const done = new Set<string>();
    const files = { [`${WA}/msgstore.db.crypt15`]: 1_000_000 - 86_400 };
    await advance(whatsapp, done, ctx({ files }));
    expect(current(whatsapp, done)?.id).toBe("whatsapp-fresh");
    // WhatsApp writes it now.
    files[`${WA}/msgstore.db.crypt15`] = 1_000_100;
    await advance(whatsapp, done, ctx({ files, now: 1_000_100 }));
    expect(current(whatsapp, done)?.id).toBe("target");
  });

  it("show why a backup can't be read", async () => {
    const c = ctx({ files: { [`${WA}/msgstore.db.crypt14`]: 1 } });
    const done = new Set<string>();
    await advance(whatsapp, done, c);
    const step = current(whatsapp, done);
    expect(step?.id).toBe("whatsapp-e2e");
    if (!step) return;
    expect(await hintsFor(step, c)).toHaveLength(1);
  });

  it("find Signal's folder and copy from there", async () => {
    const c = ctx({ files: { "/sdcard/SignalBackups": 1_000_000 }, target: "/backup" });
    const done = new Set<string>();
    await advance(signal, done, c);
    expect(c.vars.signal).toBe("/sdcard/SignalBackups");
    expect(current(signal, done)?.id).toBe("copy");
    expect(expand(signal.copy[0] ?? "", c.vars)).toBe("/sdcard/SignalBackups");
  });

  it("fill in paths only when known", () => {
    expect(expand("{signal}/x", {})).toBeUndefined();
    expect(expand("/a/b", {})).toBe("/a/b");
  });

  it("pick the phone that is ready", () => {
    const a = { id: "a", state: "unauthorized" as const, model: null };
    const b = { id: "b", state: "ready" as const, model: "Pixel" };
    expect(pickPhone([a, b], undefined)?.id).toBe("b");
    expect(pickPhone([a, b], "a")?.id).toBe("a");
    expect(pickPhone([], undefined)).toBeUndefined();
  });
});
