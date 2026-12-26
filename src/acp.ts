import { spawn, type ChildProcess } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import readline from 'node:readline';
import crypto from 'node:crypto';
import { ACP } from './constants.js';

export interface AcpClientOptions {
  command?: string;
  args?: string[];
  cwd?: string;
  /** 单次 prompt 超时，默认 180s */
  timeoutMs?: number;
}

export interface AcpContentBlock {
  type: 'text' | 'image';
  text?: string;
  data?: string;
  mimeType?: string;
}

export interface AcpPromptResult {
  content: string;
  reasoning?: string;
  usage?: unknown;
  stopReason?: string;
}

interface RpcError {
  code: number;
  message: string;
  data?: unknown;
}

interface RpcMessage {
  jsonrpc: '2.0';
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: RpcError;
}

interface Pending {
  method: string;
  resolve: (value: Record<string, unknown>) => void;
  reject: (err: Error) => void;
}

const START_TIMEOUT_MS = 20_000;
const STDERR_TAIL_LIMIT = 8192;
const STDERR_ERROR_LIMIT = 2000;

/** 直连 ACP agent（stdio JSON-RPC）的客户端，不经过任何 HTTP 反代。 */
export class AcpClient {
  private child: ChildProcess;
  private reader: readline.Interface;
  private pending = new Map<number, Pending>();
  private nextId = 1;
  private sessionId?: string;
  private closed = false;
  private cleanedUp = false;
  private stderrTail = '';
  private activePrompt?: { id: number; content: string; reasoning: string; usage?: unknown };
  private readonly timeoutMs: number;
  private readonly cwd: string;

