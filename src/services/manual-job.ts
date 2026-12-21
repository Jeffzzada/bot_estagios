import { createHash } from 'node:crypto';
import { COURSE_PRESETS, RMS_CITIES } from '../config/presets.js';
import type { ConfigStore } from '../config/store.js';
import type { JobHistoryItem, WorkModality } from '../config/types.js';
import { extractJobMetadataFromText } from './compensation.js';
import { emitRuntimeLog } from './runtime-monitor.js';
import { hasWholePhrase, matchesKeywordSafely, normalizeText, truncateText } from './text-utils.js';

const URL_REGEX = /https?:\/\/[^\s"'<>)]+/gi;
const IGNORED_CHAT_URL_REGEX = /^https?:\/\/(?:www\.)?(?:t\.me|telegram\.me|chat\.whatsapp\.com|wa\.me)\//i;

const JOB_SIGNAL_REGEX =
  /(?:^|\s)#(?:est[aá]gios?|vagas?|manual)\b|\b(?:est[aá]gios?|estagi[aá]ri[oa]s?|vagas?|oportunidades?|programas? de est[aá]gios?|trainee|bolsa|remunera[cç][aã]o|candidat|inscrev|inscri[cç]|processo seletivo|curr[ií]culo|home office|presencial|h[ií]brid[oa])\b/i;

const CAREER_URL_HINT_REGEX =
  /(?:gupy\.io|ciee\.org\.br|nube\.com\.br|superestagios\.com\.br|linkedin\.com\/(?:comm\/)?jobs|vagas\.com|kenoby|solides|lever\.co|greenhouse\.io|workday|myworkdayjobs|successfactors|carreiras|trabalheconosco|talentos|recrutamento|estagio|vaga|job|career|recruit)/i;

const BOT_MESSAGE_PREFIX_REGEX =
  /^(?:🎓\s*\*EstágioBot|📊\s*\*Resumo|📅\s*\*Resumo|🗓️\s*\*Resumo|✅\s*\*Teste de conexão|🛑\s*\*Envios de mensagens|▶️\s*\*Envios e busca|🔎\s*Buscando)/i;

const GENERIC_SUBDOMAINS = new Set([
  'www',
  'portal',
  'carreiras',
  'vagas',
  'talentos',
  'jobs',
  'careers',
  'apply',
  'login',
  'app',
  'br',
]);

function inferCompanyFromUrl(urlStr: string): string {
  try {
    const host = new URL(urlStr).hostname.toLowerCase();
    const parts = host.split('.').filter(Boolean);
    const cleaned = parts.filter(
      (p) => !GENERIC_SUBDOMAINS.has(p) && p !== 'com' && p !== 'org' && p !== 'net' && p !== 'io' && p !== 'gov',
    );
    const candidate = cleaned[0] ?? '';
    if (!candidate || candidate.length < 2) return '';
    return candidate
      .split(/[-_]/)
      .filter(Boolean)
      .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
      .join(' ');
  } catch {
    return '';
  }
}

function cleanLine(raw: string): string {
  return raw
    .replace(/^[\s🎓🏢📍💰🎁🕒📝🔗•\-*]+/u, '')
    .replace(/[*_~`]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractManualTitle(text: string, primaryUrl: string, company: string): string {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  for (const line of lines) {
    const withoutUrls = line.replace(URL_REGEX, '').trim();
    const cleaned = cleanLine(withoutUrls);
    if (cleaned.length >= 4 && !/^(?:link|acesse|candidatar-?se|inscri[cç][oõ]es)\s*:?$/i.test(cleaned)) {
      return truncateText(cleaned, 120);
    }
  }

  if (company) return `Vaga de Estágio — ${company}`;
  const hostCompany = inferCompanyFromUrl(primaryUrl);
  return hostCompany ? `Vaga de Estágio — ${hostCompany}` : 'Vaga de Estágio (Manual)';
}

function extractManualCompany(text: string, primaryUrl: string): string {
  const match = text.match(/(?:^|\n)\s*(?:🏢\s*)?\*?empresa\s*:\*?\s*([^\n]{2,80})/i);
  if (match) {
    return cleanLine(match[1]);
  }
  return inferCompanyFromUrl(primaryUrl);
}

function extractManualLocation(text: string): { locationLabel: string; modality: WorkModality } {
  const norm = normalizeText(text);
  const modality: WorkModality = /\b(?:remoto|home office|100% remoto|teletrabalho)\b/.test(norm)
    ? 'remoto'
    : /\bhibrido\b/.test(norm)
      ? 'hibrido'
      : /\bpresencial\b/.test(norm)
        ? 'presencial'
        : 'nao_informado';

  if (modality === 'remoto') {
    return { locationLabel: 'Remoto', modality };
  }

  for (const city of RMS_CITIES) {
    const aliases = [city.name, ...city.aliases];
    if (aliases.some((alias) => hasWholePhrase(norm, normalizeText(alias)))) {
      return { locationLabel: `${city.name} - BA`, modality };
    }
  }

  return { locationLabel: 'Postada manualmente', modality };
}

function detectManualCourses(text: string, store: ConfigStore): string[] {
  const norm = normalizeText(text);
  const matched: string[] = [];
  const cfg = store.getConfig().search;
  const enabledSet = new Set(cfg.enabledCourseIds);

  // Check enabled presets first, then all presets so manual jobs outside current filter are still tagged accurately
  const orderedPresets = [
    ...COURSE_PRESETS.filter((p) => enabledSet.has(p.id)),
    ...COURSE_PRESETS.filter((p) => !enabledSet.has(p.id)),
  ];

  for (const preset of orderedPresets) {
    const coreHit = [preset.name, preset.keywords[0], preset.keywords[1]]
      .filter((kw): kw is string => Boolean(kw))
      .some((kw) => matchesKeywordSafely(text, norm, kw));
    if (coreHit && !matched.includes(preset.name)) {
      matched.push(preset.name);
      if (matched.length >= 6) break;
    }
  }

  for (const custom of cfg.customCourses) {
    if (!custom.name.trim()) continue;
    const hit = [custom.name, ...custom.keywords].some((kw) =>
      matchesKeywordSafely(text, norm, kw),
    );
    if (hit && !matched.includes(custom.name)) {
      matched.push(custom.name);
    }
  }

  return matched.length > 0 ? matched : ['Divulgação Manual'];
}

export function extractExternalUrls(text: string, extraUrls: string[] = []): string[] {
  const inline = text.match(URL_REGEX) ?? [];
  const cleaned = [...extraUrls, ...inline]
    .map((u) => u.replace(/[.,;:!?)]+$/, '').trim())
    .filter((u) => /^https?:\/\//i.test(u) && !IGNORED_CHAT_URL_REGEX.test(u));
  return [...new Set(cleaned)];
}

export interface ParsedManualJob {
  jobKey: string;
  title: string;
  company: string;
  locationLabel: string;
  modality: WorkModality;
  stipend?: string;
  url: string;
  matchedCourses: string[];
}

const EXPLICIT_MANUAL_TAG_REGEX = /(?:^|\s)#(?:est[aá]gios?|vagas?|manual)\b/i;

function matchesConfiguredManualKeywords(rawText: string, store: ConfigStore): boolean {
  const configured = store.getConfig().dispatch.manualKeywords ?? [];
  if (configured.length === 0) return false;
  const normText = normalizeText(rawText);
  return configured.some((kw) => {
    const clean = kw.trim();
    if (!clean) return false;
    if (clean.startsWith('#')) {
      const tag = normalizeText(clean.slice(1));
      return tag ? new RegExp(`(?:^|\\s)#${tag}(?:$|[^a-z0-9])`, 'i').test(normText) : false;
    }
    return hasWholePhrase(normText, normalizeText(clean));
  });
}

