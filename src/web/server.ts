import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import type { TelegramUserbotService } from '../channels/telegram-userbot.js';
import type { TelegramService } from '../channels/telegram.js';
import type { WhatsAppService } from '../channels/whatsapp.js';
import { COURSE_PRESETS, RMS_CITIES } from '../config/presets.js';
import type { ConfigStore } from '../config/store.js';
import type {
  AppConfig,
  JobSourceId,
  MatchedJob,
  MonitoredTelegramSource,
  TelegramTarget,
} from '../config/types.js';
import { DigestService, type DigestPeriod } from '../services/digest.js';
import { importManualJobsFromTranscript } from '../services/manual-job.js';
import {
  DuplicateJobError,
  SendingPausedError,
  type JobDispatcher,
} from '../services/dispatcher.js';
import type { MonitorService } from '../services/monitor.js';
import { RuntimeMonitorService } from '../services/runtime-monitor.js';
import type { JobScannerService } from '../services/scanner.js';
import type { TunnelService } from '../services/tunnel.js';
import { testImapConnection } from '../sources/email-alerts.js';

export interface WebServerDeps {
  store: ConfigStore;
  telegram: TelegramService;
  telegramUserbot: TelegramUserbotService;
  whatsapp: WhatsAppService;
  dispatcher: JobDispatcher;
  monitor: MonitorService;
  scanner: JobScannerService;
  digest?: DigestService;
  tunnel?: TunnelService;
  runtimeMonitor?: RuntimeMonitorService;
  panelPassword?: string;
  onRestartRequested?: () => void | Promise<void>;
}

const AUTH_COOKIE_NAME = 'estagiobot_auth';

function parseCookieHeader(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    try {
      out[key] = decodeURIComponent(val);
    } catch {
      out[key] = val;
    }
  }
  return out;
}

function safeEqualText(a: string, b: string): boolean {
  const hashA = createHash('sha256').update(a).digest();
  const hashB = createHash('sha256').update(b).digest();
  return timingSafeEqual(hashA, hashB);
}

export class WebDashboardServer {
  private readonly app = express();
  private readonly sseClients = new Set<Response>();
  private readonly runtimeSseClients = new Set<Response>();
  private readonly runtimeMonitor: RuntimeMonitorService;
  private readonly digest: DigestService;
  private runtimeTimer: NodeJS.Timeout | null = null;
  private sseKeepaliveTimer: NodeJS.Timeout | null = null;
  private unsubscribeRuntimeLogs: (() => void) | null = null;

