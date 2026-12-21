// Documents as pages: a text document, a sheet, a locked file, a damaged one.

import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import JSZip from "jszip";
import { beforeAll, expect, it } from "vitest";
import { DocumentRenderer, isDocument } from "../src/index.ts";

let renderer: DocumentRenderer;
beforeAll(() => {
  renderer = new DocumentRenderer();
});

/** A minimal OpenDocument text file. */
async function odt(text: string): Promise<Uint8Array> {
  const zip = new JSZip();
  zip.file("mimetype", "application/vnd.oasis.opendocument.text", { compression: "STORE" });
  zip.file(
    "META-INF/manifest.xml",
    `<?xml version="1.0" encoding="UTF-8"?><manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" manifest:version="1.2"><manifest:file-entry manifest:full-path="/" manifest:media-type="application/vnd.oasis.opendocument.text"/><manifest:file-entry manifest:full-path="content.xml" manifest:media-type="text/xml"/></manifest:manifest>`,
  );
  zip.file(
    "content.xml",
    `<?xml version="1.0" encoding="UTF-8"?><office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" office:version="1.2"><office:body><office:text><text:p>${text}</text:p></office:text></office:body></office:document-content>`,
  );
  return zip.generateAsync({ type: "uint8array" });
}

/** A one-page pdf saying `text`, its cross-reference table counted out. */
function pdf(text: string): Uint8Array {
  const stream = `BT /F1 24 Tf 72 720 Td (${text}) Tj ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let out = "%PDF-1.4\n";
  const at: number[] = [];
  objects.forEach((o, i) => {
    at.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const n of at) out += `${String(n).padStart(10, "0")} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(out);
}

it("knows documents by their names", () => {
  expect(isDocument("Report.DOCX")).toBe(true);
  expect(isDocument("taxes.pdf")).toBe(true);
  expect(isDocument("holiday.jpg")).toBe(false);
});

it("renders a document as a page with the bridge in it", async () => {
  const r = await renderer.render(await odt("Hello from Allod"), "hello.odt");
  expect(r.kind).toBe("page");
  if (r.kind !== "page") return;
  expect(r.html).toContain("Hello from Allod");
  expect(r.html).toContain("allodDocument");
  // A csv is a sheet.
  const csv = await renderer.render(new TextEncoder().encode("a,b\n1,2\n"), "numbers.csv");
  expect(csv.kind).toBe("page");
});

it("shows a text file in Allod's type and colours, and only a text file", async () => {
  const txt = await renderer.render(new TextEncoder().encode("hi\n"), "hello.txt");
  expect(txt.kind).toBe("page");
  if (txt.kind !== "page") return;
  expect(txt.html).toContain('--odr-text-mono:"IBM Plex Mono"');
  expect(txt.html).toMatch(/@font-face\{font-family:"IBM Plex Mono"[^}]*data:font\/woff2;base64,/);
  // After the renderer's own colours, so they win.
  expect(txt.html.lastIndexOf("--odr-text-gutter:#f2ece1")).toBeGreaterThan(
    txt.html.indexOf("--odr-text-gutter:"),
  );
  const doc = await renderer.render(await odt("Hello"), "hello.odt");
  if (doc.kind === "page") expect(doc.html).not.toContain("IBM Plex Mono");
});

it("says plainly when a file can't be read", async () => {
  // The start of a zip (as a .docx is), cut off.
  const broken = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0, 0, 0, 8, 0]);
  await expect(renderer.render(broken, "broken.docx")).rejects.toThrow(/can't be/);
});

it("gives a document's text for search, without scripts or styles", async () => {
  const text = await renderer.text(await odt("Taxes 2024 &amp; receipts"), "taxes.odt");
  expect(text).toContain("Taxes 2024 & receipts");
  expect(text).not.toMatch(/<|function|odr\./);
  const sheet = await renderer.text(new TextEncoder().encode("name,amount\nrent,900\n"), "x.csv");
  expect(sheet).toMatch(/rent[\s\S]*900/);
  expect(await renderer.text(new Uint8Array([1, 2, 3]), "broken.docx")).toBeUndefined();
});

it("says whether a document can be changed, and saves changes in its format", async () => {
  const page = await renderer.render(await odt("Draft"), "draft.odt", undefined, { edit: true });
  expect(page.kind).toBe("page");
  if (page.kind !== "page") return;
  expect(page.editable).toBe(true);
  expect(page.html).toContain(`"editing":true`);
  expect(page.html).toContain("allodHost");
  // No operations: saved as it was, still a document that opens.
  const none = JSON.stringify({ version: 3, ops: [] });
  const saved = await renderer.save(await odt("Draft"), "draft.odt", none);
  expect(await renderer.text(saved, "draft.odt")).toContain("Draft");
  // A damaged file: said plainly, nothing written.
  const broken = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0, 0, 0, 8, 0]);
  await expect(renderer.save(broken, "x.docx", none)).rejects.toThrow(
    /couldn't be saved|can't be changed/,
  );
});

it("shows a pdf, and writes marks made in its page into it", async () => {
  const bytes = pdf("Hello pdf");
  const page = await renderer.render(bytes, "hello.pdf");
  expect(page.kind).toBe("page");
  if (page.kind !== "page") return;
  expect(page.editable).toBe(false);
  expect(page.html).toContain(`"annotatable":true`);
  expect(await renderer.text(bytes, "hello.pdf")).toContain("Hello pdf");
  // No marks: the same pdf; a broken list of marks: said plainly.
  const none = await renderer.annotate(
    bytes,
    "hello.pdf",
    JSON.stringify({ version: 1, annotations: [] }),
  );
  expect(new TextDecoder().decode(none.slice(0, 5))).toBe("%PDF-");
  await expect(renderer.annotate(bytes, "hello.pdf", "not json")).rejects.toThrow(/marks/);
});

