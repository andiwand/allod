# Phone backup

Draft, 2026-12-21. The Android tasks work (to a folder or the server); the iPhone is planned. A desktop app (Tauri 2, in `desktop/`) that
gets what Allod can't fetch by itself off a phone: photos, the messengers' backups, a whole
iPhone. Nothing is installed on the phone. The app only lists, compares and copies; Allod's
sources (see [`sources.md`](sources.md)) read the copies and do the merging.

## Tasks

The user picks what they want to do, and the app guides them through it. There is no file
browser of the phone to start with: people know what they want ("my WhatsApp chats"), not
where it lies.

| Task                      | Android                                         | iPhone |
| ------------------------- | ----------------------------------------------- | ------ |
| **Photos and videos**     | `DCIM/`, `Pictures/` (screenshots, other apps) | the camera roll |
| **WhatsApp chats**        | the end-to-end encrypted backup and `Media/`    | in the iPhone backup |
| **Signal chats**          | Signal's on-device backup                        | open |
| **Voice memos, downloads, documents** | `Recordings/`, `Download/`, `Documents/` | open |
| **The whole iPhone**      | –                                               | a full local backup (Messages, WhatsApp, call history, notes) |
| **SMS and calls**         | open (see "Open")                               | in the iPhone backup |

With several phones connected, the user picks one. A task is done again the same way; then only what is new is copied. The app remembers the
tasks done with a phone and offers them again ("Again: WhatsApp chats, 12 days ago").

## Guides

