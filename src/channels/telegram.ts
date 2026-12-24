import { Bot, InlineKeyboard } from 'grammy';
import {
  COURSE_PRESETS,
  DEFAULT_ENABLED_CITY_IDS,
  DEFAULT_ENABLED_COURSE_IDS,
  RMS_CITIES,
} from '../config/presets.js';
import type { ConfigStore } from '../config/store.js';
import type { DeliveryRecord, MatchedJob } from '../config/types.js';
import type { DigestPeriod, DigestService } from '../services/digest.js';
import {
  DuplicateJobError,
  SendingPausedError,
  type JobDispatcher,
  type TelegramJobSender,
} from '../services/dispatcher.js';
import {
  buildBotHelpText,
  executeFilterCommand,
  runFilteredBatchSend,
} from '../services/filter-commands.js';
import { escapeTelegramHtml } from '../services/formatter.js';
import { extractJobTextFromImage } from '../services/image-ocr.js';
import { resolveActiveCityRules, resolveActiveCourseRules } from '../services/matcher.js';
import {
  buildManualMatchedJobFromInput,
  parseAddJobCommandInput,
  recordManualJobIfDetected,
} from '../services/manual-job.js';
import { normalizeTelegramChatId, type MonitorService } from '../services/monitor.js';
import { emitRuntimeLog } from '../services/runtime-monitor.js';
import type { JobScannerService } from '../services/scanner.js';
import { handleRemotePanelCommand, type TunnelService } from '../services/tunnel.js';

export interface TelegramBotStatus {
  running: boolean;
  username?: string;
  lastError?: string;
}

export class TelegramService implements TelegramJobSender {
  private bot: Bot | null = null;
  private dispatcher: JobDispatcher | null = null;
  private monitor: MonitorService | null = null;
  private scanner: JobScannerService | null = null;
  private digest: DigestService | null = null;
  private tunnel: TunnelService | null = null;
  private status: TelegramBotStatus = { running: false };
  private readonly pendingJobs = new Map<string, MatchedJob>();
  private activeToken = '';
  private retryTimer: NodeJS.Timeout | null = null;
  private startSequence = 0;

  constructor(
    private readonly store: ConfigStore,
    private readonly onStateChange?: () => void,
  ) {}

  setDispatcher(dispatcher: JobDispatcher): void {
    this.dispatcher = dispatcher;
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

  setTunnel(tunnel: TunnelService): void {
    this.tunnel = tunnel;
  }

  getStatus(): TelegramBotStatus {
    return { ...this.status };
  }

  async start(retryAttempt = 0): Promise<void> {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }

    const config = this.store.getConfig();
    const token = config.telegram.botToken.trim();

    if (!token) {
      await this.stop();
      this.status = { running: false, lastError: 'Token do bot Telegram não configurado.' };
      this.onStateChange?.();
      return;
    }

    if (this.bot && this.activeToken === token && this.status.running) {
      return;
    }

    await this.stop();

    const seq = ++this.startSequence;
    const bot = new Bot(token);
    this.bot = bot;
    this.activeToken = token;

    bot.catch((err) => {
      console.error(`❌ [Telegram Bot] Erro no handler: ${err.message}`);
      this.status = { ...this.status, lastError: err.message };
      this.onStateChange?.();
    });

    this.registerHandlers(bot);

    try {
      const me = await bot.api.getMe();
      if (this.bot !== bot || seq !== this.startSequence) return;

      this.status = { running: true, username: me.username };
      this.onStateChange?.();

      void bot.api
        .setMyCommands([
          { command: 'help', description: 'Mostra todos os comandos do bot' },
          { command: 'addvaga', description: 'Lê link de vaga e abre prévia para envio' },
          { command: 'buscar', description: 'Busca vagas agora em Salvador e RMS' },
          { command: 'mandar', description: 'Envia só no WhatsApp os cursos pedidos' },
          { command: 'enviar', description: 'Envia vagas filtradas de curso/plataforma' },
          { command: 'resumo', description: 'Resumo diário ou semanal de vagas' },
          { command: 'editarcursos', description: 'Botões para ligar/desligar cursos' },
          { command: 'editarcidades', description: 'Botões para RMS e Remoto' },
          { command: 'cursos', description: 'Lista cursos e cidades ativos' },
          { command: 'status', description: 'Status dos envios, agendador e destinos' },
          { command: 'grupos', description: 'Lista canais e grupos ativos' },
          { command: 'parar', description: 'Para imediatamente o envio de mensagens' },
          { command: 'pausar', description: 'Pausa busca automática' },
          { command: 'retomar', description: 'Retoma envios e busca automática' },
          { command: 'painel', description: 'Liga ou exibe o link do Painel Online' },
          { command: 'vincular', description: 'Vincula o grupo atual como destino' },
        ])
        .catch(() => {});

      this.launchPolling(bot, me.username ?? '', seq, 0);
    } catch (error) {
      if (this.bot !== bot || seq !== this.startSequence) return;
      const errMsg = (error as Error).message;
      this.bot = null;
      this.activeToken = '';
      this.status = {
        running: false,
        lastError: `Falha ao autenticar bot no Telegram: ${errMsg}`,
      };
      console.error(`❌ [Telegram Bot] ${this.status.lastError}`);
      this.onStateChange?.();

      if (!/\b401\b|Unauthorized|Not Found/i.test(errMsg) && retryAttempt < 3) {
        const delayMs = (retryAttempt + 1) * 5000;
        this.retryTimer = setTimeout(() => {
          this.retryTimer = null;
          if (seq === this.startSequence) {
            void this.start(retryAttempt + 1);
          }
        }, delayMs);
        this.retryTimer.unref();
      }
    }
  }

