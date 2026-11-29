# Mail: archive layout

Draft, 2026-11-29. How the Mail archive keeps mail on disk. Mail is an archive: it copies mail
in from the services people keep using (over IMAP, or from an export) and makes it searchable;
it doesn't send, and it changes nothing on the mail server. How mail gets in is in
[`sources.md`](sources.md) (`imap`, `mbox`).

## Principles

- **Maildir**, the standard one-file-per-message format that mutt, Dovecot, mbsync, offlineimap,
  Claws, aerc and others read (Thunderbird imports it). Any of them can open the archive as it is.
- **Messages are never changed.** Each file holds the raw RFC 822 bytes as they came from the
  server or the export (an mbox's `>From ` escaping undone, nothing else). Read and flagged live
  in the file's name, as Maildir says.
- **Each message once** per account, whichever folder, label or source it came from.
- **An archive keeps what it has.** Mail deleted on the server stays here. Deleting in Allod is
  for good and remembered, so no later sync or import brings it back.
- **Everything can be rebuilt** from these files; `.allod/` holds caches (the index, sync state).

## Folders

```
mail/                                   the archive (any folder; users/<name>/mail on a server)
  allod.toml                            settings
  deleted.jsonl                         fingerprints of deleted mail
  anna@example.org/                     one folder per account, named after its address
    account.toml                        where its mail comes from (never a password)
    labels.jsonl                        Gmail's labels, by message
    INBOX/                              one Maildir per mail folder
      cur/1717230000.M412Q3Ra1b2c3d4.allod:2,S
      new/
      tmp/
    Sent/
    Archive/                            a folder that only holds folders has no cur/ of its own
      2019/
        cur/ new/ tmp/
  .allod/
    index.sqlite                        the index (see below)
    sources/imap/anna@example.org.json  sync state: per folder UIDVALIDITY, last UID, MODSEQ
    sources/imap/anna@example.org/      per folder: which UID is which message, flags as last seen
```

- **Folder names** are the server's, one directory per level ("INBOX.Sent" with delimiter "."
  is `INBOX/Sent`), made safe but readable: characters not allowed in file names on Windows,
  macOS or Linux become `_`, trailing dots and spaces go, and names that are Maildir's own
  (`cur`, `new`, `tmp`), start with a dot or with `_` get a `_` in front (the web app shows the
  name without it). Dovecot's Maildir++ layout (`.Sent`, `.Archive.2019` beside the inbox's
  `cur/`) is not read yet; mbsync and offlineimap write the nested layout used here.
- **Account folders** are named after the address, in lower case (`anna@example.org`); a folder
  of Maildirs put there by hand counts as an account too.
- Messages are **written** to `tmp/`, synced to disk, then moved to `cur/` with their flags.
  Mail other programs deliver to `new/` is read too; changing its flags moves it to `cur/`.

## File names

