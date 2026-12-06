"use strict";

// Zero-dependency entrypoint: reads inputs and event payload the way @actions/core does.
const fs = require("fs");
const { PangramClient, GitHubClient, run, buildReport } = require("./lib");

const input = (name, def = "") => {
  const v = process.env[`INPUT_${name.replace(/ /g, "_").toUpperCase()}`];
  return v === undefined || v === "" ? def : v.trim();
};
const setOutput = (name, value) => {
  const file = process.env.GITHUB_OUTPUT;
  const v = String(value);
  if (file) fs.appendFileSync(file, `${name}<<__PANGRAM_EOF__\n${v}\n__PANGRAM_EOF__\n`);
};
const summary = (md) => process.env.GITHUB_STEP_SUMMARY && fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md + "\n");
const fail = (msg) => { console.log(`::error::${msg}`); process.exitCode = 1; };

async function main() {
  const apiKey = input("pangram-api-key");
  if (!apiKey) return fail("pangram-api-key is required. Add it as a repository secret.");
  console.log(`::add-mask::${apiKey}`);

  const event = JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
  const pr = event.pull_request;
  if (!pr) {
    console.log("::warning::Not a pull_request event; nothing to scan.");
    return;
  }

  const thresholdRaw = input("fail-threshold");
  const failThreshold = thresholdRaw === "" ? null : Number(thresholdRaw);
  if (failThreshold != null && !(failThreshold >= 0 && failThreshold <= 1)) return fail("fail-threshold must be between 0 and 1");

  const repo = process.env.GITHUB_REPOSITORY;
  const github = new GitHubClient({ token: input("github-token"), apiUrl: process.env.GITHUB_API_URL });
  const pangram = new PangramClient({ apiKey, model: input("model", "pangram-4"), baseUrl: process.env.PANGRAM_API_URL || undefined });

  const results = await run({
    pangram,
    github,
    repo,
    pr,
    paths: input("paths", "**/*.md,**/*.mdx,**/*.txt,**/*.rst").split(",").map((s) => s.trim()).filter(Boolean),
    scanPrBody: input("scan-pr-body", "false") === "true",
    minWords: Number(input("min-words", "50")),
    maxFiles: Number(input("max-files", "20")),
  });

  const report = buildReport(results, { failThreshold });
  const scanned = results.filter((r) => r.result);
  const maxAi = Math.max(0, ...scanned.map((r) => r.result.fraction_ai || 0));
  const flagged = scanned.filter((r) => r.result.prediction_short !== "Human").length;

  setOutput("max-fraction-ai", maxAi);
  setOutput("flagged-count", flagged);
  setOutput("report", report);
  summary(report);

  if (input("comment", "true") === "true") {
    try {
      await github.upsertComment(repo, pr.number, report);
    } catch (e) {
      // Fork PRs get a read-only token; don't fail the check over it.
      console.log(`::warning::Could not post PR comment (${e.message.slice(0, 120)}). The report is in the job summary.`);
    }
  }

  if (failThreshold != null && maxAi >= failThreshold) {
    fail(`AI fraction ${Math.round(maxAi * 100)}% is at or above the ${Math.round(failThreshold * 100)}% threshold.`);
  }
}

main().catch((e) => fail(e.message));
