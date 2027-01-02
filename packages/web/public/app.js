(() => {
  const { t, el, icon, paintIcons, getLang, fmtNum, fmtDate, fmtCompact, timeNode, numNode, idChip, latest } = window.AON;
  const motion = () => window.AON.motion || null;           // GSAP enhancement (motion.js): optional, every call site works without it
  const root = document.getElementById('root');
  const state = { csrf: '', user: null, guilds: null };
  const pageLoad = latest(), switcherLoad = latest();        // see `latest` in common.js
  const API_TIMEOUT_MS = 20000;

  // ---------------------------------------------------------------- plumbing
  async function api(method, path, body, { signal } = {}) {
    const opts = { method, credentials: 'same-origin', headers: {} };
    if (method !== 'GET' && method !== 'DELETE') { opts.headers['content-type'] = 'application/json'; opts.body = JSON.stringify(body ?? {}); }
    if (method !== 'GET') opts.headers['x-csrf-token'] = state.csrf;
    const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), API_TIMEOUT_MS); opts.signal = ctl.signal;   // a request can never stay pending forever
    signal?.addEventListener('abort', () => ctl.abort(), { once: true }); if (signal?.aborted) ctl.abort();          // the caller no longer wants this answer
    let res; try { res = await fetch(path, opts); } catch { clearTimeout(timer); return { ok: false, status: 0, data: { error: signal?.aborted ? 'aborted' : ctl.signal.aborted ? 'timeout' : 'network' } }; }
    let data = {}; try { data = await res.json(); } catch { if (ctl.signal.aborted) { clearTimeout(timer); return { ok: false, status: 0, data: { error: 'timeout' } }; } /* no body */ }
    clearTimeout(timer);
    if (res.status === 401) { toast(t('session_expired'), true); setTimeout(() => location.assign('/'), 1200); }
    return { ok: res.ok, status: res.status, data };
  }
  // Never leave the skeleton on screen: every failure ends in a localized message with a Retry button.
  const failPanel = (msg, retry) => el('div', { class: 'callout warn', role: 'alert' }, el('p', { text: msg }), el('div', { class: 'row' }, el('button', { class: 'btn primary', type: 'button', id: 'retry', text: t('retry'), onclick: retry })));
  // A role that already serves another office: say which role, which office, and what to do (not only that it is "in use").
  const linkedText = (d) => {
    const l = d.linkedTo; const key = `rl_${l.kind}`; const label = t(key) !== key ? t(key) : t(`k_${l.kind}`);
    const detail = l.name || (l.kind === 'party_role' && l.gameRef ? t(`pr_${l.gameRef}`) : l.kind === 'government_role' ? l.gameRef : '');
    const citizen = l.kind === 'proxy_citizen' || (l.kind === 'citizen' && !l.gameRef);
    return t(d.error === 'citizen_already_set' ? 'e_citizen_already_set' : citizen ? 'e_role_linked_citizen' : 'e_role_linked', { role: d.roleName || '—', office: detail ? `${label} (${detail})` : label });
  };
  /** The sentence for a Discord failure the server classified inside a 200 payload (`discordReason`); the generic one otherwise. */
  const unavailableText = (reason) => {
    if (typeof reason !== 'string' || !reason) return t('e_discord_unavailable');
    const k = `e_discord_unavailable_${reason}`; const s = t(k); return s === k ? t('e_discord_unavailable') : s;
  };
  const errText = (r) => {
    if (r.data?.linkedTo) return linkedText(r.data);
    const rk = r.data?.reason ? `e_${r.data.error}_${r.data.reason}` : null; if (rk) { const rs = t(rk); if (rs !== rk) return rs; }     // a specific reason (rate limit, bot not in the server, ...) when the server knows it
    const k = `e_${r.data?.error}`; const s = t(k); return s === k ? t('error_generic') : s;
  };
  /**
   * A list request failed. If what is on screen answers the same query, it stays and the error goes above it; if it answered a replaced query
   * (another filter, search or page) it must not pass for the answer to this one, so the error takes its place. The next success clears both.
   */
  function listError(holder, sameQuery, r) {
    const msg = el('p', { class: 'err list-err', role: 'alert', text: errText(r) });
    if (!sameQuery) return holder.replaceChildren(msg);
    holder.querySelector(':scope > .list-err')?.remove(); holder.prepend(msg);
  }
  function toast(msg, bad = false) {
    document.querySelectorAll('.toast').forEach((n) => n.remove());
    const n = el('div', { class: `toast${bad ? ' bad' : ''}`, role: 'status' }, icon(bad ? 'alert' : 'check'), el('span', { text: msg })); document.body.append(n); setTimeout(() => n.remove(), bad ? 6000 : 4000);
  }
  // Modal helper: keeps Tab inside the dialog, Escape cancels, focus returns to where it was.
  function openModal(ov, onCancel, focusEl) {
    const prev = document.activeElement;
    window.AON.watchTables(ov);                 // a dialog hangs outside the page's content, so its tables need their own watch to stack on a phone
    const close = () => { ov.remove(); document.removeEventListener('keydown', onKey, true); prev?.focus?.(); };
    const onKey = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); onCancel(); return; }
      if (e.key !== 'Tab') return;
      const f = [...ov.querySelectorAll('button, input, select, a[href], [tabindex]:not([tabindex="-1"])')].filter((n) => !n.disabled && !n.hidden);
      if (!f.length) return; const first = f[0], last = f[f.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); } else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    };
    document.addEventListener('keydown', onKey, true); document.body.append(ov); (focusEl || ov.querySelector('button'))?.focus();
    return close;
  }
  function confirmDialog(title, text, danger = false) {
    return new Promise((resolve) => {
      let close = () => {}; const done = (v) => { close(); resolve(v); };
      const ov = el('div', { class: 'overlay', role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
        el('div', { class: 'dialog' }, el('h3', { text: title }), el('p', { class: 'muted', text }),
          el('div', { class: 'actions' }, el('button', { class: 'btn', type: 'button', text: t('cancel'), onclick: () => done(false) }), el('button', { class: `btn ${danger ? 'danger' : 'primary'}`, type: 'button', text: t('confirm'), onclick: () => done(true) }))));
      close = openModal(ov, () => resolve(false));
    });
  }
  // Lists exactly what a confirmed server-type change will delete; the destructive button stays disabled until the box is ticked.
  function removalDialog(title, intro, items, confirmLabel) {
    return new Promise((resolve) => {
      let close = () => {}; const done = (v) => { close(); resolve(v); };
      const ack = el('input', { type: 'checkbox', id: 'removal-ack' });
      const go = el('button', { class: 'btn danger', type: 'button', disabled: true, text: confirmLabel, onclick: () => done(true) });
      ack.addEventListener('change', () => { go.disabled = !ack.checked; });
      const ov = el('div', { class: 'overlay', role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
        el('div', { class: 'dialog wide' }, el('h3', { text: title }), el('p', { class: 'muted', text: intro }), el('ul', { class: 'affected' }, items.map((x) => el('li', {}, el('strong', { text: x.kind }), ' · ', el('bdi', { text: x.role })))),
          el('p', { class: 'muted hint', text: t('ty_keep_note') }), el('label', {}, ack, ' ', t('ty_ack')),
          el('div', { class: 'actions' }, el('button', { class: 'btn', type: 'button', text: t('cancel'), onclick: () => done(false) }), go)));
      close = openModal(ov, () => resolve(false), ack);
    });
  }
  const keep = (x) => x !== null && x !== undefined && x !== false;      // replaceChildren(null) would render the text "null"
  const loading = () => root.replaceChildren(el('div', { class: 'skeleton' }), el('div', { class: 'skeleton' }), el('div', { class: 'skeleton' }));
  /** Label for a stored value (`prefix_value`): the translation, or a readable form of the value. A raw translation key is never shown. */
  const labelOf = (prefix, value) => { const key = `${prefix}_${value}`; const v = t(key); return v === key ? String(value ?? '').replace(/_/g, ' ') || '-' : v; };
  const field = (label, input) => el('div', { class: 'field' }, el('label', { text: label }), input);
  const badge = (text, kind = '') => el('span', { class: `badge ${kind}`, text });

  const BLOCKED_REASONS = ['everyone_role', 'integration_managed'];
  /** Searchable role picker showing each role's real name and colour (drop-in for the old <select>: same `.value`, same `change` event). */
  function roleSelect(roles, value, withNone = true, usedElsewhere = new Set(), label) { return AON.rolePicker({ roles, value, withNone, usedElsewhere, label }); }

  // ---------------------------------------------------------------- routing
  function parseRoute() { const m = location.hash.match(/^#\/g\/(\d{5,25})(?:\/(\w+))?$/); return m ? { guild: m[1], tab: m[2] || 'overview' } : { guild: null }; }
  async function route() {
    const req = pageLoad.begin(); const r = parseRoute();   // page requests are not aborted (saves share api()); a late page is simply not drawn
    closeDrawer(); loading();
    if (!r.guild) { renderNav(null); renderSwitcher(null); renderCrumbs(null); renderRail(null); }
    let view;
    try { view = r.guild ? await guildShell(r.guild, r.tab, req) : await guildList(req); }
    catch (e) { console.error('dashboard render failed', e); view = [failPanel(t('error_generic'), route)]; }
    if (req.current() && view) { root.replaceChildren(...view.filter(keep)); if (!r.guild) motion()?.pageIn(root, { quiet: false }); }
  }

  // ---------------------------------------------------------------- guild list
  async function guildList(req) {
    const res = await api('GET', '/api/guilds');
    if (!res.ok) return [failPanel(errText(res), route)];
    if (!Array.isArray(res.data.guilds)) return [failPanel(t('error_generic'), route)];
    const gs = res.data.guilds; state.guilds = gs; if (req.current()) renderRail(null);
    return [el('div', { class: 'page-head' }, el('h2', { text: t('pick_server') }), el('p', { text: t('pd_pick') })),
      gs.length ? el('div', { class: 'grid' }, gs.map((g) => el('div', { class: 'card' },
        el('div', { class: 'srv-card' }, guildAvatar(g, 'lg'), el('div', { class: 'srv-txt' }, el('h3', {}, el('bdi', { text: g.name })),
          el('div', { class: 'srv-meta' }, g.installed ? badge(t('manage'), 'ok') : badge(t('not_installed'), 'warn'), g.access === 'trusted' ? badge(t('ad_level_trusted')) : null))),
        el('div', { class: 'row' }, g.installed ? el('a', { class: 'btn primary', href: `#/g/${g.id}/overview`, text: t('manage') }) : el('a', { class: 'btn', href: g.inviteUrl, text: t('install') }))))) : el('div', { class: 'empty', text: t('no_servers') })];
  }

  // ---------------------------------------------------------------- guild shell (sidebar nav, server switcher, page header)
  const TABS = ['overview', 'setup', 'verify', 'roles', 'proxy', 'builds', 'ranks', 'players', 'applications', 'embassies', 'templates', 'card', 'admins', 'sync', 'rolelog', 'reqlog', 'audit', 'diag'];
  const PAGES = { overview, setup, verify: verifyPage, roles: rolesPage, proxy: proxyPage, builds: buildsPage, ranks: ranksPage, players, applications: applicationsPage, embassies: embassiesPage, templates: templatesPage, card: cardPage, admins: adminsPage, sync: syncPage, rolelog: roleLogPage, reqlog: requestLogPage, audit, diag };
  const NAV_GROUPS = [['nav_general', ['overview', 'setup', 'verify']], ['nav_roles', ['roles', 'proxy', 'builds', 'ranks']], ['nav_community', ['players', 'applications', 'embassies', 'templates', 'card', 'admins']], ['nav_ops', ['sync', 'rolelog', 'reqlog', 'audit', 'diag']]];
  const guildName = (g) => (state.guilds || []).find((x) => x.id === g)?.name || t('sw_unknown');

  /** Topbar breadcrumb: server › page. On phones only the page title stays (see CSS). */
  function renderCrumbs(g, tab) {
    const box = document.getElementById('crumbs'); if (!box) return;
    if (!g) { box.replaceChildren(el('strong', { text: t('pick_server') })); document.title = `${t('pick_server')} · ${t('app_name')}`; return; }
    box.replaceChildren(el('a', { href: `#/g/${g}/overview` }, el('bdi', { text: guildName(g) })), icon('back'), el('strong', { text: t(`tab_${tab}`) }));
    document.title = `${t(`tab_${tab}`)} · ${t('app_name')}`;
  }
  function closeDrawer() {
    document.getElementById('sidebar').classList.remove('open'); document.getElementById('scrim').classList.remove('show');
    const mt = document.getElementById('menu-toggle'); mt.setAttribute('aria-expanded', 'false'); mt.setAttribute('aria-label', t('menu_open'));
  }
  const navClosed = new Set();                                             // groups the admin collapsed (kept while the page is open)
  function renderNav(g, tab) {
    const nav = document.getElementById('nav');
    if (!g) { nav.replaceChildren(el('div', { class: 'nav-group' }, el('div', { class: 'nav-items' }, el('a', { href: '#/', 'aria-current': 'page' }, icon('server'), el('span', { text: t('sw_all') }))))); return; }
    nav.replaceChildren(...NAV_GROUPS.map(([gl, keys]) => {
      const closed = navClosed.has(gl) && !keys.includes(tab);              // the group of the current page never hides it
      const items = el('div', { class: 'nav-items', hidden: closed }, keys.map((k) => el('a', { href: `#/g/${g}/${k}`, 'aria-current': k === tab ? 'page' : false }, icon(k), el('span', { text: t(`tab_${k}`) }))));
      const head = el('button', { class: 'nav-title', type: 'button', 'aria-expanded': String(!closed) }, el('span', { text: t(gl) }), icon('chevron'));
      const group = el('div', { class: `nav-group${closed ? ' closed' : ''}` }, el('h4', {}, head), items);
      head.addEventListener('click', () => { const open = items.hidden; items.hidden = !open; group.classList.toggle('closed', !open); head.setAttribute('aria-expanded', String(open)); if (open) navClosed.delete(gl); else navClosed.add(gl); });
      return group;
    }));
  }
  /** Discord icon URL (CSP allows cdn.discordapp.com) or null; the hash is validated before it is put into a URL. */
  const guildIcon = (x) => (x && x.icon && /^[a-z0-9_]{5,64}$/i.test(x.icon) && /^\d{5,25}$/.test(String(x.id)) ? `https://cdn.discordapp.com/icons/${x.id}/${x.icon}.png?size=96` : null);
  /** The account's own Discord avatar, from the hash the session already carries; null when it has none. */
  const userAvatarUrl = (u) => (u && u.avatar && /^[a-z0-9_]{5,64}$/i.test(u.avatar) && /^\d{5,25}$/.test(String(u.id)) ? `https://cdn.discordapp.com/avatars/${u.id}/${u.avatar}.png?size=64` : null);
  const initials = (name) => Array.from(String(name || '?').trim().replace(/\s+/g, ' ')).slice(0, 1).join('').toUpperCase() || '?';
  /**
   * Server avatar: the real Discord icon over an initials fallback. A single failed request (CDN hiccup, a burst of requests) used to remove the image for good, so the
   * initials stayed until the next full reload. It now retries once after a short pause and only then gives up; an `error` after that keeps the initials.
   */
  const guildAvatar = (x, cls) => {
    const url = guildIcon(x); const box = el('span', { class: `srv-ava ${cls || ''}`, 'aria-hidden': 'true' }, el('span', { class: 'srv-ini', text: initials(x && x.name) }));
    if (url) {
      const im = el('img', { src: url, alt: '', decoding: 'async', referrerpolicy: 'no-referrer' }); let tried = 0;
      im.addEventListener('error', () => { if (tried++ === 0) setTimeout(() => { im.src = `${url}&r=1`; }, 1500); else im.remove(); });
      box.append(im);
    }
    return box;
  };
  /** Left rail: the servers this account can manage, one tap to switch (desktop; phones use the drawer header). Rebuilt only when the server list changes; navigation just moves the active mark. */
  let railKey = '';
  function renderRail(g, tab) {
    const list = document.getElementById('rail-list'); if (!list) return;
    const gs = (state.guilds || []).filter((x) => x.installed);
    const key = getLang() + '|' + gs.map((x) => `${x.id}:${x.icon || ''}`).join('|');
    const hrefFor = (id) => (id ? `#/g/${id}/${tab || 'overview'}` : '#/');
    if (key !== railKey || !list.children.length) {
      railKey = key;
      const all = el('a', { class: 'rail-item rail-all', 'data-rail': '', href: '#/', title: t('sw_all'), 'aria-label': t('sw_all') }, icon('server'));
      list.replaceChildren(all, el('span', { class: 'rail-sep', 'aria-hidden': 'true' }), ...gs.map((x) => el('a', { class: 'rail-item', 'data-rail': x.id, href: hrefFor(x.id), title: x.name, 'aria-label': x.name }, guildAvatar(x))));
    }
    list.querySelectorAll('[data-rail]').forEach((a) => { const id = a.getAttribute('data-rail'); const on = id === (g || ''); a.classList.toggle('active', on); a.setAttribute('href', hrefFor(id)); if (on) a.setAttribute('aria-current', 'true'); else a.removeAttribute('aria-current'); });
  }
  async function renderSwitcher(g, tab) {
    const box = document.getElementById('switcher');
    const req = switcherLoad.begin();                       // the server list may answer after the admin has moved to another server
    if (!g) { box.hidden = true; box.replaceChildren(); return; }
    box.hidden = false;
    const draw = () => {
      const cur = (state.guilds || []).find((x) => x.id === g); const url = guildIcon(cur); const bg = url ? el('img', { class: 'srv-banner', src: url, alt: '', referrerpolicy: 'no-referrer' }) : null; if (bg) bg.addEventListener('error', () => bg.remove());
      const btn = el('button', { class: 'srv-head', type: 'button', title: guildName(g), 'aria-haspopup': 'true', 'aria-expanded': 'false' }, bg, guildAvatar(cur || { name: guildName(g) }, 'lg'), el('span', { class: 'srv-text' }, el('strong', { class: 'name' }, el('bdi', { text: guildName(g) })), el('small', { text: cur ? t(cur.access === 'trusted' ? 'ad_level_trusted' : 'ad_level_admin') : '' })), icon('chevron'));
      const menu = el('div', { class: 'menu', hidden: true }, (state.guilds || []).filter((x) => x.installed && x.id !== g).map((x) => el('a', { href: `#/g/${x.id}/${tab}` }, icon('server'), el('span', { class: 'label' }, el('bdi', { text: x.name })))), el('a', { href: '#/' }, icon('back', 'flip'), el('span', { class: 'label', text: t('sw_all') })));
      const toggle = (open) => { menu.hidden = !open; btn.setAttribute('aria-expanded', String(open)); };
      btn.addEventListener('click', () => toggle(menu.hidden));
      menu.addEventListener('click', () => toggle(false));
      box.replaceChildren(btn, menu); renderRail(g, tab);
      const eb = document.querySelector('.page-head .eyebrow bdi'); if (eb) eb.textContent = guildName(g);   // names arrive after the first paint
      const cb = document.querySelector('#crumbs a bdi'); if (cb) cb.textContent = guildName(g);
    };
    draw();
    if (!state.guilds) { const r = await api('GET', '/api/guilds', undefined, { signal: req.signal }); if (req.current() && r.ok) { state.guilds = r.data.guilds; draw(); } }
  }

  // ---- language switching keeps unsaved work: controls are captured by position before the re-render and restored after it.
  /** Form controls whose values survive a language switch. A role picker counts as ONE control (its value), never its search box. */
  const CONTROLS = 'input:not(.rp-search), select, textarea, .rolepick';
  function captureState() {
    const c = document.getElementById('tab-content'); if (!c) return null;
    const controls = [...c.querySelectorAll(CONTROLS)].map((n) => ({ tag: n.tagName, type: n.type, skip: n.hasAttribute('data-lang-value') && !n.hasAttribute('data-dirty'), v: n.type === 'checkbox' || n.type === 'radio' ? n.checked : n.value }));   // skip: a value that is only the localized default (untouched) must follow the new language
    const f = document.activeElement; const focus = c.contains(f) ? [...c.querySelectorAll('input, select, textarea, button')].indexOf(f) : -1;
    return { hash: location.hash, scroll: window.scrollY, controls, focus, open: [...c.querySelectorAll('details')].map((d) => d.open) };
  }
  function restoreState(c, snap) {
    if (!snap || snap.hash !== location.hash) return;
    // Controls are matched by position. A restored <select> may rebuild the form (e.g. the server type), so after each such change the
    // list is read again and restoring continues from the next control; the first structural mismatch stops it (never writes to the wrong control).
    let i = 0;
    for (let pass = 0; pass < 6 && i < snap.controls.length; pass++) {
      const nodes = [...c.querySelectorAll(CONTROLS)]; let rebuilt = false;
      for (; i < snap.controls.length && i < nodes.length && !rebuilt; i++) {
        const n = nodes[i], w = snap.controls[i];
        if (n.tagName !== w.tag || n.type !== w.type) { i = snap.controls.length; break; }
        const checkable = n.type === 'checkbox' || n.type === 'radio'; const have = checkable ? n.checked : n.value;
        if (w.skip) continue;                                        // untouched localized default: keep what the new language rendered
        if (have === w.v) continue;                                  // already equal (e.g. auto-saved): do not re-fire handlers
        if (checkable) n.checked = w.v; else n.value = w.v;
        const pickerLike = n.tagName === 'SELECT' || n.classList.contains('rolepick');
        n.dispatchEvent(new Event(checkable || pickerLike ? 'change' : 'input', { bubbles: true }));
        if (pickerLike) rebuilt = true;                  // handlers may have replaced the controls after this one
      }
      if (!rebuilt) break;
    }
    [...c.querySelectorAll('details')].forEach((d, k) => { if (snap.open[k] !== undefined) d.open = snap.open[k]; });
    if (snap.focus >= 0) [...c.querySelectorAll('input, select, textarea, button')][snap.focus]?.focus({ preventScroll: true });
    window.scrollTo(0, snap.scroll);
  }
  let pendingSnap = null;

  async function guildShell(g, tab, req) {
    if (!PAGES[tab]) tab = 'overview';
    const snap = pendingSnap; pendingSnap = null;
    renderNav(g, tab); renderSwitcher(g, tab); renderCrumbs(g, tab); renderRail(g, tab);
    const content = el('div', { id: 'tab-content', 'data-page': tab });
    const head = el('div', { class: 'page-head' }, el('div', { class: 'eyebrow' }, icon('server'), el('bdi', { text: guildName(g) })), el('h2', {}, icon(tab), el('span', { text: t(`tab_${tab}`) })), el('p', { text: t(`pd_${tab}`) }));
    queueMicrotask(async () => { if (!req.current()) return; let n; try { n = await PAGES[tab](g, content); } catch (e) { console.error('page render failed', e); n = [failPanel(t('error_generic'), route)]; } if (req.current() && n) { content.replaceChildren(...n.filter(keep)); paintIcons(content); restoreState(content, snap); motion()?.pageIn(content, { quiet: !!snap }); } });
    content.replaceChildren(el('div', { class: 'skeleton' }), el('div', { class: 'skeleton' }));
    return [head, content];
  }

  // ---------------------------------------------------------------- overview
  const jobStatus = (st) => { const k = `js_${st}`; const v = t(k); return v === k ? String(st) : v; };
  const jobKind = (k) => { const key = `jk_${k}`; const v = t(key); return v === key ? String(k) : v; };
  // ---------------------------------------------------------------- names instead of ids (M3)
  // A person reads names. Identifiers stay in the data and in tooltips; when a name cannot be resolved the page says so (deleted / unknown / unavailable) and shows the id.
  const NAME_CAT = { user: 'users', player: 'players', role: 'roles', channel: 'channels', country: 'countries', party: 'parties', unit: 'units' };
  const NAME_FALLBACK = { user: 'nm_unknown_user', player: 'nm_unknown_player', role: 'nm_deleted_role', channel: 'nm_deleted_channel', country: 'nm_unknown_country', party: 'nm_unknown_party', unit: 'nm_unknown_unit' };
  const nameCache = new Map(); const nameKey = (g, kind, id) => `${g}|${kind}|${id}`;
  async function loadNames(g, want) {
    const chunks = {}; let rounds = 0;
    for (const [kind, list] of Object.entries(want)) {
      const ids = [...new Set((list || []).filter((x) => typeof x === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(x)))].filter((id) => { const c = nameCache.get(nameKey(g, kind, id)); return !c || c.state === 'unavailable'; });
      chunks[kind] = []; for (let i = 0; i < ids.length; i += 50) chunks[kind].push(ids.slice(i, i + 50)); rounds = Math.max(rounds, chunks[kind].length);
    }
    for (let r = 0; r < rounds; r++) {
      const p = new URLSearchParams(); for (const kind of Object.keys(chunks)) if (chunks[kind][r]) p.set(NAME_CAT[kind], chunks[kind][r].join(','));
      const res = await api('GET', `/api/guilds/${g}/names?${p}`);
      if (!res.ok) continue;                                                            // not cached: the page shows "name unavailable" and the id
      if (nameCache.size > 5000) nameCache.clear();
      for (const kind of Object.keys(chunks)) { const m = res.data[NAME_CAT[kind]] || {}; for (const [id, v] of Object.entries(m)) { if (v.state === 'unavailable' && nameCache.get(nameKey(g, kind, id))?.state === 'ok') continue; nameCache.set(nameKey(g, kind, id), v); } }          // an older lookup landing late never un-names what a newer one found
    }
  }
  /** `r` = { state, name?, sub? }. ok => the name (the id is only a tooltip); otherwise a localised label plus the id, which is then the administrator's only handle. */
  function nameNodeOf(kind, id, r) {
    if (!id) return el('span', { class: 'muted', text: '—' });
    if (r && r.state === 'ok' && r.name) return el('span', { class: 'nm', title: id }, el('bdi', { text: r.name }), r.sub ? el('small', { class: 'nm-sub', dir: 'ltr', text: ` @${r.sub}` }) : null);
    return el('span', { class: 'nm nm-fallback' }, el('bdi', { text: r && r.state === 'missing' ? t(NAME_FALLBACK[kind]) : t('nm_unavailable') }), idChip(id, { full: true }));
  }
  const nameNode = (g, kind, id, known) => nameNodeOf(kind, id, known ? { state: 'ok', name: known } : nameCache.get(nameKey(g, kind, id)));
  /** A role from the list the page already loaded: absent from a successfully loaded list = deleted. */
  const roleNode = (names, id) => nameNodeOf('role', id, names.has(id) ? { state: 'ok', name: names.get(id) } : { state: 'missing' });
  const proxyName = (p) => p.countryName || `${t('nm_unknown_country')} (${p.countryId})`;     // never a bare id
  const channelOptionText = (id) => `${t('nm_deleted_channel')} (${id})`;
  // An audit action is a dotted key like `sync.scheduled.succeeded`. It gets a label from its own key; when a new action
  // appears before its label does, the segments are translated one by one so a raw key never reaches the screen (owner's review, item 4).
  const ACTION_SEG = { sync: 'au_seg_sync', scheduled: 'au_seg_scheduled', all: 'au_seg_all', manual: 'au_seg_manual', me: 'au_seg_me', succeeded: 'au_seg_succeeded', failed: 'au_seg_failed', running: 'au_seg_running', cancelled: 'au_seg_cancelled', ownership_lost: 'au_seg_ownership_lost' };
  const actionLabel = (a) => {
    const raw = String(a); const k = `au_a_${raw.replace(/[^a-z_]/g, '_')}`; const v = t(k); if (v !== k) return v;
    return raw.split('.').map((seg) => { const sk = ACTION_SEG[seg]; if (!sk) return seg; const sv = t(sk); return sv === sk ? seg : sv; }).join(' · ');
  };
  /** Audit rows: what the `target` is depends on the action (the server says which kind it is). */
  const AUDIT_NAME_KIND = { role: 'role', channel: 'channel', player: 'player', country: 'country', user: 'user' };

  async function overview(g) {
    const r = await api('GET', `/api/guilds/${g}/overview`);
    if (!r.ok) return [el('p', { class: 'err', text: errText(r) })];
    const d = r.data; const job = d.lastJob;
    const stat = (ic, label, value, tone) => el('div', { class: 'card stat', 'data-tone': tone }, el('h3', {}, icon(ic), el('span', { text: label })), el('p', {}, typeof value === 'string' ? el('span', { class: 'big', text: value }) : value));
    const FIX = { country_not_set: 'setup', rank_roles_unmapped: 'ranks', nothing_configured: 'roles', pending_requests: 'players' };   // where each warning is resolved
    const section = (ic, title) => el('h3', { class: 'sec-title' }, icon(ic), el('span', { text: title }));
    const SHORTCUTS = ['verify', 'roles', 'players', 'sync', 'card', 'diag'];
    return [...(d.settings && !d.settings.autoSyncEnabled ? [syncOffNotice(d.lastSuccessAt, `#/g/${g}/sync`)] : []),
      section('overview', t('ov_glance')),
      el('div', { class: 'stats' },
        stat('link', t('ov_active'), fmtNum(d.links.active), 'ok'),
        stat('players', t('ov_pending'), fmtNum(d.links.pending), d.links.pending ? 'warn' : 'info'),
        stat('sync', t('ov_lastjob'), job ? el('span', { class: 'small' }, badge(jobStatus(job.status), job.status === 'succeeded' ? 'ok' : job.status === 'failed' ? 'bad' : 'warn'), ' ', timeNode(job.finishedAt || job.createdAt)) : el('span', { class: 'small muted', text: t('ov_none') }), 'brand'),
        stat('clock', t('sy_next'), d.settings && d.settings.autoSyncEnabled ? el('span', { class: 'small' }, timeNode(d.settings.nextSyncAt, { absolute: true }), el('span', { class: 'muted', text: ` · ${t(`sy_every_${d.settings.syncIntervalHours}`)}` })) : el('span', { class: 'small muted', text: t('sy_next_off') }), 'info')),
      el('div', { class: 'grid cols2' },
        el('div', { class: 'card' }, el('h3', {}, icon('alert'), ' ', t('ov_warnings')), d.warnings.length ? el('ul', { class: 'signals' }, d.warnings.map((w) => el('li', {}, icon('alert'), el('span', { text: t(`w_${w}`) }), FIX[w] ? el('a', { class: 'btn sm', href: `#/g/${g}/${FIX[w]}`, text: t('ov_open') }) : null))) : el('p', { class: 'all-good' }, icon('check'), el('span', { text: t('ov_all_good') }))),
        el('div', { class: 'card' }, el('h3', {}, icon('audit'), ' ', t('ov_recent')), d.recentAudit.length ? el('ul', { class: 'timeline' }, d.recentAudit.map((e) => el('li', {}, el('span', { class: 'dot', 'aria-hidden': 'true' }), el('span', { text: actionLabel(e.action) }), timeNode(e.createdAt)))) : el('p', { class: 'muted', text: t('ov_none') }))),
      section('setup', t('ov_manage')),
      el('div', { class: 'grid cols3 shortcuts' }, SHORTCUTS.map((k) => el('a', { class: 'card shortcut', href: `#/g/${g}/${k}` }, el('span', { class: 'sc-ico' }, icon(k)), el('span', { class: 'sc-text' }, el('strong', { text: t(`tab_${k}`) }), el('small', { text: t(`pd_${k}`) })), icon('back', 'flip-end'))))];
  }

  // ---------------------------------------------------------------- setup (settings)
  const TYPE_PRESETS = { country: { government: true, party: false, unit: false }, party: { government: false, party: true, unit: false }, military_unit: { government: false, party: false, unit: true }, general: { government: true, party: false, unit: false } };
  async function setup(g) {
    const r = await api('GET', `/api/guilds/${g}/settings`);
    if (!r.ok) return [el('p', { class: 'err', text: errText(r) })];
    const s = r.data.settings; const rules = s.typeRules; const legacy = s.communityType === 'alliance';
    const sel = (opts, v, tk) => { const x = el('select', {}, opts.map((o) => el('option', { value: o, text: t(`${tk}${o}`) }))); x.value = v; return x; };
    const lang = el('select', {}, el('option', { value: 'ar', text: 'العربية' }), el('option', { value: 'en', text: 'English' })); lang.value = s.language;
    // Alliance is NOT a configurable type. A legacy server that stores it sees only a disabled, localized "Closed" option and keeps its data.
    const type = sel(['general', 'country', 'party', 'military_unit'], legacy ? 'general' : s.communityType, 'type_');
    if (legacy) { type.append(el('option', { value: 'alliance', disabled: true, text: `${t('type_alliance')} — ${t('closed')}` })); type.value = 'alliance'; }
    const typeDesc = el('p', { class: 'muted type-desc', id: 'type-desc' });

    // ---- searchable selectors (real game data; see picker.js). A party/unit server only uses a country as a search FILTER, which is not saved.
    const mk = (kind, value, label, extra = {}) => AON.entityPicker({ type: kind, api, guildId: g, value, label, ...extra });
    const held = s.countryReservation === 'held';
    const pCountry = mk('country', s.communityType === 'country' || s.communityType === 'general' ? s.countryId : s.countryId, t('pk_l_country'), { allowClear: !(s.communityType === 'country' && held) });
    const pScope = mk('country', s.countryId, t('pk_scope_country'), { hint: t('pk_scope_hint') });
    const pParty = mk('party', s.partyId, t('pk_l_party'), { getCountryId: () => pScope.value() });
    const pUnit = mk('unit', s.unitId, t('pk_l_unit'), { getCountryId: () => pScope.value() });
    pScope.el.addEventListener('picker:change', () => { pParty.refresh(); pUnit.refresh(); });
    const conflict = el('p', { class: 'err', id: 'country-conflict', role: 'alert', hidden: true });

    const dem = sel(['never', 'immediate', 'grace'], s.demotion.mode, 'dem_');
    const grace = el('input', { type: 'number', min: 1, max: 365, value: s.demotion.graceDays || 7 });
    const mods = Object.fromEntries(['government', 'party', 'unit', 'ranks'].map((m) => [m, el('input', { type: 'checkbox', checked: s.modules[m], id: `mod-${m}` })]));
    const presetNote = el('p', { class: 'muted', id: 'preset-note', hidden: true, text: t('type_preset_note') });
    const linkMode = sel(['direct', 'staff_approval'], s.linkMode, 'lm_');
    const unitLeader = el('input', { type: 'checkbox', checked: s.unitLeaderReplacesMember, id: 'unit-leader-replaces' });

    // ---- the part of the form that depends on the selected type; rebuilt on every type change, controls are reused so nothing typed is lost
    const area = el('div', { id: 'type-area' });
    const reservation = () => {
      if (s.communityType !== 'country' || !s.countryId) return null;
      const out = [];
      if (held) out.push(el('p', {}, badge(t('res_held'), 'ok')), el('button', { class: 'btn danger', type: 'button', id: 'release-country', text: t('res_release'), onclick: async () => {
        if (!(await confirmDialog(t('res_release_title'), t('res_release_text'), true))) return;
        const res = await api('DELETE', `/api/guilds/${g}/country`); if (res.ok) { toast(t('res_released')); route(); } else toast(errText(res), true); } }));
      else if (s.countryReservation === 'held_by_other') out.push(el('div', { class: 'notice', id: 'res-duplicate', text: t('res_duplicate') }));
      return out;
    };
    const renderArea = () => {
      const ty = type.value; const rule = rules[ty] || { modules: [], entity: null };
      typeDesc.textContent = legacy && ty === 'alliance' ? t('ty_legacy') : t(`tyd_${ty}`);
      const nodes = [];
      if (ty === 'country') nodes.push(el('h3', { text: t('ty_entity_country') }), pCountry.el, el('p', { class: 'muted hint', text: t('res_note') }), ...(reservation() || []));
      else if (ty === 'general') nodes.push(el('h3', { text: t('ty_entity_general') }), pCountry.el, el('p', { class: 'muted hint', text: t('ty_general_note') }));
      else if (ty === 'party') nodes.push(el('h3', { text: t('ty_entity_party') }), pScope.el, pParty.el);
      else if (ty === 'military_unit') nodes.push(el('h3', { text: t('ty_entity_unit') }), pScope.el, pUnit.el);
      nodes.push(conflict);
      if (ty !== 'alliance') nodes.push(el('h3', { text: t('set_modules') }), presetNote, el('div', { class: 'row' }, rule.modules.map((m) => el('label', {}, mods[m], ' ', t(`mod_${m}`)))));
      area.replaceChildren(...nodes);
    };
    type.addEventListener('change', () => { const p = TYPE_PRESETS[type.value]; if (p) { for (const [k, v] of Object.entries(p)) mods[k].checked = v; presetNote.hidden = false; } conflict.hidden = true; renderArea(); });
    renderArea();

    async function save(confirmedIds) {
      const ty = type.value; const body = { language: lang.value, demotionMode: dem.value, demotionGraceDays: Number(grace.value), linkMode: linkMode.value, unitLeaderReplacesMember: unitLeader.checked };
      if (ty !== 'alliance') {                       // the disabled legacy option stays selected until another type is picked; then that type is saved
        body.communityType = ty;
        const allowed = (rules[ty] || { modules: [] }).modules;
        body.modules = { ...Object.fromEntries(['government', 'party', 'unit', 'ranks'].map((m) => [m, allowed.includes(m) ? mods[m].checked : false])), alliance: false };
        if (ty === 'country' || ty === 'general') body.countryId = pCountry.value();
        if (ty === 'party') body.partyId = pParty.value();
        if (ty === 'military_unit') body.unitId = pUnit.value();
      }
      if (confirmedIds) { body.confirmRemoveIncompatible = true; body.confirmedMappingIds = confirmedIds; }
      const res = await api('PUT', `/api/guilds/${g}/settings`, body);
      if (res.ok) {
        const n = res.data.notices || { coercedModules: [], removedMappings: 0 };
        // One toast: a new one replaces the one on screen, so separate calls would leave only the last thing said.
        const said = [n.removedMappings ? t('ty_removed', { n: n.removedMappings }) : null, n.coercedModules.length ? t('ty_modules_off', { names: n.coercedModules.map((m) => t(`mod_${m}`)).join('، ') }) : null].filter(Boolean);
        toast([t('saved'), ...said].join(' · '));
        return route();
      }
      if (res.data?.error === 'incompatible_mappings') {
        const rl = await api('GET', `/api/guilds/${g}/roles`); const names = new Map(rl.ok ? rl.data.roles.map((x) => [x.id, x.name]) : []);
        const items = res.data.mappings.map((m) => ({ kind: kindLabel(m.kind), role: names.get(m.discordRoleId) || t('ty_role_missing') }));
        if (await removalDialog(t('ty_confirm_title', { type: t(`type_${ty}`) }), t('ty_confirm_intro', { n: items.length }), items, t('ty_confirm_btn'))) return save(res.data.mappings.map((m) => m.id));
        return;
      }
      if (res.data?.error === 'country_reserved') { conflict.textContent = t('e_country_reserved'); conflict.hidden = false; conflict.scrollIntoView?.({ block: 'nearest' }); return; }
      toast(errText(res), true);
    }
    const saveBtn = el('button', { class: 'btn primary', type: 'button', id: 'save-settings', text: t('save'), onclick: () => save() });
    return [el('div', { class: 'card' },
      el('div', { class: 'row' }, field(t('set_language'), lang), field(t('set_type'), type)), typeDesc, area),
      el('div', { class: 'card' }, el('details', { id: 'advanced' }, el('summary', { text: t('set_advanced') }),
        el('div', { class: 'row' }, field(t('set_demotion'), dem), field(t('set_grace'), grace)),
        el('div', { class: 'row' }, field(t('set_link_mode'), linkMode)), el('p', { class: 'muted', text: t('lm_note') }),
        el('div', { class: 'row' }, el('label', {}, unitLeader, ' ', t('set_unit_leader'))))),
      el('div', { class: 'row' }, saveBtn)];
  }

  // ---------------------------------------------------------------- role mappings
  // Grouped by community type. Alliance kinds are NOT offered: there is no verified game data behind them.
  const KIND_GROUPS = [
    ['grp_country', ['president', 'vice_president', 'ministers', 'minister_defense', 'minister_foreign', 'minister_economy', 'congress', 'citizen', 'government_role']],
    ['grp_party', ['party_leader', 'party_role', 'party_member']],
    ['grp_unit', ['unit_leader', 'unit_member']],
  ];
  const kindLabel = (k) => { const key = `k_${k}`; const v = t(key); return v === key ? String(k).replace(/_/g, ' ') : v; };   // never a raw key on screen
  const NEEDS_VALUE = ['government_role', 'party_role'];      // minister_foreign no longer needs one: its office code (ministerForeignAffairs) is known
  async function rolesPage(g) {
    const [m, rl, rk, st, cfg] = await Promise.all([api('GET', `/api/guilds/${g}/mappings`), api('GET', `/api/guilds/${g}/roles`), api('GET', `/api/guilds/${g}/ranks`), api('GET', `/api/guilds/${g}/sync/status`), api('GET', `/api/guilds/${g}/settings`)]);
    const allowed = cfg.ok ? new Set(cfg.data.settings.allowedKinds) : null;      // the server type decides which role kinds exist
    if (!m.ok) return [el('p', { class: 'err', text: errText(m) })];
    if (!rl.ok) return [el('p', { class: 'err', text: errText(rl) })];
    const roles = rl.data.roles; const names = new Map(roles.map((r) => [r.id, r.name]));
    const refKind = (x) => (!x.gameRef ? null : x.kind === 'party_leader' || x.kind === 'party_member' ? 'party' : x.kind === 'unit_leader' || x.kind === 'unit_member' ? 'unit' : x.kind === 'party_role' || x.kind === 'government_role' ? null : 'country');   // party_role / government_role keep a plain value (an office code), everything else with a reference is an entity id
    await loadNames(g, { party: m.data.mappings.filter((x) => refKind(x) === 'party').map((x) => x.gameRef), unit: m.data.mappings.filter((x) => refKind(x) === 'unit').map((x) => x.gameRef), country: m.data.mappings.filter((x) => refKind(x) === 'country').map((x) => x.gameRef) });
    const rankRoles = new Set(rk.ok ? rk.data.ranks.map((r) => r.discordRoleId).filter(Boolean) : []);
    const job = st.ok ? (st.data.lastSuccess || st.data.lastJob) : null; const seen = (job && job.details && job.details.seenRoles) || { party: {}, unit: {}, governmentUnknown: [] };
    // What a mapping applies to is part of its first cell (party / unit / country name, or the party role): there is no separate technical "game value" column.
    const partyRoleName = (v) => { const k = `pr_${v}`; return t(k) !== k ? t(k) : v; };
    const detailNode = (x) => (refKind(x) ? nameNode(g, refKind(x), x.gameRef) : x.kind === 'party_role' && x.gameRef ? el('span', { text: partyRoleName(x.gameRef) }) : x.gameRef ? el('code', { class: 'val-chip', text: x.gameRef }) : null);
    const body = el('tbody', {}, m.data.mappings.map((x) => el('tr', {}, el('td', {}, el('div', { class: 'map-kind' }, el('strong', { text: kindLabel(x.kind) }), detailNode(x))), el('td', {}, roleNode(names, x.discordRoleId)),
      el('td', {}, el('button', { class: 'btn danger', type: 'button', text: t('remove'), onclick: async () => { const res = await api('DELETE', `/api/guilds/${g}/mappings/${x.id}`); if (res.ok) route(); else toast(errText(res), true); } })))));
    const unknownGov = Array.isArray(seen.governmentUnknown) ? seen.governmentUnknown : [];
    const typeNow = cfg.ok ? cfg.data.settings.communityType : null; const ownEntityServer = typeNow === 'party' || typeNow === 'military_unit';   // those servers map THEIR own party / unit: nothing to choose
    const kindOk = (k) => (!allowed || allowed.has(k)) && (k !== 'government_role' || unknownGov.length > 0);          // government_role is offered only when the game reported an office the dedicated roles do not cover
    const kind = el('select', { id: 'map-kind' }, KIND_GROUPS.map(([gl, ks]) => [gl, ks.filter(kindOk)]).filter(([, ks]) => ks.length).map(([gl, ks]) => el('optgroup', { label: t(gl) }, ks.map((k) => el('option', { value: k, text: kindLabel(k) })))));
    const role = roleSelect(roles, '', false, rankRoles); role.id = 'map-role';
    const partyRoles = Array.isArray(m.data.partyRoleValues) ? m.data.partyRoleValues : ['treasurer', 'council', 'officer'];
    const valueSel = el('select', { id: 'map-value' }); const valueField = field(t('map_value'), valueSel);
    const partyPick = AON.entityPicker({ type: 'party', scoped: true, manual: false, api, guildId: g, label: t('map_party'), allowClear: true });
    const unitPick = AON.entityPicker({ type: 'unit', scoped: true, manual: false, api, guildId: g, label: t('map_unit'), allowClear: true });
    const partyField = el('div', { class: 'field', hidden: true }, partyPick.el); const unitField = el('div', { class: 'field', hidden: true }, unitPick.el);
    const syncForm = () => {
      const k = kind.value; const needs = NEEDS_VALUE.includes(k);
      const opts = k === 'party_role' ? partyRoles.map((v) => [v, partyRoleName(v)]) : k === 'government_role' ? unknownGov.map((v) => [v, v]) : [];
      valueSel.replaceChildren(el('option', { value: '', text: t('map_value_pick') }), ...opts.map(([v, label]) => el('option', { value: v, text: label })));
      valueField.hidden = !needs;
      const entityKind = !ownEntityServer && ['party_member', 'party_leader', 'unit_member', 'unit_leader'].includes(k) ? (k.startsWith('party') ? 'party' : 'unit') : null;
      partyField.hidden = entityKind !== 'party'; unitField.hidden = entityKind !== 'unit';
    };
    kind.addEventListener('change', syncForm); syncForm();
    const add = el('button', { class: 'btn primary', type: 'button', id: 'map-add', text: t('map_add'), onclick: async () => {
      const k = kind.value; const needs = NEEDS_VALUE.includes(k);
      const ref = needs ? valueSel.value : !partyField.hidden ? (partyPick.value() || '') : !unitField.hidden ? (unitPick.value() || '') : '';
      if (needs && !ref) { toast(t('map_value_required'), true); return; }
      if (!role.value) { toast(t('map_role_required'), true); return; }
      const res = await api('POST', `/api/guilds/${g}/mappings`, { kind: k, discordRoleId: role.value, ...(ref ? { gameRef: ref } : {}) });
      if (res.ok) { toast(t('saved')); route(); } else toast(errText(res), true);
    } });
    return [m.data.mappings.length ? el('div', { class: 'scroll' }, el('table', {}, el('thead', {}, el('tr', {}, [t('map_kind'), t('map_role'), ''].map((h) => el('th', { text: h })))), body)) : el('div', { class: 'empty', text: t('map_none') }),
      el('div', { class: 'card' }, el('div', { class: 'form-row' }, field(t('map_kind'), kind), valueField, partyField, unitField, field(t('map_role'), role), el('div', { class: 'form-action' }, add))),
        el('p', { class: 'muted', text: t('map_entity_hint') })];
  }

  // ---------------------------------------------------------------- player build roles (War / Eco / Hybrid)
  const BUILD_KEYS = ['war', 'eco', 'hybrid'];
  async function buildsPage(g) {
    const [b, rl, rk, mp] = await Promise.all([api('GET', `/api/guilds/${g}/builds`), api('GET', `/api/guilds/${g}/roles`), api('GET', `/api/guilds/${g}/ranks`), api('GET', `/api/guilds/${g}/mappings`)]);
    if (!b.ok) return [el('p', { class: 'err', text: errText(b) })];
    const roles = rl.ok ? rl.data.roles : [];
    const used = new Set([...(rk.ok ? rk.data.ranks.map((x) => x.discordRoleId) : []), ...(mp.ok ? mp.data.mappings.map((x) => x.discordRoleId) : [])].filter(Boolean));
    const saved = Object.fromEntries(b.data.builds.map((x) => [x.key, x]));
    const selects = {}; const msgs = {}; const save = el('button', { class: 'btn primary', type: 'button', id: 'builds-save', text: t('save') });
    const refresh = () => {
      const vals = BUILD_KEYS.map((k) => selects[k].value || null); let bad = false;
      BUILD_KEYS.forEach((k) => { const v = selects[k].value || null; const dup = v && vals.filter((x) => x === v).length > 1; bad = bad || !!dup;
        msgs[k].replaceChildren(!v ? el('span', { class: 'muted', text: t('bld_unset') }) : dup ? el('span', { class: 'err', role: 'alert', text: t('bld_dup') }) : ''); });
      save.disabled = bad;
    };
    const cards = BUILD_KEYS.map((k) => {
      const e = saved[k]; selects[k] = roleSelect(roles, e.roleId, true, new Set([...used].filter((x) => x !== e.roleId))); selects[k].id = `build-${k}`; selects[k].setAttribute('aria-label', t(`bld_${k}`));
      msgs[k] = el('div'); selects[k].addEventListener('change', refresh);
      return el('div', { class: 'card', id: `card-${k}` }, el('h3', { text: t(`bld_${k}`) }), el('p', { class: 'muted', text: t(`bld_${k}_d`) }), badge(t(`bs_${e.status}`), e.status === 'ok' ? 'ok' : e.status === 'unset' ? '' : 'warn'), el('div', { class: 'row' }, selects[k]), msgs[k]);
    });
    save.addEventListener('click', async () => { const res = await api('PUT', `/api/guilds/${g}/builds`, Object.fromEntries(BUILD_KEYS.map((k) => [k, selects[k].value || null]))); if (res.ok) { toast(t('saved')); route(); } else toast(errText(res), true); });
    refresh();
    return [el('h2', { text: t('bld_section') }), !b.data.discordAvailable ? el('div', { class: 'notice', text: unavailableText(b.data.discordReason) }) : null, el('div', { class: 'grid' }, cards), el('div', { class: 'row' }, save), el('p', { class: 'muted', text: t('bld_hier') }),
      el('details', {}, el('summary', { text: t('bld_how') }), el('ul', {}, ['bld_rule_war', 'bld_rule_eco', 'bld_rule_hybrid', 'bld_rule_none'].map((k) => el('li', { text: t(k) }))))];
  }

  // ---------------------------------------------------------------- military ranks (the editor)
  /** Name to show for a rank (mirror of core `rankDisplayName`): the localized default while untouched, a custom name exactly as typed in every language. */
  function rankName(r, lang, defs) {
    const d = defs && defs.get(r.key); const arC = !d || r.nameAr !== d.nameAr; const enC = !d || r.nameEn !== d.nameEn;
    const own = lang === 'ar' ? r.nameAr : r.nameEn; const other = lang === 'ar' ? r.nameEn : r.nameAr;
    const ownC = lang === 'ar' ? arC : enC; const otherC = lang === 'ar' ? enC : arC;
    return !ownC && otherC && String(other).trim() ? other : own;
  }
  function validateRanks(ranks, defs) {
    const errs = new Map(); const add = (k, m) => errs.set(k, [...(errs.get(k) || []), m]);
    const roleCount = new Map(); ranks.forEach((r) => r.discordRoleId && roleCount.set(r.discordRoleId, (roleCount.get(r.discordRoleId) || 0) + 1));
    for (const r of ranks) {
      if (!r.nameAr.trim() || !r.nameEn.trim()) add(r.key, t('rk_err_name'));
      if (!Number.isSafeInteger(r.minDamage) || r.minDamage <= 0) add(r.key, t('rk_err_int'));
      if (r.discordRoleId && roleCount.get(r.discordRoleId) > 1) add(r.key, t('rk_err_role'));
    }
    const on = ranks.filter((r) => r.enabled && Number.isSafeInteger(r.minDamage)).sort((a, b) => a.order - b.order);
    for (let i = 1; i < on.length; i++) if (on[i].minDamage <= on[i - 1].minDamage) add(on[i].key, t('rk_err_order', { lower: rankName(on[i - 1], getLang(), defs), v: fmtNum(on[i - 1].minDamage) }));
    return errs;
  }
  async function ranksPage(g, container) {
    const [rk, rl, mp, stg] = await Promise.all([api('GET', `/api/guilds/${g}/ranks`), api('GET', `/api/guilds/${g}/roles`), api('GET', `/api/guilds/${g}/mappings`), api('GET', `/api/guilds/${g}/settings`)]);
    if (!rk.ok) return [el('p', { class: 'err', text: errText(rk) })];
    const roles = rl.ok ? rl.data.roles : [];
    const mappedRoles = new Set(mp.ok ? mp.data.mappings.map((x) => x.discordRoleId) : []);          // a role cannot be both a rank role and a mapped role
    const settings = stg.ok ? stg.data.settings : null; const systemOn = !!(settings && settings.modules.ranks);
    const setSystem = async (on) => { const res = await api('PUT', `/api/guilds/${g}/settings`, { modules: { ...settings.modules, alliance: false, ranks: on } }); if (res.ok) { toast(t('saved')); route(); } else toast(errText(res), true); };
    const banner = settings ? el('div', { class: 'notice', id: 'rank-system-banner' }, systemOn ? t('rk_on_banner') : t('rk_off_banner'), ' ', el('button', { class: 'btn', type: 'button', id: 'rank-system-toggle', text: systemOn ? t('rk_disable') : t('rk_enable'), onclick: () => setSystem(!systemOn) })) : null;
    if (!rk.data.ranks.length) return [banner, el('div', { class: 'empty', text: t('rk_empty') }), systemOn ? el('div', { class: 'row' }, el('button', { class: 'btn primary', type: 'button', id: 'rank-create-defaults', text: t('rk_create_defaults'), onclick: async () => { const res = await api('POST', `/api/guilds/${g}/ranks/reset`, {}); if (res.ok) { toast(t('saved')); route(); } else toast(errText(res), true); } })) : null];
    const defs = new Map((rk.data.defaults || []).map((d) => [d.key, d]));          // shipped default names per rank key (Arabic + English)
    let ranks = rk.data.ranks.map((r) => ({ ...r })); const original = new Map(rk.data.ranks.map((r) => [r.key, { ...r }]));
    let serverErrs = new Map();
    const lang = getLang();
    const tbody = el('tbody'); const summary = el('div'); const saveBtn = el('button', { class: 'btn primary', type: 'button', text: t('rk_save') });

    const sorted = () => [...ranks].sort((a, b) => a.order - b.order);
    function refresh() {
      const errs = validateRanks(ranks, defs);
      for (const [k, v] of serverErrs) v.forEach((m) => errs.set(k, [...(errs.get(k) || []), m]));
      tbody.querySelectorAll('tr[data-key]').forEach((tr) => {
        const k = tr.dataset.key; const list = errs.get(k) || []; const cell = tr.querySelector('.errs');
        tr.classList.toggle('invalid', list.length > 0); cell.replaceChildren(...list.map((m) => el('div', { class: 'err', role: 'alert', text: m })));
        const r = ranks.find((x) => x.key === k); tr.classList.toggle('disabled-rank', !r.enabled);
        const noRole = r.enabled && !r.discordRoleId; const hint = tr.querySelector('.hint'); hint.textContent = noRole ? t('rk_norole') : '';
      });
      saveBtn.disabled = errs.size > 0 || ranks.length === 0;
      summary.replaceChildren(...(errs.size ? [el('p', { class: 'err', text: t('rk_invalid') })] : []));
    }
    function build() {
      const list = sorted();
      tbody.replaceChildren(...list.map((r, i) => {
        // ONE name column. It shows the localized default for the dashboard language until the administrator types a name; a typed name is stored for BOTH
        // languages exactly as entered, so it is never translated or replaced when the dashboard language changes.
        const d = defs.get(r.key); const isDefault = !!d && r.nameAr === d.nameAr && r.nameEn === d.nameEn;
        const name = el('input', { value: rankName(r, lang, defs), maxlength: 60, dir: 'auto', 'data-lang-value': '', 'aria-label': t('rk_name'), oninput: (e) => { e.target.setAttribute('data-dirty', ''); r.nameAr = e.target.value; r.nameEn = e.target.value; refresh(); } });
        const resetName = el('button', { class: 'btn icon-only sm', type: 'button', title: t('rk_name_reset'), 'aria-label': t('rk_name_reset'), disabled: !d || isDefault, onclick: () => { r.nameAr = d.nameAr; r.nameEn = d.nameEn; build(); } }, icon('back'));
        const dmg = el('input', { type: 'number', min: 1, step: 1, value: r.minDamage, 'aria-label': t('rk_min'), oninput: (e) => { r.minDamage = e.target.value === '' ? NaN : Number(e.target.value); refresh(); } });
        const role = roleSelect(roles, r.discordRoleId, true, mappedRoles); role.addEventListener('change', () => { r.discordRoleId = role.value || null; refresh(); });
        const on = el('input', { type: 'checkbox', checked: r.enabled, 'aria-label': t('rk_on'), onchange: (e) => { r.enabled = e.target.checked; refresh(); } });
        // Moving a rank swaps positions but the damage thresholds stay in their slots, so the ladder is always consistent.
        const swap = (j) => { const o = list[j]; [r.order, o.order] = [o.order, r.order]; [r.minDamage, o.minDamage] = [o.minDamage, r.minDamage]; build(); };
        return el('tr', { 'data-key': r.key }, el('td', { class: 'idx', text: String(i + 1) }), el('td', {}, el('div', { class: 'name-cell' }, name, resetName)), el('td', {}, dmg), el('td', {}, role), el('td', {}, on),
          el('td', {}, el('button', { class: 'btn icon-only sm', type: 'button', title: t('rk_up'), 'aria-label': t('rk_up'), disabled: i === 0, onclick: () => swap(i - 1) }, icon('up')), el('button', { class: 'btn icon-only sm', type: 'button', title: t('rk_down'), 'aria-label': t('rk_down'), disabled: i === list.length - 1, onclick: () => swap(i + 1) }, icon('down')),
            el('button', { class: 'btn danger icon-only sm', type: 'button', title: t('remove'), 'aria-label': t('remove'), onclick: async () => { if (!(await confirmDialog(t('rk_delete_t'), t('rk_delete_d'), true))) return; ranks = ranks.filter((x) => x.key !== r.key); build(); } }, icon('close'))),
          el('td', { class: 'notes' }, el('div', { class: 'errs' }), el('div', { class: 'muted hint' })));
      }));
      refresh();
    }
    function diff() {
      const d = { th: 0, nm: 0, en: 0, ro: 0, ad: 0, rm: 0 };
      for (const r of ranks) { const o = original.get(r.key); if (!o) { d.ad++; continue; } if (o.minDamage !== r.minDamage) d.th++; if (o.nameAr !== r.nameAr || o.nameEn !== r.nameEn) d.nm++; if (o.enabled !== r.enabled) d.en++; if (o.discordRoleId !== r.discordRoleId) d.ro++; }
      d.rm = [...original.keys()].filter((k) => !ranks.some((r) => r.key === k)).length; return d;
    }
    saveBtn.addEventListener('click', async () => {
      if (!(await confirmDialog(t('rk_confirm_t'), t('rk_confirm_d', diff())))) return;
      const res = await api('PUT', `/api/guilds/${g}/ranks`, { ranks: sorted().map((r) => ({ key: r.key, order: r.order, nameAr: r.nameAr.trim(), nameEn: r.nameEn.trim(), minDamage: r.minDamage, discordRoleId: r.discordRoleId, enabled: r.enabled })) });
      if (res.ok) { toast(t('saved')); route(); return; }
      serverErrs = new Map();
      for (const i of res.data.issues || []) if (i.rankKey) serverErrs.set(i.rankKey, [...(serverErrs.get(i.rankKey) || []), i.message || t('e_invalid_ladder')]);
      toast(errText(res), true); refresh();
    });
    const addBtn = el('button', { class: 'btn', type: 'button', text: t('rk_add'), onclick: () => {
      const top = Math.max(0, ...ranks.map((r) => r.order)); const hi = Math.max(0, ...ranks.filter((r) => r.enabled).map((r) => r.minDamage || 0));
      ranks.push({ key: `custom_${Date.now().toString(36)}`, order: top + 1, nameAr: 'رتبة جديدة', nameEn: 'New rank', minDamage: hi + 1000, discordRoleId: null, enabled: true }); build();
    } });
    const resetBtn = el('button', { class: 'btn', type: 'button', text: t('rk_reset'), onclick: async () => { if (!(await confirmDialog(t('rk_reset'), t('rk_reset_confirm'), true))) return; const res = await api('POST', `/api/guilds/${g}/ranks/reset`); if (res.ok) { toast(t('saved')); route(); } else toast(errText(res), true); } });
    void lang; void container;
    build();
    return [banner, el('p', { class: 'muted', text: t('rk_hint') }),
      el('div', { class: 'scroll' }, el('table', {}, el('thead', {}, el('tr', {}, ['#', t('rk_name'), t('rk_min'), t('rk_role'), t('rk_on'), '', ''].map((h) => el('th', { text: h })))), tbody)),
      summary, el('div', { class: 'row' }, saveBtn, addBtn, resetBtn)];
  }

  // ---------------------------------------------------------------- citizenship requests (administrator approval)
  async function applicationsPage(g) {
    const [st, cats] = await Promise.all([api('GET', `/api/guilds/${g}/applications/settings`), api('GET', `/api/guilds/${g}/categories`)]);
    if (!st.ok) return [failPanel(errText(st), route)];
    const canEdit = st.data.canEdit === true;                                                    // the server says so (Manage Server / Administrator only) and enforces it on save
    const cur = st.data.settings; const missing = st.data.missingPermissions;

    const req = el('input', { type: 'checkbox', id: 'ap-required', disabled: !canEdit }); req.checked = !!cur.citizenshipApprovalRequired;
    const reqE = el('input', { type: 'checkbox', id: 'ap-embassy-required', disabled: !canEdit }); reqE.checked = true; reqE.disabled = true;          // embassy applications are ALWAYS decided by a reviewer: there is no automatic approval
    const days = el('input', { type: 'number', min: 1, max: 60, id: 'ap-days', value: String(cur.expiryDays), disabled: !canEdit, 'aria-label': t('ap_days_label') });
    const cat = el('select', { id: 'ap-category', disabled: !canEdit, 'aria-label': t('ap_cat_label') }, el('option', { value: '', text: t('ap_cat_none') }),
      (cats.ok ? cats.data.categories : []).map((c) => el('option', { value: c.id, text: c.name })));
    cat.value = cur.reviewCategoryId && (cats.ok ? cats.data.categories : []).some((c) => c.id === cur.reviewCategoryId) ? cur.reviewCategoryId : '';
    const save = el('button', { class: 'btn primary', type: 'button', id: 'ap-save', text: t('save'), disabled: !canEdit, onclick: async () => {
      const res = await api('PUT', `/api/guilds/${g}/applications/settings`, { citizenshipApprovalRequired: req.checked, expiryDays: Number(days.value), reviewCategoryId: cat.value || null });
      if (res.ok) { toast(t('saved')); route(); } else toast(errText(res), true);
    } });
    const perms = Array.isArray(missing) && missing.length ? el('div', { class: 'callout warn', role: 'status', id: 'ap-perms' }, el('p', { text: t('ap_perm_missing', { perms: missing.join(', ') }) }))
      : Array.isArray(missing) ? el('p', { class: 'muted', id: 'ap-perms', text: t('ap_perm_ok') }) : null;
    const settings = el('div', { class: 'card' }, el('h3', { text: t('ap_settings_t') }),
      el('label', { class: 'check' }, req, ' ', el('span', { text: t('ap_req_label') })), el('p', { class: 'muted hint', text: t('ap_req_hint') }),
      el('label', { class: 'check' }, reqE, ' ', el('span', { text: t('ap_emb_req_label') })), el('p', { class: 'muted hint', text: t('ap_emb_req_hint') }),
      el('div', { class: 'row' }, field(t('ap_days_label'), days), field(t('ap_cat_label'), cat)),
      perms, canEdit ? null : el('p', { class: 'muted hint', text: t('ap_admin_only') }), el('div', { class: 'row' }, save));

    const filter = el('select', { id: 'ap-filter', 'aria-label': t('ap_filter') }, ['pending', 'approved', 'rejected', 'expired', 'cancelled', ''].map((s) => el('option', { value: s, text: s ? t(`ap_st_${s}`) : t('filter_all') })));
    filter.value = 'pending';
    const typeSel = el('select', { id: 'ap-type', 'aria-label': t('ap_type') }, ['citizenship', 'embassy'].map((k) => el('option', { value: k, text: t(`ap_type_${k}`) })));
    const holder = el('div', { id: 'ap-queue' });
    const stateBadge = (a) => badge(labelOf('ap_st', a.status), a.status === 'pending' ? 'warn' : a.status === 'approved' ? 'ok' : 'bad');

    /** Approve / reject with an explicit confirmation; a rejection may carry a reason that the applicant is told. */
    function decideDialog(a, decision) {
      return new Promise((resolve) => {
        let close = () => {}; const done = (v) => { close(); resolve(v); };
        const name = a.playerUsername || a.playerId; const reject = decision === 'rejected';
        const reason = reject ? el('textarea', { maxlength: 500, rows: 3, id: 'ap-reason', 'aria-label': t('ap_reason_label') }) : null;
        const ov = el('div', { class: 'overlay', role: 'dialog', 'aria-modal': 'true', 'aria-label': t(reject ? 'ap_reject_t' : 'ap_approve_t') },
          el('div', { class: 'dialog' }, el('h3', { text: t(reject ? 'ap_reject_t' : 'ap_approve_t') }), el('p', { class: 'muted', text: t(reject ? 'ap_reject_msg' : 'ap_approve_msg', { name }) }),
            reason ? field(t('ap_reason_label'), reason) : null,
            el('div', { class: 'actions' }, el('button', { class: 'btn', type: 'button', text: t('cancel'), onclick: () => done(null) }),
              el('button', { class: `btn ${reject ? 'danger' : 'primary'}`, type: 'button', id: 'ap-confirm', text: t(reject ? 'reject' : 'approve'), onclick: () => done({ reason: reason ? reason.value.trim() : '' }) }))));
        close = openModal(ov, () => resolve(null), reason || undefined);
      });
    }
    async function decide(a, decision) {
      const d = await decideDialog(a, decision); if (!d) return;
      const res = await api('POST', `/api/guilds/${g}/applications/${a.id}/decision`, { decision, ...(d.reason ? { reason: d.reason } : {}) });
      if (res.ok) { toast(t('ap_done')); load(); } else { toast(errText(res), true); load(); }
    }
    const retry = async (a) => { const res = await api('POST', `/api/guilds/${g}/applications/${a.id}/retry`, {}); if (res.ok) { toast(t('saved')); load(); } else toast(errText(res), true); };
    const retryNotice = async (a) => { if (!window.confirm(t('ap_dm_retry_warn'))) return; const res = await api('POST', `/api/guilds/${g}/applications/${a.id}/retry-notice`, { acknowledgeDuplicate: true }); if (res.ok) { toast(t('ap_dm_retry_done')); load(); } else toast(errText(res), true); };
  const reopen = async (a) => { const res = await api('POST', `/api/guilds/${g}/applications/${a.id}/reopen`, {}); if (res.ok) { toast(t('ap_reopened')); filter.value = 'pending'; load(); } else toast(errText(res), true); };

    const queue = latest(); let shown = null;
    async function load() {
      const req = queue.begin(); const key = `${typeSel.value}|${filter.value}`;
      const r = await api('GET', `/api/guilds/${g}/applications?type=${typeSel.value}${filter.value ? `&status=${filter.value}` : ''}`, undefined, { signal: req.signal });
      if (!req.current()) return;
      if (!r.ok) return listError(holder, key === shown, r);
      const items = r.data.items;
      await loadNames(g, { user: items.flatMap((i) => [i.applicantDiscordId, i.decidedBy].filter(Boolean)), player: items.filter((i) => !i.playerUsername).map((i) => i.playerId) });
      if (!req.current()) return;
      shown = key;
      holder.replaceChildren(items.length ? el('div', { class: 'scroll' }, el('table', {}, el('thead', {}, el('tr', {}, ['ap_col_applicant', 'ap_col_player', typeSel.value === 'embassy' ? 'ap_col_represents' : 'ap_col_proof', 'ap_col_when', 'ap_col_state', 'ap_col_actions'].map((k) => el('th', { text: t(k) })))),
        el('tbody', {}, items.map((a) => el('tr', { 'data-application': a.id },
          el('td', {}, el('span', { class: 'cell-ids' }, nameNode(g, 'user', a.applicantDiscordId), idChip(a.applicantDiscordId, { compact: true }))),
          el('td', {}, el('span', { class: 'cell-ids' }, nameNode(g, 'player', a.playerId, a.playerUsername), idChip(a.playerId, { compact: true })), ' ',
            el('a', { href: a.profileUrl, target: '_blank', rel: 'noopener noreferrer', text: t('ap_open_profile') })),
          el('td', {}, a.type === 'embassy' ? el('div', { class: 'map-kind' }, el('strong', { text: a.countryName || a.subject }), el('span', { text: labelOf('em_office', a.office) })) : a.proof === 'company_verified' ? badge(t('ap_proof_ok'), 'ok') : badge(t('ap_proof_weak'), 'warn')),
          el('td', {}, timeNode(a.createdAt), a.status === 'pending' ? el('div', { class: 'muted hint' }, t('ap_expires'), ' ', timeNode(a.expiresAt)) : null),
          el('td', {}, stateBadge(a),
            a.decidedBy ? el('div', { class: 'muted hint' }, t('ap_decided_by'), ' ', nameNode(g, 'user', a.decidedBy)) : null,
            a.decisionReason ? el('div', { class: 'muted hint', text: a.decisionReason }) : null,
            a.channel.state === 'failed' ? el('div', {}, badge(t('ap_chan_failed'), 'bad')) : a.status === 'pending' && a.channel.state === 'none' ? el('div', { class: 'muted hint', text: t('ap_chan_none') }) : null,
            a.status === 'approved' && !a.completion.done && a.completion.error ? el('div', {}, badge(t('ap_comp_failed'), 'bad')) : null,
            a.notice === 'failed' ? el('div', {}, badge(t('ap_dm_failed'), 'warn'), a.noticeError === 'interrupted_unconfirmed' ? el('span', { class: 'muted', text: ' ' + t('ap_dm_unconfirmed') }) : null, a.noticeError === 'interrupted_unconfirmed' ? el('button', { class: 'btn', type: 'button', 'data-act': 'retry-notice', text: t('ap_dm_retry'), onclick: () => retryNotice(a) }) : null) : null),
          el('td', {}, a.status === 'pending' ? [
              el('button', { class: 'btn primary', type: 'button', 'data-act': 'approve', text: t('approve'), onclick: () => decide(a, 'approved') }),
              el('button', { class: 'btn danger', type: 'button', 'data-act': 'reject', text: t('reject'), onclick: () => decide(a, 'rejected') })]
            : [a.channel.state === 'failed' || (a.status === 'approved' && !a.completion.done && a.completion.error) ? el('button', { class: 'btn', type: 'button', 'data-act': 'retry', text: t('ap_retry'), onclick: () => retry(a) }) : null,
               ['rejected', 'expired', 'cancelled'].includes(a.status) ? el('button', { class: 'btn', type: 'button', 'data-act': 'reopen', text: t('ap_reopen'), onclick: () => reopen(a) }) : null]))))))
        : el('p', { class: 'muted', text: t('ap_empty') }));
    }
    filter.addEventListener('change', load); typeSel.addEventListener('change', load); load();
    return [settings, el('div', { class: 'card' }, el('h3', { text: t('ap_queue_t') }), el('div', { class: 'form-row' }, field(t('ap_type'), typeSel), field(t('ap_filter'), filter)), holder)];
  }


  // ---------------------------------------------------------------- embassies (Phase 4): the registry of embassies this country server hosts
  async function embassiesPage(g) {
    const [r, roles, chans, cats] = await Promise.all([api('GET', `/api/guilds/${g}/embassies`), api('GET', `/api/guilds/${g}/roles`), api('GET', `/api/guilds/${g}/channels`), api('GET', `/api/guilds/${g}/categories`)]);
    if (!r.ok) return [failPanel(errText(r), route)];
    const d = r.data; const canEdit = d.canEdit === true; const canConfigure = d.canConfigure === true;
    if (!d.enabled) return [el('div', { class: 'empty', id: 'em-disabled', text: t('emb_not_country') })];
    const roleList = roles.ok ? roles.data.roles : []; const chanList = chans.ok ? chans.data.channels : []; const catList = cats.ok ? cats.data.categories : [];
    const problemText = (p) => labelOf('emb_prob', p);

    // general Ambassador role
    const general = roleSelect(roleList, d.settings.generalRoleId || '', true, new Set(d.embassies.map((e) => e.roleId))); general.id = 'em-general'; general.disabled = !canConfigure;
    const saveGeneral = el('button', { class: 'btn primary', type: 'button', id: 'em-general-save', text: t('save'), disabled: !canConfigure, onclick: async () => {
      const res = await api('PUT', `/api/guilds/${g}/embassies-settings/general-role`, { roleId: general.value || null }); if (res.ok) { toast(t('saved')); route(); } else toast(errText(res), true);
    } });
    const generalCard = el('div', { class: 'card' }, el('h3', { text: t('emb_general_t') }),
      el('div', { class: 'form-row' }, field(t('emb_general_label'), general), el('div', { class: 'form-action' }, saveGeneral)),
      d.settings.generalRoleMissing ? el('p', { class: 'err', text: problemText('general_role_missing') }) : !d.settings.generalRoleId ? el('p', { class: 'muted hint', text: problemText('general_role_not_set') }) : null,
      el('p', { class: 'muted hint' }, t('emb_mode_review'), ' ', el('a', { href: `#/g/${g}/applications`, text: t('emb_mode_change') })), canConfigure ? null : el('p', { class: 'muted hint', text: t('ap_admin_only') }));

    // add / edit form
    let editing = null;
    const countryPick = AON.entityPicker({ type: 'country', manual: false, api, guildId: g, label: t('emb_country'), allowClear: false });
    const countryFixed = el('div', { class: 'field', hidden: true }, el('label', { text: t('emb_country') }), el('strong', { id: 'em-country-fixed' }));
    const role = roleSelect(roleList, '', false, new Set(), t('emb_role')); role.id = 'em-role';
    const channel = el('select', { id: 'em-channel', 'aria-label': t('emb_channel') }, el('option', { value: '', text: t('emb_pick') }), chanList.map((c) => el('option', { value: c.id, text: `#${c.name}` })));
    const category = el('select', { id: 'em-category', 'aria-label': t('emb_category') }, el('option', { value: '', text: t('emb_no_category') }), catList.map((c) => el('option', { value: c.id, text: c.name })));
    const active = el('input', { type: 'checkbox', id: 'em-active' });
    const submit = el('button', { class: 'btn primary', type: 'button', id: 'em-submit', text: t('emb_add'), onclick: async () => {
      const body = { roleId: role.value, channelId: channel.value, categoryId: category.value || null, status: active.checked ? 'active' : 'inactive' };
      if (!body.roleId || !body.channelId) { toast(t('emb_need_resources'), true); return; }
      let res;
      if (editing) res = await api('PUT', `/api/guilds/${g}/embassies/${editing.id}`, body);
      else { const cid = countryPick.value(); if (!cid) { toast(t('emb_need_country'), true); return; } res = await api('POST', `/api/guilds/${g}/embassies`, { countryId: cid, ...body }); }
      if (res.ok) { toast(t('saved')); route(); } else toast(errText(res), true);
    } });
    const cancel = el('button', { class: 'btn', type: 'button', id: 'em-cancel', text: t('cancel'), hidden: true, onclick: () => route() });
    const startEdit = (e) => {
      editing = e; countryPick.el.hidden = true; countryFixed.hidden = false; countryFixed.querySelector('strong').textContent = e.countryName || e.countryId;
      role.value = e.roleId; channel.value = e.channelId; category.value = e.categoryId || ''; active.checked = e.status === 'active'; submit.textContent = t('save'); cancel.hidden = false; formCard.scrollIntoView?.({ block: 'center' });
    };
    const formCard = el('div', { class: 'card', id: 'em-form' }, el('h3', { text: t('emb_register_t') }), el('p', { class: 'muted hint', text: t('emb_register_hint') }),
      el('div', { class: 'form-row' }, countryPick.el, countryFixed, field(t('emb_role'), role), field(t('emb_channel'), channel), field(t('emb_category'), category)),
      el('div', { class: 'form-row' }, el('label', { class: 'check' }, active, ' ', el('span', { text: t('emb_active_label') })), el('div', { class: 'form-action' }, submit, ' ', cancel)),
      el('p', { class: 'muted hint', text: t('emb_create_hint') }));

    const toggle = async (e) => {
      let body = { status: e.status === 'active' ? 'inactive' : 'active' };
      if (e.status === 'active') {                          // deactivation policy: nothing is taken away by switching off; ending the current ambassadors' access is a separate, explicit choice
        if (!(await confirmDialog(t('emb_deactivate_t'), t('emb_deactivate_msg', { country: e.countryName || e.countryId }), true))) return;
        if (e.ambassadors > 0 && (await confirmDialog(t('emb_revoke_all_t'), t('emb_revoke_all_msg', { n: e.ambassadors }), true))) body = { ...body, revokeExisting: true };
      }
      const res = await api('PUT', `/api/guilds/${g}/embassies/${e.id}`, body); if (res.ok) { toast(t('saved')); route(); } else toast(errText(res), true);
    };
    const remove = async (e) => {
      if (!(await confirmDialog(t('emb_remove_t'), t('emb_remove_msg', { country: e.countryName || e.countryId }), true))) return;
      const res = await api('DELETE', `/api/guilds/${g}/embassies/${e.id}`); if (res.ok) { toast(t('saved')); route(); } else toast(errText(res), true);
    };
    const originBadge = (o) => (o === 'created' ? badge(t('emb_origin_created'), 'ok') : o === 'adopted' ? badge(t('emb_origin_adopted'), '') : badge(t('emb_origin_manual'), ''));
    const statusCell = (e) => [badge(t(e.status === 'active' ? 'emb_active' : 'emb_inactive'), e.status === 'active' ? 'ok' : ''),
      ...(e.health === 'provisioning' ? [badge(t('emb_h_provisioning'), 'warn')] : e.health === 'attention' ? [badge(t('emb_h_attention'), 'bad')] : []),
      ...(!e.checked ? [badge(t('emb_unchecked'), 'warn')] : e.problems.length ? e.problems.map((p) => badge(problemText(p), 'bad')) : e.status === 'active' && e.health === 'ok' ? [badge(t('emb_valid'), 'ok')] : [])];
    const recover = async (e) => {
      if (!(await confirmDialog(t('emb_recover_t'), t('emb_recover_msg', { country: e.countryName || e.countryId })))) return;
      const res = await api('POST', `/api/guilds/${g}/embassies/${e.id}/recover`, {}); if (res.ok) { toast(t('saved')); route(); } else toast(errText(res), true);
    };
    const table = d.embassies.length ? el('div', { class: 'scroll' }, el('table', { id: 'em-table' }, el('thead', {}, el('tr', {}, ['emb_country', 'emb_role', 'emb_channel', 'emb_category', 'emb_status', 'emb_ambassadors', ''].map((k) => el('th', { text: k ? t(k) : '' })))),
      el('tbody', {}, d.embassies.map((e) => el('tr', { 'data-embassy': e.id },
        el('td', {}, el('strong', { text: e.countryName || e.countryId })),
        el('td', {}, e.roleName ? [el('span', { text: `@${e.roleName}` }), ' ', originBadge(e.roleOrigin)] : el('span', { class: 'muted', text: t(e.roleId ? 'emb_missing' : 'emb_creating') })),
        el('td', {}, e.channelName ? [el('span', { text: `#${e.channelName}` }), ' ', originBadge(e.channelOrigin)] : el('span', { class: 'muted', text: t(e.channelId ? 'emb_missing' : 'emb_creating') })),
        el('td', {}, e.categoryName ? el('span', { text: e.categoryName }) : el('span', { class: 'muted', text: e.categoryId ? t('emb_missing') : '-' })),
        el('td', {}, el('div', { class: 'badges' }, statusCell(e))),
        el('td', { class: 'num', text: String(e.ambassadors) }),
        el('td', {}, canEdit ? el('div', { class: 'row-actions' }, el('button', { class: 'btn', type: 'button', 'data-act': 'toggle', text: t(e.status === 'active' ? 'emb_deactivate' : 'emb_activate'), onclick: () => toggle(e) }),
          e.health !== 'ok' && d.canRecover ? el('button', { class: 'btn primary', type: 'button', 'data-act': 'recover', text: t('emb_recover'), onclick: () => recover(e) }) : null,
          e.roleId && e.channelId ? el('button', { class: 'btn', type: 'button', 'data-act': 'edit', text: t('edit'), onclick: () => startEdit(e) }) : null, el('button', { class: 'btn danger', type: 'button', 'data-act': 'remove', text: t('remove'), onclick: () => remove(e) })) : null))))))
      : el('div', { class: 'empty', id: 'em-empty', text: t('emb_empty') });
    const grants = d.pendingGrants.length ? el('div', { class: 'callout warn', id: 'em-grants', role: 'status' }, el('p', { text: t('emb_grants_pending') }),
      d.pendingGrants.map((x) => el('div', { class: 'row' }, el('span', { class: 'muted', text: `${x.countryId}: ${x.error || '...'}` }), canEdit ? el('button', { class: 'btn', type: 'button', 'data-act': 'retry-grant', text: t('ap_retry'), onclick: async () => { const res = await api('POST', `/api/guilds/${g}/embassies/grants/${x.id}/retry`, {}); if (res.ok) { toast(t('saved')); route(); } else toast(errText(res), true); } }) : null))) : null;
    const attention = d.needsAttention > 0 ? el('div', { class: 'callout warn', id: 'em-attention', role: 'status' }, el('p', { text: t('emb_attention', { n: d.needsAttention }) })) : null;
    const cfgProblems = d.configProblems.length ? el('div', { class: 'callout warn', id: 'em-config-problems', role: 'status' }, el('p', { text: t('emb_config_problems') }), el('ul', {}, d.configProblems.map((p) => el('li', { text: problemText(p) })))) : null;
    return [d.discordAvailable ? null : el('div', { class: 'callout warn' }, el('p', { text: t('emb_discord_unavailable') }), typeof d.discordReason === 'string' && d.discordReason ? el('p', { class: 'muted', text: unavailableText(d.discordReason) }) : null), cfgProblems, attention, generalCard, embassyCategoryCard(g, d, catList, canConfigure), embassyPanelCard(g, chanList, canConfigure), grants, el('div', { class: 'card' }, el('h3', { text: t('emb_list_t') }), table), embassyHistoryCard(g, canEdit, d.embassies), canEdit ? formCard : null];
  }


  // ---- Phase 5 cards of the embassies page ------------------------------------------------------------------------------
  function embassyCategoryCard(g, d, catList, canConfigure) {
    const sel = el('select', { id: 'em-cat-setting', 'aria-label': t('emb_cat_label'), disabled: !canConfigure }, el('option', { value: '', text: t('emb_cat_none') }), catList.map((c) => el('option', { value: c.id, text: c.name })));
    sel.value = d.settings.categoryId || '';
    const save = el('button', { class: 'btn primary', type: 'button', id: 'em-cat-save', text: t('save'), disabled: !canConfigure, onclick: async () => {
      const res = await api('PUT', `/api/guilds/${g}/embassies-settings/category`, { categoryId: sel.value || null }); if (res.ok) { toast(t('saved')); route(); } else toast(errText(res), true);
    } });
    return el('div', { class: 'card', id: 'em-category-card' }, el('h3', { text: t('emb_cat_t') }), el('p', { class: 'muted hint', text: t('emb_cat_hint') }),
      el('div', { class: 'form-row' }, field(t('emb_cat_label'), sel), el('div', { class: 'form-action' }, save)),
      d.settings.categoryMissing ? el('p', { class: 'err', text: t('emb_prob_category_missing') }) : null);
  }

  function embassyPanelCard(g, chanList, canConfigure) {
    const holder = el('div', { id: 'em-panel-card', class: 'card' }, el('p', { class: 'muted', text: t('loading') }));
    (async () => {
      const r = await api('GET', `/api/guilds/${g}/embassies/panel`);
      if (!r.ok) return holder.replaceChildren(el('h3', { text: t('emb_panel_t') }), el('p', { class: 'err', text: errText(r) }));
      const p = r.data; const lang = p.serverLanguage === 'ar' ? 'ar' : 'en';
      const ch = el('select', { id: 'em-panel-channel', 'aria-label': t('emb_panel_channel'), disabled: !canConfigure }, el('option', { value: '', text: t('emb_pick') }), chanList.map((c) => el('option', { value: c.id, text: `#${c.name}` })));
      ch.value = p.channelId || '';
      const title = el('input', { type: 'text', id: 'em-panel-title', maxlength: p.limits?.title || 256, placeholder: p.defaults[lang].title, value: p.settings.title || '', disabled: !canConfigure });
      const desc = el('textarea', { id: 'em-panel-desc', rows: 3, maxlength: p.limits?.description || 4000, placeholder: p.defaults[lang].description, disabled: !canConfigure }); desc.value = p.settings.description || '';
      const btn = el('input', { type: 'text', id: 'em-panel-button', maxlength: p.limits?.buttonLabel || 80, placeholder: p.defaults[lang].buttonLabel, value: p.settings.buttonLabel || '', disabled: !canConfigure });
      const save = async () => {
        const res = await api('PUT', `/api/guilds/${g}/embassies/panel`, { channelId: ch.value || null, title: title.value.trim() || null, description: desc.value.trim() || null, buttonLabel: btn.value.trim() || null, footer: p.settings.footer ?? null, color: p.settings.color ?? null, thumbnailUrl: p.settings.thumbnailUrl ?? null, buttonEmoji: p.settings.buttonEmoji ?? null, buttonStyle: p.settings.buttonStyle ?? null, language: p.settings.language ?? null });
        if (!res.ok) { toast(errText(res), true); return false; } toast(t('saved')); return true;
      };
      const rv = p.review.template; const rvTitle = el('input', { type: 'text', id: 'em-review-title', maxlength: p.review.limits.title, value: rv.title || '', disabled: !canConfigure });
      const rvDesc = el('textarea', { id: 'em-review-desc', rows: 4, maxlength: p.review.limits.description, disabled: !canConfigure }); rvDesc.value = rv.description || '';
      const rvFoot = el('input', { type: 'text', id: 'em-review-footer', maxlength: p.review.limits.footer, value: rv.footer || '', disabled: !canConfigure });
      const rvSave = el('button', { class: 'btn', type: 'button', id: 'em-review-save', text: t('emb_review_save'), disabled: !canConfigure, onclick: async () => {
        const res = await api('PUT', `/api/guilds/${g}/embassies/review-message`, { title: rvTitle.value.trim() || null, description: rvDesc.value.trim() || null, footer: rvFoot.value.trim() || null, color: rv.color ?? null }); if (res.ok) toast(t('saved')); else toast(errText(res), true);
      } });
      const reviewBox = el('div', { id: 'em-review-box' }, el('h4', { text: t('emb_review_t') }), el('p', { class: 'muted hint', text: t('emb_review_hint') }),
        el('p', { class: 'muted hint' }, t('emb_review_placeholders'), ' ', el('code', { text: p.review.placeholders.map((x) => `{${x}}`).join(' ') })),
        el('div', { class: 'form-row' }, field(t('emb_review_title'), rvTitle), field(t('emb_review_footer'), rvFoot)), field(t('emb_review_desc'), rvDesc), el('div', { class: 'row-actions' }, rvSave));
      const publish = el('button', { class: 'btn primary', type: 'button', id: 'em-panel-publish', text: t(p.published ? 'emb_panel_update' : 'emb_panel_publish'), disabled: !canConfigure || !p.canPublish || !p.isCountryServer, onclick: async () => {
        if (!(await save())) return; if (!ch.value) { toast(t('emb_panel_need_channel'), true); return; }
        const res = await api('POST', `/api/guilds/${g}/embassies/panel/publish`, {}); if (res.ok) { toast(t('emb_panel_published')); route(); } else toast(errText(res), true);
      } });
      const saveOnly = el('button', { class: 'btn', type: 'button', text: t('save'), disabled: !canConfigure, onclick: async () => { if (await save()) route(); } });
      holder.replaceChildren(...[el('h3', { text: t('emb_panel_t') }), el('p', { class: 'muted hint', text: t('emb_panel_hint') }),
        el('div', { class: 'form-row' }, field(t('emb_panel_channel'), ch), field(t('emb_panel_title'), title), field(t('emb_panel_button'), btn)), field(t('emb_panel_desc'), desc),
        el('div', { class: 'form-row' }, el('div', { class: 'form-action' }, saveOnly, ' ', publish)), reviewBox,
        p.published ? el('p', { class: 'muted hint' }, p.published.upToDate ? t('emb_panel_uptodate') : t('emb_panel_stale'), ' ', el('a', { href: p.published.url, target: '_blank', rel: 'noopener noreferrer', text: t('emb_panel_open') })) : null].filter(keep));
    })();
    return holder;
  }

  function embassyHistoryCard(g, canEdit, embassies) {
    const qInput = el('input', { type: 'search', id: 'em-f-q', maxlength: '60' });
    const country = el('select', { id: 'em-f-country' }, el('option', { value: '', text: t('emb_f_all') }), (embassies || []).map((e) => el('option', { value: e.countryId, text: e.countryName || e.countryId })));
    const actor = el('input', { type: 'text', id: 'em-f-actor', inputmode: 'numeric', maxlength: '25' });
    const from = el('input', { type: 'date', id: 'em-f-from' }), to = el('input', { type: 'date', id: 'em-f-to' });
    const filters = (withQ) => [withQ && qInput.value.trim() ? ['q', qInput.value.trim()] : null, ['countryId', country.value], ['actor', /^\d{5,25}$/.test(actor.value.trim()) ? actor.value.trim() : ''], ['from', from.value], ['to', to.value]]
      .filter((p) => p && p[1]).map(([k, v]) => `&${k}=${encodeURIComponent(v)}`).join('');
    const changes = embassyChangesCard(g, () => filters(false));
    const stateSel = el('select', { id: 'em-hist-state', 'aria-label': t('status') }, ['all', 'live', 'revoked'].map((k) => el('option', { value: k, text: t(`emb_hist_${k}`) })));
    const holder = el('div', { id: 'em-history' }); let offset = 0; const PAGE = 25;
    const card = el('div', { class: 'card', id: 'em-history-card' }, el('h3', { text: t('emb_hist_t') }), el('p', { class: 'muted hint', text: t('emb_hist_hint') }), el('div', { class: 'form-row' }, field(t('status'), stateSel), field(t('emb_f_q'), qInput), field(t('emb_country'), country), field(t('emb_f_actor'), actor), field(t('emb_f_from'), from), field(t('emb_f_to'), to)), holder);
    const history = latest(); let shown = null;
    const load = async () => {
      const req = history.begin(); const key = `${stateSel.value}|${offset}|${filters(true)}`;
      const r = await api('GET', `/api/guilds/${g}/embassies/authorizations?state=${stateSel.value}&limit=${PAGE}&offset=${offset}${filters(true)}`, undefined, { signal: req.signal });
      if (!req.current()) return;
      if (!r.ok) return listError(holder, key === shown, r);
      await loadNames(g, { user: r.data.items.flatMap((x) => [x.discordUserId, x.reviewerDiscordId, x.revoked?.byDiscordId].filter(Boolean)), player: r.data.items.map((x) => x.playerId) });
      if (!req.current()) return;
      shown = key;
      const act = async (path, msg, danger) => { if (msg && !(await confirmDialog(t(msg.title), t(msg.text), danger))) return; const res = await api('POST', `/api/guilds/${g}/embassies/authorizations/${path}`, {}); if (res.ok) { toast(t('saved')); load(); } else toast(errText(res), true); };
      const stateBadge = (x) => x.status === 'revoked' ? badge(t('emb_hist_s_revoked'), 'bad') : x.status === 'active' ? badge(t('emb_hist_s_active'), 'ok') : badge(t('emb_hist_s_granting'), 'warn');
      const rows = r.data.items.map((x) => el('tr', { 'data-auth': x.id },
        el('td', {}, nameNode(g, 'user', x.discordUserId)), el('td', { text: x.countryName || x.countryId }), el('td', { text: labelOf('em_office', x.office) }),
        el('td', {}, badge(t(x.method === 'automatic' ? 'emb_hist_m_auto' : 'emb_hist_m_manual'), ''), x.reviewerDiscordId ? [' ', nameNode(g, 'user', x.reviewerDiscordId)] : null),
        el('td', {}, timeNode(x.grantedAt || x.createdAt)),
        el('td', {}, el('div', { class: 'badges' }, stateBadge(x), x.status === 'active' && x.check.ineligibleStreak > 0 ? badge(t('emb_hist_confirming'), 'warn') : null, x.status === 'active' && x.check.result === 'unknown' ? badge(t('emb_hist_unreadable'), 'warn') : null)),
        el('td', {}, x.revoked ? [timeNode(x.revoked.at), ' ', el('span', { class: 'muted', text: labelOf('em_revoked', x.revoked.reason) }), ' ', el('span', { class: 'muted', text: t('emb_hist_by') }), ' ', x.revoked.byDiscordId ? nameNode(g, 'user', x.revoked.byDiscordId) : el('span', { text: t('au_system') }), x.revoked.cleanup === 'failed' ? [' ', badge(t('emb_hist_cleanup_failed'), 'bad')] : x.revoked.cleanup === 'pending' ? [' ', badge(t('emb_hist_cleanup_pending'), 'warn')] : null] : el('span', { class: 'muted', text: '—' })),
        el('td', {}, canEdit ? el('div', { class: 'row-actions' },
          x.status !== 'revoked' ? el('button', { class: 'btn danger', type: 'button', 'data-act': 'revoke', text: t('emb_hist_revoke'), onclick: () => act(`${x.id}/revoke`, { title: 'emb_hist_revoke', text: 'emb_hist_revoke_msg' }, true) }) : null,
          x.revoked && x.revoked.cleanup === 'failed' ? el('button', { class: 'btn', type: 'button', 'data-act': 'retry-cleanup', text: t('ap_retry'), onclick: () => act(`${x.id}/retry-cleanup`) }) : null) : null)));
      const more = r.data.total > offset + PAGE ? el('button', { class: 'btn', type: 'button', text: t('load_more'), onclick: () => { offset += PAGE; load(); } }) : null;
      const prev = offset > 0 ? el('button', { class: 'btn', type: 'button', text: t('back'), onclick: () => { offset = Math.max(0, offset - PAGE); load(); } }) : null;
      holder.replaceChildren(rows.length ? el('div', { class: 'scroll' }, el('table', {}, el('thead', {}, el('tr', {}, ['emb_hist_c_who', 'emb_country', 'emb_hist_c_office', 'emb_hist_c_method', 'emb_hist_c_when', 'emb_status', 'emb_hist_c_ended', ''].map((k) => el('th', { text: k ? t(k) : '' })))), el('tbody', {}, rows))) : el('div', { class: 'empty', text: t('emb_hist_empty') }), el('div', { class: 'row-actions' }, prev, more));
    };
    stateSel.addEventListener('change', () => { offset = 0; load(); }); load();
    for (const input of [qInput, country, actor, from, to]) input.addEventListener('change', () => { offset = 0; load(); changes.reload(); });
    return el('div', {}, card, changes.node);
  }

  function embassyChangesCard(g, query) {
    const tbody = el('tbody'), note = el('p', { class: 'muted' }); let last = null, turn = 0;
    const more = el('button', { class: 'btn', type: 'button', text: t('load_more'), hidden: true });
    const value = (v) => (v === null || v === undefined || v === '' ? el('span', { class: 'muted', text: '—' }) : /^\d{15,25}$/.test(String(v)) ? idChip(String(v), { compact: true }) : el('bdi', { text: Array.isArray(v) ? v.join(', ') : String(v) }));
    const load = async () => {
      const mine = ++turn;
      const r = await api('GET', `/api/guilds/${g}/embassies/changes?${last ? `before=${last}` : ''}${query()}`);
      if (mine !== turn) return;
      if (!r.ok || !Array.isArray(r.data.items)) { note.textContent = r.ok ? '' : errText(r); return; }
      const items = r.data.items;
      await loadNames(g, { user: items.map((i) => i.actor).filter(Boolean) });
      if (mine !== turn) return;
      tbody.append(...items.map((i) => el('tr', {}, el('td', {}, timeNode(i.at)), el('td', {}, i.actor ? nameNode(g, 'user', i.actor) : el('span', { text: t('au_system') })), el('td', { text: actionLabel(i.action) }), el('td', { text: i.countryName || i.countryId || '—' }),
        el('td', {}, i.changes.map((c) => el('div', {}, el('strong', { text: labelOf('emb_fl', c.field) }), ': ', t('emb_chg_before'), ' ', value(c.before), ' · ', t('emb_chg_after'), ' ', value(c.after)))))));
      if (items.length) last = items[items.length - 1].id;
      more.hidden = items.length < 25; note.textContent = tbody.children.length ? '' : t('emb_chg_empty');
    };
    more.addEventListener('click', load);
    const reload = () => { last = null; tbody.replaceChildren(); load(); };
    load();
    return { reload, node: el('div', { class: 'card', id: 'em-changes-card' }, el('h3', { text: t('emb_chg_t') }), note,
      el('div', { class: 'scroll' }, el('table', {}, el('thead', {}, el('tr', {}, ['au_when', 'au_actor', 'au_action', 'emb_country', 'emb_chg_what'].map((k) => el('th', { text: t(k) })))), tbody)), el('div', { class: 'row-actions' }, more)) };
  }

  // ---------------------------------------------------------------- server templates (Phase 5)
  // The administrator builds the template here (categories, channels, roles, who sees and writes): there is no control for any permission. Nothing is created
  // until a preview is applied, and any edit drops the preview, so what "Apply" runs is always what is on screen.
  const tplDrafts = new Map();                               // per server: unsent edits survive a re-render (language switch, navigation)
  const tplKey = (p) => p + Array.from(crypto.getRandomValues(new Uint32Array(2)), (n) => n.toString(36)).join('');
  function templateEditor(draft, onEdit) {
    const root = el('div', { class: 'tpl-editor' });
    const roleLabel = (r) => r.name.trim() || t('tpl_type_role');
    const nameInput = (obj, label, after) => el('input', { type: 'text', maxlength: '100', value: obj.name, 'aria-label': label, placeholder: label, oninput: (e) => { obj.name = e.target.value; after?.(); onEdit(); } });
    const changed = () => { onEdit(); draw(); };
    const removeBtn = (what, fn) => el('button', { class: 'btn', type: 'button', 'data-act': 'remove', text: t('remove'), 'aria-label': `${t('remove')}: ${what}`, onclick: () => { fn(); changed(); } });
    const addBtn = (act, key, fn, full) => el('button', { class: 'btn', type: 'button', 'data-act': act, text: t(key), disabled: full, onclick: () => { fn(); changed(); root.querySelector(`[data-new="${act}"]`)?.focus(); } });
    const select = (value, options, label, set) => {
      const s = el('select', { 'aria-label': label, onchange: (e) => { set(e.target.value); onEdit(); } }, options.map(([v, k]) => el('option', { value: v, text: t(k) })));
      s.value = value; return s;
    };
    const LEVELS = [['none', 'tpl_lv_none'], ['view', 'tpl_lv_view'], ['write', 'tpl_lv_write']];
    const ROLE_LEVELS = [['none', 'tpl_lv_same'], ...LEVELS.slice(1)];         // a role adds to @everyone; it cannot take away
    let fresh = null;
    const focusable = (node, obj, act) => { if (obj === fresh) node.dataset.new = act; return node; };
    function draw() {
      const roles = draft.roles; const total = draft.categories.reduce((n, c) => n + c.channels.length, 0);
      root.replaceChildren(
        el('h4', { text: t('tpl_ed_roles') }), el('p', { class: 'muted hint', text: t('tpl_ed_roles_hint') }),
        ...roles.map((r, i) => el('div', { class: 'row' }, focusable(nameInput(r, t('tpl_ed_role_name'), () => { for (const n of root.querySelectorAll(`[data-role="${r.key}"]`)) n.textContent = roleLabel(r); }), r, 'add-role'),
          removeBtn(roleLabel(r), () => { roles.splice(i, 1); for (const c of draft.categories) for (const h of c.channels) delete h.access[r.key]; }))),
        addBtn('add-role', 'tpl_ed_add_role', () => { fresh = { key: tplKey('r'), name: '' }; roles.push(fresh); }, roles.length >= 20),
        el('h4', { text: t('tpl_ed_categories') }), el('p', { class: 'muted hint', text: t('tpl_ed_access_hint') }),
        ...draft.categories.map((c, ci) => el('fieldset', { class: 'tpl-cat' }, el('legend', { text: t('tpl_type_category') }),
          el('div', { class: 'row' }, focusable(nameInput(c, t('tpl_ed_cat_name')), c, 'add-category'), removeBtn(c.name || t('tpl_type_category'), () => draft.categories.splice(ci, 1))),
          ...c.channels.map((h, hi) => el('div', { class: 'tpl-chan' },
            el('div', { class: 'row' }, focusable(nameInput(h, t('tpl_ed_chan_name')), h, `add-channel-${c.key}`), select(h.type, [['text', 'tpl_type_text_channel'], ['voice', 'tpl_type_voice_channel']], t('tpl_c_type'), (v) => { h.type = v; }),
              removeBtn(h.name || t('tpl_ed_chan_name'), () => c.channels.splice(hi, 1))),
            el('div', { class: 'tpl-access' }, el('label', {}, el('bdi', { text: '@everyone' }), select(h.everyone, LEVELS, `${h.name} @everyone`, (v) => { h.everyone = v; })),
              ...roles.map((r) => el('label', {}, el('bdi', { 'data-role': r.key, text: roleLabel(r) }), select(h.access[r.key] ?? 'none', ROLE_LEVELS, `${h.name} ${roleLabel(r)}`, (v) => { h.access[r.key] = v; }))))
          )),
          addBtn(`add-channel-${c.key}`, 'tpl_ed_add_channel', () => { fresh = { key: tplKey('h'), name: '', type: 'text', everyone: 'none', access: {} }; c.channels.push(fresh); }, total >= 50))),
        addBtn('add-category', 'tpl_ed_add_category', () => { fresh = { key: tplKey('c'), name: '', channels: [] }; draft.categories.push(fresh); }, draft.categories.length >= 10));
    }
    draw(); return root;
  }

  async function templatesPage(g) {
    const r = await api('GET', `/api/guilds/${g}/templates`);
    if (!r.ok) return [failPanel(errText(r), route)];
    const d = r.data; const canEdit = d.canEdit === true; const previewHolder = el('div', { id: 'tpl-preview' }); const runsHolder = el('div', { id: 'tpl-runs' });
    const panel = latest();                                  // previews and run details share one panel: the last one asked for is shown
    const kindName = (k) => t(`tpl_kind_${k}`);
    const permLine = (list) => (list.length ? list.join(', ') : '—');

    const showPlan = (kind, res) => {
      const p = res.plan; const items = p.items;
      const nameOf = (key) => items.find((i) => i.key === key)?.name ?? key;
      const targetOf = (x) => (x.startsWith('role:') ? nameOf(x.slice(5)) : x === 'everyone' ? '@everyone' : x === 'bot' ? t('tpl_target_bot') : x === 'role' ? t('tpl_type_role') : x);
      const needs = items.filter((i) => i.action === 'conflict');
      const counts = Object.entries(p.counts).filter(([, n]) => n > 0).map(([k, n]) => badge(`${t(`tpl_act_${k}`)}: ${n}`, k === 'conflict' || k === 'blocked' ? 'bad' : k === 'create' ? 'ok' : ''));
      const confirmBtn = el('button', { class: 'btn primary', type: 'button', id: 'tpl-confirm', text: t('tpl_confirm'), disabled: !(res.runnable && res.runId && canEdit), onclick: async (e) => {
        e.currentTarget.disabled = true;                      // one press: the preview above is what was reviewed, and only its exact hash is accepted
        const rr = await api('POST', `/api/guilds/${g}/templates/runs/${res.runId}/confirm`, { planHash: p.planHash, confirm: true }); if (rr.ok) { toast(t('tpl_queued')); route(); } else toast(errText(rr), true);
      } });
      previewHolder.replaceChildren(el('div', { class: 'card' }, el('h3', { text: `${t('tpl_preview_t')} - ${kindName(kind)} v${p.version}` }),
        res.state === 'draft' ? el('div', { class: 'callout warn', text: t('tpl_draft_note') }) : null,
        el('div', { class: 'badges' }, counts),
        p.missingPermissions.length ? el('div', { class: 'callout warn' }, el('p', { text: t('tpl_missing_perms') }), el('p', { class: 'muted', text: permLine(p.missingPermissions) })) : null,
        p.warnings.length ? el('div', { class: 'callout warn' }, p.warnings.map((w) => el('p', { text: t(`tpl_warn_${w}`) }))) : null,
        needs.length ? el('div', { class: 'callout warn', id: 'tpl-conflicts' }, el('p', { text: t('tpl_conflicts_hint') }), el('ul', {}, needs.map((i) => el('li', { text: `${t(`tpl_type_${i.type}`)}: ${i.name}` })))) : null,
        el('div', { class: 'callout', id: 'tpl-notice' }, el('p', { text: t('tpl_notice_t') }), el('ul', {}, ['tpl_notice_1', 'tpl_notice_2', 'tpl_notice_3', 'tpl_notice_4', 'tpl_notice_5'].map((k) => el('li', { text: t(k) })))),
        el('div', { class: 'scroll' }, el('table', {}, el('thead', {}, el('tr', {}, ['tpl_c_type', 'tpl_c_name', 'tpl_c_action', 'tpl_c_note'].map((k) => el('th', { text: t(k) })))),
          el('tbody', {}, items.map((i) => el('tr', { 'data-key': i.key }, el('td', { text: t(`tpl_type_${i.type}`) }), el('td', { text: i.name }), el('td', {}, badge(t(`tpl_act_${i.action}`), i.action === 'create' ? 'ok' : i.action === 'existing' ? '' : 'bad')), el('td', { class: 'muted', text: i.reason ? labelOf('tpl_reason', i.reason.split(':')[0]) : '' })))))),
        p.permissionChanges.length ? el('details', {}, el('summary', { text: t('tpl_perm_changes') }), el('ul', {}, p.permissionChanges.map((c) => el('li', { text: `${nameOf(c.key)} → ${targetOf(c.target)}: +[${permLine(c.allow)}] −[${permLine(c.deny)}]` })))) : null,
        el('p', { class: 'muted hint', text: t('tpl_never_delete') }), el('div', { class: 'row-actions' }, confirmBtn)));
      previewHolder.scrollIntoView?.({ block: 'start' });
    };

    // the editor is offered for this server's own kind, to whoever may apply it
    let editor = null;
    if (d.available && canEdit && d.applicableKind) {
      if (!tplDrafts.has(g)) tplDrafts.set(g, d.draft ? structuredClone(d.draft) : { roles: [], categories: [] });
      const draft = tplDrafts.get(g);
      const drop = () => { panel.begin(); previewHolder.replaceChildren(); };
      editor = el('div', { class: 'card', id: 'tpl-builder' }, el('h3', { text: t('tpl_ed_title') }), templateEditor(draft, drop),
        el('div', { class: 'row-actions' }, el('button', { class: 'btn primary', type: 'button', 'data-act': 'preview-custom', text: t('tpl_preview'), disabled: !!d.active, onclick: async () => {
          const req = panel.begin(); const rr = await api('POST', `/api/guilds/${g}/templates/${d.applicableKind}/preview`, { template: draft }); if (!req.current()) return; if (rr.ok) showPlan(d.applicableKind, rr.data); else toast(errText(rr), true);
        } })));
    }

    const kindCards = d.kinds.map((k) => {
      const preview = el('button', { class: 'btn primary', type: 'button', 'data-act': 'preview', text: t('tpl_preview'), disabled: !canEdit || !k.applicable || (k.state !== 'ready' && k.state !== 'draft') || !!d.active, onclick: async () => {
        const req = panel.begin(); const rr = await api('POST', `/api/guilds/${g}/templates/${k.kind}/preview`, {}); if (!req.current()) return; if (rr.ok) showPlan(k.kind, rr.data); else toast(errText(rr), true);
      } });
      const built = editor && k.applicable && k.state === 'not_configured';      // nothing shipped: this server's template is the one built above
      const body = k.state === 'not_configured' ? el('p', { class: 'muted', text: t(built ? 'tpl_build_above' : 'tpl_not_configured') })
        : k.state === 'invalid' ? [el('p', { class: 'err', text: t('tpl_invalid') }), el('ul', {}, k.issues.slice(0, 20).map((i) => el('li', { text: `${i.path || '·'}: ${labelOf('tpl_issue', i.code)}` })))]
        : [k.state === 'draft' ? el('p', { class: 'muted', text: t('tpl_draft') }) : null,
          el('p', { class: 'muted', text: t('tpl_summary', { roles: k.definition.roles.length, categories: k.definition.categories.length, channels: k.definition.channels.length }) }),
          el('details', {}, el('summary', { text: t('tpl_view') }), el('ul', {}, [...k.definition.roles.map((x) => `${t('tpl_type_role')}: ${x.name}`), ...k.definition.categories.map((x) => `${t('tpl_type_category')}: ${x.name}`), ...k.definition.channels.map((x) => `${t(`tpl_type_${x.type}_channel`)}: ${x.name}`)].map((x) => el('li', { text: x }))))];
      return el('div', { class: 'card', id: `tpl-${k.kind}`, 'data-state': k.state }, el('div', { class: 'row' }, el('h3', { text: kindName(k.kind) }), badge(t(built ? 'tpl_state_custom' : `tpl_state_${k.state}`), k.state === 'ready' ? 'ok' : k.state === 'invalid' ? 'bad' : ''), k.applicable ? badge(t('tpl_this_server'), 'ok') : null),
        body, k.tracked.length ? el('p', { class: 'muted hint', text: t('tpl_tracked', { n: k.tracked.length }) }) : null, !k.applicable ? el('p', { class: 'muted hint', text: t('tpl_other_type') }) : null, built ? null : el('div', { class: 'row-actions' }, preview));
    });

    const activeBlock = d.active ? el('div', { class: 'callout', id: 'tpl-active', role: 'status' }, el('p', { text: t('tpl_active', { kind: kindName(d.active.kind), status: t(`tpl_run_${d.active.status}`) }) }), el('button', { class: 'btn', type: 'button', text: t('tpl_progress'), onclick: () => showRun(d.active.id) })) : null;
    async function showRun(id) {
      const req = panel.begin(); const rr = await api('GET', `/api/guilds/${g}/templates/runs/${id}`, undefined, { signal: req.signal }); if (!req.current()) return; if (!rr.ok) { toast(errText(rr), true); return; }
      const { run, steps, events } = rr.data; const live = ['queued', 'running', 'paused'].includes(run.status);
      const act = async (path, label) => { const res = await api('POST', `/api/guilds/${g}/templates/runs/${id}/${path}`, {}); if (res.ok) { toast(label); route(); } else toast(errText(res), true); };
      previewHolder.replaceChildren(el('div', { class: 'card', id: 'tpl-run' }, el('h3', { text: `${kindName(run.kind)} v${run.version}` }), el('div', { class: 'badges' }, badge(t(`tpl_run_${run.status}`), run.status === 'completed' ? 'ok' : run.status === 'failed' || run.status === 'partial' ? 'bad' : 'warn')),
        run.lastError ? el('p', { class: 'err', text: run.lastError }) : null,
        el('div', { class: 'scroll' }, el('table', {}, el('thead', {}, el('tr', {}, ['tpl_c_type', 'tpl_c_name', 'tpl_c_action', 'status'].map((k) => el('th', { text: t(k) })))),
          el('tbody', {}, steps.map((s) => el('tr', {}, el('td', { text: t(`tpl_type_${s.type}`) }), el('td', { text: run.plan?.items.find((i) => i.key === s.key)?.name ?? s.key }), el('td', { text: t(`tpl_step_${s.action}`) }), el('td', {}, badge(t(`tpl_state_s_${s.state}`), s.state === 'done' ? 'ok' : s.state === 'failed' || s.state === 'conflict' ? 'bad' : ''), s.error ? el('span', { class: 'muted', text: ` ${s.error}` }) : null)))))),
        el('details', { open: live }, el('summary', { text: t('tpl_log') }), el('ul', {}, events.map((e) => el('li', { class: e.level === 'error' ? 'err' : '', text: e.message })))),
        el('div', { class: 'row-actions' }, canEdit && (run.status === 'partial' || run.status === 'failed') ? el('button', { class: 'btn primary', type: 'button', 'data-act': 'resume', text: t('tpl_resume'), onclick: () => act('resume', t('tpl_queued')) }) : null,
          canEdit && run.status === 'planned' ? el('button', { class: 'btn', type: 'button', text: t('cancel'), onclick: () => act('cancel', t('saved')) }) : null, live ? el('button', { class: 'btn', type: 'button', text: t('refresh'), onclick: () => showRun(id) }) : null)));
    }
    runsHolder.append(el('div', { class: 'card' }, el('h3', { text: t('tpl_history') }), d.runs.length ? el('div', { class: 'scroll' }, el('table', {}, el('thead', {}, el('tr', {}, ['tpl_c_kind', 'tpl_c_version', 'status', 'tpl_c_when', ''].map((k) => el('th', { text: k ? t(k) : '' })))),
      el('tbody', {}, d.runs.map((x) => el('tr', {}, el('td', { text: kindName(x.kind) }), el('td', { text: `v${x.version}` }), el('td', {}, badge(t(`tpl_run_${x.status}`), x.status === 'completed' ? 'ok' : x.status === 'failed' || x.status === 'partial' ? 'bad' : '')), el('td', {}, timeNode(x.createdAt)), el('td', {}, el('button', { class: 'btn', type: 'button', text: t('pl_details'), onclick: () => showRun(x.id) }))))))) : el('div', { class: 'empty', text: t('tpl_no_runs') })));
    return [d.available ? null : el('div', { class: 'callout warn', text: t('tpl_unavailable') }), el('p', { class: 'muted hint', text: t('tpl_intro') }), activeBlock, editor, previewHolder, ...kindCards, runsHolder];
  }

  // ---------------------------------------------------------------- players
  async function players(g) {
    const filter = el('select', { 'aria-label': t('status') }, el('option', { value: '', text: t('filter_all') }), ['pending', 'verified', 'admin_linked', 'rejected', 'unlinked'].map((s) => el('option', { value: s, text: t(`st_${s}`) })));
    const search = el('input', { type: 'search', maxlength: 60, placeholder: t('pl_search'), 'aria-label': t('pl_search'), id: 'pl-search' });
    const holder = el('div'); const queueHolder = el('div', { id: 'review-queue' });
    // Roles the bot still has to take off members whose link ended. Shown only when there are any.
    const removalHolder = el('div', { id: 'role-removals' });
    async function loadRemovals() {
      const r = await api('GET', `/api/guilds/${g}/role-removals`); if (!r.ok) { removalHolder.replaceChildren(el('p', { class: 'err', text: errText(r) })); return; }
      const items = r.data.items || []; if (!items.length) { removalHolder.replaceChildren(); return; }
      await loadNames(g, { user: items.map((i) => i.discordUserId), role: items.map((i) => i.roleId) });
      removalHolder.replaceChildren(el('div', { class: 'card' }, el('h3', { text: t('rm_title') }), el('p', { class: 'muted hint', text: t('rm_hint') }),
        el('div', { class: 'scroll' }, el('table', {}, el('thead', {}, el('tr', {}, ['rm_member', 'rm_role', 'rm_tries', 'rm_problem'].map((k) => el('th', { text: t(k) })))),
          el('tbody', {}, items.map((i) => el('tr', {}, el('td', {}, nameNode(g, 'user', i.discordUserId)), el('td', {}, nameNode(g, 'role', i.roleId)), el('td', { text: fmtNum(i.attempts) }),
            el('td', { text: t(`rm_e_${['missing_permissions', 'discord_error'].includes(i.error) ? i.error : 'waiting'}`) }))))))));
    }
    const list = latest(), queue = latest(); let shown = null, timer = null;
    async function load() {
      clearTimeout(timer); const req = list.begin(); const q = search.value.trim(); const key = `${filter.value}|${q}`;
      const r = await api('GET', `/api/guilds/${g}/links?${[filter.value ? `status=${filter.value}` : '', q ? `q=${encodeURIComponent(q)}` : ''].filter(Boolean).join('&')}`, undefined, { signal: req.signal });
      if (!req.current()) return;
      if (!r.ok) return listError(holder, key === shown, r);
      const act = async (path, label) => { const res = await api('POST', `/api/guilds/${g}/links/${path}`, {}); if (res.ok) { toast(label); load(); loadQueue(); } else toast(errText(res), true); };
      await loadNames(g, { user: r.data.links.map((l) => l.discordUserId), player: r.data.links.filter((l) => !l.username).map((l) => l.playerId) });
      if (!req.current()) return;
      shown = key;
      holder.replaceChildren(r.data.links.length ? el('div', { class: 'scroll' }, el('table', {}, el('thead', {}, el('tr', {}, [t('pl_user'), t('pl_player'), t('status'), t('pl_damage'), t('pl_sync'), t('pl_actions')].map((h) => el('th', { text: h })))),
        el('tbody', {}, r.data.links.map((l) => el('tr', {}, el('td', {}, el('span', { class: 'cell-ids' }, nameNode(g, 'user', l.discordUserId), idChip(l.discordUserId, { compact: true }))), el('td', {}, el('span', { class: 'cell-ids' }, nameNode(g, 'player', l.playerId, l.username), idChip(l.playerId, { compact: true }))),
          el('td', {}, badge(labelOf('st', l.status), l.status === 'pending' ? 'warn' : l.status === 'rejected' || l.status === 'unlinked' ? 'bad' : 'ok'), ' ', badge(labelOf('pm', l.method), l.method === 'self_direct' ? 'warn' : ''), l.conflict ? badge(t('conflict'), 'bad') : null, l.suspendedAt ? badge(t('pl_suspended'), 'warn') : null),
          el('td', {}, l.lastDamage === null || l.lastDamage === undefined ? el('span', { class: 'muted', text: '—' }) : numNode(l.lastDamage)), el('td', {}, timeNode(l.lastSyncedAt)),
          el('td', {}, l.status === 'pending' ? [el('button', { class: 'btn primary', type: 'button', text: t('approve'), onclick: () => act(`${l.id}/approve`, t('approve')) }), el('button', { class: 'btn danger', type: 'button', text: t('reject'), onclick: () => act(`${l.id}/reject`, t('reject')) })]
            : ['verified', 'admin_linked'].includes(l.status) ? [el('button', { class: 'btn', type: 'button', text: t('pl_details'), onclick: () => memberDialog(g, l, load) }), el('button', { class: 'btn danger', type: 'button', text: t('unlink'), onclick: async () => { if (await confirmDialog(t('unlink'), `${l.username || l.playerId}`, true)) { const res = await api('POST', `/api/guilds/${g}/links/unlink`, { discordUserId: l.discordUserId }); if (res.ok) load(); else toast(errText(res), true); } } })] : null)))))) : el('div', { class: 'empty', text: t('pl_none') }));
    }
    search.addEventListener('input', () => { list.cancel(); clearTimeout(timer); timer = setTimeout(load, 300); });
    filter.addEventListener('change', load); load();

    /** Admin review queue: pending approvals and locked verification attempts. Hidden while there is nothing to review. */
    async function loadQueue() {
      const req = queue.begin();
      const r = await api('GET', `/api/guilds/${g}/review-queue`, undefined, { signal: req.signal });
      if (!req.current()) return;
      if (!r.ok) { if (queueHolder.childElementCount) listError(queueHolder, true, r); return; }   // a failed reload is not "nothing to review"
      if (!r.data.items.length) { queueHolder.replaceChildren(); return; }
      await loadNames(g, { user: r.data.items.map((i) => i.discordUserId), player: r.data.items.filter((i) => !i.username).map((i) => i.playerId) });
      if (!req.current()) return;
      const done = async (res, label) => { if (res.ok) { toast(label); loadQueue(); load(); } else toast(errText(res), true); };
      queueHolder.replaceChildren(el('div', { class: 'card needs-review' }, el('h3', {}, icon('alert'), ' ', t('rq_title', { n: fmtNum(r.data.items.length) })), el('p', { class: 'muted', text: t('rq_intro') }),
        el('div', { class: 'scroll' }, el('table', {}, el('thead', {}, el('tr', {}, [t('pl_user'), t('pl_player'), t('rq_case'), t('pl_sync'), t('pl_actions')].map((h) => el('th', { text: h })))),
          el('tbody', {}, r.data.items.map((i) => el('tr', {}, el('td', {}, nameNode(g, 'user', i.discordUserId)), el('td', {}, nameNode(g, 'player', i.playerId, i.username)),
            el('td', {}, i.kind === 'pending_link' ? [badge(t('rq_pending'), 'warn'), i.conflict ? badge(t('conflict'), 'bad') : null] : [badge(t('rq_locked'), 'bad'), ' ', el('span', { class: 'muted', text: t('rq_checks', { n: fmtNum(i.checks ?? 0) }) })]),
            el('td', {}, timeNode(i.at)),
            el('td', {}, i.kind === 'pending_link'
              ? [el('button', { class: 'btn primary', type: 'button', text: t('approve'), onclick: async () => done(await api('POST', `/api/guilds/${g}/links/${i.id}/approve`, {}), t('approve')) }), el('button', { class: 'btn danger', type: 'button', text: t('reject'), onclick: async () => done(await api('POST', `/api/guilds/${g}/links/${i.id}/reject`, {}), t('reject')) })]
              : [el('button', { class: 'btn primary', type: 'button', text: t('rq_link'), onclick: async () => { if (await confirmDialog(t('rq_link'), t('rq_link_confirm', { name: i.username || i.playerId }))) done(await api('POST', `/api/guilds/${g}/review-queue/attempts/${i.id}/approve`, {}), t('saved')); } }),
                el('button', { class: 'btn', type: 'button', text: t('rq_dismiss'), onclick: async () => done(await api('POST', `/api/guilds/${g}/review-queue/attempts/${i.id}/dismiss`, {}), t('rq_dismiss')) })])))))))); 
    }
    loadQueue(); loadRemovals();

    const fu = el('input', { class: 'wide', inputmode: 'numeric', maxlength: 25 }), fp = el('input', { class: 'wide', maxlength: 40 }), fr = el('input', { class: 'wide', maxlength: 200 }), fx = el('input', { type: 'checkbox' });
    const fb = el('button', { class: 'btn primary', type: 'button', text: t('force_btn'), onclick: async () => {
      const res = await api('POST', `/api/guilds/${g}/links/force`, { discordUserId: fu.value.trim(), playerName: fp.value.trim(), ...(fr.value.trim() ? { reason: fr.value.trim() } : {}), replace: fx.checked });
      if (res.ok) { toast(t('saved')); load(); loadQueue(); } else toast(errText(res), true);
    } });
    return [removalHolder, queueHolder, el('div', { class: 'row' }, field(t('pl_search'), search), field(t('status'), filter)), holder,
      el('div', { class: 'card' }, el('h3', { text: t('force_t') }), el('div', { class: 'row' }, field(t('force_user'), fu), field(t('force_player'), fp), field(t('force_reason'), fr), el('label', {}, fx, ' ', t('force_replace')), fb))];
  }

  /** What the bot would do for ONE member and why (read-only), with a "Re-sync now" button (the real sync for this member only). */
  async function memberDialog(g, l, reload) {
    const body = el('div', {}, el('p', { class: 'muted', text: t('loading') }));
    let close = () => {};
    const ov = el('div', { class: 'overlay', role: 'dialog', 'aria-modal': 'true', 'aria-label': t('pl_explain_t') }, el('div', { class: 'dialog wide' }, el('h3', {}, t('pl_explain_t'), ' · ', el('bdi', { text: l.username || l.playerId })), body,
      el('div', { class: 'row' }, el('button', { class: 'btn', type: 'button', text: t('close'), onclick: () => close() }))));
    close = openModal(ov, () => {});
    const roleLine = (id) => el('li', {}, nameNode(g, 'role', id));
    const evidenceText = (e) => (e === 'qualifies' ? t('ev_qualifies') : e === 'not_qualifies' ? t('ev_not_qualifies') : t('ev_unknown'));
    const view = latest(); let painted = false;
    async function paint() {
      const req = view.begin();
      const r = await api('GET', `/api/guilds/${g}/players/${l.discordUserId}/explain`, undefined, { signal: req.signal });
      if (!req.current()) return;
      if (!r.ok) { listError(body, painted, r); return; }
      const d = r.data; const pv = d.preview;
      const ids = pv ? [...pv.add, ...pv.remove, ...pv.evaluations.map((e) => e.roleId)] : [];
      await loadNames(g, { role: ids });
      if (!req.current()) return;
      painted = true;
      const resync = el('button', { class: 'btn primary', type: 'button', text: t('pl_resync'), onclick: async () => {
        resync.disabled = true; const res = await api('POST', `/api/guilds/${g}/players/${l.discordUserId}/resync`, {}); resync.disabled = false;
        if (!res.ok) { toast(errText(res), true); return; }
        toast(t('pl_resynced', { added: fmtNum(res.data.added.length), removed: fmtNum(res.data.removed.length) })); await paint(); reload();
      } });
      const nick = pv && pv.nickname ? (pv.nickname.action === 'set' ? t('pl_nick_set', { nick: pv.nickname.nick }) : pv.nickname.action === 'skip' ? `${t('nk_skipped')}: ${reasonText(pv.nickname.why)}` : t('nk_unchanged')) : null;
      const notes = [...(d.skipped || []).map((s) => ['skipped', s]), ...(d.blocked || []).map((s) => ['blocked', s])];
      body.replaceChildren(...[
        d.note ? el('p', { class: 'warn', text: reasonText(d.note) }) : null,
        el('div', { class: 'row' }, el('div', {}, el('h4', { text: t('pl_will_add') }), pv && pv.add.length ? el('ul', {}, pv.add.map(roleLine)) : el('p', { class: 'muted', text: t('pl_nothing') })),
          el('div', {}, el('h4', { text: t('pl_will_remove') }), pv && pv.remove.length ? el('ul', {}, pv.remove.map(roleLine)) : el('p', { class: 'muted', text: t('pl_nothing') }))),
        nick ? el('p', {}, el('strong', { text: `${t('pl_nick')}: ` }), el('bdi', { text: nick })) : null,
        pv && pv.evaluations.length ? el('div', { class: 'scroll' }, el('h4', { text: t('pl_why') }), el('table', {}, el('thead', {}, el('tr', {}, [t('pl_role'), t('pl_verdict'), t('pl_reason')].map((h) => el('th', { text: h })))),
          el('tbody', {}, pv.evaluations.map((e) => el('tr', {}, el('td', {}, nameNode(g, 'role', e.roleId)), el('td', {}, badge(evidenceText(e.evidence), e.evidence === 'qualifies' ? 'ok' : e.evidence === 'unknown' ? 'warn' : '')), el('td', { text: reasonText(e.why) })))))) : null,
        notes.length ? el('ul', {}, notes.map(([k, s]) => el('li', {}, el('span', { class: 'muted', text: `${t(k === 'skipped' ? 'sy_skipped_t' : 'sy_blocked_t')}: ` }), nameNode(g, 'role', s.roleId), ` — ${reasonText(s.why)}`))) : null,
        el('div', { class: 'row' }, resync)].filter(keep));
    }
    await paint();
  }

  // ---------------------------------------------------------------- profile card (visible sections, accent colour, footer, player messages)
  const CARD_FIELDS = ['country', 'level', 'build', 'rank', 'damage', 'damagePeriods', 'offices', 'party', 'unit', 'activity'];
  async function cardPage(g) {
    const r = await api('GET', `/api/guilds/${g}/profile-card`);
    if (!r.ok) return [el('p', { class: 'err', text: errText(r) })];
    const s = r.data.settings;
    const boxes = CARD_FIELDS.map((f) => { const cb = el('input', { type: 'checkbox', id: `cf-${f}`, checked: !s.hidden.includes(f) }); return [f, cb]; });
    const useDefault = el('input', { type: 'checkbox', id: 'cd-accent-default', checked: s.accent === null });
    const color = el('input', { type: 'color', id: 'cd-accent', value: `#${(s.accent ?? 0xe9b949).toString(16).padStart(6, '0')}`, 'aria-label': t('cd_accent') });
    const footer = el('input', { class: 'wide', maxlength: 100, id: 'cd-footer', value: s.footer || '', placeholder: t('cd_footer_ph') });
    const syncColor = () => { color.disabled = useDefault.checked; }; useDefault.addEventListener('change', syncColor); syncColor();
    const save = el('button', { class: 'btn primary', type: 'button', text: t('save'), onclick: async () => {
      const res = await api('PUT', `/api/guilds/${g}/profile-card`, { hidden: boxes.filter(([, cb]) => !cb.checked).map(([f]) => f), accent: useDefault.checked ? null : parseInt(color.value.slice(1), 16), footer: footer.value.trim() || null });
      toast(res.ok ? t('cd_saved') : errText(res), !res.ok);
    } });
    const msgHolder = el('div', { id: 'cd-messages' });
    const mp = el('input', { class: 'wide', maxlength: 40, id: 'cd-msg-player', 'aria-label': t('cd_msg_player') }), mt = el('input', { class: 'wide', maxlength: 200, id: 'cd-msg-text', 'aria-label': t('cd_msg_text') });
    const messages = latest();
    async function loadMessages() {
      const req = messages.begin();
      const m = await api('GET', `/api/guilds/${g}/profile-card`, undefined, { signal: req.signal });
      if (!req.current()) return;
      if (!m.ok) return listError(msgHolder, true, m);
      const list = m.data.messages;
      msgHolder.replaceChildren(list.length ? el('div', { class: 'scroll' }, el('table', {}, el('thead', {}, el('tr', {}, [t('pl_player'), t('cd_msg_text'), t('pl_sync'), ''].map((h) => el('th', { text: h })))),
        el('tbody', {}, list.map((x) => el('tr', {}, el('td', {}, el('bdi', { text: x.username || x.playerId })), el('td', {}, el('bdi', { text: x.message })), el('td', { text: fmtDate(x.updatedAt) }),
          el('td', {}, el('button', { class: 'btn danger', type: 'button', text: t('cd_msg_remove'), onclick: async () => { const d = await api('DELETE', `/api/guilds/${g}/profile-card/messages/${encodeURIComponent(x.playerId)}`); if (d.ok) loadMessages(); else toast(errText(d), true); } }))))))) : el('div', { class: 'empty', text: t('cd_msg_none') }));
    }
    loadMessages();
    const add = el('button', { class: 'btn primary', type: 'button', text: t('cd_msg_add'), onclick: async () => {
      const res = await api('PUT', `/api/guilds/${g}/profile-card/messages`, { playerName: mp.value.trim(), message: mt.value });
      if (res.ok) { mp.value = ''; mt.value = ''; toast(t('saved')); loadMessages(); } else toast(errText(res), true);
    } });
    return [el('div', { class: 'card' }, el('h3', { text: t('cd_title') }), el('p', { class: 'muted', text: t('cd_intro') }),
        el('h4', { text: t('cd_fields_t') }), el('div', { class: 'checks' }, boxes.map(([f, cb]) => el('label', {}, cb, ' ', t(`cf_${f}`)))),
        el('div', { class: 'row' }, field(t('cd_accent'), el('div', { class: 'row' }, color, el('label', {}, useDefault, ' ', t('cd_accent_default')))), field(t('cd_footer'), footer)),
        el('p', { class: 'muted hint', text: t('cd_footer_hint') }), save),
      el('div', { class: 'card' }, el('h3', { text: t('cd_msgs_t') }), el('p', { class: 'muted', text: t('cd_msgs_intro') }), msgHolder,
        el('div', { class: 'row' }, field(t('cd_msg_player'), mp), field(t('cd_msg_text'), mt), add))];
  }

  // ---------------------------------------------------------------- sync (schedule + status + Sync now)
  const reasonText = (code) => {
    const m = /^(roster|citizens|profile|lookup)_(error|rate_limited|not_found|incomplete|missing)$/.exec(code);
    if (m) return `${t(`src_${m[1]}`)}: ${t(`rs_api_${m[2]}`)}`;
    const bi = /^build_insufficient:(.+)$/.exec(code); if (bi) { const kk = `rs_b_${bi[1]}`; const vv = t(kk); return `${t('rs_build_insufficient')}: ${vv === kk ? bi[1] : vv}`; }
    const k = `rs_${String(code).replace(/^discord_error:.*/, 'x')}`; const v = t(k); return v === k ? String(code) : v;
  };
  const nicknameList = (map) => el('div', {}, el('h4', { text: t('nk_t') }), el('ul', {}, Object.entries(map).sort((x, y) => y[1] - x[1]).map(([c, n]) => {
    const [act, ...rest] = c.split(':'); const why = rest.join(':');
    return el('li', { text: `${act === 'set' ? t('nk_set') : act === 'unchanged' ? t('nk_unchanged') : act === 'failed' ? t('nk_failed') : t('nk_skipped')}${why ? `: ${reasonText(why)}` : ''} × ${fmtNum(n)}` });
  })));
  const reasonList = (title, map) => {
    const rows = Object.entries(map || {}).sort((x, y) => y[1] - x[1]);
    if (!rows.length) return el('p', { class: 'reason-empty' }, icon('check'), el('strong', { text: title }), el('span', { class: 'muted', text: t('sy_nothing') }));      // nothing to report: one quiet line, not a heading + "None"
    return el('div', {}, el('h4', { text: title }), el('ul', {}, rows.map(([c, n]) => el('li', { text: `${reasonText(c)} × ${fmtNum(n)}` }))));
  };
  /**
   * Shown ONLY while scheduled sync is off for the server: roles are not being synced, and since when (the last successful whole-server sync, from the
   * sync jobs). The date sits in its own <bdi> so it reads correctly inside right-to-left text.
   */
  function syncOffNotice(lastSuccessAt, link) {
    return el('div', { class: 'callout warn', role: 'note', id: 'sync-off-notice' },
      el('p', {}, el('strong', { text: t('sy_off_notice') })),
      el('p', {}, el('span', { text: `${t(lastSuccessAt ? 'sy_off_since' : 'sy_off_never')} ` }), lastSuccessAt ? el('bdi', { text: fmtDate(lastSuccessAt) }) : null),
      link ? el('p', {}, el('a', { class: 'btn sm', href: link, text: t('sy_off_open') })) : null);
  }
  async function syncPage(g, container) {
    const holder = el('div'); const jobsHolder = el('div');
    const startBtn = el('button', { class: 'btn primary', type: 'button', text: t('sy_start') }); const cancelBtn = el('button', { class: 'btn danger', type: 'button', text: t('sy_cancel') });
    const auto = el('input', { type: 'checkbox', id: 'auto-sync' }); const interval = el('select', { id: 'sync-interval', 'aria-label': t('sy_interval') }, [3, 6, 12, 24].map((h) => el('option', { value: String(h), text: t(`sy_every_${h}`) })));
    let timer = null; let formReady = false;
    const status = latest(); let shown = false, running = false;
    const saveSchedule = el('button', { class: 'btn primary', type: 'button', text: t('save'), onclick: async () => {
      const res = await api('PUT', `/api/guilds/${g}/settings`, { autoSyncEnabled: auto.checked, syncIntervalHours: Number(interval.value) });
      toast(res.ok ? t('sy_schedule_saved') : errText(res), !res.ok); if (res.ok) load();
    } });
    async function load() {
      clearTimeout(timer); const req = status.begin();
      const [st, jobs] = await Promise.all([api('GET', `/api/guilds/${g}/sync/status`, undefined, { signal: req.signal }), api('GET', `/api/guilds/${g}/sync/jobs`, undefined, { signal: req.signal })]);
      if (!req.current()) return;
      // While a run was last seen active, one failed poll must not end the polling: the kept status would read "running" for ever.
      if (!st.ok) { listError(holder, shown, st); if (running && container.isConnected) timer = setTimeout(load, 3000); return; }
      const d = st.data; shown = true; running = d.running; const last = d.lastJob; const ok = d.lastSuccess;
      if (!formReady) { auto.checked = d.enabled; interval.value = String(d.intervalHours); formReady = true; }
      startBtn.disabled = d.running; cancelBtn.disabled = !d.running;
      const c = (last && last.counts) || {}; const det = (last && last.details) || {};
      holder.replaceChildren(...[d.enabled ? null : syncOffNotice(d.lastSuccessAt), el('div', { class: 'card kv', id: 'sync-status' },
        el('span', { text: t('sy_schedule') }), el('span', { text: d.enabled ? t(`sy_every_${d.intervalHours}`) : t('sy_schedule_off') }),
        el('span', { text: t('sy_last_success') }), el('span', { text: ok ? fmtDate(ok.finishedAt || ok.createdAt) : t('sy_never') }),
        el('span', { text: t('sy_next') }), el('span', { text: d.enabled && d.nextSyncAt ? fmtDate(d.nextSyncAt) : t('sy_next_off') }),
        el('span', { text: t('sy_state') }), el('span', {}, badge(d.running ? t('sy_state_running') : t('sy_state_idle'), d.running ? 'warn' : 'ok')),
        el('span', { text: t('sy_last_result') }), el('span', {}, last ? [badge(jobStatus(last.status), last.status === 'succeeded' ? 'ok' : last.status === 'failed' ? 'bad' : 'warn'), ' ', t('sy_roles_summary', { added: fmtNum(c.rolesAdded ?? 0), removed: fmtNum(c.rolesRemoved ?? 0), processed: fmtNum(c.processed ?? 0), total: fmtNum(c.total ?? 0), skipped: fmtNum(c.skipped ?? 0), failed: fmtNum(c.failed ?? 0) })] : t('sy_never')),
        last && last.error ? [el('span', { text: t('sy_errors_t') }), el('span', { class: 'err', text: last.error })] : null),
        last ? el('div', { class: 'card', id: 'sync-details' }, el('p', { class: 'muted', text: t('sy_keep_note') }), reasonList(t('sy_skipped_t'), det.skippedReasons), reasonList(t('sy_blocked_t'), det.blockedReasons), reasonList(t('sy_lookups_t'), det.lookupFailures), det.nicknames ? nicknameList(det.nicknames) : null,
          (det.errors && det.errors.length) ? el('div', {}, el('h4', { text: t('sy_errors_t') }), el('ul', {}, det.errors.map((e) => el('li', {}, nameNode(g, 'user', e.discordUserId), `: ${reasonText(e.note)}`)))) : null) : null].filter(keep));
      if (jobs.ok) jobsHolder.replaceChildren(jobs.data.jobs.length ? el('div', { class: 'scroll' }, el('table', {}, el('thead', {}, el('tr', {}, [t('au_when'), t('status'), '', ''].map((h) => el('th', { text: h })))),
        el('tbody', {}, jobs.data.jobs.map((j) => el('tr', {}, el('td', {}, timeNode(j.createdAt, { absolute: true })), el('td', {}, badge(j.status === 'running' ? t('sy_running') : jobStatus(j.status), j.status === 'succeeded' ? 'ok' : j.status === 'failed' ? 'bad' : 'warn'), ' ', el('span', { class: 'muted', text: jobKind(j.kind) })),
          el('td', { text: j.counts && j.counts.total !== undefined ? t('sy_counts', { processed: j.counts.processed ?? 0, total: j.counts.total, updated: j.counts.updated ?? 0, failed: j.counts.failed ?? 0 }) : '' }), el('td', { class: 'muted', text: j.error || '' })))))) : el('div', { class: 'empty', text: t('sy_none') }));
      if (d.running && container.isConnected) timer = setTimeout(load, 3000);
    }
    startBtn.addEventListener('click', async () => { const res = await api('POST', `/api/guilds/${g}/sync`, {}); toast(res.ok ? t('sy_started') : res.data.error === 'already_running' ? t('sy_already') : errText(res), !res.ok); setTimeout(load, 500); });
    cancelBtn.addEventListener('click', async () => { const res = await api('POST', `/api/guilds/${g}/sync/cancel`, {}); if (!res.ok) toast(errText(res), true); load(); });
    load();
    return [el('div', { class: 'card' }, el('h3', { text: t('sy_schedule_t') }), el('div', { class: 'row' }, el('label', { class: 'check' }, auto, ' ', t('sy_auto')), field(t('sy_interval'), interval), saveSchedule)),
      nicknameCard(g),
      el('div', { class: 'row' }, startBtn, cancelBtn), holder, jobsHolder];
  }

  /** Opt-in nickname sync (off by default): the Discord nickname becomes the exact in-game username. */
  function nicknameCard(g) {
    const cb = el('input', { type: 'checkbox', id: 'nick-sync' }); const note = el('p', { class: 'muted hint', id: 'nick-note' });
    const save = el('button', { class: 'btn primary', type: 'button', text: t('save'), onclick: async () => {
      const res = await api('PUT', `/api/guilds/${g}/settings`, { nicknameSyncEnabled: cb.checked });
      toast(res.ok ? t('nk_saved') : errText(res), !res.ok);
    } });
    (async () => {
      const [s, d] = await Promise.all([api('GET', `/api/guilds/${g}/settings`), api('GET', `/api/guilds/${g}/diagnostics`)]);
      if (s.ok) cb.checked = s.data.settings.nicknameSyncEnabled === true;
      if (d.ok && d.data.nickname && d.data.nickname.botCanManageNicknames === false) note.textContent = t('nk_need_perm');
    })();
    return el('div', { class: 'card', id: 'nickname-card' }, el('h3', { text: t('nk_t') }), el('p', { class: 'muted', text: t('nk_intro') }), el('div', { class: 'row' }, el('label', { class: 'check' }, cb, ' ', t('nk_enable')), save), note);
  }

  // ---------------------------------------------------------------- role change log
  async function roleLogPage(g) {
    const [r, ch] = await Promise.all([api('GET', `/api/guilds/${g}/role-log`), api('GET', `/api/guilds/${g}/channels`)]);
    if (!r.ok) return [el('p', { class: 'err', text: errText(r) })];
    const s = r.data.settings;
    const on = el('input', { type: 'checkbox', id: 'rl-on', ...(s.enabled ? { checked: true } : {}) });
    const sel = el('select', { id: 'rl-channel', 'aria-label': t('vf_channel') }, el('option', { value: '', text: t('vf_channel_none') }),
      ch.ok ? ch.data.channels.map((c) => el('option', { value: c.id, text: `# ${c.name}`, ...(c.id === s.channelId ? { selected: true } : {}) })) : []);
    const save = el('button', { class: 'btn primary', type: 'button', text: t('save'), onclick: async () => {
      const res = await api('PUT', `/api/guilds/${g}/role-log/settings`, { enabled: on.checked, channelId: sel.value || null });
      toast(res.ok ? t('saved') : errText(res), !res.ok);
    } });
    const tbody = el('tbody'); let before = null;
    const more = el('button', { class: 'btn', type: 'button', text: t('au_more') });
    const show = (d) => {
      tbody.append(...d.changes.map((c) => el('tr', {}, el('td', {}, timeNode(c.createdAt)), el('td', {}, el('bdi', { text: c.userName || c.userId })), el('td', {}, el('bdi', { text: c.roleName || c.roleId })),
        el('td', {}, badge(t(c.added ? 'rl_added' : 'rl_removed'), c.added ? 'ok' : 'bad')), el('td', {}, el('bdi', { text: c.actorId ? c.actorName || c.actorId : t('au_system') })))));
      before = d.nextBefore; more.hidden = d.changes.length < 50;
    };
    more.addEventListener('click', async () => { more.disabled = true; const n = await api('GET', `/api/guilds/${g}/role-log?before=${before}`); more.disabled = false; if (n.ok) show(n.data); else toast(errText(n), true); });
    show(r.data);
    return [el('div', { class: 'card' }, el('p', { class: 'muted', text: t('rl_note') }), el('div', { class: 'row' }, el('label', { for: 'rl-on' }, on, ' ', t('rl_send')), ch.ok ? sel : el('span', { class: 'err', text: t('vf_channels_unavailable') }), ch.ok ? save : null)),
      el('div', { class: 'scroll' }, el('table', {}, el('thead', {}, el('tr', {}, [t('au_when'), t('rl_user'), t('rl_role'), t('rl_change'), t('au_actor')].map((h) => el('th', { text: h })))), tbody)), el('div', { class: 'row' }, more)];
  }

  // ---------------------------------------------------------------- request log
  async function requestLogPage(g) {
    const q = el('input', { type: 'search', id: 'rq-q', maxlength: '60' });
    const kind = el('select', { id: 'rq-kind' }, el('option', { value: '', text: t('rq_all') }), ['citizenship', 'embassy', 'review_attempt', 'link_claim'].map((k) => el('option', { value: k, text: t(`rq_t_${k}`) })));
    const actor = el('input', { type: 'text', id: 'rq-actor', inputmode: 'numeric', maxlength: '25' });
    const from = el('input', { type: 'date', id: 'rq-from' }), to = el('input', { type: 'date', id: 'rq-to' });
    const tbody = el('tbody'), note = el('p', { class: 'muted' }), steps = el('div', { id: 'rq-steps' }); let offset = 0, turn = 0;
    const more = el('button', { class: 'btn', type: 'button', text: t('load_more'), hidden: true });
    const statusOf = (i) => (i.kind === 'citizenship' || i.kind === 'embassy' ? t(`ap_st_${i.status}`) : labelOf('rq_st', i.status));
    const open = async (i) => {
      const r = await api('GET', `/api/guilds/${g}/requests/${i.kind}/${i.id}`);
      if (!r.ok) return toast(errText(r), true);
      await loadNames(g, { user: r.data.steps.map((x) => x.actor).filter(Boolean) });
      steps.replaceChildren(el('h3', { text: t('rq_steps') }), el('ul', { class: 'timeline' }, r.data.steps.map((x) => el('li', {}, timeNode(x.at), ' ', labelOf('rq_step', x.action), ' ', x.actor ? nameNode(g, 'user', x.actor) : el('span', { class: 'muted', text: t('au_system') })))));
    };
    const load = async () => {
      const mine = ++turn;
      const query = [['q', q.value.trim()], ['kind', kind.value], ['actor', /^\d{5,25}$/.test(actor.value.trim()) ? actor.value.trim() : ''], ['from', from.value], ['to', to.value], ['offset', offset || '']]
        .filter((p) => p[1]).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');
      const r = await api('GET', `/api/guilds/${g}/requests?${query}`);
      if (mine !== turn) return;
      if (!r.ok) { note.textContent = errText(r); return; }
      const items = r.data.items;
      await loadNames(g, { user: items.flatMap((i) => [i.discordUserId, i.actor]).filter(Boolean) });
      if (mine !== turn) return;
      if (!offset) tbody.replaceChildren();
      tbody.append(...items.map((i) => el('tr', {}, el('td', { text: i.seq === null ? '—' : `#${i.seq}` }), el('td', { text: t(`rq_t_${i.kind}`) }), el('td', {}, nameNode(g, 'user', i.discordUserId)),
        el('td', {}, el('bdi', { text: i.playerName || i.playerId || '—' })), el('td', { text: statusOf(i) }), el('td', {}, i.actor ? nameNode(g, 'user', i.actor) : '—'), el('td', {}, timeNode(i.createdAt)),
        el('td', {}, el('button', { class: 'btn', type: 'button', text: t('rq_steps'), onclick: () => open(i) })))));
      offset += items.length; more.hidden = items.length < 25; note.textContent = tbody.children.length ? '' : t('rq_none');
    };
    for (const input of [q, kind, actor, from, to]) input.addEventListener('change', () => { offset = 0; steps.replaceChildren(); load(); });
    more.addEventListener('click', load);
    await load();
    return [el('div', { class: 'card' }, el('div', { class: 'form-row' }, field(t('rq_q'), q), field(t('rq_type'), kind), field(t('rq_actor'), actor), field(t('rq_from'), from), field(t('rq_to'), to)), note,
      el('div', { class: 'scroll' }, el('table', {}, el('thead', {}, el('tr', {}, ['rq_no', 'rq_type', 'rq_applicant', 'rq_player', 'status', 'au_actor', 'au_when', 'rq_steps'].map((k) => el('th', { text: t(k) })))), tbody)),
      el('div', { class: 'row-actions' }, more), steps)];
  }

  // ---------------------------------------------------------------- audit
  async function audit(g) {
    const tbody = el('tbody'); const more = el('button', { class: 'btn', type: 'button', text: t('au_more'), hidden: true }); let cursor = null;
    const pages = latest();                                  // two quick "load more" clicks ask for the same page: it is appended once
    async function load() {
      const req = pages.begin();
      const r = await api('GET', `/api/guilds/${g}/audit?limit=50${cursor ? `&before=${cursor}` : ''}`, undefined, { signal: req.signal });
      if (!req.current()) return;
      if (!r.ok) { toast(errText(r), true); return; }
      const want = { user: r.data.events.map((e) => e.actor).filter(Boolean) };
      for (const e of r.data.events) { const k = AUDIT_NAME_KIND[e.targetKind]; if (k && e.target) (want[k] = want[k] || []).push(e.target); }
      await loadNames(g, want);
      if (!req.current()) return;
      tbody.append(...r.data.events.map((e) => el('tr', {}, el('td', {}, timeNode(e.createdAt)), el('td', {}, e.actor ? nameNode(g, 'user', e.actor) : el('span', { text: t('au_system') })),
        el('td', { title: e.action, text: actionLabel(e.action) }), el('td', {}, AUDIT_NAME_KIND[e.targetKind] && e.target ? nameNode(g, AUDIT_NAME_KIND[e.targetKind], e.target) : e.target ? idChip(e.target) : el('span', { class: 'muted', text: '—' })))));
      cursor = r.data.nextBefore; more.hidden = r.data.events.length < 50;
    }
    more.addEventListener('click', load); await load();
    return [el('div', { class: 'scroll' }, el('table', {}, el('thead', {}, el('tr', {}, [t('au_when'), t('au_actor'), t('au_action'), t('au_target')].map((h) => el('th', { text: h })))), tbody)), el('div', { class: 'row' }, more)];
  }


  // ---------------------------------------------------------------- verification tickets
  // ---------------------------------------------------------------- verification history: search, filters, pagination, detail (M3)
  // Why a verification log message was not sent. The server sends a code (with `max_attempts:` in front once it gave up); the page shows words.
  const LOG_REASONS = ['guild_missing', 'log_disabled', 'no_channel', 'sink_unavailable', 'missing_permissions', 'channel_unavailable', 'rate_limited', 'transient', 'unknown'];
  const logReason = (code) => {
    const gaveUp = code.startsWith('max_attempts:'); const c = gaveUp ? code.slice('max_attempts:'.length) : code;
    const text = t(`vlog_r_${LOG_REASONS.includes(c) ? c : 'unknown'}`); return gaveUp ? t('vlog_r_gave_up', { e: text }) : text;
  };

  function historyCard(g) {
    const f = { q: '', kind: '', from: '', to: '', member: null }; let cursor = null; let shown = 0; let shownKey = null;
    const search = latest(), opened = latest();             // the result list and the detail card are separate questions
    const q = el('input', { type: 'search', id: 'vh-q', maxlength: 100, autocomplete: 'off', placeholder: t('vh_q_ph'), 'aria-label': t('vh_q'), dir: 'auto' });
    const kind = el('select', { id: 'vh-kind', 'aria-label': t('vh_kind') }, el('option', { value: '', text: t('vh_kind_all') }), ['verified', 'activated', 'locked'].map((k) => el('option', { value: k, text: t(`vh_k_${k}`) })));
    const from = el('input', { type: 'date', id: 'vh-from', 'aria-label': t('vh_from') }); const to = el('input', { type: 'date', id: 'vh-to', 'aria-label': t('vh_to') });
    const chip = el('div', { class: 'row', id: 'vh-member', hidden: true });
    const clear = el('button', { class: 'btn', type: 'button', id: 'vh-clear', text: t('vh_clear') });
    const status = el('p', { class: 'muted', id: 'vh-status', role: 'status' }); const tbody = el('tbody', { id: 'vh-rows' });
    const more = el('button', { class: 'btn', type: 'button', id: 'vh-more', text: t('au_more'), hidden: true });
    const detail = el('div', { id: 'vh-detail' });
    const table = el('div', { class: 'scroll' }, el('table', {}, el('thead', {}, el('tr', {}, [t('au_when'), t('vh_col_event'), t('vh_col_member'), t('vh_col_player'), t('vh_col_result'), t('vh_col_delivery'), ''].map((h) => el('th', { text: h })))), tbody));

    const userNode = (item, names) => {                      // the names recorded WITH the event win; older events fall back to the live lookup the server did
      const name = item.discordDisplayName || item.discordUsername;
      if (name) return nameNodeOf('user', item.discordUserId, { state: 'ok', name, ...(item.discordUsername && item.discordUsername !== name ? { sub: item.discordUsername } : {}) });
      return nameNodeOf('user', item.discordUserId, names && names.users && names.users[item.discordUserId]);
    };
    const playerNode = (item) => nameNodeOf('player', item.playerId, item.playerUsername ? { state: 'ok', name: item.playerUsername } : { state: 'missing' });
    const delivery = (d) => badge(labelOf('vh_d', d.status), d.status === 'sent' ? 'ok' : d.status === 'failed' ? 'bad' : d.status === 'pending' ? 'warn' : '');
    const result = (it) => { const p = it.payload; if (it.kind === 'locked') return el('span', { text: p.checks !== undefined ? `${t('vh_checks')}: ${fmtNum(p.checks)}` : '' }); return el('span', {}, p.syncOutcome ? badge(t(`vh_sy_${p.syncOutcome}`), p.syncOutcome === 'failed' ? 'bad' : p.syncOutcome === 'partial' ? 'warn' : 'ok') : null, ' ', el('span', { class: 'muted', text: t('vh_roles_n', { a: fmtNum(p.rolesAdded.length), r: fmtNum(p.rolesRemoved.length) }) })); };

    function setMember(id, label) {
      f.member = id; chip.hidden = !id; chip.replaceChildren(...(id ? [badge(t('vh_member_filter', { name: label || id })), el('button', { class: 'btn', type: 'button', id: 'vh-member-x', 'aria-label': t('vh_clear'), text: '✕', onclick: () => { setMember(null); run(); } })] : []));
    }
    const closeDetail = () => { opened.cancel(); detail.replaceChildren(); };          // a late answer must not reopen what was closed
    async function openDetail(item) {
      const req = opened.begin();
      detail.replaceChildren(el('p', { class: 'muted', text: t('vh_loading_detail') }));
      detail.scrollIntoView?.({ block: 'nearest' });
      const r = await api('GET', `/api/guilds/${g}/verification/history/${encodeURIComponent(item.id)}`, undefined, { signal: req.signal });
      if (!req.current()) return;
      if (!r.ok) { detail.replaceChildren(el('p', { class: 'err', text: r.status === 404 ? t('vh_gone') : errText(r) })); return; }
      const it = r.data.item; const names = r.data.names || {}; const p = it.payload;
      const eventRole = (id) => nameNodeOf('role', id, p.roleNames && p.roleNames[id] ? { state: 'ok', name: p.roleNames[id] } : names.roles && names.roles[id]);   // the name at the time wins
      const roleList = (ids) => (ids.length ? el('span', { class: 'chips' }, ids.map((id) => el('span', {}, eventRole(id), ' ', idChip(id, { compact: true })))) : el('span', { class: 'muted', text: t('vh_none') }));
      const kv = [[t('vh_when'), el('span', { text: fmtDate(it.createdAt) })], [t('vh_col_event'), el('span', { text: labelOf('vh_k', it.kind) })], [t('vh_col_member'), userNode(it, names)], [t('vh_col_player'), playerNode(it)]];
      if (!it.discordUsername && !it.discordDisplayName) kv.push(['', el('span', { class: 'muted', text: t('vh_no_discord_name') })]);
      if (it.kind === 'verified') kv.push([t('vh_link'), el('span', { text: t(p.displacedLegacy ? 'vh_link_new_displaced' : 'vh_link_new') })]);
      if (it.kind === 'activated') kv.push([t('vh_link'), el('span', { text: t(p.originThisServer === true ? 'vh_link_here' : p.originThisServer === false ? 'vh_link_other' : 'vh_link_unknown') })]);
      if (p.nationality) kv.push([t('vh_nat'), el('span', {}, t(`vh_nat_${p.nationality.kind}`), ' ', p.nationality.countryId ? nameNodeOf('country', p.nationality.countryId, names.countries && names.countries[p.nationality.countryId]) : null)]);
      if (it.kind !== 'locked') {
        kv.push([t('vh_roles_added'), roleList(p.rolesAdded)], [t('vh_roles_removed'), roleList(p.rolesRemoved)]);
        if (p.rolesBlocked) kv.push([t('vh_roles_blocked'), el('span', { text: fmtNum(p.rolesBlocked) })]);
        if (p.syncOutcome) kv.push([t('vh_sync'), el('span', { text: t(`vh_sy_${p.syncOutcome}`) })]);
        if (p.unverified && p.unverified.status !== 'disabled') kv.push([t('vh_unv'), el('span', {}, p.unverified.roleId ? eventRole(p.unverified.roleId) : null, ' ', badge(t(`vh_unv_${p.unverified.status}`), p.unverified.status === 'failed' ? 'bad' : p.unverified.status === 'removed' ? 'ok' : ''))]);
      } else if (p.checks !== undefined) kv.push([t('vh_checks'), el('span', { text: fmtNum(p.checks) })]);
      kv.push([t('vh_col_delivery'), el('span', {}, delivery(it.delivery), it.delivery.error ? el('span', { class: 'muted', text: ` ${logReason(it.delivery.error)}` }) : null, el('span', { class: 'muted', text: ` · ${t('vh_d_attempts')}: ${fmtNum(it.delivery.attempts)}` }))]);
      detail.replaceChildren(el('div', { class: 'card kv', id: 'vh-detail-card' }, kv.map(([k, v]) => [el('span', { text: k }), v])), el('div', { class: 'row' }, el('button', { class: 'btn', type: 'button', id: 'vh-detail-close', text: t('vh_close'), onclick: closeDetail })));
      detail.scrollIntoView?.({ block: 'nearest' });
    }
    async function run(append = false) {
      const req = search.begin();
      if (!append) more.hidden = true;                                        // the old cursor belongs to the search being replaced
      if (f.from && f.to && f.from > f.to) { status.className = 'err'; status.textContent = t('vh_bad_range'); return; }
      const p = new URLSearchParams({ limit: '25' });
      if (f.q.trim()) p.set('q', f.q.trim()); if (f.kind) p.set('kind', f.kind); if (f.from) p.set('from', f.from); if (f.to) p.set('to', f.to); if (f.member) p.set('member', f.member);
      const key = p.toString(); if (append && cursor) p.set('cursor', cursor);
      const r = await api('GET', `/api/guilds/${g}/verification/history?${p}`, undefined, { signal: req.signal });
      if (!req.current()) return;
      // A failure keeps the rows (and their "load more") only if they answer this same search.
      const fail = (msg) => { status.className = 'err'; status.textContent = msg; if (!append && key !== shownKey) { tbody.replaceChildren(); shown = 0; cursor = null; shownKey = null; } more.hidden = !cursor; };
      if (!r.ok) return fail(r.data && r.data.error === 'validation' ? t('vh_bad_filter') : errText(r));
      if (!Array.isArray(r.data.items)) return fail(t('error_generic'));       // a malformed 200 must not end in an unhandled rejection
      const names = r.data.names || {}; for (const [id, v] of Object.entries(names.users || {})) nameCache.set(nameKey(g, 'user', id), v);
      const rows = r.data.items.map((it) => el('tr', {}, el('td', {}, timeNode(it.createdAt)), el('td', {}, badge(labelOf('vh_k', it.kind), it.kind === 'locked' ? 'bad' : it.kind === 'verified' ? 'ok' : '')),
        el('td', {}, userNode(it, names)), el('td', {}, playerNode(it)), el('td', {}, result(it)), el('td', {}, delivery(it.delivery)),
        el('td', {}, el('div', { class: 'row' }, el('button', { class: 'btn', type: 'button', text: t('vh_details'), onclick: () => openDetail(it) }),
          it.discordUserId ? el('button', { class: 'btn', type: 'button', text: t('vh_member_history'), onclick: () => { const nm = it.discordDisplayName || it.discordUsername || (names.users && names.users[it.discordUserId] && names.users[it.discordUserId].name); setMember(it.discordUserId, nm); run(); } }) : null))));
      if (append) tbody.append(...rows); else tbody.replaceChildren(...rows);
      shownKey = key; shown = (append ? shown : 0) + rows.length; cursor = r.data.nextCursor; more.hidden = !cursor;
      const filtered = !!(f.q.trim() || f.kind || f.from || f.to || f.member);
      status.className = 'muted'; status.textContent = shown ? t('vh_shown', { n: fmtNum(shown) }) : t(filtered ? 'vh_empty_filtered' : 'vh_empty');
      table.hidden = !shown;
    }
    let timer = null;
    q.addEventListener('input', () => { f.q = q.value; search.cancel(); more.hidden = true; clearTimeout(timer); timer = setTimeout(() => run(), 300); });
    q.addEventListener('keydown', (e) => { if (e.key === 'Enter') { clearTimeout(timer); f.q = q.value; run(); } });
    kind.addEventListener('change', () => { f.kind = kind.value; run(); });
    from.addEventListener('change', () => { f.from = from.value; run(); }); to.addEventListener('change', () => { f.to = to.value; run(); });
    clear.addEventListener('click', () => { q.value = ''; kind.value = ''; from.value = ''; to.value = ''; Object.assign(f, { q: '', kind: '', from: '', to: '' }); setMember(null); closeDetail(); run(); });
    more.addEventListener('click', () => run(true));
    run();
    return el('div', { class: 'card', id: 'vh-card' }, el('h3', { text: t('vh_title') }), el('p', { class: 'muted', text: t('vh_hint') }),
      el('div', { class: 'row vh-filters' }, field(t('vh_q'), q), field(t('vh_kind'), kind), field(t('vh_from'), from), field(t('vh_to'), to), el('div', { class: 'field' }, el('label', { text: '\u00a0' }), clear)),
      chip, status, table, el('div', { class: 'row' }, more), detail, timelineBlock(g));
  }

  function timelineBlock(g) {
    const tbody = el('tbody'), note = el('p', { class: 'muted' }); let last = null;
    const more = el('button', { class: 'btn', type: 'button', text: t('au_more'), hidden: true });
    const load = async () => {
      if (more.disabled) return;                                             // a second press would append the same page again
      more.disabled = true;
      const r = await api('GET', `/api/guilds/${g}/verification/timeline${last ? `?before=${last}` : ''}`);
      if (!r.ok || !Array.isArray(r.data.items)) { note.textContent = r.ok ? t('error_generic') : errText(r); more.disabled = false; return; }
      const items = r.data.items;
      await loadNames(g, { user: items.flatMap((i) => [i.discordUserId, i.application && i.application.decidedBy]).filter(Boolean) });
      tbody.append(...items.map((i) => { const ap = i.application; return el('tr', {}, el('td', {}, timeNode(i.createdAt)), el('td', {}, nameNode(g, 'user', i.discordUserId)),
        el('td', {}, nameNode(g, 'player', i.playerId, i.playerUsername)), el('td', {}, badge(t(`vt_at_${i.outcome}`), i.outcome === 'verified' ? 'ok' : i.outcome === 'locked' ? 'bad' : '')),
        el('td', {}, ap ? t(`ap_st_${ap.status}`) : '—'), el('td', {}, ap && ap.decidedBy ? nameNode(g, 'user', ap.decidedBy) : '—'), el('td', {}, el('bdi', { text: (ap && ap.reason) || '' }))); }));
      if (items.length) last = items[items.length - 1].attemptId;
      more.hidden = items.length < 25; more.disabled = false; note.textContent = tbody.children.length ? '' : t('vt_none');
    };
    more.addEventListener('click', load);
    load();
    return el('div', { id: 'vt-timeline' }, el('h3', { text: t('vt_title') }), note,
      el('div', { class: 'scroll' }, el('table', {}, el('thead', {}, el('tr', {}, [t('au_when'), t('vh_col_member'), t('vh_col_player'), t('vt_outcome'), t('vt_application'), t('vt_decider'), t('vt_reason')].map((h) => el('th', { text: h })))), tbody)),
      el('div', { class: 'row' }, more));
  }

  async function verifyPage(g) {
    const [st, ch, pn, rl, lg] = await Promise.all([api('GET', `/api/guilds/${g}/verification`), api('GET', `/api/guilds/${g}/channels`), api('GET', `/api/guilds/${g}/verification/panel`), api('GET', `/api/guilds/${g}/roles`), api('GET', `/api/guilds/${g}/verification/log`)]);
    if (!st.ok) return [failPanel(errText(st), route)];
    const d = st.data; const n = (k) => fmtNum(d.last30d[k] ?? 0);
    const kpi = (ic, label, value) => el('div', { class: 'card stat' }, el('h3', {}, icon(ic), ' ', label), el('p', { text: value }));
    const sel = el('select', { id: 'vf-channel' }, el('option', { value: '', text: t('vf_channel_none') }),
      ch.ok ? ch.data.channels.map((c) => el('option', { value: c.id, text: `# ${c.name}`, ...(c.id === d.channelId ? { selected: true } : {}) })) : []);
    if (d.channelId && ch.ok && !ch.data.channels.some((c) => c.id === d.channelId)) sel.append(el('option', { value: d.channelId, text: channelOptionText(d.channelId), selected: true }));
    const save = el('button', { class: 'btn primary', type: 'button', id: 'vf-save', text: t('save'), onclick: async () => {
      save.disabled = true;
      const r = await api('PUT', `/api/guilds/${g}/settings`, { verificationChannelId: sel.value || null });
      save.disabled = false; toast(r.ok ? t('vf_saved') : r.data?.error === 'invalid_channel' ? t('vf_invalid_channel') : errText(r), !r.ok);
    } });
    const legacy = d.linkedMembers.byMethod.legacy_unverified ?? 0;
    await loadNames(g, { user: d.recent.map((a) => a.discordUserId) });
    const rows = d.recent.map((a) => el('tr', {}, el('td', {}, timeNode(a.createdAt)), el('td', {}, nameNode(g, 'user', a.discordUserId)), el('td', {}, nameNode(g, 'player', a.playerId, a.playerUsername)),
      el('td', {}, badge(labelOf('vf_s', a.status), a.status === 'verified' ? 'ok' : a.status === 'pending' ? '' : 'bad')), el('td', { text: fmtNum(a.checkCount) }), el('td', { text: a.lastResult ? labelOf('vf_r', a.lastResult) : '' })));
    return [
      el('div', { class: 'stats' }, kpi('check', t('vf_verified'), n('verified')), kpi('clock', t('vf_pending'), n('pending')), kpi('close', t('vf_closed'), fmtNum((d.last30d.expired ?? 0) + (d.last30d.cancelled ?? 0) + (d.last30d.locked ?? 0))), kpi('link', t('vf_linked'), fmtNum(d.linkedMembers.total))),
      el('div', { class: 'card' }, el('h3', { text: t('vf_channel') }), el('p', { class: 'muted', text: t('vf_channel_hint') }),
        ch.ok ? field(t('vf_channel'), sel) : el('p', { class: 'err', text: ch.data && ch.data.reason && errText(ch) !== t('error_generic') ? `${t('vf_channels_unavailable')} ${errText(ch)}` : t('vf_channels_unavailable') }), el('div', { class: 'row' }, ch.ok ? save : [])),
      unverifiedCard(g, d.unverifiedRole, rl),
      verificationLogCard(g, lg, ch),
      panelEditorSafe(g, pn, ch.ok ? ch.data.channels : [], sel, d.channelId),
      historyCard(g, rl),
      legacy ? el('div', { class: 'callout warn', role: 'note' }, el('p', { text: t('vf_legacy_note', { n: fmtNum(legacy) }) })) : null,
      el('h3', { text: t('vf_recent') }),
      rows.length ? el('div', { class: 'scroll' }, el('table', {}, el('thead', {}, el('tr', {}, [t('au_when'), t('vf_col_member'), t('vf_col_player'), t('vf_col_status'), t('vf_col_checks'), t('vf_col_result')].map((h) => el('th', { text: h })))), el('tbody', {}, rows))) : el('p', { class: 'muted', text: t('vf_none') }),
    ];
  }


  /** Optional Unverified-role removal after a successful verification: toggle + searchable role picker. Off by default. */
  function unverifiedCard(g, cur, rl) {
    const cfg = cur || { enabled: false, roleId: null }; const roles = rl && rl.ok ? (rl.data.roles || []) : null;
    if (!roles) return el('div', { class: 'card', id: 'uv-card' }, el('h3', { text: t('uv_title') }), el('p', { class: 'err', text: errText(rl) }));
    const on = el('input', { type: 'checkbox', id: 'uv-enabled', ...(cfg.enabled ? { checked: true } : {}) });
    const pick = roleSelect(roles, cfg.roleId || '', true, new Set(), t('uv_role'));
    const warn = el('p', { class: 'muted', id: 'uv-warn' });
    const missing = cfg.roleId && !roles.some((r) => r.id === cfg.roleId);
    const sync = () => { warn.textContent = on.checked && !pick.value ? t('uv_need_role') : missing && pick.value === cfg.roleId ? t('uv_role_missing') : ''; };
    on.addEventListener('change', sync); pick.addEventListener('change', sync); sync();
    const save = el('button', { class: 'btn primary', type: 'button', id: 'uv-save', text: t('save') });
    save.addEventListener('click', async () => {
      if (on.checked && !pick.value) { toast(t('uv_need_role'), true); return; }
      save.disabled = true; const r = await api('PUT', `/api/guilds/${g}/verification/unverified-role`, { enabled: on.checked, roleId: pick.value || null }); save.disabled = false;
      if (r.ok) toast(t('uv_saved')); else toast(r.data && r.data.error === 'role_conflict' ? t('uv_conflict') : errText(r), true);
    });
    return el('div', { class: 'card', id: 'uv-card' }, el('h3', { text: t('uv_title') }), el('p', { class: 'muted', text: t('uv_hint') }),
      el('label', { class: 'check' }, on, ' ', t('uv_enable')), field(t('uv_role'), pick), warn, el('div', { class: 'row' }, save));
  }


  /** Verification log channel (M2b): toggle + channel picker + delivery status + test message. Off by default; per server. */
  function verificationLogCard(g, lg, ch) {
    if (!lg || !lg.ok || !lg.data || !lg.data.log) return el('div', { class: 'card', id: 'vlog-card' }, el('h3', { text: t('vlog_title') }), el('p', { class: 'err', text: lg && lg.data ? errText(lg) : t('error_generic') }));
    let cur = lg.data.log; const chans = ch && ch.ok ? ch.data.channels : null;
    const on = el('input', { type: 'checkbox', id: 'vlog-enabled', ...(cur.enabled ? { checked: true } : {}) });
    const sel = el('select', { id: 'vlog-channel' }, el('option', { value: '', text: t('vf_channel_none') }), (chans || []).map((c) => el('option', { value: c.id, text: `# ${c.name}`, ...(c.id === cur.channelId ? { selected: true } : {}) })));
    if (cur.channelId && chans && !chans.some((c) => c.id === cur.channelId)) sel.append(el('option', { value: cur.channelId, text: channelOptionText(cur.channelId), selected: true }));
    const status = el('p', { class: 'muted', id: 'vlog-status' });
    const showStatus = () => { const o = cur.outbox || {}; status.textContent = t('vlog_stat', { sent: fmtNum(o.sent || 0), pending: fmtNum(o.pending || 0), failed: fmtNum(o.failed || 0) }) + (o.lastError ? ` · ${t('vlog_last_error', { e: logReason(o.lastError) })}` : ''); };
    showStatus();
    const perms = (r) => (r.data && r.data.error === 'bot_missing_permissions' ? t('e_bot_missing_permissions', { perms: (r.data.missing || []).join(', ') || '—' }) : errText(r));
    const save = el('button', { class: 'btn primary', type: 'button', id: 'vlog-save', text: t('save') });
    const test = el('button', { class: 'btn', type: 'button', id: 'vlog-test', text: t('vlog_test') });
    save.addEventListener('click', async () => {
      if (on.checked && !sel.value) { toast(t('vlog_need_channel'), true); return; }
      save.disabled = true; const r = await api('PUT', `/api/guilds/${g}/verification/log`, { enabled: on.checked, channelId: sel.value || null }); save.disabled = false;
      if (r.ok) { cur = r.data.log; showStatus(); toast(r.data.requeued ? t('vlog_requeued', { n: fmtNum(r.data.requeued) }) : t('vlog_saved')); } else toast(errText(r), true);
    });
    test.addEventListener('click', async () => {
      if (!cur.channelId || sel.value !== cur.channelId) { toast(t('vlog_need_channel'), true); return; }     // the test goes to the SAVED channel
      test.disabled = true; const r = await api('POST', `/api/guilds/${g}/verification/log/test`, {}); test.disabled = false;
      if (r.ok) { cur = r.data.log; showStatus(); toast(t('vlog_test_ok')); } else toast(perms(r), true);
    });
    return el('div', { class: 'card', id: 'vlog-card' }, el('h3', { text: t('vlog_title') }), el('p', { class: 'muted', text: t('vlog_hint') }),
      chans ? [el('label', { class: 'check' }, on, ' ', t('vlog_enable')), field(t('vlog_channel'), sel), status, el('div', { class: 'row' }, save, cur.canTest ? test : [])] : el('p', { class: 'err', text: errText(ch || { data: {} }) }));
  }

  // The editor is an add-on to the statistics/channel page: a failed or malformed panel response must never take the rest of the page down.
  function panelEditorSafe(g, pn, channels, channelSel, savedChannelId) {
    const note = (msg) => el('div', { class: 'callout warn', role: 'alert', id: 'pn-unavailable' }, el('p', { text: msg }));
    if (!pn.ok) return note(errText(pn));
    const d = pn.data;
    if (!d || !d.settings || !d.defaults || !d.limits || !Array.isArray(d.styles)) return note(t('error_generic'));
    try { return panelEditor(g, d, channels, channelSel, savedChannelId); } catch (e) { console.error('panel editor failed', e); return note(t('error_generic')); }
  }
  // ---------------------------------------------------------------- verification panel editor (customise + publish)
  const HEX = (n) => `#${Number(n).toString(16).padStart(6, '0')}`;
  const PANEL_FIELDS = ['title', 'description', 'footer', 'color', 'thumbnailUrl', 'buttonLabel', 'buttonEmoji', 'buttonStyle', 'language'];
  function panelEditor(g, initial, channels, channelSel, savedChannelId) {
    let data = initial; let colorCustom = data.settings.color !== null; let busy = false; let channelNow = savedChannelId;
    const lim = data.limits;
    const chName = (id) => { const c = channels.find((x) => x.id === id); return c ? `# ${c.name}` : id; };
    // A sentence that names a channel, with the name isolated: otherwise an Arabic sentence moves "#" behind it.
    const chLine = (node, key, id) => { const [before, after = ''] = t(key, { ch: '\u0000' }).split('\u0000'); node.replaceChildren(el('span', {}, before, el('bdi', { text: chName(id) }), after)); return node; };
    const mk = (tag, id, v, extra = {}) => el(tag, { id, value: v ?? '', ...extra });
    const inTitle = mk('input', 'pn-title', data.settings.title, { type: 'text', maxlength: lim.title });
    const inDesc = mk('textarea', 'pn-desc', data.settings.description, { rows: 6, maxlength: lim.description });
    const inFooter = mk('input', 'pn-footer', data.settings.footer, { type: 'text', maxlength: lim.footer });
    const inThumb = mk('input', 'pn-thumb', data.settings.thumbnailUrl, { type: 'text', maxlength: lim.url, dir: 'ltr', inputmode: 'url' });
    const inLabel = mk('input', 'pn-label', data.settings.buttonLabel, { type: 'text', maxlength: lim.buttonLabel });
    const inEmoji = mk('input', 'pn-emoji', data.settings.buttonEmoji, { type: 'text', maxlength: 64, dir: 'ltr' });
    const inColor = el('input', { type: 'color', id: 'pn-color', value: HEX(data.settings.color ?? data.defaults.color) });
    const selStyle = el('select', { id: 'pn-style' }, data.styles.map((x) => el('option', { value: x, text: t(`pn_style_${x}`) }))); selStyle.value = data.settings.buttonStyle ?? data.defaults.style;
    const selLang = el('select', { id: 'pn-lang' }, el('option', { value: '', text: t('pn_lang_server') }), el('option', { value: 'ar', text: t('pn_lang_ar') }), el('option', { value: 'en', text: t('pn_lang_en') })); selLang.value = data.settings.language ?? '';
    const defs = () => data.defaults[selLang.value || data.serverLanguage];
    // The panel has its own language: what is typed reads in its own direction, and an empty box (showing the default) in the panel's.
    const sync = () => {
      const d = defs(); inTitle.placeholder = d.title; inDesc.placeholder = d.description; inLabel.placeholder = d.buttonLabel;
      const empty = (selLang.value || data.serverLanguage) === 'ar' ? 'rtl' : 'ltr';
      for (const n of [inTitle, inDesc, inFooter, inLabel]) n.dir = n.value ? 'auto' : empty;
    };

    const errBox = {}; const wrap = {};
    const pf = (key, label, input, hint) => { errBox[key] = el('p', { class: 'err', role: 'alert', hidden: true }); wrap[key] = el('div', { class: 'pf', 'data-field': key }, el('label', { for: input.id, text: label }), input, hint ? el('p', { class: 'muted hint', text: hint }) : null, errBox[key]); return wrap[key]; };
    const clearErrors = () => PANEL_FIELDS.forEach((k) => { if (errBox[k]) { errBox[k].hidden = true; errBox[k].textContent = ''; wrap[k].classList.remove('invalid'); } });
    const showIssues = (issues) => { for (const i of issues ?? []) { const b = errBox[i.field]; if (!b) continue; b.hidden = false; b.textContent = t(`pn_err_${i.code}`, { n: i.max ?? '' }); wrap[i.field].classList.add('invalid'); } };

    const val = () => ({ title: inTitle.value, description: inDesc.value, footer: inFooter.value, thumbnailUrl: inThumb.value, buttonLabel: inLabel.value, buttonEmoji: inEmoji.value.trim(),
      buttonStyle: selStyle.value, color: colorCustom ? inColor.value : null, language: selLang.value || null });
    let savedSnap = JSON.stringify(val()); const dirty = () => JSON.stringify(val()) !== savedSnap;

    // ---- live preview (never loads external images: the dashboard CSP only allows its own and Discord's)
    const prevBox = el('div', { id: 'pn-preview' }); const statusBox = el('div', { class: 'panel-status', id: 'pn-status' });
    const publishBtn = el('button', { class: 'btn primary', type: 'button', id: 'pn-publish' }); const repostBtn = el('button', { class: 'btn', type: 'button', id: 'pn-repost', text: t('pn_repost') });
    const saveBtn = el('button', { class: 'btn', type: 'button', id: 'pn-save', text: t('pn_save') }); const resetBtn = el('button', { class: 'btn', type: 'button', id: 'pn-reset', text: t('pn_reset') });
    const emojiNode = (e) => { const m = /^<a?:([A-Za-z0-9_]{2,32}):\d+>$/.exec(e); return m ? `:${m[1]}:` : e; };
    function paint() {
      const d = defs(); const v = val(); const color = colorCustom ? v.color : HEX(data.defaults.color);
      const thumb = /^https:\/\//.test(v.thumbnailUrl.trim()) ? el('div', { class: 'ep-thumb', 'aria-hidden': 'true', text: t('pn_thumb_ph') }) : null;
      prevBox.replaceChildren(
        el('div', { class: 'embed-preview', style: `--ep-color:${color}` }, el('div', { class: 'ep-main' }, el('div', { class: 'ep-title', dir: 'auto', text: v.title.trim() || d.title }), el('div', { class: 'ep-desc', dir: 'auto', text: v.description.trim() || d.description }), v.footer.trim() ? el('div', { class: 'ep-foot', dir: 'auto', text: v.footer.trim() }) : null), thumb),
        el('span', { class: `dc-btn ${v.buttonStyle}` }, v.buttonEmoji ? el('span', { text: emojiNode(v.buttonEmoji) }) : null, el('span', { dir: 'auto', text: v.buttonLabel.trim() || d.buttonLabel })));
      const pub = data.published; const dest = channelSel.value || null;
      publishBtn.textContent = pub ? t('pn_update') : t('pn_publish'); repostBtn.hidden = !pub; publishBtn.disabled = busy || !data.canPublish; repostBtn.disabled = busy || !data.canPublish; saveBtn.disabled = busy; resetBtn.disabled = busy;
      statusBox.replaceChildren(...[
        pub ? chLine(badge('', 'ok'), 'pn_published_in', pub.channelId) : badge(t('pn_not_published'), 'warn'),
        pub ? badge(t(pub.upToDate ? 'pn_up_to_date' : 'pn_outdated'), pub.upToDate ? 'ok' : 'warn') : null,
        dirty() ? badge(t('pn_unsaved'), 'warn') : null,
        pub ? el('a', { class: 'btn', href: pub.url, target: '_blank', rel: 'noopener noreferrer', text: t('pn_open_message') }) : null,
        dest ? chLine(el('span', { class: 'muted hint', id: 'pn-dest' }), 'pn_dest', dest) : el('span', { class: 'muted hint', id: 'pn-dest', text: t('pn_dest', { ch: t('pn_dest_none') }) })].filter(keep));
    }
    const onEdit = () => { sync(); paint(); };
    [inTitle, inDesc, inFooter, inThumb, inLabel, inEmoji, selStyle, selLang].forEach((n) => { n.addEventListener('input', onEdit); n.addEventListener('change', onEdit); });
    inColor.addEventListener('input', () => { colorCustom = true; paint(); });
    channelSel.addEventListener('change', paint);
    const colorDefault = el('button', { class: 'btn', type: 'button', id: 'pn-color-default', text: t('pn_color_default'), onclick: () => { colorCustom = false; inColor.value = HEX(data.defaults.color); paint(); } });

    // ---- actions
    const setBusy = (b) => { busy = b; paint(); };
    async function savePanel(silent = false) {
      clearErrors(); setBusy(true); const body = val(); const r = await api('PUT', `/api/guilds/${g}/verification/panel`, body); setBusy(false);
      if (r.ok) { data = r.data; savedSnap = JSON.stringify(body); paint(); if (!silent) toast(t('pn_saved')); return true; }
      if (r.data?.error === 'validation' && r.data.issues?.length) { showIssues(r.data.issues); toast(t('pn_fix_fields'), true); } else toast(errText(r), true);
      return false;
    }
    const publishError = (r) => (r.data?.error === 'bot_missing_permissions' ? t('e_bot_missing_permissions', { perms: (r.data.missing ?? []).join(', ') || '—' }) : errText(r));
    async function publish(mode) {
      if (busy) return;
      if (!channelSel.value) { toast(t('pn_need_channel'), true); return; }
      setBusy(true);
      if ((channelSel.value || null) !== channelNow) {                                   // the channel picked above is saved first (server re-validates it)
        const c = await api('PUT', `/api/guilds/${g}/settings`, { verificationChannelId: channelSel.value });
        if (!c.ok) { setBusy(false); toast(c.data?.error === 'invalid_channel' ? t('vf_invalid_channel') : errText(c), true); return; }
        channelNow = channelSel.value;
      }
      if (dirty()) { setBusy(false); if (!(await savePanel(true))) return; setBusy(true); }
      const r = await api('POST', `/api/guilds/${g}/verification/panel/publish`, mode ? { mode } : {});
      busy = false;
      if (!r.ok) { paint(); toast(publishError(r), true); return; }
      data = r.data.panel; paint(); toast(t(`pn_ok_${r.data.result.action}`));
    }
    publishBtn.addEventListener('click', () => publish());
    repostBtn.addEventListener('click', async () => { if (await confirmDialog(t('pn_repost_title'), t('pn_repost_text'))) publish('new'); });
    saveBtn.addEventListener('click', () => savePanel());
    resetBtn.addEventListener('click', async () => {
      if (!(await confirmDialog(t('pn_reset_title'), t('pn_reset_text'), true))) return;
      [inTitle, inDesc, inFooter, inThumb, inLabel, inEmoji].forEach((n) => { n.value = ''; }); colorCustom = false; inColor.value = HEX(data.defaults.color); selStyle.value = data.defaults.style; selLang.value = ''; sync(); paint();
      await savePanel();
    });

    errBox.color = el('p', { class: 'err', role: 'alert', hidden: true });
    const colorField = (wrap.color = el('div', { class: 'pf', 'data-field': 'color' }, el('label', { for: 'pn-color', text: t('pn_f_color') }), el('div', { class: 'colorrow' }, inColor, colorDefault), errBox.color));
    sync(); paint();
    return el('div', { class: 'card', id: 'pn-card' }, el('h3', {}, icon('verify'), ' ', t('pn_title')), el('p', { class: 'muted', text: t('pn_intro' ) }),
      data.canPublish ? null : el('div', { class: 'callout warn', role: 'note' }, el('p', { text: t('pn_cannot_publish') })),
      el('div', { class: 'panel-edit' },
        el('div', {}, pf('title', t('pn_f_title'), inTitle), pf('description', t('pn_f_desc'), inDesc),
          colorField,
          pf('footer', t('pn_f_footer'), inFooter), pf('thumbnailUrl', t('pn_f_thumb'), inThumb),
          el('div', { class: 'pair' }, pf('buttonLabel', t('pn_f_label'), inLabel), pf('buttonStyle', t('pn_f_style'), selStyle)),
          pf('buttonEmoji', t('pn_f_emoji'), inEmoji, t('pn_f_emoji_hint')), pf('language', t('pn_f_lang'), selLang)),
        el('div', { class: 'panel-side' }, el('h4', { text: t('pn_preview') }), prevBox, el('p', { class: 'muted hint', text: t('pn_preview_note') }), el('h4', { text: t('pn_status') }), statusBox,
          el('div', { class: 'panel-actions' }, publishBtn, repostBtn, saveBtn, resetBtn))));
  }


  // ---------------------------------------------------------------- country roles: proxy countries + country-wide party/unit identity roles
  const IDENTITY_UI = [['id_parties', ['country_party_president']], ['id_units', ['country_unit_leader', 'country_unit_owner']]];   // shared roles only; membership roles are per party / unit
  async function proxyPage(g) {
    const [px, idr, rl, st, er] = await Promise.all([api('GET', `/api/guilds/${g}/proxy-countries`), api('GET', `/api/guilds/${g}/identity-roles`), api('GET', `/api/guilds/${g}/roles`), api('GET', `/api/guilds/${g}/settings`), api('GET', `/api/guilds/${g}/entity-roles`)]);
    if (!px.ok) return [el('p', { class: 'err', role: 'alert', text: errText(px) })];
    if (!px.data.enabled) return [el('div', { class: 'callout warn', role: 'note', id: 'px-unavailable' }, el('p', { text: t('px_unavailable') }))];
    const roles = rl.ok ? rl.data.roles : []; const proxies = Array.isArray(px.data.proxies) ? px.data.proxies : [];
    const idRoles = idr.ok ? idr.data.roles : {};
    const entRows = er.ok ? [...(er.data.parties?.items || []), ...(er.data.units?.items || [])] : [];
    // Proxy roles may share ONE Discord role: the Citizen role. The server enforces the one-role rule; the lists only pre-disable the obvious cases.
    const takenIdentity = (except) => new Set([...Object.values(idRoles), ...entRows.map((r) => r.discordRoleId)].filter((x) => x && x !== except));
    const taken = (except) => new Set([...proxies.map((p) => p.discordRoleId), ...Object.values(idRoles), ...entRows.map((r) => r.discordRoleId)].filter((x) => x && x !== except));
    const fail = (r) => toast(r.data?.error === 'validation' ? t('e_validation') : errText(r), true);

    // ---- add a proxy country
    const countryPick = AON.entityPicker({ type: 'country', manual: false, api, guildId: g, label: t('px_country'), allowClear: true });
    const addRole = roleSelect(roles, '', true, takenIdentity(''), t('px_role'));
    const addBtn = el('button', { class: 'btn primary', type: 'button', id: 'px-add', text: t('px_add') });
    addBtn.addEventListener('click', async () => {
      const cid = countryPick.value(); if (!cid || !addRole.value) { toast(t('px_pick_both'), true); return; }
      addBtn.disabled = true; const r = await api('PUT', `/api/guilds/${g}/proxy-countries/${encodeURIComponent(cid)}`, { discordRoleId: addRole.value }); addBtn.disabled = false;
      if (r.ok) { toast(t('px_added')); route(); } else fail(r);
    });
    // ---- configured proxies: change the role, or remove
    const rows = proxies.map((p) => {
      const pick = roleSelect(roles, p.discordRoleId, false, takenIdentity(p.discordRoleId), t('px_role')); const save = el('button', { class: 'btn', type: 'button', text: t('save'), hidden: true });
      pick.addEventListener('change', () => { save.hidden = pick.value === p.discordRoleId; });
      save.addEventListener('click', async () => { const r = await api('PUT', `/api/guilds/${g}/proxy-countries/${encodeURIComponent(p.countryId)}`, { discordRoleId: pick.value }); if (r.ok) { toast(t('px_added')); route(); } else fail(r); });
      const del = el('button', { class: 'btn danger', type: 'button', text: t('remove'), 'aria-label': `${t('remove')}: ${proxyName(p)}` });
      del.addEventListener('click', async () => { if (!(await confirmDialog(t('px_remove_title'), t('px_remove_text'), true))) return; const r = await api('DELETE', `/api/guilds/${g}/proxy-countries/${encodeURIComponent(p.countryId)}`); if (r.ok) { toast(t('px_removed')); route(); } else fail(r); });
      return el('div', { class: 'proxy-row card', 'data-country': p.countryId }, el('div', { class: 'who' }, el('span', { class: 'avatar', 'aria-hidden': 'true', text: (proxyName(p)).slice(0, 1).toUpperCase() }), el('strong', {}, el('bdi', { text: proxyName(p) }))), pick, el('div', { class: 'row' }, save, del));
    });
    const proxyCard = el('div', { class: 'card', id: 'px-card' }, el('h3', { text: t('px_title') }), el('p', { class: 'muted', text: t('px_intro') }),
      el('h4', { text: t('px_current') }), el('div', { class: 'proxy-list' }, rows.length ? rows : [el('p', { class: 'muted', id: 'px-none', text: t('px_none') })]),
      el('div', { class: 'proxy-add' }, countryPick.el, el('div', { class: 'field' }, el('label', { text: t('px_role') }), addRole), addBtn));

    // ---- identity roles (one role per kind)
    const mods = st.ok ? st.data?.settings?.modules : null; const modWarn = mods && (!mods.party || !mods.unit);
    const idPick = {}; const idSave = el('button', { class: 'btn primary', type: 'button', id: 'id-save', text: t('id_save') });
    const idGroups = IDENTITY_UI.map(([gl, kinds]) => el('div', {}, el('h4', { text: t(gl) }), el('div', { class: 'id-grid' }, kinds.map((k) => {
      idPick[k] = roleSelect(roles, idRoles[k] || '', true, taken(idRoles[k] || ''), t(`id_${k}`)); idPick[k].id = `id-${k}`;
      return el('div', { class: 'field', 'data-kind': k }, el('label', { text: t(`id_${k}`) }), el('p', { class: 'muted hint', text: t(`id_${k}_d`) }), idPick[k]);
    }))));
    idSave.addEventListener('click', async () => {
      const kinds = IDENTITY_UI.flatMap(([, ks]) => ks).filter((k) => (idPick[k].value || null) !== (idRoles[k] || null)); idSave.disabled = true;
      for (const k of kinds) { const r = await api('PUT', `/api/guilds/${g}/identity-roles`, { kind: k, roleId: idPick[k].value || null }); if (!r.ok) { idSave.disabled = false; fail(r); route(); return; } }
      idSave.disabled = false; toast(t('id_saved')); route();
    });
    const idCard = el('div', { class: 'card', id: 'id-card' }, el('h3', { text: t('id_title') }), el('p', { class: 'muted', text: t('id_intro') }),
      modWarn ? el('div', { class: 'callout warn', role: 'note' }, el('p', { text: t('id_module_warn') })) : null, ...idGroups, el('div', { class: 'row' }, idSave));
    // ---- membership roles: ONE role per party / per military unit of THIS server's country
    const entityCard = (type) => {
      const d = er.ok ? er.data[type === 'party' ? 'parties' : 'units'] : null; const items = d && Array.isArray(d.items) ? d.items : [];
      const pick = AON.entityPicker({ type, scoped: true, manual: false, api, guildId: g, label: t(type === 'party' ? 'em_pick_party' : 'em_pick_unit'), allowClear: true });
      const addRole = roleSelect(roles, '', true, takenIdentity(''), t('em_role')); const addBtn = el('button', { class: 'btn primary', type: 'button', id: `em-add-${type}`, text: t('em_add') });
      addBtn.addEventListener('click', async () => {
        const eid = pick.value(); if (!eid || !addRole.value) { toast(t('em_pick_both'), true); return; }
        addBtn.disabled = true; const r = await api('PUT', `/api/guilds/${g}/entity-roles/${type}/${encodeURIComponent(eid)}`, { discordRoleId: addRole.value }); addBtn.disabled = false;
        if (r.ok) { toast(t('em_saved')); route(); } else fail(r);
      });
      const rows = items.map((it) => {
        const sel = roleSelect(roles, it.discordRoleId, false, takenIdentity(it.discordRoleId), t('em_role')); const save = el('button', { class: 'btn', type: 'button', text: t('save'), hidden: true });
        sel.addEventListener('change', () => { save.hidden = sel.value === it.discordRoleId; });
        save.addEventListener('click', async () => { const r = await api('PUT', `/api/guilds/${g}/entity-roles/${type}/${encodeURIComponent(it.entityId)}`, { discordRoleId: sel.value }); if (r.ok) { toast(t('em_saved')); route(); } else fail(r); });
        const nm = it.name || t('em_unknown_entity');
        const del = el('button', { class: 'btn danger', type: 'button', text: t('remove'), 'aria-label': `${t('remove')}: ${nm}` });
        del.addEventListener('click', async () => { if (!(await confirmDialog(t('em_remove_title'), t('em_remove_text'), true))) return; const r = await api('DELETE', `/api/guilds/${g}/entity-roles/${type}/${encodeURIComponent(it.entityId)}`); if (r.ok) { toast(t('em_removed')); route(); } else fail(r); });
        const av = el('span', { class: 'avatar', 'aria-hidden': 'true', text: nm.slice(0, 1).toUpperCase() });
        if (typeof it.imageUrl === 'string' && /^https:\/\//.test(it.imageUrl)) { const img = el('img', { class: 'avatar-img', src: it.imageUrl, alt: '', loading: 'lazy', referrerpolicy: 'no-referrer' }); img.addEventListener('error', () => img.remove()); av.append(img); }
        return el('div', { class: 'proxy-row card', 'data-entity': it.entityId }, el('div', { class: 'who' }, av, el('strong', {}, el('bdi', { text: nm })), it.inCountry === false ? badge(t('em_not_in_country'), 'warn') : null), sel, el('div', { class: 'row' }, save, del));
      });
      const legacy = er.ok ? (er.data.legacy || []).filter((l) => l.kind === (type === 'party' ? 'country_party_member' : 'country_unit_member')) : [];
      const legacyBox = legacy.length ? el('div', { class: 'callout warn', role: 'note', id: `em-legacy-${type}` }, el('p', { text: t('em_legacy') }),
        el('button', { class: 'btn danger', type: 'button', text: t('em_legacy_remove'), onclick: async () => { if (!(await confirmDialog(t('em_remove_title'), t('em_legacy_text'), true))) return; const r = await api('DELETE', `/api/guilds/${g}/entity-roles/${type}/legacy`); if (r.ok) { toast(t('em_removed')); route(); } else fail(r); } })) : null;
      const down = d && d.status && d.status !== 'ok' && d.status !== 'unavailable' ? el('div', { class: 'callout warn', role: 'note' }, el('p', { text: t('em_list_down') })) : null;
      return el('div', { class: 'card', id: `em-card-${type}` }, el('h3', { text: t(type === 'party' ? 'em_party_title' : 'em_unit_title') }), el('p', { class: 'muted', text: t(type === 'party' ? 'em_party_intro' : 'em_unit_intro') }),
        legacyBox, down, el('div', { class: 'proxy-list' }, rows.length ? rows : [el('p', { class: 'muted', id: `em-none-${type}`, text: t('em_none') })]),
        el('div', { class: 'proxy-add' }, pick.el, el('div', { class: 'field' }, el('label', { text: t('em_role') }), addRole), addBtn));
    };
    return [!rl.ok ? el('div', { class: 'notice', text: errText(rl) }) : null, proxyCard, entityCard('party'), entityCard('unit'), idCard];
  }

  // ---------------------------------------------------------------- trusted bot administrators
  async function adminsPage(g) {
    const [ar, rl] = await Promise.all([api('GET', `/api/guilds/${g}/admin-roles`), api('GET', `/api/guilds/${g}/roles`)]);
    if (!ar.ok) return [el('p', { class: 'err', role: 'alert', text: errText(ar) })];
    const d = ar.data; const roles = rl.ok ? rl.data.roles : []; const list = Array.isArray(d.roles) ? d.roles : [];
    const hex = (n) => (n ? `#${Number(n).toString(16).padStart(6, '0')}` : '#99aab5');
    const intro = el('div', { class: 'card', id: 'ad-info' }, el('h3', {}, icon('admins'), ' ', t('ad_title')), el('p', { class: 'muted', text: t('ad_intro') }), el('ul', {}, el('li', { text: t('ad_can') }), el('li', { text: t('ad_cannot') })),
      el('p', {}, el('strong', { text: `${t('ad_you')}: ` }), badge(t(d.level === 'admin' ? 'ad_level_admin' : 'ad_level_trusted'), 'ok')));
    const rows = list.map((r) => {
      const del = d.canManage ? el('button', { class: 'btn danger', type: 'button', text: t('remove'), 'aria-label': `${t('remove')}: ${r.name || t('nm_deleted_role')}` }) : null;
      if (del) del.addEventListener('click', async () => { if (!(await confirmDialog(t('ad_remove_title'), t('ad_remove_text'), true))) return; const x = await api('DELETE', `/api/guilds/${g}/admin-roles/${r.roleId}`); if (x.ok) { toast(t('ad_removed')); route(); } else toast(errText(x), true); });
      return el('div', { class: 'proxy-row card', 'data-role-id': r.roleId }, el('div', { class: 'who' }, el('span', { class: 'role-dot', 'aria-hidden': 'true', style: `background:${hex(r.color)}` }), el('strong', {}, el('bdi', { text: r.name || t('rp_unknown') })), r.missing ? badge(t('ad_missing'), 'warn') : null), el('span', { class: 'muted', text: r.addedAt ? fmtDate(r.addedAt) : '' }), del);
    });
    const listCard = el('div', { class: 'card', id: 'ad-list' }, el('h3', { text: t('ad_current') }), el('div', { class: 'proxy-list' }, rows.length ? rows : [el('p', { class: 'muted', id: 'ad-none', text: t('ad_none') })]));
    let addCard = el('div', { class: 'callout', role: 'note', id: 'ad-viewonly' }, el('p', { text: t('ad_view_only') }));
    if (d.canManage) {
      // A trusted role is only looked at, never given or taken by the bot: whether the bot could manage it does not matter here.
      const pick = roleSelect(roles.map((r) => ({ ...r, manageable: true })), '', true, new Set(list.map((r) => r.roleId)), t('ad_add')); const add = el('button', { class: 'btn primary', type: 'button', id: 'ad-add', text: t('ad_add') });
      add.addEventListener('click', async () => { if (!pick.value) { toast(t('ad_pick_role'), true); return; } add.disabled = true; const x = await api('POST', `/api/guilds/${g}/admin-roles`, { roleId: pick.value }); add.disabled = false; if (x.ok) { toast(t('ad_added')); route(); } else toast(errText(x), true); });
      addCard = el('div', { class: 'card', id: 'ad-addcard' }, el('div', { class: 'proxy-add' }, el('div', { class: 'field' }, el('label', { text: t('ad_add') }), pick), el('span', { class: 'muted', text: t('ad_max', { n: d.max }) }), add));
    }
    return [!rl.ok ? el('div', { class: 'notice', text: errText(rl) }) : null, intro, listCard, addCard];
  }

  // ---------------------------------------------------------------- diagnostics
  async function diag(g) {
    const r = await api('GET', `/api/guilds/${g}/diagnostics`);
    if (!r.ok) return [el('p', { class: 'err', text: errText(r) })];
    const st = (v) => (v === null || v === undefined ? badge(t('dg_unknown')) : v ? badge(t('dg_ok'), 'ok') : badge(t('dg_down'), 'bad'));
    return [el('div', { class: 'card kv' }, el('span', { text: t('dg_db') }), st(r.data.database), el('span', { text: t('dg_discord') }), st(r.data.discord), el('span', { text: t('dg_api') }),
      r.data.gameApi ? gameApiStats(r.data.gameApi) : badge(t('dg_unknown'))), await diagExtra(g, r.data), shapeProbeCard(g)];
  }

  /** The game client's counters as labelled rows (no raw field names, timestamps formatted, nothing blocked shown as a sentence). */
  function gameApiStats(m) {
    const rows = [];
    for (const [k, v] of Object.entries(m)) {
      const label = t(`dg_gs_${k}`); if (label === `dg_gs_${k}`) continue;                    // an unknown counter is not shown raw
      const when = k === 'lastSuccessAt' || k === 'blockedUntil';
      const val = when ? (v ? timeNode(v, { absolute: true }) : el('span', { class: 'muted', text: k === 'blockedUntil' ? t('dg_gs_notBlocked') : '—' })) : numNode(v);
      rows.push(el('div', {}, el('dt', { text: label }), el('dd', {}, val)));
    }
    return rows.length ? el('dl', { class: 'stat-list' }, rows) : badge(t('dg_unknown'));
  }

  /** M5c diagnostics: last sync, role problems, bot permissions and the nickname state. */
  async function diagExtra(g, d) {
    const ls = d.lastSync; const probs = d.roles.problems; const perms = d.botPermissions;
    await loadNames(g, { role: probs.map((p) => p.roleId) });
    const yn = (v) => (v === null || v === undefined ? badge(t('dg_unknown')) : v ? badge(t('dg_ok'), 'ok') : badge(t('dg_down'), 'bad'));
    return el('div', { id: 'diag-extra' },
      el('div', { class: 'card kv', id: 'diag-lastsync' }, el('h3', { text: t('dg_lastsync') }),
        ls ? [el('span', { text: t('status') }), el('span', {}, badge(jobStatus(ls.status), ls.status === 'succeeded' ? 'ok' : ls.status === 'failed' ? 'bad' : 'warn')), el('span', { text: t('au_when') }), el('span', { text: fmtDate(ls.finishedAt || ls.startedAt) }),
          el('span', { text: t('sy_roles_summary', { added: fmtNum(ls.counts.rolesAdded ?? 0), removed: fmtNum(ls.counts.rolesRemoved ?? 0), processed: fmtNum(ls.counts.processed ?? 0), total: fmtNum(ls.counts.total ?? 0), skipped: fmtNum(ls.counts.skipped ?? 0), failed: fmtNum(ls.counts.failed ?? 0) }) }),
          ls.error ? el('span', { class: 'err', text: ls.error }) : null] : el('span', { class: 'muted', text: t('sy_never') })),
      el('div', { class: 'card', id: 'diag-roles' }, el('h3', { text: t('dg_roles_t') }),
        !d.roles.discordAvailable ? el('p', { class: 'warn', text: t('dg_roles_unavailable') })
          : probs.length ? el('ul', {}, probs.map((p) => el('li', {}, nameNode(g, 'role', p.roleId), ' — ', badge(t(p.status === 'missing_in_discord' ? 'bs_missing_in_discord' : 'bs_unmanageable'), 'bad'), p.reason ? ` (${t(`r_${p.reason}`) === `r_${p.reason}` ? p.reason : t(`r_${p.reason}`)})` : '')))
          : el('p', { class: 'ok', text: t('dg_roles_ok', { n: fmtNum(d.roles.checked) }) })),
      el('div', { class: 'card kv', id: 'diag-perms' }, el('h3', { text: t('dg_perms_t') }), el('span', { text: t('dg_perm_roles') }), yn(perms ? perms.manageRoles : null), el('span', { text: t('dg_perm_nick') }), yn(perms ? perms.manageNicknames : null),
        el('span', { text: t('nk_t') }), el('span', { text: d.nickname.enabled ? t('dg_nick_on') : t('dg_nick_off') }),
        d.nickname.enabled && d.nickname.botCanManageNicknames === false ? el('p', { class: 'warn', text: t('nk_need_perm') }) : null,
        d.nickname.lastRun ? nicknameList(d.nickname.lastRun) : null));
  }

  /** Read-only API data probe: which fields does the game expose for my linked account? Shape only, no personal values. */
  function shapeProbeCard(g) {
    const out = el('div', { id: 'probe-out' }); const btn = el('button', { class: 'btn', type: 'button', id: 'probe-run', text: t('probe_run') });
    btn.addEventListener('click', async () => {
      btn.disabled = true; out.replaceChildren(el('p', { class: 'muted', text: t('loading') }));
      const r = await api('GET', `/api/guilds/${g}/diagnostics/api-shape`); btn.disabled = false;
      if (!r.ok) { out.replaceChildren(el('p', { class: 'err', text: r.status === 409 ? t('probe_not_linked') : errText(r) })); return; }
      const part = (name, d) => {
        if (d.status !== 'ok') return el('p', { class: 'err' }, el('strong', { text: `${name}: ` }), document.createTextNode(`${t('probe_failed')} (${d.status})`));
        const hints = d.skillHints.length ? d.skillHints.map((h) => `${h.path} = ${h.value}`).join('\n') : t('probe_no_hints');
        return el('div', { class: 'probe-part' }, el('h4', { text: name }),
          el('p', { class: d.skillKeysPresent ? 'ok' : 'warn', id: `probe-skill-${name}`, text: d.skillKeysPresent ? t('probe_skills_yes') : t('probe_skills_no') }),
          el('pre', { class: 'probe-pre', dir: 'ltr', text: hints }), el('details', {}, el('summary', { text: t('probe_all_keys') }), el('pre', { class: 'probe-pre', dir: 'ltr', text: d.entries.map((e) => `${e.path}: ${e.type}`).join('\n') + (d.truncated ? '\n…' : '') })));
      };
      const dl = el('button', { class: 'btn', type: 'button', id: 'probe-copy', text: t('probe_copy') });
      dl.addEventListener('click', async () => { try { await navigator.clipboard.writeText(JSON.stringify(r.data, null, 2)); toast(t('probe_copied')); } catch { toast(t('probe_copy_failed'), true); } });
      out.replaceChildren(part('profile', r.data.profile), part('stats', r.data.stats), dl);
    });
    return el('details', { class: 'adv', id: 'probe-card' }, el('summary', {}, icon('diag'), el('h3', { text: t('probe_title') })), el('p', { class: 'muted', text: t('probe_intro') }), btn, out);
  }

  // ---------------------------------------------------------------- boot
  document.addEventListener('DOMContentLoaded', async () => {
    let me, j;
    try { me = await fetch('/api/session', { credentials: 'same-origin', signal: AbortSignal.timeout(API_TIMEOUT_MS) }); if (me.ok) j = await me.json(); }
    catch { root.replaceChildren(failPanel(t('e_network'), () => location.reload())); return; }
    if (me.status === 401) { location.assign('/auth/login'); return; }
    if (!me.ok || !j || !j.user) { root.replaceChildren(failPanel(t(me.status >= 500 ? 'e_server' : 'error_generic'), () => location.reload())); return; }
    state.user = j.user; state.csrf = j.csrfToken;
    const who = document.getElementById('who'); who.textContent = j.user.username; who.title = j.user.username;
    const ua = document.getElementById('u-avatar');
    if (ua) { ua.replaceChildren(el('span', { class: 'u-ini', text: initials(j.user.username) })); const url = userAvatarUrl(j.user); if (url) { const im = el('img', { src: url, alt: '', decoding: 'async', referrerpolicy: 'no-referrer' }); im.addEventListener('error', function () { im.remove(); }); ua.append(im); } }
    window.AON.watchTables(root);
    const lo = document.getElementById('logout'); lo.hidden = false;
    lo.addEventListener('click', async () => { await api('POST', '/auth/logout', {}); location.assign('/'); });
    paintIcons();
    window.addEventListener('hashchange', route);
    document.addEventListener('aon:lang-before', () => { pendingSnap = captureState(); });
    document.addEventListener('aon:lang', () => { const mt = document.getElementById('menu-toggle'); mt.setAttribute('aria-label', t(document.getElementById('sidebar').classList.contains('open') ? 'menu_close' : 'menu_open')); route(); });
    const side = document.getElementById('sidebar'); const scrim = document.getElementById('scrim'); const mt = document.getElementById('menu-toggle');
    mt.addEventListener('click', () => { const open = !side.classList.contains('open'); side.classList.toggle('open', open); scrim.classList.toggle('show', open); mt.setAttribute('aria-expanded', String(open)); mt.setAttribute('aria-label', t(open ? 'menu_close' : 'menu_open')); });
    scrim.addEventListener('click', closeDrawer);
    document.getElementById('drawer-close')?.addEventListener('click', closeDrawer);
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { closeDrawer(); document.querySelectorAll('.switcher .menu:not([hidden])').forEach((m) => { m.hidden = true; m.previousElementSibling?.setAttribute('aria-expanded', 'false'); }); } });
    document.addEventListener('click', (e) => { if (!e.target.closest?.('.switcher')) document.querySelectorAll('.switcher .menu:not([hidden])').forEach((m) => { m.hidden = true; m.previousElementSibling?.setAttribute('aria-expanded', 'false'); }); });
    route();
  });
})();
