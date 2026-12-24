import assert from 'node:assert/strict';
import test from 'node:test';
import { mapCieeJob } from '../src/sources/ciee.js';
import { extractJobsFromEmailText } from '../src/sources/email-alerts.js';
import {
  extractEmpregareIdFromUrl,
  mapEmpregareJob,
  normalizeEmpregareStipend,
  parseEmpregareDetailHtml,
} from '../src/sources/empregare.js';
import { parseGupyNextData, resolveGupyCompanyName } from '../src/sources/gupy.js';
import { mapIelJob } from '../src/sources/iel.js';
import { parseLinkedInSearchCards } from '../src/sources/linkedin.js';
import {
  detectSuperEstagiosModality,
  parseSuperEstagiosCards,
  parseSuperEstagiosDetail,
} from '../src/sources/superestagios.js';

test('parseGupyNextData extracts jobs and pagination from SSR HTML', () => {
  const payload = {
    props: {
      pageProps: {
        initialJobList: {
          pagination: { total: 2, limit: 12, offset: 0 },
          data: [
            {
              id: 98765,
              name: 'Estágio em Ciências Contábeis',
              careerPageName: 'Consultoria SSA',
              city: 'Salvador',
              state: 'Bahia',
              workplaceType: 'hybrid',
              description: '<p>Apoio na área fiscal e contábil.</p>',
              jobUrl: 'https://consultoria.gupy.io/job/98765',
            },
          ],
        },
      },
    },
  };
  const html = `<html><body><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(payload)}</script></body></html>`;
  const parsed = parseGupyNextData(html);
  assert.equal(parsed.total, 2);
  assert.equal(parsed.jobs.length, 1);
  assert.equal(parsed.jobs[0].name, 'Estágio em Ciências Contábeis');
});

test('mapCieeJob maps public CIEE vitrine payload cleanly', () => {
  const mapped = mapCieeJob({
    codigoVaga: 6322617,
    tipoVaga: 'ESTAGIO',
    nomeEmpresa: "''CAFE VIDA''",
    areaProfissional: 'Administrativa',
    bolsaAuxilio: 774.06,
    beneficios: [{ beneficio: 'Restaurante no local', valor: 0 }],
    descricao: 'Atendimento e planilhas administrativas',
    local: { bairro: 'Calçada', cidade: 'Salvador', uf: 'BA' },
    horarioEntrada: '07:00:00',
    horarioSaida: '13:00:00',
    atividades: ['Organizar arquivos'],
    requisitos: { semestreInicio: 3, semestreFinal: 7 },
    nivelEscolar: 'SU',
  });

  assert.ok(mapped);
  assert.equal(mapped.externalId, '6322617');
  assert.equal(mapped.company, 'CAFE VIDA');
  assert.equal(mapped.benefits, 'Restaurante no local');
  assert.match(mapped.requirements ?? '', /Cursos: Administrativa/);
  assert.equal(mapped.city, 'Salvador');
  assert.equal(mapped.state, 'BA');
  assert.equal(mapped.schedule, '07:00 às 13:00');
  assert.match(mapped.stipend ?? '', /774,06/);
  assert.equal(mapped.url, 'https://portal.ciee.org.br/quero-uma-vaga/?codigoVaga=6322617');
});

test('parseLinkedInSearchCards parses guest search HTML cards and strips tracking query params', () => {
  const html = `
    <li>
      <div class="base-card job-search-card" data-entity-urn="urn:li:jobPosting:4414522003">
        <a class="base-card__full-link" href="https://br.linkedin.com/jobs/view/estagio-ads-4414522003?position=1&trackingId=abc"></a>
        <div class="base-search-card__info">
          <h3 class="base-search-card__title">Estágio em Desenvolvimento (ADS)</h3>
          <h4 class="base-search-card__subtitle">Tech Bahia</h4>
          <span class="job-search-card__location">Salvador, BA</span>
          <time class="job-search-card__listdate" datetime="2026-12-08">Hoje</time>
        </div>
      </div>
    </li>
  `;
  const cards = parseLinkedInSearchCards(html);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].externalId, '4414522003');
  assert.equal(cards[0].company, 'Tech Bahia');
  assert.equal(cards[0].url, 'https://br.linkedin.com/jobs/view/estagio-ads-4414522003');
});

