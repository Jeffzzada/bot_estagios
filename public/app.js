let currentState = null;
let previewJobs = [];
let previewNewKeys = new Set();
let formsHydrated = false;
let draftCourseIds = null;
let draftCityIds = null;
let draftCustomCourses = [];

let runtimeAutoScroll = true;
let runtimeEventSource = null;
let runtimeLogs = [];

const $ = (id) => document.getElementById(id);

function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function showToast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => el.classList.add('hidden'), 3200);
}

async function api(url, options = {}) {
  const res = await fetch(url, {
    headers: { 'content-type': 'application/json', ...(options.headers || {}) },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) {
    throw new Error(data.error || `Erro HTTP ${res.status}`);
  }
  return data;
}

function formatDateTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString('pt-BR');
}

function formatUptime(sec) {
  const s = Math.max(0, Number(sec) || 0);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  if (h > 0) return `${h}h ${m}m ${rem}s`;
  if (m > 0) return `${m}m ${rem}s`;
  return `${rem}s`;
}

// Tabs
document.querySelectorAll('.tab').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((b) => b.classList.remove('active'));
    document.querySelectorAll('.tab-panel').forEach((p) => p.classList.remove('active'));
    btn.classList.add('active');
    const tabId = `tab-${btn.dataset.tab}`;
    $(tabId)?.classList.add('active');
    if (btn.dataset.tab === 'runtime') {
      ensureRuntimeStream();
    }
  });
});

function renderTopPills(state) {
  const schedPill = $('pill-scheduler');
  const waPill = $('pill-whatsapp');
  const tgPill = $('pill-telegram');
  const monPill = $('pill-monitor');

  if (state.config.dispatch?.sendingPaused) {
    schedPill.textContent = 'Envios: 🛑 Parados';
    schedPill.className = 'pill pill-warn';
  } else if (state.scanner?.isScanning) {
    schedPill.textContent = 'Busca: Varrendo...';
    schedPill.className = 'pill pill-warn';
  } else if (state.config.search.schedulerEnabled) {
    schedPill.textContent = `Agendador: ${state.config.search.intervalMinutes} min`;
    schedPill.className = 'pill pill-ok';
  } else {
    schedPill.textContent = 'Agendador: Pausado';
    schedPill.className = 'pill pill-muted';
  }

  const wa = state.whatsapp?.status;
  if (wa === 'connected') {
    waPill.textContent = `WhatsApp: ${state.whatsapp.phone || 'Conectado'}`;
    waPill.className = 'pill pill-ok';
  } else if (wa === 'qr' || wa === 'connecting') {
    waPill.textContent = wa === 'qr' ? 'WhatsApp: Ler QR Code' : 'WhatsApp: Conectando...';
    waPill.className = 'pill pill-warn';
  } else {
    waPill.textContent = 'WhatsApp: Desconectado';
    waPill.className = 'pill pill-muted';
  }

  if (state.telegram?.running) {
    tgPill.textContent = `Telegram: @${state.telegram.username || 'online'}`;
    tgPill.className = 'pill pill-ok';
  } else {
    tgPill.textContent = 'Telegram: Desconectado';
    tgPill.className = 'pill pill-muted';
  }

  if (state.config.monitor?.enabled) {
    monPill.textContent = `Monitor: Ativo (${state.monitorStats?.reposted ?? 0})`;
    monPill.className = 'pill pill-ok';
  } else {
    monPill.textContent = 'Monitor: Pausado';
    monPill.className = 'pill pill-muted';
  }
}

function renderSearchTab(state) {
  const search = state.config.search;
  $('kpi-courses').textContent = String(
    (search.enabledCourseIds?.length || 0) + (search.customCourses?.length || 0),
  );
  $('kpi-cities').textContent = String(
    (search.enabledCityIds?.length || 0) + (search.customCities?.length || 0),
  );
  $('kpi-remote').textContent = `Remoto: ${search.includeRemote ? 'Sim' : 'Não'} • Híbrido: ${search.includeHybrid ? 'Sim' : 'Não'}`;
  $('kpi-seen').textContent = String(state.seenJobsCount ?? 0);

  const sendingPaused = Boolean(state.config.dispatch?.sendingPaused);
  const toggleSendingBtn = $('btn-toggle-sending');
  if (toggleSendingBtn) {
    if (sendingPaused) {
      toggleSendingBtn.textContent = '▶️ Retomar Envios';
      toggleSendingBtn.className = 'btn btn-success';
    } else {
      toggleSendingBtn.textContent = '🛑 Parar Envios';
      toggleSendingBtn.className = 'btn btn-danger';
    }
  }

  const schedInfo = $('scan-schedule-info');
  if (sendingPaused) {
    schedInfo.textContent = '🛑 Envios de mensagens parados! Disparos automáticos, monitor e lotes estão bloqueados até clicar em "Retomar Envios" (ou enviar !retomar).';
  } else if (state.scanner?.schedulerEnabled) {
    schedInfo.textContent = `Automático a cada ${state.scanner.intervalMinutes} min (${search.activeStartHour}h–${search.activeEndHour}h Salvador) • Próxima execução: ${formatDateTime(state.scanner.nextRunAt)}`;
  } else {
    schedInfo.textContent = 'Agendamento automático pausado. Você pode ativar na aba Fontes & Agendamento ou rodar manualmente aqui.';
  }

  const last = state.scanner?.lastScan;
  if (last) {
    $('kpi-last-scan').textContent = `${last.totalNew} novas / ${last.totalMatched} compat.`;
    $('kpi-last-scan-sub').textContent = `${formatDateTime(last.finishedAt)} • ${last.totalDispatched} enviadas`;
    renderSourcesSummary(last);
  } else {
    $('kpi-last-scan').textContent = '—';
    $('kpi-last-scan-sub').textContent = 'Nenhuma varredura realizada ainda';
  }
}

function renderSourcesSummary(summary) {
  const box = $('scan-sources-summary');
  if (!summary?.sources?.length) {
    box.innerHTML = '';
    return;
  }
  box.innerHTML = summary.sources
    .map((s) => {
      const badge = !s.enabled
        ? '<span class="badge badge-muted">Desativada</span>'
        : s.error
          ? `<span class="badge" style="background:rgba(245,158,11,.15);color:#fbbf24;">Aviso</span>`
          : '<span class="badge badge-new">OK</span>';
      return `
        <div class="list-item">
          <div class="list-item-main">
            <div class="list-item-title">${esc(s.sourceLabel)} ${badge}</div>
            <div class="list-item-sub">
              Lidas: ${s.fetchedCount} • Compatíveis: ${s.matchedCount} • Novas: ${s.newCount} • Enviadas: ${s.dispatchedCount} • ${s.durationMs}ms
              ${s.error ? `<br/>⚠️ ${esc(s.error)}` : ''}
            </div>
          </div>
        </div>
      `;
    })
    .join('');
}

function syncPreviewCourseOptions() {
  const select = $('preview-filter-course');
  if (!select) return;
  const previous = select.value || 'all';
  const courseSet = new Set();
  for (const j of previewJobs) {
    for (const c of j.matchedCourses || []) {
      if (c) courseSet.add(c);
    }
  }
  const sorted = [...courseSet].sort((a, b) => a.localeCompare(b, 'pt-BR'));
  select.innerHTML =
    '<option value="all">Todos os cursos</option>' +
    sorted.map((c) => `<option value="${esc(c)}">${esc(c)}</option>`).join('');
  if (previous !== 'all' && sorted.includes(previous)) {
    select.value = previous;
  }
}

function getFilteredPreviewJobs() {
  const q = ($('preview-filter-text')?.value || '').trim().toLowerCase();
  const srcFilter = $('preview-filter-source')?.value || 'all';
  const courseFilter = $('preview-filter-course')?.value || 'all';

  return previewJobs.filter((j) => {
    if (srcFilter !== 'all' && j.source !== srcFilter) return false;
    if (courseFilter !== 'all' && !(j.matchedCourses || []).includes(courseFilter)) return false;
    if (!q) return true;
    const hay = `${j.title} ${j.company} ${j.locationLabel} ${(j.matchedCourses || []).join(' ')}`.toLowerCase();
    return hay.includes(q);
  });
}

