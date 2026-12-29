#!/usr/bin/env node
/**
 * 只读审查目标的最近活动：从 DSH 已落盘的会话日志尾部取一小段证据。
 *
 * 设计边界（也是实现边界）：
 * - 只使用 fs 的读取 API、只读打开目标会话文件；不写任何文件、会话、团队状态或消息。
 * - zstd 日志按 DSH 的“连接的多帧，每帧一个持久化批次”结构，只结构扫描帧边界，
 *   最多解压尾部 --frames 帧（默认 16，硬上限 48），绝不整段解压/读完完整长上下文。
 * - 不输出推理块内容；助手/用户文本和工具参数/结果只输出截断摘要。
 * - 只报告窗口内确实看到的证据，并把磁盘快照、尾部窗口等限制写进结果。
 * - 默认给人看的是 3 句机械中文简报（不调用 LLM）；--verbose 才显示详细诊断，
 *   --json 保留结构化证据供插件/程序二次使用。
 * - 不负责生成、暂停、恢复或修改任何团队成员；它是重载前由 captain 直接运行的
 *   降级只读脚本，不是内嵌 AgentTeams 工具，也不是 watchdog。
 */
import {
  closeSync,
  fstatSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  statSync,
} from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import * as zlib from 'node:zlib';

const ZSTD_MAGIC = 0xFD2FB528;
const DEFAULT_EVENTS = 8;
const MAX_EVENTS = 20;
const DEFAULT_FRAMES = 16;
const MAX_FRAMES = 48;
const MAX_PLAIN_TAIL_BYTES = 512 * 1024;
const SIGNAL_TYPES = new Set([
  'assistant/message',
  'user/message',
  'tool/call',
  'tool/result',
  'job/registered',
  'job/settled',
]);

const USAGE = `用法：
  node agent-progress-protocol/tools/readonly-context-review.mjs \\
    --team <团队名> --member <成员名> [--events 8] [--frames 16] [--json]

选项：
  --team <name>          团队名；读取 <workspace>/.agent-teams/<team>/team.json 定位成员（只读）
  --member <name>        目标成员的精确 name；解析出 session id 后定位其 DSH 日志
  --workspace <dir>      工作区根目录，默认当前目录
  --sessions-root <dir>  DSH sessions 根目录，默认 <用户目录>/.dsh/sessions
  --session-file <file>  直接指定会话 .jsonl 或 .jsonl.zstd（诊断/特殊布局；仍需 --member 或自动用目录名作标签）
  --events <1..20>       保留最近多少条关键事件供证据/JSON 使用，默认 ${DEFAULT_EVENTS}
  --frames <1..48>       zstd 模式最多解压尾部多少帧，默认 ${DEFAULT_FRAMES}
  --json                 输出完整机器可读 JSON 证据（不用于直接向用户堆字段）
  --verbose              输出详细人类诊断报告（默认只输出 3 句机械中文简报）
  --help                 打印本说明

这是只读工具：不会写目标会话、不会写 .agent-teams、不会调用或冒充任何成员的 update_task，
不会暂停/恢复/改派成员，也不改变 attempt。默认简报由固定模板机械拼接，不调用任何模型；
重载后应由 AgentTeams 内嵌只读审查工具提供一次轻量模型总结，本脚本只作重载前降级与证据层。
它只提供磁盘尾部证据，不实现运行期硬看门狗。`;

function fail(message) {
  throw new Error(message);
}

function clean(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim();
}

function clip(text, max) {
  const cleanText = clean(text);
  const chars = Array.from(cleanText);
  if (chars.length <= max) return cleanText;
  return `${chars.slice(0, max).join('')}…[截断；原长 ${chars.length} 字符]`;
}

function toMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function iso(ms) {
  return ms === null ? null : new Date(ms).toISOString();
}

function formatDuration(ms) {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return '未知';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const totalSeconds = Math.floor(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes === 0) return `${seconds}s`;
  const hours = Math.floor(minutes / 60);
  if (hours === 0) return `${minutes}m${String(seconds).padStart(2, '0')}s`;
  return `${hours}h${String(minutes % 60).padStart(2, '0')}m`;
}

function parseBoundedInt(raw, name, fallback, max) {
  if (raw === undefined) return fallback;
  if (!/^\d+$/.test(raw)) fail(`${name} 必须是 1–${max} 的整数`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > max) {
    fail(`${name} 必须是 1–${max} 的整数`);
  }
  return value;
}

