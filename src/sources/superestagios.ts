import { load } from 'cheerio';
import type { ScrapedJob, SearchSettings, WorkModality } from '../config/types.js';
import { extractJobMetadataFromText } from '../services/compensation.js';
import { emitRuntimeLog } from '../services/runtime-monitor.js';
import { formatBrlCurrency, normalizeText, stripHtml } from '../services/text-utils.js';
import { fetchText, politeDelay } from './http.js';

const SUPERESTAGIOS_BASE_URL = 'https://www.superestagios.com.br';
const MAX_DETAIL_FETCHES_PER_SCAN = 25;

export interface SuperEstagiosDetail {
  company?: string;
  courses?: string;
  stipend?: string;
  benefits?: string;
  neighborhood?: string;
  city?: string;
  state?: string;
  requirements?: string;
  schedule?: string;
  description?: string;
}

const NON_MODALITY_REMOTE_PHRASES =
  /\b(?:acesso\s+remoto|suporte\s+(?:t[eé]cnico\s+)?remoto|atendimento\s+remoto|monitoramento\s+remoto|manuten[cç][aã]o\s+remota|conex[aã]o\s+remota|comando\s+remoto|configura[cç][oõ]es?\s+(?:simples\s+)?via\s+acesso\s+remoto|presencial\s+ou\s+remoto)\b/gi;

const EXPLICIT_REMOTE_WORK_PATTERN =
  /\b(?:100%\s*remoto|totalmente\s+remoto|trabalho\s+remoto|modalidade\s+remota|regime\s+remoto|atua[cç][aã]o\s+remota|vaga\s+remota|home\s+office|teletrabalho)\b/;

export function detectSuperEstagiosModality(text: string, options?: { isLocationOrTitle?: boolean }): WorkModality {
  const cleaned = text.replace(NON_MODALITY_REMOTE_PHRASES, ' ');
  const norm = normalizeText(cleaned);
  if (EXPLICIT_REMOTE_WORK_PATTERN.test(norm)) return 'remoto';
  if (options?.isLocationOrTitle && /\bremoto\b/.test(norm)) return 'remoto';
  if (/\bhibrido\b/.test(norm)) return 'hibrido';
  return 'presencial';
}

function cleanPlaceholderInfo(raw: string): string {
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  if (!cleaned || /^(?:n[aã]o\s+(?:possui|informad|h[aá]|tem)\b.*|-)$/i.test(cleaned)) {
    return '';
  }
  return cleaned;
}

function cleanCompanyName(raw: string): string {
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  if (!cleaned || /^empresa\s+confidencial$/i.test(cleaned) || /^confidencial$/i.test(cleaned)) {
    return '';
  }
  return cleaned;
}

function cleanStipendText(raw: string): string | undefined {
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  if (!cleaned || /a\s*combinar|n[aã]o\s*informad|sem\s*bolsa/i.test(cleaned)) {
    return undefined;
  }
  const brlMatch = cleaned.match(/R\$\s*[\d.,]+/i);
  if (brlMatch) return brlMatch[0].replace(/\s+/g, ' ');
  return undefined;
}

function parseLocationParts(rawLocation: string): { city: string; state: string; locationLabel: string } {
  const cleaned = rawLocation.replace(/\s+/g, ' ').trim();
  if (!cleaned) {
    return { city: '', state: 'BA', locationLabel: 'Bahia' };
  }

  const m = cleaned.match(/^(.+?)\s*[–\-/]\s*([A-Z]{2})$/i);
  if (m) {
    const city = m[1].trim();
    const state = m[2].trim().toUpperCase();
    return { city, state, locationLabel: `${city} - ${state}` };
  }

  return {
    city: cleaned,
    state: 'BA',
    locationLabel: `${cleaned} - BA`,
  };
}

