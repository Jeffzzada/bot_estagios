import { formatBrlCurrency } from './text-utils.js';

export interface ExtractedJobMetadata {
  stipend?: string;
  benefits?: string;
  schedule?: string;
}

const KNOWN_BENEFITS: Array<{ pattern: RegExp; label: string }> = [
  { pattern: /\b(?:vale[\s-]*transporte|aux[ií]lio[\s-]*transporte|\bvt\b)\b/i, label: 'Vale-Transporte' },
  { pattern: /\b(?:vale[\s-]*refei[cç][aã]o|ticket[\s-]*refei[cç][aã]o|\bvr\b)\b/i, label: 'Vale-Refeição' },
  { pattern: /\b(?:vale[\s-]*alimenta[cç][aã]o|ticket[\s-]*alimenta[cç][aã]o|\bva\b|cesta b[aá]sica)\b/i, label: 'Vale-Alimentação' },
  { pattern: /\b(?:refeit[oó]rio|alimenta[cç][aã]o no local|almo[cç]o no local)\b/i, label: 'Alimentação no local' },
  { pattern: /\b(?:plano de sa[uú]de|assist[eê]ncia m[eé]dica|conv[eê]nio m[eé]dico)\b/i, label: 'Assistência Médica' },
  { pattern: /\b(?:plano odontol[oó]gico|assist[eê]ncia odontol[oó]gica|aux[ií]lio odontol[oó]gico|conv[eê]nio odontol[oó]gico)\b/i, label: 'Assistência Odontológica' },
  { pattern: /\bseguro de vida\b/i, label: 'Seguro de Vida' },
  { pattern: /\b(?:wellhub|gympass)\b/i, label: 'Wellhub (Gympass)' },
  { pattern: /\btotal\s*pass\b/i, label: 'TotalPass' },
  { pattern: /\baux[ií]lio[\s-]*(?:home office|teletrabalho|internet)\b/i, label: 'Auxílio Home Office' },
  { pattern: /\b(?:day off|folga de anivers[aá]rio)\b/i, label: 'Day Off' },
  { pattern: /\brecesso remunerado\b/i, label: 'Recesso remunerado' },
  { pattern: /\bpossibilidade de efetiva[cç][aã]o\b/i, label: 'Possibilidade de efetivação' },
  { pattern: /\bprevid[eê]ncia privada\b/i, label: 'Previdência Privada' },
  { pattern: /\bplr|participa[cç][aã]o nos lucros\b/i, label: 'PLR' },
];

function parseBrlAmount(raw: string): number | null {
  const cleaned = raw.replace(/\s+/g, '').replace(/\./g, '').replace(',', '.');
  const num = Number.parseFloat(cleaned);
  return Number.isFinite(num) ? num : null;
}

export function extractStipendFromText(text: string): string | undefined {
  if (!text) return undefined;

  // 1. Range near bolsa/remuneracao: "Bolsa: R$ 1.200,00 a R$ 1.500,00"
  const rangeRegex =
    /(?:bolsa(?:[\s-]*(?:aux[ií]lio|est[aá]gio|mensal))?|remunera[cç][aã]o|sal[aá]rio)\s*[:\-–]?\s*(?:de\s*)?R\$\s*([\d.]+(?:,\d{2})?)\s*(?:a|at[eé]|-|–)\s*R\$\s*([\d.]+(?:,\d{2})?)/i;
  const rangeMatch = text.match(rangeRegex);
  if (rangeMatch) {
    const a = parseBrlAmount(rangeMatch[1]);
    const b = parseBrlAmount(rangeMatch[2]);
    if (a !== null && b !== null && a >= 250 && b <= 15000) {
      return `${formatBrlCurrency(a)} a ${formatBrlCurrency(b)}`;
    }
  }

  // 2. Value right after "Bolsa...", "Remuneração...", "Salário..."
  const directRegex =
    /(?:bolsa(?:[\s-]*(?:aux[ií]lio|est[aá]gio|mensal))?|remunera[cç][aã]o|sal[aá]rio)\s*(?:de|mensal|est[aá]gio)?\s*[:\-–]?\s*R\$\s*([\d.]+(?:,\d{2})?)/i;
  const directMatch = text.match(directRegex);
  if (directMatch) {
    const val = parseBrlAmount(directMatch[1]);
    if (val !== null && val >= 250 && val <= 15000) {
      return formatBrlCurrency(val);
    }
  }

  // 3. Value right before "/mês" or "bolsa"
  const reverseRegex =
    /R\$\s*([\d.]+(?:,\d{2})?)\s*(?:\/m[eê]s|mensais|mensal|\+\s*benef[ií]cios|de bolsa)/i;
  const reverseMatch = text.match(reverseRegex);
  if (reverseMatch) {
    const val = parseBrlAmount(reverseMatch[1]);
    if (val !== null && val >= 250 && val <= 15000) {
      return formatBrlCurrency(val);
    }
  }

  // 4. Explicit qualitative compensation wording
  if (/bolsa(?:\s+aux[ií]lio)?\s+compat[ií]vel\s+com\s+o\s+mercado/i.test(text)) {
    return 'Compatível com o mercado';
  }
  if (/(?:bolsa|remunera[cç][aã]o|sal[aá]rio)\s*[:\-–]?\s*a\s+combinar\b/i.test(text)) {
    return 'A combinar';
  }

  return undefined;
}

