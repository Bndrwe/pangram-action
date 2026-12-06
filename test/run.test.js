"use strict";

// End-to-end test: runs src/index.js as GitHub would, against mock Pangram + GitHub servers.
const test = require("node:test");
const assert = require("node:assert");
const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync, spawn } = require("node:child_process");
const { extractProse, globToRegExp, matchesAny, buildReport, COMMENT_MARKER } = require("../src/lib");

const AI_TEXT = "In today's rapidly evolving landscape, it is crucial to leverage cutting-edge solutions. ".repeat(10);
const HUMAN_TEXT = "I fixed the flaky login test. It was racing the session cookie, so I wait for the redirect now. ".repeat(6);

function mockServers() {
  const state = { tasks: {}, comments: [], posted: [], patched: [], pangramKeys: new Set() };
  let n = 0;
  const pangram = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      state.pangramKeys.add(req.headers["x-api-key"]);
      if (req.method === "POST" && req.url === "/task") {
        const { text, model } = JSON.parse(body);
        assert.strictEqual(model, "pangram-4");
        const id = `t${++n}`;
        state.tasks[id] = { text, polls: 0 };
        return res.end(JSON.stringify({ task_id: id }));
      }
      const m = req.url.match(/^\/task\/(.+)$/);
      if (m) {
        const t = state.tasks[m[1]];
        if (t.polls++ < 1) return res.end(JSON.stringify({ task_id: m[1], stage: "STAGE_RUNNING" }));
        const ai = t.text.includes("rapidly evolving");
        return res.end(JSON.stringify({
          stage: "STAGE_SUCCESS", text: t.text, version: "4.1",
          headline: ai ? "AI Generated" : "Human Written",
          prediction_short: ai ? "AI" : "Human",
          fraction_ai: ai ? 0.97 : 0, fraction_ai_assisted: ai ? 0.03 : 0, fraction_human: ai ? 0 : 1,
          windows: [{ text: t.text.slice(0, 200), label: ai ? "AI-Generated" : "Human Written", ai_assistance_score: ai ? 0.97 : 0.01, confidence: "High", start_index: 0, end_index: 200 }],
        }));
      }
      res.statusCode = 404; res.end("{}");
    });
  });
  const files = {
    "docs/launch-post.md": `---\ntitle: x\n---\n# Launch\n\n${AI_TEXT}\n\n\`\`\`js\nconst code = 1;\n\`\`\``,
    "CHANGELOG.md": HUMAN_TEXT,
    "notes/short.txt": "too short",
    "src/app.js": "console.log(1)",
  };
  const github = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const u = new URL(req.url, "http://x");
      assert.strictEqual(req.headers.authorization, "Bearer gh-token");
      if (u.pathname === "/repos/acme/site/pulls/7/files") {
        return res.end(JSON.stringify(Object.keys(files).map((f) => ({ filename: f, status: "modified" })).concat([{ filename: "old.md", status: "removed" }])));
      }
      const c = u.pathname.match(/^\/repos\/acme\/site\/contents\/(.+)$/);
      if (c) { assert.strictEqual(u.searchParams.get("ref"), "abc123"); return res.end(files[decodeURIComponent(c[1])]); }
      if (u.pathname === "/repos/acme/site/issues/7/comments" && req.method === "GET") return res.end(JSON.stringify(state.comments));
      if (u.pathname === "/repos/acme/site/issues/7/comments" && req.method === "POST") {
        const cm = { id: 99, body: JSON.parse(body).body }; state.comments.push(cm); state.posted.push(cm); return res.end(JSON.stringify(cm));
      }
      if (u.pathname === "/repos/acme/site/issues/comments/99" && req.method === "PATCH") {
        state.comments[0].body = JSON.parse(body).body; state.patched.push(99); return res.end("{}");
      }
      res.statusCode = 404; res.end("{}");
    });
  });
  return { pangram, github, state };
}

const listen = (s) => new Promise((r) => s.listen(0, "127.0.0.1", () => r(`http://127.0.0.1:${s.address().port}`)));

function runAction(env) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [path.join(__dirname, "..", "src", "index.js")], { env: { PATH: process.env.PATH, ...env } });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (out += d));
    p.on("close", (code) => resolve({ code, out }));
  });
}

test("unit: prose extraction strips code, front matter, links", () => {
  const p = extractProse("---\na: 1\n---\n# Hi\nSee [docs](http://x) and `code`.\n```\nx=1\n```\n<!-- c -->");
  assert.strictEqual(p, "Hi\nSee docs and .");
});

