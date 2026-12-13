// Feature: search. Uses window.SideGit (see index.html).
// グラフの検索: 構文 (author: path: after: before: branch:) をサーバー側 git log で検索し、
// 読み込み済みページ外のコミットも一覧表示する。
(() => {
  const SG = window.SideGit;
  if (!SG) return;
  const { invoke, state, $, escapeHtml } = SG;
  const PAGE = 300;
  const KEYS = new Set(['author', 'path', 'after', 'before', 'branch', 'ref']);

  const S = {
    seq: 0,
    timer: 0,
    limit: PAGE,
    loading: false,
    error: '',
    results: null, // { q, repo, hits, hasMore }
    visible: [],
    sel: -1,
  };

  // "foo author:bar path:\"a b\"" -> { text, author, path, after, before, refname }
  function parseQuery(raw) {
    const out = { text: '', author: '', path: '', after: '', before: '', refname: '' };
    const free = [];
    const re = /(?:([A-Za-z]+):)?(?:"([^"]*)"|(\S+))/g;
    let m;
    while ((m = re.exec(raw))) {
      const key = m[1] ? m[1].toLowerCase() : '';
      const val = m[2] !== undefined ? m[2] : m[3];
      if (key && KEYS.has(key)) {
        if (key === 'branch' || key === 'ref') out.refname = val;
        else out[key] = val;
      } else {
        free.push(m[1] ? `${m[1]}:${val}` : val);
      }
    }
    out.text = free.join(' ');
    return out;
  }

  const parsedNow = () => parseQuery(state.logFilter || '');
  const hasServerTerm = (p) => Boolean(p.text || p.author || p.path || p.after || p.before || p.refname);
  const qKey = (p) => `${state.currentRepo}\n${JSON.stringify(p)}`;

  function clientFilter(commits, p) {
    const t = p.text.toLowerCase();
    const a = p.author.toLowerCase();
    return commits.filter((c) =>
      (!t || c.subject.toLowerCase().includes(t) || c.hash.toLowerCase().startsWith(t)) &&
      (!a || (c.author || '').toLowerCase().includes(a)));
  }

  function toCommit(hit, loaded) {
    return loaded.get(hit.hash) || {
      hash: hit.hash, shortHash: hit.shortHash, parents: hit.parents || [], refs: [],
      subject: hit.subject, author: hit.author, date: hit.date, timestamp: hit.timestamp,
      lane: 0, parentLanes: [], activeLanes: [],
    };
  }

  function filter(commits) {
    const p = parsedNow();
    if (!hasServerTerm(p)) return commits;
    const r = S.results;
    if (r && r.q === qKey(p)) {
      const loaded = new Map(commits.map((c) => [c.hash, c]));
      S.visible = r.hits.map((h) => toCommit(h, loaded));
    } else {
      // 検索結果が届くまでは読み込み済み分だけで暫定表示
      S.visible = clientFilter(commits, p);
    }
    return S.visible;
  }

  function highlight(subject) {
    const t = parsedNow().text;
    if (!t) return escapeHtml(subject);
    const lo = subject.toLowerCase();
    const tl = t.toLowerCase();
    let i = 0;
    let html = '';
    for (;;) {
      const j = lo.indexOf(tl, i);
      if (j < 0) break;
      html += escapeHtml(subject.slice(i, j)) + `<mark class="search-hit">${escapeHtml(subject.slice(j, j + t.length))}</mark>`;
      i = j + t.length;
    }
    return html + escapeHtml(subject.slice(i));
  }

  // ---- UI: info bar ----
  const bar = document.createElement('div');
  bar.id = 'searchBar';
  bar.className = 'search-bar';
  bar.hidden = true;
  const list = $('graphList');
  list.parentNode.insertBefore(bar, list);

  function isOpen() {
    return $('logSearch').closest('.log-search-wrap').classList.contains('open');
  }

  function updateBar() {
    const p = parsedNow();
    if (!isOpen()) { bar.hidden = true; return; }
    bar.hidden = false;
    if (!hasServerTerm(p)) {
      bar.innerHTML = '<span class="search-help">構文: 文字列 / <code>author:名前</code> <code>path:src/foo</code> <code>after:2026-01-01</code> <code>before:2026-06-30</code> <code>branch:名前</code> (空白を含む値は "..." で囲む)</span>';
      return;
    }
    const r = S.results && S.results.q === qKey(p) ? S.results : null;
    const n = r ? r.hits.length : S.visible.length;
    const more = r && r.hasMore ? ' 以上' : '';
    const status = S.error
      ? `<span class="search-err">${escapeHtml(S.error)}</span>`
      : S.loading ? '<span class="search-loading">検索中...</span>' : '';
    bar.innerHTML = `<span class="search-count">${n}${more} 件</span>${status}<span class="search-keys">↑↓ 選択 / Enter 展開 / Esc 閉じる</span>`;
  }

  function applySel() {
    const rows = list.querySelectorAll('.commit-row');
    rows.forEach((r, i) => r.classList.toggle('search-sel', i === S.sel));
    if (S.sel >= 0 && rows[S.sel]) rows[S.sel].scrollIntoView({ block: 'nearest' });
  }

  function afterRender(container) {
    updateBar();
    const p = parsedNow();
    if (!hasServerTerm(p)) return;
    applySel();
    const r = S.results;
    if (r && r.q === qKey(p) && r.hasMore) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'load-more';
      btn.textContent = `さらに ${PAGE} 件検索する`;
      btn.addEventListener('click', () => {
        S.limit += PAGE;
        btn.disabled = true;
        btn.textContent = '検索中...';
        run();
      });
      container.appendChild(btn);
    }
  }

  async function run() {
    const p = parsedNow();
    if (!hasServerTerm(p) || (SG.isTauri && !state.currentRepo)) return;
    const seq = ++S.seq;
    const key = qKey(p);
    S.loading = true;
    S.error = '';
    updateBar();
    try {
      const res = await invoke('search_commits', {
        repoPath: state.currentRepo,
        text: p.text, author: p.author, path: p.path,
        after: p.after, before: p.before, refname: p.refname,
        limit: S.limit,
      });
      if (seq !== S.seq) return; // 古い応答は破棄
      const changed = !S.results || S.results.q !== key;
      S.results = { q: key, hits: res.hits || [], hasMore: Boolean(res.hasMore) };
      if (changed) S.sel = -1;
    } catch (err) {
      if (seq !== S.seq) return;
      S.error = String(err).split('\n')[0].slice(0, 120);
    }
    S.loading = false;
    SG.renderGraph();
  }

  function reset() {
    clearTimeout(S.timer);
    S.seq++;
    S.limit = PAGE;
    S.loading = false;
    S.error = '';
    S.results = null;
    S.visible = [];
    S.sel = -1;
  }

  function onInput() {
    clearTimeout(S.timer);
    S.limit = PAGE;
    S.sel = -1;
    S.error = '';
    if (!hasServerTerm(parsedNow())) {
      reset();
      updateBar();
      return;
    }
    S.seq++; // 入力中に届く古い応答を無効化
    S.timer = setTimeout(run, 250);
  }

  SG.searchHook = { filter, highlight, afterRender };

  const input = $('logSearch');
  input.addEventListener('input', onInput);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (!S.visible.length) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      const d = e.key === 'ArrowDown' ? 1 : -1;
      S.sel = Math.max(0, Math.min(S.visible.length - 1, S.sel + d));
      applySel();
    } else if (e.key === 'Enter') {
      if (!S.visible.length) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (S.sel < 0) S.sel = 0;
      SG.toggleCommitFiles(S.visible[S.sel]);
    }
  }, true);

  // 閉じる/開くボタン (既存ハンドラの後に実行される)
  $('btnLogSearch').addEventListener('click', () => {
    if (!isOpen()) { reset(); bar.hidden = true; } else updateBar();
  });

  // Ctrl+F で検索ボックスにフォーカス
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && (e.key === 'f' || e.key === 'F')) {
      e.preventDefault();
      if (!isOpen()) $('btnLogSearch').click();
      input.focus();
      input.select();
    }
  });
})();
