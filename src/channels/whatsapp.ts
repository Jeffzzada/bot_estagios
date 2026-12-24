import fs from 'node:fs/promises';
import path from 'node:path';
import { Boom } from '@hapi/boom';
import makeWASocket, {
  Browsers,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  normalizeMessageContent,
  useMultiFileAuthState,
  type WAMessage,
  type WAMessageKey,
  type WASocket,
} from '@whiskeysockets/baileys';
import pino from 'pino';
import QRCode from 'qrcode';
import type { ConfigStore } from '../config/store.js';
import type { MatchedJob, WhatsAppTarget } from '../config/types.js';
import {
  DuplicateJobError,
  SendingPausedError,
  type JobDispatcher,
  type WhatsAppJobSender,
} from '../services/dispatcher.js';
import type { DigestPeriod, DigestService } from '../services/digest.js';
import {
  buildBotHelpText,
  executeFilterCommand,
  runFilteredBatchSend,
} from '../services/filter-commands.js';
import { resolveActiveCityRules, resolveActiveCourseRules } from '../services/matcher.js';
import { extractJobTextFromImage } from '../services/image-ocr.js';
import {
  buildManualMatchedJobFromInput,
  parseAddJobCommandInput,
  recordManualJobIfDetected,
} from '../services/manual-job.js';
import type { MonitorService } from '../services/monitor.js';
import { emitRuntimeLog } from '../services/runtime-monitor.js';
import type { JobScannerService } from '../services/scanner.js';
import { handleRemotePanelCommand, type TunnelService } from '../services/tunnel.js';

export function extractJidUserDigits(jid?: string | null): string {
  if (!jid) return '';
  return jid.split('@')[0]?.split(':')[0]?.replace(/\D/g, '') ?? '';
}

function buildBrazilianPhoneVariants(digitsRaw: string): Set<string> {
  const digits = digitsRaw.replace(/\D/g, '');
  const variants = new Set<string>();
  if (!digits) return variants;

  const pushLocalAnd55 = (local: string) => {
    variants.add(local);
    variants.add(`55${local}`);
  };

  variants.add(digits);
  if (digits.length === 10 || digits.length === 11) {
    variants.add(`55${digits}`);
  } else if (digits.startsWith('55') && (digits.length === 12 || digits.length === 13)) {
    variants.add(digits.slice(2));
  }

  const localCandidate = digits.startsWith('55') && digits.length >= 12 ? digits.slice(2) : digits;
  if (localCandidate.length === 11 && localCandidate[2] === '9') {
    pushLocalAnd55(localCandidate.slice(0, 2) + localCandidate.slice(3));
  } else if (localCandidate.length === 10 && /^[6-9]/.test(localCandidate[2] ?? '')) {
    pushLocalAnd55(`${localCandidate.slice(0, 2)}9${localCandidate.slice(2)}`);
  }

  return variants;
}

export function phoneDigitsMatch(candidateDigitsRaw: string, adminPhoneRaw: string): boolean {
  const candidateDigits = candidateDigitsRaw.replace(/\D/g, '');
  const adminDigits = adminPhoneRaw.replace(/\D/g, '');
  if (!candidateDigits || !adminDigits) return false;
  if (candidateDigits === adminDigits) return true;

  const candidateVariants = buildBrazilianPhoneVariants(candidateDigits);
  const adminVariants = buildBrazilianPhoneVariants(adminDigits);
  for (const variant of adminVariants) {
    if (candidateVariants.has(variant)) return true;
  }
  return false;
}

export function extractMessageTimestampMs(messageTimestamp: unknown): number | undefined {
  if (messageTimestamp === undefined || messageTimestamp === null) return undefined;
  let seconds = Number.NaN;
  if (typeof messageTimestamp === 'number') {
    seconds = messageTimestamp;
  } else if (typeof messageTimestamp === 'bigint') {
    seconds = Number(messageTimestamp);
  } else if (typeof (messageTimestamp as { toNumber?: () => number }).toNumber === 'function') {
    seconds = (messageTimestamp as { toNumber: () => number }).toNumber();
  } else {
    seconds = Number(messageTimestamp);
  }
  if (!Number.isFinite(seconds) || seconds <= 0) return undefined;
  return seconds > 1e12 ? seconds : seconds * 1000;
}

export function isMessageTimestampRecent(
  messageTimestamp: unknown,
  nowMs = Date.now(),
  maxAgeSeconds = 90,
): boolean {
  const tsMs = extractMessageTimestampMs(messageTimestamp);
  if (tsMs === undefined) return true;
  return Math.floor(nowMs / 1000) - Math.floor(tsMs / 1000) <= maxAgeSeconds;
}

export function extractSenderJidCandidates(msg: WAMessage): string[] {
  const remoteJid = msg.key.remoteJid ?? '';
  const isGroup = remoteJid.endsWith('@g.us');
  const rawList = isGroup
    ? [msg.key.participantAlt, msg.key.participant]
    : [msg.key.remoteJidAlt, msg.key.participantAlt, msg.key.participant, msg.key.remoteJid];
  return rawList.filter((value): value is string => Boolean(value && value.trim()));
}

