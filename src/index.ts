import 'dotenv/config';
import { TelegramUserbotService } from './channels/telegram-userbot.js';
import { TelegramService } from './channels/telegram.js';
import { WhatsAppService } from './channels/whatsapp.js';
import { ConfigStore } from './config/store.js';
import { DigestService } from './services/digest.js';
import { JobDispatcher } from './services/dispatcher.js';
import { MonitorService } from './services/monitor.js';
import { RuntimeMonitorService, setActiveRuntimeMonitor } from './services/runtime-monitor.js';
import { JobScannerService } from './services/scanner.js';
import { TunnelService } from './services/tunnel.js';
import { WebDashboardServer } from './web/server.js';

async function main(): Promise<void> {
  const runtimeMonitor = new RuntimeMonitorService();
  runtimeMonitor.attachStdio();
  setActiveRuntimeMonitor(runtimeMonitor);

  const store = new ConfigStore();
  await store.init();

  let dashboard: WebDashboardServer | null = null;
  const onStateChange = () => {
    dashboard?.notifyStateChanged();
  };

  const port = Number(process.env.PORT ?? 3010);
  const host = process.env.HOST ?? '127.0.0.1';

  const whatsapp = new WhatsAppService(store, onStateChange);
  const telegram = new TelegramService(store, onStateChange);
  const dispatcher = new JobDispatcher(store, telegram, whatsapp);
  const monitor = new MonitorService(store, dispatcher, onStateChange);
  const telegramUserbot = new TelegramUserbotService(store, monitor, onStateChange);
  const scanner = new JobScannerService(store, dispatcher, onStateChange);
  const digest = new DigestService(store, telegram, whatsapp, onStateChange);
  const tunnel = new TunnelService(store, port, onStateChange);

  telegram.setDispatcher(dispatcher);
  telegram.setMonitor(monitor);
  telegram.setScanner(scanner);
  telegram.setDigest(digest);
  telegram.setTunnel(tunnel);
  whatsapp.setMonitor(monitor);
  whatsapp.setScanner(scanner);
  whatsapp.setDigest(digest);
  whatsapp.setDispatcher(dispatcher);
  whatsapp.setTunnel(tunnel);

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log('\nEncerrando serviços...');
    scanner.stopScheduler();
    digest.stopScheduler();
    await Promise.race([
      Promise.allSettled([
        telegram.stop(),
        telegramUserbot.disconnect(),
        whatsapp.disconnect(),
        tunnel.stop(),
      ]),
      new Promise((resolve) => setTimeout(resolve, 1200)),
    ]);
    runtimeMonitor.detachStdio();
    process.exit(0);
  };

  dashboard = new WebDashboardServer({
    store,
    telegram,
    telegramUserbot,
    whatsapp,
    dispatcher,
    monitor,
    scanner,
    digest,
    tunnel,
    runtimeMonitor,
    onRestartRequested: shutdown,
  });

  await dashboard.listen(port, host);
  console.log(`🚀 Painel Web disponível em: http://${host}:${port}`);

  if (store.getConfig().web?.tunnelAutoStart) {
    console.log('🌐 Iniciando túnel online do painel em segundo plano...');
    void tunnel.start();
  }

  if (store.getConfig().telegram.botToken) {
    await telegram.start();
    const tgStatus = telegram.getStatus();
    if (tgStatus.running) {
      console.log(`✈️ Bot Telegram conectado: @${tgStatus.username}`);
    } else if (tgStatus.lastError) {
      console.warn(`⚠️ Telegram: ${tgStatus.lastError}`);
    }
  } else {
    console.log('ℹ️ Telegram ainda não configurado. Configure o token no Painel Web.');
  }

  if (store.getConfig().monitor.telegramUserbot.sessionString) {
    console.log('📡 Sessão do Userbot Telegram encontrada. Conectando em segundo plano...');
    void telegramUserbot.connectExistingSession();
  }

  if (await whatsapp.hasExistingSession()) {
    console.log('💬 Sessão WhatsApp encontrada. Conectando em segundo plano...');
    void whatsapp.connect();
  } else {
    console.log('ℹ️ WhatsApp aguardando pareamento via QR Code no Painel Web.');
  }

  scanner.startScheduler();
  digest.startScheduler();
  const cfg = store.getConfig().search;
  if (cfg.schedulerEnabled) {
    console.log(
      `⏱️ Agendador de vagas ativo: a cada ${cfg.intervalMinutes} min (${cfg.enabledCourseIds.length} cursos, ${cfg.enabledCityIds.length} cidades da RMS).`,
    );
  } else {
    console.log('⏸️ Agendador de vagas pausado. Ative no Painel Web quando estiver pronto.');
  }

  process.on('unhandledRejection', (reason) => {
    const msg = reason instanceof Error ? reason.stack || reason.message : String(reason);
    console.error('⚠️ [Sistema] Promise rejeitada sem tratamento:', msg);
  });
  process.on('uncaughtException', (error: NodeJS.ErrnoException) => {
    console.error('⚠️ [Sistema] Exceção não capturada:', error.stack || error.message);
    if (error.code === 'EADDRINUSE') {
      process.exit(1);
    }
  });

  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

main().catch((err) => {
  console.error('Erro fatal ao iniciar bot-estagios:', err);
  process.exit(1);
});
