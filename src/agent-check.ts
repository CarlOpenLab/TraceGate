import zlib from 'node:zlib';
import { AcpClient } from './acp.js';
import { resolveAgent, type ResolvedAgent } from './agents.js';

interface AgentInfo {
  id: string;
  label: string;
  command: string;
  args: string[];
  cwd: string;
  timeoutMs: number;
  source: ResolvedAgent['source'];
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function clip(text: string, max = 300): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function agentInfo(agent: ResolvedAgent): AgentInfo {
  return {
    id: agent.id,
    label: agent.label,
    command: agent.command,
    args: agent.args,
    cwd: agent.cwd,
    timeoutMs: agent.timeoutMs,
    source: agent.source,
  };
}

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

/** 生成一张纯红色 64x64 PNG（RGBA 8bit，扫描线过滤类型 0），验证视觉能力。 */
function redPngBase64(size = 64): string {
  const rowBytes = 1 + size * 4;
  const raw = Buffer.alloc(size * rowBytes);
  for (let y = 0; y < size; y++) {
    const rowStart = y * rowBytes;
    raw[rowStart] = 0;
    for (let x = 0; x < size; x++) {
      const p = rowStart + 1 + x * 4;
      raw[p] = 255;
      raw[p + 1] = 0;
      raw[p + 2] = 0;
      raw[p + 3] = 255;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type: RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
  return png.toString('base64');
}

const textOnly = process.argv.includes('--text-only');

let agent: ResolvedAgent | undefined;
let client: AcpClient | undefined;

try {
  const timeoutRaw = arg('timeout');
  const parsedTimeout = timeoutRaw !== undefined ? Number(timeoutRaw) : undefined;
  const timeoutMs = parsedTimeout !== undefined && Number.isFinite(parsedTimeout) && parsedTimeout > 0
    ? parsedTimeout
    : undefined;

  agent = await resolveAgent({ agent: arg('agent'), timeoutMs });
  const startedMs = Date.now();

  const checks = {
    handshake: false,
    text: false,
    vision: false,
    visionSkipped: textOnly,
  };
  const responses: { text?: string; vision?: string } = {};

  try {
    client = await AcpClient.create({
      command: agent.command,
      args: agent.args,
      cwd: agent.cwd,
      timeoutMs: agent.timeoutMs,
    });
    checks.handshake = true;

    // 文本能力测试：必须精确回复 OK
    try {
      const res = await client.prompt([
        { type: 'text', text: 'Reply with exactly the word OK and nothing else.' },
      ]);
      responses.text = clip(res.content);
      checks.text = /\bOK\b/i.test(res.content);
    } catch (err) {
      responses.text = clip(`error: ${errorMessage(err)}`);
    }

    // 视觉能力测试：识别纯红图片
    if (!textOnly) {
      try {
        const res = await client.prompt([
          { type: 'text', text: 'What single color fills this image? Answer with one English word.' },
          { type: 'image', mimeType: 'image/png', data: redPngBase64() },
        ]);
        responses.vision = clip(res.content);
        checks.vision = /red|红/i.test(res.content);
      } catch (err) {
        responses.vision = clip(`error: ${errorMessage(err)}`);
        checks.vision = false;
      }
    }
  } finally {
    await client?.close().catch(() => undefined);
  }

  const ok = checks.handshake && checks.text && (checks.vision || checks.visionSkipped);
  console.log(JSON.stringify({
    ok,
    agent: agentInfo(agent),
    checks,
    latencyMs: Date.now() - startedMs,
    responses,
  }, null, 2));
  if (!ok) process.exitCode = 1;
} catch (err) {
  console.log(JSON.stringify({
    ok: false,
    error: errorMessage(err),
    ...(agent ? { agent: agentInfo(agent) } : {}),
  }, null, 2));
  process.exitCode = 1;
}