test('extractJobsFromEmailText extracts job alert URLs from quoted-printable emails', () => {
  const jobs = extractJobsFromEmailText({
    uid: 42,
    subject: 'Novas vagas: Estágio em Farmácia em Salvador',
    from: 'LinkedIn Job Alerts <jobs-noreply@linkedin.com>',
    rawBody:
      'Confira: https://www.linkedin.com/jobs/view/4414999999 =\r\ne candidate-se para Farm=C3=A1cia em Salvador.',
  });

  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].source, 'email');
  assert.equal(jobs[0].url, 'https://www.linkedin.com/jobs/view/4414999999');
});

test('resolveGupyCompanyName replaces generic titles like Oportunidades with formatted subdomain', () => {
  assert.equal(
    resolveGupyCompanyName('Oportunidades', 'https://bancorbras.gupy.io/job/123'),
    'Bancorbras',
  );
  assert.equal(
    resolveGupyCompanyName('Carreiras', 'https://carreiras-supergasbras.gupy.io/job/456'),
    'Supergasbras',
  );
  assert.equal(
    resolveGupyCompanyName('Santa Casa da Bahia', 'https://santacasaba.gupy.io/job/789'),
    'Santa Casa da Bahia',
  );
});

test('parseSuperEstagiosCards parses Superior jobs, ignores confidential placeholder, and respects level toggle', () => {
  const html = `
    <ul class="vg-grade">
      <li class="vg-vaga vg-vaga--sup" data-nivel="sup" data-bolsa="1621" data-id="325788">
        <div class="vg-vaga-topo"><span>Superior</span><span>Vaga nº 325788</span></div>
        <div class="vg-vaga-principal">
          <h3><a href="/vaga/325788">Engenharia Mecânica</a></h3>
          <p class="vg-vaga-onde">
            <span><span class="vg-sr">Empresa: </span>Rede SARAH</span>
            <span><span class="vg-sr">Local: </span>Salvador – BA</span>
            <span><span class="vg-sr">Carga horária: </span>4h por dia</span>
          </p>
        </div>
        <div class="vg-vaga-lado">
          <p class="vg-vaga-bolsa"><span class="vg-sr">Bolsa-auxílio: </span>R$ 1.621,00 <small>por mês</small></p>
          <a class="vg-vaga-cta" href="/vaga/325788">Candidatar-se</a>
        </div>
      </li>
      <li class="vg-vaga vg-vaga--sup" data-nivel="sup" data-bolsa="1240.5" data-id="327193">
        <div class="vg-vaga-topo"><span>Superior</span><span>Vaga nº 327193</span></div>
        <div class="vg-vaga-principal">
          <h3><a href="/vaga/327193">Ciências Contábeis</a></h3>
          <p class="vg-vaga-onde">
            <span><span class="vg-sr">Empresa: </span>Empresa confidencial</span>
            <span><span class="vg-sr">Local: </span>Salvador – BA</span>
            <span><span class="vg-sr">Carga horária: </span>6h por dia</span>
          </p>
        </div>
      </li>
      <li class="vg-vaga vg-vaga--med" data-nivel="med" data-bolsa="900" data-id="329116">
        <div class="vg-vaga-topo"><span>Médio</span><span>Vaga nº 329116</span></div>
        <div class="vg-vaga-principal">
          <h3><a href="/vaga/329116">Vaga de estágio</a></h3>
          <p class="vg-vaga-onde"><span><span class="vg-sr">Local: </span>Salvador – BA</span></p>
        </div>
      </li>
    </ul>
  `;

  const onlySup = parseSuperEstagiosCards(html, { higherEducationOnly: true });
  assert.equal(onlySup.length, 2);
  assert.equal(onlySup[0].source, 'superestagios');
  assert.equal(onlySup[0].externalId, '325788');
  assert.equal(onlySup[0].title, 'Estágio — Engenharia Mecânica');
  assert.equal(onlySup[0].company, 'Rede SARAH');
  assert.equal(onlySup[0].city, 'Salvador');
  assert.equal(onlySup[0].state, 'BA');
  assert.equal(onlySup[0].schedule, '4h por dia');
  assert.match(onlySup[0].stipend ?? '', /1\.621,00/);
  assert.equal(onlySup[0].url, 'https://www.superestagios.com.br/vaga/325788');
  assert.equal(onlySup[1].company, '');
  assert.match(onlySup[1].stipend ?? '', /1\.240,50/);

  const allLevels = parseSuperEstagiosCards(html, { higherEducationOnly: false });
  assert.equal(allLevels.length, 3);
});

