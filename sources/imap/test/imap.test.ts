import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AccountConfig, MailLibrary } from "@allod/mail-server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mail } from "../../../apps/mail/server/test/fixtures.ts";
import { checkLogin, ImapError, localFolder, readSyncState, syncAccount } from "../src/index.ts";
import { FakeServer } from "./fake.ts";

let work: string;
beforeAll(async () => {
  work = await mkdtemp(join(tmpdir(), "allod-imap-"));
});
afterAll(async () => {
  await rm(work, { recursive: true, force: true });
});

const account = (name: string): AccountConfig => ({
  name,
  source: "imap",
  imap: { host: "imap.example.org", port: 993, tls: true, user: name, every: 15 },
});

describe("folders", () => {
  it("lays out the server's folders as folders on disk", () => {
    expect(localFolder({ path: "INBOX", delimiter: "/" })).toBe("INBOX");
    expect(localFolder({ path: "INBOX.Sent", delimiter: "." })).toBe("INBOX/Sent");
    expect(localFolder({ path: "Archive/2019", delimiter: "/" })).toBe("Archive/2019");
    expect(localFolder({ path: "[Gmail]/Sent Mail", delimiter: "/" })).toBe("[Gmail]/Sent Mail");
    expect(localFolder({ path: "cur", delimiter: "/" })).toBe("_cur");
  });
});

