# Messages: archive layout

Draft, 2026-11-29. How the Messages archive keeps chats from WhatsApp, Signal, Telegram,
iMessage and others on disk. Messages is an archive: it copies chats in and makes them
searchable; it never sends. How data gets in is in [`sources.md`](sources.md).

## Principles

- **One folder per chat**, readable without Allod: the messages as JSON Lines, the media next
  to them under their original names.
- **Imports merge.** A newer export of the same chat adds what is new; messages already there
  are not duplicated. Nothing is deleted because a later export no longer has it (exports have
  limits, phones lose history).
- **Everything can be rebuilt** from these files; `.allod/` holds caches (search index).
- **Exports and backups meet in one folder.** A WhatsApp chat imported from an export and
  from a phone backup is one chat (see "Exports and backups" below).

## Folders

```
messages/                         the archive root (any folder the user picks)
  allod.toml                      settings
  whatsapp/
    Anna/
      chat.toml                   title, kind, participants, where it came from
      messages.jsonl              one message per line, oldest first
      media/
        IMG-20240501-WA0003.jpg   original names
        PTT-20240501-WA0004.opus
    Family/
  telegram/ …
  .allod/                         cache
```

Chat folders are named after the chat's title, made safe as in `photos.md`. Two different
chats with the same title get `_2`.

## `allod.toml`

```toml
[layout]
# Time zone of the times in exports that have none (WhatsApp exports show the phone's local time).
default_timezone = "Europe/Vienna"
```

## `chat.toml`

```toml
title = "Anna"
service = "whatsapp"
id = "1001"                  # the chat's id at the service, if it has one: finds it after a rename
kind = "direct"              # or "group"
participants = ["Anna", "Ben"]
me = "Ben"                   # who exported it, if the user said so

[sources.whatsapp-export]
imported = ["2026-11-29T12:00:00+01:00"]
```

## `messages.jsonl`

One JSON object per line, sorted by `time`, then `id`:

```json
{"id":"3f9a1c2e7b4d5a60","time":"2024-05-01T14:30:12+02:00","sender":"Anna","text":"Look!","attachments":[{"file":"media/IMG-20240501-WA0003.jpg","sha256":"…","size":48211,"kind":"image"}]}
{"id":"8c21d0e9a4b7f312","time":"2024-05-01T14:31:00+02:00","sender":"Ben","fromMe":true,"text":"Wow"}
{"id":"0b7e44a1c9d2e5f8","time":"2024-05-01T14:32:00+02:00","kind":"system","text":"Anna changed the group name to \"Family\""}
```

| Field         | Meaning |
| ------------- | ------- |
| `id`          | stable id: 16 hex characters of a hash of the service's own message id where the source has one (Telegram, Signal, Threema, WhatsApp backups: chat jid and key id), else (WhatsApp exports) of the time as written, sender, text, attachment names (without the per-export number iPhone puts in front) and the position among identical messages. The same message in two exports has the same id. |
| `time`        | ISO 8601 with offset |
| `sender`      | display name or number as the service shows it |
| `fromMe`      | `true` for the user's own messages, when known |
| `kind`        | `message` (default, left out) or `system` |
| `text`        | the text, with line breaks |
| `attachments` | files in `media/`: path relative to the chat folder, SHA-256, size, kind (`image`, `video`, `audio`, `voice`, `sticker`, `document`, `other`) |
| `omitted`     | `true` when the export left the media out ("<Media omitted>"); a later import that has the media adds it |
| `replyTo`     | id of the message this one replies to, in the same chat |
| `edited`      | `true` when the message was edited |
| `forwardedFrom` | who the message was forwarded from |

## Exports and backups

WhatsApp's chat exports carry no message ids, so their ids are hashes of what the export shows;
backups (`whatsapp-backup`) have WhatsApp's own key ids. The same message from both would come
in twice. So a backup finds the chat by its jid (`id` in `chat.toml`), else by title, and
before merging folds what the chat already has under other ids. An export folds the same way
into a chat that came from a backup, or from another export:

- A backup message is the same as one already there when both fall into the **same minute**
  (exports show minutes), are on the **same side** (the user or someone else; unknown when the
  export was imported without `--me`), and have the **same text** (whitespace and direction
  marks aside). Media messages match media messages; their caption only has to match when both
  copies have one. A system line matches any system line of the same minute.
- Each message already there stands for at most one backup message: identical messages in one
  minute ("ok", "ok") are matched one to one, the same sender first, then anyone on that side.
- A matched message keeps its export id and text; when the export left its media out, it gets
  the backup's, and the backup's reply, if it has none. Replies to it point to its export id. Without `--me`, the backup's own messages
  take the user's name from the export.
- Backup ids hash the chat's jid and WhatsApp's key id, so Android and iPhone backups of the
  same chat give the same ids, and a second backup adds only what is new.

What can't match stays twice: messages from a different time zone than the archive's
`default_timezone`, edited messages, locations, and system lines worded differently. A message
deleted from a chat imported from an export can come back with a backup (under WhatsApp's id).

Media of messages the archive already has in full is not read again from a later backup.

## Conversations across services

The same conversation often lives on several services (a friend on WhatsApp and Signal). The
web app shows them as one timeline, merged by time, each message marked with its service; the
user can switch sources on and off. Chats are grouped:

1. by the explicit links in `conversations.toml` at the archive root,
2. else chats with the same name (and kind) on different services (when one service has two
   chats of that name, none of them is grouped),
3. except chats listed as `separate`.

```toml
separate = ["telegram/Ben"]

[[conversation]]
title = "Ben"
chats = ["whatsapp/Ben", "signal/Ben Müller"]
```

## Deleting

Deleting a message or a chat removes it and its media for good (media another message of the
chat still shows stays). Fingerprints stay in `deleted.jsonl` at the archive root, one per line
(`{"message": "<id>", "chat": "whatsapp/Anna", "deletedAt": "…"}`, and `"sha256": "<media
hash>"` in place of `message`), so a later export doesn't bring them back. Media fingerprints
count for the whole archive: a deleted photo stays out of every chat, also when it was
forwarded to another.

## Open points

- Reactions, edits and polls: not in WhatsApp's text export, and not yet read from backups
  (replies are).
- Should images from chats also appear in Photos (as `received/messenger/`), or only here?
