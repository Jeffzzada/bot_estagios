import {
  COURSE_PRESETS,
  DEFAULT_ENABLED_CITY_IDS,
  DEFAULT_ENABLED_COURSE_IDS,
  RMS_CITIES,
} from '../config/presets.js';
import type { ConfigStore } from '../config/store.js';
import type {
  AppConfig,
  CustomCourse,
  JobSourceId,
  MatchedJob,
  SearchSettings,
} from '../config/types.js';
import { DuplicateJobError, SendingPausedError, type JobDispatcher } from './dispatcher.js';
import { resolveActiveCityRules, resolveActiveCourseRules } from './matcher.js';
import type { JobScannerService } from './scanner.js';
import { normalizeText } from './text-utils.js';

export interface FilterCommandResult {
  handled: boolean;
  reply: string;
  changed: boolean;
}

function findCoursePreset(query: string) {
  const norm = normalizeText(query);
  if (!norm) return undefined;

  const exact = COURSE_PRESETS.find(
    (c) => normalizeText(c.id) === norm || normalizeText(c.name) === norm,
  );
  if (exact) return exact;

  const byAlias = COURSE_PRESETS.find((c) =>
    c.keywords.some((kw) => normalizeText(kw) === norm),
  );
  if (byAlias) return byAlias;

  const partial = COURSE_PRESETS.filter((c) => normalizeText(c.name).includes(norm));
  if (partial.length === 1) return partial[0];
  return undefined;
}

export interface ParsedCourseList {
  enabledPresetIds: string[];
  customCourses: CustomCourse[];
  labels: string[];
  matchKeywords: string[];
}

function resolveSingleCourseTerm(
  term: string,
  existingCustom: CustomCourse[],
): { presetId?: string; custom?: CustomCourse; label: string; keywords: string[] } | null {
  const clean = term.trim();
  if (!clean) return null;

  const preset = findCoursePreset(clean);
  if (preset) {
    return { presetId: preset.id, label: preset.name, keywords: [preset.name, ...preset.keywords] };
  }

  const norm = normalizeText(clean);
  const custom = existingCustom.find(
    (c) =>
      normalizeText(c.name) === norm ||
      c.keywords.some((kw) => normalizeText(kw) === norm) ||
      normalizeText(c.name).includes(norm),
  );
  if (custom) {
    return {
      custom,
      label: custom.name,
      keywords: custom.keywords.length > 0 ? [custom.name, ...custom.keywords] : [custom.name],
    };
  }

  return null;
}