export function isAuthorizedWhatsAppCommandSender(
  msg: WAMessage,
  adminPhones: string[],
  ownIds: string[] = [],
  extraResolvedJids: string[] = [],
): boolean {
  if (msg.key.fromMe) return true;

  const candidateJids = [...extractSenderJidCandidates(msg), ...extraResolvedJids];
  const ownUserTokens = new Set(
    ownIds.map((id) => id.split('@')[0]?.split(':')[0] ?? '').filter(Boolean),
  );

  const ownPhoneDigits = ownIds.map((id) => extractJidUserDigits(id)).filter(Boolean);

  for (const jid of candidateJids) {
    const userToken = jid.split('@')[0]?.split(':')[0] ?? '';
    if (userToken && ownUserTokens.has(userToken)) {
      return true;
    }
    const candidateDigits = extractJidUserDigits(jid);
    if (!candidateDigits) continue;
    if (ownPhoneDigits.some((ownDigits) => phoneDigitsMatch(candidateDigits, ownDigits))) {
      return true;
    }
    if (adminPhones.some((admin) => phoneDigitsMatch(candidateDigits, admin))) {
      return true;
    }
  }

  return false;
}

export type WhatsAppConnectionStatus =
  | 'disconnected'
  | 'connecting'
  | 'qr'
  | 'connected'
  | 'logged_out';

export interface WhatsAppStateSnapshot {
  status: WhatsAppConnectionStatus;
  qrDataUrl?: string;
  phone?: string;
  name?: string;
  lastError?: string;
}

export class WhatsAppService implements WhatsAppJobSender {
  private sock: WASocket | null = null;
  private status: WhatsAppConnectionStatus = 'disconnected';
  private qrDataUrl?: string;
  private lastError?: string;
  private manualDisconnect = false;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private isConnecting = false;
  private monitor: MonitorService | null = null;
  private scanner: JobScannerService | null = null;
  private digest: DigestService | null = null;
  private dispatcher: JobDispatcher | null = null;
  private tunnel: TunnelService | null = null;
  private readonly logger = pino({ level: 'silent' });
  private readonly authDir: string;
  private readonly seenCommandIds = new Set<string>();
  private readonly sentBotMessageIds = new Set<string>();
  private readonly oldestAnchorByJid = new Map<string, { key: WAMessageKey; timestampMs: number }>();

  constructor(
    private readonly store: ConfigStore,
    private readonly onStateChange?: () => void,
    authDir = path.resolve(process.cwd(), 'data', 'whatsapp-auth'),
  ) {
    this.authDir = authDir;
  }

  setMonitor(monitor: MonitorService): void {
    this.monitor = monitor;
  }

  setScanner(scanner: JobScannerService): void {
    this.scanner = scanner;
  }

  setDigest(digest: DigestService): void {
    this.digest = digest;
  }

  setDispatcher(dispatcher: JobDispatcher): void {
    this.dispatcher = dispatcher;
  }

  setTunnel(tunnel: TunnelService): void {
    this.tunnel = tunnel;
  }

  isConnected(): boolean {
    return this.status === 'connected' && this.sock !== null;
  }

  getState(): WhatsAppStateSnapshot {
    const rawUser = this.sock?.user;
    const phone = rawUser?.id ? rawUser.id.split(':')[0].split('@')[0] : undefined;
    return {
      status: this.status,
      qrDataUrl: this.qrDataUrl,
      phone,
      name: rawUser?.name ?? undefined,
      lastError: this.lastError,
    };
  }

  async hasExistingSession(): Promise<boolean> {
    try {
      await fs.access(path.join(this.authDir, 'creds.json'));
      return true;
    } catch {
      return false;
    }
  }