function readExactly(fd, length, position) {
  if (length === 0) return Buffer.alloc(0);
  const buffer = Buffer.allocUnsafe(length);
  let done = 0;
  while (done < length) {
    const n = readSync(fd, buffer, done, length - done, position + done);
    if (n === 0) fail(`读取会话文件时提前遇到 EOF（位置 ${position + done}）`);
    done += n;
  }
  return buffer;
}

/**
 * 顺序小窗口读取器：只用于结构扫描帧头/块头并跳过负载，不加载整份文件。
 */
function makeSequentialReader(fd, size) {
  const CHUNK = 64 * 1024;
  let cacheStart = -1;
  let cache = Buffer.alloc(0);
  return (position, length) => {
    if (position < 0 || length < 0 || position + length > size) {
      fail(`结构扫描越界：position=${position} length=${length} size=${size}`);
    }
    if (length > CHUNK) return readExactly(fd, length, position);
    const cached = cacheStart >= 0
      && position >= cacheStart
      && position + length <= cacheStart + cache.length;
    if (!cached) {
      cacheStart = position;
      cache = readExactly(fd, Math.min(CHUNK, size - position), position);
    }
    const relative = position - cacheStart;
    return cache.subarray(relative, relative + length);
  };
}

/**
 * 按 DSH 的 zstd 帧结构只读扫描。只在内存保留最后 keep 个完整帧的 [start,end)。
 * 末尾不完整帧（可能正在写入）不数据解压、不修复、不写回。
 */
function scanZstdFrames(fd, size, keep) {
  const at = makeSequentialReader(fd, size);
  let offset = 0;
  let frameCount = 0;
  let tornStart = null;
  const ring = [];

  outer: while (offset < size) {
    const start = offset;
    if (size - offset < 4) {
      tornStart = start;
      break;
    }
    if (at(offset, 4).readUInt32LE(0) !== ZSTD_MAGIC) {
      fail(`会话不是可识别的 zstd 多帧日志：byte ${offset} 处帧 magic 不符`);
    }
    offset += 4;
    if (offset >= size) {
      tornStart = start;
      break;
    }
    const descriptor = at(offset, 1).readUInt8(0);
    offset += 1;
    if ((descriptor & 24) !== 0) {
      fail(`会话 zstd 帧头保留位异常：byte ${offset - 1}`);
    }
    const contentSizeFlag = descriptor >>> 6;
    const singleSegment = (descriptor & 32) !== 0;
    const checksum = (descriptor & 4) !== 0;
    const dictionaryFlag = descriptor & 3;
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag;
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : (1 << contentSizeFlag);
    const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes;
    if (size - offset < remainingHeaderBytes) {
      tornStart = start;
      break;
    }
    offset += remainingHeaderBytes;
    for (;;) {
      if (size - offset < 3) {
        tornStart = start;
        break outer;
      }
      const blockHeader = at(offset, 3).readUIntLE(0, 3);
      offset += 3;
      const lastBlock = (blockHeader & 1) !== 0;
      const blockType = (blockHeader >>> 1) & 3;
      const blockSize = blockHeader >>> 3;
      if (blockType === 3) fail(`会话 zstd 帧块类型保留值异常：byte ${offset - 3}`);
      const payloadBytes = blockType === 1 ? 1 : blockSize;
      if (size - offset < payloadBytes) {
        tornStart = start;
        break outer;
      }
      offset += payloadBytes;
      if (lastBlock) break;
    }
    if (checksum) {
      if (size - offset < 4) {
        tornStart = start;
        break;
      }
      offset += 4;
    }
    frameCount += 1;
    ring.push({ index: frameCount - 1, start, end: offset });
    if (ring.length > keep) ring.shift();
  }

  return {
    frames: ring,
    frameCount,
    tornBytes: tornStart === null ? 0 : size - tornStart,
  };
}

function parseRecordsFromText(text, records, parseState) {
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (line === '') continue;
    try {
      const value = JSON.parse(line);
      if (value !== null && typeof value === 'object' && !Array.isArray(value)) records.push(value);
      else parseState.malformedRecords += 1;
    } catch {
      parseState.malformedRecords += 1;
    }
  }
}

