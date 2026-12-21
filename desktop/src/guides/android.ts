import type { Guide, Step } from "./types.ts";

const WHATSAPP = "/sdcard/Android/media/com.whatsapp/WhatsApp";
const SIGNAL = "org.thoughtcrime.securesms";

/** The first steps of every Android guide; skipped when the phone is already connected. */
const connect: Step[] = [
  {
    id: "usb-debugging",
    title: "Turn on USB debugging",
    text: [
      "Once on this phone: Settings → About phone → tap Build number seven times. The phone now has Developer options.",
      "Then Settings → System → Developer options → USB debugging, turn it on, and plug the phone into this computer.",
      "On Windows, the phone's USB driver may be needed first (for Pixels: Google USB Driver).",
      "Nothing is installed on the phone, and nothing on it is changed.",
    ],
    check: { kind: "phone-seen" },
  },
  {
    id: "allow",
    title: "Allow this computer",
    text: [
      'Unlock the phone: it asks "Allow USB debugging?". Tick "Always allow from this computer" and tap Allow.',
      "Nothing shows? Unplug the phone and plug it in again, with the phone unlocked.",
    ],
    check: { kind: "phone-ready" },
  },
];

/** The last steps: where to, and the copy. */
const copy: Step[] = [
  {
    id: "target",
    title: "Choose where the copy goes",
    text: [
      "A folder on this computer (Allod can read it in place), or one on your Allod server. The phone gets a folder of its own in it, with its files where they are on the phone.",
    ],
    check: { kind: "target" },
  },
  {
    id: "copy",
    title: "Copy",
    text: ["Only what is new since the last time is copied. Nothing is deleted from the copy."],
    check: { kind: "copied" },
  },
];

export const androidGuides: Guide[] = [
  {
    id: "android-photos",
    icon: "photos",
    tint: "var(--photos)",
    title: "Photos and videos",
    summary: "The camera roll, screenshots and pictures other apps saved.",
    platform: "android",
    available: true,
    steps: [...connect, ...copy],
    copy: ["/sdcard/DCIM", "/sdcard/Pictures", "/sdcard/Movies"],
    after: ["In Allod, add the folder to Photos (read in place), or import it."],
  },
  {
    id: "android-whatsapp",
    icon: "messages",
    tint: "var(--messages)",
    title: "WhatsApp chats",
    summary: "The whole history with all media, from WhatsApp's backup on the phone.",
    platform: "android",
    available: true,
    steps: [
      ...connect,
      {
        id: "whatsapp-e2e",
        title: "Turn on the end-to-end encrypted backup",
        text: [
          "WhatsApp's backup can only be read with its key, so it needs one you hold.",
          "In WhatsApp: Settings → Chats → Chat backup → End-to-end encrypted backup → Turn on.",
          'Choose "Use 64-digit encryption key instead" (not a password: with a password, the key stays with WhatsApp). Write the key down and keep it safe: Allod asks for it when importing, and this app never stores it.',
          "Then tap Back up.",
        ],
        open: { package: "com.whatsapp", label: "Open WhatsApp" },
        check: { kind: "exists", path: `${WHATSAPP}/Databases/msgstore.db.crypt15` },
        hints: [
          {
            when: { kind: "exists", path: `${WHATSAPP}/Databases/msgstore.db.crypt14` },
            text: "The backup there is encrypted with a key only WhatsApp holds. Turn on the end-to-end encrypted backup as above; WhatsApp then writes a new one.",
          },
        ],
      },
      {
        id: "whatsapp-fresh",
        title: "Make a fresh backup",
        text: [
          "WhatsApp backs up every night. For everything up to now: Settings → Chats → Chat backup → Back up, and wait until it is done.",
        ],
        open: { package: "com.whatsapp", label: "Open WhatsApp" },
        about: { path: `${WHATSAPP}/Databases/msgstore.db.crypt15`, label: "Backup on the phone" },
        check: { kind: "fresh", path: `${WHATSAPP}/Databases/msgstore.db.crypt15`, hours: 1 },
        skip: "Use the backup there",
      },
      ...copy,
    ],
    copy: [WHATSAPP],
    after: [
      "In Allod: Import → WhatsApp backup, with the folder WhatsApp in the copy and the 64-digit key.",
      "Done again later, only the new backup and new media are copied; the older backup is kept beside it.",
    ],
  },
  {
    id: "android-signal",
    icon: "lock",
    tint: "var(--calendar)",
    title: "Signal chats",
    summary: "The whole history with attachments, from Signal's backup on the phone.",
    platform: "android",
    available: true,
    steps: [
      ...connect,
      {
        id: "signal-on",
        title: "Turn on Signal's backups",
        text: [
          "In Signal: Settings → Chats → Chat backups → Turn on, and choose a folder on the phone (not the SD card).",
          "Write down the recovery key Signal shows (64 letters and digits): Allod asks for it when importing, and this app never stores it.",
        ],
        open: { package: SIGNAL, label: "Open Signal" },
        check: { kind: "find-dir", name: "SignalBackups", as: "signal" },
      },
      {
        id: "signal-fresh",
        title: "Make a fresh backup",
        text: [
          "Signal backs up every day. For everything up to now: Settings → Chats → Chat backups → Back up now, and wait until it is done.",
        ],
        open: { package: SIGNAL, label: "Open Signal" },
        about: { path: "{signal}", label: "Last change" },
        check: { kind: "fresh", path: "{signal}", hours: 1 },
        skip: "Use the backup there",
      },
      ...copy,
    ],
    copy: ["{signal}"],
    after: [
      "In Allod: Import → Signal backup, with the folder SignalBackups in the copy and the recovery key.",
    ],
  },
  {
    id: "android-files",
    icon: "file",
    tint: "var(--documents)",
    title: "Voice memos, downloads and documents",
    summary: "Recordings, the Download folder and Documents.",
    platform: "android",
    available: true,
    steps: [...connect, ...copy],
    copy: ["/sdcard/Recordings", "/sdcard/Download", "/sdcard/Documents"],
    after: ["In Allod, add the folder to Files."],
  },
];
