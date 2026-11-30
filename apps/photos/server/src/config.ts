import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parse, stringify } from "smol-toml";
import { validateTemplate } from "./template.ts";
import { type Destination, ORIGINS, type Origin } from "./types.ts";

export const CONFIG_FILE = "allod.toml";

export interface LayoutConfig {
  /** Path of every file in library/ (and received/<origin>/), without the extension. */
  library: string;
  /** Time zone for capture times without an offset. */
  defaultTimezone: string;
}

/** A folder of the user's that is read as it is: nothing renamed or moved. See spec/photos.md. */
export interface InPlaceConfig {
  /** The folder (absolute, or relative to the library root). */
  folder: string;
  /** The subfolder of it that imports go into ("Imports" → Imports/2024/IMG_1234.jpg). */
  imports: string;
  /** Allod may delete and replace files there; without it, deleting only hides them. */
  write: boolean;
}

/** What the timeline shows. */
export interface TimelineConfig {
  /** Photos with one of these tags stay out of the timeline (found by the tag, albums, search). */
  hideTags: string[];
}

/** Chats' pictures are shown in Photos, tagged by their app; out of the timeline by default. */
export const DEFAULT_HIDDEN_TAGS = ["whatsapp", "telegram", "signal", "threema"];

export interface LibraryConfig {
  layout: LayoutConfig;
  timeline: TimelineConfig;
  inPlace?: InPlaceConfig;
  origins: Record<Origin, Destination>;
  /** The raw TOML, so that sections we don't know (sources, later options) are kept. */
  raw: Record<string, unknown>;
}

export const DEFAULT_LIBRARY_TEMPLATE = "{taken:%Y}/{taken:%Y-%m}/{taken:%Y-%m-%d_%H%M%S}";

export const DEFAULT_ORIGINS: Record<Origin, Destination> = {
  camera: "library",
  screenshot: "library",
  unknown: "library",
  messenger: "received",
  download: "received",
};

function systemTimezone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

export function defaultConfig(): LibraryConfig {
  return {
    layout: { library: DEFAULT_LIBRARY_TEMPLATE, defaultTimezone: systemTimezone() },
    origins: { ...DEFAULT_ORIGINS },
    timeline: { hideTags: [...DEFAULT_HIDDEN_TAGS] },
    raw: {},
  };
}

export class ConfigError extends Error {}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseConfig(text: string): LibraryConfig {
  const raw = parse(text) as Record<string, unknown>;
  const config = defaultConfig();
  config.raw = raw;

  const layout = raw.layout;
  if (layout !== undefined) {
    if (!isRecord(layout)) throw new ConfigError("[layout] must be a table");
    if (layout.library !== undefined) {
      if (typeof layout.library !== "string") throw new ConfigError("layout.library: text");
      validateTemplate(layout.library);
      config.layout.library = layout.library;
    }
    if (layout.default_timezone !== undefined) {
      if (typeof layout.default_timezone !== "string") {
        throw new ConfigError("layout.default_timezone: text");
      }
      if (!isValidZone(layout.default_timezone)) {
        throw new ConfigError(`layout.default_timezone: unknown zone "${layout.default_timezone}"`);
      }
      config.layout.defaultTimezone = layout.default_timezone;
    }
  }

  const inPlace = raw.in_place;
  if (inPlace !== undefined) {
    if (!isRecord(inPlace)) throw new ConfigError("[in_place] must be a table");
    if (typeof inPlace.folder !== "string" || !inPlace.folder.trim())
      throw new ConfigError("in_place.folder: the folder to read");
    // A plain path below the folder: "/Imports/", "./Imports" and "Imports" are one folder,
    // so that the imports folder is recognised by its path (only imports there are Allod's).
    const imports = inPlace.imports ?? "Imports";
    const parts =
      typeof imports === "string"
        ? imports.split(/[\\/]/).filter((p) => p.trim() && p !== ".")
        : [];
    if (parts.length === 0 || parts.includes(".."))
      throw new ConfigError('in_place.imports: a subfolder, like "Imports"');
    if (inPlace.write !== undefined && typeof inPlace.write !== "boolean")
      throw new ConfigError("in_place.write: true or false");
    config.inPlace = {
      folder: inPlace.folder,
      imports: parts.join("/"),
      write: inPlace.write === true,
    };
  }

  const timeline = raw.timeline;
  if (timeline !== undefined) {
    if (!isRecord(timeline)) throw new ConfigError("[timeline] must be a table");
    const hide = timeline.hide_tags;
    if (hide !== undefined) {
      if (!Array.isArray(hide) || hide.some((t) => typeof t !== "string"))
        throw new ConfigError("timeline.hide_tags: a list of tags");
      config.timeline.hideTags = hide as string[];
    }
  }
  const origins = raw.origins;
  if (origins !== undefined) {
    if (!isRecord(origins)) throw new ConfigError("[origins] must be a table");
    for (const [key, value] of Object.entries(origins)) {
      if (!ORIGINS.includes(key as Origin)) {
        throw new ConfigError(`origins.${key}: unknown origin (one of ${ORIGINS.join(", ")})`);
      }
      if (value !== "library" && value !== "received" && value !== "skip") {
        throw new ConfigError(`origins.${key}: "library", "received" or "skip"`);
      }
      config.origins[key as Origin] = value;
    }
  }
  return config;
}

function isValidZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

export function formatConfig(config: LibraryConfig): string {
  const raw: Record<string, unknown> = { ...config.raw };
  raw.layout = {
    ...(isRecord(raw.layout) ? raw.layout : {}),
    library: config.layout.library,
    default_timezone: config.layout.defaultTimezone,
  };
  raw.origins = { ...config.origins };
  raw.timeline = {
    ...(isRecord(raw.timeline) ? raw.timeline : {}),
    hide_tags: config.timeline.hideTags,
  };
  if (config.inPlace) {
    raw.in_place = {
      folder: config.inPlace.folder,
      imports: config.inPlace.imports,
      write: config.inPlace.write,
    };
  } else delete raw.in_place;
  return `# Allod Photos library. See spec/photos.md for every option.\n\n${stringify(raw)}\n`;
}

/** Reads allod.toml from the library root, or writes the defaults if there is none. */
export async function loadOrCreateConfig(root: string): Promise<LibraryConfig> {
  const path = join(root, CONFIG_FILE);
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const config = defaultConfig();
    await writeFile(path, formatConfig(config), { flag: "wx" });
    return config;
  }
  try {
    return parseConfig(text);
  } catch (error) {
    throw new ConfigError(`${path}: ${(error as Error).message}`);
  }
}

/** Writes allod.toml (keeping sections Allod doesn't know). */
export async function saveConfig(root: string, config: LibraryConfig): Promise<void> {
  await writeFile(join(root, CONFIG_FILE), formatConfig(config));
}