function updateFilteredDispatchButton() {
  const btn = $('btn-dispatch-filtered');
  if (!btn) return;
  const forceDup = Boolean($('preview-force-dup')?.checked);
  const filtered = getFilteredPreviewJobs();
  const eligible = forceDup ? filtered : filtered.filter((j) => previewNewKeys.has(j.jobKey));
  btn.textContent = `🚀 Enviar Filtradas (${eligible.length})`;
  btn.disabled = eligible.length === 0;
}

function renderPreviewJobs() {
  const list = $('preview-jobs-list');
  const filtered = getFilteredPreviewJobs();
  updateFilteredDispatchButton();

  if (filtered.length === 0) {
    list.innerHTML = previewJobs.length
      ? '<div class="hint">Nenhuma vaga bateu com o filtro digitado.</div>'
      : '<div class="hint">Nenhuma prévia carregada ainda. Clique em "🔍 Buscar Prévia (Sem Enviar)".</div>';
    return;
  }

  list.innerHTML = filtered
    .map((j, idx) => {
      const isNew = previewNewKeys.has(j.jobKey);
      const statusBadge = isNew
        ? '<span class="badge badge-new">Nova</span>'
        : '<span class="badge badge-muted">Já vista</span>';
      const bolsaText = j.stipend
        ? esc(j.stipend)
        : '<span style="color:var(--muted);">Não informada na vaga</span>';
      const benefText = j.benefits
        ? esc(j.benefits)
        : '<span style="color:var(--muted);">Não informados</span>';
      return `
        <div class="list-item">
          <div class="list-item-main">
            <div class="list-item-title">
              ${esc(j.title)} <span class="badge">${esc(j.sourceLabel)}</span> ${statusBadge}
            </div>
            <div class="list-item-sub">
              <strong>Cursos:</strong> ${esc((j.displayCourses?.length ? j.displayCourses : j.matchedCourses || []).join(', '))}<br/>
              ${j.company ? `<strong>Empresa:</strong> ${esc(j.company)} • ` : ''}
              <strong>Local:</strong> ${esc(j.locationLabel)} (${esc(j.modality)})
              ${j.schedule ? ` • <strong>Horário:</strong> ${esc(j.schedule)}` : ''}<br/>
              <strong>💰 Bolsa:</strong> ${bolsaText} • <strong>🎁 Benefícios:</strong> ${benefText}
              <br/>${/^https?:\/\//i.test(j.url || '') ? `<a href="${esc(j.url)}" target="_blank" rel="noopener noreferrer">${esc(j.url)}</a>` : `<span>🔗 ${esc(j.url || '')}</span>`}
              <pre id="msg-prev-${idx}" class="hidden" style="background:var(--surface);border:1px solid var(--border);border-radius:6px;padding:8px;margin-top:8px;white-space:pre-wrap;color:var(--text);font-family:inherit;font-size:0.83rem;">${esc(j.whatsappText || '')}</pre>
            </div>
          </div>
          <div class="list-item-actions">
            <button class="btn btn-secondary btn-sm btn-toggle-msg" data-idx="${idx}" type="button">👁️ Msg</button>
            <button class="btn btn-success btn-sm btn-dispatch-one" data-key="${esc(j.jobKey)}">🚀 Enviar</button>
          </div>
        </div>
      `;
    })
    .join('');

  list.querySelectorAll('.btn-toggle-msg').forEach((btn) => {
    btn.addEventListener('click', () => {
      const pre = $(`msg-prev-${btn.dataset.idx}`);
      if (pre) pre.classList.toggle('hidden');
    });
  });

  list.querySelectorAll('.btn-dispatch-one').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const job = previewJobs.find((j) => j.jobKey === btn.dataset.key);
      if (!job) return;
      btn.disabled = true;
      try {
        await api('/api/search/dispatch-one', {
          method: 'POST',
          body: JSON.stringify({ job, force: !previewNewKeys.has(job.jobKey) }),
        });
        previewNewKeys.delete(job.jobKey);
        renderPreviewJobs();
        showToast('Vaga enviada para os canais ativos!');
      } catch (err) {
        showToast(err.message);
      } finally {
        btn.disabled = false;
      }
    });
  });
}

function renderRmsCities(state) {
  const cities = state.presets?.cities || [];
  if (!draftCityIds) {
    draftCityIds = new Set(state.config.search.enabledCityIds || []);
  }
  const container = $('rms-cities-grid');
  container.innerHTML = cities
    .map(
      (c) => `
      <label class="check-chip">
        <input type="checkbox" class="rms-city-cb" value="${esc(c.id)}" ${draftCityIds.has(c.id) ? 'checked' : ''} />
        <span>
          <strong>${esc(c.name)}</strong>
          ${c.isCapital ? '<span class="badge">Capital</span>' : '<span class="badge badge-muted">RMS</span>'}
        </span>
      </label>
    `,
    )
    .join('');

  container.querySelectorAll('.rms-city-cb').forEach((cb) => {
    cb.addEventListener('change', () => {
      if (cb.checked) draftCityIds.add(cb.value);
      else draftCityIds.delete(cb.value);
    });
  });
}

function renderCourseCatalog(state) {
  const courses = state.presets?.courses || [];
  if (!draftCourseIds) {
    draftCourseIds = new Set(state.config.search.enabledCourseIds || []);
  }
  const q = ($('course-filter-input')?.value || '').trim().toLowerCase();
  const levelFilter = $('course-level-filter')?.value || 'all';

  $('courses-selected-count').textContent = String(draftCourseIds.size + draftCustomCourses.length);

  const byCat = new Map();
  for (const c of courses) {
    if (levelFilter !== 'all' && c.level !== levelFilter) continue;
    if (q && !c.name.toLowerCase().includes(q) && !c.category.toLowerCase().includes(q)) continue;
    if (!byCat.has(c.category)) byCat.set(c.category, []);
    byCat.get(c.category).push(c);
  }

  const container = $('courses-catalog');
  if (byCat.size === 0) {
    container.innerHTML = '<p class="hint">Nenhum curso encontrado com esse filtro.</p>';
    return;
  }

  container.innerHTML = [...byCat.entries()]
    .map(
      ([cat, items]) => `
      <div class="course-category">
        <h3>${esc(cat)}</h3>
        <div class="check-grid">
          ${items
            .map(
              (c) => `
            <label class="check-chip">
              <input type="checkbox" class="course-cb" value="${esc(c.id)}" ${draftCourseIds.has(c.id) ? 'checked' : ''} />
              <span>${esc(c.name)}</span>
            </label>
          `,
            )
            .join('')}
        </div>
      </div>
    `,
    )
    .join('');

  container.querySelectorAll('.course-cb').forEach((cb) => {
    cb.addEventListener('change', () => {
      if (cb.checked) draftCourseIds.add(cb.value);
      else draftCourseIds.delete(cb.value);
      $('courses-selected-count').textContent = String(draftCourseIds.size + draftCustomCourses.length);
    });
  });
}

function renderCustomCourses() {
  const box = $('custom-courses-list');
  if (!draftCustomCourses.length) {
    box.innerHTML = '<span class="hint">Nenhum curso personalizado adicionado.</span>';
    return;
  }
  box.innerHTML = draftCustomCourses
    .map(
      (c, idx) => `
      <div class="list-item">
        <div class="list-item-main">
          <div class="list-item-title">${esc(c.name)}</div>
          <div class="list-item-sub">Palavras-chave: ${esc((c.keywords || []).join(', '))}</div>
        </div>
        <button class="btn btn-danger btn-sm btn-del-custom-course" data-idx="${idx}" type="button">Remover</button>
      </div>
    `,
    )
    .join('');

  box.querySelectorAll('.btn-del-custom-course').forEach((btn) => {
    btn.addEventListener('click', () => {
      draftCustomCourses.splice(Number(btn.dataset.idx), 1);
      renderCustomCourses();
      if (currentState) renderCourseCatalog(currentState);
    });
  });
}