function readZstdTail(fd, size, framesLimit, mtimeMs) {
  if (typeof zlib.zstdDecompressSync !== 'function') {
    fail('当前 Node 没有 zlib.zstdDecompressSync；需要带 zstd 支持的 Node（本机 DSH 使用 Node 26）');
  }
  const scanned = scanZstdFrames(fd, size, framesLimit);
  if (scanned.frameCount === 0) {
    fail('会话 zstd 文件中没有完整帧（可能文件为空或首帧仍在写入）');
  }
  const records = [];
  const parseState = { malformedRecords: 0 };
  let compressedBytesDecoded = 0;
  let plaintextBytesDecoded = 0;
  for (const frame of scanned.frames) {
    const compressed = readExactly(fd, frame.end - frame.start, frame.start);
    let plain;
    try {
      plain = zlib.zstdDecompressSync(compressed).toString('utf8');
    } catch (error) {
      fail(`解压尾部帧 #${frame.index} 失败（未写回、未尝试修复）：${error.message}`);
    }
    compressedBytesDecoded += compressed.length;
    plaintextBytesDecoded += Buffer.byteLength(plain, 'utf8');
    parseRecordsFromText(plain, records, parseState);
  }
  const decodedFrameRange = scanned.frames.length === 0
    ? null
    : [scanned.frames[0].index, scanned.frames.at(-1).index];
  return {
    records,
    source: {
      encoding: 'zstd-multi-frame',
      sizeBytes: size,
      modifiedAt: iso(mtimeMs),
      completeFramesInFile: scanned.frameCount,
      framesRequested: framesLimit,
      framesDecoded: scanned.frames.length,
      decodedFrameRange,
      compressedBytesDecoded,
      plaintextBytesDecoded,
      incompleteTailBytesIgnored: scanned.tornBytes,
      prefixOlderFramesNotDecoded: scanned.frameCount - scanned.frames.length,
      malformedRecordsInDecodedText: parseState.malformedRecords,
    },
  };
}

function readPlainTail(fd, size, mtimeMs) {
  const start = Math.max(0, size - MAX_PLAIN_TAIL_BYTES);
  const bytes = readExactly(fd, size - start, start);
  const text = bytes.toString('utf8');
  const records = [];
  const parseState = { malformedRecords: 0 };
  const lines = text.split('\n');
  // 不是从文件开头读时，第一行可能被字节窗口截断：丢弃该残行，不猜测。
  if (start > 0) lines.shift();
  parseRecordsFromText(lines.join('\n'), records, parseState);
  return {
    records,
    source: {
      encoding: 'jsonl-tail-bytes',
      sizeBytes: size,
      modifiedAt: iso(mtimeMs),
      bytesReadFromTail: bytes.length,
      prefixOlderBytesNotRead: start,
      malformedRecordsInTail: parseState.malformedRecords,
    },
  };
}

function contentText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
      .map((part) => part.text)
      .join('\n');
  }
  if (content && typeof content === 'object' && typeof content.text === 'string') return content.text;
  return '';
}

