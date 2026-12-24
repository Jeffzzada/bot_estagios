import { ImapFlow } from 'imapflow';
import type { EmailAlertsSettings, ScrapedJob, SearchSettings } from '../config/types.js';
import { extractJobMetadataFromText } from '../services/compensation.js';
import { emitRuntimeLog } from '../services/runtime-monitor.js';
import { stripHtml } from '../services/text-utils.js';

const JOB_ALERT_URL_PATTERN =
  /https?:\/\/(?:[a-z0-9-]+\.)?(?:linkedin\.com\/(?:comm\/)?jobs\/view|gupy\.io\/job|portal\.ciee\.org\.br\/quero-uma-vaga|nube\.com\.br\/detalhes-vaga|superestagios\.com\.br\/vaga\/\d+|empregare\.com\/(?:(?:pt-br|en-us|es-cl)\/)?(?:vaga-[^\s"'<>)]+|v\d+))[^\s"'<>)]*/gi;

export function decodeQuotedPrintable(input: string): string {
  const unfolded = input.replace(/=\r?\n/g, '');
  // Decode contiguous =XX byte runs as UTF-8 so Portuguese accents stay intact
  return unfolded.replace(/(?:=[0-9A-F]{2})+/gi, (match) => {
    const hexPairs = match.match(/[0-9A-F]{2}/gi) ?? [];
    const bytes = Uint8Array.from(hexPairs.map((h) => Number.parseInt(h, 16)));
    return Buffer.from(bytes).toString('utf-8');
  });
}

function createSafeImapClient(
  cfg: Pick<EmailAlertsSettings, 'host' | 'port' | 'secure' | 'user' | 'password'>,
  timeouts = { connectionTimeout: 15_000, greetingTimeout: 15_000, socketTimeout: 25_000 },
): ImapFlow {
  const port = Number(cfg.port) || 993;
  const secure = port === 993 ? true : port === 143 ? false : cfg.secure !== false;
  const client = new ImapFlow({
    host: cfg.host.trim(),
    port,
    secure,
    auth: {
      user: cfg.user.trim(),
      pass: cfg.password,
    },
    logger: false,
    connectionTimeout: timeouts.connectionTimeout,
    greetingTimeout: timeouts.greetingTimeout,
    socketTimeout: timeouts.socketTimeout,
  });

  // Critical: without an 'error' listener, ImapFlow crashes the entire Node process on socket/TLS/auth errors
  client.on('error', (err: Error) => {
    emitRuntimeLog('warn', `⚠️ [IMAP] Erro de conexão: ${err.message}`);
  });

  return client;
}

export async function testImapConnection(
  cfg: Pick<EmailAlertsSettings, 'host' | 'port' | 'secure' | 'user' | 'password' | 'mailbox'>,
): Promise<{ ok: true; mailbox: string; totalMessages: number }> {
  const host = (cfg.host ?? '').trim();
  const user = (cfg.user ?? '').trim();
  const password = cfg.password ?? '';
  if (!host || !user || !password) {
    throw new Error('Preencha Host IMAP, E-mail/Usuário e Senha de App antes de testar.');
  }

  const mailbox = (cfg.mailbox ?? '').trim() || 'INBOX';
  const client = createSafeImapClient(
    { host, port: Number(cfg.port) || 993, secure: cfg.secure, user, password },
    { connectionTimeout: 12_000, greetingTimeout: 12_000, socketTimeout: 15_000 },
  );

  try {
    await client.connect();
    const lock = await client.getMailboxLock(mailbox);
    try {
      const totalMessages =
        typeof client.mailbox === 'object' && client.mailbox ? client.mailbox.exists : 0;
      return { ok: true, mailbox, totalMessages };
    } finally {
      lock.release();
    }
  } finally {
    await client.logout().catch(() => {
      client.close();
    });
  }
}

function detectSourceLabelFromEmail(from: string, subject: string, url: string): string {
  const combined = `${from} ${subject} ${url}`.toLowerCase();
  if (combined.includes('linkedin')) return 'LinkedIn (E-mail)';
  if (combined.includes('ciee')) return 'CIEE (E-mail)';
  if (combined.includes('nube')) return 'Nube (E-mail)';
  if (combined.includes('superestagios')) return 'Super Estágios (E-mail)';
  if (combined.includes('empregare')) return 'Empregare (E-mail)';
  if (combined.includes('gupy')) return 'Gupy (E-mail)';
  return 'Alerta de E-mail';
}

function extractContextWindowAroundUrl(rawDecoded: string, url: string, fallbackText: string): string {
  const idx = rawDecoded.indexOf(url);
  if (idx < 0) return fallbackText.slice(0, 900);
  const start = Math.max(0, idx - 500);
  const end = Math.min(rawDecoded.length, idx + url.length + 500);
  const snippet = stripHtml(rawDecoded.slice(start, end)).trim();
  return snippet.length >= 25 ? snippet.slice(0, 900) : fallbackText.slice(0, 900);
}

export function extractJobsFromEmailText(params: {
  uid: number;
  subject: string;
  from: string;
  rawBody: string;
  date?: Date;
}): ScrapedJob[] {
  const decoded = decodeQuotedPrintable(params.rawBody);
  const urls = [...new Set(decoded.match(JOB_ALERT_URL_PATTERN) ?? [])].slice(0, 8);
  const plainText = stripHtml(decoded);
  const meta = extractJobMetadataFromText(`${params.subject}\n${plainText}`);

  if (urls.length === 0) {
    if (!/\b(estagio|estágio|estagiario|estagiário)\b/i.test(`${params.subject} ${plainText}`)) {
      return [];
    }
    return [
      {
        source: 'email',
        sourceLabel: detectSourceLabelFromEmail(params.from, params.subject, ''),
        externalId: `uid:${params.uid}`,
        title: params.subject || 'Alerta de Vaga de Estágio',
        company: params.from,
        city: '',
        state: '',
        locationLabel: 'Via Alerta de E-mail',
        modality: /\b(remoto|home office)\b/i.test(plainText) ? 'remoto' : 'nao_informado',
        stipend: meta.stipend,
        benefits: meta.benefits,
        schedule: meta.schedule,
        description: plainText.slice(0, 900),
        url: '',
        publishedAt: params.date?.toISOString(),
      },
    ];
  }

  return urls.map((url, idx) => {
    const contextText =
      urls.length === 1
        ? plainText.slice(0, 900)
        : extractContextWindowAroundUrl(decoded, url, plainText);
    const localMeta = urls.length === 1 ? meta : extractJobMetadataFromText(contextText);
    const isRemote = /\b(remoto|home office)\b/i.test(`${params.subject} ${contextText}`);
    return {
      source: 'email',
      sourceLabel: detectSourceLabelFromEmail(params.from, params.subject, url),
      externalId: `uid:${params.uid}:${idx}`,
      title: params.subject || 'Vaga de Estágio (Alerta de E-mail)',
      company: params.from,
      city: '',
      state: '',
      locationLabel: isRemote ? 'Remoto' : 'Alerta de E-mail',
      modality: isRemote ? 'remoto' : 'nao_informado',
      stipend: localMeta.stipend ?? meta.stipend,
      benefits: localMeta.benefits ?? meta.benefits,
      schedule: localMeta.schedule ?? meta.schedule,
      description: contextText,
      url,
      publishedAt: params.date?.toISOString(),
    };
  });
}

export async function scanEmailAlerts(search: SearchSettings): Promise<ScrapedJob[]> {
  const cfg = search.sources.email;
  if (!cfg.enabled || !cfg.host.trim() || !cfg.user.trim() || !cfg.password.trim()) {
    return [];
  }

  const client = createSafeImapClient(cfg);
  const jobs: ScrapedJob[] = [];

  try {
    await client.connect();
    const lock = await client.getMailboxLock(cfg.mailbox || 'INBOX');
    try {
      const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
      const uids = await client.search({ since }, { uid: true });
      const recentUids = Array.isArray(uids) ? uids.slice(-25) : [];

      for (const uid of recentUids) {
        const msg = await client.fetchOne(
          String(uid),
          { envelope: true, source: true },
          { uid: true },
        );
        if (!msg || typeof msg === 'boolean' || !msg.source) continue;

        const subject = msg.envelope?.subject ?? '';
        const from =
          msg.envelope?.from?.map((f) => f.name || f.address).filter(Boolean).join(', ') ?? '';
        const rawBody = msg.source.toString('utf-8');

        const isJobMail =
          /linkedin|ciee|nube|gupy|empregare|est[aá]gio|vaga/i.test(`${subject} ${from}`);
        if (!isJobMail) continue;

        const extracted = extractJobsFromEmailText({
          uid,
          subject,
          from,
          rawBody,
          date: msg.envelope?.date,
        });
        jobs.push(...extracted);

        if (cfg.markAsSeen && extracted.length > 0) {
          await client.messageFlagsAdd(String(uid), ['\\Seen'], { uid: true }).catch(() => {});
        }
      }
    } finally {
      lock.release();
    }
  } finally {
    await client.logout().catch(() => {
      client.close();
    });
  }

  return jobs;
}