function renderWhatsAppTab(state) {
  const wa = state.whatsapp || {};
  $('wa-status-text').textContent = `Status: ${wa.status || 'disconnected'}${wa.phone ? ` (${wa.phone})` : ''}`;
  const errEl = $('wa-error-text');
  if (wa.lastError) {
    errEl.textContent = wa.lastError;
    errEl.classList.remove('hidden');
  } else {
    errEl.classList.add('hidden');
  }

  const qrBox = $('wa-qr-container');
  if (wa.status === 'qr' && wa.qrDataUrl) {
    $('wa-qr-img').src = wa.qrDataUrl;
    qrBox.classList.remove('hidden');
  } else {
    qrBox.classList.add('hidden');
  }

  const list = $('wa-groups-list');
  const targets = state.config.whatsapp?.targets || [];
  if (!targets.length) {
    list.innerHTML = '<div class="hint">Conecte o WhatsApp e clique em "🔄 Atualizar Grupos".</div>';
    return;
  }

  list.innerHTML = targets
    .map(
      (g) => `
      <div class="list-item">
        <div class="list-item-main">
          <div class="list-item-title">${esc(g.name)}</div>
          <div class="list-item-sub">${esc(g.jid)} • ${g.participantsCount ?? '?'} participantes</div>
        </div>
        <div class="list-item-actions">
          <label class="checkbox" style="margin:0;">
            <input type="checkbox" class="wa-target-toggle" data-jid="${esc(g.jid)}" ${g.enabled ? 'checked' : ''} />
            <span>Ativo</span>
          </label>
          <button class="btn btn-secondary btn-sm btn-wa-test" data-jid="${esc(g.jid)}" type="button">Testar</button>
        </div>
      </div>
    `,
    )
    .join('');

  list.querySelectorAll('.wa-target-toggle').forEach((cb) => {
    cb.addEventListener('change', async () => {
      try {
        await api(`/api/whatsapp/targets/${encodeURIComponent(cb.dataset.jid)}`, {
          method: 'PATCH',
          body: JSON.stringify({ enabled: cb.checked }),
        });
        showToast('Grupo WhatsApp atualizado.');
      } catch (err) {
        showToast(err.message);
      }
    });
  });

  list.querySelectorAll('.btn-wa-test').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        await api('/api/whatsapp/test', {
          method: 'POST',
          body: JSON.stringify({ jid: btn.dataset.jid }),
        });
        showToast('Mensagem de teste enviada no WhatsApp!');
      } catch (err) {
        showToast(err.message);
      }
    });
  });
}

function renderTelegramTab(state) {
  const tg = state.telegram || {};
  $('tg-status-text').textContent = tg.running
    ? `Status: Conectado (@${tg.username})`
    : 'Status: Desconectado';
  const errEl = $('tg-error-text');
  if (tg.lastError) {
    errEl.textContent = tg.lastError;
    errEl.classList.remove('hidden');
  } else {
    errEl.classList.add('hidden');
  }

  const list = $('tg-targets-list');
  const targets = state.config.telegram?.targets || [];
  if (!targets.length) {
    list.innerHTML = '<div class="hint">Nenhum canal ou grupo cadastrado ainda.</div>';
    return;
  }

  list.innerHTML = targets
    .map(
      (t) => `
      <div class="list-item">
        <div class="list-item-main">
          <div class="list-item-title">${esc(t.name)} <span class="badge">${esc(t.type)}</span></div>
          <div class="list-item-sub">${esc(t.chatId)}</div>
        </div>
        <div class="list-item-actions">
          <label class="checkbox" style="margin:0;">
            <input type="checkbox" class="tg-target-toggle" data-id="${esc(t.id)}" ${t.enabled ? 'checked' : ''} />
            <span>Ativo</span>
          </label>
          <button class="btn btn-secondary btn-sm btn-tg-test" data-chatid="${esc(t.chatId)}" type="button">Testar</button>
          <button class="btn btn-danger btn-sm btn-tg-del" data-id="${esc(t.id)}" type="button">Excluir</button>
        </div>
      </div>
    `,
    )
    .join('');

  list.querySelectorAll('.tg-target-toggle').forEach((cb) => {
    cb.addEventListener('change', async () => {
      try {
        await api(`/api/telegram/targets/${encodeURIComponent(cb.dataset.id)}`, {
          method: 'PATCH',
          body: JSON.stringify({ enabled: cb.checked }),
        });
        showToast('Destino Telegram atualizado.');
      } catch (err) {
        showToast(err.message);
      }
    });
  });

  list.querySelectorAll('.btn-tg-test').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        await api('/api/telegram/test', {
          method: 'POST',
          body: JSON.stringify({ chatId: btn.dataset.chatid }),
        });
        showToast('Teste enviado para o Telegram!');
      } catch (err) {
        showToast(err.message);
      }
    });
  });

  list.querySelectorAll('.btn-tg-del').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        await api(`/api/telegram/targets/${encodeURIComponent(btn.dataset.id)}`, {
          method: 'DELETE',
        });
        showToast('Destino removido.');
      } catch (err) {
        showToast(err.message);
      }
    });
  });
}

function renderMonitorTab(state) {
  const ub = state.userbot || {};
  $('ub-status-text').textContent = `Status: ${ub.state || 'disconnected'}${ub.username ? ` (@${ub.username})` : ''}`;
  const ubErr = $('ub-error-text');
  if (ub.lastError) {
    ubErr.textContent = ub.lastError;
    ubErr.classList.remove('hidden');
  } else {
    ubErr.classList.add('hidden');
  }
  $('ub-code-box').classList.toggle('hidden', ub.state !== 'awaiting_code');
  $('ub-password-box').classList.toggle('hidden', ub.state !== 'awaiting_password');

  const stats = state.monitorStats || { processed: 0, reposted: 0, ignored: 0 };
  $('mon-stats-box').textContent = `Processadas: ${stats.processed} • Repostadas: ${stats.reposted} • Ignoradas: ${stats.ignored}`;

  const tgList = $('mon-tg-list');
  const tgSources = state.config.monitor?.telegramSources || [];
  tgList.innerHTML = tgSources.length
    ? tgSources
        .map(
          (s) => `
          <div class="list-item">
            <div class="list-item-main">
              <div class="list-item-title">${esc(s.name)}</div>
              <div class="list-item-sub">${esc(s.identifier)}</div>
            </div>
            <div class="list-item-actions">
              <label class="checkbox" style="margin:0;">
                <input type="checkbox" class="mon-tg-toggle" data-id="${esc(s.id)}" data-ident="${esc(s.identifier)}" data-name="${esc(s.name)}" ${s.enabled ? 'checked' : ''} />
                <span>Monitorar</span>
              </label>
              <button class="btn btn-danger btn-sm btn-mon-tg-del" data-id="${esc(s.id)}" type="button">Excluir</button>
            </div>
          </div>
        `,
        )
        .join('')
    : '<div class="hint">Nenhum canal de origem adicionado.</div>';

  tgList.querySelectorAll('.mon-tg-toggle').forEach((cb) => {
    cb.addEventListener('change', async () => {
      try {
        await api('/api/monitor/telegram/sources', {
          method: 'POST',
          body: JSON.stringify({
            id: cb.dataset.id,
            identifier: cb.dataset.ident,
            name: cb.dataset.name,
            enabled: cb.checked,
          }),
        });
      } catch (err) {
        showToast(err.message);
      }
    });
  });

  tgList.querySelectorAll('.btn-mon-tg-del').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        await api(`/api/monitor/telegram/sources/${encodeURIComponent(btn.dataset.id)}`, {
          method: 'DELETE',
        });
      } catch (err) {
        showToast(err.message);
      }
    });
  });

  const waList = $('mon-wa-list');
  const waSources = state.config.monitor?.whatsappSources || [];
  waList.innerHTML = waSources.length
    ? waSources
        .map(
          (g) => `
          <div class="list-item">
            <div class="list-item-main">
              <div class="list-item-title">${esc(g.name)}</div>
              <div class="list-item-sub">${esc(g.jid)}</div>
            </div>
            <label class="checkbox" style="margin:0;">
              <input type="checkbox" class="mon-wa-toggle" data-jid="${esc(g.jid)}" ${g.enabled ? 'checked' : ''} />
              <span>Monitorar</span>
            </label>
          </div>
        `,
        )
        .join('')
    : '<div class="hint">Conecte o WhatsApp e clique em "🔄 Atualizar Grupos".</div>';

  waList.querySelectorAll('.mon-wa-toggle').forEach((cb) => {
    cb.addEventListener('change', async () => {
      try {
        await api(`/api/monitor/whatsapp/sources/${encodeURIComponent(cb.dataset.jid)}`, {
          method: 'PATCH',
          body: JSON.stringify({ enabled: cb.checked }),
        });
      } catch (err) {
        showToast(err.message);
      }
    });
  });
}