export function parseManualJobMessage(
  rawText: string,
  store: ConfigStore,
  extraUrls: string[] = [],
): ParsedManualJob | null {
  const text = rawText.trim();
  if (!text || text.startsWith('!') || text.startsWith('/')) return null;
  if (BOT_MESSAGE_PREFIX_REGEX.test(text)) return null;

  const urls = extractExternalUrls(text, extraUrls);
  const primaryUrl = urls[0] ?? '';
  const hasExplicitTag = EXPLICIT_MANUAL_TAG_REGEX.test(text);
  const hasKeywordSignal =
    JOB_SIGNAL_REGEX.test(text) || matchesConfiguredManualKeywords(text, store);
  const hasCareerUrl = primaryUrl ? CAREER_URL_HINT_REGEX.test(primaryUrl) : false;

  if (primaryUrl) {
    if (!hasKeywordSignal && !hasCareerUrl) return null;
  } else {
    // Without a link, require an explicit hashtag (#estagio / #vaga / #manual) so normal chat is ignored
    if (!hasExplicitTag) return null;
  }

  const company = extractManualCompany(text, primaryUrl);
  const title = extractManualTitle(text, primaryUrl, company);
  const { locationLabel, modality } = extractManualLocation(text);
  const meta = extractJobMetadataFromText(text);
  const matchedCourses = detectManualCourses(text, store);

  const hashSeed = primaryUrl ? normalizeText(primaryUrl) : normalizeText(text);
  const hash = createHash('sha1').update(hashSeed).digest('hex').slice(0, 16);

  return {
    jobKey: `manual:${hash}`,
    title,
    company,
    locationLabel,
    modality,
    stipend: meta.stipend,
    url: primaryUrl,
    matchedCourses,
  };
}

