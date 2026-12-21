import { randomUUID } from 'node:crypto';
import type { ConfigStore } from '../config/store.js';
import type { DeliveryRecord, JobHistoryItem, MatchedJob } from '../config/types.js';
import { sleep } from '../sources/http.js';
import { emitRuntimeLog } from './runtime-monitor.js';

export interface TelegramJobSender {
  sendJob(chatId: string, job: Pick<MatchedJob, 'whatsappText' | 'telegramHtml'>): Promise<void>;
}

export interface WhatsAppJobSender {
  sendJob(jid: string, job: Pick<MatchedJob, 'whatsappText'>): Promise<void>;
  isConnected(): boolean;
}

export class DuplicateJobError extends Error {
  constructor(public readonly jobKey: string, public readonly title: string) {
    super(`Vaga já enviada anteriormente (${jobKey}): "${title}"`);
    this.name = 'DuplicateJobError';
  }
}

export class SendingPausedError extends Error {
  constructor(message = 'Envio de mensagens pausado. Use !retomar (ou o Painel Web) para voltar a enviar.') {
    super(message);
    this.name = 'SendingPausedError';
  }
}

export interface DirectWhatsAppTarget {
  jid: string;
  name: string;
}

export interface DispatchJobRequest {
  job: MatchedJob;
  force?: boolean;
  ignorePause?: boolean;
  sendToTelegram?: boolean;
  sendToWhatsApp?: boolean;
  telegramTargetIds?: string[];
  whatsappTargetJids?: string[];
  directWhatsAppTargets?: DirectWhatsAppTarget[];
}

export class JobDispatcher {
  private dispatchEpoch = 0;
  private readonly sleepWaiters = new Set<() => void>();

  constructor(
    private readonly store: ConfigStore,
    private readonly telegram: TelegramJobSender,
    private readonly whatsapp: WhatsAppJobSender,
  ) {}

  isSendingPaused(): boolean {
    return Boolean(this.store.getConfig().dispatch.sendingPaused);
  }

  getDispatchEpoch(): number {
    return this.dispatchEpoch;
  }

  abortActiveDispatches(): number {
    this.dispatchEpoch += 1;
    for (const wake of this.sleepWaiters) {
      wake();
    }
    this.sleepWaiters.clear();
    return this.dispatchEpoch;
  }

  async pauseSending(): Promise<void> {
    this.abortActiveDispatches();
    const current = this.store.getConfig().dispatch;
    if (!current.sendingPaused) {
      await this.store.updateConfig({
        dispatch: { ...current, sendingPaused: true },
      });
    }
    emitRuntimeLog(
      'warn',
      '🛑 [Envios] Envios de mensagens parados — disparos automáticos e lotes em andamento interrompidos.',
    );
  }

  async resumeSending(): Promise<void> {
    const current = this.store.getConfig().dispatch;
    if (current.sendingPaused) {
      await this.store.updateConfig({
        dispatch: { ...current, sendingPaused: false },
      });
    }
    emitRuntimeLog('info', '▶️ [Envios] Envios de mensagens retomados.');
  }