function renderEmailPasswordHint(state) {
  const hint = $('src-email-pass-hint');
  const passInput = $('src-email-pass');
  const hasPass = Boolean(state?.config?.search?.sources?.email?.hasPassword);
  if (passInput) {
    passInput.placeholder = hasPass
      ? 'Senha salva (deixe em branco para manter)'
      : 'Senha de App';
  }
  if (hint) {
    hint.textContent = hasPass
      ? '🔐 Senha IMAP já está salva no servidor. Deixe em branco para mantê-la.'
      : '';
  }
}

function renderHistoryTab(state) {
  const ds = state.digestState || {};
  const infoEl = $('digest-last-info');
  if (infoEl) {
    const periodLabel =
      ds.lastPeriod === 'monthly'
        ? 'Mensal'
        : ds.lastPeriod === 'weekly'
          ? 'Semanal'
          : 'Diário';
    infoEl.textContent = ds.lastSentAt
      ? `Último resumo (${periodLabel}): ${formatDateTime(ds.lastSentAt)} • Diário: ${ds.lastDailyDate || '—'} • Semanal: ${ds.lastWeeklyKey || '—'} • Mensal: ${ds.lastMonthlyKey || '—'}`
      : 'Envia automaticamente o consolidado (incluindo vagas manuais postadas nos grupos) por curso, cidade e plataforma no Telegram e WhatsApp (horário de Salvador).';
  }

  const list = $('history-list');
  const items = state.history || [];
  if (!items.length) {
    list.innerHTML = '<div class="hint">Nenhuma vaga disparada ainda.</div>';
    return;
  }

  list.innerHTML = items
    .map((h) => {
      const ok = (h.deliveries || []).filter((d) => d.ok).length;
      const tot = (h.deliveries || []).length;
      return `
        <div class="list-item">
          <div class="list-item-main">
            <div class="list-item-title">${esc(h.title)} <span class="badge">${esc(h.sourceLabel)}</span></div>
            <div class="list-item-sub">
              ${formatDateTime(h.createdAt)} • Cursos: ${esc((h.matchedCourses || []).join(', '))}<br/>
              ${esc(h.locationLabel)} • Envios: ${ok}/${tot}<br/>
              ${/^https?:\/\//i.test(h.url || '') ? `<a href="${esc(h.url)}" target="_blank" rel="noopener noreferrer">${esc(h.url)}</a>` : `<span>🔗 ${esc(h.url || '')}</span>`}
            </div>
          </div>
        </div>
      `;
    })
    .join('');
}

function hydrateFormsOnce(state) {
  if (formsHydrated) return;
  formsHydrated = true;

  const s = state.config.search;
  draftCourseIds = new Set(s.enabledCourseIds || []);
  draftCityIds = new Set(s.enabledCityIds || []);
  draftCustomCourses = structuredClone(s.customCourses || []);

  $('flt-include-remote').checked = Boolean(s.includeRemote);
  $('flt-include-hybrid').checked = Boolean(s.includeHybrid);
  $('flt-custom-cities').value = (s.customCities || []).join(', ');
  $('flt-extra-keywords').value = (s.extraKeywords || []).join(', ');
  $('flt-exclude-keywords').value = (s.excludeKeywords || []).join(', ');

  $('src-scheduler-enabled').checked = Boolean(s.schedulerEnabled);
  $('src-interval-min').value = s.intervalMinutes ?? 60;
  $('src-active-hours-enabled').checked = Boolean(s.activeHoursEnabled);
  $('src-active-start').value = s.activeStartHour ?? 7;
  $('src-active-end').value = s.activeEndHour ?? 22;

  $('src-gupy-enabled').checked = Boolean(s.sources.gupy.enabled);
  $('src-gupy-pages').value = s.sources.gupy.maxPages ?? 4;
  $('src-ciee-enabled').checked = Boolean(s.sources.ciee.enabled);
  $('src-ciee-pages').value = s.sources.ciee.maxPagesPerCity ?? 2;
  $('src-nube-enabled').checked = Boolean(s.sources.nube.enabled);
  $('src-nube-pages').value = s.sources.nube.maxPages ?? 4;
  $('src-nube-details').checked = Boolean(s.sources.nube.fetchDetails);
  $('src-linkedin-enabled').checked = Boolean(s.sources.linkedin.enabled);
  $('src-linkedin-pages').value = s.sources.linkedin.maxPages ?? 2;
  $('src-linkedin-details').checked = Boolean(s.sources.linkedin.fetchDetails);
  $('src-superestagios-enabled').checked = Boolean(s.sources.superestagios?.enabled ?? true);
  $('src-superestagios-superior').checked = Boolean(s.sources.superestagios?.higherEducationOnly ?? true);
  $('src-superestagios-details').checked = Boolean(s.sources.superestagios?.fetchDetails ?? true);
  if ($('src-iel-enabled')) $('src-iel-enabled').checked = Boolean(s.sources.iel?.enabled ?? true);
  if ($('src-iel-pages')) $('src-iel-pages').value = s.sources.iel?.maxPagesPerCity ?? 2;
  if ($('src-iel-superior')) $('src-iel-superior').checked = Boolean(s.sources.iel?.higherEducationOnly ?? true);
  if ($('src-empregare-enabled')) $('src-empregare-enabled').checked = Boolean(s.sources.empregare?.enabled ?? true);
  if ($('src-empregare-pages')) $('src-empregare-pages').value = s.sources.empregare?.maxPages ?? 3;
  if ($('src-empregare-details')) $('src-empregare-details').checked = Boolean(s.sources.empregare?.fetchDetails ?? true);

  $('src-email-enabled').checked = Boolean(s.sources.email.enabled);
  $('src-email-host').value = s.sources.email.host || '';
  $('src-email-port').value = s.sources.email.port || 993;
  $('src-email-user').value = s.sources.email.user || '';
  $('src-email-pass').value = '';
  renderEmailPasswordHint(state);

  $('wa-admins').value = (state.config.whatsapp?.adminPhones || []).join(', ');

  $('tg-token').value = state.config.telegram.botToken || '';
  $('tg-admins').value = (state.config.telegram.adminIds || []).join(', ');

  const m = state.config.monitor;
  $('mon-enabled').checked = Boolean(m.enabled);
  $('mon-filter-courses').checked = Boolean(m.filterByCoursesAndCities);
  $('mon-strip-mentions').checked = Boolean(m.stripSourceMentions);
  $('mon-footer').value = m.appendFooter || '';
  $('mon-ignore').value = (m.ignoreKeywords || []).join(', ');
  $('ub-api-id').value = m.telegramUserbot?.apiId || '';
  $('ub-api-hash').value = m.telegramUserbot?.apiHash || '';

  const d = state.config.dispatch;
  $('disp-template').value = d.template || '';
  $('disp-delay-min').value = d.delayMinMs ?? 3000;
  $('disp-delay-max').value = d.delayMaxMs ?? 7000;
  $('disp-dedup-days').value = d.dedupRetentionDays ?? 45;
  $('disp-max-cycle').value = d.maxJobsPerCycle ?? 15;
  $('disp-tg-label').value = d.telegramLinkLabel || '';
  $('disp-show-missing-bolsa').checked = d.showMissingCompensation !== false;
  $('disp-sending-paused').checked = Boolean(d.sendingPaused);
  if ($('disp-manual-keywords')) {
    $('disp-manual-keywords').value = (d.manualKeywords || []).join(', ');
  }
  if ($('disp-ocr-gemini-key')) $('disp-ocr-gemini-key').value = '';
  if ($('disp-ocr-gemini-model')) {
    $('disp-ocr-gemini-model').value = d.ocr?.geminiModel || 'gemini-2.5-flash';
  }
  if ($('disp-ocr-status')) {
    $('disp-ocr-status').textContent = d.ocr?.hasGeminiApiKey
      ? '✅ Chave Gemini Vision configurada (leitura de imagens ativa).'
      : 'ℹ️ Sem chave Gemini salva — usará tesseract local no Termux se instalado.';
  }

  const dig = state.config.digest || {};
  $('dig-daily-enabled').checked = dig.dailyEnabled !== false;
  $('dig-daily-hour').value = dig.dailyHour ?? 20;
  $('dig-weekly-enabled').checked = dig.weeklyEnabled !== false;
  $('dig-weekly-day').value = String(dig.weeklyDay ?? 0);
  $('dig-weekly-hour').value = dig.weeklyHour ?? 19;
  if ($('dig-monthly-enabled')) $('dig-monthly-enabled').checked = dig.monthlyEnabled !== false;
  if ($('dig-monthly-day')) $('dig-monthly-day').value = dig.monthlyDay ?? 1;
  if ($('dig-monthly-hour')) $('dig-monthly-hour').value = dig.monthlyHour ?? 19;
  $('dig-include-highlights').checked = dig.includeHighlights !== false;
  $('dig-send-zero').checked = Boolean(dig.sendEvenIfZero);

  const web = state.config.web || {};
  $('web-tunnel-autostart').checked = Boolean(web.tunnelAutoStart);
  $('web-public-url').value = web.publicUrl || '';

  renderCustomCourses();
}

