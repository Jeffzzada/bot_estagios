import { load } from 'cheerio';
import type { ScrapedJob, SearchSettings, WorkModality } from '../config/types.js';
import { extractJobMetadataFromText } from '../services/compensation.js';
import { formatBrlCurrency, normalizeText, stripHtml } from '../services/text-utils.js';
import { fetchJson, fetchText, politeDelay } from './http.js';

const EMPREGARE_API_BASE = 'https://www.empregare.com/api/pt-br/vagas/buscar-novo';
const EMPREGARE_SITE_BASE = 'https://www.empregare.com';

export interface EmpregareJobRaw {
  id?: number | string;
  url?: string | null;
  titulo?: string | null;
  chamada?: string | null;
  salario?: string | null;
  nivel?: string | null;
  empresa?: string | null;
  trabalhoRemoto?: string | null;
  trabalhoRemotoTexto?: string | null;
  recrutamentoCego?: string | boolean | null;
  cidades?: string[] | null;
  dataCadastro?: string | null;
  dataExpiracao?: string | null;
  status?: string | null;
}

interface EmpregareSearchResponse {
  sucesso?: boolean;
  model?: {
    totalVagas?: number;
    totalRegistro?: number;
    pagina?: number;
    itensPagina?: number;
    totalPaginas?: number;
    dados?: EmpregareJobRaw[];
  };
}

export interface EmpregareDetailData {
  externalId?: string;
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
  publishedAt?: string;
  deadlineAt?: string;
  url?: string;
}

export function extractEmpregareIdFromUrl(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    if (!parsed.hostname.toLowerCase().includes('empregare.com')) {
      return null;
    }
    const slugMatch = parsed.pathname.match(/_(\d{4,12})(?:\/|$)/);
    if (slugMatch?.[1]) return slugMatch[1];

    const shortMatch = parsed.pathname.match(/^\/(?:(?:pt-br|en-us|es-cl)\/)?v(\d{4,12})(?:\/|$)/i);
    if (shortMatch?.[1]) return shortMatch[1];

    return null;
  } catch {
    return null;
  }
}

export function normalizeEmpregareUrl(rawUrl?: string | null, id?: number | string): string {
  const trimmed = (rawUrl ?? '').trim();
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      parsed.searchParams.delete('confirmar');
      return parsed.toString();
    } catch {
      return trimmed;
    }
  }
  if (trimmed) {
    const withoutLeadingSlash = trimmed.replace(/^\/+/, '');
    if (/^(?:pt-br|en-us|es-cl)\//i.test(withoutLeadingSlash)) {
      return `${EMPREGARE_SITE_BASE}/${withoutLeadingSlash}`;
    }
    return `${EMPREGARE_SITE_BASE}/pt-br/${withoutLeadingSlash}`;
  }
  const cleanId = String(id ?? '').trim();
  return cleanId ? `${EMPREGARE_SITE_BASE}/v${cleanId}` : `${EMPREGARE_SITE_BASE}/pt-br/vagas`;
}

function parseBrlValue(raw: string): number | null {
  const cleaned = raw.replace(/R\$/gi, '').replace(/\s+/g, '').replace(/\./g, '').replace(',', '.');
  const num = Number.parseFloat(cleaned);
  return Number.isFinite(num) ? num : null;
}

/**
 * Normalizes Empregare salary strings such as "R$ 0,01 até R$ 1.125,69" (dropping bogus 0.01 lower bounds).
 */
export function normalizeEmpregareStipend(raw?: string | null): string | undefined {
  const cleaned = (raw ?? '').replace(/\s+/g, ' ').trim();
  if (!cleaned) return undefined;
  if (/a\s+combinar/i.test(cleaned)) return 'A combinar';
  if (/n[aã]o\s+informad|sem\s+(?:sal[aá]rio|bolsa)/i.test(cleaned)) return undefined;

  const amounts = Array.from(cleaned.matchAll(/R\$\s*([\d.]+(?:,\d{2})?)/gi))
    .map((m) => parseBrlValue(m[1]))
    .filter((v): v is number => v !== null && v >= 50 && v <= 20_000);

  if (amounts.length >= 2) {
    const min = Math.min(...amounts);
    const max = Math.max(...amounts);
    if (min === max) return formatBrlCurrency(max);
    return `${formatBrlCurrency(min)} a ${formatBrlCurrency(max)}`;
  }
  if (amounts.length === 1) {
    return formatBrlCurrency(amounts[0]);
  }
  return undefined;
}

