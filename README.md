<div align="center">
  <img src="docs/assets/logo.svg" width="72" height="72" alt="TraceGate Logo" />
  <h1>TraceGate</h1>
  <p><strong>AI 跑腿执行取证，人来拍板签字 —— 逐需求截图 / 录屏验收看板与闭环工具</strong></p>
  <p>
    <a href="README.md">简体中文</a> ·
    <a href="README.en.md">English</a> ·
    <a href="https://carlopenlab.github.io/TraceGate/">在线落地页</a>
  </p>
  <p>
    <img alt="Node.js" src="https://img.shields.io/badge/Node.js-%5E20.19%20%7C%20%5E22.12%20%7C%20%3E%3D24-171916?style=flat-square" />
    <img alt="Midscene" src="https://img.shields.io/badge/Midscene-1.21-0d6a4c?style=flat-square" />
    <img alt="Playwright" src="https://img.shields.io/badge/Playwright-1.66-171916?style=flat-square" />
    <img alt="MCP Ready" src="https://img.shields.io/badge/MCP-Ready-0d6a4c?style=flat-square" />
    <img alt="ACP + OpenAI Compatible" src="https://img.shields.io/badge/Providers-ACP%20%7C%20OpenAI--compatible-4a4f47?style=flat-square" />
  </p>
</div>

![TraceGate 验收看板](docs/assets/board.png)

## 目录

