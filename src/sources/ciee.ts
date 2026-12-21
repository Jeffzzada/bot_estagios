import { RMS_CITIES } from '../config/presets.js';
import type { ScrapedJob, SearchSettings } from '../config/types.js';
import { extractJobMetadataFromText } from '../services/compensation.js';
import { formatBrlCurrency, normalizeText } from '../services/text-utils.js';
import { fetchJson, politeDelay } from './http.js';

interface CieeJobRaw {
  codigoVaga: number | string;
  tipoVaga?: string;
  nomeEmpresa?: string | null;
  areaAtuacao?: string | null;
  areaProfissional?: string | null;
  bolsaAuxilio?: number | null;
  bolsaAuxilioDe?: number | null;
  bolsaAuxilioAte?: number | null;
  salario?: number | null;
  beneficios?: Array<
    { nome?: string; descricao?: string; beneficio?: string; valor?: number | null } | string
  > | null;
  descricao?: string | null;
  local?: {
    bairro?: string | null;
    cidade?: string | null;
    uf?: string | null;
  } | null;
  horarioEntrada?: string | null;
  horarioSaida?: string | null;
  atividades?: string[] | null;
  requisitos?: {
    semestreInicio?: number | null;
    semestreFinal?: number | null;
    escolas?: string[] | null;
  } | null;
  nivelEscolar?: string | null;
}

interface CieePageResponse {
  content?: CieeJobRaw[];
  totalPages?: number;
  totalElements?: number;
}

interface CieeCitySearchResponse {
  content?: Array<{
    id?: number;
    cityCode?: number;
    cityName?: string;
    state?: { initials?: string };
  }>;
}

const customCityCodeCache = new Map<string, string | null>();

async function resolveMunicipioCodes(search: SearchSettings): Promise<Array<{ name: string; code: string }>> {
  const results: Array<{ name: string; code: string }> = [];
  const enabledSet = new Set(search.enabledCityIds);

  for (const city of RMS_CITIES) {
    if (enabledSet.has(city.id)) {
      results.push({ name: city.name, code: city.ibgeCode });
    }
  }

  for (const custom of search.customCities) {
    const trimmed = custom.trim();
    if (!trimmed) continue;
    const key = normalizeText(trimmed);
    let cached = customCityCodeCache.get(key);
    if (cached === undefined) {
      try {
        const res = await fetchJson<CieeCitySearchResponse>(
          `https://api.ciee.org.br/core/city/search?filter=${encodeURIComponent(trimmed)}`,
        );
        const match =
          res.data?.content?.find((c) => c.state?.initials?.toUpperCase() === 'BA') ??
          res.data?.content?.[0];
        cached = match?.cityCode ? String(match.cityCode) : null;
      } catch {
        cached = null;
      }
      customCityCodeCache.set(key, cached);
    }
    if (cached) {
      results.push({ name: trimmed, code: cached });
    }
  }

  // Always fallback to Salvador if nothing was selected
  if (results.length === 0) {
    results.push({ name: 'Salvador', code: '2927408' });
  }

  return results;
}

function formatCieeStipend(raw: CieeJobRaw): string | undefined {
  const fixed = formatBrlCurrency(raw.bolsaAuxilio ?? raw.salario);
  if (fixed) return fixed;
  const from = formatBrlCurrency(raw.bolsaAuxilioDe);
  const to = formatBrlCurrency(raw.bolsaAuxilioAte);
  if (from && to) return `${from} a ${to}`;
  return from ?? to;
}

function formatCieeBenefits(raw: CieeJobRaw): string | undefined {
  if (!Array.isArray(raw.beneficios) || raw.beneficios.length === 0) return undefined;
  const names = raw.beneficios
    .map((b) => {
      if (typeof b === 'string') return b.trim();
      const label = (b.beneficio ?? b.nome ?? b.descricao ?? '').trim();
      if (!label) return '';
      if (typeof b.valor === 'number' && Number.isFinite(b.valor) && b.valor > 0) {
        return `${label} (${formatBrlCurrency(b.valor)})`;
      }
      return label;
    })
    .filter(Boolean);
  return names.length > 0 ? names.join(', ') : undefined;
}

