// The zip made in the browser opens with a standard reader.

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { uniqueZipNames, zipBlob } from "../src/zip.ts";

it("makes a zip a standard reader reads, names and bytes as they were", async () => {
  const unique = uniqueZipNames();
  const files = [
    { name: unique("Trip/a.jpg"), data: new Uint8Array([1, 2, 3]) },
    { name: unique("Trip/a.jpg"), data: new TextEncoder().encode("second") },
    {
      name: unique("Grüße.txt"),
      data: new TextEncoder().encode("hallo"),
      modified: new Date(2024, 4, 1),
    },
  ];
  expect(files.map((f) => f.name)).toEqual(["Trip/a.jpg", "Trip/a (2).jpg", "Grüße.txt"]);
  const dir = mkdtempSync(join(tmpdir(), "allod-zip-"));
  try {
    const path = join(dir, "x.zip");
    writeFileSync(path, new Uint8Array(await zipBlob(files).arrayBuffer()));
    // Python's zip reader: strict about CRCs, sizes and the central directory.
    const read = execFileSync(
      "python3",
      [
        "-c",
        "import sys,zipfile,json;z=zipfile.ZipFile(sys.argv[1]);assert z.testzip() is None;print(json.dumps({i.filename:z.read(i).decode('latin1') for i in z.infolist()}))",
        path,
      ],
      { encoding: "utf8" },
    );
    expect(JSON.parse(read)).toEqual({
      "Trip/a.jpg": "\u0001\u0002\u0003",
      "Trip/a (2).jpg": "second",
      "Grüße.txt": "hallo",
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("keeps names inside the zip's folder", () => {
  const unique = uniqueZipNames();
  expect(unique("../../etc/passwd")).toBe("_/_/etc/passwd");
  expect(unique("/abs/a.txt")).toBe("abs/a.txt");
  expect(unique("a\\..\\b.txt")).toBe("a/_/b.txt");
  expect(unique("")).toBe("file");
});