export function extractBenefitsFromText(text: string): string | undefined {
  if (!text) return undefined;

  const found: string[] = [];
  const seen = new Set<string>();

  for (const item of KNOWN_BENEFITS) {
    if (item.pattern.test(text) && !seen.has(item.label)) {
      seen.add(item.label);
      found.push(item.label);
    }
  }

  // Fallback: if there is an explicit "Benefícios:" section and we found fewer than 2 known items,
  // grab concise items right after "Benefícios:"
  if (found.length === 0) {
    const sectionMatch = text.match(
      /benef[ií]cios(?:\s+oferecidos)?\s*[:\-]\s*([^\n]{5,220})/i,
    );
    if (sectionMatch) {
      const rawItems = sectionMatch[1]
        .split(/[;•|,]/)
        .map((s) => s.replace(/^[-•\s]+/, '').trim())
        .filter((s) => s.length >= 3 && s.length <= 45)
        .slice(0, 6);
      if (rawItems.length > 0) {
        return rawItems.join(', ');
      }
    }
  }

  return found.length > 0 ? found.slice(0, 8).join(', ') : undefined;
}

export function extractScheduleFromText(text: string): string | undefined {
  if (!text) return undefined;

  const timeRange = text.match(
    /(?:hor[aá]rio\s*[:\-–]?\s*)?(?:das\s*)?\b(\d{1,2}(?::\d{2}h?|h\d{0,2}))\s*(?:[àa]s|at[eé]|-|–)\s*(\d{1,2}(?::\d{2}h?|h\d{0,2}))\b/i,
  );
  if (timeRange) {
    const normTime = (v: string) => {
      const m = v.match(/^(\d{1,2})[h:](\d{0,2})h?$/i);
      if (!m) return null;
      const hh = Number(m[1]);
      const mm = Number(m[2] || '0');
      if (hh > 23 || mm > 59) return null;
      return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
    };
    const t1 = normTime(timeRange[1]);
    const t2 = normTime(timeRange[2]);
    if (t1 && t2) {
      return `${t1} às ${t2}`;
    }
  }

  const weeklyHours = text.match(/\b(20|24|25|30)\s*(?:h|horas)\s*(?:semanais|por semana)\b/i);
  if (weeklyHours) {
    return `${weeklyHours[1]}h semanais`;
  }

  const dailyHours = text.match(/\b([456])\s*(?:h|horas)\s*(?:di[aá]rias|por dia)\b/i);
  if (dailyHours) {
    return `${dailyHours[1]}h/dia`;
  }

  return undefined;
}

export function extractJobMetadataFromText(text: string): ExtractedJobMetadata {
  return {
    stipend: extractStipendFromText(text),
    benefits: extractBenefitsFromText(text),
    schedule: extractScheduleFromText(text),
  };
}
