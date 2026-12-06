#!/usr/bin/env node
"use strict";

// Local try-out: PANGRAM_API_KEY=... node src/cli.js README.md docs/intro.md
// Prints the same report the Action posts on a PR.
const fs = require("fs");
const { PangramClient, buildReport, extractProse, wordCount } = require("./lib");

async function main() {
  const files = process.argv.slice(2);
  if (!files.length) {
    console.error("Usage: PANGRAM_API_KEY=... node src/cli.js <file> [file...]");
    process.exit(2);
  }
  const pangram = new PangramClient({ apiKey: process.env.PANGRAM_API_KEY, baseUrl: process.env.PANGRAM_API_URL || undefined });
  const results = [];
  for (const f of files) {
    const prose = extractProse(fs.readFileSync(f, "utf8"));
    if (wordCount(prose) < 50) { results.push({ label: `\`${f}\``, skipped: true }); continue; }
    try {
      results.push({ label: `\`${f}\``, result: await pangram.detect(prose) });
    } catch (e) {
      results.push({ label: `\`${f}\``, error: e.message });
    }
  }
  console.log(buildReport(results));
}

main().catch((e) => { console.error(e.message); process.exit(1); });
