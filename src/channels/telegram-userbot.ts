import { Api, TelegramClient } from 'teleproto';
import { NewMessage, type NewMessageEvent } from 'teleproto/events';
import { StringSession } from 'teleproto/sessions';
import type { ConfigStore } from '../config/store.js';
import type { MonitoredTelegramSource } from '../config/types.js';
import { normalizeTelegramChatId, type MonitorService } from '../services/monitor.js';

export type TelegramUserbotAuthState =
  | 'disconnected'
  | 'connecting'
  | 'awaiting_code'
  | 'awaiting_password'
  | 'connected'
  | 'error';

export interface TelegramUserbotStatus {
  state: TelegramUserbotAuthState;
  username?: string;
  phone?: string;
  lastError?: string;
}

export class TelegramUserbotService {
  private client: TelegramClient | null = null;
  private status: TelegramUserbotStatus = { state: 'disconnected' };
  private pendingCodeResolve: ((code: string) => void) | null = null;
  private pendingCodeReject: ((err: Error) => void) | null = null;
  private pendingPasswordResolve: ((password: string) => void) | null = null;
  private pendingPasswordReject: ((err: Error) => void) | null = null;
  private listenerRegistered = false;

  constructor(
    private readonly store: ConfigStore,
    private readonly monitor: MonitorService,
    private readonly onStateChange?: () => void,
  ) {}

  getStatus(): TelegramUserbotStatus {
    return { ...this.status };
  }

  async connectExistingSession(): Promise<void> {
    const cfg = this.store.getConfig().monitor.telegramUserbot;
    if (!cfg.apiId || !cfg.apiHash || !cfg.sessionString) return;

    const apiIdNum = Number(cfg.apiId);
    if (!Number.isFinite(apiIdNum) || apiIdNum <= 0) {
      this.status = { state: 'error', lastError: 'API ID do Telegram inválido.' };
      this.onStateChange?.();
      return;
    }

    await this.disconnect();
    this.status = { state: 'connecting' };
    this.onStateChange?.();

    try {
      const client = new TelegramClient(
        new StringSession(cfg.sessionString),
        apiIdNum,
        cfg.apiHash.trim(),
        { connectionRetries: 5 },
      );
      await client.connect();
      const authorized = await client.checkAuthorization();
      if (!authorized) {
        await client.disconnect();
        this.status = {
          state: 'disconnected',
          lastError: 'Sessão do Userbot expirou. Faça login novamente pelo painel.',
        };
        this.onStateChange?.();
        return;
      }

      this.client = client;
      const me = (await client.getMe()) as Api.User;
      this.status = {
        state: 'connected',
        username: me.username ?? undefined,
        phone: me.phone ?? undefined,
      };
      this.registerMessageHandler(client);
      this.onStateChange?.();
    } catch (error) {
      this.status = {
        state: 'error',
        lastError: `Falha ao conectar Userbot: ${(error as Error).message}`,
      };
      this.onStateChange?.();
    }
  }

  async startLogin(params: {
    apiId: string;
    apiHash: string;
    phoneNumber: string;
  }): Promise<void> {
    const apiIdNum = Number(params.apiId.trim());
    const apiHash = params.apiHash.trim();
    const phone = params.phoneNumber.trim();

    if (!Number.isFinite(apiIdNum) || apiIdNum <= 0 || !apiHash || !phone) {
      throw new Error('Informe API ID, API Hash e número de telefone (ex: +5571999999999).');
    }

    await this.disconnect();

    const currentMonitor = this.store.getConfig().monitor;
    await this.store.updateConfig({
      monitor: {
        ...currentMonitor,
        telegramUserbot: {
          apiId: String(apiIdNum),
          apiHash,
          sessionString: '',
        },
      },
    });

    const client = new TelegramClient(new StringSession(''), apiIdNum, apiHash, {
      connectionRetries: 5,
    });
    this.client = client;
    this.status = { state: 'connecting' };
    this.onStateChange?.();

    void client
      .start({
        phoneNumber: async () => phone,
        phoneCode: async () => {
          this.status = { state: 'awaiting_code' };
          this.onStateChange?.();
          return new Promise<string>((resolve, reject) => {
            this.pendingCodeResolve = resolve;
            this.pendingCodeReject = reject;
          });
        },
        password: async () => {
          this.status = { state: 'awaiting_password' };
          this.onStateChange?.();
          return new Promise<string>((resolve, reject) => {
            this.pendingPasswordResolve = resolve;
            this.pendingPasswordReject = reject;
          });
        },
        onError: (err) => {
          this.status = { ...this.status, lastError: err.message };
          this.onStateChange?.();
        },
      })
      .then(async () => {
        const savedSession = String(client.session.save() ?? '');
        const latest = this.store.getConfig().monitor;
        await this.store.updateConfig({
          monitor: {
            ...latest,
            telegramUserbot: {
              apiId: String(apiIdNum),
              apiHash,
              sessionString: savedSession,
            },
          },
        });

        const me = (await client.getMe()) as Api.User;
        this.status = {
          state: 'connected',
          username: me.username ?? undefined,
          phone: me.phone ?? undefined,
        };
        this.registerMessageHandler(client);
        await this.syncDialogs().catch(() => {});
        this.onStateChange?.();
      })
      .catch((error: unknown) => {
        this.status = { state: 'error', lastError: (error as Error).message };
        this.onStateChange?.();
      });
  }

