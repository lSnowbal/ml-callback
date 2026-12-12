// ML Auto Sender — Web Edition
// Single-page app talking to the Cloudflare Worker

(() => {
  'use strict';

  const DEFAULT_WORKER = 'https://crimson-heart-bac6.michaelvmardegam.workers.dev';
  const PANEL_VERSION = '6.42';
  // v6.40: the product name in one place (rename: here, in the worker and in the agent)
  const APP_NAME = 'ML Auto Sender';
  document.querySelectorAll('[data-app-name]').forEach(n => { n.textContent = APP_NAME; });
  document.title = APP_NAME;

  // ─── State ───────────────────────────────────────────────────────
  const state = {
    worker: '', secret: '',
    status: null,
    products: [],
    orders: [],
    fails: [],
    templates: {},
    currentScreen: 'dashboard',
    selectedProductId: null,
    pollHandle: null,
    chart: null,
    msgsToday: 0,
  };

  // ─── DOM helpers ────────────────────────────────────────────────
  const $ = id => document.getElementById(id);
  const $$ = sel => document.querySelectorAll(sel);
  // Safe event binding — never throws if element is missing
  const bind = (id, event, fn) => {
    const elem = document.getElementById(id);
    if (!elem) { console.warn(`[bind] #${id} não encontrado — handler ignorado`); return false; }
    elem.addEventListener(event, fn);
    return true;
  };
  const el = (tag, attrs = {}, ...children) => {
    const e = document.createElement(tag);
    for (const k in attrs) {
      if (k === 'class') e.className = attrs[k];
      else if (k === 'html') e.innerHTML = attrs[k];
      else if (k.startsWith('on')) e.addEventListener(k.slice(2), attrs[k]);
      else e.setAttribute(k, attrs[k]);
    }
    children.forEach(c => e.append(c?.nodeType ? c : document.createTextNode(c ?? '')));
    return e;
  };
  // Escape anything that goes into innerHTML (titles, names and errors come
  // from Mercado Livre, buyers or the URL — never trust them as HTML)
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  // CSV cell. Text that a spreadsheet would run as a formula (=, +, -, @ —
  // buyer names and titles come from outside) gets a leading apostrophe.
  const csvCell = v => {
    let t = String(v ?? '');
    if (/^[=+\-@\t\r]/.test(t) && !/^-?\d+([.,]\d+)?$/.test(t)) t = "'" + t;
    return `"${t.replace(/"/g, '""')}"`;
  };

  const VARS_HELP = `<div class="msg-vars muted small">Variáveis: <code>{nome}</code> apelido do comprador · <code>{primeiro_nome}</code> primeiro nome · <code>{key}</code> chave do produto · <code>{pedido}</code> número do pedido · <code>{produto}</code> título do anúncio<br>Até 350 caracteres por mensagem (limite do Mercado Livre) — se passar, o sistema divide em duas automaticamente.</div>`;
  // Live character counter under each message box
  function wireCharCounters(selector, attr) {
    document.querySelectorAll(selector).forEach(ta => {
      const out = document.querySelector(`#modal [data-cc="${ta.getAttribute(attr)}"]`);
      const upd = () => {
        if (!out) return;
        const n = ta.value.length;
        out.textContent = n ? `${n}/350${n > 350 ? ' — será dividida' : ''}` : '';
        out.style.color = n > 350 ? 'var(--warning-text)' : '';
      };
      ta.addEventListener('input', upd); upd();
    });
  }

  // ─── Toast & Modal ──────────────────────────────────────────────
  const toast = (msg, type = 'ok', ms = 3500) => {
    const t = el('div', { class: `toast ${type}` }, msg);
    $('toasts').appendChild(t);
    setTimeout(() => { t.style.opacity = 0; setTimeout(() => t.remove(), 250); }, ms);
  };

  const confirm = (title, body, okLabel = 'Confirmar', danger = false) => new Promise(resolve => {
    $('modal-title').textContent = title;
    $('modal-body').textContent = body;
    $('modal-actions').innerHTML = '';
    const cancel = el('button', { class: 'btn ghost', onclick: () => { $('modal').classList.add('hidden'); resolve(false); } }, 'Cancelar');
    const ok = el('button', { class: `btn ${danger ? 'red' : 'blue'}`, onclick: () => { $('modal').classList.add('hidden'); resolve(true); } }, okLabel);
    $('modal-actions').append(cancel, ok);
    $('modal').classList.remove('hidden');
  });

  // ─── API helper ─────────────────────────────────────────────────
  const api = async (path, opts = {}) => {
    const url = state.worker.replace(/\/$/, '') + path;
    const headers = { ...(opts.headers || {}) };
    if (path.startsWith('/api/')) headers['X-Secret'] = state.secret;
    if (opts.body && typeof opts.body === 'object' && !(opts.body instanceof FormData)) {
      headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(opts.body);
    }
    try {
      const r = await fetch(url, { ...opts, headers });
      const text = await r.text();
      let data; try { data = JSON.parse(text); } catch { data = { raw: text }; }
      if (!r.ok) {
        const err = new Error(data?.error || data?.message || `HTTP ${r.status}`);
        err.status = r.status; err.data = data;
        throw err;
      }
      return data;
    } catch (e) {
      if (e.status) throw e;
      const err = new Error('Conexão falhou: ' + e.message);
      err.network = true;
      throw err;
    }
  };

  // Files (PDF) from the Worker: same authentication as api()
  const apiFile = async (path, body) => {
    const url = state.worker.replace(/\/$/, '') + path;
    let r;
    try { r = await fetch(url, { method: 'POST', headers: { 'X-Secret': state.secret, 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) }); }
    catch (e) { throw new Error('Conexão falhou: ' + e.message); }
    if (!r.ok) {
      let d = {}; try { d = JSON.parse(await r.text()); } catch { /* não é JSON */ }
      const err = new Error(d.error || `HTTP ${r.status}`); err.status = r.status; throw err;
    }
    const hdr = k => { try { return decodeURIComponent((r.headers && r.headers.get && r.headers.get(k)) || ''); } catch { return ''; } };
    return { blob: await r.blob(), message: hdr('X-Receipt-Message'), file: hdr('X-Receipt-File') };
  };
  const openBlob = (blob, name) => {
    const u = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = u; a.target = '_blank'; a.rel = 'noopener';
    if (name) a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(u), 60000);
  };

  // ─── Back from Mercado Livre (v6.37) ─────────────────────────────
  // "state" = one-time id + the server's address, so a private window (no
  // panel login) can finish adding another account.
  (function oauthReturn() {
    const q = new URLSearchParams(location.search);
    const code = q.get('code'), st = q.get('state') || '';
    if (!code || !st.includes('.')) return;
    history.replaceState({}, '', location.pathname);
    let worker = '';
    try { worker = atob(st.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')); } catch { /* invalid */ }
    let mine = false;
    try { mine = sessionStorage.getItem('mlas_oauth_add') === '1'; sessionStorage.removeItem('mlas_oauth_add'); } catch { /* private mode */ }
    const wrap = el('div', { class: 'oauth-return' });
    const card = el('div', { class: 'block oauth-card' });
    wrap.appendChild(card);
    document.body.appendChild(wrap);
    const close = el('button', { class: 'btn ghost sm', type: 'button', onclick: () => wrap.remove() }, 'Fechar');
    if (!/^https:\/\/[a-z0-9.-]+(:\d+)?$/i.test(worker)) {
      card.append(el('h2', {}, 'Link de autorização inválido'), el('p', { class: 'muted small' }, 'Gere outro no painel: Configurações → Contas → Adicionar outra conta.'), close);
      return;
    }
    const finish = async () => {
      card.innerHTML = '';
      card.append(el('h2', {}, 'Conectando a conta…'), el('p', { class: 'muted small' }, 'Só um instante.'));
      try {
        const res = await fetch(`${worker}/oauth/finish`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code, state: st }) });
        const d = await res.json().catch(() => ({}));
        if (!res.ok || !d.ok) throw new Error(d.error || `HTTP ${res.status}`);
        card.innerHTML = '';
        card.append(el('h2', {}, d.active ? `✓ Autorização renovada${d.name ? `: ${d.name}` : ''}` : `✓ Conta ${d.name || d.seller_id} conectada`),
          el('p', { class: 'muted small' }, d.active ? 'Tudo certo — o envio automático continua com esta conta.'
            : 'Ela já aparece no painel, em Configurações → Contas. A conta ativa não mudou. Se esta for uma janela anônima, pode fechar.'),
          d.active && d.offline_access === false ? el('p', { class: 'small aitpl-warn' }, '⚠ Falta a permissão "offline_access" no DevCenter — sem ela a autorização não se renova sozinha.') : '',
          close);
        if (state.secret) { loadAccounts(); loadHealth?.(); }
      } catch (e) {
        card.innerHTML = '';
        card.append(el('h2', {}, 'Não deu certo'), el('p', { class: 'small' }, e.message), close);
      }
    };
    if (mine) { finish(); return; }
    card.append(el('h2', {}, 'Conectar esta conta do Mercado Livre?'),
      el('p', { class: 'small' }, `Ela vai ser adicionada ao ${APP_NAME} do servidor ${worker.replace(/^https:\/\//, '')}. Confirme só se foi você que pediu, no seu painel.`),
      el('div', { class: 'acc-acts' }, el('button', { class: 'btn green', type: 'button', onclick: finish }, 'Conectar'), close));
  })();

  // ─── Login flow ─────────────────────────────────────────────────
  let stored = null;
  try { stored = JSON.parse(localStorage.getItem('mlas_auth') || 'null'); } catch { /* dado corrompido: pede login */ }
  // the field must hold the saved Worker BEFORE the automatic login reads it
  // (before v6.29 a saved Worker other than the default was ignored on reload)
  const _lw = $('login-worker');
  if (_lw) _lw.value = (stored?.worker) || DEFAULT_WORKER;
  if (stored) {
    state.worker = stored.worker || DEFAULT_WORKER;
    state.secret = stored.secret || '';
    if (state.secret) tryLogin(true);
  }

  bind('login-btn', 'click', () => tryLogin(false));
  bind('login-secret', 'keydown', e => { if (e.key === 'Enter') tryLogin(false); });

  async function tryLogin(silent) {
    const worker = $('login-worker').value.trim() || state.worker || DEFAULT_WORKER;
    const secret = $('login-secret').value.trim() || state.secret;
    if (!secret) { $('login-err').textContent = 'Informe a senha do painel'; return; }
    state.worker = worker; state.secret = secret;

    const btn = $('login-btn'); btn.disabled = true; btn.textContent = 'Verificando…';
    try {
      await api('/api/status');
      localStorage.setItem('mlas_auth', JSON.stringify({ worker, secret }));
      $('login-screen').classList.add('hidden');
      $('app').classList.remove('hidden');
      initApp();
    } catch (e) {
      if (silent) {
        // stored creds invalid — show login
        return;
      }
      // 503: a server without a password yet (v6.40) — its message says how to create one
      $('login-err').textContent = e.status === 401 ? 'Senha incorreta'
        : (e.status === 503 || e.status === 429) ? (e.data?.message || e.message) : (e.message || 'Falha ao conectar');
      btn.disabled = false; btn.textContent = 'Entrar';
    }
  }

  // ─── App init ───────────────────────────────────────────────────
  function initApp() {
    const safe = (label, fn) => {
      try { fn(); }
      catch (e) { console.error(`[initApp] erro em ${label}:`, e); }
    };
    safe('setupNav', setupNav);
    safe('setupConfigSections', setupConfigSections);
    safe('setupHelp', setupHelp);
    safe('setupScreenTabs', setupScreenTabs);
    safe('setupButtonIcons', setupButtonIcons);
    safe('setupTheme', setupTheme);
    safe('setupActions', setupActions);
    safe('setupKeyboard', setupKeyboard);
    safe('setupSidebar', setupSidebar);
    safe('wireSettingsHandlers', wireSettingsHandlers);
    safe('wireBroadcastHandlers', wireBroadcastHandlers);
    safe('wireCreateHandlers', wireCreateHandlers);
    safe('wireAnalyticsHandlers', wireAnalyticsHandlers);
    safe('wireOptimizerHandlers', wireOptimizerHandlers);
    safe('wireSearchHandlers', wireSearchHandlers);
    safe('refresh', refresh);
    safe('startPolling', startPolling);
    safe('registro', regInit);
    safe('dashboard', () => loadDashboard());
    // a new panel published while this tab stays open: checked at start and every 30 min
    safe('panelUpdate', () => {
      setTimeout(panelUpdateCheck, 8000);
      setInterval(() => { if (!document.hidden) panelUpdateCheck(); }, 30 * 60000);
    });
    safe('accent', () => {
      const savedAccent = localStorage.getItem('mlas_accent');
      if (savedAccent) applyAccent(savedAccent);
    });
    safe('handleOAuthCallback', handleOAuthCallback);
  }

  // ─── Configurações: each block opens and closes (v6.38) ─────────
  // The main ones start open; the choice for each block is remembered in this browser.
  const CFG_SECS_KEY = 'mlas_cfg_secs';
  const CFG_OPEN = new Set(['accounts-block', 'ai-block']);
  state.cfgSecs = {};
  // opens Configurações on one section (opening it if closed) and puts the cursor on a field
  function gotoCfg(sec, fieldId) {
    switchScreen('config');
    const set = state.cfgSecs[sec], b = document.querySelector(`.screen[data-screen="config"] [data-sec="${sec}"]`);
    if (set && b?.classList.contains('sec-closed')) set(true);
    setTimeout(() => {
      try { b?.scrollIntoView({ behavior: 'smooth', block: 'start' }); } catch { /* sem rolagem */ }
      const f = fieldId && $(fieldId); if (f) try { f.focus({ preventScroll: true }); } catch { /* sem foco */ }
    }, 60);
  }
  const taxLine = pct => el('div', { class: 'tax-line muted small' },
    `Imposto sobre a venda: ${Number(pct) ? `${String(pct).replace('.', ',')}%` : 'não informado'} — `,
    el('button', { type: 'button', class: 'linklike', onclick: () => gotoCfg('cat-block', 'cat-tax') }, 'mudar em Configurações → Catálogo'));
  function setupConfigSections() {
    const scr = document.querySelector('.screen[data-screen="config"]');
    if (!scr || scr.dataset.secs) return;
    scr.dataset.secs = '1';
    let saved = {};
    try { saved = JSON.parse(localStorage.getItem(CFG_SECS_KEY) || '{}') || {}; } catch { /* dado corrompido: usa o padrão */ }
    const remember = (key, open) => {
      try { const all = JSON.parse(localStorage.getItem(CFG_SECS_KEY) || '{}') || {}; all[key] = open; localStorage.setItem(CFG_SECS_KEY, JSON.stringify(all)); } catch { /* modo privado */ }
    };
    const secs = [];
    const allBtn = $('cfg-all');
    const ICONS = { open: '<svg viewBox="0 0 24 24" aria-hidden="true"><polyline points="7 9 12 4 17 9"/><polyline points="7 15 12 20 17 15"/></svg>',
      close: '<svg viewBox="0 0 24 24" aria-hidden="true"><polyline points="7 4 12 9 17 4"/><polyline points="7 20 12 15 17 20"/></svg>' };
    // the corner button shows what it will do: open all while any section is closed, otherwise close all
    const syncAll = () => {
      if (!allBtn) return;
      const anyClosed = secs.some(x => x.b.classList.contains('sec-closed'));
      const label = anyClosed ? 'Abrir todas as seções' : 'Fechar todas as seções';
      allBtn.innerHTML = anyClosed ? ICONS.open : ICONS.close;
      allBtn.title = label; allBtn.setAttribute('aria-label', label); allBtn.dataset.next = anyClosed ? 'open' : 'close';
    };
    scr.querySelectorAll(':scope > .block').forEach(b => {
      const head = b.querySelector(':scope > .block-head'), h2 = head?.querySelector('h2');
      if (!h2) return;
      const title = h2.textContent.trim();
      const key = b.id || `sec-${title.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}`;
      const body = el('div', { class: 'sec-body', id: `${key}-body` });
      while (head.nextSibling) body.appendChild(head.nextSibling);
      b.appendChild(body);
      const btn = el('button', { type: 'button', class: 'sec-toggle', 'aria-controls': body.id }, el('span', { class: 'sec-chev', 'aria-hidden': 'true' }), title);
      h2.textContent = '';
      h2.appendChild(btn);
      b.classList.add('sec');
      b.dataset.sec = key;
      const set = open => { b.classList.toggle('sec-closed', !open); btn.setAttribute('aria-expanded', String(open)); syncAll(); };
      secs.push({ b, key, set });
      state.cfgSecs[key] = set;
      set(key in saved ? !!saved[key] : CFG_OPEN.has(key));
      btn.addEventListener('click', () => { const open = b.classList.contains('sec-closed'); set(open); remember(key, open); });
      // another button of the header (e.g. "+ Adicionar outra conta") opens the block too — not the "?" of the help
      head.addEventListener('click', e => {
        const other = e.target.closest('button');
        if (other && other !== btn && !other.classList.contains('help-q') && b.classList.contains('sec-closed')) { set(true); remember(key, true); }
      });
    });
    if (allBtn) {
      allBtn.addEventListener('click', () => {
        const open = allBtn.dataset.next === 'open';
        let all = {}; try { all = JSON.parse(localStorage.getItem(CFG_SECS_KEY) || '{}') || {}; } catch { /* corrompido */ }
        for (const x of secs) { x.set(open); all[x.key] = open; }
        try { localStorage.setItem(CFG_SECS_KEY, JSON.stringify(all)); } catch { /* modo privado */ }
        syncAll();
      });
      syncAll();
    }
  }

  // ─── Ajuda: um "?" ao lado das opções (v6.39.1) ──────────────────
  // Any element with data-help="…" gets a small "?" button. Hovering, tapping or
  // reaching it with the keyboard shows the text in one floating bubble (so a
  // scrolling box never cuts it). Works for what JS draws later, too.
  function setupHelp() {
    if (state.helpReady) return;
    state.helpReady = true;
    const tip = el('div', { id: 'help-tip', class: 'help-tip', role: 'tooltip' });
    tip.hidden = true;
    document.body.appendChild(tip);
    let cur = null, pinned = false;
    const CONTROL = /^(BUTTON|INPUT|SELECT|TEXTAREA|A)$/;
    const attach = node => {
      const text = node.getAttribute('data-help');
      if (!text || node.hasAttribute('data-help-on')) return;
      node.setAttribute('data-help-on', '');
      const b = el('button', { type: 'button', class: 'help-q', 'aria-label': `Ajuda: ${text}` }, '?');
      b.helpNode = node;
      // after a button/field; after the text of a label (before its field); else at the end
      const after = CONTROL.test(node.tagName) || node.getAttribute('data-help-pos') === 'after';
      const field = after ? null : [...node.children].find(c => /^(INPUT|SELECT|TEXTAREA)$/.test(c.tagName));
      if (after) {
        node.insertAdjacentElement('afterend', b);
        b.classList.add('after');
        // in a toolbar the gap would push it away from its button: keep it close
        const ps = node.parentElement ? getComputedStyle(node.parentElement) : null;
        const gap = ps && /flex|grid/.test(ps.display) ? parseFloat(ps.columnGap) || 0 : 0;
        if (gap > 5) b.style.marginLeft = `${5 - gap}px`;
      } else if (field) node.insertBefore(b, field);
      else node.appendChild(b);
    };
    const scan = root => {
      if (!root || root.nodeType !== 1) return;
      if (root.hasAttribute('data-help')) attach(root);
      root.querySelectorAll('[data-help]:not([data-help-on])').forEach(attach);
    };
    const hide = () => { if (cur) cur.classList.remove('on'); cur = null; pinned = false; tip.hidden = true; };
    const show = (b, pin) => {
      if (cur && cur !== b) cur.classList.remove('on');
      cur = b; pinned = !!pin; b.classList.add('on');
      tip.textContent = b.helpNode?.getAttribute('data-help') || '';
      tip.hidden = false;
      // above the "?" — below when there is no room — always inside the window
      const r = b.getBoundingClientRect(), m = 8, tw = tip.offsetWidth, th = tip.offsetHeight;
      const left = Math.max(m, Math.min(window.innerWidth - tw - m, r.left + r.width / 2 - tw / 2));
      let top = r.top - th - 8;
      if (top < m) top = Math.max(m, Math.min(r.bottom + 8, window.innerHeight - th - m));
      tip.style.left = `${Math.round(left)}px`; tip.style.top = `${Math.round(top)}px`;
    };
    document.addEventListener('mouseover', e => { const b = e.target.closest?.('.help-q'); if (b && b !== cur) show(b, false); });
    document.addEventListener('mouseout', e => {
      const b = e.target.closest?.('.help-q');
      if (b && b === cur && !pinned && !b.contains(e.relatedTarget)) hide();
    });
    document.addEventListener('focusin', e => { if (e.target.classList?.contains('help-q') && e.target !== cur) show(e.target, false); });
    document.addEventListener('focusout', e => { if (e.target === cur && !pinned) hide(); });
    // click or tap pins it (a second one closes). Caught before anything else, so
    // it never opens a section, ticks a box or clicks the row underneath.
    document.addEventListener('click', e => {
      const b = e.target.closest?.('.help-q');
      if (b) {
        e.preventDefault(); e.stopPropagation();
        if (cur === b && pinned) hide(); else show(b, true);
        return;
      }
      if (pinned) hide();
    }, true);
    document.addEventListener('keydown', e => { if (e.key === 'Escape' && cur) hide(); });
    window.addEventListener('scroll', () => { if (cur) hide(); }, true);
    window.addEventListener('resize', () => { if (cur) hide(); });
    scan(document.body);
    new MutationObserver(list => {
      for (const m of list) for (const n of m.addedNodes) if (n.nodeType === 1 && n !== tip && !n.classList?.contains('help-q')) scan(n);
    }).observe(document.body, { childList: true, subtree: true });
  }

  // ─── Theme ──────────────────────────────────────────────────────
  // the only theme switch (v6.39.2): it says what it turns on
  function setupTheme() {
    const label = t => { const b = $('theme-toggle'); if (b) b.textContent = t === 'dark' ? '☀ Tema claro' : '🌙 Tema escuro'; };
    const saved = localStorage.getItem('mlas_theme') === 'light' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', saved);
    label(saved);
    bind('theme-toggle', 'click', () => {
      const cur = document.documentElement.getAttribute('data-theme');
      const next = cur === 'dark' ? 'light' : 'dark';
      document.documentElement.setAttribute('data-theme', next);
      try { localStorage.setItem('mlas_theme', next); } catch { /* modo privado */ }
      label(next);
    });
  }

  // ─── Nav ────────────────────────────────────────────────────────
  function setupNav() {
    $$('[data-goto]').forEach(b => b.addEventListener('click', () => switchScreen(b.dataset.goto)));
    $$('.nav-btn').forEach(b => b.addEventListener('click', () => {
      const screen = b.dataset.screen;
      switchScreen(screen);
      if (window.innerWidth <= 768) {
        const sb = $('sidebar');
        if (sb) sb.classList.remove('open');
      }
    }));
  }
  // v6.40: screens that are tabs of another one (the menu went from 16 to 11 items)
  const SCREEN_TABS = {
    pedidos: [['pedidos', 'Pedidos'], ['fila', 'Fila'], ['falhas', 'Falhas'], ['teste', 'Envio manual']],
    criar: [['criar', 'Criar'], ['clonar', 'Clonar']],
    mensagens: [['mensagens', 'Mensagens automáticas'], ['broadcast', 'Mensagem em massa']],
  };
  const SCREEN_PARENT = {};
  for (const [parent, tabs] of Object.entries(SCREEN_TABS)) for (const [k] of tabs) SCREEN_PARENT[k] = parent;
  // ── Ícones dos botões (v6.40): o mesmo conjunto de ícones do menu ──────
  // (Lucide, licença ISC.) Um botão escrito com um emoji no começo ("↻ Atualizar")
  // mostra o ícone de traço equivalente, que segue a cor do botão nos dois temas.
  // O texto continua no botão; emojis sem equivalente ficam como estão.
  const BTN_SVG = {"bell":"<path d=\"M10.268 21a2 2 0 0 0 3.464 0\"/><path d=\"M3.262 15.326A1 1 0 0 0 4 17h16a1 1 0 0 0 .74-1.673C19.41 13.956 18 12.499 18 8A6 6 0 0 0 6 8c0 4.499-1.411 5.956-2.738 7.326\"/>","bot":"<path d=\"M12 8V4H8\"/><rect width=\"16\" height=\"12\" x=\"4\" y=\"8\" rx=\"2\"/><path d=\"M2 14h2\"/><path d=\"M20 14h2\"/><path d=\"M15 13v2\"/><path d=\"M9 13v2\"/>","camera":"<path d=\"M13.997 4a2 2 0 0 1 1.76 1.05l.486.9A2 2 0 0 0 18.003 7H20a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2h1.997a2 2 0 0 0 1.759-1.048l.489-.904A2 2 0 0 1 10.004 4z\"/><circle cx=\"12\" cy=\"13\" r=\"3\"/>","chart-column":"<path d=\"M3 3v16a2 2 0 0 0 2 2h16\"/><path d=\"M18 17V9\"/><path d=\"M13 17V5\"/><path d=\"M8 17v-3\"/>","check":"<path d=\"M20 6 9 17l-5-5\"/>","copy":"<rect width=\"14\" height=\"14\" x=\"8\" y=\"8\" rx=\"2\" ry=\"2\"/><path d=\"M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2\"/>","download":"<path d=\"M12 15V3\"/><path d=\"M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4\"/><path d=\"m7 10 5 5 5-5\"/>","eraser":"<path d=\"M21 21H8a2 2 0 0 1-1.42-.587l-3.994-3.999a2 2 0 0 1 0-2.828l10-10a2 2 0 0 1 2.829 0l5.999 6a2 2 0 0 1 0 2.828L12.834 21\"/><path d=\"m5.082 11.09 8.828 8.828\"/>","eye":"<path d=\"M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0\"/><circle cx=\"12\" cy=\"12\" r=\"3\"/>","file-text":"<path d=\"M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2z\"/><path d=\"M14 2v5a1 1 0 0 0 1 1h5\"/><path d=\"M10 9H8\"/><path d=\"M16 13H8\"/><path d=\"M16 17H8\"/>","files":"<path d=\"M15 2h-4a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2V8\"/><path d=\"M16.706 2.706A2.4 2.4 0 0 0 15 2v5a1 1 0 0 0 1 1h5a2.4 2.4 0 0 0-.706-1.706z\"/><path d=\"M5 7a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h8a2 2 0 0 0 1.732-1\"/>","flask-conical":"<path d=\"M14 2v6a2 2 0 0 0 .245.96l5.51 10.08A2 2 0 0 1 18 22H6a2 2 0 0 1-1.755-2.96l5.51-10.08A2 2 0 0 0 10 8V2\"/><path d=\"M6.453 15h11.094\"/><path d=\"M8.5 2h7\"/>","image":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\" ry=\"2\"/><circle cx=\"9\" cy=\"9\" r=\"2\"/><path d=\"m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21\"/>","key-round":"<path d=\"M2.586 17.414A2 2 0 0 0 2 18.828V21a1 1 0 0 0 1 1h3a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h1a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h.172a2 2 0 0 0 1.414-.586l.814-.814a6.5 6.5 0 1 0-4-4z\"/><circle cx=\"16.5\" cy=\"7.5\" r=\".5\" fill=\"currentColor\"/>","link":"<path d=\"m11 6 1.5-1.5a5 5 0 0 1 8.415 3.51A5 5 0 0 1 19.5 11.5L18 13\"/><path d=\"m13 18-1.5 1.5a5 5 0 0 1-8.415-3.51A5 5 0 0 1 4.5 12.5L6 11\"/><path d=\"m9 15 6-6\"/>","lock":"<rect width=\"18\" height=\"11\" x=\"3\" y=\"11\" rx=\"2\" ry=\"2\"/><path d=\"M7 11V7a5 5 0 0 1 10 0v4\"/>","lock-keyhole":"<circle cx=\"12\" cy=\"16\" r=\"1\"/><rect x=\"3\" y=\"10\" width=\"18\" height=\"12\" rx=\"2\"/><path d=\"M7 10V7a5 5 0 0 1 10 0v3\"/>","log-out":"<path d=\"m16 17 5-5-5-5\"/><path d=\"M21 12H9\"/><path d=\"M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4\"/>","megaphone":"<path d=\"M11 6a13 13 0 0 0 8.4-2.8A1 1 0 0 1 21 4v12a1 1 0 0 1-1.6.8A13 13 0 0 0 11 14H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2z\"/><path d=\"M6 14a12 12 0 0 0 2.4 7.2 2 2 0 0 0 3.2-2.4A8 8 0 0 1 10 14\"/><path d=\"M8 6v8\"/>","message-circle":"<path d=\"M2.992 16.342a2 2 0 0 1 .094 1.167l-1.065 3.29a1 1 0 0 0 1.236 1.168l3.413-.998a2 2 0 0 1 1.099.092 10 10 0 1 0-4.777-4.719\"/>","moon":"<path d=\"M20.985 12.486a9 9 0 1 1-9.473-9.472c.405-.022.617.46.402.803a6 6 0 0 0 8.268 8.268c.344-.215.825-.004.803.401\"/>","package":"<path d=\"M11 21.73a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73z\"/><path d=\"M12 22V12\"/><polyline points=\"3.29 7 12 12 20.71 7\"/><path d=\"m7.5 4.27 9 5.15\"/>","pause":"<rect x=\"14\" y=\"3\" width=\"5\" height=\"18\" rx=\"1\"/><rect x=\"5\" y=\"3\" width=\"5\" height=\"18\" rx=\"1\"/>","pencil":"<path d=\"M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z\"/><path d=\"m15 5 4 4\"/>","play":"<path d=\"M5 5a2 2 0 0 1 3.008-1.728l11.997 6.998a2 2 0 0 1 .003 3.458l-12 7A2 2 0 0 1 5 19z\"/>","plus":"<path d=\"M5 12h14\"/><path d=\"M12 5v14\"/>","receipt":"<path d=\"M12 17V7\"/><path d=\"M16 8h-6a2 2 0 0 0 0 4h4a2 2 0 0 1 0 4H8\"/><path d=\"M4 3a1 1 0 0 1 1-1 1.3 1.3 0 0 1 .7.2l.933.6a1.3 1.3 0 0 0 1.4 0l.934-.6a1.3 1.3 0 0 1 1.4 0l.933.6a1.3 1.3 0 0 0 1.4 0l.933-.6a1.3 1.3 0 0 1 1.4 0l.934.6a1.3 1.3 0 0 0 1.4 0l.933-.6A1.3 1.3 0 0 1 19 2a1 1 0 0 1 1 1v18a1 1 0 0 1-1 1 1.3 1.3 0 0 1-.7-.2l-.933-.6a1.3 1.3 0 0 0-1.4 0l-.934.6a1.3 1.3 0 0 1-1.4 0l-.933-.6a1.3 1.3 0 0 0-1.4 0l-.933.6a1.3 1.3 0 0 1-1.4 0l-.934-.6a1.3 1.3 0 0 0-1.4 0l-.933.6a1.3 1.3 0 0 1-.7.2 1 1 0 0 1-1-1z\"/>","refresh-cw":"<path d=\"M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8\"/><path d=\"M21 3v5h-5\"/><path d=\"M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16\"/><path d=\"M8 16H3v5\"/>","repeat":"<path d=\"m17 2 4 4-4 4\"/><path d=\"M3 11v-1a4 4 0 0 1 4-4h14\"/><path d=\"m7 22-4-4 4-4\"/><path d=\"M21 13v1a4 4 0 0 1-4 4H3\"/>","rocket":"<path d=\"M12 15v5s3.03-.55 4-2c1.08-1.62 0-5 0-5\"/><path d=\"M4.5 16.5c-1.5 1.26-2 5-2 5s3.74-.5 5-2c.71-.84.7-2.13-.09-2.91a2.18 2.18 0 0 0-2.91-.09\"/><path d=\"M9 12a22 22 0 0 1 2-3.95A12.88 12.88 0 0 1 22 2c0 2.72-.78 7.5-6 11a22.4 22.4 0 0 1-4 2z\"/><path d=\"M9 12H4s.55-3.03 2-4c1.62-1.08 5 .05 5 .05\"/>","save":"<path d=\"M15.2 3a2 2 0 0 1 1.4.6l3.8 3.8a2 2 0 0 1 .6 1.4V19a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z\"/><path d=\"M17 21v-7a1 1 0 0 0-1-1H8a1 1 0 0 0-1 1v7\"/><path d=\"M7 3v4a1 1 0 0 0 1 1h7\"/>","scroll-text":"<path d=\"M15 12h-5\"/><path d=\"M15 8h-5\"/><path d=\"M19 17V5a2 2 0 0 0-2-2H4\"/><path d=\"M8 21h12a2 2 0 0 0 2-2v-1a1 1 0 0 0-1-1H11a1 1 0 0 0-1 1v1a2 2 0 1 1-4 0V5a2 2 0 1 0-4 0v2a1 1 0 0 0 1 1h3\"/>","search":"<path d=\"m21 21-4.34-4.34\"/><circle cx=\"11\" cy=\"11\" r=\"8\"/>","send":"<path d=\"M10.03 15.76a3 3 0 0 0-1.8-1.8l-5.71-2.08a1 1 0 0 1 .1-1.8l17-7a1 1 0 0 1 1.3 1.3l-7 17a1 1 0 0 1-1.86-.04z\"/><path d=\"M20.7 3.3 9.34 14.66\"/>","settings":"<path d=\"M9.671 4.136a2.34 2.34 0 0 1 4.659 0 2.34 2.34 0 0 0 3.319 1.915 2.34 2.34 0 0 1 2.33 4.033 2.34 2.34 0 0 0 0 3.831 2.34 2.34 0 0 1-2.33 4.033 2.34 2.34 0 0 0-3.319 1.915 2.34 2.34 0 0 1-4.659 0 2.34 2.34 0 0 0-3.32-1.915 2.34 2.34 0 0 1-2.33-4.033 2.34 2.34 0 0 0 0-3.831A2.34 2.34 0 0 1 6.35 6.051a2.34 2.34 0 0 0 3.319-1.915\"/><circle cx=\"12\" cy=\"12\" r=\"3\"/>","signature":"<path d=\"m21 17-2.156-1.868A.5.5 0 0 0 18 15.5v.5a1 1 0 0 1-1 1h-2a1 1 0 0 1-1-1c0-2.545-3.991-3.97-8.5-4a1 1 0 0 0 0 5c4.153 0 4.745-11.295 5.708-13.5a2.5 2.5 0 1 1 3.31 3.284\"/><path d=\"M3 21h18\"/>","sparkles":"<path d=\"M11.017 2.814a1 1 0 0 1 1.966 0l1.051 5.558a2 2 0 0 0 1.594 1.594l5.558 1.051a1 1 0 0 1 0 1.966l-5.558 1.051a2 2 0 0 0-1.594 1.594l-1.051 5.558a1 1 0 0 1-1.966 0l-1.051-5.558a2 2 0 0 0-1.594-1.594l-5.558-1.051a1 1 0 0 1 0-1.966l5.558-1.051a2 2 0 0 0 1.594-1.594z\"/><path d=\"M20 2v4\"/><path d=\"M22 4h-4\"/><circle cx=\"4\" cy=\"20\" r=\"2\"/>","star":"<path d=\"M11.525 2.295a.53.53 0 0 1 .95 0l2.31 4.679a2.12 2.12 0 0 0 1.595 1.16l5.166.756a.53.53 0 0 1 .294.904l-3.736 3.638a2.12 2.12 0 0 0-.611 1.878l.882 5.14a.53.53 0 0 1-.771.56l-4.618-2.428a2.12 2.12 0 0 0-1.973 0L6.396 21.01a.53.53 0 0 1-.77-.56l.881-5.139a2.12 2.12 0 0 0-.611-1.879L2.16 9.795a.53.53 0 0 1 .294-.906l5.165-.755a2.12 2.12 0 0 0 1.597-1.16z\"/>","sun":"<circle cx=\"12\" cy=\"12\" r=\"4\"/><path d=\"M12 2v2\"/><path d=\"M12 20v2\"/><path d=\"m4.93 4.93 1.41 1.41\"/><path d=\"m17.66 17.66 1.41 1.41\"/><path d=\"M2 12h2\"/><path d=\"M20 12h2\"/><path d=\"m6.34 17.66-1.41 1.41\"/><path d=\"m19.07 4.93-1.41 1.41\"/>","tag":"<path d=\"M12.586 2.586A2 2 0 0 0 11.172 2H4a2 2 0 0 0-2 2v7.172a2 2 0 0 0 .586 1.414l8.704 8.704a2.426 2.426 0 0 0 3.42 0l6.58-6.58a2.426 2.426 0 0 0 0-3.42z\"/><circle cx=\"7.5\" cy=\"7.5\" r=\".5\" fill=\"currentColor\"/>","timer":"<line x1=\"10\" x2=\"14\" y1=\"2\" y2=\"2\"/><line x1=\"12\" x2=\"15\" y1=\"14\" y2=\"11\"/><circle cx=\"12\" cy=\"14\" r=\"8\"/>","trash-2":"<path d=\"M10 11v6\"/><path d=\"M14 11v6\"/><path d=\"M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6\"/><path d=\"M3 6h18\"/><path d=\"M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2\"/>","trending-up":"<path d=\"M16 7h6v6\"/><path d=\"m22 7-8.5 8.5-5-5L2 17\"/>","undo-2":"<path d=\"M9 14 4 9l5-5\"/><path d=\"M4 9h10.5a5.5 5.5 0 0 1 5.5 5.5 5.5 5.5 0 0 1-5.5 5.5H11\"/>","upload":"<path d=\"M12 3v12\"/><path d=\"m17 8-5-5-5 5\"/><path d=\"M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4\"/>","x":"<path d=\"M18 6 6 18\"/><path d=\"m6 6 12 12\"/>","square":"<rect width=\"18\" height=\"18\" x=\"3\" y=\"3\" rx=\"2\"/>","rotate-ccw":"<path d=\"M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8\"/><path d=\"M3 3v5h5\"/>","zap":"<path d=\"M15.914 4a1.5 1.5 0 0 0-2.474-1.561l-9 9A1.5 1.5 0 0 0 5.5 14h4.002a.5.5 0 0 1 .471.666L8.086 20a1.5 1.5 0 0 0 2.475 1.56l9-9A1.5 1.5 0 0 0 18.5 10h-3.997a.5.5 0 0 1-.472-.667z\"/>","arrow-left":"<path d=\"m12 19-7-7 7-7\"/><path d=\"M19 12H5\"/>"};
  const BTN_GLYPH = {"↻":"refresh-cw","🔄":"refresh-cw","🔁":"repeat","↓":"download","⬇":"download","📥":"download","↑":"upload","⬆":"upload","📤":"upload","✨":"sparkles","🧪":"flask-conical","▶":"play","⏸":"pause","🔎":"search","🔍":"search","➕":"plus","+":"plus","🔗":"link","📋":"copy","☀":"sun","🌙":"moon","↪":"log-out","📜":"scroll-text","✓":"check","✔":"check","✗":"x","✕":"x","📦":"package","⏱":"timer","⚙":"settings","📄":"file-text","🚀":"rocket","✏":"pencil","📑":"files","🧹":"eraser","📢":"megaphone","📨":"send","🔑":"key-round","💾":"save","🔔":"bell","✍":"signature","👁":"eye","🔒":"lock","🔐":"lock-keyhole","📈":"trending-up","🗑":"trash-2","💬":"message-circle","🤖":"bot","📊":"chart-column","🏷":"tag","🖼":"image","📷":"camera","📸":"camera","🧾":"receipt","↩":"undo-2","⭐":"star","⏹":"square","↺":"rotate-ccw","⚡":"zap","←":"arrow-left"};
  const BTN_GLYPH_RE = new RegExp('^\\s*(' + Object.keys(BTN_GLYPH).map(g => g.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') + ')\\uFE0F?\\s+');
  function btnIcon(name) {
    const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    s.setAttribute('viewBox', '0 0 24 24');
    s.setAttribute('aria-hidden', 'true');
    s.setAttribute('class', 'bi');
    s.setAttribute('data-bi', name);
    s.innerHTML = BTN_SVG[name];
    return s;
  }
  function iconizeButton(b) {
    if (!b || b.classList.contains('nav-btn')) return;
    const first = b.firstChild;
    let name = '';
    if (first && first.nodeType === 3) {
      const m = first.nodeValue.match(BTN_GLYPH_RE);
      if (m) {
        const rest = first.nodeValue.slice(m[0].length);
        if (!rest.trim() && b.childNodes.length === 1) return; // only the symbol: leave it
        name = BTN_GLYPH[m[1]];
        first.nodeValue = rest;
      }
    }
    const cur = [...b.children].find(c => c.tagName.toLowerCase() === 'svg' && c.classList.contains('bi'));
    if (name) {
      b.setAttribute('data-bi', name);
      if (!cur) b.insertBefore(btnIcon(name), b.firstChild);
      else if (cur.getAttribute('data-bi') !== name) cur.replaceWith(btnIcon(name));
    } else if (!cur && b.getAttribute('data-bi') && (b.textContent || '').trim()) {
      // the code swapped the label ("Calculando…" and back): same icon
      b.insertBefore(btnIcon(b.getAttribute('data-bi')), b.firstChild);
    }
  }
  let btnIconsOn = false;
  function setupButtonIcons() {
    if (btnIconsOn || typeof MutationObserver === 'undefined') return;
    btnIconsOn = true;
    const SEL = 'button, .btn';
    const scan = node => {
      if (node.nodeType !== 1) return;
      if (node.matches(SEL)) iconizeButton(node);
      node.querySelectorAll(SEL).forEach(iconizeButton);
    };
    scan(document.body);
    new MutationObserver(list => {
      for (const m of list) {
        const host = (m.type === 'characterData' ? m.target.parentElement : m.target)?.closest?.(SEL);
        if (host) iconizeButton(host);
        if (m.type === 'childList') for (const n of m.addedNodes) scan(n);
      }
    }).observe(document.body, { childList: true, subtree: true, characterData: true });
  }

  function setupScreenTabs() {
    for (const tabs of Object.values(SCREEN_TABS)) {
      for (const [k] of tabs) {
        const sec = document.querySelector(`.screen[data-screen="${k}"]`);
        if (!sec || sec.querySelector(':scope > .screen-tabs')) continue;
        const bar = el('div', { class: 'screen-tabs', role: 'tablist', 'aria-label': tabs[0][1] },
          ...tabs.map(([t, label]) => el('button', { type: 'button', role: 'tab', class: `screen-tab${t === k ? ' active' : ''}`,
            'aria-selected': String(t === k), 'data-goto-screen': t }, label)));
        sec.insertBefore(bar, sec.firstChild);
      }
    }
  }
  function switchScreen(name) {
    state.currentScreen = name;
    const navName = SCREEN_PARENT[name] || name;
    $$('.nav-btn').forEach(b => b.classList.toggle('active', b.dataset.screen === navName));
    $$('.screen').forEach(s => s.classList.toggle('hidden', s.dataset.screen !== name));
    try {
      if (name === 'produtos' && state.products.length === 0) loadProducts();
      else if (name === 'produtos' && !state.catLoading) {
        // v6.41: the catalog chips (ganhando/perdendo, preço para ganhar) older than 10 min are read again
        const old = state.products.filter(p => p.catalog_listing && state.catInfo[p.id] && catOld(state.catInfo[p.id].at)).map(p => p.id);
        if (old.length && old.length <= 40) catLoad(old, false);
      }
      if (name === 'pedidos') loadOrders();
      if (name === 'falhas') loadFails();
      if (name === 'mensagens') { loadTemplates(); loadMessagesScreen(); }
      if (name === 'broadcast') initBroadcast();
      if (name === 'config') initSettings();
      if (SCREEN_PARENT[name] && !document.hidden) try { window.scrollTo(0, 0); } catch { /* jsdom */ }
      if (name === 'estatisticas') initStats();
      if (name === 'fila') loadQueue();
      if (name === 'conversas') { loadInbox(); loadQuestions(); }
      if (name === 'clonar') initCloneSection();
      if (name === 'dashboard') { regInit(); loadDashboard(); }
      if (name === 'chaves') initKeysScreen();
      if (name === 'criar') initCreate();
      if (name === 'catalogo') initCatalogScreen();
      if (name === 'otimizador') initOptimizer();
    } catch (e) { console.error(`[switchScreen ${name}]`, e); }
  }

  // ─── Sidebar mobile ─────────────────────────────────────────────
  function setupSidebar() {
    bind('sidebar-open', 'click', () => {
      const sb = $('sidebar'); if (sb) sb.classList.add('open');
    });
    bind('sidebar-close', 'click', () => {
      const sb = $('sidebar'); if (sb) sb.classList.remove('open');
    });
    bind('logout-btn', 'click', async () => {
      if (await confirm('Sair', 'Deseja sair? Você precisará da chave secreta para entrar de novo.', 'Sair')) {
        localStorage.removeItem('mlas_auth');
        location.reload();
      }
    });
  }

  // ─── Actions wiring ─────────────────────────────────────────────
  function setupActions() {
    bind('refresh-btn', 'click', refresh);
    // v6.40: one switch that shows the state (was two buttons, Ativar and Pausar)
    bind('btn-monitor', 'click', () => toggleMonitoring(!state.monitoring));
    bind('msgs-today', 'click', () => switchScreen('dashboard'));
    // buttons and links that open another screen (or a tab of one)
    document.addEventListener('click', e => {
      const b = e.target.closest?.('[data-goto-screen]');
      if (!b || b.closest('.help-q')) return;
      e.preventDefault();
      switchScreen(b.dataset.gotoScreen);
    });
    bind('btn-checknow', 'click', checkNow);
    bind('btn-zerar', 'click', () => danger('/api/stats/reset', 'Zerar contadores', 'Os contadores serão zerados. Sem efeito nas mensagens.'));
    bind('btn-clearqueue', 'click', () => danger('/api/queue/clear', 'Limpar fila', 'Pedidos pendentes saem da fila e NÃO recebem as mensagens que faltam, nem a confirmação automática. Vendas já confirmadas não são afetadas.'));
    bind('btn-reset', 'click', () => danger('/api/full/reset', 'Reset Total', 'Apaga: contadores, fila, falhas e logs. Credenciais, produtos, mensagens e o histórico de pedidos NÃO são afetados.'));
    bind('btn-clearlog', 'click', () => danger('/api/logs/clear', 'Limpar logs', 'Apaga apenas o histórico de mensagens do log de atividade.'));

    bind('btn-loadprods', 'click', loadProducts);
    bind('btn-prod-csv-export', 'click', exportProductsCSV);
    bind('btn-prod-csv-import', 'click', () => $('prod-csv-file')?.click());
    bind('prod-csv-file', 'change', e => { const f = e.target.files?.[0]; if (f) importProductsCSV(f); e.target.value = ''; });
    $$('[data-reg-tab]').forEach(b => b.addEventListener('click', () => regTab(b.dataset.regTab)));
    bind('btn-act-refresh', 'click', () => actLoad(true));
    bind('btn-act-export', 'click', actExport);
    bind('act-period', 'change', () => actLoad(true));
    ['act-type', 'act-who'].forEach(id => bind(id, 'change', actRender));
    bind('act-search', 'input', () => { clearTimeout(state.actSearchT); state.actSearchT = setTimeout(actRender, 200); });
    // back to a tab left open on the Dashboard: bring the Registro up to date
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && state.currentScreen === 'dashboard' && state.regTab === 'acts' && Date.now() - state.act.at > 60000) actLoad(false);
    });
    bind('btn-log-export', 'click', exportLogs);
    bind('log-search', 'input', renderFullLogs);
    bind('log-filter', 'change', renderFullLogs);
    bind('prod-search', 'input', renderProducts);
    bind('prod-filter', 'change', renderProducts);
    bind('prod-selectall', 'change', e => {
      const rows = document.querySelectorAll('#prod-list .prod-row[data-pid]');
      if (e.target.checked) rows.forEach(r => state.prodSelected.add(r.dataset.pid));
      else rows.forEach(r => state.prodSelected.delete(r.dataset.pid));
      renderProducts();
    });
    bind('btn-bulk-enable', 'click', () => bulkProdToggle(true));
    bind('btn-bulk-disable', 'click', () => bulkProdToggle(false));
    bind('btn-bulk-active', 'click', () => bulkListingStatus('active'));
    bind('btn-bulk-pause', 'click', () => bulkListingStatus('paused'));
    bind('btn-bulk-stock', 'click', bulkEditStock);
    bind('btn-bulk-delay', 'click', bulkEditDelay);
    bind('btn-bulk-clear-prod', 'click', () => { state.prodSelected.clear(); renderProducts(); });

    bind('btn-loadords', 'click', loadOrders);
    bind('ord-search', 'input', renderOrders);
    bind('ord-filter', 'change', renderOrders);
    bind('ord-date-filter', 'change', renderOrders);
    bind('btn-export', 'click', exportOrdersCSV);

    bind('btn-loadfail', 'click', loadFails);
    bind('btn-clearfail', 'click', () => danger('/api/failed_messages/clear', 'Limpar falhas', 'A lista de falhas será zerada.'));

    bind('btn-newtpl', 'click', newTemplate);
    bind('btn-loadmsg', 'click', loadMessagesScreen);
    bind('msg-search', 'input', renderMessagesList);
    bind('msg-filter', 'change', renderMessagesList);
    bind('msg-selectall', 'change', e => {
      const rows = document.querySelectorAll('#msg-prod-list .msg-prod-row[data-pid]');
      if (e.target.checked) rows.forEach(r => state.msgSelected.add(r.dataset.pid));
      else rows.forEach(r => state.msgSelected.delete(r.dataset.pid));
      renderMessagesList();
    });
    bind('btn-bulk-edit', 'click', bulkEditMessages);
    bind('btn-bulk-template', 'click', bulkApplyTemplate);
    bind('btn-bulk-clear', 'click', () => { state.msgSelected.clear(); renderMessagesList(); });

    $$('.tab').forEach(t => t.addEventListener('click', () => {
      $$('.tab').forEach(x => x.classList.remove('active'));
      t.classList.add('active');
      $$('.tab-content').forEach(c => c.classList.toggle('hidden', c.dataset.tab !== t.dataset.tab));
    }));

    bind('btn-testsend', 'click', testSend);
    bind('btn-retry', 'click', retryOrder);
    bind('btn-savecreds', 'click', saveCreds);
    bind('btn-pw-save', 'click', savePassword);
    bind('opt-goto-cfg', 'click', () => gotoCfg('opt-cfg-block'));
    bind('btn-act-keep', 'click', saveActKeep);
    // Note: oauth-link was removed from HTML (replaced by integrated OAuth in Settings)
  }

  async function danger(path, title, body) {
    if (!await confirm(title, body, title, true)) return;
    try { await api(path, { method: 'POST' }); toast('Feito', 'ok'); refresh(); }
    catch (e) { toast(e.message, 'err'); }
  }

  // ─── Keyboard shortcuts ─────────────────────────────────────────
  function setupKeyboard() {
    document.addEventListener('keydown', e => {
      if (e.target.matches('input, textarea')) return;
      if (e.key === '/') { e.preventDefault(); document.querySelector('.screen:not(.hidden) .search')?.focus(); }
      if (e.key === 'r' && !e.ctrlKey && !e.metaKey) { refresh(); }
    });
  }

  // ─── Refresh status & log ───────────────────────────────────────
  // One request brings status, log and new events (was two separate polls).
  async function refresh() {
    try {
      const s = await api(`/api/status?since=${state.lastEventTs || 0}`);
      state.status = s;
      renderStatus(s);
      versionBanner(s.version);
      if (!state.lastEventTs) {
        // first time on this browser: start from "now" (server clock) instead of replaying old events
        state.lastEventTs = s.server_time || Date.now();
        localStorage.setItem('mlas_last_event_ts', String(state.lastEventTs));
      } else if (Array.isArray(s.events) && s.events.length) handleEvents(s.events);
    } catch (e) {
      $('status-text').textContent = e.status === 401 ? 'Senha do painel mudou — entre de novo' : 'Sem conexão com o servidor';
      $('status-dot').className = 'status-dot red';
    }
  }

  // Panel and server out of step: the browser kept an old copy of the panel,
  // or only one of the two was updated. Says which one and how to fix it.
  function versionBanner(server) {
    const box = $('ver-banner');
    if (!box || !server) return;
    const num = v => { const m = String(v || '').match(/^(\d+)\.(\d+)/); return m ? Number(m[1]) * 1000 + Number(m[2]) : 0; };
    const sv = num(server), pv = num(PANEL_VERSION), key = `${server}|${PANEL_VERSION}`;
    let closed = ''; try { closed = sessionStorage.getItem('mlas_ver_banner') || ''; } catch { /* sem storage */ }
    if (!sv || !pv || sv === pv || closed === key) { box.classList.add('hidden'); return; }
    if (box.dataset.key === key && !box.classList.contains('hidden')) return;
    box.dataset.key = key;
    box.innerHTML = '';
    const mac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent || '');
    const msg = sv > pv
      ? [`Este painel está desatualizado (v${PANEL_VERSION}) — o servidor já está na v${server}. `,
        el('b', {}, `Recarregue sem cache: ${mac ? 'Cmd+Shift+R' : 'Ctrl+Shift+R'}.`),
        ' Se o aviso continuar, os arquivos novos do site (index.html, app.js e style.css) ainda não foram enviados ao GitHub.']
      : [`O servidor ainda está na v${server} e este painel já é v${PANEL_VERSION}. `,
        el('b', {}, 'Publique o worker.js novo no Cloudflare'), ' (Workers → seu worker → Editar código → colar → Deploy). Até lá, algumas funções novas não funcionam.'];
    box.append(el('span', { class: 'ver-banner-text' }, '⚠️ ', ...msg));
    if (sv > pv) box.append(el('button', { class: 'btn blue sm', type: 'button', onclick: () => location.replace(`${location.pathname}?r=${Date.now()}`) }, 'Recarregar agora'));
    box.append(el('button', { class: 'icon-btn ver-banner-x', type: 'button', 'aria-label': 'Fechar aviso', title: 'Fechar',
      onclick: () => { try { sessionStorage.setItem('mlas_ver_banner', key); } catch { /* sem storage */ } box.classList.add('hidden'); } }, '✕'));
    box.classList.remove('hidden');
  }

  // A panel-only update (same server version) is noticed too: the index.html
  // published now names another app.js than the one running in this tab (v6.39.2).
  async function panelUpdateCheck() {
    if (!/^https?:$/.test(location.protocol) || state.panelUpdateShown) return;
    const cur = (document.querySelector('script[src*="app.js"]')?.getAttribute('src') || '').match(/[?&]v=([\w.-]+)/)?.[1];
    if (!cur) return;
    let html = '';
    try {
      const r = await fetch(`${location.pathname}?u=${Date.now()}`, { cache: 'no-store' });
      if (!r.ok) return;
      html = await r.text();
    } catch { return; } // offline: try again later
    const pub = html.match(/app\.js\?v=([\w.-]+)/)?.[1];
    if (!pub || pub === cur) return;
    const box = $('panel-update');
    if (!box) return;
    state.panelUpdateShown = true;
    box.innerHTML = '';
    box.append(el('span', { class: 'ver-banner-text' }, '🔄 Há uma versão nova do painel publicada. ', el('b', {}, 'Recarregue para usar.')),
      el('button', { class: 'btn blue sm', type: 'button', onclick: () => location.replace(`${location.pathname}?r=${Date.now()}`) }, 'Recarregar agora'),
      el('button', { class: 'icon-btn ver-banner-x', type: 'button', 'aria-label': 'Fechar aviso', title: 'Fechar', onclick: () => box.classList.add('hidden') }, '✕'));
    box.classList.remove('hidden');
  }

  // Polls every 15 s while the tab is visible and every 60 s in the background
  // (each poll is a Worker request + KV reads on the free plan).
  function startPolling() {
    const schedule = () => {
      clearInterval(state.pollHandle);
      state.pollHandle = setInterval(refresh, document.hidden ? 60000 : 15000);
    };
    document.addEventListener('visibilitychange', () => { schedule(); if (!document.hidden) refresh(); });
    schedule();
  }

  function renderStatus(s) {
    const dot = $('status-dot'); const text = $('status-text');
    // plain words (v6.40): no "token" nor "rate limit" for the seller
    if (!s.token_set) { dot.className = 'status-dot red'; text.textContent = 'Sem conexão com o Mercado Livre'; }
    else if (s.token_problem) { dot.className = 'status-dot red'; text.textContent = 'Conexão com o Mercado Livre expirou'; }
    else if (s.rate_paused) { dot.className = 'status-dot orange'; text.textContent = 'Pausa pedida pelo Mercado Livre'; }
    else if (s.monitoring) { dot.className = 'status-dot green'; text.textContent = 'Envio automático ligado'; }
    else { dot.className = 'status-dot orange'; text.textContent = s.vacation_until ? 'Em férias' : 'Envio automático pausado'; }

    if ($('stat-queue')) $('stat-queue').textContent = s.queue_size ?? 0;
    // the connection or the switch changed: "Precisa de você" follows at once (v6.40)
    const stSig = `${!!s.token_set}|${!!s.token_problem}|${!!s.rate_paused}|${!!s.monitoring}`;
    if (state.statusSig && stSig !== state.statusSig && state.currentScreen === 'dashboard') loadDashboard(true);
    state.statusSig = stSig;
    // the single on/off switch of the first screen
    state.monitoring = !!s.monitoring;
    const sw = $('btn-monitor');
    if (sw) {
      sw.setAttribute('aria-checked', String(state.monitoring));
      sw.classList.toggle('on', state.monitoring);
      $('monitor-label').textContent = state.monitoring ? 'Envio automático ligado' : (s.vacation_until ? 'Em férias (pausado)' : 'Envio automático pausado');
    }

    // Log de atividade (Dashboard → aba ao lado do Registro): comes with every status
    const logs = Array.isArray(s.logs) ? s.logs : [];
    const sig = logs.length + '|' + (logs[0] || '') + '|' + (logs[logs.length - 1] || '');
    if (sig !== state.logSig) { state.logSig = sig; state.fullLogs = logs; renderFullLogs(); }

  }

  async function toggleMonitoring(on) {
    try {
      await api('/api/monitoring', { method: 'POST', body: { enabled: on } });
      toast(on ? 'Envio automático ligado' : 'Envio automático pausado', 'ok');
      refresh();
      loadDashboard(true);
    } catch (e) { toast(e.message, 'err'); }
  }

  async function checkNow() {
    const btn = $('btn-checknow'); if (btn) btn.disabled = true;
    try {
      const r = await api('/api/run', { method: 'POST' });
      if (r.rate_limited) toast('O Mercado Livre pediu uma pausa — tente daqui a alguns minutos', 'warn', 6000);
      else if (r.recovered) toast(`${r.recovered} venda(s) que não tinham chegado foram encontradas e entraram na fila`, 'ok', 6000);
      else toast('Verificado: nenhuma venda perdida. Mensagens da fila saem em até 1 minuto.', 'ok', 5000);
      refresh();
    } catch (e) { toast(e.message, 'err'); }
    finally { if (btn) btn.disabled = false; }
  }

  // ════════════ INÍCIO (v6.40): precisa de você, números, reputação ════════════
  state.dash = { at: 0, timer: null };
  const GO_LABEL = { conversas: 'Responder', falhas: 'Ver e reenviar', chaves: 'Ver chaves', 'config:oauth-block': 'Reconectar', 'config:ai-block': 'Ver a IA', toggle: 'Ligar' };
  async function loadDashboard(fresh = false) {
    clearTimeout(state.dash.timer);
    // every 5 minutes while the first screen is open and the tab is visible
    state.dash.timer = setTimeout(() => { if (state.currentScreen === 'dashboard' && !document.hidden) loadDashboard(); }, 300000);
    let d;
    try { d = await api(`/api/dashboard${fresh ? '?fresh=1' : ''}`); }
    catch (e) {
      if (e.status === 404) { $('attn-block')?.classList.add('hidden'); $('rep-block')?.classList.add('hidden'); return; } // older server
      $('attn-list').innerHTML = ''; $('attn-list').appendChild(el('div', { class: 'muted small' }, `Não deu para carregar agora (${e.message}).`));
      return;
    }
    state.dash.at = Date.now();
    renderAttention(d.attention || []);
    renderDashCards(d);
    renderReputation(d.reputation);
  }
  function renderAttention(list) {
    const box = $('attn-list'); if (!box) return;
    box.innerHTML = '';
    const n = list.filter(x => x.level !== 'info').length;
    const badge = $('msgs-today');
    if (badge) {
      badge.textContent = n ? `${n} ${n > 1 ? 'pendências' : 'pendência'}` : '✓ Em dia';
      badge.classList.toggle('badge-warn', n > 0);
      badge.title = n ? 'O que precisa de você — abrir a tela inicial' : 'Nada pendente';
    }
    $('attn-at').textContent = `atualizado às ${new Date().toTimeString().slice(0, 5)}`;
    if (!list.length) { box.appendChild(el('div', { class: 'attn-ok' }, '✓ Tudo em dia — nada precisa de você agora.')); return; }
    for (const it of list) {
      const row = el('div', { class: `attn-item ${it.level || 'warn'}` },
        el('span', { class: 'attn-dot', 'aria-hidden': 'true' }),
        el('div', { class: 'attn-text' }, it.text,
          it.items?.length > 1 ? el('div', { class: 'muted small' }, it.items.map(x => `${x.title}: ${x.left}`).join(' · ')) : ''));
      if (it.go) {
        const b = el('button', { type: 'button', class: 'btn ghost sm' }, GO_LABEL[it.go] || 'Abrir');
        b.onclick = () => {
          if (it.go === 'toggle') return toggleMonitoring(true);
          if (it.go.startsWith('config:')) return gotoCfg(it.go.slice(7));
          switchScreen(it.go);
        };
        row.appendChild(b);
      }
      box.appendChild(row);
    }
  }
  const pct = (a, b) => b ? `${Math.round(a / b * 100)}%` : '—';
  const fmtMin = m => m == null ? '—' : m < 1 ? 'menos de 1 min' : m < 60 ? `${Math.round(m)} min` : m < 1440 ? `${(m / 60).toFixed(1).replace('.', ',')} h` : `${(m / 1440).toFixed(1).replace('.', ',')} dias`;
  function trend(now, before) {
    if (!before) return '';
    const d = Math.round((now - before) / before * 100);
    if (!d) return ' (igual)';
    return d > 0 ? ` (▲ ${d}%)` : ` (▼ ${-d}%)`;
  }
  function renderDashCards(d) {
    const n = d.nums || {}, w = n.week || {}, t = n.today || {}, p = n.prev || {};
    const set = (id, v) => { const x = $(id); if (x) x.textContent = v; };
    set('dc-orders', d.orders_cut ? `${w.orders}+` : String(w.orders ?? 0));
    set('dc-orders-sub', `hoje ${t.orders ?? 0} · 7 dias antes ${p.orders ?? 0}${trend(w.orders, p.orders)}`);
    set('dc-msgs', String(w.msgs ?? 0));
    set('dc-msgs-sub', `hoje ${t.msgs ?? 0} · vendas confirmadas ${w.confirms ?? 0}`);
    set('dc-answers', String(w.answers ?? 0));
    set('dc-answers-sub', `IA sem edição: ${pct(w.ia_asis || 0, w.answers || 0)} · tempo de resposta: ${fmtMin(w.resp_min)}${w.passed ? ` · ${w.passed} passaram para você` : ''}`);
  }
  const REP_ORDER = ['1_red', '2_orange', '3_yellow', '4_light_green', '5_green'];
  const REP_NAME = { '1_red': 'Vermelha', '2_orange': 'Laranja', '3_yellow': 'Amarela', '4_light_green': 'Verde-claro', '5_green': 'Verde' };
  const LIDER = { platinum: 'MercadoLíder Platinum', gold: 'MercadoLíder Gold', silver: 'MercadoLíder' };
  function renderReputation(r) {
    const box = $('rep-body'); if (!box) return;
    box.innerHTML = '';
    if (!r) { box.appendChild(el('div', { class: 'muted small' }, 'Sem dados de reputação agora (o Mercado Livre não respondeu ou a conta não está conectada).')); return; }
    const lv = r.level_id || '';
    const bar = el('div', { class: 'rep-thermo', role: 'img', 'aria-label': lv ? `Reputação ${REP_NAME[lv] || lv}` : 'Sem reputação ainda' },
      ...REP_ORDER.map((k, i) => el('span', { class: `rep-seg lv${i + 1}${k === lv ? ' on' : ''}`, title: REP_NAME[k] })));
    box.appendChild(bar);
    box.appendChild(el('div', { class: 'rep-title' }, lv ? `Reputação ${REP_NAME[lv] || lv}` : 'Sem reputação ainda (poucas vendas)',
      r.power_seller_status && LIDER[r.power_seller_status] ? el('span', { class: 'rep-lider' }, ` · ${LIDER[r.power_seller_status]}`) : ''));
    const rate = m => m && typeof m.rate === 'number' ? `${(m.rate * 100).toFixed(2).replace('.', ',')}%` : '—';
    const per = String(r.claims?.period || r.sales?.period || '').match(/(\d+)\s*(day|days|month|months)/i);
    const rows = [['Reclamações', r.claims], ['Cancelamentos', r.cancellations], ['Atrasos no envio', r.delayed], ['Mediações', r.mediations]];
    box.appendChild(el('div', { class: 'rep-grid' }, ...rows.map(([k, m]) => el('div', { class: 'rep-m' }, el('span', { class: 'muted small' }, k), el('strong', {}, rate(m))))));
    box.appendChild(el('div', { class: 'muted small rep-foot' }, `${r.sales?.completed ?? 0} vendas concluídas${per ? ` nos últimos ${per[1]} ${/month/i.test(per[2]) ? 'meses' : 'dias'}` : ''} · conta inteira, segundo o Mercado Livre`));
  }

  // ─── Products ───────────────────────────────────────────────────
  // ─── Products screen — multi-select with bulk actions ───────────
  state.prodSelected = new Set();

  async function loadProducts(opts = {}) {
    $('prod-list').innerHTML = '<div class="muted small" style="padding:24px;text-align:center">Carregando…</div>';
    try {
      state.products = await api('/api/products');
      renderProducts();
      // catalog listings: their price-to-win is fetched now when there are few of them
      const cat = state.products.filter(p => p.catalog_listing).map(p => p.id).filter(id => !state.catInfo[id]);
      if (!opts.noCatalog && cat.length && cat.length <= 40) catLoad(cat, false);
    } catch (e) { toast(e.message, 'err'); }
  }

  function renderProducts() {
    const q = ($('prod-search').value || '').toLowerCase();
    const filter = $('prod-filter').value;
    const list = $('prod-list');
    const keepScroll = list.scrollTop;
    list.innerHTML = '';
    catBar();
    if ((filter === 'catalog' || filter === 'catalog_losing') && !state.catLoading) {
      const missing = state.products.filter(p => p.catalog_listing && !state.catInfo[p.id]).map(p => p.id);
      if (missing.length) setTimeout(() => catLoad(missing, false), 0);
    }

    const filtered = state.products.filter(p => {
      if (q && !`${p.title || ''}${p.id}`.toLowerCase().includes(q)) return false;
      if (filter === 'enabled' && !p.enabled) return false;
      if (filter === 'disabled' && p.enabled) return false;
      if (filter === 'active' && p.listing_status !== 'active') return false;
      if (filter === 'paused' && p.listing_status !== 'paused') return false;
      if (filter === 'low' && (typeof p.available_quantity !== 'number' || p.available_quantity > 5)) return false;
      if (filter === 'catalog' && !p.catalog_listing) return false;
      if (filter === 'catalog_losing' && !(p.catalog_listing && state.catInfo[p.id]?.status === 'competing')) return false;
      return true;
    });

    $('prod-count').textContent = `${filtered.length} de ${state.products.length}`;

    if (filtered.length === 0) {
      list.innerHTML = '<div class="muted small" style="padding:24px;text-align:center">Nenhum produto corresponde aos filtros.</div>';
      updateProdBulkBar();
      return;
    }

    filtered.forEach(p => list.appendChild(productCard(p)));
    list.scrollTop = keepScroll;
    updateProdBulkBar();
  }

  function productCard(p) {
    const row = el('div', { class: 'msg-prod-row prod-row' + (p.enabled ? ' enabled' : '') + (state.prodSelected.has(p.id) ? ' selected' : ''), 'data-pid': p.id });

    const cb = el('input', { type: 'checkbox' });
    cb.checked = state.prodSelected.has(p.id);
    cb.onchange = e => {
      e.stopPropagation();
      if (cb.checked) state.prodSelected.add(p.id); else state.prodSelected.delete(p.id);
      row.classList.toggle('selected', cb.checked);
      updateProdBulkBar();
    };

    const toggle = el('button', {
      class: 'prod-toggle' + (p.enabled ? ' on' : ''),
      title: p.enabled ? 'Habilitado no app — clique pra desabilitar' : 'Desabilitado — clique pra habilitar'
    });
    toggle.onclick = e => { e.stopPropagation(); toggleProduct(p, !p.enabled); };

    const info = el('div', { class: 'msg-prod-info' });
    info.appendChild(el('div', { class: 'msg-prod-title' }, p.title || p.id));
    const meta = el('div', { class: 'msg-prod-meta' });
    meta.appendChild(el('span', {}, p.id));
    meta.appendChild(el('span', { class: 'tag ' + (p.listing_status === 'active' ? 'done' : 'pending') },
      p.listing_status === 'active' ? '● Ativo no ML' : '⏸ Pausado no ML'));
    const stockClass = (typeof p.available_quantity === 'number' && p.available_quantity <= 5) ? 'tag fail' : '';
    meta.appendChild(el('span', { class: stockClass }, `📦 ${p.available_quantity}`));
    if (p.product_key) meta.appendChild(el('span', {}, `🔑 ${p.product_key}`));
    meta.appendChild(el('span', {}, `⏱ ${p.delay_min}-${p.delay_max}s`));
    if (p.catalog_listing) {
      const badge = catBadge(p);
      badge.classList.add('cat-click');
      badge.addEventListener('click', e => { e.stopPropagation(); openCatalog(p); });
      meta.appendChild(badge);
      const cs = state.catSettings[p.id] || { cat_min: p.cat_min, cat_auto: p.cat_auto };
      if (cs.cat_min) meta.appendChild(el('span', { title: 'Preço mínimo no catálogo' }, `mín. ${catBrl(cs.cat_min)}${cs.cat_auto ? ' · auto' : ''}`));
    }
    info.appendChild(meta);

    const editBtn = el('button', { class: 'btn ghost sm', onclick: e => { e.stopPropagation(); editProduct(p); }, title: 'Configurar' }, '⚙');

    row.addEventListener('click', e => { if (e.target !== cb) cb.click(); });
    const acts = el('div', { class: 'prod-acts' });
    if (p.catalog_listing) acts.appendChild(el('button', { class: 'btn ghost sm', onclick: e => { e.stopPropagation(); openCatalog(p); }, title: 'Catálogo: preço para ganhar' }, '🏷'));
    acts.appendChild(editBtn);
    row.append(cb, toggle, info, acts);
    return row;
  }

  function updateProdBulkBar() {
    const n = state.prodSelected.size;
    $('prod-selected-count').textContent = n;
    const has = n > 0;
    ['btn-bulk-enable','btn-bulk-disable','btn-bulk-active','btn-bulk-pause','btn-bulk-stock','btn-bulk-delay','btn-bulk-clear-prod']
      .forEach(id => $(id).disabled = !has);
    const visibleIds = Array.from(document.querySelectorAll('#prod-list .prod-row[data-pid]'));
    const allChecked = visibleIds.length > 0 && visibleIds.every(r => state.prodSelected.has(r.dataset.pid));
    const anyChecked = visibleIds.some(r => state.prodSelected.has(r.dataset.pid));
    const sa = $('prod-selectall');
    sa.checked = allChecked;
    sa.indeterminate = anyChecked && !allChecked;
  }

  // Only the changed field is sent — the Worker merges, so key-stock settings
  // configured in "Chaves" are never wiped by a toggle.
  async function toggleProduct(p, enabled) {
    try {
      await api('/api/product', { method: 'POST', body: { item_id: p.id, enabled, title: p.title || '' } });
      p.enabled = enabled;
      renderProducts();
      toast(`${enabled ? '✓ Habilitado' : '✗ Desabilitado'}: ${(p.title || p.id).slice(0, 40)}`, 'ok');
    } catch (e) { toast(e.message, 'err'); }
  }

  async function editProduct(p) {
    $('modal-title').textContent = 'Configurar Produto';
    // the key is set in one place only — the Chaves screen (v6.39.2); here it is just shown
    const mode = p.key_mode || 'fixed';
    const keyNow = mode === 'pool' ? 'Estoque de chaves — uma diferente por venda'
      : mode === 'rotate' ? 'Rotativa — troca sozinha depois de um período ou de algumas vendas'
      : p.product_key ? `🔑 ${p.product_key}` : 'Nenhuma chave definida';
    $('modal-body').innerHTML = `
      <div class="muted small" style="margin-bottom:12px">${esc(p.title || p.id)}</div>
      <div class="form-grid">
        <div class="m-key-ro"><span class="m-key-lbl" data-help="A chave que entra no lugar de {key} nas mensagens automáticas. Ela é definida na tela Chaves: fixa (a mesma em toda venda), rotativa ou estoque (uma diferente por venda).">Chave/Serial <span class="muted small">(usada na variável {key})</span></span>
          <div class="m-key-row"><span class="m-key-val${mode === 'fixed' && !p.product_key ? ' muted' : ''}" id="m-key-val"></span><button type="button" class="btn dark sm" id="m-key-go">${mode === 'fixed' && !p.product_key ? 'Definir' : 'Mudar'} na tela Chaves</button></div></div>
        <label data-help="Quantidade disponível no anúncio do Mercado Livre. Mudar aqui e salvar muda o estoque do anúncio lá.">Estoque atual<input id="m-stock" type="number" value="${typeof p.available_quantity === 'number' ? p.available_quantity : 0}" min="0"></label>
        <label data-help="Tempo de espera entre uma mensagem automática e a próxima da mesma venda. O sistema sorteia um valor entre o mínimo e o máximo, para não parecer robô.">Intervalo mínimo entre mensagens (segundos)<input type="number" id="m-min" value="${Number(p.delay_min) || 15}" min="0"></label>
        <label>Intervalo máximo entre mensagens (segundos)<input type="number" id="m-max" value="${Number(p.delay_max) || 45}" min="0"></label>
        <div class="muted small">As mensagens saem no ciclo de 1 minuto do sistema: intervalos menores que 60 s viram ~1 minuto.</div>
      </div>
    `;
    $('m-key-val').textContent = keyNow; // as text: a key can hold any character
    $('m-key-go').onclick = () => { $('modal').classList.add('hidden'); openKeysFor(p.id); };
    $('modal-actions').innerHTML = '';
    const cancel = el('button', { class: 'btn ghost', onclick: () => $('modal').classList.add('hidden') }, 'Cancelar');
    const save = el('button', { class: 'btn blue', onclick: async () => {
      const newStock = parseInt($('m-stock').value);
      const data = { item_id: p.id, title: p.title || '',
        delay_min: parseInt($('m-min').value) || 15,
        delay_max: parseInt($('m-max').value) || 45 };
      save.disabled = true; save.textContent = 'Salvando…';
      try {
        await api('/api/product', { method: 'POST', body: data });
        // If stock changed, also update on ML
        if (typeof p.available_quantity === 'number' && newStock !== p.available_quantity) {
          try {
            await api('/api/add_stock', { method: 'POST', body: { item_id: p.id, quantity: newStock }});
            p.available_quantity = newStock;
          } catch (e) { toast('Estoque ML: ' + e.message, 'warn'); }
        }
        Object.assign(p, data);
        renderProducts();
        $('modal').classList.add('hidden');
        toast('Atualizado', 'ok');
      } catch (e) { toast(e.message, 'err'); save.disabled = false; save.textContent = 'Salvar'; }
    }}, 'Salvar');
    $('modal-actions').append(cancel, save);
    $('modal').classList.remove('hidden');
  }

  // ─── Bulk product actions ───────────────────────────────────────
  async function bulkProdToggle(enable) {
    const ids = Array.from(state.prodSelected);
    if (!ids.length) return;
    const verb = enable ? 'habilitar' : 'desabilitar';
    if (!await confirm(`${verb.charAt(0).toUpperCase() + verb.slice(1)} ${ids.length} produto(s)`,
      `Vai ${verb} ${ids.length} produto(s) no app (não afeta o anúncio no ML).`, verb.charAt(0).toUpperCase() + verb.slice(1))) return;
    try {
      // one request / one KV write for the whole selection
      await api('/api/products/bulk_update', { method: 'POST', body: { item_ids: ids, patch: { enabled: enable } } });
      ids.forEach(id => { const p = state.products.find(x => x.id === id); if (p) p.enabled = enable; });
      state.prodSelected.clear();
      renderProducts();
      toast(`${enable ? '✓' : '✗'} ${ids.length} produto(s) — ${verb} no app`, 'ok');
    } catch (e) { toast(e.message, 'err'); }
  }

  async function bulkListingStatus(status) {
    const ids = Array.from(state.prodSelected);
    if (!ids.length) return;
    const verb = status === 'active' ? 'ativar no Mercado Livre' : 'pausar no Mercado Livre';
    if (!await confirm(`${verb.charAt(0).toUpperCase() + verb.slice(1)}`,
      `Vai ${verb} ${ids.length} anúncio(s). Isso afeta a visibilidade no ML.`,
      status === 'active' ? 'Ativar' : 'Pausar', status === 'paused')) return;
    let ok = 0, fail = 0;
    for (const id of ids) {
      try {
        await api('/api/toggle_listing', { method: 'POST', body: { item_id: id, status }});
        const p = state.products.find(x => x.id === id);
        if (p) p.listing_status = status;
        ok++;
      } catch { fail++; }
    }
    state.prodSelected.clear();
    renderProducts();
    toast(`${ok} anúncio(s) ${status === 'active' ? 'ativado(s)' : 'pausado(s)'}${fail ? ' · ' + fail + ' falharam' : ''}`, fail ? 'warn' : 'ok');
  }

  function bulkEditStock() {
    const ids = Array.from(state.prodSelected);
    if (!ids.length) return;
    $('modal-title').textContent = `Ajustar Estoque (${ids.length} produto(s))`;
    $('modal-body').innerHTML = `
      <div class="muted small" style="margin-bottom:12px">Define um novo estoque <strong>absoluto</strong> para os produtos selecionados.</div>
      <div class="form-grid">
        <label>Novo estoque<input type="number" id="bulk-stock" value="0" min="0"></label>
      </div>
    `;
    $('modal-actions').innerHTML = '';
    const cancel = el('button', { class: 'btn ghost', onclick: () => $('modal').classList.add('hidden') }, 'Cancelar');
    const apply = el('button', { class: 'btn blue', onclick: async () => {
      const qty = parseInt($('bulk-stock').value);
      if (isNaN(qty) || qty < 0) { toast('Quantidade inválida', 'warn'); return; }
      apply.disabled = true; apply.textContent = 'Atualizando…';
      let ok = 0, fail = 0;
      for (const id of ids) {
        try {
          await api('/api/add_stock', { method: 'POST', body: { item_id: id, quantity: qty }});
          const p = state.products.find(x => x.id === id);
          if (p) p.available_quantity = qty;
          ok++;
        } catch { fail++; }
      }
      $('modal').classList.add('hidden');
      state.prodSelected.clear();
      renderProducts();
      toast(`Estoque atualizado em ${ok}${fail ? ' · ' + fail + ' falharam' : ''}`, fail ? 'warn' : 'ok');
    }}, 'Aplicar');
    $('modal-actions').append(cancel, apply);
    $('modal').classList.remove('hidden');
  }

  function bulkEditDelay() {
    const ids = Array.from(state.prodSelected);
    if (!ids.length) return;
    $('modal-title').textContent = `Ajustar Delay (${ids.length} produto(s))`;
    $('modal-body').innerHTML = `
      <div class="muted small" style="margin-bottom:12px">Intervalo aleatório entre uma mensagem e a próxima. Recomendação: <strong>30-90s</strong>. As mensagens saem no ciclo de 1 minuto, então valores abaixo de 60 s viram ~1 minuto.</div>
      <div class="form-grid">
        <label>Mínimo (segundos)<input type="number" id="bulk-min" value="30" min="0"></label>
        <label>Máximo (segundos)<input type="number" id="bulk-max" value="90" min="0"></label>
      </div>
    `;
    $('modal-actions').innerHTML = '';
    const cancel = el('button', { class: 'btn ghost', onclick: () => $('modal').classList.add('hidden') }, 'Cancelar');
    const apply = el('button', { class: 'btn blue', onclick: async () => {
      const dmin = Math.max(0, parseInt($('bulk-min').value) || 0);
      const dmax = Math.max(dmin, parseInt($('bulk-max').value) || dmin);
      apply.disabled = true; apply.textContent = 'Atualizando…';
      try {
        await api('/api/products/bulk_update', { method: 'POST', body: { item_ids: ids, patch: { delay_min: dmin, delay_max: dmax } } });
        ids.forEach(id => { const p = state.products.find(x => x.id === id); if (p) { p.delay_min = dmin; p.delay_max = dmax; } });
        $('modal').classList.add('hidden');
        state.prodSelected.clear();
        renderProducts();
        toast(`Intervalo atualizado em ${ids.length} produto(s)`, 'ok');
      } catch (e) { toast(e.message, 'err'); apply.disabled = false; apply.textContent = 'Aplicar'; }
    }}, 'Aplicar');
    $('modal-actions').append(cancel, apply);
    $('modal').classList.remove('hidden');
  }

  // (Templates library functions are defined once, further below.)

  // ─── Messages screen — multi-select with bulk edit ──────────────
  // state.allMessages: { item_id: [m1, m2, m3, m4] } cache
  // state.msgSelected: Set<item_id> currently selected
  state.allMessages = {};
  state.msgSelected = new Set();

  async function loadMessagesScreen() {
    const list = $('msg-prod-list');
    list.innerHTML = '<div class="muted small" style="padding:24px;text-align:center">Carregando produtos e mensagens…</div>';

    // Make sure products are loaded
    if (!state.products.length) {
      try { state.products = await api('/api/products'); } catch (e) { toast(e.message, 'err'); return; }
    }

    // All messages in ONE request (was one request per listing)
    await loadAllMessages();
    renderMessagesList();
  }

  async function loadAllMessages() {
    try { state.allMessages = await api('/api/messages/all') || {}; }
    catch (e) { toast(e.message, 'err'); }
    return state.allMessages;
  }

  function renderMessagesList() {
    const q = ($('msg-search').value || '').toLowerCase();
    const filter = $('msg-filter').value;
    const list = $('msg-prod-list');
    list.innerHTML = '';

    const filtered = state.products.filter(p => {
      if (q && !`${p.id}${p.title}`.toLowerCase().includes(q)) return false;
      if (filter === 'enabled' && !p.enabled) return false;
      const msgs = state.allMessages[p.id] || ['','','','',];
      const filledCount = msgs.filter(m => (m || '').trim()).length;
      if (filter === 'with-msg' && filledCount === 0) return false;
      if (filter === 'without-msg' && filledCount > 0) return false;
      return true;
    });

    $('msg-count').textContent = `${filtered.length} de ${state.products.length}`;

    if (filtered.length === 0) {
      list.innerHTML = '<div class="muted small" style="padding:24px;text-align:center">Nenhum produto corresponde aos filtros.</div>';
      updateBulkBar();
      return;
    }

    filtered.forEach(p => {
      const msgs = state.allMessages[p.id] || ['','','','',];
      const filled = msgs.filter(m => (m || '').trim()).length;
      const row = el('div', { class: 'msg-prod-row' + (state.msgSelected.has(p.id) ? ' selected' : ''), 'data-pid': p.id });

      const cb = el('input', { type: 'checkbox' });
      cb.checked = state.msgSelected.has(p.id);
      cb.onchange = e => {
        e.stopPropagation();
        if (cb.checked) state.msgSelected.add(p.id); else state.msgSelected.delete(p.id);
        row.classList.toggle('selected', cb.checked);
        updateBulkBar();
      };

      const statusIcon = el('div', {
        class: 'msg-status ' + (filled === 4 ? 'complete' : filled > 0 ? 'partial' : 'empty'),
        title: filled === 4 ? 'Todas as 4 mensagens configuradas' : (filled > 0 ? `${filled}/4 mensagens` : 'Sem mensagens')
      }, filled === 4 ? '✓' : filled > 0 ? '◐' : '○');

      const info = el('div', { class: 'msg-prod-info' });
      info.appendChild(el('div', { class: 'msg-prod-title' }, p.title || p.id));
      const meta = el('div', { class: 'msg-prod-meta' });
      meta.appendChild(el('span', {}, p.id));
      if (p.enabled) meta.appendChild(el('span', { class: 'tag done' }, 'Habilitado'));
      else meta.appendChild(el('span', { class: 'tag pending' }, 'Desabilitado'));
      meta.appendChild(el('span', {}, `${filled}/4 msgs`));
      info.appendChild(meta);

      const editBtn = el('button', { class: 'btn ghost sm', onclick: e => { e.stopPropagation(); editSingleProductMessages(p); } }, '✏ Editar');

      // Click on row toggles selection
      row.addEventListener('click', e => { if (e.target !== cb) cb.click(); });

      row.append(cb, statusIcon, info, editBtn);
      list.appendChild(row);
    });

    updateBulkBar();
  }

  function updateBulkBar() {
    const n = state.msgSelected.size;
    $('msg-selected-count').textContent = n;
    const has = n > 0;
    ['btn-bulk-edit','btn-bulk-template','btn-bulk-clear'].forEach(id => $(id).disabled = !has);
    // Update select-all checkbox state
    const visibleIds = Array.from(document.querySelectorAll('#msg-prod-list .msg-prod-row input[type="checkbox"]'));
    const allChecked = visibleIds.length > 0 && visibleIds.every(cb => cb.checked);
    const anyChecked = visibleIds.some(cb => cb.checked);
    const sa = $('msg-selectall');
    sa.checked = allChecked;
    sa.indeterminate = anyChecked && !allChecked;
  }

  function editSingleProductMessages(p) {
    state.msgSelected = new Set([p.id]);
    renderMessagesList();
    bulkEditMessages();
  }

  function bulkEditMessages() {
    const ids = Array.from(state.msgSelected);
    if (!ids.length) return;
    // Determine starting values: if all selected have same content, prefill; else blank
    const samples = ids.map(id => state.allMessages[id] || ['','','','']);
    const initial = [0,1,2,3].map(i => {
      const vals = samples.map(s => s[i] || '');
      const unique = new Set(vals);
      return unique.size === 1 ? vals[0] : '';
    });
    const allSame = initial.some(v => v !== '') || ids.length === 1;
    const headerNote = ids.length === 1
      ? `Editando mensagens de <strong>1 produto</strong>`
      : `Editando mensagens de <strong>${ids.length} produtos</strong> ao mesmo tempo. ${allSame ? 'Mensagens atuais carregadas (são iguais entre os selecionados).' : '<span style="color: var(--warning-text)">Os produtos têm mensagens diferentes — preencher abaixo sobrescreve em todos.</span>'}`;

    $('modal-title').textContent = ids.length === 1 ? 'Editar Mensagens' : `Editar Mensagens em Massa (${ids.length})`;
    $('modal-body').innerHTML = `
      <div class="muted small" style="margin-bottom:12px">${headerNote}</div>
      <div class="msg-editor">
        ${[0,1,2,3].map(i => `
          <div class="msg-row">
            <label>Mensagem ${i+1} ${i === 0 ? '<span class="muted small">(boas-vindas)</span>' : i === 2 ? '<span class="muted small">(usa {key})</span>' : ''} <span class="muted small" data-cc="${i}"></span></label>
            <textarea data-bulk-idx="${i}" placeholder="${ids.length > 1 && !allSame ? '(preencher sobrescreve em todos)' : ''}">${esc(initial[i] || '')}</textarea>
          </div>
        `).join('')}
        ${VARS_HELP}
      </div>
    `;
    wireCharCounters('#modal textarea[data-bulk-idx]', 'data-bulk-idx');
    aiTplForModal('data-bulk-idx');
    $('modal-actions').innerHTML = '';
    const cancel = el('button', { class: 'btn ghost', onclick: () => $('modal').classList.add('hidden') }, 'Cancelar');
    const saveTpl = el('button', { class: 'btn dark', onclick: () => saveCurrentAsTemplate() }, '📑 Salvar como Template');
    const save = el('button', { class: 'btn green', onclick: () => doBulkSave(ids) }, `💾 Salvar em ${ids.length}`);
    $('modal-actions').append(cancel, saveTpl, save);
    $('modal').classList.remove('hidden');
  }

  async function doBulkSave(ids) {
    const newMsgs = [0,1,2,3].map(i => document.querySelector(`#modal textarea[data-bulk-idx="${i}"]`).value);
    const btn = document.querySelector('#modal-actions .btn.green'); btn.disabled = true; btn.textContent = 'Salvando…';
    try {
      // one request / one KV write for any number of listings
      await api('/api/messages/bulk', { method: 'POST', body: { item_ids: ids, messages: newMsgs } });
      ids.forEach(id => { state.allMessages[id] = [...newMsgs]; });
      $('modal').classList.add('hidden');
      state.msgSelected.clear();
      renderMessagesList();
      toast(`✓ Mensagens salvas em ${ids.length} produto(s)`, 'ok');
    } catch (e) { toast(e.message, 'err'); btn.disabled = false; btn.textContent = `💾 Salvar em ${ids.length}`; }
  }

  function saveCurrentAsTemplate() {
    const msgs = [0,1,2,3].map(i => document.querySelector(`#modal textarea[data-bulk-idx="${i}"]`).value);
    const name = prompt('Nome para esse template:');
    if (!name) return;
    state.templates[name] = msgs;
    saveTemplate(name).then(() => toast('Template criado: ' + name, 'ok'));
  }

  function bulkApplyTemplate() {
    const names = Object.keys(state.templates);
    if (!names.length) { toast('Crie um template primeiro (na seção Biblioteca de Templates)', 'warn'); return; }
    const ids = Array.from(state.msgSelected);
    $('modal-title').textContent = `Aplicar Template em ${ids.length} produto(s)`;
    $('modal-body').innerHTML = `
      <div class="muted small" style="margin-bottom:12px">As mensagens atuais serão sobrescritas pelos textos do template escolhido.</div>
      <div class="form-grid">
        <label>Escolha um template
          <select id="bulk-tpl-select">
            ${names.map(n => {
              const c = (state.templates[n] || []).filter(m => (m||'').trim()).length;
              return `<option value="${esc(n)}">${esc(n)} (${c} msgs)</option>`;
            }).join('')}
          </select>
        </label>
      </div>
    `;
    $('modal-actions').innerHTML = '';
    const cancel = el('button', { class: 'btn ghost', onclick: () => $('modal').classList.add('hidden') }, 'Cancelar');
    const apply = el('button', { class: 'btn green', onclick: async () => {
      const name = $('bulk-tpl-select').value;
      const msgs = state.templates[name] || [];
      apply.disabled = true; apply.textContent = 'Aplicando…';
      try {
        await api('/api/messages/bulk', { method: 'POST', body: { item_ids: ids, messages: msgs } });
        ids.forEach(id => { state.allMessages[id] = [...msgs]; });
        $('modal').classList.add('hidden');
        state.msgSelected.clear();
        renderMessagesList();
        toast(`Template "${name}" aplicado em ${ids.length} produto(s)`, 'ok');
      } catch (e) { toast(e.message, 'err'); apply.disabled = false; apply.textContent = `Aplicar em ${ids.length}`; }
    }}, `Aplicar em ${ids.length}`);
    $('modal-actions').append(cancel, apply);
    $('modal').classList.remove('hidden');
  }

  // ─── Templates library ──────────────────────────────────────────
  async function loadTemplates() {
    try {
      state.templates = await api('/api/templates');
      renderTemplates();
    } catch (e) { toast(e.message, 'err'); }
  }

  function renderTemplates() {
    const list = $('tpl-list'); list.innerHTML = '';
    const names = Object.keys(state.templates);
    $('tpl-counter').textContent = names.length ? `(${names.length})` : '';
    if (names.length === 0) {
      list.innerHTML = '<div class="muted small" style="padding:14px;text-align:center">Nenhum template ainda. Crie um aqui ou use "Salvar como Template" ao editar mensagens.</div>';
      return;
    }
    names.forEach(name => {
      const msgs = state.templates[name] || [];
      const item = el('div', { class: 'tpl-item' });
      item.appendChild(el('div', { class: 'tpl-name' }, name));
      item.appendChild(el('div', { class: 'tpl-count' }, `${msgs.filter(m => m?.trim()).length} mensagens`));
      item.appendChild(el('button', { class: 'btn ghost sm', onclick: () => editTemplate(name) }, 'Editar'));
      item.appendChild(el('button', { class: 'btn red-dim sm', onclick: () => deleteTemplate(name) }, 'Apagar'));
      list.appendChild(item);
    });
  }

  function newTemplate() {
    const name = ($('tpl-name').value || '').trim();
    if (!name) { toast('Digite um nome para o template', 'warn'); return; }
    if (state.templates[name]) { toast('Já existe um template com esse nome', 'warn'); return; }
    state.templates[name] = ['', '', '', ''];
    saveTemplate(name).then(() => { $('tpl-name').value = ''; editTemplate(name); });
  }

  async function saveTemplate(name) {
    try {
      await api('/api/templates', { method: 'POST', body: { name, messages: state.templates[name] }});
      renderTemplates();
    } catch (e) { toast(e.message, 'err'); }
  }

  function editTemplate(name) {
    const msgs = state.templates[name] || ['', '', '', ''];
    $('modal-title').textContent = `Editar template: ${name}`;
    $('modal-body').innerHTML = `
      <div class="msg-editor">
        ${[0,1,2,3].map(i => `
          <div class="msg-row">
            <label>Mensagem ${i+1} <span class="muted small" data-cc="${i}"></span></label>
            <textarea data-tpl-idx="${i}">${esc(msgs[i] || '')}</textarea>
          </div>
        `).join('')}
        ${VARS_HELP}
      </div>
    `;
    wireCharCounters('#modal textarea[data-tpl-idx]', 'data-tpl-idx');
    aiTplForModal('data-tpl-idx');
    $('modal-actions').innerHTML = '';
    const cancel = el('button', { class: 'btn ghost', onclick: () => $('modal').classList.add('hidden') }, 'Cancelar');
    const save = el('button', { class: 'btn green', onclick: async () => {
      const newMsgs = [0,1,2,3].map(i => document.querySelector(`#modal textarea[data-tpl-idx="${i}"]`).value);
      state.templates[name] = newMsgs;
      await saveTemplate(name);
      $('modal').classList.add('hidden');
      toast('Template salvo', 'ok');
    }}, 'Salvar');
    $('modal-actions').append(cancel, save);
    $('modal').classList.remove('hidden');
  }

  async function deleteTemplate(name) {
    if (!await confirm('Apagar template', `Apagar "${name}"? Não afeta mensagens já atribuídas a produtos.`, 'Apagar', true)) return;
    try {
      await api('/api/templates/delete', { method: 'POST', body: { name } });
      delete state.templates[name];
      renderTemplates();
      toast('Template apagado', 'ok');
    } catch (e) { toast(e.message, 'err'); }
  }

  // ─── Orders ─────────────────────────────────────────────────────
  async function loadOrders() {
    const tbody = document.querySelector('#ord-table tbody');
    tbody.innerHTML = '<tr><td colspan="7" class="muted small" style="padding:20px;text-align:center">Carregando…</td></tr>';
    try {
      state.orders = await api('/api/orders');
      renderOrders();
    } catch (e) { toast(e.message, 'err'); }
  }

  function renderOrders() {
    const q = ($('ord-search').value || '').toLowerCase();
    const filter = $('ord-filter').value;
    const dateFilter = $('ord-date-filter')?.value || 'all';
    const tbody = document.querySelector('#ord-table tbody');
    tbody.innerHTML = '';

    // Compute date boundary
    let cutoff = 0;
    const now = new Date();
    if (dateFilter === 'today') { const d=new Date(now); d.setHours(0,0,0,0); cutoff=d.getTime(); }
    else if (dateFilter === 'yesterday') { const d=new Date(now); d.setDate(d.getDate()-1); d.setHours(0,0,0,0); cutoff=d.getTime(); }
    else if (dateFilter === 'week') cutoff = now.getTime() - 7*86400000;
    else if (dateFilter === 'month') cutoff = now.getTime() - 30*86400000;
    let cutoffEnd = Infinity;
    if (dateFilter === 'yesterday') { const d=new Date(now); d.setHours(0,0,0,0); cutoffEnd=d.getTime(); }

    let filtered = state.orders.filter(o => {
      if (q && !`${o.order_id}${o.buyer}${o.item_id}${o.title || ''}`.toLowerCase().includes(q)) return false;
      if (filter === 'pending' && !((o.msgs_sent || 0) === 0 && !o.confirmed && !o.skipped)) return false;
      if (filter === 'sending' && !((o.msgs_sent || 0) > 0 && !o.confirmed && !o.skipped)) return false;
      if (filter === 'done' && !o.confirmed) return false;
      if (filter === 'skipped' && !o.skipped) return false;
      if (cutoff && o.created_at) {
        const t = new Date(o.created_at).getTime();
        if (t < cutoff || t >= cutoffEnd) return false;
      }
      return true;
    });
    if (filtered.length === 0) {
      tbody.innerHTML = '<tr><td colspan="7" class="muted small" style="padding:20px;text-align:center">Nenhum pedido</td></tr>';
      return;
    }
    const SKIP = {
      manual: ['pending', '⏭ Você já tinha conversado'], no_messages: ['pending', '⚠ Anúncio sem mensagens'],
      no_key: ['fail', '🔑 Sem chave no estoque'], chat_blocked: ['fail', '🚫 Chat bloqueado'],
      no_chat: ['fail', '🚫 Chat não abriu'], claim_active: ['fail', '⚠ Reclamação aberta'],
      auth: ['fail', '🔴 Problema de token'], network: ['fail', '⚠ Falha de rede'],
    };
    filtered.forEach(o => {
      const tr = el('tr');
      tr.appendChild(el('td', {}, o.order_id));
      tr.appendChild(el('td', { title: o.title || '' }, o.item_id || '—'));
      tr.appendChild(el('td', {}, o.buyer || '—'));
      tr.appendChild(el('td', {}, o.total_msgs ? `${o.msgs_sent || 0}/${o.total_msgs}` : `${o.msgs_sent || 0} enviadas`));
      let status;
      if (o.confirmed) status = ['done', '✓ Confirmado'];
      else if (o.skipped) status = SKIP[o.skipped] || ['pending', `⏭ ${o.skipped}`];
      else if (o.confirm_failed) status = ['fail', '⚠ Confirme no ML'];
      else if (o.stage === 'confirming') status = ['sending', '✔ Confirmando'];
      else if (o.stage === 'waiting_chat') status = ['pending', '⏳ Aguardando chat'];
      else if (o.msgs_sent > 0) status = ['sending', o.in_queue ? '✉ Enviando' : '✉ Enviadas'];
      else status = ['pending', '⏳ Aguardando'];
      tr.appendChild(el('td', {}, el('span', { class: `tag ${status[0]}` }, status[1])));
      tr.appendChild(el('td', {}, formatDate(o.created_at)));
      tr.appendChild(el('td', { class: 'ord-acts' },
        el('button', { class: 'btn ghost sm', title: 'Recibo de venda (PDF)', onclick: () => openReceiptModal(o) }, '📄'),
        el('button', { class: 'btn ghost sm', title: 'Copiar nº do pedido', onclick: () => copy(o.order_id) }, '📋')));
      tbody.appendChild(tr);
    });
  }

  function formatDate(iso) {
    if (!iso) return '—';
    try {
      const d = new Date(iso);
      const offset = -3 * 60; // Brasília
      const local = new Date(d.getTime() + (offset - d.getTimezoneOffset()) * 60000);
      return local.toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
    } catch { return iso.slice(0, 16).replace('T', ' '); }
  }

  function copy(text) {
    navigator.clipboard?.writeText(text).then(() => toast('Copiado: ' + text, 'ok'));
  }

  function exportOrdersCSV() {
    const rows = [['order_id','item_id','buyer','msgs_sent','confirmed','created_at']];
    state.orders.forEach(o => rows.push([o.order_id, o.item_id, o.buyer, o.msgs_sent, o.confirmed, o.created_at]));
    const csv = rows.map(r => r.map(csvCell).join(',')).join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = el('a', { href: url, download: `pedidos_${new Date().toISOString().slice(0,10)}.csv` });
    a.click(); URL.revokeObjectURL(url);
    toast('CSV baixado', 'ok');
  }

  // ─── Fails ──────────────────────────────────────────────────────
  async function loadFails() {
    const tbody = document.querySelector('#fail-table tbody');
    tbody.innerHTML = '<tr><td colspan="5" class="muted small" style="padding:20px;text-align:center">Carregando…</td></tr>';
    try {
      state.fails = await api('/api/failed_messages');
      tbody.innerHTML = '';
      if (state.fails.length === 0) {
        tbody.innerHTML = '<tr><td colspan="5" class="muted small" style="padding:20px;text-align:center">Nenhuma falha 🎉</td></tr>';
        return;
      }
      state.fails.forEach(f => {
        const tr = el('tr');
        tr.appendChild(el('td', {}, f.order_id));
        tr.appendChild(el('td', {}, f.buyer || '—'));
        tr.appendChild(el('td', { title: f.msg_text || '' }, f.msg_num === '✔' ? 'confirmação' : `${f.msg_num || '?'}`));
        tr.appendChild(el('td', {}, f.reason));
        tr.appendChild(el('td', {}, formatDate(f.failed_at)));
        tbody.appendChild(tr);
      });
    } catch (e) { toast(e.message, 'err'); }
  }

  // ─── Test mode ──────────────────────────────────────────────────
  async function testSend() {
    const order_id = $('test-order').value.trim();
    const text = $('test-text').value.trim();
    const result = $('test-result');
    if (!order_id || !text) { result.className = 'test-result err'; result.textContent = 'Preencha pedido e mensagem'; return; }
    // v6.40: this goes for real — show who receives it before sending
    result.textContent = 'Buscando o pedido…'; result.className = 'test-result';
    let o;
    try { o = await api(`/api/order/peek?id=${encodeURIComponent(order_id)}`); }
    catch (e) { result.className = 'test-result err'; result.textContent = '✗ ' + (e.message || 'Erro'); return; }
    result.textContent = '';
    const who = o.buyer || 'o comprador';
    if (!await confirm('Enviar ao comprador', `A mensagem vai de verdade para ${who}, no chat da venda ${o.order_id}${o.item_title ? ` (${o.item_title})` : ''}. Enviar agora?`, 'Enviar')) return;
    result.textContent = 'Enviando…';
    try {
      const r = await api('/api/test/send', { method: 'POST', body: { order_id, text }});
      result.className = 'test-result ok';
      result.textContent = `✓ Mensagem enviada para ${who}.`;
    } catch (e) {
      result.className = 'test-result err';
      result.textContent = '✗ ' + (e.message || 'Erro');
    }
  }

  async function retryOrder() {
    const order_id = $('retry-order').value.trim();
    if (!order_id) { toast('Informe o ID do pedido', 'warn'); return; }
    if (!await confirm('Reprocessar pedido', `O pedido ${order_id} será buscado de novo no Mercado Livre e TODAS as mensagens serão enviadas outra vez, com as pausas normais. Continuar?`, 'Reprocessar')) return;
    const btn = $('btn-retry'); if (btn) btn.disabled = true;
    try {
      const r = await api('/api/order/retry', { method: 'POST', body: { order_id }});
      toast(r.message || 'Pedido na fila', 'ok', 6000);
      $('retry-order').value = '';
    } catch (e) { toast(e.data?.message || e.message, 'err', 7000); }
    finally { if (btn) btn.disabled = false; }
  }

  // ─── Settings & Stats ───────────────────────────────────────────
  // Autorização do Mercado Livre → Avançado. The Client ID and Secret are the
  // same fields as the authorization above (one place for them, v6.39.2).
  async function saveCreds() {
    const body = {};
    const fields = { 'cfg-access': 'access_token', 'cfg-refresh': 'refresh_token', 'cfg-seller': 'seller_id', 'oauth-cid': 'client_id', 'oauth-cs': 'client_secret' };
    for (const [id, key] of Object.entries(fields)) { const v = ($(id)?.value || '').trim(); if (v) body[key] = v; }
    if (Object.keys(body).length === 0) { toast('Preencha pelo menos um campo', 'warn'); return; }
    if (body.client_id && !/^\d+$/.test(body.client_id)) { toast('O Client ID tem só números', 'warn'); return; }
    if (body.seller_id && !/^\d+$/.test(body.seller_id)) { toast('O Seller ID tem só números', 'warn'); return; }
    try {
      await api('/api/setup', { method: 'POST', body });
      toast('Credenciais salvas no Worker', 'ok');
      ['cfg-access', 'cfg-refresh', 'oauth-cs'].forEach(id => { if ($(id)) $(id).value = ''; });
      refresh();
      loadAccounts();
    } catch (e) { toast(e.message, 'err'); }
  }

  // Desempenho do envio automático — últimas vendas registradas pelo Worker
  // (a análise de vendas completa fica no módulo ANÁLISE DE VENDAS, no fim)
  async function renderStats() {
    try {
      const orders = await api('/api/orders');
      state.orders = orders;
      const done = orders.filter(o => Number(o.total_msgs) > 0 && !o.in_queue);
      const planned = done.reduce((t, o) => t + Number(o.total_msgs), 0);
      const sent = done.reduce((t, o) => t + Math.min(Number(o.msgs_sent || 0), Number(o.total_msgs)), 0);
      $('kpi-success').textContent = planned ? Math.round(sent / planned * 100) + '%' : '—';
      const confirmed = orders.filter(o => o.confirmed).length;
      $('kpi-conv').textContent = orders.length ? Math.round(confirmed / orders.length * 100) + '%' : '—';
      // tempo real entre a venda entrar na fila e a 1ª mensagem sair
      const timed = orders.filter(o => Number(o.first_msg_ms) > 0);
      if (timed.length) {
        const avgMs = timed.reduce((t, o) => t + Number(o.first_msg_ms), 0) / timed.length;
        $('kpi-avg').textContent = avgMs < 60000 ? `${Math.round(avgMs / 1000)}s` : `${(avgMs / 60000).toFixed(1)}min`;
      } else $('kpi-avg').textContent = '—';
      const note = $('kpi-sample');
      if (note) note.textContent = orders.length ? `Baseado nas últimas ${orders.length} vendas registradas pelo envio automático.` : 'Ainda não há vendas registradas pelo envio automático.';
    } catch (e) { /* silencioso: a análise de vendas acima continua funcionando */ }
  }

  // "Sobre o Sistema" (Configurações)
  async function loadAbout() {
    if ($('info-worker')) $('info-worker').textContent = state.worker;
    try {
      const ping = await fetch(state.worker.replace(/\/$/, '') + '/ping').then(r => r.json());
      const mm = v => String(v || '').split('.').slice(0, 2).join('.'); // 6.39.x: small fixes of the same version
      if ($('info-version')) $('info-version').textContent = 'v' + (ping.v || '?') + (mm(ping.v) === mm(PANEL_VERSION) ? '' : ` (painel v${PANEL_VERSION} — atualize os dois juntos)`);
    } catch { if ($('info-version')) $('info-version').textContent = '—'; }
    if ($('info-panel')) $('info-panel').textContent = 'v' + PANEL_VERSION;
  }

  // ─── OAuth callback handling ────────────────────────────────────
  // Page loaded with ?code= but no pending in-app authorization (e.g. the
  // flow was started elsewhere): show the code as TEXT — never as HTML.
  // Before v6.28 the raw URL value went into innerHTML and an inline onclick,
  // so a crafted link could run code with the panel's secret in reach.
  (() => {
    const code = new URLSearchParams(location.search).get('code');
    if (!code || sessionStorage.getItem('mlas_oauth_pending')) return;
    setTimeout(() => {
      if (sessionStorage.getItem('mlas_oauth_pending')) return;
      const valid = /^TG-[A-Za-z0-9-]{10,200}$/.test(code);
      const body = el('div');
      body.appendChild(el('p', {}, valid
        ? 'O Mercado Livre devolveu um código de autorização, mas a autorização não foi iniciada por este painel. Para concluir, vá em Configurações → Autorização do Mercado Livre e clique em "Iniciar autorização".'
        : 'O endereço contém um código que não parece vir do Mercado Livre. Ele foi ignorado.'));
      if (valid) {
        body.appendChild(el('p', { style: 'background:var(--surface-2);padding:10px;border-radius:8px;font-family:monospace;word-break:break-all;font-size:11px' }, code));
        body.appendChild(el('button', { class: 'btn ghost sm', onclick: () => copy(code) }, '📋 Copiar código'));
      }
      history.replaceState({}, '', location.pathname);
      confirmNode(valid ? 'Código recebido' : 'Código inválido', body, 'OK');
    }, 800);
  })();

  // ─── Broadcast — mass messaging ─────────────────────────────────
  state.bcSelectedProducts = new Set();
  state.bcRecipients = [];
  state.bcSelectedRecipients = new Set();
  state.bcCurrentJobId = null;

  async function initBroadcast() {
    // Make sure products are loaded
    if (!state.products.length) {
      try { state.products = await api('/api/products'); } catch (e) { toast(e.message, 'err'); }
    }
    renderBcProducts();
    // a broadcast keeps running on the server after the panel is closed — show it again
    try {
      const jobs = await api('/api/broadcast/status');
      const running = (jobs || []).find(j => j.status === 'in_progress');
      if (running) { state.bcCurrentJobId = running.id; $('bc-progress-block').classList.remove('hidden'); pollBcStatus(); }
    } catch { /* silent */ }
  }

  function renderBcProducts() {
    const q = ($('bc-search').value || '').toLowerCase();
    const list = $('bc-prod-list');
    list.innerHTML = '';
    const filtered = state.products.filter(p =>
      !q || `${p.title || ''}${p.id}`.toLowerCase().includes(q)
    );
    if (!filtered.length) {
      list.innerHTML = '<div class="muted small" style="padding:20px;text-align:center">Nenhum produto.</div>';
      return;
    }
    filtered.forEach(p => {
      const selected = state.bcSelectedProducts.has(p.id);
      const row = el('div', { class: 'msg-prod-row' + (selected ? ' selected' : ''), 'data-pid': p.id });
      const cb = el('input', { type: 'checkbox' });
      cb.checked = selected;
      cb.onchange = e => {
        e.stopPropagation();
        if (cb.checked) state.bcSelectedProducts.add(p.id);
        else state.bcSelectedProducts.delete(p.id);
        row.classList.toggle('selected', cb.checked);
      };
      const info = el('div', { class: 'msg-prod-info' });
      info.appendChild(el('div', { class: 'msg-prod-title' }, p.title || p.id));
      info.appendChild(el('div', { class: 'msg-prod-meta' }, el('span', {}, p.id)));
      row.addEventListener('click', e => { if (e.target !== cb) cb.click(); });
      // Empty 2nd column for grid consistency
      row.append(cb, el('span', {}), info);
      list.appendChild(row);
    });
  }

  async function bcSearchBuyers() {
    if (!state.bcSelectedProducts.size) {
      toast('Selecione pelo menos 1 produto', 'warn'); return;
    }
    const days = $('bc-days').value;
    const itemIds = Array.from(state.bcSelectedProducts).join(',');
    const btn = $('btn-bc-search'); btn.disabled = true; btn.textContent = 'Buscando…';
    try {
      const r = await api(`/api/broadcast/buyers?item_ids=${encodeURIComponent(itemIds)}&days=${days}`);
      state.bcRecipients = r.buyers || [];
      state.bcSelectedRecipients = new Set(state.bcRecipients.map(b => b.order_id));
      renderBcRecipients();
      $('bc-recipients-block').classList.remove('hidden');
      $('bc-compose-block').classList.remove('hidden');
      toast(`Encontrados ${r.total} compradores`, 'ok');
    } catch (e) { toast(e.message, 'err'); }
    finally { btn.disabled = false; btn.textContent = '🔎 Buscar compradores'; }
  }

  function renderBcRecipients() {
    const q = ($('bc-recipients-search').value || '').toLowerCase();
    const list = $('bc-recipients-list');
    list.innerHTML = '';
    const filtered = state.bcRecipients.filter(r =>
      !q || `${r.buyer || ''}${r.order_id}${r.item_title || ''}`.toLowerCase().includes(q)
    );
    $('bc-recipients-count').textContent = `${state.bcSelectedRecipients.size} / ${filtered.length} selecionado(s)`;
    if (!filtered.length) {
      list.innerHTML = '<div class="muted small" style="padding:20px;text-align:center">Nenhum comprador encontrado nesse período.</div>';
      return;
    }
    filtered.forEach(r => {
      const sel = state.bcSelectedRecipients.has(r.order_id);
      const row = el('div', { class: 'msg-prod-row' + (sel ? ' selected' : ''), 'data-pid': r.order_id });
      const cb = el('input', { type: 'checkbox' });
      cb.checked = sel;
      cb.onchange = e => {
        e.stopPropagation();
        if (cb.checked) state.bcSelectedRecipients.add(r.order_id);
        else state.bcSelectedRecipients.delete(r.order_id);
        row.classList.toggle('selected', cb.checked);
        $('bc-recipients-count').textContent = `${state.bcSelectedRecipients.size} / ${state.bcRecipients.length} selecionado(s)`;
      };
      const info = el('div', { class: 'msg-prod-info' });
      info.appendChild(el('div', { class: 'msg-prod-title' }, r.buyer || r.order_id));
      const meta = el('div', { class: 'msg-prod-meta' });
      meta.appendChild(el('span', {}, `Pedido: ${r.order_id}`));
      meta.appendChild(el('span', {}, formatDate(r.date_created)));
      if (r.item_title) meta.appendChild(el('span', {}, r.item_title.slice(0, 40)));
      info.appendChild(meta);
      row.addEventListener('click', e => { if (e.target !== cb) cb.click(); });
      row.append(cb, el('span', {}), info);
      list.appendChild(row);
    });
  }

  async function bcSendBroadcast() {
    const text = ($('bc-text').value || '').trim();
    if (!text) { toast('Digite a mensagem', 'warn'); return; }
    const dmin = Math.max(60, parseInt($('bc-delay-min').value) || 60);
    const dmax = Math.max(dmin, parseInt($('bc-delay-max').value) || 120);
    const recipients = state.bcRecipients.filter(r => state.bcSelectedRecipients.has(r.order_id));
    if (!recipients.length) { toast('Selecione pelo menos 1 destinatário', 'warn'); return; }
    if (recipients.length > 300) { toast('Máximo de 300 destinatários por envio em massa (limite de gravações do plano gratuito)', 'warn', 6000); return; }
    const etaMin = Math.ceil(recipients.length * (dmin + dmax) / 2 / 60);

    if (!await confirm('Confirmar mensagem em massa',
      `Enviar essa mensagem para ${recipients.length} comprador(es)?\n\nO envio acontece em segundo plano, cerca de 1 mensagem a cada ${Math.round((dmin + dmax) / 2 / 60 * 10) / 10} min — leva uns ${etaMin} min no total. Você pode fechar o painel.`,
      'Enviar', false)) return;

    try {
      const r = await api('/api/broadcast/send', { method: 'POST', body: {
        recipients, text, delay_min: dmin, delay_max: dmax
      }});
      state.bcCurrentJobId = r.job_id;
      $('bc-progress-block').classList.remove('hidden');
      toast('Mensagem em massa na fila — a primeira sai em até 1 minuto', 'ok', 5000);
      pollBcStatus();
    } catch (e) { toast(e.message, 'err'); }
  }

  async function pollBcStatus() {
    if (!state.bcCurrentJobId) return;
    clearTimeout(state.bcTimer);
    try {
      const job = await api(`/api/broadcast/status?id=${encodeURIComponent(state.bcCurrentJobId)}`);
      renderBcProgress(job);
      if (job.status === 'in_progress' && state.currentScreen === 'broadcast') state.bcTimer = setTimeout(pollBcStatus, 20000);
    } catch (e) { /* silent */ }
  }

  async function bcCancel() {
    if (!state.bcCurrentJobId) return;
    if (!await confirm('Cancelar envio em massa', 'As mensagens que ainda não saíram não serão enviadas.', 'Cancelar envio', true)) return;
    try { await api('/api/broadcast/cancel', { method: 'POST', body: { id: state.bcCurrentJobId } }); toast('Cancelamento pedido — para em até 1 minuto', 'ok'); }
    catch (e) { toast(e.message, 'err'); }
  }

  function renderBcProgress(job) {
    const cont = $('bc-progress');
    const progress = job.total ? Math.round((job.sent + job.failed + job.skipped) / job.total * 100) : 0;
    const label = { done: '✓ Concluído', in_progress: '⏳ Enviando (1 por minuto)', cancelled: '⏹ Cancelado',
      paused_account: '⏸ Interrompido (a conta ativa mudou)' }[job.status] || job.status;
    const left = Math.max(0, (job.total || 0) - (job.idx || 0));
    cont.innerHTML = `
      <div class="info-grid">
        <div><span class="muted">Status:</span> <strong>${esc(label)}</strong></div>
        <div><span class="muted">Enviadas:</span> <strong style="color: var(--accent-text)">${job.sent}</strong> / ${job.total}</div>
        <div><span class="muted">Falhas:</span> <strong style="color: var(--danger-text)">${job.failed}</strong></div>
        <div><span class="muted">Chat fechado:</span> <strong style="color: var(--warning-text)">${job.skipped}</strong></div>
        <div><span class="muted">Progresso:</span> ${progress}%${job.status === 'in_progress' && left ? ` · faltam ~${Math.ceil(left * ((job.delay_min || 60) + (job.delay_max || 60)) / 120)} min` : ''}</div>
      </div>
      <div style="margin-top:10px;background:var(--surface-2);border-radius:8px;height:8px;overflow:hidden">
        <div style="height:100%;width:${progress}%;background:var(--accent);transition:width .3s"></div>
      </div>
    `;
    if (job.status === 'in_progress') cont.appendChild(el('button', { class: 'btn ghost sm', style: 'margin-top:10px', onclick: bcCancel }, '⏹ Cancelar envio em massa'));
    if (job.note) cont.appendChild(el('div', { class: 'muted small', style: 'margin-top:8px' }, job.note));
    if (job.details && job.details.length) {
      const detList = el('div', { class: 'log', style: 'margin-top:14px;max-height:200px' });
      job.details.slice(-30).reverse().forEach(d => {
        const icon = d.result === 'sent' ? '✅' : d.result === 'failed' ? '❌' : d.result === 'chat_unavailable' ? '🚫' : '⚠';
        const line = el('div', { class: 'log-line' + (d.result === 'sent' ? ' event' : '') },
          `${icon} ${d.buyer || d.order_id}${d.error ? ' — ' + d.error : ''}`);
        detList.appendChild(line);
      });
      cont.appendChild(detList);
    }
  }

  // Wire broadcast handlers — called from initApp, uses safe bind
  function wireBroadcastHandlers() {
    bind('bc-search', 'input', renderBcProducts);
    bind('btn-bc-search', 'click', bcSearchBuyers);
    bind('bc-recipients-search', 'input', renderBcRecipients);
    bind('bc-selectall', 'change', e => {
      if (e.target.checked) state.bcRecipients.forEach(r => state.bcSelectedRecipients.add(r.order_id));
      else state.bcSelectedRecipients.clear();
      renderBcRecipients();
    });
    bind('bc-text', 'input', () => {
      const cc = $('bc-charcount'), txt = $('bc-text');
      if (cc && txt) cc.textContent = `${txt.value.length} / 350`;
    });
    // ✨ optimize the broadcast message with the AI (v6.37)
    const bct = $('bc-text');
    if (bct && !document.querySelector('#bc-compose-block .aitpl')) bct.closest('label')?.after(aiTplBox({ kind: 'broadcast', vars: BC_VARS, compact: true,
      get: () => [bct.value], set: a => { bct.value = a[0]; bct.dispatchEvent(new Event('input', { bubbles: true })); } }));
    bind('btn-bc-send', 'click', bcSendBroadcast);
    bind('btn-bc-refresh', 'click', pollBcStatus);
  }

  // ─── Notification system: events (ride along with the status poll), sound, push ───
  state.lastEventTs = parseInt(localStorage.getItem('mlas_last_event_ts') || '0') || 0;

  // Sound preference and audio element
  state.soundEnabled = localStorage.getItem('mlas_sound') === '1';
  state.pushEnabled = localStorage.getItem('mlas_push') === '1';
  let _audio = null;
  function playSound() {
    if (!state.soundEnabled) return;
    // Generate a short pleasant chime via Web Audio API (no asset required)
    try {
      const ctx = new (window.AudioContext || window.webkitAudioContext)();
      [880, 1320].forEach((freq, i) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.connect(gain); gain.connect(ctx.destination);
        osc.frequency.value = freq;
        osc.type = 'sine';
        const t = ctx.currentTime + i * 0.15;
        gain.gain.setValueAtTime(0, t);
        gain.gain.linearRampToValueAtTime(0.2, t + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.001, t + 0.3);
        osc.start(t); osc.stop(t + 0.3);
      });
    } catch (e) { /* silent */ }
  }

  function showPushNotification(title, body) {
    if (!state.pushEnabled) return;
    if (Notification.permission !== 'granted') return;
    try {
      const n = new Notification(title, { body, icon: '/favicon.ico', tag: 'mlas-' + Date.now() });
      n.onclick = () => { window.focus(); n.close(); };
      setTimeout(() => n.close(), 8000);
    } catch (e) { /* silent */ }
  }

  function handleEvents(events) {
    let changed = false;
    for (const ev of [...events].reverse()) {
      if (!ev || ev.ts <= state.lastEventTs) continue;
      state.lastEventTs = ev.ts; changed = true;
      playSound();
      showPushNotification(ev.title, ev.body);
      toast(ev.title + (ev.body ? ' — ' + ev.body : ''), 'ok', 6000);
    }
    if (changed) localStorage.setItem('mlas_last_event_ts', String(state.lastEventTs));
  }

  // ─── Settings: accounts, health, vacation, theme, backup, OAuth ─────
  function initSettings() {
    loadAccounts();
    loadHealth();
    loadNotificationPrefs();
    renderAccentPicker();
    loadAIConfig();
    loadQuickReplies();
    loadTelegram();
    loadReceipt();
    loadCatalogCfg();
    loadSearchCfg();
    loadSecurity();
    loadOptCfgSection();
    loadAbout();
    const ru = $('oauth-ru');
    if (ru && !ru.value) ru.value = localStorage.getItem('mlas_oauth_ru') || defaultRedirectUri();
  }

  // ── Segurança e privacidade (v6.40): senha do painel e prazo do Registro ──
  async function loadSecurity() {
    let r;
    try { r = await api('/api/security'); } catch { return; } // older server: the section just stays empty
    const fromCf = r.password_source === 'cloudflare';
    const src = $('pw-source');
    if (src) src.textContent = fromCf
      ? 'A senha deste painel está definida no Cloudflare (segredo PANEL_PASSWORD). Para trocar, mude o segredo por lá.'
      : 'A senha deste painel fica salva no servidor. Troque aqui quando quiser — use pelo menos 12 caracteres.';
    ['pw-new', 'pw-new2', 'btn-pw-save'].forEach(id => { const x = $(id); if (x) { x.disabled = fromCf; x.closest('label')?.classList.toggle('hidden', fromCf); if (id === 'btn-pw-save') x.classList.toggle('hidden', fromCf); } });
    if ($('act-keep')) $('act-keep').value = String(r.act_keep_days || 365);
  }
  async function savePassword() {
    const a = $('pw-new').value, b = $('pw-new2').value;
    if (a.length < 12) { toast('Use pelo menos 12 caracteres', 'warn'); return; }
    if (a !== b) { toast('As duas senhas estão diferentes', 'warn'); return; }
    try {
      await api('/api/password', { method: 'POST', body: { new_password: a } });
      state.secret = a;
      try { localStorage.setItem('mlas_auth', JSON.stringify({ worker: state.worker, secret: a })); } catch { /* modo privado */ }
      $('pw-new').value = ''; $('pw-new2').value = '';
      toast('Senha trocada. Nos outros aparelhos, entre com a senha nova.', 'ok', 6000);
    } catch (e) { toast(e.message, 'err', 6000); }
  }
  async function saveActKeep() {
    const d = Number($('act-keep').value);
    try {
      await api('/api/setup', { method: 'POST', body: { act_keep_days: d } });
      toast(`O Registro agora guarda ${d === 365 ? '1 ano' : `${d} dias`}. O que passar disso é apagado aos poucos.`, 'ok', 6000);
    } catch (e) { toast(e.message, 'err'); }
  }

  // Redirect URI registered in the ML DevCenter. The old helper pages used the
  // site address WITHOUT the trailing slash; ML requires an exact match.
  function defaultRedirectUri() {
    return (location.origin + location.pathname).replace(/\/(index\.html)?$/, '');
  }

  // ─── Clonagem: por link do Mercado Livre e entre as suas contas (v6.34) ───
  state.cloneSelected = new Set();
  state.cloneOpts = {};   // accounts tab: type and prices per listing
  state.cloneLinks = [];  // link tab: one row per link
  state.cloneSeq = 0;
  state.cloneTabName = 'link';
  const LT_OF = { gold_special: 'Clássico', gold_pro: 'Premium' };

  function cloneTab(name) {
    state.cloneTabName = name === 'accounts' ? 'accounts' : 'link';
    $$('[data-clone-tab]').forEach(b => b.classList.toggle('active', b.dataset.cloneTab === state.cloneTabName));
    $('clonel')?.classList.toggle('hidden', state.cloneTabName !== 'link');
    $('clonea')?.classList.toggle('hidden', state.cloneTabName !== 'accounts');
  }

  async function initCloneSection() {
    cloneTab(state.cloneTabName);
    try {
      const accounts = await api('/api/accounts') || [];
      const sel = $('clone-target');
      if (sel) {
        const others = accounts.filter(a => !a.active);
        sel.innerHTML = others.length
          ? others.map(a => `<option value="${esc(a.id)}">${esc(a.name)} (${esc(a.seller_id)})</option>`).join('')
          : '<option value="">Nenhuma outra conta salva</option>';
      }
      const tl = $('clonel-target');
      if (tl) {
        const keep = tl.value;
        const act = accounts.find(a => a.active);
        tl.innerHTML = '';
        tl.appendChild(el('option', { value: '' }, act ? `Esta conta — ${act.name}` : 'Esta conta (a ativa)'));
        accounts.filter(a => !a.active).forEach(a => tl.appendChild(el('option', { value: a.id }, `${a.name} (${a.seller_id})`)));
        if (keep && [...tl.options].some(o => o.value === keep)) tl.value = keep;
      }
    } catch (e) { /* silent */ }
    // Load products of active account
    if (!state.products.length) {
      try { state.products = await api('/api/products'); } catch (e) {}
    }
    renderCloneProducts();
    renderCloneLinks();
    // resume showing a job that is still running (it runs on the server)
    try {
      const jobs = await api('/api/listings/clone/status');
      const running = (jobs || []).find(j => j.status === 'in_progress') || (jobs || [])[0];
      if (running && !state.cloneJobId) state.cloneJobId = running.id;
      if (state.cloneJobId) pollCloneStatus();
    } catch { /* silent */ }
  }

  // ── type and price of a clone: Clássico, Premium or both, each with its own price ──
  // econ = { fees: {hi, lo}, ship: {gold_special, gold_pro} } from Mercado Livre.
  // From R$ 79 the seller pays the shipping (free shipping is mandatory).
  const cloneShip = (econ, t, price) => price >= 79 ? (econ?.ship?.[t] ?? null) : 0;
  function cloneNetOf(econ, t, price) {
    const n = catNet(price, t, econ?.fees, cloneShip(econ, t, price));
    return n ? { ...n, left: n.net ?? n.gross } : null;
  }
  // the price of type t that leaves `left` per sale (rounded up to the cent)
  function cloneAdapt(econ, t, left) {
    const fees = econ?.fees;
    if (!fees || !(left > 0)) return null;
    for (const hi of [true, false]) {
      const band = hi ? fees.hi : fees.lo, r = (band || fees.hi || fees.lo)?.[t];
      if (!r || r.pct >= 100) continue;
      const ship = hi ? (econ.ship?.[t] ?? 0) : 0;
      const p = Math.ceil((left + (band ? r.fixed : 0) + ship) / (1 - r.pct / 100) * 100) / 100;
      if (hi ? p >= 79 : p < 79) return p;
    }
    return null;
  }
  // m = { lt, prices:{}, manual:{}, from:{}, base:{type, price}, econ, allowSame }
  // from[t]: what an automatic price mirrors — 'base' (the original listing) or the other type
  const cloneBaseType = m => m.base.type === 'gold_pro' ? 'gold_pro' : 'gold_special';
  // v6.42: with no reference price (a catalog product nobody sells now) the suggestion
  // keeps what is there instead of emptying the field; true = something was suggested
  function cloneSuggest(m, t) {
    m.from = m.from || {};
    if (!(m.base.price > 0)) return false;
    if (t === cloneBaseType(m)) { m.prices[t] = m.base.price; m.from[t] = null; return true; }
    m.prices[t] = cloneAdapt(m.econ, t, cloneNetOf(m.econ, cloneBaseType(m), m.base.price)?.left) || m.base.price;
    m.from[t] = 'base';
    return true;
  }
  // the price of t that leaves the same per sale as the other type (like Criar Anúncio)
  function cloneMatch(m, t) {
    const other = t === 'gold_special' ? 'gold_pro' : 'gold_special';
    const a = cloneAdapt(m.econ, t, cloneNetOf(m.econ, other, Number(m.prices[other]) || 0)?.left);
    if (!a) return false;
    m.prices[t] = a; m.manual[t] = false; m.from = m.from || {}; m.from[t] = other;
    return true;
  }
  function cloneDefaults(m) {
    ['gold_special', 'gold_pro'].forEach(t => { if (!m.manual[t]) cloneSuggest(m, t); });
  }
  const cloneTypes = m => m.lt === 'both' ? ['gold_special', 'gold_pro'] : m.lt === 'gold_special' || m.lt === 'gold_pro' ? [m.lt] : [];
  function clonePriceBlock(m, onChange, loadEcon) {
    const box = el('div', { class: 'clone-price' });
    const opts = [...(m.allowSame ? [['same', 'Igual ao original']] : []), ['gold_special', 'Só Clássico'], ['gold_pro', 'Só Premium'], ['both', 'Clássico e Premium (2 anúncios)']];
    const sel = el('select', { class: 'clone-lt' }, ...opts.map(([v, t]) => el('option', { value: v }, t)));
    sel.value = m.lt;
    box.appendChild(el('label', { class: 'clone-field' }, el('span', {}, 'Tipo'), sel));
    const fields = el('div', { class: 'clone-prices' });
    box.appendChild(fields);
    const inputs = {}, outs = {};
    const text = t => {
      const price = Number(m.prices[t]) || 0;
      if (!(price > 0)) return m.base.price > 0 ? 'Digite o preço.' : 'Digite o preço (sem preço de referência: ninguém vende este produto agora).';
      const n = cloneNetOf(m.econ, t, price);
      if (!n) return 'Não consegui a tarifa do Mercado Livre agora.';
      // v6.42: the shipping Mercado Livre charges you, when it could be calculated
      const shipTxt = price < 79 ? 'frete pago pelo comprador (abaixo de R$ 79)' : n.ship != null ? `frete ${catBrl(n.ship)}` : 'frete não calculado';
      const parts = [`sobra ~${catBrl(n.left)}${n.net == null ? ' antes do frete' : ''} por venda`, `tarifa ${catBrl(n.fee)} + ${shipTxt}`];
      const from = (m.from || {})[t];
      if (!m.manual[t] && from) parts.push(`adaptado: deixa a mesma sobra ${from === 'base' ? (m.baseLabel || 'do anúncio original') : `do ${LT_OF[from]}`}`);
      return parts.join(' · ');
    };
    const matches = {};
    const refresh = () => cloneTypes(m).forEach(t => {
      if (outs[t]) outs[t].textContent = text(t);
      if (inputs[t] && document.activeElement !== inputs[t]) inputs[t].value = m.prices[t] ? String(m.prices[t]) : '';
      const other = t === 'gold_special' ? 'gold_pro' : 'gold_special';
      matches[t]?.classList.toggle('hidden', !(cloneTypes(m).includes(other) && Number(m.prices[other]) > 0));
    });
    const draw = () => {
      fields.innerHTML = '';
      Object.keys(inputs).forEach(k => { delete inputs[k]; delete outs[k]; });
      if (m.lt === 'same') { fields.appendChild(el('div', { class: 'muted small' }, 'Mesmo tipo e mesmo preço do anúncio original.')); return; }
      cloneTypes(m).forEach(t => {
        const other = t === 'gold_special' ? 'gold_pro' : 'gold_special';
        const input = el('input', { type: 'number', min: '0', step: '0.01', 'data-lt': t });
        input.value = m.prices[t] ? String(m.prices[t]) : '';
        input.addEventListener('input', () => {
          m.prices[t] = Math.round((Number(String(input.value).replace(',', '.')) || 0) * 100) / 100;
          m.manual[t] = true;
          // the original's type leads: the other type follows it, leaving the same per sale (until you edit that one)
          if (t === cloneBaseType(m) && cloneTypes(m).includes(other) && !m.manual[other]) {
            const a = cloneAdapt(m.econ, other, cloneNetOf(m.econ, t, m.prices[t])?.left);
            if (a) { m.prices[other] = a; m.from = m.from || {}; m.from[other] = t; }
          }
          refresh(); if (onChange) onChange();
        });
        const adapt = el('button', { class: 'btn ghost sm', type: 'button', title: m.baseTip || 'Voltar ao preço sugerido (a mesma sobra do original)' }, '↺ sugerido');
        adapt.onclick = () => {
          if (!(m.base.price > 0)) { toast('Sem preço de referência: ninguém vende este produto no catálogo agora — digite o preço.', 'warn', 6000); return; }
          m.manual[t] = false; cloneSuggest(m, t); refresh(); if (onChange) onChange();
        };
        // v6.42: like Criar Anúncio — the price that leaves the same per sale as the other type
        const match = el('button', { class: 'btn ghost sm hidden', type: 'button', title: `Calcula o preço do ${LT_OF[t]} para sobrar o mesmo valor por venda que no ${LT_OF[other]}` }, `= mesmo líquido do ${LT_OF[other]}`);
        match.onclick = () => { if (!cloneMatch(m, t)) { toast('Não consegui calcular agora (falta a tarifa do Mercado Livre).', 'warn'); return; } refresh(); if (onChange) onChange(); };
        matches[t] = match;
        inputs[t] = input; outs[t] = el('div', { class: 'muted small clone-net' });
        fields.appendChild(el('div', { class: 'clone-pfield' }, el('label', { class: 'clone-field' }, el('span', {}, `Preço ${LT_OF[t]} (R$)`), input), adapt, match, outs[t]));
      });
      refresh();
    };
    sel.onchange = async () => {
      m.lt = sel.value;
      if (m.lt !== 'same' && !m.econ && loadEcon) { fields.innerHTML = ''; fields.appendChild(el('div', { class: 'muted small' }, 'Consultando a tarifa…')); await loadEcon(); }
      cloneDefaults(m); draw(); if (onChange) onChange();
    };
    draw();
    // v6.42: how the shipping was calculated, and the same product on Mercado Livre
    const sh = m.econ?.ship_src;
    if (sh === 'categoria' || sh === 'catalogo') box.appendChild(el('div', { class: 'muted small clone-ship-note' },
      `Frete calculado pelo Mercado Livre com ${sh === 'catalogo' ? 'as medidas do catálogo' : 'a medida comum desta categoria'}${m.econ.ship_dims ? ` (${m.econ.ship_dims.replace(',', ' cm, ')} g)` : ''} — o valor real depende do seu pacote.`));
    if (m.market) box.appendChild(cloneMarketLine(m));
    return box;
  }
  function cloneMarketLine(m) {
    const v = m.market, line = el('div', { class: 'small cr-mkt clone-mkt' });
    const link = (href, label, title) => el('a', { href, target: '_blank', rel: 'noopener', class: 'cr-mkt-link', title }, label);
    if (!v.count) {
      line.append(el('span', { class: 'muted' }, 'Ninguém mais vende este produto no catálogo agora. '), v.url ? link(v.url, 'ver a página do produto ↗', 'Abre o Mercado Livre em outra aba') : '');
      return line;
    }
    const m0 = v.min || {}, how = [LT_OF[m0.type] || '', m0.free_shipping ? 'frete grátis' : '', m0.full ? 'Full' : ''].filter(Boolean).join(', ');
    line.append(el('span', { class: 'cr-mkt-label' }, `📊 ${v.count} outro${v.count > 1 ? 's' : ''} vendedor${v.count > 1 ? 'es' : ''}: `), 'média ', el('strong', {}, catBrl(v.avg)),
      ' · mais barato ', el('strong', {}, catBrl(m0.price)), ' ', link(m0.url, '↗', 'Abrir o anúncio mais barato, para conferir se é o mesmo produto'),
      how ? el('span', { class: 'muted' }, ` (${how})`) : '', ' ', v.url ? link(v.url, 'ver todos ↗', 'Abre a página do produto no Mercado Livre') : '');
    return line;
  }

  // v6.42: what "Pausado" means, in plain words under the options
  function cloneModeNote() {
    const n = $('clonel-mode-note'); if (!n) return;
    n.textContent = ($('clonel-mode')?.value || 'paused') === 'paused'
      ? 'Pausado: os anúncios são criados desligados, para você conferir fotos, preço e estoque antes de vender — nada é vendido com algum dado errado. Depois é só ativar em Produtos (ou no Mercado Livre).'
      : 'Ativo: os anúncios já entram à venda assim que são criados.';
  }
  // ── by link ──
  async function cloneAddLinks() {
    const ta = $('clonel-input');
    // v6.42: short links too (mercadolivre.com/sec/…, meli.la/…)
    const lines = String(ta?.value || '').split(/\s+/).map(x => x.trim()).filter(x => /MLB|mercadoli[vb]re\.com|meli\.la\//i.test(x)).slice(0, 15);
    if (!lines.length) { toast('Cole pelo menos um link do Mercado Livre', 'warn'); return; }
    ta.value = '';
    const rows = lines.map(input => ({ key: `l${++state.cloneSeq}`, input, status: 'loading', info: null, model: null, qty: 1 }));
    state.cloneLinks.push(...rows);
    renderCloneLinks();
    for (const row of rows) await cloneInspectRow(row, row.input); // one at a time: Mercado Livre limits
  }
  async function cloneInspectRow(row, q) {
    row.status = 'loading'; row.input = q; renderCloneRow(row);
    try {
      const info = await api(`/api/clone/inspect?q=${encodeURIComponent(q)}`);
      row.info = info; row.error = '';
      row.status = info.can_clone ? 'ready' : 'blocked';
      if (info.can_clone) {
        const bt = info.source_type === 'gold_pro' ? 'gold_pro' : 'gold_special';
        // v6.42: a catalog product without a listing behind the link: the reference is
        // the 1st place, else the cheapest other seller
        const ref = Number(info.price) || info.market?.min?.price || 0;
        const catRef = info.kind === 'catalog' && !info.source_item;
        row.model = { lt: bt, prices: {}, manual: {}, from: {}, base: { type: bt, price: ref }, econ: { fees: info.fees, ship: info.ship, ship_src: info.ship_src, ship_dims: info.ship_dims },
          allowSame: false, market: info.kind === 'catalog' ? info.market || null : null,
          baseLabel: catRef ? 'da referência' : '', baseTip: catRef ? `Voltar ao preço de referência (${info.winner_price ? 'o do 1º lugar' : 'o mais barato'} no catálogo)` : '' };
        cloneDefaults(row.model);
        row.qty = (info.kind === 'own' || info.kind === 'acct') && info.stock > 0 ? info.stock : 1;
      }
    } catch (e) { row.status = 'error'; row.error = e.message; row.info = null; }
    renderCloneRow(row);
  }
  function renderCloneLinks() {
    const box = $('clonel-list');
    if (!box) return;
    box.innerHTML = '';
    state.cloneLinks.forEach(row => box.appendChild(cloneLinkCard(row)));
    updateCloneCount();
  }
  function renderCloneRow(row) {
    const old = document.querySelector(`#clonel-list .clonel-card[data-key="${row.key}"]`);
    if (old) old.replaceWith(cloneLinkCard(row)); else renderCloneLinks();
    updateCloneCount();
  }
  function cloneLinkCard(row) {
    const info = row.info || {};
    const card = el('div', { class: `clonel-card ${row.status}`, 'data-key': row.key });
    const head = el('div', { class: 'clonel-head' });
    if (/^https:\/\//.test(info.thumbnail || '')) head.appendChild(el('img', { src: info.thumbnail, alt: '', class: 'clonel-img', loading: 'lazy' }));
    const kind = { own: ['Seu anúncio', 'ok'], acct: [`Sua conta ${info.account_name || ''}`.trim(), 'ok'], catalog: ['Catálogo do Mercado Livre', 'prem'],
      family: ['Escolha a variação', 'warn'], foreign: ['Outro vendedor, fora do catálogo', 'warn'] }[info.kind];
    const facts = [info.item_id || info.product_id || '',
      info.price ? `${info.kind === 'catalog' && !info.source_item ? 'referência' : 'preço do original'} ${catBrl(info.price)}${LT_OF[info.source_type] ? ` (${LT_OF[info.source_type]})` : ''}` : '',
      info.winner_price ? `1º lugar ${catBrl(info.winner_price)}` : '', info.stock != null ? `estoque ${info.stock}` : ''].filter(Boolean).join(' · ');
    head.appendChild(el('div', { class: 'clonel-title' }, el('div', { class: 'q-item' }, info.title || row.input),
      el('div', { class: 'muted small clonel-sub' }, kind ? el('span', { class: `cat-chip ${kind[1]}` }, kind[0]) : '', facts ? ` ${facts}` : '')));
    head.appendChild(el('button', { class: 'btn ghost sm clonel-x', title: 'Tirar da lista', type: 'button',
      onclick: () => { state.cloneLinks = state.cloneLinks.filter(x => x !== row); renderCloneLinks(); } }, '✕'));
    card.appendChild(head);
    if (row.status === 'loading') { card.appendChild(el('div', { class: 'muted small' }, 'Consultando o Mercado Livre…')); return card; }
    if (row.status === 'error') {
      card.appendChild(el('div', { class: 'cr-warn err' }, row.error || 'Não consegui ler esse link.'));
      card.appendChild(el('button', { class: 'btn ghost sm', type: 'button', onclick: () => cloneInspectRow(row, row.input) }, '↻ Tentar de novo'));
      return card;
    }
    if (info.note) card.appendChild(el('div', { class: 'muted small clonel-note' }, info.note));
    if (info.error) card.appendChild(el('div', { class: 'cr-warn' }, info.error));
    if (info.kind === 'family') {
      const sel = el('select', {}, ...(info.children || []).map(c => el('option', { value: c.id }, c.name)));
      card.appendChild(el('div', { class: 'clonel-family' }, sel,
        el('button', { class: 'btn dark sm', type: 'button', onclick: () => cloneInspectRow(row, `https://www.mercadolivre.com.br/p/${sel.value}`) }, 'Usar esta variação')));
      return card;
    }
    if (info.kind === 'foreign') {
      card.appendChild(el('button', { class: 'btn dark sm', type: 'button', onclick: () => cloneToCreate(info.item_id) }, '➕ Continuar no Criar Anúncio'));
      return card;
    }
    if (!info.can_clone || !row.model) return card;
    const ctrl = el('div', { class: 'clonel-ctrl' });
    ctrl.appendChild(clonePriceBlock(row.model, updateCloneCount));
    const qty = el('input', { type: 'number', min: '1', step: '1', value: String(row.qty || 1), class: 'clonel-qty' });
    qty.addEventListener('input', () => { row.qty = Math.max(1, parseInt(qty.value) || 1); });
    ctrl.appendChild(el('label', { class: 'clone-field clonel-qty-field' }, el('span', {}, 'Estoque'), qty));
    card.appendChild(ctrl);
    return card;
  }
  // another seller's listing outside the catalog: Criar Anúncio copies its technical sheet
  async function cloneToCreate(itemId) {
    switchScreen('criar');
    crSetMode('copy');
    const inp = $('cr-copy-url'); if (inp) inp.value = itemId;
    await crLoadTemplate(itemId);
  }
  function cloneLinkEntries() {
    const entries = [], problems = [];
    for (const row of state.cloneLinks) {
      const i = row.info, m = row.model;
      if (row.status !== 'ready' || !i?.can_clone || !m) continue;
      for (const t of cloneTypes(m)) {
        const price = Number(m.prices[t]) || 0;
        if (!(price > 0)) { problems.push(`${String(i.title).slice(0, 40)}: falta o preço ${LT_OF[t]}`); continue; }
        entries.push({ kind: i.kind, item_id: i.item_id || '', product_id: i.product_id || '', account_id: i.account_id || '', category_id: i.category_id || '',
          lt: t, price, qty: row.qty || 1, title: i.title || '' });
      }
    }
    return { entries, problems };
  }
  function updateCloneCount() {
    const b = $('btn-clonel-start');
    if (!b) return;
    const n = cloneLinkEntries().entries.length;
    b.textContent = n ? `📋 Clonar ${n} anúncio(s)` : '📋 Clonar';
    b.disabled = !n;
  }
  async function startLinkClone() {
    const { entries, problems } = cloneLinkEntries();
    if (problems.length) { toast(problems[0], 'warn', 6000); return; }
    if (!entries.length) { toast('Adicione um link que dê para clonar', 'warn'); return; }
    const target = $('clonel-target')?.value || '', mode = $('clonel-mode')?.value || 'paused';
    const tname = $('clonel-target')?.selectedOptions?.[0]?.textContent || 'esta conta';
    const body = el('div', { class: 'clone-confirm' },
      el('p', {}, `Vai criar ${entries.length} anúncio(s) em ${tname}, ${mode === 'active' ? 'ATIVOS' : 'pausados'} — 1 por minuto, em segundo plano:`),
      el('ul', {}, ...entries.slice(0, 12).map(e => el('li', {}, `${String(e.title).slice(0, 60)} — ${LT_OF[e.lt]} ${catBrl(e.price)} · estoque ${e.qty}`))),
      entries.length > 12 ? el('p', { class: 'muted small' }, `… e mais ${entries.length - 12}.`) : '');
    if (!await confirmNode('Clonar anúncios', body, 'Clonar')) return;
    try {
      const r = await api('/api/clone/link', { method: 'POST', body: { entries, target_account_id: target, mode, warranty: { type: $('clonel-warranty')?.value || 'seller' } } });
      state.cloneJobId = r.job_id;
      state.cloneLinks = state.cloneLinks.filter(x => !(x.status === 'ready' && x.info?.can_clone));
      renderCloneLinks();
      toast('Clonagem na fila — o primeiro anúncio sai em até 1 minuto', 'ok', 5000);
      pollCloneStatus();
    } catch (e) { toast(e.message, 'err', 7000); }
  }

  // ── between your accounts ──
  function cloneAcctOpts(p) {
    const o = state.cloneOpts[p.id] || (state.cloneOpts[p.id] = { lt: 'same', prices: {}, manual: {}, from: {}, econ: null, allowSame: true,
      base: { type: p.listing_type_id === 'gold_pro' ? 'gold_pro' : 'gold_special', price: Number(p.price) || 0 } });
    const loadEcon = async () => {
      try {
        const c = await catCostsFor(p.id);
        const other = c.listing_type === 'gold_pro' ? 'gold_special' : 'gold_pro';
        o.econ = { fees: c.fees, ship: { [c.listing_type === 'gold_pro' ? 'gold_pro' : 'gold_special']: c.ship, [other]: c.ship_other } };
        if (c.current_price > 0) o.base.price = c.current_price;
        if (c.listing_type) o.base.type = c.listing_type === 'gold_pro' ? 'gold_pro' : 'gold_special';
      } catch (e) { o.econ = { fees: null, ship: {} }; toast(`Não consegui a tarifa de ${p.id}: ${e.message}`, 'warn'); }
    };
    return el('div', { class: 'clone-opts', 'data-for': p.id }, clonePriceBlock(o, null, loadEcon));
  }
  function renderCloneProducts() {
    const cont = $('clone-prod-list');
    if (!cont) return;
    const q = ($('clone-search')?.value || '').toLowerCase();
    const filtered = state.products.filter(p =>
      !q || `${p.title || ''}${p.id}`.toLowerCase().includes(q));
    cont.innerHTML = '';
    if (!filtered.length) {
      cont.innerHTML = '<div class="muted small" style="padding:16px;text-align:center">Nenhum anúncio.</div>';
      return;
    }
    filtered.forEach(p => {
      const sel = state.cloneSelected.has(p.id);
      const row = el('div', { class: 'msg-prod-row' + (sel ? ' selected' : ''), 'data-pid': p.id });
      const cb = el('input', { type: 'checkbox' });
      cb.checked = sel;
      cb.onchange = e => {
        e.stopPropagation();
        if (cb.checked) state.cloneSelected.add(p.id); else state.cloneSelected.delete(p.id);
        row.classList.toggle('selected', cb.checked);
        // the type and price options show under the marked listings
        const next = row.nextElementSibling;
        if (cb.checked && !(next && next.classList.contains('clone-opts'))) row.after(cloneAcctOpts(p));
        if (!cb.checked && next && next.classList.contains('clone-opts')) next.remove();
      };
      const info = el('div', { class: 'msg-prod-info' });
      info.appendChild(el('div', { class: 'msg-prod-title' }, p.title || p.id));
      info.appendChild(el('div', { class: 'msg-prod-meta' }, el('span', {}, `${p.id}${LT_OF[p.listing_type_id] ? ` · ${LT_OF[p.listing_type_id]}` : ''}${p.price ? ` · ${catBrl(p.price)}` : ''}`)));
      row.addEventListener('click', e => { if (e.target !== cb) cb.click(); });
      row.append(cb, el('span', {}), info);
      cont.appendChild(row);
      if (sel) cont.appendChild(cloneAcctOpts(p));
    });
  }

  async function startClone() {
    const targetId = $('clone-target')?.value;
    if (!targetId) { toast('Selecione uma conta destino', 'warn'); return; }
    const ids = Array.from(state.cloneSelected);
    if (!ids.length) { toast('Selecione ao menos 1 anúncio', 'warn'); return; }
    const mode = $('clone-mode')?.value || 'paused';
    // per listing: Clássico, Premium or both, each with its own price
    const overrides = {};
    for (const id of ids) {
      const o = state.cloneOpts[id];
      if (!o || o.lt === 'same') continue;
      const types = cloneTypes(o).map(t => ({ lt: t, price: Number(o.prices[t]) || 0 }));
      if (types.some(x => !(x.price > 0))) { toast(`Falta o preço em ${id}`, 'warn'); return; }
      overrides[id] = { types };
    }
    const total = ids.reduce((n, id) => n + (overrides[id]?.types.length || 1), 0);
    if (!await confirm('Clonar anúncios',
      `Vai criar ${total} anúncio(s) na conta selecionada, como "${mode === 'active' ? 'ATIVO' : 'pausado'}".\n\nO sistema cria 1 anúncio por minuto em segundo plano (uns ${total} min no total) — pode fechar o painel.\n\nLembre: o ML pode penalizar catálogo duplicado. Revise os anúncios clonados antes de divulgar.`,
      'Clonar', mode === 'active')) return;
    try {
      const r = await api('/api/listings/clone', { method: 'POST', body: {
        item_ids: ids, target_account_id: targetId, mode, overrides
      }});
      state.cloneJobId = r.job_id;
      toast('Clonagem na fila — o primeiro anúncio sai em até 1 minuto', 'ok', 5000);
      pollCloneStatus();
    } catch (e) { toast(e.message, 'err'); }
  }

  async function pollCloneStatus() {
    if (!state.cloneJobId) return;
    clearTimeout(state.cloneTimer);
    try {
      const job = await api(`/api/listings/clone/status?id=${encodeURIComponent(state.cloneJobId)}`);
      const cont = $('clone-progress');
      if (cont) {
        cont.classList.remove('hidden');
        const pct = job.total ? Math.round((job.done + job.failed) / job.total * 100) : 0;
        const label = { done: '✓ Concluído', in_progress: '⏳ Clonando (1 por minuto)', cancelled: '⏹ Cancelado',
          error: '❌ Parado', paused_account: '⏸ Interrompido (a conta ativa mudou)' }[job.status] || job.status;
        cont.innerHTML = `
          <div class="block-head"><h2>Clonagem ${job.kind === 'link' ? 'por link' : 'entre contas'} → ${esc(job.target_name || '')}</h2></div>
          <div class="info-grid">
            <div><span class="muted">Status:</span> <strong>${esc(label)}</strong></div>
            <div><span class="muted">Clonados:</span> <strong style="color: var(--accent-text)">${job.done}</strong>/${job.total}</div>
            <div><span class="muted">Falhas:</span> <strong style="color: var(--danger-text)">${job.failed}</strong></div>
          </div>
          <div style="margin-top:8px;background:var(--surface-2);border-radius:8px;height:8px;overflow:hidden">
            <div style="height:100%;width:${pct}%;background:var(--accent);transition:width .3s"></div>
          </div>`;
        if (job.note) cont.appendChild(el('div', { class: 'muted small', style: 'margin-top:8px;color: var(--warning-text)' }, job.note));
        if (job.status === 'in_progress') cont.appendChild(el('button', { class: 'btn ghost sm', style: 'margin-top:8px', onclick: async () => {
          if (!await confirm('Cancelar clonagem', 'Os anúncios que ainda não foram criados não serão clonados.', 'Cancelar clonagem', true)) return;
          try { await api('/api/listings/clone/cancel', { method: 'POST', body: { id: job.id } }); toast('Cancelamento pedido', 'ok'); } catch (e) { toast(e.message, 'err'); }
        } }, '⏹ Cancelar'));
        if (job.details && job.details.length) {
          const log = el('div', { class: 'log', style: 'margin-top:12px;max-height:220px' });
          job.details.slice(-30).reverse().forEach(d => {
            const icon = d.result === 'clonado' ? '✅' : '❌';
            const what = d.lt ? ` (${LT_OF[d.lt] || d.lt}${d.price ? ` ${catBrl(d.price)}` : ''}${d.catalog ? ', catálogo' : ''})` : '';
            const line = el('div', { class: 'log-line' }, `${icon} ${String(d.title || d.item_id).slice(0, 45)}${what}${d.new_id ? ' → ' + d.new_id + (d.status === 'paused' ? ' (pausado)' : '') : ''}${d.error ? ' — ' + d.error : ''}${d.warning ? ' ⚠ ' + d.warning : ''}`);
            log.appendChild(line);
          });
          cont.appendChild(log);
        }
      }
      if (job.status === 'in_progress') { if (state.currentScreen === 'clonar') state.cloneTimer = setTimeout(pollCloneStatus, 15000); }
      else { state.cloneSelected.clear(); state.cloneOpts = {}; renderCloneProducts(); }
    } catch (e) { /* silent */ }
  }

  async function loadAccounts() {
    const cont = $('accounts-list');
    if (!cont) return null;
    let d;
    try { d = await api('/api/accounts?full=1'); } catch (e) { return null; }
    // a server before v6.37 answers with the list only
    const list = Array.isArray(d) ? d : (d.accounts || []), cur = Array.isArray(d) ? null : (d.current || null);
    state.accounts = list; state.accountsCur = cur;
    oauthAppHint(cur);
    cont.innerHTML = '';
    if (cur?.seller_id && !cur.saved) cont.appendChild(el('div', { class: 'acc-note small' },
      `A conta conectada agora (ID ${cur.seller_id}) ainda não está na lista. `, el('button', { class: 'btn dark sm', type: 'button', onclick: saveCurrentAccount }, 'Salvar com um nome')));
    if (!list.length && !cur?.seller_id) {
      cont.appendChild(el('div', { class: 'muted small' }, 'Nenhuma conta conectada ainda. Clique em "Adicionar outra conta".'));
      return list;
    }
    [...list].sort((a, b) => (b.active ? 1 : 0) - (a.active ? 1 : 0)).forEach(a => {
      const row = el('div', { class: `acc-row${a.active ? ' active' : ''}` });
      row.appendChild(el('div', { class: 'acc-info' },
        el('div', { class: 'acc-name' }, el('span', {}, a.name), a.active ? el('span', { class: 'acc-badge' }, '✓ ativa') : ''),
        el('div', { class: 'muted small' }, `Seller ID ${a.seller_id}`)));
      const acts = el('div', { class: 'acc-acts' });
      if (!a.active) acts.appendChild(el('button', { class: 'btn blue sm', type: 'button', onclick: () => switchAccount(a.id, a.name) }, 'Usar esta conta'));
      acts.appendChild(el('button', { class: 'btn ghost sm', type: 'button', onclick: () => renameAccount(a) }, 'Renomear'));
      if (!a.active) acts.appendChild(el('button', { class: 'btn red-dim sm', type: 'button', title: 'Tirar da lista (não mexe no Mercado Livre)', onclick: () => deleteAccount(a.id, a.name) }, '✕'));
      row.appendChild(acts);
      cont.appendChild(row);
    });
    return list;
  }
  async function saveCurrentAccount() {
    const name = prompt('Nome para esta conta (ex.: Loja principal):');
    if (!name) return;
    try { await api('/api/accounts/save_current', { method: 'POST', body: { name } }); toast('Conta salva', 'ok'); loadAccounts(); }
    catch (e) { toast('Erro: ' + e.message, 'err', 6000); }
  }
  async function renameAccount(a) {
    const name = prompt('Novo nome para a conta:', a.name || '');
    if (!name || name === a.name) return;
    try { await api('/api/accounts/rename', { method: 'POST', body: { id: a.id, name } }); loadAccounts(); }
    catch (e) { toast(e.message, 'err'); }
  }
  // the authorization fields say whether the server already has the app
  function oauthAppHint(cur) {
    const saved = !!cur?.has_app, cid = $('oauth-cid'), cs = $('oauth-cs'), note = $('oauth-app-note');
    if (cid) cid.placeholder = saved ? 'Aplicativo salvo — deixe em branco' : 'Ex: 8667328126564277';
    if (cs) cs.placeholder = saved ? 'Aplicativo salvo — deixe em branco' : 'Cole o Client Secret do DevCenter';
    if (note) note.textContent = saved ? 'O aplicativo do DevCenter já está salvo: deixe o Client ID e o Client Secret em branco (preencha só para trocar de aplicativo).'
      : 'Na primeira vez, informe o Client ID e o Client Secret do seu aplicativo no DevCenter.';
    const ru = $('oauth-ru');
    if (ru && cur?.redirect_uri && !localStorage.getItem('mlas_oauth_ru') && (!ru.value || ru.value === defaultRedirectUri())) ru.value = cur.redirect_uri;
  }
  // "+ Adicionar outra conta": a one-time link (15 min) to open in a private
  // window, where you log in with the other Mercado Livre account. The new
  // account shows up here by itself; the active one doesn't change.
  async function addAccountStart(app = null) {
    const box = $('accounts-add'); if (!box) return;
    box.classList.remove('hidden');
    box.innerHTML = '<div class="muted small">Preparando o link…</div>';
    let r;
    let ru = ''; try { ru = localStorage.getItem('mlas_oauth_ru') || ''; } catch { /* ignore */ }
    try { r = await api('/api/oauth/start', { method: 'POST', body: app || { redirect_default: ru || defaultRedirectUri() } }); }
    catch (e) {
      if (e.data?.error === 'need_app') { addAccountAppForm(e.data.message || ''); return; }
      box.innerHTML = ''; box.appendChild(el('div', { class: 'aitpl-err' }, e.message)); return;
    }
    const before = new Set((state.accounts || []).map(a => String(a.seller_id)));
    if (state.accountsCur?.seller_id) before.add(String(state.accountsCur.seller_id));
    box.innerHTML = '';
    const link = el('input', { type: 'text', readonly: 'readonly', value: r.url, class: 'acc-link', onclick: e => e.target.select() });
    const copy = el('button', { class: 'btn dark sm', type: 'button', onclick: () => navigator.clipboard?.writeText(r.url).then(() => toast('Link copiado — cole numa janela anônima', 'ok'), () => { link.select(); toast('Selecione e copie o link', 'warn'); }) }, 'Copiar link');
    const here = el('button', { class: 'btn ghost sm', type: 'button', onclick: () => { try { sessionStorage.setItem('mlas_oauth_add', '1'); } catch {} location.href = r.url; } }, 'Abrir aqui mesmo');
    const wait = el('div', { class: 'muted small acc-wait' }, 'Esperando a outra conta… (esta lista atualiza sozinha)');
    box.append(
      el('div', { class: 'acc-add-title' }, 'Conectar outra conta do Mercado Livre'),
      el('ol', { class: 'acc-steps' },
        el('li', {}, 'Copie o link e abra numa ', el('strong', {}, 'janela anônima'), ' (Chrome ou Safari: Cmd+Shift+N; no Windows: Ctrl+Shift+N).'),
        el('li', {}, 'Entre com a ', el('strong', {}, 'outra'), ' conta do Mercado Livre e clique em "Permitir".'),
        el('li', {}, 'Pronto: ela aparece nesta lista. A conta ativa não muda — use "Usar esta conta" quando quiser trocar.')),
      el('div', { class: 'acc-link-row' }, link, copy),
      el('div', { class: 'muted small' }, 'Já está logado na outra conta neste navegador? ', here),
      wait,
      r.redirect_uri ? el('div', { class: 'muted small acc-ru' }, 'Volta para ', el('code', {}, r.redirect_uri), '. Se o Mercado Livre disser que a "redirect_uri" não confere, ',
        el('button', { class: 'btn ghost sm', type: 'button', onclick: () => { clearInterval(state.accAddTimer); addAccountAppForm('Deixe a Redirect URI igual à cadastrada no DevCenter do Mercado Livre (letra por letra, inclusive a barra no final, se tiver).', r.redirect_uri, app); } }, 'corrija aqui')) : '',
      el('div', { class: 'muted small' }, 'O link vale 15 minutos e serve uma vez só. ', el('button', { class: 'btn ghost sm', type: 'button', onclick: () => { clearInterval(state.accAddTimer); box.classList.add('hidden'); box.innerHTML = ''; } }, 'Cancelar')));
    clearInterval(state.accAddTimer);
    const t0 = Date.now();
    state.accAddTimer = setInterval(async () => {
      if (Date.now() - t0 > 15 * 60000 || box.classList.contains('hidden')) { clearInterval(state.accAddTimer); return; }
      const list = await loadAccounts();
      const fresh = (list || []).find(a => !before.has(String(a.seller_id)));
      if (!fresh) return;
      clearInterval(state.accAddTimer);
      box.innerHTML = '';
      box.append(el('div', { class: 'acc-ok' }, `✓ Conta ${fresh.name} conectada.`),
        el('div', { class: 'acc-acts' }, el('button', { class: 'btn blue sm', type: 'button', onclick: () => { box.classList.add('hidden'); switchAccount(fresh.id, fresh.name); } }, 'Usar agora'),
          el('button', { class: 'btn ghost sm', type: 'button', onclick: () => box.classList.add('hidden') }, 'Depois')));
      toast(`Conta ${fresh.name} adicionada`, 'ok', 6000);
    }, 4000);
  }
  // first time only: the app of the DevCenter (the same app works for every account)
  // fixRu: only the Redirect URI is wrong — the app typed before (prev) or the
  // saved one (its fields may stay empty) is kept
  function addAccountAppForm(msg, fixRu = '', prev = null) {
    const box = $('accounts-add'); box.innerHTML = '';
    const keep = fixRu && !prev?.client_id ? 'salvo — deixe em branco' : '';
    const cid = el('input', { placeholder: keep || 'Client ID (só números)', value: prev?.client_id || (fixRu ? '' : $('oauth-cid')?.value || '') });
    const cs = el('input', { type: 'password', placeholder: keep || 'Client Secret', value: prev?.client_secret || '' });
    const ru = el('input', { placeholder: 'Redirect URI', value: fixRu || ($('oauth-ru')?.value || '').trim() || defaultRedirectUri() });
    const go = () => {
      const app = { redirect_uri: ru.value.trim() };
      if (cid.value.trim()) app.client_id = cid.value.trim();
      if (cs.value.trim()) app.client_secret = cs.value.trim();
      if (!/^https:\/\//.test(app.redirect_uri)) { toast('A Redirect URI precisa começar com https://', 'warn'); return; }
      try { localStorage.setItem('mlas_oauth_ru', app.redirect_uri); } catch { /* ignore */ }
      addAccountStart(app);
    };
    box.append(el('div', { class: 'acc-add-title' }, fixRu ? 'Endereço de retorno (Redirect URI)' : 'Falta o aplicativo do Mercado Livre'),
      el('div', { class: 'muted small' }, msg || 'Informe o Client ID e o Client Secret do seu aplicativo no DevCenter do Mercado Livre (é uma vez só).'),
      el('div', { class: 'form-grid acc-app' }, el('label', {}, 'Client ID', cid), el('label', {}, 'Client Secret', cs), el('label', {}, 'Redirect URI (igual à do DevCenter)', ru)),
      el('div', { class: 'acc-acts' }, el('button', { class: 'btn blue sm', type: 'button', onclick: go }, 'Continuar'),
        el('button', { class: 'btn ghost sm', type: 'button', onclick: () => box.classList.add('hidden') }, 'Cancelar')));
  }

  async function switchAccount(id, name) {
    if (!await confirm('Trocar de conta', `Usar ${name ? `"${name}"` : 'esta conta'} agora? O painel e o envio automático passam a usar esta conta (os dados de cada conta ficam guardados).`, 'Usar esta conta')) return;
    try {
      const r = await api('/api/accounts/switch', { method: 'POST', body: { id }});
      toast(`Conta ativa: ${r.name}`, 'ok');
      state.act = { entries: [], have: [], today: '', days: 0, at: 0, seq: state.act.seq + 1, shown: 300 }; // the Registro is per account
      await loadAccounts();
      refresh();
    } catch (e) { toast(e.message, 'err'); }
  }

  async function deleteAccount(id, name) {
    if (!await confirm('Apagar conta', `Apagar "${name}" das contas salvas? A autorização dessa conta e o Registro dela (perguntas, mensagens e nomes de compradores) são apagados deste sistema. Nada muda no seu Mercado Livre.`, 'Apagar', true)) return;
    try {
      await api('/api/accounts/delete', { method: 'POST', body: { id }});
      toast('Conta removida, com a autorização e o Registro dela', 'ok');
      loadAccounts();
    } catch (e) { toast(e.message, 'err'); }
  }

  async function loadHealth() {
    try {
      const h = await api('/api/health');
      const cont = $('health-info');
      const fmt = (b) => b ? '<span style="color: var(--accent-text)">✓</span>' : '<span style="color: var(--danger-text)">✗</span>';
      // Rate limit status
      let rateLimitRow = '';
      if (h.rate_until) {
        const rUntil = new Date(parseInt(h.rate_until));
        const minsLeft = Math.ceil((parseInt(h.rate_until) - Date.now()) / 60000);
        if (minsLeft > 0) {
          rateLimitRow = `
            <div style="grid-column:1/-1;background:rgba(255,159,10,.12);padding:10px;border-radius:8px;margin:8px 0">
              <div><span class="muted">⏸ Rate limit ativo:</span> <strong style="color: var(--warning-text)">${minsLeft} min restantes</strong> (até ${rUntil.toLocaleTimeString('pt-BR')})</div>
              <button class="btn dark sm" id="btn-clear-ratelimit" style="margin-top:6px">▶ Limpar rate limit</button>
              <div class="muted small" style="margin-top:4px">⚠ Use só se necessário. Limpar manualmente e voltar a enviar pode disparar novo bloqueio pelo ML.</div>
            </div>`;
        }
      }
      cont.innerHTML = `
        <div><span class="muted">Monitoramento:</span> ${fmt(h.monitoring)} ${h.monitoring ? 'Ativo' : (h.vacation_active ? 'Em férias' : 'Pausado')}</div>
        <div><span class="muted">Token:</span> ${fmt(h.token_set && !h.token_problem)} ${!h.token_set ? 'Ausente' : h.token_problem ? 'Renovação falhando — refaça a autorização' : 'OK'}</div>
        <div><span class="muted" data-help="Com o Client ID e o Client Secret salvos, o acesso à sua conta (token) é renovado sozinho antes de vencer, sem você precisar autorizar de novo.">Auto-renovação:</span> ${fmt(h.auto_refresh_ready)} ${h.auto_refresh_ready ? 'Pronta' : 'Faltando credenciais'}</div>
        <div><span class="muted">Última renovação:</span> ${h.last_refresh_at ? formatDate(h.last_refresh_at) : 'Nunca'}</div>
        <div><span class="muted">Próxima renovação em:</span> ${Number(h.next_proactive_refresh_in_minutes) || 0} min</div>
        ${rateLimitRow}
        <div><span class="muted">Fila total:</span> ${Number(h.queue_size) || 0} pedido(s)</div>
        <div><span class="muted" data-help="Vendas em que o Mercado Livre ainda não deixa o vendedor escrever primeiro. As mensagens saem quando o comprador escrever ou quando o chat abrir; o sistema confere sozinho.">Aguardando chat:</span> ${Number(h.queue_awaiting_chat) || 0} pedido(s)</div>
        <div><span class="muted" data-help="Vendas cuja próxima mensagem já pode sair. O sistema envia a cada minuto.">Prontos para enviar:</span> ${Number(h.queue_ready) || 0} pedido(s)</div>
        ${h.last_order ? `<div><span class="muted">Última venda:</span> ${esc(h.last_order.buyer)} (${Number(h.last_order.msgs_sent) || 0} msgs)</div>` : ''}
      `;
      loadVacationStatus(h);
      // Consumo de operações KV do dia (o recurso escasso do plano gratuito)
      try {
        const u = await api('/api/kv_usage');
        const bar = (used, lim) => {
          const pct = Math.min(100, Math.round(used / lim * 100));
          const cor = pct >= 80 ? 'var(--danger)' : pct >= 50 ? 'var(--warning, #e0a82e)' : 'var(--accent)';
          return `<div style="margin:4px 0">
            <div class="muted small">${used.toLocaleString('pt-BR')} de ${lim.toLocaleString('pt-BR')} (${pct}%)</div>
            <div style="background:var(--surface-2);border-radius:6px;height:6px;overflow:hidden">
              <div style="height:100%;width:${pct}%;background:${cor}"></div></div></div>`;
        };
        cont.innerHTML += `
          <div style="grid-column:1/-1;margin-top:10px;padding-top:10px;border-top:1px solid var(--border)">
            <div class="muted small" style="margin-bottom:6px"><strong data-help="O plano grátis da Cloudflare tem um limite diário de gravações, leituras e listagens no banco de dados do sistema (KV). Se um limite acabar, o sistema fica sem conseguir gravar ou ler até as 21h (horário de Brasília), quando a Cloudflare zera a conta. No uso normal fica bem abaixo.">Consumo KV hoje</strong> — estimativa do próprio Worker</div>
            <div><span class="muted small">Listagens (limite crítico)</span>${bar(u.lists, u.limits.lists)}</div>
            <div><span class="muted small">Escritas</span>${bar(u.writes, u.limits.writes)}</div>
            <div><span class="muted small">Leituras</span>${bar(u.reads, u.limits.reads)}</div>
          </div>`;
      } catch { /* silent */ }

      // Wire the button if it was rendered
      const clearBtn = $('btn-clear-ratelimit');
      if (clearBtn) {
        clearBtn.addEventListener('click', async () => {
          if (!await confirm('Limpar rate limit',
            'Vai liberar imediatamente o envio de mensagens. ⚠ Se o ML ainda estiver bloqueando, ele pode reaplicar o rate limit por mais tempo. Use só quando realmente necessário.',
            'Limpar agora')) return;
          try {
            await api('/api/rate_limit/clear', { method: 'POST' });
            toast('Rate limit limpo', 'ok');
            loadHealth();
          } catch (e) { toast(e.message, 'err'); }
        });
      }
    } catch (e) { /* silent */ }
  }

  // Uses the health data already loaded (was a second /api/health request)
  async function loadVacationStatus(h) {
    try {
      h = h || await api('/api/health');
      const stEl = $('vacation-status');
      if (h.vacation_active && h.vacation_until) {
        const d = new Date(parseInt(h.vacation_until));
        stEl.innerHTML = `<span style="color: var(--warning-text)"><strong>⏸ Em férias até ${esc(d.toLocaleString('pt-BR'))}</strong></span>`;
        // datetime-local wants LOCAL time (toISOString() is UTC and showed 3 h off)
        const local = new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
        $('vac-until').value = local;
      } else {
        stEl.innerHTML = '<span class="muted">Modo férias inativo</span>';
      }
    } catch (e) { /* silent */ }
  }

  function loadNotificationPrefs() {
    $('notify-sound').checked = state.soundEnabled;
    $('notify-push').checked = state.pushEnabled && Notification.permission === 'granted';
  }

  // the accent color in 3 readable versions (v6.37): under white text (buttons,
  // your chat bubbles), and as text on the dark and on the light surfaces
  const hexRgb = h => { h = String(h || '').replace('#', ''); if (h.length === 3) h = [...h].map(c => c + c).join(''); return [0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16) || 0); };
  const relLum = rgb => rgb.reduce((s, v, i) => { v /= 255; v = v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); return s + v * [0.2126, 0.7152, 0.0722][i]; }, 0);
  const contrastOf = (a, b) => { const x = relLum(a), y = relLum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
  function shadeFor(hex, against, dir, min = 4.6) {
    let c = hexRgb(hex); const bg = hexRgb(against);
    for (let i = 0; i < 60 && contrastOf(c, bg) < min; i++) c = c.map(v => dir === 'darken' ? v * 0.95 : v + (255 - v) * 0.08);
    return '#' + c.map(v => Math.round(v).toString(16).padStart(2, '0')).join('');
  }
  function applyAccent(color) {
    const st = document.documentElement.style;
    st.setProperty('--accent', color);
    const strong = shadeFor(color, '#ffffff', 'darken');
    st.setProperty('--accent-strong', strong);
    st.setProperty('--grad-green', `linear-gradient(135deg, ${strong} 0%, ${shadeFor(strong, '#ffffff', 'darken', 5.2)} 100%)`);
    st.setProperty('--accent-text-dark', shadeFor(color, '#3a3a3c', 'lighten'));
    st.setProperty('--accent-text-light', shadeFor(color, '#ebebed', 'darken'));
    // Glow for status dot
    st.setProperty('--accent-glow', color);
  }

  function renderAccentPicker() {
    const colors = [
      { name: 'green', val: '#30d158' },
      { name: 'blue', val: '#0a84ff' },
      { name: 'violet', val: '#bf5af2' },
      { name: 'orange', val: '#ff9500' },
      { name: 'pink', val: '#ff375f' },
      { name: 'red', val: '#ff453a' },
    ];
    const current = localStorage.getItem('mlas_accent') || '#30d158';
    const cont = $('accent-picker');
    if (!cont) return;
    cont.innerHTML = '';
    colors.forEach(c => {
      const btn = document.createElement('button');
      btn.style.cssText = `width:28px;height:28px;border-radius:50%;border:${current===c.val?'3px solid var(--text)':'1px solid var(--border-strong)'};background:${c.val};cursor:pointer;padding:0`;
      btn.title = c.name;
      btn.onclick = () => {
        applyAccent(c.val);
        localStorage.setItem('mlas_accent', c.val);
        renderAccentPicker();
      };
      cont.appendChild(btn);
    });
    applyAccent(current);
  }

  // Wire all settings handlers (called once at init)
  function wireSettingsHandlers() {
    // Safe binding helper — logs warning instead of crashing if element missing
    const on = (id, ev, fn) => {
      const el = $(id);
      if (!el) { console.warn(`[wireSettingsHandlers] element #${id} not found`); return; }
      el.addEventListener(ev, fn);
    };

    on('btn-add-account', 'click', () => addAccountStart());

    on('btn-health-refresh', 'click', () => loadHealth());

    on('btn-vacation-on', 'click', async () => {
      const raw = $('vac-until').value;
      if (!raw) { toast('Selecione uma data', 'warn'); return; }
      // datetime-local is the user's local time → send an absolute instant
      const d = new Date(raw);
      if (isNaN(d)) { toast('Data inválida', 'warn'); return; }
      try {
        await api('/api/vacation', { method: 'POST', body: { until: d.toISOString() }});
        toast(`Modo férias ativado até ${d.toLocaleString('pt-BR')}`, 'ok');
        loadVacationStatus();
        refresh();
      } catch (e) { toast(e.message, 'err'); }
    });
    on('btn-vacation-off', 'click', async () => {
      try {
        await api('/api/vacation', { method: 'POST', body: { until: null }});
        toast('Modo férias cancelado', 'ok');
        loadVacationStatus();
        refresh();
      } catch (e) { toast(e.message, 'err'); }
    });

    on('notify-sound', 'change', e => {
      state.soundEnabled = e.target.checked;
      localStorage.setItem('mlas_sound', e.target.checked ? '1' : '0');
      if (e.target.checked) playSound();
    });
    on('notify-push', 'change', async e => {
      if (e.target.checked) {
        if (Notification.permission === 'default') {
          const perm = await Notification.requestPermission();
          if (perm !== 'granted') {
            e.target.checked = false;
            toast('Permissão negada — habilite manualmente nas configurações do navegador', 'warn', 6000);
            return;
          }
        } else if (Notification.permission === 'denied') {
          e.target.checked = false;
          toast('Permissão bloqueada — habilite manualmente nas configurações do navegador', 'warn', 6000);
          return;
        }
        state.pushEnabled = true;
        localStorage.setItem('mlas_push', '1');
      } else {
        state.pushEnabled = false;
        localStorage.setItem('mlas_push', '0');
      }
    });
    on('btn-notify-test', 'click', () => {
      playSound();
      showPushNotification('Teste de notificação', 'Se você ouviu o som e/ou viu essa notificação, está tudo certo!');
      toast('Notificação de teste enviada', 'ok');
    });

    on('btn-backup-export', 'click', async () => {
      try {
        const data = await api('/api/backup/export');
        const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `mlas_backup_${new Date().toISOString().slice(0,10)}.json`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
        toast('Backup baixado', 'ok');
      } catch (e) {
        console.error('Backup error:', e);
        toast('Erro no backup: ' + e.message, 'err', 6000);
      }
    });
    on('btn-backup-import', 'click', () => $('backup-file')?.click());
    on('backup-file', 'change', async e => {
      const file = e.target.files[0]; if (!file) return;
      if (!await confirm('Restaurar backup', 'Isso vai sobrescrever os dados atuais (produtos, mensagens, configurações). Tem certeza?', 'Restaurar', true)) {
        e.target.value = ''; return;
      }
      try {
        const text = await file.text();
        const json = JSON.parse(text);
        const r = await api('/api/backup/import', { method: 'POST', body: json });
        toast(`Backup restaurado (${r.restored} itens)`, 'ok');
        refresh();
      } catch (err) { toast('Falha ao importar: ' + err.message, 'err'); }
      e.target.value = '';
    });

    on('btn-oauth-start', 'click', async () => {
      const cid = $('oauth-cid').value.trim();
      const cs = $('oauth-cs').value.trim();
      const ru = ($('oauth-ru')?.value || '').trim() || defaultRedirectUri();
      // blank Client ID and Secret: the app already saved in the server (v6.39.2)
      const saved = !!state.accountsCur?.has_app;
      if ((!cid || !cs) && !(saved && !cid && !cs)) { toast(saved ? 'Preencha o Client ID e o Client Secret juntos — ou deixe os dois em branco para usar o aplicativo salvo' : 'Preencha Client ID e Client Secret', 'warn', 7000); return; }
      if (cid && !/^\d+$/.test(cid)) { toast('O Client ID tem só números', 'warn'); return; }
      if (!/^https:\/\//.test(ru)) { toast('A Redirect URI precisa começar com https://', 'warn'); return; }
      localStorage.setItem('mlas_oauth_ru', ru);
      // v6.37: the server keeps the app for 15 minutes under a one-time "state"
      try {
        const r = await api('/api/oauth/start', { method: 'POST', body: cid ? { client_id: cid, client_secret: cs, redirect_uri: ru } : { redirect_uri: ru } });
        try { sessionStorage.setItem('mlas_oauth_add', '1'); } catch {}
        window.location.href = r.url;
        return;
      } catch (e) {
        if (e.data?.error === 'need_app') { toast('Preencha o Client ID e o Client Secret do seu aplicativo no DevCenter', 'warn', 7000); $('oauth-cid')?.focus(); return; }
        if (!/404|not found/i.test(e.message) || !cid) { toast(e.message, 'err', 8000); return; }
      }
      // a server before v6.37: the secret stays only in this tab until the code comes back
      sessionStorage.setItem('mlas_oauth_pending', JSON.stringify({ cid, cs, ru }));
      const authUrl = `https://auth.mercadolivre.com.br/authorization?response_type=code&client_id=${encodeURIComponent(cid)}&redirect_uri=${encodeURIComponent(ru)}&scope=offline_access+read+write`;
      window.location.href = authUrl;
    });

    on('btn-conv-load', 'click', loadConversion);
    on('btn-loadqueue', 'click', loadQueue);
    on('btn-clone-start', 'click', startClone);
    $$('[data-clone-tab]').forEach(b => b.addEventListener('click', () => cloneTab(b.dataset.cloneTab)));
    on('btn-clonel-add', 'click', cloneAddLinks);
    on('btn-clonel-start', 'click', startLinkClone);
    on('clonel-mode', 'change', cloneModeNote); cloneModeNote();
    on('clonel-input', 'keydown', e => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); cloneAddLinks(); } });
    on('clone-search', 'input', renderCloneProducts);
    on('btn-load-inbox', 'click', loadInbox);
    on('btn-q-load', 'click', loadQuestions);
    // tela Catálogo
    $$('[data-cat-tab]').forEach(b => b.addEventListener('click', () => catTab(b.dataset.catTab)));
    on('btn-catm-refresh', 'click', () => catMineLoad(true));
    on('catm-search', 'input', () => catMineRender());
    on('catm-filter', 'change', () => catMineRender());
    on('btn-cats-go', 'click', catSearch);
    on('cats-q', 'keydown', e => { if (e.key === 'Enter') { e.preventDefault(); catSearch(); } });
    on('btn-ai-save', 'click', saveAIConfig);
    on('btn-ai-test', 'click', testAI);
    on('btn-ai-fb-test', 'click', testAIFallback);
    on('btn-ai-tq-run', 'click', runAITestQuestions);
    on('ai-fb-provider', 'change', applyAIFbUI);
    on('ai-fb-cap', 'input', applyAIFbUI);
    on('btn-qr-add', 'click', () => { state.quickReplies.push({ label: '', text: '' }); renderQuickRepliesConfig(); });
    on('btn-qr-save', 'click', saveQuickReplies);
    on('btn-tg-connect', 'click', connectTelegram);
    on('tg-twoway', 'change', async e => {
      const want = e.target.checked; e.target.disabled = true;
      try {
        await api('/api/telegram', { method: 'POST', body: { two_way: want } });
        toast(want ? 'Responder pelo Telegram ativado — veja a mensagem no bot' : 'Responder pelo Telegram desligado', 'ok', 5000);
      } catch (err) { e.target.checked = !want; toast(err.message, 'err', 7000); }
      finally { e.target.disabled = false; loadTelegram(); }
    });
    // recibo de venda
    on('btn-rc-save', 'click', () => rcSave(false));
    on('btn-rc-preview', 'click', () => rcPreview(''));
    on('btn-rc-reset', 'click', rcReset);
    on('btn-rc-sig', 'click', () => $('rc-sig-file')?.click());
    on('rc-sig-file', 'change', e => { const f = e.target.files?.[0]; e.target.value = ''; if (f) rcPickSignature(f); });
    on('btn-rc-sig-del', 'click', rcRemoveSignature);
    on('btn-rc-test-pdf', 'click', () => { const id = ($('rc-test-order')?.value || '').replace(/\D/g, ''); if (!id) { toast('Digite o número do pedido', 'warn'); return; } rcPreview(id); });
    on('rc-message', 'input', rcCount);
    ['rc-body', 'rc-message', 'rc-title', 'rc-signer', 'rc-file'].forEach(id => on(id, 'focus', () => { state.rcFocus = id; }));
    // catálogo
    on('btn-cat-save', 'click', saveCatalogCfg);
    on('btn-tg-test', 'click', async () => {
      try { await api('/api/telegram/test', { method: 'POST' }); toast('Enviado — confira o Telegram', 'ok'); }
      catch (e) { toast(e.message, 'err'); }
    });
    on('btn-tg-off', 'click', async () => {
      if (!await confirm('Desconectar Telegram', 'Os alertas deixam de ser enviados e o token é apagado.', 'Desconectar', true)) return;
      try { await api('/api/telegram', { method: 'POST', body: { clear: true } }); toast('Desconectado', 'ok'); loadTelegram(); }
      catch (e) { toast(e.message, 'err'); }
    });
    on('btn-tg-save', 'click', saveTelegramAlerts);
    on('keys-product', 'change', loadKeys);
    on('keys-mode', 'change', applyKeysModeUI);
    on('btn-keys-reload', 'click', () => { loadKeys(); loadKeysSummary(); });
    on('btn-keys-savemode', 'click', saveKeysMode);
    on('btn-keys-add', 'click', addKeys);
    on('btn-keys-clean', 'click', async () => {
      const itemId = $('keys-product')?.value;
      if (!await confirm('Limpar usadas', 'Remove do histórico as chaves já entregues. As disponíveis não são afetadas.', 'Limpar')) return;
      try { const r = await api('/api/keys/delete', { method: 'POST', body: { item_id: itemId, delete_used: true } });
        toast(`${r.deleted} chave(s) removida(s)`, 'ok'); loadKeys(); }
      catch (e) { toast(e.message, 'err'); }
    });
    on('ai-provider', 'change', () => {
      applyAIProviderUI();
      const prov = $('ai-provider').value;
      const first = (AI_PRESETS[prov] || [])[0];
      if (first) {
        if ($('ai-model')) $('ai-model').value = first.model || '';
        if ($('ai-baseurl') && first.base) $('ai-baseurl').value = first.base;
      }
    });
    on('ai-preset', 'change', e => {
      const prov = $('ai-provider')?.value;
      const pr = (AI_PRESETS[prov] || [])[parseInt(e.target.value)];
      if (!pr) return;
      if ($('ai-model')) $('ai-model').value = pr.model || '';
      if ($('ai-baseurl') && pr.base) $('ai-baseurl').value = pr.base;
      if (prov === 'local_agent') loadAgentStatus(); // does the computer have this model?
    });
    const copy = (text, what) => {
      if (!text || /^—|carregando|Não consegui/.test(text)) return;
      navigator.clipboard?.writeText(text).then(() => toast(`${what} copiado`, 'ok'), () => toast('Não consegui copiar — selecione e copie à mão', 'warn'));
    };
    on('btn-agent-copy', 'click', () => copy($('ai-agent-cmd')?.textContent, 'Comando'));
    on('btn-agent-key-copy', 'click', () => copy($('ai-agent-key')?.textContent, 'Código'));
    on('btn-agent-manual-copy', 'click', () => copy($('ai-agent-manual')?.textContent, 'Comando'));
    on('btn-agent-copy-win', 'click', () => copy($('ai-agent-cmd-win')?.textContent, 'Comando'));
    $$('.agent-sec > summary').forEach(sm => sm.addEventListener('click', () => { state.agentSecTouched = true; }));
    on('btn-agent-rm-mac-copy', 'click', () => copy($('ai-agent-rm-mac')?.textContent, 'Comando'));
    on('btn-agent-rm-win-copy', 'click', () => copy($('ai-agent-rm-win')?.textContent, 'Comando'));
    on('btn-agent-key-new', 'click', async () => {
      if (!await confirm('Gerar outro código', 'O código atual para de funcionar: o computador com o agente fica desconectado até você rodar o comando novo nele.', 'Gerar outro', true)) return;
      await loadAgentSetup(true);
      toast('Novo código gerado — rode o comando de novo no computador', 'ok', 6000);
    });
    on('ai-model', 'change', () => { if ($('ai-provider')?.value === 'local_agent') loadAgentStatus(); });
    on('btn-ai-addfaq', 'click', () => {
      state.aiFaq.push({ q: '', a: '' });
      renderAIFaq();
    });
    on('clone-selectall', 'change', e => {
      const rows = document.querySelectorAll('#clone-prod-list .msg-prod-row[data-pid]');
      if (e.target.checked) rows.forEach(r => state.cloneSelected.add(r.dataset.pid));
      else rows.forEach(r => state.cloneSelected.delete(r.dataset.pid));
      renderCloneProducts();
    });
  }

  // Handle OAuth callback when returning to the site with ?code=
  async function handleOAuthCallback() {
    const code = new URLSearchParams(location.search).get('code');
    if (!code) return;
    const pending = sessionStorage.getItem('mlas_oauth_pending');
    if (!pending) {
      // Old-style callback — just show the code
      return;
    }
    let saved = {};
    try { saved = JSON.parse(pending) || {}; } catch { /* ignore */ }
    const { cid, cs } = saved;
    const ru = saved.ru || defaultRedirectUri();
    sessionStorage.removeItem('mlas_oauth_pending');
    history.replaceState({}, '', location.pathname);
    if (!/^TG-[A-Za-z0-9-]{10,200}$/.test(code)) { toast('O código de autorização recebido é inválido. Tente de novo.', 'err', 8000); return; }
    switchScreen('config');
    try {
      const r = await api('/api/oauth/exchange', { method: 'POST', body: {
        code, client_id: cid, client_secret: cs, redirect_uri: ru
      }});
      const ok = r.has_refresh && r.offline_access;
      const resultEl = $('oauth-result');
      if (resultEl) {
        resultEl.innerHTML = '';
        resultEl.appendChild(el('div', { class: `test-result ${r.has_refresh ? 'ok' : 'err'}` },
          ok ? '✓ Autorização concluída! Auto-renovação ativa.' : '⚠ Autorização parcial — ative "offline_access" no DevCenter do Mercado Livre',
          el('br'), el('small', {}, `Seller ID: ${r.seller_id || '?'}`)));
      }
      toast('Autorização atualizada', 'ok');
      refresh();
      loadHealth();
      loadAccounts();
    } catch (e) {
      const hint = /redirect/i.test(e.message) ? ` — a Redirect URI (${ru}) precisa ser idêntica à cadastrada no DevCenter` : '';
      toast('Falha no OAuth: ' + e.message + hint, 'err', 10000);
    }
  }

  // ─── Conversion analytics ───────────────────────────────────────
  async function loadConversion() {
    const tbody = document.querySelector('#conv-table tbody');
    const summary = $('conv-summary');
    if (!tbody) return;
    tbody.innerHTML = '<tr><td colspan="6" class="muted small" style="padding:20px;text-align:center">Calculando… (pode levar 10-30s, depende do número de produtos)</td></tr>';
    summary.innerHTML = '';
    const days = $('conv-days').value || '30';
    try {
      const data = await api(`/api/conversion?days=${days}`);
      const total = data.products.length;
      const totalVisits = data.total_visits || 0;
      const totalSales = data.total_sales || 0;
      const avgConv = totalVisits > 0 ? (totalSales / totalVisits * 100) : 0;
      summary.innerHTML = `
        <div class="card"><div class="card-label">Total de Visitas (${days}d)</div><div class="card-value blue">${totalVisits.toLocaleString('pt-BR')}</div></div>
        <div class="card"><div class="card-label">Total de Vendas (${days}d)</div><div class="card-value green">${totalSales}</div></div>
        <div class="card"><div class="card-label">Conversão Média</div><div class="card-value violet">${avgConv.toFixed(2)}%</div></div>
      `;
      tbody.innerHTML = '';
      if (!data.products.length) {
        tbody.innerHTML = '<tr><td colspan="6" class="muted small" style="padding:20px;text-align:center">Nenhum produto encontrado</td></tr>';
        return;
      }
      // Compute avg for performance comparison (only products with visits)
      const productsWithVisits = data.products.filter(p => p.visits > 0);
      const avgRate = productsWithVisits.length
        ? productsWithVisits.reduce((s, p) => s + p.conversion_rate, 0) / productsWithVisits.length
        : 0;
      data.products.forEach(p => {
        const tr = el('tr');
        tr.appendChild(el('td', {}, el('div', { style: 'max-width:380px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap', title: p.title }, p.title || p.id)));
        tr.appendChild(el('td', {}, el('span', { class: 'tag ' + (p.listing_status === 'active' ? 'done' : 'pending') },
          p.listing_status === 'active' ? '● Ativo' : '⏸ Pausado')));
        tr.appendChild(el('td', {}, p.visits.toLocaleString('pt-BR')));
        tr.appendChild(el('td', {}, String(p.sales)));
        // Conversion cell — color based on performance
        const convCell = el('td');
        if (p.visits > 0) {
          let color = 'var(--muted)';
          if (p.conversion_rate >= avgRate * 1.3) color = 'var(--accent-text)';
          else if (p.conversion_rate <= avgRate * 0.5) color = 'var(--danger-text)';
          else if (p.conversion_rate >= avgRate) color = 'var(--accent-2-text)';
          convCell.innerHTML = `<strong style="color:${color}">${p.conversion_rate.toFixed(2)}%</strong>`;
        } else {
          convCell.innerHTML = '<span class="muted">—</span>';
        }
        tr.appendChild(convCell);
        // Performance label
        let perfTag = '';
        if (p.visits === 0 && p.sales === 0) {
          perfTag = '<span class="tag pending">Sem dados</span>';
        } else if (p.visits === 0 && p.sales > 0) {
          perfTag = '<span class="tag done">Direto</span>';
        } else if (p.conversion_rate >= avgRate * 1.5 && p.sales > 0) {
          perfTag = '<span class="tag done">🚀 Excelente</span>';
        } else if (p.conversion_rate >= avgRate && p.sales > 0) {
          perfTag = '<span class="tag sending">👍 Acima da média</span>';
        } else if (p.visits > 50 && p.sales === 0) {
          perfTag = '<span class="tag fail">⚠ Tráfego sem venda</span>';
        } else if (p.conversion_rate < avgRate * 0.5 && p.visits > 0) {
          perfTag = '<span class="tag fail">📉 Abaixo da média</span>';
        } else {
          perfTag = '<span class="tag pending">Normal</span>';
        }
        tr.appendChild(el('td', { html: perfTag }));
        tbody.appendChild(tr);
      });
    } catch (e) {
      tbody.innerHTML = `<tr><td colspan="6" class="muted small" style="padding:20px;text-align:center;color: var(--danger-text)">Erro: ${esc(e.message)}</td></tr>`;
    }
  }

  // ─── Queue management ───────────────────────────────────────────
  async function loadQueue() {
    const tbody = document.querySelector('#queue-table tbody');
    if (!tbody) return;
    tbody.innerHTML = '<tr><td colspan="6" class="muted small" style="padding:20px;text-align:center">Carregando…</td></tr>';
    try {
      const queue = await api('/api/queue/list');
      const count = $('queue-count');
      if (count) count.textContent = `${queue.length} pedido(s) na fila`;
      tbody.innerHTML = '';
      if (!queue.length) {
        tbody.innerHTML = '<tr><td colspan="6" class="muted small" style="padding:20px;text-align:center">Fila vazia 🎉</td></tr>';
        return;
      }
      const STAGE = {
        waiting_chat: ['pending', '⏳ Aguardando chat'], sending: ['sending', '✉ Enviando'],
        retrying: ['fail', '🔁 Tentando de novo'], confirming: ['done', '✔ Confirmando venda'],
      };
      const fmtIn = ts => {
        if (!ts) return '—';
        const diff = ts - Date.now();
        if (diff <= 0) return 'no próximo minuto';
        if (diff < 60000) return `em ${Math.round(diff / 1000)}s`;
        if (diff < 3600000) return `em ${Math.round(diff / 60000)} min`;
        return `em ${(diff / 3600000).toFixed(1)} h`;
      };
      queue.forEach(q => {
        const tr = el('tr');
        tr.appendChild(el('td', {}, q.is_template ? `Template${q.real_order_id ? ' · ' + q.real_order_id : ''}` : q.order_id));
        const buyerCell = el('td', {}, q.buyer || '—');
        if (q.recovered) buyerCell.appendChild(el('span', { class: 'tag pending', style: 'margin-left:6px' }, '🛟 recuperado'));
        tr.appendChild(buyerCell);
        tr.appendChild(el('td', {}, q.total_msgs ? `${q.msgs_sent}/${q.total_msgs}` : '—'));
        const st = STAGE[q.stage] || ['sending', q.stage || '—'];
        const stCell = el('td', {}, el('span', { class: `tag ${st[0]}` }, st[1]));
        if (q.last_error) stCell.appendChild(el('div', { class: 'muted small', style: 'margin-top:4px' }, q.last_error));
        tr.appendChild(stCell);
        let next = fmtIn(q.hold_until || q.next_send_at);
        if (q.stage === 'waiting_chat') next = 'verificando a cada 5–30 min';
        tr.appendChild(el('td', {}, next));
        const actionsCell = el('td');
        if (q.stage !== 'confirming') {
          actionsCell.appendChild(el('button', { class: 'btn green sm', onclick: () => forceSend(q.order_id, q.buyer) }, '⚡ Forçar envio'));
        }
        tr.appendChild(actionsCell);
        tbody.appendChild(tr);
      });
    } catch (e) {
      tbody.innerHTML = `<tr><td colspan="6" class="muted small" style="padding:20px;text-align:center;color: var(--danger-text)">Erro: ${esc(e.message)}</td></tr>`;
    }
  }

  async function forceSend(orderId, buyer) {
    if (!await confirm(`Forçar envio: ${buyer || orderId}`,
      `Libera o envio agora, mesmo sem o sistema ter detectado o chat aberto, e zera as esperas de nova tentativa. As mensagens saem no próximo ciclo (até 1 minuto). Use se você confirmou que o chat está aberto.`,
      'Forçar envio')) return;
    try {
      await api('/api/order/force_send', { method: 'POST', body: { order_id: orderId }});
      toast('Liberado — o envio acontece em até 1 minuto', 'ok');
      setTimeout(loadQueue, 3000);
      refresh();
    } catch (e) { toast(e.message, 'err'); }
  }

  // ════════════ LOG DE ATIVIDADE (Dashboard) ════════════
  // The lines come with /api/status, every poll — no request of its own.
  state.fullLogs = [];
  state.logSig = '';
  const LOG_EVENT = /[✅⏭📦🔍💬⚠❌✔🚫🗑]/u; // "u": without it any emoji (💓 too) matched by half
  function filteredLogs() {
    const q = ($('log-search')?.value || '').toLowerCase();
    const f = $('log-filter')?.value || '';
    let lines = state.fullLogs;
    if (q) lines = lines.filter(l => String(l).toLowerCase().includes(q));
    if (f) {
      const not = f.startsWith('!'), re = new RegExp(not ? f.slice(1) : f, 'u');
      lines = lines.filter(l => re.test(String(l)) !== not);
    }
    return lines;
  }
  function renderFullLogs() {
    const box = $('log-full');
    if (!box) return;
    const lines = filteredLogs();
    const cnt = $('log-count');
    if (cnt) cnt.textContent = state.fullLogs.length ? `${lines.length} de ${state.fullLogs.length} linha(s)` : '';
    const top = box.scrollTop;
    box.innerHTML = '';
    if (!lines.length) {
      box.appendChild(el('div', { class: 'log-empty' }, state.fullLogs.length ? 'Nada encontrado.' : 'Nenhum log ainda. Aguardando atividade…'));
      return;
    }
    const frag = document.createDocumentFragment();
    lines.forEach(l => frag.appendChild(el('div', { class: 'log-line' + (LOG_EVENT.test(l) ? ' event' : '') }, l)));
    box.appendChild(frag);
    box.scrollTop = top; // a new poll does not throw you back to the top
  }

  function exportLogs() {
    const lines = filteredLogs();
    if (!lines.length) { toast('Nada para exportar', 'warn'); return; }
    const blob = new Blob([lines.join('\n')], { type: 'text/plain;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `ml-sender-log-${new Date().toISOString().slice(0, 10)}.txt`;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  // ════════════ REGISTRO DE AÇÕES (v6.39) ════════════
  // Everything the system did — answers, messages, receipts, prices, listings —
  // each with the page of Mercado Livre where it can be checked.
  state.act = { entries: [], have: [], today: '', days: 0, at: 0, seq: 0, shown: 300 };
  state.regTab = (() => { try { return localStorage.getItem('mlas_reg_tab') === 'tech' ? 'tech' : 'acts'; } catch { return 'acts'; } })();
  const ACT_KIND = {
    q_ans: ['❓', 'Pergunta respondida no anúncio'], chat_ans: ['💬', 'Mensagem respondida na venda'],
    pass: ['🙋', 'Passou para você'], late: ['⏱', 'Resposta da IA fora do prazo — não enviada'],
    msg: ['✉️', 'Mensagem automática'], receipt: ['📄', 'Recibo enviado'],
    confirm: ['✔️', 'Venda confirmada (entrega + qualificação positiva)'], price: ['🏷', 'Preço alterado'],
    item: ['🛠', 'Anúncio alterado'], item_new: ['🆕', 'Anúncio criado'], broadcast: ['📢', 'Mensagem em massa enviada'],
    kb: ['💾', 'Resposta guardada na base da IA'], q_del: ['🗑', 'Pergunta excluída'], arch_del: ['🗄', 'Arquivo de pedidos apagado'],
  };
  const ACT_GROUP = { answers: ['q_ans', 'chat_ans'], items: ['item', 'item_new'], pass: ['pass', 'late'] };
  const ACT_BY = {
    ia: ['🤖', 'A IA, sozinha'], auto: ['⚙️', 'Automático'], painel: ['👤', 'Você, pelo painel'], tg: ['👤', 'Você, pelo Telegram'],
    ia_tg: ['🤖', 'Sugestão da IA aprovada por você no Telegram'], ia_painel: ['🤖', 'Sugestão da IA enviada por você no painel'],
  };
  const foldText = t => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  const actWhoMatch = (e, who) => !who || (who === 'ia' ? /^ia/.test(e.by) : who === 'you' ? ['painel', 'tg', 'ia_tg', 'ia_painel'].includes(e.by) : e.by === who);
  const mlSaleUrl = id => `https://www.mercadolivre.com.br/vendas/${encodeURIComponent(id)}/detalhe`;
  const actDayOf = t => new Date(Number(t) - 3 * 3600000).toISOString().slice(0, 10);
  const actDayBack = (day, n) => new Date(Date.parse(`${day}T12:00:00Z`) - n * 86400000).toISOString().slice(0, 10);
  // the page of Mercado Livre where this can be checked
  function actLinks(e) {
    const L = [];
    const sale = String(e.pack || e.order || '').split(/[,\s]+/)[0];
    const item = /^MLB\d+$/i.test(e.item || '') ? String(e.item).toUpperCase() : '';
    const itemHref = /^https:\/\/\S+$/.test(e.link || '') ? e.link : item ? itemUrl(item) : '';
    const onItem = e.k === 'q_ans' || ((e.k === 'pass' || e.k === 'late') && e.kind === 'question');
    if (onItem && itemHref) L.push(['Ver a pergunta no anúncio ↗', itemHref, 'A resposta publicada aparece em "Perguntas e respostas", na página do anúncio']);
    else if (/^\d{6,}$/.test(sale) && ['chat_ans', 'msg', 'receipt', 'confirm', 'broadcast', 'pass', 'late'].includes(e.k))
      L.push(['Ver a venda no Mercado Livre ↗', mlSaleUrl(sale), 'No detalhe da venda ficam as mensagens trocadas com o comprador']);
    if (!onItem && itemHref && ['price', 'item', 'item_new', 'chat_ans', 'pass'].includes(e.k)) L.push(['Ver o anúncio ↗', itemHref, '']);
    return L;
  }
  function actLines(e) {
    const brl = v => `R$ ${Number(v).toFixed(2).replace('.', ',').replace(/\B(?=(\d{3})+(?!\d))/g, '.')}`;
    const L = [];
    const q = lbl => e.q ? L.push([lbl, e.q]) : 0;
    switch (e.k) {
      case 'q_ans': q('Pergunta'); L.push(['Resposta publicada', e.a || '']); break;
      case 'q_del': q('Pergunta'); L.push(['Por quê', 'o anúncio não estava ativo — o Mercado Livre não aceita resposta']); break;
      case 'arch_del': L.push(['Meses apagados', String(e.n ?? 0)]); break;
      case 'chat_ans': q('Comprador escreveu'); L.push(['Resposta enviada', e.a || '']); if (e.note) L.push(['Obs.', e.note]); break;
      case 'pass':
        q(e.kind === 'question' ? 'Pergunta' : 'Comprador escreveu');
        if (e.sug) L.push(['Sugestão da IA (não enviada)', e.sug]);
        L.push(['Por quê', e.reason || (e.by === 'auto' ? 'a IA está desligada para este tipo de mensagem' : 'a IA preferiu não responder sozinha')]);
        L.push(['Onde responder', e.tg ? 'avisado no seu Telegram (responda por lá) ou no Mercado Livre' : `no Mercado Livre ou no painel (${e.kind === 'question' ? 'Conversas → Perguntas' : 'Conversas'})`]);
        break;
      case 'late': q(e.kind === 'question' ? 'Pergunta' : 'Comprador escreveu'); L.push(['A IA teria respondido', e.a || '(vazio)']); L.push(['Por quê não foi', 'chegou depois de 3 minutos — a pergunta já tinha passado para você']); break;
      case 'msg': case 'broadcast': L.push(['Texto enviado', e.text || '']); break;
      case 'receipt': if (e.q) L.push(['Pedido do comprador', e.q]); if (e.value) L.push(['Valor no recibo', e.value]); break;
      case 'confirm': L.push(['O que foi feito', 'a venda foi marcada como entregue, com qualificação positiva ao comprador']); break;
      case 'price': L.push(['Preço', `${e.from ? `${brl(e.from)} → ` : ''}${brl(e.price)}`]); if (e.src && e.by === 'auto') L.push(['Origem', e.src]); break;
      case 'item': L.push(['O que mudou', e.what || '']); break;
      case 'item_new': L.push(['Anúncio', [e.what, e.lt, e.price ? brl(e.price) : '', e.acc ? `na ${e.acc}` : ''].filter(Boolean).join(' · ')]); break;
    }
    return L;
  }
  const actContext = e => [e.buyer, e.order ? `pedido ${e.order}` : '', e.title || e.item || '', e.k === 'msg' && e.total ? `mensagem ${e.n} de ${e.total}` : '']
    .filter(Boolean).join(' · ');
  // Dashboard: [Registro | Log de atividade]. The tab chosen is remembered in this browser.
  function regTab(name) {
    state.regTab = name === 'tech' ? 'tech' : 'acts';
    try { localStorage.setItem('mlas_reg_tab', state.regTab); } catch { /* modo privado */ }
    regInit();
  }
  function regInit() {
    $$('[data-reg-tab]').forEach(b => { const on = b.dataset.regTab === state.regTab; b.classList.toggle('active', on); b.setAttribute('aria-pressed', String(on)); });
    $('reg-acts')?.classList.toggle('hidden', state.regTab !== 'acts');
    $('reg-tech')?.classList.toggle('hidden', state.regTab !== 'tech');
    if (state.regTab === 'tech') { renderFullLogs(); return; }
    if (Date.now() - state.act.at > 60000 || !state.act.days) actLoad(false); else actRender();
  }
  // loads the chosen period 7 days at a time (newest first), drawing as it goes.
  // Once the period is on screen, the refresh asks only for today (a small
  // request every minute instead of the whole period).
  async function actLoad(full = true) {
    const want = Number($('act-period')?.value) || 7, seq = ++state.act.seq;
    const box = $('act-list'); if (!box) return;
    const today = actDayOf(Date.now());
    const quick = !full && state.act.days >= want && state.act.today === today;
    const keep = quick ? state.act.entries.filter(e => actDayOf(e.t) < today) : [];
    if (!quick && (!state.act.entries.length || full)) box.innerHTML = '<div class="muted small act-empty">Carregando o registro…</div>';
    const got = [], seen = new Set();
    try {
      let end = '', loaded = 0;
      const total = quick ? 1 : want;
      while (loaded < total) {
        const n = Math.min(7, total - loaded);
        const r = await api(`/api/actlog?days=${n}${end ? `&day=${end}` : ''}`);
        if (seq !== state.act.seq) return; // another period was chosen meanwhile
        state.act.today = r.today || state.act.today; state.act.have = r.have || state.act.have;
        for (const e of r.entries || []) if (!seen.has(e.id)) { seen.add(e.id); got.push(e); }
        const gotDays = (r.days || []).length || n; // a heavy week comes back in smaller pieces
        loaded += gotDays; end = actDayBack((r.days || [])[gotDays - 1] || actDayBack(end || state.act.today, n - 1), 1);
        state.act.entries = [...got, ...keep.filter(e => !seen.has(e.id))];
        if (!quick) state.act.days = loaded;
        actRender();
      }
      state.act.days = want; state.act.at = Date.now();
    } catch (e) {
      if (seq === state.act.seq) box.innerHTML = `<div class="small act-empty" style="color: var(--danger-text)">Não consegui carregar o registro: ${esc(e.message)}</div>`;
      return;
    }
    clearTimeout(state.actTimer);
    state.actTimer = setTimeout(() => { if (state.currentScreen === 'dashboard' && state.regTab === 'acts' && !document.hidden) actLoad(false); }, 60000);
  }
  function actFiltered() {
    const type = $('act-type')?.value || '', who = $('act-who')?.value || '';
    const words = foldText($('act-search')?.value || '').split(/\s+/).filter(Boolean);
    const kinds = type ? (ACT_GROUP[type] || [type]) : null;
    return state.act.entries.filter(e => (!kinds || kinds.includes(e.k)) && actWhoMatch(e, who)
      && (!words.length || (h => words.every(w => h.includes(w)))(foldText([e.q, e.a, e.text, e.sug, e.reason, e.buyer, e.order, e.pack, e.item, e.title, e.what, e.qid].filter(Boolean).join(' ')))));
  }
  function actSummary() {
    const box = $('act-summary'); if (!box) return;
    const c = {}; for (const e of state.act.entries) c[e.k] = (c[e.k] || 0) + 1;
    const ia = state.act.entries.filter(e => (e.k === 'q_ans' || e.k === 'chat_ans') && e.by === 'ia').length;
    const per = { 1: 'Hoje', 2: 'Hoje e ontem', 7: 'Últimos 7 dias', 30: 'Últimos 30 dias', 90: 'Últimos 90 dias' }[state.act.days] || `Últimos ${state.act.days} dias`;
    const parts = [];
    const ans = (c.q_ans || 0) + (c.chat_ans || 0);
    if (ans) parts.push(`${ans} resposta(s) a compradores${ia ? ` (${ia} pela IA sozinha)` : ''}`);
    if (c.pass) parts.push(`${c.pass} passaram para você`);
    if (c.msg) parts.push(`${c.msg} mensagem(ns) automática(s)`);
    if (c.receipt) parts.push(`${c.receipt} recibo(s)`);
    if (c.confirm) parts.push(`${c.confirm} venda(s) confirmada(s)`);
    if (c.price) parts.push(`${c.price} preço(s) alterado(s)`);
    if ((c.item || 0) + (c.item_new || 0)) parts.push(`${(c.item || 0) + (c.item_new || 0)} anúncio(s) criados ou alterados`);
    if (c.broadcast) parts.push(`${c.broadcast} mensage${c.broadcast > 1 ? 'ns' : 'm'} em massa`);
    if (c.kb) parts.push(`${c.kb} resposta(s) guardada(s) na base da IA`);
    box.textContent = parts.length ? `${per}: ${parts.join(' · ')}.` : '';
  }
  function actRender() {
    const box = $('act-list'); if (!box) return;
    actSummary();
    const list = actFiltered();
    box.innerHTML = '';
    if (!list.length) {
      box.appendChild(el('div', { class: 'muted small act-empty' }, state.act.entries.length ? 'Nada com esses filtros.'
        : 'Nada registrado neste período. O registro começou na versão 6.39 — o que aconteceu antes está na aba "Log de atividade", ao lado.'));
      return;
    }
    const fmtDay = d => {
      const lbl = new Date(`${d}T12:00:00Z`).toLocaleDateString('pt-BR', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' });
      return d === state.act.today ? `Hoje — ${lbl}` : d === actDayBack(state.act.today, 1) ? `Ontem — ${lbl}` : lbl.charAt(0).toUpperCase() + lbl.slice(1);
    };
    let day = '';
    for (const e of list.slice(0, state.act.shown)) {
      const d = actDayOf(e.t);
      if (d !== day) { day = d; box.appendChild(el('div', { class: 'act-day' }, fmtDay(d))); }
      const [ico, label] = e.k === 'msg' && e.test ? ['✉️', 'Mensagem de teste enviada'] : e.k === 'msg' && e.tpl ? ['✉️', 'Mensagem de modelo enviada'] : ACT_KIND[e.k] || ['•', e.k];
      const [wIco, wLbl] = ACT_BY[e.by] || ['•', e.by || ''];
      const who = e.by === 'ia' || /^ia_/.test(e.by) ? `${wLbl}${e.model ? ` · ${e.model}` : ''}${e.src === 'local_agent' ? ' (no seu computador)' : ''}` : wLbl;
      const time = new Date(e.t).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', timeZone: 'America/Sao_Paulo' });
      const row = el('div', { class: `act-row k-${e.k} by-${String(e.by || '').replace(/[^a-z_]/g, '')}` });
      row.appendChild(el('div', { class: 'act-top' }, el('span', { class: 'act-time' }, time), el('span', { class: 'act-kind' }, `${ico} ${label}`),
        el('span', { class: 'act-who' }, `${wIco} ${who}`)));
      const ctx = actContext(e); if (ctx) row.appendChild(el('div', { class: 'act-ctx muted small' }, ctx));
      for (const [k, v] of actLines(e)) row.appendChild(el('div', { class: 'act-line' }, el('span', { class: 'act-lbl' }, `${k}: `), el('span', { class: 'act-val' }, v)));
      const links = actLinks(e);
      if (links.length) row.appendChild(el('div', { class: 'act-links' }, ...links.map(([t, href, tip]) => el('a', { href, target: '_blank', rel: 'noopener', class: 'act-link', title: tip || '' }, t))));
      box.appendChild(row);
    }
    if (list.length > state.act.shown) box.appendChild(el('div', { class: 'act-more' }, el('button', { class: 'btn ghost sm', type: 'button',
      onclick: () => { state.act.shown += 300; actRender(); } }, `Mostrar mais (${list.length - state.act.shown})`)));
  }
  function actExport() {
    const list = actFiltered();
    if (!list.length) { toast('Nada para exportar com esses filtros', 'warn'); return; }
    const q = v => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const head = ['data', 'hora', 'o que', 'quem', 'comprador', 'pedido', 'anúncio', 'título', 'pergunta ou mensagem do comprador', 'resposta ou texto enviado', 'sugestão da IA', 'motivo / detalhe', 'link para conferir'];
    const rows = list.map(e => {
      const dt = new Date(e.t);
      const links = actLinks(e).map(x => x[1]).join(' ');
      return [actDayOf(e.t).split('-').reverse().join('/'), dt.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', timeZone: 'America/Sao_Paulo' }),
        (ACT_KIND[e.k] || [, e.k])[1], (ACT_BY[e.by] || [, e.by])[1] + (e.model ? ` · ${e.model}` : ''), e.buyer, e.order || e.pack, e.item, e.title,
        e.q, e.a || e.text, e.sug, [e.reason, e.what, e.note, e.k === 'price' ? `${e.from || ''} → ${e.price}` : ''].filter(Boolean).join(' · '), links].map(q).join(',');
    });
    const blob = new Blob(['﻿' + [head.map(q).join(','), ...rows].join('\n')], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `registro-${state.act.today || new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  // ════════════ CSV DE PRODUTOS ════════════
  async function exportProductsCSV() {
    if (!state.products.length) { toast('Carregue os produtos primeiro', 'warn'); return; }
    // messages were never exported before (wrong variable) — load them all first
    const all = await loadAllMessages();
    const q = v => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const head = ['id', 'title', 'enabled', 'delay_min', 'delay_max', 'product_key', 'msg1', 'msg2', 'msg3', 'msg4'];
    const rows = state.products.map(p => {
      const msgs = (all && all[p.id]) || [];
      return [p.id, p.title || '', p.enabled ? 1 : 0, p.delay_min ?? 15, p.delay_max ?? 90,
              p.product_key || '', msgs[0] || '', msgs[1] || '', msgs[2] || '', msgs[3] || ''].map(q).join(',');
    });
    const blob = new Blob(['\ufeff' + [head.join(','), ...rows].join('\n')], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `produtos-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  // Parser de CSV que respeita aspas e quebras de linha dentro do campo
  function parseCSV(text) {
    const rows = []; let row = [], cur = '', inQ = false;
    text = text.replace(/^\ufeff/, '');
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (inQ) {
        if (c === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else inQ = false; }
        else cur += c;
      } else if (c === '"') inQ = true;
      else if (c === ',' || c === ';') { row.push(cur); cur = ''; }
      else if (c === '\n') { row.push(cur); rows.push(row); row = []; cur = ''; }
      else if (c !== '\r') cur += c;
    }
    if (cur.length || row.length) { row.push(cur); rows.push(row); }
    return rows.filter(r => r.some(c => String(c).trim()));
  }

  async function importProductsCSV(file) {
    try {
      const rows = parseCSV(await file.text());
      if (rows.length < 2) { toast('CSV vazio ou sem linhas de dados', 'err'); return; }
      const head = rows[0].map(h => h.trim().toLowerCase());
      const col = n => head.indexOf(n);
      if (col('id') < 0) { toast('CSV precisa ter a coluna "id"', 'err'); return; }
      const items = rows.slice(1).map(r => {
        const get = n => { const i = col(n); return i >= 0 ? r[i] : undefined; };
        const msgs = ['msg1', 'msg2', 'msg3', 'msg4'].map(get).filter(x => x && String(x).trim());
        const it = { id: (get('id') || '').trim() };
        const en = get('enabled');
        if (en !== undefined && String(en).trim() !== '') it.enabled = ['1', 'true', 'sim', 'yes'].includes(String(en).trim().toLowerCase());
        if (get('delay_min') !== undefined && String(get('delay_min')).trim() !== '') it.delay_min = Number(get('delay_min'));
        if (get('delay_max') !== undefined && String(get('delay_max')).trim() !== '') it.delay_max = Number(get('delay_max'));
        if (get('product_key') !== undefined && String(get('product_key')).trim() !== '') it.product_key = get('product_key');
        if (msgs.length) it.messages = msgs;
        return it;
      }).filter(i => i.id);
      if (!items.length) { toast('Nenhuma linha válida no CSV', 'err'); return; }
      if (!await confirm('Importar CSV',
        `Vai atualizar ${items.length} anúncio(s) com os dados do arquivo. Anúncios que não existirem na conta são ignorados. Esta ação sobrescreve mensagens e delays dos anúncios listados.`,
        'Importar')) return;
      const r = await api('/api/products/bulk_import', { method: 'POST', body: { items } });
      toast(`${r.updated} anúncio(s) atualizado(s)${r.skipped_count ? ` · ${r.skipped_count} ignorado(s)` : ''}`, 'ok');
      loadProducts();
    } catch (e) { toast(e.message, 'err'); }
  }

  // ════════════ RESPOSTAS RÁPIDAS ════════════
  state.quickReplies = [];

  async function loadQuickReplies() {
    try { state.quickReplies = await api('/api/quick_replies'); } catch { state.quickReplies = []; }
    renderQuickRepliesConfig();
  }

  function renderQuickRepliesConfig() {
    const cont = $('qr-list');
    if (!cont) return;
    cont.innerHTML = '';
    if (!state.quickReplies.length) {
      cont.innerHTML = '<div class="muted small">Nenhuma resposta rápida. Ex.: "Envio imediato" → "Sim! A entrega é automática e imediata."</div>';
      return;
    }
    state.quickReplies.forEach((qr, i) => {
      const item = el('div', { class: 'ai-faq-item' });
      const fields = el('div', { class: 'faq-fields' });
      const l = el('input', { placeholder: 'Rótulo do botão (ex: Envio imediato)' });
      l.value = qr.label || ''; l.oninput = () => state.quickReplies[i].label = l.value;
      const t = el('input', { placeholder: 'Texto que será enviado' });
      t.value = qr.text || ''; t.oninput = () => state.quickReplies[i].text = t.value;
      fields.append(l, t);
      const del = el('button', { class: 'btn ghost sm', onclick: () => { state.quickReplies.splice(i, 1); renderQuickRepliesConfig(); } }, '✕');
      item.append(fields, del);
      cont.appendChild(item);
    });
  }

  async function saveQuickReplies() {
    try {
      const r = await api('/api/quick_replies', { method: 'POST', body: { items: state.quickReplies } });
      toast(`${r.count} resposta(s) rápida(s) salva(s)`, 'ok');
      loadQuickReplies();
    } catch (e) { toast(e.message, 'err'); }
  }


  // ════════════ TELEGRAM ════════════
  const TG_ALERTS = [
    ['new_question', 'Pergunta ou mensagem de comprador para você responder',
      'Chega quando um comprador pergunta num anúncio ou escreve numa venda e a IA não respondeu sozinha (ou está desligada). Desligado, essas mensagens só aparecem no painel, em Conversas.'],
    ['ai_auto', 'IA respondeu sozinha', 'Uma cópia de cada resposta que a IA publicou ou enviou sozinha, para você acompanhar.'],
    ['receipt', 'Recibo enviado (ou que não deu para enviar)', 'Avisa quando um recibo saiu sozinho, ou quando o comprador pediu e não deu para mandar.'],
    ['catalog', 'Catálogo: perdeu o 1º lugar / preço ajustado', 'Quando um anúncio seu de catálogo perde o 1º lugar (com botão para aplicar o preço) ou quando o preço foi ajustado sozinho.'],
    ['claim', 'Reclamação aberta', 'Quando um comprador abre reclamação. As mensagens automáticas daquela venda param na hora.'],
    ['token_fail', 'Falha ao renovar token', 'Quando o sistema não consegue renovar o acesso à sua conta do Mercado Livre. Se continuar, refaça a autorização em Configurações → Autorização do Mercado Livre.'],
    ['rate_limit', 'Rate limit do ML', 'Quando o Mercado Livre pede uma pausa por excesso de pedidos ao sistema. Os envios esperam alguns minutos e voltam sozinhos.'],
    ['recovered', 'Pedido recuperado', 'Quando uma venda que não chegou pelo aviso do Mercado Livre é encontrada na conferência a cada 10 minutos e entra na fila.'],
    ['key_low', 'Estoque de chaves baixo', 'Quando as chaves de um anúncio estão acabando, acabaram ou faltou chave para uma venda (o anúncio em modo Estoque é pausado).'],
    ['watchdog', 'Verificação de saúde', 'Conferência de hora em hora: token sem renovar, envio pausado, venda presa na fila há mais de 2 h, IA do computador desligada com perguntas esperando.'],
    ['daily_summary', 'Resumo diário', 'Às 23h50: vendas do dia, mensagens enviadas, vendas confirmadas, falhas e o que ficou na fila.'],
  ];
  state.tgAlerts = {};

  async function loadTelegram() {
    try {
      const tg = await api('/api/telegram');
      state.tgAlerts = tg.alerts || {};
      const st = $('tg-status');
      if (st) st.textContent = tg.enabled && tg.chat_id
        ? `✓ Conectado (chat ${tg.chat_id})`
        : (tg.has_token ? '⚠ Token salvo, mas não conectado — envie /start no bot e clique em Conectar' : '⚠ Não configurado');
      const box = $('tg-alerts');
      if (box) {
        box.innerHTML = '<div class="muted small" style="margin-bottom:6px">Quais alertas receber:</div>';
        TG_ALERTS.forEach(([k, label, help]) => {
          const row = el('label', { class: 'switch-row' });
          const cb = el('input', { type: 'checkbox' });
          cb.checked = state.tgAlerts[k] !== false;
          cb.onchange = () => state.tgAlerts[k] = cb.checked;
          row.append(cb, el('span', help ? { 'data-help': help } : {}, label));
          box.appendChild(row);
        });
      }
      const tw = $('tg-twoway');
      const connected = !!(tg.enabled && tg.chat_id);
      if (tw) { tw.checked = !!tg.two_way; tw.disabled = !connected; }
      const tws = $('tg-twoway-status');
      if (tws) tws.textContent = !connected ? 'Conecte o Telegram acima para usar.'
        : !tg.two_way ? ''
        : tg.hook && tg.hook.ok ? '✓ Ativo — responda as mensagens do bot para falar com os compradores.'
        : `⚠ O Telegram não está entregando as respostas${tg.hook && tg.hook.last_error ? ` (${tg.hook.last_error})` : ''} — desligue e ligue de novo.`;
      const bk = $('tg-backup-info');
      if (bk) bk.textContent = tg.last_backup
        ? `📦 Último backup semanal enviado em ${new Date(Number(tg.last_backup)).toLocaleString('pt-BR')}`
        : '📦 O backup semanal começa a ser enviado assim que o Telegram estiver conectado.';
    } catch (e) { /* silent */ }
  }

  async function connectTelegram() {
    const token = $('tg-token')?.value.trim();
    try {
      const r = await api('/api/telegram/connect', { method: 'POST', body: token ? { token } : {} });
      toast(`Conectado${r.name ? ' — ' + r.name : ''}. Veja a mensagem no Telegram.`, 'ok');
      if ($('tg-token')) $('tg-token').value = '';
      loadTelegram();
    } catch (e) { toast(e.message, 'err'); }
  }

  async function saveTelegramAlerts() {
    try {
      await api('/api/telegram', { method: 'POST', body: { alerts: state.tgAlerts } });
      toast('Alertas salvos', 'ok');
    } catch (e) { toast(e.message, 'err'); }
  }

  // ════════════ RECIBO DE VENDA ════════════
  const RC_VARS = [
    ['vendedor', 'seu nome'], ['doc_vendedor', 'seu CPF/CNPJ'], ['doc_vendedor_tipo', '"CPF" ou "CNPJ"'], ['cidade', 'sua cidade'],
    ['pedido', 'nº do pedido'], ['data_venda', 'data da venda'], ['data_venda_extenso', 'data da venda por extenso'], ['data_hoje', 'hoje, por extenso'],
    ['produto', 'título do anúncio'], ['variacao', 'cor, tamanho…'], ['quantidade', '01 (uma) unidade'], ['quantidade_numero', 'só o número'],
    ['codigo_anuncio', 'MLB…'], ['sku', 'seu SKU'], ['valor', 'R$ 799,00'], ['valor_extenso', 'valor por extenso'], ['valor_unitario', 'preço unitário'],
    ['forma_pagamento', 'Pix, cartão…'], ['comprador', 'nome ou razão social'], ['doc_comprador', 'CPF/CNPJ do comprador'], ['doc_comprador_tipo', '"CPF" ou "CNPJ"'],
    ['ie_comprador', 'inscrição estadual'], ['apelido', 'apelido no ML'], ['primeiro_nome', 'primeiro nome'], ['garantia', '03 (três) meses'],
    ['endereco', 'rua e número'], ['complemento', 'complemento/referência'], ['bairro', 'bairro'], ['cidade_entrega', 'cidade da entrega'],
    ['uf', 'estado'], ['cep', 'CEP'], ['destinatario', 'quem recebe'],
  ];
  state.rc = null; state.rcFocus = 'rc-body';
  const rcVal = (id, v) => { const e = $(id); if (e) { if (e.type === 'checkbox') e.checked = !!v; else e.value = v ?? ''; } };
  async function loadReceipt() {
    let rc;
    try { rc = await api('/api/receipt/config'); } catch (e) { return; }
    state.rc = rc;
    rcVal('rc-enabled', rc.enabled); rcVal('rc-auto', rc.auto_on_request);
    rcVal('rc-name', rc.seller_name); rcVal('rc-doc', rc.seller_doc); rcVal('rc-city', rc.city); rcVal('rc-warranty', rc.warranty_default);
    rcVal('rc-message', rc.message); rcVal('rc-keywords', rc.keywords); rcVal('rc-title', rc.title); rcVal('rc-body', rc.body);
    rcVal('rc-signer', rc.signer); rcVal('rc-file', rc.file_name); rcVal('rc-sigw', rc.sig_width || 220);
    rcRenderSig(rc.has_sig ? rc.sig_preview : '');
    rcCount();
    const box = $('rc-vars');
    if (box && !box.childElementCount) {
      box.appendChild(el('span', { class: 'muted small' }, 'Variáveis: '));
      RC_VARS.forEach(([k, d]) => box.appendChild(el('button', { class: 'rc-var', type: 'button', title: d, onclick: () => rcInsert(`{${k}}`) }, `{${k}}`)));
      // ✨ optimize the receipt text and the message that goes with it
      const one = id => ({ get: () => [$(id)?.value || ''], set: a => { const t = $(id); if (t) { t.value = a[0]; t.dispatchEvent(new Event('input', { bubbles: true })); } } });
      box.after(aiTplBox({ kind: 'receipt', vars: RC_VARS, ...one('rc-body') }));
      $('rc-message')?.closest('label')?.after(aiTplBox({ kind: 'receipt_msg', vars: RC_VARS, compact: true, ...one('rc-message') }));
    }
  }
  function rcRenderSig(src) {
    const img = $('rc-sig-img'), none = $('rc-sig-none');
    if (img) { img.classList.toggle('hidden', !src); if (src) img.src = src; else img.removeAttribute('src'); }
    if (none) none.classList.toggle('hidden', !!src);
    const del = $('btn-rc-sig-del'); if (del) del.disabled = !src;
  }
  function rcCount() {
    const n = ($('rc-message')?.value || '').length, out = $('rc-message-count');
    if (out) out.textContent = `(${n}/350)`;
  }
  // insert a variable where the cursor is (in the last field you clicked)
  function rcInsert(t) {
    const ta = $(state.rcFocus) || $('rc-body');
    if (!ta) return;
    const a = ta.selectionStart ?? ta.value.length, b = ta.selectionEnd ?? a;
    ta.value = ta.value.slice(0, a) + t + ta.value.slice(b);
    ta.focus(); try { ta.setSelectionRange(a + t.length, a + t.length); } catch { /* campo sem seleção */ }
    if (ta.id === 'rc-message') rcCount();
  }
  function rcCollect() {
    const v = id => $(id)?.value ?? '';
    return { enabled: !!$('rc-enabled')?.checked, auto_on_request: !!$('rc-auto')?.checked, seller_name: v('rc-name').trim(), seller_doc: v('rc-doc').trim(),
      city: v('rc-city').trim(), warranty_default: v('rc-warranty').trim(), message: v('rc-message'), keywords: v('rc-keywords'), title: v('rc-title'),
      body: v('rc-body'), signer: v('rc-signer'), file_name: v('rc-file').trim(), sig_width: Number(v('rc-sigw')) || 220 };
  }
  async function rcSave(silent) {
    const body = rcCollect();
    if (body.enabled && !body.seller_name) { toast('Para ativar, preencha seu nome (ou a razão social)', 'warn'); return false; }
    try {
      await api('/api/receipt/config', { method: 'POST', body });
      if (!silent) toast('Recibo salvo', 'ok');
      return true;
    } catch (e) { toast(e.message, 'err', 6000); return false; }
  }
  async function rcPreview(orderId) {
    const out = $('rc-result');
    if (out) out.textContent = 'Gerando o PDF…';
    try {
      const r = await apiFile('/api/receipt/preview', orderId ? { cfg: rcCollect(), order_id: orderId } : { cfg: rcCollect() });
      openBlob(r.blob, r.file || 'recibo_venda.pdf');
      if (out) out.textContent = r.message ? `Mensagem que vai junto: “${r.message}”` : '';
    } catch (e) { if (out) out.textContent = ''; toast(e.message, 'err', 7000); }
  }
  async function rcReset() {
    const d = state.rc?.defaults;
    if (!d) return;
    if (!await confirm('Restaurar modelo padrão', 'Título, texto, bloco da assinatura, nome do arquivo, mensagem e palavras voltam ao padrão (seus dados e a assinatura continuam). Só vale depois de Salvar.', 'Restaurar')) return;
    rcVal('rc-title', d.title); rcVal('rc-body', state.rc.default_body || d.body); rcVal('rc-signer', d.signer); rcVal('rc-file', d.file_name);
    rcVal('rc-message', d.message); rcVal('rc-keywords', d.keywords); rcCount();
    toast('Modelo padrão restaurado — clique em Salvar recibo para valer', 'ok', 5000);
  }
  // any image → JPEG on a white background, at most 900 px wide
  function rcToJpeg(file) {
    return new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onerror = () => reject(new Error('arquivo ilegível'));
      fr.onload = () => {
        const src = String(fr.result || '');
        let ctx = null;
        try { ctx = document.createElement('canvas').getContext('2d'); } catch { ctx = null; }
        if (!ctx) { // without canvas, a JPEG goes as it is
          if (/^data:image\/jpeg;base64,/.test(src)) resolve(src); else reject(new Error('use uma imagem JPG'));
          return;
        }
        const img = new Image();
        img.onerror = () => reject(new Error('formato de imagem não suportado'));
        img.onload = () => {
          const k = Math.min(1, 900 / (img.naturalWidth || 900));
          const c = document.createElement('canvas');
          c.width = Math.max(1, Math.round((img.naturalWidth || 1) * k)); c.height = Math.max(1, Math.round((img.naturalHeight || 1) * k));
          const g = c.getContext('2d');
          g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); g.drawImage(img, 0, 0, c.width, c.height);
          resolve(c.toDataURL('image/jpeg', 0.9));
        };
        img.src = src;
      };
      fr.readAsDataURL(file);
    });
  }
  async function rcPickSignature(file) {
    if (file.size > 10e6) { toast('Imagem grande demais (máx. 10 MB)', 'warn'); return; }
    let dataUrl;
    try { dataUrl = await rcToJpeg(file); } catch (e) { toast('Não consegui ler a imagem: ' + e.message, 'err'); return; }
    try {
      await api('/api/receipt/signature', { method: 'POST', body: { image: dataUrl } });
      rcRenderSig(dataUrl);
      toast('Assinatura salva', 'ok');
    } catch (e) { toast(e.message, 'err', 6000); }
  }
  async function rcRemoveSignature() {
    if (!await confirm('Remover assinatura', 'O PDF passa a sair com uma linha para assinar à mão.', 'Remover', true)) return;
    try { await api('/api/receipt/signature', { method: 'POST', body: { remove: true } }); rcRenderSig(''); toast('Assinatura removida', 'ok'); }
    catch (e) { toast(e.message, 'err'); }
  }
  // Recibo de um pedido: ver o PDF ou enviar ao comprador (Pedidos e Conversas)
  function openReceiptModal(o) {
    const orderId = String(o.order_id || ''), packId = String(o.pack_id || '');
    const ref = orderId ? { order_id: orderId } : { pack_id: packId };
    const label = orderId ? `pedido ${orderId}` : `conversa ${packId}`;
    $('modal-title').textContent = 'Recibo de venda';
    const body = el('div');
    body.appendChild(el('p', {}, `${o.buyer ? o.buyer + ' — ' : ''}${label}`));
    body.appendChild(el('p', { class: 'muted small' }, 'Usa o modelo salvo em Configurações → Recibo de venda. Os dados do comprador vêm do Mercado Livre agora.'));
    if (state.rc && !state.rc.seller_name) body.appendChild(el('p', { class: 'cr-warn' }, 'Preencha seus dados em Configurações → Recibo de venda antes de enviar.'));
    $('modal-body').innerHTML = ''; $('modal-body').appendChild(body);
    $('modal-actions').innerHTML = '';
    const close = el('button', { class: 'btn ghost', onclick: () => $('modal').classList.add('hidden') }, 'Fechar');
    const view = el('button', { class: 'btn dark' }, '👁 Ver PDF');
    view.onclick = async () => {
      view.disabled = true;
      try { const r = await apiFile('/api/receipt/preview', { ...ref, pack: !orderId }); openBlob(r.blob, r.file || 'recibo_venda.pdf'); }
      catch (e) { toast(e.message, 'err', 7000); }
      finally { view.disabled = false; }
    };
    const send = el('button', { class: 'btn green' }, '📤 Enviar ao comprador');
    send.onclick = async () => {
      send.disabled = true; send.textContent = 'Enviando…';
      try {
        const r = await api('/api/receipt/send', { method: 'POST', body: ref });
        $('modal').classList.add('hidden');
        toast(`Recibo enviado (pedido ${r.sent.join(', ')})`, 'ok', 5000);
      } catch (e) { toast(e.message, 'err', 8000); send.disabled = false; send.textContent = '📤 Enviar ao comprador'; }
    };
    $('modal-actions').append(close, view, send);
    $('modal').classList.remove('hidden');
    if (!state.rc) loadReceipt();
  }

  // ════════════ CATÁLOGO ════════════
  state.catInfo = {}; state.catSettings = {}; state.catCfg = null; state.catLoading = false;
  state.catOpen = new Set(); state.catAll = new Set(); state.catProd = {}; // v6.36: competitor list opened inside each card
  async function loadCatalogCfg() {
    try {
      const c = await api('/api/catalog/config');
      state.catCfg = c;
      rcVal('cat-alert', c.alert); rcVal('cat-auto', c.auto_enabled); rcVal('cat-cooldown', c.cooldown_min); rcVal('cat-maxdrop', c.max_drop_pct);
      rcVal('cat-tax', c.tax_pct ? c.tax_pct : '');
    } catch (e) { /* silent */ }
  }
  async function saveCatalogCfg() {
    try {
      const r = await api('/api/catalog/config', { method: 'POST', body: { alert: !!$('cat-alert')?.checked, auto_enabled: !!$('cat-auto')?.checked,
        cooldown_min: Number($('cat-cooldown')?.value) || 30, max_drop_pct: Number($('cat-maxdrop')?.value) || 10,
        tax_pct: Number(String($('cat-tax')?.value || '').replace(',', '.')) || 0 } });
      state.catCfg = r.config;
      // the only place to change the tax: the Catálogo and the Otimizador use it in the profit
      const tax = Number(r.config?.tax_pct) || 0;
      for (const c of Object.values(state.catProd)) if (c.v) c.v.tax_pct = tax;
      if (state.opt?.cfg) state.opt.cfg.tax_pct = tax;
      for (const d of Object.values(state.opt?.det || {})) if (d.econ) d.econ.tax_pct = tax;
      toast('Catálogo salvo', 'ok');
    } catch (e) { toast(e.message, 'err'); }
  }
  const CAT_LABEL = { winning: ['done', '🏷 Ganhando'], sharing_first_place: ['sending', '🏷 Dividindo o 1º'], competing: ['fail', '🏷 Perdendo'], listed: ['pending', '🏷 Fora da disputa'] };
  const CAT_REASON = { reputation_below_threshold: 'reputação abaixo do exigido', shipping_mode: 'forma de envio não aceita', item_paused: 'anúncio pausado',
    item_not_opted_in: 'anúncio não participa do catálogo', winner_has_better_reputation: 'o vencedor tem reputação melhor' };
  const catBrl = v => 'R$ ' + Number(v || 0).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const catMaxDrop = () => Number(state.catCfg?.max_drop_pct) || 10;
  function catBadge(p) {
    const v = state.catInfo[p.id];
    if (!v) return el('span', { class: 'tag cat', title: 'Anúncio de catálogo — clique em 🏷 para ver o preço para ganhar' }, '🏷 Catálogo');
    if (v.error) return el('span', { class: 'tag pending', title: v.error }, '🏷 Catálogo (sem dados)');
    const [cls, txt] = CAT_LABEL[v.status] || ['pending', '🏷 Catálogo'];
    const extra = v.status === 'competing' && v.price_to_win ? ` · ganhar: ${catBrl(v.price_to_win)}` : '';
    return el('span', { class: `tag ${cls}`, title: 'Situação no catálogo' }, txt + extra);
  }
  // price to win for the catalog listings (20 per request)
  async function catLoad(ids, fresh) {
    if (state.catLoading || !ids.length) return;
    state.catLoading = true; catBar();
    try {
      for (let i = 0; i < ids.length; i += 20) {
        const r = await api(`/api/catalog?ids=${ids.slice(i, i + 20).join(',')}${fresh ? '&fresh=1' : ''}`);
        Object.assign(state.catInfo, r.items || {}); Object.assign(state.catSettings, r.settings || {});
        if (r.config) state.catCfg = r.config;
        if (r.rate_limited) { toast('O Mercado Livre pediu uma pausa — parte dos anúncios fica para depois', 'warn', 6000); break; }
        if (i + 20 < ids.length) await new Promise(res => setTimeout(res, 400));
      }
    } catch (e) { toast(e.message, 'err', 6000); }
    finally { state.catLoading = false; renderProducts(); }
  }
  function catBar() {
    const bar = $('prod-cat-bar');
    if (!bar) return;
    const cat = state.products.filter(p => p.catalog_listing);
    bar.classList.toggle('hidden', !cat.length);
    if (!cat.length) return;
    const n = s => cat.filter(p => state.catInfo[p.id]?.status === s).length;
    const known = cat.filter(p => state.catInfo[p.id] && !state.catInfo[p.id].error).length;
    bar.innerHTML = '';
    bar.appendChild(el('span', {}, `🏷 ${cat.length} anúncio(s) de catálogo`));
    const oldest = Math.min(...cat.map(p => Number(state.catInfo[p.id]?.at) || Infinity));
    if (known) bar.appendChild(el('span', { class: 'muted small' }, ` · ${n('winning')} ganhando · ${n('competing')} perdendo${n('sharing_first_place') ? ` · ${n('sharing_first_place')} dividindo` : ''}${known < cat.length ? ` · ${cat.length - known} sem verificar` : ''}${Number.isFinite(oldest) ? ` · lido ${catAgeText(oldest)}` : ''}`));
    const b = el('button', { class: 'btn ghost sm' }, state.catLoading ? 'Verificando…' : '↻ Ver preço para ganhar');
    b.disabled = state.catLoading;
    b.onclick = () => catLoad(cat.map(p => p.id), true);
    bar.appendChild(b);
    bar.appendChild(el('button', { class: 'btn dark sm', onclick: () => switchScreen('catalogo') }, '🏷 Abrir a tela Catálogo'));
  }
  async function openCatalog(p) {
    $('modal-title').textContent = '🏷 Catálogo';
    const body = el('div', { class: 'cat-modal' });
    body.appendChild(el('div', { class: 'muted small cat-modal-sub' }, `${p.title || p.id} · ${p.id} `, typeChip(p)));
    const info = el('div', { class: 'cat-info' }, el('div', { class: 'muted small' }, 'Consultando o Mercado Livre…'));
    body.appendChild(info);
    const s = state.catSettings[p.id] || { cat_min: p.cat_min || 0, cat_auto: !!p.cat_auto };
    const minIn = el('input', { type: 'number', min: '0', step: '0.01', placeholder: 'Ex.: 1200,00' });
    if (s.cat_min) minIn.value = String(s.cat_min);
    const autoCb = el('input', { type: 'checkbox' }); autoCb.checked = !!s.cat_auto;
    const form = el('div', { class: 'form-grid', style: 'margin-top:12px' },
      el('label', {}, 'Preço mínimo — nunca vender abaixo de (R$)', minIn),
      el('label', { class: 'switch-row' }, autoCb, el('span', {}, 'Ajustar sozinho para ganhar (só baixa até o necessário, nunca abaixo do mínimo)')));
    body.appendChild(form);
    const how = el('div', { class: 'muted small cat-how' });
    const howText = () => { how.textContent = `Como o ajuste funciona: o Mercado Livre calcula o preço exato que faz este anúncio ganhar. Se esse preço for igual ou maior que o seu mínimo, o preço vai direto para ele. Se for menor que o mínimo, nada muda — você só recebe o aviso. Ele nunca sobe o preço, e quedas maiores que ${String(catMaxDrop()).replace('.', ',')}% pedem sua confirmação no Telegram.`; };
    howText();
    body.appendChild(how);
    const what = el('div', { class: 'cat-what hidden' });
    body.appendChild(what);
    const note = el('div', { class: 'muted small' });
    if (!state.catCfg?.auto_enabled) note.textContent = 'O ajuste automático está desligado em Configurações → Catálogo (os avisos continuam).';
    body.appendChild(note);
    $('modal-body').innerHTML = ''; $('modal-body').appendChild(body);
    $('modal-actions').innerHTML = '';
    const close = el('button', { class: 'btn ghost', onclick: () => $('modal').classList.add('hidden') }, 'Fechar');
    const save = el('button', { class: 'btn blue' }, 'Salvar');
    const apply = el('button', { class: 'btn green hidden' }, 'Aplicar');
    save.onclick = async () => {
      const min = Number(String(minIn.value).replace(',', '.')) || 0;
      if (autoCb.checked && !(min > 0)) { toast('Para ajustar sozinho, defina o preço mínimo', 'warn'); return; }
      save.disabled = true;
      try {
        const r = await api('/api/product', { method: 'POST', body: { item_id: p.id, title: p.title || '', cat_min: min > 0 ? min : '', cat_auto: autoCb.checked } });
        state.catSettings[p.id] = { cat_min: Number(r.product?.cat_min) || 0, cat_auto: !!r.product?.cat_auto };
        p.cat_min = state.catSettings[p.id].cat_min; p.cat_auto = state.catSettings[p.id].cat_auto;
        toast('Catálogo do anúncio salvo', 'ok'); renderProducts();
      } catch (e) { toast(e.message, 'err'); }
      finally { save.disabled = false; }
    };
    $('modal-actions').append(close, save, apply);
    $('modal').classList.remove('hidden');
    let v;
    try {
      const r = await api(`/api/catalog?ids=${p.id}&winners=1&fresh=1`);
      v = r.items?.[p.id]; Object.assign(state.catSettings, r.settings || {}); if (r.config) state.catCfg = r.config;
      if (v) state.catInfo[p.id] = v;
    } catch (e) { info.innerHTML = ''; info.appendChild(el('div', { class: 'cr-warn err' }, e.message)); return; }
    info.innerHTML = '';
    if (!v || v.error) { info.appendChild(el('div', { class: 'cr-warn' }, `Sem dados do catálogo para este anúncio${v?.error ? `: ${v.error}` : ''}.`)); return; }
    const head = { winning: '✅ Você está ganhando o 1º lugar', sharing_first_place: '🤝 Você divide o 1º lugar', competing: '⚠ Você não está em 1º lugar', listed: '⏸ Fora da disputa' }[v.status] || v.status;
    info.appendChild(el('div', { class: 'cat-head' }, head));
    const grid = el('div', { class: 'cat-grid-info' });
    const cell = (k, val, extra) => { const d = el('div', {}, el('div', { class: 'muted small' }, k), el('strong', {}, val)); if (extra) d.appendChild(extra); grid.appendChild(d); };
    cell('Seu preço', catBrl(v.current_price), typeChip(p));
    if (v.price_to_win) cell('Preço para ganhar', catBrl(v.price_to_win));
    const w = v.winner;
    if (w) cell('1º lugar agora', `${catBrl(w.price)}${w.item_id === p.id ? ' (você)' : ''}`, winnerWho(w, p.id));
    info.appendChild(grid);
    const own = { listing_type: p.listing_type_id, ...boostHave(v.boosts) };
    const gap = v.status === 'competing' ? ownWinNote(w, p.id) || catGapNote(v.price_to_win, w, own) : '';
    if (gap) info.appendChild(el('div', { class: 'cat-gap' }, gap));
    const vs = { maximum: 'a maior parte', medium: 'uma parte', minimum: 'poucas' }[v.visit_share];
    if (vs) info.appendChild(el('div', { class: 'muted small' }, `Você recebe ${vs} das visitas desta página de produto.`));
    if (v.reason?.length) info.appendChild(el('div', { class: 'cr-warn' }, `Motivo: ${v.reason.map(x => CAT_REASON[x] || x).join(', ')}`));
    if (v.boosts?.length) {
      info.appendChild(el('div', { class: 'muted small', style: 'margin-top:8px' }, 'O que pesa para ganhar (além do preço):'));
      info.appendChild(boostList(v.boosts));
    }
    // manual "Aplicar": never below the minimum (the one typed now or the saved one)
    const savedMin = Number(state.catSettings[p.id]?.cat_min) || 0;
    const canApply = () => {
      const floor = Math.max(Number(String(minIn.value).replace(',', '.')) || 0, savedMin), ptw = Number(v.price_to_win) || 0;
      return v.status === 'competing' && ptw > 0 && !(floor && ptw < floor - 0.001);
    };
    apply.textContent = `Aplicar ${catBrl(v.price_to_win)}`;
    apply.onclick = async () => {
      if (!await confirm('Mudar o preço', `O anúncio passa de ${catBrl(v.current_price)} para ${catBrl(v.price_to_win)} no Mercado Livre.`, 'Aplicar')) return;
      try {
        const r = await api('/api/catalog/apply', { method: 'POST', body: { item_id: p.id, price: v.price_to_win, from: Number(v.current_price) || undefined } });
        p.price = r.price; delete state.catInfo[p.id];
        toast(`Preço atualizado: ${catBrl(r.price)}`, 'ok'); renderProducts();
        catLoad([p.id], true);
      } catch (e) { toast(e.message, 'err', 7000); }
    };
    // what the automatic adjustment would do with the minimum typed now
    const explain = () => {
      const min = Number(String(minIn.value).replace(',', '.')) || 0;
      const ptw = Number(v.price_to_win) || 0;
      apply.classList.toggle('hidden', !canApply());
      what.innerHTML = '';
      if (v.status !== 'competing' || !(ptw > 0) || !(ptw < v.current_price)) { what.classList.add('hidden'); return; }
      what.classList.remove('hidden');
      let t, cls = 'cat-what';
      if (ownWinNote(w, p.id)) { what.className = 'cat-what ok'; what.textContent = 'O ajuste automático não mexe neste anúncio enquanto o 1º lugar for outro anúncio seu.'; return; }
      if (!min) t = `Hoje: o Mercado Livre diz que este anúncio ganha a ${catBrl(ptw)}. Defina um mínimo para o ajuste automático poder agir.`;
      else if (ptw < min - 0.001) { t = `Com mínimo de ${catBrl(min)}: o preço para ganhar (${catBrl(ptw)}) fica abaixo dele, então o ajuste automático não mexe no preço — ele continua ${catBrl(v.current_price)} e você recebe o aviso. Baixar até ${catBrl(min)} não faria você ganhar.`; cls += ' warn'; }
      else {
        const drop = (v.current_price - ptw) / v.current_price * 100, maxDrop = catMaxDrop();
        t = drop > maxDrop + 1e-9
          ? `Com mínimo de ${catBrl(min)}: daria para ganhar a ${catBrl(ptw)}, mas a queda (${drop.toFixed(1).replace('.', ',')}%) passa do limite de ${String(maxDrop).replace('.', ',')}% — o ajuste automático pede sua confirmação no Telegram.`
          : `Com mínimo de ${catBrl(min)}: ${autoCb.checked ? 'o ajuste automático muda' : 'com "Ajustar sozinho" ligado, o preço iria'} de ${catBrl(v.current_price)} para ${catBrl(ptw)}.`;
        cls += ' ok';
      }
      what.className = cls;
      what.textContent = t;
    };
    minIn.addEventListener('input', explain); autoCb.addEventListener('change', explain);
    explain(); howText();
    if (typeof p.price === 'number' && Math.abs(p.price - v.current_price) > 0.009)
      info.appendChild(el('div', { class: 'muted small' }, `O preço cadastrado é ${catBrl(p.price)}; o Mercado Livre considera ${catBrl(v.current_price)} (promoção ou desconto ativo). Ajuste a promoção no Mercado Livre se for o caso.`));
  }

  // ════════════ PERGUNTAS DOS ANÚNCIOS ════════════
  async function loadQuestions() {
    const box = $('q-list');
    if (!box) return;
    box.innerHTML = '<div class="muted small">Carregando…</div>';
    try {
      const r = await api('/api/questions');
      renderQuestions(r.questions || []);
    } catch (e) {
      box.innerHTML = '';
      box.appendChild(el('div', { class: 'muted small' }, e.status === 429 ? e.message : `Não consegui carregar as perguntas: ${e.message}`));
    }
  }
  // the listing's status, when it is not active (Mercado Livre only takes answers on active listings)
  const Q_STATUS = { paused: ['pausado', 'warn'], closed: ['finalizado', 'bad'], under_review: ['em revisão', 'warn'], inactive: ['inativo', 'bad'], not_found: ['excluído', 'bad'] };
  function renderQuestions(qs) {
    const box = $('q-list');
    box.innerHTML = '';
    if (!qs.length) { box.appendChild(el('div', { class: 'muted small' }, 'Nenhuma pergunta esperando resposta.')); return; }
    qs.forEach(q => {
      const card = el('div', { class: 'q-card' });
      const head = el('div', { class: 'q-head' });
      if (/^https:\/\//.test(q.thumbnail || '')) head.appendChild(el('img', { src: q.thumbnail, alt: '', class: 'q-thumb', loading: 'lazy' }));
      const st = Q_STATUS[q.item_status] || (q.item_status && q.item_status !== 'active' ? Q_STATUS.inactive : null);
      const titleLine = el('div', { class: 'q-item' }, q.item_title || (q.item_status === 'not_found' ? 'Anúncio excluído ou indisponível' : `Anúncio ${q.item_id}`));
      if (st) titleLine.appendChild(el('span', { class: `q-status ${st[1]}` }, st[0]));
      head.appendChild(el('div', {}, titleLine, el('div', { class: 'muted small' }, `${q.item_id} · ${formatDate(q.date)}`)));
      card.appendChild(head);
      card.appendChild(el('div', { class: 'q-text' }, `“${q.text}”`));
      // v6.41: only an active listing takes answers — say so before the seller types one
      const gone = () => { card.remove(); if (!box.querySelector('.q-card')) renderQuestions([]); };
      const showInactive = (msg) => {
        if (card.querySelector('.q-inactive')) return;
        const paused = q.item_status === 'paused';
        const note = el('div', { class: 'q-inactive' },
          el('div', {}, msg || (paused
            ? 'Este anúncio está pausado, e o Mercado Livre só aceita resposta em anúncio ativo. Reative o anúncio para responder, ou exclua a pergunta.'
            : q.item_status === 'not_found' ? 'Este anúncio foi excluído ou não está mais visível: a pergunta não pode ser respondida. Exclua a pergunta para tirá-la da lista.'
            : 'Este anúncio não está ativo (finalizado ou em revisão), e o Mercado Livre só aceita resposta em anúncio ativo. Exclua a pergunta para tirá-la da lista.')));
        const row = el('div', { class: 'q-inactive-acts' });
        if (paused || !q.item_status) {
          const re = el('button', { class: 'btn dark sm' }, '▶ Reativar o anúncio');
          re.onclick = async () => {
            if (!(await confirm('Reativar o anúncio', `O anúncio ${q.item_title || q.item_id} volta a aparecer para os compradores. Depois disso, responda a pergunta.`, 'Reativar'))) return;
            re.disabled = true;
            try {
              await api('/api/catalog/action', { method: 'POST', body: { item_id: q.item_id, action: 'activate' } });
              q.item_status = 'active'; note.remove();
              card.querySelector('.q-status')?.remove();
              toast('Anúncio reativado — agora é só responder', 'ok');
            } catch (e) { toast(e.message, 'err', 8000); re.disabled = false; }
          };
          row.appendChild(re);
        }
        const del = el('button', { class: 'btn red-dim sm' }, '🗑 Excluir a pergunta');
        del.onclick = async () => {
          if (!(await confirm('Excluir a pergunta', `“${q.text}” sai do anúncio e da lista. Isso não pode ser desfeito.`, 'Excluir', true))) return;
          del.disabled = true;
          try {
            await api('/api/questions/delete', { method: 'POST', body: { question_id: q.id, question_text: q.text, item_id: q.item_id, item_title: q.item_title } });
            toast('Pergunta excluída', 'ok'); gone();
          } catch (e) { toast(e.message, 'err', 8000); del.disabled = false; }
        };
        row.appendChild(del);
        note.appendChild(row);
        card.insertBefore(note, card.querySelector('.q-text').nextSibling);
      };
      if (st) showInactive();
      if (q.suggestion) card.appendChild(el('div', { class: 'muted small' }, `🤖 Sugestão da IA${q.reason ? ` (${q.reason})` : ''} — revise e responda:`));
      const ta = el('textarea', { rows: '3', maxlength: '2000', placeholder: 'Sua resposta (fica pública no anúncio — sem links, telefone ou e-mail)' });
      ta.value = q.suggestion || '';
      let aiText = q.suggestion || '';
      card.appendChild(ta);
      const acts = el('div', { class: 'q-acts' });
      const sug = el('button', { class: 'btn dark sm' }, '✨ Sugerir com IA');
      sug.onclick = async () => {
        sug.disabled = true; sug.textContent = 'Pensando…';
        try {
          const r = await api('/api/questions/suggest', { method: 'POST', body: { question_id: q.id } });
          if (r.reply) { ta.value = r.reply; aiText = r.reply; } else toast(`A IA não sugeriu: ${r.reason || 'precisa de você'}`, 'warn', 6000);
        } catch (e) { toast(e.message, 'err', 7000); }
        finally { sug.disabled = false; sug.textContent = '✨ Sugerir com IA'; }
      };
      const send = el('button', { class: 'btn green sm' }, 'Responder');
      // v6.40: a good answer becomes knowledge — the AI uses it next time
      const kbBox = el('input', { type: 'checkbox' });
      const kb = el('label', { class: 'q-kb small', 'data-help': 'Guarda esta pergunta e a sua resposta na base de conhecimento da IA (Configurações → Assistente de IA). Da próxima vez, a IA responde igual sozinha.' }, kbBox, ' Salvar na base da IA');
      send.onclick = async () => {
        const text = ta.value.trim();
        if (!text) { toast('Escreva a resposta', 'warn'); return; }
        send.disabled = true;
        try {
          await api('/api/questions/answer', { method: 'POST', body: { question_id: q.id, text, question_text: q.text, item_id: q.item_id, item_title: q.item_title,
            question_date: q.date || '', from_suggestion: !!aiText.trim() && text === aiText.trim() } });
          if (kbBox.checked) {
            try { const k = await api('/api/ai/kb/add', { method: 'POST', body: { q: q.text, a: text } }); toast(k.updated ? 'Respondida — e a resposta foi atualizada na base da IA' : 'Respondida e salva na base da IA', 'ok'); }
            catch (e) { toast(`Respondida, mas não salvou na base: ${e.message}`, 'warn', 7000); }
          } else toast('Pergunta respondida', 'ok');
          gone();
        } catch (e) {
          send.disabled = false;
          if (e.data?.code === 'item_inactive') { if (!q.item_status || q.item_status === 'active') q.item_status = ''; showInactive(e.message); }
          else if (e.data?.code === 'answered' || e.data?.code === 'gone') { toast(e.message, 'warn', 8000); gone(); return; }
          toast(e.message, 'err', 9000);
        }
      };
      acts.append(sug, kb, send);
      if (/^https:\/\//.test(q.permalink || '')) acts.appendChild(el('a', { class: 'btn ghost sm', href: q.permalink, target: '_blank', rel: 'noopener' }, 'Ver anúncio ↗'));
      card.appendChild(acts);
      box.appendChild(card);
    });
  }

  // ════════════ TELA CATÁLOGO (ganhadores e pesquisa) ════════════
  state.catTabName = 'mine'; state.catMineAt = 0; state.catMineLoading = false; state.catDetail = null; state.catDetailFrom = null;
  // ── v6.41: every catalog number says when it was read from Mercado Livre; with the
  // screen open, what is older than 10 min is read again by itself (never while you
  // are typing a price). Before, the screen kept what it read when it was opened.
  const CAT_STALE_MS = 10 * 60 * 1000;
  function catAgeText(at) {
    const t = Number(at) || 0;
    if (!t) return '';
    const min = Math.max(0, Math.floor((Date.now() - t) / 60000));
    const d = new Date(t), hh = d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
    if (min < 1) return `agora (${hh})`;
    if (min < 60) return `às ${hh} (há ${min} min)`;
    if (min < 1440) return `às ${hh} (há ${Math.floor(min / 60)} h${min % 60 ? ` ${min % 60} min` : ''})`;
    return `em ${d.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' })} às ${hh}`;
  }
  const catOld = at => !at || Date.now() - Number(at) > CAT_STALE_MS;
  // the oldest number on the screen says how fresh the screen is
  function catMineOldest() {
    const ats = state.products.filter(p => p.catalog_listing).map(p => Number(state.catInfo[p.id]?.at) || 0).filter(Boolean);
    return ats.length ? Math.min(...ats) : 0;
  }
  function catAgeRender() {
    const a = $('catm-age');
    if (a) {
      const at = catMineOldest();
      a.textContent = state.catMineLoading || !at ? '' : `Dados do Mercado Livre lidos ${catAgeText(at)} — com esta tela aberta, atualiza sozinho a cada 10 min.`;
      a.classList.toggle('old', !!at && catOld(at));
    }
    const d = $('catd-age');
    if (d && state.catDetail?.at) {
      d.textContent = `Dados lidos ${catAgeText(state.catDetail.at)}${catOld(state.catDetail.at) ? ' — clique em ↻ Atualizar para ver como está agora' : ''}`;
      d.classList.toggle('old', catOld(state.catDetail.at));
    }
    document.querySelectorAll('#catm-list [data-comp-at]').forEach(x => {
      const at = Number(x.dataset.compAt);
      x.firstChild.textContent = `Lista lida ${catAgeText(at)} `;
      x.classList.toggle('old', catOld(at));
    });
  }
  const catEditing = () => {
    const a = document.activeElement;
    return !!(document.querySelector('#catm-list .cat-pedit') || (a && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName) && a.closest('#catm-list')));
  };
  function catFreshTick() {
    if (document.hidden) return;
    catAgeRender();
    if (state.currentScreen !== 'catalogo' || state.catTabName !== 'mine' || state.catMineLoading || catEditing()) return;
    const at = catMineOldest();
    if (!at || !catOld(at)) return;
    // the open competitor lists older than 10 min load again too
    for (const [pid, c] of Object.entries(state.catProd)) if (c?.at && catOld(c.at) && !c.busy) delete state.catProd[pid];
    catMineLoad(false);
  }
  setInterval(catFreshTick, 60000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) catFreshTick(); });
  const REP_COLOR = { '5_green': ['#00a650', 'verde'], '4_light_green': ['#7ac943', 'verde-clara'], '3_yellow': ['#f5c400', 'amarela'], '2_orange': ['#ff8c00', 'laranja'],
    '1_red': ['#e5352b', 'vermelha'], GREEN: ['#00a650', 'verde'], LIGHT_GREEN: ['#7ac943', 'verde-clara'], YELLOW: ['#f5c400', 'amarela'], ORANGE: ['#ff8c00', 'laranja'], RED: ['#e5352b', 'vermelha'] };
  const POWER = { platinum: 'MercadoLíder Platinum', gold: 'MercadoLíder Gold', silver: 'MercadoLíder' };
  const REP_LEVEL = { '5_green': '5/5', '4_light_green': '4/5', '3_yellow': '3/5', '2_orange': '2/5', '1_red': '1/5', GREEN: '5/5', LIGHT_GREEN: '4/5', YELLOW: '3/5', ORANGE: '2/5', RED: '1/5' };
  const compactNum = n => n >= 1e6 ? `${(n / 1e6).toLocaleString('pt-BR', { maximumFractionDigits: 1 })} mi` : n >= 1e4 ? `${Math.round(n / 1e3).toLocaleString('pt-BR')} mil` : Number(n).toLocaleString('pt-BR');
  // detail: a second line with the reputation, positive ratings and sales
  function sellerTag(s, level, detail) {
    const box = el('span', { class: `cat-seller${detail ? ' detail' : ''}` });
    const key = (s && s.level) || level || '', lv = REP_COLOR[key];
    const top = el('span', { class: 'cat-seller-top' });
    if (lv) top.appendChild(el('span', { class: 'rep-dot', title: `Reputação ${lv[1]}`, style: `background:${lv[0]}` }));
    top.appendChild(el('strong', {}, s?.nickname || 'vendedor'));
    if (s?.power && POWER[s.power]) top.appendChild(el('span', { class: 'cat-chip medal' }, POWER[s.power]));
    box.appendChild(top);
    if (detail) {
      const bits = [lv ? `reputação ${lv[1]}${REP_LEVEL[key] ? ` (${REP_LEVEL[key]})` : ''}` : 'reputação não informada',
        s?.positive != null ? `${String(s.positive).replace('.', ',')}% de avaliações positivas` : '', s?.sales ? `${compactNum(s.sales)} vendas` : ''].filter(Boolean);
      box.appendChild(el('span', { class: 'muted small cat-seller-rep' }, bits.join(' · ')));
    }
    return box;
  }
  // other sellers' stock comes from Mercado Livre as a range (1 = até 50, 50 = 51 a 100…)
  const STOCK_REF = { 1: 'até 50', 50: '51 a 100', 100: '101 a 150', 150: '151 a 200', 200: '201 a 250', 250: '251 a 500', 500: '501 a 5.000', 5000: '5.001 a 50.000', 50000: 'mais de 50.000' };
  const stockLabel = (n, exact) => n == null ? '—' : exact ? `${Number(n).toLocaleString('pt-BR')} un.` : (STOCK_REF[n] || Number(n).toLocaleString('pt-BR'));
  const LOGI = { fulfillment: 'Full', drop_off: 'agência/ponto de entrega', xd_drop_off: 'agência/ponto de entrega', cross_docking: 'coleta', self_service: 'Flex', default: 'Mercado Envios', custom: 'envio próprio' };
  // what is left of one sale: ML fee of the type (+ the fixed part below R$ 79) and the shipping you pay
  function catNet(price, type, fees, ship, cost, taxPct) {
    if (!(price > 0) || !fees) return null;
    const k = LT[type] === 'Premium' ? 'gold_pro' : 'gold_special';
    const band = price < 79 ? fees.lo : fees.hi, r = (band || fees.hi || fees.lo)?.[k];
    if (!r) return null;
    const round = x => Math.round(x * 100) / 100;
    const fee = round(price * r.pct / 100 + (band ? r.fixed : 0));
    const net = ship == null ? null : round(price - fee - ship);
    return { fee, ship, net, gross: round(price - fee), approx: !band, profit: net != null && cost > 0 ? round(net - cost - price * (taxPct || 0) / 100) : null };
  }
  // the verdict of a price typed in an editor: what is left, profit, whether it wins
  function catPriceVerdict(price, c) {
    if (!(price > 0)) return 'Digite um preço.';
    const n = catNet(price, c.listing_type, c.fees, c.ship, c.cost, c.tax_pct);
    const parts = [];
    if (!n) parts.push('Não consegui calcular a tarifa do Mercado Livre agora.');
    else {
      parts.push(`${n.approx ? '≈ ' : ''}Tarifa ${catBrl(n.fee)}${n.ship == null ? '' : n.ship ? ` + frete ${catBrl(n.ship)}` : ' (frete pago pelo comprador)'} → sobra ${catBrl(n.net == null ? n.gross : n.net)}${n.net == null ? ' antes do frete' : ''}`);
      if (n.profit != null) parts.push(`lucro ${catBrl(n.profit)}`);
    }
    const ptw = Number(c.price_to_win) || 0, cur = Number(c.current_price) || 0;
    if (c.status_catalog === 'competing' && ptw > 0) parts.push(price <= ptw + 0.001 ? 'ganha o 1º lugar (pelo cálculo do ML)' : `não ganha — o ML pede até ${catBrl(ptw)}`);
    else if (c.status_catalog === 'winning' || c.status_catalog === 'sharing_first_place') parts.push(price <= cur + 0.001 ? 'continua em 1º' : 'pode perder o 1º lugar (o ML não diz até quanto dá para subir)');
    if (c.cat_min && price < c.cat_min - 0.001) parts.push(`⚠ abaixo do seu mínimo (${catBrl(c.cat_min)})`);
    return parts.join(' · ');
  }
  const itemUrl = id => `https://produto.mercadolivre.com.br/${String(id).replace(/^MLB/, 'MLB-')}-_JM`;
  // who holds the 1st place: seller, Clássico/Premium and what it offers
  function winnerWho(w, myId) {
    const who = el('div', { class: 'catm-who' });
    if (w.mine && w.item_id === myId) { who.appendChild(el('span', { class: 'cat-chip ok' }, 'é você')); return who; }
    if (w.mine) who.appendChild(el('span', { class: 'cat-chip ok', title: 'Outro anúncio seu neste mesmo catálogo' }, `seu outro anúncio ${w.item_id}`));
    else if (w.seller) who.appendChild(sellerTag(w.seller));
    else who.appendChild(el('a', { class: 'cat-link small', href: itemUrl(w.item_id), target: '_blank', rel: 'noopener', title: 'O Mercado Livre não informou o vendedor — abra o anúncio para ver' }, `${w.item_id} ↗`));
    who.appendChild(perkChips(w));
    return who;
  }
  // Listing type: listing_type_id from Mercado Livre is exact (gold_pro = Premium,
  // gold_special = Clássico). Without it, the free_installments boost still says
  // whether the listing offers parcelamento sem juros — shown as deduced.
  const LT = { gold_pro: 'Premium', gold_premium: 'Premium', gold_special: 'Clássico', free: 'Grátis' };
  const ltOf = x => LT[x?.listing_type || x?.listing_type_id] || '';
  const ltGuess = x => ltOf(x) || (x?.free_installments === true ? 'Premium' : x?.free_installments === false ? 'Clássico' : '');
  function typeChip(x) {
    const t = ltOf(x);
    if (t === 'Premium') return el('span', { class: 'cat-chip prem', title: 'Anúncio Premium: oferece parcelamento sem juros e paga tarifa maior (informado pelo Mercado Livre)' }, 'Premium');
    if (t === 'Clássico') return el('span', { class: 'cat-chip classic', title: 'Anúncio Clássico: sem parcelamento sem juros, tarifa menor (informado pelo Mercado Livre)' }, 'Clássico');
    if (t) return el('span', { class: 'cat-chip warn', title: 'Anúncio Grátis: pouca exposição' }, t);
    if (x?.free_installments === true) return el('span', { class: 'cat-chip prem guess', title: 'Deduzido: o Mercado Livre informa que este anúncio oferece parcelamento sem juros, o que é do Premium' }, 'Premium');
    if (x?.free_installments === false) return el('span', { class: 'cat-chip classic guess', title: 'Deduzido: o Mercado Livre informa que este anúncio não oferece parcelamento sem juros, o que é do Clássico' }, 'Clássico');
    return null;
  }
  function perkChips(x, withType = true) {
    const box = el('span', { class: 'cat-perks' });
    const add = (t, cls, title) => box.appendChild(el('span', { class: `cat-chip ${cls || ''}`, title: title || t }, t));
    const tc = withType ? typeChip(x) : null;
    if (tc) box.appendChild(tc);
    if (x.full) add('⚡ Full', 'full', 'Enviado pelo Full (estoque no Mercado Livre)');
    if (x.free_shipping) add('Frete grátis', 'ok');
    if (x.same_day) add('Chega no mesmo dia', 'ok', 'Entrega no mesmo dia');
    if (x.official) add('Loja oficial', '');
    if (x.original_price) add('Em promoção', 'warn', `De ${catBrl(x.original_price)}`);
    if (x.condition && x.condition !== 'new') add(x.condition === 'used' ? 'Usado' : 'Recondicionado', 'warn');
    return box;
  }
  // what a listing offers, from the boosts of its own price to win
  function boostHave(bs) {
    const f = {};
    (bs || []).forEach(b => {
      const has = b.status === 'boosted' || b.status === 'not_boosted' ? true : b.status === 'opportunity' ? false : null;
      const k = { fulfillment: 'full', free_shipping: 'free_shipping', free_installments: 'free_installments', same_day_shipping: 'same_day' }[b.id];
      if (k && has !== null) f[k] = has;
    });
    return f;
  }
  const BOOST_LABEL = { fulfillment: 'Envio pelo Full', free_installments: 'Parcelamento sem juros (anúncio Premium)', free_shipping: 'Frete grátis', same_day_shipping: 'Entrega no mesmo dia' };
  const BOOST_STATUS = { boosted: ['✓', 'você tem — ajuda a ganhar'], not_boosted: ['✓', 'você tem — não faz diferença neste catálogo'], opportunity: ['💡', 'você não tem — ajudaria a ganhar'], not_apply: ['—', 'não conta neste catálogo'] };
  function boostList(bs) {
    const ul = el('ul', { class: 'cat-boosts' });
    bs.forEach(b => {
      const [sym, what] = BOOST_STATUS[b.status] || ['•', ''];
      ul.appendChild(el('li', { title: b.description || '' }, `${sym} ${BOOST_LABEL[b.id] || b.description || b.id}${what ? ` — ${what}` : ''}`));
    });
    return ul;
  }
  // 1st place is your other listing in the same catalog (Clássico x Premium)
  const ownWinNote = (w, myId) => w?.mine && w.item_id && w.item_id !== myId
    ? `Quem está em 1º é o seu outro anúncio (${w.item_id}). Baixar este só troca qual dos seus aparece e diminui o que sobra — por isso o ajuste automático não mexe nele.` : '';
  // why the price to win is not just "a bit below the winner": what the winner
  // has that your listing doesn't (only what Mercado Livre actually reported)
  function catGapNote(ptw, w, own) {
    if (!(ptw > 0) || !w || !(w.price > 0) || w.mine) return '';
    const diff = Math.round((w.price - ptw) * 100) / 100;
    if (Math.abs(diff) < 0.01) return '';
    if (diff < 0) return `Você ganha mesmo cobrando mais que o 1º lugar (${catBrl(w.price)}): o Mercado Livre pesa as vantagens do seu anúncio.`;
    const ot = ltGuess(own), adv = [];
    if (ltGuess(w) === 'Premium' && ot === 'Clássico') adv.push('é Premium (parcelamento sem juros)');
    if (w.full === true && own.full === false) adv.push('tem Full');
    if (w.free_shipping === true && own.free_shipping === false) adv.push('tem frete grátis');
    if (w.same_day === true && own.same_day === false) adv.push('entrega no mesmo dia');
    return `O 1º lugar cobra ${catBrl(w.price)}, mas para passar na frente você precisa de ${catBrl(ptw)} (${catBrl(diff)} abaixo)${adv.length
      ? ` — ele ${adv.join(', ')} e o seu anúncio não.` : '. Além do preço, o Mercado Livre pesa envio, parcelamento sem juros e reputação.'}`;
  }
  function catTab(name) {
    state.catTabName = name;
    $$('[data-cat-tab]').forEach(b => b.classList.toggle('active', b.dataset.catTab === name));
    $('catm')?.classList.toggle('hidden', name !== 'mine');
    $('cats')?.classList.toggle('hidden', name !== 'search');
    if (name === 'mine') initCatalogScreen();
  }
  async function initCatalogScreen() {
    if (state.catTabName !== 'mine') return;
    if (!state.products.length) { catMineRender(); await loadProducts({ noCatalog: true }); }
    if (Date.now() - state.catMineAt > 600000) catMineLoad(false); else catMineRender();
  }
  // your catalog listings: price to win + who is winning (10 per request — the
  // winner lookup can take a few calls per catalog)
  async function catMineLoad(fresh) {
    if (state.catMineLoading) return;
    if (fresh) state.catProd = {}; // open lists reload by themselves
    const ids = state.products.filter(p => p.catalog_listing).map(p => p.id);
    if (!ids.length) { state.catMineAt = Date.now(); catMineRender(); return; }
    state.catMineLoading = true; catMineRender();
    try {
      for (let i = 0; i < ids.length; i += 10) {
        const r = await api(`/api/catalog?ids=${ids.slice(i, i + 10).join(',')}&winners=1${fresh ? '&fresh=1' : ''}`);
        Object.assign(state.catInfo, r.items || {}); Object.assign(state.catSettings, r.settings || {});
        if (r.config) state.catCfg = r.config;
        if (r.rate_limited) { toast('O Mercado Livre pediu uma pausa — parte dos anúncios fica para depois', 'warn', 6000); break; }
        catMineRender();
        if (i + 10 < ids.length) await new Promise(res => setTimeout(res, 400));
      }
      state.catMineAt = Date.now();
    } catch (e) { toast(e.message, 'err', 6000); }
    finally { state.catMineLoading = false; catMineRender(); }
  }
  const CAT_ORDER = { competing: 0, sharing_first_place: 1, listed: 2, winning: 3 };
  function catMineRender() {
    const list = $('catm-list');
    if (!list) return;
    const cat = state.products.filter(p => p.catalog_listing);
    const q = ($('catm-search')?.value || '').toLowerCase().trim(), f = $('catm-filter')?.value || 'all';
    const st = p => state.catInfo[p.id]?.status || '';
    const n = k => cat.filter(p => st(p) === k).length;
    const sum = $('catm-summary');
    if (sum) {
      sum.innerHTML = '';
      if (cat.length) {
        const chip = (t, k, cls) => { const b = el('button', { class: `catm-sum ${cls} ${f === k ? 'on' : ''}`, type: 'button' }, t); b.onclick = () => { $('catm-filter').value = f === k ? 'all' : k; catMineRender(); }; sum.appendChild(b); };
        chip(`⚠ ${n('competing')} perdendo`, 'competing', 'bad');
        chip(`✅ ${n('winning')} ganhando`, 'winning', 'good');
        if (n('sharing_first_place')) chip(`🤝 ${n('sharing_first_place')} dividindo`, 'sharing_first_place', 'mid');
        if (n('listed')) chip(`⏸ ${n('listed')} fora da disputa`, 'listed', 'mid');
        const unknown = cat.filter(p => !state.catInfo[p.id]).length;
        if (state.catMineLoading) sum.appendChild(el('span', { class: 'muted small' }, 'Consultando o Mercado Livre…'));
        else if (unknown) sum.appendChild(el('span', { class: 'muted small' }, `${unknown} sem verificar`));
      }
    }
    list.innerHTML = '';
    if (!cat.length) {
      list.appendChild(el('div', { class: 'cat-empty muted' }, state.products.length
        ? 'Nenhum dos seus anúncios está em catálogo. Use "Pesquisar catálogo" para ver quem ganha um produto antes de entrar nele.'
        : 'Carregando seus anúncios…'));
      const c = $('catm-count'); if (c) c.textContent = '';
      return;
    }
    const rows = cat.filter(p => (f === 'all' || st(p) === f) && (!q || (p.title || '').toLowerCase().includes(q) || p.id.toLowerCase().includes(q)))
      .sort((a, b) => (CAT_ORDER[st(a)] ?? 4) - (CAT_ORDER[st(b)] ?? 4) || (a.title || '').localeCompare(b.title || ''));
    const c = $('catm-count'); if (c) c.textContent = `${rows.length} de ${cat.length}`;
    catAgeRender();
    if (!rows.length) { list.appendChild(el('div', { class: 'cat-empty muted' }, 'Nada com esse filtro.')); return; }
    rows.forEach(p => list.appendChild(catMineCard(p)));
  }
  function catMineCard(p) {
    const v = state.catInfo[p.id];
    const s = state.catSettings[p.id] || { cat_min: p.cat_min || 0, cat_auto: !!p.cat_auto };
    const card = el('div', { class: `catm-card ${v?.status || ''}`, 'data-pid': p.id });
    const pid = p.catalog_product_id || v?.catalog_product_id;
    const head = el('div', { class: 'catm-head' });
    if (/^https:\/\//.test(p.thumbnail || '')) head.appendChild(el('img', { src: p.thumbnail, alt: '', class: 'q-thumb', loading: 'lazy' }));
    const stock = p.available_quantity != null && p.available_quantity !== '?' ? ` · estoque ${p.available_quantity}` : '';
    head.appendChild(el('div', { class: 'catm-title' }, el('div', { class: 'q-item' }, p.title || p.id),
      el('div', { class: 'muted small catm-sub' }, `${p.id}${p.listing_status && p.listing_status !== 'active' ? ' · ' + p.listing_status : ''} `, typeChip(p), stock)));
    head.appendChild(catBadge(p));
    card.appendChild(head);
    const grid = el('div', { class: 'catm-grid' });
    const cell = (k, val, extra) => { const d = el('div', {}, el('div', { class: 'muted small' }, k), el('strong', {}, val)); if (extra) d.appendChild(extra); grid.appendChild(d); };
    let gap = '';
    if (!v) cell('Situação', state.catMineLoading ? 'consultando…' : 'não verificado');
    else if (v.error) cell('Situação', `sem dados (${v.error})`);
    else {
      cell('Seu preço', catBrl(v.current_price));
      if (v.status === 'competing' && v.price_to_win) cell('Preço para ganhar', catBrl(v.price_to_win), el('div', { class: 'muted small' }, `${catBrl(v.current_price - v.price_to_win)} abaixo do atual`));
      const w = catWinnerFull(v.winner, pid);
      if (w) {
        const who = winnerWho(w, p.id);
        if (!w.mine && w.available != null) who.appendChild(el('span', { class: 'muted small', title: 'O Mercado Livre mostra o estoque dos concorrentes por faixas' }, `estoque ${stockLabel(w.available)}`));
        cell('1º lugar agora', catBrl(w.price), who);
      }
      if (v.reason?.length) cell('Por que está fora', v.reason.map(x => CAT_REASON[x] || x).join(', '));
      if (v.status === 'competing') gap = ownWinNote(w, p.id) || catGapNote(v.price_to_win, w, { listing_type: p.listing_type_id, ...boostHave(v.boosts) });
    }
    card.appendChild(grid);
    if (gap) card.appendChild(el('div', { class: 'cat-gap' }, gap));
    // every listing in this catalog, right here: type, stock and what is left per sale (v6.36)
    if (pid) {
      const open = state.catOpen.has(p.id), c = state.catProd[pid];
      const n = c?.v?.competitors?.length ? (c.v.total || c.v.competitors.length) : 0;
      const tog = el('button', { class: `catm-expand${open ? ' open' : ''}`, type: 'button', 'aria-expanded': String(open) },
        open ? `▴ Esconder ${n ? `os ${n} anúncios` : 'os concorrentes'}` : `▾ Ver ${n ? `os ${n} anúncios` : 'todos os concorrentes'} — tipo, estoque e quanto sobra por venda`);
      tog.onclick = () => {
        if (state.catOpen.has(p.id)) { state.catOpen.delete(p.id); catMineRerender(p.id); return; }
        state.catOpen.add(p.id);
        const cc = state.catProd[pid];
        if (cc?.loading || (cc?.v && Date.now() - cc.at < 180000)) catMineRerender(p.id); else catCompLoad(pid);
      };
      card.appendChild(tog);
      if (open) card.appendChild(catCompBox(p, v, pid));
    }
    const foot = el('div', { class: 'catm-foot' });
    foot.appendChild(el('span', { class: 'muted small' }, s.cat_min ? `Mínimo ${catBrl(s.cat_min)}${s.cat_auto ? ' · ajuste automático ligado' : ''}` : 'Sem preço mínimo definido'));
    const acts = el('div', { class: 'catm-acts' });
    if (pid) acts.appendChild(el('button', { class: 'btn dark sm', title: 'Quanto sobra em cada preço e tipo, o que melhora a posição, análise de IA e todos os concorrentes',
      onclick: () => catOpenProduct(pid, { from: 'mine', focus: p.id }) }, '📈 Otimizar e ver concorrentes'));
    const min = Number(s.cat_min) || 0;
    if (v?.status === 'competing' && v.price_to_win > 0 && !(min && v.price_to_win < min - 0.001)) {
      acts.appendChild(el('button', { class: 'btn green sm', onclick: () => catSetPrice(p, v.current_price, v.price_to_win) }, `Aplicar ${catBrl(v.price_to_win)}`));
    }
    acts.appendChild(el('button', { class: 'btn ghost sm', title: 'Mudar o preço para qualquer valor, vendo quanto sobra', onclick: () => catPriceEditor(card, p, v) }, '✏ Preço'));
    acts.appendChild(el('button', { class: 'btn ghost sm', title: 'Preço mínimo e ajuste automático', onclick: () => openCatalog(p) }, '⚙ Mínimo'));
    foot.appendChild(acts);
    card.appendChild(foot);
    return card;
  }
  // ── v6.36: the competitor list inside each card ──
  // Same numbers as "Otimizar e ver concorrentes" (one shared request, kept 3 min):
  // ML fee of the category for Clássico/Premium + the shipping the seller pays.
  // Theirs is estimated with your shipping for this same product (Full has its
  // own quote); yours uses your own numbers. Never includes product cost or taxes
  // of other sellers.
  function catCompNet(x, mi, v, withCost = true) {
    const econ = v.econ || {};
    const price = mi ? (mi.current_price || x.price) : x.price;
    const typ = mi ? (mi.listing_type || x.listing_type) : (ltGuess(x) === 'Premium' ? 'gold_pro' : 'gold_special');
    // below R$ 79 the buyer pays the shipping unless the listing offers it free
    const ship = mi ? mi.ship : x.free_shipping === false || (price < 79 && x.free_shipping !== true) ? 0
      : x.full && econ.ship_full != null ? econ.ship_full : econ.ship_std;
    const n = catNet(price, typ, econ.fees, ship, withCost && mi ? mi.cost : 0, withCost && mi ? v.tax_pct : 0);
    return n ? { ...n, left: n.net ?? n.gross, guessType: !mi && !ltGuess(x) } : null;
  }
  // the competitor list fills what price_to_win left out about the 1st place
  // (seller, Clássico/Premium, stock, Full) — the card shows it once loaded
  function catWinnerFull(w, pid) {
    const v = pid && state.catProd[pid]?.v, x = w && !w.mine && v && (v.competitors || []).find(y => y.item_id === w.item_id);
    if (!x) return w;
    const m = { ...w };
    for (const k of ['seller_id', 'listing_type', 'premium', 'full', 'free_shipping', 'available', 'official', 'level', 'original_price']) if ((m[k] === undefined || m[k] === null || m[k] === '') && x[k] != null && x[k] !== '') m[k] = x[k];
    if (x.mine) m.mine = true; else if (!m.seller && v.sellers?.[x.seller_id]) m.seller = v.sellers[x.seller_id];
    return m;
  }
  // forget a loaded list (after a change): if it is open, it loads again by itself
  function catProdDrop(pid) { if (pid && state.catProd[pid]) { delete state.catProd[pid]; } }
  function catMineRerender(itemId) {
    const old = document.querySelector(`#catm-list .catm-card[data-pid="${itemId}"]`), p = state.products.find(x => x.id === itemId);
    if (old && p) old.replaceWith(catMineCard(p)); else catMineRender();
  }
  async function catCompLoad(pid, fresh = false) {
    const prev = state.catProd[pid];
    if (prev?.busy) return;
    const c = state.catProd[pid] = { ...(prev || {}), loading: true, busy: true, error: '' };
    const mine = () => state.products.filter(p => p.catalog_listing && (p.catalog_product_id || state.catInfo[p.id]?.catalog_product_id) === pid).map(p => p.id);
    mine().forEach(catMineRerender);
    try {
      const v = await api(`/api/catalog/product?id=${encodeURIComponent(pid)}${fresh ? '&fresh=1' : ''}`);
      if (v.error && !v.competitors) throw new Error(v.error);
      Object.assign(c, { v, at: Date.now() });
      if (v.rate_limited) toast('O Mercado Livre pediu uma pausa — a lista pode estar incompleta', 'warn', 6000);
    } catch (e) { c.error = e.message || 'falha na consulta'; }
    finally { c.loading = false; c.busy = false; }
    if (state.catProd[pid] === c) mine().forEach(catMineRerender);
  }
  // "≈ R$ 676,28 / tarifa R$ 152,82 + frete R$ 19,90" — amounts never split across lines
  function catNetCell(n, approx) {
    const nw = t => el('span', { class: 'catm-nw' }, t);
    const why = [' ', nw(`tarifa ${catBrl(n.fee)}`)];
    if (n.ship != null) why.push(...(n.ship ? [' + ', nw(`frete ${catBrl(n.ship)}`)] : [' · ', nw('frete do comprador')]));
    if (n.guessType) why.push(' · ', nw('como Clássico'));
    return el('div', { class: 'catm-comp-net' }, el('strong', {}, `${approx ? '≈ ' : ''}${catBrl(n.left)}${n.net == null ? '*' : ''}`),
      el('span', { class: 'muted small' }, ...why), n.profit != null ? el('span', { class: 'small catm-comp-profit' }, ` lucro ${catBrl(n.profit)}`) : '');
  }
  function catCompBox(p, info, pid) {
    const box = el('div', { class: 'catm-comp' });
    const c = state.catProd[pid];
    // dropped after "Atualizar" or a change: loads again (only while the screen is visible)
    if (!c && !$('catm')?.classList.contains('hidden')) { state.catProd[pid] = { loading: true }; setTimeout(() => catCompLoad(pid, true), 0); }
    if (!c || c.loading) { box.appendChild(el('div', { class: 'muted small catm-comp-wait' }, 'Consultando os concorrentes no Mercado Livre…')); return box; }
    if (c.error) {
      box.append(el('div', { class: 'muted small' }, `Não consegui ver os concorrentes: ${c.error}`),
        el('button', { class: 'btn ghost sm', type: 'button', onclick: () => catCompLoad(pid, true) }, 'Tentar de novo'));
      return box;
    }
    const v = c.v;
    const at = Number(v.at || c.at) || 0;
    if (at) box.appendChild(el('div', { class: 'muted small cat-age', 'data-comp-at': String(at) }, `Lista lida ${catAgeText(at)} `,
      el('button', { class: 'btn ghost sm', type: 'button', title: 'Ler a lista de novo no Mercado Livre', onclick: () => catCompLoad(pid, true) }, '↻')));
    if (v.children?.length) { box.appendChild(el('div', { class: 'muted small' }, 'Este catálogo é uma família (cores, tamanhos…): abra "Otimizar e ver concorrentes" para escolher a variação.')); return box; }
    const comps = v.competitors || [];
    if (!comps.length) { box.appendChild(el('div', { class: 'muted small' }, 'O Mercado Livre não informou a lista de concorrentes deste catálogo.')); return box; }
    const wid = info?.winner?.item_id || v.winner?.item_id;
    const rows = comps.map(x => { const mi = x.mine ? (v.mine || []).find(m => m.item_id === x.item_id) : null; return { x, mi, n: catCompNet(x, mi, v) }; })
      .sort((a, b) => (b.x.item_id === wid) - (a.x.item_id === wid) || a.x.price - b.x.price);
    // summary: how many and of which type; what is left per sale — the others' average and yours
    const others = rows.filter(r => !r.x.mine && r.n), mine = rows.filter(r => r.x.mine && r.n);
    const nP = comps.filter(x => ltGuess(x) === 'Premium').length, nC = comps.filter(x => ltGuess(x) === 'Clássico').length, nU = comps.length - nP - nC;
    const total = Math.max(v.total || 0, comps.length), nMine = comps.filter(x => x.mine).length;
    const sum = el('div', { class: 'catm-comp-sum' });
    sum.appendChild(el('div', { class: 'catm-comp-count' }, [`${total} anúncio${total === 1 ? '' : 's'} disputando`, nP ? `${nP} Premium` : '', nC ? `${nC} Clássico` : '',
      nU ? `${nU} sem tipo informado` : '', nMine ? (nMine === 1 ? '1 é seu' : `${nMine} são seus`) : ''].filter(Boolean).join(' · ')));
    const kpis = el('div', { class: 'catm-comp-kpis' });
    const kpi = (label, value, sub, cls) => kpis.appendChild(el('div', { class: `catm-comp-kpi${cls ? ` ${cls}` : ''}` },
      el('div', { class: 'muted small' }, label), el('div', { class: 'catm-comp-kpi-v' }, value), sub ? el('div', { class: 'muted small' }, sub) : ''));
    const avgOf = l => l.reduce((a, b) => a + b, 0) / l.length;
    let avg = null;
    if (others.length) {
      const lefts = others.map(r => r.n.left);
      avg = avgOf(lefts);
      kpi(`Sobra média dos concorrentes${others.length > 1 ? ` (${others.length})` : ''}`, `≈ ${catBrl(avg)}`, others.length > 1 ? `por venda · de ${catBrl(Math.min(...lefts))} a ${catBrl(Math.max(...lefts))}` : 'por venda');
    }
    if (mine.length) {
      const diff = mine.length === 1 && avg != null ? Math.round((mine[0].n.left - avg) * 100) / 100 : null;
      const profit = mine.some(r => r.n.profit != null) ? `lucro ${mine.map(r => r.n.profit != null ? catBrl(r.n.profit) : '—').join(' / ')}` : '';
      kpi(mine.length > 1 ? 'A sua sobra (cada anúncio seu)' : 'A sua sobra', mine.map(r => catBrl(r.n.left)).join(' / '),
        [diff == null ? 'por venda' : Math.abs(diff) < 0.01 ? 'igual à média' : `${catBrl(Math.abs(diff))} ${diff > 0 ? 'acima' : 'abaixo'} da média`, profit].filter(Boolean).join(' · '), 'mine');
    }
    const byType = t => { const l = others.filter(r => !r.n.guessType && ltGuess(r.x) === t).map(r => r.n.left); return l.length ? el('div', {}, `${t} ≈ ${catBrl(avgOf(l))}`) : null; };
    const types = [byType('Premium'), byType('Clássico')].filter(Boolean);
    if (types.length > 1) kpi('Média por tipo (concorrentes)', el('div', { class: 'catm-comp-types' }, ...types), 'por venda');
    if (kpis.childNodes.length) sum.appendChild(kpis);
    const econ = v.econ || {}, rate = econ.fees?.hi || econ.fees?.lo;
    if (rate) {
      // the fee of each type: % of the price (+ a fixed part per sale, which Mercado Livre charges below R$ 79)
      const pct = x => x ? `${String(Math.round(x.pct * 100) / 100).replace('.', ',')}% do preço${x.fixed > 0 ? ` + ${catBrl(x.fixed)}` : ''}` : '?';
      const lo = econ.fees?.hi && econ.fees?.lo, loFixed = lo && (lo.gold_special?.fixed || lo.gold_pro?.fixed);
      const loNote = loFixed && !(rate.gold_special?.fixed > 0) ? ` (abaixo de R$ 79: + ${catBrl(loFixed)} por venda)` : '';
      const ref = econ.ship_ref ? ((v.mine || []).some(m => m.item_id === econ.ship_ref) ? 'o seu anúncio' : 'um anúncio deste catálogo') : '';
      sum.appendChild(el('div', { class: 'muted small' },
        `Tarifa do Mercado Livre nesta categoria: Clássico ${pct(rate.gold_special)} · Premium ${pct(rate.gold_pro)}${loNote}. ` +
        (econ.ship_std != null ? `Frete que o vendedor paga ≈ ${catBrl(econ.ship_std)} por venda (referência: ${ref})${econ.ship_full != null ? ` · no Full ≈ ${catBrl(econ.ship_full)}` : ''}. Abaixo de R$ 79, sem frete grátis, o frete é do comprador.` : 'Frete não calculado: a sobra fica antes do frete (*).')));
    }
    const all = state.catAll.has(pid), LIM = 8;
    const shown = all ? rows : rows.filter((r, i) => i < LIM || r.x.mine);
    const head = ['Vendedor', 'Preço', 'Tipo', 'Estoque', 'Sobra por venda ≈', 'Vantagens'];
    const t = el('table', { class: 'catm-comp-table' });
    t.appendChild(el('thead', {}, el('tr', {}, ...head.map(h => el('th', {}, h)))));
    const tb = el('tbody');
    shown.forEach(({ x, mi, n }) => {
      const isW = x.item_id === wid;
      const cells = [
        el('div', { class: 'catm-comp-who' }, isW ? el('span', { class: 'cat-chip gold', title: 'Quem aparece em 1º lugar na página do catálogo agora' }, '🥇 1º lugar') : '',
          x.mine ? el('span', { class: 'cat-chip ok' }, x.item_id === p.id ? 'você (este anúncio)' : 'você (outro anúncio)') : sellerTag(v.sellers?.[x.seller_id], x.level),
          el('a', { class: 'muted small', href: itemUrl(x.item_id), target: '_blank', rel: 'noopener', title: 'Abrir o anúncio no Mercado Livre' }, `${x.item_id} ↗`)),
        el('span', {}, el('strong', {}, catBrl(mi ? (mi.current_price || x.price) : x.price)), x.original_price ? el('s', { class: 'muted small' }, ` ${catBrl(x.original_price)}`) : ''),
        typeChip(x) || el('span', { class: 'muted small', title: 'O Mercado Livre não informou o tipo — a sobra foi calculada como Clássico' }, '—'),
        el('span', { title: mi ? 'Seu estoque exato' : 'O Mercado Livre mostra o estoque dos concorrentes por faixas' }, mi && mi.stock != null ? stockLabel(mi.stock, true) : stockLabel(x.available)),
        n ? catNetCell(n, !mi) : el('span', { class: 'muted small' }, '—'),
        perkChips(x, false),
      ];
      tb.appendChild(el('tr', { class: `${isW ? 'win' : ''} ${x.mine ? 'mine' : ''}` }, ...cells.map((cv, i) => el('td', { 'data-label': head[i] }, cv))));
    });
    t.appendChild(tb);
    box.append(sum, el('div', { class: 'catm-comp-wrap' }, t));
    const foot = el('div', { class: 'catm-comp-foot muted small' });
    if (rows.length > shown.length || all) foot.appendChild(el('button', { class: 'btn ghost sm', type: 'button', onclick: () => { if (all) state.catAll.delete(pid); else state.catAll.add(pid); catMineRerender(p.id); } }, all ? 'Mostrar menos' : `Ver todos os ${rows.length}`));
    foot.appendChild(el('span', {}, `A sobra é por venda, antes do custo do produto e de impostos. A dos concorrentes é estimada com a tarifa da categoria e o seu frete (a reputação de cada um muda o desconto no frete). Estoque dos concorrentes: faixas informadas pelo Mercado Livre.${v.total > comps.length ? ` Mostrando os ${comps.length} primeiros.` : ''}`));
    foot.appendChild(el('button', { class: 'btn ghost sm', type: 'button', title: 'Buscar de novo no Mercado Livre', onclick: () => catCompLoad(pid, true) }, '↻'));
    box.appendChild(foot);
    return box;
  }
  // change the price to any value (winning or not); below your minimum it asks again
  async function catSetPrice(p, from, to, after, okLabel = 'Aplicar') {
    to = Math.round(Number(to) * 100) / 100;
    if (!(to > 0)) { toast('Digite um preço válido', 'warn'); return false; }
    if (!await confirm('Mudar o preço', `${p.title || p.id}: de ${catBrl(from)} para ${catBrl(to)} no Mercado Livre.`, okLabel)) return false;
    const send = force => api('/api/catalog/apply', { method: 'POST', body: { item_id: p.id, price: to, from: Number(from) || undefined, ...(force ? { force: true } : {}) } });
    try {
      let r;
      try { r = await send(false); } catch (e) {
        if (e.status !== 409) throw e;
        if (!await confirm('Abaixo do seu mínimo', `${catBrl(to)} fica abaixo do preço mínimo que você definiu para este anúncio. Mudar mesmo assim? O mínimo continua valendo para o ajuste automático.`, 'Mudar mesmo assim')) return false;
        r = await send(true);
      }
      p.price = r.price; delete state.catCosts[p.id];
      catProdDrop(p.catalog_product_id || state.catInfo[p.id]?.catalog_product_id);
      toast(`Preço atualizado: ${catBrl(r.price)}`, 'ok');
      const x = await api(`/api/catalog?ids=${p.id}&winners=1&fresh=1`).catch(() => null);
      if (x?.items) Object.assign(state.catInfo, x.items);
      catMineRender();
      if (after) after();
      return true;
    } catch (e) { toast(e.message, 'err', 7000); return false; }
  }
  // fees and shipping of one of your listings (5 min), for the price editor
  state.catCosts = {};
  async function catCostsFor(id, price) {
    const c = state.catCosts[id];
    if (!price && c && Date.now() - c.at < 300000) return c.v;
    const v = await api(`/api/catalog/costs?item_id=${id}${price ? `&price=${price.toFixed(2)}` : ''}`);
    if (c && price) { v.fees = { hi: v.fees.hi || c.v.fees.hi, lo: v.fees.lo || c.v.fees.lo }; }
    state.catCosts[id] = { at: Date.now(), v };
    return v;
  }
  // the card's simple price editor: any price, with what is left and whether it wins
  async function catPriceEditor(card, p, v) {
    const open = card.querySelector('.cat-pedit');
    if (open) { open.remove(); return; }
    const box = el('div', { class: 'cat-pedit' });
    const cur = Number(v?.current_price || p.price) || 0;
    const input = el('input', { type: 'number', min: '0', step: '0.01', value: cur ? String(cur) : '' });
    const out = el('div', { class: 'cat-pedit-out muted small' }, 'Calculando quanto sobra…');
    const save = el('button', { class: 'btn green sm' }, 'Salvar preço');
    box.append(el('label', { class: 'cat-pedit-row' }, el('span', {}, 'Novo preço (R$)'), input, save,
      el('button', { class: 'btn ghost sm', onclick: () => box.remove() }, 'Cancelar')), out);
    card.querySelector('.catm-foot').before(box);
    let costs = null, refetch = null;
    const read = () => Math.round((Number(String(input.value).replace(',', '.')) || 0) * 100) / 100;
    const show = () => {
      if (!costs) return;
      const price = read();
      out.textContent = catPriceVerdict(price, costs);
      // another fee band (R$ 79): ask Mercado Livre for that price
      if (price > 0 && catNet(price, costs.listing_type, costs.fees, 0)?.approx) {
        clearTimeout(refetch);
        refetch = setTimeout(async () => { try { costs = await catCostsFor(p.id, price); show(); } catch { /* fica a estimativa */ } }, 600);
      }
    };
    input.addEventListener('input', show);
    save.onclick = async () => {
      const to = read();
      if (Math.abs(to - cur) < 0.005) { toast('É o mesmo preço de agora', 'warn'); return; }
      save.disabled = true;
      const ok = await catSetPrice(p, cur, to, null, 'Mudar preço');
      save.disabled = false;
      if (ok) box.remove();
    };
    try { input.focus(); } catch { /* sem foco */ }
    try { costs = await catCostsFor(p.id); show(); } catch (e) { out.textContent = `Não consegui calcular quanto sobra: ${e.message}`; }
  }
  // research: a link, a code or a product name
  async function catSearch() {
    const q = ($('cats-q')?.value || '').trim();
    const res = $('cats-results'), det = $('catd');
    if (!q) { toast('Cole um link ou digite o produto', 'warn'); return; }
    res.innerHTML = ''; res.appendChild(el('div', { class: 'muted small' }, 'Procurando…'));
    det.innerHTML = ''; state.catDetailFrom = null;
    try {
      const r = await api(`/api/catalog/find?q=${encodeURIComponent(q)}`);
      res.innerHTML = '';
      if (r.product_id) { catOpenProduct(r.product_id); return; }
      if (!r.results?.length) { res.appendChild(el('div', { class: 'cat-empty muted' }, 'Nenhum catálogo encontrado com essas palavras. Tente o nome do modelo ou cole o link do produto.')); return; }
      res.appendChild(el('div', { class: 'muted small' }, `${r.total > r.results.length ? `${r.results.length} de ${r.total}` : r.results.length} catálogo(s) — escolha um:`));
      r.results.forEach(x => {
        const b = el('button', { class: 'cats-item', type: 'button', onclick: () => catOpenProduct(x.id) });
        if (/^https:\/\//.test(x.thumbnail || '')) b.appendChild(el('img', { src: x.thumbnail, alt: '', class: 'q-thumb', loading: 'lazy' }));
        b.appendChild(el('span', { class: 'cats-name' }, x.name, el('span', { class: 'muted small' }, ` ${x.id}${x.variants ? ` · ${x.variants} variações` : ''}`)));
        res.appendChild(b);
      });
    } catch (e) { res.innerHTML = ''; res.appendChild(el('div', { class: 'cr-warn err' }, e.message)); }
  }
  async function catOpenProduct(id, opts = {}) {
    if (opts.from) state.catDetailFrom = opts.from;
    state.catFocus = opts.focus || null;
    if (state.catTabName !== 'search') {
      state.catTabName = 'search';
      $$('[data-cat-tab]').forEach(b => b.classList.toggle('active', b.dataset.catTab === 'search'));
      $('catm')?.classList.add('hidden'); $('cats')?.classList.remove('hidden');
      if (opts.from === 'mine') $('cats-results').innerHTML = '';
    }
    const det = $('catd');
    det.innerHTML = ''; det.appendChild(el('div', { class: 'muted small' }, 'Consultando o catálogo no Mercado Livre…'));
    try { det.scrollIntoView({ behavior: 'smooth', block: 'start' }); } catch { /* sem rolagem */ }
    try {
      const v = await api(`/api/catalog/product?id=${encodeURIComponent(id)}${opts.fresh ? '&fresh=1' : ''}`);
      state.catDetail = v;
      // the list inside the cards shows the same (and just as fresh) data
      if (Array.isArray(v.competitors) && v.competitors.length && !v.children?.length && !v.rate_limited) state.catProd[v.id || id] = { v, at: Date.now() };
      catRenderDetail(v);
    } catch (e) { det.innerHTML = ''; det.appendChild(el('div', { class: 'cr-warn err' }, e.message)); }
  }
  // the listing in the products list (or a stand-in), to change its price
  const catProd = (v, mi) => state.products.find(p => p.id === mi.item_id) || { id: mi.item_id, title: mi.title || v.name, price: mi.current_price || mi.price };
  function catRenderDetail(v) {
    const det = $('catd');
    det.innerHTML = '';
    const top = el('div', { class: 'catd-top' });
    if (state.catDetailFrom === 'mine') top.appendChild(el('button', { class: 'btn ghost sm', onclick: () => catTab('mine') }, '← Meus catálogos'));
    top.appendChild(el('button', { class: 'btn ghost sm', onclick: () => catOpenProduct(v.id, { fresh: true, focus: state.catFocus }) }, '↻ Atualizar'));
    if (/^https:\/\//.test(v.permalink || '')) top.appendChild(el('a', { class: 'btn ghost sm', href: v.permalink, target: '_blank', rel: 'noopener' }, 'Abrir no Mercado Livre ↗'));
    if (v.at) top.appendChild(el('span', { class: 'muted small cat-age', id: 'catd-age' }));
    det.appendChild(top);
    if (v.at) setTimeout(catAgeRender, 0);
    const head = el('div', { class: 'catd-head' });
    if (/^https:\/\//.test(v.thumbnail || '')) head.appendChild(el('img', { src: v.thumbnail, alt: '', class: 'catd-img', loading: 'lazy' }));
    head.appendChild(el('div', {}, el('h2', {}, v.name), el('div', { class: 'muted small' }, `Catálogo ${v.id}${v.total ? ` · ${v.total} anúncio(s) disputando` : ''}`)));
    det.appendChild(head);
    if (v.rate_limited) det.appendChild(el('div', { class: 'cr-warn' }, 'O Mercado Livre pediu uma pausa no meio da consulta — alguns dados podem faltar. Atualize em alguns minutos.'));
    // a product family: choose the variant (each one is its own catalog page)
    if (v.children?.length) {
      det.appendChild(el('p', {}, 'Este produto tem variações — cada uma tem a sua disputa. Escolha:'));
      const box = el('div', { class: 'cats-results' });
      v.children.forEach(ch => box.appendChild(el('button', { class: 'cats-item', type: 'button', onclick: () => catOpenProduct(ch.id, {}) },
        el('span', { class: 'cats-name' }, ch.name, el('span', { class: 'muted small' }, ch.winner_price ? ` · 1º lugar ${catBrl(ch.winner_price)}` : ' · sem ganhador agora')))));
      if (v.children_total > v.children.length) box.appendChild(el('div', { class: 'muted small' }, `Mostrando ${v.children.length} de ${v.children_total} variações.`));
      det.appendChild(box);
      return;
    }
    const w = v.winner, sellers = v.sellers || {}, comps = v.competitors || [], econ = v.econ || {}, fees = econ.fees || null;
    // your listings in this catalog (exact price to win from Mercado Livre)
    (v.mine || []).forEach(mi => {
      const b = el('div', { class: `catd-mine ${mi.status}`, 'data-item': mi.item_id });
      const head2 = { winning: '✅ Você está ganhando este catálogo', sharing_first_place: '🤝 Você divide o 1º lugar', competing: '⚠ Você está neste catálogo, mas não em 1º', listed: '⏸ Seu anúncio está fora da disputa' }[mi.status] || 'Você está neste catálogo';
      b.appendChild(el('strong', {}, head2));
      const now = mi.current_price || mi.price;
      b.appendChild(el('div', { class: 'catd-mine-line' }, `Seu anúncio ${mi.item_id} `, typeChip(mi), ` ${catBrl(now)}${mi.price_to_win && mi.status === 'competing' ? ` · preço exato para ganhar (calculado pelo ML): ${catBrl(mi.price_to_win)}` : ''}`));
      if (mi.status === 'competing') {
        const own = { ...boostHave(mi.boosts), listing_type: mi.listing_type, ...(mi.full !== undefined ? { full: mi.full } : {}) };
        const gap = ownWinNote(w, mi.item_id) || catGapNote(mi.price_to_win, w, own);
        if (gap) b.appendChild(el('div', { class: 'cat-gap' }, gap));
      }
      if (mi.reason?.length) b.appendChild(el('div', { class: 'muted small' }, `Motivo: ${mi.reason.map(x => CAT_REASON[x] || x).join(', ')}`));
      const opp = (mi.boosts || []).filter(x => x.status === 'opportunity');
      if (opp.length) b.appendChild(el('div', { class: 'muted small' }, `💡 Ajudaria a ganhar: ${opp.map(x => BOOST_LABEL[x.id] || x.description || x.id).join('; ')}`));
      const sc = (mi.scenarios || []).find(x => x.key === 'ptw');
      if (sc && sc.net != null) b.appendChild(el('div', { class: 'catd-fee muted small' }, `A ${catBrl(sc.price)}, como ${LT[sc.type]}, sobram ~${catBrl(sc.net)} por venda (tarifa ${catBrl(sc.fee)} e frete ${catBrl(sc.ship)}; antes do custo do produto e impostos).`));
      const prod = catProd(v, mi);
      if (mi.status === 'competing' && mi.price_to_win > 0 && !(mi.cat_min && mi.price_to_win < mi.cat_min - 0.001)) {
        b.appendChild(el('button', { class: 'btn green sm', onclick: () => catSetPrice(prod, now, mi.price_to_win, () => catOpenProduct(v.id, { fresh: true, focus: mi.item_id })) }, `Aplicar ${catBrl(mi.price_to_win)}`));
      } else if (mi.status === 'competing' && mi.cat_min && mi.price_to_win < mi.cat_min) b.appendChild(el('div', { class: 'cr-warn' }, `O preço para ganhar fica abaixo do seu mínimo (${catBrl(mi.cat_min)}) — o ajuste automático não mexe neste anúncio.`));
      b.appendChild(catOptBlock(v, mi, prod));
      det.appendChild(b);
    });
    // what is left at a price, as Clássico and as Premium (fee + shipping, before cost and taxes)
    const bothNets = price => {
      const parts = ['gold_special', 'gold_pro'].map(t => { const n = catNet(price, t, fees, econ.ship_std); return n ? `~${catBrl(n.net ?? n.gross)} como ${LT[t]}` : ''; }).filter(Boolean);
      if (!parts.length) return '';
      return `A ${catBrl(price)} sobraria ${parts.join(' ou ')} (${econ.ship_std != null ? 'tarifa do ML e frete' : 'só a tarifa do ML, antes do frete'}; antes do custo do produto e impostos).`;
    };
    // what to aim for when you don't sell in this catalog yet
    const sugFor = (ref, isWinner) => {
      const sug = el('div', { class: 'catd-sug' });
      const s = sellers[ref.seller_id], t = ltGuess(ref);
      sug.appendChild(el('div', {}, el('strong', {}, isWinner ? `Para disputar: preço abaixo de ${catBrl(ref.price)}` : `Referência: o menor preço agora é ${catBrl(ref.price)}`)));
      const has = [t === 'Premium' ? 'Premium (parcelamento sem juros)' : t, ref.full ? 'Full' : '', ref.free_shipping ? 'frete grátis' : '', s?.power ? POWER[s.power] : ''].filter(Boolean);
      if (has.length) sug.appendChild(el('div', { class: 'muted small' }, `${isWinner ? 'O 1º lugar' : 'Esse anúncio'}: ${has.join(' · ')}. Sem as mesmas vantagens, você provavelmente precisa ficar mais abaixo — o Mercado Livre pesa preço, tipo de anúncio (parcelamento sem juros), envio e reputação.`));
      sug.appendChild(el('div', { class: 'muted small' }, 'Um anúncio Clássico costuma precisar de um preço menor que um Premium para ganhar o mesmo catálogo (o parcelamento sem juros conta a favor do Premium), mas paga tarifa menor. O preço exato só aparece depois que você tem um anúncio aqui (ele vem para "Meus catálogos").'));
      const line = bothNets(Math.max(0.01, Math.round((ref.price - (isWinner ? 0.01 : 0)) * 100) / 100));
      if (line) sug.appendChild(el('div', { class: 'catd-fee muted small' }, line));
      return sug;
    };
    // winner
    const wb = el('div', { class: 'catd-winner' });
    wb.appendChild(el('div', { class: 'catd-label' }, '🥇 1º lugar agora'));
    if (!w) {
      // /products often comes without buy_box_winner — say so instead of guessing
      wb.appendChild(el('div', {}, (v.mine || []).length
        ? 'O Mercado Livre não informou quem está em 1º lugar agora (nem na página do produto, nem no seu anúncio).'
        : 'O Mercado Livre não informou quem está em 1º lugar agora. A ordem abaixo é só por preço — quem ganha também depende do tipo de anúncio, do envio e da reputação.'));
      const low = comps.find(x => !x.condition || x.condition === 'new') || comps[0];
      if (low && !low.mine) {
        const who = el('div', { class: 'catm-who' });
        who.appendChild(el('span', { class: 'muted small' }, `Menor preço: ${catBrl(low.price)} —`));
        who.appendChild(sellerTag(sellers[low.seller_id], low.level));
        who.appendChild(perkChips(low));
        wb.appendChild(who);
        if (!(v.mine || []).length) wb.appendChild(sugFor(low, false));
      }
    } else {
      wb.appendChild(el('div', { class: 'catd-price' }, catBrl(w.price), w.original_price ? el('s', { class: 'muted small' }, ` ${catBrl(w.original_price)}`) : ''));
      const who = el('div', { class: 'catm-who' });
      if (w.mine) who.appendChild(el('span', { class: 'cat-chip ok' }, (v.mine || []).length > 1 ? `é você (${w.item_id})` : 'é você'));
      else if (w.seller_id) who.appendChild(sellerTag(sellers[w.seller_id], w.level, true));
      else who.appendChild(el('a', { class: 'cat-link small', href: itemUrl(w.item_id), target: '_blank', rel: 'noopener' }, `${w.item_id} ↗`));
      who.appendChild(perkChips(w));
      wb.appendChild(who);
      const facts = [w.sold ? `${Number(w.sold).toLocaleString('pt-BR')} vendidos neste anúncio` : '', !w.mine && w.available != null ? `estoque ${stockLabel(w.available)}` : ''].filter(Boolean);
      if (facts.length) wb.appendChild(el('div', { class: 'muted small' }, facts.join(' · ')));
      if (!w.mine && !(v.mine || []).length) wb.appendChild(sugFor(w, true));
    }
    if (v.range && v.range.min && v.range.max && v.range.min !== v.range.max) wb.appendChild(el('div', { class: 'muted small' }, `Faixa de preço do 1º lugar informada pelo ML: ${catBrl(v.range.min)} a ${catBrl(v.range.max)}`));
    det.appendChild(wb);
    // everyone competing
    if (comps.length) {
      det.appendChild(el('h3', { class: 'catd-sub' }, `Todos que disputam (${v.total || comps.length}) — do menor preço para o maior`));
      const nP = comps.filter(x => ltOf(x) === 'Premium').length, nC = comps.filter(x => ltOf(x) === 'Clássico').length;
      const nU = comps.filter(x => !ltOf(x)).length;
      det.appendChild(el('div', { class: 'muted small cat-legend' },
        `Tipo de anúncio, informado pelo Mercado Livre em cada um: ${nP} Premium · ${nC} Clássico${nU ? ` · ${nU} sem informação` : ''}. Premium oferece parcelamento sem juros e paga tarifa maior; Clássico paga tarifa menor.`));
      const rate = (fees?.hi || fees?.lo);
      if (rate) {
        const pct = x => x ? `${String(Math.round(x.pct * 100) / 100).replace('.', ',')}%` : '?';
        const ref = econ.ship_ref ? ((v.mine || []).some(m => m.item_id === econ.ship_ref) ? 'o seu anúncio' : 'um anúncio deste catálogo') : '';
        det.appendChild(el('div', { class: 'muted small cat-legend' },
          `Tarifa do Mercado Livre neste catálogo: Clássico ${pct(rate.gold_special)} · Premium ${pct(rate.gold_pro)} do preço. ` +
          (econ.ship_std != null ? `Frete que o vendedor paga por venda (referência: ${ref}): ${catBrl(econ.ship_std)}${econ.ship_full != null ? ` · no Full: ${catBrl(econ.ship_full)}` : ''}. ` : 'Frete não calculado: a coluna "Sobra" fica antes do frete. ') +
          '"Sobra ≈" é uma estimativa por venda (preço − tarifa − frete); não inclui o custo do produto nem os impostos de cada vendedor. O estoque dos concorrentes vem do Mercado Livre em faixas.'));
      }
      const wrap = el('div', { class: 'table-wrap cat-table-wrap' });
      const table = el('table', { class: 'table cat-table' });
      table.appendChild(el('thead', {}, el('tr', {}, ...['#', 'Preço', 'Tipo', 'Sobra ≈', 'Estoque', 'Vendedor e reputação', 'Vantagens', 'Anúncio'].map(h => el('th', {}, h)))));
      const tb = el('tbody');
      comps.forEach((x, i) => {
        const isW = w && x.item_id === w.item_id, mi = x.mine ? (v.mine || []).find(m => m.item_id === x.item_id) : null;
        const tr = el('tr', { class: `${isW ? 'win' : ''} ${x.mine ? 'mine' : ''}` });
        tr.appendChild(el('td', {}, isW ? '🥇' : String(i + 1)));
        tr.appendChild(el('td', {}, el('strong', {}, catBrl(x.price)), x.original_price ? el('s', { class: 'muted small' }, ` ${catBrl(x.original_price)}`) : ''));
        tr.appendChild(el('td', {}, typeChip(x) || el('span', { class: 'muted small', title: 'O Mercado Livre não informou o tipo deste anúncio' }, '—')));
        // what is left: yours with your own numbers; theirs estimated with the same fee and your shipping
        const n = catCompNet(x, mi, v, false);
        tr.appendChild(el('td', { class: 'cat-net', title: n ? `tarifa ${catBrl(n.fee)}${n.ship != null ? ` + frete ${catBrl(n.ship)}` : ' (frete não calculado)'}${n.guessType ? ' · tipo não informado: calculado como Clássico' : ''}` : '' },
          n ? `${mi ? '' : '≈ '}${catBrl(n.net ?? n.gross)}${n.net == null ? '*' : ''}` : '—'));
        tr.appendChild(el('td', { title: mi ? 'Seu estoque exato' : 'O Mercado Livre mostra o estoque dos concorrentes por faixas' }, mi && mi.stock != null ? stockLabel(mi.stock, true) : stockLabel(x.available)));
        tr.appendChild(el('td', {}, x.mine ? el('span', { class: 'cat-chip ok' }, 'você') : sellerTag(sellers[x.seller_id], x.level, true)));
        tr.appendChild(el('td', {}, perkChips(x, false)));
        tr.appendChild(el('td', {}, el('a', { href: itemUrl(x.item_id), target: '_blank', rel: 'noopener' }, x.item_id)));
        tb.appendChild(tr);
      });
      table.appendChild(tb); wrap.appendChild(table); det.appendChild(wrap);
      if (v.total > comps.length) det.appendChild(el('div', { class: 'muted small' }, `Mostrando os ${comps.length} primeiros.`));
    } else if (w) det.appendChild(el('div', { class: 'muted small' }, 'O Mercado Livre não informou a lista de concorrentes deste catálogo.'));
    // open the listing you came to optimize
    if (state.catFocus) {
      const box = det.querySelector(`.catd-mine[data-item="${state.catFocus}"] details.catd-opt`);
      if (box) { box.open = true; try { box.scrollIntoView({ behavior: 'smooth', block: 'start' }); } catch { /* sem rolagem */ } }
    }
  }
  // ── optimizing one of your listings: what is left, price, improvements, AI ──
  function catOptBlock(v, mi, prod) {
    const d = el('details', { class: 'catd-opt' });
    d.appendChild(el('summary', {}, '📈 Otimizar este anúncio — quanto sobra, mudar preço, o que melhora a posição e análise de IA'));
    const facts = [mi.stock != null ? `estoque ${stockLabel(mi.stock, true)}` : '', mi.sold != null ? `${mi.sold} vendido(s)` : '',
      mi.logistic_type ? `envio: ${LOGI[mi.logistic_type] || mi.logistic_type}` : '', mi.flex ? 'Flex ativo' : '', mi.mfg ? `prazo de disponibilidade: ${mi.mfg}` : '',
      mi.item_status && mi.item_status !== 'active' ? `anúncio ${mi.item_status === 'paused' ? 'pausado' : mi.item_status}` : ''].filter(Boolean);
    if (facts.length) d.appendChild(el('div', { class: 'muted small cat-opt-facts' }, facts.join(' · ')));
    d.appendChild(catScenarioTable(v, mi));
    d.appendChild(catDetailPriceEditor(v, mi, prod));
    d.appendChild(catImprovements(v, mi, prod));
    d.appendChild(catCostForm(v, mi));
    d.appendChild(catAIBox(mi.item_id));
    return d;
  }
  function catScenarioTable(v, mi) {
    const wrap = el('div', { class: 'cat-scen' });
    wrap.appendChild(el('div', { class: 'cat-scen-title' }, 'Quanto sobra por venda'));
    const sc = mi.scenarios || [];
    if (!sc.length) { wrap.appendChild(el('div', { class: 'muted small' }, 'Não consegui calcular a tarifa do Mercado Livre agora — atualize em alguns minutos.')); return wrap; }
    const hasProfit = sc.some(s => s.profit != null);
    const t = el('table', { class: 'table cat-scen-table' });
    t.appendChild(el('thead', {}, el('tr', {}, ...['Situação', 'Preço', 'Tarifa ML', 'Frete', 'Sobra', ...(hasProfit ? ['Lucro'] : []), '1º lugar?'].map(h => el('th', {}, h)))));
    const tb = el('tbody');
    sc.forEach(s => {
      const tr = el('tr', { 'data-key': s.key });
      // data-label: on a phone each row becomes a small card
      tr.append(el('td', {}, s.label), el('td', { 'data-label': 'Preço' }, catBrl(s.price), ' ', typeChip({ listing_type: s.type })), el('td', { 'data-label': 'Tarifa ML' }, `−${catBrl(s.fee)}`),
        el('td', { 'data-label': 'Frete' }, s.ship == null ? '?' : s.ship ? `−${catBrl(s.ship)}` : 'comprador paga'), el('td', { 'data-label': 'Sobra' }, el('strong', {}, s.net == null ? '?' : catBrl(s.net))));
      if (hasProfit) tr.appendChild(el('td', { 'data-label': 'Lucro', class: s.profit < 0 ? 'neg' : '' }, s.profit == null ? '—' : catBrl(s.profit)));
      tr.appendChild(el('td', { 'data-label': '1º lugar?' }, s.wins === true ? '✅ sim' : s.wins === false ? 'não' : '?'));
      tb.appendChild(tr);
    });
    t.appendChild(tb);
    wrap.appendChild(el('div', { class: 'table-wrap' }, t));
    // Clássico x Premium in plain words
    const by = k => sc.find(s => s.key === k);
    const nowS = by('now'), otherNow = by('other_now'), ptw = by('ptw'), otherPtw = by('other_ptw');
    const lines = [];
    if (nowS?.net != null && otherNow?.net != null) {
      const d = Math.round((nowS.net - otherNow.net) * 100) / 100;
      if (Math.abs(d) >= 0.01) lines.push(`No preço de hoje, como ${LT[otherNow.type]} sobrariam ${catBrl(Math.abs(d))} ${d > 0 ? 'a menos' : 'a mais'} por venda (tarifa ${d > 0 ? 'maior' : 'menor'}).`);
    }
    if (ptw?.net != null && otherPtw?.net != null) {
      const d = Math.round((ptw.net - otherPtw.net) * 100) / 100;
      lines.push(`Para ganhar o 1º lugar: como ${LT[ptw.type]} sobram ${catBrl(ptw.net)} (a ${catBrl(ptw.price)}); como ${LT[otherPtw.type]}, ${catBrl(otherPtw.net)} (a ${catBrl(otherPtw.price)}) — ${Math.abs(d) < 0.01 ? 'dá na mesma' : `o ${d > 0 ? LT[ptw.type] : LT[otherPtw.type]} deixa ${catBrl(Math.abs(d))} a mais por venda`}.`);
    }
    lines.push(`Sobra = preço − tarifa do Mercado Livre − frete que você paga.${hasProfit ? ' Lucro = sobra − custo do produto − imposto.' : ' Informe o custo do produto abaixo para ver o lucro.'}`);
    lines.forEach(l => wrap.appendChild(el('div', { class: 'muted small' }, l)));
    return wrap;
  }
  function catDetailPriceEditor(v, mi, prod) {
    const box = el('div', { class: 'cat-pedit inline' });
    const cur = mi.current_price || mi.price;
    const input = el('input', { type: 'number', min: '0', step: '0.01', value: String(cur) });
    const out = el('div', { class: 'cat-pedit-out muted small' });
    const c = { listing_type: mi.listing_type, fees: v.econ?.fees, ship: mi.ship, cost: mi.cost, tax_pct: v.tax_pct, cat_min: mi.cat_min, price_to_win: mi.price_to_win, status_catalog: mi.status, current_price: cur };
    const read = () => Math.round((Number(String(input.value).replace(',', '.')) || 0) * 100) / 100;
    const show = () => { out.textContent = catPriceVerdict(read(), c); };
    input.addEventListener('input', show); show();
    const save = el('button', { class: 'btn green sm' }, 'Salvar preço');
    save.onclick = async () => {
      const to = read();
      if (Math.abs(to - cur) < 0.005) { toast('É o mesmo preço de agora', 'warn'); return; }
      save.disabled = true;
      await catSetPrice(prod, cur, to, () => catOpenProduct(v.id, { fresh: true, focus: mi.item_id }), 'Mudar preço');
      save.disabled = false;
    };
    box.append(el('div', { class: 'cat-scen-title' }, 'Mudar o preço (qualquer valor, ganhando ou não)'), el('label', { class: 'cat-pedit-row' }, el('span', {}, 'Novo preço (R$)'), input, save), out);
    return box;
  }
  // everything that weighs in the catalog, with a button when it can be switched right here
  function catImprovements(v, mi, prod) {
    const box = el('div', { class: 'cat-impr' });
    box.appendChild(el('div', { class: 'cat-scen-title' }, 'O que melhora a posição no catálogo'));
    const ul = el('ul', { class: 'cat-impr-list' });
    const bs = {}; (mi.boosts || []).forEach(b => { bs[b.id] = b; });
    const sc = k => (mi.scenarios || []).find(s => s.key === k);
    const act = (label, action, value, what) => {
      const b = el('button', { class: 'btn dark sm' }, label);
      b.onclick = () => catDoAction(v, mi, action, value, what, b);
      return b;
    };
    const item = (cls, text, btn) => ul.appendChild(el('li', { class: cls }, el('span', {}, text), btn || ''));
    const note = s => s?.status === 'opportunity' ? ' — ajudaria a ganhar' : s?.status === 'not_apply' ? ' — não conta neste catálogo' : s?.status === 'not_boosted' ? ' — não faz diferença neste catálogo' : '';
    // Clássico x Premium (parcelamento sem juros)
    const fi = bs.free_installments, nowS = sc('now'), otherNow = sc('other_now');
    const diff = nowS?.net != null && otherNow?.net != null ? Math.abs(Math.round((nowS.net - otherNow.net) * 100) / 100) : null;
    if (LT[mi.listing_type] === 'Premium')
      item('ok', `Parcelamento sem juros: você tem (anúncio Premium)${fi?.status === 'opportunity' ? '' : note(fi)}.`, act('Mudar para Clássico', 'listing_type', 'gold_special',
        `O anúncio passa a Clássico: tarifa menor${diff != null ? ` (no preço de hoje, sobram ~${catBrl(diff)} a mais por venda)` : ''}, mas sem parcelamento sem juros${fi?.status === 'boosted' ? ' — e isso ajuda a ganhar neste catálogo' : ''}. O Mercado Livre pode recusar a mudança.`));
    else
      item(fi?.status === 'opportunity' ? 'opp' : 'off', `Parcelamento sem juros (anúncio Premium): você não tem${note(fi)}.`, act('Mudar para Premium', 'listing_type', 'gold_pro',
        `O anúncio passa a Premium, com parcelamento sem juros: tarifa maior${diff != null ? ` (no preço de hoje, sobram ~${catBrl(diff)} a menos por venda)` : ''}. O Mercado Livre pode recusar a mudança.`));
    // same-day delivery: Mercado Envios Flex
    const sd = bs.same_day_shipping;
    if (mi.flex) item('ok', 'Entrega no mesmo dia (Mercado Envios Flex): ativa neste anúncio.', act('Desativar Flex', 'flex_off', null, 'O anúncio deixa de oferecer a entrega no mesmo dia pelo Flex.'));
    else if (mi.logistic_type !== 'fulfillment' && sd?.status !== 'not_apply')
      item(sd?.status === 'opportunity' ? 'opp' : 'off', `Entrega no mesmo dia (Mercado Envios Flex): você não tem${note(sd)}. Precisa ter o Flex ativo na sua conta do Mercado Livre.`,
        act('Ativar Flex', 'flex_on', null, 'O anúncio passa a oferecer entrega no mesmo dia pelo Mercado Envios Flex — você (ou seu entregador) leva os pedidos da sua região no mesmo dia. Sua conta precisa ter o Flex ativo.'));
    // Full: needs stock sent to Mercado Livre
    const fu = bs.fulfillment;
    if (mi.logistic_type === 'fulfillment') item('ok', 'Full: ativo neste anúncio.');
    else if (fu && fu.status !== 'not_apply') item(fu.status === 'opportunity' ? 'opp' : 'off', `Envio pelo Full: você não tem${note(fu)}. Não dá para ligar por aqui: é preciso mandar estoque para o centro do Mercado Livre (no Mercado Livre: Vendas → Full).`);
    const fs = bs.free_shipping;
    if (fs?.status === 'opportunity') item('opp', 'Frete grátis: você não oferece — ajudaria a ganhar. Ative no anúncio pelo Mercado Livre (abaixo de R$ 79; acima disso ele já é obrigatório).');
    const co = bs.shipping_collect;
    if (co?.status === 'opportunity') item('opp', 'Coleta pelo Mercado Livre: ajudaria a ganhar. Peça a coleta nas preferências de envio da sua conta no Mercado Livre.');
    (mi.boosts || []).filter(b => !['free_installments', 'same_day_shipping', 'fulfillment', 'free_shipping', 'shipping_collect'].includes(b.id) && b.status === 'opportunity')
      .forEach(b => item('opp', `${b.description || b.id} — ajudaria a ganhar.`));
    if (mi.mfg) item('opp', `Prazo de disponibilidade de ${mi.mfg}: anúncio com prazo perde força no catálogo.`, act('Remover prazo', 'mfg_remove', null, 'O anúncio deixa de ter prazo de disponibilidade. Só faça isso se você tem o produto pronto para enviar.'));
    if (mi.item_status === 'paused') item('opp', 'O anúncio está pausado — pausado não disputa.', act('Reativar', 'activate', null, 'O anúncio volta a ficar ativo e a vender. Confira o estoque antes.'));
    if (!ul.childElementCount) item('ok', 'O Mercado Livre não apontou nada a melhorar além do preço.');
    box.appendChild(ul);
    return box;
  }
  async function catDoAction(v, mi, action, value, what, btn) {
    if (!await confirm('Mudar o anúncio no Mercado Livre', `${mi.item_id}: ${what}`, 'Confirmar')) return;
    btn.disabled = true;
    try {
      const r = await api('/api/catalog/action', { method: 'POST', body: { item_id: mi.item_id, action, value } });
      toast(`Feito: ${r.done}`, 'ok', 5000);
      if (action === 'listing_type') { const p = state.products.find(x => x.id === mi.item_id); if (p) p.listing_type_id = value; }
      catProdDrop(v.id);
      catOpenProduct(v.id, { fresh: true, focus: mi.item_id });
    } catch (e) { toast(e.message, 'err', 9000); btn.disabled = false; }
  }
  // cost and tax (optional): only to show the profit — recalculated right here
  function catCostForm(v, mi) {
    const box = el('div', { class: 'cat-cost' });
    const num = x => Number(String(x).replace(',', '.')) || 0;
    const cost = el('input', { type: 'number', min: '0', step: '0.01', placeholder: 'Ex.: 520,00', value: mi.cost ? String(mi.cost) : '' });
    const save = el('button', { class: 'btn ghost sm' }, 'Salvar e recalcular');
    save.onclick = async () => {
      save.disabled = true;
      try {
        await api('/api/product', { method: 'POST', body: { item_id: mi.item_id, cat_cost: cost.value === '' ? '' : num(cost.value) } });
        mi.cost = num(cost.value);
        // the lists open in the cards use the same cost
        for (const c of Object.values(state.catProd)) if (c.v) (c.v.mine || []).forEach(m => { if (m.item_id === mi.item_id) m.cost = mi.cost; });
        (mi.scenarios || []).forEach(s => { s.profit = s.net != null && mi.cost > 0 ? Math.round((s.net - mi.cost - s.price * v.tax_pct / 100) * 100) / 100 : null; });
        const p = state.products.find(x => x.id === mi.item_id); if (p) p.cat_cost = mi.cost;
        toast('Custo salvo', 'ok');
        state.catFocus = mi.item_id;
        catRenderDetail(v);
      } catch (e) { toast(e.message, 'err'); save.disabled = false; }
    };
    box.append(el('div', { class: 'cat-scen-title' }, 'Para ver o lucro (opcional)'),
      el('div', { class: 'cat-cost-row' }, el('label', {}, 'Custo do produto (R$)', cost), save), taxLine(v.tax_pct));
    return box;
  }
  // AI analysis: right away with a cloud AI; with the agent on your PC it comes in a few minutes
  function catAIBox(itemId) {
    const box = el('div', { class: 'cat-ai' });
    const btn = el('button', { class: 'btn blue sm' }, '🤖 Análise da IA: o que mudar para lucrar mais');
    const out = el('div', { class: 'cat-ai-out hidden' });
    btn.onclick = () => catAIRun(itemId, btn, out);
    box.append(el('div', { class: 'cat-scen-title' }, 'Análise de IA'),
      el('div', { class: 'muted small' }, 'A IA recebe os números desta tela (tarifa, frete, preço para ganhar, concorrentes e seus custos) e sugere as mudanças, mesmo que o anúncio não esteja ganhando.'), btn, out);
    api(`/api/catalog/ai?item_id=${itemId}`).then(r => {
      if (r.status === 'done') { catAIShow(out, r); btn.textContent = '🤖 Analisar de novo'; } else if (r.status === 'pending') catAIPoll(itemId, btn, out);
    }).catch(() => { /* sem análise anterior */ });
    return box;
  }
  async function catAIRun(itemId, btn, out) {
    btn.disabled = true; btn.textContent = 'Analisando…';
    out.classList.remove('hidden'); out.textContent = 'Juntando os números do catálogo e pedindo a análise…';
    try {
      const r = await api('/api/catalog/ai', { method: 'POST', body: { item_id: itemId } });
      if (r.status === 'done') { catAIShow(out, r); btn.disabled = false; btn.textContent = '🤖 Analisar de novo'; return; }
      catAIPoll(itemId, btn, out);
    } catch (e) { out.textContent = e.message; btn.disabled = false; btn.textContent = '🤖 Tentar de novo'; }
  }
  function catAIPoll(itemId, btn, out) {
    btn.disabled = true; btn.textContent = 'A IA do seu PC está analisando…';
    out.classList.remove('hidden');
    out.textContent = 'A análise foi para o agente de IA do seu PC. Leva de alguns segundos a alguns minutos — pode continuar usando o painel.';
    const t0 = Date.now();
    const tick = async () => {
      if (!document.body.contains(out)) return; // left this screen
      let r = null;
      try { r = await api(`/api/catalog/ai?item_id=${itemId}`); } catch { /* tenta de novo */ }
      if (r?.status === 'done') { catAIShow(out, r); btn.disabled = false; btn.textContent = '🤖 Analisar de novo'; return; }
      if (r?.status === 'failed' || Date.now() - t0 > 11 * 60000) {
        out.textContent = r?.error || 'A análise demorou demais. Confira se o agente está aberto no seu PC e tente de novo.';
        btn.disabled = false; btn.textContent = '🤖 Tentar de novo'; return;
      }
      setTimeout(tick, 6000);
    };
    setTimeout(tick, 3000);
  }
  function catAIShow(out, r) {
    out.classList.remove('hidden'); out.innerHTML = '';
    out.appendChild(el('div', { class: 'cat-ai-text' }, r.text || ''));
    out.appendChild(el('div', { class: 'muted small' }, `Análise de ${formatDate(r.at)}${r.model ? ` · ${r.model}` : ''}. A IA só pode usar os números desta tela — confira antes de mudar o anúncio.`));
  }

  // ════════════ CHAVES DE PRODUTO ════════════
  state.keysItem = null;

  // Produtos → ⚙ → "Mudar na tela Chaves": opens it on this listing
  function openKeysFor(itemId) {
    state.keysItem = itemId;
    const sel = $('keys-product');
    if (sel && sel.options.length && ![...sel.options].some(o => o.value === itemId)) {
      const p = state.products.find(x => x.id === itemId);
      sel.appendChild(el('option', { value: itemId }, (p?.title || itemId).slice(0, 60)));
    }
    switchScreen('chaves');
    setTimeout(() => { const f = $('keys-mode')?.value === 'fixed' ? $('keys-fixed') : $('keys-mode'); try { f?.focus({ preventScroll: true }); } catch { /* sem foco */ } }, 300);
  }
  async function initKeysScreen() {
    const sel = $('keys-product');
    if (!sel) return;
    if (!state.products.length) {
      try { state.products = await api('/api/products'); } catch (e) { toast(e.message, 'err'); return; }
    }
    if (!sel.options.length) {
      state.products.forEach(p => sel.appendChild(el('option', { value: p.id },
        `${(p.title || p.id).slice(0, 60)}`)));
    }
    if (!state.keysItem) state.keysItem = sel.value || state.products[0]?.id;
    sel.value = state.keysItem;
    loadKeys();
    loadKeysSummary();
  }

  async function loadKeysSummary() {
    try {
      const sum = await api('/api/keys/summary');
      const box = $('keys-summary');
      if (!box) return;
      if (!sum.length) { box.textContent = 'Nenhum anúncio usando estoque de chaves ainda.'; return; }
      const low = sum.filter(s => s.low).length;
      box.textContent = `${sum.length} anúncio(s) com estoque` + (low ? ` · ⚠ ${low} com pouca chave` : '');
    } catch { /* silent */ }
  }

  function applyKeysModeUI() {
    const mode = $('keys-mode')?.value || 'fixed';
    const show = (id, on) => { const e = $(id); if (e) e.classList.toggle('hidden', !on); };
    show('keys-fixed-row', mode === 'fixed');
    show('keys-days-row', mode === 'rotate');
    show('keys-uses-row', mode === 'rotate');
    show('keys-stock-block', mode !== 'fixed');
    const hint = $('keys-mode-hint');
    if (hint) hint.textContent = {
      fixed: 'A mesma chave é enviada em toda venda. É o comportamento atual do sistema.',
      rotate: 'O sistema usa uma chave por vez. Quando ela atinge o limite de dias ou de vendas, passa sozinho para a próxima do estoque.',
      pool: 'Cada venda consome uma chave diferente do estoque. Quando acaba, o anúncio é pausado automaticamente.',
    }[mode] || '';
  }

  async function loadKeys() {
    const itemId = $('keys-product')?.value;
    if (!itemId) return;
    state.keysItem = itemId;
    try {
      const d = await api(`/api/keys?item_id=${encodeURIComponent(itemId)}`);
      if ($('keys-mode')) $('keys-mode').value = d.mode || 'fixed';
      if ($('keys-fixed')) $('keys-fixed').value = d.product_key || '';
      if ($('keys-days')) $('keys-days').value = d.max_days || 0;
      if ($('keys-uses')) $('keys-uses').value = d.max_uses || 0;
      if ($('keys-low')) $('keys-low').value = d.low_threshold ?? 3;
      applyKeysModeUI();
      const st = $('keys-stats');
      if (st) st.innerHTML = `
        <div><span class="muted">Disponíveis:</span> <strong style="color: var(--accent-text)">${d.stats.available}</strong></div>
        <div><span class="muted">Em uso:</span> <strong>${d.stats.active}</strong></div>
        <div><span class="muted">Já usadas:</span> <strong>${d.stats.used}</strong></div>
        <div><span class="muted">Total:</span> <strong>${d.stats.total}</strong></div>`;
      const list = $('keys-list');
      if (list) {
        list.innerHTML = '';
        if (!d.keys.length) {
          list.innerHTML = '<div class="muted small" style="padding:14px;text-align:center">Nenhuma chave cadastrada.</div>';
        } else {
          d.keys.forEach(k => {
            const row = el('div', { class: 'msg-prod-row' });
            const info = el('div', { class: 'msg-prod-info' });
            info.appendChild(el('div', { class: 'msg-prod-title' }, k.key));
            const tag = k.status === 'available' ? '🟢 disponível'
                      : k.status === 'active' ? `🔵 em uso (${k.uses} venda(s))`
                      : `⚫ usada${k.order_id ? ' · pedido ' + k.order_id : ''}`;
            info.appendChild(el('div', { class: 'msg-prod-meta' }, el('span', {}, tag)));
            const del = el('button', { class: 'btn ghost sm', onclick: async () => {
              if (!await confirm('Remover chave', `Remover "${k.key}" do estoque?`, 'Remover', true)) return;
              try { await api('/api/keys/delete', { method: 'POST', body: { item_id: itemId, key_id: k.id } }); loadKeys(); }
              catch (e) { toast(e.message, 'err'); }
            }}, '✕');
            row.append(el('span', {}), info, del);
            list.appendChild(row);
          });
        }
      }
    } catch (e) { toast(e.message, 'err'); }
  }

  async function saveKeysMode() {
    const itemId = $('keys-product')?.value;
    if (!itemId) return;
    const key = ($('keys-fixed')?.value || '').trim();
    const body = { item_id: itemId, mode: $('keys-mode')?.value,
      max_days: Number($('keys-days')?.value || 0), max_uses: Number($('keys-uses')?.value || 0),
      low_threshold: Number($('keys-low')?.value || 0), product_key: key };
    const p = state.products.find(x => x.id === itemId);
    try {
      try { await api('/api/keys/mode', { method: 'POST', body }); }
      catch (e) {
        // a listing never configured before (only the ⚙ window used to create it): create it, then save
        if (!/não configurado/i.test(e.message)) throw e;
        await api('/api/product', { method: 'POST', body: { item_id: itemId, title: p?.title || '', product_key: key } });
        await api('/api/keys/mode', { method: 'POST', body });
      }
      toast('Configuração salva', 'ok');
      // the Produtos list shows the key too
      if (p) { p.key_mode = body.mode || 'fixed'; p.product_key = key; renderProducts(); }
      loadKeys(); loadKeysSummary();
    } catch (e) { toast(e.message, 'err'); }
  }

  async function addKeys() {
    const itemId = $('keys-product')?.value;
    const raw = $('keys-input')?.value || '';
    const keys = raw.split(/[\r\n;]+/).map(k => k.trim()).filter(Boolean);
    if (!keys.length) { toast('Cole ao menos uma chave', 'warn'); return; }
    try {
      const r = await api('/api/keys/add', { method: 'POST', body: { item_id: itemId, keys } });
      toast(`${r.added} chave(s) adicionada(s)${r.duplicates ? ` · ${r.duplicates} duplicada(s) ignorada(s)` : ''}`, 'ok');
      if ($('keys-input')) $('keys-input').value = '';
      loadKeys(); loadKeysSummary();
    } catch (e) { toast(e.message, 'err'); }
  }

  // "qwen4" and "qwen4:latest" are the same model in Ollama
  const modelBase = m => String(m || '').trim().replace(/:latest$/, '');
  const verNum = v => { const m = String(v || '').match(/^(\d+)\.(\d+)/); return m ? Number(m[1]) * 1000 + Number(m[2]) : 0; };
  async function loadAgentStatus() {
    const box = $('ai-agent-status');
    if (!box) return;
    let st;
    try { st = await api('/api/ai/agent/status'); } catch { box.textContent = ''; return; }
    const now = Date.now();
    const mins = st.last_seen ? Math.max(0, Math.round((now - st.last_seen) / 60000)) : null;
    box.textContent = st.online
      ? `🟢 conectado (sinal há ${mins} min) · ${st.pending} na fila · ${st.done_24h} respondidas em 24h`
      : (st.last_seen ? `🔴 sem sinal desde ${new Date(st.last_seen).toLocaleString('pt-BR')} · ${st.pending} na fila`
                      : '🔴 nenhum computador conectou ainda');
    // which computers have the agent, and the models each one has
    const recent = (st.computers || []).filter(c => now - c.seen < 7 * 86400000);
    const isOn = c => now - c.seen < 75 * 60000 && st.online;
    const list = $('ai-agent-computers');
    if (list) {
      list.innerHTML = '';
      recent.forEach(c => {
        const ago = Math.max(0, Math.round((now - c.seen) / 60000));
        list.appendChild(el('div', { class: `agent-pc ${isOn(c) ? 'on' : ''}` }, el('span', {}, isOn(c) ? '🟢' : '⚪'), el('strong', {}, c.host),
          el('span', { class: 'muted small' }, ` · ${c.platform === 'darwin' ? 'Mac' : c.platform === 'win32' ? 'Windows' : c.platform || 'computador'}${c.version ? ` · agente v${c.version}` : ''}`
            + `${c.default_model ? ` · modelo ${c.default_model}` : ''} · ${ago < 60 ? `visto há ${ago} min` : `visto ${new Date(c.seen).toLocaleString('pt-BR')}`}`)));
      });
      // v6.41: the new agent fills listings faster (one context size: the model is not reloaded between jobs)
      const oldAg = recent.filter(c => c.version && verNum(c.version) < 6041).map(c => c.host);
      if (oldAg.length) list.appendChild(el('div', { class: 'agent-warn' },
        `⬆ Há uma versão nova do agente (6.41): a IA do computador preenche anúncios bem mais rápido. Para atualizar ${oldAg.join(', ')}, rode o comando de instalação de novo (abaixo, em Mac ou Windows).`));
      if ((st.active_computers || 0) > 1) list.appendChild(el('div', { class: 'agent-warn' },
        `⚠ ${st.active_computers} computadores com o agente ligado. Eles dividem as perguntas e você não sabe qual respondeu — deixe só um (no outro, use "Desinstalar" em "Código do agente e desinstalar").`));
    }
    // install steps: open while no computer is connected, folded once one connects
    // (until you open or close them yourself)
    const none = !recent.some(isOn);
    if (!state.agentSecTouched && state.agentSecNone !== none) {
      state.agentSecNone = none;
      if ($('agent-sec-mac')) $('agent-sec-mac').open = none;
      if ($('agent-sec-win')) $('agent-sec-win').open = false;
    }
    if ($('ai-provider')?.value !== 'local_agent') return;
    // the models of the computers: in the list of "Modelo" and as one-click chips
    const models = [...new Set(recent.flatMap(c => c.models || []))];
    const dl = $('ai-model-list');
    if (dl) { dl.innerHTML = ''; models.forEach(m => dl.appendChild(el('option', { value: modelBase(m) }))); }
    const want = modelBase($('ai-model')?.value);
    // the computers that answer now (or the last one seen)
    const pool = recent.filter(isOn).length ? recent.filter(isOn) : recent.slice(0, 1);
    const chips = $('ai-model-chips');
    if (chips) {
      chips.innerHTML = '';
      chips.classList.toggle('hidden', !models.length);
      if (models.length) {
        chips.appendChild(el('span', { class: 'muted small' }, recent.length > 1 ? 'Nos seus computadores:' : `No ${recent[0].host}:`));
        models.forEach(m => {
          const b = modelBase(m), cur = want ? b === want : pool.some(c => modelBase(c.default_model) === b);
          chips.appendChild(el('button', { type: 'button', class: `agent-chip${cur ? ' on' : ''}`, 'aria-pressed': String(cur), title: cur ? 'Em uso' : 'Usar este modelo',
            onclick: () => { const i = $('ai-model'); i.value = b; i.dispatchEvent(new Event('change', { bubbles: true })); } }, b, cur ? ' ✓' : ''));
        });
      }
    }
    const mh = $('ai-model-hint');
    if (mh) {
      mh.innerHTML = '';
      const pr = st.pull_request;
      const lacking = want ? pool.filter(c => !(c.models || []).some(m => modelBase(m) === want)) : [];
      if (lacking.length) {
        const who = lacking.map(c => c.host);
        mh.append(`⚠ ${who.length > 1 ? `O ${who.slice(0, -1).join(', o ')} e o ${who.at(-1)} não têm` : `O ${who[0]} não tem`} o modelo "${want}" — até ter, usa${who.length > 1 ? 'm' : ''} o padrão. `);
        for (const c of lacking) {
          const busy = c.pull?.status === 'baixando' || (pr && pr.host === c.host);
          if (verNum(c.version) < 6038) mh.append(el('span', {}, `Para baixar pelo painel, atualize o agente do ${c.host} (rode o comando de instalação de novo) — ou nele: ollama pull ${want}. `));
          else if (!busy) mh.append(el('button', { class: 'btn blue sm', type: 'button', onclick: () => agentPull(want, c.host) }, `⬇ Baixar no ${c.host}`));
        }
      } else mh.textContent = AGENT_MODEL_HINT;
    }
    agentPullUI(st, recent);
  }
  // a model download asked in the panel: waiting, progress, result
  function agentPullUI(st, recent) {
    const box = $('ai-model-pull'); if (!box) return;
    clearTimeout(state.agentPullT);
    box.innerHTML = '';
    const now = Date.now(), pr = st.pull_request;
    const running = recent.filter(c => c.pull && (c.pull.status === 'baixando' || now - Number(c.pull.at || 0) < 30 * 60000));
    let poll = false;
    for (const c of running) {
      const p = c.pull;
      if (p.status === 'baixando') {
        poll = true;
        const pct = p.total ? Math.floor(p.completed / p.total * 100) : 0;
        box.append(el('div', { class: 'small' }, `⬇ Baixando ${modelBase(p.model)} no ${c.host}${p.total ? `: ${pct}% de ${(p.total / 1e9).toFixed(1).replace('.', ',')} GB` : '…'}`),
          el('progress', { max: '100', value: String(pct), 'aria-label': `Download de ${modelBase(p.model)}` }),
          el('div', { class: 'muted small' }, 'As perguntas continuam sendo respondidas com o modelo atual enquanto baixa. Pode sair desta tela.'));
      } else if (p.status === 'ok') {
        const using = modelBase($('ai-model')?.value) === modelBase(p.model);
        box.append(el('div', { class: 'small agent-ok' }, `✓ ${modelBase(p.model)} baixado no ${c.host}. `,
          using ? 'Clique em "Salvar configuração de IA" para usar.' : el('button', { class: 'btn ghost sm', type: 'button', onclick: () => { const i = $('ai-model'); i.value = modelBase(p.model); i.dispatchEvent(new Event('change', { bubbles: true })); } }, 'Usar este modelo')));
      } else if (p.status === 'erro') {
        box.append(el('div', { class: 'small aitpl-err' }, `✗ Não deu para baixar ${modelBase(p.model)} no ${c.host}: ${p.error || 'erro desconhecido'}`));
      }
    }
    if (pr && !running.some(c => c.pull?.id === pr.id)) {
      poll = true;
      box.append(el('div', { class: 'small' }, `⏳ Pedido enviado: ${pr.host ? `o ${pr.host}` : 'o computador'} começa a baixar ${modelBase(pr.model)} ${st.online ? 'em até 30 segundos' : 'quando estiver ligado'}. `,
        el('button', { class: 'btn ghost sm', type: 'button', onclick: async () => { try { await api('/api/ai/agent/pull', { method: 'POST', body: { cancel: true } }); loadAgentStatus(); } catch (e) { toast(e.message, 'err'); } } }, 'Cancelar')));
    }
    box.classList.toggle('hidden', !box.childElementCount);
    // keep it fresh while something is on its way (only while this screen is open)
    if (poll) state.agentPullT = setTimeout(() => { if (!$('ai-agent-box')?.closest('.screen')?.classList.contains('hidden')) loadAgentStatus(); }, 10000);
  }
  async function agentPull(model, host) {
    try {
      await api('/api/ai/agent/pull', { method: 'POST', body: { model, host } });
      toast(`Pedido enviado: o ${host} vai baixar ${model}`, 'ok', 5000);
    } catch (e) { toast(e.message, 'err', 7000); }
    loadAgentStatus();
  }
  // the code of the agent and the commands to paste (Mac: Terminal; Windows: PowerShell)
  async function loadAgentSetup(rotate = false) {
    const cmd = $('ai-agent-cmd'); if (!cmd) return;
    try {
      let k = rotate ? null : await api('/api/ai/agent/key');
      if (!k?.key) k = await api('/api/ai/agent/key', { method: 'POST', body: { rotate } });
      state.agentKey = k;
      const put = (id, t) => { if ($(id)) $(id).textContent = t; };
      cmd.textContent = `curl -fsSL "${k.install_url}" | bash -s -- ${k.key}`;
      put('ai-agent-cmd-win', `curl.exe -fsSL "${k.agent_url}" -o "$HOME\\ml-sender-agent.js"; node "$HOME\\ml-sender-agent.js" --instalar ${k.server} ${k.key}`);
      put('ai-agent-key', k.key);
      put('ai-agent-rm-mac', `curl -fsSL "${k.install_url}" | bash -s -- remover`);
      put('ai-agent-rm-win', 'node "$HOME\\ml-agent\\ml-sender-agent.js" --remover');
      put('ai-agent-manual', `MLAS_WORKER=${k.server} MLAS_SECRET=${k.key} node ml-sender-agent.js`);
      if ($('ai-agent-file')) $('ai-agent-file').href = k.agent_url;
    } catch (e) { cmd.textContent = `Não consegui gerar o código: ${e.message}`; }
  }

  // ════════════ INBOX / CONVERSAS ════════════
  state.inboxActivePack = null;

  async function loadInbox() {
    const listEl = $('inbox-list');
    if (!listEl) return;
    listEl.innerHTML = '<div class="muted small" style="padding:16px;text-align:center">Carregando…</div>';
    try {
      const [convos, suggestions] = await Promise.all([
        api('/api/inbox/list'),
        api('/api/inbox/suggestions').catch(() => []),
      ]);
      renderSuggestionsBar(suggestions);
      const cnt = $('inbox-count');
      if (cnt) cnt.textContent = `${convos.length} conversa(s)`;
      listEl.innerHTML = '';
      if (!convos.length) {
        listEl.innerHTML = '<div class="muted small" style="padding:16px;text-align:center">Nenhuma conversa ainda.</div>';
        return;
      }
      convos.forEach(c => {
        const row = el('div', { class: 'inbox-convo' + (c.pack_id === state.inboxActivePack ? ' active' : ''), 'data-pack': c.pack_id });
        const top = el('div', { class: 'inbox-convo-top' });
        top.appendChild(el('span', { class: 'inbox-convo-buyer' }, c.buyer));
        if (c.unread) top.appendChild(el('span', { class: 'inbox-unread-dot' }));
        row.appendChild(top);
        if (c.last_msg_preview) row.appendChild(el('div', { class: 'inbox-convo-preview' }, c.last_msg_preview));
        row.appendChild(el('div', { class: 'inbox-convo-preview' }, `Pedido ${c.order_id}`));
        row.addEventListener('click', () => openThread(c));
        listEl.appendChild(row);
      });
    } catch (e) {
      listEl.innerHTML = `<div class="muted small" style="padding:16px;color: var(--danger-text)">Erro: ${esc(e.message)}</div>`;
    }
  }

  function renderSuggestionsBar(suggestions) {
    const bar = $('inbox-suggestions-bar');
    if (!bar) return;
    bar.innerHTML = '';
    if (!suggestions || !suggestions.length) return;
    const header = el('div', { class: 'muted small', style: 'margin:8px 0;font-weight:600' },
      `🤖 ${suggestions.length} pergunta(s) com sugestão da IA aguardando`);
    bar.appendChild(header);
    suggestions.forEach(s => {
      const card = el('div', { class: 'sugg-card' });
      card.appendChild(el('div', { class: 'muted small' }, `Pergunta: "${s.question}"`));
      if (s.suggested_reply) {
        card.appendChild(el('div', { style: 'margin:6px 0;font-size:14px' }, `Sugestão: ${s.suggested_reply}`));
      } else {
        card.appendChild(el('div', { class: 'muted small', style: 'margin:6px 0' }, `IA não respondeu: ${s.reason || 'requer sua atenção'}`));
      }
      const acts = el('div', { style: 'display:flex;gap:8px;margin-top:6px' });
      acts.appendChild(el('button', { class: 'btn dark sm', onclick: () => {
        openThread({ pack_id: s.pack_id, buyer_id: s.buyer_id, buyer: 'Comprador', order_id: '' }, s.suggested_reply);
      }}, 'Abrir conversa'));
      acts.appendChild(el('button', { class: 'btn ghost sm', onclick: async () => {
        try { await api('/api/inbox/suggestions/dismiss', { method: 'POST', body: { pack_id: s.pack_id } }); loadInbox(); }
        catch (e) { toast(e.message, 'err'); }
      }}, 'Descartar'));
      card.appendChild(acts);
      bar.appendChild(card);
    });
  }

  async function openThread(convo, prefillReply) {
    state.inboxActivePack = convo.pack_id;
    $$('#inbox-list .inbox-convo').forEach(r =>
      r.classList.toggle('active', r.dataset.pack === convo.pack_id));
    const threadEl = $('inbox-thread');
    if (!threadEl) return;
    threadEl.innerHTML = '<div class="inbox-empty muted">Carregando conversa…</div>';
    try {
      const data = await api(`/api/inbox/thread?pack_id=${encodeURIComponent(convo.pack_id)}`);
      threadEl.innerHTML = '';
      const msgsEl = el('div', { class: 'inbox-messages' });
      if (!data.messages || !data.messages.length) {
        msgsEl.appendChild(el('div', { class: 'muted small', style: 'margin:auto' }, 'Sem mensagens nesta conversa.'));
      } else {
        data.messages.forEach(m => {
          const bubble = el('div', { class: 'inbox-msg ' + (m.from === 'seller' ? 'seller' : 'buyer') });
          bubble.appendChild(el('div', {}, m.text || '(sem texto)'));
          if (m.date) {
            const d = new Date(m.date);
            bubble.appendChild(el('div', { class: 'inbox-msg-time' },
              isNaN(d) ? '' : d.toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })));
          }
          msgsEl.appendChild(bubble);
        });
      }
      threadEl.appendChild(msgsEl);

      // AI suggestion box
      const suggestion = data.suggestion || (prefillReply ? { suggested_reply: prefillReply } : null);

      const composer = el('div', { class: 'inbox-composer' });
      if (suggestion && suggestion.suggested_reply) {
        const sbox = el('div', { class: 'inbox-suggestion-box' });
        sbox.appendChild(el('div', { class: 'sg-label' }, '🤖 Sugestão da IA'));
        sbox.appendChild(el('div', { style: 'margin:4px 0;font-size:13px' }, suggestion.suggested_reply));
        composer.appendChild(sbox);
      }
      const ta = el('textarea', { placeholder: 'Escreva sua resposta…' });
      // Respostas rápidas: um clique preenche o campo (sem IA, sem custo)
      const qrs = data.quick_replies || state.quickReplies || [];
      if (qrs.length) {
        const qrRow = el('div', { class: 'qr-row' });
        qrs.forEach(q => {
          qrRow.appendChild(el('button', {
            class: 'btn ghost sm', title: q.text,
            onclick: () => { ta.value = q.text; ta.focus(); }
          }, q.label));
        });
        composer.appendChild(qrRow);
      }
      if (prefillReply) ta.value = prefillReply;
      else if (suggestion && suggestion.suggested_reply) ta.value = suggestion.suggested_reply;
      composer.appendChild(ta);
      const acts = el('div', { class: 'inbox-composer-actions' });
      const sendBtn = el('button', { class: 'btn green' }, 'Enviar resposta');
      sendBtn.addEventListener('click', async () => {
        const text = ta.value.trim();
        if (!text) { toast('Escreva uma mensagem', 'warn'); return; }
        sendBtn.disabled = true;
        try {
          const lastBuyer = [...(data.messages || [])].reverse().find(m => m.from !== 'seller')?.text || '';
          await api('/api/inbox/send', { method: 'POST', body: {
            pack_id: convo.pack_id, buyer_id: convo.buyer_id, text, question_text: String(lastBuyer).slice(0, 1000)
          }});
          toast('Mensagem enviada', 'ok');
          openThread(convo);
          loadInbox();
        } catch (e) { toast(e.message, 'err'); sendBtn.disabled = false; }
      });
      // "Enviar template" — enfileira o template com o mesmo fluxo de pausas
      const tplBtn = el('button', { class: 'btn dark' }, '📋 Enviar template');
      tplBtn.addEventListener('click', () => openTemplatePicker(convo));
      acts.appendChild(tplBtn);
      const rcBtn = el('button', { class: 'btn dark', title: 'Recibo de venda (PDF) no chat' }, '📄 Recibo');
      rcBtn.addEventListener('click', () => openReceiptModal({ order_id: convo.order_id, pack_id: convo.pack_id, buyer: convo.buyer }));
      acts.appendChild(rcBtn);
      acts.appendChild(sendBtn);
      composer.appendChild(acts);
      threadEl.appendChild(composer);
      msgsEl.scrollTop = msgsEl.scrollHeight;
    } catch (e) {
      threadEl.innerHTML = `<div class="inbox-empty muted" style="color: var(--danger-text)">Erro: ${esc(e.message)}</div>`;
    }
  }

  // ─── Enviar template numa conversa (entra na fila, com pausas) ───
  async function openTemplatePicker(convo) {
    let lib = {};
    try { lib = await api('/api/templates'); } catch (e) { toast(e.message, 'err'); return; }
    const names = Object.keys(lib || {});
    if (!names.length) {
      toast('Nenhum template salvo. Crie um em Mensagens → Novo template.', 'warn');
      return;
    }
    const body = el('div');
    body.appendChild(el('p', { class: 'muted small' },
      'O template entra na fila e é enviado com as mesmas pausas do envio automático (não dispara tudo de uma vez).'));
    const sel = el('select', { style: 'width:100%;margin:10px 0' });
    names.forEach(n => sel.appendChild(el('option', { value: n }, `${n} (${(lib[n] || []).length} msg)`)));
    body.appendChild(sel);
    const preview = el('div', { class: 'msg-vars', style: 'font-size:13px;white-space:pre-wrap;max-height:200px;overflow:auto' });
    const renderPreview = () => {
      const msgs = lib[sel.value] || [];
      preview.textContent = msgs.map((m, i) => `${i + 1}. ${m}`).join('\n\n') || '(vazio)';
    };
    sel.onchange = renderPreview; renderPreview();
    body.appendChild(preview);

    if (!await confirmNode(`Enviar template para ${convo.buyer || 'comprador'}`, body, 'Enfileirar e enviar')) return;
    try {
      const r = await api('/api/inbox/send_template', { method: 'POST', body: {
        pack_id: convo.pack_id, buyer_id: convo.buyer_id, buyer: convo.buyer,
        order_id: convo.order_id, item_id: convo.item_id, template: sel.value,
      }});
      toast(`Template na fila — ${r.queued} mensagem(ns) sairão com pausas`, 'ok');
      setTimeout(() => openThread(convo), 4000);
    } catch (e) { toast(e.message, 'err'); }
  }

  // Variante de confirm() que aceita um nó DOM como corpo (reusa o mesmo modal)
  function confirmNode(title, node, okLabel) {
    return new Promise(resolve => {
      const t = $('modal-title'), b = $('modal-body'), a = $('modal-actions'), m = $('modal');
      if (!t || !b || !a || !m) { resolve(window.confirm(title)); return; }
      t.textContent = title;
      b.innerHTML = '';
      b.appendChild(node);
      a.innerHTML = '';
      const close = v => { m.classList.add('hidden'); b.innerHTML = ''; resolve(v); };
      a.append(
        el('button', { class: 'btn ghost', onclick: () => close(false) }, 'Cancelar'),
        el('button', { class: 'btn blue', onclick: () => close(true) }, okLabel || 'Confirmar')
      );
      m.classList.remove('hidden');
    });
  }

  // ════════════ OTIMIZAR MODELOS COM IA (v6.37) ════════════
  // You paste the message you already use; the AI finds what is the buyer's
  // name, yours, the product, the order… puts the variables in, says what the
  // message is for and improves it — the way you ask. Nothing changes until you
  // click "Usar".
  const MSG_VARS = [['nome', 'apelido do comprador no Mercado Livre'], ['primeiro_nome', 'primeiro nome do comprador'],
    ['key', 'chave ou licença do produto (só produto digital)'], ['pedido', 'número do pedido'], ['produto', 'título do anúncio']];
  const BC_VARS = [['nome', 'apelido do comprador'], ['pedido', 'número do pedido']];
  const TPL_HINTS = ['Mais curta', 'Mais formal', 'Mais simpática', 'Sem emojis', 'Com emojis', 'Mantenha o meu jeito de escrever'];
  // text with {variables} highlighted (known ones blue, unknown ones red) — built
  // with DOM nodes, never as HTML
  function tplRich(text, vars) {
    const ok = new Set(vars.map(([n]) => n.toLowerCase()));
    const box = el('div', { class: 'aitpl-text' });
    String(text || '').split(/(\{[^{}\s]{1,40}\})/).forEach(part => {
      const m = part.match(/^\{(.+)\}$/);
      box.appendChild(m ? el('span', { class: `aitpl-var ${ok.has(m[1].toLowerCase()) ? '' : 'bad'}`, title: ok.has(m[1].toLowerCase()) ? (vars.find(v => v[0].toLowerCase() === m[1].toLowerCase())?.[1] || '') : 'variável que não existe' }, part)
        : document.createTextNode(part));
    });
    return box;
  }
  // kind: msgs | broadcast | receipt | receipt_msg; get() → [texts]; set([texts]) puts them back
  function aiTplBox({ kind, get, set, vars, labels = [], compact = false }) {
    const wrap = el('div', { class: `aitpl${compact ? ' compact' : ''}` });
    const toggle = el('button', { class: 'btn ghost sm aitpl-toggle', type: 'button', 'aria-expanded': 'false' }, '✨ Otimizar com IA');
    const panel = el('div', { class: 'aitpl-panel hidden' });
    toggle.onclick = () => { const open = panel.classList.toggle('hidden') === false; toggle.setAttribute('aria-expanded', String(open)); if (open) instr.focus(); };
    const intro = el('div', { class: 'muted small' }, 'Cole no campo a mensagem que você já usa (ou deixe o texto atual). A IA acha o que é nome do comprador, do vendedor, produto, pedido… troca pelas variáveis, diz para que serve a mensagem e melhora o texto. Nada muda até você clicar em "Usar".');
    const instr = el('input', { type: 'text', class: 'aitpl-instr', maxlength: '600', placeholder: 'Como você quer que fique? (opcional) — ex.: mais curta, cite que o envio é em até 24 h' });
    const chips = el('div', { class: 'aitpl-chips' });
    TPL_HINTS.forEach(h => chips.appendChild(el('button', { class: 'aitpl-chip', type: 'button', onclick: () => { instr.value = instr.value.trim() ? `${instr.value.trim().replace(/[.;,]$/, '')}; ${h.toLowerCase()}` : h; instr.focus(); } }, h)));
    const go = el('button', { class: 'btn blue sm', type: 'button' }, '✨ Otimizar');
    const status = el('span', { class: 'muted small aitpl-status' });
    const out = el('div', { class: 'aitpl-out' });
    panel.append(intro, instr, chips, el('div', { class: 'aitpl-go' }, go, status), out);
    wrap.append(toggle, panel);
    let busy = false;
    const run = async () => {
      if (busy) return;
      const texts = get();
      if (!texts.some(t => String(t || '').trim())) { toast('Cole ou escreva o texto primeiro', 'warn'); return; }
      busy = true; go.disabled = true; out.innerHTML = '';
      const body = { kind, texts, vars, instructions: instr.value.trim() };
      const t0 = Date.now();
      try {
        status.textContent = 'A IA está lendo o seu texto…';
        let r = await api('/api/ai/template', { method: 'POST', body });
        for (let i = 0; r.pending && i < 140; i++) {
          status.textContent = `A IA do seu computador está trabalhando… ${Math.round((Date.now() - t0) / 1000)}s${r.online === false ? ' (o agente não está conectado — espera até 10 min)' : ''}`;
          await new Promise(res => setTimeout(res, i < 10 ? 3000 : 5000));
          const x = await api('/api/ai/template', { method: 'POST', body: { ...body, job: r.job_id } });
          r = x.pending ? { ...r, ...x, pending: true } : x;
        }
        if (r.pending) throw new Error('A IA do seu computador não respondeu. Confira o agente em Configurações → IA.');
        if (r.error) throw new Error(r.error);
        status.textContent = '';
        render(r, texts);
      } catch (e) { status.textContent = ''; out.appendChild(el('div', { class: 'aitpl-err' }, e.message)); }
      finally { busy = false; go.disabled = false; }
    };
    go.onclick = run;
    instr.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); run(); } });
    function render(r, before) {
      out.innerHTML = '';
      if (r.intent) out.appendChild(el('div', { class: 'aitpl-intent' }, el('strong', {}, 'Para que serve: '), r.intent));
      r.texts.forEach((t, i) => {
        if (!before[i]?.trim()) return;
        const card = el('div', { class: 'aitpl-card' });
        if (r.texts.length > 1) card.appendChild(el('div', { class: 'aitpl-lbl' }, labels[i] || `Texto ${i + 1}`));
        card.appendChild(tplRich(t, vars));
        const max = kind === 'receipt' ? 6000 : 350;
        card.appendChild(el('div', { class: `muted small ${t.length > max ? 'aitpl-over' : ''}` }, `${t.length}/${max} caracteres${t === before[i].trim() ? ' · igual ao seu' : ''}`));
        out.appendChild(card);
      });
      if (r.swaps?.length) {
        const ul = el('ul', { class: 'aitpl-swaps' });
        r.swaps.forEach(x => ul.appendChild(el('li', {}, el('span', {}, `"${x.from}"`), ' → ', el('code', {}, x.to), x.what ? el('span', { class: 'muted' }, ` (${x.what})`) : '')));
        out.append(el('div', { class: 'small aitpl-sub' }, 'O que virou variável:'), ul);
      }
      if (r.notes) out.appendChild(el('div', { class: 'muted small' }, r.notes));
      (r.warnings || []).forEach(w => out.appendChild(el('div', { class: 'aitpl-warn small' }, `⚠ ${w}`)));
      const use = el('button', { class: 'btn green sm', type: 'button', onclick: () => { set(r.texts.map((t, i) => before[i]?.trim() ? t : before[i])); out.innerHTML = ''; out.appendChild(el('div', { class: 'small aitpl-ok' }, '✓ Texto trocado. Confira e salve.')); } }, 'Usar este texto');
      const again = el('button', { class: 'btn ghost sm', type: 'button', onclick: run }, 'Tentar de novo');
      const drop = el('button', { class: 'btn ghost sm', type: 'button', onclick: () => { out.innerHTML = ''; } }, 'Descartar');
      out.appendChild(el('div', { class: 'aitpl-actions' }, use, again, drop));
    }
    return wrap;
  }
  // the 4 post-sale messages of a modal (product editor and template library)
  function aiTplForModal(attr) {
    const tas = () => [0, 1, 2, 3].map(i => document.querySelector(`#modal textarea[${attr}="${i}"]`));
    const box = aiTplBox({ kind: 'msgs', vars: MSG_VARS, labels: ['Mensagem 1', 'Mensagem 2', 'Mensagem 3', 'Mensagem 4'],
      get: () => tas().map(t => t?.value || ''),
      set: arr => tas().forEach((t, i) => { if (t && arr[i] !== undefined) { t.value = arr[i]; t.dispatchEvent(new Event('input', { bubbles: true })); } }) });
    const ed = document.querySelector('#modal .msg-editor');
    const help = ed?.querySelector('.msg-vars');
    if (ed) ed.insertBefore(box, help || null);
  }

  // ════════════ AI CONFIG ════════════
  state.aiFaq = [];

  const AI_PRESETS = {
    workers_ai: [
      { label: 'Llama 3.1 8B (rápido, equilibrado)', model: '@cf/meta/llama-3.1-8b-instruct' },
      { label: 'Llama 3.3 70B (mais capaz, mais lento)', model: '@cf/meta/llama-3.3-70b-instruct-fp8-fast' },
      { label: 'Mistral 7B', model: '@cf/mistral/mistral-7b-instruct-v0.2' },
    ],
    openai_compat: [
      { label: 'Ollama local (via túnel)', base: 'https://SEU-TUNEL/v1', model: 'llama3.1:8b' },
      { label: 'LM Studio local (via túnel)', base: 'https://SEU-TUNEL/v1', model: 'local-model' },
      { label: 'DeepSeek', base: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
      { label: 'Qwen (Alibaba)', base: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1', model: 'qwen-plus' },
      { label: 'Kimi (Moonshot)', base: 'https://api.moonshot.cn/v1', model: 'moonshot-v1-8k' },
      { label: 'GLM (Zhipu)', base: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4-flash' },
      { label: 'Groq', base: 'https://api.groq.com/openai/v1', model: 'llama-3.3-70b-versatile' },
    ],
    openai: [
      { label: 'gpt-4o-mini (barato)', model: 'gpt-4o-mini' },
      { label: 'gpt-4o', model: 'gpt-4o' },
    ],
    anthropic: [
      { label: 'Claude Haiku 5.5 (barato e rápido)', model: 'claude-haiku-5-5' },
      { label: 'Claude Sonnet 5.5', model: 'claude-sonnet-5-5' },
    ],
    // the model of the Ollama in your computer; empty = the one it already uses
    local_agent: [
      { label: 'O modelo que o computador já usa (recomendado)', model: '' },
      { label: 'Qwen 4 — 37 GB, para 48 GB de memória ou mais', model: 'qwen4' },
      { label: 'Qwen3 30B — 19 GB, para 32 GB de memória', model: 'qwen3:30b-a3b-instruct-2507-q4_K_M' },
      { label: 'Gemma 3 12B — 8 GB, para 16 GB de memória', model: 'gemma3:12b' },
      { label: 'Llama 3.2 3B — 2 GB, para 8 GB (respostas mais simples)', model: 'llama3.2:3b' },
    ],
  };
  const AI_HINTS = {
    workers_ai: 'Roda dentro da própria Cloudflare, com cota diária gratuita. Exige o binding "AI" no Worker (Settings → Bindings → Workers AI). Não precisa de chave nem de PC ligado.',
    openai_compat: 'Qualquer serviço que fale o protocolo da OpenAI. Para IA local, o PC precisa ficar ligado e acessível pela internet (Cloudflare Tunnel). Modelos pequenos erram mais o formato — nesse caso a resposta vira sugestão em vez de envio automático.',
    openai: 'Serviço pago por uso. Custa frações de centavo por resposta no seu volume.',
    anthropic: 'Serviço pago por uso, com endpoint próprio. A assinatura do Claude Pro não serve aqui — é preciso chave da API.',
    local_agent: 'A IA roda no seu computador (Ollama). Não tem custo por resposta; o computador precisa estar ligado. Para instalar, abra "Instalar no Mac" ou "Instalar no Windows" abaixo.',
  };
  const AGENT_MODEL_HINT = 'Clique num modelo acima ou digite o nome de qualquer modelo do Ollama (ex.: qwen4, gemma3:12b). Vazio = o que o computador já usa. Depois clique em "Salvar configuração de IA" — vale a partir da próxima pergunta.';
  const AI_MODEL_PH = { workers_ai: '@cf/meta/llama-3.1-8b-instruct', openai_compat: 'nome do modelo no provedor', openai: 'gpt-4o-mini', anthropic: 'claude-haiku-5-5',
    local_agent: 'vazio = o modelo que o computador já usa' };

  function applyAIProviderUI() {
    const prov = $('ai-provider')?.value || 'openai';
    const show = (id, on) => { const e = $(id); if (e) e.classList.toggle('hidden', !on); };
    show('ai-baseurl-row', prov === 'openai_compat');
    show('ai-key-row', prov !== 'workers_ai' && prov !== 'local_agent');
    show('ai-agent-box', prov === 'local_agent');
    if (prov === 'local_agent') { loadAgentStatus(); loadAgentSetup(); }
    const presets = AI_PRESETS[prov] || [];
    show('ai-preset-row', presets.length > 0);
    const hint = $('ai-provider-hint');
    if (hint) hint.textContent = AI_HINTS[prov] || '';
    const sel = $('ai-preset');
    if (sel) {
      sel.innerHTML = '<option value="">— escolher preset —</option>';
      presets.forEach((pr, i) => sel.appendChild(el('option', { value: String(i) }, pr.label)));
    }
    if ($('ai-model')) $('ai-model').placeholder = AI_MODEL_PH[prov] || '';
    const mh = $('ai-model-hint');
    if (mh) {
      mh.classList.toggle('hidden', prov !== 'local_agent');
      mh.textContent = AGENT_MODEL_HINT;
    }
    if (prov !== 'local_agent') {
      const dl = $('ai-model-list'); if (dl) dl.innerHTML = '';
      show('ai-model-chips', false); show('ai-model-pull', false); clearTimeout(state.agentPullT);
    }
  }

  async function loadAIConfig() {
    try {
      const cfg = await api('/api/ai/config');
      if ($('ai-enabled')) $('ai-enabled').checked = !!cfg.enabled;
      if ($('ai-autoreply')) $('ai-autoreply').checked = !!cfg.auto_reply;
      if ($('ai-q-enabled')) $('ai-q-enabled').checked = !!cfg.q_enabled;
      if ($('ai-q-auto')) $('ai-q-auto').checked = !!cfg.q_auto;
      if ($('ai-rules')) $('ai-rules').value = cfg.rules || '';
      if ($('ai-provider')) $('ai-provider').value = cfg.provider || 'openai';
      if ($('ai-baseurl')) $('ai-baseurl').value = cfg.base_url || '';
      if ($('ai-model')) $('ai-model').value = cfg.model || '';
      applyAIProviderUI();
      const status = $('ai-key-status');
      if (status) status.textContent = cfg.has_key
        ? '✓ Chave configurada (deixe em branco para manter)'
        : '⚠ Nenhuma chave configurada';
      const provHint = $('ai-provider-hint');
      if (provHint && (cfg.provider || 'openai') === 'workers_ai' && !cfg.workers_ai_available) {
        provHint.textContent = '⚠ O binding "AI" ainda NÃO está ativo neste Worker. Adicione em Cloudflare → seu Worker → Settings → Bindings → Workers AI.';
      }
      state.aiFaq = cfg.faq || [];
      state.aiFaqAt = Number(cfg.server_time) || 0; // entries saved from Telegram after this stay on save (v6.40)
      renderAIFaq();
      // v6.40: plan B and test questions
      if ($('ai-fb-provider')) {
        $('ai-fb-provider').value = cfg.fb_provider || '';
        $('ai-fb-model').value = cfg.fb_model || '';
        $('ai-fb-url').value = cfg.fb_base_url || '';
        $('ai-fb-cap').value = String(cfg.fb_cap || 100);
        $('ai-fb-key').placeholder = cfg.fb_has_key ? 'chave salva — deixe em branco para manter' : 'cole a chave de API';
        state.aiFb = { has_key: !!cfg.fb_has_key, used: Number(cfg.fb_used) || 0, cap: Number(cfg.fb_cap) || 100, wai: !!cfg.workers_ai_available };
        applyAIFbUI();
      }
      if ($('ai-tq-list')) $('ai-tq-list').value = (cfg.test_questions || []).join('\n');
    } catch (e) { /* silent */ }
  }
  function applyAIFbUI() {
    const prov = $('ai-fb-provider')?.value || '';
    $('ai-fb-url-row')?.classList.toggle('hidden', prov !== 'openai_compat');
    $('ai-fb-key-row')?.classList.toggle('hidden', !prov || prov === 'workers_ai');
    $('ai-fb-model-row')?.classList.toggle('hidden', !prov);
    const st = $('ai-fb-status'), f = state.aiFb || {};
    if (!st) return;
    if (!prov) st.textContent = 'Sem plano B: com o computador desligado, as perguntas vão para você no Telegram.';
    else if (prov === 'workers_ai' && !f.wai) st.textContent = '⚠ A IA do Cloudflare ainda não está ligada neste servidor (Cloudflare → seu Worker → Settings → Bindings → Workers AI).';
    else st.textContent = `Usado neste mês: ${f.used || 0} de ${$('ai-fb-cap').value || f.cap || 100} respostas. Só entra quando o computador da IA está desligado.`;
  }

  function renderAIFaq() {
    const cont = $('ai-faq-list');
    if (!cont) return;
    cont.innerHTML = '';
    if (!state.aiFaq.length) {
      cont.innerHTML = '<div class="muted small">Nenhuma pergunta cadastrada. Adicione perguntas frequentes e suas respostas.</div>';
      return;
    }
    state.aiFaq.forEach((f, idx) => {
      const item = el('div', { class: 'ai-faq-item' });
      const fields = el('div', { class: 'faq-fields' });
      const qIn = el('input', { placeholder: 'Pergunta (ex: consegue enviar agora?)' });
      qIn.value = f.q || '';
      qIn.oninput = () => state.aiFaq[idx].q = qIn.value;
      const aIn = el('input', { placeholder: 'Resposta oficial' });
      aIn.value = f.a || '';
      aIn.oninput = () => state.aiFaq[idx].a = aIn.value;
      fields.append(qIn, aIn);
      const del = el('button', { class: 'btn ghost sm', onclick: () => {
        state.aiFaq.splice(idx, 1); renderAIFaq();
      }}, '✕');
      item.append(fields, del);
      cont.appendChild(item);
    });
  }

  async function saveAIConfig() {
    const body = {
      enabled: $('ai-enabled')?.checked || false,
      auto_reply: $('ai-autoreply')?.checked || false,
      q_enabled: $('ai-q-enabled')?.checked || false,
      q_auto: $('ai-q-auto')?.checked || false,
      rules: $('ai-rules')?.value || '',
      faq: state.aiFaq.filter(f => (f.q || '').trim() && (f.a || '').trim()),
      provider: $('ai-provider')?.value || 'openai',
      base_url: $('ai-baseurl')?.value || '',
      model: $('ai-model')?.value || '',
      faq_loaded_at: state.aiFaqAt || 0,
    };
    const key = $('ai-key')?.value.trim();
    if (key) body.api_key = key;
    if ($('ai-fb-provider')) {
      body.fb_provider = $('ai-fb-provider').value;
      body.fb_model = $('ai-fb-model').value.trim();
      body.fb_base_url = $('ai-fb-url').value.trim();
      body.fb_cap = Number($('ai-fb-cap').value) || 100;
      const fk = $('ai-fb-key').value.trim(); if (fk) body.fb_key = fk;
      body.test_questions = $('ai-tq-list').value.split('\n').map(x => x.trim()).filter(Boolean).slice(0, 20);
    }
    try {
      await api('/api/ai/config', { method: 'POST', body });
      toast('Configuração de IA salva', 'ok');
      if ($('ai-key')) $('ai-key').value = '';
      if ($('ai-fb-key')) $('ai-fb-key').value = '';
      loadAIConfig();
    } catch (e) { toast(e.message, 'err'); }
  }

  // one question to the AI being configured (or to the plan B): the cloud answers
  // right away; the local agent answers later, through its queue (v6.40: shared
  // by "Testar IA", "Testar plano B" and the test questions)
  async function askAITest(question, { fallback = false, onWait } = {}) {
    const body = fallback ? {
      question, fallback: true, fb_provider: $('ai-fb-provider')?.value || undefined, fb_model: $('ai-fb-model')?.value ?? undefined,
      fb_base_url: $('ai-fb-url')?.value ?? undefined, fb_key: $('ai-fb-key')?.value || undefined,
    } : {
      question, provider: $('ai-provider')?.value || undefined, base_url: $('ai-baseurl')?.value || undefined,
      model: $('ai-model')?.value || undefined, api_key: $('ai-key')?.value || undefined,
    };
    let r = await api('/api/ai/test', { method: 'POST', body });
    if (r.pending) {
      const t0 = Date.now(), job = r.job_id, offline = r.online === false;
      r = null;
      for (let i = 0; i < 100 && !r; i++) {
        onWait?.(Math.round((Date.now() - t0) / 1000), offline);
        await new Promise(res => setTimeout(res, i < 10 ? 2000 : 5000));
        const x = await api(`/api/ai/test?job=${encodeURIComponent(job)}`);
        if (x.error) throw new Error(x.error);
        if (!x.pending) r = { ...x, latency_ms: Date.now() - t0 };
      }
      if (!r) throw new Error('O computador não respondeu. Confira se o agente está ligado (quadro abaixo).');
      if (r.error && !r.reply) throw new Error(r.error);
    }
    return r;
  }
  const AI_MODE_LABEL = { auto: '✅ Responderia sozinha', suggest: '📝 Sugeriria para você revisar', skip: '⚠ Passaria para você' };
  function aiResultBox(r) {
    return `<div class="msg-vars" style="font-size:13px">
            <div><strong>${esc(AI_MODE_LABEL[r.mode] || r.mode || '')}</strong></div>
            <div style="margin-top:6px"><span class="muted">Resposta gerada:</span> ${esc(r.reply || '(nenhuma)')}</div>
            ${r.reason ? `<div class="muted small" style="margin-top:4px">Motivo: ${esc(r.reason)}</div>` : ''}
            <div class="muted small" style="margin-top:4px">${esc(r.provider || '')} ${r.model ? '· ' + esc(r.model) : ''} ${r.latency_ms ? '· ' + Number(r.latency_ms) + 'ms' : ''}</div>
          </div>`;
  }
  async function testAIFallback() {
    const out = $('ai-fb-test-result');
    if (!$('ai-fb-provider').value) { toast('Escolha quem responde no lugar do computador', 'warn'); return; }
    out.innerHTML = '<span class="muted small">Testando o plano B…</span>';
    try { out.innerHTML = aiResultBox(await askAITest('Olá, consegue me enviar o produto agora?', { fallback: true })); }
    catch (e) { out.innerHTML = `<span class="small" style="color: var(--danger-text)">Erro: ${esc(e.message)}</span>`; }
  }
  // the fixed set of test questions: run all, show next to the previous run
  async function runAITestQuestions() {
    const list = $('ai-tq-list').value.split('\n').map(x => x.trim()).filter(Boolean).slice(0, 20);
    if (!list.length) { toast('Escreva pelo menos uma pergunta (uma por linha)', 'warn'); return; }
    let prev = {};
    try { prev = JSON.parse(localStorage.getItem('mlas_ai_testrun') || '{}'); } catch { prev = {}; }
    const btn = $('btn-ai-tq-run'), prog = $('ai-tq-progress'), out = $('ai-tq-result');
    btn.disabled = true; out.innerHTML = '';
    const run = { at: Date.now(), model: `${$('ai-provider')?.value || ''} ${$('ai-model')?.value || ''}`.trim(), answers: {} };
    const table = el('table', { class: 'table ai-tq-table' }, el('thead', {}, el('tr', {},
      el('th', {}, 'Pergunta'), el('th', {}, 'Agora'), el('th', {}, prev.at ? `Rodada anterior (${new Date(prev.at).toLocaleDateString('pt-BR')}${prev.model ? ` · ${prev.model}` : ''})` : 'Rodada anterior'))));
    const tb = el('tbody'); table.appendChild(tb); out.appendChild(table);
    try {
      for (let i = 0; i < list.length; i++) {
        const q = list[i];
        prog.textContent = `Pergunta ${i + 1} de ${list.length}…`;
        let r;
        try { r = await askAITest(q, { onWait: s => { prog.textContent = `Pergunta ${i + 1} de ${list.length} — esperando o computador… ${s}s`; } }); }
        catch (e) { r = { mode: 'erro', reply: '', reason: e.message }; }
        run.answers[q] = { mode: r.mode, reply: r.reply || '', reason: r.reason || '' };
        const cell = a => a ? el('td', {}, el('div', { class: `tq-mode ${a.mode}` }, AI_MODE_LABEL[a.mode] || a.mode), el('div', {}, a.reply || el('span', { class: 'muted' }, a.reason || '(sem resposta)'))) : el('td', { class: 'muted' }, '—');
        const p = prev.answers?.[q];
        const changed = p && (p.mode !== r.mode || p.reply !== (r.reply || ''));
        tb.appendChild(el('tr', { class: changed ? 'tq-changed' : '' }, el('td', {}, q), cell(run.answers[q]), cell(p)));
      }
      prog.textContent = `Pronto: ${list.length} pergunta(s). Linhas destacadas mudaram desde a rodada anterior.`;
      try { localStorage.setItem('mlas_ai_testrun', JSON.stringify(run)); } catch { /* modo privado */ }
    } finally { btn.disabled = false; }
  }

  async function testAI() {
    const resultEl = $('ai-test-result');
    if (resultEl) resultEl.innerHTML = '<span class="muted small">Testando…</span>';
    try {
      let r = await api('/api/ai/test', { method: 'POST', body: {
        question: 'Olá, consegue me enviar o produto agora?',
        provider: $('ai-provider')?.value || undefined,
        base_url: $('ai-baseurl')?.value || undefined,
        model: $('ai-model')?.value || undefined,
        api_key: $('ai-key')?.value || undefined,
      }});
      // local AI: the question goes to the computer; the answer comes back here
      if (r.pending) {
        const t0 = Date.now(), offline = r.online === false;
        const wait = () => { if (resultEl) resultEl.innerHTML = `<span class="muted small">Pergunta enviada para o seu computador… ${Math.round((Date.now() - t0) / 1000)}s${offline ? ' — o agente não está conectado: a pergunta espera até 10 minutos.' : ''}</span>`; };
        wait();
        const job = r.job_id;
        r = null;
        for (let i = 0; i < 100 && !r; i++) {
          await new Promise(res => setTimeout(res, i < 10 ? 2000 : 5000));
          const x = await api(`/api/ai/test?job=${encodeURIComponent(job)}`);
          if (x.error) throw new Error(x.error);
          if (!x.pending) r = { ...x, latency_ms: Date.now() - t0 };
          else wait();
        }
        if (!r) throw new Error('O computador não respondeu. Confira se o agente está ligado (quadro abaixo).');
        if (r.error && !r.reply) throw new Error(r.error);
        loadAgentStatus();
      }
      if (resultEl) {
        const modeLabel = { auto: '✅ Responderia automaticamente', suggest: '📝 Geraria sugestão para revisão', skip: '⚠ Passaria para você' }[r.mode] || r.mode;
        resultEl.innerHTML = `
          <div class="msg-vars" style="font-size:13px">
            <div><strong>${esc(modeLabel)}</strong></div>
            <div style="margin-top:6px"><span class="muted">Resposta gerada:</span> ${esc(r.reply || '(nenhuma)')}</div>
            ${r.reason ? `<div class="muted small" style="margin-top:4px">Motivo: ${esc(r.reason)}</div>` : ''}
            <div class="muted small" style="margin-top:4px">${esc(r.provider || '')} ${r.model ? '· ' + esc(r.model) : ''} ${r.latency_ms ? '· ' + Number(r.latency_ms) + 'ms' : ''}</div>
          </div>`;
      }
    } catch (e) {
      if (resultEl) resultEl.innerHTML = `<span class="small" style="color: var(--danger-text)">Erro: ${esc(e.message)}</span>`;
    }
  }

  // ════════════ CRIAR ANÚNCIO ════════════
  // Fluxo simples: ponto de partida (copiar um anúncio seu ou do zero) →
  // categoria → dados, fotos, ficha técnica, descrição → validar → publicar.
  // O rascunho fica salvo neste navegador enquanto você preenche.
  state.cr = { mode: 'copy', cat: null, draft: null, pictures: [], templateTerms: [], seller: null, fees: [], uploading: 0,
    vars: [], batchSel: new Map(), batchRes: {}, feeCache: new Map(), feeSeq: 0, netBy: {}, pendingSender: null,
    busy: '', gen: 0, keyCfg: null, productQ: '', titleRaw: false };
  const CR_DRAFT_KEY = 'mlas_create_draft';
  const CR_MAX_BATCH = 10, CR_MAX_VARS = 5, CR_GAP_MS = 1500;
  // os dois formatos de anúncio: cada um com o seu preço
  const CR_FMT = [
    { lt: 'gold_special', name: 'Clássico', check: 'cr-fmt-classic', price: 'cr-price', fee: 'cr-fee-classic', row: 'cr-fmt-row-classic' },
    { lt: 'gold_pro', name: 'Premium', check: 'cr-fmt-premium', price: 'cr-price-premium', fee: 'cr-fee-premium', row: 'cr-fmt-row-premium' },
  ];
  const crNum = v => Number(String(v ?? '').replace(',', '.')) || 0;
  const crBrl = n => `R$ ${Number(n || 0).toFixed(2).replace('.', ',')}`;
  const crFold = t => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
  const crSafeUrl = u => (/^https:\/\//i.test(String(u || '')) ? String(u) : '');
  const COND_LABEL = { new: 'Novo', used: 'Usado', not_specified: 'Não especificado' };
  const SHIP_LABEL = { not_specified: 'Sem envio pelo ML (produto digital / combinar)', me2: 'Mercado Envios', me1: 'Mercado Envios 1', custom: 'Frete personalizado' };

  async function initCreate() {
    api('/api/search/config').then(crSearchNote).catch(() => {});
    if (!state.products.length) { try { state.products = await api('/api/products'); } catch (e) { /* lista vazia */ } }
    crSetMode(state.cr.mode);
    crRenderCopyList();
    if (!state.cr.seller) {
      api('/api/create/seller_info').then(s => {
        state.cr.seller = s;
        const n = $('cr-up-note');
        if (n) n.classList.toggle('hidden', !s.user_product_seller);
      }).catch(() => {});
    }
    if (!Object.keys(state.templates || {}).length) api('/api/templates').then(t => { state.templates = t || {}; crRenderTplOptions(); }).catch(() => {});
    else crRenderTplOptions();
    // unfinished draft from a previous visit
    if (!state.cr.cat) {
      let saved = null;
      try { saved = JSON.parse(localStorage.getItem(CR_DRAFT_KEY) || 'null'); } catch { /* ignore */ }
      const box = $('cr-restore');
      if (box) {
        box.innerHTML = '';
        box.classList.toggle('hidden', !(saved && saved.draft && saved.draft.category_id));
        if (saved && saved.draft && saved.draft.category_id) {
          const made = Object.values(saved.batch_done || {}).filter(r => r && r.status === 'ok').length;
          const when = new Date(saved.saved_at || Date.now()).toLocaleString('pt-BR');
          box.append(
            el('span', {}, made
              ? `📝 Rascunho em andamento: "${String(saved.draft.title || 'sem título').slice(0, 50)}" — ${made} anúncio(s) já publicado(s) a partir dele (${when})`
              : `📝 Rascunho não publicado: "${String(saved.draft.title || 'sem título').slice(0, 50)}" (${when})`),
            el('button', { class: 'btn green sm', onclick: () => crRestore(saved) }, 'Continuar'),
            el('button', { class: 'btn ghost sm', onclick: () => { localStorage.removeItem(CR_DRAFT_KEY); box.classList.add('hidden'); } }, 'Descartar'));
        }
      }
    }
  }

  // v6.41: without the web search the AI only knows what it remembers — say so where it matters
  const SEARCH_NAME = { serper: 'Google via Serper', brave: 'Brave', tavily: 'Tavily', ollama: 'Ollama' };
  function crSearchNote(c) {
    const h = $('cr-ai-prov'), tip = $('cr-ai-search-tip');
    state.cr.search = c || {};
    if (h) h.textContent = c.enabled ? `busca na web ligada (${SEARCH_NAME[c.provider] || c.provider})` : 'busca na web desligada';
    if (!tip) return;
    tip.innerHTML = '';
    tip.classList.toggle('hidden', !!c.enabled);
    if (c.enabled) return;
    tip.append(el('span', {}, 'A busca na web está desligada: a IA só usa o que já sabe e pode errar ou deixar campos vazios. '),
      el('button', { class: 'btn ghost sm', type: 'button', onclick: () => gotoCfg('search-block', 'search-key') }, 'Ligar a busca (grátis)'), ' ',
      el('button', { class: 'btn ghost sm', type: 'button', onclick: () => {
        const t = ($('cr-title')?.value || $('cr-predict-q')?.value || '').trim();
        if (!t) { toast('Escreva o nome do produto primeiro', 'warn'); return; }
        window.open(`https://www.google.com/search?q=${encodeURIComponent(`${t} especificações`)}`, '_blank', 'noopener');
        toast('Achou a página do fabricante? Cole o link em "Link da página do produto" e clique em Preencher.', 'ok', 8000);
      } }, '🔎 Pesquisar no Google'));
  }

  function wireCreateHandlers() {
    $$('[data-cr-start]').forEach(b => b.addEventListener('click', () => crSetMode(b.dataset.crStart)));
    bind('cr-copy-search', 'input', crRenderCopyList);
    bind('btn-cr-copy-url', 'click', crCopyFromLink);
    bind('cr-copy-url', 'keydown', e => { if (e.key === 'Enter') crCopyFromLink(); });
    bind('btn-cr-add-var', 'click', () => crAddVar(''));
    bind('btn-cr-match-net', 'click', () => crMatchNet('premium'));
    bind('btn-cr-match-classic', 'click', () => crMatchNet('classic'));
    for (const f of CR_FMT) {
      bind(f.check, 'change', () => { crFormatUI(); crShipUI(); crFees(); });
      // digitar um preço já marca o formato
      bind(f.price, 'input', () => { const c = $(f.check); if (c && !c.checked && crNum($(f.price).value) > 0) { c.checked = true; crFormatUI(); } crMatchUI(); crShipUI(); clearTimeout(state.cr.feeT); state.cr.feeT = setTimeout(crFees, 600); });
    }
    // delivery (v6.37)
    bind('cr-shipping', 'change', () => {
      try { if (state.cr.cat) localStorage.setItem(`mlas_cr_ship:${state.cr.cat.id}`, $('cr-shipping').value); } catch { /* ignore */ }
      crShipUI(); crFees();
    });
    bind('cr-free-ship', 'change', () => { crShipUI(); crFees(); });
    bind('cr-condition', 'change', () => { crReqMarks(); crFees(); });
    for (const [k] of CR_PKG) bind(`cr-pkg-${k}`, 'input', () => { state.cr.pkgFromCat = false; crShipUI(); clearTimeout(state.cr.feeT); state.cr.feeT = setTimeout(crFees, 700); });
    bind('btn-cr-ai-attrs', 'click', crAIFillAttrs);
    bind('btn-cr-predict', 'click', crPredict);
    bind('cr-predict-q', 'keydown', e => { if (e.key === 'Enter') crPredict(); });
    // typing in the title: it is yours now (the AI no longer swaps it for its suggestion)
    bind('cr-title', 'input', () => { state.cr.titleRaw = false; crTitleCount(); });
    bind('btn-cr-addphoto', 'click', () => $('cr-photo-file')?.click());
    bind('cr-photo-file', 'change', e => { const f = Array.from(e.target.files || []); e.target.value = ''; crAddPhotos(f); });
    bind('btn-cr-photo-url', 'click', crAddPhotoUrl);
    bind('btn-cr-validate', 'click', crValidate);
    bind('btn-cr-publish', 'click', () => crPublish('active'));
    bind('btn-cr-publish-paused', 'click', () => crPublish('paused'));
    bind('btn-cr-reset', 'click', crReset);
    bind('btn-cr-ai-desc', 'click', crAIDesc);
    bind('btn-cr-ai-title', 'click', crAITitle);
    bind('cr-sender-on', 'change', crSenderToggle);
    bind('cr-sender-tpl', 'change', crApplyTpl);
    bind('cr-warranty-type', 'change', crWarrantyUI);
    const root = $('cr-root');
    if (root) { root.addEventListener('input', crOnEdit); root.addEventListener('change', crOnEdit); }
  }

  // Any edit: the last "validado" no longer applies, the list of listings to
  // create is redrawn (titles × formats) and the draft is saved.
  function crOnEdit(e) {
    if (e && e.target && e.target.closest && e.target.closest('#cr-batch')) { crAutosave(); return; }
    if (e && e.target && e.target.closest && e.target.closest('#cr-attrs-block')) crReqEmpty();
    let changed = false;
    for (const k of Object.keys(state.cr.batchRes)) if (['valid', 'invalid'].includes(state.cr.batchRes[k].status)) { delete state.cr.batchRes[k]; changed = true; }
    clearTimeout(state.cr.batchT);
    state.cr.batchT = setTimeout(crRenderBatch, changed ? 0 : 150);
    crAutosave();
  }

  function crSetMode(mode) {
    state.cr.mode = mode === 'scratch' ? 'scratch' : 'copy';
    $$('[data-cr-start]').forEach(b => b.classList.toggle('active', b.dataset.crStart === state.cr.mode));
    $('cr-copy-box')?.classList.toggle('hidden', state.cr.mode !== 'copy');
    $('cr-scratch-box')?.classList.toggle('hidden', state.cr.mode !== 'scratch');
  }

  function crRenderCopyList() {
    const list = $('cr-copy-list');
    if (!list) return;
    const q = ($('cr-copy-search')?.value || '').toLowerCase();
    const items = state.products.filter(p => !q || `${p.title || ''}${p.id}`.toLowerCase().includes(q)).slice(0, 80);
    list.innerHTML = '';
    if (!items.length) { list.appendChild(el('div', { class: 'muted small', style: 'padding:14px;text-align:center' }, state.products.length ? 'Nenhum anúncio encontrado.' : 'Carregando seus anúncios…')); return; }
    items.forEach(p => {
      const row = el('div', { class: 'msg-prod-row cr-copy-row' });
      const img = p.thumbnail ? el('img', { src: p.thumbnail, alt: '', class: 'cr-thumb-sm', loading: 'lazy' }) : el('span', { class: 'cr-thumb-sm' });
      const info = el('div', { class: 'msg-prod-info' });
      info.appendChild(el('div', { class: 'msg-prod-title' }, p.title || p.id));
      info.appendChild(el('div', { class: 'msg-prod-meta' }, el('span', {}, p.id), el('span', {}, p.price ? `R$ ${Number(p.price).toFixed(2).replace('.', ',')}` : ''),
        el('span', { class: 'tag ' + (p.listing_status === 'active' ? 'done' : 'pending') }, p.listing_status === 'active' ? 'Ativo' : 'Pausado')));
      row.append(img, info, el('button', { class: 'btn dark sm', onclick: e => { e.stopPropagation(); crLoadTemplate(p.id); } }, 'Usar como base'));
      row.addEventListener('click', () => crLoadTemplate(p.id));
      list.appendChild(row);
    });
  }

  async function crPredict() {
    const q = ($('cr-predict-q')?.value || '').trim();
    const box = $('cr-predict-list');
    if (q.length < 3) { toast('Escreva o nome do produto (pelo menos 3 letras)', 'warn'); return; }
    box.innerHTML = '<div class="muted small">Procurando categorias…</div>';
    try {
      const list = await api(`/api/create/predict?q=${encodeURIComponent(q)}`);
      box.innerHTML = '';
      if (!list.length) { box.appendChild(el('div', { class: 'muted small' }, 'O Mercado Livre não sugeriu categorias. Tente descrever o produto de outro jeito.')); return; }
      box.appendChild(el('div', { class: 'muted small', style: 'margin:6px 0' }, 'Escolha a categoria (a primeira é a mais provável):'));
      list.forEach((c, i) => {
        const b = el('button', { class: 'cr-cat-opt' + (i === 0 ? ' best' : ''), onclick: () => crPickCategory(q, c) });
        b.append(el('strong', {}, c.category_name || c.category_id), el('span', { class: 'muted small' }, c.path || c.domain_name || ''));
        box.appendChild(b);
      });
    } catch (e) { box.innerHTML = ''; box.appendChild(el('div', { class: 'small', style: 'color: var(--danger-text)' }, e.message)); }
  }

  // v6.41: a category picked for ANOTHER product name starts a clean listing —
  // nothing of the previous product (title, photos, description, ficha, the AI's
  // research and catalog match, the "Copiado de…" note, the key) goes into the new one.
  // Picking another category for the SAME name only changes the category.
  function crHasWork() {
    if (!state.cr.cat) return false;
    if (Object.values(state.cr.batchRes || {}).some(r => r && r.status === 'ok')) return false; // already published
    const title = ($('cr-title')?.value || '').trim();
    return !!(($('cr-desc')?.value || '').trim() || state.cr.pictures.length || state.cr.vars.length || (title && !state.cr.titleRaw)
      || crNum($('cr-price')?.value) > 0 || crNum($('cr-price-premium')?.value) > 0);
  }
  function crClearProduct() {
    state.cr.gen++;
    state.cr.pictures = []; state.cr.templateTerms = [];
    state.cr.vars = []; state.cr.batchSel = new Map(); state.cr.batchRes = {}; state.cr.netBy = {}; state.cr.pendingSender = null;
    state.cr.productQ = ''; state.cr.titleRaw = false;
    crClearSender();
    ['cr-title', 'cr-price', 'cr-price-premium', 'cr-desc', 'cr-key', 'cr-warranty-time'].forEach(id => { if ($(id)) $(id).value = ''; });
    if ($('cr-warranty-type')) $('cr-warranty-type').value = '';
    if ($('cr-fmt-classic')) $('cr-fmt-classic').checked = true;
    if ($('cr-fmt-premium')) $('cr-fmt-premium').checked = false;
    if ($('cr-qty')) $('cr-qty').value = 1;
    if ($('cr-title-options')) $('cr-title-options').innerHTML = '';
    crSrcNote(null); crResult(null); crRenderPhotos(); crWarrantyUI(); crTitleCount();
    crAIReset();
  }
  async function crPickCategory(q, c) {
    if (state.cr.busy) { toast('Espere a validação/publicação em andamento terminar', 'warn'); return; }
    if (state.cr.cat && state.cr.productQ && crFold(state.cr.productQ) === crFold(q)) { await crSelectCategory(c.category_id, c.attributes || []); return; }
    if (crHasWork()) {
      const cur = ($('cr-title')?.value || '').trim() || 'sem título';
      if (!await confirm('Começar outro produto', `O rascunho atual ("${cur.slice(0, 50)}") vai ser trocado por um anúncio novo de "${q.slice(0, 50)}". Fotos, descrição, preços e ficha do produto anterior não passam para o novo.`, 'Começar o novo')) return;
      if (state.cr.busy) return;
    }
    await crSelectCategory(c.category_id, c.attributes || [], null, () => {
      crClearProduct();
      state.cr.productQ = q; state.cr.titleRaw = true;
      const t = $('cr-title'); t.value = q.slice(0, t.maxLength > 0 ? t.maxLength : 60); crTitleCount();
    });
  }

  // Resolves true only when the form was actually filled with this category
  // (and `onReady` ran). A category that can't take listings, or a lookup
  // error, leaves the current form untouched — the caller must not go on as if
  // the new starting point had been loaded.
  async function crSelectCategory(catId, prefill = [], draft = null, onReady = null) {
    const info = $('cr-cat-info');
    const before = [...info.childNodes];
    info.textContent = 'Carregando categoria…';
    let cat;
    try { cat = await api(`/api/create/category?id=${encodeURIComponent(catId)}`); }
    catch (e) { info.replaceChildren(...before); toast(e.message, 'err', 7000); return false; }
    if (!cat.leaf || cat.listing_allowed === false) {
      info.innerHTML = '';
      const kids = cat.children || [];
      if (!kids.length) {
        info.append(...before);
        toast(`A categoria "${cat.name || catId}" não aceita anúncios novos no Mercado Livre. Escolha outra (Começar do zero → Sugerir categoria).`, 'err', 9000);
        return false;
      }
      // not a final category: let the user go one level down
      info.appendChild(el('div', { class: 'small', style: 'color: var(--warning-text);margin-bottom:6px' }, `"${cat.name}" é uma categoria geral. Escolha uma mais específica:`));
      const wrap = el('div', { class: 'cr-children' });
      kids.forEach(ch => wrap.appendChild(el('button', { class: 'btn ghost sm', onclick: () => crSelectCategory(ch.id, prefill, draft, onReady) }, ch.name)));
      info.appendChild(wrap);
      return false;
    }
    state.cr.cat = cat;
    info.innerHTML = '';
    info.append(el('span', {}, '📂 '), el('strong', {}, cat.path || cat.name), el('span', { class: 'muted small' }, ` (${cat.id})`),
      el('button', { class: 'btn ghost sm', style: 'margin-left:8px', onclick: () => {
        if (state.cr.busy) { toast('Espere a validação/publicação em andamento terminar', 'warn'); return; }
        state.cr.cat = null; crShowForm(false); info.textContent = '';
      } }, 'trocar'));
    crShowForm(true);
    const s = cat.settings || {};
    const t = $('cr-title'); t.maxLength = s.max_title_length || 60; crTitleCount();
    const cond = $('cr-condition'); cond.innerHTML = '';
    const conds = s.item_conditions && s.item_conditions.length ? s.item_conditions : ['new'];
    // "Novo" first: most listings are new products
    [...conds].sort((a, b) => (a === 'new' ? -1 : b === 'new' ? 1 : 0)).forEach(c => cond.appendChild(el('option', { value: c }, COND_LABEL[c] || c)));
    if (conds.includes('new')) cond.value = 'new';
    // delivery: your account's modes (v6.37), Mercado Envios first; the last
    // choice for this category is remembered (a digital product keeps "sem envio")
    const ship = $('cr-shipping'); ship.innerHTML = '';
    const modes = cat.ship?.modes?.length ? cat.ship.modes : (s.shipping_modes && s.shipping_modes.length ? s.shipping_modes : ['me2', 'not_specified']);
    modes.forEach(mo => ship.appendChild(el('option', { value: mo }, SHIP_LABEL[mo] || mo)));
    let lastMode = ''; try { lastMode = localStorage.getItem(`mlas_cr_ship:${cat.id}`) || ''; } catch { /* ignore */ }
    // digital products (software, licenses, gift cards…) are delivered by message
    const digital = /software|licen[cç]a|gift ?card|cart[aã]o[- ]?(presente|pr[eé]-?pago)|assinatura|ingresso|e-?book|digita/i.test(`${cat.path || ''} ${cat.name || ''}`);
    ship.value = modes.includes(lastMode) ? lastMode : digital && modes.includes('not_specified') ? 'not_specified' : modes.includes('me2') ? 'me2' : modes[0];
    crPkgFill(cat, prefill, draft);
    // values from a draft/template or from the category predictor
    const cur = {};
    for (const a of (draft?.attributes || prefill || [])) if (a && a.id) cur[a.id] = a;
    crRenderAttrs(cat, cur);
    if (draft) crFillForm(draft);
    $('cr-photo-max').textContent = `até ${Math.min(10, s.max_pictures_per_item || 10)} fotos`;
    if (onReady) onReady();
    crRenderVars(); crFormatUI(); crShipUI();
    crFees();
    crAutosave();
    $('cr-form')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    return true;
  }

  // ── Entrega: Mercado Envios, frete grátis e medidas do pacote (v6.37) ──
  const CR_PKG = [['h', 'SELLER_PACKAGE_HEIGHT', 'cm'], ['w', 'SELLER_PACKAGE_WIDTH', 'cm'], ['l', 'SELLER_PACKAGE_LENGTH', 'cm'], ['g', 'SELLER_PACKAGE_WEIGHT', 'g']];
  const crPkgAttrs = () => (state.cr.cat?.attributes || []).filter(a => a.pkg).map(a => a.id);
  // package fields: from the draft / your listing, else the category's usual size
  function crPkgFill(cat, prefill = [], draft = null) {
    const fromAttrs = {};
    for (const a of (draft?.attributes || prefill || [])) {
      const m = String(a?.value_name || '').match(/^([\d.,]+)/);
      const k = CR_PKG.find(x => x[1] === a?.id);
      if (k && m) fromAttrs[k[0]] = Math.round(Number(m[1].replace(',', '.')));
    }
    const src = draft?.package || (Object.keys(fromAttrs).length ? fromAttrs : null) || cat.ship?.dims || {};
    for (const [k] of CR_PKG) { const i = $(`cr-pkg-${k}`); if (i) i.value = src[k] > 0 ? String(src[k]) : ''; }
    state.cr.pkgFromCat = !draft?.package && !Object.keys(fromAttrs).length && !!cat.ship?.dims;
    if ($('cr-free-ship')) $('cr-free-ship').checked = !!draft?.shipping?.free_shipping;
  }
  function crPkg() {
    const v = {};
    for (const [k] of CR_PKG) { const n = Math.round(crNum($(`cr-pkg-${k}`)?.value)); if (n > 0) v[k] = n; }
    return v;
  }
  const crPkgDims = () => { const v = crPkg(); return v.h && v.w && v.l && v.g ? `${v.h}x${v.w}x${v.l},${v.g}` : ''; };
  function crShipUI() {
    const me2 = $('cr-shipping')?.value === 'me2';
    $('cr-ship-me2')?.classList.toggle('hidden', !me2);
    if (!me2) return;
    const prices = crFormatsAll().filter(f => f.on && f.priceVal > 0);
    const over = prices.filter(f => f.priceVal >= 79), under = prices.filter(f => f.priceVal < 79);
    const free = $('cr-free-ship'), note = $('cr-free-note');
    if (free) { free.disabled = !under.length && over.length > 0; if (free.disabled) free.checked = true; }
    if (note) note.textContent = over.length && !under.length ? 'A partir de R$ 79 o frete grátis é obrigatório no Mercado Envios — o frete sai do seu valor.'
      : over.length ? `${over.map(f => f.name).join(' e ')} (a partir de R$ 79): frete grátis obrigatório. ${under.map(f => f.name).join(' e ')}: ${free?.checked ? 'você paga o frete' : 'o comprador paga o frete'}.`
      : 'Abaixo de R$ 79 o frete é do comprador, a não ser que você marque o frete grátis.';
    const pn = $('cr-pkg-note');
    if (pn) pn.textContent = crPkgAttrs().length ? '— vão no anúncio e o Mercado Livre usa para calcular o frete' + (state.cr.pkgFromCat ? ' (preenchido com a medida comum da categoria: confira)' : '')
      : state.cr.pkgFromCat ? '— medida comum desta categoria, usada aqui só para estimar o frete' : '— usadas aqui só para estimar o frete';
  }
  // what you pay for the shipping of a new listing (ML's quote; cached)
  async function crShipAt(price, lt, dims) {
    const key = `${state.cr.cat?.id}|${Number(price).toFixed(2)}|${lt}|${dims}|${$('cr-condition')?.value || 'new'}`;
    if (!state.cr.shipCache) state.cr.shipCache = new Map();
    if (!state.cr.shipCache.has(key)) {
      const q = new URLSearchParams({ category_id: state.cr.cat?.id || '', price: Number(price).toFixed(2), listing_type: lt, dims, condition: $('cr-condition')?.value || 'new' });
      const p = api(`/api/create/shipping?${q}`);
      state.cr.shipCache.set(key, p);
      p.catch(() => state.cr.shipCache.delete(key));
    }
    return state.cr.shipCache.get(key);
  }
  // the shipping you pay at a price (0 when the buyer pays it); null = unknown
  async function crShipCost(price, lt) {
    if ($('cr-shipping')?.value !== 'me2') return 0;
    if (!(price >= 79 || $('cr-free-ship')?.checked)) return 0;
    const dims = crPkgDims();
    if (!dims) return null;
    try { return (await crShipAt(price, lt, dims))?.cost ?? null; } catch { return null; }
  }

  function crShowForm(on) {
    ['cr-ai-block', 'cr-form', 'cr-photos-block', 'cr-attrs-block', 'cr-desc-block', 'cr-sender-block', 'cr-publish-block']
      .forEach(id => $(id)?.classList.toggle('hidden', !on));
  }

  // v6.41: "*" = Mercado Livre needs it to create the listing (some only for a new
  // product); "recomendado" = it only links the listing to the catalog — never blocks.
  const crCond = () => $('cr-condition')?.value || 'new';
  const crReq = a => !!(a && (a.required || (a.new_required && crCond() !== 'used')));
  function crReqMarks() {
    for (const a of state.cr.cat?.attributes || []) {
      if (!a.new_required) continue;
      const w = document.querySelector(`#cr-attrs-block [data-attr="${a.id}"]`)?.closest('.cr-attr');
      const star = w?.querySelector('.cr-req-star');
      if (w) { w.classList.toggle('req', crReq(a)); if (!crReq(a)) w.classList.remove('empty'); }
      if (star) star.textContent = crReq(a) ? ' *' : '';
      w?.querySelector('.cr-req-hint')?.classList.toggle('hidden', !crReq(a));
    }
    crReqEmpty();
  }
  function crRenderAttrs(cat, cur) {
    const req = $('cr-attrs-required'), more = $('cr-attrs-more');
    req.innerHTML = ''; more.innerHTML = '';
    const attrs = (cat.attributes || []).filter(a => !a.pkg);
    const important = a => crReq(a) || a.new_required || a.catalog_required || ['BRAND', 'MODEL', 'GTIN', 'EMPTY_GTIN_REASON'].includes(a.id);
    const main = attrs.filter(important);
    const rest = attrs.filter(a => !important(a)).sort((a, b) => (a.relevance || 2) - (b.relevance || 2));
    main.forEach(a => req.appendChild(crAttrInput(a, cur[a.id])));
    if (!main.length) req.appendChild(el('div', { class: 'muted small' }, 'Esta categoria não tem características obrigatórias.'));
    rest.forEach(a => more.appendChild(crAttrInput(a, cur[a.id])));
    $('cr-attrs-more-count').textContent = rest.length ? `(${rest.length})` : '';
    const gt = attrs.find(a => a.id === 'GTIN');
    $('cr-gtin-note')?.classList.toggle('hidden', !gt);
    crReqEmpty();
    crMarketRender();
  }

  function crAttrInput(a, cur) {
    const wrap = el('label', { class: 'cr-attr' + (crReq(a) ? ' req' : '') });
    wrap.appendChild(el('span', { class: 'cr-attr-name' }, a.name, el('span', { class: 'cr-req-star' }, crReq(a) ? ' *' : ''),
      a.catalog_required && !crReq(a) ? el('span', { class: 'cr-rec', title: 'Não é obrigatório para criar o anúncio. Ajuda a ligar o anúncio ao catálogo do Mercado Livre e a aparecer nos filtros.' }, 'recomendado') : '',
      el('button', { type: 'button', class: 'cr-ai-one', title: 'Preencher este campo com IA', 'data-ai-attr': a.id }, '✨'),
      el('button', { type: 'button', class: 'cr-ai-one cr-g-one', title: `Pesquisar "${a.name}" deste produto no Google`, 'aria-label': `Pesquisar ${a.name} no Google`, 'data-g-attr': a.id }, '🔍'),
      el('span', { class: 'cr-src hidden', 'data-src-for': a.id })));
    let input;
    const vals = a.values || [];
    const na = cur && String(cur.value_id) === '-1';
    if ((a.type === 'list' || a.type === 'boolean') && vals.length) {
      input = el('select', { 'data-attr': a.id, 'data-kind': 'select' });
      input.appendChild(el('option', { value: '' }, '— escolher —'));
      vals.forEach(v => {
        const o = el('option', { value: v.id }, v.name);
        if (cur && (String(cur.value_id) === String(v.id) || (!cur.value_id && cur.value_name === v.name))) o.selected = true;
        input.appendChild(o);
      });
      if (na) { const o = el('option', { value: '-1' }, 'Não se aplica'); o.selected = true; input.appendChild(o); }
    } else if (a.type === 'number_unit' && (a.units || []).length) {
      input = el('div', { class: 'cr-unit' });
      const num = el('input', { type: 'number', step: 'any', min: '0', 'data-attr': a.id, 'data-kind': 'num' });
      const unit = el('select', { 'data-unit-for': a.id });
      a.units.forEach(u => unit.appendChild(el('option', { value: u }, u)));
      const m = String(cur?.value_name || '').match(/^([\d.,]+)\s*(.*)$/);
      if (m) { num.value = m[1].replace(',', '.'); if (m[2]) unit.value = m[2]; }
      else if (a.default_unit) unit.value = a.default_unit;
      input.append(num, unit);
    } else {
      input = el('input', { type: a.type === 'number' ? 'number' : 'text', 'data-attr': a.id, 'data-kind': 'text' });
      if (a.max_length) input.maxLength = a.max_length;
      if (vals.length) {
        const dl = el('datalist', { id: `dl-${a.id}` });
        vals.slice(0, 300).forEach(v => dl.appendChild(el('option', { value: v.name })));
        wrap.appendChild(dl);
        input.setAttribute('list', `dl-${a.id}`);
      }
      if (cur) input.value = na ? 'N/A' : (cur.value_name || (vals.find(v => String(v.id) === String(cur.value_id))?.name || ''));
    }
    wrap.appendChild(input);
    if (crReq(a) || a.new_required) wrap.appendChild(el('span', { class: 'cr-req-hint' + (crReq(a) ? '' : ' hidden') }, 'obrigatório'));
    if (a.hint) wrap.appendChild(el('span', { class: 'muted small' }, a.hint));
    return wrap;
  }
  // v6.42: a required field still empty shows its "obrigatório" in amber
  function crReqEmpty() {
    document.querySelectorAll('#cr-attrs-block .cr-attr.req').forEach(w => {
      const inp = w.querySelector('[data-attr]');
      w.classList.toggle('empty', !!inp && !String(inp.value || '').trim());
    });
  }
  let crReqEmptyT = 0;
  const crReqEmptySoon = () => { clearTimeout(crReqEmptyT); crReqEmptyT = setTimeout(crReqEmpty, 0); };
  // the product as a buyer would search it: the AI's identification, the catalog's
  // name, brand + model, else the title
  function crProductName() {
    const ai = state.cr.ai || {};
    const ident = String(ai.identified || '').split(/[,;]| — | - /)[0].trim();
    if (ident.length >= 4) return ident;
    if (ai.productTitle) return ai.productTitle;
    const real = id => crAttrSrc(id) === 'generico' ? '' : crAttrVal(id);
    const b = real('BRAND'), m = real('MODEL');
    if (b && m) return crFold(m).includes(crFold(b)) ? m : `${b} ${m}`;
    return $('cr-title')?.value.trim() || $('cr-predict-q')?.value.trim() || m || b || '';
  }
  // 🔍 beside a field: Google, with the product and the field's name
  function crGoogleField(id) {
    const prod = crProductName();
    if (!prod) { toast('Digite o título do anúncio primeiro', 'warn'); return; }
    const a = (state.cr.cat?.attributes || []).find(x => x.id === id);
    const what = id === 'GTIN' ? 'código de barras EAN' : id === 'pkg' ? 'dimensões e peso da embalagem' : (a?.name || id);
    window.open(`https://www.google.com/search?q=${encodeURIComponent(`${prod} ${what}`)}`, '_blank', 'noopener');
  }

  function crCollectAttrs() {
    const out = [];
    const attrs = state.cr.cat?.attributes || [];
    document.querySelectorAll('#cr-attrs-block [data-attr]').forEach(inp => {
      const id = inp.getAttribute('data-attr'), kind = inp.getAttribute('data-kind');
      const a = attrs.find(x => x.id === id);
      if (kind === 'select') {
        if (inp.value === '-1') out.push({ id, value_id: '-1', value_name: null });
        else if (inp.value) out.push({ id, value_id: inp.value, value_name: inp.selectedOptions[0]?.textContent || '' });
      } else if (kind === 'num') {
        const u = document.querySelector(`[data-unit-for="${id}"]`);
        if (inp.value !== '') out.push({ id, value_name: `${inp.value} ${u?.value || ''}`.trim() });
      } else {
        const v = inp.value.trim();
        if (!v) return;
        if (/^(n\/?a|não se aplica|nao se aplica)$/i.test(v)) { out.push({ id, value_id: '-1', value_name: null }); return; }
        const match = (a?.values || []).find(x => x.name.toLowerCase() === v.toLowerCase());
        out.push(match ? { id, value_id: match.id, value_name: match.name } : { id, value_name: v });
      }
    });
    return out;
  }

  function crTitleCount() {
    const t = $('cr-title'), c = $('cr-title-count');
    if (t && c) c.textContent = `${t.value.length}/${t.maxLength > 0 ? t.maxLength : 60}`;
    const sc = $('cr-title-score');
    if (t && sc) { sc.innerHTML = ''; if (t.value.trim().length >= 10) sc.appendChild(crTitleChip(t.value, { missing: true })); }
  }
  // v6.42: a checklist for a title (not Mercado Livre's ranking, which only exists
  // after the listing is live): brand, model, what the product is, the room used,
  // a main characteristic, no repeated words and none Mercado Livre asks to avoid
  const CR_TITLE_AVOID = /\b(promo[cç][aã]o|oferta|desconto|barato|imperd[ií]vel|frete gr[aá]tis|melhor pre[cç]o|liquida[cç][aã]o|queima|envio imediato|pronta entrega|novo|nova|lacrad[oa]|garantia)\b|[!*$%#@|]|[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/iu;
  function crTitleScore(title) {
    const max = state.cr.cat?.settings?.max_title_length || 60, t = String(title || '').trim();
    const f = crFold(t), glued = f.replace(/[^a-z0-9]/g, '');
    const has = s => { const x = crFold(s).replace(/[^a-z0-9]/g, ''); return x.length >= 2 && glued.includes(x); };
    const real = id => crAttrSrc(id) === 'generico' ? '' : crAttrVal(id);
    const ai = state.cr.ai || {};
    const ident = String(ai.identified || '').split(/[,;]/)[0];
    const brand = real('BRAND'), model = real('MODEL');
    const checks = [];
    const add = (pts, ok, label, tip) => checks.push({ pts, ok, label, tip });
    if (brand) add(20, has(brand), 'marca', `põe a marca (${brand})`);
    if (model) add(20, has(model) || crFold(model).split(/\s+/).filter(w => w.length >= 2).every(w => f.includes(w)), 'modelo', `põe o modelo (${model})`);
    else if (ident) { const codes = crFold(ident).split(/[^a-z0-9]+/).filter(w => /\d/.test(w) && /[a-z]/.test(w)); if (codes.length) add(20, codes.some(c => glued.includes(c)), 'modelo', `põe o modelo (${codes[0].toUpperCase()})`); }
    const catWord = crFold(String(state.cr.cat?.name || '').split(/[\s,]+/)[0] || '').replace(/[^a-z]/g, '');
    if (catWord.length >= 4) add(15, f.split(/[^a-z0-9]+/).some(w => w.length >= 4 && w.slice(0, 5) === catWord.slice(0, 5)), 'o que é', `diga o que é o produto (ex.: ${state.cr.cat.name.split(/[\s,]+/)[0]})`);
    const used = t.length / max;
    add(15, used >= 0.75 && t.length <= max, 'tamanho', t.length > max ? `passou de ${max} caracteres` : `use mais do espaço (${t.length} de ${max})`);
    const feats = (state.cr.cat?.attributes || []).filter(a => !['BRAND', 'MODEL', 'GTIN', 'EMPTY_GTIN_REASON', 'LINE', 'IS_KIT', 'ITEM_CONDITION'].includes(a.id) && !a.pkg)
      .map(a => real(a.id)).filter(v => v && v.length >= 2 && v.length <= 30 && !/^(sim|não|nao|n\/a)$/i.test(v));
    if (feats.length) add(10, feats.some(has), 'característica', 'inclua uma característica principal (cor, tamanho, capacidade…)');
    const words = f.split(/[^a-z0-9]+/).filter(w => w.length >= 4);
    const rep = words.find((w, i) => words.indexOf(w) !== i);
    add(10, !rep, 'sem repetição', rep ? `"${rep}" aparece duas vezes` : '');
    const bad = t.match(CR_TITLE_AVOID);
    add(10, !bad && !(t.length > 12 && t === t.toUpperCase() && /[A-Z]/.test(t)), 'sem palavras a evitar',
      bad ? `tire "${bad[0]}" (o Mercado Livre pede para não usar no título)` : 'evite o título todo em maiúsculas');
    const total = checks.reduce((a, c) => a + c.pts, 0), got = checks.reduce((a, c) => a + (c.ok ? c.pts : 0), 0);
    return { score: total ? Math.round(got / total * 100) : 0, checks };
  }
  function crTitleChip(title, { missing = false } = {}) {
    const r = crTitleScore(title);
    const miss = r.checks.filter(c => !c.ok);
    const tip = ['Nota do título (uma lista de conferência, não a posição no Mercado Livre):',
      ...r.checks.map(c => `${c.ok ? '✓' : '✗'} ${c.label}${c.ok || !c.tip ? '' : ` — ${c.tip}`}`)].join('\n');
    const chip = el('button', { type: 'button', class: `cr-tscore ${r.score >= 80 ? 'ok' : r.score >= 60 ? 'warn' : 'bad'}`, title: tip,
      onclick: () => toast(miss.length ? `Nota ${r.score}. Para melhorar: ${miss.map(c => c.tip || c.label).join(' · ')}` : `Nota ${r.score}: o título tem tudo o que a lista confere.`, miss.length ? 'warn' : 'ok', 9000) }, `nota ${r.score}`);
    if (!missing || !miss.length) return chip;
    return el('span', { class: 'cr-tscore-wrap' }, chip, el('span', { class: 'muted small' }, ` falta: ${miss.map(c => c.label).join(', ')}`));
  }

  function crWarrantyUI() {
    const type = $('cr-warranty-type')?.value || '';
    $('cr-warranty-time-wrap')?.classList.toggle('hidden', !type || type === 'Sem garantia');
  }

  function crFillForm(d) {
    $('cr-title').value = d.title || '';
    crTitleCount();
    const isPro = d.listing_type_id === 'gold_pro';
    $('cr-fmt-classic').checked = !isPro; $('cr-fmt-premium').checked = isPro;
    $('cr-price').value = isPro ? '' : (d.price ?? '');
    $('cr-price-premium').value = isPro ? (d.price ?? '') : '';
    $('cr-qty').value = d.available_quantity ?? 1;
    if (d.condition && [...$('cr-condition').options].some(o => o.value === d.condition)) $('cr-condition').value = d.condition;
    if (d.shipping?.mode && [...$('cr-shipping').options].some(o => o.value === d.shipping.mode)) $('cr-shipping').value = d.shipping.mode;
    if ($('cr-free-ship')) $('cr-free-ship').checked = !!d.shipping?.free_shipping;
    if (d.package) for (const [k] of CR_PKG) { const i = $(`cr-pkg-${k}`); if (i && d.package[k] > 0) i.value = String(d.package[k]); }
    crShipUI();
    $('cr-desc').value = d.description || '';
    state.cr.pictures = (d.pictures || []).filter(p => p && (p.id || p.url)).slice(0, 10).map(p => ({ id: p.id || '', url: p.url || '' }));
    crRenderPhotos();
    const terms = d.sale_terms || [];
    const wt = terms.find(s => s.id === 'WARRANTY_TYPE'), wtime = terms.find(s => s.id === 'WARRANTY_TIME');
    const sel = $('cr-warranty-type');
    const name = wt ? (wt.value_name || '') : '';
    if (name && ![...sel.options].some(o => o.value === name)) sel.appendChild(el('option', { value: name }, name));
    sel.value = name; // sem garantia no modelo: não herda a do anúncio anterior
    $('cr-warranty-time').value = wtime?.value_name || '';
    state.cr.templateTerms = terms.filter(s => s.id !== 'WARRANTY_TYPE' && s.id !== 'WARRANTY_TIME');
    crWarrantyUI();
  }

  function crCollectDraft() {
    const terms = [...(state.cr.templateTerms || [])];
    const wt = $('cr-warranty-type')?.value || '';
    if (wt) {
      terms.push({ id: 'WARRANTY_TYPE', value_name: wt });
      const time = ($('cr-warranty-time')?.value || '').trim();
      if (wt !== 'Sem garantia' && time) terms.push({ id: 'WARRANTY_TIME', value_name: time });
    }
    const fm = crFormatsAll(), first = fm.find(f => f.on) || fm[0];
    return {
      category_id: state.cr.cat?.id || '',
      title: ($('cr-title')?.value || '').trim(),
      price: first.priceVal,
      available_quantity: parseInt($('cr-qty')?.value) || 1,
      listing_type_id: first.lt,
      condition: $('cr-condition')?.value || 'new',
      currency_id: 'BRL', buying_mode: 'buy_it_now',
      shipping: { mode: $('cr-shipping')?.value || 'not_specified', local_pick_up: false,
        free_shipping: $('cr-shipping')?.value === 'me2' && !!$('cr-free-ship')?.checked },
      package: crPkg(),
      pictures: state.cr.pictures.map(p => p.id ? { id: p.id, url: p.url } : { url: p.url }),
      attributes: state.cr.cat ? [...crCollectAttrs(), ...crPkgAttrValues()] : [],
      sale_terms: terms,
      description: ($('cr-desc')?.value || '').trim(),
    };
  }

  // the package as the category's own attributes (only when the category has them)
  function crPkgAttrValues() {
    if ($('cr-shipping')?.value !== 'me2') return [];
    const attrs = (state.cr.cat?.attributes || []).filter(a => a.pkg), v = crPkg(), out = [];
    for (const [k, id, unit] of CR_PKG) {
      const a = attrs.find(x => x.id === id);
      if (!a || !(v[k] > 0)) continue;
      // in the unit the category accepts (cm/g normally; kg, mm or m if those are the only ones)
      const units = (a.units || []).map(u => String(u).trim());
      let val = v[k], u = unit;
      if (units.length && !units.includes(unit)) {
        const conv = unit === 'g' ? { kg: 1 / 1000 } : { mm: 10, m: 1 / 100 };
        const alt = Object.keys(conv).find(x => units.includes(x));
        if (alt) { val = +(v[k] * conv[alt]).toFixed(3); u = alt; }
      }
      out.push({ id, value_name: `${val} ${u}` });
    }
    return out;
  }

  function crCollectSender() {
    const k = state.cr.keyCfg;
    return {
      enabled: !!$('cr-sender-on')?.checked,
      messages: [0, 1, 2, 3].map(i => document.querySelector(`#cr-sender-fields textarea[data-cr-msg="${i}"]`)?.value || ''),
      delay_min: parseInt($('cr-delay-min')?.value) || 30,
      delay_max: parseInt($('cr-delay-max')?.value) || 90,
      product_key: k ? '' : ($('cr-key')?.value || '').trim(),
      // stock of keys (pool / rotating) is carried over from the copied listing
      ...(k ? { key_mode: k.key_mode, key_max_uses: k.key_max_uses, key_max_days: k.key_max_days, key_low_threshold: k.key_low_threshold } : { key_mode: 'fixed' }),
    };
  }

  function crFillSender(s) {
    if (!s) return;
    $('cr-sender-on').checked = !!s.enabled;
    [0, 1, 2, 3].forEach(i => { const ta = document.querySelector(`#cr-sender-fields textarea[data-cr-msg="${i}"]`); if (ta) ta.value = (s.messages || [])[i] || ''; });
    if (s.delay_min != null) $('cr-delay-min').value = s.delay_min;
    if (s.delay_max != null) $('cr-delay-max').value = s.delay_max;
    const pooled = ['pool', 'rotate'].includes(s.key_mode);
    state.cr.keyCfg = pooled ? { key_mode: s.key_mode, key_max_uses: Number(s.key_max_uses) || 0, key_max_days: Number(s.key_max_days) || 0, key_low_threshold: s.key_low_threshold ?? 3 } : null;
    $('cr-key').value = pooled ? '' : (s.product_key || '');
    $('cr-key').disabled = pooled;
    const note = $('cr-key-note');
    if (note) note.textContent = pooled ? `O anúncio de origem usa estoque de chaves (${s.key_mode === 'pool' ? 'uma chave por venda' : 'chave rotativa'}). Os anúncios novos usam o mesmo modo, começando SEM chaves: cadastre as chaves deles em "Chaves" antes de vender. Sem chave, a venda não é atendida automaticamente e você é avisado.` : '';
    crSenderToggle();
  }

  // another seller's listing (or a fresh start): nothing of the previous
  // listing's Auto Sender may carry over — its key belongs to another product
  function crClearSender() {
    state.cr.keyCfg = null;
    if ($('cr-sender-on')) $('cr-sender-on').checked = false;
    document.querySelectorAll('#cr-sender-fields textarea').forEach(t => { t.value = ''; });
    if ($('cr-key')) { $('cr-key').value = ''; $('cr-key').disabled = false; }
    if ($('cr-sender-tpl')) $('cr-sender-tpl').value = '';
    if ($('cr-key-note')) $('cr-key-note').textContent = '';
    crSenderToggle();
  }

  function crSenderToggle() {
    $('cr-sender-fields')?.classList.toggle('dim', !$('cr-sender-on')?.checked);
  }

  function crRenderTplOptions() {
    const sel = $('cr-sender-tpl');
    if (!sel) return;
    sel.innerHTML = '';
    sel.appendChild(el('option', { value: '' }, '— preencher com um template —'));
    Object.keys(state.templates || {}).forEach(n => sel.appendChild(el('option', { value: n }, n)));
  }

  function crApplyTpl() {
    const name = $('cr-sender-tpl')?.value;
    const msgs = (state.templates || {})[name];
    if (!msgs) return;
    [0, 1, 2, 3].forEach(i => { const ta = document.querySelector(`#cr-sender-fields textarea[data-cr-msg="${i}"]`); if (ta) ta.value = msgs[i] || ''; });
    $('cr-sender-on').checked = true; crSenderToggle(); crAutosave();
  }

  async function crLoadTemplate(itemId) {
    if (state.cr.busy) { toast('Espere a validação/publicação em andamento terminar', 'warn'); return false; }
    toast('Carregando anúncio…', 'ok', 1500);
    let d;
    try { d = await api(`/api/create/template?item_id=${encodeURIComponent(itemId)}`); }
    catch (e) { toast(e.message, 'err', 7000); return false; }
    d.title = d.title ? `${d.title}`.slice(0, 60) : '';
    // Everything below only happens once the form really holds this listing
    // (crSelectCategory may stop: category closed, lookup error, subcategory to pick).
    return crSelectCategory(d.category_id, [], d, () => {
      // new starting point: the previous list of listings no longer applies
      state.cr.gen++;
      state.cr.vars = []; state.cr.batchSel = new Map(); state.cr.batchRes = {}; state.cr.pendingSender = null;
      state.cr.productQ = ''; state.cr.titleRaw = false;
      if ($('cr-title-options')) $('cr-title-options').innerHTML = '';
      crResult(null); crAIReset();
      const note = el('div', { class: 'msg-vars cr-src' });
      if (d.foreign) {
        crClearSender();
        note.classList.add('foreign');
        note.append(el('strong', {}, `Anúncio de outro vendedor (${d.source_id})`), el('br'),
          el('span', {}, 'Copiamos só os dados do produto: categoria, ficha técnica e título. Fotos, descrição e garantia são dele e não foram copiadas — usar fotos e textos de outro vendedor vai contra as regras do Mercado Livre. Adicione as suas.'));
        if (Number(d.source_price) > 0) note.append(el('br'), el('span', { class: 'muted small' }, `Preço dele: ${crBrl(d.source_price)} (preenchido igual — ajuste o seu).`));
        note.append(el('br'), el('span', { class: 'muted small' }, 'Envio automático: desligado — configure as mensagens e a chave deste produto no passo 6. Dica: "✨ Sugerir nomes com IA" cria títulos seus a partir deste.'));
      } else {
        crFillSender(d.autosender);
        note.append(el('span', {}, `Copiado de ${d.source_id}. Mude o que precisar (título, preço, fotos) antes de publicar — anúncios idênticos concorrem entre si.`));
      }
      crSrcNote(note);
    });
  }

  function crSrcNote(node) {
    const box = $('cr-src-note');
    if (!box) return;
    box.innerHTML = '';
    box.classList.toggle('hidden', !node);
    if (node) box.appendChild(node);
  }

  // "MLB-123…", "MLB123…", a listing link, or a catalog link that names the
  // seller's offer (item_id / wid). Catalog (/p/) and product (MLBU) pages
  // group many listings, so they can't be copied directly.
  function crParseItemId(raw) {
    const s = String(raw || '').trim();
    if (!s) return { error: 'Cole o link ou o código do anúncio (ex.: MLB-1234567890).' };
    let txt = s; try { txt = decodeURIComponent(s); } catch { /* fica como veio */ }
    const up = txt.toUpperCase();
    let m = up.match(/(?:ITEM_ID[:=]|[?&#]WID=)\s*(ML[A-Z])-?(\d{5,})/);
    if (!m && !/\/P\/ML[A-Z]\d+/.test(up)) m = up.match(/(?:^|[^A-Z0-9])(ML[A-Z])-?(\d{5,})(?!\d)/);
    if (!m) {
      if (/\/P\/ML[A-Z]\d+/.test(up)) return { error: 'Esse é um link de página de catálogo (/p/…), que junta vários vendedores. Abra a oferta de um vendedor (o link com MLB-…) e cole aqui.' };
      if (/ML[A-Z]U\d+/.test(up)) return { error: 'Esse link é de uma página de produto (MLBU…), que pode ter vários anúncios. Abra um anúncio específico e cole o link dele.' };
      return { error: 'Não encontrei o código do anúncio (MLB…) nesse texto.' };
    }
    if (m[1] !== 'MLB') return { error: 'Só dá para copiar anúncios do Mercado Livre Brasil (códigos MLB…).' };
    return { id: 'MLB' + m[2] };
  }

  async function crCopyFromLink() {
    const p = crParseItemId($('cr-copy-url')?.value);
    if (p.error) { toast(p.error, 'warn', 7000); return; }
    const btn = $('btn-cr-copy-url'); if (btn) btn.disabled = true;
    try { await crLoadTemplate(p.id); } finally { if (btn) btn.disabled = false; }
  }

  function crRestore(saved) {
    if (state.cr.busy) { toast('Espere a validação/publicação em andamento terminar', 'warn'); return; }
    $('cr-restore')?.classList.add('hidden');
    crSelectCategory(saved.draft.category_id, [], saved.draft, () => {
      state.cr.gen++;
      state.cr.productQ = ''; state.cr.titleRaw = false; crAIReset(); crSrcNote(null);
      crFillSender(saved.autosender);
      crApplyBatchState(saved);
      // a batch cut short (closed tab) may have left new listings without their Auto Sender settings
      state.cr.senderSynced = saved.sender_synced !== false;
      if (!state.cr.senderSynced) setTimeout(async () => {
        const items = Object.values(state.cr.batchRes).filter(r => r.status === 'ok' && /^MLB\d+$/.test(String(r.id))).map(r => ({ id: r.id, title: r.title }));
        const sender = crCollectSender();
        if (!items.length || !(sender.enabled || sender.product_key || sender.messages.some(m => String(m).trim()))) { state.cr.senderSynced = true; return; }
        const res = await crSaveSender(items, sender);
        if (res !== 'fail') { toast(`Envio automático conferido nos ${items.length} anúncio(s) já criados por este rascunho`, 'ok', 5000); crSaveDraft(); }
        else toast('Não consegui salvar o envio automático dos anúncios já criados — confira em Anúncios', 'err', 8000);
      }, 0);
    });
  }

  // formats, prices, title variations, ticked/unticked rows and — so that a
  // reload can never publish them again — the listings already created
  function crApplyBatchState(saved) {
    const f = saved && saved.formats;
    if (f) {
      $('cr-fmt-classic').checked = !!f.classic?.on; $('cr-price').value = f.classic?.price ?? '';
      $('cr-fmt-premium').checked = !!f.premium?.on; $('cr-price-premium').value = f.premium?.price ?? '';
    }
    state.cr.vars = Array.isArray(saved?.title_vars) ? saved.title_vars.map(x => String(x ?? '')).slice(0, CR_MAX_VARS) : [];
    const sel = saved?.batch_sel && typeof saved.batch_sel === 'object' ? Object.entries(saved.batch_sel)
      : (Array.isArray(saved?.batch_off) ? saved.batch_off.map(k => [k, false]) : []);
    state.cr.batchSel = new Map(sel.map(([k, v]) => [String(k), !!v]));
    state.cr.batchRes = {};
    for (const [k, r] of Object.entries(saved?.batch_done || {})) {
      if (!r || !['ok', 'unknown'].includes(r.status)) continue;
      state.cr.batchRes[k] = { status: r.status, id: String(r.id || ''), permalink: String(r.permalink || ''), live: String(r.live || ''),
        title: String(r.title || ''), lt: String(r.lt || ''), price: Number(r.price) || 0,
        msg: r.status === 'unknown' ? 'sem resposta na última tentativa — confira em Anúncios se ele foi criado antes de tentar de novo' : '' };
    }
  }

  function crSaveDraft() {
    clearTimeout(state.cr.saveT);
    if (!state.cr.cat) return;
    const done = {}, sel = Object.fromEntries(state.cr.batchSel);
    for (const [k, r] of Object.entries(state.cr.batchRes)) {
      // a request in flight is saved as "no answer" (and unticked): if the tab
      // dies now, the listing may still have been created
      const st = r.status === 'publishing' ? 'unknown' : r.status;
      if (r.status === 'publishing') sel[k] = false;
      if (['ok', 'unknown'].includes(st)) done[k] = { status: st, id: r.id || '', permalink: r.permalink || '', live: r.live || '', title: r.title || '', lt: r.lt || '', price: r.price || 0 };
    }
    try {
      localStorage.setItem(CR_DRAFT_KEY, JSON.stringify({ saved_at: Date.now(), draft: crCollectDraft(), autosender: crCollectSender(),
        formats: { classic: { on: !!$('cr-fmt-classic')?.checked, price: $('cr-price')?.value || '' }, premium: { on: !!$('cr-fmt-premium')?.checked, price: $('cr-price-premium')?.value || '' } },
        title_vars: state.cr.vars, batch_sel: sel, batch_done: done, sender_synced: state.cr.senderSynced !== false }));
      const s = $('cr-draft-status'); if (s) s.textContent = `rascunho salvo ${new Date().toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}`;
    } catch { /* armazenamento cheio/indisponível */ }
  }
  function crAutosave() {
    clearTimeout(state.cr.saveT);
    state.cr.saveT = setTimeout(crSaveDraft, 800);
  }

  function crFormatsAll() {
    return CR_FMT.map(f => ({ ...f, on: !!$(f.check)?.checked, priceVal: crNum($(f.price)?.value) }));
  }
  function crFormatUI() {
    for (const f of crFormatsAll()) $(f.row)?.classList.toggle('off', !f.on);
  }

  // one fee lookup per category + price (cached; concurrent calls share it)
  async function crFeeAt(price) {
    const key = `${state.cr.cat?.id}|${Number(price).toFixed(2)}`;
    if (!state.cr.feeCache.has(key)) {
      const p = api(`/api/create/fees?price=${Number(price).toFixed(2)}&category_id=${encodeURIComponent(state.cr.cat?.id || '')}`);
      state.cr.feeCache.set(key, p);
      p.catch(() => state.cr.feeCache.delete(key));
    }
    return state.cr.feeCache.get(key);
  }

  async function crFees() {
    const box = $('cr-fees');
    if (!box) return;
    const seq = ++state.cr.feeSeq;
    const fm = crFormatsAll();
    const netBy = {};
    const lines = {};
    const me2 = $('cr-shipping')?.value === 'me2', dims = crPkgDims();
    let shipNote = '';
    if (state.cr.cat) {
      for (const f of fm) {
        if (!f.on || !(f.priceVal > 0)) continue;
        try {
          const x = (await crFeeAt(f.priceVal) || []).find(z => z.listing_type_id === f.lt);
          if (!x) { lines[f.lt] = 'tarifa não informada pelo ML'; continue; }
          const feeTxt = `Tarifa ${crBrl(x.fee)}${x.percentage ? ` (${String(x.percentage).replace('.', ',')}%${x.fixed_fee ? ' + ' + crBrl(x.fixed_fee) : ''})` : ''}`;
          // shipping (v6.37): what you pay when the shipping is free for the buyer
          let shipTxt = '', net = x.net, approx = false;
          if (me2) {
            const free = f.priceVal >= 79 || $('cr-free-ship')?.checked;
            if (!free) shipTxt = 'Frete pago pelo comprador';
            else if (!dims) shipTxt = 'Frete: informe as medidas do pacote';
            else {
              try {
                const q = await crShipAt(f.priceVal, f.lt, dims);
                shipTxt = `Frete ≈ ${crBrl(q.cost)}`; net = Math.round((x.net - q.cost) * 100) / 100; approx = true;
                if (q.logistic_label) shipNote = `Frete calculado pelo Mercado Livre (${q.logistic_label}) para um pacote de ${dims.replace(',', ' cm, ')} g.`;
              } catch (e) { shipTxt = `Frete não calculado (${e.message})`; }
            }
          } else if ($('cr-shipping')?.value) shipTxt = 'Sem frete pelo Mercado Livre';
          netBy[f.lt] = { price: f.priceVal, net, fee_net: x.net };
          lines[f.lt] = [feeTxt, shipTxt, `Você recebe ${approx ? '≈ ' : ''}${crBrl(net)}`].filter(Boolean).join(' · ');
        } catch (e) { lines[f.lt] = 'não consegui consultar a tarifa'; }
      }
    }
    if (seq !== state.cr.feeSeq) return; // a newer calculation is on its way
    state.cr.netBy = netBy;
    for (const f of fm) { const e = $(f.fee); if (e) e.textContent = lines[f.lt] || ''; }
    crMatchUI();
    box.innerHTML = '';
    if (Object.keys(lines).length) box.appendChild(el('div', {}, me2 ? 'Valores estimados pelo Mercado Livre, antes de impostos.' : 'Valores estimados pelo Mercado Livre, antes de impostos e frete.'));
    if (shipNote) box.appendChild(el('div', {}, shipNote));
    const nc = netBy.gold_special?.net, np = netBy.gold_pro?.net;
    if (nc != null && np != null) {
      const d = np - nc;
      box.appendChild(el('div', {}, Math.abs(d) < 0.01 ? 'Você recebe o mesmo valor nos dois formatos.'
        : `No Premium você recebe ${crBrl(Math.abs(d))} ${d > 0 ? 'a mais' : 'a menos'} por venda que no Clássico.`));
    }
    crRenderBatch();
  }

  // "= mesmo líquido do …" shows on a format when the other one has a price
  function crMatchUI() {
    const fm = crFormatsAll();
    $('btn-cr-match-net')?.classList.toggle('hidden', !(fm[0].priceVal > 0));
    $('btn-cr-match-classic')?.classList.toggle('hidden', !(fm[1].priceVal > 0));
  }
  // Price of one format that leaves the same net as the other. Fees are a
  // percentage plus, on cheap items, a fixed amount that disappears above a
  // price threshold — so the net jumps there. The net only grows with the
  // price, so after the estimate the cheapest price that reaches the target is
  // found by bisection between the last price that fell short and the first
  // that reached it, every point checked with Mercado Livre's own fee table.
  async function crMatchNet(to = 'premium') {
    if (!state.cr.cat) return;
    // from: the format with the price; dst: the one that gets a price
    const [from, dst] = to === 'classic' ? [CR_FMT[1], CR_FMT[0]] : [CR_FMT[0], CR_FMT[1]];
    const pc = crNum($(from.price)?.value);
    if (!(pc > 0)) { toast(`Informe primeiro o preço do ${from.name}`, 'warn'); return; }
    const btn = $(to === 'classic' ? 'btn-cr-match-classic' : 'btn-cr-match-net'), label = btn ? btn.textContent : '';
    if (btn) { btn.disabled = true; btn.textContent = 'Calculando…'; }
    try {
      const fc = (await crFeeAt(pc) || []).find(f => f.listing_type_id === from.lt);
      if (!fc) { toast(`O Mercado Livre não informou a tarifa do ${from.name}`, 'warn'); return; }
      // the shipping you pay counts too (below R$ 79 only if you offer free shipping)
      const me2 = $('cr-shipping')?.value === 'me2', freeAll = !!$('cr-free-ship')?.checked;
      let shipF = 0, ship = 0, shipKnown = true;
      if (me2) {
        // each format with its own quote (Mercado Livre may charge them differently)
        const [cf, cd] = await Promise.all([crShipCost(Math.max(pc, 79), from.lt), crShipCost(Math.max(pc, 79), dst.lt)]);
        if (cf == null || cd == null) shipKnown = false; else { shipF = cf; ship = cd; }
      }
      const paysAt = p => me2 && shipKnown && (p >= 79 || freeAll);
      const shipAt = p => paysAt(p) ? ship : 0;
      const target = Math.round((fc.net - (paysAt(pc) ? shipF : 0)) * 100) / 100, tried = [];
      const netAt = async p => { const fp = (await crFeeAt(p) || []).find(f => f.listing_type_id === dst.lt); if (fp) tried.push({ price: p, net: Math.round((fp.net - shipAt(p)) * 100) / 100 }); return fp ? { ...fp, net: Math.round((fp.net - shipAt(p)) * 100) / 100 } : null; };
      const reach = () => tried.filter(t => t.net >= target - 0.005).sort((a, b) => a.price - b.price)[0];
      const short = () => tried.filter(t => t.net < target - 0.005).sort((a, b) => b.price - a.price)[0];
      // first guess: the fee of the other format at the same price, solved for the target
      let pp = pc;
      {
        const f0 = (await crFeeAt(pc) || []).find(f => f.listing_type_id === dst.lt);
        const pct0 = (Number(f0?.percentage) || 0) / 100;
        if (f0 && pct0 > 0 && pct0 < 0.9) pp = Math.ceil((target + (Number(f0.fixed_fee) || 0) + shipAt(pc)) / (1 - pct0) * 100 - 1e-6) / 100;
      }
      // then one price that reaches the target and one that falls short, up or
      // down (the Clássico from a Premium comes out cheaper), going further each
      // round because the fee bands make the net jump
      for (let i = 0; i < 8 && pp > 0; i++) {
        const fp = await netAt(pp);
        if (!fp || (reach() && short())) break;
        const pct = Math.min(0.9, Math.max(0, (Number(fp.percentage) || 0) / 100));
        const up = fp.net < target - 0.005;
        const step = (Math.abs(target - fp.net) / (1 - pct) + 0.02) * 2 ** Math.max(0, i - 1);
        let next = Math.round((up ? pp + step : pp - step) * 100) / 100;
        if (next <= 0 || tried.some(t => Math.abs(t.price - next) < 0.005)) next = Math.round(pp * (up ? 1.1 : 0.9) * 100) / 100;
        if (next <= 0) break;
        pp = next;
      }
      let hi = reach(), lo = short();
      for (let i = 0; i < 14 && hi && lo && hi.price - lo.price > 0.011; i++) {
        const mid = Math.round((lo.price + hi.price) / 2 * 100) / 100;
        if (mid <= lo.price || mid >= hi.price) break;
        const fp = await netAt(mid);
        if (!fp) break;
        if (fp.net >= target - 0.005) hi = { price: mid, net: fp.net }; else lo = { price: mid, net: fp.net };
      }
      const pick = hi;
      if (!pick) { toast(`Não consegui calcular o preço do ${dst.name} — preencha à mão`, 'warn'); return; }
      $(dst.price).value = pick.price.toFixed(2);
      $(dst.check).checked = true;
      crFormatUI(); crShipUI();
      await crFees(); crOnEdit();
      const diff = pick.net - target;
      const extra = me2 && !shipKnown ? ' (sem o frete: faltam as medidas do pacote)' : me2 && (ship || shipF) ? ' (já descontado o frete)' : '';
      toast(Math.abs(diff) < 0.05
        ? `${dst.name} a ${crBrl(pick.price)}: você recebe ${crBrl(pick.net)}, igual ao ${from.name}${extra}`
        : `${dst.name} a ${crBrl(pick.price)}: você recebe ${crBrl(pick.net)} — ${crBrl(diff)} a mais que no ${from.name} (${crBrl(target)})${extra}. Por causa da faixa de tarifa do Mercado Livre, é o menor preço que não fica abaixo.`, 'ok', 8000);
    } catch (e) { toast(e.message, 'err'); }
    finally { if (btn) { btn.disabled = false; btn.textContent = label; } }
  }

  // ── títulos: principal + variações ──
  function crTitles() {
    const seen = new Set(), out = [];
    for (const t of [$('cr-title')?.value || '', ...state.cr.vars]) {
      const v = String(t || '').replace(/\s+/g, ' ').trim(), k = crFold(v);
      if (!v || seen.has(k)) continue;
      seen.add(k); out.push(v);
    }
    return out;
  }
  function crRenderVars() {
    const box = $('cr-title-vars');
    if (!box) return;
    box.innerHTML = '';
    const max = $('cr-title')?.maxLength > 0 ? $('cr-title').maxLength : 60;
    state.cr.vars.forEach((t, i) => {
      const row = el('div', { class: 'cr-var' });
      const inp = el('input', { class: 'cr-var-input', maxlength: String(max), placeholder: 'Outro jeito de chamar o mesmo produto', 'aria-label': `Variação de título ${i + 1}` });
      inp.value = t;
      const cnt = el('span', { class: 'muted small cr-var-count' }, `${t.length}/${max}`);
      inp.addEventListener('input', () => { state.cr.vars[i] = inp.value; cnt.textContent = `${inp.value.length}/${max}`; });
      row.append(inp, cnt, el('button', { class: 'icon-btn', title: 'Remover variação', 'aria-label': 'Remover variação',
        onclick: () => { state.cr.vars.splice(i, 1); crRenderVars(); crOnEdit(); } }, '✕'));
      box.appendChild(row);
    });
  }
  function crAddVar(text) {
    if (state.cr.vars.length >= CR_MAX_VARS) { toast(`Até ${CR_MAX_VARS} variações de título`, 'warn'); return false; }
    const t = String(text || '').trim();
    if (t && crTitles().some(x => crFold(x) === crFold(t))) { toast('Esse título já está na lista', 'warn'); return false; }
    state.cr.vars.push(t);
    crRenderVars(); crOnEdit();
    if (!t) $('cr-title-vars')?.querySelector('.cr-var:last-child input')?.focus();
    return true;
  }

  // ── lista de anúncios a criar: títulos × formatos ──
  const crKey = (lt, title) => `${lt}|${crFold(title)}`;
  const crIsMade = r => !!r && (r.status === 'ok' || r.status === 'unknown'); // created, or maybe created
  // formats that already have a listing created (or maybe created) from this draft
  function crMadeFormats() {
    const s = new Set();
    for (const r of Object.values(state.cr.batchRes)) if (crIsMade(r) && r.lt) s.add(r.lt);
    return s;
  }
  // Rows = titles × formats. A NEW row in a format that already has a listing
  // from this draft starts unticked (editing the title after a partial batch
  // must not silently create a second Clássico). Created rows stay listed —
  // even after their title changed — so they can't be forgotten or redone.
  function crVariants() {
    const fm = crFormatsAll().filter(f => f.on), out = [], seen = new Set(), made = crMadeFormats();
    for (const t of crTitles()) for (const f of fm) {
      const key = crKey(f.lt, t);
      seen.add(key);
      const res = state.cr.batchRes[key];
      const byDefault = !(made.has(f.lt) && !res);
      const on = state.cr.batchSel.has(key) ? state.cr.batchSel.get(key) : byDefault;
      out.push({ key, title: t, lt: f.lt, name: f.name, price: f.priceVal, on, res, heldBack: !byDefault && !state.cr.batchSel.has(key) });
    }
    for (const [key, res] of Object.entries(state.cr.batchRes)) {
      if (seen.has(key) || !crIsMade(res) || !res.lt) continue;
      const f = CR_FMT.find(x => x.lt === res.lt);
      out.push({ key, title: res.title || '(título anterior)', lt: res.lt, name: f ? f.name : res.lt, price: res.price || 0, on: res.status === 'ok', res, orphan: true });
    }
    return out;
  }
  // rows that a click on Validar / Publicar would send
  const crPending = all => all.filter(v => v.on && !v.orphan && v.res?.status !== 'ok');
  function crDupWarning(newRows) {
    const per = {};
    const add = (lt, key) => { (per[lt] = per[lt] || new Set()).add(key); };
    let fromMade = false;
    for (const [k, r] of Object.entries(state.cr.batchRes)) if (crIsMade(r) && r.lt) add(r.lt, k);
    for (const v of newRows) { if (per[v.lt] && !per[v.lt].has(v.key)) fromMade = true; add(v.lt, v.key); }
    const dup = CR_FMT.filter(f => (per[f.lt]?.size || 0) > 1).map(f => f.name);
    if (!dup.length) return '';
    const where = dup.length > 1 ? 'no mesmo formato (Clássico e Premium)' : `no ${dup[0]}`;
    return `Mais de um anúncio do mesmo produto ${where}${fromMade ? ', contando os que você já criou aqui' : ''}, mudando só o título: o Mercado Livre considera isso anúncio duplicado e pode desativá-los, mantendo só o de maior exposição. Já ter o mesmo produto em Clássico e em Premium costuma ser aceito, porque as condições de pagamento são diferentes.`;
  }
  function crBatchProblem(vs) {
    if (!crFormatsAll().some(f => f.on)) return 'Marque pelo menos um formato: Clássico ou Premium.';
    if (!vs.length) return 'Nenhum anúncio marcado na lista do passo 7.';
    if (vs.length > CR_MAX_BATCH) return `Máximo de ${CR_MAX_BATCH} anúncios por vez — desmarque ${vs.length - CR_MAX_BATCH} na lista do passo 7.`;
    const noPrice = [...new Set(vs.filter(v => !(v.price > 0)).map(v => v.name))];
    if (noPrice.length) return `Informe o preço do ${noPrice.join(' e do ')}.`;
    if (vs.some(v => v.title.length < 5)) return 'Cada título precisa ter pelo menos 5 letras.';
    const max = $('cr-title')?.maxLength > 0 ? $('cr-title').maxLength : 60;
    const long = vs.find(v => v.title.length > max);
    if (long) return `O título "${long.title.slice(0, 40)}…" passa de ${max} caracteres.`;
    return '';
  }
  function crErrText(res) {
    return (res?.errors || []).map(e => e.pt || e.message || e.code).filter(Boolean).slice(0, 2).join(' · ') || 'recusado pelo Mercado Livre';
  }
  function crStatusNode(res) {
    if (!res) return el('span', { class: 'muted' }, 'a criar');
    if (res.status === 'publishing') return el('span', { class: 'muted' }, 'publicando…');
    if (res.status === 'valid') return el('span', { class: 'cr-st-ok' }, '✓ validado');
    if (res.status === 'invalid') return el('span', { class: 'cr-st-err' }, '✗ ' + (res.msg || 'recusado'));
    if (res.status === 'error') return el('span', { class: 'cr-st-err' }, '✗ ' + (res.msg || 'erro'));
    if (res.status === 'unknown') return el('span', { class: 'cr-st-warn' }, '⚠ ' + (res.msg || 'sem resposta'));
    if (res.status === 'ok') {
      const s = el('span', { class: 'cr-st-ok' }, `✓ ${res.id}${res.live === 'paused' ? ' (pausado)' : ''} `);
      const href = crSafeUrl(res.permalink);
      if (href) s.appendChild(el('a', { href, target: '_blank', rel: 'noopener' }, 'abrir ↗'));
      return s;
    }
    return el('span');
  }
  // net for a row only if it was computed for this exact price
  function crNetFor(v) {
    const nb = state.cr.netBy[v.lt];
    return nb && v.price > 0 && Math.abs(nb.price - v.price) < 0.005 ? nb.net : null;
  }
  function crRenderBatch() {
    const box = $('cr-batch');
    if (!box) return;
    const all = crVariants(), live = all.filter(v => !v.orphan), pend = crPending(all);
    const nT = crTitles().length, nF = crFormatsAll().filter(f => f.on).length;
    const done = all.filter(v => v.res?.status === 'ok').length;
    const cnt = $('cr-batch-count');
    if (cnt) cnt.textContent = live.length > 1 || done ? `→ ${pend.length} anúncio(s) a criar${done ? ` · ${done} já criado(s)` : ''} (${nT} título${nT > 1 ? 's' : ''} × ${nF} formato${nF > 1 ? 's' : ''}) — confira a lista no passo 7.` : '';
    box.innerHTML = '';
    if (!all.length) { box.appendChild(el('div', { class: 'muted small' }, nF ? 'Escreva o título no passo 2.' : 'Marque pelo menos um formato (Clássico ou Premium) no passo 2.')); return; }
    const t = el('table', { class: 'table cr-batch-table' });
    const hr = el('tr');
    ['', 'Título', 'Formato', 'Preço', 'Você recebe', 'Situação'].forEach((h, i) => hr.appendChild(el('th', { class: i === 3 || i === 4 ? 'num' : '' }, h)));
    t.appendChild(el('thead', {}, hr));
    const tb = el('tbody');
    for (const v of all) {
      const res = v.res;
      const tr = el('tr', { class: (v.on ? '' : 'off') + (v.orphan ? ' orphan' : '') });
      const cb = el('input', { type: 'checkbox', 'aria-label': `Criar "${v.title}" no ${v.name}` });
      cb.checked = v.on;
      if (v.orphan || res?.status === 'ok' || res?.status === 'publishing' || state.cr.busy) cb.disabled = true;
      cb.addEventListener('change', () => { state.cr.batchSel.set(v.key, cb.checked); crRenderBatch(); crAutosave(); });
      const net = v.orphan ? null : crNetFor(v);
      let st = crStatusNode(res);
      if (!res && v.heldBack) st = el('span', { class: 'muted' }, `já existe um ${v.name} criado aqui — marque só se quiser outro`);
      tr.append(el('td', {}, cb), el('td', { class: 'cr-batch-title' }, v.title), el('td', {}, v.name),
        el('td', { class: 'num' }, v.price > 0 ? crBrl(v.price) : '—'),
        el('td', { class: 'num' }, net != null ? crBrl(net) : '—'),
        el('td', { class: 'cr-batch-st' }, st));
      tb.appendChild(tr);
    }
    t.appendChild(tb);
    box.appendChild(el('div', { class: 'table-wrap' }, t));
    if (pend.length > CR_MAX_BATCH) box.appendChild(el('div', { class: 'cr-warn err' }, `Máximo de ${CR_MAX_BATCH} anúncios por vez — desmarque ${pend.length - CR_MAX_BATCH}.`));
    const dup = crDupWarning(pend);
    if (dup) box.appendChild(el('div', { class: 'cr-warn' }, '⚠ ' + dup));
  }

  // only one of Validar / Publicar at a time, and nothing that changes the
  // starting point (another listing, reset, draft) while it runs
  function crBusyUI() {
    const b = state.cr.busy;
    ['btn-cr-publish', 'btn-cr-publish-paused', 'btn-cr-validate', 'btn-cr-reset', 'btn-cr-copy-url'].forEach(id => { const x = $(id); if (x) x.disabled = !!b; });
    const v = $('btn-cr-validate');
    if (v) v.textContent = b === 'validate' ? 'Validando…' : '✔ Validar no Mercado Livre';
    crRenderBatch();
  }

  // ── Fotos: redimensiona no navegador (máx. 1920 px, JPEG) e envia ao ML ──
  async function crResize(file) {
    const url = URL.createObjectURL(file);
    const kind = String(file.type || '').toLowerCase();
    try {
      const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i);
        i.onerror = () => rej(new Error(/heic|heif|tiff/.test(kind) ? 'o navegador não abre esse formato (HEIC/TIFF) — abra a foto no computador, salve como JPG e envie pelo botão de fotos' : 'não consegui abrir a imagem')); i.src = url; });
      let w = img.naturalWidth || img.width, h = img.naturalHeight || img.height;
      // v6.42: a drawing (SVG) has no size of its own (or a tiny one): it is drawn at 1200 px
      const vector = /svg/.test(kind);
      if (!(w > 0 && h > 0)) { w = 1200; h = 1200; }
      const small = !vector && Math.max(w, h) < 500;
      const scale = vector ? 1200 / Math.max(w, h) : Math.min(1, 1920 / Math.max(w, h));
      w = Math.round(w * scale); h = Math.round(h * scale);
      const c = document.createElement('canvas'); c.width = w; c.height = h;
      const ctx = c.getContext('2d');
      ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, w, h); // PNG transparente vira fundo branco
      ctx.drawImage(img, 0, 0, w, h);
      const blob = await new Promise(res => c.toBlob(res, 'image/jpeg', 0.9));
      return { blob, small };
    } finally { URL.revokeObjectURL(url); }
  }

  async function crAddPhotos(files) {
    const max = Math.min(10, state.cr.cat?.settings?.max_pictures_per_item || 10);
    const room = max - state.cr.pictures.length;
    if (room <= 0) { toast(`Máximo de ${max} fotos`, 'warn'); return; }
    const list = files.filter(f => /^image\//.test(f.type)).slice(0, room);
    if (!list.length) { toast('Escolha arquivos de imagem (JPG ou PNG)', 'warn'); return; }
    for (const f of list) {
      const slot = { id: '', url: '', uploading: true };
      state.cr.pictures.push(slot); crRenderPhotos();
      try {
        const { blob, small } = await crResize(f);
        if (small) toast(`"${f.name}" é pequena (menos de 500 px) — pode ficar sem zoom no anúncio`, 'warn', 5000);
        const fd = new FormData();
        fd.append('file', blob, (f.name || 'foto').replace(/\.[^.]+$/, '') + '.jpg');
        const r = await api('/api/create/picture', { method: 'POST', body: fd });
        slot.id = r.id; slot.url = r.url; slot.uploading = false;
      } catch (e) {
        state.cr.pictures.splice(state.cr.pictures.indexOf(slot), 1);
        toast(`Foto "${f.name}": ${e.message}`, 'err', 6000);
      }
      crRenderPhotos(); crAutosave();
    }
  }

  // v6.42: a photo by its link goes through the server and becomes a JPG here, like the
  // ones the assistant finds — any format the browser can draw (AVIF, SVG, GIF…)
  async function crAddPhotoUrl() {
    const url = prompt('Endereço (URL) da foto — precisa começar com https://');
    if (!url) return;
    const u = url.trim();
    if (!/^https:\/\/\S+$/i.test(u)) { toast('URL inválida', 'warn'); return; }
    if (state.cr.pictures.some(p => p.src === u || p.url === u)) { toast('Essa foto já está no anúncio', 'warn'); return; }
    await crImportPhotos([{ url: u, host: crHost(u), kind: 'other' }]);
  }

  function crRenderPhotos() {
    const box = $('cr-photos');
    if (!box) return;
    box.innerHTML = '';
    state.cr.pictures.forEach((p, i) => {
      const card = el('div', { class: 'cr-photo' + (i === 0 ? ' cover' : '') });
      if (p.uploading) card.appendChild(el('div', { class: 'cr-photo-wait' }, 'enviando…'));
      else card.appendChild(el('img', { src: p.url || '', alt: `foto ${i + 1}`, loading: 'lazy' }));
      if (i === 0) card.appendChild(el('span', { class: 'cr-cover-tag' }, 'capa'));
      const acts = el('div', { class: 'cr-photo-acts' });
      if (i > 0) acts.appendChild(el('button', { class: 'icon-btn', title: 'Mover para a esquerda', onclick: () => { const a = state.cr.pictures; [a[i - 1], a[i]] = [a[i], a[i - 1]]; crRenderPhotos(); crAutosave(); } }, '◀'));
      acts.appendChild(el('button', { class: 'icon-btn', title: 'Remover', onclick: () => { state.cr.pictures.splice(i, 1); crRenderPhotos(); crAutosave(); } }, '✕'));
      card.appendChild(acts);
      box.appendChild(card);
    });
    const c = $('cr-photo-count'); if (c) c.textContent = `${state.cr.pictures.filter(p => !p.uploading).length} foto(s)`;
  }

  function crResult(node) {
    const box = $('cr-result');
    if (!box) return;
    box.innerHTML = '';
    if (node) box.appendChild(node);
  }

  function crShowErrors(res) {
    const wrap = el('div', { class: 'test-result err' });
    wrap.appendChild(el('strong', {}, 'O Mercado Livre apontou problemas:'));
    const ul = el('ul', { class: 'cr-errors' });
    (res.errors || []).forEach(e => ul.appendChild(el('li', {}, e.pt || e.message || e.code)));
    wrap.appendChild(ul);
    (res.warnings || []).forEach(w => wrap.appendChild(el('div', { class: 'muted small' }, `Aviso: ${w.message}`)));
    return wrap;
  }

  function crLocalCheck(d) {
    if (!d.category_id) return 'Escolha a categoria.';
    if (d.title.length < 5) return 'Escreva o título (mínimo 5 letras).';
    if (!(d.price > 0)) return 'Informe o preço.';
    if (state.cr.pictures.some(p => p.uploading)) return 'Espere as fotos terminarem de enviar.';
    if (!d.pictures.length) return 'Adicione pelo menos uma foto.';
    const attrs = (state.cr.cat?.attributes || []).filter(a => !a.pkg);
    const missing = attrs.filter(a => crReq(a) && !d.attributes.some(x => x.id === a.id)).map(a => a.name);
    if (missing.length) return `Preencha: ${missing.join(', ')}.`;
    const naReq = attrs.filter(a => crReq(a) && d.attributes.some(x => x.id === a.id && String(x.value_id) === '-1')).map(a => a.name);
    if (naReq.length) return `O Mercado Livre não aceita "Não se aplica" em campo obrigatório: ${naReq.join(', ')}.`;
    if (d.shipping?.mode === 'me2' && (state.cr.cat?.attributes || []).some(a => a.pkg && a.required) && !crPkgDims()) return 'Preencha as medidas e o peso do pacote em "Entrega".';
    return '';
  }

  // Problems before sending anything: the shared data, then the list itself.
  function crPreCheck(base, all) {
    const pend = crPending(all);
    if (!pend.length && all.some(v => v.res?.status === 'ok')) return { done: true };
    return { prob: crLocalCheck(base) || crBatchProblem(pend), pend };
  }

  async function crValidate() {
    if (state.cr.busy) return false;
    clearTimeout(state.cr.feeT);
    const base = crCollectDraft();
    const pc = crPreCheck(base, crVariants());
    if (pc.done) { crResult(el('div', { class: 'test-result ok' }, 'Os anúncios marcados já foram criados.')); return true; }
    if (pc.prob) { crResult(el('div', { class: 'test-result err' }, pc.prob)); return false; }
    const vs = pc.pend;
    state.cr.busy = 'validate'; crBusyUI();
    const BR = state.cr.batchRes, gen = state.cr.gen;
    const warnings = new Set();
    try {
      for (let i = 0; i < vs.length; i++) {
        const v = vs[i];
        const r = await api('/api/create/validate', { method: 'POST', body: { draft: { ...base, title: v.title, listing_type_id: v.lt, price: v.price } } });
        if (gen !== state.cr.gen) return false; // the starting point changed meanwhile
        (r.warnings || []).forEach(w => w && w.message && warnings.add(w.message));
        // a validation never overwrites a listing that exists (or may exist)
        const cur = BR[v.key];
        if (!cur || ['valid', 'invalid', 'error'].includes(cur.status)) BR[v.key] = r.ok ? { status: 'valid' } : { status: 'invalid', msg: crErrText(r) };
        crRenderBatch();
        if (!r.ok) {
          // problems in the shared data (photos, technical sheet) repeat in every listing: stop at the first
          const node = crShowErrors(r);
          if (vs.length > 1) node.prepend(el('div', { class: 'small', style: 'margin-bottom:6px' }, `Problema em "${v.title}" (${v.name}) — ${i ? `${i} anterior(es) validado(s); ` : ''}corrija e valide de novo.`));
          crResult(node);
          return false;
        }
      }
      const ok = el('div', { class: 'test-result ok' }, vs.length > 1 ? `✓ Tudo certo — o Mercado Livre aceitaria os ${vs.length} anúncios.` : '✓ Tudo certo — o Mercado Livre aceitaria este anúncio.');
      warnings.forEach(w => ok.appendChild(el('div', { class: 'muted small' }, `Aviso: ${w}`)));
      crResult(ok);
      return true;
    } catch (e) { crResult(el('div', { class: 'test-result err' }, e.message)); return false; }
    finally { state.cr.busy = ''; crBusyUI(); }
  }

  // Did this failed call certainly NOT create the listing? Only an explicit
  // refusal counts; a lost answer or a server error may have come after
  // Mercado Livre created it — those become "sem resposta", never "retry".
  function crCertainFailure(e) {
    if (e.network || e.data?.uncertain || Number(e.data?.status) >= 500) return false;
    if (e.status === 429 || e.data?.status === 429 || e.status === 401) return true;
    return e.status >= 400 && e.status < 500 && !!e.data && (Array.isArray(e.data.errors) || e.data.ok === false);
  }

  async function crPublish(status) {
    if (state.cr.busy) return;
    clearTimeout(state.cr.feeT);
    await crFees(); // "você recebe" in the confirmation must match the prices on screen
    const base = crCollectDraft();
    const all = crVariants();
    const pc = crPreCheck(base, all);
    if (pc.done) { toast('Os anúncios marcados já foram criados', 'warn'); return; }
    if (pc.prob) { crResult(el('div', { class: 'test-result err' }, pc.prob)); return; }
    const vs = pc.pend;
    const sender = crCollectSender();
    const paused = status === 'paused';
    const node = el('div', { class: 'cr-confirm' });
    node.appendChild(el('p', {}, vs.length > 1 ? `Serão criados ${vs.length} anúncios:` : 'Será criado 1 anúncio:'));
    const ul = el('ul', { class: 'cr-confirm-list' });
    vs.forEach(v => { const n = crNetFor(v); ul.appendChild(el('li', {}, `${v.name} · ${crBrl(v.price)}${n != null ? ` (você recebe ~${crBrl(n)})` : ''} — "${v.title}"`)); });
    node.appendChild(ul);
    node.appendChild(el('p', {}, `Estoque: ${base.available_quantity} em cada. ${paused ? 'Criados PAUSADOS — você ativa quando quiser.' : 'Publicados ATIVOS — já podem receber vendas.'}`));
    node.appendChild(el('p', {}, sender.enabled ? 'Envio automático: LIGADO nos anúncios novos.' : 'Envio automático: desligado.'));
    const usesKey = sender.messages.some(m => String(m).includes('{key}'));
    if (sender.enabled && usesKey && sender.key_mode !== 'fixed')
      node.appendChild(el('p', { class: 'cr-warn' }, '🔑 Este produto usa estoque de chaves: os anúncios novos começam SEM chaves. Cadastre as chaves deles em "Chaves" antes de vender — sem chave, a venda não é atendida automaticamente (você é avisado).'));
    else if (sender.enabled && usesKey && !sender.product_key)
      node.appendChild(el('p', { class: 'cr-warn' }, '🔑 As mensagens usam {key}, mas a chave está vazia: nada será enviado aos compradores até você preencher a chave (no passo 6 ou depois, em Produtos).'));
    const dup = crDupWarning(vs);
    if (dup) node.appendChild(el('p', { class: 'cr-warn' }, '⚠ ' + dup));
    const unknown = vs.filter(v => v.res?.status === 'unknown').length;
    if (unknown) node.appendChild(el('p', { class: 'cr-warn' }, unknown === 1
      ? '⚠ Um deles ficou sem resposta na tentativa anterior e pode já ter sido criado. Confira em Anúncios antes de continuar.'
      : `⚠ ${unknown} deles ficaram sem resposta na tentativa anterior e podem já ter sido criados. Confira em Anúncios antes de continuar.`));
    const okLabel = paused ? (vs.length > 1 ? `Publicar ${vs.length} pausados` : 'Publicar pausado') : (vs.length > 1 ? `Publicar ${vs.length}` : 'Publicar');
    if (state.cr.busy || !await confirmNode(paused ? 'Publicar pausado' : 'Publicar agora', node, okLabel)) return;
    if (state.cr.busy) return;

    state.cr.busy = 'publish'; crBusyUI();
    const BR = state.cr.batchRes, gen = state.cr.gen; // a new starting point can't receive these results
    // everything confirmed stays chosen: a stop (pause, closed tab) can't "unpick" it later
    vs.forEach(v => state.cr.batchSel.set(v.key, true));
    const wantsSender = !!(sender.enabled || sender.product_key || sender.messages.some(m => String(m).trim()));
    if (wantsSender) state.cr.senderSynced = false;
    crResult(el('div', { class: 'muted small' }, vs.length > 1 ? `Publicando ${vs.length} anúncios no Mercado Livre, um de cada vez…` : 'Publicando no Mercado Livre…'));
    const created = [], failed = [];
    let stopped = '';
    try {
      for (let i = 0; i < vs.length; i++) {
        if (gen !== state.cr.gen) { stopped = 'Publicação interrompida: você começou outro anúncio.'; break; }
        const v = vs[i];
        const prevUnknown = BR[v.key]?.status === 'unknown' ? BR[v.key] : null;
        BR[v.key] = { status: 'publishing', title: v.title, lt: v.lt, price: v.price };
        crRenderBatch();
        crSaveDraft(); // saved as "no answer" while in flight: a closed tab can't lead to a blind resend
        try {
          // each listing carries its Auto Sender settings (a batch cut short still leaves every created one configured)
          const r = await api('/api/create/publish', { method: 'POST', body: { draft: { ...base, title: v.title, listing_type_id: v.lt, price: v.price }, status, ...(wantsSender ? { autosender: sender } : {}) } });
          BR[v.key] = { status: 'ok', id: r.id, permalink: r.permalink || '', live: r.status, warnings: r.warnings || [], title: v.title, lt: v.lt, price: v.price };
          created.push({ v, r });
        } catch (e) {
          if (crCertainFailure(e)) {
            const res = e.data && (e.data.errors || e.data.warnings) ? e.data : { errors: [{ message: e.message }] };
            BR[v.key] = prevUnknown || { status: 'error', msg: crErrText(res), res, title: v.title, lt: v.lt, price: v.price };
            if (e.status === 429 || e.data?.status === 429) stopped = 'O Mercado Livre pediu uma pausa (limite de requisições). Os que faltaram continuam marcados — publique de novo em alguns minutos.';
          } else {
            // maybe created: unticked, so a later "Publicar" doesn't resend it unless you tick it again
            BR[v.key] = { status: 'unknown', msg: 'sem resposta — confira em Anúncios se ele foi criado; só marque de novo se não foi', title: v.title, lt: v.lt, price: v.price };
            if (gen === state.cr.gen) state.cr.batchSel.set(v.key, false);
          }
          failed.push({ v, e });
        }
        if (gen === state.cr.gen) { crRenderBatch(); crSaveDraft(); } // created ones are saved at once: a reload can't redo them
        if (stopped) break;
        if (i < vs.length - 1) await new Promise(r => setTimeout(r, CR_GAP_MS));
      }
      // Auto Sender settings once more for all new listings in a single write —
      // reconciles any per-listing save lost to KV's eventual consistency
      let senderRes = '';
      if (created.length && wantsSender) senderRes = await crSaveSender(created.map(c => ({ id: c.r.id, title: c.v.title })), sender);
      else if (!created.length) state.cr.senderSynced = true;
      if (created.length) {
        toast(created.length > 1 ? `${created.length} anúncios publicados!` : 'Anúncio publicado!', 'ok');
        state.products = []; // força recarregar a lista com os anúncios novos
        api('/api/products').then(p => { state.products = p; crRenderCopyList(); }).catch(() => {});
      }
      if (gen !== state.cr.gen) { if (stopped) toast(`${stopped} ${created.length} criado(s) antes disso.`, 'warn', 8000); return; }
      crResult(crBatchResultNode(created, failed, stopped, senderRes, sender));
      if (!failed.length && !stopped && !crPending(crVariants()).length) localStorage.removeItem(CR_DRAFT_KEY);
      else crSaveDraft();
    } finally { state.cr.busy = ''; crBusyUI(); }
  }

  async function crSaveSender(items, sender) {
    try {
      await api('/api/create/sender_bulk', { method: 'POST', body: { items, autosender: sender } });
      state.cr.pendingSender = null;
      state.cr.senderSynced = true;
      return sender.enabled ? 'on' : 'saved';
    } catch (e) { state.cr.pendingSender = { items, sender }; return 'fail'; }
  }

  function crBatchResultNode(created, failed, stopped, senderRes, sender) {
    const box = el('div', { class: 'test-result ' + (failed.length || stopped || senderRes === 'fail' ? (created.length ? 'warn' : 'err') : 'ok') });
    if (created.length === 1 && !failed.length) {
      const r = created[0].r;
      box.append(el('strong', {}, `✓ Anúncio criado: ${r.id} (${r.status === 'paused' ? 'pausado' : 'ativo'})`), el('br'));
      const href = crSafeUrl(r.permalink);
      if (href) box.appendChild(el('a', { href, target: '_blank', rel: 'noopener' }, 'Abrir no Mercado Livre ↗'));
    } else if (created.length) {
      box.appendChild(el('strong', {}, `✓ ${created.length} anúncio(s) criado(s)`));
      const ul = el('ul', { class: 'cr-errors' });
      created.forEach(({ v, r }) => {
        const li = el('li', {}, `${r.id} · ${v.name} · ${crBrl(v.price)} — ${v.title} `);
        const href = crSafeUrl(r.permalink);
        if (href) li.appendChild(el('a', { href, target: '_blank', rel: 'noopener' }, 'abrir ↗'));
        ul.appendChild(li);
      });
      box.appendChild(ul);
    }
    const warns = new Set();
    created.forEach(({ r }) => (r.warnings || []).forEach(w => w && w.message && warns.add(w.message)));
    warns.forEach(w => box.appendChild(el('div', { class: 'small', style: 'color: var(--warning-text);margin-top:6px' }, `⚠ ${w}`)));
    if (senderRes === 'on') box.appendChild(el('div', { class: 'muted small', style: 'margin-top:6px' }, created.length > 1 ? 'Envio automático ativado nos anúncios novos.' : 'Envio automático ativado para este anúncio.'));
    if (senderRes === 'fail') {
      const w = el('div', { class: 'small', style: 'margin-top:8px' }, '⚠ Os anúncios foram criados, mas não consegui salvar o envio automático deles. ');
      w.appendChild(el('button', { class: 'btn ghost sm', onclick: async ev => {
        const b = ev.currentTarget; b.disabled = true;
        const p = state.cr.pendingSender;
        const res = p ? await crSaveSender(p.items, p.sender) : 'fail';
        if (res === 'fail') { b.disabled = false; toast('Ainda não consegui salvar — tente de novo em instantes', 'err'); }
        else { w.textContent = '✓ Envio automático salvo nos anúncios novos.'; }
      } }, 'Tentar de novo'));
      box.appendChild(w);
    }
    if (failed.length) {
      box.appendChild(el('div', { class: 'small', style: 'margin-top:8px' }, `${failed.length} não foi(ram) criado(s):`));
      const ul = el('ul', { class: 'cr-errors' });
      failed.forEach(({ v }) => ul.appendChild(el('li', {}, `${v.name} — "${v.title}": ${state.cr.batchRes[v.key]?.msg || 'erro'}`)));
      box.appendChild(ul);
    }
    if (stopped) box.appendChild(el('div', { class: 'small', style: 'margin-top:8px' }, stopped));
    void sender;
    return box;
  }

  async function crReset() {
    if (state.cr.busy) { toast('Espere a validação/publicação em andamento terminar', 'warn'); return; }
    if (!await confirm('Começar de novo', 'Apaga o rascunho atual deste navegador.', 'Apagar rascunho', true)) return;
    if (state.cr.busy) return;
    localStorage.removeItem(CR_DRAFT_KEY);
    state.cr.cat = null;
    crClearProduct();
    ['cr-predict-q', 'cr-copy-url'].forEach(id => { if ($(id)) $(id).value = ''; });
    crRenderVars(); crFormatUI(); crFees();
    $('cr-cat-info').textContent = ''; $('cr-predict-list').innerHTML = '';
    crShowForm(false);
  }

  function crAIBody(kind) {
    const d = crCollectDraft();
    const names = Object.fromEntries((state.cr.cat?.attributes || []).map(a => [a.id, a.name]));
    return { kind, name: d.title || ($('cr-predict-q')?.value || ''), category: state.cr.cat?.path || '',
      max_title_length: $('cr-title')?.maxLength || 60,
      attributes: d.attributes.map(a => ({ name: names[a.id] || a.id, value: a.value_name })),
      notes: ($('cr-ai-notes')?.value || '') };
  }

  // titles/description: cloud AIs answer now; the local agent through its queue (v6.37)
  async function crAIText(body, what) {
    let r = await api('/api/create/ai_text', { method: 'POST', body });
    const t0 = Date.now();
    for (let i = 0; r.pending && i < 140; i++) {
      crAIStatus(`${what}: a IA do seu computador está escrevendo… ${Math.round((Date.now() - t0) / 1000)}s${r.online === false ? ' (o agente não está conectado — espera até 10 min)' : ''}`);
      await new Promise(res => setTimeout(res, i < 10 ? 3000 : 5000));
      const x = await api('/api/create/ai_text', { method: 'POST', body: { ...body, job: r.job_id } });
      r = x.pending ? { ...r, pending: true } : x;
    }
    crAIStatus('');
    if (r.pending) throw new Error('A IA do seu computador não respondeu. Confira o agente em Configurações → IA.');
    if (r.error) throw new Error(r.error);
    return r;
  }

  async function crAIDesc() {
    const ta = $('cr-desc');
    if (ta.value.trim() && !await confirm('Substituir descrição', 'A IA vai escrever uma nova descrição no lugar da atual.', 'Substituir')) return;
    const btn = $('btn-cr-ai-desc'); btn.disabled = true; btn.textContent = '✨ Escrevendo…';
    try {
      let text = '';
      try { text = (await crAIText(crAIBody('description'), 'Descrição')).text || ''; }
      catch (e) {
        // the PC agent answers through the queue: same description, a little later (v6.35)
        if (!/agente/i.test(e.message) || !state.cr.cat) throw e;
        const g = await crAIGather(false).catch(() => state.cr.ai);
        const r = await crAIFill({ category_id: state.cr.cat.id, title: $('cr-title').value.trim(), fields: [], current: {}, known: crKnownMap(true), facts: crAIFacts(g), want_description: true,
          condition: crCond(), notes: $('cr-ai-notes')?.value || '' }, 'a descrição');
        crAIStatus('');
        if (!r.description) throw new Error(r.ai_error || 'a IA não devolveu uma descrição — tente de novo');
        text = r.description;
      }
      ta.value = text; crAutosave();
      toast('Descrição sugerida — revise antes de publicar', 'ok');
    } catch (e) { toast(e.message, 'err', 7000); }
    finally { btn.disabled = false; btn.textContent = '✨ Escrever com IA'; }
  }

  async function crAITitle() {
    const btn = $('btn-cr-ai-title'), label = btn.textContent;
    btn.disabled = true; btn.textContent = '✨ Pensando…';
    const box = $('cr-title-options'); box.innerHTML = '';
    try {
      const r = await crAIText({ ...crAIBody('title'), count: 5, avoid: crTitles() }, 'Nomes');
      const opts = (r.options || []).filter(o => !crTitles().some(t => crFold(t) === crFold(o)));
      if (!opts.length) { toast('A IA não trouxe nomes novos — tente de novo', 'warn'); return; }
      box.appendChild(el('div', { class: 'muted small' }, 'Sugestões da IA — revise antes de usar (ela pode errar):'));
      opts.forEach(o => {
        const row = el('div', { class: 'cr-sugg' });
        const use = el('button', { class: 'btn ghost sm' }, 'Usar como principal');
        use.addEventListener('click', () => { $('cr-title').value = o; state.cr.titleRaw = false; crTitleCount(); row.remove(); crOnEdit(); });
        const add = el('button', { class: 'btn dark sm' }, '+ Variação');
        add.addEventListener('click', () => { if (crAddVar(o)) row.remove(); });
        row.append(el('span', { class: 'cr-sugg-text' }, o), el('span', { class: 'muted small cr-var-count', title: 'Quantidade de caracteres (o Mercado Livre aceita até 60)' }, `${o.length}/${state.cr.cat?.settings?.max_title_length || 60}`), crTitleChip(o), use, add);
        box.appendChild(row);
      });
    } catch (e) { toast(e.message, 'err', 7000); }
    finally { btn.disabled = false; btn.textContent = label; }
  }

  // ════════════ CRIAR ANÚNCIO — ASSISTENTE COM IA (v6.35) ════════════
  // Fontes, nesta ordem: catálogo do Mercado Livre → a página que você colar
  // (ou o site do fabricante achado na busca) → busca na web → a IA, só para o
  // que faltar. Cada campo preenchido mostra de onde veio. Código de barras só
  // entra se aparecer numa fonte (o Worker confere o dígito verificador).
  const CR_AI0 = () => ({ research: null, pages: [], key: '', productId: '', productTitle: '', productHow: '', busy: false, cands: null, provider: '', skipCatalog: false, ask: null, identified: '', titleWas: '' });
  state.cr.ai = CR_AI0();
  const CR_SRC = { catalogo: ['catálogo ML', 'ok'], voce: ['você', 'ok'], titulo: ['do seu título', 'info'], pagina: ['página do produto', 'info'], web: ['web', 'info'],
    conhecimento: ['IA · confira', 'warn'], regra: ['confira', 'warn'], generico: ['genérico · troque se souber', 'warn'] };
  const CR_STORE_HOSTS = /(^|\.)(ebay|amazon|aliexpress|alibaba|shopee|magazineluiza|magalu|mercadolivre|mercadolibre|mlstatic|americanas|submarino|casasbahia|pontofrio|extra|kabum|shein|temu|olx|walmart|carrefour|netshoes|centauro|fastshop|zoom|buscape)\./i;
  const crHost = u => { try { return new URL(u).hostname.replace(/^www\./, '').toLowerCase(); } catch { return ''; } };
  function crGtinOk(s) {
    s = String(s || '').replace(/\D/g, '');
    if (![8, 12, 13, 14].includes(s.length) || /^0+$/.test(s)) return false;
    const d = [...s].map(Number), check = d.pop();
    let sum = 0; d.reverse().forEach((x, i) => { sum += x * (i % 2 === 0 ? 3 : 1); });
    return (10 - sum % 10) % 10 === check;
  }
  function crGtinsNear(text) {
    const out = [];
    for (const m of String(text || '').matchAll(/(ean|gtin|upc|c[oó]d(?:igo|\.)?\s*(?:de\s*)?barras|barcode|c[oó]digo universal)[^0-9]{0,24}(\d[\d -]{6,18}\d)/gi)) {
      const g = m[2].replace(/\D/g, ''); if (crGtinOk(g) && !out.includes(g)) out.push(g);
    }
    return out;
  }
  function crAIStatus(t, kind = '') { const s = $('cr-ai-status'); if (s) { s.textContent = t || ''; s.className = `small ${kind === 'err' ? 'opt-err' : 'muted'}`; } }
  // current value of one technical-sheet field (text, number or option name)
  function crAttrVal(id) {
    const inp = document.querySelector(`#cr-attrs-block [data-attr="${id}"]`);
    if (!inp) return '';
    if (inp.getAttribute('data-kind') === 'select') return inp.value ? (inp.selectedOptions[0]?.textContent || '') : '';
    return String(inp.value || '').trim();
  }
  const crAttrHas = id => !!crAttrVal(id);
  const crAttrAuto = id => !!document.querySelector(`#cr-attrs-block [data-src-for="${id}"]:not(.hidden)`);
  const crAttrSrc = id => document.querySelector(`#cr-attrs-block [data-src-for="${id}"]:not(.hidden)`)?.dataset.src || '';
  function crCurrentMap() { const m = {}; (state.cr.cat?.attributes || []).forEach(a => { const v = crAttrVal(a.id); if (v && !crAttrAuto(a.id)) m[a.id] = v; }); return m; }
  // the ficha as the AI reads it (name → value): yours only, or everything filled
  function crKnownMap(all) {
    const m = {};
    for (const a of state.cr.cat?.attributes || []) { if (a.pkg) continue; const v = crAttrVal(a.id); if (v && (all || !crAttrAuto(a.id)) && crAttrSrc(a.id) !== 'generico') m[a.name] = v; }
    return m;
  }
  function crClearField(id) { const inp = document.querySelector(`#cr-attrs-block [data-attr="${id}"]`); if (inp) inp.value = ''; crClearSrc(id); crReqEmptySoon(); }
  // the brand written in the title, when it is one of the category's brands — instant, no AI
  const CR_NOT_BRAND = /^(kit|pro|max|mini|plus|smart|ultra|super|top|new|novo|nova|digital|camera|led|usb|hd|full|preto|branco|original|premium|generic[oa]|outr[oa]s?|sem marca)$/;
  function crBrandFromTitle() {
    const a = (state.cr.cat?.attributes || []).find(x => x.id === 'BRAND');
    if (!a || !(a.values || []).length || crAttrHas('BRAND')) return '';
    const ft = crFold($('cr-title')?.value || '').replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
    const words = ft.split(' ').filter(Boolean);
    const set = new Set([...words, ...words.map((w, i) => (words[i + 1] ? w + words[i + 1] : '')).filter(Boolean)]);
    let best = null;
    for (const v of a.values) {
      const n = crFold(v.name).replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
      if (n.length < 2 || CR_NOT_BRAND.test(n)) continue;
      const nn = n.replace(/ /g, '');
      const hit = n.includes(' ') ? ` ${ft} `.includes(` ${n} `) || set.has(nn) : set.has(n);
      if (hit && (!best || nn.length > best.n.length)) best = { v, n: nn };
    }
    if (!best) return '';
    crApplyValue(a, { value_id: best.v.id, value_name: best.v.name, source: 'titulo', confidence: 'alta', note: 'A marca está no título que você escreveu.' }, false);
    state.cr.ai.titleBrand = best.v.name;
    return best.v.name;
  }

  // the product page, read here in the browser (the Worker only passes the HTML along)
  async function crReadPage(u) {
    const url = state.worker.replace(/\/$/, '') + `/api/create/fetch_page?url=${encodeURIComponent(u)}`;
    let r;
    try { r = await fetch(url, { headers: { 'X-Secret': state.secret } }); } catch (e) { throw new Error('Conexão falhou: ' + e.message); }
    const text = await r.text();
    if (!r.ok) { let d = {}; try { d = JSON.parse(text); } catch { /* texto */ } throw new Error(d.error || `HTTP ${r.status}`); }
    let final = u; try { final = decodeURIComponent((r.headers && r.headers.get && r.headers.get('X-Final-Url')) || '') || u; } catch { /* mantém */ }
    return crParsePage(text, final);
  }
  function crParsePage(html, url) {
    const doc = new DOMParser().parseFromString(String(html || ''), 'text/html');
    const abs = v => { try { return new URL(String(v || '').trim(), url).toString(); } catch { return ''; } };
    const clean = s => String(s ?? '').replace(/\s+/g, ' ').trim();
    const txt = v => typeof v === 'string' ? v : (v && typeof v === 'object' ? String(v.name || v['@value'] || v.value || '') : String(v ?? ''));
    const out = { url, domain: crHost(url), title: clean(doc.title).slice(0, 160), name: '', brand: '', model: '', mpn: '', gtins: [], images: [], specs: [], description: '', text: '' };
    const addImg = i => { const a = abs(i); if (/^https?:\/\//i.test(a) && !out.images.includes(a) && !/\.(svg|gif)(\?|$)/i.test(a) && !/sprite|logo|icon|pixel|placeholder|blank/i.test(a)) out.images.push(a); };
    const addG = g => { g = String(g || '').replace(/\D/g, ''); if (crGtinOk(g) && !out.gtins.includes(g)) out.gtins.push(g); };
    const prods = [];
    doc.querySelectorAll('script[type="application/ld+json"]').forEach(s => {
      let j; try { j = JSON.parse(s.textContent); } catch { return; }
      const walk = o => {
        if (!o || typeof o !== 'object') return;
        if (Array.isArray(o)) { o.forEach(walk); return; }
        if ([].concat(o['@type'] || []).some(t => /^(Product|ProductModel|IndividualProduct)$/i.test(String(t)))) prods.push(o);
        ['@graph', 'mainEntity', 'itemListElement', 'item', 'hasVariant'].forEach(k => { if (o[k]) walk(o[k]); });
      };
      walk(j);
    });
    const p = prods[0];
    if (p) {
      out.name = clean(txt(p.name)).slice(0, 160);
      out.brand = clean(txt(Array.isArray(p.brand) ? p.brand[0] : p.brand) || txt(p.manufacturer)).slice(0, 60);
      out.model = clean(txt(p.model)).slice(0, 80);
      out.mpn = clean(txt(p.mpn)).slice(0, 60);
      ['gtin13', 'gtin', 'gtin12', 'gtin14', 'gtin8'].forEach(k => addG(txt(p[k])));
      [].concat(p.image || []).forEach(x => addImg(typeof x === 'string' ? x : (x?.url || x?.contentUrl || '')));
      out.description = clean(txt(p.description)).slice(0, 1500);
      [].concat(p.additionalProperty || []).slice(0, 40).forEach(ap => { const k = clean(txt(ap?.name)), v = clean(`${txt(ap?.value)} ${ap?.unitText || ''}`); if (k && v) out.specs.push([k.slice(0, 60), v.slice(0, 120)]); });
      if (p.color) out.specs.push(['Cor', clean(txt(p.color)).slice(0, 60)]);
      for (const [k, n] of [['weight', 'Peso'], ['width', 'Largura'], ['height', 'Altura'], ['depth', 'Profundidade']]) {
        const w = p[k]; if (w) out.specs.push([n, clean(typeof w === 'object' ? `${w.value ?? ''} ${w.unitText || w.unitCode || ''}` : txt(w)).slice(0, 40)]);
      }
    }
    const meta = sel => [...doc.querySelectorAll(sel)].map(m => m.getAttribute('content') || '').filter(Boolean);
    if (!out.name) out.name = clean(meta('meta[property="og:title"]')[0] || out.title).slice(0, 160);
    if (!out.brand) out.brand = clean(meta('meta[property="product:brand"], meta[itemprop="brand"]')[0] || '').slice(0, 60);
    meta('meta[itemprop="gtin13"], meta[itemprop="gtin"], meta[property="product:ean"], meta[property="product:upc"]').forEach(addG);
    meta('meta[property="og:image"], meta[property="og:image:secure_url"], meta[itemprop="image"]').forEach(addImg);
    if (!out.description) out.description = clean(meta('meta[property="og:description"], meta[name="description"]')[0] || '').slice(0, 800);
    // spec tables and definition lists
    doc.querySelectorAll('tr').forEach(tr => {
      if (out.specs.length >= 60) return;
      const c = tr.querySelectorAll('th,td');
      if (c.length !== 2) return;
      const k = clean(c[0].textContent), v = clean(c[1].textContent);
      if (k && v && k.length <= 60 && v.length <= 160 && !out.specs.some(s => s[0] === k)) out.specs.push([k, v]);
    });
    doc.querySelectorAll('dt').forEach(dt => {
      if (out.specs.length >= 60) return;
      const dd = dt.nextElementSibling;
      if (!dd || dd.tagName !== 'DD') return;
      const k = clean(dt.textContent), v = clean(dd.textContent);
      if (k && v && k.length <= 60 && v.length <= 160 && !out.specs.some(s => s[0] === k)) out.specs.push([k, v]);
    });
    // big product photos only
    doc.querySelectorAll('img').forEach(img => {
      if (out.images.length >= 20) return;
      const w = Number(img.getAttribute('width')) || 0, h = Number(img.getAttribute('height')) || 0;
      const src = img.getAttribute('data-zoom-image') || img.getAttribute('data-large') || img.getAttribute('data-src') || img.getAttribute('src');
      if (Math.max(w, h) >= 500) addImg(src);
    });
    doc.querySelectorAll('script,style,noscript,nav,header,footer,aside').forEach(n => n.remove());
    const body = clean(doc.body?.textContent || '');
    out.text = body.slice(0, 3000);
    crGtinsNear(body.slice(0, 60000)).forEach(addG);
    out.images = out.images.slice(0, 20);
    return out;
  }

  // catalog + pages + web, kept while the product and the category don't change
  function crAIKey() {
    const ai = state.cr.ai;
    const title = ($('cr-title')?.value || $('cr-predict-q')?.value || '').trim();
    const typedGtin = ($('cr-ai-gtin')?.value || '').replace(/\D/g, '') || (crGtinOk(crAttrVal('GTIN')) ? crAttrVal('GTIN').replace(/\D/g, '') : '');
    const link = ($('cr-ai-url')?.value || '').trim();
    // the brand and model you typed (never what the AI guessed); the brand of your title is only a hint
    const myBrand = crAttrAuto('BRAND') ? '' : crAttrVal('BRAND');
    const brand = myBrand || ai.titleBrand || '';
    const model = crAttrAuto('MODEL') ? '' : crAttrVal('MODEL');
    return { title, typedGtin, link, brand, model, key: [state.cr.cat?.id, title, typedGtin, link, ai.productId, myBrand, model].join('|') };
  }
  async function crAIGather(force, { web = true } = {}) {
    const ai = state.cr.ai;
    const { title, typedGtin, link, brand, model, key } = crAIKey();
    if (!force && ai.research && ai.key === key) return ai;
    if (title.length < 3 && !typedGtin && !ai.productId) throw new Error('Escreva o título (ou o nome do produto) primeiro');
    crAIStatus('Procurando o produto no catálogo do Mercado Livre…');
    const prev = ai.research;
    const res = await api('/api/create/research', { method: 'POST', body: { title, gtin: typedGtin, category_id: state.cr.cat?.id || '', product_id: ai.productId || '',
      confirmed_title: ai.productTitle || '', product_how: ai.productHow || '', brand, model, web } });
    // you changed the title and it is no longer the product you had confirmed
    if (res.catalog?.mismatch) {
      crDropCatalogData(ai.productId);
      Object.assign(ai, { productId: '', productTitle: '', productHow: '', skipCatalog: false });
      toast(`O título mudou e não parece mais ser "${res.catalog.mismatch.name}" — confirme o produto de novo.`, 'warn', 8000);
    }
    // only the confirmed product was read this time: the last web search still holds
    if (!web && prev?.web && !res.web) {
      res.web = prev.web;
      for (const g of prev.gtins || []) if (g.source === 'web' && !(res.gtins || []).some(x => x.gtin === g.gtin)) (res.gtins = res.gtins || []).push(g);
    }
    // "não é este": no catalog for this product until you choose one
    if (ai.skipCatalog && !ai.productId && res.catalog) res.catalog.chosen = null;
    // found by the barcode you typed: that counts as confirmed
    if (res.catalog?.chosen && !ai.productId) Object.assign(ai, { productId: res.catalog.chosen.product_id, productTitle: title, productHow: res.catalog.chosen.how === 'gtin' ? 'gtin' : 'escolhido' });
    const pages = [];
    const urls = [...new Set([link, res.web?.manufacturer?.url].filter(u => /^https?:\/\//i.test(u || '')))].slice(0, 2);
    for (const u of urls) {
      crAIStatus(`Lendo a página ${crHost(u)}…`);
      try { pages.push(await crReadPage(u)); }
      catch (e) { if (u === link) toast(`Não consegui ler a página: ${e.message}`, 'warn', 7000); }
    }
    Object.assign(ai, { research: res, pages, key: crAIKey().key, cands: null });
    if (res.gtin_error) toast(res.gtin_error, 'warn', 8000);
    crAIRenderCands();
    return ai;
  }
  function crAIFacts(ai) {
    const r = ai.research || {};
    const gtins = [...(r.gtins || [])];
    for (const pg of ai.pages || []) for (const g of pg.gtins || []) if (!gtins.some(x => x.gtin === g)) gtins.push({ gtin: g, source: 'pagina', url: pg.url });
    return { catalog: r.catalog?.chosen || null, web: (r.web?.results || []).slice(0, 8), gtins,
      pages: (ai.pages || []).map(p => ({ url: p.url, domain: p.domain, name: p.name || p.title, brand: p.brand, model: p.model, mpn: p.mpn, gtins: p.gtins,
        specs: (p.specs || []).slice(0, 60), description: String(p.description || '').slice(0, 1500), text: String(p.text || '').slice(0, 3000) })) };
  }
  // v6.41: "É este o produto que você vai anunciar?" — the fill waits for your answer.
  // Resolves with the product id, '' (none of these) or null (cancelled).
  function crAskProduct() {
    const ai = state.cr.ai, box = $('cr-ai-cands');
    const list = (ai.research?.catalog?.candidates || []).slice(0, 4);
    if (!box || !list.length) return Promise.resolve('');
    return new Promise(resolve => {
      const done = v => { if (ai.ask !== done) return; ai.ask = null; box.innerHTML = ''; resolve(v); };
      ai.ask = done;
      box.innerHTML = '';
      const card = el('div', { class: 'cr-ai-ask' },
        el('strong', {}, 'É este o produto que você vai anunciar?'),
        el('div', { class: 'muted small' }, 'Achei no catálogo do Mercado Livre. Se for, a ficha e as fotos oficiais do catálogo entram no anúncio. Se não for nenhum, a IA preenche sem o catálogo.'));
      list.forEach(c => {
        const row = el('div', { class: 'cr-ai-cand' });
        if (/^https:\/\//.test(c.picture)) row.appendChild(el('img', { src: c.picture, alt: '', loading: 'lazy' }));
        row.append(el('span', { class: 'cr-ai-cand-name' }, c.name, c.facts ? el('span', { class: 'muted small' }, ` · ${c.facts}`) : ''),
          el('button', { class: 'btn green sm', type: 'button', onclick: () => done(c.product_id) }, 'É este'));
        card.appendChild(row);
      });
      card.appendChild(el('div', { class: 'toolbar', style: 'margin-top:8px' },
        el('button', { class: 'btn ghost sm', type: 'button', 'data-cr-none': '1', onclick: () => done('') }, 'Nenhum destes — preencher sem o catálogo')));
      box.appendChild(card);
      try { card.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch { /* sem rolagem */ }
    });
  }
  // the catalog product in use (with "não é este"), or the options when nothing was confirmed
  function crAIRenderCands() {
    const box = $('cr-ai-cands'); if (!box) return;
    const ai = state.cr.ai;
    if (ai.ask) return; // the question is on screen
    box.innerHTML = '';
    const r = ai.research; if (!r) return;
    const ch = r.catalog?.chosen;
    if (ch) {
      box.appendChild(el('div', { class: 'cr-ai-match' }, el('span', { class: 'cr-src ok' }, ch.how === 'gtin' ? 'catálogo ML · pelo código de barras' : 'catálogo ML · você confirmou'),
        el('span', {}, ` ${ch.name}${ch.min_price ? ` · menor preço no catálogo ${crBrl(ch.min_price)} (${ch.offers} vendedor(es))` : ''} `),
        el('button', { class: 'btn ghost sm', type: 'button', onclick: crNotThisProduct }, 'não é este')));
      return;
    }
    const list = (r.catalog?.candidates || []).slice(0, 4);
    if (ai.skipCatalog) {
      box.appendChild(el('div', { class: 'muted small' }, 'Sem o catálogo do Mercado Livre: você disse que não é nenhum dos produtos que achei. ',
        list.length ? el('button', { class: 'btn ghost sm', type: 'button', onclick: () => { Object.assign(ai, { skipCatalog: false, research: null, key: '' }); box.innerHTML = ''; toast('Ok — clique em "Preencher tudo com IA" para escolher de novo.', 'ok'); } }, 'ver de novo') : ''));
      return;
    }
    if (!list.length) { box.appendChild(el('div', { class: 'muted small' }, 'Não achei este produto no catálogo do Mercado Livre — a ficha vem do seu título, da página do produto e da web.')); return; }
    box.appendChild(el('div', { class: 'muted small' }, 'Achei estes produtos no catálogo do Mercado Livre. Se um deles for o seu, escolha para puxar a ficha oficial:'));
    list.forEach(c => {
      const row = el('div', { class: 'cr-ai-cand' });
      if (/^https:\/\//.test(c.picture)) row.appendChild(el('img', { src: c.picture, alt: '', loading: 'lazy' }));
      row.append(el('span', { class: 'cr-ai-cand-name' }, c.name, c.facts ? el('span', { class: 'muted small' }, ` · ${c.facts}`) : ''),
        el('button', { class: 'btn dark sm', type: 'button', onclick: () => { Object.assign(ai, { productId: c.product_id, productTitle: ($('cr-title')?.value || '').trim(), productHow: 'escolhido', skipCatalog: false }); crAIFillAll(); } }, 'É este'));
      box.appendChild(row);
    });
  }
  // the catalog product was not yours: its data and photos leave the form
  function crDropCatalogData(pid) {
    const before = state.cr.pictures.length;
    state.cr.pictures = state.cr.pictures.filter(p => !(p.kind === 'catalog' && (!pid || p.pid === pid)));
    if (state.cr.pictures.length !== before) crRenderPhotos();
    document.querySelectorAll('#cr-attrs-block .cr-src[data-src="catalogo"]:not(.hidden)').forEach(b => crClearField(b.getAttribute('data-src-for')));
    crBrandFromTitle(); // the brand you wrote in the title still holds
    state.cr.market = null; crMarketRender();
  }
  function crNotThisProduct() {
    const ai = state.cr.ai;
    crDropCatalogData(ai.productId);
    Object.assign(ai, { productId: '', productTitle: '', productHow: '', research: null, key: '', skipCatalog: true });
    crAIRenderCands();
    const box = $('cr-ai-cands'); if (box) box.innerHTML = '';
    toast('Ok — sem o catálogo. O que veio dele (ficha e fotos) saiu do formulário. Clique em "Preencher tudo com IA" de novo.', 'ok', 8000);
    crOnEdit(); crAutosave();
  }

  // put one value in its field; returns true when something was filled
  function crApplyValue(a, v, force) { const ok = crApplyValue0(a, v, force); if (ok) crReqEmptySoon(); return ok; }
  function crApplyValue0(a, v, force) {
    const inp = document.querySelector(`#cr-attrs-block [data-attr="${a.id}"]`);
    if (!inp || !v) return false;
    if (!force && crAttrHas(a.id) && !crAttrAuto(a.id)) return false;
    const kind = inp.getAttribute('data-kind');
    if (kind === 'select') {
      if (v.na) {
        if (![...inp.options].some(o => o.value === '-1')) inp.appendChild(el('option', { value: '-1' }, 'Não se aplica'));
        inp.value = '-1';
      } else {
        const opt = [...inp.options].find(o => (v.value_id && o.value === String(v.value_id)) || (v.value_name && crFold(o.textContent) === crFold(v.value_name)));
        if (!opt) return false;
        inp.value = opt.value;
      }
    } else if (kind === 'num') {
      if (v.na) return false;
      const m = String(v.value_name || '').match(/^(-?[\d.]+)\s*(.*)$/);
      if (!m) return false;
      inp.value = m[1];
      const u = document.querySelector(`[data-unit-for="${a.id}"]`);
      if (u && m[2] && [...u.options].some(o => o.value === m[2])) u.value = m[2];
    } else {
      inp.value = v.na ? 'N/A' : String(v.value_name || '');
      if (!inp.value) return false;
    }
    crMarkSrc(a.id, v);
    return true;
  }
  function crMarkSrc(id, v) {
    const b = document.querySelector(`#cr-attrs-block [data-src-for="${id}"]`);
    if (!b) return;
    const [label, cls] = CR_SRC[v.source] || CR_SRC.conhecimento;
    const low = v.confidence === 'baixa' && cls === 'ok' ? 'warn' : (v.confidence === 'baixa' ? 'warn' : cls);
    b.textContent = v.na ? `${label} · não se aplica` : label + (v.confidence === 'baixa' && !/confira|troque/.test(label) ? ' · confira' : '');
    b.className = `cr-src ${low}`;
    b.dataset.src = CR_SRC[v.source] ? v.source : 'conhecimento';
    b.title = [v.note, v.url ? `Fonte: ${v.url}` : '', v.confidence ? `Certeza: ${v.confidence}` : ''].filter(Boolean).join('\n');
  }
  function crClearSrc(id) { const b = document.querySelector(`#cr-attrs-block [data-src-for="${id}"]`); if (b) { b.className = 'cr-src hidden'; b.textContent = ''; b.title = ''; delete b.dataset.src; } }
  // the answer of /api/create/ai_fill on the form
  function crApplyAI(r, { force = false, only = null } = {}) {
    const attrs = state.cr.cat?.attributes || [];
    let n = 0;
    const gtinFilled = () => crAttrHas('GTIN');
    for (const [id, v] of Object.entries(r.values || {})) {
      if (only && id !== only) continue;
      if (id === 'EMPTY_GTIN_REASON' && gtinFilled()) continue;
      // a generic value only goes into an EMPTY field (never over the brand of your title, the catalog's or the AI's)
      if (v.source === 'generico' && crAttrHas(id) && crAttrSrc(id) !== 'generico') continue;
      const a = attrs.find(x => x.id === id);
      if (a && crApplyValue(a, v, force || crAttrAuto(id))) n++;
    }
    // a barcode arrived: the automatic "no barcode" reason goes away
    if (gtinFilled() && crAttrAuto('EMPTY_GTIN_REASON')) { const s = document.querySelector('#cr-attrs-block [data-attr="EMPTY_GTIN_REASON"]'); if (s) s.value = ''; crClearSrc('EMPTY_GTIN_REASON'); }
    // the title: empty, or still the words you typed to find the category → the AI's title
    if (r.title && !only) {
      const t = $('cr-title');
      if (t && (!t.value.trim() || state.cr.titleRaw)) {
        const was = t.value.trim(), ai = state.cr.ai, keepKey = ai.key === crAIKey().key;
        t.value = r.title.slice(0, t.maxLength > 0 ? t.maxLength : 60); crTitleCount(); n++;
        state.cr.titleRaw = false;
        if (was && crFold(was) !== crFold(t.value)) ai.titleWas = was;
        // the same product with a better name: the research (and the confirmed product) still hold
        if (keepKey) ai.key = crAIKey().key;
        if (ai.productId && crFold(ai.productTitle) === crFold(was)) ai.productTitle = t.value;
      }
    }
    if (r.description && !only) { const d = $('cr-desc'); if (d && !d.value.trim()) { d.value = r.description; n++; } }
    if (r.identified) state.cr.ai.identified = r.identified;
    state.cr.ai.lastRejected = r.rejected || [];
    return n;
  }
  async function crAIPoll(jobId, what = 'o resto') {
    const t0 = Date.now();
    for (let i = 0; i < 160; i++) {
      crAIStatus(`A IA do seu computador está escrevendo ${what}… ${Math.round((Date.now() - t0) / 1000)}s`);
      await new Promise(res => setTimeout(res, i < 15 ? 2000 : 4000));
      const r = await api(`/api/create/ai_fill?job=${encodeURIComponent(jobId)}`);
      if (!r.pending) return r;
    }
    return { done: true, ai_error: 'A IA do seu PC demorou demais.' };
  }
  async function crAIFill(body, what) {
    let r = await api('/api/create/ai_fill', { method: 'POST', body });
    state.cr.ai.provider = r.provider || state.cr.ai.provider;
    if (r.fallback) toast('O computador da IA está desligado — a IA reserva (plano B) respondeu.', 'warn', 6000);
    if (r.pending) {
      const pre = r;
      crApplyAI(pre, { force: false, only: body.fields?.length === 1 ? body.fields[0] : null });
      const late = await crAIPoll(r.job_id, what);
      r = { ...late, values: { ...(late.values || {}) } };
      for (const [k, v] of Object.entries(pre.values || {})) if (!r.values[k] || v.source !== 'regra') r.values[k] = v;
      if (r.values.GTIN && r.values.EMPTY_GTIN_REASON?.source === 'regra') delete r.values.EMPTY_GTIN_REASON;
    }
    return r;
  }

  async function crAIFillAll() {
    const ai = state.cr.ai, cat = state.cr.cat;
    if (!cat) { toast('Escolha a categoria primeiro', 'warn'); return; }
    if (ai.busy) return;
    const btn = $('btn-cr-ai-all'), gen = state.cr.gen;
    const stale = () => gen !== state.cr.gen || state.cr.ai !== ai; // another product started meanwhile
    ai.busy = true; if (btn) { btn.disabled = true; btn.textContent = '✨ Preenchendo…'; }
    $('cr-ai-summary').innerHTML = '';
    try {
      crBrandFromTitle();
      let g = await crAIGather(false);
      if (stale()) return;
      // a catalog product only enters when you say it is yours
      if (!g.research?.catalog?.chosen && !ai.skipCatalog && (g.research?.catalog?.candidates || []).length) {
        crAIStatus('Confirme abaixo qual é o produto para continuar…');
        const pick = await crAskProduct();
        if (pick === null || stale()) return;
        if (pick) {
          Object.assign(ai, { productId: pick, productTitle: ($('cr-title')?.value || '').trim(), productHow: 'escolhido', skipCatalog: false });
          g = await crAIGather(true, { web: false });
          if (stale()) return;
        } else { ai.skipCatalog = true; crAIRenderCands(); }
      }
      // 1) the ficha (what Mercado Livre requires + the main characteristics) and the title
      const title = $('cr-title').value.trim();
      const fields = (cat.attributes || []).filter(a => !a.pkg && (!crAttrHas(a.id) || crAttrAuto(a.id))).map(a => a.id);
      crAIStatus('Preenchendo a ficha técnica…');
      const r = await crAIFill({ category_id: cat.id, title: title || ($('cr-predict-q')?.value || ''), fields, current: crCurrentMap(), known: crKnownMap(false),
        facts: crAIFacts(g), want_title: !title || state.cr.titleRaw, want_description: false, scope: 'essential', condition: crCond(), notes: $('cr-ai-notes')?.value || '' }, 'a ficha técnica');
      if (stale()) return;
      crApplyAI(r);
      // what was filled in "Mais características" must be visible to be checked
      const more = $('cr-attrs-more')?.closest('details');
      if (more && more.querySelector('.cr-src:not(.hidden)')) more.open = true;
      if (r.ai_error) toast(`IA: ${r.ai_error}`, 'warn', 9000);
      crOnEdit();
      // 2) photos (the confirmed catalog product's and the maker's) while 3) the description is written
      const photosP = (async () => {
        if (state.cr.pictures.length) return { photos: 0, cands: [] };
        const cands = await crPhotoCandidates();
        const max = Math.min(10, cat.settings?.max_pictures_per_item || 10);
        const pick = cands.filter(c => c.safe && !c.small).slice(0, Math.min(6, max));
        const photos = pick.length && !stale() ? await crImportPhotos(pick) : 0;
        if (cands.length > pick.length && !stale()) crPhotoFinderRender(cands);
        return { photos, cands };
      })().catch(e => ({ photos: 0, cands: [], err: e.message }));
      let d = null;
      if (!$('cr-desc').value.trim() && !(r.ai_error && !Object.keys(r.values || {}).length)) {
        d = await crAIFill({ category_id: cat.id, title: $('cr-title').value.trim(), fields: [], current: {}, known: crKnownMap(true), facts: crAIFacts(g),
          want_description: true, condition: crCond(), notes: $('cr-ai-notes')?.value || '' }, 'a descrição').catch(e => ({ ai_error: e.message }));
        if (stale()) return;
        if (d.description && !$('cr-desc').value.trim()) $('cr-desc').value = d.description;
        if (d.identified && !ai.identified) ai.identified = d.identified;
      }
      crAIStatus('Terminando as fotos…');
      const ph = await photosP;
      if (stale()) return;
      crMarketLoad();
      crAISummary(r, ph.photos, ph.cands, d);
      crAIStatus('');
    } catch (e) { if (!stale()) { crAIStatus(e.message, 'err'); toast(e.message, 'err', 8000); } }
    finally {
      ai.busy = false; if (btn) { btn.disabled = false; btn.textContent = '✨ Preencher tudo com IA'; }
      if (!stale()) { crOnEdit(); crAutosave(); }
    }
  }
  function crAISummary(r, photos, cands, d) {
    const box = $('cr-ai-summary'); if (!box) return;
    box.innerHTML = '';
    const ai = state.cr.ai;
    const by = {};
    for (const a of state.cr.cat?.attributes || []) { const s = crAttrAuto(a.id) && crAttrSrc(a.id); if (s && !(a.id === 'EMPTY_GTIN_REASON' && s === 'regra')) by[s] = (by[s] || 0) + 1; }
    const parts = [];
    if (by.catalogo) parts.push(`${by.catalogo} do catálogo do ML`);
    if (by.titulo) parts.push(`${by.titulo} do seu título`);
    if (by.pagina) parts.push(`${by.pagina} da página do produto`);
    if (by.web) parts.push(`${by.web} da web`);
    if (by.conhecimento) parts.push(`${by.conhecimento} pela IA (amarelos: confira)`);
    if (by.voce) parts.push(`${by.voce} do que você digitou`);
    const lines = [];
    if (ai.identified) lines.push(`✓ A IA entendeu que o produto é: ${ai.identified}. Se não for, corrija o título e clique em Preencher de novo.`);
    lines.push(`✓ Campos preenchidos: ${parts.length ? parts.join(', ') : 'nenhum'}.`);
    if (by.generico) lines.push(`${by.generico} campo(s) obrigatório(s) sem dado em nenhuma fonte ficaram com um valor genérico (amarelo) — o Mercado Livre exige; troque se souber o certo.`);
    if (ai.titleWas) lines.push(`✓ Título: trocado pela sugestão da IA (você tinha escrito "${ai.titleWas}").`);
    if (photos) lines.push(`✓ ${photos} foto(s) adicionada(s) do ${ai.research?.catalog?.chosen ? 'catálogo e do fabricante' : 'site do fabricante'}.`);
    else if ((cands || []).length) lines.push('Fotos: escolha abaixo, em "Fotos" (as de lojas e de outros sites não entram sozinhas).');
    else if (!state.cr.pictures.length) lines.push(ai.research?.search_enabled ? 'Fotos: não achei fotos do fabricante — adicione as suas.' : 'Fotos: sem a busca na web não dá para procurar fotos — adicione as suas.');
    if (d?.description) lines.push('✓ Descrição escrita — revise antes de publicar.');
    else if (d?.ai_error) lines.push(`A descrição não foi escrita: ${d.ai_error}`);
    if ((r.rejected || []).length) lines.push(`Descartei: ${r.rejected.map(x => `${x.name} (${x.reason})`).join('; ')}.`);
    if (r.ai_error) lines.push(`A IA não preencheu: ${r.ai_error}`);
    const missing = (state.cr.cat?.attributes || []).filter(a => crReq(a) && !a.pkg && !crAttrHas(a.id)).map(a => a.name);
    if (missing.length) lines.push(`Falta preencher à mão (obrigatório): ${missing.join(', ')}.`);
    const blank = (state.cr.cat?.attributes || []).filter(a => !a.pkg && !crReq(a) && !crAttrHas(a.id) && a.id !== 'EMPTY_GTIN_REASON').length;
    if (blank) lines.push(`${blank} característica(s) opcional(is) ficaram em branco — o Mercado Livre não exige. Para a IA tentar essas também, use "✨ Preencher a ficha com IA" no passo 4.`);
    if (ai.research && !ai.research.search_enabled) lines.push('Dica: com a busca na web ligada (grátis, em Configurações), a IA confere as especificações na internet antes de preencher.');
    lines.forEach(l => box.appendChild(el('div', { class: /^✓/.test(l) ? '' : 'muted' }, l)));
  }
  async function crAIFillAttrs() {
    const ai = state.cr.ai, cat = state.cr.cat;
    if (!cat) { toast('Escolha a categoria primeiro', 'warn'); return; }
    if (ai.busy) { toast('A IA já está preenchendo — espere terminar', 'warn'); return; }
    const btn = $('btn-cr-ai-attrs'), st = $('cr-attrs-status');
    const fields = (cat.attributes || []).filter(a => !a.pkg && (!crAttrHas(a.id) || crAttrAuto(a.id))).map(a => a.id);
    if (!fields.length) { if (st) st.textContent = 'A ficha já está toda preenchida.'; return; }
    ai.busy = true; if (btn) { btn.disabled = true; btn.textContent = '✨ Preenchendo…'; }
    if (st) { st.className = 'small cr-attrs-status muted'; st.textContent = 'Procurando o produto e preenchendo a ficha…'; }
    try {
      const g = await crAIGather(false);
      const r = await crAIFill({ category_id: cat.id, title: $('cr-title').value.trim() || ($('cr-predict-q')?.value || ''), fields, current: crCurrentMap(), known: crKnownMap(false),
        facts: crAIFacts(g), want_title: false, want_description: false, scope: 'all', condition: crCond(), notes: $('cr-ai-notes')?.value || '' }, 'a ficha técnica');
      const n = crApplyAI(r);
      const more = $('cr-attrs-more')?.closest('details');
      if (more && more.querySelector('.cr-src:not(.hidden)')) more.open = true;
      const missing = (cat.attributes || []).filter(a => crReq(a) && !a.pkg && !crAttrHas(a.id)).map(a => a.name);
      const parts = [n ? `✓ ${n} campo(s) preenchido(s) — os amarelos vieram da IA: confira.` : 'Nenhum campo novo preenchido.'];
      if (r.ai_error) parts.push(`A IA não respondeu: ${r.ai_error}`);
      if (missing.length) parts.push(`Falta à mão: ${missing.join(', ')}.`);
      if (st) { st.className = `small cr-attrs-status ${n ? '' : 'muted'}`; st.textContent = parts.join(' '); }
      crAIStatus('');
    } catch (e) { if (st) { st.className = 'small cr-attrs-status err'; st.textContent = e.message; } crAIStatus(''); }
    finally { ai.busy = false; if (btn) { btn.disabled = false; btn.textContent = '✨ Preencher a ficha com IA'; } crOnEdit(); crAutosave(); }
  }

  async function crAIOne(id, btn) {
    const cat = state.cr.cat; if (!cat) return;
    const label = btn.textContent; btn.disabled = true; btn.textContent = '…';
    try {
      const g = await crAIGather(false);
      const r = await crAIFill({ category_id: cat.id, title: $('cr-title').value.trim() || ($('cr-predict-q')?.value || ''), fields: [id], current: {}, known: crKnownMap(true),
        facts: crAIFacts(g), condition: crCond() }, 'este campo');
      const n = crApplyAI(r, { force: true, only: id });
      const rej = (r.rejected || []).find(x => x.id === id);
      if (!n) toast(rej ? `Não preenchi: ${rej.reason}` : r.ai_error ? `IA: ${r.ai_error}` : 'Nenhuma fonte trouxe esse dado — preencha à mão', 'warn', 7000);
      crAIStatus('');
      crOnEdit(); crAutosave();
    } catch (e) { toast(e.message, 'err', 7000); crAIStatus(''); }
    finally { btn.disabled = false; btn.textContent = label; }
  }
  async function crAITitleMain(btn) {
    const cat = state.cr.cat; if (!cat) { toast('Escolha a categoria primeiro', 'warn'); return; }
    const label = btn.textContent; btn.disabled = true; btn.textContent = '…';
    try {
      const g = await crAIGather(false);
      const r = await crAIFill({ category_id: cat.id, title: $('cr-title').value.trim() || ($('cr-predict-q')?.value || ''), fields: [], current: crCurrentMap(), known: crKnownMap(true),
        facts: crAIFacts(g), want_title: true, condition: crCond() }, 'o título');
      if (!r.title) { toast(r.ai_error ? `IA: ${r.ai_error}` : 'A IA não trouxe um título — tente de novo', 'warn', 7000); return; }
      const t = $('cr-title');
      if (t.value.trim() && t.value.trim() !== r.title && !state.cr.titleRaw && !await confirm('Trocar o título', `Sugestão da IA: "${r.title}"`, 'Usar este')) return;
      t.value = r.title; state.cr.titleRaw = false; crTitleCount(); crOnEdit(); crAutosave();
      crAIStatus('');
    } catch (e) { toast(e.message, 'err', 7000); crAIStatus(''); }
    finally { btn.disabled = false; btn.textContent = label; }
  }
  // v6.42: the same product on Mercado Livre — average and cheapest of OTHER sellers,
  // with a link to check it is exactly the same product. Exact through the catalog
  // (the confirmed product or the barcode); without it, listings of the same category
  // with the same model in the title.
  function crMarketParams() {
    const ai = state.cr.ai || {};
    const pid = ai.research?.catalog?.chosen?.product_id || ai.productId || '';
    const gtin = crGtinOk(crAttrVal('GTIN').replace(/\D/g, '')) ? crAttrVal('GTIN').replace(/\D/g, '') : '';
    const brand = crAttrSrc('BRAND') === 'generico' ? '' : crAttrVal('BRAND');
    return { pid, gtin, q: crProductName().slice(0, 120), brand: /^gen[eé]ric/i.test(brand) ? '' : brand };
  }
  async function crMarketLoad() {
    const box = $('cr-price-hint'); if (!box || !state.cr.cat) return;
    const { pid, gtin, q, brand } = crMarketParams();
    if (!pid && !gtin && q.length < 3) { toast('Digite o título (ou escolha o produto do catálogo) primeiro', 'warn'); return; }
    const key = JSON.stringify([state.cr.cat.id, pid, gtin, q, brand, crCond()]);
    const seq = state.cr.marketSeq = (state.cr.marketSeq || 0) + 1;
    state.cr.market = { key, loading: true };
    crMarketRender();
    let v;
    try {
      const qs = new URLSearchParams({ category_id: state.cr.cat.id, condition: crCond() });
      if (pid) qs.set('product_id', pid);
      if (gtin) qs.set('gtin', gtin);
      if (q) qs.set('q', q);
      if (brand) qs.set('brand', brand);
      v = await api(`/api/create/market?${qs}`);
    } catch (e) { v = { error: e.message }; }
    if (seq !== state.cr.marketSeq) return;
    state.cr.market = { key, v };
    crMarketRender();
  }
  function crMarketUse(price) {
    const cls = $('cr-fmt-classic'), useP = !cls?.checked && $('cr-fmt-premium')?.checked;
    const inp = $(useP ? 'cr-price-premium' : 'cr-price');
    if (!inp) return;
    inp.value = String(price);
    if (!useP && cls) cls.checked = true;
    crFormatUI(); crFees(); crOnEdit();
  }
  function crMarketRender() {
    const box = $('cr-price-hint'); if (!box) return;
    box.innerHTML = '';
    if (!state.cr.cat) return;
    const mk = state.cr.market, v = mk?.v;
    const link = (href, label, title) => el('a', { href, target: '_blank', rel: 'noopener', class: 'cr-mkt-link', title }, label);
    const again = label => el('button', { class: 'btn ghost sm', type: 'button', onclick: crMarketLoad }, label);
    // stale: another product, barcode or condition since the last look
    const { pid, gtin, q, brand } = crMarketParams();
    const fresh = mk && mk.key === JSON.stringify([state.cr.cat.id, pid, gtin, q, brand, crCond()]);
    if (!mk || (!fresh && !mk.loading)) { box.appendChild(again('📊 Comparar com o preço no Mercado Livre')); return; }
    if (mk.loading) { box.appendChild(el('span', { class: 'muted' }, 'Consultando o preço no Mercado Livre…')); return; }
    if (v.error) { box.append(el('span', { class: 'muted' }, `Preço no Mercado Livre: ${v.error} `), again('↻ Tentar de novo')); return; }
    const exact = v.source === 'catalogo';
    if (!v.count) {
      box.appendChild(el('span', { class: 'muted' }, exact ? 'Ninguém mais vende este produto no catálogo do Mercado Livre agora. '
        : v.unavailable ? 'O Mercado Livre não deixou comparar os preços por aqui. ' : 'Não achei este mesmo produto à venda por outros vendedores. '));
      if (v.url) box.appendChild(link(v.url, exact ? 'ver a página do produto ↗' : 'procurar no Mercado Livre ↗', 'Abre o Mercado Livre em outra aba'));
      return;
    }
    const n = v.count, m0 = v.min || {};
    const how = [LT_OF[m0.type] || '', m0.free_shipping ? 'frete grátis' : '', m0.full ? 'Full' : ''].filter(Boolean).join(', ');
    box.appendChild(el('div', { class: 'cr-mkt' },
      el('span', { class: 'cr-mkt-label' }, exact ? `📊 Este produto no catálogo do Mercado Livre — ${n} outro${n > 1 ? 's' : ''} vendedor${n > 1 ? 'es' : ''}: `
        : `📊 Mesmo modelo no Mercado Livre — ${n} anúncio${n > 1 ? 's' : ''} (confira se é o mesmo): `),
      el('span', {}, 'média '), el('strong', {}, crBrl(v.avg)), el('span', {}, ' · mais barato '), el('strong', {}, crBrl(m0.price)), ' ',
      link(m0.url, '↗', 'Abrir o anúncio mais barato, para conferir se é exatamente o mesmo produto'),
      how ? el('span', { class: 'muted' }, ` (${how})`) : ''));
    const acts = el('div', { class: 'cr-mkt-acts' },
      el('button', { class: 'btn ghost sm', type: 'button', onclick: () => crMarketUse(m0.price) }, `Usar ${crBrl(m0.price)}`),
      el('button', { class: 'btn ghost sm', type: 'button', onclick: () => crMarketUse(v.avg) }, `Usar a média ${crBrl(v.avg)}`));
    if (v.url) acts.appendChild(link(v.url, exact ? 'ver todos os vendedores ↗' : 'ver a busca ↗', 'Abre o Mercado Livre em outra aba'));
    acts.appendChild(el('button', { class: 'btn ghost sm', type: 'button', title: 'Consultar de novo', onclick: crMarketLoad }, '↻'));
    box.appendChild(acts);
  }

  // ── Photos: catalog and maker first; shop/other photos only with your click ──
  async function crPhotoCandidates() {
    const ai = await crAIGather(false);
    const r = ai.research || {}, ch = r.catalog?.chosen;
    // a generic value ("Genérica") is no brand
    const myBrand = crAttrSrc('BRAND') === 'generico' ? '' : crAttrVal('BRAND'), myModel = crAttrSrc('MODEL') === 'generico' ? '' : crAttrVal('MODEL');
    const brandName = myBrand || ch?.attributes?.find(a => a.id === 'BRAND')?.value_name || ai.pages.find(p => p.brand)?.brand || '';
    const brand = crFold(brandName).replace(/[^a-z0-9]/g, '');
    const model = myModel || ch?.attributes?.find(a => a.id === 'MODEL')?.value_name || ai.pages.find(p => p.model)?.model || '';
    const cands = [];
    const kindOf = host => brand.length >= 3 && host.replace(/[^a-z0-9]/g, '').includes(brand) ? 'maker' : CR_STORE_HOSTS.test(host) ? 'store' : 'other';
    const add = (url, x) => {
      if (!/^https?:\/\//i.test(url || '') || cands.some(c => c.url === url) || cands.length >= 40) return;
      const small = x.w && x.h ? Math.max(x.w, x.h) < 500 : false;
      cands.push({ url, thumb: x.thumb || url, page: x.page || '', host: x.host || crHost(x.page || url), kind: x.kind, pid: x.pid || '', safe: x.kind === 'catalog' || x.kind === 'maker', small, w: x.w || null, h: x.h || null });
    };
    (ch?.pictures || []).forEach(u => add(u, { kind: 'catalog', host: 'catálogo do Mercado Livre', pid: ch.product_id }));
    for (const p of ai.pages || []) (p.images || []).forEach(u => add(u, { kind: kindOf(p.domain), page: p.url, host: p.domain }));
    if (r.search_enabled !== false) {
      // the model with its brand — else the product name (a brand alone brings any product of it)
      const q = model ? [brandName && !crFold(model).includes(crFold(brandName)) ? brandName : '', model].filter(Boolean).join(' ') : (ch?.name || $('cr-title').value.trim());
      try {
        const s = await api('/api/create/image_search', { method: 'POST', body: { q } });
        if (s.error) toast(`Busca de fotos: ${s.error}`, 'warn', 6000);
        ai.noImages = !!s.no_images;
        for (const x of s.images || []) add(x.url, { kind: kindOf(x.domain || crHost(x.page)), thumb: x.thumb, page: x.page, host: x.domain, w: x.w, h: x.h });
      } catch (e) { /* the search is optional */ }
    }
    ai.cands = cands;
    return cands;
  }
  const CR_KIND = { catalog: ['Catálogo ML', 'ok', 'Foto do catálogo do Mercado Livre: pode usar.'], maker: ['Fabricante', 'ok', 'Foto do site da marca. Revendedores costumam usar; marcas com proteção de propriedade intelectual podem denunciar quem não é autorizado.'],
    store: ['Loja/vendedor', 'bad', 'Foto de outro vendedor ou loja (eBay, Amazon, lojas…): é dele, pode gerar denúncia de direito autoral e infração na sua conta. Use só se tiver autorização.'],
    other: ['Outro site', 'warn', 'Foto de outro site: confira se você pode usar antes.'] };
  function crPhotoFinderRender(cands) {
    const box = $('cr-photo-finder'); if (!box) return;
    box.innerHTML = '';
    box.classList.remove('hidden');
    const list = (cands || []).filter(c => !state.cr.pictures.some(p => p.src === c.url));
    if (!list.length) { box.appendChild(el('div', { class: 'muted small' }, state.cr.ai.research?.search_enabled === false ? 'Não achei fotos no catálogo nem na página. Para procurar fotos na internet, ligue a busca na web em Configurações (Tavily ou Serper).'
      : state.cr.ai.noImages ? 'Não achei fotos no catálogo nem na página — a busca do Ollama não procura fotos (o Tavily e o Serper procuram).' : 'Não achei fotos deste produto.')); return; }
    box.appendChild(el('div', { class: 'muted small cr-pf-head' }, 'Verde = pode usar. Vermelho = foto de outro vendedor (risco de denúncia). As fotos vão para o Mercado Livre convertidas em JPG.'));
    const grid = el('div', { class: 'cr-pf-grid' });
    list.forEach(c => {
      const [label, cls, tip] = CR_KIND[c.kind] || CR_KIND.other;
      const cb = el('input', { type: 'checkbox', 'data-pf': c.url });
      cb.checked = false;
      const card = el('label', { class: `cr-pf-item ${cls}`, title: tip },
        el('img', { src: /^https:\/\//.test(c.thumb) ? c.thumb : c.url, alt: '', loading: 'lazy', referrerpolicy: 'no-referrer' }),
        el('span', { class: 'cr-pf-meta' }, cb, el('span', { class: `cr-src ${cls}` }, label)),
        el('span', { class: 'muted small cr-pf-host' }, `${c.host}${c.w && c.h ? ` · ${c.w}×${c.h}` : ''}${c.small ? ' · pequena' : ''}`));
      grid.appendChild(card);
    });
    const add = el('button', { class: 'btn green sm', type: 'button', onclick: async () => {
      const urls = [...grid.querySelectorAll('input[data-pf]:checked')].map(x => x.getAttribute('data-pf'));
      const pick = list.filter(c => urls.includes(c.url));
      if (!pick.length) { toast('Marque as fotos que quer usar', 'warn'); return; }
      const risky = pick.filter(c => c.kind === 'store');
      if (risky.length && !await confirm('Fotos de outros vendedores', `${risky.length} foto(s) marcada(s) são de lojas ou de outros vendedores. Usar foto de outra pessoa sem autorização pode gerar denúncia de direito autoral e infração na sua conta. Usar mesmo assim?`, 'Usar mesmo assim')) return;
      add.disabled = true;
      const n = await crImportPhotos(pick);
      add.disabled = false;
      if (n) { toast(`${n} foto(s) adicionada(s)`, 'ok'); crPhotoFinderRender(state.cr.ai.cands); }
    } }, 'Adicionar as marcadas');
    box.append(grid, el('div', { class: 'toolbar', style: 'margin-top:8px' }, add, el('button', { class: 'btn ghost sm', type: 'button', onclick: () => { box.classList.add('hidden'); box.innerHTML = ''; } }, 'Fechar')));
  }
  async function crPhotoFinder() {
    if (!state.cr.cat) { toast('Escolha a categoria primeiro', 'warn'); return; }
    const btn = $('btn-cr-photo-find'), label = btn.textContent;
    btn.disabled = true; btn.textContent = '🔎 Procurando…';
    try { crPhotoFinderRender(await crPhotoCandidates()); crAIStatus(''); }
    catch (e) { toast(e.message, 'err', 7000); crAIStatus(''); }
    finally { btn.disabled = false; btn.textContent = label; }
  }
  // photo from another site → bytes through the Worker → JPEG here → Mercado Livre
  async function crImportPhotos(list) {
    const max = Math.min(10, state.cr.cat?.settings?.max_pictures_per_item || 10);
    let n = 0;
    for (const c of list) {
      if (state.cr.pictures.length >= max) { toast(`Máximo de ${max} fotos`, 'warn'); break; }
      const slot = { id: '', url: '', uploading: true, src: c.url, kind: c.kind || '', pid: c.pid || '' };
      state.cr.pictures.push(slot); crRenderPhotos();
      try {
        const r = await fetch(state.worker.replace(/\/$/, '') + `/api/create/image_proxy?url=${encodeURIComponent(c.url)}`, { headers: { 'X-Secret': state.secret } });
        if (!r.ok) { let d = {}; try { d = await r.json(); } catch { /* binário */ } throw new Error(d.error || `HTTP ${r.status}`); }
        const blob = await r.blob();
        const { blob: jpg, small } = await crResize(blob);
        if (small) toast('Uma das fotos é pequena (menos de 500 px) — pode ficar sem zoom no anúncio', 'warn', 5000);
        const fd = new FormData();
        fd.append('file', jpg, 'foto.jpg');
        const up = await api('/api/create/picture', { method: 'POST', body: fd });
        slot.id = up.id; slot.url = up.url; slot.uploading = false; n++;
      } catch (e) {
        state.cr.pictures.splice(state.cr.pictures.indexOf(slot), 1);
        toast(`Foto de ${c.host}: ${e.message}`, 'warn', 6000);
      }
      crRenderPhotos(); crAutosave();
    }
    return n;
  }

  // ── Busca na web (Configurações) ──
  async function loadSearchCfg() {
    try {
      const c = await api('/api/search/config');
      if ($('search-provider')) $('search-provider').value = c.has_key ? (c.provider || 'serper') : 'tavily';
      if ($('search-key')) $('search-key').placeholder = c.has_key ? 'chave salva — deixe em branco para manter' : 'cole aqui a chave (API key) do serviço';
      $('btn-search-del')?.classList.toggle('hidden', !c.has_key);
      const s = $('search-status');
      if (s) s.textContent = c.has_key ? `Chave salva (${c.key_hint}) — ${c.enabled ? 'busca ligada' : 'busca desligada'}${c.enabled && c.images === false ? ' (este serviço não procura fotos)' : ''}.`
        : 'Sem chave: a IA do Criar Anúncio usa só o que já sabe, o catálogo do ML e a página que você colar.';
      crSearchNote(c);
    } catch (e) { /* tela abre mesmo assim */ }
  }
  function wireSearchHandlers() {
    bind('btn-search-save', 'click', async () => {
      try {
        const key = ($('search-key')?.value || '').trim();
        await api('/api/search/config', { method: 'POST', body: { provider: $('search-provider')?.value || 'serper', ...(key ? { api_key: key } : {}), enabled: true } });
        if ($('search-key')) $('search-key').value = '';
        toast('Busca na web salva', 'ok'); loadSearchCfg();
      } catch (e) { toast(e.message, 'err', 7000); }
    });
    bind('btn-search-test', 'click', async () => {
      const s = $('search-status');
      try { const r = await api('/api/search/test', { method: 'POST' }); if (s) s.textContent = `✓ Funcionando — ${r.results} resultado(s)${r.dropped ? ` (${r.dropped} em outra língua, ignorado${r.dropped > 1 ? 's' : ''})` : ''}. Ex.: ${r.first}`; }
      catch (e) { if (s) s.textContent = `✗ ${e.message}`; }
    });
    bind('btn-search-del', 'click', async () => {
      if (!await confirm('Remover chave', 'O assistente volta a usar só o catálogo do ML e a página que você colar.', 'Remover')) return;
      try { await api('/api/search/config', { method: 'POST', body: { remove_key: true } }); toast('Chave removida', 'ok'); loadSearchCfg(); } catch (e) { toast(e.message, 'err'); }
    });
    bind('btn-cr-ai-all', 'click', crAIFillAll);
    document.querySelector('#cr-ship-me2 [data-g-attr="pkg"]')?.addEventListener('click', e => { e.preventDefault(); crGoogleField('pkg'); });
    bind('btn-cr-photo-find', 'click', crPhotoFinder);
    bind('btn-cr-ai-title1', 'click', e => crAITitleMain(e.currentTarget));
    const root = $('cr-attrs-block');
    if (root) {
      root.addEventListener('click', e => { const b = e.target.closest('[data-ai-attr]'); if (b) { e.preventDefault(); crAIOne(b.getAttribute('data-ai-attr'), b); } });
      root.addEventListener('click', e => { const b = e.target.closest('[data-g-attr]'); if (b) { e.preventDefault(); crGoogleField(b.getAttribute('data-g-attr')); } });
      // typing in a field: it is yours now, the source badge goes away
      // (the assistant fills the fields without firing events, so any event here is you)
      const mine = e => { const w = e.target.closest('.cr-attr'); const inp = w?.querySelector('[data-attr]'); if (inp && !e.target.closest('[data-ai-attr]')) crClearSrc(inp.getAttribute('data-attr')); };
      root.addEventListener('input', mine); root.addEventListener('change', mine);
    }
  }

  // nothing of the AI's work on one product may carry over to another
  function crAIReset() {
    const ask = state.cr.ai?.ask;
    state.cr.ai = CR_AI0();
    if (ask) ask(null); // a "É este?" waiting for an answer is cancelled
    ['cr-ai-cands', 'cr-ai-summary'].forEach(id => { const b = $(id); if (b) b.innerHTML = ''; });
    state.cr.market = null; state.cr.marketSeq = (state.cr.marketSeq || 0) + 1; crMarketRender();
    crAIStatus('');
    const pf = $('cr-photo-finder'); if (pf) { pf.innerHTML = ''; pf.classList.add('hidden'); }
    ['cr-ai-url', 'cr-ai-gtin', 'cr-ai-notes'].forEach(id => { if ($(id)) $(id).value = ''; });
    const btn = $('btn-cr-ai-all'); if (btn) { btn.disabled = false; btn.textContent = '✨ Preencher tudo com IA'; }
  }

  // ════════════ OTIMIZADOR (v6.35) — fase 1: só sugere ════════════
  // As contas rodam aqui no navegador, com os números do Mercado Livre: o que
  // sobra de cada venda (tarifa + frete), o custo que você cadastrou e as vendas
  // dos últimos 28 dias. O critério é o lucro do mês — não ganhar tudo.
  state.opt = { cfg: null, ov: null, det: {}, sales: {}, recs: [], dont: [], rows: { parados: [], catalogo: [], precos: [], qualidade: [] },
    tab: 'acoes', running: false, at: 0, hist: null, costs: null, partial: '' };
  const OPT_TABS = [['acoes', 'Ações'], ['naofaca', 'Não faça'], ['parados', 'Parados'], ['catalogo', 'Catálogo'], ['precos', 'Preços do ML'],
    ['qualidade', 'Qualidade'], ['custos', 'Custos']]; // v6.40: os ajustes ficam em Configurações → Otimizador
  const OPT_HIDE_KEY = 'mlas_opt_hide';
  const optBrl = v => 'R$ ' + Number(v || 0).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const optPct = v => `${(Math.round(Number(v || 0) * 10) / 10).toLocaleString('pt-BR', { minimumFractionDigits: 1, maximumFractionDigits: 1 })}%`;
  const optN1 = v => (Math.round(Number(v || 0) * 10) / 10).toLocaleString('pt-BR', { maximumFractionDigits: 1 });
  const optR2 = v => Math.round(Number(v || 0) * 100) / 100;
  const optDay = n => new Date(Date.now() - 3 * 3600000 - n * 86400000).toISOString().slice(0, 10);
  const SUB_STATUS_PT = { out_of_stock: 'sem estoque', forbidden: 'proibido pelas políticas', held: 'retido pelo ML', suspended: 'suspenso', waiting_for_patch: 'esperando correção',
    warning: 'com alerta', freezed: 'congelado', picture_download_pending: 'foto ainda carregando', deleted: 'excluído' };
  const OPT_REP_CLS = { '5_green': 'ok', '4_light_green': 'ok', '3_yellow': 'warn', '2_orange': 'bad', '1_red': 'bad' };

  function initOptimizer() {
    optRenderTabs();
    if (state.opt.tab === 'ajustes') state.opt.tab = 'acoes';
    if (!state.opt.cfg) api('/api/opt/config').then(c => { state.opt.cfg = c; }).catch(() => {});
    if (!state.opt.at) {
      api('/api/opt/last').then(l => { if (l && l.at && !state.opt.at) $('opt-when').textContent = `Última análise salva: ${new Date(l.at).toLocaleString('pt-BR')} — clique em Analisar para ver os detalhes.`; }).catch(() => {});
      optRenderKpis(); optRenderBody();
    }
  }
  function wireOptimizerHandlers() {
    bind('btn-opt-run', 'click', optRun);
  }
  function optStatus(t, kind = '') { const s = $('opt-status'); if (s) { s.textContent = t || ''; s.className = `small ${kind === 'err' ? 'opt-err' : 'muted'}`; } }
  function optProgress(f) {
    const box = $('opt-progress'), fill = $('opt-progress-fill');
    if (!box || !fill) return;
    box.classList.toggle('hidden', f == null);
    if (f != null) fill.style.width = `${Math.round(Math.max(0.02, Math.min(1, f)) * 100)}%`;
  }

  // last 28 days of orders (the same source as Estatísticas), one window
  async function optOrders(days) {
    const from = optDay(days - 1), to = optDay(0), out = [];
    let offset = 0;
    for (let g = 0; g < 60; g++) {
      const r = await api(`/api/analytics/orders?from=${from}&to=${to}&offset=${offset}`);
      out.push(...(r.orders || []));
      if (r.next_offset == null) break;
      offset = r.next_offset;
    }
    const seen = new Set();
    return out.filter(o => { const k = String(o.id); if (seen.has(k)) return false; seen.add(k); return true; });
  }
  // units per listing: last 7 days, the 7 before and 28 days (paid orders only)
  function optSalesBy(orders) {
    const now = Date.now(), d7 = now - 7 * 86400000, d14 = now - 14 * 86400000;
    const by = {};
    for (const o of orders || []) {
      if (!['paid', 'partially_refunded'].includes(o.st)) continue;
      for (const it of o.it || []) {
        const s = by[it.id] = by[it.id] || { u7: 0, up7: 0, u28: 0, rev28: 0, title: it.t };
        const q = Number(it.q) || 1;
        s.u28 += q; s.rev28 += q * (Number(it.p) || 0);
        if (o.d >= d7) s.u7 += q; else if (o.d >= d14) s.up7 += q;
      }
    }
    return by;
  }
  // details from the Worker in small batches; a batch that hit the subrequest limit comes back as "pending"
  async function optDetails(part, ids, size, done, total) {
    const det = state.opt.det;
    let queue = [...ids];
    while (queue.length) {
      const batch = queue.splice(0, size);
      let r;
      try { r = await api('/api/opt/details', { method: 'POST', body: { ids: batch, parts: [part] } }); }
      catch (e) {
        if (e.status === 429 || e.data?.rate_limited) { const err = new Error('O Mercado Livre pediu uma pausa no meio da análise. O que já foi lido aparece abaixo — clique em Analisar de novo em alguns minutos.'); err.partial = true; throw err; }
        throw e;
      }
      for (const [id, v] of Object.entries(r.results || {})) det[id] = { ...(det[id] || {}), ...v };
      if (r.pending?.length) queue = [...r.pending, ...queue];
      done.n += batch.length - (r.pending?.length || 0);
      optProgress(0.25 + 0.7 * Math.min(1, done.n / Math.max(1, total)));
      if (r.rate_limited) { const err = new Error('O Mercado Livre pediu uma pausa no meio da análise. O que já foi lido aparece abaixo — clique em Analisar de novo em alguns minutos.'); err.partial = true; throw err; }
    }
  }
  async function optRun() {
    const o = state.opt;
    if (o.running) return;
    o.running = true; o.partial = '';
    const btn = $('btn-opt-run'); if (btn) { btn.disabled = true; btn.textContent = 'Analisando…'; }
    optProgress(0.02); optStatus('Lendo a reputação e o que está esperando por você…');
    try {
      o.cfg = await api('/api/opt/config');
      o.ov = await api('/api/opt/overview');
      optProgress(0.1); optStatus('Lendo os seus anúncios…');
      state.products = await api('/api/products');
      optProgress(0.16); optStatus('Lendo as vendas dos últimos 28 dias…');
      o.sales = optSalesBy(await optOrders(28));
      o.det = {};
      const act = state.products.filter(p => p.listing_status === 'active');
      const sold = id => o.sales[id]?.u28 || 0;
      const problems = o.ov.problems || [];
      const econIds = [...new Set([...act.filter(p => sold(p.id) > 0 || p.catalog_listing).map(p => p.id), ...(o.ov.refs?.ids || []), ...problems.filter(x => sold(x.id) > 0).map(x => x.id)])].slice(0, 120);
      const plan = [
        ['visits', [...new Set([...act.map(p => p.id), ...Object.keys(o.sales)])].slice(0, 200), 50],
        ['econ', econIds, 12],
        ['catalog', act.filter(p => p.catalog_listing).map(p => p.id).slice(0, 40), 12],
        ['refs', (o.ov.refs?.ids || []).slice(0, 60), 12],
        ['moderation', problems.filter(x => ['inactive', 'under_review'].includes(x.status)).map(x => x.id).slice(0, 60), 12],
        ['quality', [...act].sort((a, b) => sold(b.id) - sold(a.id)).slice(0, 40).map(p => p.id), 12],
      ].filter(([, ids]) => ids.length);
      const total = plan.reduce((s, [, ids]) => s + ids.length, 0), done = { n: 0 };
      const LBL = { visits: 'visitas', econ: 'tarifas, frete e custos', catalog: 'catálogos', refs: 'sugestões de preço do ML', moderation: 'motivos das inativações', quality: 'qualidade dos anúncios' };
      optProgress(0.25);
      for (const [part, ids, size] of plan) { optStatus(`Lendo ${LBL[part]}…`); await optDetails(part, ids, size, done, total); }
      o.hist = await api('/api/opt/history?days=28').catch(() => null);
      o.at = Date.now();
      optBuild();
      optStatus('');
      api('/api/opt/save', { method: 'POST', body: {
        actions: o.recs.slice(0, 12).map(r => ({ title: r.title, impact: r.impactLabel || '', risk: r.risk, group: r.group })),
        summary: { actions: o.recs.length, dont: o.dont.length, problems: o.rows.parados.length, catalog: o.rows.catalogo.length, prices: o.rows.precos.length,
          quality: o.rows.qualidade.length, missing_costs: o.missingCosts || 0 } } }).catch(() => {});
    } catch (e) {
      if (o.ov) { o.at = Date.now(); o.partial = e.message; try { optBuild(); } catch (x) { console.error(x); } }
      optStatus(e.message, 'err');
    } finally {
      o.running = false;
      if (btn) { btn.disabled = false; btn.textContent = '🔍 Analisar a conta'; }
      optProgress(null);
      const w = $('opt-when'); if (w && o.at) w.textContent = `Analisado em ${new Date(o.at).toLocaleString('pt-BR')}${o.partial ? ' (parcial)' : ''}`;
      optRenderKpis(); optRenderTabs(); optRenderBody();
    }
  }

  // what is left of one sale at a price: fee + shipping (+ cost and tax when known)
  function optEcon(id, price) {
    const e = state.opt.det[id]?.econ;
    if (!e) return null;
    const p = price > 0 ? price : e.price;
    const n = catNet(p, e.listing_type, e.fees, e.ship, e.cost, e.tax_pct);
    if (!n) return null;
    const left = n.net ?? n.gross;
    return { price: p, fee: n.fee, ship: n.ship, left, profit: n.profit, value: n.profit ?? left, kind: n.profit != null ? 'lucro' : 'sobra', margin: n.profit != null ? n.profit / p * 100 : null };
  }
  const optTitle = id => (state.products.find(p => p.id === id)?.title || (state.opt.ov?.problems || []).find(x => x.id === id)?.title || state.opt.sales[id]?.title || id);
  const optShort = (t, n = 60) => { t = String(t || ''); return t.length > n ? t.slice(0, n - 1) + '…' : t; };
  // Black Friday weeks distort "this week × last week"
  function optBfNote() {
    const d = new Date(Date.now() - 3 * 3600000), m = d.getUTCMonth(), day = d.getUTCDate();
    return (m === 10 && day >= 17) || (m === 11 && day <= 6) ? ' Atenção: perto da Black Friday a comparação com a semana anterior engana — confira de novo daqui a duas semanas antes de mexer no preço.' : '';
  }
  // sales per day winning × not winning, from the daily photos
  function optHistRate(id) {
    const days = state.opt.hist?.days || [];
    const win = { days: 0, units: 0 }, lose = { days: 0, units: 0 };
    for (const d of days) { const x = d.items?.[id]; if (!x || x[1] !== 'a' || x[5] == null) continue; const g = x[5] === 1 ? win : lose; g.days++; g.units += Number(x[4]) || 0; }
    if (win.days < 5 || lose.days < 5) return null;
    return { win: { ...win, rate: win.units / win.days }, lose: { ...lose, rate: lose.units / lose.days } };
  }

  function optBuild() {
    const o = state.opt, recs = [], dont = [], rows = { parados: [], catalogo: [], precos: [], qualidade: [] };
    const cfg = o.cfg || { min_margin_pct: 10, limits: { claims: 2, cancellations: 1.5, delayed: 10 } };
    const minM = Number(cfg.min_margin_pct) || 0;
    const ov = o.ov || {}, rep = ov.reputation;
    const add = r => recs.push(r);
    const prodOf = id => state.products.find(p => p.id === id);
    const rateOf = id => (o.sales[id]?.u28 || 0) / 28;
    // listings that sell without a cost: profit can't be computed
    const noCost = Object.keys(o.sales).filter(id => o.sales[id].u28 > 0 && prodOf(id) && o.det[id]?.econ && !(o.det[id].econ.cost > 0));
    o.missingCosts = noCost.length;
    if (noCost.length) add({ key: 'costs', group: 'custos', prio: 950, icon: '🧾', title: `Cadastre o custo de ${noCost.length} anúncio(s) que vendem`,
      why: 'Sem o custo, o otimizador mostra a sobra depois da tarifa e do frete — não o lucro. Com o custo ele sabe quando baixar o preço dá prejuízo.',
      risk: 'baixo', conf: 'alta', impactLabel: 'deixa as contas certas', actions: [{ label: 'Cadastrar custos', kind: 'tab', tab: 'custos' }] });
    // 1) reputation first
    let repRisk = false;
    if (rep) {
      for (const [k, label, what] of [['claims', 'Reclamações', 'reclamação'], ['cancellations', 'Canceladas por você', 'cancelamento'], ['delayed', 'Despachos com atraso', 'despacho atrasado']]) {
        const m = rep[k]; if (!m) continue;
        const pct = m.rate * 100, lim = Number(cfg.limits?.[k]) || 0;
        if (!lim || pct < lim * 0.8) continue;
        repRisk = true;
        const base = Number(rep.sales?.completed) || (m.rate > 0 ? Math.round(m.value / m.rate) : 0);
        const room = base ? Math.floor(lim / 100 * base - m.value + 1e-9) : null;
        add({ key: `rep:${k}`, group: 'reputacao', prio: 1000 + (pct >= lim ? 50 : 0), icon: '⭐',
          title: `Proteja a reputação: ${label.toLowerCase()} em ${optPct(pct)} — ${pct >= lim ? 'no limite' : 'perto do limite'} do verde (${optPct(lim)})`,
          why: `${room == null ? 'Fique de olho.' : room <= 0 ? `Mais 1 ${what} e você pode sair do verde.` : `Você aguenta mais ${room} ${what}(ões) antes de passar do limite.`} Base: ${base || '—'} vendas em ${String(m.period || rep.sales?.period || '60 days').replace(/\bdays?\b/i, 'dias').replace(/\bmonths?\b/i, 'meses')}. Antes de buscar mais vendas, resolva o que gera ${what}${what.endsWith('o') ? 's' : 'ões'}.`.replace('reclamaçãoões', 'reclamações').replace('cancelamentoões', 'cancelamentos').replace('despacho atrasadoões', 'despachos atrasados').replace('despacho atrasado(ões)', 'despacho(s) atrasado(s)'),
          risk: 'baixo', conf: 'alta', impactLabel: 'protege a exposição e o verde',
          actions: ov.messages?.unread || ov.questions ? [{ label: 'Abrir Conversas', kind: 'screen', screen: 'conversas' }] : [] });
      }
    }
    if (ov.messages?.unread) add({ key: 'msgs', group: 'reputacao', prio: repRisk ? 990 : 820, icon: '💬', title: `Responda ${ov.messages.unread} mensagem(ns) pós-venda não lida(s)`,
      why: 'Pós-venda sem resposta costuma virar reclamação.', risk: 'baixo', conf: 'alta', impactLabel: 'evita reclamação', actions: [{ label: 'Abrir Conversas', kind: 'screen', screen: 'conversas' }] });
    if (ov.questions) add({ key: 'qs', group: 'vendas', prio: 700, icon: '❓', title: `Responda ${ov.questions} pergunta(s) nos anúncios`,
      why: 'Pergunta sem resposta é venda que vai para o concorrente.', risk: 'baixo', conf: 'alta', impactLabel: 'vendas esperando', actions: [{ label: 'Abrir Conversas', kind: 'screen', screen: 'conversas' }] });
    if (repRisk) dont.push({ key: 'dont:flex', icon: '🚚', title: 'Não ative o Flex nem prazos de entrega mais curtos agora',
      why: 'A reputação está no limite. O Flex é mais um compromisso de entregar no mesmo dia, e atraso pesa contra você. Ative quando houver folga na reputação e você tiver como entregar.' });
    // 2) listings that don't sell
    for (const x of ov.problems || []) {
      const s = o.sales[x.id], rate = rateOf(x.id), u = optEcon(x.id);
      const perSale = u ? u.value : null;
      const lost = rate > 0 && perSale != null ? perSale * rate * 30 : null;
      const lostLbl = rate > 0 ? `vendia ${s.u28} em 28 dias${lost != null ? ` (~${optBrl(lost)}/mês de ${u.kind})` : ''}` : '';
      const inf = o.det[x.id]?.moderation?.infractions?.[0];
      const why = inf ? `${inf.reason}${inf.remedy ? ` O que fazer: ${inf.remedy}` : ''}` : (x.sub_status || []).map(st => SUB_STATUS_PT[st] || st).join(', ');
      rows.parados.push({ x, s, inf, lost, why });
      if (['inactive', 'under_review'].includes(x.status) && rate > 0) {
        add({ key: `stop:${x.id}`, group: 'parados', prio: 760 + Math.min(150, (lost || 0) / 20), icon: '⛔', title: `Corrija e reative: ${optShort(x.title)}`,
          why: why || 'O Mercado Livre tirou este anúncio do ar. Abra no ML para ver o motivo.', risk: 'baixo', conf: 'alta', impact: lost, impactLabel: lostLbl, item: x.id,
          actions: x.permalink ? [{ label: 'Abrir no ML', kind: 'url', url: x.permalink }] : [] });
      } else if (x.status === 'paused') {
        const noStock = !(x.stock > 0) || (x.sub_status || []).includes('out_of_stock');
        const mod = (x.sub_status || []).some(st => /forbid|held|suspend|warning|freez|patch/.test(st)) || (x.tags || []).some(t => /moderat|penalt/.test(t));
        if (noStock && rate > 0) add({ key: `stock0:${x.id}`, group: 'estoque', prio: 740 + Math.min(100, (lost || 0) / 30), icon: '📦', title: `Reponha o estoque: ${optShort(x.title)}`,
          why: `Pausado sem estoque — ${lostLbl}. Anúncio parado perde posição na busca.`, risk: 'baixo', conf: 'alta', impact: lost, impactLabel: lostLbl, item: x.id, actions: [{ label: 'Abrir Produtos', kind: 'screen', screen: 'produtos' }] });
        else if (!noStock && !mod && rate > 0) add({ key: `resume:${x.id}`, group: 'parados', prio: 600, icon: '▶', title: `Reative: ${optShort(x.title)}`,
          why: `Pausado com ${x.stock} em estoque — ${lostLbl}.`, risk: 'baixo', conf: 'media', impact: lost, impactLabel: lostLbl, item: x.id, actions: [{ label: 'Reativar', kind: 'activate' }] });
      }
      if (x.unhealthy) add({ key: `unhealthy:${x.id}`, group: 'reputacao', prio: repRisk ? 960 : 650, icon: '⚠', title: `Anúncio prejudicando a reputação: ${optShort(x.title)}`,
        why: 'O Mercado Livre marcou este anúncio como prejudicial à sua reputação (reclamações, cancelamentos ou atrasos ligados a ele). Revise fotos, descrição e o que o comprador recebe — ou pause até resolver.',
        risk: 'baixo', conf: 'alta', impactLabel: 'protege a reputação', item: x.id, actions: [...(x.permalink ? [{ label: 'Abrir no ML', kind: 'url', url: x.permalink }] : []), { label: 'Pausar', kind: 'pause' }] });
    }
    // 3) stock about to run out
    for (const p of state.products.filter(p => p.listing_status === 'active')) {
      const s = o.sales[p.id]; if (!s || s.u28 < 3) continue;
      const stock = Number(p.available_quantity); if (!(stock >= 0)) continue;
      const rate = s.u28 / 28, days = stock / rate;
      if (days >= 10) continue;
      const u = optEcon(p.id);
      add({ key: `stock:${p.id}`, group: 'estoque', prio: 720 - days * 5, icon: '📦', title: `Estoque acaba em ~${Math.max(0, Math.round(days))} dia(s): ${optShort(p.title)}`,
        why: `${stock} em estoque, vendendo ~${optN1(rate)} por dia nos últimos 28 dias. Sem estoque o anúncio pausa e perde posição.`, risk: 'baixo', conf: 'media',
        impact: u ? u.value * rate * 30 : null, impactLabel: u ? `~${optBrl(u.value * rate * 7)} de ${u.kind} por semana em jogo` : '', item: p.id, actions: [{ label: 'Abrir Produtos', kind: 'screen', screen: 'produtos' }] });
    }
    // 4) sales that fell (week × previous week)
    const bf = optBfNote();
    for (const [id, s] of Object.entries(o.sales)) {
      if (s.up7 < 3 || s.u7 > s.up7 * 0.5) continue;
      const p = prodOf(id), pr = (ov.problems || []).find(x => x.id === id), d = o.det[id] || {};
      const why = [];
      if (pr && ['inactive', 'under_review'].includes(pr.status)) why.push('o anúncio saiu do ar');
      else if (pr && pr.status === 'paused') why.push('o anúncio está pausado');
      else if (p && Number(p.available_quantity) === 0) why.push('acabou o estoque');
      if (d.catalog?.status === 'competing') why.push('não está ganhando o catálogo agora');
      if (d.visits && d.visits.vp7 >= 20 && d.visits.v7 < d.visits.vp7 * 0.6) why.push(`as visitas caíram (${d.visits.vp7} → ${d.visits.v7})`);
      add({ key: `drop:${id}`, group: 'vendas', prio: 500 + (s.up7 - s.u7) * 5, icon: '📉', title: `Vendas caíram: ${optShort(optTitle(id))} (${s.up7} → ${s.u7} na semana)`,
        why: `${why.length ? `Motivo provável: ${why.join('; ')}.` : 'Não achei um motivo claro (estoque, status, catálogo e visitas estão normais).'}${bf}`,
        risk: 'baixo', conf: why.length ? 'media' : 'baixa', impactLabel: '', item: id, actions: p?.permalink ? [{ label: 'Abrir no ML', kind: 'url', url: p.permalink }] : [] });
    }
    // 5) catalog: win only where the month's profit goes up
    for (const p of state.products.filter(p => p.listing_status === 'active' && p.catalog_listing)) {
      const c = o.det[p.id]?.catalog, e = o.det[p.id]?.econ;
      if (!c || c.error || !e) continue;
      const cur = Number(c.current_price || e.price), rate = rateOf(p.id), now = optEcon(p.id, cur);
      const row = { id: p.id, title: p.title, status: c.status, cur, ptw: c.price_to_win, rate, now, win: null, need: null, verdict: '', note: '' };
      rows.catalogo.push(row);
      if (!now) { row.verdict = 'sem tarifa'; continue; }
      if (c.status === 'competing' && c.price_to_win > 0 && c.price_to_win < cur - 0.001) {
        const ptw = c.price_to_win, win = optEcon(p.id, ptw);
        row.win = win;
        if (!win) continue;
        const belowMin = e.cat_min > 0 && ptw < e.cat_min - 0.001;
        const marginWin = win.margin;
        if (win.value <= 0 || belowMin || (marginWin != null && marginWin < minM)) {
          row.verdict = 'não vale';
          row.note = win.value <= 0 ? `a ${optBrl(ptw)} ${win.kind === 'lucro' ? 'dá prejuízo' : 'não cobre tarifa e frete'}` : belowMin ? `abaixo do seu mínimo (${optBrl(e.cat_min)})` : `margem de ${optPct(marginWin)} (mínimo ${optPct(minM)})`;
          dont.push({ key: `dont:cat:${p.id}`, icon: '🏷', item: p.id, title: `Não baixe para ganhar o catálogo: ${optShort(p.title)}`,
            why: win.value <= 0 ? `A ${optBrl(ptw)} ${win.kind === 'lucro' ? `você teria prejuízo (${optBrl(win.value)} por venda)` : `não cobre a tarifa e o frete (${optBrl(win.value)})`}.`
              : belowMin ? `O preço para ganhar (${optBrl(ptw)}) fica abaixo do seu mínimo (${optBrl(e.cat_min)}).`
                : `A ${optBrl(ptw)} o lucro cai para ${optBrl(win.value)} por venda (${optPct(marginWin)}), abaixo da sua margem mínima de ${optPct(minM)}.` });
          continue;
        }
        const need = win.value > 0 ? rate * now.value / win.value : null;
        row.need = need;
        const hist = optHistRate(p.id);
        const base = `Hoje: ${now.kind} de ${optBrl(now.value)} por venda × ${optN1(rate)}/dia ≈ ${optBrl(now.value * rate * 30)}/mês. Ganhando a ${optBrl(ptw)}: ${win.kind} de ${optBrl(win.value)} por venda — só compensa vendendo mais de ${optN1(need)} por dia${hist ? ` (seu histórico: ${optN1(hist.win.rate)}/dia ganhando × ${optN1(hist.lose.rate)}/dia sem ganhar)` : ''}.`;
        if (hist) {
          const gain = (hist.win.rate * win.value - hist.lose.rate * now.value) * 30;
          if (gain > 0) { row.verdict = 'vale'; add({ key: `cat:${p.id}`, group: 'catalogo', prio: 420 + Math.min(200, gain / 20), icon: '🏷', title: `Vale ganhar o catálogo: ${optShort(p.title)}`, why: base, risk: 'medio', conf: 'media', impact: gain, impactLabel: `~+${optBrl(gain)}/mês pelo seu histórico`, item: p.id, actions: [{ label: `Baixar para ${optBrl(ptw)}`, kind: 'price', value: ptw, from: cur }] }); }
          else { row.verdict = 'não vale'; dont.push({ key: `dont:cat:${p.id}`, icon: '🏷', item: p.id, title: `Não vale ganhar o catálogo: ${optShort(p.title)}`, why: `${base} Pelo seu histórico, ganhando você lucraria menos no mês.` }); }
        } else {
          row.verdict = 'testar';
          add({ key: `cat:${p.id}`, group: 'catalogo', prio: 300, icon: '🧪', title: `Teste ganhar o catálogo por 7 dias: ${optShort(p.title)}`,
            why: `${base} Ninguém sabe de antemão quanto você vende ganhando: teste 7 dias e compare (o histórico diário já está sendo gravado).`,
            risk: 'medio', conf: 'baixa', impactLabel: need != null ? `precisa vender mais de ${optN1(need)}/dia ganhando` : '', item: p.id, actions: [{ label: `Testar a ${optBrl(ptw)}`, kind: 'price', value: ptw, from: cur }] });
        }
      } else if ((c.status === 'winning' || c.status === 'sharing_first_place')) {
        row.verdict = 'ganhando';
        if (now.margin != null && now.margin < minM) {
          row.note = `margem de ${optPct(now.margin)}`;
          add({ key: `catlow:${p.id}`, group: 'catalogo', prio: 340, icon: '🏷', title: `Ganhando, mas com margem baixa: ${optShort(p.title)}`,
            why: `Você está em 1º com lucro de ${optBrl(now.value)} por venda (${optPct(now.margin)}), abaixo da sua margem mínima de ${optPct(minM)}. Subir um pouco o preço pode valer mais que o 1º lugar — suba aos poucos e acompanhe as vendas.`,
            risk: 'medio', conf: 'baixa', impactLabel: '', item: p.id, actions: [{ label: `Subir para ${optBrl(optR2(cur * 1.03))}`, kind: 'price', value: optR2(cur * 1.03), from: cur }] });
        }
      } else row.verdict = c.status === 'competing' ? 'perdendo' : 'fora da disputa';
    }
    // 6) Mercado Livre's price references ("Preços para gerenciar")
    for (const id of ov.refs?.ids || []) {
      const r = o.det[id]?.refs, e = o.det[id]?.econ;
      if (!r || r.error || !e || !(r.suggested > 0)) continue;
      const cur = e.price, sug = r.suggested;
      if (Math.abs(sug - cur) < 0.01) continue;
      const now = optEcon(id, cur), at = optEcon(id, sug);
      const row = { id, title: optTitle(id), cur, sug, now, at, verdict: '', status: r.status };
      rows.precos.push(row);
      if (!now || !at) continue;
      const change = (sug - cur) / cur * 100, big = Math.abs(change) > 15, rate = rateOf(id);
      const stepNote = big ? ' Mude aos poucos: o Mercado Livre pode pausar anúncio com mudança de preço incomum.' : '';
      if (sug < cur) {
        if (at.value <= 0 || (at.margin != null && at.margin < minM)) {
          row.verdict = 'não siga';
          dont.push({ key: `dont:ref:${id}`, icon: '💲', item: id, title: `Não siga a sugestão de preço do ML: ${optShort(row.title)}`,
            why: `O ML sugere ${optBrl(sug)} (${optPct(change)}), mas aí ${at.value <= 0 ? (at.kind === 'lucro' ? 'você teria prejuízo' : 'não cobre tarifa e frete') : `o lucro cai para ${optPct(at.margin)}, abaixo da sua margem mínima`} (${at.kind} ${optBrl(at.value)} por venda).` });
        } else {
          const needUp = now.value > 0 ? (now.value / at.value - 1) * 100 : 0;
          row.verdict = 'só se vender mais';
          add({ key: `ref:${id}`, group: 'precos', prio: 280, icon: '💲', title: `O ML sugere ${optBrl(sug)} para ${optShort(row.title)}`,
            why: `Hoje ${optBrl(cur)} deixa ${optBrl(now.value)} de ${now.kind} por venda; a ${optBrl(sug)} deixa ${optBrl(at.value)}. Só compensa se as vendas subirem mais de ${Math.max(0, Math.round(needUp))}%.${stepNote}`,
            risk: 'medio', conf: 'baixa', impactLabel: `precisa vender +${Math.max(0, Math.round(needUp))}%`, item: id,
            actions: [{ label: `Aplicar ${optBrl(big ? optR2(cur * 0.9) : sug)}`, kind: 'price', value: big ? optR2(cur * 0.9) : sug, from: cur }] });
        }
      } else {
        row.verdict = 'pode subir';
        const gain = (at.value - now.value) * rate * 30;
        add({ key: `refup:${id}`, group: 'precos', prio: 330 + Math.min(150, gain / 20), icon: '💲', title: `Você pode estar barato: ${optShort(row.title)}`,
          why: `A referência do ML é ${optBrl(sug)} e o seu preço é ${optBrl(cur)}. A ${optBrl(sug)} sobram ${optBrl(at.value)} por venda (hoje ${optBrl(now.value)}).${stepNote}`,
          risk: 'medio', conf: 'media', impact: gain > 0 ? gain : null, impactLabel: gain > 0 ? `~+${optBrl(gain)}/mês se as vendas se mantiverem` : `+${optBrl(at.value - now.value)} por venda`, item: id,
          actions: [{ label: `Aplicar ${optBrl(big ? optR2(cur * 1.1) : sug)}`, kind: 'price', value: big ? optR2(cur * 1.1) : sug, from: cur }] });
      }
    }
    // 7) listing quality (what Mercado Livre says is missing)
    for (const [id, d] of Object.entries(o.det)) {
      const q = d.quality;
      if (!q || q.error || !q.pending?.length) continue;
      const s = o.sales[id], v = d.visits?.v7 || 0;
      rows.qualidade.push({ id, title: optTitle(id), q, s, v });
      const top = q.pending[0];
      add({ key: `q:${id}`, group: 'qualidade', prio: 150 + (top.mode === 'warning' ? 60 : 0) + Math.min(80, (s?.u28 || 0) * 4 + v / 10), icon: '✨', title: `Melhore o anúncio: ${optShort(optTitle(id))}`,
        why: `${q.pending.slice(0, 3).map(x => x.title).join(' · ')} (nota ${q.score ?? '—'}${q.level ? ` — ${q.level}` : ''}).`, risk: 'baixo', conf: 'alta', impactLabel: 'mais exposição', item: id,
        actions: q.pending.filter(x => x.link).slice(0, 1).map(x => ({ label: x.label || 'Abrir no ML', kind: 'url', url: x.link })) });
    }
    rows.parados.sort((a, b) => (b.s?.u28 || 0) - (a.s?.u28 || 0));
    rows.qualidade.sort((a, b) => (b.s?.u28 || 0) - (a.s?.u28 || 0) || (a.q.score ?? 100) - (b.q.score ?? 100));
    recs.sort((a, b) => b.prio - a.prio);
    o.recs = recs; o.dont = dont; o.rows = rows;
  }

  function optHidden() { try { return JSON.parse(localStorage.getItem(OPT_HIDE_KEY) || '{}') || {}; } catch { return {}; } }
  function optHide(key) { const h = optHidden(); h[key] = Date.now(); for (const [k, t] of Object.entries(h)) if (Date.now() - t > 30 * 86400000) delete h[k]; try { localStorage.setItem(OPT_HIDE_KEY, JSON.stringify(h)); } catch { /* sem espaço */ } }
  const optVisible = list => { const h = optHidden(); return list.filter(r => !h[r.key] || Date.now() - h[r.key] > 14 * 86400000); };

  function optRenderKpis() {
    const box = $('opt-kpis'); if (!box) return;
    box.innerHTML = '';
    const o = state.opt, ov = o.ov;
    if (!ov) { box.appendChild(el('div', { class: 'an-kpi', style: 'grid-column:1/-1' }, el('div', { class: 'an-kpi-label' }, 'Ainda sem análise'), el('div', { class: 'an-kpi-meta muted' }, 'Clique em "Analisar a conta". Leva de 1 a 3 minutos, dependendo de quantos anúncios você tem. Nada é alterado no Mercado Livre.'))); return; }
    const kpi = (label, value, meta, cls = '') => el('div', { class: `an-kpi ${cls}` }, el('div', { class: 'an-kpi-label' }, label), el('div', { class: 'an-kpi-value' }, value), el('div', { class: 'an-kpi-meta muted' }, meta));
    const rep = ov.reputation, lim = o.cfg?.limits || {};
    if (rep) {
      const worst = [['claims', 'reclamações'], ['cancellations', 'canceladas'], ['delayed', 'atrasos']].map(([k, n]) => rep[k] ? { n, pct: rep[k].rate * 100, lim: Number(lim[k]) || 0 } : null).filter(Boolean)
        .sort((a, b) => (b.lim ? b.pct / b.lim : 0) - (a.lim ? a.pct / a.lim : 0))[0];
      box.appendChild(kpi('Reputação', rep.level || 'sem cor', worst ? `${worst.n}: ${optPct(worst.pct)} (limite ${optPct(worst.lim)})${worst.lim && worst.pct >= worst.lim * 0.8 ? ' ⚠' : ''}` : '', `opt-rep ${OPT_REP_CLS[rep.level_id] || ''}`));
    } else box.appendChild(kpi('Reputação', '—', 'não consegui ler agora'));
    box.appendChild(kpi('Esperando você', String((ov.questions || 0) + (ov.messages?.unread || 0)), `${ov.questions ?? '—'} pergunta(s) · ${ov.messages?.unread ?? '—'} mensagem(ns) pós-venda`));
    const c = ov.counts || {};
    box.appendChild(kpi('Anúncios parados', String((c.inactive || 0) + (c.under_review || 0) + (c.paused || 0)), `${c.inactive ?? 0} inativo(s) · ${c.under_review ?? 0} em revisão · ${c.paused ?? 0} pausado(s)${ov.unhealthy?.total ? ` · ${ov.unhealthy.total} prejudicando a reputação` : ''}`));
    const tot = Object.values(o.sales || {}).reduce((a, s) => ({ u7: a.u7 + s.u7, up7: a.up7 + s.up7 }), { u7: 0, up7: 0 });
    const ch = tot.up7 ? Math.round((tot.u7 - tot.up7) / tot.up7 * 100) : null;
    box.appendChild(kpi('Unidades vendidas (7 dias)', String(tot.u7), `${ch == null ? 'sem semana anterior para comparar' : `${ch > 0 ? '+' : ''}${ch}% vs. 7 dias antes`}${optBfNote() ? ' · semana de Black Friday distorce' : ''}`));
  }
  function optRenderTabs() {
    const box = $('opt-tabs'); if (!box) return;
    const o = state.opt;
    const n = { acoes: optVisible(o.recs).length, naofaca: optVisible(o.dont).length, parados: o.rows.parados.length, catalogo: o.rows.catalogo.length, precos: o.rows.precos.length, qualidade: o.rows.qualidade.length };
    box.innerHTML = '';
    for (const [k, label] of OPT_TABS) {
      const b = el('button', { class: `an-seg-btn${o.tab === k ? ' active' : ''}`, 'data-opt-tab': k, role: 'tab' }, label + (n[k] ? ` (${n[k]})` : ''));
      b.addEventListener('click', () => { o.tab = k; optRenderTabs(); optRenderBody(); });
      box.appendChild(b);
    }
  }
  const OPT_RISK = { baixo: ['risco baixo', 'ok'], medio: ['risco médio', 'warn'], alto: ['risco alto', 'bad'] };
  const OPT_CONF = { alta: 'certeza alta', media: 'certeza média', baixa: 'precisa testar' };
  function optCard(r, isDont = false) {
    const card = el('div', { class: `opt-card${isDont ? ' dont' : ''}`, 'data-opt-key': r.key });
    card.appendChild(el('div', { class: 'opt-card-head' }, el('span', { class: 'opt-ico' }, r.icon || '•'), el('strong', { class: 'opt-title' }, r.title)));
    card.appendChild(el('div', { class: 'opt-why small' }, r.why || ''));
    const chips = el('div', { class: 'opt-chips' });
    if (r.impactLabel) chips.appendChild(el('span', { class: 'cat-chip ok' }, r.impactLabel));
    if (!isDont && OPT_RISK[r.risk]) chips.appendChild(el('span', { class: `cat-chip ${OPT_RISK[r.risk][1]}` }, OPT_RISK[r.risk][0]));
    if (!isDont && OPT_CONF[r.conf]) chips.appendChild(el('span', { class: 'cat-chip' }, OPT_CONF[r.conf]));
    if (chips.childNodes.length) card.appendChild(chips);
    const acts = el('div', { class: 'opt-acts' });
    for (const a of r.actions || []) acts.appendChild(el('button', { class: `btn ${a.kind === 'price' || a.kind === 'activate' ? 'green' : 'dark'} sm`, onclick: e => optDo(r, a, e.currentTarget) }, a.label));
    acts.appendChild(el('button', { class: 'btn ghost sm', title: 'Esconde por 14 dias', onclick: () => { optHide(r.key); card.remove(); optRenderTabs(); } }, 'Ignorar'));
    card.appendChild(acts);
    return card;
  }
  async function optDo(r, a, btn) {
    if (a.kind === 'tab') { state.opt.tab = a.tab; optRenderTabs(); optRenderBody(); return; }
    if (a.kind === 'screen') { switchScreen(a.screen); return; }
    if (a.kind === 'url') { if (/^https:\/\//.test(a.url)) window.open(a.url, '_blank', 'noopener'); return; }
    if (a.kind === 'price') { if (await optSetPrice(r.item, a.from, a.value)) optAfterChange(r); return; }
    if (a.kind === 'activate' || a.kind === 'pause') {
      if (!await confirm(a.kind === 'pause' ? 'Pausar anúncio' : 'Reativar anúncio', `${optTitle(r.item)} (${r.item})`, a.kind === 'pause' ? 'Pausar' : 'Reativar')) return;
      btn.disabled = true;
      try { const x = await api('/api/catalog/action', { method: 'POST', body: { item_id: r.item, action: a.kind } }); toast(x.done ? `Feito: ${x.done}` : 'Feito', 'ok'); optAfterChange(r); }
      catch (e) { toast(e.message, 'err', 7000); btn.disabled = false; }
    }
  }
  function optAfterChange(r) { optHide(r.key); state.opt.recs = state.opt.recs.filter(x => x.key !== r.key); optRenderTabs(); optRenderBody(); }
  // any price change: says what is left, warns about big jumps, asks again below your minimum
  async function optSetPrice(id, from, to) {
    to = optR2(to);
    if (!(to > 0)) return false;
    const u = optEcon(id, to), change = from > 0 ? (to - from) / from * 100 : 0;
    const lines = [`${optTitle(id)} (${id}): de ${optBrl(from)} para ${optBrl(to)} (${change > 0 ? '+' : ''}${optPct(change)}).`];
    if (u) lines.push(`A ${optBrl(to)} sobram ~${optBrl(u.left)} por venda${u.profit != null ? ` (lucro ${optBrl(u.profit)})` : ''}.`);
    if (Math.abs(change) > 15) lines.push('Atenção: mudanças grandes de uma vez podem fazer o Mercado Livre pausar o anúncio por "mudança de preço incomum".');
    if (!await confirm('Mudar o preço no Mercado Livre', lines.join(' '), 'Mudar preço')) return false;
    const send = force => api('/api/catalog/apply', { method: 'POST', body: { item_id: id, price: to, from: Number(from) || undefined, ...(force ? { force: true } : {}) } });
    try {
      let r;
      try { r = await send(false); } catch (e) {
        if (e.status !== 409) throw e;
        if (!await confirm('Abaixo do seu mínimo', `${optBrl(to)} fica abaixo do preço mínimo que você definiu para este anúncio. Mudar mesmo assim?`, 'Mudar mesmo assim')) return false;
        r = await send(true);
      }
      const p = state.products.find(x => x.id === id); if (p) p.price = r.price;
      const e = state.opt.det[id]?.econ; if (e) e.price = r.price;
      toast(`Preço atualizado: ${optBrl(r.price)}`, 'ok');
      return true;
    } catch (e) { toast(e.message, 'err', 7000); return false; }
  }

  function optTable(headers, rows) {
    const t = el('table', { class: 'opt-table' });
    t.appendChild(el('thead', {}, el('tr', {}, ...headers.map(h => el('th', {}, h)))));
    const tb = el('tbody');
    rows.forEach(cells => tb.appendChild(el('tr', {}, ...cells.map((c, i) => el('td', { 'data-label': headers[i], ...(typeof c === 'string' && /^(R\$|[\d>—])/.test(c) ? { class: 'opt-num' } : {}) }, c)))));
    t.appendChild(tb);
    return el('div', { class: 'opt-table-wrap' }, t);
  }
  const optItemCell = (id, title, url) => {
    const d = el('div', { class: 'opt-item' });
    const safe = /^https:\/\//.test(url || '') ? url : itemUrl(id);
    d.append(el('a', { href: safe, target: '_blank', rel: 'noopener' }, optShort(title, 70)), el('span', { class: 'muted small' }, ` ${id}`));
    return d;
  };
  function optRenderBody() {
    const box = $('opt-body'); if (!box) return;
    box.innerHTML = '';
    const o = state.opt, tab = o.tab;
    if (tab === 'custos') { optRenderCosts(box); return; }
    if (!o.ov) { box.appendChild(el('p', { class: 'muted' }, 'Clique em "Analisar a conta" para ver as recomendações.')); return; }
    if (o.partial) box.appendChild(el('div', { class: 'opt-note warn small' }, `Análise parcial: ${o.partial}`));
    if (tab === 'acoes') {
      const list = optVisible(o.recs);
      box.appendChild(el('p', { class: 'muted small' }, 'Em ordem de prioridade: primeiro o que protege a conta, depois o que traz mais lucro. Cada sugestão diz o risco e o quanto dá para confiar no número. Nada muda sem o seu clique.'));
      if (!list.length) box.appendChild(el('p', { class: 'muted' }, 'Nenhuma ação sugerida agora. 👍'));
      list.forEach(r => box.appendChild(optCard(r)));
      return;
    }
    if (tab === 'naofaca') {
      box.appendChild(el('p', { class: 'muted small' }, 'Coisas que parecem boas (ganhar o catálogo, seguir a sugestão do ML, ativar o Flex) mas que agora tirariam lucro ou arriscariam a conta.'));
      const list = optVisible(o.dont);
      if (!list.length) box.appendChild(el('p', { class: 'muted' }, 'Nada a evitar agora.'));
      list.forEach(r => box.appendChild(optCard(r, true)));
      return;
    }
    if (tab === 'parados') {
      const rows = o.rows.parados;
      if (!rows.length) { box.appendChild(el('p', { class: 'muted' }, 'Nenhum anúncio parado. 👍')); return; }
      const ST = { inactive: 'Inativo', under_review: 'Em revisão', paused: 'Pausado', active: 'Ativo' };
      box.appendChild(el('p', { class: 'muted small' }, 'O motivo vem do Mercado Livre. Os que vendiam aparecem primeiro — são os que valem corrigir antes.'));
      box.appendChild(optTable(['Anúncio', 'Situação', 'Motivo e o que fazer', 'Vendas (28 dias)'], rows.map(r => [
        optItemCell(r.x.id, r.x.title, r.x.permalink),
        el('span', { class: `cat-chip ${r.x.status === 'paused' ? 'warn' : 'bad'}` }, ST[r.x.status] || r.x.status),
        el('span', { class: 'small' }, r.why || '—'),
        r.s ? `${r.s.u28}${r.lost != null ? ` (~${optBrl(r.lost)}/mês)` : ''}` : '—'])));
      return;
    }
    if (tab === 'catalogo') {
      const rows = o.rows.catalogo;
      if (!rows.length) { box.appendChild(el('p', { class: 'muted' }, 'Nenhum anúncio de catálogo ativo.')); return; }
      box.appendChild(el('p', { class: 'muted small' }, 'Ganhar o catálogo só vale quando o lucro do mês sobe: menos lucro por venda × mais vendas. "Precisa vender" é quanto você teria que vender por dia ganhando para empatar com hoje.'));
      const V = { vale: 'ok', 'não vale': 'bad', testar: 'warn', ganhando: 'ok', perdendo: 'warn' };
      box.appendChild(optTable(['Anúncio', 'Hoje', 'Para ganhar', 'Por venda hoje × ganhando', 'Vende/dia', 'Precisa vender', 'Veredito'], rows.map(r => [
        optItemCell(r.id, r.title), optBrl(r.cur), r.ptw > 0 && r.status === 'competing' ? optBrl(r.ptw) : '—',
        r.now ? `${optBrl(r.now.value)}${r.win ? ` × ${optBrl(r.win.value)}` : ''} (${r.now.kind})` : '—', optN1(r.rate), r.need != null ? `> ${optN1(r.need)}/dia` : '—',
        el('span', { class: `cat-chip ${V[r.verdict] || ''}`, title: r.note || '' }, r.verdict + (r.note ? ` — ${r.note}` : ''))])));
      return;
    }
    if (tab === 'precos') {
      const rows = o.rows.precos;
      if (!rows.length) { box.appendChild(el('p', { class: 'muted' }, 'O Mercado Livre não tem sugestões de preço para os seus anúncios agora.')); return; }
      box.appendChild(el('p', { class: 'muted small' }, 'São as sugestões do próprio Mercado Livre ("Preços para gerenciar"), conferidas com a sua tarifa, frete e custo. Elas servem para vender mais na plataforma — nem sempre deixam mais no seu bolso.'));
      const V = { 'pode subir': 'ok', 'não siga': 'bad', 'só se vender mais': 'warn' };
      box.appendChild(optTable(['Anúncio', 'Seu preço', 'Sugestão do ML', 'Por venda hoje × sugestão', 'Veredito'], rows.map(r => [
        optItemCell(r.id, r.title), optBrl(r.cur), optBrl(r.sug), r.now && r.at ? `${optBrl(r.now.value)} × ${optBrl(r.at.value)} (${r.now.kind})` : '—',
        el('span', { class: `cat-chip ${V[r.verdict] || ''}` }, r.verdict || '—')])));
      return;
    }
    if (tab === 'qualidade') {
      const rows = o.rows.qualidade;
      if (!rows.length) { box.appendChild(el('p', { class: 'muted' }, 'Nenhuma melhoria pendente nos anúncios analisados.')); return; }
      box.appendChild(el('p', { class: 'muted small' }, 'O que o Mercado Livre diz que falta em cada anúncio (os que mais vendem primeiro). São melhorias sem risco que aumentam a exposição.'));
      box.appendChild(optTable(['Anúncio', 'Nota', 'O que falta'], rows.map(r => {
        const ul = el('ul', { class: 'opt-ul small' });
        r.q.pending.slice(0, 4).forEach(x => ul.appendChild(el('li', {}, x.mode === 'warning' ? '⚠ ' : '', x.title, ...(x.link ? [' ', el('a', { href: x.link, target: '_blank', rel: 'noopener' }, x.label || 'abrir')] : []))));
        return [optItemCell(r.id, r.title), `${r.q.score ?? '—'}${r.q.level ? ` · ${r.q.level}` : ''}`, ul];
      })));
    }
  }

  // ── Custos: the same field the Catálogo screen uses ──
  async function optRenderCosts(box) {
    box.appendChild(el('p', { class: 'muted small' }, 'Quanto cada produto custa para você (compra + embalagem + o que mais entrar). Com o custo o otimizador mostra o lucro, não só a sobra depois da tarifa e do frete.'));
    const imp = el('details', { class: 'templates-section' }, el('summary', {}, 'Importar de uma planilha'),
      el('p', { class: 'muted small' }, 'Cole duas colunas copiadas da planilha: o código do anúncio (MLB…) ou o SKU, e o custo. Uma linha por produto. Ex.: MLB1234567890;45,90'),
      el('textarea', { id: 'opt-cost-import', rows: '5', style: 'width:100%' }),
      el('button', { class: 'btn dark sm', onclick: () => optImportCosts() }, 'Preencher a tabela'), el('span', { class: 'muted small', id: 'opt-cost-imp-res', style: 'margin-left:8px' }));
    box.appendChild(imp);
    const wrap = el('div', { id: 'opt-cost-list' }, el('div', { class: 'muted small' }, 'Carregando seus anúncios…'));
    box.appendChild(wrap);
    try {
      if (!state.opt.costs) state.opt.costs = (await api('/api/opt/costs')).items || [];
    } catch (e) { wrap.innerHTML = ''; wrap.appendChild(el('div', { class: 'opt-err small' }, e.message)); return; }
    wrap.innerHTML = '';
    const items = state.opt.costs;
    const filter = el('input', { class: 'search', placeholder: '🔍 Filtrar…', style: 'width:100%;margin:8px 0' });
    const tbl = el('div');
    const draw = () => {
      const q = crFold(filter.value);
      tbl.innerHTML = '';
      const vis = items.filter(i => !q || crFold(`${i.title} ${i.id} ${i.sku || ''}`).includes(q)).slice(0, 300);
      tbl.appendChild(optTable(['Anúncio', 'Preço', 'Custo (R$)'], vis.map(i => {
        const inp = el('input', { type: 'number', min: '0', step: '0.01', class: 'opt-cost-in', 'data-id': i.id, value: i.cost > 0 ? String(i.cost) : '' });
        inp.addEventListener('input', () => { i._new = inp.value; });
        if (i._new !== undefined) inp.value = i._new;
        return [optItemCell(i.id, `${i.title}${i.sku ? ` · SKU ${i.sku}` : ''}`), optBrl(i.price), inp];
      })));
      if (items.length > vis.length) tbl.appendChild(el('p', { class: 'muted small' }, `Mostrando ${vis.length} de ${items.length} — use o filtro.`));
    };
    filter.addEventListener('input', draw);
    const save = el('button', { class: 'btn green', onclick: async () => {
      const ch = {};
      for (const i of items) if (i._new !== undefined) { const v = String(i._new).trim(); if (v === '' ? i.cost > 0 : Math.abs(Number(v.replace(',', '.')) - i.cost) > 0.001) ch[i.id] = v; }
      if (!Object.keys(ch).length) { toast('Nada mudou', 'warn'); return; }
      save.disabled = true;
      try {
        const r = await api('/api/opt/costs', { method: 'POST', body: { costs: ch } });
        for (const i of items) if (ch[i.id] !== undefined) { i.cost = Number(String(ch[i.id]).replace(',', '.')) || 0; delete i._new; }
        for (const [id, v] of Object.entries(ch)) { const e = state.opt.det[id]?.econ; if (e) e.cost = Number(String(v).replace(',', '.')) || 0; }
        if (state.opt.ov) optBuild();
        optRenderTabs();
        toast(`${r.updated} custo(s) salvo(s)`, 'ok');
      } catch (e) { toast(e.message, 'err', 7000); }
      finally { save.disabled = false; }
    } }, 'Salvar custos');
    wrap.append(filter, tbl, el('div', { class: 'toolbar', style: 'margin-top:10px' }, save));
    draw();
  }
  // "MLB123;45,90", "SKU-1<TAB>R$ 45,90" or "MLB-123 45.90"
  function optParseMoney(s) {
    s = String(s || '').replace(/[R$\s]/g, '');
    if (/,\d{1,2}$/.test(s)) s = s.replace(/\./g, '').replace(',', '.');
    else s = s.replace(/,/g, '');
    const n = Number(s);
    return isFinite(n) && n >= 0 ? optR2(n) : null;
  }
  function optImportCosts() {
    const txt = $('opt-cost-import')?.value || '', items = state.opt.costs || [];
    let ok = 0; const miss = [];
    for (const line of txt.split(/\r?\n/)) {
      const l = line.trim(); if (!l) continue;
      const m = l.match(/^(.+?)[;\t|]\s*(R?\$?\s*[\d.,]+)\s*$/) || l.match(/^(\S+)\s+(R?\$?\s*[\d.,]+)\s*$/);
      if (!m) { miss.push(l.slice(0, 30)); continue; }
      const key = m[1].trim().replace(/^"|"$/g, ''), val = optParseMoney(m[2]);
      const id = (key.toUpperCase().replace(/^MLB-?/, 'MLB').match(/^MLB\d+$/) || [])[0];
      const it = items.find(i => (id && i.id === id) || (i.sku && crFold(i.sku) === crFold(key)) || crFold(i.title) === crFold(key));
      if (!it || val == null) { miss.push(key.slice(0, 30)); continue; }
      it._new = String(val); ok++;
    }
    const res = $('opt-cost-imp-res');
    if (res) res.textContent = `${ok} preenchido(s)${miss.length ? ` · não achei: ${miss.slice(0, 5).join(', ')}${miss.length > 5 ? '…' : ''}` : ''} — confira e clique em Salvar custos.`;
    // the visible fields show the new values right away (the others keep them until you filter)
    document.querySelectorAll('.opt-cost-in[data-id]').forEach(inp => { const it = items.find(i => i.id === inp.getAttribute('data-id')); if (it && it._new !== undefined) inp.value = it._new; });
  }

  // ── Ajustes ──
  function optRenderSettings(box) {
    const c = state.opt.cfg || { min_margin_pct: 10, limits: { claims: 2, cancellations: 1.5, delayed: 10 }, weekly: { enabled: false, weekday: 1, hour: 9 }, tax_pct: 0 };
    const num = (id, v, step = '0.1') => el('input', { type: 'number', id, min: '0', step, value: String(v ?? '') });
    const days = ['Domingo', 'Segunda', 'Terça', 'Quarta', 'Quinta', 'Sexta', 'Sábado'];
    const wd = el('select', { id: 'opt-w-day' }); days.forEach((d, i) => { const op = el('option', { value: String(i) }, d); if (i === Number(c.weekly?.weekday)) op.selected = true; wd.appendChild(op); });
    const hr = el('select', { id: 'opt-w-hour' }); for (let h = 0; h < 24; h++) { const op = el('option', { value: String(h) }, `${String(h).padStart(2, '0')}:00`); if (h === Number(c.weekly?.hour)) op.selected = true; hr.appendChild(op); }
    const on = el('input', { type: 'checkbox', id: 'opt-w-on' }); on.checked = !!c.weekly?.enabled;
    box.append(
      el('div', { class: 'form-grid opt-form' },
        el('label', { 'data-help': 'Quanto do preço precisa sobrar de lucro, depois de tarifas, frete, custo do produto e imposto, para o otimizador considerar que a venda vale a pena.' }, 'Margem mínima (% do preço) — abaixo disso o otimizador diz "não vale"', num('opt-min-margin', c.min_margin_pct)),
        taxLine(c.tax_pct),
        el('div', { class: 'cr-sub', 'data-help': 'A cor da sua reputação no Mercado Livre depende das reclamações, das vendas canceladas por você e dos despachos com atraso. Acima dos limites, a conta sai do verde e vende menos.' }, 'Limites do verde (o otimizador avisa a partir de 80% do limite)'),
        el('label', {}, 'Reclamações (%)', num('opt-l-claims', c.limits?.claims)),
        el('label', {}, 'Canceladas por você (%)', num('opt-l-cancel', c.limits?.cancellations)),
        el('label', {}, 'Despachos com atraso (%)', num('opt-l-delay', c.limits?.delayed)),
        el('p', { class: 'muted small' }, 'Os valores padrão são os publicados em guias para vendedores. O Mercado Livre pode mudar os limites — ajuste se o seu painel do ML mostrar outros.'),
        el('div', { class: 'cr-sub' }, 'Resumo semanal no Telegram'),
        el('label', { class: 'switch-row' }, on, el('span', {}, 'Enviar toda semana: reputação, pendências, anúncios parados e as principais ações da última análise')),
        el('div', { class: 'cr-row3' }, el('label', {}, 'Dia', wd), el('label', {}, 'Hora (Brasília)', hr))),
      el('div', { class: 'toolbar', style: 'margin-top:12px' }, el('button', { class: 'btn green', onclick: optSaveSettings }, 'Salvar ajustes')));
  }
  // Configurações → Otimizador (v6.40)
  async function loadOptCfgSection() {
    const box = $('opt-cfg-body'); if (!box) return;
    try { state.opt.cfg = await api('/api/opt/config'); }
    catch (e) { box.innerHTML = ''; box.appendChild(el('div', { class: 'muted small' }, `Não deu para carregar (${e.message}).`)); return; }
    box.innerHTML = '';
    optRenderSettings(box);
  }
  async function optSaveSettings() {
    const v = id => $(id)?.value;
    const body = { min_margin_pct: v('opt-min-margin'), limits: { claims: v('opt-l-claims'), cancellations: v('opt-l-cancel'), delayed: v('opt-l-delay') },
      weekly: { enabled: !!$('opt-w-on')?.checked, weekday: v('opt-w-day'), hour: v('opt-w-hour') } };
    try {
      const r = await api('/api/opt/config', { method: 'POST', body });
      state.opt.cfg = { ...r, tax_pct: state.opt.cfg?.tax_pct ?? r.tax_pct ?? 0 };
      if (state.opt.ov) { optBuild(); optRenderKpis(); optRenderTabs(); }
      toast('Ajustes salvos', 'ok');
    } catch (e) { toast(e.message, 'err', 7000); }
  }

  // ════════════ ANÁLISE DE VENDAS (Estatísticas) ════════════
  // Busca os pedidos do período direto do Mercado Livre (via Worker), localiza
  // os compradores e calcula tudo aqui no navegador. Nada disso grava no KV.
  const UF_INFO = {
    AC: ['Acre', 'Norte', 0.83], AL: ['Alagoas', 'Nordeste', 3.13], AP: ['Amapá', 'Norte', 0.73], AM: ['Amazonas', 'Norte', 3.94],
    BA: ['Bahia', 'Nordeste', 14.14], CE: ['Ceará', 'Nordeste', 8.79], DF: ['Distrito Federal', 'Centro-Oeste', 2.82], ES: ['Espírito Santo', 'Sudeste', 3.83],
    GO: ['Goiás', 'Centro-Oeste', 7.06], MA: ['Maranhão', 'Nordeste', 6.78], MT: ['Mato Grosso', 'Centro-Oeste', 3.66], MS: ['Mato Grosso do Sul', 'Centro-Oeste', 2.76],
    MG: ['Minas Gerais', 'Sudeste', 20.54], PA: ['Pará', 'Norte', 8.12], PB: ['Paraíba', 'Nordeste', 3.97], PR: ['Paraná', 'Sul', 11.44],
    PE: ['Pernambuco', 'Nordeste', 9.06], PI: ['Piauí', 'Nordeste', 3.27], RJ: ['Rio de Janeiro', 'Sudeste', 16.05], RN: ['Rio Grande do Norte', 'Nordeste', 3.30],
    RS: ['Rio Grande do Sul', 'Sul', 10.88], RO: ['Rondônia', 'Norte', 1.58], RR: ['Roraima', 'Norte', 0.64], SC: ['Santa Catarina', 'Sul', 7.61],
    SP: ['São Paulo', 'Sudeste', 44.41], SE: ['Sergipe', 'Nordeste', 2.21], TO: ['Tocantins', 'Norte', 1.51],
  }; // população: Censo IBGE 2022, em milhões
  const POP_TOTAL = Object.values(UF_INFO).reduce((s, x) => s + x[2], 0);
  const REGIONS = ['Norte', 'Nordeste', 'Centro-Oeste', 'Sudeste', 'Sul'];
  // mapa esquemático: cada estado é um quadrado (coluna, linha)
  const TILE_POS = { RR: [1, 0], AP: [2, 0], AM: [1, 1], PA: [2, 1], MA: [3, 1], CE: [4, 1], RN: [5, 1], AC: [0, 2], RO: [1, 2], MT: [2, 2],
    TO: [3, 2], PI: [4, 2], PB: [5, 2], MS: [2, 3], GO: [3, 3], BA: [4, 3], PE: [5, 3], SP: [2, 4], DF: [3, 4], MG: [4, 4], AL: [5, 4],
    PR: [2, 5], RJ: [3, 5], ES: [4, 5], SE: [5, 5], SC: [2, 6], RS: [2, 7] };
  const WEEKDAYS = ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb'];
  const brl = v => 'R$ ' + Number(v || 0).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const brlShort = v => {
    v = Number(v || 0);
    if (Math.abs(v) >= 1e6) return 'R$ ' + (v / 1e6).toLocaleString('pt-BR', { maximumFractionDigits: 1 }) + ' mi';
    if (Math.abs(v) >= 1e4) return 'R$ ' + (v / 1e3).toLocaleString('pt-BR', { maximumFractionDigits: 1 }) + ' mil';
    return 'R$ ' + v.toLocaleString('pt-BR', { maximumFractionDigits: 0 });
  };
  const pctf = (x, d = 1) => (Number.isFinite(x) ? (x * 100).toLocaleString('pt-BR', { maximumFractionDigits: d }) : '0') + '%';
  const intf = v => Number(v || 0).toLocaleString('pt-BR');
  const brDayOf = ms => new Date(ms - 3 * 3600000).toISOString().slice(0, 10);
  // "dd/mm/aaaa hh:mm" in Brasília time, whatever the computer's time zone
  const brDateTime = ms => { const x = new Date(ms - 3 * 3600000).toISOString(); return `${x.slice(8, 10)}/${x.slice(5, 7)}/${x.slice(0, 4)} ${x.slice(11, 16)}`; };
  const brHourOf = ms => new Date(ms - 3 * 3600000).getUTCHours();
  const brWdOf = ms => new Date(ms - 3 * 3600000).getUTCDay();
  const addDays = (d, n) => new Date(Date.parse(d + 'T12:00:00Z') + n * 86400000).toISOString().slice(0, 10);
  const fmtDay = d => d ? d.split('-').reverse().join('/') : '';
  const fold = s => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();

  state.an = { range: '30', uf: '', region: '', lt: '', item: '', payg: '', rules: null, cache: {}, cur: null, prev: null, per: null, geo: { b: {}, s: {} }, claims: {}, log: [], busy: false };

  function anStatus(t) { const s = $('an-status'); if (s) s.textContent = t || ''; }

  const AN_MAX_BACK = 365; // o Mercado Livre entrega até 12 meses para trás
  // v6.41: older months come from the order archive the server keeps from now on
  const MONTH_PT = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'];
  const monthPt = m => { const [y, mo] = String(m || '').split('-'); return mo ? `${MONTH_PT[Number(mo) - 1]}/${y}` : ''; };
  function anMinDay() {
    const live = addDays(brDayOf(Date.now()), -AN_MAX_BACK), a = state.an.arch;
    return a?.on && a.oldest && a.oldest < live ? a.oldest : live;
  }
  async function anArchLoad() {
    try { state.an.arch = await api('/api/analytics/archive'); } catch { state.an.arch = null; }
    anArchRender();
    for (const id of ['an-from', 'an-to']) { const i = $(id); if (i) i.min = anMinDay(); }
  }
  function anArchRender() {
    const box = $('an-arch'); if (!box) return;
    const a = state.an.arch;
    box.innerHTML = '';
    if (!a) return;
    if (!a.on) {
      box.append('🗄 Arquivo de pedidos desligado — a análise vai só até 12 meses atrás (o limite do Mercado Livre). ',
        el('button', { class: 'btn ghost sm', type: 'button', onclick: () => anArchSet(true) }, 'Ligar'));
      return;
    }
    const n = a.months.length;
    box.append(n
      ? `🗄 Arquivo de pedidos: ${n} ${n > 1 ? 'meses guardados' : 'mês guardado'} (${monthPt(a.months[0])}${n > 1 ? ` a ${monthPt(a.months[n - 1])}` : ''}, ${intf(a.orders)} pedidos). O Mercado Livre só entrega 12 meses; o que sai desse prazo continua aqui para a análise. `
      : `🗄 O Mercado Livre só entrega os pedidos dos últimos 12 meses. A partir de agora o sistema guarda cada mês fechado (45 dias depois de acabar)${a.working || a.next ? ` — começando por ${monthPt(a.working || a.next)}` : ''}; com o tempo, a análise passa de 12 meses. Os meses que já saíram do Mercado Livre não têm como voltar. `,
      el('button', { class: 'btn ghost sm', type: 'button', onclick: anArchOff }, 'Desligar e apagar'));
  }
  async function anArchOff() {
    if (!await confirm('Arquivo de pedidos', 'Desligar o arquivo e apagar os meses guardados? A análise volta a ir só até 12 meses atrás. Dá para ligar de novo, mas os meses que já tiverem saído do Mercado Livre não voltam.', 'Desligar e apagar', true)) return;
    try { await api('/api/analytics/archive', { method: 'POST', body: { delete: true, off: true } }); toast('Arquivo de pedidos desligado e apagado', 'ok'); }
    catch (e) { toast(e.message, 'err'); }
    anArchLoad();
  }
  async function anArchSet(on) {
    try { await api('/api/analytics/archive', { method: 'POST', body: { on } }); toast(on ? 'Arquivo de pedidos ligado' : 'Arquivo de pedidos desligado', 'ok'); }
    catch (e) { toast(e.message, 'err'); }
    anArchLoad();
  }
  function anPeriod() {
    const today = brDayOf(Date.now());
    const r = state.an.range;
    let from, to = today;
    if (r === 'custom') { from = $('an-from')?.value || ''; to = $('an-to')?.value || today; }
    else if (r === 'month') from = today.slice(0, 8) + '01';
    else if (r === 'lastmonth') { to = addDays(today.slice(0, 8) + '01', -1); from = to.slice(0, 8) + '01'; }
    else from = addDays(today, -((parseInt(r) || 30) - 1));
    if (!from || !/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) return null;
    if (to > today) to = today;
    const days = Math.round((Date.parse(to) - Date.parse(from)) / 86400000) + 1;
    let prevTo = addDays(from, -1), prevFrom = addDays(prevTo, -(days - 1));
    if (r === 'month' || r === 'lastmonth') {
      // mês corrente × mesmos dias do mês anterior; mês passado × o mês antes dele
      prevFrom = addDays(from, -1).slice(0, 8) + '01';
      prevTo = r === 'lastmonth' ? addDays(from, -1) : [addDays(prevFrom, days - 1), addDays(from, -1)].sort()[0];
    }
    const minDay = anMinDay();
    return { from, to, days, prevFrom, prevTo, minDay, tooOld: from < minDay, cmpOk: prevFrom >= minDay };
  }

  function splitRange(from, to, maxDays = 31) {
    const out = [];
    for (let a = from; a <= to;) { let b = addDays(a, maxDays - 1); if (b > to) b = to; out.push([a, b]); a = addDays(b, 1); }
    return out;
  }

  // Busca em janelas de até 31 dias; uma janela com mais de 1.000 pedidos é
  // dividida ao meio (buscas muito longas por página podem ser cortadas pelo ML).
  async function anFetchOrders(from, to, label) {
    const out = [], missing = new Set();
    const windows = splitRange(from, to);
    while (windows.length) {
      const [a, b] = windows.shift();
      let offset = 0;
      for (let g = 0; g < 80; g++) {
        let r;
        try { r = await api(`/api/analytics/orders?from=${a}&to=${b}&offset=${offset}`); }
        catch (e) {
          if (e.data && Array.isArray(e.data.orders)) out.push(...e.data.orders);
          return { orders: out, partial: e.message };
        }
        if (offset === 0 && r.total > 1000 && a < b) {
          const half = Math.floor((Date.parse(b) - Date.parse(a)) / 86400000 / 2);
          const mid = addDays(a, half);
          windows.unshift([a, mid], [addDays(mid, 1), b]);
          break;
        }
        out.push(...(r.orders || []));
        for (const m of r.missing || []) missing.add(m);
        anStatus(`${label}: ${intf(out.length)} pedido(s)…`);
        if (r.next_offset == null) break;
        offset = r.next_offset;
        if (out.length >= 10000) return { orders: anDedupe(out), partial: 'limite de 10.000 pedidos por análise' };
      }
    }
    // months older than 12 months that the archive doesn't have (it started later, or was off)
    return { orders: anDedupe(out), partial: missing.size ? `sem pedidos guardados de ${[...missing].sort().map(monthPt).join(', ')} (o arquivo de pedidos não tem esses meses)` : '' };
  }
  // the same order never counts twice (paging can overlap if new orders arrive mid-search)
  function anDedupe(list) {
    const seen = new Set();
    return list.filter(o => { const k = String(o.id); if (seen.has(k)) return false; seen.add(k); return true; });
  }

  // ── localização: cache no navegador (cidade do cadastro muda pouco) ──
  const GEO_KEY = 'mlas_geo_v1', CLAIM_KEY = 'mlas_claims_v1', AN_LAST_KEY = 'mlas_an_last';
  function geoLoad() {
    try { const g = JSON.parse(localStorage.getItem(GEO_KEY) || '{}') || {}; return { b: g.b || {}, s: g.s || {} }; }
    catch { return { b: {}, s: {} }; }
  }
  function geoSave(g) {
    try {
      const b = Object.entries(g.b);
      if (b.length > 20000) g.b = Object.fromEntries(b.sort((x, y) => y[1][2] - x[1][2]).slice(0, 15000));
      localStorage.setItem(GEO_KEY, JSON.stringify(g));
    } catch { /* armazenamento cheio: segue só em memória */ }
  }
  function geoOf(o, g) {
    const s = o.sh && g.s[o.sh];
    if (s && s[0]) return { s: s[0], c: s[1] || '' };
    const b = g.b[o.b];
    return b ? { s: b[0] || '', c: b[1] || '' } : { s: '', c: '' };
  }
  async function anLocate(orders) {
    const g = geoLoad(); const now = Date.now();
    const fresh = e => e && now - e[2] < 90 * 86400000;
    const okId = x => /^\d{1,20}$/.test(String(x || ''));
    const buyers = [...new Set(orders.map(o => o.b).filter(okId))].filter(id => !fresh(g.b[id]));
    const ships = [...new Set(orders.map(o => o.sh).filter(okId))].filter(id => !g.s[id]).slice(0, 150);
    let i = 0, si = 0, multiget = true;
    for (let guard = 0; guard < 200 && (i < buyers.length || si < ships.length); guard++) {
      const bChunk = buyers.slice(i, i + (multiget ? 400 : 35));
      const sChunk = bChunk.length ? [] : ships.slice(si, si + 10);
      let r;
      try { r = await api('/api/analytics/locate', { method: 'POST', body: { buyers: bChunk, shipments: sChunk, multiget } }); }
      catch (e) { break; }
      const rb = r.buyers || {}, rs = r.shipments || {};
      for (const [id, v] of Object.entries(rb)) g.b[id] = [v.s || '', v.c || '', now];
      for (const [id, v] of Object.entries(rs)) g.s[id] = [v.s || '', v.c || '', now];
      multiget = r.multiget !== false;
      let k = 0; while (k < bChunk.length && bChunk[k] in rb) k++;
      let ks = 0; while (ks < sChunk.length && sChunk[ks] in rs) ks++;
      i += k; si += ks;
      anStatus(`Localizando compradores: ${intf(Math.min(i, buyers.length))} de ${intf(buyers.length)}…`);
      if (r.rate_limited || r.transient) { toast('O Mercado Livre não respondeu a tudo agora — parte das localizações fica para a próxima análise', 'warn', 6000); break; }
      if (!k && !ks) break;
      await new Promise(res => setTimeout(res, 300)); // a breath between calls: the Auto Sender shares the quota
    }
    geoSave(g);
    return g;
  }
  async function anClaims(orders) {
    let c; try { c = JSON.parse(localStorage.getItem(CLAIM_KEY) || '{}') || {}; } catch { c = {}; }
    // closed claims are kept in this browser; open or never-seen ones are asked again (up to 300 per analysis)
    const ids = [...new Set(orders.flatMap(o => o.md || []))].filter(id => !c[id] || c[id].status !== 'closed').slice(0, 300);
    for (let i = 0; i < ids.length; i += 30) {
      if (i) await new Promise(res => setTimeout(res, 250));
      anStatus(`Consultando reclamações: ${intf(Math.min(i + 30, ids.length))} de ${intf(ids.length)}…`);
      try {
        const r = await api('/api/analytics/claims', { method: 'POST', body: { ids: ids.slice(i, i + 30) } });
        for (const [id, v] of Object.entries(r.claims || {})) if (v) c[id] = v;
        if (r.rate_limited) break;
      } catch { break; }
    }
    try { localStorage.setItem(CLAIM_KEY, JSON.stringify(c)); } catch { /* ignore */ }
    return c;
  }

  // ── classificação e agregação ──
  // "confirmed" is the order's initial status, even before payment (ML docs) —
  // only paid / partially refunded orders count as sales
  const PAID_ST = ['paid', 'partially_refunded'];
  const CANCEL_ST = ['cancelled', 'pending_cancel', 'invalid'];
  function anClassify(o) {
    const pays = o.pay || [];
    const paid = PAID_ST.includes(o.st);
    const wasPaid = pays.some(p => ['approved', 'refunded', 'charged_back', 'partially_refunded', 'in_mediation'].includes(p.s));
    const cancelledAfterPay = CANCEL_ST.includes(o.st) && wasPaid;
    const claim = (o.md || []).length > 0;
    const chargeback = pays.some(p => p.s === 'charged_back');
    const units = (o.it || []).reduce((s, x) => s + (x.q || 1), 0);
    return {
      paid, cancelledAfterPay, unpaid: !paid && !cancelledAfterPay, claim, chargeback, units,
      inMediation: pays.some(p => p.s === 'in_mediation'),
      base: paid || cancelledAfterPay,
      gross: paid ? Number(o.tot) || 0 : 0,
      fees: paid ? (o.it || []).reduce((s, x) => s + (x.f || 0) * (x.q || 1), 0) : 0,
      refunds: paid ? pays.reduce((s, p) => s + (p.r || 0), 0) : 0,
      problem: cancelledAfterPay || claim || chargeback,
    };
  }
  function anCancelReason(o) {
    const cx = o.cx || {};
    const by = { buyer: 'comprador', seller: 'você (vendedor)', mediator: 'Mercado Livre', fraud: 'Mercado Livre (fraude)' }[cx.by] || (cx.by || 'não informado');
    return { by, why: cx.ds || cx.code || 'sem descrição' };
  }

  // ── o que entra no faturamento ──
  // Cancelled and unpaid orders never count. On top of that, these paid sales
  // can be left out (your choice, saved in this browser):
  const AN_RULES_KEY = 'mlas_an_rules';
  const AN_RULES_DEFAULT = { refund: true, claim: true, chargeback: true, fraud: true, transit: false };
  const AN_RULE_LABEL = { refund: 'devolvidos ou estornados', claim: 'com reclamação aberta ou perdida', chargeback: 'contestação no cartão', fraud: 'risco de fraude', transit: 'ainda não entregues' };
  function anLoadRules() {
    try { return { ...AN_RULES_DEFAULT, ...(JSON.parse(localStorage.getItem(AN_RULES_KEY) || '{}') || {}) }; }
    catch { return { ...AN_RULES_DEFAULT }; }
  }
  const anAnyRule = () => Object.values(state.an.rules || {}).some(Boolean);
  // a claim keeps the sale in the revenue only once it's closed in your favor
  function anClaimSettled(o, claims) {
    return (o.md || []).every(id => { const cl = claims && claims[id]; return !!cl && cl.status === 'closed' && /respondent/.test(String(cl.benefited || '')); });
  }
  // → { in: counts in the revenue?, amount, fees, why (rule that left it out), partial (refund deducted) }
  function anRevenueOf(o, c, claims) {
    if (!c.paid) return { in: false, amount: 0, fees: 0, why: '' };
    const R = state.an.rules || AN_RULES_DEFAULT, tags = o.tags || [];
    const out = why => ({ in: false, amount: 0, fees: 0, why });
    if (R.chargeback && c.chargeback) return out('chargeback');
    if (R.refund && c.refunds > 0 && c.refunds >= c.gross - 0.01) return out('refund');
    if (R.claim && (c.inMediation || (c.claim && !anClaimSettled(o, claims)))) return out('claim');
    if (R.fraud && tags.includes('fraud_risk_detected')) return out('fraud');
    if (R.transit && o.sh && !tags.includes('delivered')) return out('transit');
    if (R.refund && c.refunds > 0) return { in: true, amount: c.gross - c.refunds, fees: c.fees, why: '', partial: c.refunds };
    return { in: true, amount: c.gross, fees: c.fees, why: '' };
  }

  // ── outros recortes: formato, anúncio, forma de pagamento ──
  const PAY_GROUP = { credit_card: 'card', debit_card: 'card', prepaid_card: 'card', bank_transfer: 'pix', pix: 'pix', ticket: 'boleto', atm: 'boleto',
    account_money: 'account', digital_wallet: 'account', digital_currency: 'credit', consumer_credits: 'credit' };
  const PAY_LABEL = { card: 'Cartão', pix: 'Pix', boleto: 'Boleto', account: 'Saldo no Mercado Pago', credit: 'Mercado Crédito (parcelado sem cartão)', other: 'Outras formas' };
  function anPayGroup(o) {
    const pays = o.pay || [];
    const p = pays.find(x => x.s === 'approved') || pays[0] || {};
    return PAY_GROUP[p.m] || 'other';
  }

  function anAggregate(orders, g, claims) {
    // paid = sales that count in the revenue (with the rules above); paidAll = every paid order
    const A = { orders: 0, base: 0, paid: 0, paidAll: 0, gross: 0, grossAll: 0, fees: 0, refunds: 0, units: 0, cancel: 0, unpaid: 0, claims: 0, chargebacks: 0,
      problems: 0, located: 0, multiUnit: 0, buyers: new Map(), cancelBy: {}, cancelWhy: {}, claimWhy: {}, byDay: new Map(),
      byUF: new Map(), byCity: new Map(), byProd: new Map(), heat: Array.from({ length: 7 }, () => new Array(24).fill(0)),
      lt: { gold_special: { n: 0, gross: 0, fees: 0 }, gold_pro: { n: 0, gross: 0, fees: 0 } }, unknownGeo: { base: 0, gross: 0, paid: 0, problems: 0 },
      out: { n: 0, amount: 0, by: {}, partialN: 0, partial: 0 } };
    const bump = (map, key, init) => { let v = map.get(key); if (!v) { v = init(); map.set(key, v); } return v; };
    const placeInit = () => ({ base: 0, paid: 0, gross: 0, problems: 0, cancel: 0, claims: 0, buyers: new Set() });
    const refundsDeducted = !!(state.an.rules || AN_RULES_DEFAULT).refund;
    A.byMonth = new Map();
    for (const o of orders) {
      const c = anClassify(o);
      const rv = anRevenueOf(o, c, claims);
      A.orders++;
      // month by month: every order Mercado Livre returned, for checking against its own reports
      const mo = bump(A.byMonth, brDayOf(o.d).slice(0, 7), () => ({ orders: 0, paid: 0, sold: 0, out: 0, cancel: 0, unpaid: 0, gross: 0, units: 0 }));
      mo.orders++;
      if (c.paid) { mo.paid++; if (rv.in) { mo.sold++; mo.gross += rv.amount; mo.units += c.units; } else mo.out++; }
      else if (c.cancelledAfterPay) mo.cancel++;
      else mo.unpaid++;
      if (c.unpaid) { A.unpaid++; continue; }
      A.base++;
      if (c.paid) { A.paidAll++; A.grossAll += c.gross; }
      if (c.paid && !rv.in) {
        A.out.n++; A.out.amount += c.gross;
        const b = A.out.by[rv.why] = A.out.by[rv.why] || { n: 0, amount: 0 };
        b.n++; b.amount += c.gross;
      }
      if (rv.partial) { A.out.partialN++; A.out.partial += rv.partial; }
      const geo = g ? geoOf(o, g) : { s: '', c: '' };
      if (rv.in) {
        A.paid++; A.gross += rv.amount; A.fees += rv.fees; A.units += c.units;
        if (!refundsDeducted) A.refunds += c.refunds;
        if (c.units > 1) A.multiUnit++;
        const day = brDayOf(o.d);
        const dd = bump(A.byDay, day, () => ({ gross: 0, n: 0 })); dd.gross += rv.amount; dd.n++;
        A.heat[brWdOf(o.d)][brHourOf(o.d)]++;
        const it0 = (o.it || [])[0] || {};
        const lt = A.lt[it0.lt]; if (lt) { lt.n++; lt.gross += rv.amount; lt.fees += rv.fees; }
      }
      if (c.cancelledAfterPay) {
        A.cancel++;
        const r = anCancelReason(o);
        A.cancelBy[r.by] = (A.cancelBy[r.by] || 0) + 1;
        A.cancelWhy[r.why] = (A.cancelWhy[r.why] || 0) + 1;
      }
      if (c.claim) {
        A.claims++;
        for (const id of o.md) { const cl = claims && claims[id]; const why = cl ? cl.reason : 'motivo não consultado'; A.claimWhy[why] = (A.claimWhy[why] || 0) + 1; }
      }
      if (c.chargeback) A.chargebacks++;
      if (c.problem) A.problems++;
      // comprador
      const bu = bump(A.buyers, o.b || o.n, () => ({ nick: o.n, paid: 0, problems: 0, gross: 0, uf: geo.s }));
      if (rv.in) { bu.paid++; bu.gross += rv.amount; }
      if (c.problem) bu.problems++;
      // lugar
      if (geo.s) {
        A.located++;
        for (const [map, key] of [[A.byUF, geo.s], [A.byCity, geo.s + '|' + (geo.c || '?')]]) {
          const p = bump(map, key, placeInit);
          p.base++; if (rv.in) { p.paid++; p.gross += rv.amount; }
          if (c.problem) p.problems++; if (c.cancelledAfterPay) p.cancel++; if (c.claim) p.claims++;
          p.buyers.add(o.b);
        }
      } else { A.unknownGeo.base++; A.unknownGeo.gross += rv.amount; if (rv.in) A.unknownGeo.paid++; if (c.problem) A.unknownGeo.problems++; }
      // produto
      for (const it of (o.it || []).slice(0, 1)) {
        const p = bump(A.byProd, it.id, () => ({ title: it.t, base: 0, paid: 0, units: 0, gross: 0, fees: 0, problems: 0, premium: 0 }));
        p.base++; if (rv.in) { p.paid++; p.units += c.units; p.gross += rv.amount; p.fees += rv.fees; if (it.lt === 'gold_pro') p.premium++; }
        if (c.problem) p.problems++;
      }
    }
    A.net = A.gross - A.fees - A.refunds;
    A.ticket = A.paid ? A.gross / A.paid : 0;
    A.rate = x => A.base ? x / A.base : 0;
    A.uniqueBuyers = [...A.buyers.values()].filter(b => b.paid > 0).length;
    A.repeatBuyers = [...A.buyers.values()].filter(b => b.paid > 1).length;
    return A;
  }

  // ── filtros: região/estado (precisa da localização) e formato/anúncio/pagamento ──
  // Re-renders without fetching again. `geo: false` = everything except place
  // (the previous period has no locations, but can follow the other filters).
  function anFilterOrders(orders, { geo = true } = {}) {
    const { uf, region, lt, item, payg } = state.an;
    if (!uf && !region && !lt && !item && !payg) return orders;
    const g = state.an.geo;
    return orders.filter(o => {
      const it0 = (o.it || [])[0] || {};
      if (lt && it0.lt !== lt) return false;
      if (item && !(o.it || []).some(x => x.id === item)) return false;
      if (payg && anPayGroup(o) !== payg) return false;
      if (geo && (uf || region)) {
        const s = geoOf(o, g).s;
        if (!s) return false;
        if (uf) return s === uf;
        return !!(UF_INFO[s] && UF_INFO[s][1] === region);
      }
      return true;
    });
  }

  // ── execução ──
  async function anRun(force) {
    // a click while an analysis runs is not lost: it runs right after, with the latest choice
    if (state.an.busy) { state.an.pending = force || state.an.pending === 'force' ? 'force' : 'normal'; return; }
    const per = anPeriod();
    if (!per || per.from > per.to) { toast('Escolha um período válido', 'warn'); return; }
    if (per.tooOld) {
      const a = state.an.arch;
      toast(a?.on && a.months?.length
        ? `Dá para analisar a partir de ${fmtDay(per.minDay)}: os últimos 12 meses vêm do Mercado Livre e os mais antigos do arquivo de pedidos, que começa em ${monthPt(a.months[0])}.`
        : `O Mercado Livre só entrega os pedidos dos últimos 12 meses (a partir de ${fmtDay(per.minDay)}).${a?.on ? ' O sistema está guardando cada mês fechado: com o tempo, a análise vai além disso.' : ''}`, 'warn', 9000);
      return;
    }
    if (per.days > 366) { toast('Período máximo: 1 ano', 'warn'); return; }
    per.range = state.an.range;
    state.an.busy = true;
    const body = $('an-body'); if (body) body.classList.add('an-loading');
    const btn = $('btn-an-run'); if (btn) btn.disabled = true;
    try {
      const key = `${per.from}|${per.to}`;
      const fresh = c => c && !force && !c.partial && Date.now() - c.at < 30 * 60000;
      let cur = state.an.cache[key];
      if (!fresh(cur)) {
        const r = await anFetchOrders(per.from, per.to, 'Buscando pedidos');
        if (!r.orders.length && r.partial) {
          // nothing came back (e.g. Mercado Livre asked for a pause): keep showing the last good analysis
          toast(r.partial, 'warn', 8000);
          if (state.an.cur) { anRender(); anStatus(`⚠ ${r.partial} — mostrando a análise anterior.`); }
          else anStatus('⚠ ' + r.partial);
          return;
        }
        cur = { orders: r.orders, partial: r.partial, at: Date.now() };
        state.an.cache[key] = cur;
      }
      let prev = null;
      if ($('an-compare')?.checked && per.cmpOk) {
        const pk = `${per.prevFrom}|${per.prevTo}`;
        prev = state.an.cache[pk];
        if (!fresh(prev)) {
          const r = await anFetchOrders(per.prevFrom, per.prevTo, 'Período anterior');
          prev = { orders: r.orders, partial: r.partial, at: Date.now() };
          state.an.cache[pk] = prev;
        }
      }
      if (state.an.pending) return; // another period was chosen meanwhile — it runs next (data stays cached)
      anStatus('Localizando compradores…');
      state.an.geo = await anLocate(cur.orders);
      // claims of both periods: whether a claim was won by you decides if that sale stays in the revenue
      const withClaims = prev ? [...cur.orders, ...prev.orders] : cur.orders;
      if (withClaims.some(o => (o.md || []).length)) { anStatus('Consultando reclamações…'); state.an.claims = await anClaims(withClaims); }
      try { state.an.log = await api('/api/orders'); } catch { state.an.log = []; }
      Object.assign(state.an, { cur, prev, per });
      anSaveLast();
      anRender();
    } catch (e) { anStatus('Erro: ' + e.message); toast(e.message, 'err'); }
    finally {
      state.an.busy = false;
      if (body) body.classList.remove('an-loading');
      if (btn) btn.disabled = false;
      if (state.an.pending) { const f = state.an.pending === 'force'; state.an.pending = null; setTimeout(() => anRun(f), 0); }
    }
  }
  // The last analysis is kept in this browser (opens instantly next time). It
  // shares the ~5 MB storage with the draft of "Criar Anúncio" and the location
  // cache, so it stays small: without the previous period if needed, or not at all.
  function anSaveLast() {
    const { cur, prev, per } = state.an;
    const put = obj => {
      try { const t = JSON.stringify(obj); if (t.length > 1200000) return false; localStorage.setItem(AN_LAST_KEY, t); return true; }
      catch { return false; }
    };
    const range = per?.range || state.an.range;
    if (put({ per, range, cur, prev }) || put({ per, range, cur, prev: null })) return;
    try { localStorage.removeItem(AN_LAST_KEY); } catch { /* ignore */ }
  }
  function anRestore() {
    try {
      const d = JSON.parse(localStorage.getItem(AN_LAST_KEY) || 'null');
      if (!d || !d.cur || !d.per) return null;
      state.an.range = d.range || '30';
      if (state.an.range === 'custom') { if ($('an-from')) $('an-from').value = d.per.from; if ($('an-to')) $('an-to').value = d.per.to; }
      Object.assign(state.an, { cur: d.cur, prev: d.prev, per: d.per, geo: geoLoad() });
      try { state.an.claims = JSON.parse(localStorage.getItem(CLAIM_KEY) || '{}') || {}; } catch { /* ignore */ }
      state.an.cache[`${d.per.from}|${d.per.to}`] = d.cur;
      if (d.prev) state.an.cache[`${d.per.prevFrom}|${d.per.prevTo}`] = d.prev;
      return d.cur;
    } catch { return null; }
  }

  function initStats() {
    renderStats();
    anSyncFilterUI();
    anArchLoad();
    if (!state.an.cur) {
      const last = anRestore();
      anSyncFilterUI();
      if (last) anRender();
      if (!last || last.partial || Date.now() - last.at > 30 * 60000) anRun(false);
    } else anRender();
  }

  function anSyncFilterUI() {
    $$('[data-an-range]').forEach(b => b.classList.toggle('active', b.dataset.anRange === state.an.range));
    $('an-custom')?.classList.toggle('hidden', state.an.range !== 'custom');
    const reg = $('an-region'), ufSel = $('an-uf');
    if (reg && !reg.options.length) {
      reg.appendChild(el('option', { value: '' }, 'Todas as regiões'));
      REGIONS.forEach(r => reg.appendChild(el('option', { value: r }, r)));
    }
    if (reg) reg.value = state.an.region;
    if (ufSel) {
      ufSel.innerHTML = '';
      ufSel.appendChild(el('option', { value: '' }, state.an.region ? `Todos (${state.an.region})` : 'Todos os estados'));
      Object.entries(UF_INFO).filter(([, v]) => !state.an.region || v[1] === state.an.region)
        .sort((a, b) => a[1][0].localeCompare(b[1][0], 'pt-BR'))
        .forEach(([k, v]) => ufSel.appendChild(el('option', { value: k }, `${v[0]} (${k})`)));
      ufSel.value = state.an.uf;
    }
    const ltSel = $('an-lt');
    if (ltSel && !ltSel.options.length) {
      [['', 'Todos os formatos'], ['gold_special', 'Clássico'], ['gold_pro', 'Premium']].forEach(([v, t]) => ltSel.appendChild(el('option', { value: v }, t)));
    }
    if (ltSel) ltSel.value = state.an.lt;
    const paySel = $('an-pay');
    if (paySel && !paySel.options.length) {
      paySel.appendChild(el('option', { value: '' }, 'Todas as formas de pagamento'));
      Object.entries(PAY_LABEL).forEach(([v, t]) => paySel.appendChild(el('option', { value: v }, t)));
    }
    if (paySel) paySel.value = state.an.payg;
    anSyncItemOptions();
    if (!state.an.rules) state.an.rules = anLoadRules();
    $$('[data-an-rule]').forEach(cb => { cb.checked = !!state.an.rules[cb.dataset.anRule]; });
  }
  // listings sold in the period, most sold first
  function anSyncItemOptions() {
    const sel = $('an-item');
    if (!sel) return;
    const count = new Map();
    for (const o of (state.an.cur?.orders || [])) for (const it of (o.it || []).slice(0, 1)) {
      const c = count.get(it.id) || { n: 0, t: it.t }; c.n++; count.set(it.id, c);
    }
    if (state.an.item && !count.has(state.an.item)) state.an.item = '';
    sel.innerHTML = '';
    sel.appendChild(el('option', { value: '' }, count.size ? `Todos os anúncios (${intf(count.size)})` : 'Todos os anúncios'));
    [...count.entries()].sort((a, b) => b[1].n - a[1].n).slice(0, 300)
      .forEach(([id, c]) => sel.appendChild(el('option', { value: id }, `${String(c.t || id).slice(0, 60)} — ${intf(c.n)} pedido(s)`)));
    sel.value = state.an.item;
  }

  function wireAnalyticsHandlers() {
    if (!state.an.rules) state.an.rules = anLoadRules();
    $$('[data-an-range]').forEach(b => b.addEventListener('click', () => {
      state.an.range = b.dataset.anRange;
      anSyncFilterUI();
      if (state.an.range === 'custom') {
        // escolhe as duas datas e clica em "Aplicar"
        const today = brDayOf(Date.now());
        for (const id of ['an-from', 'an-to']) { const i = $(id); if (i) { i.max = today; i.min = anMinDay(); } }
        if ($('an-from') && !$('an-from').value) $('an-from').value = addDays(today, -29);
        if ($('an-to') && !$('an-to').value) $('an-to').value = today;
        $('an-from')?.focus();
        return;
      }
      anRun(false);
    }));
    bind('btn-an-apply', 'click', () => anRun(false));
    bind('btn-an-run', 'click', () => anRun(true));
    bind('an-compare', 'change', () => anRun(false));
    bind('an-region', 'change', e => { state.an.region = e.target.value; state.an.uf = ''; anSyncFilterUI(); anRender(); });
    bind('an-uf', 'change', e => { state.an.uf = e.target.value; anRender(); });
    bind('an-city-search', 'input', () => { clearTimeout(state.an.searchT); state.an.searchT = setTimeout(() => anRenderGeoTable(state.an.A), 250); });
    bind('btn-an-csv', 'click', anExportCSV);
    bind('an-lt', 'change', e => { state.an.lt = e.target.value; anRender(); });
    bind('an-item', 'change', e => { state.an.item = e.target.value; anRender(); });
    bind('an-pay', 'change', e => { state.an.payg = e.target.value; anRender(); });
    $$('[data-an-rule]').forEach(cb => cb.addEventListener('change', () => {
      state.an.rules = { ...(state.an.rules || anLoadRules()), [cb.dataset.anRule]: cb.checked };
      try { localStorage.setItem(AN_RULES_KEY, JSON.stringify(state.an.rules)); } catch { /* só nesta sessão */ }
      anRender();
    }));
    bind('btn-an-clear-filter', 'click', () => { Object.assign(state.an, { uf: '', region: '', lt: '', item: '', payg: '' }); anSyncFilterUI(); anRender(); });
    let rt;
    window.addEventListener('resize', () => { clearTimeout(rt); rt = setTimeout(() => { if (state.currentScreen === 'estatisticas' && state.an.A) anRenderRevenue(state.an.A); }, 200); });
  }

  // ── renderização ──
  function anRender() {
    const s = state.an;
    if (!s.cur) return;
    if (!s.rules) s.rules = anLoadRules();
    anSyncItemOptions();
    const slice = anFilterOrders(s.cur.orders);
    const A = anAggregate(slice, s.geo, s.claims);
    const filtered = !!(s.uf || s.region); // place filters: the previous period has no locations
    const sliced = !!(s.lt || s.item || s.payg);
    // Comparison: never against incomplete data, and when the period ends
    // today, the previous one is cut at the same point of its last day
    // (comparing 15 hours of today with 24 hours of a past day reads as a fall).
    s.cmp = { why: '', cutAt: null };
    let P = null;
    if (s.prev && !filtered) {
      if (s.prev.partial || s.cur.partial) s.cmp.why = 'Sem comparação: um dos períodos veio incompleto (o Mercado Livre pediu uma pausa) — clique em Atualizar.';
      else {
        let prevOrders = anFilterOrders(s.prev.orders, { geo: false });
        if (s.per.to === brDayOf(s.cur.at)) {
          const elapsed = s.cur.at - Date.parse(`${s.per.from}T00:00:00-03:00`);
          const limit = Date.parse(`${s.per.prevFrom}T00:00:00-03:00`) + elapsed;
          prevOrders = prevOrders.filter(o => o.d <= limit);
          s.cmp.cutAt = s.cur.at;
        }
        P = anAggregate(prevOrders, null, s.claims);
      }
    }
    s.A = A; s.P = P;
    $('an-empty')?.classList.toggle('hidden', A.orders > 0);
    $('an-results')?.classList.toggle('hidden', A.orders === 0);
    const fl = $('an-filter-label');
    if (fl) {
      const parts = [];
      if (s.uf || s.region) parts.push(s.uf ? UF_INFO[s.uf][0] : s.region);
      if (s.lt) parts.push(s.lt === 'gold_pro' ? 'Premium' : 'Clássico');
      if (s.item) parts.push(`anúncio ${s.item}`);
      if (s.payg) parts.push(PAY_LABEL[s.payg] || s.payg);
      fl.textContent = parts.length ? `Mostrando: ${parts.join(' · ')}${filtered ? ' · pedidos sem localização ficam de fora' : ''}` : '';
      $('btn-an-clear-filter')?.classList.toggle('hidden', !parts.length);
    }
    void sliced;
    anStatus(`${intf(s.cur.orders.length)} pedido(s) de ${fmtDay(s.per.from)} a ${fmtDay(s.per.to)} · dados de ${brDateTime(s.cur.at).slice(0, 5)}, ${brDateTime(s.cur.at).slice(11)}${s.cur.partial ? ' · ⚠ parcial: ' + s.cur.partial : ''}${s.prev?.partial ? ' · ⚠ período anterior incompleto' : ''}`);
    if (!A.orders) return;
    anRenderKPIs(A, P);
    anRenderRevenue(A);
    anRenderMonths(A);
    anRenderMap(A);
    anRenderTopUF(A);
    anRenderGeoTable(A);
    anRenderProblems(A);
    anRenderProducts(A);
    anRenderHeat(A);
    anRenderTips(anTips(A, P));
  }

  function anDelta(cur, prev, upIsGood = true, asPoints = false) {
    if (prev === null || prev === undefined || !Number.isFinite(prev)) return null;
    let d, txt;
    if (asPoints) { d = cur - prev; txt = `${d >= 0 ? '+' : '−'}${Math.abs(d * 100).toLocaleString('pt-BR', { maximumFractionDigits: 1 })} p.p.`; }
    else { if (!prev) return null; d = (cur - prev) / prev; txt = `${d >= 0 ? '+' : '−'}${pctf(Math.abs(d), 0)}`; }
    if (Math.abs(d) < 0.0005) return { txt: 'igual', cls: 'flat', icon: '=' };
    const good = (d > 0) === upIsGood;
    return { txt, cls: good ? 'up-good' : 'down-bad', icon: d > 0 ? '▲' : '▼' };
  }

  function anRenderKPIs(A, P) {
    const box = $('an-kpis'); if (!box) return;
    box.innerHTML = '';
    const cancelRate = A.rate(A.cancel), claimRate = A.rate(A.claims);
    const ruled = anAnyRule();
    const outTxt = A.out.n ? ` · ${intf(A.out.n)} fora do faturamento (${brl(A.out.amount)})` : '';
    const tiles = [
      { label: ruled ? 'Faturamento — vendas concretizadas' : 'Faturamento bruto — todas as vendas pagas', value: brl(A.gross), delta: P && anDelta(A.gross, P.gross), hero: true,
        sub: `${intf(A.paid)} venda(s)${outTxt}` },
      { label: 'Líquido estimado', value: brl(A.net), delta: P && anDelta(A.net, P.net), sub: `tarifas ${brl(A.fees)}${A.refunds ? ` · estornos ${brl(A.refunds)}` : ''}` },
      { label: 'Ticket médio', value: brl(A.ticket), delta: P && anDelta(A.ticket, P.ticket), sub: `${intf(A.units)} unidade(s)` },
      { label: 'Compradores', value: intf(A.uniqueBuyers), delta: P && anDelta(A.uniqueBuyers, P.uniqueBuyers), sub: A.uniqueBuyers ? `${pctf(A.repeatBuyers / A.uniqueBuyers, 0)} compraram mais de 1 vez` : '' },
      { label: 'Cancelados após pagar', value: `${intf(A.cancel)} · ${pctf(cancelRate)}`, delta: P && anDelta(cancelRate, P.rate(P.cancel), false, true), sub: A.unpaid ? `${intf(A.unpaid)} não pago(s) (Pix/boleto)` : 'sem pedidos não pagos' },
      { label: 'Reclamações', value: `${intf(A.claims)} · ${pctf(claimRate)}`, delta: P && anDelta(claimRate, P.rate(P.claims), false, true), sub: A.chargebacks ? `${intf(A.chargebacks)} contestação(ões) no cartão` : 'das vendas pagas' },
    ];
    for (const t of tiles) {
      const tile = el('div', { class: 'an-kpi' + (t.hero ? ' hero' : '') });
      tile.append(el('div', { class: 'an-kpi-label' }, t.label), el('div', { class: 'an-kpi-value' }, t.value));
      const meta = el('div', { class: 'an-kpi-meta' });
      if (t.delta) meta.appendChild(el('span', { class: `an-delta ${t.delta.cls}` }, `${t.delta.icon} ${t.delta.txt}`));
      if (t.sub) meta.appendChild(el('span', { class: 'muted' }, (t.delta ? ' · ' : '') + t.sub));
      tile.appendChild(meta);
      box.appendChild(tile);
    }
    const note = $('an-kpi-note');
    const per = state.an.per, cmp = state.an.cmp || {};
    const why = state.an.uf || state.an.region ? ' A comparação com o período anterior só aparece sem filtro de região.'
      : cmp.why ? ' ' + cmp.why
      : !per.cmpOk && $('an-compare')?.checked ? ` Sem comparação: o período anterior começaria antes de ${fmtDay(per.minDay)}, o dia mais antigo disponível.` : '';
    const cmpTxt = P ? `▲▼ = comparação com ${fmtDay(per.prevFrom)}–${fmtDay(per.prevTo)}${cmp.cutAt ? `, com o último dia contado só até as ${brDateTime(cmp.cutAt).slice(11)} (o mesmo horário de hoje)` : ''}. ` : '';
    if (note) note.textContent = cmpTxt + (ruled ? 'Líquido = faturamento − tarifas do ML; não inclui impostos.' : 'Líquido = bruto − tarifas do ML − estornos; não inclui impostos.') + why;
    // what the revenue rules left out, so the number can always be checked
    const ob = $('an-out');
    if (ob) {
      ob.innerHTML = '';
      const by = Object.entries(A.out.by).sort((a, b) => b[1].amount - a[1].amount);
      const parts = by.map(([k, v]) => `${intf(v.n)} ${AN_RULE_LABEL[k] || k} (${brl(v.amount)})`);
      if (A.out.partialN) parts.push(`reembolsos parciais descontados de ${intf(A.out.partialN)} venda(s) (${brl(A.out.partial)})`);
      ob.append(el('strong', {}, ruled ? 'Fora do faturamento: ' : 'Nenhuma venda paga tirada do faturamento. '),
        el('span', {}, ruled ? (parts.length ? parts.join(' · ') + '.' : 'nada neste período.') : ''),
        el('span', { class: 'muted' }, ` Cancelados (${intf(A.cancel)}) e não pagos (${intf(A.unpaid)}) nunca entram. Faturamento sem nenhum filtro: ${brl(A.grossAll)} em ${intf(A.paidAll)} pedido(s) pago(s).`));
    }
  }

  // tooltip único (valor primeiro, rótulo depois), em hover e foco
  function anTipEl() {
    let t = $('an-tip');
    if (!t) { t = el('div', { id: 'an-tip', class: 'an-tip', role: 'tooltip' }); t.hidden = true; document.body.appendChild(t); }
    return t;
  }
  function anTip(node, rowsFn) {
    const place = (x, y) => {
      const t = anTipEl();
      const w = t.offsetWidth || 180, h = t.offsetHeight || 60;
      t.style.left = Math.max(8, Math.min(window.innerWidth - w - 8, x + 14)) + 'px';
      t.style.top = Math.max(8, Math.min(window.innerHeight - h - 8, y - h - 10)) + 'px';
    };
    const show = (x, y) => {
      const t = anTipEl(); t.innerHTML = '';
      const rows = rowsFn();
      t.appendChild(el('strong', {}, rows[0]));
      rows.slice(1).forEach(r => t.appendChild(el('div', {}, r)));
      t.hidden = false; place(x, y);
    };
    node.addEventListener('pointerenter', e => show(e.clientX, e.clientY));
    node.addEventListener('pointermove', e => place(e.clientX, e.clientY));
    node.addEventListener('pointerleave', () => { anTipEl().hidden = true; });
    node.addEventListener('focus', () => { const r = node.getBoundingClientRect(); show(r.left + r.width / 2, r.top); });
    node.addEventListener('blur', () => { anTipEl().hidden = true; });
  }

  function niceMax(v) {
    if (v <= 0) return 1;
    const e = Math.pow(10, Math.floor(Math.log10(v))), f = v / e;
    return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * e;
  }
  const SVGNS = 'http://www.w3.org/2000/svg';
  const svgEl = (tag, attrs = {}, text) => { const e = document.createElementNS(SVGNS, tag); for (const k in attrs) e.setAttribute(k, attrs[k]); if (text !== undefined) e.textContent = text; return e; };

  function anBuckets(A) {
    const { from, to, days } = state.an.per;
    const mode = days <= 62 ? 'day' : days <= 200 ? 'week' : 'month';
    const keyOf = d => mode === 'day' ? d : mode === 'month' ? d.slice(0, 7) : (() => { const t = Date.parse(d + 'T12:00:00Z'); const wd = (new Date(t).getUTCDay() + 6) % 7; return addDays(d, -wd); })();
    const out = new Map();
    for (let d = from; d <= to; d = addDays(d, 1)) { const k = keyOf(d); if (!out.has(k)) out.set(k, { key: k, gross: 0, n: 0 }); }
    for (const [d, v] of A.byDay) { const b = out.get(keyOf(d)); if (b) { b.gross += v.gross; b.n += v.n; } }
    const label = k => mode === 'day' ? fmtDay(k).slice(0, 5) : mode === 'month' ? k.split('-').reverse().join('/') : 'sem. ' + fmtDay(k).slice(0, 5);
    return { mode, rows: [...out.values()].map(r => ({ ...r, label: label(r.key) })) };
  }

  // Month-by-month table for periods longer than ~6 weeks: orders found per
  // month (every status) next to revenue and average ticket — the quickest
  // way to check the numbers against Mercado Livre's own sales report.
  const MONTHS = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'];
  function anRenderMonths(A) {
    const box = $('an-months'); if (!box) return;
    box.innerHTML = '';
    const per = state.an.per;
    if (!per || per.days <= 45 || !A.byMonth || !A.byMonth.size) return;
    const months = [];
    for (let m = per.from.slice(0, 7); m <= per.to.slice(0, 7);) {
      months.push(m);
      const [y, mm] = m.split('-').map(Number);
      m = mm === 12 ? `${y + 1}-01` : `${y}-${String(mm + 1).padStart(2, '0')}`;
    }
    const tot = { orders: 0, paid: 0, sold: 0, out: 0, cancel: 0, gross: 0 };
    const rows = months.map(m => {
      const d = A.byMonth.get(m) || { orders: 0, paid: 0, sold: 0, out: 0, cancel: 0, gross: 0 };
      tot.orders += d.orders; tot.paid += d.paid; tot.sold += d.sold; tot.out += d.out; tot.cancel += d.cancel; tot.gross += d.gross;
      const [y, mm] = m.split('-');
      const lastDay = new Date(Date.UTC(Number(y), Number(mm), 0)).getUTCDate();
      const inProgress = per.to === brDayOf(state.an.cur?.at || Date.now()); // the last day is still running
      const partial = (m === per.from.slice(0, 7) && per.from.slice(8) !== '01') || (m === per.to.slice(0, 7) && (Number(per.to.slice(8)) < lastDay || inProgress));
      return [`${MONTHS[Number(mm) - 1]}/${y}${partial ? ' (parcial)' : ''}`, intf(d.orders), intf(d.paid), intf(d.cancel), intf(d.out), brl(d.gross), d.sold ? brl(d.gross / d.sold) : '—'];
    });
    rows.push(['Total', intf(tot.orders), intf(tot.paid), intf(tot.cancel), intf(tot.out), brl(tot.gross), tot.sold ? brl(tot.gross / tot.sold) : '—']);
    box.appendChild(el('div', { class: 'an-sub', style: 'margin-top:16px' }, 'Mês a mês'));
    box.appendChild(anTable(['Mês', 'Pedidos encontrados', 'Pagos', 'Cancelados após pagar', 'Pagos fora do faturamento', 'Faturamento', 'Ticket médio'], rows));
    box.querySelector('tbody tr:last-child')?.classList.add('an-total');
    box.appendChild(el('div', { class: 'muted small', style: 'margin-top:6px' },
      'Pedidos encontrados = tudo o que o Mercado Livre devolveu no mês (pagos, cancelados e não pagos). "Pagos fora do faturamento" = vendas pagas tiradas pelos filtros de faturamento (devolvidas, com reclamação…). Para conferir, compare com Vendas no Mercado Livre filtrando o mesmo mês. "(parcial)" = o período não cobre o mês inteiro.'));
  }

  function anRenderRevenue(A) {
    const box = $('an-rev-chart'); if (!box) return;
    const { mode, rows } = anBuckets(A);
    const title = $('an-rev-title');
    if (title) title.textContent = { day: 'Faturamento por dia', week: 'Faturamento por semana', month: 'Faturamento por mês' }[mode];
    box.innerHTML = '';
    const W = Math.max(280, box.clientWidth || 640), H = 230, pad = { l: 74, r: 10, t: 22, b: 28 }; // room for "R$ 12,5 mil"
    const cw = W - pad.l - pad.r, ch = H - pad.t - pad.b;
    const max = niceMax(Math.max(0, ...rows.map(r => r.gross)));
    const svg = svgEl('svg', { width: W, height: H, viewBox: `0 0 ${W} ${H}`, class: 'an-svg', role: 'img', 'aria-label': (title?.textContent || 'Faturamento') + ' no período' });
    for (const f of [0, 0.5, 1]) {
      const y = pad.t + ch - f * ch;
      svg.appendChild(svgEl('line', { x1: pad.l, x2: W - pad.r, y1: y, y2: y, class: f === 0 ? 'an-axis' : 'an-grid' }));
      svg.appendChild(svgEl('text', { x: pad.l - 8, y: y + 4, 'text-anchor': 'end', class: 'an-tick' }, brlShort(max * f)));
    }
    const n = rows.length, band = cw / Math.max(1, n), bw = Math.max(2, Math.min(24, band - 2));
    const every = Math.max(1, Math.ceil(n / Math.max(1, Math.floor(cw / 56))));
    let maxI = -1; rows.forEach((r, i) => { if (r.gross > 0 && (maxI < 0 || r.gross > rows[maxI].gross)) maxI = i; });
    rows.forEach((r, i) => {
      const x = pad.l + i * band + (band - bw) / 2;
      const h = r.gross > 0 ? Math.max(2, r.gross / max * ch) : 0;
      const y = pad.t + ch - h;
      if (h > 0) {
        const rr = Math.min(4, bw / 2, h);
        svg.appendChild(svgEl('path', { class: 'an-bar', d: `M${x},${y + h}V${y + rr}Q${x},${y} ${x + rr},${y}H${x + bw - rr}Q${x + bw},${y} ${x + bw},${y + rr}V${y + h}Z` }));
      }
      const hit = svgEl('rect', { x: pad.l + i * band, y: pad.t, width: band, height: ch, class: 'an-hit', tabindex: '0' });
      anTip(hit, () => [brl(r.gross), `${r.label} · ${intf(r.n)} pedido(s)`]);
      svg.appendChild(hit);
      if (i % every === 0) svg.appendChild(svgEl('text', { x: pad.l + i * band + band / 2, y: H - 8, 'text-anchor': 'middle', class: 'an-tick' }, r.label));
      if (i === maxI && n > 1) svg.appendChild(svgEl('text', { x: Math.min(W - pad.r - 4, Math.max(pad.l + 30, x + bw / 2)), y: y - 6, 'text-anchor': 'middle', class: 'an-label' }, brlShort(r.gross)));
    });
    box.appendChild(svg);
  }

  function anBin(v, max) { return v > 0 && max > 0 ? Math.min(5, Math.max(1, Math.ceil(Math.sqrt(v / max) * 5))) : 0; }
  function anLegend(text) {
    const lg = el('div', { class: 'an-legend' });
    lg.appendChild(el('span', { class: 'muted small' }, text[0]));
    for (let b = 1; b <= 5; b++) lg.appendChild(el('span', { class: `an-sw b${b}` }));
    lg.appendChild(el('span', { class: 'muted small' }, text[1]));
    return lg;
  }

  function anRenderMap(A) {
    const box = $('an-map'); if (!box) return;
    box.innerHTML = '';
    const max = Math.max(0, ...[...A.byUF.values()].map(v => v.gross));
    const grid = el('div', { class: 'an-tiles' });
    for (const [uf, [c, r]] of Object.entries(TILE_POS)) {
      const d = A.byUF.get(uf), v = d ? d.gross : 0;
      const t = el('button', { class: `an-tile b${anBin(v, max)}${state.an.uf === uf ? ' sel' : ''}`, style: `grid-column:${c + 1};grid-row:${r + 1}`, 'aria-label': `${UF_INFO[uf][0]}: ${brl(v)}` });
      t.append(el('span', { class: 'an-tile-uf' }, uf), el('span', { class: 'an-tile-v' }, v ? (v / A.gross < 0.005 ? '<1%' : pctf(v / A.gross, 0)) : ''));
      anTip(t, () => d ? [brl(d.gross), `${UF_INFO[uf][0]} · ${pctf(d.gross / (A.gross || 1))} do faturamento`, `${intf(d.paid)} pedido(s) · ${intf(d.buyers.size)} comprador(es)`,
        d.problems ? `${intf(d.problems)} com problema (${pctf(d.problems / d.base)})` : 'nenhum problema'] : ['Sem vendas', UF_INFO[uf][0]]);
      t.addEventListener('click', () => { state.an.region = ''; state.an.uf = state.an.uf === uf ? '' : uf; anSyncFilterUI(); anRender(); });
      grid.appendChild(t);
    }
    box.append(grid, anLegend(['menos', 'mais faturamento']));
    box.appendChild(el('div', { class: 'muted small', style: 'margin-top:6px' }, 'Mapa esquemático: cada quadrado é um estado. Clique para filtrar.'));
  }

  function anRenderTopUF(A) {
    const box = $('an-uf-bars'); if (!box) return;
    box.innerHTML = '';
    const rows = [...A.byUF.entries()].sort((a, b) => b[1].gross - a[1].gross).slice(0, 10);
    if (!rows.length) { box.appendChild(el('div', { class: 'muted small' }, 'Sem localização conhecida para estes pedidos.')); return; }
    const max = rows[0][1].gross || 1;
    box.appendChild(el('div', { class: 'an-sub' }, 'Estados que mais faturam'));
    for (const [uf, d] of rows) {
      const row = el('div', { class: 'an-hbar', tabindex: '0' });
      const track = el('div', { class: 'an-hbar-track' }, el('div', { class: 'an-hbar-fill', style: `width:${Math.max(1, d.gross / max * 100)}%` }));
      row.append(el('span', { class: 'an-hbar-label' }, UF_INFO[uf][0]), track, el('span', { class: 'an-hbar-val' }, `${brlShort(d.gross)} · ${pctf(d.gross / (A.gross || 1), 0)}`));
      anTip(row, () => [brl(d.gross), `${UF_INFO[uf][0]} · ${intf(d.paid)} pedido(s)`, `ticket ${brl(d.paid ? d.gross / d.paid : 0)}`]);
      row.addEventListener('click', () => { state.an.region = ''; state.an.uf = uf; anSyncFilterUI(); anRender(); });
      box.appendChild(row);
    }
    const cov = A.base ? A.located / A.base : 0;
    box.appendChild(el('div', { class: 'muted small', style: 'margin-top:8px' },
      `Localização conhecida em ${pctf(cov, 0)} dos pedidos (cidade do cadastro do comprador; em pedidos com envio, o endereço de entrega).`));
  }

  function anTable(head, rows, opts = {}) {
    const t = el('table', { class: 'table an-table' });
    const tr = el('tr'); head.forEach((h, i) => tr.appendChild(el('th', { class: i && opts.num !== false ? 'num' : '' }, h)));
    t.appendChild(el('thead', {}, tr));
    const tb = el('tbody');
    if (!rows.length) { const r = el('tr'); r.appendChild(el('td', { colspan: String(head.length), class: 'muted small' }, opts.empty || 'Nada para mostrar.')); tb.appendChild(r); }
    rows.forEach(cells => { const r = el('tr'); cells.forEach((c, i) => r.appendChild(el('td', { class: i && opts.num !== false ? 'num' : '' }, c))); tb.appendChild(r); });
    t.appendChild(tb);
    return el('div', { class: 'table-wrap' }, t);
  }

  function anRenderGeoTable(A) {
    const box = $('an-geo-table'); if (!box || !A) return;
    box.innerHTML = '';
    const q = fold($('an-city-search')?.value || '');
    const total = A.gross || 1;
    const fmtRow = (name, d, extra) => [name, intf(d.paid), brl(d.gross), pctf(d.gross / total), brl(d.paid ? d.gross / d.paid : 0),
      d.problems ? `${intf(d.problems)} (${pctf(d.problems / d.base)})` : '—', ...extra];
    let head, rows;
    if (q || state.an.uf) {
      head = ['Cidade', 'Pedidos', 'Faturamento', '% do total', 'Ticket médio', 'Problemas'];
      rows = [...A.byCity.entries()]
        .filter(([k]) => { const [uf, city] = k.split('|'); return (!state.an.uf || uf === state.an.uf) && (!q || fold(city).includes(q) || fold(UF_INFO[uf]?.[0]).includes(q) || fold(uf) === q); })
        .sort((a, b) => b[1].gross - a[1].gross).slice(0, 100)
        .map(([k, d]) => { const [uf, city] = k.split('|'); return fmtRow(`${city === '?' ? 'Cidade não informada' : city} — ${uf}`, d, []); });
    } else {
      head = ['Estado', 'Pedidos', 'Faturamento', '% do total', 'Ticket médio', 'Problemas', 'Vendas por milhão de hab.'];
      rows = [...A.byUF.entries()].sort((a, b) => b[1].gross - a[1].gross)
        .map(([uf, d]) => fmtRow(`${UF_INFO[uf][0]} (${uf})`, d, [(d.paid / UF_INFO[uf][2]).toLocaleString('pt-BR', { maximumFractionDigits: 1 })]));
      if (A.unknownGeo.base) rows.push(fmtRow('Sem localização', { ...A.unknownGeo }, ['—']));
    }
    box.appendChild(anTable(head, rows, { empty: 'Nenhuma cidade encontrada.' }));
  }

  function anRenderProblems(A) {
    const box = $('an-problems'); if (!box) return;
    box.innerHTML = '';
    const avg = A.rate(A.problems);
    const ufRows = [...A.byUF.entries()].filter(([, d]) => d.base >= 5 && d.problems > 0)
      .sort((a, b) => b[1].problems / b[1].base - a[1].problems / a[1].base).slice(0, 8)
      .map(([uf, d]) => { const r = d.problems / d.base; return [`${UF_INFO[uf][0]} (${uf})`, intf(d.base), intf(d.cancel), intf(d.claims), pctf(r), avg ? `${(r / avg).toLocaleString('pt-BR', { maximumFractionDigits: 1 })}×` : '—']; });
    box.appendChild(el('div', { class: 'an-sub' }, `Taxa geral de problemas: ${pctf(avg)} (${intf(A.problems)} de ${intf(A.base)} vendas pagas)`));
    box.appendChild(anTable(['Estado', 'Vendas', 'Cancelados', 'Reclamações', 'Taxa', 'vs. média'], ufRows, { empty: 'Nenhum estado com 5+ vendas teve problemas. 🎉' }));
    const lists = el('div', { class: 'an-two' });
    const reasonList = (title, obj) => {
      const b = el('div');
      b.appendChild(el('div', { class: 'an-sub' }, title));
      const entries = Object.entries(obj).sort((a, b) => b[1] - a[1]).slice(0, 6);
      if (!entries.length) b.appendChild(el('div', { class: 'muted small' }, 'Nenhum.'));
      entries.forEach(([k, v]) => b.appendChild(el('div', { class: 'an-reason' }, el('span', {}, k), el('strong', {}, intf(v)))));
      return b;
    };
    lists.append(reasonList('Motivos das reclamações', A.claimWhy), reasonList('Quem cancelou (após pagar)', A.cancelBy));
    box.appendChild(lists);
    const bad = [...A.buyers.values()].filter(b => b.problems >= 2).sort((a, b) => b.problems - a.problems).slice(0, 10);
    if (bad.length) {
      box.appendChild(el('div', { class: 'an-sub', style: 'margin-top:12px' }, 'Compradores com mais de um problema'));
      box.appendChild(anTable(['Comprador', 'Problemas', 'Compras pagas', 'Estado'], bad.map(b => [b.nick || '—', intf(b.problems), intf(b.paid), b.uf || '—'])));
    }
  }

  function anRenderProducts(A) {
    const box = $('an-products'); if (!box) return;
    box.innerHTML = '';
    const rows = [...A.byProd.entries()].sort((a, b) => b[1].gross - a[1].gross).slice(0, 40).map(([id, d]) => [
      `${d.title || id} (${id})`, intf(d.paid), intf(d.units), brl(d.gross), pctf(d.gross / (A.gross || 1)), brl(d.paid ? d.gross / d.paid : 0),
      d.paid ? pctf(d.premium / d.paid, 0) : '—', d.problems ? `${intf(d.problems)} (${pctf(d.problems / d.base)})` : '—']);
    box.appendChild(anTable(['Anúncio', 'Pedidos', 'Unidades', 'Faturamento', '% do total', 'Ticket', 'Premium', 'Problemas'], rows));
  }

  function anRenderHeat(A) {
    const box = $('an-heat'); if (!box) return;
    box.innerHTML = '';
    const max = Math.max(0, ...A.heat.flat());
    const grid = el('div', { class: 'an-heat' });
    grid.appendChild(el('span'));
    for (let h = 0; h < 24; h++) grid.appendChild(el('span', { class: 'an-heat-h' }, h % 3 === 0 ? String(h).padStart(2, '0') : ''));
    A.heat.forEach((row, wd) => {
      grid.appendChild(el('span', { class: 'an-heat-d' }, WEEKDAYS[wd]));
      row.forEach((v, h) => {
        const c = el('span', { class: `an-cell b${anBin(v, max)}`, tabindex: v ? '0' : '-1' });
        anTip(c, () => [`${intf(v)} pedido(s)`, `${WEEKDAYS[wd]} · ${String(h).padStart(2, '0')}h–${String(h + 1).padStart(2, '0')}h`]);
        grid.appendChild(c);
      });
    });
    box.append(grid, anLegend(['menos', 'mais pedidos']));
  }

  // ── dicas e pontos de atenção (regras sobre os números do período) ──
  function anTips(A, P) {
    const tips = [];
    const add = (level, title, detail) => tips.push({ level, title, detail });
    const s = state.an;
    // tendência
    if (P && P.gross > 0) {
      const ch = (A.gross - P.gross) / P.gross;
      if (ch <= -0.15) {
        const drops = [...P.byProd.entries()].map(([id, p]) => ({ id, t: p.title, d: (A.byProd.get(id)?.gross || 0) - p.gross })).sort((a, b) => a.d - b.d).filter(x => x.d < 0).slice(0, 2);
        add('serious', `Faturamento caiu ${pctf(-ch, 0)} em relação a ${fmtDay(s.per.prevFrom)}–${fmtDay(s.per.prevTo)}`,
          `De ${brl(P.gross)} para ${brl(A.gross)}.${drops.length ? ` Maiores quedas: ${drops.map(x => `${x.t || x.id} (−${brl(-x.d)})`).join('; ')}.` : ''} Confira se esses anúncios estão ativos, com estoque e com preço competitivo.`);
      } else if (ch >= 0.15) add('good', `Faturamento cresceu ${pctf(ch, 0)} em relação a ${fmtDay(s.per.prevFrom)}–${fmtDay(s.per.prevTo)}`, `De ${brl(P.gross)} para ${brl(A.gross)}. Garanta estoque de chaves para acompanhar o ritmo.`);
    }
    // dependência de um produto
    const prods = [...A.byProd.values()].sort((a, b) => b.gross - a.gross);
    if (prods.length && A.gross > 0 && prods[0].gross / A.gross >= 0.6 && A.paid >= 10)
      add('warning', `${pctf(prods[0].gross / A.gross, 0)} do faturamento vem de um só anúncio`, `"${prods[0].title}". Se ele for pausado, ficar sem estoque ou um concorrente baixar o preço, o faturamento cai junto. Vale fortalecer um segundo produto.`);
    // reclamações
    const claimRate = A.rate(A.claims);
    const topReasons = Object.entries(A.claimWhy).sort((a, b) => b[1] - a[1]).slice(0, 2).map(([k, v]) => `${k} (${v})`).join(', ');
    const claimProds = [...A.byProd.values()].filter(p => p.problems > 0).sort((a, b) => b.problems - a.problems).slice(0, 2).map(p => p.title).join('; ');
    if (A.claims >= 2 && claimRate >= 0.02) add('critical', `Reclamações em ${pctf(claimRate)} das vendas`, `${intf(A.claims)} no período${topReasons ? ` — motivos: ${topReasons}` : ''}.${claimProds ? ` Anúncios mais afetados: ${claimProds}.` : ''} Reclamações pesam na reputação: revise as instruções de entrega/ativação desses anúncios e responda rápido no chat.`);
    else if (A.claims >= 1) add('warning', `${intf(A.claims)} reclamação(ões) no período (${pctf(claimRate)})`, `${topReasons ? `Motivo: ${topReasons}. ` : ''}Acompanhe na tabela de problemas abaixo.`);
    else if (A.base >= 20) add('good', 'Nenhuma reclamação no período', `${intf(A.base)} vendas pagas sem reclamação.`);
    // cancelamentos
    const sellerCancels = A.cancelBy['você (vendedor)'] || 0;
    if (sellerCancels) add('serious', `${intf(sellerCancels)} venda(s) cancelada(s) por você`, 'Cancelamentos feitos pelo vendedor contam contra a reputação. A causa mais comum é vender sem estoque — mantenha o estoque de chaves acima do aviso de "poucas chaves".');
    const buyerCancels = A.cancelBy['comprador'] || 0;
    if (A.base >= 10 && buyerCancels / A.base >= 0.05) add('warning', `${pctf(buyerCancels / A.base)} dos compradores cancelaram depois de pagar`, 'Pode indicar dúvida sobre o produto ou sensação de demora. Deixe claro no anúncio que a entrega é pelo chat logo após a compra, e confira se a 1ª mensagem está saindo em segundos.');
    if (A.chargebacks) add('critical', `${intf(A.chargebacks)} contestação(ões) de cartão`, 'Compradores contestaram a compra no cartão — é um sinal comum de golpe. Veja os compradores na tabela de problemas e considere bloqueá-los no Mercado Livre.');
    // compradores recorrentes com problema
    const bad = [...A.buyers.values()].filter(b => b.problems >= 2);
    if (bad.length) add('serious', `${intf(bad.length)} comprador(es) com mais de um problema`, `Ex.: ${bad[0].nick} (${bad[0].problems}). O Mercado Livre permite bloquear compradores para impedir novas compras.`);
    // estados acima da média
    const avg = A.rate(A.problems);
    for (const [uf, d] of [...A.byUF.entries()].sort((a, b) => b[1].problems - a[1].problems)) {
      const r = d.base ? d.problems / d.base : 0;
      if (d.base >= 8 && d.problems >= 2 && r >= Math.max(2 * avg, 0.05)) {
        add('warning', `${UF_INFO[uf][0]}: ${pctf(r)} das vendas com problema (média ${pctf(avg)})`, 'Veja se são os mesmos compradores ou o mesmo motivo — padrão repetido numa região pode ser golpe organizado. Os números estão em "Onde há mais problemas".');
        if (tips.length > 10) break;
      }
    }
    // horários
    let best = null;
    for (let wd = 0; wd < 7; wd++) for (let h = 0; h < 24; h++) {
      const v = A.heat[wd][h] + A.heat[wd][(h + 1) % 24] + A.heat[wd][(h + 2) % 24];
      if (!best || v > best.v) best = { wd, h, v };
    }
    const byWd = A.heat.map(r => r.reduce((a, b) => a + b, 0));
    if (best && A.paid >= 15) {
      const weak = byWd.indexOf(Math.min(...byWd));
      add('info', `Pico de vendas: ${WEEKDAYS[best.wd]}, das ${String(best.h).padStart(2, '0')}h às ${String((best.h + 3) % 24).padStart(2, '0')}h`,
        `${intf(best.v)} pedidos nessa janela. Mantenha estoque de chaves alto e o envio automático ligado nesse horário. Dia mais fraco: ${WEEKDAYS[weak]} (${intf(byWd[weak])} pedidos) — bom momento para manutenção e ajustes de anúncios.`);
    }
    // recompra
    if (A.uniqueBuyers >= 20) {
      const rr = A.repeatBuyers / A.uniqueBuyers;
      if (rr >= 0.1) add('good', `${pctf(rr, 0)} dos compradores voltaram a comprar`, 'Clientes recorrentes: use a Mensagem em massa para avisar sobre renovações ou novas versões (com moderação, para não parecer spam).');
    }
    // várias unidades
    if (A.paid >= 20 && A.multiUnit / A.paid >= 0.08) add('info', `${pctf(A.multiUnit / A.paid, 0)} dos pedidos têm mais de 1 unidade`, 'Considere o recurso "Preços por quantidade" do Mercado Livre (desconto progressivo) ou kits com 2+ licenças.');
    // Clássico x Premium
    const c = A.lt.gold_special, pr = A.lt.gold_pro;
    if (c.n && pr.n) add('info', `Premium: ${pctf(pr.n / (c.n + pr.n), 0)} das vendas`, `Tarifa média: Clássico ${pctf(c.gross ? c.fees / c.gross : 0)} · Premium ${pctf(pr.gross ? pr.fees / pr.gross : 0)}. Compare com o ticket e decida em qual formato vale investir.`);
    else if (c.n >= 20 && !pr.n) add('info', 'Todas as vendas foram em anúncios Clássicos', 'Um anúncio Premium do mesmo produto (parcelado sem juros, mais exposição) pode atrair outro público. Em Criar Anúncio dá para publicar Clássico + Premium de uma vez — acompanhe aqui se compensa a tarifa maior.');
    // regiões sub-representadas
    if (A.located >= 30 && !s.uf && !s.region) {
      for (const reg of ['Nordeste', 'Norte', 'Sul', 'Centro-Oeste']) {
        const popShare = Object.values(UF_INFO).filter(v => v[1] === reg).reduce((t, v) => t + v[2], 0) / POP_TOTAL;
        const sales = [...A.byUF.entries()].filter(([uf]) => UF_INFO[uf][1] === reg).reduce((t, [, d]) => t + d.paid, 0);
        const located = [...A.byUF.values()].reduce((t, d) => t + d.paid, 0) || 1;
        if (popShare >= 0.07 && sales / located <= popShare * 0.5) {
          add('info', `${reg}: ${pctf(popShare, 0)} da população, ${pctf(sales / located, 0)} das suas vendas`, 'É um ponto a analisar, não necessariamente um problema. Em produto físico a causa costuma ser o frete; em digital, alcance dos anúncios e divulgação.');
          break;
        }
      }
    }
    // cobertura da localização
    if (A.base >= 10 && A.located / A.base < 0.6) add('info', `Localização conhecida em só ${pctf(A.located / A.base, 0)} dos pedidos`, 'O Mercado Livre só informa a cidade do cadastro de parte dos compradores; os números por região valem para essa parte.');
    // envio automático no período
    const inRange = (s.log || []).filter(o => o.created_at && brDayOf(Date.parse(o.created_at)) >= s.per.from && brDayOf(Date.parse(o.created_at)) <= s.per.to);
    const noKey = inRange.filter(o => o.skipped === 'no_key').length;
    if (noKey) add('critical', `${intf(noKey)} venda(s) ficaram sem chave no estoque`, 'Esses compradores não receberam a chave automaticamente. Reponha o estoque em Chaves e atenda esses pedidos manualmente.');
    const timed = inRange.filter(o => Number(o.first_msg_ms) > 0);
    if (timed.length >= 5) {
      const avgMs = timed.reduce((t, o) => t + Number(o.first_msg_ms), 0) / timed.length;
      if (avgMs > 10 * 60000) add('warning', `A 1ª mensagem leva em média ${Math.round(avgMs / 60000)} min para sair`, 'Quanto antes o comprador recebe a chave, menor a chance de cancelamento ou reclamação. Verifique em Fila se há pedidos esperando o chat abrir.');
    }
    const order = { critical: 0, serious: 1, warning: 2, info: 3, good: 4 };
    return tips.sort((a, b) => order[a.level] - order[b.level]);
  }

  function anRenderTips(tips) {
    const box = $('an-tips'); if (!box) return;
    box.innerHTML = '';
    if (!tips.length) { box.appendChild(el('div', { class: 'muted small' }, 'Sem pontos de atenção no período — nada fora do normal nos números.')); return; }
    const LBL = { critical: ['⛔', 'Urgente'], serious: ['🔶', 'Importante'], warning: ['⚠', 'Atenção'], info: ['💡', 'Ponto a analisar'], good: ['✅', 'Bom sinal'] };
    for (const t of tips) {
      const [icon, label] = LBL[t.level];
      const item = el('div', { class: `an-tipcard ${t.level}` });
      item.append(el('div', { class: 'an-tip-head' }, el('span', { class: 'an-tip-icon', 'aria-hidden': 'true' }, icon), el('span', { class: 'an-tip-level' }, label), el('strong', {}, t.title)),
        el('div', { class: 'an-tip-detail' }, t.detail));
      box.appendChild(item);
    }
  }

  function anExportCSV() {
    const s = state.an;
    if (!s.cur) { toast('Faça uma análise primeiro', 'warn'); return; }
    const q = csvCell;
    const head = ['pedido', 'data', 'status', 'comprador', 'anuncio', 'titulo', 'tipo', 'pagamento', 'unidades', 'total', 'tarifas', 'reembolsado',
      'no_faturamento', 'valor_no_faturamento', 'por_que_fora', 'uf', 'cidade', 'cancelado_apos_pagar', 'reclamacao', 'motivo'];
    const money = v => Number(v || 0).toFixed(2).replace('.', ',');
    const rows = anFilterOrders(s.cur.orders).map(o => {
      const c = anClassify(o), g = geoOf(o, s.geo), it = (o.it || [])[0] || {}, rv = anRevenueOf(o, c, s.claims);
      const motivo = c.claim ? o.md.map(id => s.claims[id]?.reason || '').filter(Boolean).join(' / ') : (c.cancelledAfterPay ? anCancelReason(o).why : '');
      const why = rv.in ? '' : c.paid ? (AN_RULE_LABEL[rv.why] || rv.why) : c.cancelledAfterPay ? 'cancelado' : 'não pago';
      return [o.id, brDateTime(o.d), o.st, o.n, it.id, it.t, it.lt === 'gold_pro' ? 'Premium' : 'Clássico', PAY_LABEL[anPayGroup(o)] || '', c.units,
        money(o.tot), money(c.fees), money(c.refunds), rv.in ? 'sim' : 'não', money(rv.amount), why,
        g.s, g.c, c.cancelledAfterPay ? 'sim' : '', c.claim ? 'sim' : '', motivo].map(q).join(';');
    });
    const blob = new Blob(['﻿' + [head.join(';'), ...rows].join('\n')], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `vendas_${s.per.from}_a_${s.per.to}.csv`;
    a.click(); URL.revokeObjectURL(a.href);
    toast('CSV baixado', 'ok');
  }

})();
