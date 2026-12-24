import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import type { TelegramUserbotService } from '../src/channels/telegram-userbot.js';
import type { TelegramService } from '../src/channels/telegram.js';
import {
  isAuthorizedWhatsAppCommandSender,
  isMessageTimestampRecent,
  phoneDigitsMatch,
  WhatsAppService,
} from '../src/channels/whatsapp.js';
import { buildDefaultConfig, ConfigStore } from '../src/config/store.js';
import type { MatchedJob } from '../src/config/types.js';
import { JobDispatcher, SendingPausedError } from '../src/services/dispatcher.js';
import { MonitorService } from '../src/services/monitor.js';
import {
  buildBotHelpText,
  executeFilterCommand,
  parseCourseListInput,
  parseFilteredSendQuery,
  runFilteredBatchSend,
} from '../src/services/filter-commands.js';
import { RuntimeMonitorService } from '../src/services/runtime-monitor.js';
import { isWithinActiveHours, JobScannerService } from '../src/services/scanner.js';
import {
  buildCloudflaredArgs,
  consumeCloudflaredLogChunk,
  createCloudflaredStartupState,
  extractTryCloudflareUrl,
  handleRemotePanelCommand,
  TunnelService,
} from '../src/services/tunnel.js';
import { WebDashboardServer } from '../src/web/server.js';

async function invokeExpress(
  app: import('express').Express,
  method: string,
  url: string,
  body?: unknown,
  headers?: Record<string, string>,
): Promise<{ status: number; json: unknown; setCookie?: string }> {
  return new Promise((resolve, reject) => {
    const socket = new PassThrough() as unknown as import('node:net').Socket;
    const req = new http.IncomingMessage(socket);
    req.method = method;
    req.url = url;
    req.headers = { ...headers };

    if (body !== undefined) {
      const payload = Buffer.from(JSON.stringify(body), 'utf-8');
      req.headers['content-type'] = 'application/json';
      req.headers['content-length'] = String(payload.length);
      req.push(payload);
    }
    req.push(null);

    const res = new http.ServerResponse(req);
    const chunks: Buffer[] = [];
    const origWrite = res.write.bind(res);
    const origEnd = res.end.bind(res);

    res.write = ((chunk: unknown, ...rest: unknown[]) => {
      if (chunk) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      }
      return (origWrite as (...args: unknown[]) => boolean)(chunk, ...rest);
    }) as typeof res.write;

    res.end = ((chunk?: unknown, ...rest: unknown[]) => {
      if (chunk && typeof chunk !== 'function') {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      }
      const raw = Buffer.concat(chunks).toString('utf-8');
      let parsed: unknown = raw;
      try {
        parsed = raw ? JSON.parse(raw) : null;
      } catch {
        // Keep raw if not JSON
      }
      const setCookieHeader = res.getHeader('set-cookie');
      const setCookie = Array.isArray(setCookieHeader)
        ? setCookieHeader[0]
        : typeof setCookieHeader === 'string'
          ? setCookieHeader
          : undefined;
      resolve({ status: res.statusCode, json: parsed, setCookie });
      return (origEnd as (...args: unknown[]) => typeof res)(chunk, ...rest);
    }) as typeof res.end;

    app(req, res, (err?: unknown) => {
      if (err) reject(err);
    });
  });
}

