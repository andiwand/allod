// Documents as pages: OpenDocument.core (its WebAssembly build) turns office files and PDFs into
// one self-contained HTML page each, with the renderer's own scripts (zoom, sheet tabs, find).
// The server renders, so a phone downloads a page, not the 7 MB engine. See spec/documents.md.

import { readFileSync } from "node:fs";
import { extname } from "node:path";
import type { Document, EditResult, Odr, OpenOptions } from "@opendocument/odr-core";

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

/** An edit of a live document that can't be taken: it says why; the document is as it was. */
export class EditRefused extends Error {}

/** A change as a page sends it: what one gesture did, made on revision `base`. */
export interface Transaction {
  client: number;
  id: number;
  base: number;
  version: number;
  ops: unknown[];
}

/** Who a page of a live document belongs to: goes into the page, for its connection. */
export interface LivePage {
  /** Opens the document's stream (see live-docs.ts in the server). */
  key: string;
  /** This page's number in the session: names what it creates. */
  client: number;
}

/** Documents people can write in here (if what they hold allows it). */
const EDITABLE =
  /\.(od[tspg]|ot[tspg]|fod[tspg]|doc[xm]|dot[xm]|xls[xm]|xlt[xm]|ppt[xm]|pot[xm]|pps[xm]|txt|text|csv)$/i;

export function isEditableDocument(name: string): boolean {
  return EDITABLE.test(name);
}

/** Documents people can change here: those they write in, and pdfs they mark up. */
export function isChangeableDocument(name: string): boolean {
  return EDITABLE.test(name) || /\.pdf$/i.test(name);
}

const BRIDGE = readFileSync(new URL("./bridge.js", import.meta.url), "utf8");

/**
 * A text file in Allod's look instead of the renderer's: IBM Plex Mono (in the page, as the frame
 * may load nothing; a copy of packages/web-ui/src/fonts') and tokens.css's colours, light and dark.
 */
const TEXT_THEME = (() => {
  const mono = readFileSync(
    new URL("./fonts/ibm-plex-mono-latin-400-normal.woff2", import.meta.url),
  ).toString("base64");
  return `<style>@font-face{font-family:"IBM Plex Mono";font-weight:400;font-display:swap;src:url(data:font/woff2;base64,${mono}) format("woff2")}
:root{color-scheme:light;--odr-text-fg:#1e1a15;--odr-text-muted:#a69a88;--odr-text-line:rgb(30 26 21/.1);--odr-text-gutter:#f2ece1;--odr-text-wash:rgb(30 26 21/.05);--odr-text-mono:"IBM Plex Mono",ui-monospace,"SF Mono",Menlo,monospace}
body{background:#fbf8f2!important}
@media (prefers-color-scheme:dark){:root{color-scheme:dark;--odr-text-fg:#f1e9dc;--odr-text-muted:#6f6556;--odr-text-line:rgb(241 233 220/.09);--odr-text-gutter:#262019;--odr-text-wash:rgb(241 233 220/.06)}body{background:#1e1914!important}}</style>`;
})();

/**
 * How a page is made, as OpenDocument.web's viewer makes it: every `odr.on*` callback goes to
 * `allodHost.post` (the bridge passes it to the app), a text document is cut into pages as it is
 * scrolled, only what is near the view is laid out, and a pdf keeps the permissions it states.
 */
const PAGE: OpenOptions = {
  hostMessageHandler: "allodHost.post",
  lazyLayout: true,
  textDocumentMargin: true,
  textDocumentPagination: true,
  pdfAnnotationMarkOnSelection: true,
  pdfEnforcePermissions: true,
  spreadsheetCellLimit: SHEET_CELL_BUDGET,
};

/** The renderer, loaded when first needed; one document at a time (it is single-threaded). */
export class DocumentRenderer {
  private odr: Promise<Odr> | undefined;
  private queue: Promise<unknown> = Promise.resolve();

  private load(): Promise<Odr> {
    this.odr ??= import("@opendocument/odr-core").then((m) => m.Odr.load());
    return this.odr;
  }

  /**
   * The options of a page of this file: a workbook shows one sheet at a time, under tabs; a pdf
   * or a text document `paged` shows one page at a time, turned like a book's.
   */
  private pageOptions(
    odr: Odr,
    bytes: Uint8Array,
    name: string,
    paged = false,
  ): { options: OpenOptions; kind: PagedKind | null } {
    let sheet = false;
    let kind: PagedKind | null = null;
    try {
      const type = odr.detect(bytes, name).fileTypes.at(-1);
      const info = odr.fileTypes().find((t) => t.fileType === type);
      sheet = info?.documentType === odr.enums.DocumentType.spreadsheet;
      if (info?.extensions.includes("pdf")) kind = "pdf";
      else if (
        info?.documentType === odr.enums.DocumentType.text &&
        info?.category === odr.enums.FileCategory.document
      )
        kind = "text";
    } catch {}
    const single = odr.enums.HtmlPageLayout.single;
    const options: OpenOptions = { ...PAGE, name };
    if (sheet && single !== undefined) options.pageLayout = single;
    // As OpenDocument.web lays one page out: it fills the frame's width, without the column's
    // gaps and shadows.
    if (paged && kind && single !== undefined) {
      options.pageLayout = single;
      options.pageBorders = false;
      options.textDocumentPageBorders = false;
      const fitWidth = odr.enums.HtmlViewportMode.fit_width_by_view;
      if (fitWidth !== undefined) options.viewportMode = fitWidth;
    }
    return { options, kind };
  }