test('parseSuperEstagiosDetail extracts benefits, transport allowance, neighborhood, schedule, and courses', () => {
  const html = `
    <table class="table">
      <tbody>
        <tr><td>Número da vaga:</td><td>325788</td></tr>
        <tr><td>Empresa:</td><td>Rede SARAH</td></tr>
        <tr><td>Cursos:</td><td>ENGENHARIA MECÂNICA</td></tr>
        <tr><td>Valor da bolsa:</td><td>R$ 1621,00</td></tr>
        <tr><td>Valor do auxilio transporte:</td><td>R$ 11,80 diário</td></tr>
        <tr><td>Bairro:</td><td>CAMINHO DAS ÁRVORES</td></tr>
        <tr><td>Cidade:</td><td>Salvador</td></tr>
        <tr><td>Estado:</td><td>BA</td></tr>
        <tr><td>Requisito:</td><td>Entre o 5º e o 9º período</td></tr>
        <tr><td>Período:</td><td>Vespertino - 4 horas diárias</td></tr>
        <tr><td>Horário:</td><td>Das 13:00 até 17:00</td></tr>
        <tr><td>Atividades a serem desenvolvidas:</td><td>Atividades a serem desenvolvidas: Apoio em engenharia hospitalar.</td></tr>
        <tr><td>Benefícios:</td><td>Alimentação no refeitório e uniforme.</td></tr>
      </tbody>
    </table>
  `;

  const det = parseSuperEstagiosDetail(html);
  assert.equal(det.company, 'Rede SARAH');
  assert.equal(det.courses, 'ENGENHARIA MECÂNICA');
  assert.equal(det.neighborhood, 'CAMINHO DAS ÁRVORES');
  assert.match(det.stipend ?? '', /1621,00/);
  assert.equal(
    det.benefits,
    'Auxílio transporte: R$ 11,80 diário • Alimentação no refeitório e uniforme.',
  );
  assert.equal(det.schedule, 'Das 13:00 até 17:00 (Vespertino - 4 horas diárias)');
  assert.match(det.requirements ?? '', /Entre o 5º e o 9º período/);
  assert.match(det.description ?? '', /Apoio em engenharia hospitalar/);
  assert.equal(det.description?.includes('Cursos aceitos:'), false);

  // "acesso remoto" / "presencial ou remoto" inside duties must NOT flip an on-site job to remote
  assert.equal(
    detectSuperEstagiosModality('Prestar suporte via acesso remoto (roteadores, Wi-Fi).'),
    'presencial',
  );
  assert.equal(
    detectSuperEstagiosModality('Suporte técnico aos colaboradores (presencial ou remoto).'),
    'presencial',
  );
  assert.equal(
    detectSuperEstagiosModality('Modalidade de trabalho: 100% remoto (home office).'),
    'remoto',
  );
  assert.equal(detectSuperEstagiosModality('Regime híbrido em Salvador.'), 'hibrido');
});

