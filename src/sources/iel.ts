import { RMS_CITIES } from '../config/presets.js';
import type { ScrapedJob, SearchSettings, WorkModality } from '../config/types.js';
import { extractJobMetadataFromText } from '../services/compensation.js';
import { formatBrlCurrency, normalizeText } from '../services/text-utils.js';
import { politeDelay } from './http.js';

const IEL_API_URL =
  'https://www.ielbahia.com.br/wp-content/themes/astra-child/controllers/getVagas.php';
const IEL_PORTAL_URL = 'https://www.ielbahia.com.br/portal-de-vagas/';

export interface IelCourseEntry {
  nomeCurso?: string | null;
  semestreMinimo?: number | null;
}

export interface IelLevelEntry {
  nivelNome?: string | null;
}

export interface IelJobRaw {
  numeroVaga?: number | string;
  codigoVaga?: string | null;
  tipoVaga?: string | null;
  modalidade?: string | null;
  tituloVaga?: string | null;
  cargo?: string | null;
  cidade?: string | null;
  empresa?: string | null;
  confidencial?: string | null;
  atividades?: string | null;
  preRequisitos?: string | null;
  requisitos?: string | null;
  beneficios?: string | null;
  linkVaga?: string | null;
  dataAtivacao?: string | null;
  dataFinal?: string | null;
  valor?: string | null;
  horario?: string | null;
  areaAtuacao?: string | null;
  vagaNivelCurso?: IelLevelEntry[] | null;
  vagaCurso?: IelCourseEntry[] | null;
}

interface IelApiResponse {
  status?: string | boolean | number;
  data?: {
    totalRegistros?: number;
    vagas?: IelJobRaw[];
  };
}

function titleCaseCity(raw: string): string {
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  if (cleaned !== cleaned.toUpperCase()) return cleaned;
  const lowercaseWords = new Set(['de', 'da', 'do', 'das', 'dos', 'e']);
  return cleaned
    .toLowerCase()
    .split(' ')
    .map((word, idx) =>
      idx > 0 && lowercaseWords.has(word)
        ? word
        : word.charAt(0).toUpperCase() + word.slice(1),
    )
    .join(' ');
}

function mapIelModality(raw?: string | null): WorkModality {
  const norm = normalizeText(raw ?? '');
  if (/\b(remoto|home office|teletrabalho|distancia)\b/.test(norm)) return 'remoto';
  if (/\bhibrido\b/.test(norm)) return 'hibrido';
  if (/\bpresencial\b/.test(norm)) return 'presencial';
  return 'nao_informado';
}

function formatIelStipend(raw?: string | null): string | undefined {
  const cleaned = (raw ?? '').replace(/\s+/g, ' ').trim();
  if (!cleaned || /a\s*combinar|n[aã]o\s*informad|sem\s*bolsa/i.test(cleaned)) {
    return undefined;
  }
  const normalizedNum = cleaned
    .replace(/R\$/gi, '')
    .replace(/\s+/g, '')
    .replace(/\./g, '')
    .replace(',', '.');
  const parsed = Number.parseFloat(normalizedNum);
  if (Number.isFinite(parsed) && parsed > 0) {
    return formatBrlCurrency(parsed);
  }
  return undefined;
}

function cleanIelCompany(raw: IelJobRaw): string {
  if (String(raw.confidencial ?? '').toUpperCase() === 'S') return '';
  const name = (raw.empresa ?? '').replace(/\s+/g, ' ').trim();
  if (!name || /^confidencial$/i.test(name) || /^empresa\s+confidencial$/i.test(name)) {
    return '';
  }
  return name;
}

const PRESERVED_ACRONYMS = new Set([
  'TI', 'CRM', 'ERP', 'IA', 'SQL', 'SAP', 'BI', 'RH', 'DP', 'UI', 'UX', 'HTML', 'CSS', 'API',
  'KPI', 'QA', 'GLP', 'PDF', 'PEIEX', 'SEBRAE', 'SENAI', 'SESI', 'IEL', 'FIEB', 'LGPD', 'TOTVS',
  'SGFO', 'MS', 'OKR', 'B2B', 'B2C', 'CLT', 'PCD', 'MKT', 'ADM', 'APEX', 'BA', 'SSA',
]);

