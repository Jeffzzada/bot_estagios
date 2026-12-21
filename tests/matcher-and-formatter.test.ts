import assert from 'node:assert/strict';
import test from 'node:test';
import { buildDefaultConfig } from '../src/config/store.js';
import type { ScrapedJob } from '../src/config/types.js';
import { extractJobMetadataFromText } from '../src/services/compensation.js';
import { formatJobMessage } from '../src/services/formatter.js';
import {
  extractExplicitCourseSpans,
  matchJob,
  stripDesirableSections,
} from '../src/services/matcher.js';
import { stripHtml } from '../src/services/text-utils.js';
import { decodeQuotedPrintable, extractJobsFromEmailText } from '../src/sources/email-alerts.js';

function baseJob(overrides: Partial<ScrapedJob>): ScrapedJob {
  return {
    source: 'gupy',
    sourceLabel: 'Gupy',
    externalId: '123',
    title: 'Estágio em Tecnologia',
    company: 'Empresa BA',
    city: 'Salvador',
    state: 'Bahia',
    locationLabel: 'Salvador - Bahia',
    modality: 'presencial',
    url: 'https://empresa.gupy.io/job/123',
    ...overrides,
  };
}

test('matchJob matches default courses across Salvador and RMS cities and rejects outside states/cities', () => {
  const cfg = buildDefaultConfig({});

  const adsSalvador = matchJob(
    baseJob({
      title: 'Estágio em Análise e Desenvolvimento de Sistemas',
      description: 'Atuar com desenvolvimento web e APIs.',
    }),
    cfg.search,
    cfg.dispatch,
  );
  assert.ok(adsSalvador);
  assert.ok(adsSalvador.matchedCourses.includes('Análise e Desenvolvimento de Sistemas (ADS)'));
  assert.equal(adsSalvador.matchedCity, 'Salvador');

  const engCamacari = matchJob(
    baseJob({
      externalId: '124',
      title: 'Estágio em Engenharia Mecânica',
      city: 'Camaçari',
      locationLabel: 'Camaçari - Bahia',
      description: 'Apoio em manutenção mecânica no Polo Industrial.',
    }),
    cfg.search,
    cfg.dispatch,
  );
  assert.ok(engCamacari);
  assert.equal(engCamacari.matchedCity, 'Camaçari');
  assert.ok(engCamacari.matchedCourses.includes('Engenharia Mecânica'));

  const remoteAutomation = matchJob(
    baseJob({
      externalId: '125',
      title: 'Estágio em Engenharia de Controle e Automação',
      city: '',
      state: '',
      locationLabel: 'Remoto',
      modality: 'remoto',
    }),
    cfg.search,
    cfg.dispatch,
  );
  assert.ok(remoteAutomation);
  assert.equal(remoteAutomation.matchedCity, 'Remoto');

  const feiraSantana = matchJob(
    baseJob({
      externalId: '126',
      title: 'Estágio em Administração',
      city: 'Feira de Santana',
      locationLabel: 'Feira de Santana - Bahia',
    }),
    cfg.search,
    cfg.dispatch,
  );
  assert.equal(feiraSantana, null, 'Should exclude cities outside selected RMS');

  const saoPaulo = matchJob(
    baseJob({
      externalId: '127',
      title: 'Estágio em Farmácia',
      city: 'São Paulo',
      state: 'SP',
      locationLabel: 'São Paulo | SP',
    }),
    cfg.search,
    cfg.dispatch,
  );
  assert.equal(saoPaulo, null);
});

test('matchJob avoids short acronym false positives and respects excludeKeywords', () => {
  const cfg = buildDefaultConfig({});

  // "admissão" and "ativo" must NOT trigger "adm" or "ti"
  const falsePositive = matchJob(
    baseJob({
      externalId: '200',
      title: 'Estágio em Direito Trabalhista',
      description: 'Atendimento ativo e rotinas de admissão jurídica e OAB.',
    }),
    cfg.search,
    cfg.dispatch,
  );
  assert.equal(falsePositive, null);

  // Uppercase "TI" should match ADS
  const uppercaseTi = matchJob(
    baseJob({
      externalId: '201',
      title: 'Estágio em TI e Suporte',
      description: 'Área de TI em Salvador.',
    }),
    cfg.search,
    cfg.dispatch,
  );
  assert.ok(uppercaseTi);

  // Jovem aprendiz must be excluded
  const aprendiz = matchJob(
    baseJob({
      externalId: '202',
      title: 'Jovem Aprendiz em Administração',
      description: 'Programa jovem aprendiz administrativo.',
    }),
    cfg.search,
    cfg.dispatch,
  );
  assert.equal(aprendiz, null);
});