  private launchPolling(bot: Bot, username: string, seq: number, conflictAttempt: number): void {
    bot
      .start({
        allowed_updates: ['message', 'channel_post', 'callback_query', 'my_chat_member'],
        onStart: () => {
          if (this.bot !== bot || seq !== this.startSequence) return;
          this.status = { running: true, username };
          this.onStateChange?.();
        },
      })
      .catch((err: unknown) => {
        if (this.bot !== bot || seq !== this.startSequence) return;
        const msg = (err as Error).message || String(err);

        if (/\b409\b|Conflict/i.test(msg) && conflictAttempt < 3) {
          const waitMs = (conflictAttempt + 1) * 4000;
          console.warn(
            `⚠️ [Telegram Bot] Conflito 409 temporário ao iniciar polling; tentando novamente em ${waitMs / 1000}s...`,
          );
          this.status = { running: false, username, lastError: 'Reconectando polling Telegram...' };
          this.onStateChange?.();
          this.retryTimer = setTimeout(() => {
            this.retryTimer = null;
            if (this.bot === bot && seq === this.startSequence) {
              this.launchPolling(bot, username, seq, conflictAttempt + 1);
            }
          }, waitMs);
          this.retryTimer.unref();
          return;
        }

        console.error(`❌ [Telegram Bot] Polling encerrado: ${msg}`);
        this.status = { running: false, username, lastError: msg };
        this.onStateChange?.();
      });
  }

  async stop(): Promise<void> {
    this.startSequence += 1;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    if (this.bot) {
      try {
        await this.bot.stop();
      } catch {
        // Ignore teardown errors
      }
      this.bot = null;
    }
    this.activeToken = '';
    this.status = { running: false };
    this.onStateChange?.();
  }

  async sendJob(
    chatId: string,
    job: Pick<MatchedJob, 'whatsappText' | 'telegramHtml'>,
  ): Promise<void> {
    if (!this.bot) {
      throw new Error('Bot do Telegram não está conectado.');
    }

    try {
      await this.bot.api.sendMessage(chatId, job.telegramHtml, {
        parse_mode: 'HTML',
        link_preview_options: { is_disabled: true },
      });
    } catch (err) {
      const msg = (err as Error).message || '';
      if (/can't parse entities/i.test(msg)) {
        await this.bot.api.sendMessage(chatId, job.whatsappText, {
          link_preview_options: { is_disabled: true },
        });
        return;
      }
      if (/ETIMEDOUT|ECONNRESET|ENETUNREACH|EAI_AGAIN|fetch failed|network/i.test(msg)) {
        await new Promise((r) => setTimeout(r, 1500));
        await this.bot.api.sendMessage(chatId, job.telegramHtml, {
          parse_mode: 'HTML',
          link_preview_options: { is_disabled: true },
        });
        return;
      }
      throw err;
    }
  }

  async sendTestMessage(chatId: string): Promise<void> {
    if (!this.bot) {
      throw new Error('Bot do Telegram não está conectado.');
    }
    await this.bot.api.sendMessage(
      chatId,
      '✅ <b>Teste de conexão</b>\nEste canal/grupo está pronto para receber vagas de estágio!',
      { parse_mode: 'HTML' },
    );
  }

  private isAdmin(userId?: number): boolean {
    if (!userId) return false;
    return this.store.getConfig().telegram.adminIds.includes(String(userId));
  }

  private async ensureAdmin(ctx: {
    from?: { id?: number };
    chat?: { type?: string };
    message?: { text?: string };
    reply: (text: string, other?: { parse_mode?: 'HTML' }) => Promise<unknown>;
  }): Promise<boolean> {
    const userId = ctx.from?.id;
    const cmdToken = ctx.message?.text?.trim().split(/\s+/)[0] ?? 'comando';
    if (this.isAdmin(userId)) {
      emitRuntimeLog('info', `✈️ [Telegram Comando] ${cmdToken} executado (admin ${userId})`);
      return true;
    }

    emitRuntimeLog(
      'warn',
      `🔒 [Telegram Comando] ${cmdToken} bloqueado: ID ${userId ?? 'desconhecido'} fora de adminIds`,
    );
    if (ctx.chat?.type === 'private') {
      await ctx.reply(
        `🔒 Seu ID do Telegram (<code>${userId ?? 'desconhecido'}</code>) ainda não está configurado como administrador.\n` +
          `Adicione esse número em <b>Telegram → IDs dos Administradores</b> no Painel Web (ou em <code>TELEGRAM_ADMIN_IDS</code> no <code>.env</code>).`,
        { parse_mode: 'HTML' },
      );
    }
    return false;
  }

  private savePendingJob(job: MatchedJob): string {
    const key = job.jobKey.replace(/[^a-zA-Z0-9_-]/g, '').slice(-12) || String(Date.now());
    this.pendingJobs.set(key, job);
    if (this.pendingJobs.size > 80) {
      const oldest = this.pendingJobs.keys().next().value;
      if (oldest) this.pendingJobs.delete(oldest);
    }
    return key;
  }