export function parseSuperEstagiosCards(
  html: string,
  options?: { higherEducationOnly?: boolean },
): ScrapedJob[] {
  const higherOnly = options?.higherEducationOnly ?? true;
  const $ = load(html);
  const jobs: ScrapedJob[] = [];
  const seenIds = new Set<string>();

  $('li.vg-vaga').each((_, el) => {
    const card = $(el);
    const linkEl = card.find('h3 a').first();
    const href = linkEl.attr('href') ?? card.find('a.vg-vaga-cta').first().attr('href') ?? '';
    const hrefId = href.match(/\/vaga\/(\d+)/i)?.[1] ?? '';
    const externalId = (card.attr('data-id') ?? hrefId).trim();
    if (!externalId || seenIds.has(externalId)) return;

    const nivelAttr = (card.attr('data-nivel') ?? '').trim().toLowerCase();
    const nivelLabel = card.find('.vg-vaga-topo span').first().text().trim();
    if (higherOnly) {
      const isSuperior =
        nivelAttr === 'sup' || (!nivelAttr && /superior/i.test(nivelLabel));
      if (!isSuperior) return;
    }

    const rawCourseTitle = linkEl.text().replace(/\s+/g, ' ').trim();
    if (!rawCourseTitle) return;

    const title = /\best[aá]gio\b/i.test(rawCourseTitle)
      ? rawCourseTitle
      : `Estágio — ${rawCourseTitle}`;

    let company = '';
    let city = '';
    let state = 'BA';
    let locationLabel = 'Salvador - BA';
    let schedule: string | undefined;

    card.find('.vg-vaga-onde > span').each((__, spanEl) => {
      const span = $(spanEl);
      const label = span.find('.vg-sr').text().trim().toLowerCase();
      const cloned = span.clone();
      cloned.find('.vg-sr').remove();
      const val = cloned.text().replace(/\s+/g, ' ').trim();
      if (!val) return;

      if (label.includes('empresa')) {
        company = cleanCompanyName(val);
      } else if (label.includes('local')) {
        const loc = parseLocationParts(val);
        city = loc.city;
        state = loc.state;
        locationLabel = loc.locationLabel;
      } else if (label.includes('carga') || label.includes('hor')) {
        schedule = val;
      }
    });

    const dataBolsa = Number.parseFloat(card.attr('data-bolsa') ?? '');
    const bolsaEl = card.find('.vg-vaga-bolsa').clone();
    bolsaEl.find('.vg-sr, small').remove();
    const stipend =
      (Number.isFinite(dataBolsa) && dataBolsa > 0 ? formatBrlCurrency(dataBolsa) : undefined) ??
      cleanStipendText(bolsaEl.text());

    const modality = detectSuperEstagiosModality(`${rawCourseTitle} ${locationLabel}`, {
      isLocationOrTitle: true,
    });
    const fullUrl = href.startsWith('http')
      ? href
      : `${SUPERESTAGIOS_BASE_URL}/vaga/${externalId}`;

    seenIds.add(externalId);
    jobs.push({
      source: 'superestagios',
      sourceLabel: 'Super Estágios',
      externalId,
      title,
      company,
      city,
      state,
      locationLabel,
      modality,
      stipend,
      schedule,
      requirements: nivelLabel ? `Nível: ${nivelLabel}` : undefined,
      description: `Área / Curso: ${rawCourseTitle}`,
      url: fullUrl,
    });
  });

  return jobs;
}

