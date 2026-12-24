import { createHash } from 'node:crypto';
import { COURSE_PRESETS, RMS_CITIES } from '../config/presets.js';
import type { DispatchSettings, MatchedJob, ScrapedJob, SearchSettings } from '../config/types.js';
import { decorateMatchedJob } from './formatter.js';
import { hasWholePhrase, matchesKeywordSafely, normalizeText } from './text-utils.js';

export interface ActiveCourseRule {
  id: string;
  name: string;
  keywords: string[];
  excludeKeywords: string[];
}

export interface ActiveCityRule {
  id: string;
  name: string;
  aliases: string[];
}

const OTHER_BRAZILIAN_STATES = [
  'sp', 'rj', 'mg', 'es', 'pr', 'sc', 'rs', 'df', 'go', 'mt', 'ms',
  'ce', 'pe', 'rn', 'pb', 'al', 'se', 'pi', 'ma', 'pa', 'am', 'ap',
  'rr', 'ro', 'ac', 'to',
];

const INTERNSHIP_POSITIVE_PATTERN =
  /\b(estagio|estagiario|estagiaria|intern|internship|programa de estagio)\b/i;

const NON_INTERNSHIP_PATTERN =
  /\b(jovem aprendiz|menor aprendiz|aprendizagem|senior|pleno|coordenador|gerente|especialista|clt efetivo)\b/i;

export function buildJobKey(job: Pick<ScrapedJob, 'source' | 'externalId' | 'url' | 'title' | 'company'>): string {
  const ext = job.externalId.trim();
  if (ext) {
    return `${job.source}:${ext}`;
  }
  const seed = job.url.trim() || `${job.source}|${job.title}|${job.company}`;
  const hash = createHash('sha1').update(normalizeText(seed)).digest('hex').slice(0, 16);
  return `${job.source}:${hash}`;
}

export function resolveActiveCourseRules(search: SearchSettings): ActiveCourseRule[] {
  const enabledSet = new Set(search.enabledCourseIds);
  const rules: ActiveCourseRule[] = [];

  for (const preset of COURSE_PRESETS) {
    if (!enabledSet.has(preset.id)) continue;
    rules.push({
      id: preset.id,
      name: preset.name,
      keywords: preset.keywords,
      excludeKeywords: preset.excludeKeywords ?? [],
    });
  }

  for (const custom of search.customCourses) {
    if (!custom.name.trim()) continue;
    rules.push({
      id: custom.id,
      name: custom.name.trim(),
      keywords: custom.keywords.length > 0 ? custom.keywords : [custom.name.trim()],
      excludeKeywords: [],
    });
  }

  return rules;
}

export function resolveActiveCityRules(search: SearchSettings): ActiveCityRule[] {
  const enabledSet = new Set(search.enabledCityIds);
  const rules: ActiveCityRule[] = [];

  for (const city of RMS_CITIES) {
    if (!enabledSet.has(city.id)) continue;
    rules.push({
      id: city.id,
      name: city.name,
      aliases: [city.name, ...city.aliases],
    });
  }

  for (const customCity of search.customCities) {
    const trimmed = customCity.trim();
    if (!trimmed) continue;
    rules.push({
      id: `custom:${normalizeText(trimmed)}`,
      name: trimmed,
      aliases: [trimmed],
    });
  }

  return rules;
}

function isOutsideBahia(job: ScrapedJob): boolean {
  const normState = normalizeText(job.state);
  if (normState && normState !== 'ba' && normState !== 'bahia') {
    return true;
  }

  const normLoc = normalizeText(job.locationLabel);
  if (!normLoc) return false;
  if (hasWholePhrase(normLoc, 'ba') || hasWholePhrase(normLoc, 'bahia')) {
    return false;
  }

  for (const uf of OTHER_BRAZILIAN_STATES) {
    if (
      new RegExp(`(?:,|\\||-|\\/|\\s)${uf}(?:$|\\s|\\)|\\/)`, 'i').test(normLoc)
    ) {
      return true;
    }
  }
  return false;
}

