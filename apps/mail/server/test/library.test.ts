import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  deliver,
  fingerprint,
  flagsFromImap,
  gmailPlacement,
  listMessages,
  MailLibrary,
  parseName,
  parseSearch,
  safeFolderName,
  setFlags,
  splitLabels,
  threads,
} from "../src/index.ts";
import { mail, PNG } from "./fixtures.ts";

let work: string;
beforeAll(async () => {
  work = await mkdtemp(join(tmpdir(), "allod-mail-"));
});
afterAll(async () => {
  await rm(work, { recursive: true, force: true });
});

describe("Maildir", () => {
  it("writes through tmp/ into cur/, flags in the name, the arrival as the file's time", async () => {
    const dir = join(work, "md", "INBOX");
    const at = new Date("2020-02-03T04:05:06Z");
    const { unique, name } = await deliver(dir, mail({}), { flags: "SF", received: at });
    expect(name).toBe(`${unique}:2,FS`);
    expect(await readdir(join(dir, "tmp"))).toEqual([]);
    expect(await readdir(join(dir, "cur"))).toEqual([name]);
    const { stat } = await import("node:fs/promises");
    expect((await stat(join(dir, "cur", name))).mtime.toISOString()).toBe(at.toISOString());
    expect(parseName(name)).toEqual({ unique, flags: "FS" });
    expect(parseName("1.2.host!2,SR")).toEqual({ unique: "1.2.host", flags: "RS" });
    expect(parseName("plainname")).toEqual({ unique: "plainname", flags: "" });
  });

  it("reads new/ too, and moves a message there to cur/ when its flags change", async () => {
    const dir = join(work, "md", "INBOX");
    await writeFile(join(dir, "new", "123.M1.other"), mail({ subject: "from another program" }));
    const list = await listMessages(dir);
    expect(list.map((m) => m.part).sort()).toEqual(["cur", "new"]);
    const moved = await setFlags(dir, "new/123.M1.other", "S");
    expect(moved).toBe("cur/123.M1.other:2,S");
    expect(await readdir(join(dir, "new"))).toEqual([]);
  });

  it("makes folder names safe but readable", () => {
    expect(safeFolderName("Sent Items")).toBe("Sent Items");
    expect(safeFolderName("cur")).toBe("_cur");
    expect(safeFolderName(".hidden")).toBe("_.hidden");
    expect(safeFolderName("_x")).toBe("__x");
    expect(safeFolderName("Work: 2019/Q1")).toBe("Work_ 2019_Q1");
    expect(flagsFromImap(["\\Seen", "\\Answered", "$Junk"])).toBe("RS");
  });
});

describe("Gmail labels", () => {
  it("puts a message in one folder and keeps its labels", () => {
    expect(splitLabels('Inbox,Important,"Work, old",Opened,Category Updates')).toEqual([
      "Inbox",
      "Important",
      "Work, old",
      "Opened",
      "Category Updates",
    ]);
    expect(gmailPlacement(["Inbox", "Important", "Work", "Opened"])).toEqual({
      folder: "INBOX",
      flags: "S",
      labels: ["Important", "Work"],
      readKnown: true,
    });
    expect(gmailPlacement(["Work/Projects", "Unread", "Starred"]).folder).toBe("Work/Projects");
    expect(gmailPlacement(["Archived", "Opened"]).folder).toBe("Archive");
    expect(gmailPlacement(["\\Sent", "\\Important"]).folder).toBe("Sent");
  });
});

