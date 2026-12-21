import type { ScrapedJob, SearchSettings, WorkModality } from '../config/types.js';
import { extractJobMetadataFromText } from '../services/compensation.js';
import { stripHtml } from '../services/text-utils.js';
import { fetchText, politeDelay } from './http.js';

interface GupyRawJob {
  id: number | string;
  name?: string;
  description?: string;
  careerPageName?: string;
  type?: string;
  publishedDate?: string;
  applicationDeadline?: string;
  workplaceType?: string;
  city?: string;
  state?: string;
  jobUrl?: string;
}

interface GupyNextData {
  props?: {
    pageProps?: {
      initialJobList?: {
        data?: GupyRawJob[];
        pagination?: {
          total?: number;
          limit?: number;
          offset?: number;
        };
      };
    };
  };
}

function mapGupyModality(workplaceType?: string): WorkModality {
  const norm = (workplaceType ?? '').toLowerCase();
  if (norm === 'remote') return 'remoto';
  if (norm === 'hybrid') return 'hibrido';
  if (norm === 'on-site' || norm === 'onsite') return 'presencial';
  return 'nao_informado';
}

export function parseGupyNextData(html: string): {
  jobs: GupyRawJob[];
  total: number;
  limit: number;
} {
  const match = html.match(/<script[^>]*id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/i);
  if (!match) {
    throw new Error('Gupy não retornou __NEXT_DATA__ (possível bloqueio ou mudança de página).');
  }
  const parsed = JSON.parse(match[1]) as GupyNextData;
  const list = parsed.props?.pageProps?.initialJobList;
  const jobs = Array.isArray(list?.data) ? list.data : [];
  const total = Number(list?.pagination?.total ?? jobs.length);
  const limit = Number(list?.pagination?.limit ?? 12) || 12;
  return { jobs, total, limit };
}

const GENERIC_CAREER_PAGE_REGEX =
  /^(?:oportunidades?|carreiras?|vagas?|trabalhe\s+conosco|portal\s+(?:de\s+)?(?:carreiras?|vagas?)|recrutamento(?:\s+e\s+sele[cç][aã]o)?|banco\s+de\s+talentos|talent\s+pool|gupy|vem\s+ser.*|fa[cç]a\s+parte.*)$/i;

const IGNORED_GUPY_SUBDOMAINS = new Set(['portal', 'www', 'login', 'employability-portal']);

function formatSubdomainAsCompany(jobUrl: string): string {
  try {
    const host = new URL(jobUrl).hostname.toLowerCase();
    const match = host.match(/^([a-z0-9-]+)\.gupy\.io$/i);
    if (!match) return '';
    const sub = match[1];
    if (IGNORED_GUPY_SUBDOMAINS.has(sub)) return '';

    const cleaned = sub
      .replace(/^(?:carreiras|vagas|talentos|rh)-/i, '')
      .replace(/-(?:carreiras|vagas|talentos|rh)$/i, '')
      .replace(/[-_]+/g, ' ')
      .trim();

    if (!cleaned) return '';
    return cleaned.replace(/\b[a-zà-ÿ]/gi, (ch) => ch.toUpperCase());
  } catch {
    return '';
  }
}

export function resolveGupyCompanyName(
  careerPageName: string | undefined,
  jobUrl: string,
): string {
  const rawName = (careerPageName ?? '').replace(/\s+/g, ' ').trim();
  if (rawName && !GENERIC_CAREER_PAGE_REGEX.test(rawName)) {
    return rawName;
  }
  const fromUrl = formatSubdomainAsCompany(jobUrl);
  return fromUrl || rawName;
}

function toScrapedJob(raw: GupyRawJob): ScrapedJob | null {
  const title = (raw.name ?? '').trim();
  const url = (raw.jobUrl ?? '').trim();
  if (!title || !url) return null;

  const modality = mapGupyModality(raw.workplaceType);
  const city = (raw.city ?? '').trim();
  const state = (raw.state ?? '').trim();
  const locationLabel =
    modality === 'remoto'
      ? city
        ? `Remoto (${city}${state ? ` - ${state}` : ''})`
        : 'Remoto'
      : [city, state].filter(Boolean).join(' - ') || 'Bahia';

  const cleanDescription = raw.description ? stripHtml(raw.description) : undefined;
  const meta = cleanDescription ? extractJobMetadataFromText(cleanDescription) : {};

  return {
    source: 'gupy',
    sourceLabel: 'Gupy',
    externalId: String(raw.id),
    title,
    company: resolveGupyCompanyName(raw.careerPageName, url),
    city,
    state,
    locationLabel,
    modality,
    stipend: meta.stipend,
    benefits: meta.benefits,
    schedule: meta.schedule,
    description: cleanDescription,
    url,
    publishedAt: raw.publishedDate,
    deadlineAt: raw.applicationDeadline,
  };
}

async function fetchGupyPages(baseUrl: string, maxPages: number): Promise<ScrapedJob[]> {
  const collected: ScrapedJob[] = [];
  const limitPages = Math.max(1, Math.min(maxPages, 8));

  for (let page = 1; page <= limitPages; page += 1) {
    const pageUrl = page === 1 ? baseUrl : `${baseUrl}&page=${page}`;
    const res = await fetchText(pageUrl);
    if (!res.ok) {
      throw new Error(`Gupy HTTP ${res.status}`);
    }
    const { jobs, total, limit } = parseGupyNextData(res.text);
    for (const raw of jobs) {
      const mapped = toScrapedJob(raw);
      if (mapped) collected.push(mapped);
    }

    const fetchedSoFar = page * limit;
    if (jobs.length === 0 || fetchedSoFar >= total) {
      break;
    }
    await politeDelay(400, 900);
  }

  return collected;
}

export async function scanGupy(search: SearchSettings): Promise<ScrapedJob[]> {
  const cfg = search.sources.gupy;
  if (!cfg.enabled) return [];

  const deduped = new Map<string, ScrapedJob>();

  const bahiaJobs = await fetchGupyPages(
    'https://portal.gupy.io/job-search/term=estagio&state=Bahia',
    cfg.maxPages,
  );
  for (const job of bahiaJobs) {
    deduped.set(job.externalId, job);
  }

  if (search.includeRemote) {
    await politeDelay(500, 1000);
    const remoteJobs = await fetchGupyPages(
      'https://portal.gupy.io/job-search/term=estagio&workplaceTypes[]=remote',
      Math.min(2, cfg.maxPages),
    );
    for (const job of remoteJobs) {
      deduped.set(job.externalId, job);
    }
  }

  return [...deduped.values()];
}
