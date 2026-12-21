import os from 'node:os';

export type RuntimeLogLevel = 'info' | 'warn' | 'error';

export interface RuntimeLogEntry {
  id: number;
  timestamp: string;
  level: RuntimeLogLevel;
  text: string;
}

export interface RuntimeMetrics {
  status: 'online';
  pid: number;
  uptimeSeconds: number;
  cpuPercent: number;
  processMemoryMb: number;
  heapUsedMb: number;
  hostRamPercent: number;
  hostRamUsedMb: number;
  hostRamTotalMb: number;
  nodeVersion: string;
  platform: string;
  user: string;
  cwd: string;
  pm2: {
    active: boolean;
    pmId?: string;
    name?: string;
    restarts: number;
  };
}

export interface RuntimeSnapshot {
  metrics: RuntimeMetrics;
  logs: RuntimeLogEntry[];
}

const MAX_LOG_ENTRIES = 250;
const ANSI_ESCAPE_REGEX = /\x1B\[[0-?]*[ -/]*[@-~]/g;
const TELEGRAM_BOT_TOKEN_REGEX = /bot\d{6,}:[A-Za-z0-9_-]{20,}/g;

function sanitizeLogLine(raw: string): string {
  return raw
    .replace(ANSI_ESCAPE_REGEX, '')
    .replace(TELEGRAM_BOT_TOKEN_REGEX, 'bot***')
    .replace(/\r/g, '')
    .trimEnd();
}

function inferLogLevel(text: string, defaultLevel: RuntimeLogLevel): RuntimeLogLevel {
  if (defaultLevel === 'error') return 'error';
  if (/\[ERROR\]|\bERR!\b|❌|Erro fatal/i.test(text)) return 'error';
  if (/\[WARN\]|⚠️|\bWARN\b|ENETUNREACH|Ping timeout/i.test(text)) return 'warn';
  return defaultLevel;
}

function resolveUsername(): string {
  if (process.env.USER) return process.env.USER;
  if (process.env.USERNAME) return process.env.USERNAME;
  try {
    return os.userInfo().username;
  } catch {
    return 'node';
  }
}

export class RuntimeMonitorService {
  private readonly logs: RuntimeLogEntry[] = [];
  private nextLogId = 1;
  private stdioAttached = false;
  private origStdoutWrite?: typeof process.stdout.write;
  private origStderrWrite?: typeof process.stderr.write;
  private stdoutPartial = '';
  private stderrPartial = '';
  private lastCpuUsage = process.cpuUsage();
  private lastCpuTimeNs = process.hrtime.bigint();
  private cachedCpuPercent = 0;
  private lastCpuSampleMs = 0;
  private readonly listeners = new Set<(entry: RuntimeLogEntry) => void>();

  constructor(private readonly maxEntries = MAX_LOG_ENTRIES) {}

  attachStdio(): void {
    if (this.stdioAttached) return;
    this.stdioAttached = true;

    const origOut = process.stdout.write.bind(process.stdout);
    const origErr = process.stderr.write.bind(process.stderr);
    this.origStdoutWrite = origOut;
    this.origStderrWrite = origErr;

    const wrapWrite = (
      orig: typeof process.stdout.write,
      level: RuntimeLogLevel,
      isStderr: boolean,
    ): typeof process.stdout.write => {
      return ((chunk: unknown, encodingOrCb?: unknown, cb?: unknown) => {
        const enc = typeof encodingOrCb === 'string' ? (encodingOrCb as BufferEncoding) : 'utf-8';
        const text = Buffer.isBuffer(chunk) ? chunk.toString(enc) : String(chunk ?? '');
        this.ingestStreamChunk(text, level, isStderr);
        return (orig as (...args: unknown[]) => boolean)(chunk, encodingOrCb, cb);
      }) as typeof process.stdout.write;
    };

    process.stdout.write = wrapWrite(origOut, 'info', false);
    process.stderr.write = wrapWrite(origErr, 'error', true);
  }

  detachStdio(): void {
    if (!this.stdioAttached) return;
    if (this.origStdoutWrite) process.stdout.write = this.origStdoutWrite;
    if (this.origStderrWrite) process.stderr.write = this.origStderrWrite;
    this.stdioAttached = false;
  }

  private ingestStreamChunk(chunk: string, level: RuntimeLogLevel, isStderr: boolean): void {
    const combined = (isStderr ? this.stderrPartial : this.stdoutPartial) + chunk;
    const parts = combined.split('\n');
    const trailing = parts.pop() ?? '';
    if (isStderr) {
      this.stderrPartial = trailing;
    } else {
      this.stdoutPartial = trailing;
    }

    for (const part of parts) {
      this.pushLog(level, part);
    }
  }

  pushLog(level: RuntimeLogLevel, rawText: string): RuntimeLogEntry | null {
    const text = sanitizeLogLine(rawText);
    if (!text.trim()) return null;

    const entry: RuntimeLogEntry = {
      id: this.nextLogId++,
      timestamp: new Date().toISOString(),
      level: inferLogLevel(text, level),
      text: text.slice(0, 1200),
    };

    this.logs.push(entry);
    if (this.logs.length > this.maxEntries) {
      this.logs.splice(0, this.logs.length - this.maxEntries);
    }

    for (const listener of this.listeners) {
      listener(entry);
    }
    return entry;
  }

  clearLogs(): void {
    this.logs.length = 0;
  }

  subscribeLogs(listener: (entry: RuntimeLogEntry) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getLogs(sinceId = 0): RuntimeLogEntry[] {
    if (sinceId <= 0) return [...this.logs];
    return this.logs.filter((entry) => entry.id > sinceId);
  }

  private sampleCpuPercent(): number {
    const nowMs = Date.now();
    if (nowMs - this.lastCpuSampleMs < 500) {
      return this.cachedCpuPercent;
    }

    const nowNs = process.hrtime.bigint();
    const elapsedUs = Number(nowNs - this.lastCpuTimeNs) / 1000;
    const delta = process.cpuUsage(this.lastCpuUsage);
    this.lastCpuUsage = process.cpuUsage();
    this.lastCpuTimeNs = nowNs;
    this.lastCpuSampleMs = nowMs;

    if (elapsedUs > 0) {
      const totalCpuUs = delta.user + delta.system;
      const pct = (totalCpuUs / elapsedUs) * 100;
      const maxPct = Math.max(100, os.cpus().length * 100);
      this.cachedCpuPercent = Number(Math.min(maxPct, Math.max(0, pct)).toFixed(1));
    }

    return this.cachedCpuPercent;
  }

  getMetrics(): RuntimeMetrics {
    const mem = process.memoryUsage();
    const totalMem = os.totalmem();
    const freeMem = os.freemem();
    const usedMem = Math.max(0, totalMem - freeMem);
    const restartsRaw = Number(process.env.restart_time ?? 0);

    return {
      status: 'online',
      pid: process.pid,
      uptimeSeconds: Math.floor(process.uptime()),
      cpuPercent: this.sampleCpuPercent(),
      processMemoryMb: Number((mem.rss / (1024 * 1024)).toFixed(1)),
      heapUsedMb: Number((mem.heapUsed / (1024 * 1024)).toFixed(1)),
      hostRamPercent: totalMem > 0 ? Number(((usedMem / totalMem) * 100).toFixed(1)) : 0,
      hostRamUsedMb: Math.round(usedMem / (1024 * 1024)),
      hostRamTotalMb: Math.round(totalMem / (1024 * 1024)),
      nodeVersion: process.version,
      platform: `${os.platform()} ${os.arch()}`,
      user: resolveUsername(),
      cwd: process.cwd(),
      pm2: {
        active: process.env.pm_id !== undefined,
        pmId: process.env.pm_id,
        name: process.env.name,
        restarts: Number.isFinite(restartsRaw) ? restartsRaw : 0,
      },
    };
  }

  getSnapshot(sinceLogId = 0): RuntimeSnapshot {
    return {
      metrics: this.getMetrics(),
      logs: this.getLogs(sinceLogId),
    };
  }
}

let activeRuntimeMonitor: RuntimeMonitorService | null = null;

export function setActiveRuntimeMonitor(monitor: RuntimeMonitorService | null): void {
  activeRuntimeMonitor = monitor;
}

export function getActiveRuntimeMonitor(): RuntimeMonitorService | null {
  return activeRuntimeMonitor;
}

export function emitRuntimeLog(level: RuntimeLogLevel, message: string): void {
  if (!activeRuntimeMonitor) return;
  if (level === 'error') {
    console.error(message);
  } else if (level === 'warn') {
    console.warn(message);
  } else {
    console.log(message);
  }
}
