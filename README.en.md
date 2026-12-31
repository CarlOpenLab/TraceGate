<div align="center">
  <img src="docs/assets/logo.svg" width="72" height="72" alt="TraceGate Logo" />
  <h1>TraceGate</h1>
  <p><strong>AI executes and captures the evidence; humans sign off — requirement-by-requirement screenshot &amp; video acceptance review board</strong></p>
  <p>
    <a href="README.md">简体中文</a> ·
    <a href="README.en.md">English</a> ·
    <a href="https://carlopenlab.github.io/TraceGate/">Landing Page</a>
  </p>
  <p>
    <img alt="Node.js" src="https://img.shields.io/badge/Node.js-%5E20.19%20%7C%20%5E22.12%20%7C%20%3E%3D24-171916?style=flat-square" />
    <img alt="Midscene" src="https://img.shields.io/badge/Midscene-1.21-0d6a4c?style=flat-square" />
    <img alt="Playwright" src="https://img.shields.io/badge/Playwright-1.66-171916?style=flat-square" />
    <img alt="MCP Ready" src="https://img.shields.io/badge/MCP-Ready-0d6a4c?style=flat-square" />
    <img alt="ACP + OpenAI Compatible" src="https://img.shields.io/badge/Providers-ACP%20%7C%20OpenAI--compatible-4a4f47?style=flat-square" />
  </p>
</div>

![TraceGate Review Board](docs/assets/board.png)

## Table of Contents