function renderState(state) {
  currentState = state;
  hydrateFormsOnce(state);
  renderTopPills(state);
  renderSearchTab(state);
  renderRmsCities(state);
  renderCourseCatalog(state);
  renderWhatsAppTab(state);
  renderTelegramTab(state);
  renderMonitorTab(state);
  renderHistoryTab(state);
  renderTunnelCard(state);
  renderEmailPasswordHint(state);
}

// Actions
$('btn-scan-preview').addEventListener('click', async () => {
  const btn = $('btn-scan-preview');
  btn.disabled = true;
  btn.textContent = '⏳ Buscando prévia...';
  try {
    const res = await api('/api/search/run', {
      method: 'POST',
      body: JSON.stringify({ dryRun: true }),
    });
    previewJobs = res.jobs || [];
    previewNewKeys = new Set(res.newJobKeys || []);
    syncPreviewCourseOptions();
    renderPreviewJobs();
    renderSourcesSummary(res.summary);
    showToast(`Prévia pronta: ${res.summary.totalMatched} vagas compatíveis (${res.summary.totalNew} novas).`);
  } catch (err) {
    showToast(err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = '🔍 Buscar Prévia (Sem Enviar)';
  }
});

$('btn-scan-dispatch').addEventListener('click', async () => {
  const btn = $('btn-scan-dispatch');
  btn.disabled = true;
  try {
    const res = await api('/api/search/run', {
      method: 'POST',
      body: JSON.stringify({ dryRun: false }),
    });
    previewJobs = res.jobs || [];
    previewNewKeys = new Set(res.newJobKeys || []);
    syncPreviewCourseOptions();
    renderPreviewJobs();
    showToast(`Varredura concluída: ${res.dispatchedCount} vaga(s) enviada(s).`);
  } catch (err) {
    showToast(err.message);
  } finally {
    btn.disabled = false;
  }
});

$('btn-scan-baseline').addEventListener('click', async () => {
  const btn = $('btn-scan-baseline');
  btn.disabled = true;
  try {
    const res = await api('/api/search/run', {
      method: 'POST',
      body: JSON.stringify({ baselineOnly: true }),
    });
    showToast(`Baseline salvo! ${res.summary.totalNew} vagas atuais marcadas como já vistas.`);
  } catch (err) {
    showToast(err.message);
  } finally {
    btn.disabled = false;
  }
});

$('btn-toggle-sending').addEventListener('click', async () => {
  const isPaused = Boolean(currentState?.config?.dispatch?.sendingPaused);
  const btn = $('btn-toggle-sending');
  btn.disabled = true;
  try {
    await api(isPaused ? '/api/dispatch/resume' : '/api/dispatch/pause', { method: 'POST' });
    showToast(isPaused ? 'Envios de mensagens retomados!' : 'Envios de mensagens parados imediatamente!');
  } catch (err) {
    showToast(err.message);
  } finally {
    btn.disabled = false;
  }
});

$('preview-filter-text').addEventListener('input', renderPreviewJobs);
$('preview-filter-source').addEventListener('change', renderPreviewJobs);
$('preview-filter-course').addEventListener('change', renderPreviewJobs);
$('preview-force-dup').addEventListener('change', updateFilteredDispatchButton);

$('btn-dispatch-filtered').addEventListener('click', async () => {
  const forceDup = Boolean($('preview-force-dup')?.checked);
  const filtered = getFilteredPreviewJobs();
  const targets = forceDup ? filtered : filtered.filter((j) => previewNewKeys.has(j.jobKey));
  if (!targets.length) {
    showToast('Nenhuma vaga elegível no filtro atual.');
    return;
  }

  const btn = $('btn-dispatch-filtered');
  btn.disabled = true;
  btn.textContent = `⏳ Enviando ${targets.length}...`;
  try {
    const res = await api('/api/search/dispatch-batch', {
      method: 'POST',
      body: JSON.stringify({ jobs: targets, force: forceDup }),
    });
    for (const j of targets) previewNewKeys.delete(j.jobKey);
    renderPreviewJobs();
    if (res.stoppedByPause) {
      showToast(`Envio interrompido: ${res.dispatched} enviada(s) antes de parar.`);
    } else {
      showToast(
        `Lote concluído: ${res.dispatched} enviada(s)${res.duplicates ? `, ${res.duplicates} repetida(s)` : ''}${res.failed ? `, ${res.failed} falha(s)` : ''}.`,
      );
    }
  } catch (err) {
    showToast(err.message);
  } finally {
    updateFilteredDispatchButton();
  }
});
$('course-filter-input').addEventListener('input', () => currentState && renderCourseCatalog(currentState));
$('course-level-filter').addEventListener('change', () => currentState && renderCourseCatalog(currentState));

$('btn-rms-salvador').addEventListener('click', () => {
  draftCityIds = new Set(['salvador']);
  if (currentState) renderRmsCities(currentState);
});

$('btn-rms-main').addEventListener('click', () => {
  const mainIds = (currentState?.presets?.cities || []).filter((c) => c.defaultEnabled).map((c) => c.id);
  draftCityIds = new Set(mainIds);
  if (currentState) renderRmsCities(currentState);
});

$('btn-rms-all').addEventListener('click', () => {
  const allIds = (currentState?.presets?.cities || []).map((c) => c.id);
  draftCityIds = new Set(allIds);
  if (currentState) renderRmsCities(currentState);
});

$('btn-courses-default').addEventListener('click', () => {
  const defIds = (currentState?.presets?.courses || []).filter((c) => c.defaultEnabled).map((c) => c.id);
  draftCourseIds = new Set(defIds);
  if (currentState) renderCourseCatalog(currentState);
});

$('btn-courses-none').addEventListener('click', () => {
  draftCourseIds = new Set();
  if (currentState) renderCourseCatalog(currentState);
});

$('btn-add-custom-course').addEventListener('click', () => {
  const name = $('custom-course-name').value.trim();
  const kws = $('custom-course-keywords').value
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (!name) {
    showToast('Digite o nome do curso personalizado.');
    return;
  }
  draftCustomCourses.push({
    id: `custom_${Date.now()}`,
    name,
    keywords: kws.length ? kws : [name],
  });
  $('custom-course-name').value = '';
  $('custom-course-keywords').value = '';
  renderCustomCourses();
  if (currentState) renderCourseCatalog(currentState);
});

function splitCsv(value) {
  return String(value || '')
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean);
}

$('btn-save-filters').addEventListener('click', async () => {
  try {
    await api('/api/config/search', {
      method: 'POST',
      body: JSON.stringify({
        enabledCourseIds: [...(draftCourseIds || [])],
        customCourses: draftCustomCourses,
        enabledCityIds: [...(draftCityIds || [])],
        customCities: splitCsv($('flt-custom-cities').value),
        includeRemote: $('flt-include-remote').checked,
        includeHybrid: $('flt-include-hybrid').checked,
        extraKeywords: splitCsv($('flt-extra-keywords').value),
        excludeKeywords: splitCsv($('flt-exclude-keywords').value),
      }),
    });
    showToast('Cursos e cidades da RMS salvos!');
  } catch (err) {
    showToast(err.message);
  }
});

