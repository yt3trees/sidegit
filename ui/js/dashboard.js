// Feature: multi-repo status (badges in the repo switcher, fetch for all repos, notifications, tray summary).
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
    renderRepoStatus();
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
      await window.SideGitTransfers.run(invoke, 'fetch', path);
    } catch (err) {
      if (window.SideGitTransfers.cancelled(err)) {
        showToast(basename(path) + ' の fetch をキャンセルしました');
        if (path === state.currentRepo) await S.refreshAll(true);
        return 'cancelled';
      }
      console.warn('background fetch failed:', path, err);
      return 'error';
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
    return 'ok';
  }

  // force=true: fetch every repo regardless of last fetch time (manual button)
  async function fetchAll({ force = false } = {}) {
    if (dash.fetching) return;
    dash.fetching = true;
    renderRepoStatus();
    const minMs = bgMinutes() * 60 * 1000;
    let done = 0;
    let failed = 0;
    let cancelled = 0;
    try {
      for (const p of state.repos.slice()) {
        if (!force && Date.now() - (state.lastFetch.get(p) || 0) < minMs - 5000) continue;
        const sm = dash.summaries.get(p);
        if (sm && sm.error) continue;
        if (done > 0) await wait(STAGGER_MS);
        const res = await fetchOne(p, { notify: true });
        if (res === 'ok') done++;
        else if (res === 'cancelled') cancelled++;
        else failed++;
      }
    } finally {
      dash.fetching = false;
      renderRepoStatus();
    }
    if (force) {
      if (failed > 0 && done === 0) {
        showToast(`${failed} 件のリポジトリの fetch に失敗しました`, 'error');
      } else if (failed > 0) {
        showToast(`${done} 件のリポジトリを fetch しました (${failed} 件失敗)`, 'error');
      } else if (done > 0) {
        showToast(`${done} 件のリポジトリを fetch しました`, 'success');
      } else if (cancelled === 0) {
        showToast('fetch 対象のリポジトリがありません');
      }
    }
  }

  // 自動 fetch は開いているリポジトリだけを対象にする (全リポジトリはリポジトリ切替の「すべて Fetch」で手動)
  async function fetchCurrent() {
    const p = state.currentRepo;
    if (!p || dash.fetching) return;
    if (Date.now() - (state.lastFetch.get(p) || 0) < bgMinutes() * 60 * 1000 - 5000) return;
    const sm = dash.summaries.get(p);
    if (sm && sm.error) return;
    await fetchOne(p, { notify: true });
    renderRepoStatus();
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

  // ---- repo switcher status (badges in the repo popover) -------------------
  function fetchAgeLabel(path) {
    const t = state.lastFetch.get(path);
    if (!t) return 'fetch 未実施';
    return `fetch ${relTime(Math.floor(t / 1000))}`;
  }

  function repoStatusHtml(path) {
    const sm = dash.summaries.get(path);
    if (!sm) return '';
    if (sm.error) return `<span class="dash-pill error" title="${escapeHtml(sm.error)}">エラー</span>`;
    const pills = [];
    if (sm.changes > 0) pills.push(`<span class="dash-pill changes">変更 ${sm.changes}</span>`);
    if (sm.ahead > 0) pills.push(`<span class="dash-pill ahead">↑${sm.ahead}</span>`);
    if (sm.behind > 0) pills.push(`<span class="dash-pill behind">↓${sm.behind}</span>`);
    if (!pills.length) pills.push('<span class="dash-pill clean">クリーン</span>');
    return pills.join('');
  }

  function repoStatusTitle(path) {
    const sm = dash.summaries.get(path);
    if (!sm) return '';
    if (sm.error) return sm.error;
    const lines = [`${sm.branch || '-'}${sm.upstream ? ` → ${sm.upstream}` : ''}`];
    if (sm.changes > 0) lines.push(`未コミットの変更 ${sm.changes}`);
    if (sm.ahead > 0) lines.push(`Push 待ち ${sm.ahead}`);
    if (sm.behind > 0) lines.push(`Pull できる ${sm.behind}`);
    lines.push(fetchAgeLabel(path));
    return lines.join('\n');
  }

  function renderRepoStatus() {
    if (!state.repoMenuOpen) return;
    document.querySelectorAll('#repoList [data-status-path]').forEach((el) => {
      const p = el.dataset.statusPath;
      el.innerHTML = repoStatusHtml(p);
      el.title = repoStatusTitle(p);
    });
    const btn = $('btnFetchAllRepos');
    if (btn) {
      btn.disabled = dash.fetching;
      btn.textContent = dash.fetching ? 'Fetch 中...' : 'すべて Fetch';
      const m = bgMinutes();
      btn.title = `登録しているすべてのリポジトリを fetch\n自動 fetch (開いているリポジトリ): ${m > 0 ? `${m} 分ごと` : 'オフ'}`;
    }
  }

  function injectRepoPopover() {
    const foot = document.querySelector('#repoPopover .repo-pop-foot');
    if (!foot || $('btnFetchAllRepos')) return;
    const b = document.createElement('button');
    b.id = 'btnFetchAllRepos';
    b.type = 'button';
    b.className = 'dash-btn';
    b.textContent = 'すべて Fetch';
    b.addEventListener('click', (e) => { e.stopPropagation(); fetchAll({ force: true }); });
    foot.appendChild(b);
  }

  // ---- menu / titlebar injection -------------------------------------------
  function injectUi() {
    injectRepoPopover();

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

  // keep relative fetch times fresh while the popover is open
  setInterval(renderRepoStatus, 30 * 1000);
  setInterval(() => { if (state.repos.length) refreshSummary(); }, SUMMARY_REFRESH_MS);

  injectUi();
  startBgFetch();
  // Initial baseline summary (also feeds the tray tooltip) once repos are loaded.
  // 現在のリポジトリの初回表示 (status / ログ) が終わってから取得する。
  // 全リポジトリ分の git を起動時に並べると、セキュリティソフト入りの PC で表示が遅れる。
  const startSummary = () => setTimeout(() => refreshSummary(), 1500);
  if (state.status || !state.currentRepo) startSummary();
  else {
    let started = false;
    const onFirstRender = () => {
      if (started) return;
      started = true;
      document.removeEventListener('sidegit:render', onFirstRender);
      startSummary();
    };
    document.addEventListener('sidegit:render', onFirstRender);
    setTimeout(onFirstRender, 15000); // 読み込みが失敗しても、サマリー自体は最終的に取得する
  }

  S.repoStatusHtml = repoStatusHtml;
  S.onRepoPopoverOpen = () => { renderRepoStatus(); refreshSummary(); };
  S.fetchAllRepos = () => fetchAll({ force: true });
  S.bgFetchEnabled = () => bgMinutes() > 0;
})();