  render(
    bytes: Uint8Array,
    name: string,
    password?: string,
    options: { edit?: boolean; paged?: boolean } = {},
  ): Promise<Rendered> {
    const run = this.queue.then(async () => {
      const odr = await this.load();
      let doc: ReturnType<Odr["open"]>;
      // Edited, a document scrolls: turning to a page renders it again.
      const paged = options.paged === true && options.edit !== true;
      const { options: open, kind } = this.pageOptions(odr, bytes, name, paged);
      try {
        doc = odr.open(bytes, { ...open, ...(options.edit ? { editable: true } : {}) });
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
        const editable = !password && changeable(doc);
        const page = {
          editable,
          editing: editable && options.edit === true,
          pagedKind: kind,
          paged: paged && kind !== null,
          ...about(doc),
        };
        return { kind: "page", html: withBridge(doc.render(0).html, page), editable } as const;
      } catch (error) {
        throw new DocumentError(plain(error));
      } finally {
        doc.close();
      }
    });
    this.queue = run.catch(() => {});
    return run;
  }

  /** Runs after what was asked before it. */
  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work);
    this.queue = run.catch(() => {});
    return run;
  }

  /**
   * A document kept open for people writing in it together. Throws DocumentError if it can't be
   * changed here. Close it when they are done.
   */
  live(bytes: Uint8Array, name: string): Promise<LiveDocument> {
    return this.enqueue(async () => {
      const odr = await this.load();
      let doc: Document | undefined;
      try {
        doc = odr.open(bytes, {
          ...this.pageOptions(odr, bytes, name).options,
          editable: true,
          collaborativeEditing: true,
        });
        if (doc.isPasswordEncrypted() || !changeable(doc))
          throw new DocumentError("this document can't be changed here");
        return new LiveDocument(doc, (work) => this.enqueue(work));
      } catch (error) {
        doc?.close();
        if (error instanceof DocumentError) throw error;
        throw new DocumentError("this document can't be changed here");
      }
    });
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
        if (doc.isPasswordEncrypted() || !changeable(doc))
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
   * A pdf with the marks made in its page (what `odr.annotation.getAnnotations()` collected).
   * Throws DocumentError in plain words.
   */
  annotate(bytes: Uint8Array, name: string, annotations: string): Promise<Uint8Array> {
    return this.enqueue(async () => {
      const odr = await this.load();
      let doc: Document | undefined;
      try {
        doc = odr.open(bytes, { name });
        if (!doc.isAnnotatable()) throw new DocumentError("this pdf can't take marks");
        return doc.annotate(annotations);
      } catch (error) {
        if (error instanceof DocumentError) throw error;
        throw new DocumentError("the marks couldn't be saved; the file is as it was");
      } finally {
        doc?.close();
      }
    });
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
        if (doc.capabilities().translateText) {
          // Control characters left out: a damaged file read as text is mostly those.
          const text = printable(doc.text())
            .replace(/[ \t\f\v]+/g, " ")
            .replace(/\s*\n\s*/g, "\n")
            .trim();
          return text.slice(0, TEXT_LIMIT) || undefined;
        }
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

/** A document open for editing together: OpenDocument.core orders the edits and merges them. */
export class LiveDocument {
  private readonly doc: Document;
  private readonly enqueue: <T>(work: () => Promise<T>) => Promise<T>;

  constructor(doc: Document, enqueue: <T>(work: () => Promise<T>) => Promise<T>) {
    this.doc = doc;
    this.enqueue = enqueue;
  }

  /** The document as it is now, as a page that connects as `as`. */
  page(as: LivePage): Promise<{ html: string; revision: number }> {
    return this.enqueue(async () => {
      const revision = this.doc.editRevision();
      const live = { ...as, revision };
      const page = { editable: true, editing: true, live, ...about(this.doc) };
      return { html: withBridge(this.doc.render(0).html, page), revision };
    });
  }

  /**
   * Applies a change, whole or not at all; answers its revision and what it became after the
   * changes since its base, for the other pages. Throws EditRefused.
   */
  apply(transaction: Transaction): Promise<{ revision: number; ops: unknown[] }> {
    return this.enqueue(async () => {
      try {
        const done = this.doc.applyTransaction(transaction) as EditResult & { ops: unknown[] };
        return { revision: done.revision, ops: done.ops };
      } catch (error) {
        throw new EditRefused((error as Error).message);
      }
    });
  }

  /** The document as a file, in its own format. */
  save(): Promise<Uint8Array> {
    return this.enqueue(async () => this.doc.save());
  }

  close(): Promise<void> {
    return this.enqueue(async () => {
      this.doc.close();
    });
  }
}

/** Without control characters but tab and line breaks. */
function printable(text: string): string {
  let out = "";
  for (const c of text) {
    const code = c.charCodeAt(0);
    if (code >= 32 ? code !== 127 : code === 9 || code === 10 || code === 13) out += c;
  }
  return out;
}

/** Most text kept of one document, for search. */
const TEXT_LIMIT = 200_000;

/**
 * A document's text, for search, where OpenDocument.core writes none (`text()`): taken from the
 * page the renderer makes (scripts and styles left out, tags removed).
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

/** Whether a document can be edited and saved here; asking throws for a pdf. */
function changeable(doc: Document): boolean {
  try {
    return doc.isEditable() && doc.isSavable();
  } catch {
    return false;
  }
}

/** What can be shown one page at a time: a pdf, or a document of text (not a txt or a sheet). */
export type PagedKind = "pdf" | "text";

/** What the page says about itself to the app, besides what its scripts tell. */
interface PageFacts {
  editable: boolean;
  editing: boolean;
  live?: LivePage & { revision: number };
  /** A sheet shown only in part (too many cells for a page). */
  cut: boolean;
  /** A pdf that can take marks. */
  annotatable: boolean;
  /** A pdf whose pages may be turned, moved, added and removed (its permissions can refuse that
   *  and still take marks). */
  arrange: boolean;
  /** Not a pdf that refuses to be printed. */
  printable: boolean;
  /** What it is, if it can be shown a page at a time, and whether it is. */
  pagedKind: PagedKind | null;
  paged: boolean;
  /** The sheets of a workbook (the views after the first, which is all of it). */
  sheets: string[];
}

function about(
  doc: Document,
): Pick<PageFacts, "cut" | "annotatable" | "arrange" | "printable" | "sheets"> {
  let cut = false;
  let annotatable = false;
  let arrange = false;
  let sheets: string[] = [];
  try {
    const views = doc.listViews();
    cut = views.some((v) => v.sheetCut !== undefined);
    sheets = views.slice(1).map((v) => v.name);
  } catch {}
  try {
    annotatable = doc.capabilities().annotate && doc.isAnnotatable();
    // Either permission lets a reader rearrange the pages, as in OpenDocument.web.
    const allowed = annotatable ? doc.permissions() : null;
    arrange = annotatable && (!allowed || allowed.assemble || allowed.modifyContents);
  } catch {}
  let printable = true;
  try {
    // Only a pdf states permissions; asking another document throws.
    const allowed = doc.permissions();
    printable = !allowed || allowed.print || allowed.printHighQuality;
  } catch {}
  return { cut, annotatable, arrange, printable, sheets };
}

/**
 * The host function goes first in the head: the renderer's scripts look for it when they run,
 * and a callback can come before the body is complete. The bridge goes in after the renderer's
 * scripts, at the end of the body.
 */
function withBridge(
  html: string,
  facts: Pick<PageFacts, "editable" | "editing"> & Partial<PageFacts> = {
    editable: false,
    editing: false,
  },
): string {
  const host =
    "<script>window.allodHost={post:function(m){parent.postMessage({allodDocument:true,type:'page',message:m},'*')}};</script>";
  // After `<head …>`, or else after the doctype: before it, the page would be in quirks mode.
  const head = /<head\b[^>]*>/i.exec(html) ?? /<!doctype[^>]*>/i.exec(html);
  const at = head ? head.index + head[0].length : 0;
  html = html.slice(0, at) + host + html.slice(at);
  const page = {
    cut: false,
    annotatable: false,
    arrange: false,
    printable: true,
    pagedKind: null,
    paged: false,
    sheets: [],
    live: null,
    ...facts,
  };
  const script = `<script>window.allodPage=${JSON.stringify(page).replace(/</g, "\\u003c")};${BRIDGE}</script>`;
  // A text file: Allod's type and colours, after the renderer's own (the last rule wins).
  if (html.includes('class="odr-text"')) {
    const close = html.indexOf("</head>");
    if (close >= 0) html = html.slice(0, close) + TEXT_THEME + html.slice(close);
  }
  const end = html.lastIndexOf("</body>");
  return end < 0 ? html + script : html.slice(0, end) + script + html.slice(end);
}