function cleanEmpregareCompany(raw?: string | null, blind?: string | boolean | null): string {
  if (blind === true || String(blind ?? '').toLowerCase() === 'true') {
    return '';
  }
  const cleaned = (raw ?? '').replace(/\s+/g, ' ').trim();
  if (!cleaned || /^(?:empresa\s+)?confidencial$/i.test(cleaned)) {
    return '';
  }
  return cleaned;
}

function parseEmpregareCityEntry(rawCity?: string | null): {
  city: string;
  state: string;
  isRemote: boolean;
} {
  const cleaned = (rawCity ?? '').replace(/\s+/g, ' ').trim();
  if (!cleaned) return { city: '', state: '', isRemote: false };

  const norm = normalizeText(cleaned);
  if (/\b(?:remoto|home office|teletrabalho)\b/.test(norm)) {
    return { city: '', state: '', isRemote: true };
  }

  // Format: "Salvador, BA, BR" or "Salvador, BA" or "Salvador - BA"
  const commaParts = cleaned
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  if (commaParts.length >= 2) {
    const city = commaParts[0];
    const ufCandidate = commaParts[1].toUpperCase();
    const state = /^[A-Z]{2}$/.test(ufCandidate) ? ufCandidate : '';
    return { city, state, isRemote: false };
  }

  const dashMatch = cleaned.match(/^(.+?)\s*[-/·]\s*([A-Z]{2})(?:\b|$)/i);
  if (dashMatch) {
    return {
      city: dashMatch[1].trim(),
      state: dashMatch[2].toUpperCase(),
      isRemote: false,
    };
  }

  return { city: cleaned, state: '', isRemote: false };
}

export function mapEmpregareModality(
  trabalhoRemoto?: string | null,
  trabalhoRemotoTexto?: string | null,
  cidades?: string[] | null,
): WorkModality {
  const combined = normalizeText(
    `${trabalhoRemoto ?? ''} ${trabalhoRemotoTexto ?? ''} ${(cidades ?? []).join(' ')}`,
  );
  if (/(?:totalmente\s*remoto|temporariamente\s*remoto|telecommute|\bremoto\b|home office)/.test(combined)) {
    return 'remoto';
  }
  if (/\bhibrid[oa]\b/.test(combined)) {
    return 'hibrido';
  }
  if (/\bpresencial\b/.test(combined)) {
    return 'presencial';
  }
  return 'nao_informado';
}

function formatEmpregareDate(raw?: string | null): string | undefined {
  const cleaned = (raw ?? '').trim();
  if (!cleaned) return undefined;
  const isoLike = cleaned.includes('T') ? cleaned : cleaned.replace(' ', 'T');
  const parsed = Date.parse(isoLike);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : undefined;
}

