// Regenerate the verbatim OCR behind `test:reppage`'s 5.0 fixtures.
//
//   npx tsx tools/rep-fixtures-ocr.mts
//
// Runs the app's own Windows OCR (`ocrImage`, the same call the capture loop makes) over every
// still in tools/fixtures/rep-page-5.0/ and writes tools/fixtures/rep-page-5.0/ocr.json, one OCR
// line per row so a diff shows exactly which line moved. The test reads that file rather than
// running OCR itself, so the text half of the suite stays fast and runs anywhere; the pixel half
// reads the stills directly.
//
// 🔑 Regenerate only when the stills change. The point of a fixture is that it does not move under
// the code it tests, and Windows OCR can return slightly different boxes across Windows updates.
import { readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ocrImage, stopOcrWorker } from "../src/screen-read.js";

const DIR = "tools/fixtures/rep-page-5.0";
const out: string[] = [];
for (const f of readdirSync(DIR).filter((n) => n.endsWith(".jpg")).sort()) {
  const r = await ocrImage(join(DIR, f));
  const rows = [...r.lines]
    .sort((a, b) => a.y - b.y || a.x - b.x)
    .map((l) => "    " + JSON.stringify([l.x, l.y, l.w, l.h, l.text]));
  out.push(`  ${JSON.stringify(f)}: { "w": ${r.w}, "h": ${r.h}, "lines": [\n${rows.join(",\n")}\n  ] }`);
  console.log(`${f}: ${r.lines.length} lines`);
}
writeFileSync(join(DIR, "ocr.json"), "{\r\n" + out.join(",\r\n").replace(/\n/g, "\r\n") + "\r\n}\r\n");
stopOcrWorker();