export function matchLocation(
  job: ScrapedJob,
  search: SearchSettings,
  cityRules = resolveActiveCityRules(search),
): { ok: boolean; matchedCity?: string; reason?: string } {
  if (job.modality === 'remoto') {
    if (!search.includeRemote) {
      return { ok: false };
    }
    if (isOutsideBahia(job) && /presencial|somente para residentes de|apenas para/i.test(job.locationLabel)) {
      return { ok: false };
    }
    return { ok: true, matchedCity: 'Remoto', reason: 'Modalidade Remota' };
  }

  if (job.modality === 'hibrido' && !search.includeHybrid) {
    return { ok: false };
  }

  if (isOutsideBahia(job)) {
    return { ok: false };
  }

  if (cityRules.length === 0) {
    return { ok: true, matchedCity: job.city || job.locationLabel || 'Bahia', reason: 'Sem restrição de cidade' };
  }

  const locationFields = [job.city, job.locationLabel, job.title]
    .filter(Boolean)
    .map((v) => normalizeText(v));

  for (const city of cityRules) {
    for (const alias of city.aliases) {
      const normAlias = normalizeText(alias);
      if (locationFields.some((field) => hasWholePhrase(field, normAlias))) {
        return { ok: true, matchedCity: city.name, reason: `Cidade: ${city.name}` };
      }
    }
  }

  // Fallback for remote keywords embedded in title/location when modality wasn't parsed
  if (search.includeRemote) {
    const rawCombined = `${job.locationLabel} ${job.title}`;
    if (/\b(remoto|home office|100% remoto|teletrabalho)\b/i.test(rawCombined)) {
      return { ok: true, matchedCity: 'Remoto', reason: 'Remoto' };
    }
  }

  // Email alerts are typically already pre-filtered by the user's alert settings
  if (job.source === 'email' && !job.city && !job.state) {
    return { ok: true, matchedCity: 'Alerta de E-mail', reason: 'Alerta de E-mail (BA/Remoto)' };
  }

  return { ok: false };
}

export function isInternshipCompatible(job: ScrapedJob): boolean {
  const normTitle = normalizeText(job.title);
  const normDesc = normalizeText(`${job.description ?? ''} ${job.requirements ?? ''}`);

  if (INTERNSHIP_POSITIVE_PATTERN.test(normTitle)) {
    return true;
  }

  if (NON_INTERNSHIP_PATTERN.test(normTitle) && !INTERNSHIP_POSITIVE_PATTERN.test(normTitle)) {
    return false;
  }

  // CIEE, Nube, Super Estágios, IEL and Empregare endpoints are already filtered to internships, unless labeled Aprendiz
  if (
    (job.source === 'ciee' ||
      job.source === 'nube' ||
      job.source === 'superestagios' ||
      job.source === 'iel' ||
      job.source === 'empregare') &&
    !/\baprendiz\b/i.test(normTitle)
  ) {
    return true;
  }

  return INTERNSHIP_POSITIVE_PATTERN.test(normDesc);
}

