import { RMS_CITIES } from '../config/presets.js';
import type { ScrapedJob, SearchSettings, WorkModality } from '../config/types.js';
import { extractJobMetadataFromText } from '../services/compensation.js';
import { emitRuntimeLog } from '../services/runtime-monitor.js';
import { normalizeText, stripHtml } from '../services/text-utils.js';
import { fetchJson, politeDelay } from './http.js';

interface NubeSearchItem {
  vaga?: {
    id_vaga?: number | string;
    regex_filtro?: string;
  };
  view?: {
    id_vaga?: number | string;
    titulo?: string;
    subtitulo?: string;
    tipo_vaga?: string;
    url?: string;
    cidade?: string;
    uf?: string;
    local?: string;
    bolsa_valor?: string;
    id_modalidade_atuacao?: number;
    beneficios?: Array<{ titulo?: string; texto?: string }>;
    agrupado?: boolean;
  };
}

interface NubeSearchResponse {
  status?: number;
  param?: {
    lista_ids_vaga?: Array<string | number>;
    dict_por_id_vaga?: Record<string, NubeSearchItem>;
    offset?: {
      mostra_btn_mais?: number;
      proximo?: number;
      total?: number;
    };
  };
}

interface NubeDetailsResponse {
  status?: number;
  param?: {
    vaga?: {
      titulo?: string;
      nome_empresa?: string;
      empresa?: string;
      atividades?: string;
      requisitos?: string;
      horario?: string;
      cursos?: Array<{ nome?: string; nome_curso?: string } | string>;
      beneficios?: Array<{ titulo?: string; descricao?: string } | string>;
      obs?: string;
    };
  };
}

function mapNubeModality(id?: number): WorkModality {
  if (id === 2) return 'remoto';
  if (id === 3) return 'hibrido';
  if (id === 1) return 'presencial';
  return 'nao_informado';
}

