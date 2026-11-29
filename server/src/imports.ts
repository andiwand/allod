// The kinds of import the server can run, for the web app and the job queue. Each one wraps a
// source; adding a source here makes it available on the website.

import type { MessageLibrary } from "@allod/messages-server";
import type { PhotoLibrary } from "@allod/photos-server";
import { importTakeout } from "@allod/source-google-takeout";
import { type DateOrder, importWhatsAppExport } from "@allod/source-whatsapp";
import type { App } from "./state.ts";

export interface Progress {
  phase: string;
  done?: number;
  total?: number;
  message?: string;
}

export interface ImportRun {
  library: PhotoLibrary | MessageLibrary;
  inputs: string[];
  options: Record<string, unknown>;
  onProgress: (p: Progress) => void;
}

export interface ImportKind {
  id: string;
  app: App;
  label: string;
  /** What to give it, for the web app. */
  hint: string;
  /** File types the upload picker offers. */
  accept: string;
  /** Options the web app shows. */
  options?: { id: string; label: string; placeholder?: string }[];
  run(run: ImportRun): Promise<Record<string, unknown>>;
}

const text = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);

export const importKinds: ImportKind[] = [
  {
    id: "google-takeout",
    app: "photos",
    label: "Google Photos Takeout",
    hint: "All parts of one export (.zip or .tgz), or a folder that holds them.",
    accept: ".zip,.tgz,.gz,.tar",
    options: [{ id: "albumPrefix", label: "Put albums in a folder", placeholder: "e.g. Google" }],
    async run({ library, inputs, options, onProgress }) {
      const albumPrefix = text(options.albumPrefix);
      const summary = await importTakeout(library as PhotoLibrary, inputs, {
        ...(albumPrefix ? { albumPrefix } : {}),
        onProgress: (e) => {
          if (e.phase === "scan") onProgress({ phase: "Reading", message: e.part, done: e.files });
          else if (e.phase === "plan")
            onProgress({ phase: "Importing", done: e.alreadyDone, total: e.mediaFiles });
          else if (e.phase === "import")
            onProgress({
              phase: "Importing",
              done: e.done,
              total: e.total,
              message: e.path.split("/").at(-1) ?? "",
            });
        },
      });
      return summary as unknown as Record<string, unknown>;
    },
  },
  {
    id: "whatsapp",
    app: "messages",
    label: "WhatsApp chats",
    hint: "Chat exports from WhatsApp (Export chat → Include media): one .zip per chat.",
    accept: ".zip,.txt",
    options: [
      { id: "me", label: "Your name in the chats", placeholder: "as WhatsApp shows it" },
      { id: "dateOrder", label: "Date order (if ambiguous)", placeholder: "dmy, mdy or ymd" },
    ],
    async run({ library, inputs, options, onProgress }) {
      const chats: Record<string, unknown>[] = [];
      for (const [i, path] of inputs.entries()) {
        onProgress({
          phase: "Importing",
          done: i,
          total: inputs.length,
          message: path.split("/").at(-1) ?? "",
        });
        const me = text(options.me);
        const order = text(options.dateOrder);
        const r = await importWhatsAppExport(library as MessageLibrary, path, {
          ...(me ? { me } : {}),
          ...(order === "dmy" || order === "mdy" || order === "ymd"
            ? { dateOrder: order as DateOrder }
            : {}),
        });
        chats.push({
          title: r.title,
          added: r.added,
          existing: r.existing,
          media: r.media,
          omitted: r.omitted,
          dateOrderGuessed: r.dateOrderGuessed,
        });
      }
      onProgress({ phase: "Done", done: inputs.length, total: inputs.length });
      return { chats, added: chats.reduce((n, c) => n + (c.added as number), 0) };
    },
  },
];