describe("syncing an IMAP account", () => {
  const server = new FakeServer();
  let lib: MailLibrary;
  const acc = account("jonas@example.org");
  const options = { connect: server.connect, retryDelays: [0] };

  beforeAll(async () => {
    lib = await MailLibrary.open(join(work, "a"));
    await lib.saveAccount(acc);
    server.folder("[Gmail]", { flags: ["\\Noselect"] });
    server.deliver("INBOX", mail({ id: "1@s", subject: "First" }), ["\\Seen"]);
    server.deliver("INBOX", mail({ id: "2@s", subject: "Second" }), []);
    server.deliver("Sent", mail({ id: "3@s", subject: "Re: First", inReplyTo: "1@s" }), ["\\Seen"]);
    server.deliver("Archive/2019", mail({ id: "4@s", subject: "Old" }), ["\\Seen", "\\Flagged"]);
    // The same message in two folders on the server: stored and downloaded once.
    server.deliver("Archive/2019", mail({ id: "1@s", subject: "First" }), ["\\Seen"]);
  });

  it("checks the login before an account is saved", async () => {
    await expect(
      checkLogin(
        { host: "imap.example.org", port: 993, tls: true, user: "x", password: "wrong" },
        server.connect,
      ),
    ).rejects.toThrow(/app password/);
    await expect(
      checkLogin(
        { host: "imap.example.org", port: 993, tls: true, user: "x", password: server.password },
        server.connect,
      ),
    ).resolves.toEqual({ gmail: false, folders: 4 });
  });

  it("copies every folder that holds mail, with its flags", async () => {
    const s = await syncAccount(lib, acc, server.password, options);
    expect(s).toMatchObject({ folders: 3, added: 4, duplicates: 1 });
    expect(server.downloads).toBe(4);
    const dirs = await readdir(join(lib.root, acc.name));
    expect(dirs.sort()).toEqual(["Archive", "INBOX", "Sent", "account.toml"]);
    const by = (subject: string) => lib.messages({ limit: 50 }).find((m) => m.subject === subject);
    expect(by("First")).toMatchObject({ folder: "INBOX", seen: true });
    expect(by("Second")).toMatchObject({ seen: false });
    expect(by("Old")).toMatchObject({ folder: "Archive/2019", seen: true, flagged: true });
    expect(by("Re: First")?.thread).toBe(by("First")?.thread);
    const names = await readdir(join(lib.root, acc.name, "Archive", "2019", "cur"));
    expect(names[0]).toMatch(/:2,FS$/);
    const state = await readSyncState(lib, acc.name);
    expect(state.lastError).toBeNull();
    expect(state.folders.INBOX).toMatchObject({ lastUid: 2 });
    expect(await readFile(join(lib.root, acc.name, "account.toml"), "utf8")).toContain(
      "gmail = false",
    );
  });

  it("then only fetches what is new, and follows flags changed on the server", async () => {
    server.deliver("INBOX", mail({ id: "5@s", subject: "Third" }), []);
    server.setFlags("INBOX", 2, ["\\Seen", "\\Answered"]);
    // Changed here, not on the server: stays as it is here.
    const old = lib.messages({ limit: 50 }).find((m) => m.subject === "Old");
    await lib.setFlags(old?.uid as string, { flagged: false });
    const before = server.downloads;
    const s = await syncAccount(lib, acc, server.password, options);
    expect(s).toMatchObject({ added: 1, updated: 1 });
    expect(server.downloads - before).toBe(1);
    const by = (subject: string) => lib.messages({ limit: 50 }).find((m) => m.subject === subject);
    expect(by("Second")).toMatchObject({ seen: true, answered: true });
    expect(by("Old")).toMatchObject({ flagged: false });
  });

  it("keeps mail that was deleted on the server, and never brings back what was deleted here", async () => {
    const inbox = server.folder("INBOX");
    inbox.messages = inbox.messages.filter((m) => m.uid !== 1);
    const third = lib.messages({ limit: 50 }).find((m) => m.subject === "Third");
    await lib.delete([third?.uid as string]);
    // The server numbers the folder anew: everything is looked at again.
    inbox.uidValidity = 9999n;
    const s = await syncAccount(lib, acc, server.password, options);
    expect(s.added).toBe(0);
    expect(s.deleted).toBe(1);
    const subjects = lib
      .messages({ limit: 50 })
      .map((m) => m.subject)
      .sort();
    expect(subjects).toEqual(["First", "Old", "Re: First", "Second"]);
  });

  it("goes on where it stopped when the connection breaks", async () => {
    for (let i = 0; i < 120; i++)
      server.deliver("Bulk", mail({ id: `bulk${i}@s`, subject: `Bulk ${i}` }), ["\\Seen"]);
    server.dropAfter = 70;
    const logins = server.logins;
    const s = await syncAccount(lib, acc, server.password, options);
    expect(server.logins - logins).toBe(2);
    expect(s.added).toBe(120);
    expect(lib.messages({ folder: "Bulk", limit: 500 })).toHaveLength(120);
    // A sync that gives up keeps what it has; the next one goes on from there.
    for (let i = 120; i < 200; i++)
      server.deliver("Bulk", mail({ id: `bulk${i}@s`, subject: `Bulk ${i}` }));
    server.dropAfter = 30;
    await expect(
      syncAccount(lib, acc, server.password, { ...options, attempts: 1 }),
    ).rejects.toThrow(/broke off/);
    expect((await readSyncState(lib, acc.name)).lastError).toMatch(/broke off/);
    expect(lib.messages({ folder: "Bulk", limit: 500 })).toHaveLength(120);
    await syncAccount(lib, acc, server.password, options);
    expect(lib.messages({ folder: "Bulk", limit: 500 })).toHaveLength(200);
  });

  it("asks again for a message the server sent nothing for, then skips it", async () => {
    for (let i = 0; i < 5; i++)
      server.deliver("Odd", mail({ id: `odd${i}@s`, subject: `Odd ${i}` }));
    const uids = server.folder("Odd").messages.map((m) => m.uid);
    server.emptyBodies.add(uids[1] as number);
    await syncAccount(lib, acc, server.password, options);
    expect(lib.messages({ folder: "Odd", limit: 50 })).toHaveLength(1);
    // The server sends it the next time: nothing is left behind.
    server.emptyBodies.clear();
    await syncAccount(lib, acc, server.password, options);
    expect(lib.messages({ folder: "Odd", limit: 50 })).toHaveLength(5);
    // One it never sends holds up the folder only for a few syncs.
    server.deliver("Odd", mail({ id: "never@s", subject: "Never" }));
    server.deliver("Odd", mail({ id: "after@s", subject: "After" }));
    server.emptyBodies.add(server.folder("Odd").messages.at(-2)?.uid as number);
    let s = await syncAccount(lib, acc, server.password, options);
    expect(s.added).toBe(0);
    await syncAccount(lib, acc, server.password, options);
    s = await syncAccount(lib, acc, server.password, options);
    expect(s).toMatchObject({ added: 1, damaged: 1 });
    expect(lib.messages({ folder: "Odd", limit: 50 })).toHaveLength(6);
  });

  it("says plainly when the password is wrong, and doesn't try again", async () => {
    const logins = server.logins;
    const error = await syncAccount(lib, acc, "nope", options).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ImapError);
    expect((error as ImapError).message).toMatch(/app password/);
    expect(server.logins).toBe(logins);
    expect((await readSyncState(lib, acc.name)).lastError).toMatch(/username or password/);
  });
});

