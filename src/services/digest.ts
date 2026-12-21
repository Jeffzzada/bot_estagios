import { RMS_CITIES } from '../config/presets.js';
import type { ConfigStore } from '../config/store.js';
import type { DeliveryRecord, DigestState, JobHistoryItem } from '../config/types.js';
import { politeDelay } from '../sources/http.js';
import type { TelegramJobSender, WhatsAppJobSender } from './dispatcher.js';
import { escapeTelegramHtml } from './formatter.js';
import { emitRuntimeLog } from './runtime-monitor.js';
import { hasWholePhrase, normalizeText, truncateText } from './text-utils.js';

export type DigestPeriod = 'daily' | 'weekly' | 'monthly';

export interface DigestBucket {
  label: string;
  count: number;
}

export interface DigestHighlight {
  title: string;
  company: string;
  locationLabel: string;
  stipend?: string;
  sourceLabel: string;
  url: string;
  createdAt: string;
}

export interface DigestReport {
  period: DigestPeriod;
  periodLabel: string;
  windowStartIso: string;
  windowEndIso: string;
  totalPosted: number;
  manualPostedCount: number;
  telegramSentCount: number;
  whatsappSentCount: number;
  bySource: DigestBucket[];
  byCourse: DigestBucket[];
  byLocation: DigestBucket[];
  highlights: DigestHighlight[];
  whatsappText: string;
  telegramHtml: string;
}

export interface DigestSendResult {
  report: DigestReport;
  skippedEmpty: boolean;
  deliveries: DeliveryRecord[];
}

export interface SalvadorCalendarInfo {
  dateKey: string;
  weekKey: string;
  monthKey: string;
  dayOfMonth: number;
  weekday: number;
  hour: number;
}

const WEEKDAY_MAP: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

