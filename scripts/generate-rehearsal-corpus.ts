/**
 * Generate the Newegg rehearsal corpus and the portal upload from a catalogue
 * export, verify the corpus by replaying the whole list through the real
 * resolution and read paths, and refuse to write it on any gap.
 *
 * 🔴 Local rehearsal tooling. The corpus is SYNTHETIC and holds a client's
 * catalogue: it is gitignored and is never committed or pushed.
 *
 * Usage (TypeScript importing `src/`, so compile the project first):
 *   npx tsc -p tsconfig.json --outDir <tmp>/build
 *   node <tmp>/build/scripts/generate-rehearsal-corpus.js \
 *     <catalogue.csv> test/corpus/rehearsal-newegg.json.gz <upload.csv>
 *
 * `test/corpus/` is what the Dockerfile copies to `/app/corpus/`, so an image
 * built afterwards replays it with
 * `RESOLUTION_REPLAY_CORPUS=/app/corpus/rehearsal-newegg.json.gz`.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";

import {
  catalogueCsv,
  generateRehearsalCorpus,
  parseCatalogueCsv,
  verifyRehearsalCorpus,
} from "./rehearsal-corpus.js";

const [csvPath, corpusPath, uploadPath] = process.argv.slice(2);
if (!csvPath || !corpusPath || !uploadPath) {
  console.error(
    "usage: generate-rehearsal-corpus <catalogue.csv> <corpus.json.gz> <upload.csv>",
  );
  process.exit(2);
}

const rows = parseCatalogueCsv(readFileSync(csvPath, "utf8"));
const started = Date.now();
const { corpus, products } = await generateRehearsalCorpus(rows);
const report = await verifyRehearsalCorpus(corpus, products);

const fates = { carried: 0, mismatch: 0, none: 0 };
for (const p of products) fates[p.fate]++;
const json = JSON.stringify(corpus);
const share = (n: number): string =>
  `${n} (${((100 * n) / products.length).toFixed(1)}%)`;

console.log(
  [
    `rows ${rows.length}, accepted by the gateway's rule ${products.length}`,
    `fates: carried ${share(fates.carried)}, mismatched barcode ${share(fates.mismatch)}, no result ${share(fates.none)}`,
    `entries ${corpus.entries.length}: searches ${corpus.entries.filter((e) => e.url.includes("/p/pl?d=")).length}, ` +
      `product pages ${corpus.entries.filter((e) => e.url.includes("/p/N82E168")).length}, ` +
      `category pages ${corpus.entries.filter((e) => e.url.includes("/SubCategory/")).length}`,
    `uncompressed ${(json.length / 1e6).toFixed(1)} MB`,
    `replayed: verified ${share(report.verified)}, unproven (review) ${share(report.unproven)}, not carried ${share(report.notFound)}`,
    `read: ${report.pageReadings} page readings, ${report.pageReadingFailures.length} failed; ` +
      `${report.walks} category walks, ${report.walkFailures.length} not valid, ${report.cardsFound} cards found`,
    `gaps ${report.gaps.length}; ${((Date.now() - started) / 1000).toFixed(0)} s`,
  ].join("\n"),
);

if (
  report.gaps.length > 0 ||
  report.pageReadingFailures.length > 0 ||
  report.walkFailures.length > 0
) {
  console.error(
    [...report.gaps, ...report.pageReadingFailures, ...report.walkFailures]
      .slice(0, 20)
      .join("\n"),
  );
  console.error("refused: the corpus does not cover the real paths");
  process.exit(1);
}

const gz = gzipSync(json);
writeFileSync(corpusPath, gz);
writeFileSync(uploadPath, catalogueCsv(rows));
console.log(
  `wrote ${corpusPath} (${(gz.length / 1e6).toFixed(1)} MB gzip) and ${uploadPath} (${rows.length} rows)`,
);
