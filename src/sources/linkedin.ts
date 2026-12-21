import { load } from 'cheerio';
import type { ScrapedJob, SearchSettings, WorkModality } from '../config/types.js';
import { extractJobMetadataFromText } from '../services/compensation.js';
import { matchLocation } from '../services/matcher.js';
import { stripHtml } from '../services/text-utils.js';
import { fetchText, politeDelay } from './http.js';

function detectModalityFromText(text: string): WorkModality {
  if (/\b(remoto|home office|100% remoto|teletrabalho)\b/i.test(text)) return 'remoto';
  if (/\b(hibrido|híbrido|hybrid)\b/i.test(text)) return 'hibrido';
  if (/\b(presencial|on-site)\b/i.test(text)) return 'presencial';
  return 'nao_informado';
}

function cleanLinkedInJobUrl(rawHref: string, id: string): string {
  try {
    const u = new URL(rawHref);
    u.search = '';
    u.hash = '';
    return u.toString();
  } catch {
    return id ? `https://br.linkedin.com/jobs/view/${id}` : rawHref;
  }
}

export function parseLinkedInSearchCards(html: string, forcedModality?: WorkModality): ScrapedJob[] {
  const $ = load(html);
  const jobs: ScrapedJob[] = [];

  $('li').each((_, li) => {
    const card = $(li).find('.job-search-card').first();
    if (!card.length) return;

    const urn = card.attr('data-entity-urn') || '';
    const urnMatch = urn.match(/jobPosting:(\d+)/);
    const id = urnMatch ? urnMatch[1] : '';
    const href = card.find('a.base-card__full-link').attr('href') || '';
    const title = card.find('.base-search-card__title').text().replace(/\s+/g, ' ').trim();
    const company = card.find('.base-search-card__subtitle').text().replace(/\s+/g, ' ').trim();
    const locationLabel = card.find('.job-search-card__location').text().replace(/\s+/g, ' ').trim();
    const publishedAt = card.find('time.job-search-card__listdate, time.job-search-card__listdate--new').attr('datetime');

    if (!title || (!id && !href)) return;

    const cleanUrl = cleanLinkedInJobUrl(href, id);
    const externalId = id || cleanUrl;
    const modality = forcedModality ?? detectModalityFromText(`${title} ${locationLabel}`);
    const [cityPart = '', statePart = ''] = locationLabel.split(',').map((s) => s.trim());

    jobs.push({
      source: 'linkedin',
      sourceLabel: 'LinkedIn',
      externalId,
      title,
      company,
      city: cityPart,
      state: statePart,
      locationLabel: locationLabel || 'Salvador, BA',
      modality,
      url: cleanUrl,
      publishedAt,
    });
  });

  return jobs;
}

function isBlockedLinkedInResponse(status: number, body: string): boolean {
  if (status === 429 || status === 999 || status === 403) return true;
  return /authwall|checkpoint\/challenge|captcha|security verification/i.test(body);
}

async function fetchLinkedInJobDetails(id: string): Promise<{ description: string; modality?: WorkModality } | null> {
  const url = `https://www.linkedin.com/jobs-guest/jobs/api/jobPosting/${encodeURIComponent(id)}`;
  const res = await fetchText(url);
  if (isBlockedLinkedInResponse(res.status, res.text)) {
    throw new Error(`LINKEDIN_RATE_LIMIT_${res.status}`);
  }
  if (!res.ok) return null;

  const $ = load(res.text);
  const markup = $('.show-more-less-html__markup, .description__text').first();
  const desc = stripHtml(markup.html() ?? markup.text());
  const criteriaText = $('.description__job-criteria-list').text();
  const modality = detectModalityFromText(`${desc} ${criteriaText}`);
  return {
    description: desc,
    modality: modality === 'nao_informado' ? undefined : modality,
  };
}

export async function scanLinkedIn(
  search: SearchSettings,
  isAlreadySeen?: (externalId: string) => boolean,
): Promise<{ jobs: ScrapedJob[]; warning?: string }> {
  const cfg = search.sources.linkedin;
  if (!cfg.enabled) return { jobs: [] };

  const deduped = new Map<string, ScrapedJob>();
  const maxPages = Math.max(1, Math.min(cfg.maxPages, 3));
  let warning: string | undefined;

  const queries: Array<{ url: string; forcedModality?: WorkModality }> = [
    {
      url:
        'https://www.linkedin.com/jobs-guest/jobs/api/seeMoreJobPostings/search' +
        '?keywords=estagio&location=Salvador%2C%20Bahia%2C%20Brazil&f_JT=I&sortBy=DD',
    },
  ];

  if (search.includeRemote) {
    queries.push({
      url:
        'https://www.linkedin.com/jobs-guest/jobs/api/seeMoreJobPostings/search' +
        '?keywords=estagio&location=Brazil&f_JT=I&f_WT=2&sortBy=DD',
      forcedModality: 'remoto',
    });
  }

  outer: for (const query of queries) {
    for (let page = 0; page < maxPages; page += 1) {
      const pageUrl = `${query.url}&start=${page * 25}`;
      const res = await fetchText(pageUrl);
      if (isBlockedLinkedInResponse(res.status, res.text)) {
        warning = `LinkedIn bloqueou consultas diretas neste IP (HTTP ${res.status} / authwall). Para receber vagas do LinkedIn sem bloqueio, ative "Alertas de E-mail (IMAP)" na aba Fontes.`;
        break outer;
      }
      if (!res.ok) {
        warning = `LinkedIn HTTP ${res.status}`;
        break outer;
      }

      const cards = parseLinkedInSearchCards(res.text, query.forcedModality);
      if (cards.length === 0) break;
      for (const card of cards) {
        deduped.set(card.externalId, card);
      }
      await politeDelay(900, 1600);
    }
  }

  const jobs = [...deduped.values()];

  if (cfg.fetchDetails && !warning) {
    let detailsFetched = 0;
    for (const job of jobs) {
      if (detailsFetched >= 8) break;
      if (isAlreadySeen && isAlreadySeen(job.externalId)) continue;
      if (!matchLocation(job, search).ok) continue;
      if (!/^\d+$/.test(job.externalId)) continue;

      try {
        await politeDelay(900, 1500);
        const det = await fetchLinkedInJobDetails(job.externalId);
        detailsFetched += 1;
        if (det?.description) {
          job.description = det.description;
          const meta = extractJobMetadataFromText(det.description);
          job.stipend = job.stipend ?? meta.stipend;
          job.benefits = job.benefits ?? meta.benefits;
          job.schedule = job.schedule ?? meta.schedule;
          if (det.modality && job.modality === 'nao_informado') {
            job.modality = det.modality;
          }
        }
      } catch (error) {
        const msg = (error as Error).message;
        if (msg.startsWith('LINKEDIN_RATE_LIMIT')) {
          warning = 'LinkedIn limitou detalhes durante a coleta; vagas parciais mantidas.';
          break;
        }
      }
    }
  }

  return { jobs, warning };
}