describe("Gmail", () => {
  it("syncs All Mail once, with labels as labels", async () => {
    const server = new FakeServer();
    server.capabilities.add("X-GM-EXT-1");
    server.folder("INBOX");
    server.folder("[Gmail]", { flags: ["\\Noselect"] });
    server.folder("[Gmail]/All Mail", { specialUse: "\\All", flags: ["\\All"] });
    server.folder("[Gmail]/Sent Mail", { specialUse: "\\Sent" });
    server.deliver("INBOX", mail({ id: "g1@s", subject: "Hi" }), ["\\Seen"]);
    server.deliver(
      "[Gmail]/All Mail",
      mail({ id: "g1@s", subject: "Hi" }),
      ["\\Seen"],
      ["\\Inbox", "\\Important", "Family"],
    );
    server.deliver(
      "[Gmail]/All Mail",
      mail({ id: "g2@s", subject: "Sent one" }),
      ["\\Seen"],
      ["\\Sent"],
    );
    server.deliver(
      "[Gmail]/All Mail",
      mail({ id: "g3@s", subject: "Filed" }),
      [],
      ["Work/Clients"],
    );
    const lib = await MailLibrary.open(join(work, "g"));
    const acc = account("jonas@gmail.com");
    await lib.saveAccount(acc);
    const s = await syncAccount(lib, acc, server.password, { connect: server.connect });
    expect(s).toMatchObject({ folders: 1, added: 3 });
    expect(server.downloads).toBe(3);
    const by = (subject: string) => lib.messages({ limit: 50 }).find((m) => m.subject === subject);
    expect(by("Hi")).toMatchObject({ folder: "INBOX", labels: ["Important", "Family"] });
    expect(by("Sent one")).toMatchObject({ folder: "Sent" });
    expect(by("Filed")).toMatchObject({
      folder: "Work/Clients",
      labels: ["Work/Clients"],
      seen: false,
    });
    server.setFlags("[Gmail]/All Mail", 1, ["\\Seen"], ["\\Inbox", "Family", "Trip"]);
    const again = await syncAccount(lib, acc, server.password, { connect: server.connect });
    expect(again.updated).toBe(1);
    expect(by("Hi")?.labels).toEqual(["Family", "Trip"]);
    expect((await lib.account(acc.name))?.imap?.gmail).toBe(true);
  });
});

describe("review fixes", () => {
  it("gives a folder named only by delimiters a folder of its own", () => {
    expect(localFolder({ path: "/", delimiter: "/" })).toBe("__");
    expect(localFolder({ path: "..", delimiter: "." })).toBe("__");
    expect(localFolder({ path: "a/../b", delimiter: "/" })).toBe("a/__/b");
  });

  it("stops when the account is removed while it syncs", async () => {
    const server = new FakeServer();
    for (let i = 0; i < 120; i++)
      server.deliver("INBOX", mail({ id: `r${i}@s`, subject: `R ${i}` }), ["\\Seen"]);
    const lib = await MailLibrary.open(join(work, "removed"));
    const acc = account("gone@example.org");
    await lib.saveAccount(acc);
    let removed = false;
    const error = await syncAccount(lib, acc, server.password, {
      connect: server.connect,
      onProgress: (p) => {
        if (p.phase === "Copying mail" && !removed) {
          removed = true;
          void lib.removeAccount(acc.name, { mail: true });
        }
      },
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ImapError);
    expect(lib.messages({ limit: 500 })).toHaveLength(0);
    expect(await readdir(lib.root)).not.toContain(acc.name);
  });
});
