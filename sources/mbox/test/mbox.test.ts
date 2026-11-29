import { once } from "node:events";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MailLibrary } from "@allod/mail-server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mail, mbox } from "../../../apps/mail/server/test/fixtures.ts";
import { folderOfMbox, importMbox, mboxFlags, readMbox } from "../src/index.ts";

let work: string;
beforeAll(async () => {
  work = await mkdtemp(join(tmpdir(), "allod-mbox-"));
});
afterAll(async () => {
  await rm(work, { recursive: true, force: true });
});

const gmail = (labels: string, m: Parameters<typeof mail>[0]) =>
  mail({
    ...m,
    headers: {
      "X-GM-THRID": "1595826345284893329",
      "X-Gmail-Labels": labels,
      "Delivered-To": "jonas@gmail.com",
      ...(m.headers ?? {}),
    },
  });

async function takeout(): Promise<string> {
  const dir = join(work, "Takeout", "Mail");
  await mkdir(dir, { recursive: true });
  const file = join(dir, "All mail Including Spam and Trash.mbox");
  await writeFile(
    file,
    mbox([
      { bytes: gmail("Inbox,Important,Opened", { id: "1@g", subject: "Welcome" }) },
      { bytes: gmail("Sent,Opened", { id: "2@g", subject: "Re: Welcome", inReplyTo: "1@g" }) },
      {
        bytes: gmail('"Work/Projects",Unread,Starred', {
          id: "3@g",
          subject: "Plan",
          text: "Line one\nFrom here on it gets tricky\n>From the quoted part\nEnd",
        }),
      },
      { bytes: gmail("Archived,Opened", { id: "4@g", subject: "Old" }) },
      // Not mail: garbage between two separators.
      { bytes: Buffer.from("\u0000\u0001 garbage that is no mail\n") },
      // The same message twice in one file (Gmail exports duplicates sometimes).
      { bytes: gmail("Inbox,Important,Opened", { id: "1@g", subject: "Welcome" }) },
    ]),
  );
  return file;
}

describe("reading mbox", () => {
  it("splits at From lines after an empty line and unescapes >From", async () => {
    const text = mbox([
      { bytes: mail({ id: "a@x", text: "From the start\nhello" }) },
      { bytes: mail({ id: "b@x", text: "bye" }) },
    ]);
    const out = [];
    // Tiny chunks: lines across chunk borders.
    async function* chunks() {
      for (let i = 0; i < text.length; i += 7) yield text.subarray(i, i + 7);
    }
    for await (const m of readMbox(chunks())) out.push(m);
    expect(out).toHaveLength(2);
    expect(out[0]?.bytes.toString()).toContain("\nFrom the start\nhello\n");
    expect(out[0]?.bytes.toString().endsWith("hello\n")).toBe(true);
    expect(out[0]?.received?.toISOString()).toBe("2020-07-27T06:02:55.000Z");
  });

  it("reads flags from Status, X-Status and X-Mozilla-Status", () => {
    expect(
      mboxFlags(
        new Map([
          ["status", "RO"],
          ["x-status", "AF"],
        ]),
      ),
    ).toEqual({ flags: "FRS", known: true });
    expect(mboxFlags(new Map([["x-mozilla-status", "0005"]]))).toEqual({
      flags: "FS",
      known: true,
    });
    expect(mboxFlags(new Map([["status", "O"]]))).toEqual({ flags: "", known: true });
    expect(mboxFlags(new Map())).toEqual({ flags: "", known: false });
  });

  it("names folders after the files", () => {
    expect(folderOfMbox("Takeout/Mail/Inbox.mbox")).toBe("INBOX");
    expect(folderOfMbox("Exports/Work.mbox/mbox")).toBe("Work");
    expect(folderOfMbox("Thunderbird/Sent")).toBe("Sent");
  });
});