test('JobScannerService handles dryRun, baselineOnly, dispatch cap, deduplication, and source isolation', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bot-estagios-scan-'));
  const dbPath = path.join(tmpDir, 'db.json');

  const sentTelegram: Array<{ chatId: string; text: string }> = [];

  try {
    const store = new ConfigStore(dbPath);
    await store.init();
    await store.upsertTelegramTarget({
      id: '-1001',
      chatId: '-1001',
      name: 'Canal Estágios',
      type: 'channel',
      enabled: true,
    });
    await store.updateConfig({
      dispatch: {
        ...store.getConfig().dispatch,
        maxJobsPerCycle: 1,
      },
    });

    const fakeTelegram = {
      sendJob: async (chatId: string, job: Pick<MatchedJob, 'telegramHtml'>) => {
        sentTelegram.push({ chatId, text: job.telegramHtml });
      },
    } as unknown as TelegramService;

    const fakeWhatsApp = {
      isConnected: () => false,
      sendJob: async () => {},
    } as unknown as WhatsAppService;

    const dispatcher = new JobDispatcher(store, fakeTelegram, fakeWhatsApp);
    const scanner = new JobScannerService(store, dispatcher, undefined, {
      gupy: async () => [
        {
          source: 'gupy',
          sourceLabel: 'Gupy',
          externalId: 'g1',
          title: 'Estágio em ADS',
          company: 'Empresa A',
          city: 'Salvador',
          state: 'Bahia',
          locationLabel: 'Salvador - BA',
          modality: 'presencial',
          url: 'https://empresa.gupy.io/job/g1',
        },
        {
          source: 'gupy',
          sourceLabel: 'Gupy',
          externalId: 'g2',
          title: 'Estágio em Farmácia',
          company: 'Farmácia B',
          city: 'Lauro de Freitas',
          state: 'Bahia',
          locationLabel: 'Lauro de Freitas - BA',
          modality: 'presencial',
          url: 'https://empresa.gupy.io/job/g2',
        },
      ],
      ciee: async () => {
        throw new Error('CIEE timeout simulado');
      },
      nube: async () => [],
      linkedin: async () => ({ jobs: [] }),
      superestagios: async () => [],
      iel: async () => [],
      empregare: async () => [],
      email: async () => [],
    });

    // 1. Dry-run finds 2 jobs without dispatching or marking seen
    const dry = await scanner.runScan({ dryRun: true });
    assert.equal(dry.summary.totalMatched, 2);
    assert.equal(dry.summary.totalNew, 2);
    assert.equal(dry.dispatchedCount, 0);
    assert.equal(sentTelegram.length, 0);
    assert.equal(store.getSeenJobsCount(), 0);
    const cieeStat = dry.summary.sources.find((s) => s.source === 'ciee');
    assert.match(cieeStat?.error ?? '', /timeout simulado/);

    // 2. Real run dispatches 1 due to maxJobsPerCycle=1, leaves the 2nd unseen for next cycle
    const run1 = await scanner.runScan();
    assert.equal(run1.dispatchedCount, 1);
    assert.equal(sentTelegram.length, 1);
    assert.equal(store.getSeenJobsCount(), 1);

    // 3. Second real run dispatches the remaining 2nd job
    const run2 = await scanner.runScan();
    assert.equal(run2.summary.totalNew, 1);
    assert.equal(run2.dispatchedCount, 1);
    assert.equal(sentTelegram.length, 2);
    assert.equal(store.getSeenJobsCount(), 2);

    // 4. Third run has 0 new jobs
    const run3 = await scanner.runScan();
    assert.equal(run3.summary.totalNew, 0);
    assert.equal(run3.dispatchedCount, 0);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('isWithinActiveHours respects America/Bahia clock', () => {
  const cfg = buildDefaultConfig({}).search;
  cfg.activeHoursEnabled = true;
  cfg.activeStartHour = 7;
  cfg.activeEndHour = 22;

  // 15:00 UTC is 12:00 in Salvador (America/Bahia, UTC-3)
  assert.equal(isWithinActiveHours(cfg, new Date('2026-12-08T15:00:00Z')), true);
  // 06:00 UTC is 03:00 in Salvador
  assert.equal(isWithinActiveHours(cfg, new Date('2026-12-08T06:00:00Z')), false);
});

test('WebDashboardServer API serves state, updates RMS/courses config, and runs dry-run scan', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bot-estagios-web-'));
  const dbPath = path.join(tmpDir, 'db.json');

  try {
    const store = new ConfigStore(dbPath);
    await store.init();

    const fakeTelegram = {
      getStatus: () => ({ running: true, username: 'estagio_ssa_bot' }),
      start: async () => {},
      sendJob: async () => {},
      sendTestMessage: async () => {},
    } as unknown as TelegramService;

    const fakeWhatsApp = {
      getState: () => ({ status: 'disconnected' as const }),
      isConnected: () => false,
      connect: async () => {},
      disconnect: async () => {},
      logout: async () => {},
      syncGroups: async () => [],
      sendJob: async () => {},
      sendTestMessage: async () => {},
    } as unknown as WhatsAppService;

    const fakeUserbot = {
      getStatus: () => ({ state: 'disconnected' as const }),
    } as unknown as TelegramUserbotService;

    const dispatcher = new JobDispatcher(store, fakeTelegram, fakeWhatsApp);
    const monitor = new MonitorService(store, dispatcher);
    const scanner = new JobScannerService(store, dispatcher, undefined, {
      gupy: async () => [
        {
          source: 'gupy',
          sourceLabel: 'Gupy',
          externalId: 'web1',
          title: 'Estágio em Administração',
          company: 'Grupo Salvador',
          city: 'Salvador',
          state: 'Bahia',
          locationLabel: 'Salvador - BA',
          modality: 'presencial',
          url: 'https://grupo.gupy.io/job/web1',
        },
      ],
      ciee: async () => [],
      nube: async () => [],
      linkedin: async () => ({ jobs: [] }),
      superestagios: async () => [],
      iel: async () => [],
      empregare: async () => [],
      email: async () => [],
    });

    const runtimeMonitor = new RuntimeMonitorService();
    const dashboard = new WebDashboardServer({
      store,
      telegram: fakeTelegram,
      telegramUserbot: fakeUserbot,
      whatsapp: fakeWhatsApp,
      dispatcher,
      monitor,
      scanner,
      runtimeMonitor,
    });

    const app = (dashboard as unknown as { app: import('express').Express }).app;

    const stateRes = await invokeExpress(app, 'GET', '/api/state');
    assert.equal(stateRes.status, 200);
    const stateJson = stateRes.json as {
      presets: { courses: unknown[]; cities: unknown[] };
      config: { search: { enabledCourseIds: string[] } };
    };
    assert.equal(stateJson.presets.cities.length, 13);
    assert.equal(stateJson.config.search.enabledCourseIds.length, 7);

    const cfgRes = await invokeExpress(app, 'POST', '/api/config/search', {
      intervalMinutes: 60,
      enabledCityIds: ['salvador', 'camacari'],
    });
    assert.equal(cfgRes.status, 200);

    const scanRes = await invokeExpress(app, 'POST', '/api/search/run', { dryRun: true });
    assert.equal(scanRes.status, 200);
    const scanJson = scanRes.json as { ok: boolean; summary: { totalMatched: number } };
    assert.equal(scanJson.ok, true);
    assert.equal(scanJson.summary.totalMatched, 1);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('executeFilterCommand adds/removes preset and custom courses, RMS cities, and remote flag', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bot-estagios-cmd-'));
  const dbPath = path.join(tmpDir, 'db.json');

  try {
    const store = new ConfigStore(dbPath);
    await store.init();

    const addPreset = await executeFilterCommand('/curso add Direito', store);
    assert.equal(addPreset.changed, true);
    assert.ok(store.getConfig().search.enabledCourseIds.includes('direito'));

    const addCustom = await executeFilterCommand('!curso add Oceanografia', store);
    assert.equal(addCustom.changed, true);
    assert.ok(store.getConfig().search.customCourses.some((c) => c.name === 'Oceanografia'));

    const delPreset = await executeFilterCommand('/curso del farmacia', store);
    assert.equal(delPreset.changed, true);
    assert.equal(store.getConfig().search.enabledCourseIds.includes('farmacia'), false);

    const resetCourses = await executeFilterCommand('/curso padrao', store);
    assert.equal(resetCourses.changed, true);
    assert.equal(store.getConfig().search.enabledCourseIds.length, 7);
    assert.equal(store.getConfig().search.customCourses.length, 0);

    const onlySalvador = await executeFilterCommand('!cidade salvador', store);
    assert.equal(onlySalvador.changed, true);
    assert.deepEqual(store.getConfig().search.enabledCityIds, ['salvador']);

    const allRms = await executeFilterCommand('/cidade todas', store);
    assert.equal(allRms.changed, true);
    assert.equal(store.getConfig().search.enabledCityIds.length, 13);

    const remoteOff = await executeFilterCommand('/remoto off', store);
    assert.equal(remoteOff.changed, true);
    assert.equal(store.getConfig().search.includeRemote, false);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('WebDashboardServer protects /api routes when panelPassword is configured', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bot-estagios-auth-'));
  const dbPath = path.join(tmpDir, 'db.json');

  try {
    const store = new ConfigStore(dbPath);
    await store.init();

    const dashboard = new WebDashboardServer({
      store,
      telegram: { getStatus: () => ({ running: false }) } as unknown as TelegramService,
      telegramUserbot: { getStatus: () => ({ state: 'disconnected' }) } as unknown as TelegramUserbotService,
      whatsapp: { getState: () => ({ status: 'disconnected' }) } as unknown as WhatsAppService,
      dispatcher: new JobDispatcher(
        store,
        { sendJob: async () => {} } as unknown as TelegramService,
        { isConnected: () => false, sendJob: async () => {} } as unknown as WhatsAppService,
      ),
      monitor: new MonitorService(
        store,
        new JobDispatcher(
          store,
          { sendJob: async () => {} } as unknown as TelegramService,
          { isConnected: () => false, sendJob: async () => {} } as unknown as WhatsAppService,
        ),
      ),
      scanner: { getStatus: () => ({ isScanning: false, schedulerEnabled: false, intervalMinutes: 60 }) } as unknown as JobScannerService,
      panelPassword: 'segredo-salvador',
    });

    const app = (dashboard as unknown as { app: import('express').Express }).app;

    const blocked = await invokeExpress(app, 'GET', '/api/state');
    assert.equal(blocked.status, 401);

    const wrongPw = await invokeExpress(app, 'POST', '/api/auth/login', { password: 'errada' });
    assert.equal(wrongPw.status, 401);

    const loginRes = await invokeExpress(app, 'POST', '/api/auth/login', {
      password: 'segredo-salvador',
    });
    assert.equal(loginRes.status, 200);
    assert.ok(loginRes.setCookie?.includes('estagiobot_auth='));

    const cookiePair = loginRes.setCookie.split(';')[0];
    const allowed = await invokeExpress(app, 'GET', '/api/state', undefined, {
      cookie: cookiePair,
    });
    assert.equal(allowed.status, 200);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('runFilteredBatchSend and /api/search/dispatch-batch send only jobs for selected course/platform', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bot-estagios-batch-'));
  const dbPath = path.join(tmpDir, 'db.json');
  const sentTitles: string[] = [];

  try {
    const store = new ConfigStore(dbPath);
    await store.init();
    await store.upsertTelegramTarget({
      id: '-1007',
      chatId: '-1007',
      name: 'Canal Batch',
      type: 'channel',
      enabled: true,
    });

    const fakeTg = {
      getStatus: () => ({ running: true, username: 'test_bot' }),
      sendJob: async (_chatId: string, job: { telegramHtml: string }) => {
        sentTitles.push(job.telegramHtml);
      },
    } as unknown as TelegramService;

    const fakeWa = {
      getState: () => ({ status: 'disconnected' as const }),
      isConnected: () => false,
      sendJob: async () => {},
    } as unknown as WhatsAppService;

    const dispatcher = new JobDispatcher(store, fakeTg, fakeWa);
    const scanner = new JobScannerService(store, dispatcher, undefined, {
      gupy: async () => [
        {
          source: 'gupy',
          sourceLabel: 'Gupy',
          externalId: 'b1',
          title: 'Estágio em ADS',
          company: 'Bancorbras',
          city: 'Salvador',
          state: 'Bahia',
          locationLabel: 'Salvador - BA',
          modality: 'presencial',
          url: 'https://bancorbras.gupy.io/job/b1',
        },
        {
          source: 'gupy',
          sourceLabel: 'Gupy',
          externalId: 'b2',
          title: 'Estágio em Farmácia',
          company: 'Drogaria',
          city: 'Salvador',
          state: 'Bahia',
          locationLabel: 'Salvador - BA',
          modality: 'presencial',
          url: 'https://drogaria.gupy.io/job/b2',
        },
      ],
      ciee: async () => [
        {
          source: 'ciee',
          sourceLabel: 'CIEE',
          externalId: 'c1',
          title: 'Estágio em Administração',
          company: 'Org BA',
          city: 'Salvador',
          state: 'BA',
          locationLabel: 'Salvador/BA',
          modality: 'presencial',
          url: 'https://portal.ciee.org.br/quero-uma-vaga/?codigoVaga=c1',
        },
      ],
      nube: async () => [],
      linkedin: async () => ({ jobs: [] }),
      superestagios: async () => [],
      iel: async () => [],
      empregare: async () => [],
      email: async () => [],
    });

    const resAdsGupy = await runFilteredBatchSend('ads gupy', scanner, dispatcher);
    assert.equal(resAdsGupy.eligible, 1);
    assert.equal(resAdsGupy.dispatched, 1);
    assert.equal(sentTitles.length, 1);
    assert.match(sentTitles[0], /Estágio em ADS/);

    const dashboard = new WebDashboardServer({
      store,
      telegram: fakeTg,
      telegramUserbot: { getStatus: () => ({ state: 'disconnected' as const }) } as unknown as TelegramUserbotService,
      whatsapp: fakeWa,
      dispatcher,
      monitor: new MonitorService(store, dispatcher),
      scanner,
    });
    const app = (dashboard as unknown as { app: import('express').Express }).app;

    const dry = await scanner.runScan({ dryRun: true, sourceFilter: ['ciee'] });
    const batchRes = await invokeExpress(app, 'POST', '/api/search/dispatch-batch', {
      jobs: dry.newJobs,
    });
    assert.equal(batchRes.status, 200);
    const batchJson = batchRes.json as { ok: boolean; dispatched: number };
    assert.equal(batchJson.ok, true);
    assert.equal(batchJson.dispatched, 1);
    assert.equal(sentTitles.length, 2);

    const tgHelp = buildBotHelpText('telegram');
    const waHelp = buildBotHelpText('whatsapp');
    assert.match(tgHelp, /\/editarcursos/);
    assert.match(tgHelp, /\/enviar/);
    assert.match(waHelp, /!help/);
    assert.match(waHelp, /!enviar/);

    // Ensures Telegram @BotUsername mention suffix doesn't break shared command parser
    const mentionCmd = await executeFilterCommand('/remoto@MeuBotEstagios off', store);
    assert.equal(mentionCmd.handled, true);
    assert.equal(mentionCmd.changed, true);
    assert.equal(store.getConfig().search.includeRemote, false);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('WhatsApp command authorization, Baileys append dedup, and /api/config/whatsapp', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bot-estagios-wa-cmd-'));
  try {
    const store = new ConfigStore(path.join(tmpDir, 'db.json'));
    await store.init();

    assert.equal(phoneDigitsMatch('5571999998888', '71999998888'), true);
    assert.equal(phoneDigitsMatch('557199998888', '+55 (71) 99999-8888'), true);
    assert.equal(phoneDigitsMatch('5571988887777', '5571999998888'), false);

    const nowSec = Math.floor(Date.now() / 1000);
    assert.equal(isMessageTimestampRecent(nowSec - 15, nowSec * 1000, 90), true);
    assert.equal(isMessageTimestampRecent(nowSec - 300, nowSec * 1000, 90), false);
    assert.equal(
      isMessageTimestampRecent({ toNumber: () => nowSec - 5 }, nowSec * 1000, 90),
      true,
    );

    assert.equal(
      isAuthorizedWhatsAppCommandSender(
        { key: { remoteJid: '557100000000@lid', fromMe: true } } as never,
        [],
      ),
      true,
    );

    assert.equal(
      isAuthorizedWhatsAppCommandSender(
        {
          key: {
            remoteJid: '123456@lid',
            remoteJidAlt: '5571999998888@s.whatsapp.net',
            fromMe: false,
          },
        } as never,
        ['71999998888'],
      ),
      true,
    );

    assert.equal(
      isAuthorizedWhatsAppCommandSender(
        {
          key: {
            remoteJid: '120363000111222333@g.us',
            participantAlt: '5571988887777@s.whatsapp.net',
            fromMe: false,
          },
        } as never,
        ['5571999998888'],
      ),
      false,
    );

    // End-to-end WhatsAppService command invocation (including append + dedup + adminPhones)
    const runtimeMonitor = new RuntimeMonitorService();
    const wa = new WhatsAppService(store, undefined, path.join(tmpDir, 'wa-auth'));
    const sentMessages: Array<{ jid: string; text: string }> = [];

    const waInternal = wa as unknown as {
      sock: {
        user?: { id?: string };
        sendMessage: (jid: string, payload: { text: string }) => Promise<{ key: { id: string } }>;
      };
      status: string;
      handleIncomingMessage: (msg: unknown, type: 'notify' | 'append') => Promise<void>;
    };
    waInternal.status = 'connected';
    waInternal.sock = {
      user: { id: '557100000001:1@s.whatsapp.net' },
      sendMessage: async (jid: string, payload: { text: string }) => {
        sentMessages.push({ jid, text: payload.text });
        return { key: { id: `bot-reply-${sentMessages.length}` } };
      },
    };

    const dispatcher = new JobDispatcher(
      store,
      { sendJob: async () => {} } as unknown as TelegramService,
      wa,
    );
    const dashboard = new WebDashboardServer({
      store,
      telegram: { getStatus: () => ({ running: false }) } as unknown as TelegramService,
      telegramUserbot: {
        getStatus: () => ({ state: 'disconnected' as const }),
      } as unknown as TelegramUserbotService,
      whatsapp: wa,
      dispatcher,
      monitor: new MonitorService(store, dispatcher),
      scanner: {
        getStatus: () => ({ isScanning: false, schedulerEnabled: false, intervalMinutes: 60 }),
        reschedule: () => {},
      } as unknown as JobScannerService,
      runtimeMonitor,
    });
    const app = (dashboard as unknown as { app: import('express').Express }).app;

    const resp = await invokeExpress(app, 'POST', '/api/config/whatsapp', {
      adminPhones: '+55 (71) 98888-7777, 71988887777',
    });
    assert.equal(resp.status, 200);
    assert.deepEqual(store.getConfig().whatsapp.adminPhones, ['5571988887777', '71988887777']);

    // Recent 'append' self-command should execute once even if 'notify' arrives with same ID
    const selfAppendMsg = {
      key: { id: 'cmd-1', remoteJid: '557100000001@s.whatsapp.net', fromMe: true },
      messageTimestamp: Math.floor(Date.now() / 1000),
      message: { conversation: '/help' },
    };
    await waInternal.handleIncomingMessage(selfAppendMsg, 'append');
    await waInternal.handleIncomingMessage(selfAppendMsg, 'notify');
    assert.equal(sentMessages.length, 1);
    assert.match(sentMessages[0].text, /!help/);

    // Authorized secondary admin phone using !cursos should reply cleanly
    await waInternal.handleIncomingMessage(
      {
        key: { id: 'cmd-2', remoteJid: '5571988887777@s.whatsapp.net', fromMe: false },
        messageTimestamp: Math.floor(Date.now() / 1000),
        message: { conversation: '!cursos' },
      },
      'notify',
    );
    assert.equal(sentMessages.length, 2);
    assert.match(sentMessages[1].text, /Filtros atuais/);

    // /enviar argument extraction should strip slash prefix just like !enviar
    wa.setScanner(
      {
        runScan: async () => ({
          summary: {
            startedAt: new Date().toISOString(),
            finishedAt: new Date().toISOString(),
            totalFetched: 0,
            totalMatched: 0,
            totalNew: 0,
            dispatchedCount: 0,
            bySource: [],
          },
          matchedJobs: [],
          newJobs: [],
          dispatchedCount: 0,
        }),
      } as unknown as JobScannerService,
    );
    wa.setDispatcher(dispatcher);
    await waInternal.handleIncomingMessage(
      {
        key: { id: 'cmd-3', remoteJid: '557100000001@s.whatsapp.net', fromMe: true },
        messageTimestamp: Math.floor(Date.now() / 1000),
        message: { conversation: '/enviar gupy' },
      },
      'notify',
    );
    assert.ok(sentMessages.some((m) => m.text.includes('Buscando vagas de "gupy"')));

    // Stale 'append' command from history sync (> 90s) must be ignored
    const countBeforeStale = sentMessages.length;
    await waInternal.handleIncomingMessage(
      {
        key: { id: 'cmd-old', remoteJid: '557100000001@s.whatsapp.net', fromMe: true },
        messageTimestamp: Math.floor(Date.now() / 1000) - 3600,
        message: { conversation: '!help' },
      },
      'append',
    );
    assert.equal(sentMessages.length, countBeforeStale);

    // Unauthorized sender must be ignored
    await waInternal.handleIncomingMessage(
      {
        key: { id: 'cmd-unauth', remoteJid: '5571900000000@s.whatsapp.net', fromMe: false },
        messageTimestamp: Math.floor(Date.now() / 1000),
        message: { conversation: '!help' },
      },
      'notify',
    );
    assert.equal(sentMessages.length, countBeforeStale);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('!mandar sends only requested courses to WhatsApp and !parar stops/aborts sending immediately', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bot-estagios-mandar-parar-'));
  try {
    const store = new ConfigStore(path.join(tmpDir, 'db.json'));
    await store.init();

    // Verify multi-course parsing + curso somente command
    const multi = parseCourseListInput('engenharia mecanica, farmacia');
    assert.deepEqual(multi.enabledPresetIds, ['eng_mecanica', 'farmacia']);
    const spaced = parseCourseListInput('ads contabeis');
    assert.deepEqual(spaced.enabledPresetIds, ['ads', 'ciencias_contabeis']);

    const parsedQuery = parseFilteredSendQuery('ads, direito gupy whatsapp');
    assert.deepEqual(parsedQuery.sourceFilter, ['gupy']);
    assert.equal(parsedQuery.channel, 'whatsapp');
    assert.deepEqual(parsedQuery.courses.enabledPresetIds, ['ads', 'direito']);

    const superQuery = parseFilteredSendQuery('ads superestagios');
    assert.deepEqual(superQuery.sourceFilter, ['superestagios']);

    const tgSent: Array<{ chatId: string; text: string }> = [];
    const waSent: Array<{ jid: string; text: string }> = [];

    const wa = new WhatsAppService(store, undefined, path.join(tmpDir, 'wa-auth'));
    const waInternal = wa as unknown as {
      sock: {
        user?: { id?: string };
        sendMessage: (jid: string, payload: { text: string }) => Promise<{ key: { id: string } }>;
      };
      status: string;
      handleIncomingMessage: (msg: unknown, type: 'notify' | 'append') => Promise<void>;
    };
    waInternal.status = 'connected';
    waInternal.sock = {
      user: { id: '557100000001:1@s.whatsapp.net' },
      sendMessage: async (jid: string, payload: { text: string }) => {
        waSent.push({ jid, text: payload.text });
        return { key: { id: `wa-out-${waSent.length}` } };
      },
    };

    const dispatcher = new JobDispatcher(
      store,
      {
        sendJob: async (chatId, job) => {
          tgSent.push({ chatId, text: job.telegramHtml });
        },
      } as unknown as TelegramService,
      wa,
    );

    const scanner = new JobScannerService(store, dispatcher, undefined, {
      gupy: async () => [
        {
          source: 'gupy',
          sourceLabel: 'Gupy',
          externalId: 'j-ads',
          title: 'Estágio em Análise e Desenvolvimento de Sistemas (ADS)',
          company: 'Tech BA',
          city: 'Salvador',
          state: 'BA',
          locationLabel: 'Salvador - BA',
          modality: 'presencial',
          description: 'Vaga para estudante de ADS e Ciência da Computação em Salvador.',
          url: 'https://empresa.gupy.io/jobs/1',
        },
        {
          source: 'gupy',
          sourceLabel: 'Gupy',
          externalId: 'j-dir',
          title: 'Estágio em Direito Trabalhista',
          company: 'Escritório Salvador',
          city: 'Salvador',
          state: 'BA',
          locationLabel: 'Salvador - BA',
          modality: 'presencial',
          description: 'Atuação jurídica para graduação em Direito.',
          url: 'https://empresa.gupy.io/jobs/2',
        },
        {
          source: 'gupy',
          sourceLabel: 'Gupy',
          externalId: 'j-adm',
          title: 'Estágio em Administração Financeira',
          company: 'Banco BA',
          city: 'Salvador',
          state: 'BA',
          locationLabel: 'Salvador - BA',
          modality: 'presencial',
          description: 'Curso de Administração.',
          url: 'https://empresa.gupy.io/jobs/3',
        },
      ],
      ciee: async () => [],
      nube: async () => [],
      linkedin: async () => ({ jobs: [] }),
      superestagios: async () => [],
      iel: async () => [],
      empregare: async () => [],
      email: async () => [],
    });

    await store.upsertTelegramTarget({
      id: '-100111',
      chatId: '-100111',
      name: 'Canal Telegram',
      type: 'channel',
      enabled: true,
    });
    wa.setScanner(scanner);
    wa.setDispatcher(dispatcher);

    // 1) No WhatsApp group enabled yet -> !mandar ads, direito replies directly in DM,
    //    includes 'direito' even if not globally enabled, ignores 'administracao', and skips Telegram!
    await waInternal.handleIncomingMessage(
      {
        key: { id: 'cmd-mandar-1', remoteJid: '557196082325@s.whatsapp.net', fromMe: true },
        messageTimestamp: Math.floor(Date.now() / 1000),
        message: { conversation: '!mandar ads, direito gupy' },
      },
      'notify',
    );
    assert.equal(tgSent.length, 0);
    assert.ok(waSent.some((m) => m.jid === '557196082325@s.whatsapp.net' && m.text.includes('Direito Trabalhista')));
    assert.ok(waSent.some((m) => m.jid === '557196082325@s.whatsapp.net' && m.text.includes('Análise e Desenvolvimento')));
    assert.equal(
      waSent.some((m) => m.text.includes('Administração Financeira')),
      false,
    );

    // 2) With an active WhatsApp target group, !mandar sends only to enabled WhatsApp group (not Telegram)
    await store.syncWhatsAppGroups([
      { jid: '1203630001@g.us', name: 'Grupo Estágios SSA', participantsCount: 25 },
    ]);
    await store.setWhatsAppTargetEnabled('1203630001@g.us', true);
    await runFilteredBatchSend('forcar ads', scanner, dispatcher, {
      store,
      defaultChannel: 'whatsapp',
      whatsappReplyJid: '557196082325@s.whatsapp.net',
    });
    assert.equal(tgSent.length, 0);
    assert.equal(
      waSent.filter((m) => m.jid === '1203630001@g.us' && m.text.includes('Análise e Desenvolvimento')).length,
      1,
    );

    // 3) !curso somente updates saved config filters strictly to requested courses
    const onlyRes = await executeFilterCommand('!curso somente ads, direito', store);
    assert.equal(onlyRes.changed, true);
    assert.deepEqual(store.getConfig().search.enabledCourseIds, ['ads', 'direito']);

    // 4) !parar blocks dispatch, monitor, and scanner automatic sends; !retomar restores
    await waInternal.handleIncomingMessage(
      {
        key: { id: 'cmd-parar', remoteJid: '557196082325@s.whatsapp.net', fromMe: true },
        messageTimestamp: Math.floor(Date.now() / 1000),
        message: { conversation: '!parar' },
      },
      'notify',
    );
    assert.equal(dispatcher.isSendingPaused(), true);

    await assert.rejects(
      () => runFilteredBatchSend('forcar ads', scanner, dispatcher, { store }),
      SendingPausedError,
    );

    const monitor = new MonitorService(store, dispatcher);
    await monitor.enqueue({
      platform: 'telegram',
      sourceId: 'src',
      sourceName: 'Canal',
      messageKey: 'm-1',
      rawText: 'Estágio em ADS em Salvador',
    });
    assert.equal(monitor.getStats().reposted, 0);

    const waCountPaused = waSent.length;
    await scanner.runScan({ ignoreActiveHours: true });
    assert.equal(waSent.length, waCountPaused);

    // Pause mid-wait must abort immediately (< 150ms even on 60s wait)
    const epoch = dispatcher.getDispatchEpoch();
    const t0 = Date.now();
    const waitPromise = dispatcher.waitUnlessAborted(60_000, 60_000, epoch);
    await dispatcher.pauseSending();
    const keptGoing = await waitPromise;
    assert.equal(keptGoing, false);
    assert.ok(Date.now() - t0 < 1000);

    // /api/dispatch/resume & /api/dispatch/pause HTTP routes
    const dashboard = new WebDashboardServer({
      store,
      telegram: { getStatus: () => ({ running: false }) } as unknown as TelegramService,
      telegramUserbot: {
        getStatus: () => ({ state: 'disconnected' as const }),
      } as unknown as TelegramUserbotService,
      whatsapp: wa,
      dispatcher,
      monitor,
      scanner,
    });
    const app = (dashboard as unknown as { app: import('express').Express }).app;

    const resumeApi = await invokeExpress(app, 'POST', '/api/dispatch/resume');
    assert.equal(resumeApi.status, 200);
    assert.equal(dispatcher.isSendingPaused(), false);

    const pauseApi = await invokeExpress(app, 'POST', '/api/dispatch/pause');
    assert.equal(pauseApi.status, 200);
    assert.equal(dispatcher.isSendingPaused(), true);

    await waInternal.handleIncomingMessage(
      {
        key: { id: 'cmd-retomar', remoteJid: '557196082325@s.whatsapp.net', fromMe: true },
        messageTimestamp: Math.floor(Date.now() / 1000),
        message: { conversation: '!retomar' },
      },
      'notify',
    );
    assert.equal(dispatcher.isSendingPaused(), false);
    assert.equal(store.getConfig().search.schedulerEnabled, true);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('cursos del supports multiple comma-separated courses and remote panel tunnel auth protects /api/state', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bot-estagios-cursos-del-panel-'));
  try {
    const store = new ConfigStore(path.join(tmpDir, 'db.json'));
    await store.init();

    // Multi-course del & add via executeFilterCommand ("cursos del a, b" and "curso del a, b")
    const delMulti = await executeFilterCommand('!cursos del ads, farmacia', store);
    assert.equal(delMulti.changed, true);
    assert.equal(store.getConfig().search.enabledCourseIds.includes('ads'), false);
    assert.equal(store.getConfig().search.enabledCourseIds.includes('farmacia'), false);
    assert.match(delMulti.reply, /Cursos desativados \(2\)/);

    const addMulti = await executeFilterCommand('!cursos add ads, direito', store);
    assert.equal(addMulti.changed, true);
    assert.equal(store.getConfig().search.enabledCourseIds.includes('ads'), true);
    assert.equal(store.getConfig().search.enabledCourseIds.includes('direito'), true);

    const wa = new WhatsAppService(store, undefined, path.join(tmpDir, 'wa-auth'));
    const waSent: string[] = [];
    const waInternal = wa as unknown as {
      sock: {
        user?: { id?: string };
        sendMessage: (jid: string, payload: { text: string }) => Promise<{ key: { id: string } }>;
      };
      status: string;
      handleIncomingMessage: (msg: unknown, type: 'notify' | 'append') => Promise<void>;
    };
    waInternal.status = 'connected';
    waInternal.sock = {
      user: { id: '557100000001:1@s.whatsapp.net' },
      sendMessage: async (_jid: string, payload: { text: string }) => {
        waSent.push(payload.text);
        return { key: { id: `out-${waSent.length}` } };
      },
    };

    await waInternal.handleIncomingMessage(
      {
        key: { id: 'cmd-cursos-del', remoteJid: '557196082325@s.whatsapp.net', fromMe: true },
        messageTimestamp: Math.floor(Date.now() / 1000),
        message: { conversation: '!cursos del administracao, direito, ciencias contabeis' },
      },
      'notify',
    );
    assert.equal(store.getConfig().search.enabledCourseIds.includes('administracao'), false);
    assert.equal(store.getConfig().search.enabledCourseIds.includes('direito'), false);
    assert.equal(store.getConfig().search.enabledCourseIds.includes('ciencias_contabeis'), false);
    assert.ok(waSent.some((t) => t.includes('Cursos desativados (3)')));

    // Cloudflare trycloudflare URL extraction & wait-for-registration tracker
    assert.equal(
      extractTryCloudflareUrl(
        'INF +-----------------------------------+\nINF |  https://salvador-estagios-ok.trycloudflare.com  |',
      ),
      'https://salvador-estagios-ok.trycloudflare.com',
    );
    assert.deepEqual(buildCloudflaredArgs(3010), [
      'tunnel',
      '--no-autoupdate',
      '--protocol',
      'http2',
      '--url',
      'http://127.0.0.1:3010',
    ]);
    const startupState = createCloudflaredStartupState();
    const bannerStep = consumeCloudflaredLogChunk(
      startupState,
      'INF |  https://salvador-estagios-ok.trycloudflare.com  |',
      false,
    );
    assert.equal(bannerStep.ready, false);
    const registeredStep = consumeCloudflaredLogChunk(
      startupState,
      'INF Registered tunnel connection connIndex=0 protocol=http2',
      false,
    );
    assert.equal(registeredStep.ready, true);
    assert.equal(registeredStep.url, 'https://salvador-estagios-ok.trycloudflare.com');

    // Remote panel tunnel + dynamic password protection + sanitized state
    const tunnel = new TunnelService(
      store,
      3010,
      undefined,
      '',
      'https://estagios-online.example.com',
    );
    const panelStartMsg = await handleRemotePanelCommand('', store, tunnel);
    assert.match(panelStartMsg, /https:\/\/estagios-online\.example\.com/);
    assert.match(panelStartMsg, /Senha gerada para esta sessão/);

    const setPwMsg = await handleRemotePanelCommand('senha MinhaSenha#2026', store, tunnel);
    assert.match(setPwMsg, /Senha do Painel Web salva/);
    assert.equal(tunnel.getAutoPassword(), undefined);

    const dispatcher = new JobDispatcher(
      store,
      { sendJob: async () => {} } as unknown as TelegramService,
      wa,
    );
    const dashboard = new WebDashboardServer({
      store,
      telegram: { getStatus: () => ({ running: false }) } as unknown as TelegramService,
      telegramUserbot: {
        getStatus: () => ({ state: 'disconnected' as const }),
      } as unknown as TelegramUserbotService,
      whatsapp: wa,
      dispatcher,
      monitor: new MonitorService(store, dispatcher),
      scanner: {
        getStatus: () => ({ isScanning: false, schedulerEnabled: false, intervalMinutes: 60 }),
        reschedule: () => {},
      } as unknown as JobScannerService,
      tunnel,
    });
    const app = (dashboard as unknown as { app: import('express').Express }).app;

    const unauth = await invokeExpress(app, 'GET', '/api/state');
    assert.equal(unauth.status, 401);

    const loginRes = await invokeExpress(app, 'POST', '/api/auth/login', {
      password: 'MinhaSenha#2026',
    });
    assert.equal(loginRes.status, 200);
    assert.ok(loginRes.setCookie);
    const cookie = loginRes.setCookie.split(';')[0];

    const stateRes = await invokeExpress(app, 'GET', '/api/state', undefined, { cookie });
    assert.equal(stateRes.status, 200);
    const stateJson = stateRes.json as {
      config: { web?: Record<string, unknown> };
      tunnel?: { publicUrl?: string };
    };
    assert.equal(stateJson.config.web?.hasPanelPassword, true);
    assert.equal(stateJson.config.web?.panelPassword, undefined);
    assert.equal(stateJson.config.web?.cloudflaredToken, undefined);
    assert.equal(stateJson.tunnel?.publicUrl, 'https://estagios-online.example.com');

    // IMAP remote config: validate required fields, mask password in responses, preserve password when blank, tolerate malformed cookies
    const badImap = await invokeExpress(
      app,
      'POST',
      '/api/config/search',
      {
        sources: {
          email: { enabled: true, host: '', port: 993, user: '', password: '' },
        },
      },
      { cookie },
    );
    assert.equal(badImap.status, 400);

    const saveImap = await invokeExpress(
      app,
      'POST',
      '/api/config/search',
      {
        sources: {
          email: {
            enabled: true,
            host: 'imap.gmail.com',
            port: 993,
            secure: true,
            user: 'estagios@gmail.com',
            password: 'abcd efgh ijkl mnop',
          },
        },
      },
      { cookie },
    );
    assert.equal(saveImap.status, 200);
    const saveImapJson = saveImap.json as {
      config: { search: { sources: { email: { password: string; hasPassword: boolean } } } };
    };
    assert.equal(saveImapJson.config.search.sources.email.password, '');
    assert.equal(saveImapJson.config.search.sources.email.hasPassword, true);
    assert.equal(store.getConfig().search.sources.email.password, 'abcd efgh ijkl mnop');

    // Saving again without sending password must preserve the existing password
    const saveWithoutPass = await invokeExpress(
      app,
      'POST',
      '/api/config/search',
      {
        sources: {
          email: {
            enabled: true,
            host: 'imap.gmail.com',
            port: 993,
            user: 'estagios@gmail.com',
          },
        },
      },
      { cookie },
    );
    assert.equal(saveWithoutPass.status, 200);
    assert.equal(store.getConfig().search.sources.email.password, 'abcd efgh ijkl mnop');

    // Malformed percent-encoding in cookies must not throw 500
    const badCookieRes = await invokeExpress(app, 'GET', '/api/auth/status', undefined, {
      cookie: 'broken=%E0%A4%A',
    });
    assert.equal(badCookieRes.status, 200);

    // /api/email/test rejects missing fields cleanly without crashing
    const testMissing = await invokeExpress(
      app,
      'POST',
      '/api/email/test',
      { host: '', user: '', password: '' },
      { cookie },
    );
    assert.equal(testMissing.status, 400);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