export function getSalvadorCalendarInfo(date = new Date()): SalvadorCalendarInfo {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Bahia',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
    hour: '2-digit',
    hour12: false,
  }).formatToParts(date);

  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  const year = Number(get('year'));
  const month = Number(get('month'));
  const day = Number(get('day'));
  const hour = (Number(get('hour')) || 0) % 24;
  const weekday = WEEKDAY_MAP[get('weekday')] ?? date.getDay();

  const dateKey = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  const monthKey = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}`;

  // ISO week calculation using Salvador calendar date in UTC to avoid host DST/TZ drift
  const utcDate = new Date(Date.UTC(year, month - 1, day));
  const isoDay = utcDate.getUTCDay() || 7;
  utcDate.setUTCDate(utcDate.getUTCDate() + 4 - isoDay);
  const isoYear = utcDate.getUTCFullYear();
  const yearStart = new Date(Date.UTC(isoYear, 0, 1));
  const weekNo = Math.ceil(((utcDate.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
  const weekKey = `${isoYear}-W${String(weekNo).padStart(2, '0')}`;

  return { dateKey, weekKey, monthKey, dayOfMonth: day, weekday, hour };
}

export function normalizeDigestLocation(
  item: Pick<JobHistoryItem, 'modality' | 'locationLabel'>,
): string {
  const raw = (item.locationLabel || '').replace(/\s*\([^)]+\)\s*$/, '').trim();
  const norm = normalizeText(raw);

  if (
    item.modality === 'remoto' ||
    /\b(?:remoto|home office|100% remoto|teletrabalho)\b/.test(norm)
  ) {
    return 'Remoto';
  }

  for (const city of RMS_CITIES) {
    const aliases = [city.name, ...city.aliases];
    if (aliases.some((alias) => hasWholePhrase(norm, normalizeText(alias)))) {
      return `${city.name} - BA`;
    }
  }

  if (!raw) return 'Bahia';
  return raw
    .replace(/\s*(?:[-–|/]|,)\s*(?:bahia|ba)\s*$/i, ' - BA')
    .replace(/\s+/g, ' ')
    .trim();
}

function sortBuckets(counts: Map<string, number>, limit = 10): DigestBucket[] {
  return [...counts.entries()]
    .map(([label, count]) => ({ label, count }))
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label, 'pt-BR'))
    .slice(0, limit);
}

function renderBucketsText(buckets: DigestBucket[]): string {
  if (buckets.length === 0) return '• Nenhum registro';
  return buckets.map((b) => `• ${b.label}: ${b.count}`).join('\n');
}

function renderBucketsHtml(buckets: DigestBucket[]): string {
  if (buckets.length === 0) return '• Nenhum registro';
  return buckets
    .map((b) => `• ${escapeTelegramHtml(b.label)}: <b>${b.count}</b>`)
    .join('\n');
}

export class DigestService {
  private timer: NodeJS.Timeout | null = null;
  private runningCheck = false;

  constructor(
    private readonly store: ConfigStore,
    private readonly telegram: TelegramJobSender,
    private readonly whatsapp: WhatsAppJobSender,
    private readonly onStateChange?: () => void,
  ) {}

  getState(): DigestState {
    return this.store.getDigestState();
  }

  startScheduler(): void {
    this.stopScheduler();
    this.timer = setInterval(() => {
      void this.checkAndRunDueDigests();
    }, 60_000);
    this.timer.unref();
  }

  stopScheduler(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  buildDigestReport(period: DigestPeriod, now = new Date()): DigestReport {
    const cfg = this.store.getConfig().digest;
    const windowDays = period === 'monthly' ? 30 : period === 'weekly' ? 7 : 1;
    const windowMs = windowDays * 24 * 60 * 60 * 1000;
    const endMs = now.getTime();
    const startMs = endMs - windowMs;
    const periodLabel =
      period === 'monthly'
        ? 'Resumo Mensal (últimos 30 dias)'
        : period === 'weekly'
          ? 'Resumo Semanal (últimos 7 dias)'
          : 'Resumo Diário (últimas 24h)';

    const history = this.store.getHistory(1000);
    const postedItems: JobHistoryItem[] = history.filter((item) => {
      const ts = Date.parse(item.createdAt);
      if (!Number.isFinite(ts) || ts < startMs || ts > endMs) return false;
      return Array.isArray(item.deliveries) && item.deliveries.some((d) => d.ok);
    });

    let telegramSentCount = 0;
    let whatsappSentCount = 0;
    let manualPostedCount = 0;
    const sourceCounts = new Map<string, number>();
    const courseCounts = new Map<string, number>();
    const locationCounts = new Map<string, number>();

    for (const item of postedItems) {
      if (item.source === 'manual') manualPostedCount += 1;
      for (const d of item.deliveries) {
        if (!d.ok) continue;
        if (d.channel === 'telegram') telegramSentCount += 1;
        else if (d.channel === 'whatsapp') whatsappSentCount += 1;
      }

      const src = item.sourceLabel || item.source;
      sourceCounts.set(src, (sourceCounts.get(src) ?? 0) + 1);

      const courses = item.matchedCourses?.length ? item.matchedCourses : ['Outros'];
      for (const c of courses) {
        courseCounts.set(c, (courseCounts.get(c) ?? 0) + 1);
      }

      const loc = normalizeDigestLocation(item);
      locationCounts.set(loc, (locationCounts.get(loc) ?? 0) + 1);
    }

    const bySource = sortBuckets(sourceCounts, 8);
    const byCourse = sortBuckets(courseCounts, 12);
    const byLocation = sortBuckets(locationCounts, 10);

    const maxHighlights = Math.max(0, Math.min(15, cfg.maxHighlights || 8));
    const highlights: DigestHighlight[] = cfg.includeHighlights
      ? postedItems.slice(0, maxHighlights).map((item) => ({
          title: item.title,
          company: item.company,
          locationLabel: item.locationLabel,
          stipend: item.stipend,
          sourceLabel: item.sourceLabel,
          url: item.url,
          createdAt: item.createdAt,
        }))
      : [];

    const icon = period === 'monthly' ? '🗓️' : period === 'weekly' ? '📅' : '📊';
    const cal = getSalvadorCalendarInfo(now);
    const breakdownNote =
      manualPostedCount > 0
        ? ` (${postedItems.length - manualPostedCount} automáticas • ${manualPostedCount} manuais)`
        : '';

    let whatsappText = '';
    let telegramHtml = '';

    if (postedItems.length === 0) {
      whatsappText =
        `${icon} *${periodLabel}* (${cal.dateKey})\n\n` +
        `Nenhuma nova vaga compatível foi postada nesse período.`;
      telegramHtml =
        `${icon} <b>${escapeTelegramHtml(periodLabel)}</b> (${escapeTelegramHtml(cal.dateKey)})\n\n` +
        `Nenhuma nova vaga compatível foi postada nesse período.`;
    } else {
      const waHighlights = highlights.length
        ? `\n\n📌 *Destaques recentes:*\n${highlights
            .map((h, i) => {
              const meta = [h.company, h.locationLabel, h.stipend].filter(Boolean).join(' • ');
              return `${i + 1}. *${truncateText(h.title, 70)}*${meta ? `\n   _${meta}_` : ''}\n   🔗 ${h.url}`;
            })
            .join('\n')}`
        : '';

      whatsappText =
        `${icon} *${periodLabel}*\n` +
        `🎓 *Total de vagas postadas:* ${postedItems.length}${breakdownNote}\n` +
        `📬 *Disparos:* ${telegramSentCount} no Telegram • ${whatsappSentCount} no WhatsApp\n\n` +
        `📚 *Por curso:*\n${renderBucketsText(byCourse)}\n\n` +
        `📍 *Por localidade:*\n${renderBucketsText(byLocation)}\n\n` +
        `🌐 *Por plataforma:*\n${renderBucketsText(bySource)}` +
        waHighlights;

      const tgHighlights = highlights.length
        ? `\n\n📌 <b>Destaques recentes:</b>\n${highlights
            .map((h, i) => {
              const meta = [h.company, h.locationLabel, h.stipend].filter(Boolean).join(' • ');
              const titleHtml = escapeTelegramHtml(truncateText(h.title, 70));
              const linkHtml = h.url.startsWith('http')
                ? `<a href="${escapeTelegramHtml(h.url)}">${titleHtml}</a>`
                : titleHtml;
              return `${i + 1}. ${linkHtml}${meta ? ` — <i>${escapeTelegramHtml(meta)}</i>` : ''}`;
            })
            .join('\n')}`
        : '';

      telegramHtml =
        `${icon} <b>${escapeTelegramHtml(periodLabel)}</b>\n` +
        `🎓 <b>Total de vagas postadas:</b> ${postedItems.length}${escapeTelegramHtml(breakdownNote)}\n` +
        `📬 <b>Disparos:</b> ${telegramSentCount} no Telegram • ${whatsappSentCount} no WhatsApp\n\n` +
        `📚 <b>Por curso:</b>\n${renderBucketsHtml(byCourse)}\n\n` +
        `📍 <b>Por localidade:</b>\n${renderBucketsHtml(byLocation)}\n\n` +
        `🌐 <b>Por plataforma:</b>\n${renderBucketsHtml(bySource)}` +
        tgHighlights;

      if (telegramHtml.length > 4000) {
        telegramHtml = `${telegramHtml.slice(0, 3960)}\n...`;
      }
    }

    return {
      period,
      periodLabel,
      windowStartIso: new Date(startMs).toISOString(),
      windowEndIso: new Date(endMs).toISOString(),
      totalPosted: postedItems.length,
      manualPostedCount,
      telegramSentCount,
      whatsappSentCount,
      bySource,
      byCourse,
      byLocation,
      highlights,
      whatsappText,
      telegramHtml,
    };
  }

  async sendDigest(
    period: DigestPeriod,
    options?: {
      force?: boolean;
      sendToTelegram?: boolean;
      sendToWhatsApp?: boolean;
      now?: Date;
    },
  ): Promise<DigestSendResult> {
    const now = options?.now ?? new Date();
    const config = this.store.getConfig();
    const report = this.buildDigestReport(period, now);
    const cal = getSalvadorCalendarInfo(now);

    if (!options?.force && config.dispatch.sendingPaused) {
      return { report, skippedEmpty: true, deliveries: [] };
    }

    if (!options?.force && report.totalPosted === 0 && !config.digest.sendEvenIfZero) {
      await this.markSentPeriod(period, cal, now);
      return { report, skippedEmpty: true, deliveries: [] };
    }

    const deliveries: DeliveryRecord[] = [];

    if (options?.sendToTelegram !== false) {
      for (const target of config.telegram.targets.filter((t) => t.enabled)) {
        try {
          await this.telegram.sendJob(target.chatId, report);
          deliveries.push({
            channel: 'telegram',
            targetId: target.chatId,
            targetName: target.name,
            ok: true,
          });
        } catch (error) {
          deliveries.push({
            channel: 'telegram',
            targetId: target.chatId,
            targetName: target.name,
            ok: false,
            error: (error as Error).message,
          });
        }
      }
    }

    if (options?.sendToWhatsApp !== false) {
      const waTargets = config.whatsapp.targets.filter((t) => t.enabled);
      for (let i = 0; i < waTargets.length; i += 1) {
        const target = waTargets[i];
        try {
          if (!this.whatsapp.isConnected()) {
            throw new Error('WhatsApp não está conectado.');
          }
          await this.whatsapp.sendJob(target.jid, report);
          deliveries.push({
            channel: 'whatsapp',
            targetId: target.jid,
            targetName: target.name,
            ok: true,
          });
        } catch (error) {
          deliveries.push({
            channel: 'whatsapp',
            targetId: target.jid,
            targetName: target.name,
            ok: false,
            error: (error as Error).message,
          });
        }
        if (i < waTargets.length - 1) {
          await politeDelay(config.dispatch.delayMinMs, config.dispatch.delayMaxMs);
        }
      }
    }

    await this.markSentPeriod(period, cal, now);
    const okCount = deliveries.filter((d) => d.ok).length;
    emitRuntimeLog(
      'info',
      `📊 [Resumo ${period === 'monthly' ? 'Mensal' : period === 'weekly' ? 'Semanal' : 'Diário'}] ${report.totalPosted} vaga(s) → ${okCount}/${deliveries.length} envios.`,
    );
    this.onStateChange?.();

    return { report, skippedEmpty: false, deliveries };
  }

  private async markSentPeriod(
    period: DigestPeriod,
    cal: SalvadorCalendarInfo,
    now: Date,
  ): Promise<void> {
    await this.store.updateDigestState({
      ...(period === 'daily'
        ? { lastDailyDate: cal.dateKey }
        : period === 'weekly'
          ? { lastWeeklyKey: cal.weekKey }
          : { lastMonthlyKey: cal.monthKey }),
      lastSentAt: now.toISOString(),
      lastPeriod: period,
    });
  }

  async checkAndRunDueDigests(now = new Date()): Promise<{
    ranDaily: boolean;
    ranWeekly: boolean;
    ranMonthly: boolean;
  }> {
    if (this.runningCheck) {
      return { ranDaily: false, ranWeekly: false, ranMonthly: false };
    }
    this.runningCheck = true;
    let ranDaily = false;
    let ranWeekly = false;
    let ranMonthly = false;

    try {
      const cfg = this.store.getConfig().digest;
      const state = this.store.getDigestState();
      const cal = getSalvadorCalendarInfo(now);

      if (cfg.dailyEnabled && cal.hour >= cfg.dailyHour && state.lastDailyDate !== cal.dateKey) {
        await this.sendDigest('daily', { now });
        ranDaily = true;
      }

      if (
        cfg.weeklyEnabled &&
        cal.weekday === cfg.weeklyDay &&
        cal.hour >= cfg.weeklyHour &&
        state.lastWeeklyKey !== cal.weekKey
      ) {
        if (ranDaily) await politeDelay(1000, 1500);
        await this.sendDigest('weekly', { now });
        ranWeekly = true;
      }

      const monthlyEnabled = cfg.monthlyEnabled !== false;
      const monthlyDay = Math.max(1, Math.min(28, Number(cfg.monthlyDay ?? 1) || 1));
      const monthlyHour = Math.max(0, Math.min(23, Number(cfg.monthlyHour ?? 19)));
      if (
        monthlyEnabled &&
        cal.dayOfMonth === monthlyDay &&
        cal.hour >= monthlyHour &&
        state.lastMonthlyKey !== cal.monthKey
      ) {
        if (ranDaily || ranWeekly) await politeDelay(1000, 1500);
        await this.sendDigest('monthly', { now });
        ranMonthly = true;
      }
    } catch (error) {
      emitRuntimeLog('warn', `⚠️ [Resumo] Erro no envio automático: ${(error as Error).message}`);
    } finally {
      this.runningCheck = false;
    }

    return { ranDaily, ranWeekly, ranMonthly };
  }
}
