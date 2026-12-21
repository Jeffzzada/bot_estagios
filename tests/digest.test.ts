import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import type { TelegramUserbotService } from '../src/channels/telegram-userbot.js';
import type { TelegramService } from '../src/channels/telegram.js';
import type { WhatsAppService } from '../src/channels/whatsapp.js';
import { ConfigStore } from '../src/config/store.js';
import {
  DigestService,
  getSalvadorCalendarInfo,
  normalizeDigestLocation,
} from '../src/services/digest.js';
import { JobDispatcher } from '../src/services/dispatcher.js';
import { MonitorService } from '../src/services/monitor.js';
import type { JobScannerService } from '../src/services/scanner.js';
import { WebDashboardServer } from '../src/web/server.js';

async function invokeExpress(
  app: import('express').Express,
  method: string,
  url: string,
  body?: unknown,
): Promise<{ status: number; json: unknown }> {
  return new Promise((resolve, reject) => {
    const socket = new PassThrough() as unknown as import('node:net').Socket;
    const req = new http.IncomingMessage(socket);
    req.method = method;
    req.url = url;
    req.headers = {};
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
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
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
        // Keep raw
      }
      resolve({ status: res.statusCode, json: parsed });
      return (origEnd as (...args: unknown[]) => typeof res)(chunk, ...rest);
    }) as typeof res.end;

    app(req, res, (err?: unknown) => {
      if (err) reject(err);
    });
  });
}

test('normalizeDigestLocation unifies city variants across all sources', () => {
  const variants = [
    'Salvador - BA',
    'Salvador - Bahia',
    'Salvador, BA',
    'Salvador | BA',
    'Salvador/BA',
    'Salvador/BA (Pituba)',
    'SALVADOR - BA',
  ];
  for (const label of variants) {
    assert.equal(normalizeDigestLocation({ modality: 'presencial', locationLabel: label }), 'Salvador - BA');
  }
  assert.equal(normalizeDigestLocation({ modality: 'presencial', locationLabel: 'SIMÕES FILHO/BA' }), 'Simões Filho - BA');
  assert.equal(normalizeDigestLocation({ modality: 'presencial', locationLabel: 'Camaçari - Bahia' }), 'Camaçari - BA');
  assert.equal(normalizeDigestLocation({ modality: 'presencial', locationLabel: 'Lauro de Freitas - BA' }), 'Lauro de Freitas - BA');
  assert.equal(normalizeDigestLocation({ modality: 'remoto', locationLabel: 'Remoto (São Paulo - SP)' }), 'Remoto');
});

