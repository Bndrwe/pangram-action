"use strict";

const DEFAULT_PANGRAM_BASE = "https://text.external-api.pangram.com";
const COMMENT_MARKER = "<!-- pangram-ai-text-check -->";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- Pangram client ----------

class PangramClient {
  constructor({ apiKey, model = "pangram-4", baseUrl = DEFAULT_PANGRAM_BASE, pollMs = 1500, timeoutMs = 120000, fetchImpl = fetch }) {
    if (!apiKey) throw new Error("Missing Pangram API key");
    this.apiKey = apiKey;
    this.model = model;
    this.baseUrl = baseUrl.replace(/\/$/, "");
    this.pollMs = pollMs;
    this.timeoutMs = timeoutMs;
    this.fetch = fetchImpl;
  }

  async _req(method, path, body) {
    const res = await this.fetch(`${this.baseUrl}${path}`, {
      method,
      headers: { "x-api-key": this.apiKey, "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      const hint = { 401: "check your API key", 402: "your Pangram account is out of credits", 403: "this model is not enabled for your key" }[res.status];
      throw new Error(`Pangram ${method} ${path} failed: ${res.status}${hint ? ` (${hint})` : ""} ${text}`.trim());
    }
    return res.json();
  }

  async detect(text) {
    const { task_id } = await this._req("POST", "/task", { text, model: this.model, public_dashboard_link: false });
    if (!task_id) throw new Error("Pangram did not return a task_id");
    const started = Date.now();
    for (;;) {
      const r = await this._req("GET", `/task/${encodeURIComponent(task_id)}`);
      if (r.stage === "STAGE_SUCCESS") return r;
      if (r.stage === "STAGE_FAILED") throw new Error(`Pangram task failed: ${r.headline || "unknown error"}`);
      if (Date.now() - started > this.timeoutMs) throw new Error(`Pangram task ${task_id} timed out`);
      await sleep(this.pollMs);
    }
  }
}

// ---------- Text helpers ----------

function globToRegExp(glob) {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        // "**/" matches zero or more directories
        if (glob[i + 2] === "/") { re += "(?:.*/)?"; i += 2; } else { re += ".*"; i += 1; }
      } else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

function matchesAny(path, globs) {
  return globs.some((g) => globToRegExp(g).test(path));
}

// Remove things that aren't prose so Pangram sees only human-readable text.
function extractProse(text) {
  return String(text || "")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/^---\n[\s\S]*?\n---\n/, "") // front matter
    .replace(/```[\s\S]*?```/g, " ") // fenced code
    .replace(/~~~[\s\S]*?~~~/g, " ")
    .replace(/`[^`\n]*`/g, " ") // inline code
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ") // images
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1") // links -> text
    .replace(/<[^>]+>/g, " ") // html tags
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+\.)\s+/gm, "") // md markers
    .replace(/[*_]{1,3}([^*_\n]+)[*_]{1,3}/g, "$1")
    .replace(/^\s*\|?[-:\s|]+\|?\s*$/gm, " ") // table rules
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const wordCount = (t) => (t.match(/\S+/g) || []).length;

// ---------- Report ----------

const pct = (x) => `${Math.round((x || 0) * 100)}%`;
const VERDICT_ICON = { AI: "🔴", Mixed: "🟡", Human: "🟢" };

function truncate(s, n) {
  s = s.replace(/\s+/g, " ").trim();
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

function buildReport(results, { failThreshold } = {}) {
  const scanned = results.filter((r) => r.result);
  const skipped = results.filter((r) => r.skipped);
  const errored = results.filter((r) => r.error);

  const lines = [COMMENT_MARKER, "## Pangram AI text check", ""];
  if (!scanned.length) {
    lines.push("No text long enough to scan in this PR.");
  } else {
    const flagged = scanned.filter((r) => r.result.prediction_short !== "Human");
    lines.push(
      flagged.length
        ? `**${flagged.length} of ${scanned.length}** scanned text${scanned.length > 1 ? "s" : ""} look AI-written or AI-assisted.`
        : `All ${scanned.length} scanned text${scanned.length > 1 ? "s" : ""} look human-written. ✅`,
      "",
      "| Source | Verdict | AI | AI-assisted | Human |",
      "|---|---|---|---|---|"
    );
    for (const r of scanned) {
      const v = r.result;
      const icon = VERDICT_ICON[v.prediction_short] || "⚪";
      lines.push(`| ${r.label} | ${icon} ${v.headline || v.prediction_short} | ${pct(v.fraction_ai)} | ${pct(v.fraction_ai_assisted)} | ${pct(v.fraction_human)} |`);
    }

    const passages = [];
    for (const r of flagged) {
      const wins = (r.result.windows || [])
        .filter((w) => w.label !== "Human Written")
        .sort((a, b) => (b.ai_assistance_score || 0) - (a.ai_assistance_score || 0))
        .slice(0, 3);
      for (const w of wins) passages.push(`- **${r.label}** · ${w.label} (${w.confidence} confidence): “${truncate(w.text, 180)}”`);
    }
    if (passages.length) {
      lines.push("", "<details><summary>Flagged passages</summary>", "", ...passages, "", "</details>");
    }
    if (failThreshold != null) {
      lines.push("", `Fails at ≥ ${pct(failThreshold)} AI.`);
    }
  }
  if (skipped.length) lines.push("", `<sub>Skipped (under minimum length): ${skipped.map((r) => r.label).join(", ")}</sub>`);
  if (errored.length) lines.push("", `⚠️ Could not scan: ${errored.map((r) => `${r.label} (${r.error})`).join("; ")}`);
  lines.push("", "<sub>Powered by [Pangram](https://www.pangram.com) AI detection. Scores are probabilities, so treat a flag as a reason to look closer.</sub>");
  return lines.join("\n");
}

// ---------- GitHub client ----------

class GitHubClient {
  constructor({ token, apiUrl = "https://api.github.com", fetchImpl = fetch }) {
    this.token = token;
    this.apiUrl = apiUrl.replace(/\/$/, "");
    this.fetch = fetchImpl;
  }

  async req(method, path, body, accept = "application/vnd.github+json") {
    const res = await this.fetch(`${this.apiUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.token}`,
        Accept: accept,
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "pangram-ai-text-check",
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) throw new Error(`GitHub ${method} ${path} failed: ${res.status} ${await res.text().catch(() => "")}`);
    return accept.includes("raw") ? res.text() : res.json();
  }

  async listPrFiles(repo, number) {
    const all = [];
    for (let page = 1; page <= 30; page++) {
      const batch = await this.req("GET", `/repos/${repo}/pulls/${number}/files?per_page=100&page=${page}`);
      all.push(...batch);
      if (batch.length < 100) break;
    }
    return all;
  }

  getFileAtRef(repo, path, ref) {
    const p = path.split("/").map(encodeURIComponent).join("/");
    return this.req("GET", `/repos/${repo}/contents/${p}?ref=${encodeURIComponent(ref)}`, null, "application/vnd.github.raw+json");
  }

  async upsertComment(repo, number, body) {
    let existing = null;
    for (let page = 1; page <= 10 && !existing; page++) {
      const batch = await this.req("GET", `/repos/${repo}/issues/${number}/comments?per_page=100&page=${page}`);
      existing = batch.find((c) => c.body && c.body.includes(COMMENT_MARKER));
      if (batch.length < 100) break;
    }
    if (existing) return this.req("PATCH", `/repos/${repo}/issues/comments/${existing.id}`, { body });
    return this.req("POST", `/repos/${repo}/issues/${number}/comments`, { body });
  }
}

// ---------- Orchestration ----------

async function run({ pangram, github, repo, pr, paths, scanPrBody, minWords, maxFiles, log = console.log }) {
  const targets = [];
  if (scanPrBody) targets.push({ label: "PR description", load: async () => pr.body || "" });

  const files = (await github.listPrFiles(repo, pr.number))
    .filter((f) => f.status !== "removed" && matchesAny(f.filename, paths))
    .slice(0, maxFiles);
  for (const f of files) targets.push({ label: `\`${f.filename}\``, load: () => github.getFileAtRef(repo, f.filename, pr.head.sha) });

  const results = [];
  for (const t of targets) {
    try {
      const prose = extractProse(await t.load());
      if (wordCount(prose) < minWords) {
        log(`skip ${t.label}: ${wordCount(prose)} words`);
        results.push({ label: t.label, skipped: true });
        continue;
      }
      log(`scan ${t.label} (${wordCount(prose)} words)`);
      results.push({ label: t.label, result: await pangram.detect(prose) });
    } catch (e) {
      log(`error ${t.label}: ${e.message}`);
      results.push({ label: t.label, error: e.message });
    }
  }
  return results;
}

module.exports = { PangramClient, GitHubClient, run, buildReport, extractProse, wordCount, globToRegExp, matchesAny, COMMENT_MARKER };