- [这是什么](#这是什么)
- [核心特性](#核心特性)
- [架构与状态模型](#架构与状态模型)
- [快速开始](#快速开始)
- [推理配置（两种模型提供方）](#推理配置两种模型提供方)
- [使用方式](#使用方式)
  - [1. Web 界面与演示页](#1-web-界面与演示页)
  - [2. CLI 命令行](#2-cli-命令行)
  - [3. MCP 接入 AI 编程助手](#3-mcp-接入-ai-编程助手)
  - [4. HTTP API](#4-http-api)
- [请求字段参考](#请求字段参考)
- [产物与数据目录](#产物与数据目录)
- [环境变量与脚本](#环境变量与脚本)
- [常见问题](#常见问题)

---

## 这是什么

让 AI 改完前端页面后，**“模型自己说测过了”并不等于“你认可”**：
- 传统 DOM 断言能判断文本对不对，却判断不了视觉还原度、交互动效、按压反馈；
- Midscene 这类 AI 视觉断言能看截图，但偶尔也会误判通过。

**TraceGate** 的做法是：**AI 负责操作浏览器和留下证据，人负责最终签字**。它把一次变更拆成一条条需求（`requirements[]`），用 [Midscene](https://midscenejs.com/) + Playwright Chromium 依次执行自然语言操作（`act`）和参考断言（`assert`），为每条需求独立产出**截图（`.png`）和/或操作录屏（`.webm`）**，并生成一个 Artideck 风格的**在线验收看板**：

1. **发起评审 → 立即拿到链接**：提交后立即返回 `reviewUrl`（不阻塞等待采集），后台串行录制。
2. **同屏对照验收**：在看板上并排查看「参考设计 / 修复前（Before）」「实现截图（Built）」「操作录屏（Recording）」，AI 断言结果作为徽标展示。
3. **逐条拍板**：每条需求可「通过 / 驳回 / 发表评论」，支持筛选全部 / 待确认 / 已驳回，链接可直接发给同事协作。
4. **定向重跑闭环**：驳回后改代码，只重跑被驳回的项（或指定 `ids`）。轮次 `round` 自动 +1，旧证据归档进 `history`，人工结论重置为 `pending`，直到全部 `approved`。

> 你可以自己通过 Web / CLI 使用它，也可以把它作为 **MCP Server** 挂到 Claude Code、Cursor、CodeBuddy、Codex 等 AI 编程助手里，让 AI 自动走完“提交验收 → 等人审 → 按评论改代码 → 重跑”的完整闭环。

## 核心特性

- **逐需求独立证据链**：一次评审 1～100 条需求（`requirements[]`），每条有独立的操作步骤、断言、URL、证据模式和轮次，互不污染页面状态（每条新开页面执行）。
- **三栏对照看板**：支持传入 `referenceImage`（设计稿）和 `beforeImage`（修复前截图）与实现截图、录屏并排对比；本地图片自动复制进记录目录，也支持 `http(s)://` 和 `data:` URL。
- **人机结论解耦**：明确区分「采集状态 `status`」「AI 参考断言 `autoCheck`」「人工结论 `verdict`」。AI 断言过了但人不满意（如动效/细节问题）照样驳回；同时提供 `unverified`（未验证/需注意）计数。
- **局部重跑与历史归档**：重跑默认只针对 `rejected` 项，也可指定 `ids`；重跑不丢历史轮次证据和评论，且并发评论通过单看板写锁 + 原子写文件保证不丢更新。
- **两种推理提供方（Provider）自由切换**：
  - `openai-compatible`（默认）：Midscene 原生直连任意 OpenAI 兼容视觉模型接口。
  - `acp`：把 Midscene 的推理请求桥接到本地 **ACP Agent CLI**（内置 CodeBuddy、OpenCode、Claude Code、Codex 预设，或任意自定义命令），复用本地 Agent 的模型与登录态。
- **开箱即用的本地服务体验**：CLI 与 MCP 检测到本地服务未启动时会**自动拉起**后台服务（`127.0.0.1:4310`）；内置 `/demo` 演示页和示例配置，一分钟跑通。
- **登录态持久化**：`npm run login -- <url>` 在有头浏览器登录一次，Cookie 保存在 `data/browser-profile`，后续录制自动复用。

## 架构与状态模型

![TraceGate 工作流与架构](docs/assets/architecture.svg)

### 每条需求的三个状态维度

| 字段 | 取值 | 含义 |
| --- | --- | --- |
| `status`（采集状态） | `queued` / `running` / `ready` / `failed` | 浏览器证据采集进度。`ready` 表示采集与证据文件完整；`failed` 表示页面打开、`act` 执行或证据保存出错 |
| `autoCheck`（AI 参考断言） | `{ passed: boolean, detail?: string }` 或未设置 | `acceptance` 非空时由 Midscene 执行 `assert()` 的结果。**仅供参考，不会替你通过或驳回** |
| `verdict`（人工结论） | `pending` / `approved` / `rejected` | 人在看板上（或通过 API）给出的最终结论 |

### 看板整体状态 `review.status`

由 `summarizeReview` 实时计算（API 返回体中的 `status`）：

- `capturing`：仍有需求处于 `queued` 或 `running`。
- `changes_requested`：没有进行中的采集任务，且存在 `verdict === 'rejected'` 的需求。
- `approved`：没有进行中的采集任务，且所有需求都是 `approved`（全部通过）。
- `in_review`：其他情况（采集已完成，还有需求 `pending` 等人确认）。

**什么时候算“等完了”（`isReviewSettled`）？** 所有需求都不处于 `queued`/`running`，且每条的 `verdict` 都不再是 `pending`。这也是 CLI `--wait` 和 MCP `wait_for_acceptance_review` 的等待条件。

**`unverified`（未验证/需注意）是什么？** 统计满足 `status === 'failed'` 或 `autoCheck.passed === false` 的需求数，在看板摘要和 `changes.md` 的「未能验证 / 需注意项」中突出提醒。

---

## 快速开始

### 环境要求

- **Node.js**：`^20.19.0 || ^22.12.0 || >=24.0.0`（与 `@midscene/web` 的 engines 要求一致）。
- **Playwright Chromium**：通过 `npx playwright install chromium` 安装（视频录制所需的 ffmpeg 会随之一并安装）。
- **一个可用的模型“大脑”**：OpenAI 兼容的视觉模型 API，或本地可运行的 ACP Agent（如 `codebuddy`）。

### 三步跑起来

```bash
# 1. 克隆并安装依赖
git clone https://github.com/CarlOpenLab/TraceGate.git
cd TraceGate
npm install
npx playwright install chromium

# 2. 启动本地服务（默认 http://127.0.0.1:4310）
npm run serve
```

打开浏览器访问 **<http://127.0.0.1:4310>**：

1. 进入 **「模型配置」** 标签页，配置 OpenAI 兼容模型或选择 ACP Agent（见[下一节](#推理配置两种模型提供方)），点击「保存配置」。
2. 进入 **「发起评审」** 标签页，点击 **「填入示例」**（示例已指向内置演示页 `http://127.0.0.1:4310/demo`），再点击 **「创建评审并开始采集」**。
3. 页面立即跳转到验收看板，逐条观看截图/视频生成，然后点「通过」或「驳回」。你也可以直接打开演示页 <http://127.0.0.1:4310/demo> 体验目标页面效果。

也可以用 CLI 一键发起（即使没运行 `npm run serve`，CLI 也会自动帮你拉起本地服务）：

```bash
npm run cli -- --file examples/review-request.json
# 终端输出 Review board: http://127.0.0.1:4310/?review=...
```

> **注意**：在创建评审时（`POST /api/reviews`）就会校验模型配置。如果默认 provider `openai-compatible` 缺少 API Key / 模型名 / Model Family，会直接报 `openai-compatible provider is not configured: missing ...`。请先补齐配置，或在请求里指定 `provider: "acp"`。

---

## 推理配置（两种模型提供方）

### 配置优先级

```
单次请求参数（provider / agent） > data/config.json（网页保存） > 环境变量 > 内置默认值
```

配置文件默认位于 `data/config.json`（可用 `TRACEGATE_CONFIG_FILE` 指定其他路径），由网页「模型配置」页通过 `PUT /api/config` 写入，文件权限 `0600`，接口返回时 API Key 会做掩码处理（只返回 `hasApiKey` 和 `apiKeyMasked`）。

### 方式 A：`openai-compatible`（默认）

直连 Midscene 原生支持的 OpenAI 兼容视觉模型接口。

**方法一：网页配置（最简单）**
在 `http://127.0.0.1:4310` 的「模型配置」标签页选择 `openai-compatible`，填写后保存：
- **Base URL**：如 `https://api.openai.com/v1` 或网关兼容地址
- **Model Name**：如 `gpt-4o`、`qwen3-vl-plus`、`doubao-seed-1-6-vision` 等
- **API Key**：模型密钥
- **Model Family（必填）**：告诉 Midscene 用哪种坐标解析分支。界面下拉候选包括 `gpt-5`、`gpt-6`、`qwen3-vl`、`qwen2.5-vl`、`doubao-seed`、`doubao-vision`、`gemini`、`glm-v`、`kimi`、`vlm-ui-tars` 等（以你所用 Midscene 版本支持的模型分支为准）。
- **Protocol**：`openai-chat`（默认）或 `openai-responses`

**方法二：环境变量**

| 配置项 | 环境变量（备选环境变量） | 说明 |
| --- | --- | --- |
| `provider` | `TRACEGATE_PROVIDER=openai-compatible` | 默认即为 `openai-compatible` |
| `baseUrl` | `MIDSCENE_MODEL_BASE_URL`（或 `OPENAI_BASE_URL`） | 默认 `https://api.openai.com/v1` |
| `apiKey` | `MIDSCENE_MODEL_API_KEY`（或 `OPENAI_API_KEY`） | 无默认值，必填 |
| `modelName` | `MIDSCENE_MODEL_NAME` | 必填 |
| `modelFamily` | `MIDSCENE_MODEL_FAMILY` | 必填，用于 Midscene 坐标解析 |
| `protocol` | `MIDSCENE_MODEL_PROTOCOL` | `openai-chat`（默认）或 `openai-responses` |

**方法三：直接写 `data/config.json`**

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

### 方式 B：`acp`（本地 ACP Agent 当大脑）

不直接调 HTTP 模型接口，而是通过 Agent Client Protocol（ACP）启动一个本地 CLI 子进程，由 `src/acp.ts` 把 Midscene 的 OpenAI 格式推理请求（含截图）桥接给 ACP Agent。

**内置 Agent 预设**（定义在 `src/agents.ts`）：

| 预设 ID (`agent`) | 实际命令 | 说明 |
| --- | --- | --- |
| `codebuddy`（默认） | `codebuddy --acp` | 腾讯 CodeBuddy CLI 原生 ACP 模式 |
| `opencode` | `opencode acp` | OpenCode CLI 原生 ACP 模式 |
| `claude-code` | `npx -y @zed-industries/claude-code-acp` | 通过 Zed 官方适配器接入 Claude Code |
| `codex` | `npx -y @zed-industries/codex-acp` | 通过 Zed 官方适配器接入 Codex |

> Windows 下 `npx` 预设会自动使用 `npx.cmd`。

**配置方式（三选一）**：
1. **网页「模型配置」**：选择 `acp`，在下拉里选预设 Agent，保存（也可顺手填 Prompt 超时 `timeoutMs`，默认 180000ms）。
2. **环境变量**：
   ```bash
   export TRACEGATE_PROVIDER=acp
   export TRACEGATE_ACP_AGENT=codebuddy        # codebuddy / opencode / claude-code / codex
   export TRACEGATE_ACP_TIMEOUT_MS=180000      # 单次 ACP prompt 超时，上限 3600000
   ```
3. **完全自定义 ACP 命令**（不走预设表）：
   ```bash
   export TRACEGATE_PROVIDER=acp
   export TRACEGATE_ACP_COMMAND=/path/to/my-acp-agent
   # 支持空格分隔字符串或 JSON 字符串数组：
   export TRACEGATE_ACP_ARGS='["serve","--stdio"]'
   # ACP 子进程工作目录，默认 data/acp-work/<presetId>
   export TRACEGATE_ACP_CWD=/path/to/your/project
   ```

**单次请求覆盖**：任何创建请求（Web 表单、CLI `--provider`/`--agent`、MCP 参数、HTTP body）都可以带 `provider` 和 `agent` 字段临时覆盖全局配置，例如某个看板单独用 `opencode` 跑。

**ACP 自检工具**：配置好后先跑一下自检（测试握手、文本回复、红色图片视觉识别）：

```bash
npm run agent:check -- --agent codebuddy
# 可选 --timeout 120000；--text-only 跳过视觉测试（但 TraceGate 定位元素依赖视觉，不建议跳过）
```
返回 JSON 中 `ok: true` 且 `checks.vision: true` 即可投入使用。

---

## 使用方式

### 1. Web 界面与演示页

启动 `npm run serve` 后访问 `http://127.0.0.1:4310`（端口/监听地址可用 `TRACEGATE_PORT` / `TRACEGATE_HOST` 修改，默认仅监听 `127.0.0.1`）：

- **验收看板**：默认页，通过 `/?review=<reviewId>` 直接定位某块看板（URL 可分享）。看板会自动轮询刷新采集和评审状态，无需手动刷新页面。
- **发起评审**：可视化表单逐条添加需求，支持「从表单生成 JSON」「应用 JSON 到表单」以及勾选「提交时直接使用上方 JSON」。创建成功立即跳转看板，后台异步采集。
- **历史记录**：列出所有看板（含状态徽标）并提供「变更验收时间线」入口（读取 `data/docs/timeline.md`，若文件存在）。
- **模型配置**：切换 Provider、填模型参数、保存配置并实时查看「当前生效状态」（`/health`）。
- **`/demo` 演示页**：内置纯静态演示页面（通知开关、计数器、弹窗三个交互），专门配合 `examples/review-request.json` 快速体验。

**需要登录态的网站**：
```bash
npm run login -- https://your-internal-app.example.com/login
```
执行后会打开一个 Chromium 窗口，你在里面完成登录（扫码/密码/SSO 均可），**登录完成后直接关闭浏览器窗口**，脚本就会把登录态保留在 `data/browser-profile`。之后 TraceGate 录制时通过这个持久化目录启动浏览器，自动带着 Cookie。

> 注意：`npm run login` 和正式录制共用 `data/browser-profile` 目录，**不要同时运行**，否则会因浏览器 profile 锁冲突失败。服务端的录制任务本身通过内存队列（`src/queue.ts`）串行执行，同一时刻只跑一批，避免互相抢占浏览器 profile。

### 2. CLI 命令行

通过 `npm run cli -- ...` 调用 `src/cli.ts`（请在 TraceGate 项目根目录执行）：

```text
Usage: npm run cli -- (--file requirements.json | --requirements-json '[...]' | --prompt "...")
  [--url https://...] [--evidence both|screenshot|video] [--assert "..."] [--changes-json '[...]']
  [--wait] [--timeout 1800000] [--sync]
```

其他支持的参数：`--name`、`--provider acp|openai-compatible`、`--agent <预设ID>`、`--headed`（显示浏览器窗口）。

**CLI 连哪个服务？**
- 默认连 `http://127.0.0.1:4310`（若设置了 `TRACEGATE_PORT`，用对应端口）。
- 如果连不上，CLI 会自动在后台 `detached` 启动一个本地 `src/server.ts` 并最多等待 20 秒就绪。
- 如果你设置了 `TRACEGATE_SERVER_URL=http://host:port`，则只连这个指定地址；若它未响应则直接报错，**不会**自动拉起本地服务。

**常用示例**：

```bash
# 场景 A：用 JSON 文件创建看板，立即返回（退出码 0），人去网页点通过/驳回
npm run cli -- --file examples/review-request.json

# 场景 B：创建看板并阻塞等待人工全部审完（适合脚本/CI 卡点）
npm run cli -- --file examples/review-request.json --wait --timeout 1800000
# --wait 每 2 秒轮询一次；若超时或最终 status !== 'approved'，进程退出码为 1

# 场景 C：一句话单需求验收（兼容旧版写法，自动转成一条 requirement）
npm run cli -- --prompt "点击页面上的 Go 按钮" \
  --url "https://example.com" \
  --assert "页面标题显示 Done" \
  --evidence both --headed

# 场景 D：同步一次性执行，只要机器检查结果（调用旧接口 POST /api/record）
npm run cli -- --file examples/acceptance-request.json --sync
# 内部等待采集完成（不等人工 verdict），打印完整 JSON 结果并写入 acceptance.json；
# 若机器结论 status === 'failed'，退出码为 1

# 场景 E：单次指定用 ACP + 某个 agent 跑，不改动全局配置
npm run cli -- --prompt "点击通知开关一次" --url http://127.0.0.1:4310/demo \
  --provider acp --agent opencode --evidence screenshot
```

### 3. MCP 接入 AI 编程助手

TraceGate 内置一个基于 stdio 的 MCP Server（`src/mcp.ts`，通过 `@modelcontextprotocol/sdk` 实现），非常适合让 AI 编程助手自动完成「改代码 → 提验收 → 等人审 → 改驳回项」的循环。

**接入配置**：参考仓库根目录的 `mcp-config.example.json`，将下面内容合并到你 AI 客户端的 MCP 配置文件中：

```json
{
  "mcpServers": {
    "tracegate": {
      "command": "npx",
      "args": ["tsx", "src/mcp.ts"],
      "cwd": "/绝对/路径/到/TraceGate"
    }
  }
}
```

> - `cwd` 必须指向 TraceGate 仓库根目录（因为 `data/` 相对路径和 `tsx` 解析依赖项目目录）。
> - Windows 提示：部分 MCP 客户端直接 spawn 时找不到不带扩展名的 `npx`，此时把 `"command"` 改成 `"npx.cmd"` 即可（或在 Git Bash / WSL 环境运行）。
> - MCP 进程本身不需要常驻本地 HTTP 服务：它调用工具时会通过 `ensureLocalServer()` 自动检测并拉起本地 HTTP 服务。

**8 个 MCP 工具**：

| 工具名 | 作用 | 关键参数 / 返回值 |
| --- | --- | --- |
| `create_acceptance_review` | 创建逐需求验收看板，**立即返回不阻塞** | 入参同创建评审接口（`requirements`、`url`、`evidence`、`provider`、`agent` 等，也兼容 `prompt`/`changes`）。返回 `reviewId`、`reviewUrl`、初始状态 |
| `wait_for_acceptance_review` | 轮询等待**人工评审全部完成**（所有项非 `pending` 且不在采集中） | `reviewId`、`timeoutMs`（默认 300000，最大 1800000）。返回 `timedOut`、各条 `verdict` / `comments` / `evidence` URL。超时返回当前快照且不报错（`timedOut: true`） |
| `get_acceptance_review` | 立即读取当前看板状态、结论、评论、证据链接 | `reviewId` |
| `rerun_acceptance_review` | 修复后**只重跑被驳回的项**（或指定 `ids`） | `reviewId`、可选 `ids: string[]`（不传则重跑全部 `rejected` 项）。返回 202 后的新状态，每条目标项轮次 +1、结论重置为 `pending` |
| `list_agents` | 查看当前生效的 Provider、模型配置状态、ACP 预设列表 | 无参数。返回 `current`、`providers`、`agents`、`openaiCompatible` 校验结果、`configFile` |
| `list_recordings` | 列出所有历史看板和录制记录（新的在前） | 无参数 |
| `record_screen` | **旧版**同步一次性录制：执行 prompt，等采集完后直接返回机器检查汇总 + `reviewUrl` | `prompt`（必填）、`url`、`assert`、`changes` 等。不等待人工签字 |
| `get_timeline` | 读取 `data/docs/timeline.md` 文本内容 | 无参数（文件不存在时返回空字符串） |

**推荐给 AI 编程助手的提示词模板**（放进你的 Agent 指令里即可自动驱动 TraceGate）：

```text
完成前端改动后，使用 TraceGate MCP 做验收闭环：
1. 先把改动拆成具体的 requirements[]（每条包含 title、prompt（浏览器操作步骤）、acceptance（期望画面）、可选 referenceImage/beforeImage），调用 create_acceptance_review。
2. 把返回的 reviewUrl 发给用户，并调用 wait_for_acceptance_review 等待人工结论。
3. 如果 status 为 approved，任务完成；如果是 changes_requested（存在 rejected 项），
   逐条阅读 rejected 项的 comments，修改代码（如需要重启 dev server 先重启），然后调用 rerun_acceptance_review（不传 ids 即只重跑驳回项）。
4. 重复直到全部 approved 或用户明确叫停。不要把 AI 自己的 autoCheck 通过当成验收通过。
```

### 4. HTTP API

服务监听地址默认为 `http://127.0.0.1:4310`。以下接口均返回 JSON（`/files/...` 和 `/api/timeline` 除外）。

| 方法 & 路径 | 说明 |
| --- | --- |
| `GET /` 或 `GET /playground` | Web 单页应用（看板/发起/历史/配置） |
| `GET /demo` | 内置演示页面 |
| `GET /health` | 服务健康状态与当前 Provider / 模型配置就绪状态 |
| `GET /api/config` | 读取生效配置（API Key 掩码）、Agent 预设列表、默认值、`modelStatus` |
| `PUT` / `POST /api/config` | 保存配置到 `data/config.json`（支持 `provider`、`openaiCompatible`、`acp`、`clearApiKey`） |
| `GET /api/models` | 返回可用模型列表及当前选中项 |
| `POST /api/reviews` | 创建看板并后台开始采集，返回 **202** + 完整 `reviewView`（含 `id`、`reviewUrl`、`status`、`counts`） |
| `GET /api/reviews` | 列出所有 v2 评审看板（按开始时间倒序） |
| `GET /api/reviews/:id` | 获取单个看板详情（含 `status`、`counts`、`reviewUrl`） |
| `PATCH /api/reviews/:id/requirements/:reqId` | 提交人工结论和/或评论。Body：`{ "verdict": "approved"\|"rejected"\|"pending", "comment": "...", "author": "..." }`（`verdict` 和 `comment` 至少给一个） |
| `POST /api/reviews/:id/rerun` | 重跑指定需求。Body：`{ "ids": ["req-2"] }`；`ids` 为空数组或省略时重跑所有 `rejected` 项。返回 202 |
| `POST /api/record` | 旧版**同步**机器验收接口，阻塞到采集完成返回 `RecordResult`（含 `acceptance`、`artifacts`、`status`） |
| `GET /api/records` / `GET /api/records/:id` | 列出全部记录 / 读取某条记录的 `manifest.json` |
| `GET /api/timeline` | 以 `text/markdown` 返回 `data/docs/timeline.md` |
| `GET` / `HEAD /files/:reviewId/:filename` | 获取证据与报告文件（支持 HTTP `Range` 分段请求，视频可拖动进度条）。文件名受白名单与正则保护 |

**API 调用示例（curl）**：

```bash
# 1. 创建看板
curl -X POST http://127.0.0.1:4310/api/reviews \
  -H "Content-Type: application/json" \
  -d '{
    "name": "按钮状态验收",
    "url": "http://127.0.0.1:4310/demo",
    "evidence": "both",
    "requirements": [
      { "id": "toggle", "title": "通知开关", "prompt": "点击“通知开关”按钮一次", "acceptance": "显示已开启" }
    ]
  }'

# 2. 人工驳回并留言（reqId 为需求 id）
curl -X PATCH http://127.0.0.1:4310/api/reviews/<reviewId>/requirements/toggle \
  -H "Content-Type: application/json" \
  -d '{"verdict":"rejected","comment":"开启后颜色偏灰，应为品牌绿","author":"lan"}'

# 3. 改完代码后重跑所有被驳回项
curl -X POST http://127.0.0.1:4310/api/reviews/<reviewId>/rerun \
  -H "Content-Type: application/json" \
  -d '{}'
```

---

## 请求字段参考

创建评审（Web 表单 JSON、`POST /api/reviews`、MCP `create_acceptance_review`、CLI `--file`）接受以下顶层字段：

| 字段 | 类型 / 默认值 | 说明 |
| --- | --- | --- |
| `name` | string，可选 | 看板标题 |
| `url` | string，可选 | 默认起始 URL；每条需求可用自己的 `url` 覆盖。采集时先打开该条的 `url`（留空则用顶层 `url`，都无则保持空白页）；若该条 `prompt` 和 `acceptance` 均为空，则不创建模型会话、直接对当前页面截图 |
| `evidence` | `'both' \| 'screenshot' \| 'video'`，默认 `'both'` | 默认证据模式；每条需求也可单独设置 |
| `requirements` | `RequirementInput[]`，1～100 条 | 推荐使用的结构化需求列表（见下表）。与旧版 `changes` / `prompt` 三选一即可，优先级：`requirements` > `changes` > `prompt` |
| `viewport` | `{ width, height }`，默认 `1280×720` | 浏览器视口尺寸（宽 320～7680，高 240～4320） |
| `headed` | boolean，默认 `false` | 是否显示浏览器窗口 |
| `timeoutMs` | number，默认 `180000` | 每条需求的默认执行超时（1～3600000 ms） |
| `provider` | `'openai-compatible' \| 'acp'`，默认取配置 | 单次评审的推理提供方覆盖 |
| `agent` | string，可选 | 单次评审的 ACP 预设 ID 覆盖（`codebuddy` / `opencode` / `claude-code` / `codex`） |
| `metadata` | object，可选 | 自定义元数据，原样保存在 manifest 中（如 `agentId`、`iteration`） |
| `prompt` / `assert` | string | 兼容写法：未提供 `requirements` 和 `changes` 时，自动包装成一条需求 |
| `changes` | `ChangeItem[]` | 兼容写法：未提供 `requirements` 时，把每个 `scope`/`description`/`acceptance` 转成一条需求 |
| `repoDir` / `baseRef` | string | 若提供 `repoDir`，除参考图相对路径基准外，还会执行 `git diff <baseRef\|"HEAD~1">` 额外收集变更文件列表并追加为需求项 |

`requirements[]` 单项字段：

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `title` | 是 | 需求标题（1～500 字符） |
| `id` | 否 | 需求 ID，只允许字母、数字、`_`、`-`，最长 80 字符；不传自动生成 `req-1`、`req-2`…。同一看板内不可重复 |
| `description` | 否 | 需求描述（改什么/期望什么）。若 `prompt` 为空，会回退用 `description` 作为浏览器操作指令 |
| `prompt` | 否 | 给 Midscene `act()` 的自然语言浏览器操作步骤 |
| `url` | 否 | 本条需求单独的起始页面 URL，留空用顶层 `url` |
| `acceptance` | 否 | 给 Midscene `assert()` 的期望画面描述，产出 `autoCheck`（仅供参考） |
| `evidence` | 否 | `'both'`（截图+录屏）/ `'screenshot'`（仅截图）/ `'video'`（仅录屏，仅截图模式下若出错也会兜底截图） |
| `referenceImage` | 否 | 设计稿/参考图：本地路径（相对 `repoDir` 或服务 cwd）或 `http(s)` / `data:` URL，显示在卡片左侧「参考设计」 |
| `beforeImage` | 否 | 修复前截图：格式同 `referenceImage`，显示在卡片左侧「修复前 (Before)」（Bug 前后对比） |
| `timeoutMs` | 否 | 覆盖本条需求的超时时间（1～3600000 ms） |

> 错误处理细节：如果 `act()` 失败，仍会继续截图并标记 `status: 'failed'`（`autoCheck` 也会标记未通过）；只有 `act` 没报错时才会执行 `acceptance` 断言。

## 产物与数据目录

默认所有运行数据都放在项目根目录的 `data/` 下（已被 `.gitignore` 忽略）：

```
data/
├── config.json                 # 网页保存的模型/Provider 配置（0600 权限）
├── browser-profile/            # 持久化 Chromium Profile（登录 Cookie 在这里）
├── acp-work/                   # ACP Agent 子进程的默认工作目录（按 preset 分子目录）
├── docs/
│   └── timeline.md             # 供 /api/timeline 与 get_timeline 读取的时间线文件
├── midscene_run/report/        # Midscene 原始 HTML 回放报告输出目录
└── recordings/<reviewId>/      # 每一块验收看板的完整目录
    ├── manifest.json           # 唯一事实来源：需求定义、采集状态、verdict、评论、history、文件索引
    ├── changes.md              # 自动生成的 Markdown 验收报告（随人工评论/结论实时重写更新）
    ├── case.yaml               # 创建时生成的 YAML 用例（gotoUrl / act / assert 步骤）
    ├── <reqId>-r1.png          # 第 1 轮截图（轮次随重跑递增：-r2.png、-r3.png…）
    ├── <reqId>-r1.webm         # 第 1 轮操作录屏
    ├── ref-<reqId>.png         # 本地 referenceImage 复制进目录后的文件
    ├── before-<reqId>.png      # 本地 beforeImage 复制进目录后的文件
    ├── report.html             # 本批次结束后从 Midscene 报告目录复制的回放报告
    └── acceptance.json         # 仅通过 --sync / POST /api/record 时额外生成的机器量化报告
```

`reviewId` 格式为 `ISO时间戳-6位随机hex`（例如 `2026-12-31T14-00-00-000Z-a1b2c3`），文件通过 `/files/<reviewId>/<filename>` 对外提供。

## 环境变量与脚本

### 全局 / 服务环境变量

| 变量 | 默认值 | 作用 |
| --- | --- | --- |
| `TRACEGATE_PORT` | `4310` | HTTP 服务端口 |
| `TRACEGATE_HOST` | `127.0.0.1` | HTTP 监听地址（如需局域网访问看板可改为 `0.0.0.0`，请注意自行承担网络暴露风险） |
| `TRACEGATE_DATA_DIR` | `./data` | 数据根目录（录制、配置、浏览器 profile 都基于它解析） |
| `TRACEGATE_CONFIG_FILE` | `<DATA_DIR>/config.json` | 自定义配置文件路径 |
| `TRACEGATE_SERVER_URL` | 空 | 指定 CLI/MCP 连接的远端服务地址；设置后**不再自动拉起本地服务** |

模型与 ACP 相关的环境变量见前文[推理配置](#推理配置两种模型提供方)。

### `package.json` 脚本

| 命令 | 说明 |
| --- | --- |
| `npm run serve` | 前台启动 HTTP 服务与 Web 看板（`tsx src/server.ts`） |
| `npm run mcp` | 以 stdio 方式启动 MCP Server（`tsx src/mcp.ts`），供 MCP 客户端接入 |
| `npm run cli` | 运行命令行工具（`tsx src/cli.ts`） |
| `npm run login -- <url>` | 打开有头持久化浏览器供手动登录，关闭窗口后保存 Cookie |
| `npm run agent:check` | ACP Agent 握手、文本、视觉能力自检（支持 `--agent`、`--timeout`、`--text-only`） |
| `npm run typecheck` | 运行 `tsc --noEmit` 类型检查 |
| `npm test` | 运行 `node --test` 单元测试（需求归一化、状态流转、重跑与历史归档、并发 patch 不丢更新、HTTP Range 与文件名白名单） |

## 常见问题

**1. 创建评审时报 `openai-compatible provider is not configured: missing ...`？**
默认 provider 是 `openai-compatible`。你没有在网页「模型配置」里保存配置，也没设置 `MIDSCENE_MODEL_*` 环境变量，且没有传 `modelFamily`。补齐这四项（`baseUrl`、`apiKey`、`modelName`、`modelFamily`），或改用 `provider: "acp"`。

**2. 为什么多条需求是一条接一条跑，而不是并发？**
因为录制共用同一个持久化浏览器 Profile（`data/browser-profile`）来共享 Cookie，服务端特意用队列把批次串行化，避免多个 Chromium 实例抢占同一 profile 锁。想缩短单条耗时，可以降低 `evidence`（例如 `screenshot` 比 `video` 快）、精简 `prompt` 或调小 `timeoutMs`。

**3. AI 断言通过了，为什么看板还不是 `approved`？**
这是刻意设计：`acceptance` 断言结果（`autoCheck`）只是给你做参考的徽标，**不能替代人的确认**。只有人工把每条需求的 `verdict` 点成 `approved`（或 PATCH API），且没有采集任务在跑时，看板才会变成 `approved`。同样地，AI 断言没过但你觉得画面没问题，也可以手动点通过（不过该项仍会出现在 `unverified` 提醒计数里，留意核对即可）。

**4. 参考图（`referenceImage` / `beforeImage`）会发给 AI 看吗？**
不会。参考图和 Before 图仅供人在看板上并排对照实现截图，让评审更直观；发送给模型的是页面截图和你在 `prompt`/`acceptance` 中写的文字。

**5. 服务跑起来了但页面打不开，或改了端口后 CLI 找不到服务？**
确认端口是否被改：服务端和 CLI/MCP 都读 `TRACEGATE_PORT`，两边要在同一个环境变量下启动；如果指定了 `CLI/MCP` 侧的 `TRACEGATE_SERVER_URL`，CLI/MCP 会严格连接该 URL 而不会自动拉起本地服务。
