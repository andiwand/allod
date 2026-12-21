import type { Guide } from "./types.ts";

// Planned (libimobiledevice): listed so people see what is coming.
export const iphoneGuides: Guide[] = [
  {
    id: "iphone-backup",
    icon: "phone",
    tint: "var(--contacts)",
    title: "The whole iPhone",
    summary: "A full backup: Messages, WhatsApp, call history and notes.",
    platform: "iphone",
    available: false,
    steps: [],
    copy: [],
    after: [],
  },
  {
    id: "iphone-photos",
    icon: "photos",
    tint: "var(--photos)",
    title: "Photos and videos",
    summary: "The camera roll.",
    platform: "iphone",
    available: false,
    steps: [],
    copy: [],
    after: [],
  },
];
