# Encryption

A user can keep things from whoever runs the server: they are encrypted on the user's own
device, and the server stores only what it can't read. "Encrypted" (in the app: a small lock)
is a property of each item; folders, albums and "everything" are rules for what comes in.
Planned parts are marked as such.

## What it protects, and what not

- **Protects** content, names and notes (dates, places, people, albums, tags) from the server's
  admin, from someone with the disks or the backups, and from other users.
- **The admin still sees** how many items there are, their sizes, when they changed, which
  folder they are in (a folder's name is hidden if the folder is encrypted), and who has a key.
- **The web app's weak spot:** its code comes from the server. An admin who wants to could serve
  code that takes the key. Apps installed on phones and computers (planned) don't have this;
  the app says so where the key is set up.
- **Decrypting on the server** (see below) protects against stolen disks, leaked backups and
  other users, not against the admin: for that time the key is in the server's memory. The app
  says so when it is chosen.
- **Encrypting what is already there** removes the plain copy as a file, but a disk (above all
  an SSD) may still hold its old blocks, as may backups made before. The app says so.
- **Lose the passphrase and the recovery words, and the data is gone.** Nobody can get it back,
  the admin neither. The app says so, and asks for the words back once before it starts.

## Keys

- **One key pair per user**, made in the browser: an age post-quantum hybrid identity
  (ML-KEM-768 + X25519, `AGE-SECRET-KEY-PQ-1…`) and its recipient (`age1pq1…`).
- **Recovery words:** 24 words (BIP-39 English list, 256 bits plus checksum), shown once. The
  identity is derived from them: `seed = HKDF-SHA-256(ikm = entropy, salt = "allod",
  info = "allod identity v1", 32 bytes)`, encoded as the hybrid identity's seed. So the words
  alone bring the key back, even if everything on the server is lost. When typed in, case,
  spacing and numbering don't matter, and the first four letters of a word are enough (they
  tell every word of the list apart).
- **Passphrase:** chosen by the user (at least 10 characters; the app shows how strong). The
  identity is stored encrypted with it: an age file with a scrypt recipient (work factor 2^18).
- **On the server**, in the user's folder (part of the data, backed up with it, hidden from
  Files and WebDAV):

  ```
  users/<name>/.allod-keys/
    recipient.txt        age1pq1…  (the public key; anyone may encrypt for it)
    identity.age         the identity, encrypted with the passphrase
  ```

  The server never has the passphrase or the words. Changing the passphrase writes a new
  `identity.age`; the recipient stays.
- **Derived keys** (from the identity's seed, `HKDF-SHA-256(seed, salt = "allod", info)`):
  - `info = "allod hash v1"`: the key for keyed hashes (finding copies, see "Copies").
- **On a device**, after unlocking: the identity is kept in IndexedDB, encrypted with a
  non-extractable WebCrypto AES-GCM key kept there too, so the service worker can read it and
  a reload doesn't ask again. It is forgotten on "Lock", on sign-out, after 12 hours without
  use, or, with "Keep unlocked on this device", 30 days after unlocking. A copy of the stored IndexedDB can't be used
  elsewhere; code running in the page can use it, as it can use any key it has.

## Encrypted files

- **Content:** each file is a standard age file, encrypted for the place's recipients (see
  "Recipients") with its own random file key. It opens with the `age` command and the identity,
  without Allod: `age -d -i key.txt photo.age`.
- **Large files** stream: age encrypts in 64 KiB chunks, each on its own, so a part of a file
  (a video seeking) is decrypted without the rest: the header gives the file key (one ML-KEM and
  X25519 step), then only the chunks asked for are read.
- **Names on disk:** `<id>.age`, the id 26 random lowercase base32 characters. An encrypted
  folder is a folder named `<id>`.