  async waitUnlessAborted(minMs: number, maxMs = minMs, startEpoch = this.dispatchEpoch): Promise<boolean> {
    if (this.isSendingPaused() || this.dispatchEpoch !== startEpoch) {
      return false;
    }
    const lo = Math.max(0, minMs);
    const hi = Math.max(lo, maxMs);
    const duration = hi === lo ? lo : Math.floor(lo + Math.random() * (hi - lo));
    if (duration <= 0) return true;

    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.sleepWaiters.delete(finish);
        resolve();
      };
      const timer = setTimeout(finish, duration);
      timer.unref?.();
      this.sleepWaiters.add(finish);
    });

    return !this.isSendingPaused() && this.dispatchEpoch === startEpoch;
  }

  private assertCanSend(startEpoch: number, ignorePause?: boolean): void {
    if (!ignorePause && (this.isSendingPaused() || this.dispatchEpoch !== startEpoch)) {
      throw new SendingPausedError();
    }
  }

  async dispatch(request: DispatchJobRequest): Promise<JobHistoryItem> {
    const config = this.store.getConfig();
    const { job } = request;
    const startEpoch = this.dispatchEpoch;

    this.assertCanSend(startEpoch, request.ignorePause);

    if (!request.force && this.store.isJobSeen(job.jobKey, config.dispatch.dedupRetentionDays)) {
      throw new DuplicateJobError(job.jobKey, job.title);
    }

    const deliveries: DeliveryRecord[] = [];

    if (request.sendToTelegram !== false) {
      const targets = config.telegram.targets.filter((target) => {
        if (request.telegramTargetIds?.length) {
          return (
            request.telegramTargetIds.includes(target.id) ||
            request.telegramTargetIds.includes(target.chatId)
          );
        }
        return target.enabled;
      });

      for (const target of targets) {
        if (!request.ignorePause && (this.isSendingPaused() || this.dispatchEpoch !== startEpoch)) {
          break;
        }
        try {
          await this.telegram.sendJob(target.chatId, job);
          deliveries.push({
            channel: 'telegram',
            targetId: target.chatId,
            targetName: target.name,
            ok: true,
          });
        } catch (error) {
          const errMsg = (error as Error).message;
          emitRuntimeLog('warn', `⚠️ [Telegram] Falha ao enviar para "${target.name}": ${errMsg}`);
          deliveries.push({
            channel: 'telegram',
            targetId: target.chatId,
            targetName: target.name,
            ok: false,
            error: errMsg,
          });
        }
      }
    }

    if (request.sendToWhatsApp !== false) {
      const targets: DirectWhatsAppTarget[] = request.directWhatsAppTargets?.length
        ? request.directWhatsAppTargets
        : config.whatsapp.targets
            .filter((target) => {
              if (request.whatsappTargetJids?.length) {
                return (
                  request.whatsappTargetJids.includes(target.jid) ||
                  request.whatsappTargetJids.includes(target.id)
                );
              }
              return target.enabled;
            })
            .map((t) => ({ jid: t.jid, name: t.name }));

      for (let i = 0; i < targets.length; i += 1) {
        if (!request.ignorePause && (this.isSendingPaused() || this.dispatchEpoch !== startEpoch)) {
          break;
        }
        const target = targets[i];
        try {
          if (!this.whatsapp.isConnected()) {
            throw new Error('WhatsApp não está conectado.');
          }
          await this.whatsapp.sendJob(target.jid, job);
          deliveries.push({
            channel: 'whatsapp',
            targetId: target.jid,
            targetName: target.name,
            ok: true,
          });
        } catch (error) {
          const errMsg = (error as Error).message;
          emitRuntimeLog('warn', `⚠️ [WhatsApp] Falha ao enviar para "${target.name}": ${errMsg}`);
          deliveries.push({
            channel: 'whatsapp',
            targetId: target.jid,
            targetName: target.name,
            ok: false,
            error: errMsg,
          });
        }

        if (i < targets.length - 1) {
          const keepGoing = await this.waitUnlessAborted(
            config.dispatch.delayMinMs,
            config.dispatch.delayMaxMs,
            startEpoch,
          );
          if (!keepGoing && !request.ignorePause) break;
        }
      }
    }

    if (
      deliveries.length === 0 &&
      !request.ignorePause &&
      (this.isSendingPaused() || this.dispatchEpoch !== startEpoch)
    ) {
      throw new SendingPausedError();
    }

    const historyItem: JobHistoryItem = {
      id: randomUUID(),
      jobKey: job.jobKey,
      createdAt: new Date().toISOString(),
      source: job.source,
      sourceLabel: job.sourceLabel,
      title: job.title,
      company: job.company,
      locationLabel: job.locationLabel,
      modality: job.modality,
      stipend: job.stipend,
      matchedCourses: job.matchedCourses,
      url: job.url,
      whatsappText: job.whatsappText,
      telegramHtml: job.telegramHtml,
      deliveries,
    };

    await this.store.addHistoryItem(historyItem);
    const okCount = deliveries.filter((d) => d.ok).length;
    emitRuntimeLog(
      okCount === deliveries.length ? 'info' : 'warn',
      `🎓 [Vaga Enviada] [${job.sourceLabel}] "${job.title.slice(0, 50)}" (${job.matchedCourses.join(', ')}) → ${okCount}/${deliveries.length} destinos`,
    );

    if (deliveries.length > 0) {
      await sleep(250);
    }

    return historyItem;
  }
}