test('formatJobMessage escapes HTML safely and renders clickable Telegram links when configured', () => {
  const cfg = buildDefaultConfig({});
  const formatted = formatJobMessage(
    {
      titulo: 'Estágio <P&D> & Automação',
      cursos: 'Engenharia de Controle e Automação',
      empresa: 'Indústria Baiana',
      local: 'Camaçari - BA',
      modalidade: 'Presencial',
      bolsa: 'R$ 1.800,00',
      fonte: 'Gupy',
      link: 'https://empresa.gupy.io/job/1?a=1&b=2',
    },
    cfg.dispatch.template,
    { telegramLinkLabel: 'Candidatar aqui' },
  );

  assert.match(formatted.whatsappText, /\*Estágio <P&D> & Automação\*/);
  assert.match(formatted.telegramHtml, /<b>Estágio &lt;P&amp;D&gt; &amp; Automação<\/b>/);
  assert.match(
    formatted.telegramHtml,
    /<a href="https:\/\/empresa\.gupy\.io\/job\/1\?a=1&amp;b=2">Candidatar aqui<\/a>/,
  );
});

test('extractJobMetadataFromText extracts stipend, benefits, and schedule and handles missing stipend cleanly', () => {
  const htmlDesc =
    '<p>Atividades de TI em Salvador.</p>' +
    '<p>Bolsa estágio: R$ 955,00; DasaCuida, Total Pass, Vale-Transporte</p>' +
    '<ul><li>Assistência Médica</li><li>Seguro de Vida</li></ul>' +
    '<p>Horário: Segunda à Sexta das 7h00 às 13h00</p>';
  const cleaned = stripHtml(htmlDesc);
  const meta = extractJobMetadataFromText(cleaned);

  assert.match(meta.stipend ?? '', /955,00/);
  assert.match(meta.benefits ?? '', /Vale-Transporte/);
  assert.match(meta.benefits ?? '', /Assistência Médica/);
  assert.match(meta.benefits ?? '', /TotalPass/);
  assert.equal(meta.schedule, '07:00 às 13:00');

  const cfg = buildDefaultConfig({});

  // With showMissingCompensation=true (default), missing stipend states "Não informada na vaga"
  const missingShown = matchJob(
    baseJob({
      externalId: '301',
      title: 'Estágio em Administração',
      description: 'Rotinas administrativas sem valor divulgado.',
    }),
    cfg.search,
    { ...cfg.dispatch, showMissingCompensation: true },
  );
  assert.ok(missingShown);
  assert.match(missingShown.whatsappText, /Bolsa:\* Não informada na vaga/);

  // With showMissingCompensation=false, missing stipend line is omitted cleanly
  const missingHidden = matchJob(
    baseJob({
      externalId: '302',
      title: 'Estágio em Administração',
      description: 'Rotinas administrativas sem valor divulgado.',
    }),
    cfg.search,
    { ...cfg.dispatch, showMissingCompensation: false },
  );
  assert.ok(missingHidden);
  assert.doesNotMatch(missingHidden.whatsappText, /Bolsa:/);
});