describe("importing Google Takeout's Mail", () => {
  let lib: MailLibrary;
  let file: string;
  beforeAll(async () => {
    lib = await MailLibrary.open(join(work, "archive"));
    file = await takeout();
  });

  it("puts each message in one folder by its labels, keeps labels and read state", async () => {
    const s = await importMbox(lib, [file]);
    expect(s).toMatchObject({
      account: "jonas@gmail.com",
      messages: 6,
      added: 4,
      duplicates: 1,
      damaged: 1,
    });
    expect(s.folders).toEqual({ INBOX: 1, Sent: 1, "Work/Projects": 1, Archive: 1 });
    const all = lib.messages({ limit: 100 });
    const by = (subject: string) => all.find((m) => m.subject === subject);
    expect(by("Welcome")).toMatchObject({ folder: "INBOX", seen: true, labels: ["Important"] });
    expect(by("Plan")).toMatchObject({
      folder: "Work/Projects",
      seen: false,
      flagged: true,
      labels: ["Work/Projects"],
    });
    expect(by("Re: Welcome")?.thread).toBe(by("Welcome")?.thread);
    // ">From " came back as "From "; the message's own lines are as they were.
    const plan = await lib.message(by("Plan")?.uid as string);
    expect(plan?.text).toContain("\nFrom here on it gets tricky\n>From the quoted part\n");
    const account = await readFile(join(lib.root, "jonas@gmail.com", "account.toml"), "utf8");
    expect(account).toContain('kind = "mbox"');
    expect(account).not.toMatch(/^password/m);
    expect(account).toContain('source = "import"');
  });

  it("adds nothing the second time", async () => {
    const s = await importMbox(lib, [join(work, "Takeout")], { account: "jonas@gmail.com" });
    expect(s).toMatchObject({ added: 0, duplicates: 5, damaged: 1 });
    expect(lib.count()).toBe(4);
  });

  it("streams a large file: memory holds one message, not the file", async () => {
    // About 120 MB of mail, each message 1 MB.
    const big = join(work, "big.mbox");
    const out = createWriteStream(big);
    const body = "x".repeat(75);
    const lines = Array.from({ length: 13_000 }, () => body).join("\n");
    for (let i = 0; i < 120; i++) {
      const m = mbox([{ bytes: mail({ id: `big${i}@x`, subject: `Big ${i}`, text: lines }) }]);
      if (!out.write(m)) await once(out, "drain");
    }
    out.end();
    await once(out, "finish");
    let read = 0;
    const stream = createReadStream(big, { highWaterMark: 1 << 20 });
    stream.on("data", (c) => {
      read += c.length;
    });
    let first = 0;
    let count = 0;
    for await (const _m of readMbox(stream)) {
      if (count === 0) first = read;
      count++;
    }
    expect(count).toBe(120);
    expect(read).toBeGreaterThan(100e6);
    // The first message came after a few MB, not after the whole file.
    expect(first).toBeLessThan(5e6);
    const into = await MailLibrary.open(join(work, "big-archive"));
    const s = await importMbox(into, [big], { account: "big" });
    expect(s.added).toBe(120);
    expect((await readdir(join(into.root, "big", "big", "cur"))).length).toBe(120);
    into.close();
  });
});

describe("review fixes", () => {
  it("skips a message too large to be one, and reads the next", async () => {
    const small = mail({ id: "small@x", subject: "Small" });
    const big = mail({ id: "big@x", subject: "Big", text: "y".repeat(5000) });
    // One line of 3000 bytes split over many chunks: copied once, then dropped.
    const huge = Buffer.from(`From a Mon Jul 27 06:02:55 2020\nSubject: x\n\n${"z".repeat(3000)}`);
    const file = Buffer.concat([
      mbox([{ bytes: big }]),
      huge,
      Buffer.from("\n\n"),
      mbox([{ bytes: small }]),
    ]);
    async function* chunks() {
      for (let i = 0; i < file.length; i += 100) yield file.subarray(i, i + 100);
    }
    const out = [];
    for await (const m of readMbox(chunks(), { maxBytes: 2000 })) out.push(m);
    expect(out.map((m) => m.tooLarge ?? false)).toEqual([true, true, false]);
    expect(out[2]?.bytes.toString()).toContain("Subject: Small");
  });
});