export function parseCourseListInput(
  raw: string,
  existingCustom: CustomCourse[] = [],
): ParsedCourseList {
  const segments = raw
    .split(/[,;+|]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  const enabledIds = new Set<string>();
  const customMap = new Map<string, CustomCourse>();
  const labels: string[] = [];
  const labelSet = new Set<string>();
  const keywordSet = new Set<string>();

  const addEntry = (
    entry: { presetId?: string; custom?: CustomCourse; label: string; keywords: string[] },
  ) => {
    if (entry.presetId) enabledIds.add(entry.presetId);
    if (entry.custom) customMap.set(normalizeText(entry.custom.name), entry.custom);
    if (!labelSet.has(entry.label)) {
      labelSet.add(entry.label);
      labels.push(entry.label);
    }
    for (const kw of entry.keywords) {
      if (kw.trim()) keywordSet.add(kw.trim());
    }
  };

  for (const segment of segments) {
    const direct = resolveSingleCourseTerm(segment, existingCustom);
    if (direct) {
      addEntry(direct);
      continue;
    }

    // Try splitting "ads e farmacia" (without breaking "engenharia de controle e automacao", tested above)
    const eParts = segment
      .split(/\s+e\s+/i)
      .map((s) => s.trim())
      .filter(Boolean);
    if (eParts.length > 1) {
      const resolvedE = eParts.map((part) => resolveSingleCourseTerm(part, existingCustom));
      if (resolvedE.every(Boolean)) {
        for (const item of resolvedE) {
          if (item) addEntry(item);
        }
        continue;
      }
    }

    // Try space-separated known course tokens (e.g. "ads contabeis farmacia")
    const wordTokens = segment.split(/\s+/).filter(Boolean);
    if (wordTokens.length > 1) {
      const meaningfulTokens = wordTokens.filter(
        (w) => !['de', 'da', 'do', 'dos', 'das', 'e', 'em'].includes(normalizeText(w)),
      );
      const resolvedWords = meaningfulTokens.map((w) => resolveSingleCourseTerm(w, existingCustom));
      const matchedCount = resolvedWords.filter(Boolean).length;
      if (matchedCount >= 2 || (meaningfulTokens.length > 1 && matchedCount === meaningfulTokens.length)) {
        meaningfulTokens.forEach((tok, idx) => {
          const hit = resolvedWords[idx];
          if (hit) {
            addEntry(hit);
          } else if (tok.length >= 3) {
            addEntry({
              custom: { id: `custom_${Date.now()}_${idx}`, name: tok, keywords: [tok] },
              label: tok,
              keywords: [tok],
            });
          }
        });
        continue;
      }
    }

    addEntry({
      custom: { id: `custom_${Date.now()}_${labels.length}`, name: segment, keywords: [segment] },
      label: segment,
      keywords: [segment],
    });
  }

  return {
    enabledPresetIds: [...enabledIds],
    customCourses: [...customMap.values()],
    labels,
    matchKeywords: [...keywordSet],
  };
}

function findCityPreset(query: string) {
  const norm = normalizeText(query);
  if (!norm) return undefined;
  return RMS_CITIES.find(
    (c) =>
      normalizeText(c.id) === norm ||
      normalizeText(c.name) === norm ||
      c.aliases.some((a) => normalizeText(a) === norm) ||
      normalizeText(c.name).includes(norm),
  );
}

function splitCourseEditTerms(raw: string, existingCustom: CustomCourse[]): string[] {
  const segments = raw
    .split(/[,;+|]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  const terms: string[] = [];
  for (const segment of segments) {
    if (resolveSingleCourseTerm(segment, existingCustom)) {
      terms.push(segment);
      continue;
    }

    const eParts = segment
      .split(/\s+e\s+/i)
      .map((s) => s.trim())
      .filter(Boolean);
    if (eParts.length > 1 && eParts.every((part) => Boolean(resolveSingleCourseTerm(part, existingCustom)))) {
      terms.push(...eParts);
      continue;
    }

    const words = segment.split(/\s+/).filter(Boolean);
    if (words.length > 1) {
      const meaningful = words.filter(
        (w) => !['de', 'da', 'do', 'dos', 'das', 'e', 'em'].includes(normalizeText(w)),
      );
      const resolved = meaningful.map((w) => resolveSingleCourseTerm(w, existingCustom));
      if (
        resolved.filter(Boolean).length >= 2 ||
        (meaningful.length > 1 && resolved.every(Boolean))
      ) {
        for (const w of meaningful) {
          if (w.length >= 2) terms.push(w);
        }
        continue;
      }
    }

    terms.push(segment);
  }
  return terms;
}

export async function executeFilterCommand(
  rawInput: string,
  store: ConfigStore,
): Promise<FilterCommandResult> {
  const trimmed = rawInput
    .trim()
    .replace(/^[!/](\S+?)(?:@\S+)?(?=\s|$)/, '$1');
  const parts = trimmed.split(/\s+/);
  const cmd = (parts[0] ?? '').toLowerCase();
  const argStr = trimmed.slice(cmd.length).trim();
  const search = store.getConfig().search;

  const isCourseCommand = cmd === 'curso' || (cmd === 'cursos' && parts.length > 1);
  if (isCourseCommand) {
    const sub = (parts[1] ?? '').toLowerCase();
    const rest = trimmed.replace(/^cursos?\s+\S+\s*/i, '').trim();

    if (!sub || sub === 'list' || sub === 'listar') {
      const active = resolveActiveCourseRules(search).map((c) => `• ${c.name}`);
      return {
        handled: true,
        changed: false,
        reply:
          `📚 Cursos ativos (${active.length}):\n${active.join('\n') || 'Nenhum'}\n\n` +
          `Use:\n• curso add <nome1, nome2>\n• cursos del <nome1, nome2>\n• curso somente <nome1, nome2>\n• curso padrao`,
      };
    }

    if (sub === 'padrao' || sub === 'padrão' || sub === 'reset') {
      await store.updateConfig({
        search: {
          ...search,
          enabledCourseIds: [...DEFAULT_ENABLED_COURSE_IDS],
          customCourses: [],
        },
      });
      return {
        handled: true,
        changed: true,
        reply: '⭐ Cursos restaurados para os 7 padrões (ADS, Adm, Contábeis, Farmácia, Eng. Computação, Eng. Controle e Automação, Eng. Mecânica).',
      };
    }

    if (
      (sub === 'somente' || sub === 'so' || sub === 'só' || sub === 'apenas' || sub === 'only' || sub === 'set')
    ) {
      if (!rest) {
        return {
          handled: true,
          changed: false,
          reply: 'Use: curso somente ads | curso somente ads, farmacia | curso somente engenharia mecanica, direito',
        };
      }
      const parsedCourses = parseCourseListInput(rest, search.customCourses);
      if (parsedCourses.labels.length === 0) {
        return {
          handled: true,
          changed: false,
          reply: '⚠️ Informe pelo menos um curso válido. Ex: curso somente ads, farmacia',
        };
      }
      await store.updateConfig({
        search: {
          ...search,
          enabledCourseIds: parsedCourses.enabledPresetIds,
          customCourses: parsedCourses.customCourses,
        },
      });
      return {
        handled: true,
        changed: true,
        reply:
          `🎯 Filtro atualizado para SOMENTE (${parsedCourses.labels.length}):\n` +
          parsedCourses.labels.map((l) => `• ${l}`).join('\n'),
      };
    }

    if ((sub === 'add' || sub === 'adicionar' || sub === '+') && rest) {
      const terms = splitCourseEditTerms(rest, search.customCourses);
      const nextIds = new Set(search.enabledCourseIds);
      const nextCustom = [...search.customCourses];
      const addedNames: string[] = [];
      const alreadyActive: string[] = [];

      for (const term of terms) {
        const preset = findCoursePreset(term);
        if (preset) {
          if (nextIds.has(preset.id)) {
            alreadyActive.push(preset.name);
          } else {
            nextIds.add(preset.id);
            addedNames.push(preset.name);
          }
          continue;
        }

        const normTerm = normalizeText(term);
        if (nextCustom.some((c) => normalizeText(c.name) === normTerm)) {
          alreadyActive.push(term);
          continue;
        }
        nextCustom.push({
          id: `custom_${Date.now()}_${nextCustom.length}`,
          name: term,
          keywords: [term],
        });
        addedNames.push(term);
      }

      const changed = addedNames.length > 0;
      if (changed) {
        await store.updateConfig({
          search: {
            ...search,
            enabledCourseIds: [...nextIds],
            customCourses: nextCustom,
          },
        });
      }

      const lines: string[] = [];
      if (addedNames.length > 0) {
        lines.push(`✅ Cursos ativados (${addedNames.length}):\n${addedNames.map((n) => `• ${n}`).join('\n')}`);
      }
      if (alreadyActive.length > 0) {
        lines.push(`ℹ️ Já estavam ativos: ${alreadyActive.join(', ')}`);
      }
      return {
        handled: true,
        changed,
        reply: lines.join('\n\n') || '⚠️ Informe pelo menos um curso válido.',
      };
    }

    if ((sub === 'del' || sub === 'rm' || sub === 'remover' || sub === '-') && rest) {
      const terms = splitCourseEditTerms(rest, search.customCourses);
      let nextIds = [...search.enabledCourseIds];
      let nextCustom = [...search.customCourses];
      const removedNames: string[] = [];
      const notFoundTerms: string[] = [];

      for (const term of terms) {
        const normTerm = normalizeText(term);
        const preset = findCoursePreset(term);
        if (preset && nextIds.includes(preset.id)) {
          nextIds = nextIds.filter((id) => id !== preset.id);
          removedNames.push(preset.name);
          continue;
        }

        const matchingCustom = nextCustom.filter(
          (c) => normalizeText(c.name) === normTerm || normalizeText(c.name).includes(normTerm),
        );
        if (matchingCustom.length > 0) {
          const removeSet = new Set(matchingCustom.map((c) => c.id));
          nextCustom = nextCustom.filter((c) => !removeSet.has(c.id));
          for (const c of matchingCustom) {
            removedNames.push(c.name);
          }
          continue;
        }

        // Fallback: check active preset names by partial match if unique
        const activePresetMatches = COURSE_PRESETS.filter(
          (p) => nextIds.includes(p.id) && normalizeText(p.name).includes(normTerm),
        );
        if (activePresetMatches.length === 1) {
          const matchedPreset = activePresetMatches[0];
          nextIds = nextIds.filter((id) => id !== matchedPreset.id);
          removedNames.push(matchedPreset.name);
          continue;
        }

        notFoundTerms.push(term);
      }

      const changed = removedNames.length > 0;
      if (changed) {
        await store.updateConfig({
          search: {
            ...search,
            enabledCourseIds: nextIds,
            customCourses: nextCustom,
          },
        });
      }

      const lines: string[] = [];
      if (removedNames.length > 0) {
        lines.push(`🗑️ Cursos desativados (${removedNames.length}):\n${removedNames.map((n) => `• ${n}`).join('\n')}`);
      }
      if (notFoundTerms.length > 0) {
        lines.push(`⚠️ Não estavam ativos (${notFoundTerms.length}): ${notFoundTerms.join(', ')}. Use /cursos ou "curso list".`);
      }

      return {
        handled: true,
        changed,
        reply: lines.join('\n\n') || `⚠️ Não encontrei "${rest}" entre os cursos ativos.`,
      };
    }

    return {
      handled: true,
      changed: false,
      reply: 'Uso: curso somente <cursos> | curso add <curso1, curso2> | cursos del <curso1, curso2> | curso padrao | curso list',
    };
  }

  if (cmd === 'cidade') {
    const sub = (parts[1] ?? '').toLowerCase();
    const rest = trimmed.replace(/^cidade\s+\S+\s*/i, '').trim();

    if (!sub || sub === 'list' || sub === 'listar') {
      const cities = resolveActiveCityRules(search).map((c) => c.name);
      return {
        handled: true,
        changed: false,
        reply:
          `📍 Cidades ativas (${cities.length}): ${cities.join(', ') || 'Nenhuma'}\n` +
          `🏠 Remoto: ${search.includeRemote ? 'Sim' : 'Não'} • 🔀 Híbrido: ${search.includeHybrid ? 'Sim' : 'Não'}\n\n` +
          `Use:\n• cidade add <nome>\n• cidade del <nome>\n• cidade rms (6 principais) | cidade todas (13 RMS) | cidade salvador`,
      };
    }

    if (sub === 'salvador') {
      await store.updateConfig({
        search: { ...search, enabledCityIds: ['salvador'], customCities: [] },
      });
      return { handled: true, changed: true, reply: '📍 Filtro de cidade ajustado para: somente Salvador.' };
    }

    if (sub === 'rms') {
      await store.updateConfig({
        search: { ...search, enabledCityIds: [...DEFAULT_ENABLED_CITY_IDS] },
      });
      return {
        handled: true,
        changed: true,
        reply: '📍 Cidades ajustadas para RMS principal (6): Salvador, Lauro de Freitas, Camaçari, Simões Filho, Candeias e Dias d\'Ávila.',
      };
    }

    if (sub === 'todas' || sub === 'all') {
      await store.updateConfig({
        search: { ...search, enabledCityIds: RMS_CITIES.map((c) => c.id) },
      });
      return {
        handled: true,
        changed: true,
        reply: '📍 Todas as 13 cidades da Região Metropolitana de Salvador foram ativadas.',
      };
    }

    if ((sub === 'add' || sub === 'adicionar' || sub === '+') && rest) {
      const city = findCityPreset(rest);
      if (city) {
        const nextIds = Array.from(new Set([...search.enabledCityIds, city.id]));
        await store.updateConfig({ search: { ...search, enabledCityIds: nextIds } });
        return { handled: true, changed: true, reply: `✅ Cidade ativada: ${city.name}` };
      }

      const normRest = normalizeText(rest);
      if (search.customCities.some((c) => normalizeText(c) === normRest)) {
        return { handled: true, changed: false, reply: `ℹ️ Cidade "${rest}" já está ativa.` };
      }
      await store.updateConfig({
        search: { ...search, customCities: [...search.customCities, rest] },
      });
      return { handled: true, changed: true, reply: `✅ Cidade extra adicionada: ${rest}` };
    }

    if ((sub === 'del' || sub === 'rm' || sub === 'remover' || sub === '-') && rest) {
      const normRest = normalizeText(rest);
      const city = findCityPreset(rest);
      if (city && search.enabledCityIds.includes(city.id)) {
        await store.updateConfig({
          search: {
            ...search,
            enabledCityIds: search.enabledCityIds.filter((id) => id !== city.id),
          },
        });
        return { handled: true, changed: true, reply: `🗑️ Cidade desativada: ${city.name}` };
      }
      const nextCustom = search.customCities.filter((c) => normalizeText(c) !== normRest);
      if (nextCustom.length !== search.customCities.length) {
        await store.updateConfig({ search: { ...search, customCities: nextCustom } });
        return { handled: true, changed: true, reply: `🗑️ Cidade removida: ${rest}` };
      }
      return { handled: true, changed: false, reply: `⚠️ Cidade "${rest}" não estava ativa.` };
    }

    return {
      handled: true,
      changed: false,
      reply: 'Uso: cidade add <nome> | cidade del <nome> | cidade salvador | cidade rms | cidade todas',
    };
  }

  if (cmd === 'remoto' || cmd === 'hibrido' || cmd === 'híbrido') {
    const val = (parts[1] ?? '').toLowerCase();
    const isRemote = cmd === 'remoto';
    const currentVal = isRemote ? search.includeRemote : search.includeHybrid;
    const nextVal =
      val === 'on' || val === 'sim' || val === '1'
        ? true
        : val === 'off' || val === 'nao' || val === 'não' || val === '0'
          ? false
          : !currentVal;

    await store.updateConfig({
      search: {
        ...search,
        ...(isRemote ? { includeRemote: nextVal } : { includeHybrid: nextVal }),
      },
    });
    return {
      handled: true,
      changed: true,
      reply: `${isRemote ? '🏠 Vagas Remotas' : '🔀 Vagas Híbridas'}: ${nextVal ? 'Ativadas ✅' : 'Desativadas ⏸️'}`,
    };
  }

  return { handled: false, changed: false, reply: '' };
}

const PLATFORM_TOKENS: Record<string, JobSourceId> = {
  gupy: 'gupy',
  ciee: 'ciee',
  nube: 'nube',
  linkedin: 'linkedin',
  superestagios: 'superestagios',
  super: 'superestagios',
  se: 'superestagios',
  iel: 'iel',
  ielbahia: 'iel',
  empregare: 'empregare',
  email: 'email',
};

export type DispatchChannelTarget = 'all' | 'whatsapp' | 'telegram';

export interface ParsedFilteredSendQuery {
  sourceFilter?: JobSourceId[];
  courseQuery: string;
  resolvedCourseName?: string;
  courses: ParsedCourseList;
  force: boolean;
  channel?: DispatchChannelTarget;
  replyInSameChat: boolean;
}

export interface FilteredBatchSendOptions {
  store?: ConfigStore;
  defaultChannel?: DispatchChannelTarget;
  whatsappReplyJid?: string;
}

export function parseFilteredSendQuery(
  rawArg: string,
  existingCustom: CustomCourse[] = [],
): ParsedFilteredSendQuery {
  const tokens = rawArg.trim().split(/\s+/).filter(Boolean);
  const sources = new Set<JobSourceId>();
  const remaining: string[] = [];
  let force = false;
  let channel: DispatchChannelTarget | undefined;
  let replyInSameChat = false;

  for (const token of tokens) {
    const stripped = token.replace(/^[,;+|]+|[,;+|]+$/g, '');
    const norm = normalizeText(stripped);
    if (!norm) continue;

    if (norm === 'forcar' || norm === 'todas' || norm === 'todos' || norm === 'repetir') {
      force = true;
      continue;
    }
    if (norm === 'whatsapp' || norm === 'wa' || norm === 'wpp' || norm === 'zap') {
      channel = 'whatsapp';
      continue;
    }
    if (norm === 'telegram' || norm === 'tg') {
      channel = 'telegram';
      continue;
    }
    if (norm === 'aqui' || norm === 'dm' || norm === 'pv' || norm === 'chat' || norm === 'comigo') {
      replyInSameChat = true;
      if (!channel) channel = 'whatsapp';
      continue;
    }
    const plat = PLATFORM_TOKENS[norm];
    if (plat) {
      sources.add(plat);
      continue;
    }
    remaining.push(token);
  }

  const courseQuery = remaining
    .join(' ')
    .replace(/^[,;+|]+|[,;+|]+$/g, '')
    .replace(/\s*,\s*$/g, '')
    .trim();
  const courses = courseQuery
    ? parseCourseListInput(courseQuery, existingCustom)
    : { enabledPresetIds: [], customCourses: [], labels: [], matchKeywords: [] };

  return {
    sourceFilter: sources.size > 0 ? [...sources] : undefined,
    courseQuery,
    resolvedCourseName: courses.labels.length === 1 ? courses.labels[0] : undefined,
    courses,
    force,
    channel,
    replyInSameChat,
  };
}

export function filterMatchedJobsByQuery(
  jobs: MatchedJob[],
  parsed: ParsedFilteredSendQuery,
): MatchedJob[] {
  let out = jobs;
  if (parsed.sourceFilter?.length) {
    const allowed = new Set(parsed.sourceFilter);
    out = out.filter((j) => allowed.has(j.source));
  }
  if (parsed.courses.labels.length > 0) {
    const normLabels = parsed.courses.labels.map((l) => normalizeText(l)).filter(Boolean);
    const normKeywords = parsed.courses.matchKeywords
      .map((kw) => normalizeText(kw))
      .filter((kw) => kw.length >= 2);
    const normQuery = normalizeText(parsed.courseQuery);

    out = out.filter((j) => {
      const courseMatch = j.matchedCourses.some((c) => {
        const nc = normalizeText(c);
        return (
          normLabels.some((lbl) => nc === lbl || nc.includes(lbl) || lbl.includes(nc)) ||
          (Boolean(normQuery) && nc.includes(normQuery))
        );
      });
      if (courseMatch) return true;

      const titleCompany = normalizeText(`${j.title} ${j.company}`);
      return normKeywords.some((kw) => titleCompany.includes(kw));
    });
  }
  return out;
}

export async function runFilteredBatchSend(
  rawArg: string,
  scanner: JobScannerService,
  dispatcher: JobDispatcher,
  options?: FilteredBatchSendOptions,
): Promise<{
  totalMatched: number;
  eligible: number;
  dispatched: number;
  duplicates: number;
  failed: number;
  stoppedByPause: boolean;
  channelUsed: DispatchChannelTarget;
  sentToSameChat: boolean;
  description: string;
}> {
  if (dispatcher.isSendingPaused()) {
    throw new SendingPausedError();
  }

  const baseConfig: AppConfig | undefined =
    options?.store?.getConfig() ??
    (typeof (scanner as unknown as { getConfig?: () => AppConfig }).getConfig === 'function'
      ? (scanner as unknown as { getConfig: () => AppConfig }).getConfig()
      : undefined);

  const parsed = parseFilteredSendQuery(rawArg, baseConfig?.search.customCourses ?? []);

  let searchOverride: SearchSettings | undefined;
  if (baseConfig && parsed.courses.labels.length > 0) {
    searchOverride = {
      ...baseConfig.search,
      enabledCourseIds: parsed.courses.enabledPresetIds,
      customCourses: parsed.courses.customCourses,
      extraKeywords: [],
    };
  }

  const scanRes = await scanner.runScan({
    dryRun: true,
    sourceFilter: parsed.sourceFilter,
    ignoreActiveHours: true,
    searchOverride,
  });

  const matchedForQuery = filterMatchedJobsByQuery(scanRes.matchedJobs, parsed);
  const pool = parsed.force ? scanRes.matchedJobs : scanRes.newJobs;
  const selected = filterMatchedJobsByQuery(pool, parsed);

  const channelUsed: DispatchChannelTarget = parsed.channel ?? options?.defaultChannel ?? 'all';
  const sendToTelegram = channelUsed !== 'whatsapp';
  const sendToWhatsApp = channelUsed !== 'telegram';

  const hasEnabledWaTargets =
    (baseConfig?.whatsapp.targets.filter((t) => t.enabled).length ?? 0) > 0;
  const sendToSameChat = Boolean(
    sendToWhatsApp &&
      options?.whatsappReplyJid &&
      (parsed.replyInSameChat || !hasEnabledWaTargets),
  );
  const directWhatsAppTargets =
    sendToSameChat && options?.whatsappReplyJid
      ? [{ jid: options.whatsappReplyJid, name: 'Este chat WhatsApp' }]
      : undefined;

  let dispatched = 0;
  let duplicates = 0;
  let failed = 0;
  let stoppedByPause = false;
  const startEpoch = dispatcher.getDispatchEpoch();

  for (let i = 0; i < selected.length; i += 1) {
    if (dispatcher.isSendingPaused() || dispatcher.getDispatchEpoch() !== startEpoch) {
      stoppedByPause = true;
      break;
    }

    try {
      const hist = await dispatcher.dispatch({
        job: selected[i],
        force: parsed.force,
        sendToTelegram,
        sendToWhatsApp,
        directWhatsAppTargets,
      });
      if (hist.deliveries.some((d) => d.ok)) dispatched += 1;
      else failed += 1;
    } catch (error) {
      if (error instanceof SendingPausedError) {
        stoppedByPause = true;
        break;
      }
      if (error instanceof DuplicateJobError) duplicates += 1;
      else failed += 1;
    }

    if (i < selected.length - 1) {
      const keepGoing = await dispatcher.waitUnlessAborted(700, 1400, startEpoch);
      if (!keepGoing) {
        stoppedByPause = true;
        break;
      }
    }
  }

  const channelDesc =
    channelUsed === 'whatsapp'
      ? sendToSameChat
        ? 'Canal: WhatsApp (este chat)'
        : 'Canal: WhatsApp'
      : channelUsed === 'telegram'
        ? 'Canal: Telegram'
        : 'Canal: Telegram + WhatsApp';

  const filterDesc = [
    channelDesc,
    parsed.sourceFilter ? `Plataforma: ${parsed.sourceFilter.join(', ')}` : 'Todas plataformas',
    parsed.courses.labels.length > 0
      ? `Cursos (${parsed.courses.labels.length}): ${parsed.courses.labels.join(', ')}`
      : 'Todos cursos ativos',
    parsed.force ? 'Forçando já vistas' : 'Somente novas',
  ].join(' • ');

  return {
    totalMatched: matchedForQuery.length,
    eligible: selected.length,
    dispatched,
    duplicates,
    failed,
    stoppedByPause,
    channelUsed,
    sentToSameChat: sendToSameChat,
    description: filterDesc,
  };
}

export function buildBotHelpText(channel: 'telegram' | 'whatsapp'): string {
  if (channel === 'telegram') {
    return (
      `🎓 <b>EstágioBot (Salvador &amp; RMS) — Central de Ajuda</b>\n\n` +
      `<b>🔎 Busca &amp; Envio:</b>\n` +
      `/buscar — Faz uma varredura imediata em Gupy, CIEE, Nube, Super Estágios, IEL Bahia, Empregare e LinkedIn\n` +
      `/addvaga &lt;link, texto ou imagem&gt; — Lê link (Empregare, Gupy, LinkedIn), texto com e-mail/WhatsApp ou foto da vaga e abre prévia\n` +
      `/mandar &lt;cursos&gt; — Envia <b>somente no WhatsApp</b> só os cursos pedidos (ex: <code>/mandar ads, farmacia</code>, <code>/mandar ads empregare</code>, <code>/mandar forcar ads</code>)\n` +
      `/enviar &lt;curso/plataforma&gt; — Dispara vagas filtradas em todos os canais (aceita <code>whatsapp</code>, <code>empregare</code>, <code>ads, contabeis</code>, <code>forcar</code>)\n` +
      `/resumo — Gera prévia do resumo (<code>diario</code>, <code>semanal</code> ou <code>mensal</code>)\n\n` +
      `<b>🎓 Editar Cursos &amp; Cidades (RMS) à distância:</b>\n` +
      `/editarcursos — Botões interativos (✅/⬜) para ligar/desligar cursos\n` +
      `/editarcidades — Botões interativos para Salvador, RMS e Remoto/Híbrido\n` +
      `/cursos — Lista os cursos e cidades ativos agora\n` +
      `/curso somente &lt;cursos&gt; — Fixa SOMENTE os cursos pedidos no filtro automático\n` +
      `/curso add &lt;c1, c2&gt; | /cursos del &lt;c1, c2&gt; | /curso padrao\n` +
      `/cidade add &lt;nome&gt; | /cidade del &lt;nome&gt;\n` +
      `/cidade salvador | /cidade rms | /cidade todas\n` +
      `/remoto on|off | /hibrido on|off\n\n` +
      `<b>🌐 Painel Online &amp; Parar Envios:</b>\n` +
      `/painel — Gera ou mostra o link público do Painel Web (grátis, via Cloudflare Tunnel)\n` +
      `/painel desligar | /painel senha &lt;nova&gt;\n` +
      `/parar — 🛑 Para imediatamente o envio de mensagens (interrompe disparos e alertas)\n` +
      `/retomar — ▶️ Volta a enviar mensagens e retoma a busca automática\n` +
      `/pausar — Pausa apenas o agendamento automático\n` +
      `/status — Mostra estado dos envios, agendador e destinos\n` +
      `/grupos — Lista canais e grupos configurados\n` +
      `/vincular — (Dentro de um grupo) registra o grupo como destino\n` +
      `/help ou /ajuda — Mostra este guia\n\n` +
      `💡 <i>Dica:</i> você também pode colar o texto/link de uma vaga aqui no privado para gerar prévia e enviar manualmente.`
    );
  }

  return (
    `🎓 *EstágioBot (Salvador & RMS) — Central de Ajuda*\n` +
    `_(Envie usando \`!\` ou \`/\`)_\n\n` +
    `*💬 Enviar Somente os Cursos Pedidos no WhatsApp:*\n` +
    `• \`!mandar ads\` — Envia só vagas de ADS no WhatsApp\n` +
    `• \`!mandar ads, farmacia\` — Envia só esses cursos (pode separar por vírgula)\n` +
    `• \`!mandar ads gupy\` | \`!mandar aqui ads\` | \`!mandar forcar ads\`\n` +
    `• \`!curso somente ads, farmacia\` — Deixa o filtro automático só nesses cursos\n\n` +
    `*➕ Adicionar & Enviar Vaga Manual (Link, Texto ou Imagem):*\n` +
    `• \`!addvaga <link>\` — Lê a página (Empregare, Gupy, LinkedIn etc.), formata e envia nos grupos\n` +
    `• \`!addvaga <texto do post>\` — Extrai título, bolsa, e-mail/assunto e WhatsApp e formata no padrão\n` +
    `• *Imagem:* envie foto com legenda \`!addvaga\` (ou responda à imagem com \`!addvaga\`)\n` +
    `• Opções: \`!addvaga previa ...\` | \`!addvaga wa ...\` | \`!addvaga tg ...\` | \`!addvaga forcar ...\`\n\n` +
    `*🔎 Busca & Outros Envios:*\n` +
    `• \`!buscar\` — Varredura imediata em Gupy, CIEE, Nube, Super Estágios, IEL Bahia, Empregare e LinkedIn\n` +
    `• \`!enviar <curso/plataforma>\` — Dispara em todos os canais ativos (ex.: \`!enviar empregare\`)\n` +
    `• \`!resumo\` — Resumo diário (ou \`!resumo semanal\` / \`!resumo mensal\`)\n\n` +
    `*🎓 Editar Cursos & Cidades (RMS):*\n` +
    `• \`!cursos\` — Lista os cursos e cidades ativos\n` +
    `• \`!curso add <c1, c2>\` | \`!cursos del <c1, c2>\` | \`!curso padrao\`\n` +
    `• \`!cidade add <nome>\` | \`!cidade del <nome>\`\n` +
    `• \`!cidade salvador\` | \`!cidade rms\` | \`!cidade todas\`\n` +
    `• \`!remoto on|off\` | \`!hibrido on|off\`\n\n` +
    `*🌐 Painel Online & Parar Mensagens:*\n` +
    `• \`!painel\` — Liga e envia o link do Painel Web online (acessível de qualquer lugar)\n` +
    `• \`!painel desligar\` | \`!painel senha <nova>\`\n` +
    `• \`!parar\` — Para imediatamente de mandar mensagens (interrompe lotes e envios automáticos)\n` +
    `• \`!retomar\` — Volta a mandar mensagens e retoma a busca automática\n` +
    `• \`!pausar\` — Pausa apenas o agendamento automático\n` +
    `• \`!status\` — Mostra se os envios estão ativos ou parados\n` +
    `• \`!grupos\` — Lista destinos ativos (Telegram e WhatsApp)\n` +
    `• \`!help\` ou \`!ajuda\` — Mostra este guia`
  );
}
