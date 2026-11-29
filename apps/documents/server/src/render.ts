// Documents as pages: OpenDocument.core (its WebAssembly build) turns office files and PDFs into
// one self-contained HTML page each, with the renderer's own scripts (zoom, sheet tabs, find).
// The server renders, so a phone downloads a page, not the 7 MB engine. See spec/documents.md.

import { readFileSync } from "node:fs";
import { extname } from "node:path";
import type { Odr } from "@opendocument/odr-core";

/** File types shown as documents (images, audio and video have their own previews). */
export const DOCUMENT_EXTENSIONS = new Set([
  ...["odt", "fodt", "ott", "ods", "fods", "ots", "odp", "fodp", "otp", "odg", "fodg", "otg"],
  ...["docx", "docm", "dotx", "dotm", "xlsx", "xlsm", "xltx", "xltm"],
  ...["pptx", "pptm", "potx", "potm", "ppsx", "ppsm"],
  ...["doc", "dot", "xls", "xlt", "ppt", "pot", "pps", "rtf"],
  ...["pdf", "txt", "text", "csv", "md", "markdown", "pages", "numbers", "key"],
]);

export function isDocument(name: string): boolean {
  return DOCUMENT_EXTENSIONS.has(extname(name).slice(1).toLowerCase());
}

/**
 * Most cells written for one sheet: a styled sheet costs about 200 bytes a cell in the page, so
 * this keeps a big one to some 10 MB and seconds, not 100 MB. The page says what it left out.
 */
const SHEET_CELL_BUDGET = 50_000;

export type Rendered =
  /** `editable`: it can be changed and saved here (the page says so to the app). */
  | { kind: "page"; html: string; editable: boolean }
  /** Locked with a password: none given, or a wrong one. */
  | { kind: "locked"; wrong: boolean };

/** Tells the problem with a document in plain words. */
export class DocumentError extends Error {}

const BRIDGE = readFileSync(new URL("./bridge.js", import.meta.url), "utf8");

/** The renderer, loaded when first needed; one document at a time (it is single-threaded). */
export class DocumentRenderer {
  private odr: Promise<Odr> | undefined;
  private queue: Promise<unknown> = Promise.resolve();

  private load(): Promise<Odr> {
    this.odr ??= import("@opendocument/odr-core").then((m) => m.Odr.load());
    return this.odr;
  }

  render(
    bytes: Uint8Array,
    name: string,
    password?: string,
    options: { edit?: boolean } = {},
  ): Promise<Rendered> {
    const run = this.queue.then(async () => {
      const odr = await this.load();
      let doc: ReturnType<Odr["open"]>;
      try {
        doc = odr.open(bytes, {
          name,
          spreadsheetCellLimit: SHEET_CELL_BUDGET,
          ...(options.edit ? { editable: true } : {}),
        });
      } catch (error) {
        throw new DocumentError(plain(error));
      }
      try {
        if (doc.isPasswordEncrypted()) {
          if (!password) return { kind: "locked", wrong: false } as const;
          try {
            doc.decrypt(password);
          } catch {
            return { kind: "locked", wrong: true } as const;
          }
        }
        // A locked file isn't edited here: saving would leave its password off.
        const editable = !password && doc.isEditable() && doc.isSavable();
        return {
          kind: "page",
          html: withBridge(doc.render(0).html, editable, editable && options.edit === true),
          editable,
        } as const;
      } catch (error) {
        throw new DocumentError(plain(error));
      } finally {
        doc.close();
      }
    });
    this.queue = run.catch(() => {});
    return run;
  }

  /**
   * A document with changes made in its page (the operations its editing collected), saved in
   * its own format. Throws DocumentError in plain words.
   */
  save(bytes: Uint8Array, name: string, operations: string): Promise<Uint8Array> {
    const run = this.queue.then(async () => {
      const odr = await this.load();
      let doc: ReturnType<Odr["open"]> | undefined;
      try {
        doc = odr.open(bytes, { name, editable: true, spreadsheetCellLimit: SHEET_CELL_BUDGET });
        if (doc.isPasswordEncrypted() || !doc.isEditable() || !doc.isSavable())
          throw new DocumentError("this document can't be changed here");
        doc.edit(operations);
        return doc.save();
      } catch (error) {
        if (error instanceof DocumentError) throw error;
        throw new DocumentError("the changes couldn't be saved; the file is as it was");
      } finally {
        doc?.close();
      }
    });
    this.queue = run.catch(() => {});
    return run;
  }

  /**
   * A document's text, for search: every view (sheets, slides) of it. Undefined for a locked
   * one or one that can't be read.
   */
  text(bytes: Uint8Array, name: string): Promise<string | undefined> {
    const run = this.queue.then(async () => {
      const odr = await this.load();
      let doc: ReturnType<Odr["open"]> | undefined;
      try {
        doc = odr.open(bytes, { name, spreadsheetCellLimit: SHEET_CELL_BUDGET });
        if (doc.isPasswordEncrypted()) return undefined;
        const views = Math.max(1, doc.listViews().length);
        const parts: string[] = [];
        let size = 0;
        for (let i = 0; i < views && size < TEXT_LIMIT; i++) {
          const text = textOfPage(doc.render(i).html);
          if (parts.includes(text)) continue;
          parts.push(text);
          size += text.length;
        }
        return parts.join("\n").slice(0, TEXT_LIMIT) || undefined;
      } catch {
        return undefined;
      } finally {
        doc?.close();
      }
    });
    this.queue = run.catch(() => {});
    return run;
  }
}

/** Most text kept of one document, for search. */
const TEXT_LIMIT = 200_000;

/**
 * A document's text, for search. For now taken from the page the renderer makes (scripts and
 * styles left out, tags removed); OpenDocument.core's coming text export will replace this.
 */
export function textOfPage(html: string): string {
  return html
    .replace(/<(head|script|style|template|title)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(/<br\s*\/?>|<\/(p|div|li|tr|h[1-6]|td|th)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&amp;/g, "&")
    .replace(/[ \t\f\v]+/g, " ")
    .replace(/\s*\n\s*/g, "\n")
    .trim()
    .slice(0, TEXT_LIMIT);
}

function plain(error: unknown): string {
  const name = (error as Error).name;
  if (name === "UnsupportedFileType") return "this kind of file can't be shown yet";
  if (name === "FileEncrypted" || name === "WrongPassword") return "this file is locked";
  return "this file can't be read; it may be damaged";
}

/** The bridge goes in after the renderer's scripts, at the end of the body. */
function withBridge(html: string, editable = false, editing = false): string {
  const script = `<script>window.allodEditable=${editable};window.allodEditing=${editing};${BRIDGE}</script>`;
  const end = html.lastIndexOf("</body>");
  return end < 0 ? html + script : html.slice(0, end) + script + html.slice(end);
}
