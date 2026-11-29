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
| `id`          | stable id: 16 hex characters of a hash of time, sender, text, attachment names and the position among identical messages. The same message in two exports has the same id. |
| `time`        | ISO 8601 with offset |
| `sender`      | display name or number as the service shows it |
| `fromMe`      | `true` for the user's own messages, when known |
| `kind`        | `message` (default, left out) or `system` |
| `text`        | the text, with line breaks |
| `attachments` | files in `media/`: path relative to the chat folder, SHA-256, size, kind (`image`, `video`, `audio`, `voice`, `sticker`, `document`, `other`) |
| `omitted`     | `true` when the export left the media out ("<Media omitted>") |

## Conversations across services

The same conversation often lives on several services (a friend on WhatsApp and Signal). The
web app shows them as one timeline, merged by time, each message marked with its service; the
user can switch sources on and off. Chats are grouped:

1. by the explicit links in `conversations.toml` at the archive root,
2. else chats with the same name (and kind) on different services,
3. except chats listed as `separate`.

```toml
separate = ["telegram/Ben"]

[[conversation]]
title = "Ben"
chats = ["whatsapp/Ben", "signal/Ben Müller"]
```

## Deleting

Deleting a message or a chat removes it and its media for good. Fingerprints stay in
`deleted.jsonl` at the archive root (`{"message": "<id>"}` and `{"sha256": "<media hash>"}`),
so a later export of the same chat doesn't bring them back.

## Open points

- Reactions, replies (quotes), edits and polls: not in WhatsApp's text export; they come with
  the Android backup source (`msgstore.db`).
- Should images from chats also appear in Photos (as `received/messenger/`), or only here?