$('btn-save-sources').addEventListener('click', async () => {
  try {
    const emailPort = Number($('src-email-port').value) || 993;
    const emailPayload = {
      enabled: $('src-email-enabled').checked,
      host: $('src-email-host').value.trim(),
      port: emailPort,
      secure: emailPort !== 143,
      user: $('src-email-user').value.trim(),
      mailbox: 'INBOX',
      markAsSeen: false,
    };
    const typedPass = $('src-email-pass').value;
    if (typedPass) {
      emailPayload.password = typedPass;
    }

    await api('/api/config/search', {
      method: 'POST',
      body: JSON.stringify({
        schedulerEnabled: $('src-scheduler-enabled').checked,
        intervalMinutes: Number($('src-interval-min').value) || 60,
        activeHoursEnabled: $('src-active-hours-enabled').checked,
        activeStartHour: Number($('src-active-start').value),
        activeEndHour: Number($('src-active-end').value),
        sources: {
          gupy: {
            enabled: $('src-gupy-enabled').checked,
            maxPages: Number($('src-gupy-pages').value) || 4,
          },
          ciee: {
            enabled: $('src-ciee-enabled').checked,
            maxPagesPerCity: Number($('src-ciee-pages').value) || 2,
          },
          nube: {
            enabled: $('src-nube-enabled').checked,
            maxPages: Number($('src-nube-pages').value) || 4,
            fetchDetails: $('src-nube-details').checked,
          },
          linkedin: {
            enabled: $('src-linkedin-enabled').checked,
            maxPages: Number($('src-linkedin-pages').value) || 2,
            fetchDetails: $('src-linkedin-details').checked,
          },
          superestagios: {
            enabled: $('src-superestagios-enabled').checked,
            higherEducationOnly: $('src-superestagios-superior').checked,
            fetchDetails: $('src-superestagios-details').checked,
          },
          iel: {
            enabled: $('src-iel-enabled')?.checked ?? true,
            maxPagesPerCity: Number($('src-iel-pages')?.value) || 2,
            higherEducationOnly: $('src-iel-superior')?.checked ?? true,
          },
          empregare: {
            enabled: $('src-empregare-enabled')?.checked ?? true,
            maxPages: Number($('src-empregare-pages')?.value) || 3,
            fetchDetails: $('src-empregare-details')?.checked ?? true,
          },
          email: emailPayload,
        },
      }),
    });
    $('src-email-pass').value = '';
    showToast('Fontes e agendamento salvos!');
  } catch (err) {
    showToast(err.message);
  }
});