export function parseSuperEstagiosDetail(html: string): SuperEstagiosDetail {
  const $ = load(html);
  const fields = new Map<string, string>();

  $('table tr').each((_, row) => {
    const cells = $(row).find('td');
    if (cells.length < 2) return;
    const key = normalizeText($(cells[0]).text()).replace(/:+$/, '').trim();
    const rawVal = $(cells[1]).html() ?? $(cells[1]).text();
    const value = stripHtml(rawVal).replace(/\s+/g, ' ').trim();
    if (key && value) {
      fields.set(key, value);
    }
  });

  interface JobPostingLd {
    jobBenefits?: string;
    description?: string;
    hiringOrganization?: { name?: string };
    baseSalary?: { value?: { value?: number | string } };
  }

  let ldData: JobPostingLd | undefined;
  $('script[type="application/ld+json"]').each((_, el) => {
    if (ldData) return;
    try {
      const parsed = JSON.parse($(el).text()) as Record<string, unknown>;
      if (parsed['@type'] === 'JobPosting') {
        ldData = parsed as JobPostingLd;
      }
    } catch {
      // ignore malformed json-ld
    }
  });

  const ld = ldData as JobPostingLd | undefined;

  const company = cleanCompanyName(
    fields.get('empresa') ?? ld?.hiringOrganization?.name ?? '',
  );
  const courses = fields.get('cursos');
  const rawBolsa = fields.get('valor da bolsa') ?? '';
  const ldBolsaNum = Number(ld?.baseSalary?.value?.value ?? Number.NaN);
  const stipend =
    cleanStipendText(rawBolsa) ??
    (Number.isFinite(ldBolsaNum) && ldBolsaNum > 0 ? formatBrlCurrency(ldBolsaNum) : undefined);

  const auxTrans = fields.get('valor do auxilio transporte');
  const rawBenefits = (fields.get('beneficios') ?? ld?.jobBenefits ?? '').trim();
  const benefitParts: string[] = [];
  if (
    auxTrans &&
    !/^(?:n[aã]o|r\$\s*0+(?:[.,]0+)?)$/i.test(auxTrans)
  ) {
    benefitParts.push(`Auxílio transporte: ${auxTrans}`);
  }
  if (rawBenefits && !/^n[aã]o\s*informad/i.test(rawBenefits)) {
    benefitParts.push(rawBenefits);
  }
  const benefits = benefitParts.length > 0 ? benefitParts.join(' • ') : undefined;

  const periodo = fields.get('periodo');
  const horario = fields.get('horario');
  const schedule =
    horario && periodo
      ? `${horario} (${periodo})`
      : horario || periodo || undefined;

  const req = fields.get('requisito');
  const reqParts = [
    courses ? `Cursos: ${courses}` : '',
    req ?? '',
  ].filter(Boolean);
  const requirements = reqParts.length > 0 ? reqParts.join(' • ') : undefined;

  const rawActivities = stripHtml(
    fields.get('atividades a serem desenvolvidas') ??
      ld?.description ??
      '',
  )
    .replace(/^Atividades a serem desenvolvidas:\s*/i, '')
    .trim();
  const extraInfo = cleanPlaceholderInfo(fields.get('informacoes adicionais') ?? '');

  const descParts = [
    rawActivities,
    extraInfo,
  ].filter(Boolean);
  const description = descParts.length > 0 ? descParts.join('\n') : undefined;

  const bairroRaw = (fields.get('bairro') ?? '').trim();
  const neighborhood = bairroRaw && !/^n[aã]o\s*informad/i.test(bairroRaw) ? bairroRaw : undefined;
  const city = fields.get('cidade')?.trim();
  const state = fields.get('estado')?.trim().toUpperCase();

  return {
    company: company || undefined,
    courses,
    stipend,
    benefits,
    neighborhood,
    city,
    state,
    requirements,
    schedule,
    description,
  };
}

function buildListingUrls(search: SearchSettings): string[] {
  const higherOnly = search.sources.superestagios.higherEducationOnly;
  const suffix = higherOnly ? '?nivel=superior' : '';
  const urls = [`${SUPERESTAGIOS_BASE_URL}/vagas/salvador${suffix}`];

  const hasOtherCities =
    search.enabledCityIds.some((id) => id !== 'salvador') || search.customCities.length > 0;

  if (search.enabledCityIds.includes('lauro_de_freitas')) {
    urls.push(`${SUPERESTAGIOS_BASE_URL}/vagas/lauro-de-freitas${suffix}`);
  }
  if (hasOtherCities) {
    urls.push(`${SUPERESTAGIOS_BASE_URL}/vagas/estado/bahia${suffix}`);
  }

  return [...new Set(urls)];
}

