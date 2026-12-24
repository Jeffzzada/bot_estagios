import type { ConfigStore } from '../config/store.js';
import type {
  JobSourceId,
  MatchedJob,
  ScanSummary,
  ScrapedJob,
  SearchSettings,
  SourceScanStat,
} from '../config/types.js';
import { scanCiee } from '../sources/ciee.js';
import { scanEmailAlerts } from '../sources/email-alerts.js';
import { scanEmpregare } from '../sources/empregare.js';
import { scanGupy } from '../sources/gupy.js';
import { scanIel } from '../sources/iel.js';
import { scanLinkedIn } from '../sources/linkedin.js';
import { scanNube } from '../sources/nube.js';
import { scanSuperEstagios } from '../sources/superestagios.js';
import { SendingPausedError, type JobDispatcher } from './dispatcher.js';
import { matchJob } from './matcher.js';
import { emitRuntimeLog } from './runtime-monitor.js';

export interface ScanOptions {
  dryRun?: boolean;
  baselineOnly?: boolean;
  sourceFilter?: JobSourceId[];
  ignoreActiveHours?: boolean;
  searchOverride?: SearchSettings;
}

export interface ScanResult {
  summary: ScanSummary;
  matchedJobs: MatchedJob[];
  newJobs: MatchedJob[];
  dispatchedCount: number;
}

export interface ScannerStatus {
  isScanning: boolean;
  schedulerEnabled: boolean;
  intervalMinutes: number;
  nextRunAt?: string;
  lastScan?: ScanSummary;
}

export interface SourceRunners {
  gupy: (search: SearchSettings) => Promise<ScrapedJob[]>;
  ciee: (search: SearchSettings) => Promise<ScrapedJob[]>;
  nube: (search: SearchSettings, isSeen: (id: string) => boolean) => Promise<ScrapedJob[]>;
  linkedin: (
    search: SearchSettings,
    isSeen: (id: string) => boolean,
  ) => Promise<{ jobs: ScrapedJob[]; warning?: string }>;
  superestagios: (search: SearchSettings, isSeen: (id: string) => boolean) => Promise<ScrapedJob[]>;
  iel: (search: SearchSettings) => Promise<ScrapedJob[]>;
  empregare: (search: SearchSettings, isSeen: (id: string) => boolean) => Promise<ScrapedJob[]>;
  email: (search: SearchSettings) => Promise<ScrapedJob[]>;
}

const DEFAULT_RUNNERS: SourceRunners = {
  gupy: scanGupy,
  ciee: scanCiee,
  nube: scanNube,
  linkedin: scanLinkedIn,
  superestagios: scanSuperEstagios,
  iel: scanIel,
  empregare: scanEmpregare,
  email: scanEmailAlerts,
};

export function getSalvadorHour(date = new Date()): number {
  const formatted = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Bahia',
    hour: 'numeric',
    hour12: false,
  }).format(date);
  const hour = Number.parseInt(formatted, 10);
  return Number.isFinite(hour) ? hour % 24 : date.getHours();
}

export function isWithinActiveHours(search: SearchSettings, date = new Date()): boolean {
  if (!search.activeHoursEnabled) return true;
  const hour = getSalvadorHour(date);
  const start = Math.max(0, Math.min(23, search.activeStartHour));
  const end = Math.max(0, Math.min(23, search.activeEndHour));
  if (start <= end) {
    return hour >= start && hour <= end;
  }
  return hour >= start || hour <= end;
}

export class JobScannerService {
  private scanning = false;
  private timer: NodeJS.Timeout | null = null;
  private nextRunAt?: string;
  private readonly runners: SourceRunners;

  constructor(
    private readonly store: ConfigStore,
    private readonly dispatcher: JobDispatcher,
    private readonly onStateChange?: () => void,
    runners?: Partial<SourceRunners>,
  ) {
    this.runners = { ...DEFAULT_RUNNERS, ...runners };
  }

  getConfig() {
    return this.store.getConfig();
  }

  getStatus(): ScannerStatus {
    const cfg = this.store.getConfig();
    return {
      isScanning: this.scanning,
      schedulerEnabled: cfg.search.schedulerEnabled,
      intervalMinutes: cfg.search.intervalMinutes,
      nextRunAt: this.nextRunAt,
      lastScan: this.store.getLastScan(),
    };
  }

  startScheduler(): void {
    this.scheduleNext();
  }

  stopScheduler(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.nextRunAt = undefined;
    this.onStateChange?.();
  }

  reschedule(): void {
    this.scheduleNext();
  }

  private scheduleNext(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }

    const cfg = this.store.getConfig();
    if (!cfg.search.schedulerEnabled) {
      this.nextRunAt = undefined;
      this.onStateChange?.();
      return;
    }

    const baseMs = Math.max(5, cfg.search.intervalMinutes) * 60_000;
    const jitterMs = Math.floor(Math.random() * 45_000);
    const waitMs = baseMs + jitterMs;

