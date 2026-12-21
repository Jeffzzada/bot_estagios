import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ConfigStore } from '../config/store.js';
import { emitRuntimeLog } from './runtime-monitor.js';

export type TunnelConnectionStatus = 'stopped' | 'starting' | 'running' | 'error';
export type TunnelMode = 'quick' | 'token' | 'external' | 'none';

export interface TunnelStatusSnapshot {
  status: TunnelConnectionStatus;
  mode: TunnelMode;
  publicUrl?: string;
  startedAt?: string;
  lastError?: string;
  usingAutoPassword: boolean;
  autoPassword?: string;
}

const TRY_CLOUDFLARE_REGEX = /https:\/\/[a-z0-9-]+\.trycloudflare\.com\b/i;
const REGISTERED_CONNECTION_REGEX = /Registered tunnel connection|Connection\s+\S+\s+registered/i;

export function extractTryCloudflareUrl(chunk: string): string | null {
  const m = chunk.match(TRY_CLOUDFLARE_REGEX);
  return m ? m[0] : null;
}

export function buildCloudflaredArgs(localPort: number, cfToken?: string): string[] {
  const token = (cfToken ?? '').trim();
  if (token) {
    return ['tunnel', '--no-autoupdate', '--protocol', 'http2', 'run', '--token', token];
  }
  return [
    'tunnel',
    '--no-autoupdate',
    '--protocol',
    'http2',
    '--url',
    `http://127.0.0.1:${localPort}`,
  ];
}

export interface CloudflaredStartupState {
  pendingUrl?: string;
  registered: boolean;
  recentLines: string[];
}

export function createCloudflaredStartupState(): CloudflaredStartupState {
  return { registered: false, recentLines: [] };
}

export function consumeCloudflaredLogChunk(
  state: CloudflaredStartupState,
  chunkText: string,
  isTokenMode = false,
): { ready: boolean; url?: string } {
  const lines = chunkText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  for (const line of lines) {
    state.recentLines.push(line);
    if (state.recentLines.length > 10) state.recentLines.shift();
  }

  const foundUrl = extractTryCloudflareUrl(chunkText);
  if (foundUrl) {
    state.pendingUrl = foundUrl;
  }

  if (REGISTERED_CONNECTION_REGEX.test(chunkText)) {
    state.registered = true;
  }

  const ready = state.registered && (isTokenMode || Boolean(state.pendingUrl));
  return { ready, url: state.pendingUrl };
}

function buildCloudflaredSpawnEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const prefix = (baseEnv.PREFIX ?? '').trim();
  if (!prefix) return baseEnv;

  const resolvPath = path.join(prefix, 'etc', 'resolv.conf');
  try {
    if (!fs.existsSync(resolvPath)) {
      fs.mkdirSync(path.dirname(resolvPath), { recursive: true });
      fs.writeFileSync(resolvPath, 'nameserver 1.1.1.1\nnameserver 8.8.8.8\n', 'utf8');
    }
  } catch {
    // Ignore if Termux prefix is read-only
  }

  if (fs.existsSync(resolvPath) && !baseEnv.RESOLV_CONF) {
    return { ...baseEnv, RESOLV_CONF: resolvPath };
  }
  return baseEnv;
}

export class TunnelService {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private status: TunnelConnectionStatus = 'stopped';
  private mode: TunnelMode = 'none';
  private publicUrl: string | undefined;
  private startedAt: string | undefined;
  private lastError: string | undefined;
  private autoPassword: string | undefined;
  private startPromise: Promise<TunnelStatusSnapshot> | null = null;

  constructor(
    private readonly store: ConfigStore,
    private readonly localPort: number,
    private readonly onStateChange?: () => void,
    private readonly envPassword = (process.env.PANEL_PASSWORD ?? '').trim(),
    private readonly envPublicUrl = (process.env.PANEL_PUBLIC_URL ?? '').trim(),
    private readonly envCloudflaredToken = (process.env.CLOUDFLARED_TOKEN ?? '').trim(),
  ) {
    if (this.envPublicUrl) {
      this.mode = 'external';
      this.status = 'running';
      this.publicUrl = this.envPublicUrl;
    }
  }

  getAutoPassword(): string | undefined {
    return this.autoPassword;
  }

  clearAutoPassword(): void {
    this.autoPassword = undefined;
  }

  getEffectivePassword(): string {
    const cfgPass = (this.store.getConfig().web?.panelPassword ?? '').trim();
    return this.envPassword || cfgPass || this.autoPassword || '';
  }

  ensureSessionPasswordIfNeeded(): string {
    const existing = this.envPassword || (this.store.getConfig().web?.panelPassword ?? '').trim();
    if (existing) {
      this.autoPassword = undefined;
      return existing;
    }
    if (!this.autoPassword) {
      this.autoPassword = randomBytes(6).toString('base64url').slice(0, 8);
    }
    return this.autoPassword;
  }