export async function recordManualJobIfDetected(params: {
  store: ConfigStore;
  channel: 'whatsapp' | 'telegram';
  targetId: string;
  targetName: string;
  rawText: string;
  extraUrls?: string[];
  createdAtIso?: string;
  dedupHours?: number;
  maxAgeDays?: number;
  onStateChange?: () => void;
}): Promise<JobHistoryItem | null> {
  const parsed = parseManualJobMessage(params.rawText, params.store, params.extraUrls);
  if (!parsed) return null;

  const timestampMs = params.createdAtIso ? Date.parse(params.createdAtIso) : Date.now();
  const createdAt = Number.isFinite(timestampMs)
    ? new Date(timestampMs).toISOString()
    : new Date().toISOString();

  if (params.maxAgeDays && Number.isFinite(timestampMs)) {
    const ageMs = Date.now() - timestampMs;
    if (ageMs > params.maxAgeDays * 24 * 60 * 60 * 1000) {
      return null;
    }
  }

  // Avoid duplicate manual records when the same link already exists in history within dedup window
  const dedupMs = (params.dedupHours ?? 12) * 60 * 60 * 1000;
  const recent = params.store.getHistory(1000);
  const targetRefMs = Number.isFinite(timestampMs) ? timestampMs : Date.now();
  const existing = recent.find((item) => {
    if (item.jobKey === parsed.jobKey || normalizeText(item.url) === normalizeText(parsed.url)) {
      const itemMs = Date.parse(item.createdAt);
      if (!Number.isFinite(itemMs)) return true;
      return Math.abs(targetRefMs - itemMs) < dedupMs;
    }
    return false;
  });
  if (existing) return null;

  const channelLabel = params.channel === 'whatsapp' ? 'WhatsApp' : 'Telegram';
  const item: JobHistoryItem = {
    id: `manual-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    jobKey: parsed.jobKey,
    createdAt,
    source: 'manual',
    sourceLabel: `Manual (${channelLabel})`,
    title: parsed.title,
    company: parsed.company,
    locationLabel: parsed.locationLabel,
    modality: parsed.modality,
    stipend: parsed.stipend,
    matchedCourses: parsed.matchedCourses,
    url: parsed.url,
    whatsappText: params.rawText.trim(),
    telegramHtml: params.rawText.trim(),
    deliveries: [
      {
        channel: params.channel,
        targetId: params.targetId,
        targetName: params.targetName,
        ok: true,
      },
    ],
  };

  await params.store.addHistoryItem(item);
  emitRuntimeLog(
    'info',
    `📝 [Histórico Manual] Registrada vaga "${item.title}" (${item.sourceLabel}) em ${params.targetName}`,
  );
  params.onStateChange?.();
  return item;
}

export interface TranscriptMessage {
  text: string;
  createdAtIso?: string;
}

const WHATSAPP_EXPORT_HEADER_REGEX =
  /^(?:\[)?(\d{1,2})\/(\d{1,2})\/(\d{2,4}),?\s+(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\])?\s*(?:-\s*)?([^:]+?):\s*([\s\S]*)$/;

function parseBrDateTimeToIso(
  dayRaw: string,
  monthRaw: string,
  yearRaw: string,
  hourRaw: string,
  minRaw: string,
  secRaw?: string,
): string | undefined {
  const day = Number(dayRaw);
  const month = Number(monthRaw);
  let year = Number(yearRaw);
  if (year < 100) year += 2000;
  const hour = Number(hourRaw);
  const min = Number(minRaw);
  const sec = Number(secRaw ?? 0);
  if (
    !Number.isFinite(day) ||
    !Number.isFinite(month) ||
    !Number.isFinite(year) ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour < 0 ||
    hour > 23 ||
    min < 0 ||
    min > 59
  ) {
    return undefined;
  }
  const isoLocal =
    `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}` +
    `T${String(hour).padStart(2, '0')}:${String(min).padStart(2, '0')}:${String(sec).padStart(2, '0')}-03:00`;
  const ms = Date.parse(isoLocal);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

export function splitWhatsAppExportOrRawText(
  rawInput: string,
  fallbackDateIso?: string,
): TranscriptMessage[] {
  const normalized = rawInput.replace(/\r\n/g, '\n').replace(/\u200e|\ufeff/g, '');
  const lines = normalized.split('\n');
  const exportMessages: TranscriptMessage[] = [];
  let current: TranscriptMessage | null = null;

  for (const line of lines) {
    const match = line.match(WHATSAPP_EXPORT_HEADER_REGEX);
    if (match) {
      if (current && current.text.trim()) exportMessages.push(current);
      current = {
        createdAtIso: parseBrDateTimeToIso(
          match[1],
          match[2],
          match[3],
          match[4],
          match[5],
          match[6],
        ),
        text: match[8] ?? '',
      };
    } else if (current) {
      current.text += `\n${line}`;
    }
  }
  if (current && current.text.trim()) {
    exportMessages.push(current);
  }

  if (exportMessages.length > 0) {
    return exportMessages;
  }

  // Fallback: free-form pasted text (split by blank lines if multiple URL blocks exist)
  const blocks = normalized
    .split(/\n\s*\n+/)
    .map((b) => b.trim())
    .filter(Boolean);
  if (blocks.length > 1) {
    return blocks.map((text) => ({ text, createdAtIso: fallbackDateIso }));
  }

  return normalized.trim() ? [{ text: normalized.trim(), createdAtIso: fallbackDateIso }] : [];
}

export interface ManualImportResult {
  totalMessages: number;
  detected: number;
  imported: number;
  duplicates: number;
  items: JobHistoryItem[];
}

export async function importManualJobsFromTranscript(params: {
  store: ConfigStore;
  rawText: string;
  channel: 'whatsapp' | 'telegram';
  targetName?: string;
  defaultDateIso?: string;
  maxAgeDays?: number;
  onStateChange?: () => void;
}): Promise<ManualImportResult> {
  const messages = splitWhatsAppExportOrRawText(params.rawText, params.defaultDateIso);
  let detected = 0;
  let duplicates = 0;
  const items: JobHistoryItem[] = [];

  for (const msg of messages) {
    const parsed = parseManualJobMessage(msg.text, params.store);
    if (!parsed) continue;
    detected += 1;

    const saved = await recordManualJobIfDetected({
      store: params.store,
      channel: params.channel,
      targetId: `import:${params.channel}`,
      targetName: params.targetName?.trim() || 'Importação Manual',
      rawText: msg.text,
      createdAtIso: msg.createdAtIso ?? params.defaultDateIso,
      dedupHours: 24 * 45,
      maxAgeDays: params.maxAgeDays,
    });
    if (saved) {
      items.push(saved);
    } else {
      duplicates += 1;
    }
  }

  if (items.length > 0) {
    params.onStateChange?.();
  }

  return {
    totalMessages: messages.length,
    detected,
    imported: items.length,
    duplicates,
    items,
  };
}
