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

export interface LibraryConfig {
  layout: LayoutConfig;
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