  private registerHandlers(bot: Bot): void {
    bot.on('my_chat_member', async (ctx) => {
      const chat = ctx.chat;
      const status = ctx.myChatMember.new_chat_member.status;
      if (chat.type === 'private') return;

      if (status === 'administrator' || status === 'member') {
        const type = chat.type === 'channel' ? 'channel' : 'group';
        const name = 'title' in chat && chat.title ? chat.title : String(chat.id);
        await this.store.upsertTelegramTarget({
          id: String(chat.id),
          chatId: String(chat.id),
          name,
          type,
          enabled: true,
        });
        this.onStateChange?.();
      }
    });

    bot.command(['start', 'help', 'ajuda'], async (ctx) => {
      const userId = ctx.from?.id;
      if (!this.isAdmin(userId)) {
        await ctx.reply(
          `👋 Olá! Para usar este bot como administrador, adicione seu ID no Painel Web (ou no .env em TELEGRAM_ADMIN_IDS):\n\n` +
            `🆔 Seu ID do Telegram: <code>${userId ?? 'desconhecido'}</code>`,
          { parse_mode: 'HTML' },
        );
        return;
      }

      await ctx.reply(buildBotHelpText('telegram'), { parse_mode: 'HTML' });
    });

    bot.command('vincular', async (ctx) => {
      if (!(await this.ensureAdmin(ctx))) return;
      if (ctx.chat.type === 'private') {
        await ctx.reply(
          'Execute /vincular dentro de um grupo do Telegram onde o bot está, ou adicione canais pelo Painel Web.',
        );
        return;
      }
      const name = 'title' in ctx.chat && ctx.chat.title ? ctx.chat.title : String(ctx.chat.id);
      await this.store.upsertTelegramTarget({
        id: String(ctx.chat.id),
        chatId: String(ctx.chat.id),
        name,
        type: ctx.chat.type === 'channel' ? 'channel' : 'group',
        enabled: true,
      });
      this.onStateChange?.();
      await ctx.reply(`✅ Grupo "${name}" vinculado para receber vagas de estágio!`);
    });

    bot.command('cursos', async (ctx) => {
      if (!(await this.ensureAdmin(ctx))) return;
      const raw = ctx.message?.text ?? '';
      const argAfterCursos = raw.replace(/^\/cursos?(?:@\S+)?\s*/i, '').trim();
      if (argAfterCursos) {
        const res = await executeFilterCommand(raw, this.store);
        if (res.handled) {
          if (res.changed) this.onStateChange?.();
          if (res.reply) {
            await ctx.reply(escapeTelegramHtml(res.reply), { parse_mode: 'HTML' });
          }
          return;
        }
      }
      const cfg = this.store.getConfig();
      const courses = resolveActiveCourseRules(cfg.search).map((c) => `• ${escapeTelegramHtml(c.name)}`);
      const cities = resolveActiveCityRules(cfg.search).map((c) => escapeTelegramHtml(c.name));
      await ctx.reply(
        `📚 <b>Cursos ativos (${courses.length}):</b>\n${courses.join('\n') || 'Todos'}\n\n` +
          `📍 <b>Cidades (RMS):</b> ${cities.join(', ') || 'Todas'}\n` +
          `🏠 <b>Remoto:</b> ${cfg.search.includeRemote ? 'Sim' : 'Não'} • <b>Híbrido:</b> ${cfg.search.includeHybrid ? 'Sim' : 'Não'}`,
        { parse_mode: 'HTML' },
      );
    });

    bot.command(['painel', 'web'], async (ctx) => {
      if (!(await this.ensureAdmin(ctx))) return;
      const arg = (ctx.message?.text ?? '').replace(/^\/(?:painel|web)(?:@\S+)?\s*/i, '').trim();
      const waitMsg = await ctx.reply('🌐 Verificando Painel Online...');
      const reply = await handleRemotePanelCommand(arg, this.store, this.tunnel, this.onStateChange);
      await ctx.api
        .editMessageText(waitMsg.chat.id, waitMsg.message_id, escapeTelegramHtml(reply), {
          parse_mode: 'HTML',
        })
        .catch(async () => {
          await ctx.reply(escapeTelegramHtml(reply), { parse_mode: 'HTML' });
        });
    });

    bot.command('status', async (ctx) => {
      if (!this.isAdmin(ctx.from?.id)) {
        if (ctx.chat?.type === 'private') {
          await ctx.reply(
            `🔒 Seu ID (<code>${ctx.from?.id ?? 'desconhecido'}</code>) não está em adminIds no Painel Web.`,
            { parse_mode: 'HTML' },
          );
        }
        return;
      }
      const cfg = this.store.getConfig();
      const tgActive = cfg.telegram.targets.filter((t) => t.enabled).length;
      const waActive = cfg.whatsapp.targets.filter((t) => t.enabled).length;
      const scanStatus = this.scanner?.getStatus();
      const last = scanStatus?.lastScan;

      const lastText = last
        ? `${last.totalMatched} compatíveis • ${last.totalNew} novas • ${last.totalDispatched} enviadas`
        : 'Nenhuma varredura ainda';

      await ctx.reply(
        `📊 <b>Status do Bot de Estágios</b>\n\n` +
          `📤 Envios de mensagens: <b>${cfg.dispatch.sendingPaused ? '🛑 Parados (/retomar para reativar)' : '✅ Ativos'}</b>\n` +
          `⏱️ Agendador: <b>${cfg.search.schedulerEnabled ? `Ativo (${cfg.search.intervalMinutes} min)` : 'Pausado'}</b>\n` +
          `✈️ Destinos Telegram ativos: <b>${tgActive}</b>\n` +
          `💬 Destinos WhatsApp ativos: <b>${waActive}</b>\n` +
          `🗂️ Vagas já registradas (dedup): <b>${this.store.getSeenJobsCount()}</b>\n` +
          `🔎 Última varredura: ${escapeTelegramHtml(lastText)}`,
        { parse_mode: 'HTML' },
      );
    });

    bot.command('grupos', async (ctx) => {
      if (!(await this.ensureAdmin(ctx))) return;
      const cfg = this.store.getConfig();
      const tgList = cfg.telegram.targets
        .map((t) => `${t.enabled ? '✅' : '⏸️'} ${escapeTelegramHtml(t.name)} (<code>${escapeTelegramHtml(t.chatId)}</code>)`)
        .join('\n');
      const waList = cfg.whatsapp.targets
        .filter((w) => w.enabled)
        .map((w) => `✅ ${escapeTelegramHtml(w.name)}`)
        .join('\n');

      await ctx.reply(
        `<b>Telegram:</b>\n${tgList || 'Nenhum destino cadastrado'}\n\n` +
          `<b>WhatsApp (ativos):</b>\n${waList || 'Nenhum grupo selecionado'}`,
        { parse_mode: 'HTML' },
      );
    });

    bot.command('buscar', async (ctx) => {
      if (!(await this.ensureAdmin(ctx))) return;
      if (!this.scanner) {
        await ctx.reply('❌ Scanner não inicializado.');
        return;
      }
      const waitMsg = await ctx.reply(
        '🔎 Buscando vagas em Gupy, CIEE, Nube, Super Estágios, IEL Bahia, Empregare e LinkedIn (Salvador & RMS)...',
      );
      try {
        const res = await this.scanner.runScan({ ignoreActiveHours: true });
        const lines = res.summary.sources
          .filter((s) => s.enabled)
          .map(
            (s) =>
              `• <b>${escapeTelegramHtml(s.sourceLabel)}:</b> ${s.fetchedCount} lidas, ${s.matchedCount} compatíveis, ${s.newCount} novas${s.error ? ` (⚠️ ${escapeTelegramHtml(s.error)})` : ''}`,
          );
        await ctx.api.editMessageText(
          waitMsg.chat.id,
          waitMsg.message_id,
          `✅ <b>Varredura concluída!</b>\n\n${lines.join('\n')}\n\n📤 <b>Total enviadas:</b> ${res.dispatchedCount}`,
          { parse_mode: 'HTML' },
        );
      } catch (error) {
        await ctx.api.editMessageText(
          waitMsg.chat.id,
          waitMsg.message_id,
          `❌ Erro na busca: ${escapeTelegramHtml((error as Error).message)}`,
          { parse_mode: 'HTML' },
        );
      }
    });

    bot.command(['addvaga', 'vaga', 'postar', 'divulgar'], async (ctx) => {
      if (!(await this.ensureAdmin(ctx))) return;
      const arg = (ctx.message?.text ?? '')
        .replace(/^\/(?:addvaga|vaga|postar|divulgar)(?:@\S+)?\s*/i, '')
        .trim();
      const repliedPhotos = ctx.message?.reply_to_message?.photo;
      if (repliedPhotos?.length) {
        const largest = repliedPhotos[repliedPhotos.length - 1];
        await this.handleManualPhotoPreview(ctx, bot, largest.file_id, arg);
        return;
      }
      if (!arg) {
        await ctx.reply(
          '➕ <b>Adicionar vaga manual (Link, Texto ou Imagem)</b>\n\n' +
            '• <code>/addvaga https://www.empregare.com/...</code> — Lê a página do link\n' +
            '• <code>/addvaga &lt;texto do post&gt;</code> — Formata texto do LinkedIn com e-mail ou WhatsApp\n' +
            '• <b>Imagem:</b> envie a foto da vaga aqui no privado (ou responda a uma foto com <code>/addvaga</code>)',
          { parse_mode: 'HTML' },
        );
        return;
      }
      await this.handleManualJobPreview(ctx, arg);
    });

    bot.command(['mandar', 'enviarwa'], async (ctx) => {
      if (!(await this.ensureAdmin(ctx))) return;
      const arg = (ctx.message?.text ?? '').replace(/^\/(?:mandar|enviarwa)(?:@\S+)?\s*/i, '').trim();
      await this.handleTelegramBatchCommand(ctx, 'mandar', arg, true);
    });

    bot.command('enviar', async (ctx) => {
      if (!(await this.ensureAdmin(ctx))) return;
      const arg = (ctx.message?.text ?? '').replace(/^\/enviar(?:@\S+)?\s*/i, '').trim();
      await this.handleTelegramBatchCommand(ctx, 'enviar', arg, false);
    });

    bot.command('resumo', async (ctx) => {
      if (!(await this.ensureAdmin(ctx))) return;
      if (!this.digest) {
        await ctx.reply('❌ Serviço de resumo não inicializado.');
        return;
      }
      const arg = (ctx.message?.text ?? '').toLowerCase();
      const period: DigestPeriod = /mens|m[eê]s/.test(arg)
        ? 'monthly'
        : arg.includes('seman')
          ? 'weekly'
          : 'daily';
      const report = this.digest.buildDigestReport(period);
      const kb = new InlineKeyboard()
        .text('🚀 Enviar nos Grupos', `digest:send:${period}`)
        .row()
        .text('📊 Diário', 'digest:view:daily')
        .text('📅 Semanal', 'digest:view:weekly')
        .text('🗓️ Mensal', 'digest:view:monthly');

      await ctx.reply(report.telegramHtml, {
        parse_mode: 'HTML',
        reply_markup: kb,
        link_preview_options: { is_disabled: true },
      });
    });

    bot.command('editarcursos', async (ctx) => {
      if (!(await this.ensureAdmin(ctx))) return;
      const view = this.buildCourseEditorPayload(0);
      await ctx.reply(view.text, { parse_mode: 'HTML', reply_markup: view.keyboard });
    });

    bot.command('editarcidades', async (ctx) => {
      if (!(await this.ensureAdmin(ctx))) return;
      const view = this.buildCityEditorPayload();
      await ctx.reply(view.text, { parse_mode: 'HTML', reply_markup: view.keyboard });
    });

    bot.command(['curso', 'cidade', 'remoto', 'hibrido'], async (ctx) => {
      if (!(await this.ensureAdmin(ctx))) return;
      const raw = ctx.message?.text ?? '';
      const res = await executeFilterCommand(raw, this.store);
      if (res.changed) {
        this.onStateChange?.();
      }
      if (res.reply) {
        await ctx.reply(escapeTelegramHtml(res.reply), { parse_mode: 'HTML' });
      }
    });

    bot.command(['parar', 'stop', 'silenciar'], async (ctx) => {
      if (!(await this.ensureAdmin(ctx))) return;
      if (this.dispatcher) {
        await this.dispatcher.pauseSending();
      } else {
        const current = this.store.getConfig().dispatch;
        await this.store.updateConfig({ dispatch: { ...current, sendingPaused: true } });
      }
      this.onStateChange?.();
      await ctx.reply(
        '🛑 <b>Envios de mensagens parados!</b>\nDisparos em andamento foram interrompidos e nenhum alerta automático será enviado até você enviar /retomar.',
        { parse_mode: 'HTML' },
      );
    });

    bot.command('pausar', async (ctx) => {
      if (!(await this.ensureAdmin(ctx))) return;
      const current = this.store.getConfig().search;
      await this.store.updateConfig({ search: { ...current, schedulerEnabled: false } });
      this.scanner?.reschedule();
      this.onStateChange?.();
      await ctx.reply('⏸️ Busca agendada pausada. (Use /parar se quiser interromper também envios e monitor.)');
    });

    bot.command(['retomar', 'continuar'], async (ctx) => {
      if (!(await this.ensureAdmin(ctx))) return;
      const current = this.store.getConfig().search;
      await this.store.updateConfig({ search: { ...current, schedulerEnabled: true } });
      await this.dispatcher?.resumeSending();
      this.scanner?.reschedule();
      this.onStateChange?.();
      await ctx.reply(`▶️ Envios e busca automática retomados (a cada ${current.intervalMinutes} min).`);
    });

    bot.on(['message', 'channel_post'], async (ctx) => {
      const msg = ctx.message ?? ctx.channelPost;
      if (!msg) return;

      if (ctx.chat.type !== 'private') {
        await this.handleMonitoredBotPost(ctx.chat, msg);
        return;
      }

      const userId = ctx.from?.id;
      if (!this.isAdmin(userId)) {
        await ctx.reply(
          `🔒 Acesso restrito aos administradores.\nSeu ID: <code>${userId ?? ''}</code>`,
          { parse_mode: 'HTML' },
        );
        return;
      }

      const rawText = msg.text ?? msg.caption ?? '';
      if (msg.photo?.length) {
        const largest = msg.photo[msg.photo.length - 1];
        const captionClean = rawText
          .replace(/^\/(?:addvaga|vaga|postar|divulgar)(?:@\S+)?\s*/i, '')
          .trim();
        await this.handleManualPhotoPreview(ctx, bot, largest.file_id, captionClean);
        return;
      }

      if (!rawText || rawText.startsWith('/')) return;

      await this.handleManualJobPreview(ctx, rawText);
    });

    bot.on('callback_query:data', async (ctx) => {
      if (!this.isAdmin(ctx.from?.id)) {
        await ctx.answerCallbackQuery({ text: 'Sem permissão.', show_alert: true });
        return;
      }

      const data = ctx.callbackQuery.data;
      if (data.startsWith('cfg:')) {
        await this.handleConfigCallback(ctx, data);
        return;
      }
      if (data.startsWith('digest:')) {
        await this.handleDigestCallback(ctx, data);
        return;
      }

      const parts = data.split(':');
      if (parts[0] !== 'job' || parts.length !== 3) return;
      const [, action, key] = parts;
      const job = this.pendingJobs.get(key);

      if (action === 'cancel') {
        this.pendingJobs.delete(key);
        await ctx.answerCallbackQuery({ text: 'Cancelado.' });
        await ctx.reply('❌ Envio cancelado.');
        return;
      }

      if (!job) {
        await ctx.answerCallbackQuery({ text: 'Prévia expirada.', show_alert: true });
        return;
      }

      if (!this.dispatcher) {
        await ctx.answerCallbackQuery({ text: 'Dispatcher indisponível.', show_alert: true });
        return;
      }

      await ctx.answerCallbackQuery({ text: 'Enviando vaga...' });
      const force = action.startsWith('force_');
      const ch = force ? action.slice('force_'.length) : action;

      try {
        const result = await this.dispatcher.dispatch({
          job,
          force,
          sendToTelegram: ch === 'both' || ch === 'tg',
          sendToWhatsApp: ch === 'both' || ch === 'wa',
        });
        this.pendingJobs.delete(key);
        this.onStateChange?.();
        await ctx.reply(formatDeliverySummary(result.deliveries), { parse_mode: 'HTML' });
      } catch (error) {
        if (error instanceof DuplicateJobError) {
          const kb = new InlineKeyboard()
            .text('🔁 Enviar mesmo assim', `job:force_${ch}:${key}`)
            .text('❌ Cancelar', `job:cancel:${key}`);
          await ctx.reply(`⚠️ ${escapeTelegramHtml(error.message)}`, {
            parse_mode: 'HTML',
            reply_markup: kb,
          });
          return;
        }
        await ctx.reply(`❌ Erro: ${escapeTelegramHtml((error as Error).message)}`, {
          parse_mode: 'HTML',
        });
      }
    });
  }