- **Names and details:** kept in the folder's `.allod-names.jsonl`, one line per entry, appended:

  ```json
  {"id":"…","k":"…","n":"base64(nonce ‖ ciphertext)","dir":false}
  ```

  - `k`: an entry key's id. Entry keys are 32 random bytes, each in its own small age file,
    `<place>/.allod-keys/<k>.age`, encrypted for the place's recipients.
  - `n`: XChaCha20-Poly1305 with that key, a random 24-byte nonce and the associated data
    `allod name v1 <id>`, of `{"name":…,"type":…,"size":…,"modified":…}` (`type` a media
    type, `size` the plain size, `modified` an ISO time), and `"labels":[…]` if it has any (see
    "Labels" in [`files.md`](files.md)).
  - `dir`: whether it is a folder (the admin sees that anyway).
  - A later line for the same id replaces an earlier one (a rename). A line whose file is gone
    is ignored; lines are dropped when the file is rewritten (renames, moves).
  - Moving an entry to another folder moves its line as it is: the server can do that without
    reading it.
  - Why not one age file per name: opening thousands of names would take an ML-KEM step each
    (about 2 ms); with entry keys it is one step per key, and a browser or a server session
    makes one key per sitting.
- **Reading without Allod:** `allod seal open <folder> --identity key.txt` writes a plain copy
  of an encrypted tree (planned: also a short script in `spec/` for anyone without Allod).

## Sharing