test('DigestService builds accurate daily & weekly reports and avoids duplicate scheduled sends', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bot-estagios-digest-'));
  const dbPath = path.join(tmpDir, 'db.json');

  const tgSent: string[] = [];
  const waSent: string[] = [];

  try {
    const store = new ConfigStore(dbPath);
    await store.init();
    await store.upsertTelegramTarget({
      id: '-1001',
      chatId: '-1001',
      name: 'Canal SSA',
      type: 'channel',
      enabled: true,
    });
    await store.syncWhatsAppGroups([{ jid: 'wa1@g.us', name: 'Grupo SSA', participantsCount: 5 }]);
    await store.setWhatsAppTargetEnabled('wa1@g.us', true);

    // Sun 2026-12-13T23:00:00Z = Sun 20:00 in America/Bahia
    const now = new Date('2026-12-13T23:00:00Z');
    const twoHoursAgo = new Date(now.getTime() - 2 * 3600_000).toISOString();
    const threeDaysAgo = new Date(now.getTime() - 3 * 24 * 3600_000).toISOString();
    const tenDaysAgo = new Date(now.getTime() - 10 * 24 * 3600_000).toISOString();

    await store.addHistoryItem({
      id: 'h1',
      jobKey: 'gupy:1',
      createdAt: twoHoursAgo,
      source: 'gupy',
      sourceLabel: 'Gupy',
      title: 'Estágio em ADS',
      company: 'Tech SSA',
      locationLabel: 'Salvador - BA',
      modality: 'presencial',
      stipend: 'R$ 1.500,00',
      matchedCourses: ['Análise e Desenvolvimento de Sistemas (ADS)'],
      url: 'https://tech.gupy.io/job/1',
      whatsappText: 'msg1',
      telegramHtml: 'msg1',
      deliveries: [{ channel: 'telegram', targetId: '-1001', targetName: 'Canal SSA', ok: true }],
    });

    await store.addHistoryItem({
      id: 'h2',
      jobKey: 'ciee:2',
      createdAt: threeDaysAgo,
      source: 'ciee',
      sourceLabel: 'CIEE',
      title: 'Estágio em Farmácia',
      company: 'Farma BA',
      locationLabel: 'Camaçari/BA (Centro)',
      modality: 'presencial',
      matchedCourses: ['Farmácia'],
      url: 'https://portal.ciee.org.br/quero-uma-vaga/?codigoVaga=2',
      whatsappText: 'msg2',
      telegramHtml: 'msg2',
      deliveries: [
        { channel: 'telegram', targetId: '-1001', targetName: 'Canal SSA', ok: true },
        { channel: 'whatsapp', targetId: 'wa1@g.us', targetName: 'Grupo SSA', ok: true },
      ],
    });

    // Older than 7 days -> should not appear in daily or weekly
    await store.addHistoryItem({
      id: 'h3',
      jobKey: 'nube:3',
      createdAt: tenDaysAgo,
      source: 'nube',
      sourceLabel: 'Nube',
      title: 'Estágio Antigo',
      company: 'Old Co',
      locationLabel: 'Salvador | BA',
      modality: 'presencial',
      matchedCourses: ['Administração'],
      url: 'https://www.nube.com.br/detalhes-vaga/3/antigo',
      whatsappText: 'msg3',
      telegramHtml: 'msg3',
      deliveries: [{ channel: 'telegram', targetId: '-1001', targetName: 'Canal SSA', ok: true }],
    });

    const digest = new DigestService(
      store,
      {
        sendJob: async (_chatId, job) => {
          tgSent.push(job.telegramHtml);
        },
      } as unknown as TelegramService,
      {
        isConnected: () => true,
        sendJob: async (_jid, job) => {
          waSent.push(job.whatsappText);
        },
      } as unknown as WhatsAppService,
    );

    const daily = digest.buildDigestReport('daily', now);
    assert.equal(daily.totalPosted, 1);
    assert.equal(daily.byCourse[0].label, 'Análise e Desenvolvimento de Sistemas (ADS)');
    assert.match(daily.whatsappText, /Estágio em ADS/);

    const weekly = digest.buildDigestReport('weekly', now);
    assert.equal(weekly.totalPosted, 2);
    assert.equal(weekly.telegramSentCount, 2);
    assert.equal(weekly.whatsappSentCount, 1);
    assert.equal(weekly.bySource.length, 2);

    const cal = getSalvadorCalendarInfo(now);
    assert.equal(cal.weekday, 0);
    assert.equal(cal.hour, 20);

    // First scheduled check on Sunday 20h Salvador runs BOTH daily and weekly
    const first = await digest.checkAndRunDueDigests(now);
    assert.equal(first.ranDaily, true);
    assert.equal(first.ranWeekly, true);
    assert.equal(tgSent.length, 2);
    assert.equal(waSent.length, 2);

    // Second check 5 minutes later must NOT re-send
    const second = await digest.checkAndRunDueDigests(new Date(now.getTime() + 5 * 60_000));
    assert.equal(second.ranDaily, false);
    assert.equal(second.ranWeekly, false);
    assert.equal(tgSent.length, 2);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('WebDashboardServer exposes /api/config/digest, /api/digest/preview, and /api/digest/send', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bot-estagios-digweb-'));
  const dbPath = path.join(tmpDir, 'db.json');

  try {
    const store = new ConfigStore(dbPath);
    await store.init();
    await store.upsertTelegramTarget({
      id: '-1005',
      chatId: '-1005',
      name: 'Canal Digest',
      type: 'channel',
      enabled: true,
    });

    const sent: string[] = [];
    const fakeTg = {
      getStatus: () => ({ running: true, username: 'test_bot' }),
      sendJob: async (_chatId: string, job: { telegramHtml: string }) => {
        sent.push(job.telegramHtml);
      },
    } as unknown as TelegramService;

    const fakeWa = {
      getState: () => ({ status: 'disconnected' as const }),
      isConnected: () => false,
      sendJob: async () => {},
    } as unknown as WhatsAppService;

    const dispatcher = new JobDispatcher(store, fakeTg, fakeWa);
    const digest = new DigestService(store, fakeTg, fakeWa);
    const dashboard = new WebDashboardServer({
      store,
      telegram: fakeTg,
      telegramUserbot: { getStatus: () => ({ state: 'disconnected' as const }) } as unknown as TelegramUserbotService,
      whatsapp: fakeWa,
      dispatcher,
      monitor: new MonitorService(store, dispatcher),
      scanner: { getStatus: () => ({ isScanning: false, schedulerEnabled: false, intervalMinutes: 60 }) } as unknown as JobScannerService,
      digest,
    });

    const app = (dashboard as unknown as { app: import('express').Express }).app;

    const cfgRes = await invokeExpress(app, 'POST', '/api/config/digest', {
      dailyHour: 21,
      weeklyDay: 5,
      weeklyHour: 18,
      sendEvenIfZero: true,
    });
    assert.equal(cfgRes.status, 200);
    assert.equal(store.getConfig().digest.dailyHour, 21);
    assert.equal(store.getConfig().digest.weeklyDay, 5);

    const prevRes = await invokeExpress(app, 'GET', '/api/digest/preview?period=weekly');
    assert.equal(prevRes.status, 200);
    const prevJson = prevRes.json as { ok: boolean; report: { period: string } };
    assert.equal(prevJson.ok, true);
    assert.equal(prevJson.report.period, 'weekly');

    const sendRes = await invokeExpress(app, 'POST', '/api/digest/send', { period: 'daily' });
    assert.equal(sendRes.status, 200);
    assert.equal(sent.length, 1);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