  private async handleMonitoredBotPost(
    chat: { id: number; title?: string; username?: string },
    msg: NonNullable<import('grammy').Context['msg']>,
  ): Promise<void> {
    const config = this.store.getConfig();

    const normalizedIncoming = normalizeTelegramChatId(chat.id);
    const chatUsername = chat.username?.toLowerCase();

    const rawText = msg.text ?? msg.caption ?? '';
    const hiddenUrls: string[] = [];
    for (const ent of msg.entities ?? msg.caption_entities ?? []) {
      if (ent.type === 'text_link' && ent.url) {
        hiddenUrls.push(ent.url);
      }
    }
    for (const row of msg.reply_markup?.inline_keyboard ?? []) {
      for (const btn of row) {
        if ('url' in btn && btn.url) {
          hiddenUrls.push(btn.url);
        }
      }
    }

    const ownDestination = config.telegram.targets.find((t) => {
      if (!t.enabled) return false;
      const normTarget = normalizeTelegramChatId(t.chatId.replace(/^@/, ''));
      return normTarget === normalizedIncoming || (chatUsername && normTarget === chatUsername);
    });
    if (ownDestination) {
      if (rawText || hiddenUrls.length > 0) {
        await recordManualJobIfDetected({
          store: this.store,
          channel: 'telegram',
          targetId: ownDestination.chatId,
          targetName: ownDestination.name,
          rawText,
          extraUrls: hiddenUrls,
          onStateChange: this.onStateChange,
        });
      }
      return;
    }

    if (!this.monitor || !config.monitor.enabled) return;

    const matched = config.monitor.telegramSources.find((src) => {
      if (!src.enabled) return false;
      const normId = normalizeTelegramChatId(src.id);
      const normIdent = normalizeTelegramChatId(src.identifier.replace(/^@/, ''));
      return (
        normId === normalizedIncoming ||
        normIdent === normalizedIncoming ||
        (chatUsername && normIdent === chatUsername)
      );
    });
    if (!matched) return;

    if (!rawText && hiddenUrls.length === 0) return;

    await this.monitor.enqueue({
      platform: 'telegram',
      sourceId: matched.id,
      sourceName: chat.title || (chatUsername ? `@${chatUsername}` : String(chat.id)),
      messageKey: `tg:${normalizedIncoming}:${msg.message_id}`,
      rawText,
      hiddenUrls,
    });
  }