  constructor(private readonly deps: WebServerDeps) {
    this.runtimeMonitor = deps.runtimeMonitor ?? new RuntimeMonitorService();
    this.digest =
      deps.digest ??
      new DigestService(deps.store, deps.telegram, deps.whatsapp, () => this.notifyStateChanged());
    this.app.set('trust proxy', 1);
    this.app.use(express.json({ limit: '2mb' }));
    this.registerAuthMiddleware();
    this.registerApiRoutes();

    const publicDir = path.resolve(process.cwd(), 'public');
    this.app.use(express.static(publicDir));
    this.app.get('*', (_req, res) => {
      res.sendFile(path.join(publicDir, 'index.html'));
    });

    // Return JSON errors cleanly on malformed bodies or unexpected route errors
    this.app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
      if (res.headersSent) return;
      const isSyntax = err instanceof SyntaxError && 'body' in err;
      res.status(isSyntax ? 400 : 500).json({
        ok: false,
        error: isSyntax ? 'JSON inválido na requisição.' : err.message || 'Erro interno do servidor.',
      });
    });

    this.sseKeepaliveTimer = setInterval(() => {
      for (const client of this.sseClients) {
        try {
          client.write(': ping\n\n');
        } catch {
          this.sseClients.delete(client);
        }
      }
      for (const client of this.runtimeSseClients) {
        try {
          client.write(': ping\n\n');
        } catch {
          this.runtimeSseClients.delete(client);
        }
      }
    }, 25_000);
    this.sseKeepaliveTimer.unref?.();
  }

  private getEffectivePanelPassword(): string {
    const depPass = (this.deps.panelPassword ?? '').trim();
    if (depPass) return depPass;
    const envPass = (process.env.PANEL_PASSWORD ?? '').trim();
    if (envPass) return envPass;
    const storePass = (this.deps.store.getConfig().web?.panelPassword ?? '').trim();
    if (storePass) return storePass;
    return (this.deps.tunnel?.getAutoPassword() ?? '').trim();
  }

  private getAuthSecret(password: string): string {
    return createHash('sha256').update(`estagiobot:${password}`).digest('hex');
  }

  private signAuthToken(expiresAtMs: number, password: string): string {
    const payload = String(expiresAtMs);
    const sig = createHmac('sha256', this.getAuthSecret(password)).update(payload).digest('hex');
    return `${payload}.${sig}`;
  }

  private isRequestAuthenticated(req: Request): boolean {
    const expectedPassword = this.getEffectivePanelPassword();
    if (!expectedPassword) return true;
    const cookies = parseCookieHeader(req.headers.cookie);
    const token = cookies[AUTH_COOKIE_NAME];
    if (!token) return false;
    const [expRaw, sig] = token.split('.');
    if (!expRaw || !sig) return false;
    const exp = Number(expRaw);
    if (!Number.isFinite(exp) || Date.now() > exp) return false;
    const expected = this.signAuthToken(exp, expectedPassword);
    return safeEqualText(token, expected);
  }

  private registerAuthMiddleware(): void {
    this.app.get('/api/auth/status', (req: Request, res: Response) => {
      res.json({
        ok: true,
        protected: Boolean(this.getEffectivePanelPassword()),
        authenticated: this.isRequestAuthenticated(req),
      });
    });

    this.app.post('/api/auth/login', (req: Request, res: Response) => {
      const expectedPassword = this.getEffectivePanelPassword();
      if (!expectedPassword) {
        res.json({ ok: true, authenticated: true });
        return;
      }
      const password = String((req.body as { password?: string } | undefined)?.password ?? '');
      if (!safeEqualText(password, expectedPassword)) {
        res.status(401).json({ ok: false, error: 'Senha incorreta.' });
        return;
      }
      const maxAgeSec = 14 * 24 * 60 * 60;
      const token = this.signAuthToken(Date.now() + maxAgeSec * 1000, expectedPassword);
      const isHttps = req.secure || req.get('x-forwarded-proto') === 'https';
      res.setHeader(
        'set-cookie',
        `${AUTH_COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${isHttps ? '; Secure' : ''}`,
      );
      res.json({ ok: true, authenticated: true });
    });

    this.app.post('/api/auth/logout', (_req: Request, res: Response) => {
      res.setHeader(
        'set-cookie',
        `${AUTH_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`,
      );
      res.json({ ok: true });
    });

    this.app.use('/api', (req: Request, res: Response, next: NextFunction) => {
      if (req.path.startsWith('/auth/')) {
        next();
        return;
      }
      if (!this.isRequestAuthenticated(req)) {
        res.status(401).json({
          ok: false,
          authRequired: true,
          error: 'Autenticação necessária.',
        });
        return;
      }
      next();
    });
  }

  notifyStateChanged(): void {
    const payload = `data: ${JSON.stringify(this.buildStateSnapshot())}\n\n`;
    for (const client of this.sseClients) {
      try {
        client.write(payload);
      } catch {
        this.sseClients.delete(client);
      }
    }
  }

  private broadcastRuntimePayload(data: unknown): void {
    if (this.runtimeSseClients.size === 0) return;
    const payload = `data: ${JSON.stringify(data)}\n\n`;
    for (const client of this.runtimeSseClients) {
      try {
        client.write(payload);
      } catch {
        this.runtimeSseClients.delete(client);
      }
    }
  }

  private ensureRuntimeStreaming(): void {
    if (!this.unsubscribeRuntimeLogs) {
      this.unsubscribeRuntimeLogs = this.runtimeMonitor.subscribeLogs((entry) => {
        this.broadcastRuntimePayload({
          type: 'log',
          entry,
          metrics: this.runtimeMonitor.getMetrics(),
        });
      });
    }
    if (!this.runtimeTimer) {
      this.runtimeTimer = setInterval(() => {
        this.broadcastRuntimePayload({
          type: 'metrics',
          metrics: this.runtimeMonitor.getMetrics(),
        });
      }, 1500);
      this.runtimeTimer.unref();
    }
  }

  private stopRuntimeStreaming(): void {
    if (this.runtimeTimer) {
      clearInterval(this.runtimeTimer);
      this.runtimeTimer = null;
    }
    if (this.unsubscribeRuntimeLogs) {
      this.unsubscribeRuntimeLogs();
      this.unsubscribeRuntimeLogs = null;
    }
  }

  listen(port: number, host: string): Promise<void> {
    return new Promise((resolve) => {
      this.app.listen(port, host, () => {
        resolve();
      });
    });
  }

  private sanitizeConfigForClient(rawConfig: AppConfig) {
    const email = rawConfig.search.sources.email;
    const ocr = rawConfig.dispatch.ocr;
    return {
      ...rawConfig,
      search: {
        ...rawConfig.search,
        sources: {
          ...rawConfig.search.sources,
          email: {
            ...email,
            password: '',
            hasPassword: Boolean(email.password),
          },
        },
      },
      dispatch: {
        ...rawConfig.dispatch,
        ocr: {
          geminiApiKey: '',
          hasGeminiApiKey: Boolean(ocr?.geminiApiKey || process.env.GEMINI_API_KEY),
          geminiModel: ocr?.geminiModel || process.env.GEMINI_OCR_MODEL || 'gemini-2.5-flash',
          ocrSpaceApiKey: '',
          hasOcrSpaceApiKey: Boolean(ocr?.ocrSpaceApiKey || process.env.OCR_SPACE_API_KEY),
        },
      },
      web: {
        tunnelAutoStart: Boolean(rawConfig.web?.tunnelAutoStart),
        publicUrl: rawConfig.web?.publicUrl || '',
        hasPanelPassword: Boolean(this.getEffectivePanelPassword()),
        hasCloudflaredToken: Boolean(rawConfig.web?.cloudflaredToken),
      },
    };
  }

  private buildStateSnapshot() {
    const rawConfig = this.deps.store.getConfig();
    const sanitizedConfig = this.sanitizeConfigForClient(rawConfig);
    return {
      config: sanitizedConfig,
      presets: {
        courses: COURSE_PRESETS,
        cities: RMS_CITIES,
      },
      history: this.deps.store.getHistory(60),
      seenJobsCount: this.deps.store.getSeenJobsCount(),
      scanner: this.deps.scanner.getStatus(),
      digestState: this.digest.getState(),
      whatsapp: this.deps.whatsapp.getState(),
      telegram: this.deps.telegram.getStatus(),
      userbot: this.deps.telegramUserbot.getStatus(),
      monitorStats: this.deps.monitor.getStats(),
      tunnel: this.deps.tunnel?.getStatus() ?? {
        status: 'stopped' as const,
        mode: 'none' as const,
        usingAutoPassword: false,
      },
    };
  }

  private registerApiRoutes(): void {
    this.app.get('/api/state', (_req, res) => {
      res.json(this.buildStateSnapshot());
    });

    this.app.get('/api/events', (req, res) => {
      res.setHeader('content-type', 'text/event-stream');
      res.setHeader('cache-control', 'no-cache');
      res.setHeader('connection', 'keep-alive');
      res.flushHeaders();

      res.write(`data: ${JSON.stringify(this.buildStateSnapshot())}\n\n`);
      this.sseClients.add(res);

      req.on('close', () => {
        this.sseClients.delete(res);
      });
    });

    this.app.get('/api/runtime', (req: Request, res: Response) => {
      const sinceId = Number(req.query.sinceId ?? 0) || 0;
      res.json({ ok: true, ...this.runtimeMonitor.getSnapshot(sinceId) });
    });

    this.app.post('/api/runtime/logs/clear', (_req: Request, res: Response) => {
      this.runtimeMonitor.clearLogs();
      this.broadcastRuntimePayload({
        type: 'snapshot',
        ...this.runtimeMonitor.getSnapshot(),
      });
      res.json({ ok: true });
    });

    this.app.post('/api/runtime/restart', (_req: Request, res: Response) => {
      const pm2Managed = process.env.pm_id !== undefined;
      console.log('🔄 [Sistema] Reinício solicitado pelo Painel Web...');
      res.json({ ok: true, restarting: true, pm2Managed });

      if (this.deps.onRestartRequested) {
        const timer = setTimeout(() => {
          void this.deps.onRestartRequested?.();
        }, 300);
        timer.unref();
      }
    });

    this.app.get('/api/runtime/events', (req: Request, res: Response) => {
      res.setHeader('content-type', 'text/event-stream');
      res.setHeader('cache-control', 'no-cache');
      res.setHeader('connection', 'keep-alive');
      res.flushHeaders();

      this.runtimeSseClients.add(res);
      this.ensureRuntimeStreaming();

      res.write(
        `data: ${JSON.stringify({ type: 'snapshot', ...this.runtimeMonitor.getSnapshot() })}\n\n`,
      );

      req.on('close', () => {
        this.runtimeSseClients.delete(res);
        if (this.runtimeSseClients.size === 0) {
          this.stopRuntimeStreaming();
        }
      });
    });

    // Search & Scan endpoints
    this.app.post('/api/search/run', async (req: Request, res: Response) => {
      try {
        const body = (req.body ?? {}) as {
          dryRun?: boolean;
          baselineOnly?: boolean;
          sourceFilter?: JobSourceId[];
        };
        const result = await this.deps.scanner.runScan({
          dryRun: Boolean(body.dryRun),
          baselineOnly: Boolean(body.baselineOnly),
          sourceFilter: Array.isArray(body.sourceFilter) ? body.sourceFilter : undefined,
          ignoreActiveHours: true,
        });
        this.notifyStateChanged();
        res.json({
          ok: true,
          summary: result.summary,
          jobs: result.matchedJobs.slice(0, 250),
          newJobKeys: result.newJobs.map((j) => j.jobKey),
          dispatchedCount: result.dispatchedCount,
        });
      } catch (error) {
        res.status(400).json({ ok: false, error: (error as Error).message });
      }
    });

    this.app.post('/api/search/dispatch-one', async (req: Request, res: Response) => {
      try {
        const body = (req.body ?? {}) as { job?: MatchedJob; force?: boolean };
        if (!body.job || !body.job.jobKey || !body.job.title) {
          res.status(400).json({ ok: false, error: 'Dados da vaga inválidos.' });
          return;
        }
        const historyItem = await this.deps.dispatcher.dispatch({
          job: body.job,
          force: Boolean(body.force),
        });
        this.notifyStateChanged();
        res.json({ ok: true, historyItem });
      } catch (error) {
        const status = error instanceof DuplicateJobError ? 409 : 400;
        res.status(status).json({
          ok: false,
          duplicate: error instanceof DuplicateJobError,
          error: (error as Error).message,
        });
      }
    });

    this.app.post('/api/search/dispatch-batch', async (req: Request, res: Response) => {
      try {
        const body = (req.body ?? {}) as { jobs?: MatchedJob[]; force?: boolean };
        const jobs = Array.isArray(body.jobs) ? body.jobs.filter((j) => j && j.jobKey && j.title) : [];
        if (jobs.length === 0) {
          res.status(400).json({ ok: false, error: 'Nenhuma vaga selecionada para envio.' });
          return;
        }

        if (this.deps.dispatcher.isSendingPaused()) {
          res.status(409).json({
            ok: false,
            error: 'Envio de mensagens está pausado. Clique em "Retomar Envios" antes de disparar.',
          });
          return;
        }

        const force = Boolean(body.force);
        let dispatched = 0;
        let duplicates = 0;
        let failed = 0;
        let stoppedByPause = false;
        const startEpoch = this.deps.dispatcher.getDispatchEpoch();

        for (let i = 0; i < jobs.length; i += 1) {
          if (
            this.deps.dispatcher.isSendingPaused() ||
            this.deps.dispatcher.getDispatchEpoch() !== startEpoch
          ) {
            stoppedByPause = true;
            break;
          }
          const job = jobs[i];
          try {
            const historyItem = await this.deps.dispatcher.dispatch({ job, force });
            if (historyItem.deliveries.some((d) => d.ok)) {
              dispatched += 1;
            } else {
              failed += 1;
            }
          } catch (error) {
            if (error instanceof SendingPausedError) {
              stoppedByPause = true;
              break;
            }
            if (error instanceof DuplicateJobError) {
              duplicates += 1;
            } else {
              failed += 1;
            }
          }
          if (i < jobs.length - 1) {
            const keepGoing = await this.deps.dispatcher.waitUnlessAborted(700, 1400, startEpoch);
            if (!keepGoing) {
              stoppedByPause = true;
              break;
            }
          }
        }

        this.notifyStateChanged();
        res.json({
          ok: true,
          total: jobs.length,
          dispatched,
          duplicates,
          failed,
          stoppedByPause,
        });
      } catch (error) {
        res.status(400).json({ ok: false, error: (error as Error).message });
      }
    });

    this.app.post('/api/search/seen/clear', async (_req: Request, res: Response) => {
      await this.deps.store.clearSeenJobs();
      this.notifyStateChanged();
      res.json({ ok: true, seenJobsCount: 0 });
    });

    this.app.post('/api/history/import-manual', async (req: Request, res: Response) => {
      try {
        const body = (req.body ?? {}) as {
          rawText?: string;
          channel?: string;
          targetName?: string;
          defaultDateIso?: string;
          maxAgeDays?: number;
        };
        const rawText = String(body.rawText ?? '').trim();
        if (!rawText) {
          res.status(400).json({ ok: false, error: 'Cole o texto ou envie um arquivo .txt de conversa.' });
          return;
        }
        const channel = body.channel === 'telegram' ? 'telegram' : 'whatsapp';
        const result = await importManualJobsFromTranscript({
          store: this.deps.store,
          rawText,
          channel,
          targetName: body.targetName,
          defaultDateIso: body.defaultDateIso,
          maxAgeDays: body.maxAgeDays ? Number(body.maxAgeDays) : 45,
          onStateChange: () => this.notifyStateChanged(),
        });
        res.json({ ok: true, ...result });
      } catch (error) {
        res.status(400).json({ ok: false, error: (error as Error).message });
      }
    });

    this.app.post('/api/whatsapp/scan-history', async (req: Request, res: Response) => {
      try {
        const body = (req.body ?? {}) as { count?: number };
        const result = await this.deps.whatsapp.requestRetroactiveGroupScan({
          count: body.count ? Number(body.count) : 50,
        });
        res.json({ ok: true, ...result });
      } catch (error) {
        res.status(400).json({ ok: false, error: (error as Error).message });
      }
    });

    this.app.post('/api/config/search', async (req: Request, res: Response) => {
      try {
        const body = (req.body ?? {}) as Partial<AppConfig['search']>;
        const current = this.deps.store.getConfig().search;
        const intervalMinutes = Math.max(
          5,
          Math.min(1440, Number(body.intervalMinutes ?? current.intervalMinutes) || 60),
        );
        const activeStartHour = Math.max(
          0,
          Math.min(23, Number(body.activeStartHour ?? current.activeStartHour)),
        );
        const activeEndHour = Math.max(
          0,
          Math.min(23, Number(body.activeEndHour ?? current.activeEndHour)),
        );

        const incomingEmail = body.sources?.email as
          | (Partial<AppConfig['search']['sources']['email']> & { clearPassword?: boolean })
          | undefined;
        const nextEmailPortRaw = incomingEmail?.port ?? current.sources.email.port;
        const nextEmailPort = Number(nextEmailPortRaw) || 993;
        if (nextEmailPort < 1 || nextEmailPort > 65535) {
          res.status(400).json({ ok: false, error: 'Porta IMAP inválida (use 1 a 65535).' });
          return;
        }
        const nextEmailPassword = incomingEmail?.clearPassword
          ? ''
          : typeof incomingEmail?.password === 'string' && incomingEmail.password.length > 0
            ? incomingEmail.password
            : current.sources.email.password;
        const nextEmailHost = (incomingEmail?.host ?? current.sources.email.host).trim();
        const nextEmailUser = (incomingEmail?.user ?? current.sources.email.user).trim();
        const nextEmailEnabled =
          incomingEmail?.enabled !== undefined
            ? Boolean(incomingEmail.enabled)
            : current.sources.email.enabled;
        const nextEmailSecure =
          nextEmailPort === 993
            ? true
            : nextEmailPort === 143
              ? false
              : incomingEmail?.secure ?? current.sources.email.secure;

        if (nextEmailEnabled && (!nextEmailHost || !nextEmailUser || !nextEmailPassword)) {
          res.status(400).json({
            ok: false,
            error:
              'Para ativar alertas IMAP, preencha Host IMAP, E-mail/Usuário e Senha de App.',
          });
          return;
        }

        const updated = await this.deps.store.updateConfig({
          search: {
            ...current,
            ...body,
            intervalMinutes,
            activeStartHour,
            activeEndHour,
            sources: {
              gupy: { ...current.sources.gupy, ...body.sources?.gupy },
              ciee: { ...current.sources.ciee, ...body.sources?.ciee },
              nube: { ...current.sources.nube, ...body.sources?.nube },
              linkedin: { ...current.sources.linkedin, ...body.sources?.linkedin },
              superestagios: {
                ...current.sources.superestagios,
                ...body.sources?.superestagios,
              },
              iel: {
                ...current.sources.iel,
                ...body.sources?.iel,
                maxPagesPerCity: Math.max(
                  1,
                  Math.min(4, Number(body.sources?.iel?.maxPagesPerCity ?? current.sources.iel?.maxPagesPerCity) || 2),
                ),
              },
              empregare: {
                ...(current.sources.empregare ?? { enabled: true, maxPages: 3, fetchDetails: true }),
                ...body.sources?.empregare,
                maxPages: Math.max(
                  1,
                  Math.min(6, Number(body.sources?.empregare?.maxPages ?? current.sources.empregare?.maxPages) || 3),
                ),
              },
              email: {
                ...current.sources.email,
                enabled: nextEmailEnabled,
                host: nextEmailHost,
                port: nextEmailPort,
                secure: nextEmailSecure,
                user: nextEmailUser,
                password: nextEmailPassword,
                mailbox: (incomingEmail?.mailbox ?? current.sources.email.mailbox).trim() || 'INBOX',
                markAsSeen: incomingEmail?.markAsSeen ?? current.sources.email.markAsSeen,
              },
            },
          },
        });
        this.deps.scanner.reschedule();
        this.notifyStateChanged();
        res.json({
          ok: true,
          config: this.sanitizeConfigForClient(updated),
          scanner: this.deps.scanner.getStatus(),
        });
      } catch (error) {
        res.status(400).json({ ok: false, error: (error as Error).message });
      }
    });

    this.app.post('/api/email/test', async (req: Request, res: Response) => {
      try {
        const body = (req.body ?? {}) as Partial<AppConfig['search']['sources']['email']>;
        const current = this.deps.store.getConfig().search.sources.email;
        const port = Number(body.port ?? current.port) || 993;
        const result = await testImapConnection({
          host: (body.host ?? current.host).trim(),
          port,
          secure: port === 993 ? true : port === 143 ? false : (body.secure ?? current.secure),
          user: (body.user ?? current.user).trim(),
          password:
            typeof body.password === 'string' && body.password.length > 0
              ? body.password
              : current.password,
          mailbox: (body.mailbox ?? current.mailbox).trim() || 'INBOX',
        });
        res.json(result);
      } catch (error) {
        res.status(400).json({ ok: false, error: (error as Error).message });
      }
    });

    this.app.post('/api/config/dispatch', async (req: Request, res: Response) => {
      try {
        const body = (req.body ?? {}) as Partial<AppConfig['dispatch']> & {
          ocr?: {
            geminiApiKey?: string;
            geminiModel?: string;
            ocrSpaceApiKey?: string;
            clearGeminiApiKey?: boolean;
            clearOcrSpaceApiKey?: boolean;
          };
        };
        const current = this.deps.store.getConfig().dispatch;
        const delayMinMs = Math.max(0, Number(body.delayMinMs ?? current.delayMinMs));
        const delayMaxMs = Math.max(delayMinMs, Number(body.delayMaxMs ?? current.delayMaxMs));
        const dedupRetentionDays = Math.max(
          1,
          Number(body.dedupRetentionDays ?? current.dedupRetentionDays) || 45,
        );
        const maxJobsPerCycle = Math.max(
          1,
          Math.min(100, Number(body.maxJobsPerCycle ?? current.maxJobsPerCycle) || 15),
        );

        const incomingOcr = body.ocr;
        const nextGeminiKey = incomingOcr?.clearGeminiApiKey
          ? undefined
          : typeof incomingOcr?.geminiApiKey === 'string' && incomingOcr.geminiApiKey.trim()
            ? incomingOcr.geminiApiKey.trim()
            : current.ocr?.geminiApiKey;
        const nextOcrSpaceKey = incomingOcr?.clearOcrSpaceApiKey
          ? undefined
          : typeof incomingOcr?.ocrSpaceApiKey === 'string' && incomingOcr.ocrSpaceApiKey.trim()
            ? incomingOcr.ocrSpaceApiKey.trim()
            : current.ocr?.ocrSpaceApiKey;
        const nextGeminiModel =
          typeof incomingOcr?.geminiModel === 'string' && incomingOcr.geminiModel.trim()
            ? incomingOcr.geminiModel.trim()
            : current.ocr?.geminiModel;

        const updated = await this.deps.store.updateConfig({
          dispatch: {
            ...current,
            delayMinMs,
            delayMaxMs,
            dedupRetentionDays,
            maxJobsPerCycle,
            showMissingCompensation:
              body.showMissingCompensation !== undefined
                ? Boolean(body.showMissingCompensation)
                : current.showMissingCompensation,
            sendingPaused:
              body.sendingPaused !== undefined ? Boolean(body.sendingPaused) : current.sendingPaused,
            manualKeywords: Array.isArray(body.manualKeywords)
              ? [...new Set(body.manualKeywords.map((k) => String(k).trim()).filter(Boolean))]
              : current.manualKeywords,
            ocr: {
              geminiApiKey: nextGeminiKey,
              geminiModel: nextGeminiModel,
              ocrSpaceApiKey: nextOcrSpaceKey,
            },
            telegramLinkLabel:
              body.telegramLinkLabel !== undefined
                ? String(body.telegramLinkLabel)
                : current.telegramLinkLabel,
            template: body.template?.trim() ? body.template : current.template,
          },
        });
        if (body.sendingPaused === true) {
          this.deps.dispatcher.abortActiveDispatches();
        }
        this.notifyStateChanged();
        res.json({ ok: true, config: this.sanitizeConfigForClient(updated) });
      } catch (error) {
        res.status(400).json({ ok: false, error: (error as Error).message });
      }
    });

    this.app.post('/api/dispatch/pause', async (_req: Request, res: Response) => {
      await this.deps.dispatcher.pauseSending();
      this.notifyStateChanged();
      res.json({ ok: true, sendingPaused: true, config: this.deps.store.getConfig() });
    });

    this.app.post('/api/dispatch/resume', async (_req: Request, res: Response) => {
      await this.deps.dispatcher.resumeSending();
      this.notifyStateChanged();
      res.json({ ok: true, sendingPaused: false, config: this.deps.store.getConfig() });
    });

    // Digest (Daily, Weekly & Monthly summaries)
    this.app.post('/api/config/digest', async (req: Request, res: Response) => {
      try {
        const body = (req.body ?? {}) as Partial<AppConfig['digest']>;
        const current = this.deps.store.getConfig().digest;
        const clampHour = (v: unknown, fb: number) =>
          Math.max(0, Math.min(23, Number.isFinite(Number(v)) ? Number(v) : fb));
        const clampDay = (v: unknown, fb: number) =>
          Math.max(0, Math.min(6, Number.isFinite(Number(v)) ? Number(v) : fb));
        const clampMonthDay = (v: unknown, fb: number) =>
          Math.max(1, Math.min(28, Number.isFinite(Number(v)) ? Number(v) : fb));

        const updated = await this.deps.store.updateConfig({
          digest: {
            dailyEnabled: body.dailyEnabled ?? current.dailyEnabled,
            dailyHour: clampHour(body.dailyHour, current.dailyHour),
            weeklyEnabled: body.weeklyEnabled ?? current.weeklyEnabled,
            weeklyDay: clampDay(body.weeklyDay, current.weeklyDay),
            weeklyHour: clampHour(body.weeklyHour, current.weeklyHour),
            monthlyEnabled: body.monthlyEnabled ?? current.monthlyEnabled ?? true,
            monthlyDay: clampMonthDay(body.monthlyDay, current.monthlyDay ?? 1),
            monthlyHour: clampHour(body.monthlyHour, current.monthlyHour ?? 19),
            sendEvenIfZero: body.sendEvenIfZero ?? current.sendEvenIfZero,
            includeHighlights: body.includeHighlights ?? current.includeHighlights,
            maxHighlights: Math.max(
              1,
              Math.min(15, Number(body.maxHighlights ?? current.maxHighlights) || 8),
            ),
          },
        });
        this.notifyStateChanged();
        res.json({ ok: true, config: this.sanitizeConfigForClient(updated) });
      } catch (error) {
        res.status(400).json({ ok: false, error: (error as Error).message });
      }
    });

    this.app.get('/api/digest/preview', (req: Request, res: Response) => {
      const q = String(req.query.period ?? '').toLowerCase();
      const period: DigestPeriod =
        q === 'monthly' ? 'monthly' : q === 'weekly' ? 'weekly' : 'daily';
      const report = this.digest.buildDigestReport(period);
      res.json({ ok: true, report });
    });

    this.app.post('/api/digest/send', async (req: Request, res: Response) => {
      try {
        const body = (req.body ?? {}) as { period?: string; force?: boolean };
        const period: DigestPeriod =
          body.period === 'monthly' ? 'monthly' : body.period === 'weekly' ? 'weekly' : 'daily';
        const result = await this.digest.sendDigest(period, {
          force: body.force ?? true,
        });
        res.json({ ok: true, ...result });
      } catch (error) {
        res.status(400).json({ ok: false, error: (error as Error).message });
      }
    });

    // Telegram Bot config & targets
    this.app.post('/api/config/telegram', async (req: Request, res: Response) => {
      try {
        const body = (req.body ?? {}) as { botToken?: string; adminIds?: string[] | string };
        const current = this.deps.store.getConfig().telegram;
        const adminIds = Array.isArray(body.adminIds)
          ? body.adminIds.map((v) => String(v).trim()).filter(Boolean)
          : typeof body.adminIds === 'string'
            ? body.adminIds
                .split(',')
                .map((v) => v.trim())
                .filter(Boolean)
            : current.adminIds;

        const updated = await this.deps.store.updateConfig({
          telegram: {
            ...current,
            botToken: body.botToken !== undefined ? body.botToken.trim() : current.botToken,
            adminIds,
          },
        });

        await this.deps.telegram.start();
        this.notifyStateChanged();
        res.json({ ok: true, config: updated, telegram: this.deps.telegram.getStatus() });
      } catch (error) {
        res.status(400).json({ ok: false, error: (error as Error).message });
      }
    });

    this.app.post('/api/telegram/targets', async (req: Request, res: Response) => {
      try {
        const body = (req.body ?? {}) as Partial<TelegramTarget>;
        const chatId = body.chatId?.trim();
        if (!chatId) {
          res.status(400).json({ ok: false, error: 'Informe o Chat ID ou @canal.' });
          return;
        }
        const targets = await this.deps.store.upsertTelegramTarget({
          id: body.id?.trim() || chatId,
          chatId,
          name: body.name?.trim() || chatId,
          type: body.type === 'channel' ? 'channel' : 'group',
          enabled: body.enabled ?? true,
        });
        this.notifyStateChanged();
        res.json({ ok: true, targets });
      } catch (error) {
        res.status(400).json({ ok: false, error: (error as Error).message });
      }
    });

    this.app.patch('/api/telegram/targets/:id', async (req: Request, res: Response) => {
      try {
        const id = decodeURIComponent(String(req.params.id));
        const body = (req.body ?? {}) as { enabled?: boolean };
        const existing = this.deps.store
          .getConfig()
          .telegram.targets.find((t) => t.id === id || t.chatId === id);
        if (!existing) {
          res.status(404).json({ ok: false, error: 'Destino Telegram não encontrado.' });
          return;
        }
        const targets = await this.deps.store.upsertTelegramTarget({
          ...existing,
          enabled: Boolean(body.enabled),
        });
        this.notifyStateChanged();
        res.json({ ok: true, targets });
      } catch (error) {
        res.status(400).json({ ok: false, error: (error as Error).message });
      }
    });

    this.app.delete('/api/telegram/targets/:id', async (req: Request, res: Response) => {
      try {
        const targets = await this.deps.store.removeTelegramTarget(
          decodeURIComponent(String(req.params.id)),
        );
        this.notifyStateChanged();
        res.json({ ok: true, targets });
      } catch (error) {
        res.status(400).json({ ok: false, error: (error as Error).message });
      }
    });

    this.app.post('/api/telegram/test', async (req: Request, res: Response) => {
      try {
        const { chatId } = (req.body ?? {}) as { chatId?: string };
        if (!chatId) {
          res.status(400).json({ ok: false, error: 'chatId obrigatório.' });
          return;
        }
        await this.deps.telegram.sendTestMessage(chatId);
        res.json({ ok: true });
      } catch (error) {
        res.status(400).json({ ok: false, error: (error as Error).message });
      }
    });

    // WhatsApp routes
    this.app.post('/api/config/whatsapp', async (req: Request, res: Response) => {
      try {
        const body = (req.body ?? {}) as { adminPhones?: string[] | string };
        const current = this.deps.store.getConfig().whatsapp;
        const rawList = Array.isArray(body.adminPhones)
          ? body.adminPhones
          : typeof body.adminPhones === 'string'
            ? body.adminPhones.split(/[\n,;]+/)
            : current.adminPhones;

        const adminPhones = [
          ...new Set(rawList.map((v) => String(v).replace(/\D/g, '')).filter(Boolean)),
        ];
        const updated = await this.deps.store.updateConfig({
          whatsapp: {
            ...current,
            adminPhones,
          },
        });
        this.notifyStateChanged();
        res.json({ ok: true, config: updated, whatsapp: this.deps.whatsapp.getState() });
      } catch (error) {
        res.status(400).json({ ok: false, error: (error as Error).message });
      }
    });

    this.app.post('/api/whatsapp/connect', async (_req, res) => {
      await this.deps.whatsapp.connect();
      res.json({ ok: true, state: this.deps.whatsapp.getState() });
    });

    this.app.post('/api/whatsapp/disconnect', async (_req, res) => {
      await this.deps.whatsapp.disconnect();
      res.json({ ok: true, state: this.deps.whatsapp.getState() });
    });

    this.app.post('/api/whatsapp/logout', async (_req, res) => {
      await this.deps.whatsapp.logout();
      res.json({ ok: true, state: this.deps.whatsapp.getState() });
    });

    this.app.post('/api/whatsapp/sync-groups', async (_req, res) => {
      try {
        const targets = await this.deps.whatsapp.syncGroups();
        res.json({ ok: true, targets });
      } catch (error) {
        res.status(400).json({ ok: false, error: (error as Error).message });
      }
    });

    this.app.patch('/api/whatsapp/targets/:jid', async (req: Request, res: Response) => {
      try {
        const { enabled } = (req.body ?? {}) as { enabled?: boolean };
        const targets = await this.deps.store.setWhatsAppTargetEnabled(
          decodeURIComponent(String(req.params.jid)),
          Boolean(enabled),
        );
        this.notifyStateChanged();
        res.json({ ok: true, targets });
      } catch (error) {
        res.status(400).json({ ok: false, error: (error as Error).message });
      }
    });

    this.app.post('/api/whatsapp/test', async (req: Request, res: Response) => {
      try {
        const { jid } = (req.body ?? {}) as { jid?: string };
        if (!jid) {
          res.status(400).json({ ok: false, error: 'jid obrigatório.' });
          return;
        }
        await this.deps.whatsapp.sendTestMessage(jid);
        res.json({ ok: true });
      } catch (error) {
        res.status(400).json({ ok: false, error: (error as Error).message });
      }
    });

    // Monitor routes (Telegram Userbot + WhatsApp source groups)
    this.app.post('/api/monitor/settings', async (req: Request, res: Response) => {
      try {
        const body = (req.body ?? {}) as {
          enabled?: boolean;
          filterByCoursesAndCities?: boolean;
          stripSourceMentions?: boolean;
          appendFooter?: string;
          ignoreKeywords?: string[] | string;
        };
        const current = this.deps.store.getConfig().monitor;
        const ignoreKeywords = Array.isArray(body.ignoreKeywords)
          ? body.ignoreKeywords.map((k) => String(k).trim()).filter(Boolean)
          : typeof body.ignoreKeywords === 'string'
            ? body.ignoreKeywords
                .split(',')
                .map((k) => k.trim())
                .filter(Boolean)
            : current.ignoreKeywords;

        const updated = await this.deps.store.updateConfig({
          monitor: {
            ...current,
            enabled: body.enabled ?? current.enabled,
            filterByCoursesAndCities:
              body.filterByCoursesAndCities ?? current.filterByCoursesAndCities,
            stripSourceMentions: body.stripSourceMentions ?? current.stripSourceMentions,
            appendFooter:
              body.appendFooter !== undefined ? body.appendFooter : current.appendFooter,
            ignoreKeywords,
          },
        });
        this.notifyStateChanged();
        res.json({ ok: true, config: updated });
      } catch (error) {
        res.status(400).json({ ok: false, error: (error as Error).message });
      }
    });

    this.app.post('/api/monitor/userbot/login', async (req: Request, res: Response) => {
      try {
        const body = (req.body ?? {}) as { apiId?: string; apiHash?: string; phoneNumber?: string };
        await this.deps.telegramUserbot.startLogin({
          apiId: String(body.apiId ?? ''),
          apiHash: String(body.apiHash ?? ''),
          phoneNumber: String(body.phoneNumber ?? ''),
        });
        res.json({ ok: true, userbot: this.deps.telegramUserbot.getStatus() });
      } catch (error) {
        res.status(400).json({ ok: false, error: (error as Error).message });
      }
    });

    this.app.post('/api/monitor/userbot/code', (req: Request, res: Response) => {
      try {
        const { code } = (req.body ?? {}) as { code?: string };
        this.deps.telegramUserbot.submitCode(String(code ?? ''));
        res.json({ ok: true });
      } catch (error) {
        res.status(400).json({ ok: false, error: (error as Error).message });
      }
    });

    this.app.post('/api/monitor/userbot/password', (req: Request, res: Response) => {
      try {
        const { password } = (req.body ?? {}) as { password?: string };
        this.deps.telegramUserbot.submitPassword(String(password ?? ''));
        res.json({ ok: true });
      } catch (error) {
        res.status(400).json({ ok: false, error: (error as Error).message });
      }
    });

    this.app.post('/api/monitor/userbot/disconnect', async (_req, res) => {
      await this.deps.telegramUserbot.disconnect();
      res.json({ ok: true, userbot: this.deps.telegramUserbot.getStatus() });
    });

    this.app.post('/api/monitor/userbot/logout', async (_req, res) => {
      await this.deps.telegramUserbot.logout();
      res.json({ ok: true, userbot: this.deps.telegramUserbot.getStatus() });
    });

    this.app.post('/api/monitor/telegram/sync', async (_req, res) => {
      try {
        const sources = await this.deps.telegramUserbot.syncDialogs();
        res.json({ ok: true, sources });
      } catch (error) {
        res.status(400).json({ ok: false, error: (error as Error).message });
      }
    });

    this.app.post('/api/monitor/telegram/sources', async (req: Request, res: Response) => {
      try {
        const body = (req.body ?? {}) as Partial<MonitoredTelegramSource>;
        const identifier = body.identifier?.trim();
        if (!identifier) {
          res.status(400).json({ ok: false, error: 'Informe o @canal ou ID do chat.' });
          return;
        }
        const sources = await this.deps.store.upsertMonitoredTelegramSource({
          id: body.id?.trim() || identifier,
          identifier,
          name: body.name?.trim() || identifier,
          enabled: body.enabled ?? true,
        });
        this.notifyStateChanged();
        res.json({ ok: true, sources });
      } catch (error) {
        res.status(400).json({ ok: false, error: (error as Error).message });
      }
    });

    this.app.delete('/api/monitor/telegram/sources/:id', async (req: Request, res: Response) => {
      try {
        const sources = await this.deps.store.removeMonitoredTelegramSource(
          decodeURIComponent(String(req.params.id)),
        );
        this.notifyStateChanged();
        res.json({ ok: true, sources });
      } catch (error) {
        res.status(400).json({ ok: false, error: (error as Error).message });
      }
    });

    this.app.patch('/api/monitor/whatsapp/sources/:jid', async (req: Request, res: Response) => {
      try {
        const { enabled } = (req.body ?? {}) as { enabled?: boolean };
        const sources = await this.deps.store.setMonitoredWhatsAppSourceEnabled(
          decodeURIComponent(String(req.params.jid)),
          Boolean(enabled),
        );
        this.notifyStateChanged();
        res.json({ ok: true, sources });
      } catch (error) {
        res.status(400).json({ ok: false, error: (error as Error).message });
      }
    });

    // Remote panel tunnel & password endpoints
    this.app.post('/api/config/web', async (req: Request, res: Response) => {
      try {
        const body = (req.body ?? {}) as {
          tunnelAutoStart?: boolean;
          publicUrl?: string;
          panelPassword?: string;
          clearPassword?: boolean;
          cloudflaredToken?: string;
        };
        const current = this.deps.store.getConfig().web ?? { tunnelAutoStart: false };
        const nextPassword = body.clearPassword
          ? undefined
          : typeof body.panelPassword === 'string' && body.panelPassword.trim()
            ? body.panelPassword.trim()
            : current.panelPassword;

        const nextToken =
          typeof body.cloudflaredToken === 'string' && body.cloudflaredToken.trim()
            ? body.cloudflaredToken.trim()
            : body.cloudflaredToken === ''
              ? undefined
              : current.cloudflaredToken;

        await this.deps.store.updateConfig({
          web: {
            tunnelAutoStart: body.tunnelAutoStart ?? current.tunnelAutoStart,
            publicUrl:
              body.publicUrl !== undefined ? body.publicUrl.trim() || undefined : current.publicUrl,
            panelPassword: nextPassword,
            cloudflaredToken: nextToken,
          },
        });
        if (nextPassword) {
          this.deps.tunnel?.clearAutoPassword();
        }
        this.notifyStateChanged();
        res.json({
          ok: true,
          tunnel: this.deps.tunnel?.getStatus(),
          hasPanelPassword: Boolean(this.getEffectivePanelPassword()),
        });
      } catch (error) {
        res.status(400).json({ ok: false, error: (error as Error).message });
      }
    });

    this.app.post('/api/tunnel/start', async (_req: Request, res: Response) => {
      if (!this.deps.tunnel) {
        res.status(400).json({ ok: false, error: 'Serviço de túnel não inicializado.' });
        return;
      }
      const tunnel = await this.deps.tunnel.start();
      this.notifyStateChanged();
      res.json({ ok: tunnel.status !== 'error', tunnel, error: tunnel.lastError });
    });

    this.app.post('/api/tunnel/stop', async (_req: Request, res: Response) => {
      if (!this.deps.tunnel) {
        res.json({ ok: true, tunnel: { status: 'stopped', mode: 'none', usingAutoPassword: false } });
        return;
      }
      const tunnel = await this.deps.tunnel.stop();
      this.notifyStateChanged();
      res.json({ ok: true, tunnel });
    });
  }
}