function formatIelReadableText(raw: string): string {
  const cleaned = raw
    .replace(/\r?\n+/g, ' ')
    .replace(/[•|]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/\s+;/g, ';')
    .replace(/^[-–•\s]+/, '')
    .trim();
  if (!cleaned) return '';

  // Only convert if the text is predominantly ALL CAPS
  const letters = cleaned.match(/[A-Za-zÀ-ÿ]/g) ?? [];
  const upper = cleaned.match(/[A-ZÀ-Ý]/g) ?? [];
  if (letters.length === 0 || upper.length / letters.length < 0.75) {
    return cleaned;
  }

  const lower = cleaned.toLowerCase();
  const sentenceCased = lower.replace(/(^|[.!?;\n]\s+)([a-zà-ÿ])/g, (_, sep: string, ch: string) => {
    return `${sep}${ch.toUpperCase()}`;
  });
  return sentenceCased.replace(/\b([a-zà-ÿ]{2,6})\b/gi, (word) => {
    const up = word.toUpperCase();
    return PRESERVED_ACRONYMS.has(up) ? up : word;
  });
}

function titleCaseCourse(raw: string): string {
  const cleaned = raw
    .replace(/\s+/g, ' ')
    .replace(/^[-–•:\s]+|[-–•;.,:\s]+$/g, '')
    .trim();
  if (!cleaned) return '';
  if (cleaned !== cleaned.toUpperCase()) return cleaned;
  const lowerWords = new Set(['de', 'da', 'do', 'das', 'dos', 'e', 'em', 'na', 'no', 'para', 'com', 'ou']);
  return cleaned
    .toLowerCase()
    .split(' ')
    .map((word, idx) => {
      const up = word.toUpperCase();
      if (PRESERVED_ACRONYMS.has(up)) return up;
      if (idx > 0 && lowerWords.has(word)) return word;
      return word.charAt(0).toUpperCase() + word.slice(1);
    })
    .join(' ');
}