  private buildCourseEditorPayload(page: number): { text: string; keyboard: InlineKeyboard } {
    const pageSize = 8;
    const totalPages = Math.max(1, Math.ceil(COURSE_PRESETS.length / pageSize));
    const safePage = Math.max(0, Math.min(page, totalPages - 1));
    const start = safePage * pageSize;
    const slice = COURSE_PRESETS.slice(start, start + pageSize);

    const cfg = this.store.getConfig().search;
    const enabledSet = new Set(cfg.enabledCourseIds);
    const activeCount = cfg.enabledCourseIds.length + cfg.customCourses.length;

    const kb = new InlineKeyboard();
    for (let i = 0; i < slice.length; i += 1) {
      const course = slice[i];
      const globalIdx = start + i;
      const on = enabledSet.has(course.id);
      const label = `${on ? '✅' : '⬜'} ${course.name}`;
      kb.text(label.slice(0, 46), `cfg:ct:${safePage}:${globalIdx}`).row();
    }

    if (safePage > 0) kb.text('⬅️ Anterior', `cfg:cp:${safePage - 1}`);
    kb.text(`${safePage + 1}/${totalPages}`, `cfg:cp:${safePage}`);
    if (safePage < totalPages - 1) kb.text('Próxima ➡️', `cfg:cp:${safePage + 1}`);
    kb.row();
    kb.text('⭐ Padrão (7)', `cfg:cr:${safePage}`).text('📍 Editar Cidades', 'cfg:cities');

    const text =
      `🎓 <b>Editor de Cursos (${activeCount} ativos)</b>\n` +
      `Toque em qualquer curso abaixo para ativar/desativar.\n` +
      `<i>Dica: também funciona por texto com /curso add Nome</i>`;

    return { text, keyboard: kb };
  }

