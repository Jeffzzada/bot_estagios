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
  /\b(?:est[aá]gio|estagi[aá]ri[oa]|vaga|oportunidade|programa de est[aá]gio|trainee|bolsa|remunera[cç][aã]o|candidat|inscrev|inscri[cç]|processo seletivo|curr[ií]culo|home office|presencial|h[ií]brid[oa])\b/i;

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

export function parseManualJobMessage(
  rawText: string,
  store: ConfigStore,
  extraUrls: string[] = [],
): ParsedManualJob | null {
  const text = rawText.trim();
  if (!text || text.startsWith('!') || text.startsWith('/')) return null;
  if (BOT_MESSAGE_PREFIX_REGEX.test(text)) return null;

  const urls = extractExternalUrls(text, extraUrls);
  if (urls.length === 0) return null;

  const primaryUrl = urls[0];
  const hasJobSignal = JOB_SIGNAL_REGEX.test(text);
  const hasCareerUrl = CAREER_URL_HINT_REGEX.test(primaryUrl);
  if (!hasJobSignal && !hasCareerUrl) return null;

  const company = extractManualCompany(text, primaryUrl);
  const title = extractManualTitle(text, primaryUrl, company);
  const { locationLabel, modality } = extractManualLocation(text);
  const meta = extractJobMetadataFromText(text);
  const matchedCourses = detectManualCourses(text, store);

  const hash = createHash('sha1').update(normalizeText(primaryUrl)).digest('hex').slice(0, 16);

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
  onStateChange?: () => void;
}): Promise<JobHistoryItem | null> {
  const parsed = parseManualJobMessage(params.rawText, params.store, params.extraUrls);
  if (!parsed) return null;

  // Avoid duplicate manual records when the same link is reposted in multiple groups or within 12h
  const recent = params.store.getHistory(80);
  const existing = recent.find((item) => {
    if (item.jobKey === parsed.jobKey || normalizeText(item.url) === normalizeText(parsed.url)) {
      const ageMs = Date.now() - Date.parse(item.createdAt);
      return Number.isFinite(ageMs) && ageMs < 12 * 60 * 60 * 1000;
    }
    return false;
  });
  if (existing) return null;

  const channelLabel = params.channel === 'whatsapp' ? 'WhatsApp' : 'Telegram';
  const item: JobHistoryItem = {
    id: `manual-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    jobKey: parsed.jobKey,
    createdAt: new Date().toISOString(),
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