$('btn-test-email')?.addEventListener('click', async () => {
  const btn = $('btn-test-email');
  btn.disabled = true;
  btn.textContent = '⏳ Testando IMAP...';
  try {
    const port = Number($('src-email-port').value) || 993;
    const payload = {
      host: $('src-email-host').value.trim(),
      port,
      secure: port !== 143,
      user: $('src-email-user').value.trim(),
    };
    const typedPass = $('src-email-pass').value;
    if (typedPass) payload.password = typedPass;
    const res = await api('/api/email/test', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    showToast(`IMAP OK! ${res.mailbox} com ${res.totalMessages} mensagem(ns).`);
  } catch (err) {
    showToast(`Falha IMAP: ${err.message}`);
  } finally {
    btn.disabled = false;
    btn.textContent = '🔌 Testar Conexão IMAP';
  }
});

// WhatsApp
$('btn-wa-connect').addEventListener('click', async () => {
  try {
    await api('/api/whatsapp/connect', { method: 'POST' });
    showToast('Iniciando conexão WhatsApp...');
  } catch (err) {
    showToast(err.message);
  }
});

$('btn-wa-disconnect').addEventListener('click', async () => {
  await api('/api/whatsapp/disconnect', { method: 'POST' });
  showToast('WhatsApp pausado.');
});

$('btn-wa-logout').addEventListener('click', async () => {
  await api('/api/whatsapp/logout', { method: 'POST' });
  showToast('Sessão WhatsApp encerrada.');
});

$('btn-wa-sync').addEventListener('click', async () => {
  try {
    await api('/api/whatsapp/sync-groups', { method: 'POST' });
    showToast('Grupos WhatsApp sincronizados!');
  } catch (err) {
    showToast(err.message);
  }
});

$('btn-save-wa-config').addEventListener('click', async () => {
  try {
    await api('/api/config/whatsapp', {
      method: 'POST',
      body: JSON.stringify({ adminPhones: $('wa-admins').value }),
    });
    showToast('Números administradores do WhatsApp salvos!');
  } catch (err) {
    showToast(err.message);
  }
});

// Telegram
$('btn-save-tg').addEventListener('click', async () => {
  try {
    await api('/api/config/telegram', {
      method: 'POST',
      body: JSON.stringify({
        botToken: $('tg-token').value.trim(),
        adminIds: $('tg-admins').value,
      }),
    });
    showToast('Bot Telegram salvo e iniciado!');
  } catch (err) {
    showToast(err.message);
  }
});

$('btn-add-tg-target').addEventListener('click', async () => {
  try {
    await api('/api/telegram/targets', {
      method: 'POST',
      body: JSON.stringify({
        chatId: $('tg-target-chatid').value.trim(),
        name: $('tg-target-name').value.trim(),
      }),
    });
    $('tg-target-chatid').value = '';
    $('tg-target-name').value = '';
    showToast('Destino Telegram adicionado!');
  } catch (err) {
    showToast(err.message);
  }
});

// Monitor
$('btn-save-monitor').addEventListener('click', async () => {
  try {
    await api('/api/monitor/settings', {
      method: 'POST',
      body: JSON.stringify({
        enabled: $('mon-enabled').checked,
        filterByCoursesAndCities: $('mon-filter-courses').checked,
        stripSourceMentions: $('mon-strip-mentions').checked,
        appendFooter: $('mon-footer').value,
        ignoreKeywords: $('mon-ignore').value,
      }),
    });
    showToast('Opções do monitor salvas!');
  } catch (err) {
    showToast(err.message);
  }
});

$('btn-ub-login').addEventListener('click', async () => {
  try {
    await api('/api/monitor/userbot/login', {
      method: 'POST',
      body: JSON.stringify({
        apiId: $('ub-api-id').value.trim(),
        apiHash: $('ub-api-hash').value.trim(),
        phoneNumber: $('ub-phone').value.trim(),
      }),
    });
    showToast('Solicitação enviada ao Telegram...');
  } catch (err) {
    showToast(err.message);
  }
});

$('btn-ub-submit-code').addEventListener('click', async () => {
  try {
    await api('/api/monitor/userbot/code', {
      method: 'POST',
      body: JSON.stringify({ code: $('ub-code').value.trim() }),
    });
    $('ub-code').value = '';
  } catch (err) {
    showToast(err.message);
  }
});

$('btn-ub-submit-password').addEventListener('click', async () => {
  try {
    await api('/api/monitor/userbot/password', {
      method: 'POST',
      body: JSON.stringify({ password: $('ub-password').value }),
    });
    $('ub-password').value = '';
  } catch (err) {
    showToast(err.message);
  }
});

$('btn-ub-disconnect').addEventListener('click', async () => {
  await api('/api/monitor/userbot/disconnect', { method: 'POST' });
});

$('btn-ub-logout').addEventListener('click', async () => {
  await api('/api/monitor/userbot/logout', { method: 'POST' });
});

$('btn-mon-tg-sync').addEventListener('click', async () => {
  try {
    await api('/api/monitor/telegram/sync', { method: 'POST' });
    showToast('Canais do Telegram listados!');
  } catch (err) {
    showToast(err.message);
  }
});

$('btn-mon-tg-add').addEventListener('click', async () => {
  try {
    await api('/api/monitor/telegram/sources', {
      method: 'POST',
      body: JSON.stringify({
        identifier: $('mon-tg-ident').value.trim(),
        name: $('mon-tg-name').value.trim(),
        enabled: true,
      }),
    });
    $('mon-tg-ident').value = '';
    $('mon-tg-name').value = '';
  } catch (err) {
    showToast(err.message);
  }
});

$('btn-mon-wa-sync').addEventListener('click', async () => {
  try {
    await api('/api/whatsapp/sync-groups', { method: 'POST' });
    showToast('Grupos atualizados!');
  } catch (err) {
    showToast(err.message);
  }
});

// Dispatch & History
$('btn-save-dispatch').addEventListener('click', async () => {
  try {
    await api('/api/config/dispatch', {
      method: 'POST',
      body: JSON.stringify({
        template: $('disp-template').value,
        delayMinMs: Number($('disp-delay-min').value),
        delayMaxMs: Number($('disp-delay-max').value),
        dedupRetentionDays: Number($('disp-dedup-days').value),
        maxJobsPerCycle: Number($('disp-max-cycle').value),
        showMissingCompensation: $('disp-show-missing-bolsa').checked,
        sendingPaused: $('disp-sending-paused').checked,
        manualKeywords: splitCsv($('disp-manual-keywords')?.value || ''),
        telegramLinkLabel: $('disp-tg-label').value.trim(),
        ocr: {
          geminiApiKey: $('disp-ocr-gemini-key')?.value.trim() || undefined,
          geminiModel: $('disp-ocr-gemini-model')?.value.trim() || undefined,
        },
      }),
    });
    if ($('disp-ocr-gemini-key')) $('disp-ocr-gemini-key').value = '';
    showToast('Template e opções de disparo salvos!');
  } catch (err) {
    showToast(err.message);
  }
});

$('btn-clear-seen').addEventListener('click', async () => {
  try {
    await api('/api/search/seen/clear', { method: 'POST' });
    showToast('Cache de vagas vistas limpo!');
  } catch (err) {
    showToast(err.message);
  }
});

$('btn-save-manual-keywords')?.addEventListener('click', async () => {
  try {
    await api('/api/config/dispatch', {
      method: 'POST',
      body: JSON.stringify({
        manualKeywords: splitCsv($('disp-manual-keywords')?.value || ''),
      }),
    });
    showToast('Palavras-chave de registro manual salvas!');
  } catch (err) {
    showToast(err.message);
  }
});

// Retroactive Manual Job Import
$('imp-file')?.addEventListener('change', async (ev) => {
  const file = ev.target?.files?.[0];
  if (!file) return;
  try {
    const text = await file.text();
    $('imp-raw-text').value = text;
    showToast(`Arquivo "${file.name}" carregado.`);
  } catch (err) {
    showToast(`Erro ao ler arquivo: ${err.message}`);
  }
});

$('btn-import-manual')?.addEventListener('click', async () => {
  const rawText = ($('imp-raw-text')?.value || '').trim();
  if (!rawText) {
    showToast('Cole o texto ou carregue um arquivo .txt primeiro.');
    return;
  }
  const btn = $('btn-import-manual');
  const out = $('imp-result');
  btn.disabled = true;
  try {
    const res = await api('/api/history/import-manual', {
      method: 'POST',
      body: JSON.stringify({
        rawText,
        channel: $('imp-channel')?.value || 'whatsapp',
      }),
    });
    const msg = `✅ ${res.imported} vaga(s) importada(s) (${res.detected} detectadas, ${res.duplicates} duplicadas ignoradas, ${res.totalMessages} mensagens lidas).`;
    if (out) out.textContent = msg;
    showToast(msg);
  } catch (err) {
    if (out) out.textContent = `❌ ${err.message}`;
    showToast(err.message);
  } finally {
    btn.disabled = false;
  }
});

$('btn-wa-scan-history')?.addEventListener('click', async () => {
  const btn = $('btn-wa-scan-history');
  const out = $('imp-result');
  btn.disabled = true;
  try {
    const res = await api('/api/whatsapp/scan-history', {
      method: 'POST',
      body: JSON.stringify({ count: 50 }),
    });
    const parts = [];
    if (res.requestedGroups?.length) {
      parts.push(`Sincronização solicitada para: ${res.requestedGroups.join(', ')}.`);
    }
    if (res.missingAnchorGroups?.length) {
      parts.push(
        `Sem mensagem recente como âncora em: ${res.missingAnchorGroups.join(', ')} (mande 1 msg no grupo ou importe o .txt).`,
      );
    }
    const msg = parts.join(' ') || 'Nenhum grupo ativo no WhatsApp.';
    if (out) out.textContent = msg;
    showToast(msg);
  } catch (err) {
    if (out) out.textContent = `❌ ${err.message}`;
    showToast(err.message);
  } finally {
    btn.disabled = false;
  }
});

// Digest
async function loadDigestPreview(period) {
  try {
    const res = await api(`/api/digest/preview?period=${encodeURIComponent(period)}`);
    $('digest-preview-box').textContent = res.report?.whatsappText || 'Sem dados.';
  } catch (err) {
    showToast(err.message);
  }
}

async function sendDigestNow(period) {
  try {
    const res = await api('/api/digest/send', {
      method: 'POST',
      body: JSON.stringify({ period, force: true }),
    });
    const okCount = (res.deliveries || []).filter((d) => d.ok).length;
    $('digest-preview-box').textContent = res.report?.whatsappText || '';
    const label = period === 'monthly' ? 'mensal' : period === 'weekly' ? 'semanal' : 'diário';
    showToast(`Resumo ${label} enviado (${okCount} destino(s))!`);
  } catch (err) {
    showToast(err.message);
  }
}

$('btn-digest-preview-daily').addEventListener('click', () => void loadDigestPreview('daily'));
$('btn-digest-preview-weekly').addEventListener('click', () => void loadDigestPreview('weekly'));
$('btn-digest-preview-monthly')?.addEventListener('click', () => void loadDigestPreview('monthly'));
$('btn-digest-send-daily').addEventListener('click', () => void sendDigestNow('daily'));
$('btn-digest-send-weekly').addEventListener('click', () => void sendDigestNow('weekly'));
$('btn-digest-send-monthly')?.addEventListener('click', () => void sendDigestNow('monthly'));
$('btn-save-digest').addEventListener('click', async () => {
  try {
    await api('/api/config/digest', {
      method: 'POST',
      body: JSON.stringify({
        dailyEnabled: $('dig-daily-enabled').checked,
        dailyHour: Number($('dig-daily-hour').value),
        weeklyEnabled: $('dig-weekly-enabled').checked,
        weeklyDay: Number($('dig-weekly-day').value),
        weeklyHour: Number($('dig-weekly-hour').value),
        monthlyEnabled: $('dig-monthly-enabled')?.checked ?? true,
        monthlyDay: Number($('dig-monthly-day')?.value || 1),
        monthlyHour: Number($('dig-monthly-hour')?.value ?? 19),
        includeHighlights: $('dig-include-highlights').checked,
        sendEvenIfZero: $('dig-send-zero').checked,
      }),
    });
    showToast('Configurações de resumo salvas!');
  } catch (err) {
    showToast(err.message);
  }
});

// Remote Tunnel Panel
function renderTunnelCard(state) {
  const t = state.tunnel || {};
  const badge = $('tunnel-status-badge');
  const urlBox = $('tunnel-url-box');
  const errBox = $('tunnel-error-box');
  const copyBtn = $('btn-copy-tunnel-url');
  if (!badge) return;

  if (t.status === 'running') {
    badge.textContent = t.mode === 'token' ? 'Túnel: Online (Fixo)' : 'Túnel: Online';
    badge.className = 'pill pill-ok';
  } else if (t.status === 'starting') {
    badge.textContent = 'Túnel: Abrindo link...';
    badge.className = 'pill pill-warn';
  } else if (t.status === 'error') {
    badge.textContent = 'Túnel: Erro';
    badge.className = 'pill pill-warn';
  } else {
    badge.textContent = 'Túnel: Desligado';
    badge.className = 'pill pill-muted';
  }

  if (t.publicUrl) {
    const passMsg = t.autoPassword
      ? ` • Senha temporária desta sessão: ${t.autoPassword}`
      : state.config.web?.hasPanelPassword
        ? ' • Protegido com sua senha'
        : '';
    urlBox.innerHTML = `Link online: <a href="${esc(t.publicUrl)}" target="_blank" rel="noopener">${esc(t.publicUrl)}</a>${esc(passMsg)}`;
    urlBox.classList.remove('hidden');
    copyBtn?.classList.remove('hidden');
  } else {
    urlBox.classList.add('hidden');
    copyBtn?.classList.add('hidden');
  }

  if (t.lastError) {
    errBox.textContent = t.lastError;
    errBox.classList.remove('hidden');
  } else {
    errBox.classList.add('hidden');
  }
}

$('btn-tunnel-start').addEventListener('click', async () => {
  const btn = $('btn-tunnel-start');
  btn.disabled = true;
  btn.textContent = '⏳ Abrindo túnel...';
  try {
    const res = await api('/api/tunnel/start', { method: 'POST' });
    showToast(res.tunnel?.publicUrl ? `Link online pronto: ${res.tunnel.publicUrl}` : 'Túnel iniciado!');
  } catch (err) {
    showToast(err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = '🌐 Ligar Link Online';
  }
});

$('btn-tunnel-stop').addEventListener('click', async () => {
  await api('/api/tunnel/stop', { method: 'POST' });
  showToast('Túnel online desligado.');
});

$('btn-copy-tunnel-url').addEventListener('click', async () => {
  const url = currentState?.tunnel?.publicUrl;
  if (!url) return;
  await navigator.clipboard.writeText(url);
  showToast('Link online copiado!');
});

$('btn-save-web').addEventListener('click', async () => {
  try {
    const payload = {
      tunnelAutoStart: $('web-tunnel-autostart').checked,
      publicUrl: $('web-public-url').value.trim(),
    };
    const pw = $('web-panel-password').value.trim();
    if (pw) payload.panelPassword = pw;
    const cfToken = $('web-cf-token').value.trim();
    if (cfToken) payload.cloudflaredToken = cfToken;

    await api('/api/config/web', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    $('web-panel-password').value = '';
    $('web-cf-token').value = '';
    showToast('Configurações do painel online salvas!');
  } catch (err) {
    showToast(err.message);
  }
});

// Runtime Logs
function renderRuntimeMetrics(m) {
  if (!m) return;
  $('rt-env-info').textContent = `Node ${m.nodeVersion} • ${m.platform} • Usuário: ${m.user} • Pasta: ${m.cwd}`;
  $('rt-status-pid').textContent = `ONLINE (PID ${m.pid})`;
  $('rt-pm2-meta').textContent = m.pm2?.active ? `PM2: ${m.pm2.name || 'ativo'} (#${m.pm2.pmId})` : 'Execução direta (sem PM2)';
  $('rt-uptime').textContent = formatUptime(m.uptimeSeconds);
  $('rt-restarts').textContent = `Reinícios: ${m.pm2?.restarts ?? 0}`;
  $('rt-cpu').textContent = `${m.cpuPercent}%`;
  $('rt-platform').textContent = m.platform;
  $('rt-mem').textContent = `${m.processMemoryMb} MB`;
  $('rt-heap').textContent = `Heap V8: ${m.heapUsedMb} MB`;
  $('rt-host-ram').textContent = `${m.hostRamPercent}%`;
  $('rt-host-ram-mb').textContent = `${m.hostRamUsedMb} / ${m.hostRamTotalMb} MB`;
  $('rt-mon-counts').textContent = `${currentState?.monitorStats?.reposted ?? 0} reposts / ${currentState?.seenJobsCount ?? 0} dedup`;
  $('rt-next-scan').textContent = `Próxima busca: ${formatDateTime(currentState?.scanner?.nextRunAt)}`;
}

function renderRuntimeLogs() {
  const term = $('rt-log-terminal');
  const q = ($('rt-log-filter')?.value || '').trim().toLowerCase();
  const lvl = $('rt-log-level')?.value || 'all';

  const visible = runtimeLogs.filter((entry) => {
    if (lvl === 'error' && entry.level !== 'error') return false;
    if (lvl === 'warn' && entry.level === 'info') return false;
    if (q && !entry.text.toLowerCase().includes(q)) return false;
    return true;
  });

  if (!visible.length) {
    term.innerHTML = '<div class="log-empty">Nenhum log correspondente.</div>';
    return;
  }

  term.innerHTML = visible
    .map((entry) => {
      const ts = new Date(entry.timestamp).toLocaleTimeString('pt-BR');
      return `
        <div class="log-row">
          <span class="log-ts">${esc(ts)}</span>
          <span class="log-lvl log-lvl-${esc(entry.level)}">${esc(entry.level.toUpperCase())}</span>
          <span class="log-text-${esc(entry.level)}">${esc(entry.text)}</span>
        </div>
      `;
    })
    .join('');

  if (runtimeAutoScroll) {
    term.scrollTop = term.scrollHeight;
  }
}

function ensureRuntimeStream() {
  if (runtimeEventSource) return;
  runtimeEventSource = new EventSource('/api/runtime/events');
  runtimeEventSource.onopen = () => {
    $('rt-stream-badge').textContent = 'Stream: Ao Vivo';
    $('rt-stream-badge').className = 'pill pill-ok';
  };
  runtimeEventSource.onerror = () => {
    $('rt-stream-badge').textContent = 'Stream: Reconectando...';
    $('rt-stream-badge').className = 'pill pill-warn';
  };
  runtimeEventSource.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.type === 'snapshot') {
      runtimeLogs = msg.logs || [];
      renderRuntimeMetrics(msg.metrics);
      renderRuntimeLogs();
    } else if (msg.type === 'log') {
      runtimeLogs.push(msg.entry);
      if (runtimeLogs.length > 250) runtimeLogs.shift();
      renderRuntimeMetrics(msg.metrics);
      renderRuntimeLogs();
    } else if (msg.type === 'metrics') {
      renderRuntimeMetrics(msg.metrics);
    }
  };
}

$('rt-log-filter').addEventListener('input', renderRuntimeLogs);
$('rt-log-level').addEventListener('change', renderRuntimeLogs);
$('btn-rt-scroll').addEventListener('click', () => {
  runtimeAutoScroll = !runtimeAutoScroll;
  $('btn-rt-scroll').textContent = runtimeAutoScroll ? '⏸️ Pausar rolagem' : '▶️ Retomar rolagem';
});
$('btn-rt-copy').addEventListener('click', async () => {
  await navigator.clipboard.writeText(runtimeLogs.map((l) => `[${l.timestamp}] [${l.level}] ${l.text}`).join('\n'));
  showToast('Logs copiados!');
});
$('btn-rt-clear').addEventListener('click', async () => {
  await api('/api/runtime/logs/clear', { method: 'POST' });
  runtimeLogs = [];
  renderRuntimeLogs();
});
$('btn-rt-restart').addEventListener('click', async () => {
  await api('/api/runtime/restart', { method: 'POST' });
  showToast('Reinício solicitado ao processo!');
});

// Main SSE state stream
function connectStateStream() {
  const es = new EventSource('/api/events');
  es.onmessage = (ev) => {
    const data = JSON.parse(ev.data);
    renderState(data);
  };
  es.onerror = () => {
    setTimeout(connectStateStream, 3000);
    es.close();
  };
}

async function submitPanelLogin() {
  const pw = $('auth-password-input').value;
  const errEl = $('auth-error');
  errEl.classList.add('hidden');
  try {
    await api('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ password: pw }),
    });
    $('auth-overlay').classList.add('hidden');
    $('auth-password-input').value = '';
    await bootDashboard();
  } catch (err) {
    errEl.textContent = err.message;
    errEl.classList.remove('hidden');
  }
}

$('btn-auth-login').addEventListener('click', submitPanelLogin);
$('auth-password-input').addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter') void submitPanelLogin();
});

async function bootDashboard() {
  try {
    const auth = await fetch('/api/auth/status').then((r) => r.json());
    if (auth.protected && !auth.authenticated) {
      $('auth-overlay').classList.remove('hidden');
      return;
    }
  } catch {
    // Proceed normally if auth check unavailable
  }

  fetch('/api/state')
    .then(async (r) => {
      if (r.status === 401) {
        $('auth-overlay').classList.remove('hidden');
        return null;
      }
      return r.json();
    })
    .then((data) => {
      if (data) renderState(data);
    })
    .catch(() => {});
  connectStateStream();
}

void bootDashboard();
