// Layout templates: "{taken:%Y}/{taken:%Y-%m-%d_%H%M%S}". See "Template tokens" in spec/photos.md.

import type { DateTime } from "luxon";

export interface TemplateValues {
  /** Capture time in the photo's local time. */
  taken?: DateTime;
  device?: string;
  original?: string;
  sha256?: string;
  source?: string;
  kind?: "photo" | "video";
}

const TOKENS = new Set(["taken", "device", "original", "hash", "source", "kind"]);
const TOKEN = /\{([a-z]+)(?::([^}|]*))?(?:\|([^}]*))?\}/g;

export class TemplateError extends Error {}

export function validateTemplate(template: string): void {
  if (template.trim() === "") throw new TemplateError("template is empty");
  if (template.startsWith("/") || template.split("/").includes("..")) {
    throw new TemplateError(`template must stay inside the library: "${template}"`);
  }
  for (const match of template.matchAll(TOKEN)) {
    const [, name, arg] = match;
    if (!name || !TOKENS.has(name)) throw new TemplateError(`unknown token {${name}}`);
    if (name === "taken" && !arg) throw new TemplateError("{taken} needs a format: {taken:%Y}");
    if (name === "hash" && arg && !/^\d+$/.test(arg)) {
      throw new TemplateError("{hash:<n>} needs a number");
    }
  }
  const rest = template.replace(TOKEN, "");
  if (rest.includes("{") || rest.includes("}")) {
    throw new TemplateError(`unbalanced braces in "${template}"`);
  }
}

/** True if the template uses the capture time, so files without one can't be named by it. */
export function usesTaken(template: string): boolean {
  return [...template.matchAll(TOKEN)].some((m) => m[1] === "taken");
}

/** Renders a template to a relative path without extension. Each folder name is made safe. */
export function renderTemplate(template: string, values: TemplateValues): string {
  const rendered = template.replace(
    TOKEN,
    (_all, name: string, arg?: string, fallback?: string) => {
      const value = tokenValue(name, arg, values);
      if (value !== undefined && value !== "") return value.replaceAll("/", "_");
      if (fallback !== undefined) return fallback;
      if (name === "taken") throw new TemplateError("no capture time for {taken}");
      return "unknown";
    },
  );
  return rendered
    .split("/")
    .filter((segment) => segment !== "")
    .map(safeSegment)
    .join("/");
}

function tokenValue(name: string, arg: string | undefined, v: TemplateValues): string | undefined {
  switch (name) {
    case "taken":
      return v.taken ? strftime(v.taken, arg ?? "") : undefined;
    case "device":
      return v.device ? slug(v.device) : undefined;
    case "original":
      return v.original ? slug(v.original) : undefined;
    case "hash":
      return v.sha256?.slice(0, arg ? Number(arg) : 8);
    case "source":
      return v.source;
    case "kind":
      return v.kind;
    default:
      return undefined;
  }
}

export function strftime(time: DateTime, format: string): string {
  return format.replace(/%([YmdHMSf%])/g, (_all, code: string) => {
    switch (code) {
      case "Y":
        return String(time.year).padStart(4, "0");
      case "m":
        return pad(time.month);
      case "d":
        return pad(time.day);
      case "H":
        return pad(time.hour);
      case "M":
        return pad(time.minute);
      case "S":
        return pad(time.second);
      case "f":
        return String(time.millisecond).padStart(3, "0");
      default:
        return "%";
    }
  });
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

/** Lower case, ASCII, words joined by "-": "Apple iPhone 15 Pro" → "apple-iphone-15-pro". */
export function slug(text: string): string {
  const s = text
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return s || "unknown";
}

// Characters not allowed in file names on Windows, macOS or Linux, and control characters.
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what we remove
const UNSAFE = /[<>:"/\\|?*\u0000-\u001f]/g;
const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

export function safeSegment(segment: string): string {
  let s = segment.replace(UNSAFE, "_").replace(/[. ]+$/, "");
  if (s === "" || s === "." || s === "..") s = "_";
  if (RESERVED.test(s)) s = `_${s}`;
  return s;
}

const EXTENSION_ALIASES: Record<string, string> = {
  jpeg: "jpg",
  jpe: "jpg",
  tif: "tiff",
  heif: "heic",
  qt: "mov",
};

/** The extension of a file name, lower case and normalised, without the dot. */
export function normalizedExtension(name: string): string {
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) return "";
  const ext = name.slice(dot + 1).toLowerCase();
  return EXTENSION_ALIASES[ext] ?? ext;
}

export function stem(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? name : name.slice(0, dot);
}