test('matchJob prioritizes explicit course prerequisites and ignores Diferenciais buzzwords like programacao/automacao', () => {
  const cfg = buildDefaultConfig({});

  const elifeJob = baseJob({
    externalId: '12850982',
    title: 'Estágio em Mídias Sociais | Monitoramento | Remoto',
    company: 'Elifegroup',
    city: '',
    state: '',
    locationLabel: 'Remoto',
    modality: 'remoto',
    description:
      'A Elife atua com monitoramento de redes sociais e automação de atendimento digital.\n' +
      'Responsabilidades e atribuições: apoio às rotinas administrativas e relatórios.\n' +
      'Requisitos e qualificaçõesPré-requisitos:Estudantes do 2º ao 6º período da graduação em Administração, Marketing, Jornalismo, Publicidade e Propaganda, Relações Públicas, Ciências Sociais ou áreas correlatas;Disponibilidade para 6 horas.\n' +
      'Diferenciais:Interesse em lógica, automação, programação ou construção de fluxos.\n' +
      'Benefícios: Vale-Transporte, Vale-Refeição, Seguro de Vida.',
  });

  assert.equal(stripDesirableSections(elifeJob.description ?? '').includes('programacao'), false);
  const spans = extractExplicitCourseSpans(stripDesirableSections(elifeJob.description ?? ''));
  assert.ok(spans.some((s) => s.includes('Administracao, Marketing')));

  // With default 7 courses, ONLY Administração matches (ADS, Contábeis, and Eng. Controle e Automação must NOT trigger)
  const matchedDefault = matchJob(elifeJob, cfg.search, cfg.dispatch);
  assert.ok(matchedDefault);
  assert.deepEqual(matchedDefault.matchedCourses, ['Administração']);

  // With only ADS enabled (e.g. !mandar ads), this social media job must be rejected completely
  const adsOnlyResult = matchJob(
    elifeJob,
    { ...cfg.search, enabledCourseIds: ['ads'], customCourses: [] },
    cfg.dispatch,
  );
  assert.equal(adsOnlyResult, null);

  // Generic Engineering or TI explicit clauses still match relevant presets
  const genericEngJob = matchJob(
    baseJob({
      externalId: '999',
      title: 'Estágio em Manutenção Industrial',
      description: 'Requisitos: Estudantes de Engenharia Mecânica, Engenharia Elétrica ou todas as Engenharias.\nDiferenciais: conhecimento em AutoCAD.',
    }),
    { ...cfg.search, enabledCourseIds: ['eng_mecanica', 'eng_civil'] },
    cfg.dispatch,
  );
  assert.ok(genericEngJob);
  assert.ok(genericEngJob.matchedCourses.includes('Engenharia Mecânica'));

  // CIEE Gastronomy job mentioning "manipulação dos alimentos" & "materiais alimentícios"
  // must NOT match Farmácia or Engenharia de Materiais
  const cieeGastronomia = baseJob({
    source: 'ciee',
    sourceLabel: 'CIEE',
    externalId: '6279134',
    title: 'Estágio — Gastronomia',
    company: 'CAFE VIDA',
    city: 'Salvador',
    state: 'BA',
    locationLabel: 'Salvador/BA (Pituba)',
    requirements: 'Cursos: Gastronomia • Nível Superior • Semestres: 1º ao 8º',
    description:
      'Comércio varejista de produtos alimentícios • Acompanhar a cadeia de produção de alimentos; Auxiliar a reposição de materiais alimentícios; Auxiliar na manipulação dos alimentos',
    url: 'https://portal.ciee.org.br/quero-uma-vaga/?codigoVaga=6279134',
  });
  assert.equal(matchJob(cieeGastronomia, cfg.search, cfg.dispatch), null);

  const gastronomyMatched = matchJob(
    cieeGastronomia,
    { ...cfg.search, enabledCourseIds: ['gastronomia', 'farmacia'] },
    cfg.dispatch,
  );
  assert.ok(gastronomyMatched);
  assert.deepEqual(gastronomyMatched.matchedCourses, ['Gastronomia']);
});

test('stripHtml handles entity-escaped HTML, inline spacing, and paragraph breaks for stripDesirableSections', () => {
  const escaped = '&lt;p&gt;Responsabilidades:&lt;/p&gt;&lt;strong&gt;Apoio&lt;/strong&gt;&lt;span&gt;administrativo&lt;/span&gt;';
  const cleanedEscaped = stripHtml(escaped);
  assert.equal(cleanedEscaped.includes('<p>'), false);
  assert.match(cleanedEscaped, /Apoio administrativo/);

  const desirableBeforeReq =
    'Diferenciais: conhecimento em programação e automação.\n' +
    'Requisitos: Estudantes de Farmácia.\n' +
    'Benefícios: Vale-Transporte.';
  const stripped = stripDesirableSections(desirableBeforeReq);
  assert.equal(stripped.includes('programacao'), false);
  assert.match(stripped, /Estudantes de Farmacia/);
});

