import fs from 'node:fs/promises';
import path from 'node:path';
import {
  DEFAULT_ENABLED_CITY_IDS,
  DEFAULT_ENABLED_COURSE_IDS,
  DEFAULT_EXCLUDE_KEYWORDS,
} from './presets.js';
import type {
  AppConfig,
  DatabaseSchema,
  DigestState,
  JobHistoryItem,
  MonitoredTelegramSource,
  MonitoredWhatsAppSource,
  ScanSummary,
  TelegramTarget,
  WhatsAppTarget,
} from './types.js';

export const DEFAULT_JOB_TEMPLATE = `🎓 *{{titulo}}*

{{#cursos}}📚 *Cursos:* {{cursos}}{{/cursos}}
{{#empresa}}🏢 *Empresa:* {{empresa}}{{/empresa}}
{{#local}}📍 *Local:* {{local}} ({{modalidade}}){{/local}}
{{#bolsa}}💰 *Bolsa:* {{bolsa}}{{/bolsa}}
{{#beneficios}}🎁 *Benefícios:* {{beneficios}}{{/beneficios}}
{{#horario}}🕒 *Horário:* {{horario}}{{/horario}}
{{#resumo}}📝 {{resumo}}{{/resumo}}

🔎 *Plataforma:* {{fonte}}
🔗 *Candidatar-se:* {{link}}`;

export function buildDefaultConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const adminIds = (env.TELEGRAM_ADMIN_IDS ?? '')
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean);

  return {
    telegram: {
      botToken: (env.TELEGRAM_BOT_TOKEN ?? '').trim(),
      adminIds,
      targets: [],
    },
    whatsapp: {
      adminPhones: (env.WHATSAPP_ADMIN_PHONES ?? '')
        .split(',')
        .map((v) => v.replace(/\D/g, ''))
        .filter(Boolean),
      targets: [],
    },
    search: {
      schedulerEnabled: true,
      intervalMinutes: 60,
      activeHoursEnabled: true,
      activeStartHour: 7,
      activeEndHour: 22,
      includeRemote: true,
      includeHybrid: true,
      enabledCourseIds: [...DEFAULT_ENABLED_COURSE_IDS],
      customCourses: [],
      enabledCityIds: [...DEFAULT_ENABLED_CITY_IDS],
      customCities: [],
      extraKeywords: [],
      excludeKeywords: [...DEFAULT_EXCLUDE_KEYWORDS],
      sources: {
        gupy: { enabled: true, maxPages: 4 },
        ciee: { enabled: true, maxPagesPerCity: 2 },
        nube: { enabled: true, maxPages: 4, fetchDetails: true },
        linkedin: { enabled: true, maxPages: 2, fetchDetails: true },
        superestagios: { enabled: true, higherEducationOnly: true, fetchDetails: true },
        iel: { enabled: true, maxPagesPerCity: 2, higherEducationOnly: true },
        empregare: { enabled: true, maxPages: 3, fetchDetails: true },
        email: {
          enabled: Boolean(env.IMAP_HOST && env.IMAP_USER && env.IMAP_PASSWORD),
          host: (env.IMAP_HOST ?? '').trim(),
          port: Number(env.IMAP_PORT ?? 993) || 993,
          secure: true,
          user: (env.IMAP_USER ?? '').trim(),
          password: (env.IMAP_PASSWORD ?? '').trim(),
          mailbox: 'INBOX',
          markAsSeen: false,
        },
      },
    },
    dispatch: {
      delayMinMs: 3000,
      delayMaxMs: 7000,
      dedupRetentionDays: 45,
      maxJobsPerCycle: 15,
      showMissingCompensation: true,
      sendingPaused: false,
      manualKeywords: [
        'estágio',
        'estágios',
        'programa de estágio',
        'programa de estágios',
        '#estagio',
        '#vaga',
        '#manual',
      ],
      ocr: {
        geminiApiKey: (env.GEMINI_API_KEY ?? '').trim() || undefined,
        geminiModel: (env.GEMINI_OCR_MODEL ?? '').trim() || undefined,
        ocrSpaceApiKey: (env.OCR_SPACE_API_KEY ?? '').trim() || undefined,
      },
      telegramLinkLabel: '',
      template: DEFAULT_JOB_TEMPLATE,
    },
    monitor: {
      enabled: false,
      filterByCoursesAndCities: true,
      stripSourceMentions: true,
      appendFooter: '',
      ignoreKeywords: [],
      telegramUserbot: {
        apiId: (env.TELEGRAM_API_ID ?? '').trim(),
        apiHash: (env.TELEGRAM_API_HASH ?? '').trim(),
        sessionString: (env.TELEGRAM_SESSION_STRING ?? '').trim(),
      },
      telegramSources: [],
      whatsappSources: [],
    },
    digest: {
      dailyEnabled: true,
      dailyHour: 20,
      weeklyEnabled: true,
      weeklyDay: 0,
      weeklyHour: 19,
      monthlyEnabled: true,
      monthlyDay: 1,
      monthlyHour: 19,
      sendEvenIfZero: false,
      includeHighlights: true,
      maxHighlights: 8,
    },
    web: {
      tunnelAutoStart: /^(?:1|true|auto|quick|sim)$/i.test(env.PANEL_TUNNEL ?? ''),
      publicUrl: (env.PANEL_PUBLIC_URL ?? '').trim() || undefined,
      panelPassword: (env.PANEL_PASSWORD ?? '').trim() || undefined,
      cloudflaredToken: (env.CLOUDFLARED_TOKEN ?? '').trim() || undefined,
    },
  };
}

