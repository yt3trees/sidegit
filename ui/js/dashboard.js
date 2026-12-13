// Feature: dashboard (multi-repo summary, background fetch for all repos, notifications, tray summary).
// Uses window.SideGit (see index.html).
(() => {
  const S = window.SideGit;
  if (!S) return;
  const { invoke, isTauri, state, $, escapeHtml, loadSettings, saveSettings, showToast, basename, relTime } = S;

  const INTERVALS = [0, 5, 15, 30, 60];
  const STAGGER_MS = 1500;
  const SUMMARY_REFRESH_MS = 60 * 1000;

  const dash = {
    summaries: new Map(), // path -> summary
    prevBehind: new Map(), // path -> behind (baseline for notifications)
    prevRef: new Map(), // path -> "branch|upstream" (ブランチを切り替えたら基準を取り直す)
    open: false,
    fetching: false,
    lastTray: '',
  };

  const bgMinutes = () => {
    const s = loadSettings();
    if (typeof s.bgFetchMin === 'number') return s.bgFetchMin;
    return s.autoFetch === false ? 0 : 5;
  };
  const notifyOn = () => loadSettings().notifyNewCommits !== false;
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  // ---- summaries ----------------------------------------------------------
  async function fetchSummaries(paths) {
    if (!paths.length) return [];
    if (!isTauri) {
      // browser preview demo data
      return paths.map((p, i) => ({ path: p, branch: 'main', upstream: 'origin/main', ahead: i % 2, behind: i % 3, changes: (i * 3) % 5, detached: false, error: null }));
    }
    return invoke('get_repos_summary', { repoPaths: paths });
  }

  async function refreshSummary(paths) {
    const targets = paths || state.repos.slice();
    let list;
    try {
      list = await fetchSummaries(targets);
    } catch (err) {
      console.warn('get_repos_summary failed:', err);
      return;
    }
    for (const sm of list) {
      dash.summaries.set(sm.path, sm);
      if (sm.error) continue;
      const ref = `${sm.branch}|${sm.upstream}`;
      const pb = dash.prevBehind.get(sm.path);
      if (pb === undefined || sm.behind < pb || dash.prevRef.get(sm.path) !== ref) dash.prevBehind.set(sm.path, sm.behind);
      dash.prevRef.set(sm.path, ref);
    }
    for (const p of Array.from(dash.summaries.keys())) {
      if (!state.repos.includes(p)) { dash.summaries.delete(p); dash.prevBehind.delete(p); dash.prevRef.delete(p); }
    }
    updateTray();
    if (dash.open) renderDashboard();
  }

  function updateTray() {
    const all = Array.from(dash.summaries.values()).filter((s) => !s.error);
    const dirty = all.filter((s) => s.changes > 0).length;
    const ahead = all.filter((s) => s.ahead > 0).length;
    const behind = all.filter((s) => s.behind > 0).length;
    const text = dirty + ahead + behind === 0
      ? 'SideGit — 変更なし'
      : `SideGit — 未コミット ${dirty} リポジトリ / 未Push ${ahead} / 取込待ち ${behind}`;
    if (text === dash.lastTray) return;
    dash.lastTray = text;
    if (isTauri) invoke('set_tray_summary', { text }).catch(() => {});
  }

  // ---- background fetch ---------------------------------------------------
  async function fetchOne(path, { notify }) {
    try {
      await invoke('fetch_repo', { repoPath: path });
    } catch (err) {
      console.warn('background fetch failed:', path, err);
      return false;
    }
    state.lastFetch.set(path, Date.now());
    const before = dash.prevBehind.get(path);
    const refBefore = dash.prevRef.get(path);
    await refreshSummary([path]);
    const sm = dash.summaries.get(path);
    if (sm && !sm.error) {
      const sameRef = refBefore === `${sm.branch}|${sm.upstream}`;
      if (notify && sameRef && before !== undefined && sm.behind > before && notifyOn()) {
        const n = sm.behind - before;
        const up = sm.upstream || `origin/${sm.branch}`;
        if (isTauri) invoke('notify_new_commits', { title: 'SideGit', body: `${basename(path)}: ${up} に新しいコミットが ${n} 件` }).catch(() => {});
        else showToast(`${basename(path)}: ${up} に新しいコミットが ${n} 件`);
      }
      dash.prevBehind.set(path, sm.behind);
    }
    if (path === state.currentRepo) S.refreshAll(true).catch(() => {});
    return true;
  }

  // force=true: fetch every repo regardless of last fetch time (manual button)
  async function fetchAll({ force = false } = {}) {
    if (dash.fetching) return;
    dash.fetching = true;
    renderDashboard();
    const minMs = bgMinutes() * 60 * 1000;
    let done = 0;
    try {
      for (const p of state.repos.slice()) {
        if (!force && Date.now() - (state.lastFetch.get(p) || 0) < minMs - 5000) continue;
        const sm = dash.summaries.get(p);
        if (sm && sm.error) continue;
        if (done > 0) await wait(STAGGER_MS);
        await fetchOne(p, { notify: true });
        done++;
      }
    } finally {
      dash.fetching = false;
      renderDashboard();
    }
    if (force) showToast(`${done} 件のリポジトリを fetch しました`, 'success');
  }

  // 自動 fetch は開いているリポジトリだけを対象にする (全リポジトリはダッシュボードの「すべて Fetch」で手動)
  async function fetchCurrent() {
    const p = state.currentRepo;
    if (!p || dash.fetching) return;
    if (Date.now() - (state.lastFetch.get(p) || 0) < bgMinutes() * 60 * 1000 - 5000) return;
    const sm = dash.summaries.get(p);
    if (sm && sm.error) return;
    await fetchOne(p, { notify: true });
    if (dash.open) renderDashboard();
  }

  let bgTimer = null;
  function startBgFetch() {
    clearInterval(bgTimer);
    // The first check happens one minute in; each check only fetches repos whose last fetch is older than the interval.
    bgTimer = setInterval(() => {
      const m = bgMinutes();
      if (m > 0) fetchCurrent();
    }, 60 * 1000);
  }

  // ---- dashboard view -----------------------------------------------------
  function fetchAgeLabel(path) {
    const t = state.lastFetch.get(path);
    if (!t) return 'fetch 未実施';
    const l = relTime(Math.floor(t / 1000));
    return `fetch ${l}`;
  }

  function cardHtml(path) {
    const sm = dash.summaries.get(path);
    const cur = path === state.currentRepo ? ' current' : '';
    const name = escapeHtml(basename(path));
    const pathHtml = `<div class="dash-path" title="${escapeHtml(path)}"><bdi>${escapeHtml(path)}</bdi></div>`;
    if (!sm) {
      return `<button class="dash-card${cur}" data-path="${escapeHtml(path)}"><div class="dash-row"><span class="dash-name">${name}</span><span class="dash-fetch">読み込み中...</span></div>${pathHtml}</button>`;
    }
    if (sm.error) {
      return `<button class="dash-card error${cur}" data-path="${escapeHtml(path)}"><div class="dash-row"><span class="dash-name">${name}</span></div><div class="dash-err" title="${escapeHtml(sm.error)}">${escapeHtml(sm.error)}</div>${pathHtml}</button>`;
    }
    const pills = [];
    if (sm.changes > 0) pills.push(`<span class="dash-pill changes" title="未コミットの変更">変更 ${sm.changes}</span>`);
    if (sm.ahead > 0) pills.push(`<span class="dash-pill ahead" title="Push 待ちのコミット">↑${sm.ahead}</span>`);
    if (sm.behind > 0) pills.push(`<span class="dash-pill behind" title="Pull できるコミット">↓${sm.behind}</span>`);
    if (!pills.length) pills.push('<span class="dash-pill clean">クリーン</span>');
    return `<button class="dash-card${cur}" data-path="${escapeHtml(path)}">
      <div class="dash-row"><span class="dash-name">${name}</span><span class="dash-fetch">${escapeHtml(fetchAgeLabel(path))}</span></div>
      <div class="dash-row"><span class="dash-branch" title="${escapeHtml(sm.upstream || '')}">${escapeHtml(sm.branch || '-')}</span>${pills.join('')}</div>
      ${pathHtml}</button>`;
  }

  function renderDashboard() {
    const root = $('dashOverlay');
    if (!root) return;
    const list = root.querySelector('.dash-list');
    if (!state.repos.length) {
      list.innerHTML = '<div class="dash-empty">登録されたリポジトリがありません</div>';
    } else {
      list.innerHTML = state.repos.map(cardHtml).join('');
    }
    root.querySelector('[data-act="fetchAll"]').disabled = dash.fetching;
    root.querySelector('[data-act="fetchAll"]').textContent = dash.fetching ? 'Fetch 中...' : 'すべて Fetch';
    const m = bgMinutes();
    root.querySelector('.dash-foot').textContent = m > 0 ? `バックグラウンド fetch: ${m} 分ごと` : 'バックグラウンド fetch: オフ (メニューから設定)';
  }

  function ensureOverlay() {
    if ($('dashOverlay')) return;
    const el = document.createElement('div');
    el.id = 'dashOverlay';
    el.className = 'dash-overlay';
    el.innerHTML = `<div class="dash-head">
        <span class="dash-title">ダッシュボード</span>
        <button type="button" class="dash-btn" data-act="refresh">すべて更新</button>
        <button type="button" class="dash-btn" data-act="fetchAll">すべて Fetch</button>
        <button type="button" class="icon-btn small" data-act="close" title="閉じる (Esc)"><svg class="codicon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"><path d="M4 4l8 8M12 4l-8 8"/></svg></button>
      </div>
      <div class="dash-list"></div>
      <div class="dash-foot"></div>`;
    document.body.appendChild(el);
    el.addEventListener('click', async (e) => {
      const act = e.target.closest('[data-act]');
      if (act) {
        const a = act.dataset.act;
        if (a === 'close') closeDashboard();
        else if (a === 'refresh') { await refreshSummary(); showToast('すべて更新しました'); }
        else if (a === 'fetchAll') fetchAll({ force: true });
        return;
      }
      const card = e.target.closest('.dash-card');
      if (card) {
        closeDashboard();
        S.selectRepo(card.dataset.path);
      }
    });
  }

  function openDashboard() {
    ensureOverlay();
    dash.open = true;
    $('dashOverlay').classList.add('open');
    $('btnDashboard') && $('btnDashboard').classList.add('active');
    renderDashboard();
    refreshSummary();
  }
  function closeDashboard() {
    dash.open = false;
    const el = $('dashOverlay');
    if (el) el.classList.remove('open');
    $('btnDashboard') && $('btnDashboard').classList.remove('active');
  }
  const toggleDashboard = () => (dash.open ? closeDashboard() : openDashboard());

  // ---- menu / titlebar injection -------------------------------------------
  function injectUi() {
    const right = document.querySelector('.titlebar-right');
    if (right && !$('btnDashboard')) {
      const b = document.createElement('button');
      b.id = 'btnDashboard';
      b.className = 'icon-btn';
      b.type = 'button';
      b.title = 'ダッシュボード (全リポジトリの状態)';
      b.innerHTML = '<svg class="codicon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linejoin="round"><rect x="2" y="2.5" width="5" height="5" rx="1"/><rect x="9" y="2.5" width="5" height="5" rx="1"/><rect x="2" y="9" width="5" height="4.5" rx="1"/><rect x="9" y="9" width="5" height="4.5" rx="1"/></svg>';
      b.addEventListener('click', toggleDashboard);
      right.insertBefore(b, right.firstChild);
    }

    const menu = $('appMenu');
    const old = $('menuAutoFetch');
    if (!menu || !old || $('menuBgLabel')) return;
    old.disabled = true;
    old.style.display = 'none';
    const frag = document.createDocumentFragment();
    const label = document.createElement('div');
    label.id = 'menuBgLabel';
    label.className = 'menu-label';
    label.textContent = '自動 fetch (開いているリポジトリ)';
    frag.appendChild(label);
    INTERVALS.forEach((m) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'menu-item';
      btn.setAttribute('role', 'menuitemradio');
      btn.dataset.bgFetch = String(m);
      btn.innerHTML = `<span class="menu-check"></span><span>${m === 0 ? 'オフ' : `${m}分ごと`}</span>`;
      btn.addEventListener('click', () => {
        saveSettings({ bgFetchMin: m, autoFetch: m > 0 });
        renderMenuExtra();
        showToast(m > 0 ? `自動 fetch: ${m}分ごと` : '自動 fetch: オフ');
        if (m > 0) fetchCurrent();
      });
      frag.appendChild(btn);
    });
    const notif = document.createElement('button');
    notif.type = 'button';
    notif.id = 'menuNotify';
    notif.className = 'menu-item';
    notif.setAttribute('role', 'menuitemcheckbox');
    notif.innerHTML = '<span class="menu-check"></span><span>新しいコミットを通知</span>';
    notif.addEventListener('click', () => {
      saveSettings({ notifyNewCommits: !notifyOn() });
      renderMenuExtra();
    });
    frag.appendChild(notif);
    const sep = document.createElement('div');
    sep.className = 'menu-sep';
    frag.appendChild(sep);
    old.parentNode.insertBefore(frag, old.nextSibling);
    const dashItem = document.createElement('button');
    dashItem.type = 'button';
    dashItem.className = 'menu-item';
    dashItem.setAttribute('role', 'menuitem');
    dashItem.innerHTML = '<span class="menu-check"></span><span>ダッシュボード</span>';
    dashItem.addEventListener('click', () => { $('appMenu').classList.remove('open'); $('btnMenu').classList.remove('active'); openDashboard(); });
    menu.insertBefore(dashItem, $('menuPalette') || null);
    $('btnMenu').addEventListener('click', renderMenuExtra);
    renderMenuExtra();
  }

  function renderMenuExtra() {
    const cur = bgMinutes();
    document.querySelectorAll('[data-bg-fetch]').forEach((el) => {
      const on = Number(el.dataset.bgFetch) === cur;
      el.setAttribute('aria-checked', String(on));
      el.querySelector('.menu-check').textContent = on ? '●' : '';
    });
    const n = $('menuNotify');
    if (n) {
      n.setAttribute('aria-checked', String(notifyOn()));
      n.querySelector('.menu-check').textContent = notifyOn() ? '✓' : '';
    }
  }

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && dash.open) { closeDashboard(); e.stopPropagation(); }
  }, true);

  // keep the card list's relative fetch times fresh
  setInterval(() => { if (dash.open) renderDashboard(); }, 30 * 1000);
  setInterval(() => { if (state.repos.length) refreshSummary(); }, SUMMARY_REFRESH_MS);

  injectUi();
  startBgFetch();
  // Initial baseline summary (also feeds the tray tooltip) once repos are loaded.
  setTimeout(() => refreshSummary(), 1500);

  S.openDashboard = openDashboard;
  S.bgFetchEnabled = () => bgMinutes() > 0;
})();