function toAsciiPreservingCase(text: string): string {
  return text.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

/**
 * Strips optional "Diferenciais / Desejável" sections so nice-to-have skills
 * (like "interesse em automação ou programação") do not override required courses.
 */
export function stripDesirableSections(text: string): string {
  if (!text) return '';
  const ascii = toAsciiPreservingCase(text);
  const pattern =
    /(?:diferenciais|qualificacoes\s+desejaveis|requisitos\s+desejaveis|conhecimentos\s+desejaveis|sera\s+considerado\s+um\s+diferencial|diferencial|desejavel)\s*:\s*[\s\S]*?(?=(?:\n\s*\n|\n\s*(?:requisitos?(?:\s+e\s+qualificacoes)?|pre-?requisitos?|formacao(?:\s+academica)?|cursos?(?:\s+aceitos|\s+exigidos)?|escolaridade|responsabilidades(?:\s+e\s+atribuicoes)?|atribuicoes|atividades|o\s+que\s+buscamos|o\s+que\s+voce\s+precisa|perfil|qualificacoes|jornada|horario|bolsa|local(?:\s+de\s+trabalho)?)\b|informacoes\s+adicionais|beneficios\s*:|sobre\s+a\s+empresa|etapas\s+do\s+processo|remuneracao\s*:|$))/gi;
  return ascii.replace(pattern, '\n').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
}

export function extractExplicitCourseSpans(rawRequiredText: string): string[] {
  if (!rawRequiredText) return [];
  const ascii = toAsciiPreservingCase(rawRequiredText);
  const spans: string[] = [];

  const pushClean = (candidate?: string) => {
    const cleaned = candidate?.replace(/\s+/g, ' ').trim();
    if (cleaned && cleaned.length >= 3) {
      spans.push(cleaned);
    }
  };

  const patterns = [
    /(?:cursos?(?:\s+aceitos|\s+exigidos|\s+elegiveis?)?|formacao(?:\s+academica)?|graduacao\s+exigida|escolaridade)\s*:\s*([^.;\n]+)/gi,
    /(?:estudantes?|alunos?|graduandos?|academicos?|universitarios?)\s+(?:do\s+[^\n.;:]{1,45}?\s+)?(?:da\s+|do\s+|de\s+)?(?:graduacao|curso|cursos|ensino\s+superior|nivel\s+superior|faculdade|tecnologo|tecnico)\s+(?:em|de|na\s+area\s+de)\s+([^.;\n]+)/gi,
    /(?:cursando(?:\s+(?:entre|a\s+partir|do|o)\s+[^\n.;:]{1,40})?|graduacao(?:\s+em\s+andamento|\s+completa\s+ou\s+cursando)?|ensino\s+superior(?:\s+em\s+andamento|\s+cursando)?|curso\s+superior(?:\s+em\s+andamento|\s+cursando)?|bacharelado|tecnologo|tecnico)\s+(?:nos?\s+cursos?\s+(?:de|em)|na\s+area\s+de|em)\s+([^.;\n]+)/gi,
    /(?:dos?\s+)?cursos?\s+de\s+([^.;\n]{3,220})/gi,
    /(?:cursando(?:\s+ensino\s+superior)?|estudantes?\s+de|alunos?\s+de)\s+([^.;\n]{3,200})/gi,
    /(?:pre-?requisitos?|requisitos(?:\s+e\s+qualificacoes)?)\s*:\s*([^.\n;]+)/gi,
    /(?:^|\n)\s*requisitos\s+e\s+qualificacoes\s*\n\s*([^\n]{3,240})/gi,
  ];

  for (const re of patterns) {
    let match: RegExpExecArray | null;
    while ((match = re.exec(ascii)) !== null) {
      pushClean(match[1]);
    }
  }

  return [...new Set(spans)];
}

const PRESET_CATEGORY_BY_ID = new Map(COURSE_PRESETS.map((p) => [p.id, p.category]));
const PRESET_LEVEL_BY_ID = new Map(COURSE_PRESETS.map((p) => [p.id, p.level]));

const GENERIC_ENGINEERING_SPAN_PATTERN = /\b(?:engenharias|todas\s+as\s+engenharias|area\s+de\s+engenharia)\b/;
const GENERIC_TI_SPAN_PATTERN =
  /\b(?:tecnologia\s+da\s+informacao|areas?\s+de\s+ti|cursos?\s+de\s+ti|computacao|informatica)\b/;

const TECHNICAL_ONLY_TITLE_PATTERN =
  /\b(?:estagio\s+tecnico|estagiari[oa]\s+tecnico|tecnico\s+em\s+estagio|estagio\s+de\s+nivel\s+tecnico|nivel\s+tecnico|cursando\s+nivel\s+medio|nivel\s+medio|ensino\s+medio)\b/i;
const HIGH_SCHOOL_ONLY_SPAN_PATTERN =
  /\b(?:ensino\s+medio|nivel\s+medio|medio[\s-]tecnico)\b/i;
const SUPERIOR_MENTION_PATTERN =
  /\b(?:ensino\s+superior|nivel\s+superior|curso\s+superior|graduacao|bacharelado|licenciatura|tecnologo)\b/i;

function isHighSchoolOnlyJob(job: ScrapedJob, strictPoolRaw: string): boolean {
  const normTitle = normalizeText(job.title);
  const normStrict = normalizeText(strictPoolRaw);
  const hasHighSchool =
    /\b(?:nivel\s+medio|ensino\s+medio|cursando\s+nivel\s+medio|medio[\s-]tecnico)\b/.test(normTitle) ||
    HIGH_SCHOOL_ONLY_SPAN_PATTERN.test(normStrict);
  if (!hasHighSchool) return false;
  if (SUPERIOR_MENTION_PATTERN.test(normTitle) || SUPERIOR_MENTION_PATTERN.test(normStrict)) {
    return false;
  }
  return true;
}

function isTechnicalOnlyJob(job: ScrapedJob, strictPoolRaw: string, rawRequiredBody: string): boolean {
  const normTitle = normalizeText(job.title);
  const normReq = normalizeText(job.requirements ?? '');
  const normStrict = normalizeText(strictPoolRaw);
  const normBody = normalizeText(rawRequiredBody);

  const explicitSpanSaysTechnical =
    /curso\s+elegivel\s*:\s*tecnico\s+em\b/.test(normBody) ||
    /cursos?(?:\s+aceitos|\s+exigidos|\s+elegiveis?)?\s*:\s*tecnico\s+em\b/.test(normBody) ||
    /^tecnico\s+em\b/.test(normStrict);

  const signalsTechnical =
    TECHNICAL_ONLY_TITLE_PATTERN.test(normTitle) ||
    explicitSpanSaysTechnical ||
    (/\bnivel\s+tecnico\b/.test(normReq) && !SUPERIOR_MENTION_PATTERN.test(normReq));

  if (!signalsTechnical) return false;

  // Allow superior/tecnologo matches if the job explicitly states it also accepts higher education
  if (SUPERIOR_MENTION_PATTERN.test(normTitle)) return false;
  if (SUPERIOR_MENTION_PATTERN.test(normStrict)) return false;
  if (explicitSpanSaysTechnical) return true;
  if (SUPERIOR_MENTION_PATTERN.test(normBody)) return false;

  return true;
}

function getCoreCourseTerms(preset: (typeof COURSE_PRESETS)[number]): string[] {
  const base = [preset.name, preset.keywords[0], preset.keywords[1]].filter(
    (v): v is string => Boolean(v),
  );
  // Avoid duty-only words in core course-list detection
  const dutyWords = new Set([
    'administrativo',
    'administrativa',
    'rotinas administrativas',
    'financeiro',
    'comercial',
    'compras',
    'suprimentos',
    'laboratorio',
    'obras',
    'drogaria',
    'cozinha',
    'academia',
    'esporte',
  ]);
  const extras = preset.keywords.slice(2).filter((kw) => {
    const n = normalizeText(kw);
    return (
      !dutyWords.has(n) &&
      (/^(?:eng|engenharia|contabilidade|contabil|ads|arquitetura|farmacia|direito|psicologia|nutricao|biomedicina|odontologia|enfermagem|fisioterapia|veterinaria|tecnico em)\b/.test(
        n,
      ) ||
        n === 't.i' ||
        n === 'ti')
    );
  });
  return [...new Set([...base, ...extras])];
}

function detectExplicitCatalogCategories(
  explicitSpans: string[],
  customCourses: SearchSettings['customCourses'],
): {
  matchedCount: number;
  categories: Set<string>;
  hasCorrelatas: boolean;
  hasAnyCoursePhrase: boolean;
  hasGenericFamily: boolean;
} {
  const combined = explicitSpans.join(' ; ');
  const normCombined = normalizeText(combined);
  const hasAnyCoursePhrase =
    /\b(qualquer\s+curso|todos\s+os\s+cursos|diversos\s+cursos|qualquer\s+graduacao|todas\s+as\s+graduacoes)\b/.test(
      normCombined,
    );
  const hasCorrelatas =
    /\b(areas?\s+correlatas?|areas?\s+afins?|cursos?\s+afins?|cursos?\s+correlatos?)\b/.test(
      normCombined,
    );
  const hasGenericFamily =
    GENERIC_ENGINEERING_SPAN_PATTERN.test(normCombined) ||
    GENERIC_TI_SPAN_PATTERN.test(normCombined);

  let matchedCount = 0;
  const categories = new Set<string>();

  for (const preset of COURSE_PRESETS) {
    const coreTerms = getCoreCourseTerms(preset);
    const hit = coreTerms.some((term) => matchesKeywordSafely(combined, normCombined, term));
    if (hit) {
      matchedCount += 1;
      categories.add(preset.category);
    }
  }

  for (const custom of customCourses) {
    if (!custom.name.trim()) continue;
    const hit = [custom.name, ...custom.keywords].some((term) =>
      matchesKeywordSafely(combined, normCombined, term),
    );
    if (hit) matchedCount += 1;
  }

  return { matchedCount, categories, hasCorrelatas, hasAnyCoursePhrase, hasGenericFamily };
}

export function matchJob(
  job: ScrapedJob,
  search: SearchSettings,
  dispatch: Pick<DispatchSettings, 'template' | 'telegramLinkLabel' | 'showMissingCompensation'>,
): MatchedJob | null {
  if (!isInternshipCompatible(job)) {
    return null;
  }

  const fullRawBody = [
    job.title,
    job.company,
    job.description ?? '',
    job.requirements ?? '',
    job.benefits ?? '',
  ].join(' ');
  const fullNormBody = normalizeText(fullRawBody);

  // Global exclude keywords
  for (const kw of search.excludeKeywords) {
    if (matchesKeywordSafely(fullRawBody, fullNormBody, kw)) {
      return null;
    }
  }

  const cityMatch = matchLocation(job, search);
  if (!cityMatch.ok) {
    return null;
  }

  const requiredDescRaw = stripDesirableSections(job.description ?? '');
  const requiredReqRaw = stripDesirableSections(job.requirements ?? '');
  const rawRequiredBody = [job.title, requiredReqRaw, requiredDescRaw].filter(Boolean).join('\n');
  const normRequiredBody = normalizeText(rawRequiredBody);

  const explicitSpans = extractExplicitCourseSpans(
    [requiredReqRaw, requiredDescRaw].filter(Boolean).join('\n'),
  );
  const explicitOnlyMeta = detectExplicitCatalogCategories(explicitSpans, search.customCourses);
  const combinedExplicitMeta =
    explicitOnlyMeta.matchedCount > 0 || explicitOnlyMeta.hasGenericFamily
      ? explicitOnlyMeta
      : detectExplicitCatalogCategories([job.title, ...explicitSpans], search.customCourses);

  const useStrictExplicitList =
    (combinedExplicitMeta.matchedCount > 0 || combinedExplicitMeta.hasGenericFamily) &&
    !combinedExplicitMeta.hasAnyCoursePhrase;

  const strictPoolRaw =
    explicitOnlyMeta.matchedCount > 0 || explicitOnlyMeta.hasGenericFamily
      ? explicitSpans.join('\n')
      : [job.title, ...explicitSpans].join('\n');
  const strictPoolNorm = normalizeText(strictPoolRaw);

  const highSchoolOnly = isHighSchoolOnlyJob(job, strictPoolRaw);
  if (highSchoolOnly && !/\bmedio[\s-]tecnico\b/i.test(normalizeText(strictPoolRaw))) {
    return null;
  }

  const technicalOnly = isTechnicalOnlyJob(job, strictPoolRaw, rawRequiredBody) || highSchoolOnly;

  const courseRules = resolveActiveCourseRules(search);
  const extraKws = search.extraKeywords.map((k) => k.trim()).filter(Boolean);
  const matchedCourses: string[] = [];

  for (const rule of courseRules) {
    const excluded = rule.excludeKeywords.some((ek) =>
      matchesKeywordSafely(fullRawBody, fullNormBody, ek),
    );
    if (excluded) continue;

    const ruleLevel = PRESET_LEVEL_BY_ID.get(rule.id);
    if (technicalOnly && ruleLevel && ruleLevel !== 'tecnico') {
      continue;
    }

    if (useStrictExplicitList) {
      const directExplicitHit = rule.keywords.some((kw) =>
        matchesKeywordSafely(strictPoolRaw, strictPoolNorm, kw),
      );
      if (directExplicitHit) {
        matchedCourses.push(rule.name);
        continue;
      }

      const ruleCat = PRESET_CATEGORY_BY_ID.get(rule.id);
      const isGenericEngineeringSpan =
        ruleCat === 'Engenharias & Indústria' &&
        GENERIC_ENGINEERING_SPAN_PATTERN.test(strictPoolNorm);
      const isGenericTiSpan =
        ruleCat === 'Tecnologia da Informação' &&
        GENERIC_TI_SPAN_PATTERN.test(strictPoolNorm);
      if (isGenericEngineeringSpan || isGenericTiSpan) {
        matchedCourses.push(rule.name);
        continue;
      }

      if (
        combinedExplicitMeta.hasCorrelatas &&
        ruleCat &&
        combinedExplicitMeta.categories.has(ruleCat)
      ) {
        const bodyKeywordHit = rule.keywords.some((kw) =>
          matchesKeywordSafely(rawRequiredBody, normRequiredBody, kw),
        );
        if (bodyKeywordHit) {
          matchedCourses.push(rule.name);
        }
      }
      continue;
    }

    const hit = rule.keywords.some((kw) =>
      matchesKeywordSafely(rawRequiredBody, normRequiredBody, kw),
    );
    if (hit) {
      matchedCourses.push(rule.name);
    }
  }

  const matchedExtras: string[] = [];
  for (const extra of extraKws) {
    if (matchesKeywordSafely(rawRequiredBody, normRequiredBody, extra)) {
      matchedExtras.push(extra);
    }
  }

  if ((courseRules.length > 0 || extraKws.length > 0) && matchedCourses.length === 0 && matchedExtras.length === 0) {
    return null;
  }

  const displayMatches =
    matchedCourses.length > 0
      ? matchedCourses
      : matchedExtras.length > 0
        ? matchedExtras.map((e) => `Palavra-chave: ${e}`)
        : ['Qualquer curso'];

  const reasonParts = [cityMatch.reason, `Cursos: ${displayMatches.join(', ')}`].filter(Boolean);

  return decorateMatchedJob(
    job,
    {
      jobKey: buildJobKey(job),
      matchedCourses: displayMatches,
      matchedCity: cityMatch.matchedCity,
      matchReason: reasonParts.join(' | '),
    },
    dispatch.template,
    dispatch.telegramLinkLabel,
    { showMissingCompensation: dispatch.showMissingCompensation },
  );
}