describe("the archive", () => {
  let lib: MailLibrary;
  let root: string;
  beforeAll(async () => {
    root = join(work, "archive");
    lib = await MailLibrary.open(root);
    await lib.saveAccount({ name: "jonas@example.org", source: "import" });
  });

  it("starts with allod.toml and an index in .allod/", async () => {
    expect(await readFile(join(root, "allod.toml"), "utf8")).toContain("Mail archive");
    expect(await readdir(join(root, ".allod"))).toContain("index.sqlite");
  });

  it("stores a message once, also from another folder, and never one deleted", async () => {
    const bytes = mail({ id: "once@x", subject: "Once" });
    const first = await lib.add("jonas@example.org", "INBOX", bytes, { flags: "S" });
    expect(first.status).toBe("added");
    expect((await lib.add("jonas@example.org", "INBOX", bytes)).status).toBe("duplicate");
    // Gmail adds headers on the way: still the same message.
    const withLabels = Buffer.concat([Buffer.from("X-Gmail-Labels: Inbox\n"), bytes]);
    expect((await lib.add("jonas@example.org", "Archive", withLabels)).status).toBe("duplicate");
    expect(fingerprint(withLabels)).toBe(fingerprint(bytes));
    expect(await lib.delete([first.uid as string])).toBe(1);
    expect((await lib.add("jonas@example.org", "INBOX", bytes)).status).toBe("deleted");
    const deleted = await readFile(join(root, "deleted.jsonl"), "utf8");
    expect(JSON.parse(deleted.trim())).toMatchObject({
      messageId: "once@x",
      account: "jonas@example.org",
    });
    expect(
      (await lib.add("jonas@example.org", "INBOX", Buffer.from("not mail at all"))).status,
    ).toBe("damaged");
  });

  it("indexes who, what, when and attachments", async () => {
    await lib.add(
      "jonas@example.org",
      "INBOX",
      mail({
        id: "photos@x",
        from: "Mara Lind <mara@example.net>",
        subject: "Photos from the lake",
        date: "Sat, 17 Aug 2024 18:00:00 +0200",
        text: "Here they are. Zürich was lovely.",
        attachments: [{ name: "lake.png", type: "image/png", content: PNG }],
      }),
    );
    const [m] = lib.messages({ folder: "INBOX", limit: 1 });
    expect(m).toMatchObject({
      subject: "Photos from the lake",
      from: { name: "Mara Lind", address: "mara@example.net" },
      date: "2024-08-17T16:00:00.000Z",
      attachments: 1,
      seen: false,
    });
    expect(m?.snippet).toContain("Here they are");
    const detail = await lib.message(m?.uid as string);
    expect(detail?.attachmentList).toEqual([
      { part: 0, name: "lake.png", type: "image/png", size: PNG.length, inline: false },
    ]);
    const a = await lib.attachment(m?.uid as string, 0);
    expect(Buffer.from(a?.bytes ?? []).equals(PNG)).toBe(true);
  });

  it("threads by Message-ID, In-Reply-To and References, in any order", async () => {
    const acc = "jonas@example.org";
    // The reply to the reply comes first.
    await lib.add(
      acc,
      "INBOX",
      mail({
        id: "c@t",
        subject: "Re: Re: Lunch",
        inReplyTo: "b@t",
        references: ["a@t", "b@t"],
        date: "Tue, 02 Jul 2024 12:00:00 +0200",
      }),
    );
    await lib.add(
      acc,
      "INBOX",
      mail({ id: "a@t", subject: "Lunch", date: "Mon, 01 Jul 2024 09:00:00 +0200" }),
    );
    await lib.add(
      acc,
      "Sent",
      mail({
        id: "b@t",
        subject: "Re: Lunch",
        inReplyTo: "a@t",
        date: "Mon, 01 Jul 2024 11:00:00 +0200",
      }),
    );
    // No ids to go by: a reply by subject only.
    await lib.add(
      acc,
      "INBOX",
      mail({ id: "", subject: "Bike", date: "Wed, 03 Jul 2024 08:00:00 +0200", text: "Sell?" }),
    );
    await lib.add(
      acc,
      "INBOX",
      mail({ id: "", subject: "AW: Bike", date: "Wed, 03 Jul 2024 09:00:00 +0200", text: "Yes" }),
    );
    await lib.settle();
    const c = lib.search("subject:lunch").find((m) => m.subject === "Re: Re: Lunch");
    const thread = lib.thread(c?.uid as string);
    expect(thread.map((m) => m.subject)).toEqual(["Lunch", "Re: Lunch", "Re: Re: Lunch"]);
    expect(thread.map((m) => m.folder)).toEqual(["INBOX", "Sent", "INBOX"]);
    const bike = lib.search("subject:bike");
    expect(new Set(bike.map((m) => m.thread)).size).toBe(1);
    expect(bike[0]?.threadSize).toBe(2);
    expect(
      threads([
        { id: 1, account: "a", messageId: "x", inReplyTo: null, refs: null, subject: "Invoice" },
        { id: 2, account: "a", messageId: "y", inReplyTo: null, refs: null, subject: "Invoice" },
      ]).get(1),
    ).not.toBe(threads([]).get(2));
  });

  it("searches with operators", async () => {
    expect(lib.search("lake").map((m) => m.subject)).toEqual(["Photos from the lake"]);
    expect(lib.search("zurich").length).toBe(1);
    expect(lib.search("from:mara").length).toBe(1);
    expect(lib.search("from:mara@example.net").length).toBe(1);
    expect(lib.search("from:anna subject:lunch").length).toBe(3);
    expect(lib.search("to:jonas lake").length).toBe(1);
    expect(lib.search("has:attachment").map((m) => m.subject)).toEqual(["Photos from the lake"]);
    expect(lib.search("after:2024-08-01").length).toBe(1);
    expect(lib.search("before:2024-07-02 subject:lunch").length).toBe(2);
    expect(lib.search("is:unread lake").length).toBe(1);
    expect(lib.search("in:sent").map((m) => m.subject)).toEqual(["Re: Lunch"]);
    expect(lib.search('subject:"from the lake"').length).toBe(1);
    expect(lib.search("nothing-like-this")).toEqual([]);
    expect(lib.search('"unbalanced')).toEqual([]);
    expect(parseSearch("from:a 10:30").match).toBe('sender : "a"* AND "10 30"*');
  });

  it("marks read and flagged in the file's name", async () => {
    const [m] = lib.search("lake");
    const after = await lib.setFlags(m?.uid as string, { seen: true, flagged: true });
    expect(after).toMatchObject({ seen: true, flagged: true });
    const names = await readdir(join(root, "jonas@example.org", "INBOX", "cur"));
    expect(names.some((n) => n.startsWith(m?.uid as string) && n.endsWith(":2,FS"))).toBe(true);
    await lib.setFlags(m?.uid as string, { flagged: false });
    expect(lib.search("is:flagged")).toEqual([]);
  });

  it("follows the folders when other programs change them, and rebuilds from the files", async () => {
    const dir = join(root, "jonas@example.org", "INBOX", "cur");
    const [m] = lib.search("lake");
    const name = (await readdir(dir)).find((n) => n.startsWith(m?.uid as string)) as string;
    // A mail program marks it unread and moves it to Archive/2024.
    await mkdir(join(root, "jonas@example.org", "Archive", "2024", "cur"), { recursive: true });
    await mkdir(join(root, "jonas@example.org", "Archive", "2024", "new"), { recursive: true });
    await mkdir(join(root, "jonas@example.org", "Archive", "2024", "tmp"), { recursive: true });
    await rename(
      join(dir, name),
      join(root, "jonas@example.org", "Archive", "2024", "cur", `${m?.uid}:2,`),
    );
    const count = await lib.refresh();
    expect(lib.search("lake")[0]).toMatchObject({ folder: "Archive/2024", seen: false });
    const folders = await lib.folders();
    expect(folders.map((f) => f.path)).toEqual(["INBOX", "Sent", "Archive", "Archive/2024"]);
    expect(folders.find((f) => f.path === "Archive/2024")).toMatchObject({
      name: "2024",
      depth: 1,
      total: 1,
      unread: 1,
    });
    lib.close();
    await rm(join(root, ".allod"), { recursive: true });
    lib = await MailLibrary.open(root);
    expect(lib.count()).toBe(count);
    expect(lib.search("subject:lunch").length).toBe(3);
    const c = lib.search("subject:lunch").find((x) => x.subject === "Lunch");
    expect(lib.thread(c?.uid as string).length).toBe(3);
    expect(
      (await lib.add("jonas@example.org", "INBOX", mail({ id: "once@x", subject: "Once" }))).status,
    ).toBe("deleted");
  });

  it("shows HTML as a page: inline images in place, no refresh, remote content noted", async () => {
    await lib.add(
      "jonas@example.org",
      "INBOX",
      mail({
        id: "html@x",
        subject: "Newsletter",
        html: '<meta http-equiv="refresh" content="0;url=https://tracker.example/x"><p>Hi <img src="cid:logo@x"> <img src="https://tracker.example/pixel.gif"></p>',
        attachments: [{ name: "logo.png", type: "image/png", content: PNG, cid: "logo@x" }],
      }),
    );
    const [m] = lib.search("newsletter");
    expect(m?.attachments).toBe(0);
    const detail = await lib.message(m?.uid as string);
    expect(detail).toMatchObject({ hasHtml: true, remoteContent: true });
    const page = (await lib.page(m?.uid as string)) as string;
    expect(page).toContain("data:image/png;base64,");
    expect(page).not.toContain("cid:logo@x");
    expect(page).not.toMatch(/http-equiv="refresh"/);
    expect(page).toContain('<base target="_blank">');
  });

  it("keeps labels beside the mail and lists them", async () => {
    const r = await lib.add(
      "jonas@example.org",
      "INBOX",
      mail({ id: "label@x", subject: "Tagged" }),
      {
        labels: ["Work", "Important"],
      },
    );
    expect(lib.labels().find((l) => l.label === "Work")).toMatchObject({ total: 1 });
    expect(lib.messages({ label: "Work" }).map((m) => m.uid)).toEqual([r.uid]);
    expect(lib.search("label:work").length).toBe(1);
    const text = await readFile(join(root, "jonas@example.org", "labels.jsonl"), "utf8");
    expect(text).toContain('"labels":["Work","Important"]');
  });

  it("pages newest first", async () => {
    const all = lib.messages({ limit: 1000 });
    const first = lib.messages({ limit: 3 });
    const last = first.at(-1);
    const next = lib.messages({
      limit: 3,
      after: { dateMs: Date.parse(last?.date as string), uid: last?.uid as string },
    });
    expect([...first, ...next].map((m) => m.uid)).toEqual(all.slice(0, 6).map((m) => m.uid));
  });
});