function formatCieeSchedule(raw: CieeJobRaw): string | undefined {
  const start = raw.horarioEntrada?.slice(0, 5);
  const end = raw.horarioSaida?.slice(0, 5);
  if (start && end) return `${start} às ${end}`;
  return undefined;
}

export function mapCieeJob(raw: CieeJobRaw): ScrapedJob | null {
  const id = String(raw.codigoVaga ?? '').trim();
  if (!id) return null;

  const area = (raw.areaProfissional ?? raw.areaAtuacao ?? '').trim();
  const titleBase = area ? `Estágio — ${area}` : 'Vaga de Estágio';
  const city = (raw.local?.cidade ?? '').trim();
  const state = (raw.local?.uf ?? '').trim();
  const bairro = (raw.local?.bairro ?? '').trim();
  const locationParts = [city || undefined, state || undefined].filter(Boolean).join('/');
  const locationLabel = bairro && locationParts ? `${locationParts} (${bairro})` : locationParts || 'Bahia';

  const activities = Array.isArray(raw.atividades) ? raw.atividades.filter(Boolean).join('; ') : '';
  const descParts = [raw.descricao?.trim(), activities].filter(Boolean);

  const reqParts: string[] = [];
  if (area) {
    reqParts.push(`Cursos: ${area}`);
  }
  if (raw.nivelEscolar === 'SU') reqParts.push('Nível Superior');
  else if (raw.nivelEscolar === 'TE') reqParts.push('Nível Técnico');
  if (raw.requisitos?.semestreInicio || raw.requisitos?.semestreFinal) {
    reqParts.push(
      `Semestres: ${raw.requisitos.semestreInicio ?? 1}º ao ${raw.requisitos.semestreFinal ?? 'último'}`,
    );
  }
  if (Array.isArray(raw.requisitos?.escolas) && raw.requisitos.escolas.length > 0) {
    reqParts.push(raw.requisitos.escolas.join(', '));
  }

  const fullDesc = descParts.join(' • ') || undefined;
  const fallbackMeta = fullDesc ? extractJobMetadataFromText(fullDesc) : {};

  return {
    source: 'ciee',
    sourceLabel: 'CIEE',
    externalId: id,
    title: titleBase,
    company: (raw.nomeEmpresa ?? '').replace(/^['"]+|['"]+$/g, '').trim(),
    city,
    state,
    locationLabel,
    modality: 'presencial',
    stipend: formatCieeStipend(raw) ?? fallbackMeta.stipend,
    benefits: formatCieeBenefits(raw) ?? fallbackMeta.benefits,
    schedule: formatCieeSchedule(raw) ?? fallbackMeta.schedule,
    description: fullDesc,
    requirements: reqParts.join(' • ') || undefined,
    url: `https://portal.ciee.org.br/quero-uma-vaga/?codigoVaga=${encodeURIComponent(id)}`,
  };
}

export async function scanCiee(search: SearchSettings): Promise<ScrapedJob[]> {
  const cfg = search.sources.ciee;
  if (!cfg.enabled) return [];

  const cities = await resolveMunicipioCodes(search);
  const deduped = new Map<string, ScrapedJob>();
  const maxPages = Math.max(1, Math.min(cfg.maxPagesPerCity, 4));

  for (const city of cities) {
    for (let page = 0; page < maxPages; page += 1) {
      const url =
        `https://api.ciee.org.br/vagas/vitrine-vaga/publicadas` +
        `?page=${page}&size=50&sort=codigoVaga,desc&tipoVaga=ESTAGIO&codigoMunicipio=${encodeURIComponent(city.code)}`;

      const res = await fetchJson<CieePageResponse>(url);
      if (!res.ok || !res.data) {
        throw new Error(`CIEE HTTP ${res.status} (${city.name})`);
      }

      const content = Array.isArray(res.data.content) ? res.data.content : [];
      for (const raw of content) {
        const mapped = mapCieeJob(raw);
        if (mapped) {
          deduped.set(mapped.externalId, mapped);
        }
      }

      const totalPages = Number(res.data.totalPages ?? 1);
      if (content.length === 0 || page + 1 >= totalPages) {
        break;
      }
      await politeDelay(250, 550);
    }
    await politeDelay(250, 500);
  }

  return [...deduped.values()];
}