function parseNubeSlugFromUrl(relativeUrl?: string): { id?: string; slug?: string } {
  if (!relativeUrl) return {};
  const m = relativeUrl.match(/\/detalhes-vaga\/(\d+)\/([^/?#]+)/i);
  if (!m) return {};
  return { id: m[1], slug: m[2] };
}

function isCandidateCityOrRemote(item: NubeSearchItem, search: SearchSettings): boolean {
  const view = item.view;
  if (!view || view.agrupado) return false;
  const modality = mapNubeModality(view.id_modalidade_atuacao);
  if (modality === 'remoto') return search.includeRemote;
  if (modality === 'hibrido' && !search.includeHybrid) return false;

  const uf = (view.uf ?? '').trim().toUpperCase();
  if (uf && uf !== 'BA') return false;

  const cityNorm = normalizeText(view.cidade ?? view.local ?? '');
  if (!cityNorm) return uf === 'BA';

  const enabledCityIds = new Set(search.enabledCityIds);
  const aliases = RMS_CITIES.filter((c) => enabledCityIds.has(c.id)).flatMap((c) => [
    c.name,
    ...c.aliases,
  ]);
  for (const custom of search.customCities) {
    if (custom.trim()) aliases.push(custom.trim());
  }

  if (aliases.length === 0) return uf === 'BA';
  return aliases.some((a) => cityNorm.includes(normalizeText(a)));
}

async function fetchNubeDetails(id: string, slug: string): Promise<NubeDetailsResponse['param'] | null> {
  const url =
    `https://www.nube.com.br/api/portal/buscar-detalhes-vaga/json` +
    `?id_vaga=${encodeURIComponent(id)}&titulo=${encodeURIComponent(slug)}`;
  const res = await fetchJson<NubeDetailsResponse>(url, {
    headers: {
      referer: `https://www.nube.com.br/detalhes-vaga/${id}/${slug}`,
    },
  });
  if (res.ok && res.data?.status === 200 && res.data.param) {
    return res.data.param;
  }
  return null;
}

export async function scanNube(
  search: SearchSettings,
  isAlreadySeen?: (externalId: string) => boolean,
): Promise<ScrapedJob[]> {
  const cfg = search.sources.nube;
  if (!cfg.enabled) return [];

  const candidates: NubeSearchItem[] = [];
  const maxPages = Math.max(1, Math.min(cfg.maxPages, 8));
  let pageSize = 500;
  let offset = 0;

  for (let page = 0; page < maxPages; page += 1) {
    const fetchBatch = async (size: number) => {
      const url =
        `https://www.nube.com.br/api/portal/buscar_filtro_vagas` +
        `?id_tipo_vaga=1&page_size=${size}&offset=${offset}`;
      return fetchJson<NubeSearchResponse>(url, {
        timeoutMs: 25_000,
        headers: {
          referer: 'https://www.nube.com.br/estudantes/vagas/filtro-de-vagas',
        },
      });
    };

    let res;
    try {
      res = await fetchBatch(pageSize);
    } catch (error) {
      if (page === 0) {
        // Fallback once with smaller batch if the Nube backend is slow
        pageSize = 250;
        res = await fetchBatch(pageSize);
      } else {
        emitRuntimeLog(
          'warn',
          `⚠️ [Nube] Lote ${page + 1} expirou (${(error as Error).message}); mantendo vagas dos lotes anteriores.`,
        );
        break;
      }
    }

    if (!res.ok || !res.data || res.data.status !== 200 || !res.data.param) {
      if (page === 0) {
        throw new Error(`Nube HTTP ${res.status}`);
      }
      emitRuntimeLog('warn', `⚠️ [Nube] HTTP ${res.status} no lote ${page + 1}; mantendo parciais.`);
      break;
    }

    const ids = res.data.param.lista_ids_vaga ?? [];
    const dict = res.data.param.dict_por_id_vaga ?? {};

    for (const id of ids) {
      const item = dict[String(id)];
      if (item && isCandidateCityOrRemote(item, search)) {
        candidates.push(item);
      }
    }

    const meta = res.data.param.offset;
    if (!meta?.mostra_btn_mais || !meta.proximo || meta.proximo <= offset) {
      break;
    }
    offset = meta.proximo;
    await politeDelay(300, 600);
  }

  const jobs: ScrapedJob[] = [];
  let detailCount = 0;

  for (const item of candidates) {
    const view = item.view;
    if (!view) continue;
    const id = String(view.id_vaga ?? item.vaga?.id_vaga ?? '').trim();
    if (!id) continue;

    const fullUrl = view.url?.startsWith('http')
      ? view.url
      : `https://www.nube.com.br${view.url ?? `/detalhes-vaga/${id}`}`;

    let company = '';
    let description = (item.vaga?.regex_filtro ?? '').replace(/\|+/g, ' ').trim();
    let requirements = '';
    let schedule: string | undefined;

    if (cfg.fetchDetails && detailCount < 15 && !(isAlreadySeen && isAlreadySeen(id))) {
      const { id: slugId, slug } = parseNubeSlugFromUrl(view.url);
      if (slugId && slug) {
        try {
          const det = await fetchNubeDetails(slugId, slug);
          detailCount += 1;
          if (det?.vaga) {
            company = (det.vaga.nome_empresa ?? det.vaga.empresa ?? '').trim();
            const courses = Array.isArray(det.vaga.cursos)
              ? det.vaga.cursos
                  .map((c) => (typeof c === 'string' ? c : c.nome_curso ?? c.nome ?? '').trim())
                  .filter(Boolean)
                  .join(', ')
              : '';
            const atividades = det.vaga.atividades ? stripHtml(det.vaga.atividades) : '';
            const reqText = det.vaga.requisitos ? stripHtml(det.vaga.requisitos) : '';
            description = [atividades, description].filter(Boolean).join(' • ');
            requirements = [courses ? `Cursos: ${courses}` : '', reqText]
              .filter(Boolean)
              .join(' • ');
            schedule = det.vaga.horario ? stripHtml(det.vaga.horario) : undefined;
          }
          await politeDelay(250, 500);
        } catch {
          // Keep summary data if detail call fails
        }
      }
    }

    const benefits = Array.isArray(view.beneficios)
      ? view.beneficios
          .map((b) => (b.titulo ?? '').replace(/:$/, '').trim())
          .filter(Boolean)
          .join(', ')
      : undefined;

    const rawLocal = (view.local ?? [view.cidade, view.uf].filter(Boolean).join(' | ')).replace(/<br\s*\/?>/gi, ' • ');
    const cleanLocation = stripHtml(rawLocal) || 'Bahia';
    const fallbackMeta = extractJobMetadataFromText(`${description} ${requirements}`);

    jobs.push({
      source: 'nube',
      sourceLabel: 'Nube',
      externalId: id,
      title: stripHtml(view.titulo ?? `Estágio #${id}`).replace(/\s*-\s*\d+$/, '').trim(),
      company,
      city: stripHtml(view.cidade ?? ''),
      state: stripHtml(view.uf ?? ''),
      locationLabel: cleanLocation,
      modality: mapNubeModality(view.id_modalidade_atuacao),
      stipend: view.bolsa_valor?.trim() || fallbackMeta.stipend,
      benefits: benefits || fallbackMeta.benefits,
      schedule: schedule || fallbackMeta.schedule,
      description: description || undefined,
      requirements: requirements || undefined,
      url: fullUrl,
    });
  }

  return jobs;
}
