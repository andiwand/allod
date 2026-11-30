// The Mail API: accounts (the password stored encrypted, never sent back), sync, reading,
// the message page's sandbox, search, flags, deleting, imports, and who may see what.

import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mail, mbox, PNG } from "../../apps/mail/server/test/fixtures.ts";
import { writeZip } from "../../sources/google-takeout/test/fixtures.ts";
import { FakeServer } from "../../sources/imap/test/fake.ts";
import { detect } from "../src/detect.ts";
import { serve } from "../src/serve.ts";

let work: string;
let base: string;
let server: Awaited<ReturnType<typeof serve>>;
const logs: string[] = [];
const imap = new FakeServer();
const PASSWORD = "abcd efgh ijkl mnop";
imap.password = PASSWORD;

beforeAll(async () => {
  work = await mkdtemp(join(tmpdir(), "allod-mail-api-"));
  await mkdir(join(work, "import"), { recursive: true });
  imap.deliver(
    "INBOX",
    mail({
      id: "m1@x",
      subject: "Lake photos",
      from: "Mara <mara@example.net>",
      attachments: [
        { name: "lake.png", type: "image/png", content: PNG },
        { name: "notes.txt", type: "text/plain", content: Buffer.from("Bring towels") },
      ],
    }),
  );
  imap.deliver(
    "INBOX",
    mail({
      id: "m2@x",
      subject: "Newsletter",
      html: '<p>News <img src="https://tracker.example/p.gif"></p><script>alert(1)</script>',
    }),
    ["\\Seen"],
  );
  imap.deliver(
    "Invites",
    mail({
      id: "m4@x",
      from: "Office <office@example.org>",
      subject: "Invitation: Team lunch",
      attachments: [
        {
          name: "invite.ics",
          type: "text/calendar",
          content: Buffer.from(
            "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nMETHOD:REQUEST\r\nBEGIN:VEVENT\r\nUID:lunch@example.net\r\nDTSTART:20240710T110000Z\r\nDTEND:20240710T120000Z\r\nSUMMARY:Team lunch\r\nORGANIZER:mailto:mara@example.net\r\nATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:anna@example.org\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n",
          ),
        },
      ],
    }),
    ["\\Seen"],
  );
  imap.deliver(
    "Sent",
    mail({
      id: "m3@x",
      subject: "Re: Lake photos",
      inReplyTo: "m1@x",
      date: "Tue, 02 Jul 2024 10:00:00 +0200",
    }),
    ["\\Seen"],
  );
  server = await serve({
    port: 0,
    host: "127.0.0.1",
    dataDir: join(work, "data"),
    importRoots: [join(work, "import")],
    imap: imap.connect,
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

class Client {
  cookie = "";
  async call(method: string, path: string, body?: unknown) {
    const res = await fetch(base + path, {
      method,
      headers: {
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...(method !== "GET" ? { "x-allod": "1" } : {}),
        ...(this.cookie ? { cookie: this.cookie } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const set = res.headers.get("set-cookie");
    if (set) this.cookie = set.split(";")[0] ?? "";
    const type = res.headers.get("content-type") ?? "";
    const text = await res.text();
    return {
      status: res.status,
      text,
      // biome-ignore lint/suspicious/noExplicitAny: test data
      data: (type.includes("json") ? JSON.parse(text) : {}) as any,
      headers: res.headers,
    };
  }
}

const admin = new Client();
const anna = new Client();
const bob = new Client();
let lib = 0;
let bobLib = 0;

describe("mail", () => {
  it("gives every user a Mail archive", async () => {
    const code = /code (\d{6})/.exec(logs.join("\n"))?.[1];
    await admin.call("POST", "/api/setup", { code, username: "root", password: "long enough" });
    for (const [c, name] of [
      [anna, "anna"],
      [bob, "bob"],
    ] as const) {
      await admin.call("POST", "/api/admin/users", {
        username: name,
        password: `${name} password`,
      });
      await c.call("POST", "/api/login", { username: name, password: `${name} password` });
    }
    const me = await anna.call("GET", "/api/me");
    const mine = me.data.libraries.find((l: { app: string }) => l.app === "mail");
    expect(mine).toMatchObject({ name: "Mail", role: "owner" });
    expect(mine.path).toBe(join(work, "data", "users", "anna", "mail"));
    lib = mine.id;
    bobLib = (await bob.call("GET", "/api/me")).data.libraries.find(
      (l: { app: string }) => l.app === "mail",
    ).id;
  });

  it("refuses a wrong password in plain words", async () => {
    const r = await anna.call("POST", `/api/mail/${lib}/accounts`, {
      address: "anna@example.org",
      host: "imap.example.org",
      port: 993,
      user: "anna@example.org",
      password: "wrong",
    });
    expect(r.status).toBe(400);
    expect(r.data.error).toMatch(/app password/);
  });

  it("adds an account: the password is kept encrypted on the server and never sent back", async () => {
    const r = await anna.call("POST", `/api/mail/${lib}/accounts`, {
      address: "anna@example.org",
      host: "IMAP.example.org",
      port: 993,
      tls: true,
      user: "anna@example.org",
      password: PASSWORD,
      every: 15,
    });
    expect(r.status).toBe(200);
    expect(r.text).not.toContain(PASSWORD);
    expect(r.data.account).toMatchObject({
      name: "anna@example.org",
      hasPassword: true,
      imap: { host: "imap.example.org", every: 15 },
    });
    await server.context.idle();
    const list = await anna.call("GET", `/api/mail/${lib}/accounts`);
    expect(list.text).not.toContain(PASSWORD);
    expect(list.data.accounts[0]).toMatchObject({ lastError: null, job: { status: "done" } });
    expect(list.data.accounts[0].lastSync).toBeTruthy();
    // Not in the data folder; in the config folder only encrypted, under a key only the server reads.
    const toml = await readFile(
      join(work, "data", "users", "anna", "mail", "anna@example.org", "account.toml"),
      "utf8",
    );
    expect(toml).not.toContain(PASSWORD);
    const state = await readFile(join(work, "config", "state.sqlite"));
    expect(state.includes(Buffer.from(PASSWORD))).toBe(false);
    expect((await stat(join(work, "config", "secret.key"))).mode & 0o777).toBe(0o600);
    expect(server.context.vault.get(server.context.mailSecret(lib, "anna@example.org"))).toBe(
      PASSWORD,
    );
    const again = await anna.call("POST", `/api/mail/${lib}/accounts`, {
      address: "anna@example.org",
      host: "imap.example.org",
      user: "anna@example.org",
      password: PASSWORD,
    });
    expect(again.status).toBe(409);
  });

  it("lists folders, messages and threads", async () => {
    const f = await anna.call("GET", `/api/mail/${lib}/folders`);
    expect(f.data.folders.map((x: { path: string }) => x.path)).toEqual([
      "INBOX",
      "Sent",
      "Invites",
    ]);
    expect(f.data).toMatchObject({ total: 4, unread: 1 }); // with the invitation in Invites
    const inbox = await anna.call(
      "GET",
      `/api/mail/${lib}/messages?account=anna%40example.org&folder=INBOX`,
    );
    expect(inbox.data.messages.map((m: { subject: string }) => m.subject).sort()).toEqual([
      "Lake photos",
      "Newsletter",
    ]);
    const unread = await anna.call("GET", `/api/mail/${lib}/messages?filter=unread`);
    expect(unread.data.messages).toHaveLength(1);
    const lake = inbox.data.messages.find((m: { subject: string }) => m.subject === "Lake photos");
    expect(lake.threadSize).toBe(2);
    const thread = await anna.call("GET", `/api/mail/${lib}/thread?m=${lake.uid}`);
    expect(thread.data.messages.map((m: { subject: string }) => m.subject)).toEqual([
      "Lake photos",
      "Re: Lake photos",
    ]);
    const one = await anna.call("GET", `/api/mail/${lib}/message?m=${lake.uid}`);
    expect(one.data.message.attachmentList.map((a: { name: string }) => a.name)).toEqual([
      "lake.png",
      "notes.txt",
    ]);
    const img = await anna.call("GET", `/api/mail/${lib}/attachment?m=${lake.uid}&part=0`);
    expect(img.headers.get("content-type")).toBe("image/png");
    expect(img.headers.get("content-security-policy")).toContain("sandbox");
    const txt = await anna.call("GET", `/api/mail/${lib}/attachment?m=${lake.uid}&part=1`);
    expect(txt.headers.get("content-disposition")).toContain("attachment");
    expect(txt.text).toBe("Bring towels");
    const raw = await anna.call("GET", `/api/mail/${lib}/raw?m=${lake.uid}`);
    expect(raw.text).toContain("Message-ID: <m1@x>");
    // All attachments as one zip.
    const offer = await anna.call("POST", `/api/mail/${lib}/zip`, { m: lake.uid });
    const zip = await fetch(base + offer.data.url, { headers: { cookie: anna.cookie } });
    expect(zip.headers.get("content-disposition")).toContain("Lake%20photos.zip");
    const bytes = Buffer.from(await zip.arrayBuffer());
    expect(bytes.subarray(0, 4).toString("latin1")).toBe("PK\x03\x04");
    expect(bytes.includes(Buffer.from("lake.png"))).toBe(true);
    expect(bytes.includes(Buffer.from("Bring towels"))).toBe(true);
  });

  it("sends the stored password only to the server it was given for", async () => {
    const path = `/api/mail/${lib}/accounts/anna%40example.org`;
    const before = imap.logins;
    for (const change of [
      { host: "evil.example.net" },
      { tls: false },
      { port: 143 },
      { user: "x" },
    ]) {
      const r = await anna.call("PATCH", path, change);
      expect(r.status).toBe(400);
      expect(r.data.error).toMatch(/password again/);
    }
    expect(imap.logins).toBe(before);
    // How often needs no password, and keeps the stored one.
    const often = await anna.call("PATCH", path, { every: 30 });
    expect(often.status).toBe(200);
    expect(often.data.account.imap).toMatchObject({ host: "imap.example.org", every: 30 });
    const back = await anna.call("PATCH", path, { every: 15 });
    expect(back.status).toBe(200);
    // A name no account can have is simply not there.
    for (const name of ["..", ".allod", "a%00b"])
      expect((await anna.call("PATCH", `/api/mail/${lib}/accounts/${name}`, {})).status).toBe(404);
  });

  it("serves only plain picture, video and audio types inline", async () => {
    const ctx = server.context;
    const archive = await ctx.mailLibrary(ctx.state.libraryById(lib) as never);
    const added = await archive.add(
      "trick@example.org",
      "INBOX",
      mail({
        id: "trick@x",
        attachments: [
          { name: "a.mp4", type: "video/x,text/html", content: Buffer.from("<b>x</b>") },
        ],
      }),
    );
    const r = await anna.call("GET", `/api/mail/${lib}/attachment?m=${added.uid}&part=0`);
    expect(r.headers.get("content-type")).toBe("application/octet-stream");
    expect(r.headers.get("content-disposition")).toContain("attachment");
    await archive.removeAccount("trick@example.org", { mail: true });
  });

  it("shows HTML mail in a sandbox that runs no scripts and loads no remote images", async () => {
    const [news] = (await anna.call("GET", `/api/mail/${lib}/search?q=newsletter`)).data.messages;
    const detail = await anna.call("GET", `/api/mail/${lib}/message?m=${news.uid}`);
    expect(detail.data.message).toMatchObject({ hasHtml: true, remoteContent: true });
    const page = await anna.call("GET", `/api/mail/${lib}/page?m=${news.uid}`);
    const csp = page.headers.get("content-security-policy") ?? "";
    expect(csp).toMatch(/^sandbox /);
    expect(csp).not.toContain("allow-scripts");
    expect(csp).not.toContain("script-src");
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("img-src data:;");
    expect(page.headers.get("x-frame-options")).toBe("SAMEORIGIN");
    expect(page.text).toContain("tracker.example");
    const shown = await anna.call("GET", `/api/mail/${lib}/page?m=${news.uid}&images=1`);
    expect(shown.headers.get("content-security-policy")).toContain("img-src data: https:;");
    expect(shown.headers.get("content-security-policy")).not.toContain("script-src");
  });

  it("searches with operators", async () => {
    const q = async (s: string) =>
      (
        await anna.call("GET", `/api/mail/${lib}/search?q=${encodeURIComponent(s)}`)
      ).data.messages.map((m: { subject: string }) => m.subject);
    expect(await q("from:mara")).toEqual(["Lake photos"]);
    expect((await q("has:attachment")).sort()).toEqual(["Invitation: Team lunch", "Lake photos"]);
    expect(await q("subject:lake in:sent")).toEqual(["Re: Lake photos"]);
    expect(await q("towels")).toEqual(["Lake photos"]);
  });

  it("marks read and flagged, and deletes for good", async () => {
    const [lake] = (await anna.call("GET", `/api/mail/${lib}/search?q=from:mara`)).data.messages;
    const r = await anna.call("POST", `/api/mail/${lib}/flags`, {
      uids: [lake.uid],
      seen: true,
      flagged: true,
    });
    expect(r.data.messages[0]).toMatchObject({ seen: true, flagged: true });
    const del = await anna.call("POST", `/api/mail/${lib}/delete`, { uids: [lake.uid] });
    expect(del.data.deleted).toBe(1);
    // The next sync doesn't bring it back.
    await anna.call("POST", `/api/mail/${lib}/accounts/anna%40example.org/sync`);
    await server.context.idle();
    expect((await anna.call("GET", `/api/mail/${lib}/search?q=from:mara`)).data.messages).toEqual(
      [],
    );
  });

  it("keeps other people out", async () => {
    for (const path of [
      `/api/mail/${lib}/folders`,
      `/api/mail/${lib}/accounts`,
      `/api/mail/${lib}/messages`,
      `/api/mail/${lib}/search?q=lake`,
    ])
      expect((await bob.call("GET", path)).status).toBe(404);
    expect((await bob.call("POST", `/api/mail/${lib}/delete`, { uids: ["x"] })).status).toBe(404);
    expect(
      (await bob.call("POST", `/api/mail/${lib}/accounts/anna%40example.org/sync`)).status,
    ).toBe(404);
    expect((await bob.call("GET", `/api/mail/${bobLib}/folders`)).data.folders).toEqual([]);
    // Not a mail archive at all.
    const photos = (await anna.call("GET", "/api/me")).data.libraries.find(
      (l: { app: string }) => l.app === "photos",
    );
    expect((await anna.call("GET", `/api/mail/${photos.id}/folders`)).status).toBe(404);
  });

  it("imports Google Takeout's Mail, dropped as a .zip", async () => {
    const box = mbox([
      {
        bytes: mail({
          id: "t1@g",
          subject: "From Takeout",
          headers: { "X-Gmail-Labels": "Inbox,Opened", "Delivered-To": "anna@gmail.com" },
        }),
      },
      {
        bytes: mail({
          id: "t2@g",
          subject: "Labelled",
          headers: { "X-Gmail-Labels": "Trips,Unread", "Delivered-To": "anna@gmail.com" },
        }),
      },
    ]);
    const zip = await writeZip(
      new Map([
        ["Takeout/Mail/All mail Including Spam and Trash.mbox", box],
        ["Takeout/archive_browser.html", Buffer.from("<html>")],
      ]),
      join(work, "import", "takeout-mail.zip"),
    );
    expect((await detect(zip)).kinds).toEqual(["mbox"]);
    const kinds = await anna.call("GET", "/api/imports/kinds");
    expect(kinds.data.kinds.map((k: { id: string }) => k.id)).toContain("mbox");
    expect(kinds.data.kinds.map((k: { id: string }) => k.id)).not.toContain("mail-sync");
    const adminLib = (await admin.call("GET", "/api/me")).data.libraries.find(
      (l: { app: string }) => l.app === "mail",
    );
    const job = await admin.call("POST", "/api/jobs", {
      libraryId: adminLib.id,
      kind: "mbox",
      paths: [zip],
    });
    expect(job.status).toBe(200);
    await server.context.idle();
    const done = (await admin.call("GET", "/api/jobs")).data.jobs.find(
      (j: { id: number }) => j.id === job.data.job.id,
    );
    expect(done).toMatchObject({
      status: "done",
      summary: { account: "anna@gmail.com", added: 2 },
    });
    const f = await admin.call("GET", `/api/mail/${adminLib.id}/folders`);
    expect(f.data.folders.map((x: { path: string }) => x.path)).toEqual(["INBOX", "Trips"]);
    expect(f.data.labels).toEqual([
      { account: "anna@gmail.com", label: "Trips", total: 1, unread: 1 },
    ]);
  });

  it("forgets an account's password when it is removed; its mail stays", async () => {
    const r = await anna.call("DELETE", `/api/mail/${lib}/accounts/anna%40example.org`);
    expect(r.status).toBe(200);
    expect(server.context.vault.has(server.context.mailSecret(lib, "anna@example.org"))).toBe(
      false,
    );
    const list = await anna.call("GET", `/api/mail/${lib}/accounts`);
    expect(list.data.accounts[0]).toMatchObject({
      name: "anna@example.org",
      imap: null,
      source: "folder",
    });
    expect(
      existsSync(join(work, "data", "users", "anna", "mail", "anna@example.org", "INBOX")),
    ).toBe(true);
  });

  it("syncs accounts when they are due", async () => {
    const ctx = server.context;
    await anna.call("POST", `/api/mail/${lib}/accounts`, {
      host: "imap.example.org",
      user: "anna2@example.org",
      password: PASSWORD,
      every: 5,
    });
    await ctx.idle();
    expect(await ctx.syncDueMail()).toBe(0);
    expect(await ctx.syncDueMail(Date.now() + 6 * 60_000)).toBe(1);
    // Queued once only.
    expect(await ctx.syncDueMail(Date.now() + 6 * 60_000)).toBe(0);
    await ctx.idle();
    // Only the newest sync of each account stays in the job list (two accounts synced twice).
    const jobs = (await anna.call("GET", "/api/jobs")).data.jobs.filter(
      (j: { kind: string }) => j.kind === "mail-sync",
    );
    expect(jobs.filter((j: { status: string }) => j.status === "done")).toHaveLength(2);
  });
});

describe("invitations", () => {
  it("adds an invitation a message carries to the calendar", async () => {
    const found = await anna.call(
      "GET",
      `/api/mail/${lib}/search?q=${encodeURIComponent("Team lunch")}`,
    );
    const m = found.data.messages.find((x: { subject: string }) =>
      x.subject.includes("Team lunch"),
    );
    expect(m).toBeDefined();
    const notCal = await anna.call("POST", `/api/mail/${lib}/to-calendar`, { m: m.uid, part: 5 });
    expect(notCal.status).toBe(404);
    const added = await anna.call("POST", `/api/mail/${lib}/to-calendar`, { m: m.uid, part: 0 });
    expect(added.status).toBe(200);
    expect(added.data.added).toBe(1);
    const events = await anna.call(
      "GET",
      `/api/calendar/${added.data.library}/events?from=2024-07-01T00:00:00Z&to=2024-08-01T00:00:00Z`,
    );
    expect(events.data.events.map((e: { summary: string }) => e.summary)).toEqual(["Team lunch"]);
    // Again: updated, not doubled.
    expect(
      (await anna.call("POST", `/api/mail/${lib}/to-calendar`, { m: m.uid, part: 0 })).data.updated,
    ).toBe(1);
  });
});

describe("encrypted mail", () => {
  it("encrypts the archive; with the key on the server it reads as before, without it shows only when", async () => {
    const { keyPairFromWords, lockIdentity, newRecoveryWords } = await import("@allod/seal");
    const pair = await keyPairFromWords(newRecoveryWords());
    const locked = await lockIdentity(pair.identity, "a long passphrase", { workFactor: 10 });
    await anna.call("PUT", "/api/keys", {
      recipient: pair.recipient,
      identity: Buffer.from(locked).toString("base64"),
    });
    const before = (await anna.call("GET", `/api/mail/${lib}/messages`)).data.messages.length;
    expect(before).toBeGreaterThan(0);
    // Bob may not change it.
    expect(
      (await bob.call("POST", `/api/mail/${lib}/encryption`, { everything: true })).status,
    ).toBe(404);
    const on = await anna.call("POST", `/api/mail/${lib}/encryption`, { everything: true });
    expect(on.data.everything).toBe(true);
    expect(on.data.job).toBeTruthy();
    await server.context.idle();
    const state = (await anna.call("GET", `/api/mail/${lib}/encryption`)).data;
    expect(state).toMatchObject({ everything: true, plain: 0, encrypted: before, open: false });
    expect(state.recipients).toEqual([pair.recipient]);

    // Without the key: when, where, flags; nothing they say.
    const shut = (await anna.call("GET", `/api/mail/${lib}/messages`)).data.messages;
    expect(shut).toHaveLength(before);
    expect(
      shut.every((m: { locked?: boolean; subject: string }) => m.locked && m.subject === ""),
    ).toBe(true);
    expect((await anna.call("GET", `/api/mail/${lib}/search?q=towels`)).data.messages).toEqual([]);
    expect((await anna.call("GET", `/api/mail/${lib}/message?m=${shut[0].uid}`)).status).toBe(423);
    expect((await anna.call("GET", `/api/mail/${lib}/raw?m=${shut[0].uid}`)).status).toBe(423);
    const root = join(work, "data", "users", "anna", "mail");
    const { readdir } = await import("node:fs/promises");
    for (const e of await readdir(root, { withFileTypes: true, recursive: true })) {
      if (!e.isFile()) continue;
      const text = (await readFile(join(e.parentPath, e.name))).toString("latin1");
      expect(text.includes("Bring towels"), e.name).toBe(false);
      expect(text.includes("Lake photos"), e.name).toBe(false);
    }

    // New mail is encrypted as it comes (a sync and an import add it this way).
    const library = server.context.state.libraries().find((l) => l.id === lib);
    const archive = await server.context.mailLibrary(library as NonNullable<typeof library>);
    await archive.add(
      "anna@example.org",
      "INBOX",
      mail({ id: "enc1@x", subject: "Encrypted lighthouse", text: "the keeper" }),
    );
    await archive.settle();
    expect((await anna.call("GET", `/api/mail/${lib}/messages`)).data.messages).toHaveLength(
      before + 1,
    );

    // The key given to the server (unlocking with "decrypt on the server"): all as before.
    await anna.call("POST", "/api/keys/session", { identity: pair.identity });
    const open = (await anna.call("GET", `/api/mail/${lib}/messages`)).data.messages;
    expect(open.some((m: { subject: string }) => m.subject === "Lake photos")).toBe(true);
    expect(
      open.every((m: { encrypted?: boolean; locked?: boolean }) => m.encrypted && !m.locked),
    ).toBe(true);
    const found = (await anna.call("GET", `/api/mail/${lib}/search?q=keeper`)).data.messages;
    expect(found.map((m: { subject: string }) => m.subject)).toEqual(["Encrypted lighthouse"]);
    const lake = open.find((m: { subject: string }) => m.subject === "Lake photos");
    const detail = await anna.call("GET", `/api/mail/${lib}/message?m=${lake.uid}`);
    expect(detail.data.message.attachmentList.map((a: { name: string }) => a.name)).toContain(
      "notes.txt",
    );
    const att = await anna.call("GET", `/api/mail/${lib}/attachment?m=${lake.uid}&part=1`);
    expect(att.text).toBe("Bring towels");
    const everywhere = await anna.call("GET", "/api/search?q=keeper");
    expect(everywhere.data.mail[0]?.hits.map((m: { subject: string }) => m.subject)).toEqual([
      "Encrypted lighthouse",
    ]);
    // Forgotten: shut again.
    await anna.call("DELETE", "/api/keys/session");
    expect((await anna.call("GET", `/api/mail/${lib}/search?q=keeper`)).data.messages).toEqual([]);
    expect((await anna.call("GET", "/api/search?q=keeper")).data.mail).toEqual([]);
  });
});