test('matchJob fixes generic Engenharias, Estagio Tecnico level filtering, title pollution, and UTF-8 email decoding', () => {
  const cfg = buildDefaultConfig({});

  // Generic "Estágio | Engenharias" must match Engineering presets, NOT only Administração from duties
  const genericEngTitle = matchJob(
    baseJob({
      externalId: '12905780',
      title: 'Estágio | Engenharias | Salvador - BA',
      description: 'Apoio administrativo em indicadores e contratos de obras.',
    }),
    cfg.search,
    cfg.dispatch,
  );
  assert.ok(genericEngTitle);
  assert.ok(genericEngTitle.matchedCourses.includes('Engenharia Mecânica'));
  assert.ok(genericEngTitle.matchedCourses.includes('Engenharia de Controle e Automação'));
  assert.equal(genericEngTitle.matchedCourses.includes('Administração'), false);

  // "Estágio Técnico" must NOT match superior Engineering presets when only superior courses are active
  const techClinical = matchJob(
    baseJob({
      externalId: '11562797',
      title: 'Estágio Técnico em Engenharia Clínica | Bahia',
      description: 'Apoio à equipe de engenharia clínica e automação de equipamentos.',
    }),
    cfg.search,
    cfg.dispatch,
  );
  assert.equal(techClinical, null);

  // "Estágio Técnico" still matches if corresponding technical preset is enabled
  const techMech = matchJob(
    baseJob({
      externalId: '11894327',
      title: 'Estágio Técnico em Manutenção Mecânica',
      description: 'Rotinas de manutenção mecânica industrial.',
    }),
    { ...cfg.search, enabledCourseIds: ['eng_mecanica', 'tec_mecanica'] },
    cfg.dispatch,
  );
  assert.ok(techMech);
  assert.deepEqual(techMech.matchedCourses, ['Técnico em Mecânica / Eletromecânica']);

  // Title words must not pollute explicit Cursos list
  const explicitOverridesTitle = matchJob(
    baseJob({
      externalId: '9001',
      title: 'Estágio em Administração de Redes',
      requirements: 'Cursos: Ciências Contábeis, Economia',
      description: 'Atuação em projetos de controle.',
    }),
    cfg.search,
    cfg.dispatch,
  );
  assert.ok(explicitOverridesTitle);
  assert.deepEqual(explicitOverridesTitle.matchedCourses, ['Ciências Contábeis']);

  // UTF-8 quoted-printable decoding & per-URL email digest context window
  assert.equal(decodeQuotedPrintable('Administra=C3=A7=C3=A3o e Farm=C3=A1cia'), 'Administração e Farmácia');
  const digestJobs = extractJobsFromEmailText({
    uid: 42,
    subject: 'Alerta de vagas LinkedIn',
    from: 'LinkedIn <jobalerts-noreply@linkedin.com>',
    rawBody:
      '<div>' +
      'Header boilerplate '.repeat(60) +
      '</div>' +
      '<div>Estágio em Farm=C3=A1cia - Salvador https://www.linkedin.com/comm/jobs/view/111111</div>' +
      '<div>Estágio em Engenharia Mec=C3=A2nica - Camaçari https://www.linkedin.com/comm/jobs/view/222222</div>',
  });
  assert.equal(digestJobs.length, 2);
  assert.match(digestJobs[0].description ?? '', /Farmácia/);
  assert.match(digestJobs[1].description ?? '', /Mecânica/);

  // Real live Gupy regression cases:
  // 1. High-school internship mentioning "administração de shoppings" in company blurb must be rejected
  const highSchoolAudit = matchJob(
    baseJob({
      externalId: '12976337',
      title: 'Pessoa Estagiária de Auditoria (Cursando Nível Médio)',
      company: 'ALLOS',
      description:
        'A empresa se tornou líder na administração de shoppings no Brasil. Requisitos: Cursando ensino médio ou médio-técnico.',
    }),
    cfg.search,
    cfg.dispatch,
  );
  assert.equal(highSchoolAudit, null);

  // 2. Technical-only "qualificaçõesCurso elegível: Técnico em ..." (glued Gupy heading) must not match Superior Administração
  const maintenanceTech = matchJob(
    baseJob({
      externalId: '13061192',
      title: 'Estágio em Manutenção Predial | Salvador',
      company: "Rede D'Or",
      description:
        'Requisitos e qualificaçõesCurso elegível: Técnico em Eletrotécnica, Eletricista, Administração e Correlatos ;',
    }),
    cfg.search,
    cfg.dispatch,
  );
  assert.equal(maintenanceTech, null);

  // 3. "dos cursos de Ciência da Computação, Engenharias, Sistemas de Informação e afins" must match Engineering presets too
  const visagioDev = matchJob(
    baseJob({
      externalId: '11357264',
      title: 'Visagio Talentos - Estágio: Desenvolvedor(a) de Software',
      city: '',
      state: '',
      locationLabel: 'Remoto',
      modality: 'remoto',
      description:
        'Destinado a universitários dos cursos de Ciência da Computação, Engenharias, Sistemas de Informação e afins.',
    }),
    cfg.search,
    cfg.dispatch,
  );
  assert.ok(visagioDev);
  assert.ok(visagioDev.matchedCourses.includes('Engenharia da Computação'));
  assert.ok(visagioDev.matchedCourses.includes('Engenharia Mecânica'));
  assert.ok(visagioDev.matchedCourses.includes('Engenharia de Controle e Automação'));
});
