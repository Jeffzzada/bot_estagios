import { createHash } from 'node:crypto';
import type { ConfigStore } from '../config/store.js';
import type { ScrapedJob } from '../config/types.js';
import type { JobDispatcher } from './dispatcher.js';
import { extractJobMetadataFromText } from './compensation.js';
import { decorateMatchedJob } from './formatter.js';
import { buildJobKey, matchJob } from './matcher.js';
import { emitRuntimeLog } from './runtime-monitor.js';
import { normalizeText } from './text-utils.js';

export interface IncomingMonitoredJobMessage {
  platform: 'telegram' | 'whatsapp';
  sourceId: string;
  sourceName: string;
  messageKey: string;
  rawText: string;
  hiddenUrls?: string[];
}

export interface MonitorStats {
  processed: number;
  reposted: number;
  ignored: number;
  lastError?: string;
}

const URL_REGEX = /https?:\/\/[^\s"'<>)]+/gi;

export function normalizeTelegramChatId(raw: string | number): string {
  const s = String(raw).trim().toLowerCase();
  if (s.startsWith('-100')) return s.slice(4);
  if (s.startsWith('-')) return s.slice(1);
  return s;
}

function stripMentionsAndInvites(text: string): string {
  return text
    .replace(/@[a-zA-Z0-9_]{3,}/g, '')
    .replace(/https?:\/\/(?:t\.me|telegram\.me|chat\.whatsapp\.com)\/\S+/gi, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export class MonitorService {
  private queue: Promise<void> = Promise.resolve();
  private readonly recentMessageKeys = new Set<string>();
  private readonly stats: MonitorStats = {
    processed: 0,
    reposted: 0,
    ignored: 0,
  };

  constructor(
    private readonly store: ConfigStore,
    private readonly dispatcher: JobDispatcher,
    private readonly onStateChange?: () => void,
  ) {}

  getStats(): MonitorStats {
    return { ...this.stats };
  }

  enqueue(msg: IncomingMonitoredJobMessage): Promise<void> {
    if (this.recentMessageKeys.has(msg.messageKey)) {
      return Promise.resolve();
    }
    this.recentMessageKeys.add(msg.messageKey);
    if (this.recentMessageKeys.size > 500) {
      const oldest = this.recentMessageKeys.values().next().value;
      if (oldest) this.recentMessageKeys.delete(oldest);
    }

    this.queue = this.queue
      .then(() => this.processMessage(msg))
      .catch((error: unknown) => {
        this.stats.lastError = (error as Error).message;
        emitRuntimeLog('warn', `⚠️ [Monitor] Erro ao processar post: ${this.stats.lastError}`);
      })
      .finally(() => {
        this.onStateChange?.();
      });

    return this.queue;
  }

  private async processMessage(msg: IncomingMonitoredJobMessage): Promise<void> {
    const config = this.store.getConfig();
    if (!config.monitor.enabled || config.dispatch.sendingPaused) return;

    this.stats.processed += 1;

    let text = msg.rawText.trim();
    if (config.monitor.stripSourceMentions) {
      text = stripMentionsAndInvites(text);
    }

    const normText = normalizeText(text);
    if (
      config.monitor.ignoreKeywords.some((kw) => {
        const k = normalizeText(kw);
        return k && normText.includes(k);
      })
    ) {
      this.stats.ignored += 1;
      return;
    }

    const inlineUrls = text.match(URL_REGEX) ?? [];
    const primaryUrl = [...(msg.hiddenUrls ?? []), ...inlineUrls].find(
      (u) => !/t\.me\/|chat\.whatsapp\.com\//i.test(u),
    );

    const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const title = lines[0]?.slice(0, 120) || `Vaga via ${msg.sourceName}`;
    const hashId = createHash('sha1')
      .update(primaryUrl || normText)
      .digest('hex')
      .slice(0, 16);

    const meta = extractJobMetadataFromText(text);
    const scraped: ScrapedJob = {
      source: 'monitor',
      sourceLabel: `${msg.platform === 'telegram' ? 'Telegram' : 'WhatsApp'} (${msg.sourceName})`,
      externalId: hashId,
      title,
      company: '',
      city: '',
      state: '',
      locationLabel: msg.sourceName || 'Canal Monitorado',
      modality: /\b(remoto|home office)\b/i.test(text)
        ? 'remoto'
        : /\b(hibrido|híbrido)\b/i.test(text)
          ? 'hibrido'
          : 'nao_informado',
      stipend: meta.stipend,
      benefits: meta.benefits,
      schedule: meta.schedule,
      description: text,
      url: primaryUrl || 'https://t.me',
    };

    let matched = config.monitor.filterByCoursesAndCities
      ? matchJob(scraped, config.search, config.dispatch)
      : decorateMatchedJob(
          scraped,
          {
            jobKey: buildJobKey(scraped),
            matchedCourses: ['Canal Monitorado'],
            matchReason: `Fonte: ${msg.sourceName}`,
          },
          config.dispatch.template,
          config.dispatch.telegramLinkLabel,
        );

    if (!matched) {
      this.stats.ignored += 1;
      return;
    }

    if (this.store.isJobSeen(matched.jobKey, config.dispatch.dedupRetentionDays)) {
      this.stats.ignored += 1;
      return;
    }

    if (config.monitor.appendFooter.trim()) {
      const footer = config.monitor.appendFooter.trim();
      matched = {
        ...matched,
        whatsappText: `${matched.whatsappText}\n\n${footer}`,
        telegramHtml: `${matched.telegramHtml}\n\n${footer}`,
      };
    }

    await this.dispatcher.dispatch({ job: matched });
    this.stats.reposted += 1;
  }
}
