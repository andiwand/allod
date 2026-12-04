// Documents as pages: a text document, a sheet, a locked file, a damaged one.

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
  expect(page.html).toContain("window.allodEditing=true");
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