- Who a library's encrypted things are encrypted for is its `recipients.txt`. The owner (or an
  admin, for a library nobody owns) chooses among its people who have keys ("Who can open
  them"; `GET/POST /api/sharing/:id`). A change encrypts everything Allod encrypted there again
  (entry keys too, so names follow; photos' details, thumbnails and the index; the bin), as
  streams, on the server while it holds the session's key; it stops if the key is forgotten.
  Age files of the user's own in a folder are left alone.
- Someone taken out may have kept what they opened before; the app says so.

## Recipients

- A place (a user's own folder, a Photos library, a Mail or Messages archive, a Files library)
  that holds encrypted items has `<place>/.allod-keys/recipients.txt`: one recipient per line,
  each after a comment line naming whose it is (`# anna`), the format `age -R` reads. By default the owner's; for a place without an owner,
  whoever first turned encryption on there.
- Whoever may add to the place can add encrypted items (the recipients are public), but only
  the recipients can read them.
- Sharing with more people (their recipients added; removing someone means new entry keys and
  files for what follows) is planned.

## Rules: what is encrypted

- **An item** (a file, a photo, a message) is encrypted or not; the app shows a lock on what is.
- **Rules** decide what is encrypted as it comes in:
  - Files: a folder (and what is below it) with `.allod-encrypt` in it; "everything" is that
    file at the place's root.
  - Photos: the library (`[encryption] everything = true` in `allod.toml`); an album is
    encrypted as an action (see Photos).
  - Mail and Messages: the archive (`[encryption] everything = true` in its `allod.toml`); see
    "Encryption" in [`mail.md`](mail.md) and [`messages.md`](messages.md).
- Turning a rule on offers to encrypt what is already there. Turning it off
  leaves what is encrypted as it is; decrypting is an action of its own.
- Rules are not secret: the admin sees which folders encrypt what comes in.

## Who encrypts

- **The browser**, for what the user adds there in Files (uploads into a folder that encrypts,
  "Encrypt" on a file or folder): nothing plain leaves the device.
- **The server, on arrival**, for what comes in through it into a place with a rule: WebDAV
  uploads (phone backups), imports, mail syncs. It needs only the recipients. It sees
  the plain content while it passes through, as it does now, but keeps only the encrypted file.
  A WebDAV upload is encrypted as it streams in, never on disk plain; an import works on its
  files as always (see "Imports") and removes them when done.
- **The server, for what it has plain already** (Photos: encrypting chosen photos, an album or
  everything): it learns nothing new by doing it.
  - Its entry keys live in memory only while it adds things (at most an hour), so it can't read
    the names it wrote later on.

## Decrypting in the browser or on the server

Chosen when unlocking, remembered per device; the browser is the default.

- **In the browser:** the identity stays on the device. Files, photos, thumbnails and names are
  decrypted there; videos stream through the service worker, which decrypts ranges.
- **On the server:** the browser sends the identity to the server for this session (`POST
  /api/keys/session`). The server keeps it in memory only, bound to the user and the session,
  for 30 minutes after the last use or until "Lock" or sign-out, and decrypts on the fly:
  downloads, previews, documents shown as pages, thumbnails (kept in memory, never written),
  automatic tags and search vectors for encrypted photos (written back encrypted, see Photos).
  Nothing that should be encrypted is written to disk in plain form. Changing the account's
  password, or an admin disabling or removing the account, forgets it too.
- **Videos in the browser** stream through the service worker: the page points the player at
  `/sealed-stream/<name>?src=<path of the .age file>&type=<media type>`; the service worker reads
  the key from the device's keyring, fetches only the header and the chunks for each range from
  `src`, and answers with plain bytes (206 with the plain size). It answers 423 while locked.
  File keys are kept in its memory only. (The contract: `packages/seal/src/sealed-stream.ts`.)

## Files

- An encrypted item in a folder is listed with its lock; while locked, as "Encrypted file" with
  its size and date only.
- Upload into a folder with a rule, or with "Encrypt" ticked: the browser encrypts.
- "Encrypt" on a plain file or folder: the browser reads it, writes the encrypted copy, then
  the plain one is removed for good (not into the bin: the bin would keep it plain).
- "Decrypt" on an encrypted item writes a plain copy and removes the encrypted one.
- Rename and move work on encrypted items (a new line, or the line moved); download, preview
  and documents decrypt in the browser (or on the server, by choice).
- The bin keeps encrypted items encrypted.
- WebDAV shows encrypted items as they are on disk (`<id>.age`), so a backup app can copy them
  without the key. Uploads over WebDAV into a folder with a rule are encrypted on arrival. For
  as long as the encrypted file is there, WebDAV shows it under the name the app sent (in a
  folder's listing, HEAD and PROPFIND, in place of `<id>.age`), so a backup app that compares
  names doesn't upload it again; sending it again replaces it, deleting it by that name puts it
  in the bin, and reading it is refused (it is encrypted). The names are kept in
  `config/arrivals.sqlite`, apart from the data, each found by a keyed hash and encrypted with a
  key made from the server's own (the server saw them as they came; a copy of the data folder
  doesn't show them). Folders made over WebDAV (and by plain uploads with folders) keep their
  names: the server can't look up an encrypted folder by its name. What is in them is encrypted.
- Routes: the listing marks encrypted entries (`encrypted`: the names line), says what encrypts
  the folder (`encryption: {rule, recipients, available}`) and gives the names lines of the
  encrypted folders in the path (`crumbs`). `GET /api/files/:id/key/:k` (an entry key),
  `POST /api/files/:id/key` (the browser's new entry key), `POST /api/files/:id/recipients`,
  `POST /api/files/:id/names` (renames), `POST /api/files/:id/encryption` (a folder's rule),
  `DELETE /api/files/:id/item?forever=1`; uploads take `encrypted: {upload: line}` and
  `plain: true` (decrypted on purpose, kept plain in a folder with a rule).
- The browser encrypts a big file while it uploads: the age header once, then each piece of the
  encrypted file from the plain piece it covers (64 KiB chunks stand alone), so nothing is held
  whole in memory and a piece sent again comes out the same.

## Photos

- **Layout:** encrypted photos are outside the dated folders, whose names would give the date:

  ```
  photos/
    encrypted/
      <id>.age               the photo or video, as it came
      <id>.json.age          its details: {v, id, kind, area, name, type, size, record}, the
                             record as a plain photo's sidecar holds it (capture time, place,
                             people, albums, origin, pair, tags, sha256)
      .allod-names.jsonl     encrypted albums: one names line per album (dir: true, no folder)
    .allod-keys/             recipients.txt, entry keys (of album names)
    .allod/encrypted/        cache: <id>.s.age, <id>.l.age (thumbnails, WebP), index.age
  ```

  The details are JSON, not XMP: encrypted, no program reads them as a sidecar anyway, and the
  browser reads JSON as it is.
- **The index** (`index.age`, encrypted for the recipients) holds every photo's details, by id,
  with when its details file last changed. The browser opens it once, then fetches only the
  details that are new or changed (photos encrypted on arrival), and writes it back. It is a
  cache: without it, everything is read from the details files.
- **Thumbnails** are made where the photo is plain (the server, as it comes in or when it is
  encrypted; the plain thumbnails go) and stored as age files; the service worker decrypts them.
- **The timeline** shows plain and encrypted photos together while unlocked, merged by time as
  far as the server's pages reach; while locked, encrypted ones are not shown, and a note says
  how many there are. Albums, tags and areas (undated, received) filter them as they do plain
  ones. Of a pair, one shows. Stacks are not kept when encrypting.
- **Encrypting what is there** (chosen photos, an album, everything) runs on the server, as a
  job: it has those photos plain already, so it learns nothing new, and it doesn't need the
  browser to download and send them again. The plain file, sidecar, album links, thumbnails
  and search vector go; `deleted.jsonl` keeps the hash with `"encrypted": true`, without path
  or name, so an import doesn't bring the plain one back.
- **Encrypting an album:** its name is sealed in the browser (a names line), its photos are
  encrypted with the album's id (`#<id>`) in place of its name, and its folder goes. Photos of
  it encrypted before are moved into it by the browser (only it can change their details).
  An encrypted photo in a plain album is shown in it only while unlocked.
- **The rule for what comes in** is library-wide (`[encryption] everything = true` in
  `allod.toml`): an album rule would need the server to find an encrypted album by its name.
- **Tags and search by text:** while the server holds the session's key, it looks at the
  encrypted photos not looked at yet (`POST /api/photos/:id/encrypted-look`, in the background,
  in memory; it stops when the key is forgotten): each one's large thumbnail is decrypted and
  looked at, and its tags and search vector (int8, as plain photos keep theirs) go into its
  encrypted details as `look: {model, vector}`. A search sends the words' vector along; the
  browser compares it with the encrypted photos' vectors from its index.
- **Copies:** an import into a library that encrypts can't see encrypted photos, so a second
  import of the same photo is encrypted again; the browser finds such copies by the sha256 in
  their details and keeps the first, with the albums of all.
- **Added in the browser:** photos can be added encrypted on the device: the browser reads the
  capture time (a JPEG's EXIF; others wait in undated), the size, makes the thumbnails on a
  canvas and the hash, and sends only encrypted files (`POST /api/photos/:id/encrypted`).
- **Not yet:** dates fixed or stacks changed on encrypted photos.

## Imports

- An import into a library that encrypts is encrypted on arrival by the server. While it runs,
  the server holds what it imports as it always does (the upload, unpacked files, temporary
  files for HEIC, RAW and video thumbnails); these go when the import is done. What stays is
  encrypted.

## API

- `GET /api/keys` → `{recipient?, identity?, createdAt?, changedAt?, serverSession}`: the
  user's own recipient and `identity.age` (base64), when they were written, and whether this
  session has given the server the key; 404-free: only `serverSession` when not set up.
- `PUT /api/keys` `{recipient, identity}`: set up (only if none), or a new passphrase (the
  recipient must stay the same).
- `POST /api/keys/session` `{identity}`: decrypt on the server for this session; checked
  against the recipient (403 if it is another key, 409 if none is set up). `DELETE
  /api/keys/session`: forget it.
- Each app's routes mark encrypted items with `encrypted: {id, k, n}` and accept encrypted
  uploads as they are.

## Open points

- Phone and desktop apps, which close the web app's weak spot.
- Mail and Messages are read on the server only (their search runs there, from an index made
  in its memory while it holds the key); decrypting them in the browser would need the index on
  the device.
- Encrypting Mail or Messages per account or per chat (now: the whole archive).
