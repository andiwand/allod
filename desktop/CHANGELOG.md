# Changelog: Phone backup

The desktop app in `desktop/`. Versions of its own, tagged `desktop-vX.Y.Z`; the release takes
the section of its version from here.

## Unreleased

- **Choose where the server's password is kept:** in the system's keychain (as before), in a file
  of the app that only you can read (never asks, but isn't encrypted), or nowhere (connect again each
  time). Chosen when connecting, and changed later where you pick the folder. The address is
  remembered.
- **The keychain is asked once** each time the app runs, not for every folder opened and every
  copy: macOS could ask for the password each time.

## 0.2.1 — 2026-12-22

- **Connecting to the server works.** The app missed that it was allowed in the browser and
  always said the code ran out. Each try left an app password on the server: revoke those not
  used in Allod under your name → Devices and apps.
- **One file that fails no longer takes the phone with it.** Over USB, a file that couldn't be
  read or wasn't taken disconnected the phone, and the files after it failed too.
- **Large files that aren't photos** sent to "Photos upload" are left out and counted, not shown
  as failed with "Broken pipe".
- **Why a copy failed stays on the screen;** it was gone after a moment.
- **Two phones of the same make,** one after the other, no longer get each other's name, and so
  each other's folder.
- A listing from the server that is cut short stops the copy, instead of counting as an empty
  folder.
- "All tasks" waits until the copy is done or stopped; hashes worked out are kept when the phone is
  unplugged; the window no longer hangs while the keychain asks.

## 0.2.0 — 2026-12-21

- **Straight to your Allod server** (0.25.5 or later). Choose "On your Allod server", type its
  address and allow the app in the browser (it shows the same code); then pick a folder there.
  The app gets a password of its own, kept in the system's keychain, which ends 90 days after
  its last use and is revoked in Allod under your name → Devices and apps. Files go from the
  phone straight into the upload, nothing kept on this computer; a copy made there before, by
  hand or by another app, counts.
- **What Photos has already is left out,** also when it was renamed and filed by date: with
  "Photos upload" (or a folder of a Photos library) the phone works out each new file's hash and
  the server says which it has. Only the hashes come over; the next run asks the phone only
  about new files.

## 0.1.0 — 2026-12-21

- **Get things off an Android phone, guided.** Pick what you want (photos and videos, WhatsApp
  chats, Signal chats, voice memos, downloads and documents) and the app shows what to do on the
  phone, step by step, and checks each step by itself: USB debugging on, this computer allowed,
  the messenger's backup turned on with a key you hold, a fresh backup made.
- **Only what is new is copied,** into a folder of your choice, one folder per phone with its
  files where they are on the phone (hidden ones, like thumbnails and the trash, left out). A
  backup that changed under the same name keeps the copy before it. Nothing is deleted from the copy. Stop at any time; a file cut short leaves nothing.
- **Nothing to install on the phone, and nothing extra on the computer:** the app talks to the
  phone over USB itself (or through Android Studio's adb, if that runs). The phone is only read.
- Not signed yet: macOS asks to confirm the first start (right-click → Open, or System Settings →
  Privacy & Security → Open Anyway), Windows' SmartScreen too (More info → Run anyway). Windows
  may need the phone's USB driver (Pixels: Google USB Driver); Linux needs udev rules for
  Android phones.