  async connect(): Promise<void> {
    if (this.isConnecting || this.status === 'connected') return;
    this.isConnecting = true;
    this.manualDisconnect = false;
    this.lastError = undefined;
    this.clearReconnectTimer();

    try {
      await fs.mkdir(this.authDir, { recursive: true });
      const { state, saveCreds } = await useMultiFileAuthState(this.authDir);

      let version: [number, number, number] | undefined;
      try {
        const latest = await fetchLatestBaileysVersion();
        version = latest.version;
      } catch {
        // Fallback to built-in version
      }

      this.status = 'connecting';
      this.onStateChange?.();

      const sock = makeWASocket({
        ...(version ? { version } : {}),
        logger: this.logger,
        browser: Browsers.ubuntu('BotEstagios'),
        auth: {
          creds: state.creds,
          keys: makeCacheableSignalKeyStore(state.keys, this.logger),
        },
        markOnlineOnConnect: false,
        syncFullHistory: false,
      });

      this.sock = sock;

      sock.ev.on('creds.update', async () => {
        try {
          await saveCreds();
        } catch {
          // Ignore transient save errors
        }
      });

      sock.ev.on('connection.update', async (update) => {
        if (this.sock !== sock) return;
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
          try {
            this.qrDataUrl = await QRCode.toDataURL(qr, { width: 320, margin: 2 });
            this.status = 'qr';
            this.lastError = undefined;
            this.onStateChange?.();
          } catch (err) {
            this.lastError = `Erro ao gerar QR Code: ${(err as Error).message}`;
            this.onStateChange?.();
          }
        }

        if (connection === 'open') {
          this.status = 'connected';
          this.qrDataUrl = undefined;
          this.lastError = undefined;
          this.onStateChange?.();
          await this.syncGroups().catch(() => {});
        } else if (connection === 'close') {
          const statusCode =
            lastDisconnect?.error instanceof Boom
              ? lastDisconnect.error.output.statusCode
              : (lastDisconnect?.error as { output?: { statusCode?: number } } | undefined)
                  ?.output?.statusCode;

          const loggedOut = statusCode === DisconnectReason.loggedOut;
          this.sock = null;
          this.qrDataUrl = undefined;

          if (loggedOut) {
            this.status = 'logged_out';
            this.lastError = 'Sessão desconectada no celular. Gere um novo QR Code.';
            await fs.rm(this.authDir, { recursive: true, force: true }).catch(() => {});
            this.onStateChange?.();
            return;
          }

          this.status = 'disconnected';
          if (!this.manualDisconnect) {
            this.lastError =
              lastDisconnect?.error?.message || 'Conexão encerrada. Tentando reconectar...';
            this.scheduleReconnect();
          }
          this.onStateChange?.();
        }
      });

      sock.ev.on('messages.upsert', async ({ messages, type }) => {
        if (type !== 'notify' && type !== 'append') return;
        for (const msg of messages) {
          await this.handleIncomingMessage(msg, type).catch((error) => {
            emitRuntimeLog(
              'error',
              `❌ [WhatsApp] Erro ao processar mensagem: ${(error as Error).message}`,
            );
          });
        }
      });

      sock.ev.on('messaging-history.set', async ({ messages }) => {
        if (!Array.isArray(messages) || messages.length === 0) return;
        const imported = await this.processRetroactiveMessages(messages, 45).catch(() => 0);
        if (imported > 0) {
          emitRuntimeLog(
            'info',
            `📥 [WhatsApp Histórico] ${imported} vaga(s) manual(is) recuperada(s) do histórico sincronizado.`,
          );
        }
      });
    } catch (error) {
      this.status = 'disconnected';
      this.lastError = (error as Error).message;
      this.onStateChange?.();
    } finally {
      this.isConnecting = false;
    }
  }

  async disconnect(): Promise<void> {
    this.manualDisconnect = true;
    this.clearReconnectTimer();
    if (this.sock) {
      try {
        this.sock.end(undefined);
      } catch {
        // Ignore socket end errors
      }
      this.sock = null;
    }
    this.status = 'disconnected';
    this.qrDataUrl = undefined;
    this.onStateChange?.();
  }

  async logout(): Promise<void> {
    this.manualDisconnect = true;
    this.clearReconnectTimer();
    if (this.sock) {
      try {
        await this.sock.logout();
      } catch {
        // Ignore logout errors
      }
      try {
        this.sock.end(undefined);
      } catch {
        // Ignore
      }
      this.sock = null;
    }
    await fs.rm(this.authDir, { recursive: true, force: true }).catch(() => {});
    this.status = 'disconnected';
    this.qrDataUrl = undefined;
    this.lastError = undefined;
    this.onStateChange?.();
  }

  async syncGroups(): Promise<WhatsAppTarget[]> {
    if (!this.sock || this.status !== 'connected') {
      throw new Error('WhatsApp precisa estar conectado para sincronizar os grupos.');
    }
    const participating = await this.sock.groupFetchAllParticipating();
    const groups = Object.values(participating)
      .map((group) => ({
        jid: group.id,
        name: group.subject || group.id,
        participantsCount: group.participants?.length ?? 0,
      }))
      .sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));

    const updated = await this.store.syncWhatsAppGroups(groups);
    await this.store.syncMonitoredWhatsAppSources(groups);
    this.onStateChange?.();
    return updated;
  }

  async sendJob(jid: string, job: Pick<MatchedJob, 'whatsappText'>): Promise<void> {
    if (!this.sock || this.status !== 'connected') {
      throw new Error('WhatsApp não está conectado.');
    }
    const sent = await this.sock.sendMessage(jid, { text: job.whatsappText });
    this.rememberBoundedId(this.sentBotMessageIds, sent?.key?.id);
  }

  async sendTestMessage(jid: string): Promise<void> {
    if (!this.sock || this.status !== 'connected') {
      throw new Error('WhatsApp não está conectado.');
    }
    const sent = await this.sock.sendMessage(jid, {
      text: '✅ *Teste de conexão*\nEste grupo do WhatsApp está pronto para receber vagas de estágio!',
    });
    this.rememberBoundedId(this.sentBotMessageIds, sent?.key?.id);
  }

  private scheduleReconnect(): void {
    this.clearReconnectTimer();
    this.reconnectTimer = setTimeout(() => {
      void this.connect();
    }, 4000);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private rememberBoundedId(set: Set<string>, id?: string | null): void {
    if (!id) return;
    if (set.size >= 300) {
      const oldest = set.values().next().value;
      if (oldest) set.delete(oldest);
    }
    set.add(id);
  }

  private async sendCommandReply(remoteJid: string, text: string): Promise<void> {
    if (!this.sock || this.status === 'disconnected') return;
    const sent = await this.sock.sendMessage(remoteJid, { text });
    this.rememberBoundedId(this.sentBotMessageIds, sent?.key?.id);
  }

  private async resolveExtraLidPhoneJids(msg: WAMessage): Promise<string[]> {
    const lidMapping = (
      this.sock as unknown as {
        signalRepository?: { lidMapping?: { getPNForLID?: (lid: string) => Promise<string | null> } };
      } | null
    )?.signalRepository?.lidMapping;
    if (!lidMapping?.getPNForLID) return [];

    const resolved: string[] = [];
    for (const jid of extractSenderJidCandidates(msg)) {
      if (!jid.endsWith('@lid')) continue;
      try {
        const pn = await lidMapping.getPNForLID(jid);
        if (pn) resolved.push(pn);
      } catch {
        // ignore LID lookup errors
      }
    }
    return resolved;
  }

  private rememberOldestAnchor(msg: WAMessage): void {
    const jid = msg.key.remoteJid;
    if (!jid || !msg.key.id) return;
    const tsMs = extractMessageTimestampMs(msg.messageTimestamp) ?? Date.now();
    const existing = this.oldestAnchorByJid.get(jid);
    if (!existing || tsMs < existing.timestampMs) {
      this.oldestAnchorByJid.set(jid, { key: msg.key, timestampMs: tsMs });
    }
  }

  private async processRetroactiveMessages(messages: WAMessage[], maxAgeDays = 30): Promise<number> {
    const config = this.store.getConfig();
    const activeTargets = new Map(
      config.whatsapp.targets.filter((t) => t.enabled).map((t) => [t.jid, t]),
    );
    if (activeTargets.size === 0) return 0;

    let imported = 0;
    for (const msg of messages) {
      if (!msg.message) continue;
      const remoteJid = msg.key.remoteJid;
      if (!remoteJid) continue;
      const target = activeTargets.get(remoteJid);
      if (!target) continue;
      if (msg.key.id && this.sentBotMessageIds.has(msg.key.id)) continue;

      this.rememberOldestAnchor(msg);

      const content = normalizeMessageContent(msg.message);
      if (!content) continue;
      const rawText =
        content.conversation ||
        content.extendedTextMessage?.text ||
        content.imageMessage?.caption ||
        content.videoMessage?.caption ||
        '';
      if (!rawText.trim()) continue;

      const tsMs = extractMessageTimestampMs(msg.messageTimestamp);
      const saved = await recordManualJobIfDetected({
        store: this.store,
        channel: 'whatsapp',
        targetId: target.jid,
        targetName: target.name,
        rawText,
        createdAtIso: tsMs ? new Date(tsMs).toISOString() : undefined,
        dedupHours: 24 * 45,
        maxAgeDays,
        onStateChange: this.onStateChange,
      });
      if (saved) imported += 1;
    }
    return imported;
  }

  async requestRetroactiveGroupScan(options?: {
    days?: number;
    count?: number;
  }): Promise<{ requestedGroups: string[]; missingAnchorGroups: string[] }> {
    if (!this.sock || this.status !== 'connected') {
      throw new Error('WhatsApp precisa estar conectado para puxar mensagens antigas.');
    }
    const count = Math.max(10, Math.min(100, Number(options?.count ?? 50) || 50));
    const targets = this.store.getConfig().whatsapp.targets.filter((t) => t.enabled);
    const requestedGroups: string[] = [];
    const missingAnchorGroups: string[] = [];

    for (const target of targets) {
      const anchor = this.oldestAnchorByJid.get(target.jid);
      if (!anchor) {
        missingAnchorGroups.push(target.name);
        continue;
      }
      await this.sock.fetchMessageHistory(count, anchor.key, anchor.timestampMs);
      requestedGroups.push(target.name);
    }

    return { requestedGroups, missingAnchorGroups };
  }

  private async handleIncomingMessage(
    msg: WAMessage,
    upsertType: 'notify' | 'append' = 'notify',
  ): Promise<void> {
    if (!msg.message) return;

    const remoteJid = msg.key.remoteJid;
    if (!remoteJid || remoteJid === 'status@broadcast') return;
    if (msg.key.id && this.sentBotMessageIds.has(msg.key.id)) return;

    const content = normalizeMessageContent(msg.message);
    if (!content) return;

    const rawText =
      content.conversation ||
      content.extendedTextMessage?.text ||
      content.imageMessage?.caption ||
      content.videoMessage?.caption ||
      '';

    const trimmed = rawText.trim();
    if (!trimmed) return;

    const config = this.store.getConfig();

    // Admin commands via WhatsApp (! or /), including Baileys v7 'append' events from self-chat
    if (trimmed.startsWith('!') || trimmed.startsWith('/')) {
      if (upsertType === 'append' && !isMessageTimestampRecent(msg.messageTimestamp, Date.now(), 90)) {
        return;
      }
      if (msg.key.id && this.seenCommandIds.has(msg.key.id)) {
        return;
      }

      const ownIds = [
        this.sock?.user?.id,
        (this.sock?.user as { lid?: string } | undefined)?.lid,
      ].filter((value): value is string => Boolean(value));

      let authorized = isAuthorizedWhatsAppCommandSender(
        msg,
        config.whatsapp.adminPhones ?? [],
        ownIds,
      );
      if (!authorized && !msg.key.fromMe && (config.whatsapp.adminPhones?.length ?? 0) > 0) {
        const resolvedLids = await this.resolveExtraLidPhoneJids(msg);
        authorized = isAuthorizedWhatsAppCommandSender(
          msg,
          config.whatsapp.adminPhones ?? [],
          ownIds,
          resolvedLids,
        );
      }

      if (!authorized) {
        const senderDesc = extractSenderJidCandidates(msg)[0] || remoteJid;
        emitRuntimeLog(
          'info',
          `🔒 [WhatsApp Comando] Ignorado comando "${trimmed.split(/\s+/)[0]}" de remetente não autorizado (${senderDesc}).`,
        );
        return;
      }

      this.rememberBoundedId(this.seenCommandIds, msg.key.id);
      const senderDesc = msg.key.fromMe
        ? 'conta conectada'
        : extractSenderJidCandidates(msg)[0] || remoteJid;
      emitRuntimeLog(
        'info',
        `💬 [WhatsApp Comando] ${trimmed.split(/\s+/)[0]} recebido (${senderDesc})`,
      );
      await this.handleOwnerCommand(remoteJid, trimmed, msg);
      return;
    }

    const targetGroup = config.whatsapp.targets.find((t) => t.enabled && t.jid === remoteJid);
    if (targetGroup) {
      this.rememberOldestAnchor(msg);
      const tsMs = extractMessageTimestampMs(msg.messageTimestamp);
      await recordManualJobIfDetected({
        store: this.store,
        channel: 'whatsapp',
        targetId: targetGroup.jid,
        targetName: targetGroup.name,
        rawText,
        createdAtIso: tsMs ? new Date(tsMs).toISOString() : undefined,
        dedupHours: upsertType === 'append' ? 24 * 45 : 12,
        maxAgeDays: 45,
        onStateChange: this.onStateChange,
      });
      return;
    }

    if (msg.key.fromMe || upsertType !== 'notify' || !this.monitor) return;

    if (!config.monitor.enabled) return;

    const matchedSource = config.monitor.whatsappSources.find(
      (src) => src.enabled && src.jid === remoteJid,
    );
    if (!matchedSource) return;

    await this.monitor.enqueue({
      platform: 'whatsapp',
      sourceId: remoteJid,
      sourceName: matchedSource.name,
      messageKey: `wa:${remoteJid}:${msg.key.id ?? Date.now()}`,
      rawText,
    });
  }

  private extractImageTargetFromMessage(
    msg?: WAMessage,
  ): { message: WAMessage; mimeType: string } | null {
    if (!msg?.message) return null;
    const content = normalizeMessageContent(msg.message);
    if (!content) return null;

    if (content.imageMessage) {
      return {
        message: msg,
        mimeType: content.imageMessage.mimetype || 'image/jpeg',
      };
    }

    const ctxInfo = content.extendedTextMessage?.contextInfo;
    if (ctxInfo?.quotedMessage) {
      const quotedContent = normalizeMessageContent(ctxInfo.quotedMessage);
      if (quotedContent?.imageMessage) {
        return {
          message: {
            key: {
              remoteJid: msg.key.remoteJid,
              id: ctxInfo.stanzaId ?? undefined,
              participant: ctxInfo.participant ?? undefined,
              fromMe: false,
            },
            message: quotedContent,
          },
          mimeType: quotedContent.imageMessage.mimetype || 'image/jpeg',
        };
      }
    }

    return null;
  }

  private async handleOwnerCommand(
    remoteJid: string,
    rawText: string,
    msg?: WAMessage,
  ): Promise<void> {
    if (!this.sock || this.status === 'disconnected') return;

    const cmd = rawText.slice(1).split(/\s+/)[0]?.split('@')[0]?.toLowerCase() ?? '';
    if (cmd === 'help' || cmd === 'ajuda' || cmd === 'comandos' || cmd === 'menu') {
      await this.sendCommandReply(remoteJid, buildBotHelpText('whatsapp'));
      return;
    }

    if (cmd === 'cursos') {
      const argAfterCursos = rawText.replace(/^[!/]cursos?(?:@\S+)?\s*/i, '').trim();
      if (argAfterCursos) {
        const res = await executeFilterCommand(rawText, this.store);
        if (res.handled) {
          if (res.changed) this.onStateChange?.();
          if (res.reply) await this.sendCommandReply(remoteJid, res.reply);
          return;
        }
      }
      const cfg = this.store.getConfig().search;
      const courses = resolveActiveCourseRules(cfg).map((c) => `• ${c.name}`);
      const cities = resolveActiveCityRules(cfg).map((c) => c.name);
      await this.sendCommandReply(
        remoteJid,
        `🎓 *EstágioBot — Filtros atuais*\n\n` +
          `*Cursos (${courses.length}):*\n${courses.join('\n') || 'Nenhum'}\n\n` +
          `*Cidades:* ${cities.join(', ') || 'Nenhuma'}\n` +
          `*Remoto:* ${cfg.includeRemote ? 'Sim' : 'Não'} • *Híbrido:* ${cfg.includeHybrid ? 'Sim' : 'Não'}\n\n` +
          `Envie *!mandar <cursos>* para disparar só esses cursos aqui no WhatsApp ou *!help* para ver tudo.`,
      );
      return;
    }

    if (cmd === 'painel' || cmd === 'web') {
      const arg = rawText.replace(/^[!/](?:painel|web)(?:@\S+)?\s*/i, '').trim();
      const reply = await handleRemotePanelCommand(arg, this.store, this.tunnel, this.onStateChange);
      await this.sendCommandReply(remoteJid, reply);
      return;
    }

    if (cmd === 'status') {
      const cfg = this.store.getConfig();
      const tgActive = cfg.telegram.targets.filter((t) => t.enabled).length;
      const waActive = cfg.whatsapp.targets.filter((t) => t.enabled).length;
      const last = this.scanner?.getStatus().lastScan;
      const lastText = last
        ? `${last.totalMatched} compatíveis • ${last.totalNew} novas • ${last.totalDispatched} enviadas`
        : 'Nenhuma varredura ainda';
      await this.sendCommandReply(
        remoteJid,
        `📊 *Status do EstágioBot*\n\n` +
          `📤 Envios de mensagens: *${cfg.dispatch.sendingPaused ? '🛑 Parados (!retomar para reativar)' : '✅ Ativos'}*\n` +
          `⏱️ Agendador: *${cfg.search.schedulerEnabled ? `Ativo (${cfg.search.intervalMinutes} min)` : 'Pausado'}*\n` +
          `✈️ Destinos Telegram ativos: *${tgActive}*\n` +
          `💬 Destinos WhatsApp ativos: *${waActive}*\n` +
          `🗂️ Vagas vistas (dedup): *${this.store.getSeenJobsCount()}*\n` +
          `🔎 Última varredura: ${lastText}`,
      );
      return;
    }

    if (cmd === 'grupos') {
      const cfg = this.store.getConfig();
      const tgList = cfg.telegram.targets
        .map((t) => `${t.enabled ? '✅' : '⏸️'} ${t.name}`)
        .join('\n');
      const waList = cfg.whatsapp.targets
        .filter((w) => w.enabled)
        .map((w) => `✅ ${w.name}`)
        .join('\n');
      await this.sendCommandReply(
        remoteJid,
        `*Telegram:*\n${tgList || 'Nenhum destino'}\n\n` +
          `*WhatsApp (ativos):*\n${waList || 'Nenhum grupo selecionado'}`,
      );
      return;
    }

    if (cmd === 'parar' || cmd === 'stop' || cmd === 'silenciar' || cmd === 'pare' || cmd === 'pararenvios') {
      if (this.dispatcher) {
        await this.dispatcher.pauseSending();
      } else {
        const current = this.store.getConfig().dispatch;
        await this.store.updateConfig({ dispatch: { ...current, sendingPaused: true } });
      }
      this.onStateChange?.();
      await this.sendCommandReply(
        remoteJid,
        '🛑 *Envios de mensagens parados!*\n' +
          'Disparos em andamento foram interrompidos e nenhum alerta automático será enviado.\n' +
          'Quando quiser voltar a receber mensagens, envie *!retomar* (ou *!continuar*).',
      );
      return;
    }

    if (cmd === 'pausar') {
      const current = this.store.getConfig().search;
      await this.store.updateConfig({ search: { ...current, schedulerEnabled: false } });
      this.scanner?.reschedule();
      this.onStateChange?.();
      await this.sendCommandReply(
        remoteJid,
        '⏸️ Busca agendada pausada. (Se quiser parar também qualquer disparo/monitor, envie *!parar*.)',
      );
      return;
    }

    if (cmd === 'retomar' || cmd === 'continuar' || cmd === 'ativarenvios' || cmd === 'voltar') {
      const current = this.store.getConfig().search;
      await this.store.updateConfig({ search: { ...current, schedulerEnabled: true } });
      await this.dispatcher?.resumeSending();
      this.scanner?.reschedule();
      this.onStateChange?.();
      await this.sendCommandReply(
        remoteJid,
        `▶️ *Envios e busca automática retomados!* (ciclo a cada ${current.intervalMinutes} min).`,
      );
      return;
    }

    if (cmd === 'addvaga' || cmd === 'vaga' || cmd === 'postar' || cmd === 'divulgar' || cmd === 'add') {
      await this.handleAddJobCommand(remoteJid, rawText, msg);
      return;
    }

    if (cmd === 'mandar' || cmd === 'vagas' || cmd === 'enviarwa' || cmd === 'wa') {
      await this.handleBatchCommand(remoteJid, rawText, cmd, true);
      return;
    }

    if (cmd === 'enviar') {
      await this.handleBatchCommand(remoteJid, rawText, cmd, false);
      return;
    }

    if (cmd === 'resumo') {
      if (!this.digest) {
        await this.sendCommandReply(remoteJid, '❌ Serviço de resumo ainda não inicializado.');
        return;
      }
      const period: DigestPeriod = /mens|m[eê]s/i.test(rawText)
        ? 'monthly'
        : /seman/i.test(rawText)
          ? 'weekly'
          : 'daily';
      const report = this.digest.buildDigestReport(period);
      await this.sendCommandReply(remoteJid, report.whatsappText);
      return;
    }

    if (cmd === 'lerhistorico' || cmd === 'retroativo' || cmd === 'historico') {
      try {
        const res = await this.requestRetroactiveGroupScan({ count: 50 });
        const parts: string[] = [];
        if (res.requestedGroups.length > 0) {
          parts.push(
            `✅ Pedi ao WhatsApp as últimas mensagens de: *${res.requestedGroups.join(', ')}*.\nAs vagas com link serão registradas automaticamente em alguns segundos e entrarão nos resumos diário/semanal/mensal.`,
          );
        }
        if (res.missingAnchorGroups.length > 0) {
          parts.push(
            `ℹ️ Ainda não recebi nenhuma mensagem recente nestes grupos desde o último reinício: *${res.missingAnchorGroups.join(', ')}*.\n` +
              `Envie qualquer mensagem no grupo e rode *!lerhistorico* de novo — OU importe o texto / arquivo .txt exportado do WhatsApp na aba *Histórico* do Painel Web.`,
          );
        }
        await this.sendCommandReply(
          remoteJid,
          parts.join('\n\n') || '⚠️ Nenhum grupo de destino ativo no WhatsApp.',
        );
      } catch (err) {
        await this.sendCommandReply(remoteJid, `❌ ${(err as Error).message}`);
      }
      return;
    }

    if (cmd === 'buscar') {
      if (!this.scanner) {
        await this.sendCommandReply(remoteJid, '❌ Scanner ainda não inicializado.');
        return;
      }
      await this.sendCommandReply(remoteJid, '🔎 Buscando vagas em Salvador & RMS...');
      try {
        const res = await this.scanner.runScan({ ignoreActiveHours: true });
        await this.sendCommandReply(
          remoteJid,
          `✅ Varredura concluída: ${res.summary.totalMatched} compatíveis, ${res.summary.totalNew} novas, ${res.dispatchedCount} enviadas.`,
        );
      } catch (err) {
        await this.sendCommandReply(remoteJid, `❌ Erro na busca: ${(err as Error).message}`);
      }
      return;
    }

    const res = await executeFilterCommand(rawText, this.store);
    if (res.handled) {
      if (res.changed) this.onStateChange?.();
      if (res.reply) {
        await this.sendCommandReply(remoteJid, res.reply);
      }
    }
  }

  private async handleAddJobCommand(
    remoteJid: string,
    rawText: string,
    msg?: WAMessage,
  ): Promise<void> {
    if (!this.dispatcher) {
      await this.sendCommandReply(remoteJid, '❌ Dispatcher ainda não inicializado.');
      return;
    }

    const arg = rawText.replace(/^[!/]\S+\s*/i, '').trim();
    const parsed = parseAddJobCommandInput(arg);
    const imageTarget = this.extractImageTargetFromMessage(msg);

    if (!parsed.cleanedBody && parsed.urls.length === 0 && !imageTarget) {
      await this.sendCommandReply(
        remoteJid,
        '➕ *Adicionar vaga manual (Link, Texto ou Imagem)*\n\n' +
          '• `!addvaga <link>` — Lê a página (Empregare, Gupy, LinkedIn etc.), formata e envia nos grupos ativos\n' +
          '• `!addvaga <texto do post>` — Formata texto do LinkedIn/redes sociais extraindo e-mail, assunto e WhatsApp automaticamente\n' +
          '• *Imagem:* envie uma foto com legenda `!addvaga` (ou responda a uma imagem com `!addvaga`)\n\n' +
          '*Opções:* `previa` (só conferir sem enviar), `wa` (só WhatsApp), `tg` (só Telegram), `forcar` (reenviar)\n' +
          '_(Aceita 1 ou vários links de uma vez!)_',
      );
      return;
    }

    if (!parsed.previewOnly && this.dispatcher.isSendingPaused()) {
      await this.sendCommandReply(
        remoteJid,
        '⏸️ O envio de mensagens está parado no momento.\nEnvie *!retomar* primeiro (ou use *!addvaga previa <link/texto>* só para conferir).',
      );
      return;
    }

    const cfg = this.store.getConfig();
    const sendToTelegram = parsed.channel !== 'whatsapp';
    const sendToWhatsApp = parsed.channel !== 'telegram';
    const hasEnabledWaTargets = cfg.whatsapp.targets.some((t) => t.enabled);
    const directWhatsAppTargets =
      sendToWhatsApp && (parsed.sendToSameChat || !hasEnabledWaTargets)
        ? [{ jid: remoteJid, name: 'Este chat WhatsApp' }]
        : undefined;

    if (imageTarget) {
      await this.sendCommandReply(remoteJid, '🖼️ Lendo texto da imagem da vaga e formatando...');
      try {
        const downloaded = await downloadMediaMessage(
          imageTarget.message,
          'buffer',
          {},
          {
            logger: this.logger,
            reuploadRequest: this.sock!.updateMediaMessage,
          },
        );
        const ocr = await extractJobTextFromImage({
          buffer: Buffer.isBuffer(downloaded) ? downloaded : Buffer.from(downloaded),
          mimeType: imageTarget.mimeType,
          settings: cfg.dispatch.ocr,
        });
        const combinedText = [parsed.cleanedBody, ocr.text].filter(Boolean).join('\n');
        const built = await buildManualMatchedJobFromInput({
          rawText: combinedText,
          store: this.store,
          sourceOrigin: 'image',
        });

        if (parsed.previewOnly) {
          await this.sendCommandReply(
            remoteJid,
            `👀 *Prévia da Vaga (lida da imagem via ${ocr.provider})*\n_(Envie/responda com \`!addvaga\` sem "previa" para disparar nos grupos)_\n\n${built.job.whatsappText}`,
          );
          return;
        }

        const history = await this.dispatcher.dispatch({
          job: built.job,
          force: parsed.force,
          sendToTelegram,
          sendToWhatsApp,
          directWhatsAppTargets,
        });
        this.onStateChange?.();

        const okCount = history.deliveries.filter((d) => d.ok).length;
        const total = history.deliveries.length;
        await this.sendCommandReply(
          remoteJid,
          `✅ *Vaga da imagem enviada (${okCount}/${total}):* ${built.job.title}` +
            `${built.job.company ? ` — ${built.job.company}` : ''}` +
            `${built.job.stipend ? ` (${built.job.stipend})` : ''}`,
        );
      } catch (err) {
        if (err instanceof DuplicateJobError) {
          await this.sendCommandReply(
            remoteJid,
            '⚠️ Esta vaga já foi enviada anteriormente.\nPara reenviar mesmo assim, responda à imagem com *!addvaga forcar*.',
          );
        } else if (err instanceof SendingPausedError) {
          await this.sendCommandReply(
            remoteJid,
            '⏸️ O envio de mensagens está parado. Envie *!retomar* para reativar.',
          );
        } else {
          await this.sendCommandReply(remoteJid, `❌ ${(err as Error).message}`);
        }
      }
      return;
    }

    const nonUrlChars = parsed.cleanedBody.replace(/https?:\/\/[^\s"'<>)]+/gi, '').replace(/\s+/g, '');
    const items =
      parsed.urls.length > 1 && nonUrlChars.length < 15
        ? parsed.urls.map((u) => ({ rawText: u, urlOverride: u }))
        : [{ rawText: parsed.cleanedBody || arg, urlOverride: undefined }];

    await this.sendCommandReply(
      remoteJid,
      items.length > 1
        ? `🔎 Lendo ${items.length} links de vagas e formatando...`
        : parsed.urls.length > 0
          ? '🔎 Lendo link da vaga e formatando...'
          : '📝 Formatando texto da vaga...',
    );

    for (let i = 0; i < items.length; i += 1) {
      const entry = items[i];
      try {
        const built = await buildManualMatchedJobFromInput({
          rawText: entry.rawText,
          urlOverride: entry.urlOverride,
          store: this.store,
          sourceOrigin: parsed.urls.length === 0 ? 'text' : 'link',
        });

        if (parsed.previewOnly) {
          const header = built.fetchWarning
            ? `👀 *Prévia da Vaga* _(⚠️ ${built.fetchWarning})_`
            : built.fetchedFromLink
              ? '👀 *Prévia da Vaga* _(dados lidos do link — use `!addvaga <link>` para enviar)_'
              : '👀 *Prévia da Vaga* _(formatada do texto — remova "previa" para enviar)_';
          await this.sendCommandReply(remoteJid, `${header}\n\n${built.job.whatsappText}`);
          continue;
        }

        const history = await this.dispatcher.dispatch({
          job: built.job,
          force: parsed.force,
          sendToTelegram,
          sendToWhatsApp,
          directWhatsAppTargets,
        });
        this.onStateChange?.();

        const okCount = history.deliveries.filter((d) => d.ok).length;
        const total = history.deliveries.length;
        const warnNote = built.fetchWarning ? `\n⚠️ _${built.fetchWarning}_` : '';
        await this.sendCommandReply(
          remoteJid,
          `✅ *Vaga enviada (${okCount}/${total}):* ${built.job.title}` +
            `${built.job.company ? ` — ${built.job.company}` : ''}` +
            `${built.job.stipend ? ` (${built.job.stipend})` : ''}${warnNote}`,
        );
      } catch (err) {
        if (err instanceof DuplicateJobError) {
          await this.sendCommandReply(
            remoteJid,
            `⚠️ Esta vaga já foi enviada anteriormente.\nPara reenviar mesmo assim, use: *!addvaga forcar ${entry.urlOverride ?? entry.rawText}*`,
          );
        } else if (err instanceof SendingPausedError) {
          await this.sendCommandReply(
            remoteJid,
            '⏸️ O envio de mensagens está parado. Envie *!retomar* para reativar.',
          );
          break;
        } else {
          await this.sendCommandReply(
            remoteJid,
            `❌ Erro ao processar vaga manual: ${(err as Error).message}`,
          );
        }
      }
    }
  }

  private async handleBatchCommand(
    remoteJid: string,
    rawText: string,
    cmd: string,
    whatsappOnly: boolean,
  ): Promise<void> {
    if (!this.scanner || !this.dispatcher) {
      await this.sendCommandReply(remoteJid, '❌ Scanner/Dispatcher ainda não inicializados.');
      return;
    }

    const arg = rawText.replace(/^[!/]\S+\s*/i, '').trim();
    if (!arg) {
      const sample = whatsappOnly
        ? 'Use: *!mandar ads* | *!mandar ads, farmacia* | *!mandar ads gupy* | *!mandar aqui ads* | *!mandar forcar ads*'
        : 'Use: *!enviar gupy* | *!enviar ads, contabeis* | *!enviar whatsapp ads* | *!enviar forcar ads*';
      await this.sendCommandReply(remoteJid, sample);
      return;
    }

    if (this.dispatcher.isSendingPaused()) {
      await this.sendCommandReply(
        remoteJid,
        '⏸️ O envio de mensagens está parado no momento.\nEnvie *!retomar* primeiro para voltar a enviar vagas.',
      );
      return;
    }

    await this.sendCommandReply(
      remoteJid,
      `🔎 Buscando ${whatsappOnly ? 'para enviar no WhatsApp ' : ''}vagas de "${arg}"...`,
    );

    try {
      const res = await runFilteredBatchSend(arg, this.scanner, this.dispatcher, {
        store: this.store,
        defaultChannel: whatsappOnly ? 'whatsapp' : 'all',
        whatsappReplyJid: remoteJid,
      });
      this.onStateChange?.();

      if (res.stoppedByPause) {
        await this.sendCommandReply(
          remoteJid,
          `🛑 Envio interrompido por parada manual (${res.dispatched}/${res.eligible} vaga(s) enviada(s) antes de parar).`,
        );
        return;
      }

      if (res.eligible === 0 && res.totalMatched > 0) {
        await this.sendCommandReply(
          remoteJid,
          `ℹ️ Encontrei ${res.totalMatched} vaga(s) compatíveis (${res.description}), mas todas já foram enviadas antes.\n` +
            `Para reenviar mesmo assim, use: *!${cmd} forcar ${arg}*`,
        );
        return;
      }

      await this.sendCommandReply(
        remoteJid,
        `✅ Envio concluído (${res.description}): ${res.dispatched}/${res.eligible} vaga(s) enviada(s).`,
      );
    } catch (err) {
      const msg =
        err instanceof SendingPausedError
          ? '⏸️ O envio de mensagens está parado. Envie *!retomar* para reativar.'
          : `❌ Erro no envio filtrado: ${(err as Error).message}`;
      await this.sendCommandReply(remoteJid, msg);
    }
  }
}