  getStatus(): TunnelStatusSnapshot {
    const cfg = this.store.getConfig().web;
    const configuredExternal = this.envPublicUrl || (cfg?.publicUrl ?? '').trim();
    const usingAutoPassword = Boolean(this.autoPassword && !this.envPassword && !cfg?.panelPassword);
    const autoPassword = usingAutoPassword ? this.autoPassword : undefined;

    if (configuredExternal && !this.proc) {
      return {
        status: 'running',
        mode: 'external',
        publicUrl: configuredExternal,
        startedAt: this.startedAt,
        usingAutoPassword,
        autoPassword,
      };
    }

    return {
      status: this.status,
      mode: this.mode,
      publicUrl: this.publicUrl,
      startedAt: this.startedAt,
      lastError: this.lastError,
      usingAutoPassword,
      autoPassword,
    };
  }

  async ensureRunning(): Promise<TunnelStatusSnapshot> {
    if (this.status === 'running' && this.publicUrl) {
      this.ensureSessionPasswordIfNeeded();
      return this.getStatus();
    }
    return this.start();
  }

  async start(): Promise<TunnelStatusSnapshot> {
    if (this.startPromise) {
      return this.startPromise;
    }

    const cfg = this.store.getConfig().web;
    const externalUrl = this.envPublicUrl || (cfg?.publicUrl ?? '').trim();
    const cfToken = this.envCloudflaredToken || (cfg?.cloudflaredToken ?? '').trim();

    if (externalUrl && !cfToken && !this.proc) {
      this.ensureSessionPasswordIfNeeded();
      this.status = 'running';
      this.mode = 'external';
      this.publicUrl = externalUrl;
      this.lastError = undefined;
      this.startedAt = new Date().toISOString();
      this.onStateChange?.();
      return this.getStatus();
    }

    await this.stopProcessOnly();

    this.ensureSessionPasswordIfNeeded();
    this.status = 'starting';
    this.mode = cfToken ? 'token' : 'quick';
    this.publicUrl = cfToken ? externalUrl || undefined : undefined;
    this.lastError = undefined;
    this.startedAt = new Date().toISOString();
    this.onStateChange?.();

    const args = buildCloudflaredArgs(this.localPort, cfToken);
    const startupState = createCloudflaredStartupState();

    this.startPromise = new Promise<TunnelStatusSnapshot>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutId);
        this.startPromise = null;
        resolve(this.getStatus());
      };

      const timeoutId = setTimeout(() => {
        if (this.status === 'starting') {
          const hint = startupState.recentLines.slice(-2).join(' | ');
          this.status = 'error';
          this.publicUrl = undefined;
          this.lastError =
            `Túnel não conseguiu registrar conexão na Cloudflare (HTTP/2).` +
            (hint ? ` Detalhe: ${hint}` : ' Verifique a internet / DNS ($PREFIX/etc/resolv.conf no Termux).');
          emitRuntimeLog('warn', `⚠️ [Painel Online] ${this.lastError}`);
          void this.stopProcessOnly();
          this.onStateChange?.();
        }
        finish();
      }, 25_000);
      timeoutId.unref?.();

      let proc: ChildProcessWithoutNullStreams;
      try {
        proc = spawn('cloudflared', args, {
          stdio: ['ignore', 'pipe', 'pipe'],
          env: buildCloudflaredSpawnEnv(process.env),
          windowsHide: true,
        }) as unknown as ChildProcessWithoutNullStreams;
      } catch (error) {
        this.handleSpawnFailure((error as NodeJS.ErrnoException).code, (error as Error).message);
        finish();
        return;
      }

      this.proc = proc;

      const onOutput = (chunk: Buffer) => {
        const text = chunk.toString('utf8');
        const check = consumeCloudflaredLogChunk(startupState, text, Boolean(cfToken));
        if (!check.ready || this.status === 'running') {
          return;
        }

        if (!cfToken && check.url) {
          this.publicUrl = check.url;
        }
        this.status = 'running';
        this.lastError = undefined;
        emitRuntimeLog(
          'info',
          this.publicUrl
            ? `🌐 [Painel Online] Conexão registrada e ativa em: ${this.publicUrl}`
            : '🌐 [Painel Online] Túnel Cloudflare conectado.',
        );
        this.onStateChange?.();
        setTimeout(finish, 300).unref?.();
      };

      proc.stdout.on('data', onOutput);
      proc.stderr.on('data', onOutput);

      proc.on('error', (error: NodeJS.ErrnoException) => {
        if (this.proc === proc) this.proc = null;
        this.handleSpawnFailure(error.code, error.message);
        finish();
      });

      proc.on('exit', (code) => {
        if (this.proc === proc) {
          this.proc = null;
          if (this.status !== 'stopped') {
            this.status = code === 0 ? 'stopped' : 'error';
            if (code !== 0 && !this.lastError) {
              const tail = startupState.recentLines.slice(-2).join(' | ');
              this.lastError =
                `cloudflared encerrou (código ${code ?? 'desconhecido'}).` +
                (tail ? ` ${tail}` : '');
            }
            this.publicUrl = undefined;
            this.onStateChange?.();
          }
        }
        finish();
      });
    });

    return this.startPromise;
  }

  private handleSpawnFailure(code?: string, rawMsg?: string): void {
    this.status = 'error';
    this.publicUrl = undefined;
    if (code === 'ENOENT') {
      this.lastError =
        'Binário "cloudflared" não encontrado. No Termux, instale com: pkg install cloudflared';
    } else {
      this.lastError = `Erro ao iniciar cloudflared: ${rawMsg || code || 'desconhecido'}`;
    }
    emitRuntimeLog('warn', `⚠️ [Painel Online] ${this.lastError}`);
    this.onStateChange?.();
  }

  private async stopProcessOnly(): Promise<void> {
    const proc = this.proc;
    this.proc = null;
    if (!proc) return;
    await new Promise<void>((resolve) => {
      const killTimer = setTimeout(() => {
        try {
          proc.kill('SIGKILL');
        } catch {
          // ignore
        }
        resolve();
      }, 1500);
      killTimer.unref?.();
      proc.once('exit', () => {
        clearTimeout(killTimer);
        resolve();
      });
      try {
        proc.kill('SIGTERM');
      } catch {
        clearTimeout(killTimer);
        resolve();
      }
    });
  }

  async stop(): Promise<TunnelStatusSnapshot> {
    this.status = 'stopped';
    this.publicUrl = this.envPublicUrl || undefined;
    this.lastError = undefined;
    await this.stopProcessOnly();
    emitRuntimeLog('info', '🔌 [Painel Online] Túnel remoto encerrado.');
    this.onStateChange?.();
    return this.getStatus();
  }
}