  submitCode(code: string): void {
    const trimmed = code.trim();
    if (!trimmed) throw new Error('Informe o código recebido no Telegram.');
    if (!this.pendingCodeResolve) {
      throw new Error('O login não está aguardando código no momento.');
    }
    const resolve = this.pendingCodeResolve;
    this.pendingCodeResolve = null;
    this.pendingCodeReject = null;
    resolve(trimmed);
  }

  submitPassword(password: string): void {
    if (!password) throw new Error('Informe a senha de verificação em duas etapas (2FA).');
    if (!this.pendingPasswordResolve) {
      throw new Error('O login não está aguardando senha 2FA no momento.');
    }
    const resolve = this.pendingPasswordResolve;
    this.pendingPasswordResolve = null;
    this.pendingPasswordReject = null;
    resolve(password);
  }

  async syncDialogs(): Promise<MonitoredTelegramSource[]> {
    if (!this.client || this.status.state !== 'connected') {
      throw new Error('Userbot do Telegram não está conectado.');
    }
    const dialogs = await this.client.getDialogs({ limit: 200 });
    const items = dialogs
      .filter((d) => d.isChannel || d.isGroup)
      .map((d) => {
        const id = d.id?.toString() ?? '';
        const username = (d.entity as { username?: string } | undefined)?.username;
        const identifier = username ? `@${username}` : id;
        return { id, identifier, name: d.title || d.name || identifier };
      })
      .filter((d) => d.id)
      .sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));

    const updated = await this.store.syncMonitoredTelegramDialogs(items);
    this.onStateChange?.();
    return updated;
  }

  async disconnect(): Promise<void> {
    if (this.pendingCodeReject) {
      this.pendingCodeReject(new Error('AUTH_USER_CANCEL'));
      this.pendingCodeReject = null;
      this.pendingCodeResolve = null;
    }
    if (this.pendingPasswordReject) {
      this.pendingPasswordReject(new Error('AUTH_USER_CANCEL'));
      this.pendingPasswordReject = null;
      this.pendingPasswordResolve = null;
    }
    if (this.client) {
      try {
        await this.client.disconnect();
      } catch {
        // Ignore disconnect errors
      }
      this.client = null;
    }
    this.listenerRegistered = false;
    this.status = { state: 'disconnected' };
    this.onStateChange?.();
  }

  async logout(): Promise<void> {
    if (this.client && this.status.state === 'connected') {
      try {
        await this.client.invoke(new Api.auth.LogOut());
      } catch {
        // Ignore logout RPC failure
      }
    }
    await this.disconnect();
    const latest = this.store.getConfig().monitor;
    await this.store.updateConfig({
      monitor: {
        ...latest,
        telegramUserbot: { ...latest.telegramUserbot, sessionString: '' },
      },
    });
    this.onStateChange?.();
  }

  private registerMessageHandler(client: TelegramClient): void {
    if (this.listenerRegistered) return;
    this.listenerRegistered = true;

    client.addEventHandler(async (event: NewMessageEvent) => {
      const config = this.store.getConfig();
      if (!config.monitor.enabled) return;

      const message = event.message;
      if (!message) return;

      const chatIdRaw = event.chatId?.toString() ?? '';
      if (!chatIdRaw) return;

      const chat = await message.getChat().catch(() => undefined);
      const chatUsername = (chat as { username?: string } | undefined)?.username;
      const chatTitle =
        (chat as { title?: string } | undefined)?.title ||
        (chatUsername ? `@${chatUsername}` : chatIdRaw);

      const normalizedIncoming = normalizeTelegramChatId(chatIdRaw);
      const isOwnDestination = config.telegram.targets.some((t) => {
        if (!t.enabled) return false;
        const normTarget = normalizeTelegramChatId(t.chatId.replace(/^@/, ''));
        return (
          normTarget === normalizedIncoming ||
          (chatUsername && normTarget === chatUsername.toLowerCase())
        );
      });
      if (isOwnDestination) return;

      const matchedSource = config.monitor.telegramSources.find((src) => {
        if (!src.enabled) return false;
        const normId = normalizeTelegramChatId(src.id);
        const normIdent = normalizeTelegramChatId(src.identifier.replace(/^@/, ''));
        if (normId === normalizedIncoming || normIdent === normalizedIncoming) return true;
        if (chatUsername && normIdent === chatUsername.toLowerCase()) return true;
        return false;
      });
      if (!matchedSource) return;

      const rawText = message.message || '';
      const hiddenUrls = extractTelegramHiddenUrls(message);
      if (!rawText && hiddenUrls.length === 0) return;

      await this.monitor.enqueue({
        platform: 'telegram',
        sourceId: matchedSource.id,
        sourceName: chatTitle,
        messageKey: `tg:${normalizedIncoming}:${message.id}`,
        rawText,
        hiddenUrls,
      });
    }, new NewMessage({}));
  }
}

function extractTelegramHiddenUrls(message: Api.Message): string[] {
  const urls: string[] = [];

  if (Array.isArray(message.entities)) {
    for (const entity of message.entities) {
      if (entity instanceof Api.MessageEntityTextUrl && entity.url) {
        urls.push(entity.url);
      }
    }
  }

  if (message.replyMarkup instanceof Api.ReplyInlineMarkup) {
    for (const row of message.replyMarkup.rows) {
      for (const btn of row.buttons) {
        if (
          btn instanceof Api.KeyboardInlineButton &&
          (btn.type instanceof Api.InlineButtonTypeUrl ||
            btn.type instanceof Api.InlineButtonTypeUrlAuth) &&
          btn.type.url
        ) {
          urls.push(btn.type.url);
        }
      }
    }
  }

  return [...new Set(urls)];
}