  private buildCityEditorPayload(): { text: string; keyboard: InlineKeyboard } {
    const cfg = this.store.getConfig().search;
    const enabledSet = new Set(cfg.enabledCityIds);

    const kb = new InlineKeyboard();
    for (let i = 0; i < RMS_CITIES.length; i += 2) {
      const c1 = RMS_CITIES[i];
      const c2 = RMS_CITIES[i + 1];
      kb.text(`${enabledSet.has(c1.id) ? '✅' : '⬜'} ${c1.name}`, `cfg:yt:${i}`);
      if (c2) {
        kb.text(`${enabledSet.has(c2.id) ? '✅' : '⬜'} ${c2.name}`, `cfg:yt:${i + 1}`);
      }
      kb.row();
    }

    kb.text(`${cfg.includeRemote ? '✅' : '⬜'} 🏠 Remoto`, 'cfg:rem')
      .text(`${cfg.includeHybrid ? '✅' : '⬜'} 🔀 Híbrido`, 'cfg:hyb')
      .row()
      .text('Só Salvador', 'cfg:yp:salvador')
      .text('RMS Princ. (6)', 'cfg:yp:rms')
      .text('Toda RMS (13)', 'cfg:yp:all')
      .row()
      .text('🎓 Editar Cursos', 'cfg:cp:0');

    const text =
      `📍 <b>Editor de Cidades (Salvador &amp; RMS)</b>\n` +
      `Ativas: <b>${cfg.enabledCityIds.length}</b> • Remoto: <b>${cfg.includeRemote ? 'Sim' : 'Não'}</b> • Híbrido: <b>${cfg.includeHybrid ? 'Sim' : 'Não'}</b>`;

    return { text, keyboard: kb };
  }

  private async handleConfigCallback(
    ctx: import('grammy').Context,
    data: string,
  ): Promise<void> {
    const parts = data.split(':');
    const action = parts[1];
    const search = this.store.getConfig().search;
    let showCities = false;
    let page = 0;

    if (action === 'cp') {
      page = Number(parts[2] ?? 0) || 0;
    } else if (action === 'ct') {
      page = Number(parts[2] ?? 0) || 0;
      const idx = Number(parts[3] ?? -1);
      const course = COURSE_PRESETS[idx];
      if (course) {
        const exists = search.enabledCourseIds.includes(course.id);
        const nextIds = exists
          ? search.enabledCourseIds.filter((id) => id !== course.id)
          : [...search.enabledCourseIds, course.id];
        await this.store.updateConfig({ search: { ...search, enabledCourseIds: nextIds } });
        this.onStateChange?.();
      }
    } else if (action === 'cr') {
      page = Number(parts[2] ?? 0) || 0;
      await this.store.updateConfig({
        search: { ...search, enabledCourseIds: [...DEFAULT_ENABLED_COURSE_IDS], customCourses: [] },
      });
      this.onStateChange?.();
    } else if (action === 'cities') {
      showCities = true;
    } else if (action === 'yt') {
      showCities = true;
      const idx = Number(parts[2] ?? -1);
      const city = RMS_CITIES[idx];
      if (city) {
        const exists = search.enabledCityIds.includes(city.id);
        const nextIds = exists
          ? search.enabledCityIds.filter((id) => id !== city.id)
          : [...search.enabledCityIds, city.id];
        await this.store.updateConfig({ search: { ...search, enabledCityIds: nextIds } });
        this.onStateChange?.();
      }
    } else if (action === 'rem') {
      showCities = true;
      await this.store.updateConfig({
        search: { ...search, includeRemote: !search.includeRemote },
      });
      this.onStateChange?.();
    } else if (action === 'hyb') {
      showCities = true;
      await this.store.updateConfig({
        search: { ...search, includeHybrid: !search.includeHybrid },
      });
      this.onStateChange?.();
    } else if (action === 'yp') {
      showCities = true;
      const mode = parts[2];
      const nextIds =
        mode === 'salvador'
          ? ['salvador']
          : mode === 'all'
            ? RMS_CITIES.map((c) => c.id)
            : [...DEFAULT_ENABLED_CITY_IDS];
      await this.store.updateConfig({ search: { ...search, enabledCityIds: nextIds } });
      this.onStateChange?.();
    }

    await ctx.answerCallbackQuery().catch(() => {});
    const view = showCities ? this.buildCityEditorPayload() : this.buildCourseEditorPayload(page);
    await ctx
      .editMessageText(view.text, {
        parse_mode: 'HTML',
        reply_markup: view.keyboard,
      })
      .catch(() => {});
  }