Each task is a guide: a list of steps. A step tells the user what to do, in plain words and
with the menu path on the phone ("Settings → Chats → Chat backup"), and the app checks for
itself whether it is done and moves on when it is. The user presses "Done" only where the app
can't tell. Steps that are already done are skipped (the phone is still connected, the backup
is already fresh). A step that fails says why and what to do ("This backup is encrypted
without a 64-digit key: …").

Guides are data (texts and the check each step waits for), so they can be translated and new
ones added without touching the parts that talk to the phone. Menu paths change with the apps'
versions; a guide states the version it was written for.

### Connecting an Android phone

The first steps of every Android guide, skipped once the phone is known.

1. **Developer options:** Settings → About phone → tap Build number seven times.
2. **USB debugging:** Settings → System → Developer options → USB debugging, then plug the
   phone in. Check: the phone shows up.
3. **Allow this computer** on the phone ("Always allow"). Check: the phone is no longer
   unauthorised.

Without a cable: Wireless debugging → Pair device with pairing code (or the QR code the app
shows). At the end of a guide the app suggests turning USB debugging off again.

### Connecting an iPhone

Plug it in, unlock it, "Trust this computer" and the passcode. Check: the pairing is there.

### WhatsApp chats (Android)

What can be read is the local backup in `Android/media/com.whatsapp/WhatsApp/`; WhatsApp's
own data can't be read without root.

1. **The backup can be read:** `Databases/msgstore.db.crypt15` means the end-to-end encrypted
   backup is on. Only `.crypt14`, or none: Settings → Chats → Chat backup → End-to-end
   encrypted backup → turn on, **"Use 64-digit encryption key instead"** (a password leaves the
   key on WhatsApp's servers), and write the key down. Check: a `.crypt15` file.
2. **The backup is fresh:** WhatsApp writes it every night. When the user wants it newer, the
   app opens WhatsApp and asks for Settings → Chats → Chat backup → Back up. Check: the file's
   time changes.
3. **Copy:** `Databases/`, `Backups/` and `Media/`. The app shows the backup's date and size.
4. **Import** (see "Where it goes").

### WhatsApp chats (iPhone)

The guide points to "The whole iPhone": WhatsApp's database is in the iPhone backup.

### Signal chats (Android)

1. **Backups are on:** the app looks for `SignalBackups/` in shared storage. None: Settings →
   Chats → Chat backups → turn on, choose a folder, and write down the recovery key (64 letters
   and digits). Check: the folder is there.
2. **The backup is fresh:** the app opens Signal and asks for "Back up now". Check: a new
   `signal-backup-<time>/`.
3. **Copy:** the new snapshot and the files in `files/` that aren't in the copy yet.
4. **Import.**

### Photos and videos

Connect, then copy. Nothing to prepare on the phone.

### The whole iPhone

1. **Encrypted or not:** an encrypted backup also holds passwords and Health; it needs its
   password to be read, and a forgotten one means resetting the iPhone's settings. The guide
   says so and lets the user choose; the phone keeps the choice.
2. **Back up:** the app makes the backup itself (libimobiledevice) and shows its progress.
   The phone stays unlocked and plugged in.
3. **Import.**

## Where it goes

- **A folder,** a plain copy readable without Allod: one folder per phone (`Pixel 8/`) with the
  phone's own paths in it (`Pixel 8/DCIM/Camera/…`,
  `Pixel 8/Android/media/com.whatsapp/WhatsApp/…`); an iPhone's backup as Apple writes it, in
  `iPhone/Backup/`. Allod reads the folder in place, or it is imported.
- **The server,** the same layout over WebDAV (`/dav/`) into a folder the user picks there. The
  app connects through the browser: the user types the address, allows the app in Allod (signed
  in as usual, the same code shown in both), and the app gets an app password of its own, which
  ends 90 days after its last use and is revoked under Devices and apps (see "Connecting an app"
  in spec/files.md). The user chooses where it is kept, when connecting or later: in the system's
  keychain (the default: macOS Keychain, Windows Credential Manager, the Secret Service on
  Linux; without one, in the file), in a file in the app's data folder that only the user can
  read (not encrypted), or nowhere, until the app quits. The keychain is read once each time the
  app runs, as the system may ask the user each time. The folder is a place (`My files/Phones/`) or "Photos upload", which takes
  photos and videos into Photos (other files are left out and counted). A folder only to look
  at is told before anything is copied. Each file goes straight from the phone into its upload,
  nothing kept on this computer on the way; a file cut short is not kept (its length is sent
  first). Certificates are checked against the system's, so a home server's own certificate
  works once the system trusts it. Later the app starts the import there itself.

What is new is told by name, size and time (to two seconds: FAT and exFAT disks keep no finer
times). Hidden files and folders (thumbnails, Android's trash, WhatsApp's statuses) are left
out; on Windows, characters it doesn't take in names become `_`. A folder that isn't there (a
disk not connected) is not made anew. Nothing is deleted from the copy because it is gone
from the phone. A file that changed under the same name (`msgstore.db.crypt15`) doesn't
replace the copy: the one before it is kept beside it, its date added to its name.

On the server this needs nothing the app remembers: each run compares the phone with what is
there (PROPFIND, a folder at a time), so a copy made before by hand or by another app counts.

**What the server has elsewhere.** Photos renames what it takes in and files it by date, so a
photo imported before is not where the phone's layout would put it. When the chosen folder is
in a Photos library ("Photos upload", or a folder of a library read in place), the app asks it
which files it has: the phone works out the SHA-256 of each new file itself (`sha256sum`, so
only the hashes come over), the app sends them (`POST` with `{"sha256": [...]}`, see "WebDAV" in
spec/files.md), and leaves out what the library has, or had and let go (deleted, or a worse
copy). Hashes are kept in the app's data folder by phone, path, size and time, a cache: the next
run asks the phone only about files new to it. A place that is no Photos library answers 405,
and everything new is sent.

## Keys

The app never stores a key (WhatsApp's 64-digit key, Signal's recovery key, the iPhone backup's
password), as the imports don't: they are asked for when importing. The guides tell the user to
write them down.

## The phone is only read

The app doesn't write to or delete from the phone; on Android it runs only commands that list,
read and open an app. Putting things back on a phone ("And back" in PLAN.md) will be a task of
its own, asked for each time.

## Talking to the phone

- **Android:** the adb protocol, straight over USB (libusb, in the app: nothing else to install),
  or through an adb server when one runs (Android Studio's), as that server then holds the
  phones. Wireless debugging only through such a server for now. Files are listed with the
  shell's `stat`, as the sync protocol's listing gives sizes of only 32 bits.
- **The key** this computer signs in with (what "Always allow" remembers): the Android SDK's
  (`~/.android/adbkey`) when there is one, so phones that allowed it don't ask again; else the
  app's own, made once in its data folder.
- **iPhone:** libimobiledevice, over USB.

## Open

- **A server certificate the system doesn't trust** (self-signed, without installing it): to
  pin it on first sign-in.

- **Wireless debugging** without an adb server: pairing (a code or QR) and the TLS connection.
- **Checking a key** while the backup is still at hand ("this key opens it"), without storing
  it.
- **SMS and calls on Android:** `content query` over adb (`content://sms`,
  `content://call_log/calls`) may work, depending on what the shell may read; to try on current
  phones. Otherwise a helper the app installs, runs and removes, or left out.
- **Signal, voice memos and documents on an iPhone:** in folders of the Files app, maybe not
  reachable over USB.
- **iPhones on Windows and Linux:** which drivers and services libimobiledevice needs there.