describe("review fixes", () => {
  it("names a message by the time now when its date can't be read", async () => {
    const dir = join(work, "md-dates", "INBOX");
    for (const received of [new Date("nonsense"), new Date("1900-01-01T00:00:00Z")]) {
      const { name } = await deliver(dir, mail({}), { received });
      expect(name).toMatch(/^\d{10}\.M\d+Q\d+R[0-9a-f]{8}\.allod:2,$/);
    }
  });

  it("keeps other programs' keywords and separator when flags change", async () => {
    const dir = join(work, "md-keywords", "INBOX");
    await deliver(dir, mail({}));
    await writeFile(join(dir, "cur", "1.M1.other:2,Sab"), mail({}));
    expect(await setFlags(dir, "cur/1.M1.other:2,Sab", "FS")).toBe("cur/1.M1.other:2,FSab");
    await writeFile(join(dir, "cur", "2.M2.win!2,S"), mail({}));
    expect(await setFlags(dir, "cur/2.M2.win!2,S", "")).toBe("cur/2.M2.win!2,");
  });

  it("keeps out deleted mail per account, the fingerprint written before the file goes", async () => {
    const lib = await MailLibrary.open(join(work, "deleted-per-account"));
    const bytes = mail({ id: "shared@example.org" });
    const a = await lib.add("a@example.org", "INBOX", bytes);
    expect((await lib.add("b@example.org", "INBOX", bytes)).status).toBe("added");
    expect(await lib.delete([a.uid as string, a.uid as string])).toBe(1);
    const log = await readFile(join(lib.root, "deleted.jsonl"), "utf8");
    expect(log.trim().split("\n")).toHaveLength(1);
    expect((await lib.add("a@example.org", "INBOX", bytes)).status).toBe("deleted");
    lib.close();
    // After a restart too; another account's copy is untouched and can come again.
    const again = await MailLibrary.open(lib.root);
    expect((await again.add("a@example.org", "INBOX", bytes)).status).toBe("deleted");
    expect((await again.add("b@example.org", "INBOX", bytes)).status).toBe("duplicate");
    expect((await again.add("c@example.org", "INBOX", bytes)).status).toBe("added");
    again.close();
  });
});