  private async handleManualPhotoPreview(
    ctx: import('grammy').Context,
    bot: Bot,
    fileId: string,
    extraCaption: string,
  ): Promise<void> {
    const waitMsg = await ctx.reply('🖼️ Lendo texto da imagem da vaga e formatando...');
    try {
      const file = await bot.api.getFile(fileId);
      if (!file.file_path) {
        throw new Error('Telegram não retornou o caminho da imagem.');
      }
      const token = this.store.getConfig().telegram.botToken.trim();
      const res = await fetch(`https://api.telegram.org/file/bot${token}/${file.file_path}`, {
        signal: AbortSignal.timeout(12_000),
      });
      if (!res.ok) {
        throw new Error(`Falha ao baixar imagem do Telegram (HTTP ${res.status}).`);
      }
      const buffer = Buffer.from(await res.arrayBuffer());
      const mimeType = file.file_path.endsWith('.png')
        ? 'image/png'
        : file.file_path.endsWith('.webp')
          ? 'image/webp'
          : 'image/jpeg';

      const ocr = await extractJobTextFromImage({
        buffer,
        mimeType,
        settings: this.store.getConfig().dispatch.ocr,
      });
      const combinedText = [extraCaption, ocr.text].filter(Boolean).join('\n');
      const built = await buildManualMatchedJobFromInput({
        rawText: combinedText,
        store: this.store,
        sourceOrigin: 'image',
      });

      const key = this.savePendingJob(built.job);
      const kb = new InlineKeyboard()
        .text('🚀 Enviar Telegram + WhatsApp', `job:both:${key}`)
        .row()
        .text('✈️ Só Telegram', `job:tg:${key}`)
        .text('💬 Só WhatsApp', `job:wa:${key}`)
        .row()
        .text('❌ Cancelar', `job:cancel:${key}`);

      const previewHtml =
        `<b>Prévia da Vaga</b>\n<i>🖼️ Texto extraído da imagem (${escapeTelegramHtml(ocr.provider)}).</i>\n\n` +
        built.job.telegramHtml;

      await ctx.api
        .editMessageText(waitMsg.chat.id, waitMsg.message_id, previewHtml, {
          parse_mode: 'HTML',
          reply_markup: kb,
          link_preview_options: { is_disabled: true },
        })
        .catch(async () => {
          await ctx.reply(previewHtml, {
            parse_mode: 'HTML',
            reply_markup: kb,
            link_preview_options: { is_disabled: true },
          });
        });
    } catch (error) {
      await ctx.api
        .editMessageText(
          waitMsg.chat.id,
          waitMsg.message_id,
          `❌ ${escapeTelegramHtml((error as Error).message)}`,
          { parse_mode: 'HTML' },
        )
        .catch(async () => {
          await ctx.reply(`❌ ${escapeTelegramHtml((error as Error).message)}`, {
            parse_mode: 'HTML',
          });
        });
    }
  }

