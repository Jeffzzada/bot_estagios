import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ConfigStore } from '../src/config/store.js';
import { DigestService } from '../src/services/digest.js';
import { parseManualJobMessage, recordManualJobIfDetected } from '../src/services/manual-job.js';

test('manual job parser detects dedicated corporate links (Vivo) and ignores casual chat and bot messages', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bot-estagios-manual-'));
  try {
    const store = new ConfigStore(path.join(tmpDir, 'db.json'));
    await store.init();

    const vivoMsg =
      'Pessoal, abriu vaga de estágio na Vivo em Salvador!\n' +
      'Cursos: Administração e Engenharia de Controle e Automação\n' +
      'Bolsa R$ 1.800,00\n' +
      'https://carreiras.vivo.com.br/estagio-salvador-2026';

    const parsed = parseManualJobMessage(vivoMsg, store);
    assert.ok(parsed);
    assert.equal(parsed.company, 'Vivo');
    assert.equal(parsed.locationLabel, 'Salvador - BA');
    assert.equal(parsed.stipend, 'R$ 1.800,00');
    assert.ok(parsed.matchedCourses.includes('Administração'));
    assert.ok(parsed.matchedCourses.includes('Engenharia de Controle e Automação'));
    assert.equal(parsed.url, 'https://carreiras.vivo.com.br/estagio-salvador-2026');

    // Casual conversation and links without job context must be ignored
    assert.equal(parseManualJobMessage('Bom dia pessoal, tudo bem?', store), null);
    assert.equal(parseManualJobMessage('Olha esse vídeo https://youtube.com/watch?v=abc', store), null);
    assert.equal(parseManualJobMessage('!help', store), null);
    assert.equal(
      parseManualJobMessage('📊 *Resumo Semanal*\nhttps://empresa.gupy.io/job/1', store),
      null,
    );

    // Record once, deduplicate second repost of same link within 12h
    const saved = await recordManualJobIfDetected({
      store,
      channel: 'whatsapp',
      targetId: 'grupo@g.us',
      targetName: 'Grupo Estágios SSA',
      rawText: vivoMsg,
    });
    assert.ok(saved);
    assert.equal(saved.source, 'manual');
    assert.equal(saved.sourceLabel, 'Manual (WhatsApp)');

    const dup = await recordManualJobIfDetected({
      store,
      channel: 'telegram',
      targetId: '-100999',
      targetName: 'Canal Estágios SSA',
      rawText: vivoMsg,
    });
    assert.equal(dup, null);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('DigestService includes manual jobs in weekly and monthly summaries and schedules monthly once per month', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bot-estagios-monthly-'));
  const waSent: string[] = [];
  try {
    const store = new ConfigStore(path.join(tmpDir, 'db.json'));
    await store.init();
    await store.syncWhatsAppGroups([{ jid: 'g1@g.us', name: 'Grupo SSA', participantsCount: 10 }]);
    await store.setWhatsAppTargetEnabled('g1@g.us', true);

    const now = new Date('2026-12-01T23:00:00Z'); // Dec 1, 20:00 America/Bahia
    const twoDaysAgo = new Date(now.getTime() - 2 * 24 * 3600_000).toISOString();
    const fifteenDaysAgo = new Date(now.getTime() - 15 * 24 * 3600_000).toISOString();
    const fortyDaysAgo = new Date(now.getTime() - 40 * 24 * 3600_000).toISOString();

    await store.addHistoryItem({
      id: 'm1',
      jobKey: 'manual:vivo',
      createdAt: twoDaysAgo,
      source: 'manual',
      sourceLabel: 'Manual (WhatsApp)',
      title: 'Estágio na Vivo Salvador',
      company: 'Vivo',
      locationLabel: 'Salvador - BA',
      modality: 'presencial',
      matchedCourses: ['Administração'],
      url: 'https://carreiras.vivo.com.br/123',
      whatsappText: 'vivo',
      telegramHtml: 'vivo',
      deliveries: [{ channel: 'whatsapp', targetId: 'g1@g.us', targetName: 'Grupo SSA', ok: true }],
    });

    await store.addHistoryItem({
      id: 'a1',
      jobKey: 'gupy:1',
      createdAt: fifteenDaysAgo,
      source: 'gupy',
      sourceLabel: 'Gupy',
      title: 'Estágio em ADS',
      company: 'Tech BA',
      locationLabel: 'Remoto',
      modality: 'remoto',
      matchedCourses: ['Análise e Desenvolvimento de Sistemas (ADS)'],
      url: 'https://tech.gupy.io/job/1',
      whatsappText: 'ads',
      telegramHtml: 'ads',
      deliveries: [{ channel: 'whatsapp', targetId: 'g1@g.us', targetName: 'Grupo SSA', ok: true }],
    });

    await store.addHistoryItem({
      id: 'old1',
      jobKey: 'ciee:old',
      createdAt: fortyDaysAgo,
      source: 'ciee',
      sourceLabel: 'CIEE',
      title: 'Vaga antiga',
      company: 'Old',
      locationLabel: 'Salvador - BA',
      modality: 'presencial',
      matchedCourses: ['Farmácia'],
      url: 'https://portal.ciee.org.br/quero-uma-vaga/?codigoVaga=1',
      whatsappText: 'old',
      telegramHtml: 'old',
      deliveries: [{ channel: 'whatsapp', targetId: 'g1@g.us', targetName: 'Grupo SSA', ok: true }],
    });

    const digest = new DigestService(
      store,
      { sendJob: async () => {} },
      {
        isConnected: () => true,
        sendJob: async (_jid, msg) => {
          waSent.push(msg.whatsappText);
        },
      },
    );

    const weekly = digest.buildDigestReport('weekly', now);
    assert.equal(weekly.totalPosted, 1);
    assert.equal(weekly.manualPostedCount, 1);
    assert.match(weekly.whatsappText, /Manual \(WhatsApp\): 1/);
    assert.match(weekly.whatsappText, /1 manuais/);

    const monthly = digest.buildDigestReport('monthly', now);
    assert.equal(monthly.totalPosted, 2);
    assert.equal(monthly.manualPostedCount, 1);
    assert.match(monthly.whatsappText, /Resumo Mensal/);
    assert.match(monthly.whatsappText, /1 automáticas • 1 manuais/);

    const first = await digest.checkAndRunDueDigests(now);
    assert.equal(first.ranMonthly, true);
    const second = await digest.checkAndRunDueDigests(now);
    assert.equal(second.ranMonthly, false);
    assert.ok(waSent.some((m) => m.includes('Resumo Mensal')));
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