it("makes a workbook's page show one sheet at a time, under tabs", async () => {
  const page = await renderer.render(new TextEncoder().encode("a,b\n1,2\n"), "n.csv");
  if (page.kind !== "page") throw new Error("not a page");
  expect(page.html).toMatch(/"sheets":\[[^\]]*\]/);
});

it("shows a pdf or a text document a page at a time, where the reader asks, but not to edit", async () => {
  const facts = (html: string) =>
    JSON.parse(/window\.allodPage=(\{.*?\});/s.exec(html)?.[1] ?? "{}") as Record<string, unknown>;
  const single = /data-odr-page-layout="single"/;

  const book = await renderer.render(pdf("Chapter one"), "book.pdf", undefined, { paged: true });
  if (book.kind !== "page") throw new Error("not a page");
  expect(book.html).toMatch(single);
  expect(facts(book.html)).toMatchObject({
    pagedKind: "pdf",
    paged: true,
    printable: true,
    annotatable: true,
    arrange: true,
  });
  const scroll = await renderer.render(pdf("Chapter one"), "book.pdf");
  if (scroll.kind !== "page") throw new Error("not a page");
  expect(scroll.html).not.toMatch(single);
  expect(facts(scroll.html)).toMatchObject({ pagedKind: "pdf", paged: false });

  const text = await renderer.render(await odt("A story"), "story.odt", undefined, { paged: true });
  if (text.kind !== "page") throw new Error("not a page");
  expect(text.html).toMatch(single);
  expect(facts(text.html)).toMatchObject({ pagedKind: "text", paged: true });
  // Edited, it scrolls: turning to a page would make it again.
  const edited = await renderer.render(await odt("A story"), "story.odt", undefined, {
    paged: true,
    edit: true,
  });
  if (edited.kind !== "page") throw new Error("not a page");
  expect(facts(edited.html)).toMatchObject({ pagedKind: "text", paged: false, editing: true });

  // A sheet has no pages to turn; it shows a sheet at a time anyway.
  const sheet = await renderer.render(new TextEncoder().encode("a,b\n"), "n.csv", undefined, {
    paged: true,
  });
  if (sheet.kind !== "page") throw new Error("not a page");
  expect(facts(sheet.html)).toMatchObject({ pagedKind: null, paged: false });
});

it("reads documents' text in a thread of its own, and gives up on one that takes too long", async () => {
  const { TextReader } = await import("../src/index.ts");
  const reader = new TextReader();
  try {
    expect(await reader.text(await odt("Taxes in a worker"), "taxes.odt")).toContain(
      "Taxes in a worker",
    );
    expect(await reader.text(new Uint8Array([1, 2, 3]), "broken.docx")).toBeUndefined();
  } finally {
    await reader.close();
  }
  const slow = new TextReader({ timeLimitMs: 1 });
  try {
    expect(await slow.text(await odt("Too slow"), "slow.odt")).toBeUndefined();
  } finally {
    await slow.close();
  }
});

it("tells the app of a swipe across the page, but not where the page itself moves sideways", () => {
  const bridge = readFileSync(new URL("../src/bridge.js", import.meta.url), "utf8");
  /** The bridge in a page of `wide` px (the window is 400), its touches played by hand. */
  const page = (wide = 400) => {
    const on: Record<string, ((e: unknown) => void)[]> = {};
    const posted: { type?: string; direction?: string }[] = [];
    const root = { scrollWidth: wide, clientWidth: 400, parentElement: null };
    const target = { scrollWidth: 10, clientWidth: 10, parentElement: root };
    const document = {
      documentElement: root,
      scrollingElement: root,
      addEventListener: (type: string, fn: (e: unknown) => void) => {
        on[type] = [...(on[type] ?? []), fn];
      },
      getElementById: () => null,
    };
    const window = {
      innerWidth: 400,
      parent: { postMessage: (m: never) => posted.push(m) },
      addEventListener: () => {},
      allodPage: {},
    };
    runInNewContext(bridge, {
      window,
      document,
      getComputedStyle: () => ({ overflowX: "visible" }),
      print: () => {},
      setTimeout,
      clearTimeout,
    });
    const touch = (x: number, y: number) => ({ clientX: x, clientY: y });
    const swipe = (from: number, to: number, dy = 0) => {
      for (const fn of on.touchstart ?? []) fn({ touches: [touch(from, 100)], target });
      for (const fn of on.touchend ?? []) fn({ changedTouches: [touch(to, 100 + dy)] });
    };
    return { posted, swipe };
  };
  const narrow = page();
  narrow.swipe(300, 100);
  narrow.swipe(100, 300);
  narrow.swipe(200, 230); // too short
  narrow.swipe(300, 150, 200); // more down than across: scrolling
  expect(narrow.posted.filter((m) => m.type === "swipe").map((m) => m.direction)).toEqual([
    "next",
    "previous",
  ]);
  const wide = page(900);
  wide.swipe(300, 100);
  expect(wide.posted.filter((m) => m.type === "swipe")).toEqual([]);
});
