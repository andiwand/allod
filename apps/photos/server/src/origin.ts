// Own photos and received media. See "Own photos and received media" in spec/photos.md.

import type { Origin } from "./types.ts";

export interface OriginInput {
  originalName: string;
  /** Folder names at the source or on the device. */
  folders?: string[];
  /** Camera make and model from the file. */
  device?: string;
}

const MESSENGER_NAME = [
  /^(IMG|VID|AUD|PTT|STK|DOC)-\d{8}-WA\d+/i, // WhatsApp
  /^WhatsApp (Image|Video) \d{4}-\d{2}-\d{2} at /i, // WhatsApp on a computer
  /^signal-\d{4}-\d{2}-\d{2}/i, // Signal
  /^photo_\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}/i, // Telegram Desktop
];
const MESSENGER_FOLDER = /\b(whatsapp|telegram|signal|viber|threema|messenger|wechat|line)\b/i;

const SCREENSHOT_NAME =
  /^(screenshot|screen[ _-]?shot|screen recording|screenrecord|bildschirmfoto)/i;
const SCREENSHOT_FOLDER = /^(screenshots?|screen ?recordings?|bildschirmfotos?)$/i;

const DOWNLOAD_FOLDER =
  /^(downloads?|instagram|twitter|facebook|reddit|pinterest|tiktok|snapchat|saved pictures)$/i;

const CAMERA_FOLDER = /^(camera|dcim|100apple|\d{3}[a-z_]{5}|kamera|appareil photo)$/i;

/** Tells where a file came from by its name, folders and camera, without any cloud service. */
export function classifyOrigin(input: OriginInput): Origin {
  const folders = input.folders ?? [];
  const name = input.originalName;

  if (MESSENGER_NAME.some((p) => p.test(name))) return "messenger";
  if (folders.some((f) => MESSENGER_FOLDER.test(f))) return "messenger";

  if (SCREENSHOT_NAME.test(name) || folders.some((f) => SCREENSHOT_FOLDER.test(f))) {
    return "screenshot";
  }
  if (folders.some((f) => DOWNLOAD_FOLDER.test(f))) return "download";

  if (input.device) return "camera";
  if (folders.some((f) => CAMERA_FOLDER.test(f))) return "camera";
  return "unknown";
}