  private constructor(child: ChildProcess, reader: readline.Interface, timeoutMs: number, cwd: string) {
    this.child = child;
    this.reader = reader;
    this.timeoutMs = timeoutMs;
    this.cwd = cwd;
    if (child.stderr) {
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk: string) => {
        this.stderrTail = (this.stderrTail + chunk).slice(-STDERR_TAIL_LIMIT);
      });
    }
    child.stdin?.on('error', () => undefined);
    reader.on('line', (line) => this.onLine(line));
    child.on('exit', (code) => {
      this.failAll(new Error(this.withStderrDetail(`ACP agent exited (code=${code})`)));
    });
    child.on('error', (err) => {
      this.failAll(new Error(this.withStderrDetail(err.message || 'ACP agent process error')));
    });
  }

  static async create(options: AcpClientOptions = {}): Promise<AcpClient> {
    const command = options.command ?? ACP.COMMAND;
    const args = options.args ?? [...ACP.ARGS];
    const cwd = options.cwd ?? process.cwd();
    await mkdir(cwd, { recursive: true });
    // Windows 下无法直接 spawn .cmd/.bat，需要借助 shell。
    const useShell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(command);
    const child = spawn(command, args, {
      cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      shell: useShell,
    });
    if (!child.stdin || !child.stdout) {
      try {
        child.kill();
      } catch {
        // ignore
      }
      throw new Error('failed to start ACP agent: stdio unavailable');
    }
    const reader = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    const client = new AcpClient(child, reader, options.timeoutMs ?? 180_000, cwd);
    try {
      await client.request('initialize', {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: 'tracegate', version: '0.1.0' },
      }, START_TIMEOUT_MS);
      await client.createSession();
      return client;
    } catch (err) {
      await client.close().catch(() => undefined);
      throw client.decorateError(err);
    }
  }

  getStderrTail(): string {
    return this.stderrTail;
  }

  async resetSession(): Promise<void> {
    if (this.activePrompt) throw new Error('cannot reset session while a prompt is in flight');
    if (this.closed) throw new Error('ACP client is closed');
    if (this.sessionId) {
      await this.send({
        jsonrpc: '2.0',
        method: 'session/cancel',
        params: { sessionId: this.sessionId },
      }).catch(() => undefined);
    }
    await this.createSession();
  }

  private async createSession(): Promise<void> {
    const session = await this.request('session/new', { cwd: this.cwd, mcpServers: [] }, START_TIMEOUT_MS);
    const sessionId = String(session.sessionId ?? '');
    if (!sessionId) throw new Error('ACP session/new did not return a sessionId');
    this.sessionId = sessionId;
  }

  private withStderrDetail(message: string): string {
    const tail = this.stderrTail.trim();
    if (!tail) return message;
    const snippet = tail.slice(-STDERR_ERROR_LIMIT);
    if (message.includes(snippet)) return message;
    return `${message}\nACP agent stderr:\n${snippet}`;
  }

  private decorateError(err: unknown): Error {
    const base = err instanceof Error ? err : new Error(String(err));
    return new Error(this.withStderrDetail(base.message));
  }

  private onLine(line: string): void {
    if (!line.trim()) return;
    let msg: RpcMessage;
    try {
      msg = JSON.parse(line) as RpcMessage;
    } catch {
      return;
    }
    if (typeof msg.id === 'number' && msg.method === undefined && (msg.result !== undefined || msg.error !== undefined)) {
      const p = this.pending.get(msg.id);
      if (p) {
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(`ACP ${p.method} error: ${msg.error.message}`));
        else p.resolve(msg.result ?? {});
      }
      return;
    }
    if (msg.method === 'session/update') {
      const update = msg.params?.update as Record<string, unknown> | undefined;
      if (!update || !this.activePrompt) return;
      if (update.sessionUpdate === 'agent_message_chunk') {
        const content = update.content as { type?: string; text?: string } | undefined;
        if (content?.type === 'text' && content.text) this.activePrompt.content += content.text;
      } else if (update.sessionUpdate === 'agent_thought_chunk') {
        const content = update.content as { type?: string; text?: string } | undefined;
        if (content?.type === 'text' && content.text) this.activePrompt.reasoning += content.text;
      } else if (update.sessionUpdate === 'usage_update') {
        this.activePrompt.usage = update.usage;
      }
      return;
    }
    // Agent 反向请求权限/文件/终端：一律拒绝，保证 Midscene 只把它当视觉模型用。
    if (msg.method && msg.id !== undefined) {
      const reply: RpcMessage = msg.method === 'session/request_permission'
        ? { jsonrpc: '2.0', id: msg.id, result: { outcome: { outcome: 'rejected' } } }
        : {
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32601, message: 'Method not supported by TraceGate client' },
        };
      this.send(reply).catch(() => undefined);
    }
  }

  private send(msg: RpcMessage | Record<string, unknown>): Promise<void> {
    if (this.closed || !this.child.stdin) return Promise.reject(new Error('ACP client is closed'));
    return new Promise((resolve, reject) => {
      this.child.stdin!.write(`${JSON.stringify(msg)}\n`, (err) => err ? reject(err) : resolve());
    });
  }

  private request(method: string, params: Record<string, unknown>, timeoutMs = this.timeoutMs, signal?: AbortSignal): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`ACP ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      const onAbort = () => {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new Error(`ACP ${method} aborted`));
        if (method === 'session/prompt' && this.sessionId) {
          this.send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: this.sessionId } }).catch(() => undefined);
        }
      };
      if (signal?.aborted) return onAbort();
      signal?.addEventListener('abort', onAbort, { once: true });
      this.pending.set(id, {
        method,
        resolve: (value) => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); resolve(value); },
        reject: (err) => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); reject(err); },
      });
      this.send({ jsonrpc: '2.0', id, method, params }).catch((err) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        this.pending.delete(id);
        reject(err);
      });
    });
  }

  private failAll(err: Error): void {
    this.closed = true;
    for (const p of this.pending.values()) p.reject(err);
    this.pending.clear();
  }

  async prompt(blocks: AcpContentBlock[], signal?: AbortSignal): Promise<AcpPromptResult> {
    if (!this.sessionId) throw new Error('ACP session not initialized');
    if (this.activePrompt) throw new Error('ACP prompt already in flight');
    const state = { id: this.nextId, content: '', reasoning: '', usage: undefined as unknown };
    this.activePrompt = state;
    try {
      const result = await this.request('session/prompt', {
        sessionId: this.sessionId,
        prompt: blocks,
      }, this.timeoutMs, signal);
      return {
        content: unwrapFence(state.content.trim()),
        reasoning: state.reasoning.trim() || undefined,
        usage: state.usage,
        stopReason: result.stopReason ? String(result.stopReason) : undefined,
      };
    } finally {
      this.activePrompt = undefined;
    }
  }

  private killProcessTree(): void {
    if (!this.child.pid) return;
    if (process.platform === 'win32') {
      // codebuddy.cmd -> mise -> cmd -> node 多层子进程，只 kill 顶层会留下孤儿进程占住 stdio。
      const killer = spawn('taskkill', ['/PID', String(this.child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      killer.on('error', () => undefined);
      killer.unref();
      return;
    }
    try {
      this.child.kill('SIGTERM');
    } catch {
      // ignore
    }
  }

  async close(): Promise<void> {
    if (!this.closed && this.sessionId) {
      const pendingCancel = this.send({
        jsonrpc: '2.0',
        method: 'session/cancel',
        params: { sessionId: this.sessionId },
      }).catch(() => undefined);
      await Promise.race([
        pendingCancel,
        new Promise<void>((resolve) => setTimeout(resolve, 500).unref()),
      ]);
    }
    this.closed = true;
    for (const p of this.pending.values()) p.reject(new Error('ACP client closed'));
    this.pending.clear();
    if (this.cleanedUp) return;
    this.cleanedUp = true;
    try {
      this.reader.close();
    } catch {
      // ignore
    }
    try {
      this.child.stdin?.end();
    } catch {
      // ignore
    }
    this.killProcessTree();
  }
}

interface OpenAIRequestBody {
  model?: string;
  messages?: Array<{
    role: string;
    content?: string | OpenAIContentPart[] | null;
  }>;
}

interface OpenAIContentPart {
  type?: string;
  text?: string;
  image_url?: { url?: string } | string;
}

function unwrapFence(raw: string): string {
  const text = raw.trim();
  const multi = /^```[A-Za-z0-9_+-]*[ \t]*\r?\n([\s\S]*?)\r?\n?```$/.exec(text);
  if (multi) return multi[1].trim();
  const single = /^```[A-Za-z0-9_+-]*[ \t]+([\s\S]*?)[ \t]*```$/.exec(text);
  if (single) return single[1].trim();
  return raw;
}

function toAcpBlocks(messages: OpenAIRequestBody['messages']): AcpContentBlock[] {
  const blocks: AcpContentBlock[] = [];
  for (const message of messages ?? []) {
    const role = String(message.role ?? '').toUpperCase();
    const content = message.content;
    if (typeof content === 'string') {
      blocks.push({ type: 'text', text: `[${role}]\n${content}` });
      continue;
    }
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (!part || typeof part !== 'object') continue;
      if (part.type === 'text' && part.text) {
        blocks.push({ type: 'text', text: `[${role}]\n${part.text}` });
      } else if (part.type === 'image_url') {
        const url = typeof part.image_url === 'string' ? part.image_url : part.image_url?.url;
        if (!url) continue;
        const match = /^data:(image\/[a-zA-Z0-9.+-]+);base64,([\s\S]+)$/.exec(url);
        if (match) blocks.push({ type: 'image', mimeType: match[1], data: match[2] });
      }
    }
  }
  return blocks;
}

function hashMessage(message: unknown): string {
  return crypto.createHash('sha256').update(JSON.stringify(message) ?? 'undefined').digest('hex');
}

interface ConversationState {
  hasSent: boolean;
  sentHashes: string[];
}

const conversationStates = new WeakMap<AcpClient, ConversationState>();

function conversationState(acp: AcpClient): ConversationState {
  let state = conversationStates.get(acp);
  if (!state) {
    state = { hasSent: false, sentHashes: [] };
    conversationStates.set(acp, state);
  }
  return state;
}

/** 把 ACP 客户端包装成 Midscene 的 createOpenAIClient 钩子，无需 HTTP 服务。 */
export function createAcpOpenAIClient(acp: AcpClient, modelName = ACP.MODEL_NAME): (openai: unknown, options: unknown) => Promise<any> {
  return async () => ({
    chat: {
      completions: {
        create: async (body: OpenAIRequestBody, opts?: { signal?: AbortSignal }) => {
          const state = conversationState(acp);
          const messages = body.messages ?? [];
          const hashes = messages.map(hashMessage);
          const isPrefix = state.hasSent
            && state.sentHashes.length > 0
            && state.sentHashes.length < hashes.length
            && state.sentHashes.every((hash, index) => hashes[index] === hash);
          let outgoing: OpenAIRequestBody['messages'];
          if (!state.hasSent) {
            outgoing = messages;
          } else if (isPrefix) {
            outgoing = messages.slice(state.sentHashes.length);
          } else {
            await acp.resetSession();
            state.sentHashes = [];
            state.hasSent = false;
            outgoing = messages;
          }
          let result: AcpPromptResult;
          try {
            result = await acp.prompt(toAcpBlocks(outgoing), opts?.signal);
            if (result.stopReason && result.stopReason !== 'end_turn') {
              throw new Error(`ACP turn stopped with reason: ${result.stopReason}`);
            }
          } catch (err) {
            await acp.resetSession().catch(() => undefined);
            state.sentHashes = [];
            state.hasSent = false;
            throw err;
          }
          const content = unwrapFence(result.content);
          if (!content) {
            await acp.resetSession().catch(() => undefined);
            state.sentHashes = [];
            state.hasSent = false;
            throw new Error('empty content from ACP agent');
          }
          state.sentHashes = hashes;
          state.hasSent = true;
          return {
            id: `acp-${crypto.randomUUID()}`,
            object: 'chat.completion',
            created: Math.floor(Date.now() / 1000),
            model: body.model || modelName,
            choices: [{
              index: 0,
              finish_reason: 'stop',
              message: { role: 'assistant', content, reasoning_content: result.reasoning },
            }],
            usage: result.usage ?? { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
          };
        },
      },
    },
  });
}