  private async handleManualJobPreview(
    ctx: import('grammy').Context,
    rawInput: string,
  ): Promise<void> {
    const parsed = parseAddJobCommandInput(rawInput);
    const nonUrlChars = parsed.cleanedBody.replace(/https?:\/\/[^\s"'<>)]+/gi, '').replace(/\s+/g, '');
    const multiUrlItems =
      parsed.urls.length > 1 && nonUrlChars.length < 15
        ? parsed.urls.map((u) => ({ rawText: u, urlOverride: u }))
        : [{ rawText: parsed.cleanedBody || rawInput, urlOverride: undefined }];

    const waitMsg = await ctx.reply(
      multiUrlItems.length > 1
        ? `🔎 Lendo ${multiUrlItems.length} links de vagas e formatando...`
        : parsed.urls.length > 0
          ? '🔎 Lendo link da vaga e formatando...'
          : '📝 Formatando texto da vaga...',
    );

    let deletedWait = false;
    for (const item of multiUrlItems) {
      const built = await buildManualMatchedJobFromInput({
        rawText: item.rawText,
        urlOverride: item.urlOverride,
        store: this.store,
        sourceOrigin: parsed.urls.length === 0 ? 'text' : 'link',
      });

      const key = this.savePendingJob(built.job);
      const kb = new InlineKeyboard()
        .text('🚀 Enviar Telegram + WhatsApp', `job:both:${key}`)
        .row()
        .text('✈️ Só Telegram', `job:tg:${key}`)
        .text('💬 Só WhatsApp', `job:wa:${key}`)
        .row()
        .text('❌ Cancelar', `job:cancel:${key}`);

      const statusNote = built.fetchWarning
        ? `\n<i>⚠️ ${escapeTelegramHtml(built.fetchWarning)}</i>`
        : built.fetchedFromLink
          ? '\n<i>✅ Dados lidos automaticamente do link.</i>'
          : '';

      const previewHtml = `<b>Prévia da Vaga</b>${statusNote}\n\n${built.job.telegramHtml}`;
      if (!deletedWait) {
        deletedWait = true;
        await ctx.api
          .editMessageText(waitMsg.chat.id, waitMsg.message_id, previewHtml, {
            parse_mode: 'HTML',
            reply_markup: kb,
            link_preview_options: { is_disabled: true },
          })
          .catch(async () => {
            await ctx.reply(previewHtml, {
              parse_mode: 'HTML',
              reply_markup: kb,
              link_preview_options: { is_disabled: true },
            });
          });
      } else {
        await ctx.reply(previewHtml, {
          parse_mode: 'HTML',
          reply_markup: kb,
          link_preview_options: { is_disabled: true },
        });
      }
    }
  }

  private async handleTelegramBatchCommand(
    ctx: import('grammy').Context,
    cmd: string,
    arg: string,
    whatsappOnly: boolean,
  ): Promise<void> {
    if (!this.scanner || !this.dispatcher) {
      await ctx.reply('❌ Scanner/Dispatcher não inicializado.');
      return;
    }
    if (!arg) {
      const usage = whatsappOnly
        ? 'Use: <code>/mandar ads</code>, <code>/mandar ads, farmacia</code>, <code>/mandar ads gupy</code> ou <code>/mandar forcar ads</code>'
        : 'Use: <code>/enviar gupy</code>, <code>/enviar ads, contabeis</code>, <code>/enviar whatsapp ads</code> ou <code>/enviar forcar gupy</code>';
      await ctx.reply(usage, { parse_mode: 'HTML' });
      return;
    }
    if (this.dispatcher.isSendingPaused()) {
      await ctx.reply(
        '⏸️ O envio de mensagens está parado no momento. Envie /retomar primeiro para voltar a enviar.',
      );
      return;
    }

    const waitMsg = await ctx.reply(
      `🔎 Buscando ${whatsappOnly ? 'para enviar no WhatsApp ' : ''}vagas (${escapeTelegramHtml(arg)})...`,
    );
    try {
      const res = await runFilteredBatchSend(arg, this.scanner, this.dispatcher, {
        store: this.store,
        defaultChannel: whatsappOnly ? 'whatsapp' : 'all',
      });
      this.onStateChange?.();
      if (res.stoppedByPause) {
        await ctx.api.editMessageText(
          waitMsg.chat.id,
          waitMsg.message_id,
          `🛑 <b>Envio interrompido por parada manual!</b>\n• Enviadas antes de parar: <b>${res.dispatched}/${res.eligible}</b>`,
          { parse_mode: 'HTML' },
        );
        return;
      }

      const dupHint =
        res.eligible === 0 && res.totalMatched > 0
          ? `\n\nℹ️ Todas as ${res.totalMatched} vaga(s) encontradas já haviam sido enviadas. Use <code>/${cmd} forcar ${escapeTelegramHtml(arg)}</code> para reenviar.`
          : '';

      await ctx.api.editMessageText(
        waitMsg.chat.id,
        waitMsg.message_id,
        `✅ <b>Envio filtrado concluído!</b>\n` +
          `🎯 ${escapeTelegramHtml(res.description)}\n\n` +
          `• Elegíveis no filtro: <b>${res.eligible}</b>\n` +
          `• Enviadas: <b>${res.dispatched}</b>` +
          `${res.duplicates ? `\n• Já vistas ignoradas: ${res.duplicates}` : ''}` +
          `${res.failed ? `\n• Falhas: ${res.failed}` : ''}` +
          dupHint,
        { parse_mode: 'HTML' },
      );
    } catch (error) {
      const msg =
        error instanceof SendingPausedError
          ? '⏸️ O envio de mensagens está parado. Envie /retomar para voltar a enviar.'
          : `❌ Erro no envio filtrado: ${escapeTelegramHtml((error as Error).message)}`;
      await ctx.api.editMessageText(waitMsg.chat.id, waitMsg.message_id, msg, {
        parse_mode: 'HTML',
      });
    }
  }

  private async handleDigestCallback(
    ctx: import('grammy').Context,
    data: string,
  ): Promise<void> {
    if (!this.digest) {
      await ctx.answerCallbackQuery({ text: 'Serviço indisponível.', show_alert: true });
      return;
    }
    const [, action, periodRaw] = data.split(':');
    const period: DigestPeriod =
      periodRaw === 'monthly' ? 'monthly' : periodRaw === 'weekly' ? 'weekly' : 'daily';

    if (action === 'view') {
      await ctx.answerCallbackQuery().catch(() => {});
      const report = this.digest.buildDigestReport(period);
      const kb = new InlineKeyboard()
        .text('🚀 Enviar nos Grupos', `digest:send:${period}`)
        .row()
        .text('📊 Diário', 'digest:view:daily')
        .text('📅 Semanal', 'digest:view:weekly')
        .text('🗓️ Mensal', 'digest:view:monthly');
      await ctx
        .editMessageText(report.telegramHtml, {
          parse_mode: 'HTML',
          reply_markup: kb,
          link_preview_options: { is_disabled: true },
        })
        .catch(() => {});
      return;
    }

    if (action === 'send') {
      await ctx.answerCallbackQuery({ text: 'Enviando resumo...' }).catch(() => {});
      const res = await this.digest.sendDigest(period, { force: true });
      await ctx.reply(formatDeliverySummary(res.deliveries), { parse_mode: 'HTML' });
    }
  }
}

function formatDeliverySummary(deliveries: DeliveryRecord[]): string {
  if (deliveries.length === 0) {
    return '⚠️ Nenhum grupo/canal ativo estava selecionado para o envio.';
  }
  const lines = deliveries.map((d) => {
    const icon = d.ok ? '✅' : '❌';
    const chan = d.channel === 'telegram' ? 'Telegram' : 'WhatsApp';
    const err = d.error ? ` — ${escapeTelegramHtml(d.error)}` : '';
    return `${icon} [${chan}] ${escapeTelegramHtml(d.targetName)}${err}`;
  });
  const okCount = deliveries.filter((d) => d.ok).length;
  return `📬 <b>Envio finalizado (${okCount}/${deliveries.length}):</b>\n\n${lines.join('\n')}`;
}