function mergeConfig(base: AppConfig, incoming?: Partial<AppConfig>): AppConfig {
  if (!incoming) return base;
  return {
    telegram: {
      botToken: incoming.telegram?.botToken ?? base.telegram.botToken,
      adminIds: incoming.telegram?.adminIds ?? base.telegram.adminIds,
      targets: incoming.telegram?.targets ?? base.telegram.targets,
    },
    whatsapp: {
      adminPhones: incoming.whatsapp?.adminPhones ?? base.whatsapp.adminPhones,
      targets: incoming.whatsapp?.targets ?? base.whatsapp.targets,
    },
    search: {
      ...base.search,
      ...incoming.search,
      enabledCourseIds: incoming.search?.enabledCourseIds ?? base.search.enabledCourseIds,
      customCourses: incoming.search?.customCourses ?? base.search.customCourses,
      enabledCityIds: incoming.search?.enabledCityIds ?? base.search.enabledCityIds,
      customCities: incoming.search?.customCities ?? base.search.customCities,
      extraKeywords: incoming.search?.extraKeywords ?? base.search.extraKeywords,
      excludeKeywords: incoming.search?.excludeKeywords ?? base.search.excludeKeywords,
      sources: {
        gupy: { ...base.search.sources.gupy, ...incoming.search?.sources?.gupy },
        ciee: { ...base.search.sources.ciee, ...incoming.search?.sources?.ciee },
        nube: { ...base.search.sources.nube, ...incoming.search?.sources?.nube },
        linkedin: { ...base.search.sources.linkedin, ...incoming.search?.sources?.linkedin },
        superestagios: {
          ...base.search.sources.superestagios,
          ...incoming.search?.sources?.superestagios,
        },
        iel: {
          ...base.search.sources.iel,
          ...incoming.search?.sources?.iel,
        },
        empregare: {
          ...(base.search.sources.empregare ?? { enabled: true, maxPages: 3, fetchDetails: true }),
          ...incoming.search?.sources?.empregare,
        },
        email: { ...base.search.sources.email, ...incoming.search?.sources?.email },
      },
    },
    dispatch: {
      ...base.dispatch,
      ...incoming.dispatch,
      sendingPaused: incoming.dispatch?.sendingPaused ?? base.dispatch.sendingPaused ?? false,
      ocr: {
        ...base.dispatch.ocr,
        ...incoming.dispatch?.ocr,
      },
    },
    monitor: {
      enabled: incoming.monitor?.enabled ?? base.monitor.enabled,
      filterByCoursesAndCities:
        incoming.monitor?.filterByCoursesAndCities ?? base.monitor.filterByCoursesAndCities,
      stripSourceMentions:
        incoming.monitor?.stripSourceMentions ?? base.monitor.stripSourceMentions,
      appendFooter: incoming.monitor?.appendFooter ?? base.monitor.appendFooter,
      ignoreKeywords: incoming.monitor?.ignoreKeywords ?? base.monitor.ignoreKeywords,
      telegramUserbot: {
        ...base.monitor.telegramUserbot,
        ...incoming.monitor?.telegramUserbot,
      },
      telegramSources: incoming.monitor?.telegramSources ?? base.monitor.telegramSources,
      whatsappSources: incoming.monitor?.whatsappSources ?? base.monitor.whatsappSources,
    },
    digest: {
      ...base.digest,
      ...incoming.digest,
    },
    web: {
      tunnelAutoStart: incoming.web?.tunnelAutoStart ?? base.web?.tunnelAutoStart ?? false,
      publicUrl: incoming.web?.publicUrl ?? base.web?.publicUrl,
      panelPassword: incoming.web?.panelPassword ?? base.web?.panelPassword,
      cloudflaredToken: incoming.web?.cloudflaredToken ?? base.web?.cloudflaredToken,
    },
  };
}