    this.nextRunAt = new Date(Date.now() + waitMs).toISOString();
    this.timer = setTimeout(() => {
      void this.runScheduledTick();
    }, waitMs);
    this.timer.unref();
    this.onStateChange?.();
  }

  private async runScheduledTick(): Promise<void> {
    const cfg = this.store.getConfig();
    if (!cfg.search.schedulerEnabled) {
      this.nextRunAt = undefined;
      return;
    }

    if (!isWithinActiveHours(cfg.search)) {
      emitRuntimeLog(
        'info',
        `🌙 [Agendador] Fora da janela ativa (${cfg.search.activeStartHour}h–${cfg.search.activeEndHour}h Salvador). Próxima checagem em ${cfg.search.intervalMinutes} min.`,
      );
      this.scheduleNext();
      return;
    }

    try {
      await this.runScan({ ignoreActiveHours: true });
    } catch (error) {
      emitRuntimeLog('error', `❌ [Agendador] Erro na varredura: ${(error as Error).message}`);
    } finally {
      this.scheduleNext();
    }
  }

  async runScan(options: ScanOptions = {}): Promise<ScanResult> {
    if (this.scanning) {
      throw new Error('Já existe uma varredura de vagas em andamento.');
    }

    const config = this.store.getConfig();
    const effectiveSearch = options.searchOverride ?? config.search;
    if (!options.ignoreActiveHours && !options.dryRun && !options.baselineOnly && !isWithinActiveHours(effectiveSearch)) {
      emitRuntimeLog('info', '🌙 [Varredura] Pulada: fora do horário ativo configurado.');
    }

    this.scanning = true;
    this.onStateChange?.();

    const startedAt = new Date().toISOString();
    const sourceFilter = options.sourceFilter?.length ? new Set(options.sourceFilter) : null;
    const stats: SourceScanStat[] = [];
    const allMatched: MatchedJob[] = [];
    const newJobs: MatchedJob[] = [];
    const seenInRun = new Set<string>();

    const sourcesMeta: Array<{
      id: Exclude<JobSourceId, 'monitor'>;
      label: string;
      enabled: boolean;
      run: () => Promise<{ jobs: ScrapedJob[]; warning?: string }>;
    }> = [
      {
        id: 'gupy',
        label: 'Gupy',
        enabled: effectiveSearch.sources.gupy.enabled,
        run: async () => ({ jobs: await this.runners.gupy(effectiveSearch) }),
      },
      {
        id: 'ciee',
        label: 'CIEE',
        enabled: effectiveSearch.sources.ciee.enabled,
        run: async () => ({ jobs: await this.runners.ciee(effectiveSearch) }),
      },
      {
        id: 'nube',
        label: 'Nube',
        enabled: effectiveSearch.sources.nube.enabled,
        run: async () => ({
          jobs: await this.runners.nube(effectiveSearch, (extId) =>
            this.store.isJobSeen(`nube:${extId}`, config.dispatch.dedupRetentionDays),
          ),
        }),
      },
      {
        id: 'linkedin',
        label: 'LinkedIn',
        enabled: effectiveSearch.sources.linkedin.enabled,
        run: async () =>
          this.runners.linkedin(effectiveSearch, (extId) =>
            this.store.isJobSeen(`linkedin:${extId}`, config.dispatch.dedupRetentionDays),
          ),
      },
      {
        id: 'superestagios',
        label: 'Super Estágios',
        enabled: effectiveSearch.sources.superestagios.enabled,
        run: async () => ({
          jobs: await this.runners.superestagios(effectiveSearch, (extId) =>
            this.store.isJobSeen(`superestagios:${extId}`, config.dispatch.dedupRetentionDays),
          ),
        }),
      },
      {
        id: 'iel',
        label: 'IEL Bahia',
        enabled: effectiveSearch.sources.iel.enabled,
        run: async () => ({ jobs: await this.runners.iel(effectiveSearch) }),
      },
      {
        id: 'empregare',
        label: 'Empregare',
        enabled: effectiveSearch.sources.empregare?.enabled ?? true,
        run: async () => ({
          jobs: await this.runners.empregare(effectiveSearch, (extId) =>
            this.store.isJobSeen(`empregare:${extId}`, config.dispatch.dedupRetentionDays),
          ),
        }),
      },
      {
        id: 'email',
        label: 'Alertas E-mail',
        enabled: effectiveSearch.sources.email.enabled,
        run: async () => ({ jobs: await this.runners.email(effectiveSearch) }),
      },
    ];

    try {
      emitRuntimeLog(
        'info',
        `🔎 [Varredura] Iniciando busca (${options.dryRun ? 'prévia' : options.baselineOnly ? 'baseline' : 'automática'})...`,
      );

      for (const src of sourcesMeta) {
        if (sourceFilter && !sourceFilter.has(src.id)) continue;
        if (!src.enabled && !sourceFilter) {
          stats.push({
            source: src.id,
            sourceLabel: src.label,
            enabled: false,
            fetchedCount: 0,
            matchedCount: 0,
            newCount: 0,
            dispatchedCount: 0,
            durationMs: 0,
          });
          continue;
        }

        const t0 = Date.now();
        let fetchedCount = 0;
        let matchedCount = 0;
        let newCount = 0;
        let warningOrErr: string | undefined;

        try {
          const res = await src.run();
          fetchedCount = res.jobs.length;
          warningOrErr = res.warning;
          if (res.warning) {
            emitRuntimeLog('warn', `⚠️ [${src.label}] ${res.warning}`);
          }

          for (const raw of res.jobs) {
            const matched = matchJob(raw, effectiveSearch, config.dispatch);
            if (!matched) continue;
            if (seenInRun.has(matched.jobKey)) continue;
            seenInRun.add(matched.jobKey);

            matchedCount += 1;
            allMatched.push(matched);

            if (!this.store.isJobSeen(matched.jobKey, config.dispatch.dedupRetentionDays)) {
              newCount += 1;
              newJobs.push(matched);
            }
          }
        } catch (error) {
          warningOrErr = (error as Error).message;
          emitRuntimeLog('warn', `⚠️ [${src.label}] Falha na coleta: ${warningOrErr}`);
        }

        stats.push({
          source: src.id,
          sourceLabel: src.label,
          enabled: true,
          fetchedCount,
          matchedCount,
          newCount,
          dispatchedCount: 0,
          error: warningOrErr,
          durationMs: Date.now() - t0,
        });
      }

      let dispatchedCount = 0;

      if (options.baselineOnly) {
        await this.store.markJobsSeen(newJobs.map((j) => j.jobKey));
        emitRuntimeLog(
          'info',
          `📌 [Baseline] ${newJobs.length} vagas existentes marcadas como vistas sem disparo.`,
        );
      } else if (!options.dryRun) {
        const hasTargets =
          config.telegram.targets.some((t) => t.enabled) ||
          config.whatsapp.targets.some((t) => t.enabled);

        if (this.dispatcher.isSendingPaused()) {
          emitRuntimeLog(
            'info',
            '⏸️ [Varredura] Envios de mensagens estão pausados — vagas coletadas sem disparo.',
          );
        } else if (!hasTargets) {
          emitRuntimeLog(
            'warn',
            '⚠️ [Varredura] Vagas encontradas, mas nenhum grupo/canal ativo foi configurado para envio.',
          );
        } else {
          const cap = Math.max(1, config.dispatch.maxJobsPerCycle || 15);
          const toDispatch = newJobs.slice(0, cap);
          const dispatchStartEpoch = this.dispatcher.getDispatchEpoch();

          for (let i = 0; i < toDispatch.length; i += 1) {
            if (
              this.dispatcher.isSendingPaused() ||
              this.dispatcher.getDispatchEpoch() !== dispatchStartEpoch
            ) {
              emitRuntimeLog(
                'warn',
                `🛑 [Varredura] Envio interrompido durante o ciclo (${dispatchedCount}/${toDispatch.length} enviadas).`,
              );
              break;
            }
            const job = toDispatch[i];
            try {
              const historyItem = await this.dispatcher.dispatch({ job });
              if (historyItem.deliveries.some((d) => d.ok)) {
                dispatchedCount += 1;
                const stat = stats.find((s) => s.source === job.source);
                if (stat) stat.dispatchedCount += 1;
              }
            } catch (error) {
              if (error instanceof SendingPausedError) {
                emitRuntimeLog(
                  'warn',
                  `🛑 [Varredura] Envio interrompido por pausa (${dispatchedCount}/${toDispatch.length} enviadas).`,
                );
                break;
              }
              emitRuntimeLog(
                'warn',
                `⚠️ [Disparo] Falha ao enviar "${job.title}": ${(error as Error).message}`,
              );
            }

            if (i < toDispatch.length - 1) {
              const keepGoing = await this.dispatcher.waitUnlessAborted(
                1200,
                2600,
                dispatchStartEpoch,
              );
              if (!keepGoing) {
                emitRuntimeLog(
                  'warn',
                  `🛑 [Varredura] Envio interrompido durante pausa entre vagas (${dispatchedCount}/${toDispatch.length} enviadas).`,
                );
                break;
              }
            }
          }

          if (newJobs.length > cap) {
            emitRuntimeLog(
              'info',
              `ℹ️ [Varredura] Limite por ciclo (${cap}) atingido; ${newJobs.length - cap} vaga(s) restante(s) irão no próximo ciclo.`,
            );
          }
        }
      }

      const summary: ScanSummary = {
        startedAt,
        finishedAt: new Date().toISOString(),
        dryRun: Boolean(options.dryRun),
        baselineOnly: Boolean(options.baselineOnly),
        totalFetched: stats.reduce((acc, s) => acc + s.fetchedCount, 0),
        totalMatched: allMatched.length,
        totalNew: newJobs.length,
        totalDispatched: dispatchedCount,
        sources: stats,
      };

      if (!options.dryRun) {
        await this.store.setLastScan(summary);
      }

      emitRuntimeLog(
        'info',
        `✅ [Varredura] Concluída: ${summary.totalFetched} coletadas • ${summary.totalMatched} compatíveis • ${summary.totalNew} novas • ${summary.totalDispatched} enviadas.`,
      );

      return {
        summary,
        matchedJobs: allMatched,
        newJobs,
        dispatchedCount,
      };
    } finally {
      this.scanning = false;
      this.onStateChange?.();
    }
  }
}