export async function handleRemotePanelCommand(
  rawArg: string,
  store: ConfigStore,
  tunnel: TunnelService | null,
  onStateChange?: () => void,
): Promise<string> {
  const trimmed = rawArg.trim();
  const parts = trimmed.split(/\s+/).filter(Boolean);
  const sub = (parts[0] ?? '').toLowerCase();

  if (sub === 'senha' || sub === 'pass' || sub === 'password') {
    const newPass = trimmed.replace(/^(?:senha|pass|password)\s+/i, '').trim();
    if (!newPass || newPass.length < 4) {
      return 'Use: !painel senha <nova_senha_min_4_caracteres>';
    }
    const currentWeb = store.getConfig().web ?? { tunnelAutoStart: false };
    await store.updateConfig({
      web: {
        ...currentWeb,
        panelPassword: newPass,
      },
    });
    tunnel?.clearAutoPassword();
    onStateChange?.();
    return '🔐 Senha do Painel Web salva! Todos os acessos remotos passarão a exigir a nova senha.';
  }

  if (sub === 'desligar' || sub === 'off' || sub === 'parar' || sub === 'fechar') {
    const currentWeb = store.getConfig().web ?? { tunnelAutoStart: false };
    await store.updateConfig({
      web: { ...currentWeb, tunnelAutoStart: false },
    });
    if (tunnel) {
      await tunnel.stop();
    }
    onStateChange?.();
    return '🔌 Painel online desligado. Ele continua acessível localmente na sua rede Wi-Fi.';
  }

  if (!tunnel) {
    return '❌ Serviço de túnel remoto não inicializado.';
  }

  if (sub === 'status') {
    const st = tunnel.getStatus();
    if (st.status !== 'running' && !st.publicUrl) {
      return (
        `🌐 Painel Online: *Desligado*\n` +
        `Envie *!painel* para ligar e gerar um link seguro de acesso externo (R$ 0 via Cloudflare Tunnel).`
      );
    }
    const passInfo = st.autoPassword
      ? `🔑 Senha temporária desta sessão: \`${st.autoPassword}\``
      : '🔐 Protegido com sua senha configurada.';
    return `🌐 *Painel Online ativo:*\n${st.publicUrl || '(Conectado via Cloudflare Named Tunnel)'}\n${passInfo}`;
  }

  const st = await tunnel.ensureRunning();
  if (st.status === 'error' || (!st.publicUrl && st.mode !== 'token')) {
    return (
      `⚠️ Não foi possível abrir o link online agora.\n` +
      `Motivo: ${st.lastError || 'Cloudflared indisponível.'}\n\n` +
      `Se estiver no Termux, rode uma vez:\n` +
      `pkg install cloudflared`
    );
  }

  const passLine = st.autoPassword
    ? `🔑 Senha gerada para esta sessão: *${st.autoPassword}*\n_(Você pode fixar uma senha sua usando *!painel senha suasenha* ou no .env em PANEL_PASSWORD)_`
    : '🔐 Protegido com sua senha configurada.';

  return (
    `🌐 *Painel Online pronto para usar de qualquer lugar:*\n` +
    `${st.publicUrl || '(Conectado via Cloudflare Named Tunnel)'}\n\n` +
    `${passLine}\n` +
    `_(Envie *!painel desligar* quando quiser fechar o acesso externo.)_`
  );
}