export class ConfigStore {
  private readonly filePath: string;
  private data: DatabaseSchema;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(filePath = path.resolve(process.cwd(), 'data', 'db.json')) {
    this.filePath = filePath;
    this.data = {
      config: buildDefaultConfig(),
      history: [],
      seenJobs: {},
    };
  }

  async init(): Promise<void> {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    try {
      const raw = await fs.readFile(this.filePath, 'utf-8');
      const parsed = JSON.parse(raw) as Partial<DatabaseSchema>;
      this.data = {
        config: mergeConfig(buildDefaultConfig(), parsed.config),
        history: Array.isArray(parsed.history) ? parsed.history : [],
        seenJobs:
          parsed.seenJobs && typeof parsed.seenJobs === 'object' && !Array.isArray(parsed.seenJobs)
            ? parsed.seenJobs
            : {},
        lastScan: parsed.lastScan,
        digestState: parsed.digestState,
      };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') {
        throw error;
      }
      await this.persist();
    }
  }

  getConfig(): AppConfig {
    return structuredClone(this.data.config);
  }

  getHistory(limit = 60): JobHistoryItem[] {
    return structuredClone(this.data.history.slice(0, limit));
  }

  getSeenJobs(): Record<string, string> {
    return { ...this.data.seenJobs };
  }

  getSeenJobsCount(): number {
    return Object.keys(this.data.seenJobs).length;
  }

  getLastScan(): ScanSummary | undefined {
    return this.data.lastScan ? structuredClone(this.data.lastScan) : undefined;
  }

  getDigestState(): DigestState {
    return structuredClone(this.data.digestState ?? {});
  }

  async updateDigestState(patch: Partial<DigestState>): Promise<DigestState> {
    this.data.digestState = {
      ...(this.data.digestState ?? {}),
      ...patch,
    };
    await this.persist();
    return this.getDigestState();
  }

  isJobSeen(jobKey: string, retentionDays = this.data.config.dispatch.dedupRetentionDays): boolean {
    const seenAt = this.data.seenJobs[jobKey];
    if (!seenAt) return false;
    const ms = Date.parse(seenAt);
    if (!Number.isFinite(ms)) return true;
    const maxAgeMs = Math.max(1, retentionDays) * 24 * 60 * 60 * 1000;
    return Date.now() - ms <= maxAgeMs;
  }

  async markJobsSeen(jobKeys: string[]): Promise<void> {
    if (jobKeys.length === 0) return;
    const now = new Date().toISOString();
    for (const key of jobKeys) {
      if (key) {
        this.data.seenJobs[key] = now;
      }
    }
    this.pruneSeenJobs();
    await this.persist();
  }

  async clearSeenJobs(): Promise<void> {
    this.data.seenJobs = {};
    await this.persist();
  }

  private pruneSeenJobs(): void {
    const retentionDays = Math.max(1, this.data.config.dispatch.dedupRetentionDays);
    const cutoff = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
    for (const [key, iso] of Object.entries(this.data.seenJobs)) {
      const ts = Date.parse(iso);
      if (Number.isFinite(ts) && ts < cutoff) {
        delete this.data.seenJobs[key];
      }
    }
  }

  async setLastScan(summary: ScanSummary): Promise<void> {
    this.data.lastScan = summary;
    await this.persist();
  }

  async updateConfig(patch: Partial<AppConfig>): Promise<AppConfig> {
    this.data.config = mergeConfig(this.data.config, patch);
    await this.persist();
    return this.getConfig();
  }

  async upsertTelegramTarget(target: TelegramTarget): Promise<TelegramTarget[]> {
    const list = this.data.config.telegram.targets;
    const index = list.findIndex((t) => t.chatId === target.chatId || t.id === target.id);
    if (index >= 0) {
      list[index] = { ...list[index], ...target };
    } else {
      list.push(target);
    }
    await this.persist();
    return structuredClone(list);
  }

  async removeTelegramTarget(idOrChatId: string): Promise<TelegramTarget[]> {
    this.data.config.telegram.targets = this.data.config.telegram.targets.filter(
      (t) => t.id !== idOrChatId && t.chatId !== idOrChatId,
    );
    await this.persist();
    return structuredClone(this.data.config.telegram.targets);
  }

  async syncWhatsAppGroups(
    groups: Array<{ jid: string; name: string; participantsCount?: number }>,
  ): Promise<WhatsAppTarget[]> {
    const existingByJid = new Map(
      this.data.config.whatsapp.targets.map((t) => [t.jid, t]),
    );
    const merged: WhatsAppTarget[] = groups.map((group) => {
      const existing = existingByJid.get(group.jid);
      return {
        id: existing?.id ?? group.jid,
        jid: group.jid,
        name: group.name || existing?.name || group.jid,
        participantsCount: group.participantsCount ?? existing?.participantsCount,
        enabled: existing?.enabled ?? false,
      };
    });

    const seen = new Set(merged.map((m) => m.jid));
    for (const old of this.data.config.whatsapp.targets) {
      if (!seen.has(old.jid)) {
        merged.push(old);
      }
    }

    this.data.config.whatsapp.targets = merged;
    await this.persist();
    return structuredClone(merged);
  }

  async setWhatsAppTargetEnabled(jid: string, enabled: boolean): Promise<WhatsAppTarget[]> {
    const target = this.data.config.whatsapp.targets.find((t) => t.jid === jid || t.id === jid);
    if (target) {
      target.enabled = enabled;
      await this.persist();
    }
    return structuredClone(this.data.config.whatsapp.targets);
  }

  async upsertMonitoredTelegramSource(
    source: MonitoredTelegramSource,
  ): Promise<MonitoredTelegramSource[]> {
    const list = this.data.config.monitor.telegramSources;
    const normalizedId = source.id.trim();
    const index = list.findIndex(
      (s) =>
        s.id === normalizedId ||
        s.identifier.toLowerCase() === source.identifier.trim().toLowerCase(),
    );
    if (index >= 0) {
      list[index] = { ...list[index], ...source, id: list[index].id };
    } else {
      list.push({ ...source, id: normalizedId });
    }
    await this.persist();
    return structuredClone(list);
  }

  async removeMonitoredTelegramSource(id: string): Promise<MonitoredTelegramSource[]> {
    this.data.config.monitor.telegramSources =
      this.data.config.monitor.telegramSources.filter((s) => s.id !== id);
    await this.persist();
    return structuredClone(this.data.config.monitor.telegramSources);
  }

  async syncMonitoredTelegramDialogs(
    dialogs: Array<{ id: string; identifier: string; name: string }>,
  ): Promise<MonitoredTelegramSource[]> {
    const existingById = new Map(
      this.data.config.monitor.telegramSources.map((s) => [s.id, s]),
    );
    const merged: MonitoredTelegramSource[] = dialogs.map((d) => {
      const existing = existingById.get(d.id);
      return {
        id: d.id,
        identifier: d.identifier || existing?.identifier || d.id,
        name: d.name || existing?.name || d.id,
        enabled: existing?.enabled ?? false,
      };
    });

    const seen = new Set(merged.map((m) => m.id));
    for (const old of this.data.config.monitor.telegramSources) {
      if (!seen.has(old.id)) {
        merged.push(old);
      }
    }

    this.data.config.monitor.telegramSources = merged;
    await this.persist();
    return structuredClone(merged);
  }

  async syncMonitoredWhatsAppSources(
    groups: Array<{ jid: string; name: string; participantsCount?: number }>,
  ): Promise<MonitoredWhatsAppSource[]> {
    const existingByJid = new Map(
      this.data.config.monitor.whatsappSources.map((s) => [s.jid, s]),
    );
    const merged: MonitoredWhatsAppSource[] = groups.map((g) => {
      const existing = existingByJid.get(g.jid);
      return {
        jid: g.jid,
        name: g.name || existing?.name || g.jid,
        participantsCount: g.participantsCount ?? existing?.participantsCount,
        enabled: existing?.enabled ?? false,
      };
    });

    const seen = new Set(merged.map((m) => m.jid));
    for (const old of this.data.config.monitor.whatsappSources) {
      if (!seen.has(old.jid)) {
        merged.push(old);
      }
    }

    this.data.config.monitor.whatsappSources = merged;
    await this.persist();
    return structuredClone(merged);
  }

  async setMonitoredWhatsAppSourceEnabled(
    jid: string,
    enabled: boolean,
  ): Promise<MonitoredWhatsAppSource[]> {
    const src = this.data.config.monitor.whatsappSources.find((s) => s.jid === jid);
    if (src) {
      src.enabled = enabled;
      await this.persist();
    }
    return structuredClone(this.data.config.monitor.whatsappSources);
  }

  async addHistoryItem(item: JobHistoryItem): Promise<void> {
    this.data.history.unshift(item);
    if (this.data.history.length > 1000) {
      this.data.history = this.data.history.slice(0, 1000);
    }
    if (item.jobKey) {
      this.data.seenJobs[item.jobKey] = item.createdAt || new Date().toISOString();
      this.pruneSeenJobs();
    }
    await this.persist();
  }

  private persist(): Promise<void> {
    const snapshot = JSON.stringify(this.data, null, 2);
    const tempPath = `${this.filePath}.tmp`;
    const run = this.writeChain.then(async () => {
      await fs.writeFile(tempPath, snapshot, 'utf-8');
      await fs.rename(tempPath, this.filePath);
    });
    // Prevent a single transient write failure from poisoning every subsequent save
    this.writeChain = run.catch(() => {});
    return run;
  }
}
