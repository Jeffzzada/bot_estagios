import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ConfigStore } from '../src/config/store.js';
import { DigestService } from '../src/services/digest.js';
import {
  extractJobTextFromImage,
  ImageOcrUnavailableError,
} from '../src/services/image-ocr.js';
import {
  buildManualMatchedJobFromInput,
  extractApplicationContactsFromText,
  formatApplicationContacts,
  importManualJobsFromTranscript,
  parseAddJobCommandInput,
  parseManualJobMessage,
  recordManualJobIfDetected,
  splitWhatsAppExportOrRawText,
} from '../src/services/manual-job.js';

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

    // Custom manual keywords and explicit hashtags
    const currentDispatch = store.getConfig().dispatch;
    await store.updateConfig({
      dispatch: {
        ...currentDispatch,
        manualKeywords: [...(currentDispatch.manualKeywords ?? []), 'processo vivo'],
      },
    });
    const byCustomKw = parseManualJobMessage(
      'Inscrições abertas para o processo vivo em Salvador: https://empresa.example.com/iniciar',
      store,
    );
    assert.ok(byCustomKw);
    assert.equal(byCustomKw.url, 'https://empresa.example.com/iniciar');

    const byPlural = parseManualJobMessage(
      'Programa de Estágios 2027 aberto: https://empresa.example.com/prog',
      store,
    );
    assert.ok(byPlural);

    // Without a link, explicit hashtag (#estagio / #vaga / #manual) forces recording
    const tagOnly = parseManualJobMessage(
      'Estágio em Farmácia Salvador (mandar currículo no RH) #estagio',
      store,
    );
    assert.ok(tagOnly);
    assert.equal(tagOnly.url, '');
    assert.ok(tagOnly.matchedCourses.includes('Farmácia'));

    // Without link and without hashtag, casual mention is ignored
    assert.equal(
      parseManualJobMessage('Alguém se inscreveu no programa de estágios da Vivo?', store),
      null,
    );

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