test('mapIelJob maps public IEL Bahia JSON payload, extracts courses/stipend, and respects higherEducationOnly', () => {
  const gradJob = mapIelJob(
    {
      numeroVaga: 29014,
      tipoVaga: 'Estágio',
      modalidade: 'Presencial',
      tituloVaga: 'Oportunidade na área Tecnologia da Informação',
      cidade: 'SALVADOR',
      empresa: 'SENAI',
      valor: '1.078,00',
      beneficios: 'Vale Alimentação ',
      horario: '08:00 às 12:00 e 13:00 às 15:00',
      atividades: 'Apoiar no desenvolvimento web.',
      preRequisitos: 'Cursando a partir do 3º semestre.',
      areaAtuacao: 'TI / Desenvolvimento',
      linkVaga: 'https://candidato.ielbahia.com.br/Login/Vaga?id=29014',
      vagaNivelCurso: [{ nivelNome: 'GRADUAÇÃO' }],
      vagaCurso: [
        { nomeCurso: 'ENGENHARIA DA COMPUTAÇÃO' },
        { nomeCurso: 'ENGENHARIA DE SOFTWARE' },
      ],
    },
    { higherEducationOnly: true },
  );

  assert.ok(gradJob);
  assert.equal(gradJob.source, 'iel');
  assert.equal(gradJob.sourceLabel, 'IEL Bahia');
  assert.equal(gradJob.externalId, '29014');
  assert.equal(gradJob.company, 'SENAI');
  assert.equal(gradJob.city, 'Salvador');
  assert.equal(gradJob.state, 'BA');
  assert.equal(gradJob.locationLabel, 'Salvador - BA');
  assert.equal(gradJob.modality, 'presencial');
  assert.match(gradJob.stipend ?? '', /1\.078,00/);
  assert.equal(gradJob.benefits, 'Vale Alimentação');
  assert.match(gradJob.requirements ?? '', /Cursos: ENGENHARIA DA COMPUTAÇÃO, ENGENHARIA DE SOFTWARE/);

  const techRaw = {
    numeroVaga: 29011,
    tipoVaga: 'Estágio',
    tituloVaga: 'Oportunidade Administrativa',
    cidade: 'SALVADOR',
    empresa: 'Confidencial',
    valor: 'A combinar',
    vagaNivelCurso: [{ nivelNome: 'TÉCNICO' }],
    vagaCurso: [{ nomeCurso: 'TÉCNICO EM ADMINISTRAÇÃO' }],
  };
  assert.equal(mapIelJob(techRaw, { higherEducationOnly: true }), null);
  const techAllowed = mapIelJob(techRaw, { higherEducationOnly: false });
  assert.ok(techAllowed);
  assert.equal(techAllowed.company, '');
  assert.equal(techAllowed.stipend, undefined);

  // Graduação job must strip stray "TÉCNICO EM ..." courses and prioritize readable activities over "Área:"
  const sebraeRaw = {
    numeroVaga: 29065,
    tipoVaga: 'Estágio',
    modalidade: 'Presencial',
    tituloVaga: 'Oportunidade na área Contábil ',
    cidade: 'SALVADOR',
    empresa: 'SEBRAE',
    valor: '1.621,00',
    beneficios: '',
    horario: '13:30 às 17:30',
    areaAtuacao: 'ADMINISTRATIVO, ECONOMIA, CONTABILIDADE',
    preRequisitos:
      '- Estar cursando o ensino Superior Administração, Ciências Contábeis ou Economia a partir 2º ao 4º semestre;',
    atividades: 'APOIO AO LANÇAMENTO DE CONSULTORIAS EM TI E CRM.',
    vagaNivelCurso: [{ nivelNome: 'GRADUAÇÃO' }],
    vagaCurso: [
      { nomeCurso: 'CIÊNCIAS CONTÁBEIS' },
      { nomeCurso: 'ADMINISTRAÇÃO COM HABILITAÇÃO EM ADMINISTRAÇÃO DE EMPRESAS' },
      { nomeCurso: 'TÉCNICO EM ADMINISTRAÇÃO' },
    ],
  };
  const sebraeMapped = mapIelJob(sebraeRaw, { higherEducationOnly: true });
  assert.ok(sebraeMapped);
  assert.equal(sebraeMapped.requirements?.includes('TÉCNICO EM ADMINISTRAÇÃO'), false);
  assert.equal(sebraeMapped.description?.startsWith('Área:'), false);
  assert.match(sebraeMapped.description ?? '', /Apoio ao lançamento de consultorias em TI e CRM\./);
  assert.deepEqual(sebraeMapped.displayCourses, [
    'Administração',
    'Ciências Contábeis',
    'Economia',
  ]);

  // Compound Brazilian degree names like "Publicidade e Propaganda" must stay intact
  const mktMapped = mapIelJob(
    {
      numeroVaga: 29102,
      tipoVaga: 'Estágio',
      tituloVaga: 'Oportunidade na área de Marketing',
      cidade: 'SALVADOR',
      empresa: 'SEBRAE',
      preRequisitos:
        '- Estar cursando o Ensino Superior em Marketing, Comunicação Social, Publicidade e Propaganda ou áreas correlatas a partir do 3º semestre;',
      vagaNivelCurso: [{ nivelNome: 'GRADUAÇÃO' }],
      vagaCurso: [{ nomeCurso: 'MARKETING' }, { nomeCurso: 'PUBLICIDADE E PROPAGANDA' }],
    },
    { higherEducationOnly: true },
  );
  assert.ok(mktMapped);
  assert.deepEqual(mktMapped.displayCourses, [
    'Marketing',
    'Comunicação Social',
    'Publicidade e Propaganda',
  ]);
});