test("unit: globs", () => {
  assert.ok(globToRegExp("**/*.md").test("README.md"));
  assert.ok(globToRegExp("**/*.md").test("a/b/c.md"));
  assert.ok(!globToRegExp("docs/*.md").test("docs/a/b.md"));
  assert.ok(matchesAny("x.mdx", ["**/*.md", "**/*.mdx"]));
});

test("e2e: scans PR, posts sticky comment, updates it on rerun, fails over threshold", async () => {
  const { pangram, github, state } = mockServers();
  const [pUrl, gUrl] = await Promise.all([listen(pangram), listen(github)]);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pangram-"));
  const eventPath = path.join(dir, "event.json");
  fs.writeFileSync(eventPath, JSON.stringify({ pull_request: { number: 7, body: HUMAN_TEXT, head: { sha: "abc123" } } }));
  const env = (extra = {}) => ({
    GITHUB_EVENT_PATH: eventPath, GITHUB_REPOSITORY: "acme/site", GITHUB_API_URL: gUrl, PANGRAM_API_URL: pUrl,
    GITHUB_OUTPUT: path.join(dir, "out"), GITHUB_STEP_SUMMARY: path.join(dir, "summary"),
    "INPUT_PANGRAM-API-KEY": "pg-key", "INPUT_GITHUB-TOKEN": "gh-token", "INPUT_SCAN-PR-BODY": "true", ...extra,
  });

  try {
    const r1 = await runAction(env());
    assert.strictEqual(r1.code, 0, r1.out);
    assert.deepStrictEqual([...state.pangramKeys], ["pg-key"]);
    // PR body + launch-post + CHANGELOG scanned; short.txt skipped; .js and removed files ignored.
    assert.strictEqual(Object.keys(state.tasks).length, 3);
    assert.ok(!Object.values(state.tasks).some((t) => t.text.includes("const code")), "code blocks must be stripped");
    assert.strictEqual(state.posted.length, 1);
    const body = state.comments[0].body;
    assert.ok(body.startsWith(COMMENT_MARKER));
    assert.match(body, /\*\*1 of 3\*\* scanned texts look AI-written/);
    assert.match(body, /`docs\/launch-post\.md` \| 🔴 AI Generated \| 97%/);
    assert.match(body, /Skipped \(under minimum length\): `notes\/short.txt`/);
    const out = fs.readFileSync(path.join(dir, "out"), "utf8");
    assert.match(out, /max-fraction-ai<<__PANGRAM_EOF__\n0.97\n/);
    assert.match(out, /flagged-count<<__PANGRAM_EOF__\n1\n/);
    assert.ok(fs.readFileSync(path.join(dir, "summary"), "utf8").includes("Pangram AI text check"));
    assert.ok(!r1.out.includes("pg-key") || r1.out.includes("::add-mask::pg-key"));

    const r2 = await runAction(env({ "INPUT_FAIL-THRESHOLD": "0.8" }));
    assert.strictEqual(r2.code, 1, "should fail over threshold");
    assert.match(r2.out, /::error::AI fraction 97% is at or above the 80% threshold/);
    assert.strictEqual(state.posted.length, 1, "second run must update, not duplicate");
    assert.deepStrictEqual(state.patched, [99]);
  } finally {
    pangram.close(); github.close();
  }
});

test("unit: report with nothing scannable", () => {
  assert.match(buildReport([{ label: "PR description", skipped: true }]), /No text long enough/);
});

test("e2e: non-PR event is a no-op warning", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pangram-"));
  fs.writeFileSync(path.join(dir, "e.json"), "{}");
  const r = await runAction({ GITHUB_EVENT_PATH: path.join(dir, "e.json"), "INPUT_PANGRAM-API-KEY": "k" });
  assert.strictEqual(r.code, 0);
  assert.match(r.out, /Not a pull_request event/);
});

test("e2e: PR description is skipped by default", async () => {
  const { pangram, github, state } = mockServers();
  const [pUrl, gUrl] = await Promise.all([listen(pangram), listen(github)]);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pangram-"));
  const eventPath = path.join(dir, "event.json");
  fs.writeFileSync(eventPath, JSON.stringify({ pull_request: { number: 7, body: AI_TEXT, head: { sha: "abc123" } } }));
  try {
    const r = await runAction({ GITHUB_EVENT_PATH: eventPath, GITHUB_REPOSITORY: "acme/site", GITHUB_API_URL: gUrl, PANGRAM_API_URL: pUrl, "INPUT_PANGRAM-API-KEY": "pg-key", "INPUT_GITHUB-TOKEN": "gh-token" });
    assert.strictEqual(r.code, 0, r.out);
    assert.strictEqual(Object.keys(state.tasks).length, 2, "only the two long doc files");
    assert.ok(!state.comments[0].body.includes("PR description"));
  } finally {
    pangram.close(); github.close();
  }
});