function simplifyIelCourseName(raw: string): string {
  return raw
    .replace(/\s+com\s+habilita[cç][aã]o\s+em\s+.*$/i, '')
    .replace(/\s*[-–]\s*[eê]nfase\s+em\s+.*$/i, '')
    .replace(/\s*[-–]\s*influ[eê]ncia\s+.*$/i, '')
    .replace(/\s+e\s+pol[ií]ticas\s+p[uú]blicas$/i, '')
    .replace(/\s+e\s+gest[aã]o\s+social$/i, '')
    .replace(/\s+e\s+social$/i, '')
    .replace(/\s+e\s+gest[aã]o\s+de\s+pessoas$/i, '')
    .replace(/\s+e\s+controladoria$/i, '')
    .replace(/\s+de\s+empresas$/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function extractIelDisplayCourses(
  raw: Pick<IelJobRaw, 'preRequisitos' | 'requisitos' | 'areaAtuacao'>,
  filteredCourses: string[],
): string[] {
  // 1. Prefer the human-written course list inside preRequisitos/requisitos (cleanest, avoids 20 degree variants)
  const reqText = `${raw.preRequisitos ?? ''}\n${raw.requisitos ?? ''}`;
  const reqMatch = reqText.match(
    /(?:cursando(?:\s+o)?|estudantes?\s+de|gradua[cç][aã]o)\s+(?:(?:o\s+)?ensino\s+superior|n[ií]vel\s+superior|curso\s+superior|gradua[cç][aã]o)?\s*(?:em|de)?\s*([^.;\n]{3,220})/i,
  );
  if (reqMatch?.[1]) {
    const cleanedSpan = reqMatch[1]
      .replace(/\b(?:a\s+partir(?:\s+do)?|do\s+\d+[º°o]|entre\s+o\s+\d+|no\s+\d+[º°o]|ou\s+[aá]reas?\s+correlatas?|ou\s+[aá]reas?\s+afins?|[aá]reas?\s+correlatas?|[aá]reas?\s+afins?|e\s+afins|e\s+correlat\w*)\b[\s\S]*$/i, '')
      // Shield " e " inside compound Brazilian degree names before splitting list items
      .replace(
        /\b(publicidade|controle|an[aá]lise|arquitetura|sanit[aá]ria|turismo|est[eé]tica|petr[oó]leo|comunica[cç][aã]o|marketing|produtor\w*|produ[cç][aã]o|gest[aã]o)\s+e\s+(propaganda|automa[cç][aã]o|desenvolvimento(?:\s+de\s+sistemas)?|urbanismo|ambiental|hotelaria|cosm[eé]tica|g[aá]s|marketing|comunica[cç][aã]o|publicidade|eventos|neg[oó]cios)\b/gi,
        '$1 __E__ $2',
      )
      .replace(/\s+(?:ou|e)\s+/gi, ', ')
      .replace(/__E__/g, 'e')
      .trim();
    const parts = cleanedSpan
      .split(',')
      .map((p) => titleCaseCourse(p))
      .filter((p) => p.length >= 2 && p.length <= 60 && !/^\d+[º°o]?\s*(?:ao|a|semestre|per[ií]odo)/i.test(p));
    const unique = [...new Set(parts)];
    if (unique.length > 0) {
      return unique.slice(0, 8);
    }
  }

  // 2. Fallback: simplified unique names from structured vagaCurso
  if (filteredCourses.length > 0) {
    const unique: string[] = [];
    const seen = new Set<string>();
    for (const c of filteredCourses) {
      const simplified = titleCaseCourse(simplifyIelCourseName(c));
      const key = normalizeText(simplified);
      if (!simplified || seen.has(key)) continue;
      seen.add(key);
      unique.push(simplified);
      if (unique.length >= 8) break;
    }
    if (unique.length > 0) return unique;
  }

  // 3. Last resort: areaAtuacao split cleanly
  if (raw.areaAtuacao?.trim()) {
    const areas = [
      ...new Set(
        raw.areaAtuacao
          .split(/[,;/]+/)
          .map((a) => titleCaseCourse(a))
          .filter(Boolean),
      ),
    ];
    if (areas.length > 0) return areas.slice(0, 6);
  }

  return [];
}

function cleanIelBenefits(raw?: string | null): string | undefined {
  const cleaned = (raw ?? '').replace(/\s+/g, ' ').replace(/^[-–\s/]+|[-–\s/]+$/g, '').trim();
  if (!cleaned || /^(?:n[aã]o\s+(?:informad|possui|h[aá])|nenhum|sem\s+benef)/i.test(cleaned)) {
    return undefined;
  }
  return cleaned;
}

function isHigherEducationEligible(levels: string[]): boolean {
  if (levels.length === 0) return true;
  return levels.some((lvl) =>
    /\b(graduacao|superior|tecnologo|bacharelado|licenciatura)\b/.test(normalizeText(lvl)),
  );
}

export function mapIelJob(
  raw: IelJobRaw,
  options?: { higherEducationOnly?: boolean },
): ScrapedJob | null {
  const id = String(raw.numeroVaga ?? raw.codigoVaga ?? '').trim();
  if (!id) return null;

  const tipoNorm = normalizeText(raw.tipoVaga ?? 'estagio');
  if (tipoNorm && !tipoNorm.includes('estagio')) {
    return null;
  }

  const levels = [
    ...new Set(
      (raw.vagaNivelCurso ?? [])
        .map((l) => (l.nivelNome ?? '').replace(/\s+/g, ' ').trim())
        .filter(Boolean),
    ),
  ];

  const higherOnly = options?.higherEducationOnly ?? true;
  const acceptsHigher = isHigherEducationEligible(levels);
  if (higherOnly && !acceptsHigher) {
    return null;
  }

  const rawTitle = (raw.tituloVaga ?? raw.cargo ?? raw.areaAtuacao ?? '').replace(/\s+/g, ' ').trim();
  const title = rawTitle
    ? /\b(?:est[aá]gio|oportunidade)\b/i.test(rawTitle)
      ? rawTitle
      : `Estágio — ${rawTitle}`
    : `Estágio IEL #${id}`;

  const city = titleCaseCity(raw.cidade ?? '');
  const state = 'BA';
  const modality = mapIelModality(raw.modalidade);
  const locationLabel =
    modality === 'remoto'
      ? city
        ? `Remoto (${city} - BA)`
        : 'Remoto'
      : city
        ? `${city} - BA`
        : 'Bahia';

  const rawCourses = [
    ...new Set(
      (raw.vagaCurso ?? [])
        .map((c) => (c.nomeCurso ?? '').replace(/\s+/g, ' ').trim())
        .filter(Boolean),
    ),
  ];
  // IEL sometimes attaches "TÉCNICO EM ..." entries to 100% GRADUAÇÃO jobs
  const courses =
    higherOnly && levels.length > 0
      ? rawCourses.filter((c) => !/^t[eé]cnico\s+em\b/i.test(c))
      : rawCourses;

  const reqParts: string[] = [];
  if (courses.length > 0) reqParts.push(`Cursos: ${courses.join(', ')}`);
  if (levels.length > 0) reqParts.push(`Nível: ${levels.join(', ')}`);
  if (raw.preRequisitos?.trim()) reqParts.push(raw.preRequisitos.trim());
  if (raw.requisitos?.trim()) reqParts.push(raw.requisitos.trim());
  const requirements = reqParts.join(' • ') || undefined;
  const displayCourses = extractIelDisplayCourses(raw, courses);

  const formattedActivities = raw.atividades ? formatIelReadableText(raw.atividades) : '';
  const areaText = raw.areaAtuacao ? formatIelReadableText(raw.areaAtuacao) : '';
  const description = formattedActivities || (areaText ? `Área: ${areaText}` : undefined);

  const fallbackMeta = extractJobMetadataFromText(`${description ?? ''}\n${requirements ?? ''}`);
  const benefits = cleanIelBenefits(raw.beneficios) ?? fallbackMeta.benefits;
  const schedule = raw.horario?.replace(/\s+/g, ' ').trim() || fallbackMeta.schedule;
  const stipend = formatIelStipend(raw.valor) ?? fallbackMeta.stipend;
  const url =
    raw.linkVaga?.trim() || `https://candidato.ielbahia.com.br/Login/Vaga?id=${encodeURIComponent(id)}`;

  return {
    source: 'iel',
    sourceLabel: 'IEL Bahia',
    externalId: id,
    title,
    company: cleanIelCompany(raw),
    city,
    state,
    locationLabel,
    modality,
    stipend,
    benefits,
    schedule,
    description,
    requirements,
    displayCourses: displayCourses.length > 0 ? displayCourses : undefined,
    url,
    publishedAt: raw.dataAtivacao ?? undefined,
    deadlineAt: raw.dataFinal ?? undefined,
  };
}

function resolveIelCities(search: SearchSettings): string[] {
  const enabledSet = new Set(search.enabledCityIds);
  const names = RMS_CITIES.filter((c) => enabledSet.has(c.id)).map((c) => c.name);
  for (const custom of search.customCities) {
    const trimmed = custom.trim();
    if (trimmed) names.push(trimmed);
  }
  return names.length > 0 ? [...new Set(names)] : ['Salvador'];
}

export async function scanIel(search: SearchSettings): Promise<ScrapedJob[]> {
  const cfg = search.sources.iel;
  if (!cfg?.enabled) return [];

  const cities = resolveIelCities(search);
  const maxPages = Math.max(1, Math.min(cfg.maxPagesPerCity || 2, 4));
  const pageSize = 30;
  const deduped = new Map<string, ScrapedJob>();

  for (const city of cities) {
    for (let page = 1; page <= maxPages; page += 1) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 18_000);
      try {
        const res = await fetch(IEL_API_URL, {
          method: 'POST',
          headers: {
            'user-agent':
              'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
            'content-type': 'application/json',
            referer: IEL_PORTAL_URL,
          },
          body: JSON.stringify({
            tipoVaga: 'Estágio',
            cidade: city,
            tamanhoPagina: pageSize,
            pagina: page,
          }),
          signal: controller.signal,
        });
        if (!res.ok) {
          throw new Error(`IEL Bahia HTTP ${res.status} (${city})`);
        }
        const json = (await res.json()) as IelApiResponse;
        const vagas = Array.isArray(json.data?.vagas) ? json.data.vagas : [];
        const total = Number(json.data?.totalRegistros ?? vagas.length);

        for (const raw of vagas) {
          const mapped = mapIelJob(raw, { higherEducationOnly: cfg.higherEducationOnly });
          if (mapped) deduped.set(mapped.externalId, mapped);
        }

        if (vagas.length === 0 || page * pageSize >= total) {
          break;
        }
        await politeDelay(250, 500);
      } finally {
        clearTimeout(timeout);
      }
    }
    await politeDelay(200, 450);
  }

  return [...deduped.values()];
}