function parseToolArguments(raw) {
  if (raw && typeof raw === 'object') return raw;
  if (typeof raw !== 'string' || raw.trim() === '') return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function firstString(object, keys) {
  for (const key of keys) {
    if (typeof object?.[key] === 'string' && object[key].trim() !== '') return object[key];
  }
  return '';
}

function normalizeToolCall(event, now, calls) {
  const d = event.data ?? {};
  const callId = String(d.callId ?? '');
  const name = String(d.name ?? 'unknown-tool');
  const args = parseToolArguments(d.arguments);
  const description = firstString(args, ['description', 'title', 'explanation']);
  const commandLike = firstString(args, ['command', 'cmd', 'script', 'file_path', 'path', 'query', 'url']);
  const serializedArgs = typeof d.arguments === 'string'
    ? d.arguments
    : (args !== null && typeof args === 'object' && Object.keys(args).length > 0 ? JSON.stringify(args) : '');
  const fallback = commandLike === '' ? serializedArgs : '';
  const ms = toMs(event.time);
  const record = {
    seq: event.seq,
    type: 'tool/call',
    time: iso(ms),
    timeMs: ms,
    turn: Number.isInteger(d.turn) ? d.turn : null,
    step: Number.isInteger(d.step) ? d.step : null,
    callId,
    name,
    description: description === '' ? null : clip(description, 120),
    commandPreview: (commandLike || fallback) === '' ? null : clip(commandLike || fallback, 220),
    rootCallId: typeof d.rootCallId === 'string' ? d.rootCallId : null,
    result: null,
    elapsedMsAtRead: ms === null ? null : now - ms,
    text: `${name}${description ? ` · ${clip(description, 120)}` : ''}${(commandLike || fallback) ? ` · ${clip(commandLike || fallback, 220)}` : ''}`,
  };
  if (callId !== '') calls.set(callId, record);
  else calls.set(`(missing-call-id)-${event.seq}`, record);
  return record;
}

function normalizeToolResult(event, calls) {
  const d = event.data ?? {};
  const message = d.message ?? {};
  const callId = String(message.toolCallId ?? message.source?.callId ?? d.callId ?? '');
  const call = calls.get(callId);
  const ms = toMs(event.time);
  const output = clip(contentText(message.content), 220);
  const isError = message.isError === true || d.isError === true;
  const result = {
    seq: event.seq,
    time: iso(ms),
    status: isError ? 'error' : 'returned',
  };
  if (call) call.result = result;
  const name = call?.name ?? '(调用点在已读窗口之外或未找到)';
  return {
    seq: event.seq,
    type: 'tool/result',
    time: iso(ms),
    timeMs: ms,
    turn: Number.isInteger(d.turn) ? d.turn : null,
    step: Number.isInteger(d.step) ? d.step : null,
    callId: callId === '' ? null : callId,
    name,
    status: result.status,
    text: `${name} 已返回${isError ? '（标记为错误）' : ''}${output ? `：${output}` : '（无文本摘要）'}`,
  };
}

function normalizeJobSettled(event, jobs) {
  const d = event.data ?? {};
  const jobId = String(d.jobId ?? '');
  const ms = toMs(event.time);
  const startedAt = toMs(d.startedAt);
  const finishedAt = toMs(d.finishedAt) ?? ms;
  const durationMs = startedAt !== null && finishedAt !== null ? finishedAt - startedAt : null;
  const status = String(d.status ?? 'unknown');
  const detail = d.detail === undefined || d.detail === null ? '' : clip(d.detail, 100);
  const label = clip(d.label ?? '', 160);
  const existing = jobs.get(jobId);
  const record = existing ?? {
    seqOfRegistration: null,
    jobId,
    jobKind: String(d.kind ?? 'job'),
    label,
    startedAt,
    toolCall: d.toolCall ?? null,
  };
  record.settled = { seq: event.seq, status, cause: d.cause ?? null, finishedAt: iso(finishedAt), durationMs, detail: detail === '' ? null : detail };
  jobs.set(jobId, record);
  return {
    seq: event.seq,
    type: 'job/settled',
    time: iso(ms),
    timeMs: ms,
    jobId,
    jobKind: record.jobKind,
    status,
    cause: d.cause ?? null,
    detail: detail === '' ? null : detail,
    startedAt: iso(startedAt),
    finishedAt: iso(finishedAt),
    durationMs,
    label,
    text: `${record.jobKind} 作业已结束（${status}${detail ? `，${detail}` : ''}；用时 ${formatDuration(durationMs)}）${label ? `：${label}` : ''}`,
  };
}

/**
 * 把窗口内的事件归并成最近少量信号，并据同一批事件判断是否仍有未结束作业/工具调用。
 * 只保留事实字段，不包含 reasoning 文本。
 */
function analyzeRecords(records, { now, eventsLimit }) {
  const bySeq = new Map();
  for (const record of records) {
    if (record && Number.isInteger(record.seq) && typeof record.type === 'string') bySeq.set(record.seq, record);
  }
  const events = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
  const calls = new Map();
  const jobs = new Map();
  const signals = [];
  let lastPosition = null;

  for (const event of events) {
    const d = event.data ?? {};
    if (Number.isInteger(d.turn) && Number.isInteger(d.step)) {
      lastPosition = { turn: d.turn, step: d.step, seq: event.seq };
    }
    if (!SIGNAL_TYPES.has(event.type)) continue;
    const ms = toMs(event.time);
    if (event.type === 'assistant/message') {
      const message = d.message ?? {};
      const publicText = contentText(message.content);
      signals.push({
        seq: event.seq,
        type: 'assistant/message',
        time: iso(ms),
        timeMs: ms,
        turn: Number.isInteger(d.turn) ? d.turn : null,
        step: Number.isInteger(d.step) ? d.step : null,
        text: publicText.trim() === ''
          ? '（仅推理/无对外文本；本工具不输出推理内容）'
          : `助手文本：${clip(publicText, 240)}`,
      });
    } else if (event.type === 'user/message') {
      const messageText = contentText(d.content);
      signals.push({
        seq: event.seq,
        type: 'user/message',
        time: iso(ms),
        timeMs: ms,
        text: messageText.trim() === '' ? '（空文本或非文本消息）' : `用户/收件箱消息：${clip(messageText, 200)}`,
      });
    } else if (event.type === 'tool/call') {
      const call = normalizeToolCall(event, now, calls);
      signals.push({ ...call, text: `工具调用：${call.text}` });
    } else if (event.type === 'tool/result') {
      signals.push(normalizeToolResult(event, calls));
    } else if (event.type === 'job/registered') {
      const jobId = String(d.jobId ?? '');
      const startedAt = toMs(d.startedAt) ?? ms;
      const label = clip(d.label ?? '', 180);
      const record = {
        seqOfRegistration: event.seq,
        jobId,
        jobKind: String(d.kind ?? 'job'),
        label,
        startedAt,
        toolCall: d.toolCall ?? null,
        settled: null,
      };
      if (jobId !== '') jobs.set(jobId, record);
      signals.push({
        seq: event.seq,
        type: 'job/registered',
        time: iso(ms),
        timeMs: ms,
        jobId,
        jobKind: record.jobKind,
        startedAt: iso(startedAt),
        label,
        text: `${record.jobKind} 作业已登记${label ? `：${label}` : ''}（是否有对应 settled 见末尾活动判断）`,
      });
    } else if (event.type === 'job/settled') {
      signals.push(normalizeJobSettled(event, jobs));
    }
  }

  const activeJobs = [...jobs.values()]
    .filter((job) => job.settled === null && job.seqOfRegistration !== null)
    .map((job) => ({
      jobId: job.jobId,
      jobKind: job.jobKind,
      label: job.label,
      startedAt: iso(job.startedAt),
      elapsedMsAtRead: job.startedAt === null ? null : now - job.startedAt,
      registrationSeq: job.seqOfRegistration,
      toolCallId: job.toolCall?.callId ?? null,
    }));
  const pendingToolCalls = [...calls.values()]
    .filter((call) => call.result === null)
    .map((call) => ({
      seq: call.seq,
      time: call.time,
      callId: call.callId,
      name: call.name,
      description: call.description,
      commandPreview: call.commandPreview,
      elapsedMsAtRead: call.elapsedMsAtRead,
    }));

  const latest = signals.at(-1) ?? null;
  const latestEvent = events.at(-1) ?? null;
  const latestMs = latestEvent === null ? null : toMs(latestEvent.time);
  let assessment;
  if (activeJobs.length > 0 || pendingToolCalls.length > 0) {
    const parts = [];
    if (activeJobs.length > 0) {
      parts.push(
        `尾部窗口内检测到 ${activeJobs.length} 个已登记但尚无 job/settled 的作业：`
        + activeJobs.map((job) => `${job.jobKind} ${job.jobId}（已持续约 ${formatDuration(job.elapsedMsAtRead)}；${job.label ? `${job.label}` : '无 label'}）`).join('；'),
      );
    }
    if (pendingToolCalls.length > 0) {
      parts.push(
        `检测到 ${pendingToolCalls.length} 个 tool/call 尚无对应 tool/result：`
        + pendingToolCalls.map((call) => `${call.name}（seq ${call.seq}，已等待约 ${formatDuration(call.elapsedMsAtRead)}；${call.commandPreview ?? call.description ?? '无参数摘要'}）`).join('；'),
      );
    }
    assessment = `${parts.join(' ')} 最可能的解释是工具/长任务（如回归测试、下载）仍在执行；这是依据磁盘尾部事件的推断，不是对成员内部状态的直接观测。`;
  } else {
    assessment = `在已读取的尾部窗口（${events.length} 个会话事件）内未见“已登记但未 settled”的作业或“已调用但未返回”的工具；最近关键信号是 ${latest ? `${latest.type} @ seq ${latest.seq}` : '无'}。不能仅凭这一快照判定成员卡死、失联或空闲；更早发起且仍在执行的任务可能不在本窗口。`;
  }

  return {
    eventRecordsInWindow: events.length,
    signalsTotalInWindow: signals.length,
    recentEvents: signals.slice(-eventsLimit),
    state: {
      assessment,
      activeJobs,
      pendingToolCalls,
      lastKnownPosition: lastPosition,
      lastEvent: latestEvent === null ? null : {
        seq: latestEvent.seq,
        type: latestEvent.type,
        time: iso(latestMs),
      },
      ageSinceLastEventMsAtRead: latestMs === null ? null : now - latestMs,
      latestKeySignalSeq: latest?.seq ?? null,
    },
  };
}

function locateSessionFile({ sessionFile, team, member, workspace, sessionsRoot }) {
  if (sessionFile) {
    const absolute = path.resolve(sessionFile);
    let stats;
    try {
      stats = statSync(absolute);
    } catch (error) {
      fail(`无法读取 --session-file "${absolute}"：${error.message}`);
    }
    if (!stats.isFile()) fail(`--session-file 不是文件："${absolute}"`);
    return { file: absolute, team: team ?? null, member: member ?? path.basename(path.dirname(absolute)), sessionId: path.basename(path.dirname(absolute)) };
  }
  if (!team || !member) fail('必须提供 --team 和 --member，或用 --session-file 直接指定日志');
  for (const [name, value] of [['team', team], ['member', member]]) {
    if (/[\\/\0]/.test(value) || value === '.' || value === '..') fail(`${name} 名称不可是路径：${value}`);
  }
  const teamFile = path.resolve(workspace, '.agent-teams', team, 'team.json');
  let teamDoc;
  try {
    teamDoc = JSON.parse(readFileSync(teamFile, 'utf8').replace(/^\uFEFF/, ''));
  } catch (error) {
    fail(`无法只读解析团队文件 "${teamFile}"：${error.message}`);
  }
  const matches = Array.isArray(teamDoc.members) ? teamDoc.members.filter((item) => item?.name === member) : [];
  if (matches.length !== 1) fail(`团队 "${team}" 中 name="${member}" 的成员命中 ${matches.length} 个（必须恰好 1 个）`);
  const sessionId = String(matches[0].id ?? '');
  if (!/^[A-Za-z0-9._-]+$/.test(sessionId) || sessionId === '.' || sessionId === '..') {
    fail(`成员 "${member}" 的 session id 不是受支持的目录名：${JSON.stringify(sessionId)}`);
  }
  const root = path.resolve(sessionsRoot);
  let projectDirs;
  try {
    projectDirs = readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => path.join(root, entry.name));
  } catch (error) {
    fail(`无法读取 DSH sessions 根目录 "${root}"：${error.message}`);
  }
  const candidates = [];
  for (const projectDir of projectDirs) {
    const sessionDir = path.join(projectDir, sessionId);
    let names;
    try {
      names = readdirSync(sessionDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of names) {
      if (!entry.isFile()) continue;
      const match = /^session\.v(\d+)\.jsonl(\.zstd)?$/.exec(entry.name);
      if (!match) continue;
      const candidate = path.join(sessionDir, entry.name);
      let stats;
      try {
        stats = statSync(candidate);
      } catch {
        continue;
      }
      candidates.push({ file: candidate, version: Number(match[1]), zstd: Boolean(match[2]), mtimeMs: stats.mtimeMs });
    }
  }
  if (candidates.length === 0) {
    fail(`在 "${root}" 下没有找到成员 "${member}"（session id ${sessionId}）的 session.v*.jsonl[.zstd]；可能日志根目录不同/尚未落盘；本工具不会读取内存或编造。`);
  }
  candidates.sort((a, b) => (b.version - a.version) || (Number(b.zstd) - Number(a.zstd)) || (b.mtimeMs - a.mtimeMs));
  return { file: candidates[0].file, team, member, sessionId };
}

function renderMechanicalBrief(report) {
  const st = report.state;
  const s = report.source;
  const fileLabel = path.basename(report.target.sessionFile);
  const sessionLabel = `${String(report.target.sessionId).slice(0, 8)}…`;
  const scopeLabel = s.encoding === 'zstd-multi-frame'
    ? `仅末尾 ${s.framesDecoded}/${s.completeFramesInFile} 个完整帧、${report.scope.eventRecordsInWindow} 个会话事件`
    : `仅文件尾部 ${s.bytesReadFromTail} bytes、${report.scope.eventRecordsInWindow} 个会话事件`;
  const seqLabel = report.scope.outputSeqRange
    ? `证据 seq ${report.scope.outputSeqRange[0]}..${report.scope.outputSeqRange[1]}`
    : '没有可展示的关键信号';
  const caveats = [];
  if (s.encoding === 'zstd-multi-frame' && s.incompleteTailBytesIgnored > 0) {
    caveats.push(`忽略未完成尾帧 ${s.incompleteTailBytesIgnored} bytes`);
  }
  if (report.scope.malformedRecordsInReadWindow > 0) {
    caveats.push(`跳过 ${report.scope.malformedRecordsInReadWindow} 条不完整记录`);
  }
  const sourceSentence = `只读尾部快照（读取时间 ${report.readAt}，来源 session ${sessionLabel} / ${fileLabel}，${scopeLabel}，${seqLabel}${caveats.length ? `，${caveats.join('、')}` : ''}，摘要均已截断）。`;

  const activities = [];
  for (const job of st.activeJobs) {
    activities.push(`${job.jobKind} 作业 ${job.jobId}${job.label ? `（${job.label}）` : ''}已登记但尚无结束记录，已持续约 ${formatDuration(job.elapsedMsAtRead)}`);
  }
  for (const call of st.pendingToolCalls) {
    const detail = call.commandPreview ?? call.description;
    activities.push(`工具 ${call.name}${detail ? `（${detail}）` : ''}已调用但尚无返回记录，已等待约 ${formatDuration(call.elapsedMsAtRead)}`);
  }
  let evidenceSentence;
  if (activities.length > 0) {
    evidenceSentence = `窗口内发现尚未结束的活动证据：${activities.join('；')}，因此它可能正在执行回归测试、等待下载或等待长工具返回。`;
  } else if (report.scope.eventRecordsInWindow > 0) {
    evidenceSentence = `窗口内未见已登记未结束的作业或未返回的工具调用，但更早发起的长任务可能不在尾部窗口，证据不足，不能据此判断它空闲或卡死。`;
  } else {
    evidenceSentence = '尾部窗口内没有可读的关键会话事件，证据不足，无法判断它正在做什么。';
  }
  const boundarySentence = '以上是固定模板机械摘录的磁盘证据（可能略有滞后），不调用模型，仅供队长向用户简报并在自己的跟踪表记录复位；审查本身不暂停成员、不撤销 attempt，也不代表任务完成或失败。';
  return `${sourceSentence}\n${evidenceSentence}\n${boundarySentence}`;
}

function renderVerboseText(report) {
  const s = report.source;
  const st = report.state;
  const lines = [];
  lines.push('只读会话上下文审查（磁盘尾部快照；未写入目标会话/团队状态）');
  lines.push(`读取时间: ${report.readAt}`);
  lines.push(`目标成员: ${report.target.member}${report.target.team ? `（团队 ${report.target.team}）` : ''}；session id: ${report.target.sessionId}`);
  lines.push(`来源文件: ${report.target.sessionFile}`);
  lines.push(`文件元数据: ${s.sizeBytes} bytes；mtime ${s.modifiedAt}；编码 ${s.encoding}`);
  if (s.encoding === 'zstd-multi-frame') {
    lines.push(`读取范围: 文件中完整帧 ${s.completeFramesInFile}；仅解压尾部 ${s.framesDecoded} 帧（frame #${s.decodedFrameRange?.[0]}..#${s.decodedFrameRange?.[1]}；压缩 ${s.compressedBytesDecoded} bytes → 明文 ${s.plaintextBytesDecoded} bytes）；未解压更早 ${s.prefixOlderFramesNotDecoded} 帧；忽略末尾未完成帧 ${s.incompleteTailBytesIgnored} bytes。`);
  } else {
    lines.push(`读取范围: 仅文件尾部 ${s.bytesReadFromTail} bytes（明文 JSONL）；更早 ${s.prefixOlderBytesNotRead} bytes 未读。`);
  }
  lines.push(`窗口事件: ${report.scope.eventRecordsInWindow} 个会话事件，关键信号 ${report.scope.signalsTotalInWindow} 个；输出最近 ${report.scope.recentEventsReturned} 个（seq ${report.scope.outputSeqRange?.[0] ?? '—'}..${report.scope.outputSeqRange?.[1] ?? '—'}）；仅覆盖已解压尾部窗口，不是完整会话。`);
  if (report.scope.malformedRecordsInReadWindow > 0) {
    lines.push(`注意: 尾部读取窗口内有 ${report.scope.malformedRecordsInReadWindow} 条不完整/不可解析记录，已跳过，未推断其内容。`);
  }
  lines.push('');
  lines.push('当前活动判断（仅基于此尾部窗口）:');
  lines.push(`- ${st.assessment}`);
  if (st.lastKnownPosition) lines.push(`- 窗口内最后已知位置: turn ${st.lastKnownPosition.turn} / step ${st.lastKnownPosition.step}（seq ${st.lastKnownPosition.seq}）`);
  if (st.lastEvent) lines.push(`- 窗口内最后事件: ${st.lastEvent.type} @ seq ${st.lastEvent.seq}（${st.lastEvent.time ?? '时间未知'}）；距读取约 ${formatDuration(st.ageSinceLastEventMsAtRead)}`);
  lines.push('');
  lines.push('最近关键事件（旧 → 新；已截断，不展示推理内容）:');
  if (report.recentEvents.length === 0) lines.push('- （窗口内没有关键事件）');
  for (const event of report.recentEvents) {
    lines.push(`- [${event.time ?? '时间未知'} | seq ${event.seq}] ${event.type}: ${event.text}`);
  }
  lines.push('');
  lines.push('限制:');
  for (const limitation of report.limitations) lines.push(`- ${limitation}`);
  return lines.join('\n');
}

function main() {
  const parsed = parseArgs({
    options: {
      team: { type: 'string' },
      member: { type: 'string' },
      workspace: { type: 'string' },
      'sessions-root': { type: 'string' },
      'session-file': { type: 'string' },
      events: { type: 'string' },
      frames: { type: 'string' },
      json: { type: 'boolean', default: false },
      verbose: { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    },
    allowPositionals: false,
  });
  const args = parsed.values;
  if (args.help) {
    process.stdout.write(`${USAGE}\n`);
    return;
  }
  const eventsLimit = parseBoundedInt(args.events, '--events', DEFAULT_EVENTS, MAX_EVENTS);
  const framesLimit = parseBoundedInt(args.frames, '--frames', DEFAULT_FRAMES, MAX_FRAMES);
  const workspace = path.resolve(args.workspace ?? process.cwd());
  const sessionsRoot = args['sessions-root'] ?? path.join(homedir(), '.dsh', 'sessions');
  const target = locateSessionFile({
    sessionFile: args['session-file'],
    team: args.team,
    member: args.member,
    workspace,
    sessionsRoot,
  });
  const readAtMs = Date.now();
  let fd;
  let stats;
  let read;
  try {
    fd = openSync(target.file, 'r');
    stats = fstatSync(fd);
    const isZstd = target.file.toLowerCase().endsWith('.zstd');
    read = isZstd
      ? readZstdTail(fd, stats.size, framesLimit, stats.mtimeMs)
      : readPlainTail(fd, stats.size, stats.mtimeMs);
  } catch (error) {
    if (error?.message?.startsWith('[') || /会话|解压|读取|结构|zstd|Node/.test(error?.message ?? '')) {
      fail(`读取会话 "${target.file}" 失败（只读、未写入）：${error.message}`);
    }
    throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  const analyzed = analyzeRecords(read.records, { now: readAtMs, eventsLimit });
  const outputSeqs = analyzed.recentEvents.map((event) => event.seq);
  const limitations = [
    '这是磁盘日志尾部快照，不是 DSH 内存/成员内部状态的实时观测；只读，不修改目标成员、会话、任务或 attempt。',
    `只读取最后 ${target.file.toLowerCase().endsWith('.zstd') ? `${read.source.framesDecoded} 个完整帧` : `${read.source.bytesReadFromTail} bytes`}；更早的对话、工具调用或仍未结束的任务可能不在窗口，不能把“窗口内未见未结束调用”当作空闲或卡死证明。`,
    '助手推理块与工具结果/命令只输出截断摘要，未把完整长内容提供给审查者；不据此推断未展示的内容。',
    '目标文件可能仍在追加；读取时只采用结构完整的帧并忽略末尾未完成帧，报告可能略滞后于正在发生的事件。',
    '若脚本报错、找不到日志或数据不足，只能如实记录限制；不要用完整长上下文补齐，不要编造活动。',
  ];
  const report = {
    schema: 'readonly-context-review/v1',
    mode: 'read-only',
    readAt: iso(readAtMs),
    target: {
      team: target.team,
      member: target.member,
      sessionId: target.sessionId,
      sessionFile: target.file,
    },
    source: read.source,
    scope: {
      eventsRequested: eventsLimit,
      framesRequestedForZstd: framesLimit,
      eventRecordsInWindow: analyzed.eventRecordsInWindow,
      signalsTotalInWindow: analyzed.signalsTotalInWindow,
      recentEventsReturned: analyzed.recentEvents.length,
      outputSeqRange: outputSeqs.length === 0 ? null : [outputSeqs[0], outputSeqs.at(-1)],
      malformedRecordsInReadWindow: read.source.malformedRecordsInDecodedText ?? read.source.malformedRecordsInTail ?? 0,
    },
    state: analyzed.state,
    recentEvents: analyzed.recentEvents,
    limitations,
  };
  if (args.json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  else if (args.verbose) process.stdout.write(`${renderVerboseText(report)}\n`);
  else process.stdout.write(`${renderMechanicalBrief(report)}\n`);
}

try {
  main();
} catch (error) {
  process.stderr.write(`[readonly-context-review] 失败（只读，未写入）: ${error.message}\n`);
  process.exitCode = 2;
}