- [What Is TraceGate](#what-is-tracegate)
- [Key Features](#key-features)
- [Architecture & State Model](#architecture--state-model)
- [Quick Start](#quick-start)
- [Model Providers](#model-providers)
- [Ways to Use](#ways-to-use)
  - [1. Web UI & Built-in Demo](#1-web-ui--built-in-demo)
  - [2. CLI](#2-cli)
  - [3. MCP for AI Coding Agents](#3-mcp-for-ai-coding-agents)
  - [4. HTTP API](#4-http-api)
- [Request Schema](#request-schema)
- [Artifacts & Data Layout](#artifacts--data-layout)
- [Environment Variables & Scripts](#environment-variables--scripts)
- [FAQ](#faq)

---

## What Is TraceGate

After an AI edits a web UI, **“the model says it passed” is not the same as “you approve it.”**
- DOM assertions verify text, but cannot judge visual fidelity, transitions, or click feedback.
- AI visual assertions (such as Midscene's `assert`) can look at the screen, yet occasionally pass things a human reviewer would reject.

**TraceGate** splits the responsibilities cleanly: **AI drives the browser and captures evidence; humans make the final call.** It breaks a change into a list of requirements (`requirements[]`), runs natural-language steps (`act`) and advisory assertions (`assert`) via [Midscene](https://midscenejs.com/) on Playwright Chromium, and produces an independent **screenshot (`.png`) and/or screen recording (`.webm`)** for each requirement on an Artideck-style **acceptance review board**:

1. **Create a board and get a link instantly:** `reviewUrl` is returned immediately (non-blocking); capture runs sequentially in the background.
2. **Side-by-side comparison:** inspect *Design Reference / Before* alongside *Built Screenshot* and *Recording* on one card. The AI assertion result appears as an advisory badge.
3. **Human sign-off per item:** each requirement can be **Approved**, **Rejected**, or commented on, with filters for All / Pending / Rejected. Share the URL with teammates.
4. **Targeted rerun loop:** after fixing rejected items in code, rerun **only the rejected ones** (or specific `ids`). The round number increments, prior evidence is archived into `history`, and the verdict resets to `pending` until everything reaches `approved`.

> Use TraceGate directly via the Web UI or CLI, or attach it as an **MCP Server** to AI coding agents (Claude Code, Cursor, CodeBuddy, Codex, etc.) so they can run the full *submit → wait for human review → fix from comments → rerun* loop autonomously.

## Key Features

- **Per-requirement evidence:** 1–100 items per board (`requirements[]`). Every item has its own steps, assertion, starting URL, evidence mode, and round number, and runs on a fresh page so state does not leak between items.
- **Up to 3-column visual comparison:** pass `referenceImage` (design mockup) and `beforeImage` (pre-fix screenshot) to compare alongside the built screenshot and recording. Local images are copied into the run folder; `http(s)://` and `data:` URLs are also supported.
- **Decoupled AI vs. human outcomes:** separates capture `status`, advisory `autoCheck`, and human `verdict`. You can reject even when the AI assertion passes (e.g., motion or micro-interaction issues), and a dedicated `unverified` count surfaces failed captures or failed AI checks.
- **Targeted rerun with history:** reruns default to `rejected` items only, or explicit `ids`. Prior rounds and comments are preserved, and concurrent writes on the same board are serialized with an in-memory lock plus atomic file writes.
- **Two pluggable model providers:**
  - `openai-compatible` (default): Midscene's native client talks directly to any OpenAI-compatible vision model endpoint.
  - `acp`: bridges Midscene's inference requests to a local **ACP Agent CLI** (presets for CodeBuddy, OpenCode, Claude Code, Codex, plus custom commands), reusing your local agent's model and credentials.
- **Zero-friction local workflow:** CLI and MCP **auto-spawn the local server** (`127.0.0.1:4310`) if it isn't running. A built-in `/demo` page and example payloads let you try it in a minute.
- **Persistent login state:** run `npm run login -- <url>` once in a headed browser; cookies are saved in `data/browser-profile` and reused by future captures.

## Architecture & State Model

![TraceGate Workflow & Architecture](docs/assets/architecture.en.svg)

### Three Dimensions Per Requirement

| Field | Values | Meaning |
| --- | --- | --- |
| `status` (capture) | `queued` / `running` / `ready` / `failed` | Browser evidence progress. `ready` means evidence files were captured completely; `failed` means navigation, `act`, or saving evidence failed |
| `autoCheck` (AI assertion) | `{ passed: boolean, detail?: string }` or unset | Result of Midscene `assert()` when `acceptance` is set. **Advisory only — never approves or rejects for you** |
| `verdict` (human) | `pending` / `approved` / `rejected` | Final human decision made on the board (or via API) |

### Board-Level Status (`review.status`)

Computed on read by `summarizeReview`:

- `capturing` — any requirement is `queued` or `running`.
- `changes_requested` — no active capture and at least one requirement has `verdict === 'rejected'`.
- `approved` — no active capture and **every** requirement is `approved`.
- `in_review` — otherwise (capture finished, at least one requirement is still `pending`).

**When is a review considered “settled” (`isReviewSettled`)?** Every requirement is neither `queued` nor `running`, and none has `verdict === 'pending'`. This is the exact condition used by CLI `--wait` and MCP `wait_for_acceptance_review`.

**What does `unverified` mean?** The number of items with `status === 'failed'` or `autoCheck.passed === false`. It is highlighted on the board header and in the *Unverified / Needs Attention* section of `changes.md`.

---

## Quick Start

### Prerequisites

- **Node.js**: `^20.19.0 || ^22.12.0 || >=24.0.0` (matches `@midscene/web` engines).
- **Playwright Chromium**: install via `npx playwright install chromium` (ffmpeg for video recording is installed alongside it).
- **A model “brain”**: either an OpenAI-compatible vision model API, or a local ACP agent CLI (such as `codebuddy`) you can already run.

### Three Steps to Run

```bash
# 1. Clone & install
git clone https://github.com/CarlOpenLab/TraceGate.git
cd TraceGate
npm install
npx playwright install chromium

# 2. Start the local server (defaults to http://127.0.0.1:4310)
npm run serve
```

Then open **<http://127.0.0.1:4310>**:

1. Go to the **模型配置 (Model Config)** tab, configure an OpenAI-compatible model or pick an ACP Agent (see [Model Providers](#model-providers)), and click **保存配置 (Save)**.
2. Go to the **发起评审 (Create Review)** tab, click **填入示例 (Fill Example)** (pre-filled with the built-in `http://127.0.0.1:4310/demo` page), then click **创建评审并开始采集 (Create & Capture)**.
3. You land on the review board immediately while evidence is captured in the background. Approve or reject each item. You can also open <http://127.0.0.1:4310/demo> directly to see the target page.

Or kick it off from the CLI (it auto-starts the local server if one isn't running):

```bash
npm run cli -- --file examples/review-request.json
# Prints: Review board: http://127.0.0.1:4310/?review=...
```

> **Note:** Model config is validated **at creation time** (`POST /api/reviews`). With the default provider `openai-compatible`, missing API key / model name / model family fails fast with `openai-compatible provider is not configured: missing ...`. Configure it first, or pass `provider: "acp"`.

---

## Model Providers

### Precedence

```
Per-request fields (provider / agent) > data/config.json (saved via Web UI) > Environment variables > Defaults
```

The config file defaults to `data/config.json` (override with `TRACEGATE_CONFIG_FILE`). The Web UI's Model Config tab writes it through `PUT /api/config` with `0600` permissions; API responses mask the API key (`hasApiKey` and `apiKeyMasked`).

### Option A: `openai-compatible` (Default)

Uses Midscene's native client to call any OpenAI-compatible vision model endpoint.

**Method 1: Web UI (easiest)**
In `http://127.0.0.1:4310` → **模型配置**, select `openai-compatible` and fill in:
- **Base URL**: e.g. `https://api.openai.com/v1` or a compatible gateway URL
- **Model Name**: e.g. `gpt-4o`, `qwen3-vl-plus`, `doubao-seed-1-6-vision`, etc.
- **API Key**: your secret key
- **Model Family (required)**: selects Midscene's coordinate-parsing branch. Dropdown candidates in the UI include `gpt-5`, `gpt-6`, `qwen3-vl`, `qwen2.5-vl`, `doubao-seed`, `doubao-vision`, `gemini`, `glm-v`, `kimi`, `vlm-ui-tars`, etc. (check what your Midscene version supports).
- **Protocol**: `openai-chat` (default) or `openai-responses`

**Method 2: Environment Variables**

| Config Key | Env Variable (fallback) | Notes |
| --- | --- | --- |
| `provider` | `TRACEGATE_PROVIDER=openai-compatible` | Already the default |
| `baseUrl` | `MIDSCENE_MODEL_BASE_URL` (or `OPENAI_BASE_URL`) | Default `https://api.openai.com/v1` |
| `apiKey` | `MIDSCENE_MODEL_API_KEY` (or `OPENAI_API_KEY`) | Required |
| `modelName` | `MIDSCENE_MODEL_NAME` | Required |
| `modelFamily` | `MIDSCENE_MODEL_FAMILY` | Required for Midscene coordinate parsing |
| `protocol` | `MIDSCENE_MODEL_PROTOCOL` | `openai-chat` (default) or `openai-responses` |

**Method 3: Write `data/config.json` directly**

```json
{
  "provider": "openai-compatible",
  "openaiCompatible": {
    "baseUrl": "https://dashscope.aliyuncs.com/compatible-mode/v1",
    "apiKey": "sk-your-key",
    "modelName": "qwen3-vl-plus",
    "modelFamily": "qwen3-vl",
    "protocol": "openai-chat"
  }
}
```

### Option B: `acp` (Local ACP Agent as the Brain)

Instead of calling an HTTP model endpoint, TraceGate spawns a local CLI subprocess over the Agent Client Protocol (ACP). `src/acp.ts` adapts Midscene's OpenAI-format inference calls (including screenshots) into ACP prompts.

**Built-in Agent Presets** (`src/agents.ts`):

| Preset ID (`agent`) | Command | Description |
| --- | --- | --- |
| `codebuddy` (default) | `codebuddy --acp` | Native ACP mode of Tencent CodeBuddy CLI |
| `opencode` | `opencode acp` | Native ACP mode of OpenCode CLI |
| `claude-code` | `npx -y @zed-industries/claude-code-acp` | Claude Code via Zed's official ACP adapter |
| `codex` | `npx -y @zed-industries/codex-acp` | Codex via Zed's official ACP adapter |

> On Windows, `npx` presets automatically resolve to `npx.cmd`.

**How to configure (pick one):**
1. **Web UI Model Config tab:** choose `acp`, pick a preset agent, and save (you can also adjust the per-prompt `timeoutMs`, default `180000` ms).
2. **Environment variables:**
   ```bash
   export TRACEGATE_PROVIDER=acp
   export TRACEGATE_ACP_AGENT=codebuddy        # codebuddy / opencode / claude-code / codex
   export TRACEGATE_ACP_TIMEOUT_MS=180000      # per-prompt timeout, max 3600000 ms
   ```
3. **Custom ACP command** (bypasses presets):
   ```bash
   export TRACEGATE_PROVIDER=acp
   export TRACEGATE_ACP_COMMAND=/path/to/my-acp-agent
   # Either space-separated flags or a JSON string array:
   export TRACEGATE_ACP_ARGS='["serve","--stdio"]'
   # Subprocess working directory (default: data/acp-work/<presetId>)
   export TRACEGATE_ACP_CWD=/path/to/your/project
   ```

**Per-request override:** any creation call (Web form, CLI `--provider` / `--agent`, MCP args, HTTP body) can pass `provider` and `agent` to override global settings for that single board.

**Verify your ACP agent** before running a full review — tests handshake, text reply, and vision (red square image recognition):

```bash
npm run agent:check -- --agent codebuddy
# Optional flags: --timeout 120000, --text-only (skips vision check)
```
TraceGate relies on vision to locate UI elements, so look for `ok: true` and `checks.vision: true` in the JSON output.

---

## Ways to Use

### 1. Web UI & Built-in Demo

Start `npm run serve` and open `http://127.0.0.1:4310` (configure with `TRACEGATE_PORT` / `TRACEGATE_HOST`, default host `127.0.0.1`):

- **验收看板 (Review Board):** default tab. Open `/?review=<reviewId>` to jump directly to a board and share that URL with others. The page polls and refreshes capture/review status automatically.
- **发起评审 (Create Review):** form-based requirement editor, with JSON round-tripping (*从表单生成 JSON* / *应用 JSON 到表单*) and a *use raw JSON directly* checkbox. Creating returns you to the board immediately while capture runs in the background.
- **历史记录 (History):** lists all review boards and exposes the change timeline view (reads `data/docs/timeline.md` if it exists).
- **模型配置 (Model Config):** switch providers, edit model settings, save, and inspect live `/health` readiness.
- **`/demo`:** built-in static demo page with three interactions (notification toggle, counter, modal) that pairs with `examples/review-request.json`.

**Reusing login sessions for protected apps:**
```bash
npm run login -- https://your-internal-app.example.com/login
```
A headed Chromium window opens. Log in (password, QR code, SSO — anything), then **close the browser window**. The profile is persisted at `data/browser-profile`, and subsequent TraceGate captures launch with that profile.

> Do not run `npm run login` and an active capture at the same time — both share `data/browser-profile` and Chromium will refuse a second instance on a locked profile. Server-side captures are already serialized through an in-memory queue (`src/queue.ts`) so batches never fight over the profile.

### 2. CLI

Run via `npm run cli -- ...` from the TraceGate root directory (`src/cli.ts`):

```text
Usage: npm run cli -- (--file requirements.json | --requirements-json '[...]' | --prompt "...")
  [--url https://...] [--evidence both|screenshot|video] [--assert "..."] [--changes-json '[...]']
  [--wait] [--timeout 1800000] [--sync]
```

Additional flags: `--name`, `--provider acp|openai-compatible`, `--agent <presetId>`, `--headed` (show the browser window).

**Which server does the CLI talk to?**
- Defaults to `http://127.0.0.1:4310` (or `TRACEGATE_PORT` if set).
- If unreachable, the CLI spawns a detached background `src/server.ts` and waits up to 20s for health.
- If `TRACEGATE_SERVER_URL=http://host:port` is set, it connects **only** to that URL and throws if unreachable (no auto-spawn).

**Common examples:**

```bash
# A. Create a board and return immediately (exit code 0); humans review in the browser
npm run cli -- --file examples/review-request.json

# B. Create a board and block until humans finish reviewing (for scripts / CI gates)
npm run cli -- --file examples/review-request.json --wait --timeout 1800000
# Polls every 2s. Exits with code 1 if timed out or final status !== 'approved'.

# C. Single natural-language prompt (legacy shorthand converted into one requirement)
npm run cli -- --prompt "Click the Go button on the page" \
  --url "https://example.com" \
  --assert "Page shows Done" \
  --evidence both --headed

# D. Legacy synchronous machine-only check (POST /api/record)
npm run cli -- --file examples/acceptance-request.json --sync
# Waits for capture (NOT human verdicts), prints full JSON, writes acceptance.json.
# Exits with code 1 if machine status === 'failed'.

# E. Override provider/agent for just this run
npm run cli -- --prompt "Click the notification toggle once" --url http://127.0.0.1:4310/demo \
  --provider acp --agent opencode --evidence screenshot
```

### 3. MCP for AI Coding Agents

TraceGate ships a stdio MCP server (`src/mcp.ts` on `@modelcontextprotocol/sdk`) purpose-built for an agent's *edit → verify → wait for human → fix → rerun* loop.

**Configuration:** merge this into your MCP client config (see `mcp-config.example.json`):

```json
{
  "mcpServers": {
    "tracegate": {
      "command": "npx",
      "args": ["tsx", "src/mcp.ts"],
      "cwd": "/absolute/path/to/TraceGate"
    }
  }
}
```

> - `cwd` must point to the TraceGate repository root (needed for `tsx` resolution and the default relative `./data` directory).
> - **Windows note:** some MCP clients cannot spawn a bare `npx` without a shell. Use `"command": "npx.cmd"` if that happens (or run in an environment where `npx` resolves directly).
> - You do not need to keep `npm run serve` running beforehand: MCP tools call `ensureLocalServer()` and start the local HTTP server on demand.

**The 8 MCP Tools:**

| Tool | Purpose | Key Params / Returns |
| --- | --- | --- |
| `create_acceptance_review` | Create a per-requirement review board. **Returns immediately** | Same input as the create-review API (`requirements`, `url`, `evidence`, `provider`, `agent`, plus legacy `prompt`/`changes`). Returns `reviewId`, `reviewUrl`, initial `status`/`counts` |
| `wait_for_acceptance_review` | Poll until **human review is settled** (no item active, none `pending`) | `reviewId`, `timeoutMs` (default 300000, max 1800000). Returns `timedOut`, per-item `verdict`/`comments`/evidence URLs. Timeout returns current snapshot with `timedOut: true` (not an error) |
| `get_acceptance_review` | Read current board verdicts, comments, auto-check results, and evidence URLs now | `reviewId` |
| `rerun_acceptance_review` | Re-capture **rejected items only** (or specific `ids`) on the same board | `reviewId`, optional `ids: string[]` (omitted = all `rejected`). Returns immediately; each target's round increments and verdict resets to `pending` |
| `list_agents` | Inspect active provider, model readiness, and ACP agent presets | No params. Returns `current`, `providers`, `agents`, `openaiCompatible` status, `configFile` |
| `list_recordings` | List past review boards and recordings (newest first) | No params |
| `record_screen` | **Legacy** synchronous one-shot capture: run prompt, wait for capture, return machine summary + `reviewUrl` | `prompt` (required), `url`, `assert`, `changes`, etc. Does **not** wait for human sign-off |
| `get_timeline` | Return raw text of `data/docs/timeline.md` | No params (empty string if missing) |

**Prompt template for your AI coding agent** (paste into system/project instructions):

```text
After making frontend changes, use the TraceGate MCP tools for acceptance:
1. Break the change into concrete requirements[] (each with title, prompt (browser steps),
   acceptance (expected visual state), optional referenceImage/beforeImage) and call create_acceptance_review.
2. Share the returned reviewUrl with the user and call wait_for_acceptance_review.
3. If status is 'approved', you're done. If 'changes_requested' (rejected items exist), read the
   comments on each rejected item, fix the code (restart the dev server first if needed), and call
   rerun_acceptance_review (omit ids to rerun all rejected items only).
4. Repeat until all requirements are approved or the user stops you. Never treat your own
   autoCheck pass as human acceptance.
```

### 4. HTTP API

Default base URL: `http://127.0.0.1:4310`. All responses are JSON unless noted.

| Method & Path | Description |
| --- | --- |
| `GET /` or `GET /playground` | Web single-page app (Board / Create / History / Config) |
| `GET /demo` | Built-in demo target page |
| `GET /health` | Server health and active provider/model readiness |
| `GET /api/config` | Effective config (masked key), agent presets, defaults, `modelStatus` |
| `PUT` / `POST /api/config` | Persist config to `data/config.json` (`provider`, `openaiCompatible`, `acp`, `clearApiKey`) |
| `GET /api/models` | Available model list and current selection |
| `POST /api/reviews` | Create board and start background capture. Returns **202** + `reviewView` (`id`, `reviewUrl`, `status`, `counts`) |
| `GET /api/reviews` | List all v2 review boards (newest first) |
| `GET /api/reviews/:id` | Single board detail (with `status`, `counts`, `reviewUrl`) |
| `PATCH /api/reviews/:id/requirements/:reqId` | Submit human verdict and/or comment. Body: `{ "verdict": "approved"\|"rejected"\|"pending", "comment": "...", "author": "..." }` (at least `verdict` or non-empty `comment` required) |
| `POST /api/reviews/:id/rerun` | Rerun items. Body: `{ "ids": ["req-2"] }`; omit or pass empty `ids` to rerun all `rejected` items. Returns **202** |
| `POST /api/record` | Legacy **synchronous** machine check. Blocks until capture completes; returns `RecordResult` (`acceptance`, `artifacts`, `status`) |
| `GET /api/records` / `GET /api/records/:id` | List all records / read a record's `manifest.json` |
| `GET /api/timeline` | Returns `data/docs/timeline.md` as `text/markdown` |
| `GET` / `HEAD /files/:reviewId/:filename` | Serves evidence & report files with HTTP `Range` support (seekable video). Filenames restricted to allowlist/patterns |

**cURL examples:**

```bash
# 1. Create a board
curl -X POST http://127.0.0.1:4310/api/reviews \
  -H "Content-Type: application/json" \
  -d '{
    "name": "Toggle acceptance",
    "url": "http://127.0.0.1:4310/demo",
    "evidence": "both",
    "requirements": [
      { "id": "toggle", "title": "Notification toggle", "prompt": "Click the notification toggle button once", "acceptance": "Status shows ON" }
    ]
  }'

# 2. Reject with a comment
curl -X PATCH http://127.0.0.1:4310/api/reviews/<reviewId>/requirements/toggle \
  -H "Content-Type: application/json" \
  -d '{"verdict":"rejected","comment":"The enabled state color is too gray; use brand green","author":"lan"}'

# 3. Rerun all rejected items after fixing code
curl -X POST http://127.0.0.1:4310/api/reviews/<reviewId>/rerun \
  -H "Content-Type: application/json" \
  -d '{}'
```

---

## Request Schema

Accepted top-level fields when creating a review (Web form JSON, `POST /api/reviews`, MCP `create_acceptance_review`, CLI `--file`):

| Field | Type / Default | Description |
| --- | --- | --- |
| `name` | string, optional | Board title |
| `url` | string, optional | Default starting URL; can be overridden per requirement. Capture opens the item URL (falling back to top-level `url`, or a blank page if both are unset). If the item has neither `prompt` nor `acceptance`, no model session is created and it simply screenshots the page |
| `evidence` | `'both' \| 'screenshot' \| 'video'`, default `'both'` | Default evidence mode; individual requirements can override |
| `requirements` | `RequirementInput[]`, 1–100 items | Recommended structured list (below). Legacy fallback order when omitted: `changes` > `prompt` |
| `viewport` | `{ width, height }`, default `1280×720` | Browser viewport (width 320–7680, height 240–4320) |
| `headed` | boolean, default `false` | Run with visible browser window |
| `timeoutMs` | number, default `180000` | Default per-requirement timeout (1–3,600,000 ms) |
| `provider` | `'openai-compatible' \| 'acp'`, default from config | Provider override for this board |
| `agent` | string, optional | ACP preset ID override (`codebuddy` / `opencode` / `claude-code` / `codex`) |
| `metadata` | object, optional | Arbitrary metadata stored in the manifest (e.g., `agentId`, `iteration`) |
| `prompt` / `assert` | string | Legacy shorthand: wrapped into a single requirement when `requirements` and `changes` are absent |
| `changes` | `ChangeItem[]` | Legacy shorthand: each `scope`/`description`/`acceptance` becomes a requirement when `requirements` is absent |
| `repoDir` / `baseRef` | string | `repoDir` also serves as base for relative reference image paths and, when provided, runs `git diff <baseRef\|"HEAD~1">` and appends changed-file summary items |

Fields of each item in `requirements[]`:

| Field | Required | Description |
| --- | --- | --- |
| `title` | Yes | Requirement title (1–500 chars) |
| `id` | No | Only letters, digits, `_`, `-`, max 80 chars. Auto-generated as `req-1`, `req-2`… if omitted. Must be unique within a board |
| `description` | No | What changed / expected behavior. Used as fallback for `prompt` if `prompt` is empty |
| `prompt` | No | Natural-language browser steps passed to Midscene `act()` |
| `url` | No | Per-item starting URL (falls back to top-level `url`) |
| `acceptance` | No | Expected visual state passed to Midscene `assert()` to produce advisory `autoCheck` |
| `evidence` | No | `'both'` / `'screenshot'` / `'video'` (note: if `act` or navigation fails, a screenshot is taken anyway to aid debugging) |
| `referenceImage` | No | Design mockup: local path (relative to `repoDir` or server cwd) or `http(s)` / `data:` URL. Shown in the left column as *Design Reference (Approved)* |
| `beforeImage` | No | Pre-fix screenshot: same formats as `referenceImage`. Shown as *Before* (ideal for bug before/after verification) |
| `timeoutMs` | No | Per-item timeout override (1–3,600,000 ms) |

> Error handling detail: if `prompt` (`act()`) fails, TraceGate still captures a screenshot and marks `status: 'failed'` (and `autoCheck` fails). `acceptance` assertion only runs when `act()` succeeded.

## Artifacts & Data Layout

Runtime data lives in `data/` by default (ignored by `.gitignore`):

```
data/
├── config.json                 # Model/provider config saved from the UI (0600 permissions)
├── browser-profile/            # Persistent Chromium profile (stores login cookies)
├── acp-work/                   # Default cwd for ACP agent subprocesses (per preset)
├── docs/
│   └── timeline.md             # File read by /api/timeline and get_timeline
├── midscene_run/report/        # Raw Midscene HTML trace reports
└── recordings/<reviewId>/      # Everything for one review board
    ├── manifest.json           # Single source of truth: items, status, verdict, comments, history
    ├── changes.md              # Markdown acceptance report (rewritten live on verdict/comment changes)
    ├── case.yaml               # YAML cases generated at creation time (gotoUrl / act / assert)
    ├── <reqId>-r1.png          # Round 1 screenshot (subsequent rounds: -r2.png, -r3.png...)
    ├── <reqId>-r1.webm         # Round 1 recording
    ├── ref-<reqId>.png         # Local referenceImage copied into the run folder
    ├── before-<reqId>.png      # Local beforeImage copied into the run folder
    ├── report.html             # Midscene trace report copied after batch capture finishes
    └── acceptance.json         # Machine metrics JSON, written only by --sync / POST /api/record
```

`reviewId` looks like `ISO-timestamp-6hexchars` (e.g. `2026-12-31T14-00-00-000Z-a1b2c3`). Files are served at `/files/<reviewId>/<filename>`.

## Environment Variables & Scripts

### Server & Runtime Variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `TRACEGATE_PORT` | `4310` | HTTP port |
| `TRACEGATE_HOST` | `127.0.0.1` | HTTP bind address (use `0.0.0.0` to expose on LAN, at your own network-security discretion) |
| `TRACEGATE_DATA_DIR` | `./data` | Root data directory (recordings, config, browser profile, Midscene run dir) |
| `TRACEGATE_CONFIG_FILE` | `<DATA_DIR>/config.json` | Custom config file path |
| `TRACEGATE_SERVER_URL` | unset | Server URL used by CLI/MCP. When set, local auto-spawn is **disabled** |

Provider and ACP variables are documented in [Model Providers](#model-providers).

### npm Scripts (`package.json`)

| Command | Description |
| --- | --- |
| `npm run serve` | Run HTTP server & Web UI in the foreground (`tsx src/server.ts`) |
| `npm run mcp` | Start stdio MCP server (`tsx src/mcp.ts`) |
| `npm run cli` | Run the CLI (`tsx src/cli.ts`) |
| `npm run login -- <url>` | Open a headed persistent browser to log in manually; close window to save cookies |
| `npm run agent:check` | ACP handshake, text & vision self-check (`--agent`, `--timeout`, `--text-only`) |
| `npm run typecheck` | Run `tsc --noEmit` |
| `npm test` | Run `node --test` unit tests (normalization, summary state machine, rerun & history, concurrent patch safety, HTTP Range & filename allowlist) |

## FAQ

**1. Creating a review fails with `openai-compatible provider is not configured: missing ...`?**
The default provider is `openai-compatible`. Either save valid settings in the Web UI's Model Config tab, export `MIDSCENE_MODEL_*` variables (including `MIDSCENE_MODEL_FAMILY`), or create the review with `provider: "acp"`.

**2. Why do requirements capture one by one instead of in parallel?**
Captures share one persistent browser profile (`data/browser-profile`) to reuse cookies, and Chromium locks a profile to a single instance. TraceGate intentionally serializes capture batches in a queue (`src/queue.ts`). To make runs faster, choose `evidence: "screenshot"` where video isn't needed, keep `prompt` focused, or tune `timeoutMs`.

**3. The AI assertion passed — why isn't the board `approved`?**
By design, `acceptance` / `autoCheck` is an advisory badge, not a sign-off. The board only becomes `approved` when a human sets `verdict: "approved"` on every requirement (via UI or API) and no capture tasks remain. Likewise, you can manually approve something the AI assertion failed on. Note that `unverified` still counts any item with `status: "failed"` or `autoCheck.passed === false`, regardless of verdict, so you can spot contradictions.

**4. Are `referenceImage` / `beforeImage` sent to the model?**
No. They are rendered side-by-side for **human** reviewers on the board. Only live page screenshots and your `prompt` / `acceptance` text are sent to the model.

**5. I changed the port and now the CLI / MCP tools can't reach the server?**
Make sure both the server and the CLI/MCP client use the same `TRACEGATE_PORT` (CLI and MCP read `TRACEGATE_PORT` and pass it to auto-spawned servers). Also check `TRACEGATE_SERVER_URL`: if set on the client side, CLI/MCP will only talk to that exact URL and refuse to auto-start a local server.