test('mapEmpregareJob and parseEmpregareDetailHtml map public Empregare API & JobPosting HTML cleanly', () => {
  assert.equal(
    extractEmpregareIdFromUrl('https://www.empregare.com/pt-br/vaga-estagio-adm_190630'),
    '190630',
  );
  assert.equal(extractEmpregareIdFromUrl('https://www.empregare.com/v186658?confirmar=1'), '186658');
  assert.match(normalizeEmpregareStipend('R$ 0,01 até R$ 1.125,69') ?? '', /1\.125,69/);
  assert.equal(normalizeEmpregareStipend('R$ 0,01 até R$ 1.125,69')?.includes('0,01'), false);

  const mappedBa = mapEmpregareJob({
    id: 190630,
    url: 'vaga-estagio-em-administracao_190630',
    titulo: 'Estágio em Administração e Ciências Contábeis',
    chamada: 'Auxiliar na análise de processos administrativos e contábeis.',
    salario: 'R$ 0,01 até R$ 1.125,69',
    nivel: 'Estágio',
    empresa: 'FUNASA/BA',
    trabalhoRemoto: 'Presencial',
    trabalhoRemotoTexto: 'Presencial',
    recrutamentoCego: 'False',
    cidades: ['Salvador, BA, BR'],
    dataCadastro: '2026-11-27 00:00',
    status: 'Aberta',
  });
  assert.ok(mappedBa);
  assert.equal(mappedBa.source, 'empregare');
  assert.equal(mappedBa.externalId, '190630');
  assert.equal(mappedBa.city, 'Salvador');
  assert.equal(mappedBa.state, 'BA');
  assert.equal(mappedBa.locationLabel, 'Salvador - BA');
  assert.equal(mappedBa.modality, 'presencial');
  assert.match(mappedBa.stipend ?? '', /1\.125,69/);
  assert.equal(mappedBa.url, 'https://www.empregare.com/pt-br/vaga-estagio-em-administracao_190630');

  const mappedRemote = mapEmpregareJob({
    id: 193366,
    url: 'vaga-estagiario-de-dados_193366',
    titulo: 'ESTAGIÁRIO DE DADOS',
    salario: 'R$ 1.000,00',
    empresa: 'Águia Branca',
    trabalhoRemoto: 'TotalmenteRemoto',
    trabalhoRemotoTexto: 'Totalmente Remoto',
    cidades: ['Totalmente Remoto'],
    status: 'Aberta',
  });
  assert.ok(mappedRemote);
  assert.equal(mappedRemote.modality, 'remoto');
  assert.equal(mappedRemote.locationLabel, 'Remoto');

  const detailHtml = `
    <html>
      <head>
        <link rel="canonical" href="https://www.empregare.com/pt-br/vaga-estagio-manutencao_186658" />
        <meta property="og:description" content="Vaga de Estágio. R$ 1.193,40. Modalidade de trabalho Presencial em LIMIAR" />
        <script type="application/ld+json">${JSON.stringify({
          '@context': 'http://schema.org',
          '@type': 'JobPosting',
          identifier: { value: '186658' },
          title: 'Estágio de Manutenção',
          baseSalary: { currency: 'BRL', value: { value: 1193.4, unitText: 'MONTH' } },
          jobBenefits: 'Refeição no local, Seguro de Vida, Vale-transporte',
          hiringOrganization: { name: 'LIMIAR ALIMENTOS' },
          jobLocation: [{ address: { addressLocality: 'Salvador', addressRegion: 'BA' } }],
          description: '<p>Auxiliar na manutenção preventiva e corretiva.</p>',
          url: 'https://www.empregare.com/pt-br/vaga-estagio-manutencao_186658',
        })}</script>
      </head>
      <body>
        <main>
          <h1>Estágio de Manutenção - Engenharia Mecânica</h1>
          <p>Horário: 08:00h às 13:00h</p>
          <h3>Requisitos</h3>
          <p>Cursando Engenharia Mecânica ou Controle e Automação.</p>
          <h3>Benefícios</h3>
          <p>Refeição no local · Vale-transporte</p>
        </main>
      </body>
    </html>
  `;
  const detail = parseEmpregareDetailHtml(detailHtml, 'https://www.empregare.com/v186658');
  assert.equal(detail.title, 'Estágio de Manutenção - Engenharia Mecânica');
  assert.equal(detail.company, 'LIMIAR ALIMENTOS');
  assert.equal(detail.locationLabel, 'Salvador - BA');
  assert.equal(detail.modality, 'presencial');
  assert.match(detail.stipend ?? '', /1\.193,40/);
  assert.equal(detail.benefits, 'Refeição no local, Seguro de Vida, Vale-transporte');
  assert.equal(detail.schedule, '08:00 às 13:00');
  assert.match(detail.requirements ?? '', /Engenharia Mecânica/);

  // Empregare email alert URLs are recognized too
  const emailJobs = extractJobsFromEmailText({
    uid: 99,
    subject: 'Nova vaga de estágio em Salvador',
    from: 'EMPREGARE <alertas@empregare.com>',
    rawBody: 'Confira: https://www.empregare.com/pt-br/vaga-estagio-manutencao_186658',
  });
  assert.equal(emailJobs.length, 1);
  assert.equal(emailJobs[0].sourceLabel, 'Empregare (E-mail)');
  assert.equal(emailJobs[0].url, 'https://www.empregare.com/pt-br/vaga-estagio-manutencao_186658');
});
