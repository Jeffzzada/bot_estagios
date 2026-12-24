import type { MatchedJob, ScrapedJob, WorkModality } from '../config/types.js';
import { truncateText } from './text-utils.js';

export interface JobTemplateVariables {
  titulo: string;
  cursos?: string;
  empresa?: string;
  local?: string;
  modalidade?: string;
  bolsa?: string;
  beneficios?: string;
  horario?: string;
  resumo?: string;
  fonte: string;
  link: string;
}

export interface FormattedJobMessage {
  whatsappText: string;
  telegramHtml: string;
}

const TOKEN_VALUES_ORDER: Array<keyof JobTemplateVariables> = [
  'titulo',
  'cursos',
  'empresa',
  'local',
  'modalidade',
  'bolsa',
  'beneficios',
  'horario',
  'resumo',
  'fonte',
  'link',
];

const MODALITY_LABELS: Record<WorkModality, string> = {
  presencial: 'Presencial',
  hibrido: 'Híbrido',
  remoto: 'Remoto',
  nao_informado: 'Não informado',
};

export function formatModalityLabel(modality: WorkModality): string {
  return MODALITY_LABELS[modality] ?? 'Não informado';
}

export function escapeTelegramHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function resolveConditionals(template: string, vars: JobTemplateVariables): string {
  // Remove the entire line (including newline) when a standalone conditional evaluates empty
  const withoutEmptyLines = template.replace(
    /^[ \t]*\{\{#(\w+)\}\}([\s\S]*?)\{\{\/\1\}\}[ \t]*(?:\r?\n|$)/gm,
    (_, key: string, inner: string) => {
      const value = vars[key as keyof JobTemplateVariables];
      return value && value.trim() ? `${inner}\n` : '';
    },
  );

  return withoutEmptyLines.replace(
    /\{\{#(\w+)\}\}([\s\S]*?)\{\{\/\1\}\}/g,
    (_, key: string, inner: string) => {
      const value = vars[key as keyof JobTemplateVariables];
      return value && value.trim() ? inner : '';
    },
  );
}

function cleanupBlankLines(text: string): string {
  return text
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function renderWhatsAppMarkdown(resolvedTemplate: string, vars: JobTemplateVariables): string {
  let output = resolvedTemplate;
  for (const key of TOKEN_VALUES_ORDER) {
    const val = (vars[key] ?? '').trim();
    output = output.split(`{{${key}}}`).join(val);
  }
  return cleanupBlankLines(output);
}

function renderTelegramHtml(
  resolvedTemplate: string,
  vars: JobTemplateVariables,
  telegramLinkLabel?: string,
): string {
  let html = escapeTelegramHtml(resolvedTemplate);

  html = html.replace(/\*([^*\n]+)\*/g, '<b>$1</b>');
  html = html.replace(/~([^~\n]+)~/g, '<s>$1</s>');
  html = html.replace(/`([^`\n]+)`/g, '<code>$1</code>');
  html = html.replace(/(^|[\s(>])_([^_\n]+)_/g, '$1<i>$2</i>');

  const label = telegramLinkLabel?.trim();
  for (const key of TOKEN_VALUES_ORDER) {
    const rawVal = (vars[key] ?? '').trim();
    const val =
      key === 'link' && label && rawVal.startsWith('http')
        ? `<a href="${escapeTelegramHtml(rawVal)}">${escapeTelegramHtml(label)}</a>`
        : escapeTelegramHtml(rawVal);
    html = html.split(`{{${key}}}`).join(val);
  }

  return cleanupBlankLines(html);
}

export function buildJobTemplateVariables(
  job: Pick<
    ScrapedJob,
    | 'title'
    | 'company'
    | 'locationLabel'
    | 'modality'
    | 'stipend'
    | 'benefits'
    | 'schedule'
    | 'description'
    | 'requirements'
    | 'displayCourses'
    | 'sourceLabel'
    | 'url'
  > & { matchedCourses?: string[] },
  options?: { showMissingCompensation?: boolean },
): JobTemplateVariables {
  const summarySource = [job.description, job.requirements]
    .filter((v): v is string => Boolean(v && v.trim()))
    .join(' • ');
  const courseList = job.displayCourses?.length ? job.displayCourses : job.matchedCourses;

  return {
    titulo: job.title,
    cursos: courseList?.length ? courseList.join(', ') : undefined,
    empresa: job.company || undefined,
    local: job.locationLabel || undefined,
    modalidade: formatModalityLabel(job.modality),
    bolsa:
      job.stipend ||
      (options?.showMissingCompensation ? 'Não informada na vaga' : undefined),
    beneficios: job.benefits || undefined,
    horario: job.schedule || undefined,
    resumo: summarySource ? truncateText(summarySource, 240) : undefined,
    fonte: job.sourceLabel,
    link: job.url,
  };
}

export function formatJobMessage(
  vars: JobTemplateVariables,
  template: string,
  options?: { telegramLinkLabel?: string },
): FormattedJobMessage {
  const withConditionals = resolveConditionals(template, vars);
  return {
    whatsappText: renderWhatsAppMarkdown(withConditionals, vars),
    telegramHtml: renderTelegramHtml(withConditionals, vars, options?.telegramLinkLabel),
  };
}

export function decorateMatchedJob(
  job: ScrapedJob,
  matched: Pick<MatchedJob, 'jobKey' | 'matchedCourses' | 'matchedCity' | 'matchReason'>,
  template: string,
  telegramLinkLabel?: string,
  options?: { showMissingCompensation?: boolean },
): MatchedJob {
  const vars = buildJobTemplateVariables(
    {
      ...job,
      matchedCourses: matched.matchedCourses,
    },
    options,
  );
  const formatted = formatJobMessage(vars, template, { telegramLinkLabel });
  return {
    ...job,
    ...matched,
    whatsappText: formatted.whatsappText,
    telegramHtml: formatted.telegramHtml,
  };
}