`<seconds>.M<micro>Q<counter>R<random>.allod:2,<flags>`: the time the message arrived (the
server's INTERNALDATE, the mbox `From ` line, else its Date header) in seconds, then what makes
the name unique, then `allod` in place of a host name (it tells who wrote the file and nothing
about the computer). The file's modification time is when it arrived, as mail programs expect.
The part before `:2,` is the message's **unique name**; it stays when flags change or the file
moves to another folder, and it is how the web app and the sync state refer to a message. Names
with `!2,` or `;2,` (where `:` can't be in file names) are read too.

Flags, in ASCII order:

| Letter | Meaning   | IMAP        |
| ------ | --------- | ----------- |
| `D`    | draft     | `\Draft`    |
| `F`    | flagged   | `\Flagged`  |
| `P`    | passed (forwarded) | – |
| `R`    | replied   | `\Answered` |
| `S`    | seen      | `\Seen`     |
| `T`    | trashed   | `\Deleted`  |

## `allod.toml`

```toml
[layout]
default_timezone = "Europe/Vienna"
```

## `account.toml`

```toml
source = "imap"                 # imap, import (mbox only) or folder (put there by hand)
address = "anna@example.org"

[imap]
host = "imap.example.org"
port = 993
tls = true                      # TLS from the start; false: STARTTLS where the server offers it
user = "anna@example.org"
every_minutes = 15              # 0: only when asked
gmail = false                   # found out at the first sync

[[imports]]
kind = "mbox"
file = "All mail Including Spam and Trash.mbox"
added = 41210
at = "2026-11-29T12:00:00.000Z"
```

**No password here.** The server keeps an account's password for its scheduled sync in its own
configuration folder (not the data folder): in `state.sqlite`, encrypted with AES-256-GCM under
`secret.key` (32 random bytes, made on first use, mode 0600), bound to the library and account.
It is never sent back to a browser. Whoever administers the server can still read it; the web
app says so. The command line's `allod mail sync` takes the password from
`ALLOD_MAIL_PASSWORD` or a prompt and keeps it nowhere.

## `labels.jsonl`

Gmail has labels, not folders: one message can be in the inbox and under "Work" at once. Each
message is kept once, in one folder, and its labels beside it, one JSON object per line; the
last line for a message counts:

```json
{"message":"1717230000.M412Q3Ra1b2c3d4.allod","labels":["Important","Work/Clients"]}
```

The folder a Gmail message goes to, from its labels: Inbox → `INBOX`, Sent → `Sent`, Drafts →
`Drafts`, Chat → `Chats`, Spam → `Spam`, Trash → `Trash`; else its first own label
(`Work/Clients` → `Work/Clients/`); else `Archive`. Kept as labels: the user's own, Important
and Gmail's categories ("Category Updates"). Takeout's Opened, Unread and Starred become the
`S` and `F` flags; Archived and the folder labels are not kept. Labels change with later syncs;
the folder a message is in doesn't.

## Dedupe

The same message is stored once per account, whichever folder or source it came from. Its
**fingerprint**: its Message-ID with its Date header; for mail without a Message-ID, its Date,
From and Subject with the bytes of its body. Headers a server adds on the way (Gmail's
`X-Gmail-Labels`, `X-GM-THRID`, `Delivered-To`) don't change it, so Takeout's copy and IMAP's
copy of a message are one. A sync skips downloading a message whose Message-ID the account
already has. Two accounts that both got a message keep it each.

## Deleting

Deleting in Allod removes the file for good; the message's fingerprint (with its Message-ID and
account) stays in `deleted.jsonl` at the archive root, one JSON object per line, so no sync or
import brings it back:

```json
{"fingerprint":"9f2c…","messageId":"abc@example.org","account":"anna@example.org","deletedAt":"…"}
```

Mail deleted on the server is **not** deleted here: the archive keeps what it has. (Mirroring
deletes, per account, is planned; see below.) Removing an account in the web app stops its sync
and forgets its password; its mail stays unless the user asks for it to go too.

## The index

`.allod/index.sqlite` (SQLite, rebuilt from the files at any time with `allod mail reindex`; on
open, new, renamed and gone files are picked up):

- `messages`: unique name, path, account, folder, size, flags, fingerprint, Message-ID,
  In-Reply-To, References, from, to and cc, subject, date, a snippet, the number of
  attachments, labels, thread, and whether it is encrypted (then only an outline; see
  "Encryption").
- `attachments`: per message its parts (name, type, size, whether shown inline by `cid:`); their
  bytes stay in the message.
- `fts`: FTS5 over subject, sender, recipients and text (the plain text, or the HTML's text),
  with attachment names and the text of attached text files; accents don't matter.

Messages are read with [postal-mime](https://github.com/postalsys/postal-mime) (MIT-0), which
takes bad mail without failing; what isn't mail at all (no header lines) is skipped and counted.

**Threads:** messages that name each other by Message-ID, In-Reply-To or References are one
thread, whatever order they came in (worked out for the whole archive after each sync or
import). Mail with none of these whose subject is a reply ("Re:", "AW:", "Fwd:" …) joins the
other mail of that subject in the same account.

**Search** finds words anywhere, each as the start of a word, and knows `from:`, `to:` (and
`cc:`), `subject:`, `has:attachment`, `is:unread`, `is:read`, `is:flagged`, `in:<folder>`,
`label:<label>`, `before:`, `after:` and `on:` (with `2019`, `2019-05` or `2019-05-01`; dates in
UTC). `"Quoted phrases"` stay together, also after an operator.

## Encryption

An archive can keep its mail encrypted (see [`encryption.md`](encryption.md)): `[encryption]
everything = true` in `allod.toml`, turned on in the web app (Encryption, under the accounts),
which also encrypts what is there, as a job.

- **Who for:** the archive's recipients, `.allod-keys/recipients.txt` (its owner's key).
- **The server encrypts.** It fetches mail and reads imports, so it sees each message as it
  comes, as before. It keeps only the encrypted file. Encrypting needs no key, so syncs go on
  while nobody is there.
- **A message** stays in its Maildir under its usual name (flags, folder, deleting all work as
  before), but the file is an age file of the raw message. Other mail programs can't read it.
- **What the server knows without a key:** when each message came (the name's seconds, the
  file's time), its folder, its flags, its size, Gmail's labels, and a fingerprint (in the
  account's `sealed.jsonl`, `{"message", "fingerprint"}` per line) so the same mail isn't
  stored twice. Whoever has a copy of a message can tell whether it is in the archive.
- **The index on disk** keeps only that outline for an encrypted message (no subject, people,
  text or attachment names; not in the search index). What the index needs of each (who, what,
  the first 16 KB of its text, its attachments) is in encrypted summaries,
  `.allod/sealed/*.age`, JSON Lines written as mail comes in, joined into one file when opened.
- **Opened with a key:** while the server holds a session's key (unlocking with "decrypt on
  the server") and it is one of the recipients, the full index is made **in memory** from the
  summaries (a message without one is read itself), and reading, threads and search work as
  before. It is dropped when a key is forgotten (locking, or 30 minutes unused). Decrypting in
  the browser doesn't open mail: the archive and its search live on the server.
- **Turning it on** encrypts each plain message in place, takes what they said out of the index,
  merges the search index and vacuums the database, so it doesn't stay in free pages. The disk
  may still hold the old blocks until they are written over.
- **Turning it off** encrypts no new mail; what is encrypted stays so.

## In the web app

- HTML mail is shown as a page of its own (`GET /api/mail/:id/page`) in a frame with
  `sandbox="allow-popups allow-popups-to-escape-sandbox"`, and the server sends the same sandbox
  in its Content-Security-Policy, with no `allow-scripts` and no `script-src`: mail never runs
  code. Nothing loads from elsewhere (`default-src 'none'`, `img-src data:`), so senders can't
  tell when a message is read; "Show images" loads that page again with `img-src data: https:`.
  Images the mail carries (`cid:`) are put in as `data:` URLs; `<meta http-equiv=refresh>`,
  `<link>` and `<base>` are taken out; links open in a new tab without a referrer.
- Attachments download (`GET /api/mail/:id/attachment`, never shown as a page of the app);
  pictures preview; documents open like in Files (`GET /api/mail/:id/doc`, the same renderer and
  sandbox, see [`documents.md`](documents.md)).
- Reading a message marks it read; read, unread and flagged are written to the file's name only.
  They are **not** sent back to the server yet: the next sync takes the server's flags only for
  messages whose flags changed there.

## Planned

- Pushing read and flagged back to the server; IMAP IDLE for mail at once.
- Deletes on the server mirrored, by choice per account.
- Gmail over OAuth (today: an app password), Gmail's labels pushed back.
- Restore: copying an account, or a folder, back to a server with IMAP `APPEND`.
- `.eml` files and Outlook's `.pst` as imports; exporting a folder as mbox.
- Questions over mail with a local model.