test('importManualJobsFromTranscript parses WhatsApp export dates, preserves multi-line jobs, and deduplicates', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bot-estagios-import-'));
  try {
    const store = new ConfigStore(path.join(tmpDir, 'db.json'));
    await store.init();

    const exportTxt = [
      '19/12/2026 10:15 - Jefferson: Bom dia pessoal!',
      '19/12/2026 14:22 - Jefferson: Estágio em TI - LinkedIn Salvador',
      'Cursos: Análise e Desenvolvimento de Sistemas',
      'https://www.linkedin.com/jobs/view/9876543210/',
      '[20/12/2026, 09:05:10] Jefferson: Oportunidade Estágio Vivo https://carreiras.vivo.com.br/estagio-ssa-2026',
      '20/12/2026 09:10 - Jefferson: Oportunidade Estágio Vivo https://carreiras.vivo.com.br/estagio-ssa-2026',
      '20/12/2026 12:00 - Jefferson: !help',
    ].join('\n');

    const msgs = splitWhatsAppExportOrRawText(exportTxt);
    assert.equal(msgs.length, 5);
    assert.equal(msgs[1].createdAtIso, '2026-12-19T17:22:00.000Z'); // 14:22 -03:00

    const res = await importManualJobsFromTranscript({
      store,
      rawText: exportTxt,
      channel: 'whatsapp',
      targetName: 'Grupo Estágios',
      maxAgeDays: 365,
    });
    assert.equal(res.totalMessages, 5);
    assert.equal(res.detected, 3);
    assert.equal(res.imported, 2);
    assert.equal(res.duplicates, 1);

    const history = store.getHistory(10);
    assert.equal(history.length, 2);
    const li = history.find((h) => h.url.includes('linkedin.com/jobs/view/9876543210'));
    assert.ok(li);
    assert.equal(li.createdAt, '2026-12-19T17:22:00.000Z');
    assert.ok(li.matchedCourses.includes('Análise e Desenvolvimento de Sistemas (ADS)'));
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('parseAddJobCommandInput and buildManualMatchedJobFromInput scrape Empregare link and format normal template', async () => {
  const parsedCmd = parseAddJobCommandInput(
    'wa forcar https://www.empregare.com/pt-br/vaga-estagio-ads_190001\nhttps://www.empregare.com/pt-br/vaga-estagio-adm_190002',
  );
  assert.equal(parsedCmd.channel, 'whatsapp');
  assert.equal(parsedCmd.force, true);
  assert.equal(parsedCmd.previewOnly, false);
  assert.deepEqual(parsedCmd.urls, [
    'https://www.empregare.com/pt-br/vaga-estagio-ads_190001',
    'https://www.empregare.com/pt-br/vaga-estagio-adm_190002',
  ]);

  const parsedPreview = parseAddJobCommandInput('previa https://www.empregare.com/v190001');
  assert.equal(parsedPreview.previewOnly, true);
  assert.equal(parsedPreview.channel, 'all');
  assert.deepEqual(parsedPreview.urls, ['https://www.empregare.com/v190001']);

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bot-estagios-addvaga-'));
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(
      `<html>
        <head>
          <link rel="canonical" href="https://www.empregare.com/pt-br/vaga-estagio-ads_190001" />
          <meta property="og:description" content="Vaga Estágio ADS. R$ 1.300,00. Modalidade de trabalho Híbrido em Tech SSA" />
          <script type="application/ld+json">${JSON.stringify({
            '@context': 'http://schema.org',
            '@type': 'JobPosting',
            identifier: { value: '190001' },
            title: 'Estágio em Desenvolvimento',
            baseSalary: { currency: 'BRL', value: { value: 1300, unitText: 'MONTH' } },
            jobBenefits: 'Vale-transporte, Vale-refeição',
            hiringOrganization: { name: 'Tech SSA' },
            jobLocation: [{ address: { addressLocality: 'Salvador', addressRegion: 'BA' } }],
            description: '<p>Apoio em desenvolvimento web e sistemas.</p>',
            url: 'https://www.empregare.com/pt-br/vaga-estagio-ads_190001',
          })}</script>
        </head>
        <body>
          <main>
            <h1>Estágio em Desenvolvimento de Sistemas (ADS)</h1>
            <p>Horário: 09:00h às 15:00h</p>
            <h3>Requisitos</h3>
            <p>Cursando Análise e Desenvolvimento de Sistemas ou Engenharia da Computação.</p>
          </main>
        </body>
      </html>`,
      { status: 200, headers: { 'content-type': 'text/html' } },
    )) as typeof fetch;

  try {
    const store = new ConfigStore(path.join(tmpDir, 'db.json'));
    await store.init();

    const built = await buildManualMatchedJobFromInput({
      rawText: 'https://www.empregare.com/pt-br/vaga-estagio-ads_190001',
      store,
    });

    assert.equal(built.fetchedFromLink, true);
    assert.equal(built.job.source, 'manual');
    assert.equal(built.job.sourceLabel, 'Empregare (Manual)');
    assert.equal(built.job.jobKey, 'empregare:190001');
    assert.equal(built.job.title, 'Estágio em Desenvolvimento de Sistemas (ADS)');
    assert.equal(built.job.company, 'Tech SSA');
    assert.equal(built.job.locationLabel, 'Salvador - BA');
    assert.equal(built.job.modality, 'hibrido');
    assert.match(built.job.stipend ?? '', /1\.300,00/);
    assert.equal(built.job.schedule, '09:00 às 15:00');
    assert.ok(built.job.matchedCourses.includes('Análise e Desenvolvimento de Sistemas (ADS)'));
    assert.ok(built.job.whatsappText.includes('🎓 *Estágio em Desenvolvimento de Sistemas (ADS)*'));
    assert.ok(built.job.whatsappText.includes('🏢 *Empresa:* Tech SSA'));
    assert.ok(built.job.whatsappText.includes('🔎 *Plataforma:* Empregare (Manual)'));
    assert.ok(built.job.whatsappText.includes('https://www.empregare.com/pt-br/vaga-estagio-ads_190001'));
  } finally {
    globalThis.fetch = originalFetch;
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('buildManualMatchedJobFromInput formats LinkedIn text posts with email/subject and WhatsApp without https://t.me', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bot-estagios-social-'));
  try {
    const store = new ConfigStore(path.join(tmpDir, 'db.json'));
    await store.init();

    // 1) LinkedIn post asking for CV via email + subject (long text where email is at the very end)
    const linkedinEmailPost = [
      '📢 ESTAMOS CONTRATANDO!',
      'Estágio em Administração e Ciências Contábeis',
      'Empresa: Grupo Baiano S/A',
      'Local: Salvador - Presencial',
      'Bolsa: R$ 1.200,00 + Vale-Transporte e Vale-Refeição',
      'Horário: 08:00 às 14:00',
      'Atividades: Apoiar rotinas financeiras, conciliação bancária, emissão de notas fiscais, controle de planilhas e suporte administrativo diário junto à equipe de controladoria em Salvador.',
      'Interessados devem enviar currículo para selecao@grupobaiano.com.br com assunto: "Estágio ADM/Contábeis SSA".',
      '#estagio #salvador #vagas',
    ].join('\n');

    const builtEmail = await buildManualMatchedJobFromInput({
      rawText: linkedinEmailPost,
      store,
      sourceOrigin: 'text',
    });

    assert.equal(builtEmail.job.title, 'Estágio em Administração e Ciências Contábeis');
    assert.equal(builtEmail.job.company, 'Grupo Baiano S/A');
    assert.equal(builtEmail.job.locationLabel, 'Salvador - BA');
    assert.equal(builtEmail.job.modality, 'presencial');
    assert.match(builtEmail.job.stipend ?? '', /1\.200,00/);
    assert.equal(builtEmail.job.schedule, '08:00 às 14:00');
    assert.equal(builtEmail.job.sourceLabel, 'Vaga via Texto (Manual)');
    assert.equal(builtEmail.job.url.includes('t.me'), false);
    assert.equal(
      builtEmail.job.url,
      'E-mail: selecao@grupobaiano.com.br (Assunto: Estágio ADM/Contábeis SSA)',
    );
    assert.ok(builtEmail.job.whatsappText.includes('selecao@grupobaiano.com.br'));
    assert.ok(builtEmail.job.whatsappText.includes('Estágio ADM/Contábeis SSA'));
    assert.ok(builtEmail.job.matchedCourses.includes('Administração'));
    assert.ok(builtEmail.job.matchedCourses.includes('Ciências Contábeis'));

    // 2) Social post asking to send CV via WhatsApp number (and wa.me link)
    const whatsappPost = [
      'Oportunidade!',
      'Estágio em Farmácia - Lauro de Freitas (Híbrido)',
      'Bolsa R$ 1.100,00 • 30h semanais',
      'Enviar currículo no WhatsApp (71) 99988-7766 ou https://wa.me/5571999887766',
    ].join('\n');

    const contacts = extractApplicationContactsFromText(whatsappPost);
    assert.equal(contacts.whatsapps.length, 1); // deduplicated phone + wa.me
    assert.equal(
      formatApplicationContacts(contacts),
      'WhatsApp: (71) 99988-7766 (https://wa.me/5571999887766)',
    );

    const builtWa = await buildManualMatchedJobFromInput({
      rawText: whatsappPost,
      store,
      sourceOrigin: 'text',
    });
    assert.equal(builtWa.job.url.includes('t.me'), false);
    assert.equal(
      builtWa.job.url,
      'WhatsApp: (71) 99988-7766 (https://wa.me/5571999887766)',
    );
    assert.equal(builtWa.job.locationLabel, 'Lauro de Freitas - BA');
    assert.equal(builtWa.job.modality, 'hibrido');
    assert.ok(builtWa.job.matchedCourses.includes('Farmácia'));
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('extractJobTextFromImage reads flyers via Gemini Vision and feeds manual template formatter', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bot-estagios-ocr-'));
  const originalFetch = globalThis.fetch;

  globalThis.fetch = (async (input) => {
    const url = String(input);
    if (url.includes('generativelanguage.googleapis.com')) {
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: [
                      'Título: Estágio em Análise e Desenvolvimento de Sistemas',
                      'Empresa: Inova Tech BA',
                      'Cursos: ADS, Engenharia da Computação',
                      'Local: Salvador - Híbrido',
                      'Bolsa: R$ 1.400,00',
                      'Benefícios: Vale-Transporte, Vale-Alimentação',
                      'Horário: 09:00 às 15:00',
                      'Requisitos: Conhecimento básico em JavaScript e SQL.',
                      'Candidatar-se: rh@inovatechba.com.br (Assunto: Estágio Dev) ou WhatsApp (71) 98877-6655',
                    ].join('\n'),
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response('Not Found', { status: 404 });
  }) as typeof fetch;

  try {
    const store = new ConfigStore(path.join(tmpDir, 'db.json'));
    await store.init();

    const ocr = await extractJobTextFromImage({
      buffer: Buffer.from('fake-jpeg-bytes'),
      mimeType: 'image/jpeg',
      settings: { geminiApiKey: 'test-gemini-key' },
      env: {},
    });
    assert.equal(ocr.provider, 'gemini');
    assert.match(ocr.text, /Inova Tech BA/);

    const built = await buildManualMatchedJobFromInput({
      rawText: ocr.text,
      store,
      sourceOrigin: 'image',
    });

    assert.equal(built.job.sourceLabel, 'Vaga via Imagem (Manual)');
    assert.equal(built.job.title, 'Estágio em Análise e Desenvolvimento de Sistemas');
    assert.equal(built.job.company, 'Inova Tech BA');
    assert.equal(built.job.locationLabel, 'Salvador - BA');
    assert.equal(built.job.modality, 'hibrido');
    assert.match(built.job.stipend ?? '', /1\.400,00/);
    assert.ok(built.job.url.includes('E-mail: rh@inovatechba.com.br (Assunto: Estágio Dev)'));
    assert.ok(built.job.url.includes('WhatsApp: (71) 98877-6655 (https://wa.me/5571988776655)'));
    assert.ok(built.job.matchedCourses.includes('Análise e Desenvolvimento de Sistemas (ADS)'));

    // Without API keys and without local tesseract, throws clear actionable error
    await assert.rejects(
      () =>
        extractJobTextFromImage({
          buffer: Buffer.from('fake-jpeg-bytes'),
          settings: {},
          env: {},
        }),
      (err: unknown) =>
        err instanceof ImageOcrUnavailableError && /GEMINI_API_KEY|tesseract/i.test(err.message),
    );
  } finally {
    globalThis.fetch = originalFetch;
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