export async function scanSuperEstagios(
  search: SearchSettings,
  isSeen?: (id: string) => boolean,
): Promise<ScrapedJob[]> {
  const cfg = search.sources.superestagios;
  if (!cfg.enabled) return [];

  const listingUrls = buildListingUrls(search);
  const byId = new Map<string, ScrapedJob>();

  for (let i = 0; i < listingUrls.length; i += 1) {
    const url = listingUrls[i];
    const res = await fetchText(url, {
      headers: { referer: `${SUPERESTAGIOS_BASE_URL}/vagas/` },
      timeoutMs: 15_000,
    });
    if (!res.ok) {
      if (i === 0 && byId.size === 0) {
        throw new Error(`Super Estágios HTTP ${res.status}`);
      }
      emitRuntimeLog('warn', `⚠️ [Super Estágios] HTTP ${res.status} ao consultar ${url}`);
      continue;
    }

    const cards = parseSuperEstagiosCards(res.text, {
      higherEducationOnly: cfg.higherEducationOnly,
    });
    for (const card of cards) {
      if (!byId.has(card.externalId)) {
        byId.set(card.externalId, card);
      }
    }

    if (i < listingUrls.length - 1) {
      await politeDelay(250, 500);
    }
  }

  const jobs = [...byId.values()];
  if (!cfg.fetchDetails || jobs.length === 0) {
    return jobs;
  }

  let detailCount = 0;
  for (const job of jobs) {
    if (detailCount >= MAX_DETAIL_FETCHES_PER_SCAN) break;
    if (isSeen?.(job.externalId)) continue;

    try {
      const detRes = await fetchText(job.url, {
        headers: { referer: `${SUPERESTAGIOS_BASE_URL}/vagas/salvador` },
        timeoutMs: 12_000,
      });
      if (!detRes.ok) continue;

      const det = parseSuperEstagiosDetail(detRes.text);
      const fallbackMeta = det.description ? extractJobMetadataFromText(det.description) : {};

      if (det.company) job.company = det.company;
      if (det.city) job.city = det.city;
      if (det.state) job.state = det.state;

      const baseLoc = [job.city, job.state].filter(Boolean).join(' - ') || job.locationLabel;
      if (det.neighborhood && baseLoc) {
        job.locationLabel = `${baseLoc} (${det.neighborhood})`;
      } else if (baseLoc) {
        job.locationLabel = baseLoc;
      }

      if (det.stipend) job.stipend = det.stipend;
      else if (!job.stipend && fallbackMeta.stipend) job.stipend = fallbackMeta.stipend;

      if (det.benefits) job.benefits = det.benefits;
      else if (fallbackMeta.benefits) job.benefits = fallbackMeta.benefits;

      if (det.schedule) job.schedule = det.schedule;
      else if (!job.schedule && fallbackMeta.schedule) job.schedule = fallbackMeta.schedule;

      if (det.requirements) {
        job.requirements = job.requirements
          ? `${job.requirements} • ${det.requirements}`
          : det.requirements;
      }
      if (det.description) {
        job.description = det.description;
        const detMod = detectSuperEstagiosModality(det.description);
        const hasPhysicalAttendance =
          Boolean(det.neighborhood) && Boolean(det.benefits && /aux[ií]lio\s+transporte/i.test(det.benefits));
        if (detMod === 'hibrido') {
          job.modality = 'hibrido';
        } else if (detMod === 'remoto' && !hasPhysicalAttendance) {
          job.modality = 'remoto';
        }
      }

      detailCount += 1;
      await politeDelay(150, 320);
    } catch {
      // Keep listing card metadata intact when detail page fails
    }
  }

  return jobs;
}
