# Pangram AI Text Check

A GitHub Action that runs [Pangram](https://www.pangram.com) AI detection on every pull request. It scans changed Markdown and docs (and, if you turn it on, the PR description), then posts one comment listing a verdict per file and the passages most likely written by AI.

I wrote it for repos where prose matters: docs, blogs, changelogs, and marketing sites. It never looks at code.

## What it posts

> ## Pangram AI text check
> **1 of 3** scanned texts look AI-written or AI-assisted.
>
> | Source | Verdict | AI | AI-assisted | Human |
> |---|---|---|---|---|
> | `blog/release-notes.md` | 🟢 Human Written | 0% | 0% | 100% |
> | `docs/launch-post.md` | 🔴 AI Generated | 97% | 3% | 0% |
> | `CHANGELOG.md` | 🟢 Human Written | 0% | 0% | 100% |

On each new push the Action edits that same comment instead of adding another. The report also goes to the job summary.

## Setup

Use it as `Bndrwe/pangram-action@v1`.

1. Add your Pangram API key as a repo secret named `PANGRAM_API_KEY`.
2. Copy [`examples/pangram.yml`](examples/pangram.yml) to `.github/workflows/pangram.yml`.

## Inputs

| Input | Default | What it does |
|---|---|---|
| `pangram-api-key` | required | Your Pangram API key |
| `paths` | `**/*.md,**/*.mdx,**/*.txt,**/*.rst` | Globs of changed files to scan |
| `scan-pr-body` | `false` | Also scan the PR description. Off by default because PRs from coding agents would get flagged every time |
| `min-words` | `50` | Skip short texts (unreliable) |
| `max-files` | `20` | Cap files per run to control credit use |
| `fail-threshold` | empty | Fail the check if any text is ≥ this AI fraction (0 to 1) |
| `comment` | `true` | Post/update the sticky PR comment |
| `model` | `pangram-4` | Pangram model |

Outputs: `max-fraction-ai`, `flagged-count`, `report`.

## Details

It has no dependencies and no build step; it's plain Node 20 using `fetch`. Before scanning, it strips code blocks, inline code, front matter, HTML and link URLs, so Pangram only ever sees prose. Files are read at the PR's head commit through the GitHub API, which means you don't need a checkout step.

Fork PRs get a read-only token. In that case the Action skips the comment, logs a warning, and still writes the report to the job summary.

## Try it locally

```bash
PANGRAM_API_KEY=your_key node src/cli.js README.md
```

## Tests

```bash
npm test   # runs the Action against mock Pangram and GitHub servers
```
