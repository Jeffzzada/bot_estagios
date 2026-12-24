import { createHash } from 'node:crypto';
import { load } from 'cheerio';
import { COURSE_PRESETS, RMS_CITIES } from '../config/presets.js';
import type { ConfigStore } from '../config/store.js';
import type { JobHistoryItem, MatchedJob, ScrapedJob, WorkModality } from '../config/types.js';
import {
  extractEmpregareIdFromUrl,
  normalizeEmpregareStipend,
  parseEmpregareDetailHtml,
} from '../sources/empregare.js';
import { fetchText } from '../sources/http.js';
import { extractJobMetadataFromText } from './compensation.js';
import { decorateMatchedJob } from './formatter.js';
import { emitRuntimeLog } from './runtime-monitor.js';
import {
  formatBrlCurrency,
  hasWholePhrase,
  matchesKeywordSafely,
  normalizeText,
  stripHtml,
  truncateText,
} from './text-utils.js';

const URL_REGEX = /https?:\/\/[^\s"'<>)]+/gi;
const IGNORED_CHAT_URL_REGEX = /^https?:\/\/(?:www\.)?(?:t\.me|telegram\.me|chat\.whatsapp\.com|wa\.me)\//i;

const JOB_SIGNAL_REGEX =
  /(?:^|\s)#(?:est[aá]gios?|vagas?|manual)\b|\b(?:est[aá]gios?|estagi[aá]ri[oa]s?|vagas?|oportunidades?|programas? de est[aá]gios?|trainee|bolsa|remunera[cç][aã]o|candidat|inscrev|inscri[cç]|processo seletivo|curr[ií]culo|home office|presencial|h[ií]brid[oa])\b/i;

const CAREER_URL_HINT_REGEX =
  /(?:gupy\.io|ciee\.org\.br|nube\.com\.br|superestagios\.com\.br|ielbahia\.com\.br|empregare\.com|linkedin\.com\/(?:comm\/)?jobs|vagas\.com|kenoby|solides|lever\.co|greenhouse\.io|workday|myworkdayjobs|successfactors|carreiras|trabalheconosco|talentos|recrutamento|estagio|vaga|job|career|recruit)/i;

const JOB_PORTAL_HOSTS = new Set([
  'empregare',
  'gupy',
  'ciee',
  'nube',
  'linkedin',
  'superestagios',
  'ielbahia',
  'vagas',
  'indeed',
  'infojobs',
  'catho',
  'solides',
  'kenoby',
  'burh',
  'abler',
  'pandape',
  'glassdoor',
]);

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
    if (!candidate || candidate.length < 2 || JOB_PORTAL_HOSTS.has(candidate)) return '';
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
    .replace(/^[\p{Emoji_Presentation}\p{Extended_Pictographic}\uFE0F\s🎓🏢📍💰🎁🕒📝🔗📢🚨⚡🔥📌✅•\-*]+/u, '')
    .replace(/[*_~`]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

const GENERIC_OPENER_LINE_REGEX =
  /^(?:(?:aten[cç][aã]o|ol[aá]|oi|bom\s+dia|boa\s+tarde|boa\s+noite|pessoal|galera|rede)[\s,!.:-]*|(?:estamos\s+contratando|venha\s+fazer\s+parte(?:\s+do\s+nosso\s+time)?|temos\s+vagas?|vagas?\s+(?:abertas?|dispon[ií]veis?|urgentes?)|oportunidades?(?:\s+de\s+est[aá]gio)?|nova\s+vaga|vaga\s+de\s+est[aá]gio|vaga\s+em\s+aberto)[\s!.:-]*)$/i;

const METADATA_FIELD_LINE_REGEX =
  /^(?:empresa|contratante|institui[cç][aã]o|local(?:iza[cç][aã]o)?|cidade|modalidade|bolsa(?:\s*aux[ií]lio)?|sal[aá]rio|remunera[cç][aã]o|benef[ií]cios?|hor[aá]rio|carga\s+hor[aá]ria|jornada|turno|requisitos?|atividades?|cursos?(?:\s+aceitos)?|candidatar-?se|inscri[cç][aã]o|contato|link|acesse|e-?mail|whatsapp)\s*:/i;

function extractManualTitle(text: string, primaryUrl: string, company: string): string {
  const labeledMatch = text.match(
    /(?:^|\n)\s*(?:[\p{Emoji_Presentation}\p{Extended_Pictographic}\uFE0F\s*-]*)?(?:t[ií]tulo|vaga|cargo)\s*:\s*([^\n]{3,120})/iu,
  );
  if (labeledMatch?.[1]) {
    const cleanedLabel = cleanLine(labeledMatch[1]);
    if (cleanedLabel.length >= 3 && !GENERIC_OPENER_LINE_REGEX.test(cleanedLabel)) {
      return truncateText(cleanedLabel, 120);
    }
  }

  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  // First pass: skip generic opener greetings/hype lines, hashtag-only lines, and labeled metadata lines
  for (const line of lines) {
    const withoutUrls = line.replace(URL_REGEX, '').trim();
    const cleaned = cleanLine(withoutUrls);
    if (cleaned.length < 4) continue;
    if (/^(?:#\S+\s*)+$/.test(cleaned)) continue;
    if (GENERIC_OPENER_LINE_REGEX.test(cleaned)) continue;
    if (METADATA_FIELD_LINE_REGEX.test(cleaned)) continue;
    if (/^(?:link|acesse|candidatar-?se|inscri[cç][oõ]es)\s*:?$/i.test(cleaned)) continue;
    return truncateText(cleaned, 120);
  }

  // Fallback pass: accept any non-trivial first line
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
  const match = text.match(
    /(?:^|\n)\s*(?:🏢\s*)?\*?(?:empresa|contratante|institui[cç][aã]o)\s*:\*?\s*([^\n]{2,80})/i,
  );
  if (match) {
    return cleanLine(match[1]);
  }
  return inferCompanyFromUrl(primaryUrl);
}

export interface ExtractedApplicationContacts {
  emails: string[];
  emailSubject?: string;
  whatsapps: Array<{ display: string; url: string }>;
  explicitInstruction?: string;
}

function formatBrPhoneDisplay(ddd: string, part1: string, part2: string): string {
  return `(${ddd}) ${part1}-${part2}`;
}

export function extractApplicationContactsFromText(rawText: string): ExtractedApplicationContacts {
  const emails = [
    ...new Set(
      (rawText.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g) ?? []).map((e) =>
        e.replace(/[.,;:!?)]+$/, '').trim().toLowerCase(),
      ),
    ),
  ];

  let emailSubject: string | undefined;
  const subjectMatch = rawText.match(
    /(?:(?:com\s+(?:o\s+)?|no\s+|colocar\s+no\s+|t[ií]tulo\s*(?:do\s+e-?mail)?\s*)?assunto)\s*(?:do\s+e-?mail\s*)?(?:[:\-–]|como\s*:?)\s*["“'«]?([^"”'»\n.;]{2,80})["”'»]?/i,
  );
  if (subjectMatch?.[1]) {
    const cleanedSubj = subjectMatch[1].replace(/["”'».,;:!]+$/g, '').trim();
    if (cleanedSubj.length >= 2) {
      emailSubject = cleanedSubj;
    }
  }

  const whatsapps: Array<{ display: string; url: string }> = [];
  const seenWaDigits = new Set<string>();

  const pushWaNumber = (digitsRaw: string, preferredUrl?: string) => {
    let digits = digitsRaw.replace(/\D/g, '');
    if (digits.startsWith('0') && digits.length >= 11) {
      digits = digits.slice(1);
    }
    if (digits.length === 10 || digits.length === 11) {
      digits = `55${digits}`;
    }
    if (digits.length < 12 || digits.length > 13 || !digits.startsWith('55')) return;
    if (seenWaDigits.has(digits)) return;
    seenWaDigits.add(digits);

    const local = digits.slice(2);
    const ddd = local.slice(0, 2);
    const rest = local.slice(2);
    const display =
      rest.length === 9
        ? formatBrPhoneDisplay(ddd, rest.slice(0, 5), rest.slice(5))
        : formatBrPhoneDisplay(ddd, rest.slice(0, 4), rest.slice(4));
    const url = preferredUrl || `https://wa.me/${digits}`;
    whatsapps.push({ display, url });
  };

  // 1. Explicit wa.me / api.whatsapp.com links
  const waUrlMatches =
    rawText.match(/https?:\/\/(?:wa\.me\/[\d+]+[^\s"'<>)]*|api\.whatsapp\.com\/send\?[^\s"'<>)]*)/gi) ??
    [];
  for (const rawWaUrl of waUrlMatches) {
    const cleanWaUrl = rawWaUrl.replace(/[.,;:!?)]+$/, '');
    const waMeDigits = /wa\.me\/(\+?\d{10,15})/i.exec(cleanWaUrl)?.[1];
    const apiPhoneDigits = /[?&]phone=(\+?\d{10,15})/i.exec(cleanWaUrl)?.[1];
    const digits = waMeDigits || apiPhoneDigits;
    if (digits) {
      pushWaNumber(digits, cleanWaUrl);
    }
  }

  // 2. Formatted Brazilian phone numbers: (71) 99999-8888, 71 9 9999-8888, +55 71 99999-8888
  const phoneRegex = /(?:\+?55[\s.-]*)?\(?([1-9]\d)\)?[\s.-]+(9[\s.-]?\d{4}|\d{4})[\s.-]?(\d{4})\b/g;
  for (const m of rawText.matchAll(phoneRegex)) {
    const ddd = m[1];
    const p1 = m[2].replace(/\D/g, '');
    const p2 = m[3].replace(/\D/g, '');
    pushWaNumber(`${ddd}${p1}${p2}`);
  }

  // 3. Compact 11-digit mobile right after WhatsApp/telefone keywords
  const compactRegex =
    /(?:whatsapp|wpp|zap|telefone|contato|fone|n[uú]mero)\s*[:\-–]?\s*(?:\+?55)?([1-9]\d)(9\d{4})(\d{4})\b/gi;
  for (const m of rawText.matchAll(compactRegex)) {
    pushWaNumber(`${m[1]}${m[2]}${m[3]}`);
  }

  let explicitInstruction: string | undefined;
  const instrMatch = rawText.match(
    /(?:^|\n)\s*(?:🔗\s*)?\*?(?:candidatar-?se|inscri[cç][aã]o|como\s+se\s+candidatar)\s*:\*?\s*([^\n]{4,160})/i,
  );
  if (instrMatch?.[1]) {
    explicitInstruction = cleanLine(instrMatch[1]);
  }

  return {
    emails,
    emailSubject,
    whatsapps,
    explicitInstruction,
  };
}

export function formatApplicationContacts(contacts: ExtractedApplicationContacts): string | undefined {
  const parts: string[] = [];
  if (contacts.emails.length > 0) {
    const emailStr = contacts.emails.slice(0, 2).join(' ou ');
    parts.push(
      contacts.emailSubject
        ? `E-mail: ${emailStr} (Assunto: ${contacts.emailSubject})`
        : `E-mail: ${emailStr}`,
    );
  }
  if (contacts.whatsapps.length > 0) {
    const waStr = contacts.whatsapps
      .slice(0, 2)
      .map((w) => `${w.display} (${w.url})`)
      .join(' ou ');
    parts.push(`WhatsApp: ${waStr}`);
  }
  if (parts.length > 0) {
    return parts.join(' | ');
  }
  return contacts.explicitInstruction || undefined;
}

function buildCleanManualSummary(userNotes: string, title: string): string | undefined {
  const normTitle = normalizeText(title);
  const lines = userNotes
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const kept: string[] = [];
  for (const rawLine of lines) {
    const cleaned = cleanLine(rawLine);
    if (!cleaned || cleaned.length < 4) continue;
    if (/^(?:#\S+\s*)+$/.test(cleaned)) continue;
    if (GENERIC_OPENER_LINE_REGEX.test(cleaned)) continue;
    if (normalizeText(cleaned) === normTitle) continue;
    if (/^(?:t[ií]tulo|vaga|cargo|empresa|contratante|institui[cç][aã]o|local(?:iza[cç][aã]o)?|cidade|modalidade|bolsa(?:\s*aux[ií]lio)?|sal[aá]rio|remunera[cç][aã]o|benef[ií]cios?|hor[aá]rio|carga\s+hor[aá]ria|candidatar-?se|inscri[cç][aã]o|cursos?)\s*:/i.test(cleaned)) {
      continue;
    }
    if (/^(?:requisitos?|atividades?)\s*:/i.test(cleaned)) {
      const val = cleaned.replace(/^[^:]+:\s*/, '').trim();
      if (val.length >= 4) kept.push(val);
      continue;
    }
    // Strip trailing hashtags embedded at the end of a line
    const withoutTags = cleaned.replace(/(?:\s+#[A-Za-zÀ-ÿ0-9_]+)+\s*$/g, '').trim();
    if (withoutTags.length >= 4) {
      kept.push(withoutTags);
    }
  }

  const joined = kept.join(' • ').trim();
  return joined || (userNotes.trim() || undefined);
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

export interface AddJobCommandOptions {
  channel: 'all' | 'whatsapp' | 'telegram';
  previewOnly: boolean;
  force: boolean;
  sendToSameChat: boolean;
  urls: string[];
  cleanedBody: string;
}

/**
 * Parses leading flags for `!addvaga` / `/addvaga` (e.g. `wa`, `tg`, `previa`, `forcar`, `aqui`)
 * and extracts one or multiple URLs plus any optional user text.
 */
export function parseAddJobCommandInput(rawArg: string): AddJobCommandOptions {
  let channel: 'all' | 'whatsapp' | 'telegram' = 'all';
  let previewOnly = false;
  let force = false;
  let sendToSameChat = false;

  const lines = rawArg.replace(/\r\n/g, '\n').split('\n');
  const firstTokens = (lines[0] ?? '').trim().split(/\s+/).filter(Boolean);
  let consumed = 0;

  for (const token of firstTokens) {
    if (/^https?:\/\//i.test(token)) break;
    const norm = normalizeText(token);
    if (norm === 'wa' || norm === 'whatsapp' || norm === 'wpp' || norm === 'zap') {
      channel = 'whatsapp';
      consumed += 1;
      continue;
    }
    if (norm === 'tg' || norm === 'telegram') {
      channel = 'telegram';
      consumed += 1;
      continue;
    }
    if (norm === 'previa' || norm === 'preview' || norm === 'testar' || norm === 'teste') {
      previewOnly = true;
      consumed += 1;
      continue;
    }
    if (norm === 'forcar' || norm === 'force' || norm === 'repetir') {
      force = true;
      consumed += 1;
      continue;
    }
    if (norm === 'aqui' || norm === 'dm' || norm === 'pv') {
      sendToSameChat = true;
      if (channel === 'all') channel = 'whatsapp';
      consumed += 1;
      continue;
    }
    break;
  }

  const remainingFirstLine = firstTokens.slice(consumed).join(' ');
  const cleanedBody = [remainingFirstLine, ...lines.slice(1)]
    .join('\n')
    .trim();
  const urls = extractExternalUrls(cleanedBody);

  return {
    channel,
    previewOnly,
    force,
    sendToSameChat,
    urls,
    cleanedBody,
  };
}

function detectManualPlatform(urlStr: string): {
  sourceLabel: string;
  canonicalKey?: string;
  externalId?: string;
} {
  if (!urlStr) return { sourceLabel: 'Envio Manual' };
  try {
    const parsed = new URL(urlStr);
    const host = parsed.hostname.toLowerCase();

    if (host.includes('empregare.com')) {
      const id = extractEmpregareIdFromUrl(urlStr);
      return {
        sourceLabel: 'Empregare (Manual)',
        canonicalKey: id ? `empregare:${id}` : undefined,
        externalId: id ?? undefined,
      };
    }
    if (host.includes('gupy.io')) {
      const m = parsed.pathname.match(/\/jobs?\/(\d+)/i);
      return {
        sourceLabel: 'Gupy (Manual)',
        canonicalKey: m?.[1] ? `gupy:${m[1]}` : undefined,
        externalId: m?.[1],
      };
    }
    if (host.includes('ciee.org.br')) {
      const id = parsed.searchParams.get('codigoVaga');
      return {
        sourceLabel: 'CIEE (Manual)',
        canonicalKey: id ? `ciee:${id}` : undefined,
        externalId: id ?? undefined,
      };
    }
    if (host.includes('superestagios.com.br')) {
      const m = parsed.pathname.match(/\/vaga\/(\d+)/i);
      return {
        sourceLabel: 'Super Estágios (Manual)',
        canonicalKey: m?.[1] ? `superestagios:${m[1]}` : undefined,
        externalId: m?.[1],
      };
    }
    if (host.includes('ielbahia.com.br')) {
      const id = parsed.searchParams.get('id');
      return {
        sourceLabel: 'IEL Bahia (Manual)',
        canonicalKey: id ? `iel:${id}` : undefined,
        externalId: id ?? undefined,
      };
    }
    if (host.includes('nube.com.br')) {
      return { sourceLabel: 'Nube (Manual)' };
    }
    if (host.includes('linkedin.com')) {
      const m = parsed.pathname.match(/\/jobs\/view\/(?:[^/]*-)?(\d{6,14})/i);
      return {
        sourceLabel: 'LinkedIn (Manual)',
        canonicalKey: m?.[1] ? `linkedin:${m[1]}` : undefined,
        externalId: m?.[1],
      };
    }
    return { sourceLabel: 'Envio Manual' };
  } catch {
    return { sourceLabel: 'Envio Manual' };
  }
}

interface ScrapedManualPage {
  title?: string;
  company?: string;
  city?: string;
  state?: string;
  locationLabel?: string;
  modality?: WorkModality;
  stipend?: string;
  benefits?: string;
  schedule?: string;
  description?: string;
  requirements?: string;
  url?: string;
  externalId?: string;
}

function cleanGenericPageTitle(raw?: string): string | undefined {
  const cleaned = (raw ?? '')
    .replace(/\s+/g, ' ')
    .replace(/\s*[|\-–]\s*(?:EMPREGARE\.com|Gupy|LinkedIn|CIEE|Nube|Super Est[aá]gios|Vagas\.com|Indeed|Glassdoor|InfoJobs).*$/i, '')
    .replace(/^Vaga(?:\s+de)?\s+/i, '')
    .trim();
  if (!cleaned || cleaned.length < 3) return undefined;
  if (/^(?:login|entrar|acesso negado|404|p[aá]gina n[aã]o encontrada|just a moment|cloudflare)/i.test(cleaned)) {
    return undefined;
  }
  return cleaned;
}

function extractGenericJobPostingSalary(baseSalary: unknown): string | undefined {
  if (!baseSalary || typeof baseSalary !== 'object') return undefined;
  const obj = baseSalary as Record<string, unknown>;
  const valNode = (obj.value ?? obj) as Record<string, unknown>;
  const single = Number(valNode.value);
  const minVal = Number(valNode.minValue);
  const maxVal = Number(valNode.maxValue);
  if (Number.isFinite(minVal) && Number.isFinite(maxVal) && maxVal >= 50) {
    if (minVal >= 50 && minVal !== maxVal) {
      return `${formatBrlCurrency(minVal)} a ${formatBrlCurrency(maxVal)}`;
    }
    return formatBrlCurrency(maxVal);
  }
  if (Number.isFinite(single) && single >= 50 && single <= 20_000) {
    return formatBrlCurrency(single);
  }
  return undefined;
}

export function parseGenericJobPageHtml(html: string, pageUrl: string): ScrapedManualPage {
  if (/empregare\.com/i.test(pageUrl)) {
    return parseEmpregareDetailHtml(html, pageUrl);
  }

  const $ = load(html);
  const out: ScrapedManualPage = {
    url: $('link[rel="canonical"]').attr('href')?.trim() || pageUrl,
  };

  // 1. Standard Schema.org JobPosting JSON-LD (Gupy, LinkedIn, Vagas.com, Sólides, etc.)
  $('script[type="application/ld+json"]').each((_, el) => {
    if (out.title && out.description) return;
    const raw = $(el).html()?.trim();
    if (!raw) return;
    try {
      const parsed = JSON.parse(raw) as unknown;
      const nodes = Array.isArray(parsed) ? parsed : [parsed];
      for (const node of nodes) {
        if (!node || typeof node !== 'object') continue;
        const rec = node as Record<string, unknown>;
        if (rec['@type'] !== 'JobPosting') continue;

        if (typeof rec.title === 'string' && rec.title.trim()) {
          out.title = rec.title.trim();
        }
        const org = rec.hiringOrganization as Record<string, unknown> | undefined;
        if (typeof org?.name === 'string' && org.name.trim()) {
          out.company = org.name.trim();
        }
        const sal = extractGenericJobPostingSalary(rec.baseSalary);
        if (sal) out.stipend = sal;
        if (typeof rec.jobBenefits === 'string' && rec.jobBenefits.trim()) {
          out.benefits = rec.jobBenefits.replace(/\s+/g, ' ').trim();
        }
        if (typeof rec.jobLocationType === 'string' && /telecommute/i.test(rec.jobLocationType)) {
          out.modality = 'remoto';
        }
        const locs = Array.isArray(rec.jobLocation)
          ? rec.jobLocation
          : rec.jobLocation
            ? [rec.jobLocation]
            : [];
        for (const loc of locs) {
          if (!loc || typeof loc !== 'object') continue;
          const addr = (loc as Record<string, unknown>).address as Record<string, unknown> | undefined;
          if (!addr) continue;
          const city = typeof addr.addressLocality === 'string' ? addr.addressLocality.trim() : '';
          const state = typeof addr.addressRegion === 'string' ? addr.addressRegion.trim().toUpperCase() : '';
          if (city || state) {
            out.city = city;
            out.state = state;
            out.locationLabel = city && state ? `${city} - ${state}` : city || state;
            break;
          }
        }
        if (typeof rec.description === 'string' && rec.description.trim()) {
          out.description = stripHtml(rec.description).slice(0, 2200);
        }
        if (typeof rec.url === 'string' && /^https?:\/\//i.test(rec.url)) {
          out.url = rec.url.trim();
        }
      }
    } catch {
      // Ignore malformed JSON-LD blocks
    }
  });

  // 2. Fallback to OpenGraph / H1 / <title> + body text metadata
  if (!out.title) {
    out.title =
      cleanGenericPageTitle($('h1').first().text()) ||
      cleanGenericPageTitle($('meta[property="og:title"]').attr('content')) ||
      cleanGenericPageTitle($('title').first().text());
  }

  const ogDesc =
    $('meta[property="og:description"]').attr('content')?.trim() ||
    $('meta[name="description"]').attr('content')?.trim() ||
    '';

  $('script, style, nav, footer').remove();
  const bodyText = ($('main').text() || $('body').text())
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, 5000);

  const combinedText = [out.title, out.description, ogDesc, bodyText].filter(Boolean).join('\n');
  const meta = extractJobMetadataFromText(combinedText);
  if (!out.stipend) {
    out.stipend = normalizeEmpregareStipend(ogDesc) ?? meta.stipend;
  }
  if (!out.benefits && meta.benefits) out.benefits = meta.benefits;
  if (!out.schedule && meta.schedule) out.schedule = meta.schedule;
  if (!out.description && ogDesc) out.description = ogDesc.slice(0, 1200);

  if (!out.locationLabel || !out.modality || out.modality === 'nao_informado') {
    const loc = extractManualLocation(combinedText);
    if (!out.modality || out.modality === 'nao_informado') {
      out.modality = loc.modality;
    }
    if (!out.locationLabel && loc.locationLabel !== 'Postada manualmente') {
      out.locationLabel = loc.locationLabel;
    }
  }

  return out;
}

export interface BuiltManualJobResult {
  job: MatchedJob;
  fetchedFromLink: boolean;
  fetchWarning?: string;
}

/**
 * Builds a fully formatted MatchedJob from a manual link and/or text by fetching and parsing
 * the target job page (Empregare, Gupy, LinkedIn, or any Schema.org JobPosting/HTML page)
 * and merging any optional notes provided by the admin.
 */
export async function buildManualMatchedJobFromInput(params: {
  rawText: string;
  urlOverride?: string;
  store: ConfigStore;
  fetchLink?: boolean;
  sourceOrigin?: 'link' | 'text' | 'image';
}): Promise<BuiltManualJobResult> {
  const cfg = params.store.getConfig();
  const urls = params.urlOverride ? [params.urlOverride] : extractExternalUrls(params.rawText);
  const primaryUrl = urls[0] ?? '';

  // Text typed by the user excluding URLs
  const userNotes = params.rawText.replace(URL_REGEX, '').trim();
  const hasUserText = userNotes.length >= 3;

  let scrapedPage: ScrapedManualPage | null = null;
  let fetchedFromLink = false;
  let fetchWarning: string | undefined;

  if (primaryUrl && params.fetchLink !== false) {
    try {
      const res = await fetchText(primaryUrl, { timeoutMs: 12_000 });
      if (res.ok && res.text) {
        const finalUrl = res.finalUrl || primaryUrl;
        scrapedPage = parseGenericJobPageHtml(res.text, finalUrl);
        if (scrapedPage.title || scrapedPage.description || scrapedPage.company) {
          fetchedFromLink = true;
        } else {
          fetchWarning = 'A página não expôs metadados legíveis; usei o texto/link informado.';
        }
      } else {
        fetchWarning = `Não foi possível ler a página (HTTP ${res.status}); usei o texto/link informado.`;
      }
    } catch (error) {
      fetchWarning = `Falha ao abrir o link (${(error as Error).message}); usei o texto/link informado.`;
    }
  }

  const scrapedLinkUrl = scrapedPage?.url || primaryUrl || '';
  const contacts = extractApplicationContactsFromText(
    [params.rawText, scrapedPage?.description, scrapedPage?.requirements].filter(Boolean).join('\n'),
  );
  const formattedContacts = formatApplicationContacts(contacts);
  const isSocialPostUrl =
    /^https?:\/\/(?:www\.|br\.)?(?:linkedin\.com\/(?:posts|feed\/update)|instagram\.com|facebook\.com|x\.com|twitter\.com)/i.test(
      scrapedLinkUrl,
    );

  // Never fall back to "https://t.me": prefer real job URL, direct email/WhatsApp contact, or clear instruction
  let finalApplyTarget: string;
  if (scrapedLinkUrl && !isSocialPostUrl) {
    finalApplyTarget = scrapedLinkUrl;
  } else if (formattedContacts && scrapedLinkUrl && isSocialPostUrl) {
    finalApplyTarget = `${formattedContacts} • Post: ${scrapedLinkUrl}`;
  } else if (formattedContacts) {
    finalApplyTarget = formattedContacts;
  } else if (scrapedLinkUrl) {
    finalApplyTarget = scrapedLinkUrl;
  } else {
    finalApplyTarget = 'Ver instruções na descrição';
  }

  const platform = detectManualPlatform(scrapedLinkUrl);
  const sourceLabel =
    params.sourceOrigin === 'image'
      ? platform.sourceLabel !== 'Envio Manual'
        ? platform.sourceLabel
        : 'Vaga via Imagem (Manual)'
      : platform.sourceLabel !== 'Envio Manual'
        ? platform.sourceLabel
        : params.sourceOrigin === 'text' || (!scrapedLinkUrl && hasUserText)
          ? 'Vaga via Texto (Manual)'
          : 'Envio Manual';

  const explicitCompanyMatch = userNotes.match(
    /(?:^|\n)\s*(?:🏢\s*)?\*?(?:empresa|contratante|institui[cç][aã]o)\s*:\*?\s*([^\n]{2,80})/i,
  );
  const explicitTitleMatch = userNotes.match(
    /(?:^|\n)\s*(?:🎓\s*)?\*?(?:t[ií]tulo|vaga|cargo)\s*:\*?\s*([^\n]{2,120})/i,
  );

  const company =
    (explicitCompanyMatch ? cleanLine(explicitCompanyMatch[1]) : '') ||
    scrapedPage?.company ||
    inferCompanyFromUrl(scrapedLinkUrl);

  const userFirstLine = hasUserText ? extractManualTitle(userNotes, '', '') : '';
  const isGenericFallbackTitle = /^Vaga de Estágio/i.test(userFirstLine);

  const title =
    (explicitTitleMatch ? cleanLine(explicitTitleMatch[1]) : '') ||
    scrapedPage?.title ||
    (!isGenericFallbackTitle && userFirstLine ? userFirstLine : '') ||
    extractManualTitle(params.rawText, scrapedLinkUrl, company);

  const userMeta = hasUserText ? extractJobMetadataFromText(userNotes) : {};
  const userLoc = hasUserText ? extractManualLocation(userNotes) : null;

  const modality: WorkModality =
    userLoc && userLoc.modality !== 'nao_informado'
      ? userLoc.modality
      : scrapedPage?.modality && scrapedPage.modality !== 'nao_informado'
        ? scrapedPage.modality
        : 'nao_informado';

  const locationLabel =
    (userLoc && userLoc.locationLabel !== 'Postada manualmente' ? userLoc.locationLabel : '') ||
    scrapedPage?.locationLabel ||
    (modality === 'remoto' ? 'Remoto' : 'Salvador / RMS');

  const city =
    scrapedPage?.city ||
    (locationLabel.includes(' - ') ? locationLabel.split(' - ')[0].trim() : '');
  const state =
    scrapedPage?.state ||
    (locationLabel.includes(' - ') ? locationLabel.split(' - ')[1].trim() : 'BA');

  const stipend = userMeta.stipend || scrapedPage?.stipend;
  const benefits = userMeta.benefits || scrapedPage?.benefits;
  const schedule = userMeta.schedule || scrapedPage?.schedule;
  const description =
    scrapedPage?.description || (hasUserText ? buildCleanManualSummary(userNotes, title) : undefined);
  const requirements = scrapedPage?.requirements;

  const courseDetectionSource = [title, requirements, description, userNotes]
    .filter(Boolean)
    .join('\n');
  const detectedCourses = detectManualCourses(courseDetectionSource, params.store);
  const matchedCourses =
    detectedCourses.length === 1 && detectedCourses[0] === 'Divulgação Manual'
      ? ['Envio Manual']
      : detectedCourses;

  const dedupSeed = scrapedLinkUrl || formattedContacts || params.rawText;
  const externalId =
    platform.externalId ||
    scrapedPage?.externalId ||
    createHash('sha1').update(normalizeText(dedupSeed)).digest('hex').slice(0, 16);

  const jobKey =
    platform.canonicalKey ||
    (scrapedPage?.externalId && /empregare\.com/i.test(scrapedLinkUrl)
      ? `empregare:${scrapedPage.externalId}`
      : `manual:${externalId}`);

  const scraped: ScrapedJob = {
    source: 'manual',
    sourceLabel,
    externalId,
    title: truncateText(title, 120),
    company,
    city,
    state,
    locationLabel,
    modality,
    stipend,
    benefits,
    schedule,
    description,
    requirements,
    url: finalApplyTarget,
  };

  const job = decorateMatchedJob(
    scraped,
    {
      jobKey,
      matchedCourses,
      matchedCity: city || locationLabel,
      matchReason:
        params.sourceOrigin === 'image'
          ? 'Adicionada manualmente via leitura de imagem'
          : fetchedFromLink
            ? `Adicionada manualmente via link (${sourceLabel})`
            : 'Adicionada manualmente pelo administrador',
    },
    cfg.dispatch.template,
    cfg.dispatch.telegramLinkLabel,
    { showMissingCompensation: cfg.dispatch.showMissingCompensation },
  );

  return {
    job,
    fetchedFromLink,
    fetchWarning,
  };
}