function extractSalaryFromJobPosting(baseSalary: unknown): string | undefined {
  if (!baseSalary || typeof baseSalary !== 'object') return undefined;
  const salaryObj = baseSalary as Record<string, unknown>;
  const valNode = (salaryObj.value ?? salaryObj) as Record<string, unknown>;
  const single = typeof valNode.value === 'number' ? valNode.value : Number(valNode.value);
  const minVal = typeof valNode.minValue === 'number' ? valNode.minValue : Number(valNode.minValue);
  const maxVal = typeof valNode.maxValue === 'number' ? valNode.maxValue : Number(valNode.maxValue);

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

function extractRequirementsBlock(plainLines: string[]): string | undefined {
  const reqIdx = plainLines.findIndex((line) => /^requisitos$/i.test(line));
  if (reqIdx < 0) return undefined;
  const stopPattern =
    /^(?:benef[ií]cios|prepare-se para esta vaga|sobre a empresa|c[oó]digo da vaga|receba vagas como esta|denunciar esta vaga|candidate-?se)$/i;
  const collected: string[] = [];
  for (let i = reqIdx + 1; i < plainLines.length && collected.length < 18; i += 1) {
    const line = plainLines[i];
    if (stopPattern.test(line)) break;
    if (/^benef[ií]cios/i.test(line) && line.length > 15) break;
    collected.push(line);
  }
  const joined = collected.join('\n').trim();
  return joined || undefined;
}

/**
 * Parses an Empregare job detail page using Schema.org JobPosting JSON-LD plus DOM sections
 * (full H1 title, schedule, requirements, benefits, and work modality).
 */
export function parseEmpregareDetailHtml(html: string, pageUrl: string): EmpregareDetailData {
  const $ = load(html);
  const out: EmpregareDetailData = {
    externalId: extractEmpregareIdFromUrl(pageUrl) ?? undefined,
    url: normalizeEmpregareUrl($('link[rel="canonical"]').attr('href') || pageUrl),
  };

  let jp: Record<string, unknown> | null = null;
  $('script[type="application/ld+json"]').each((_, el) => {
    if (jp) return;
    const raw = $(el).html()?.trim();
    if (!raw) return;
    try {
      const parsed = JSON.parse(raw) as unknown;
      const nodes = Array.isArray(parsed) ? parsed : [parsed];
      for (const node of nodes) {
        if (node && typeof node === 'object' && (node as Record<string, unknown>)['@type'] === 'JobPosting') {
          jp = node as Record<string, unknown>;
          break;
        }
      }
    } catch {
      // Ignore invalid JSON-LD blocks
    }
  });

  if (jp) {
    const record = jp as Record<string, unknown>;
    const idObj = record.identifier as Record<string, unknown> | undefined;
    if (idObj?.value && !out.externalId) {
      out.externalId = String(idObj.value).trim();
    }
    if (typeof record.title === 'string' && record.title.trim()) {
      out.title = record.title.trim();
    }
    const org = record.hiringOrganization as Record<string, unknown> | undefined;
    if (typeof org?.name === 'string') {
      out.company = cleanEmpregareCompany(org.name);
    }
    if (typeof record.url === 'string' && record.url.trim()) {
      out.url = normalizeEmpregareUrl(record.url);
    }
    out.stipend = extractSalaryFromJobPosting(record.baseSalary);
    if (typeof record.jobBenefits === 'string' && record.jobBenefits.trim()) {
      out.benefits = record.jobBenefits.replace(/\s+/g, ' ').trim();
    }
    if (typeof record.datePosted === 'string') {
      out.publishedAt = formatEmpregareDate(record.datePosted);
    }
    if (typeof record.validThrough === 'string') {
      out.deadlineAt = formatEmpregareDate(record.validThrough);
    }
    if (typeof record.jobLocationType === 'string' && /telecommute/i.test(record.jobLocationType)) {
      out.modality = 'remoto';
    }

    const locations = Array.isArray(record.jobLocation)
      ? record.jobLocation
      : record.jobLocation
        ? [record.jobLocation]
        : [];
    for (const loc of locations) {
      if (!loc || typeof loc !== 'object') continue;
      const addr = (loc as Record<string, unknown>).address as Record<string, unknown> | undefined;
      if (!addr) continue;
      const locality = typeof addr.addressLocality === 'string' ? addr.addressLocality.trim() : '';
      const region = typeof addr.addressRegion === 'string' ? addr.addressRegion.trim().toUpperCase() : '';
      if (locality || region) {
        out.city = locality;
        out.state = region;
        out.locationLabel = locality && region ? `${locality} - ${region}` : locality || region;
        break;
      }
    }

    const descText = typeof record.description === 'string' ? stripHtml(record.description) : '';
    const respText = typeof record.responsibilities === 'string' ? stripHtml(record.responsibilities) : '';
    const cleanedDesc = (descText || respText).replace(/^Descri[cç][aã]o\s*:\s*/i, '').trim();
    if (cleanedDesc) {
      out.description = cleanedDesc.slice(0, 2200);
    }
  }

  // Prefer fuller H1 title when it expands on the JobPosting title (e.g. includes course/area)
  const h1 = $('h1').first().text().replace(/\s+/g, ' ').trim();
  if (h1 && h1.length >= 4 && (!out.title || h1.length > out.title.length)) {
    out.title = h1;
  }

  const ogDesc = $('meta[property="og:description"]').attr('content') ?? '';
  if (!out.modality || out.modality === 'nao_informado') {
    const modFromOg = mapEmpregareModality(ogDesc);
    if (modFromOg !== 'nao_informado') {
      out.modality = modFromOg;
    }
  }

  $('script, style, nav, footer').remove();
  const root = $('main').length ? $('main') : $('body');
  const plainLines = root
    .text()
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  const fullPlainText = plainLines.join('\n');

  const requirements = extractRequirementsBlock(plainLines);
  if (requirements) {
    out.requirements = requirements.slice(0, 1800);
  }

  if (!out.modality || out.modality === 'nao_informado') {
    const summaryHeader = plainLines.slice(0, 12).join(' ');
    const modFromHeader = mapEmpregareModality(summaryHeader);
    if (modFromHeader !== 'nao_informado') {
      out.modality = modFromHeader;
    }
  }

  if (out.modality === 'remoto' && !out.locationLabel) {
    out.locationLabel = 'Remoto';
  }

  const meta = extractJobMetadataFromText(`${ogDesc}\n${fullPlainText}`);
  if (!out.stipend) {
    out.stipend = normalizeEmpregareStipend(ogDesc) ?? meta.stipend;
  }
  if (!out.benefits && meta.benefits) {
    out.benefits = meta.benefits;
  }
  if (!out.schedule && meta.schedule) {
    out.schedule = meta.schedule;
  }

  if (!out.description) {
    const descIdx = plainLines.findIndex((line) => /^descri[cç][aã]o\s+e\s+responsabilidades$/i.test(line));
    if (descIdx >= 0) {
      const descChunk = plainLines.slice(descIdx + 1, descIdx + 10).join('\n').trim();
      if (descChunk) out.description = descChunk.slice(0, 1800);
    } else if (ogDesc.trim()) {
      out.description = ogDesc.trim();
    }
  }

  return out;
}

export function mapEmpregareJob(raw: EmpregareJobRaw): ScrapedJob | null {
  const id = String(raw.id ?? '').trim();
  const title = (raw.titulo ?? '').replace(/\s+/g, ' ').trim();
  if (!id || !title) return null;

  if (raw.status && !/^aberta$/i.test(raw.status.trim())) {
    return null;
  }

  const cidades = Array.isArray(raw.cidades) ? raw.cidades : [];
  const parsedCity = parseEmpregareCityEntry(cidades[0]);
  const modality = mapEmpregareModality(raw.trabalhoRemoto, raw.trabalhoRemotoTexto, cidades);
  const city = parsedCity.city;
  const state = parsedCity.state;
  const locationLabel =
    modality === 'remoto'
      ? city && state
        ? `${city} - ${state} / Remoto`
        : 'Remoto'
      : city && state
        ? `${city} - ${state}`
        : city || state || 'Empregare';

  const description = (raw.chamada ?? '').replace(/\s+/g, ' ').trim();
  const extractedMeta = extractJobMetadataFromText(`${title}\n${description}`);
  const stipend = normalizeEmpregareStipend(raw.salario) ?? extractedMeta.stipend;

  return {
    source: 'empregare',
    sourceLabel: 'Empregare',
    externalId: id,
    title,
    company: cleanEmpregareCompany(raw.empresa, raw.recrutamentoCego),
    city,
    state,
    locationLabel,
    modality,
    stipend,
    benefits: extractedMeta.benefits,
    schedule: extractedMeta.schedule,
    description: description || undefined,
    url: normalizeEmpregareUrl(raw.url, id),
    publishedAt: formatEmpregareDate(raw.dataCadastro),
    deadlineAt: formatEmpregareDate(raw.dataExpiracao),
  };
}

async function fetchEmpregarePage(params: URLSearchParams): Promise<{
  items: EmpregareJobRaw[];
  totalPaginas: number;
}> {
  const url = `${EMPREGARE_API_BASE}?${params.toString()}`;
  const res = await fetchJson<EmpregareSearchResponse>(url, {
    headers: {
      accept: 'application/json',
      referer: `${EMPREGARE_SITE_BASE}/pt-br/vagas`,
    },
    timeoutMs: 14_000,
  });
  if (!res.ok || !res.data?.sucesso || !res.data.model) {
    return { items: [], totalPaginas: 0 };
  }
  return {
    items: Array.isArray(res.data.model.dados) ? res.data.model.dados : [],
    totalPaginas: Number(res.data.model.totalPaginas ?? 0) || 0,
  };
}

export async function scanEmpregare(
  search: SearchSettings,
  isSeen?: (externalId: string) => boolean,
): Promise<ScrapedJob[]> {
  const cfg = search.sources.empregare;
  if (!cfg?.enabled) return [];

  const maxPages = Math.max(1, Math.min(6, cfg.maxPages || 3));
  const byId = new Map<string, ScrapedJob>();

  const queries: Array<{ params: Array<[string, string]>; pages: number }> = [
    {
      params: [
        ['Estado', 'BA'],
        ['Nivel', 'Estágio'],
        ['Ordenacao', '0'],
      ],
      pages: maxPages,
    },
  ];

  if (search.includeRemote) {
    queries.push({
      params: [
        ['Nivel', 'Estágio'],
        ['Modalidade', '4'],
        ['Modalidade', '2'],
        ['Ordenacao', '0'],
      ],
      pages: Math.min(maxPages, 2),
    });
  }

  for (const query of queries) {
    for (let page = 1; page <= query.pages; page += 1) {
      const qs = new URLSearchParams(query.params);
      qs.set('Pagina', String(page));

      const { items, totalPaginas } = await fetchEmpregarePage(qs);
      for (const raw of items) {
        const mapped = mapEmpregareJob(raw);
        if (mapped && !byId.has(mapped.externalId)) {
          byId.set(mapped.externalId, mapped);
        }
      }

      if (items.length === 0 || (totalPaginas > 0 && page >= totalPaginas)) {
        break;
      }
      await politeDelay(250, 500);
    }
  }

  const jobs = [...byId.values()];

  if (cfg.fetchDetails) {
    let enriched = 0;
    for (const job of jobs) {
      if (isSeen && isSeen(job.externalId)) continue;
      if (enriched >= 15) break;

      try {
        const detailRes = await fetchText(job.url, { timeoutMs: 10_000 });
        if (detailRes.ok && detailRes.text) {
          const detail = parseEmpregareDetailHtml(detailRes.text, detailRes.finalUrl || job.url);
          if (detail.title && detail.title.length > job.title.length) job.title = detail.title;
          if (!job.company && detail.company) job.company = detail.company;
          if (!job.city && detail.city) job.city = detail.city;
          if (!job.state && detail.state) job.state = detail.state;
          if (detail.modality && detail.modality !== 'nao_informado') {
            job.modality = detail.modality;
          }
          if (detail.locationLabel && (!job.city || job.locationLabel === 'Empregare')) {
            job.locationLabel = detail.locationLabel;
          }
          if (detail.stipend && !job.stipend) job.stipend = detail.stipend;
          if (detail.benefits) job.benefits = detail.benefits;
          if (detail.schedule) job.schedule = detail.schedule;
          if (detail.description) job.description = detail.description;
          if (detail.requirements) job.requirements = detail.requirements;
          if (detail.url) job.url = detail.url;
          enriched += 1;
        }
      } catch {
        // Keep listing summary if detail page fetch fails
      }

      await politeDelay(250, 500);
    }
  }

  return jobs;
}
