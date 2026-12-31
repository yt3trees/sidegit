// ログ画面 (log.html): ブランチを選んで履歴を見る「履歴」「マップ」と、2 つのブランチを比べてマージする「比較」
(() => {
  'use strict';
  const { escapeHtml: esc, renderDiffBody, bindImageDiff, jumpHunk, loadSettings, saveSettings } = window.SideGitDiff;

  function getInvoke() {
    if (window.__TAURI__ && window.__TAURI__.core && typeof window.__TAURI__.core.invoke === 'function') return window.__TAURI__.core.invoke;
    if (window.__TAURI_INTERNALS__ && typeof window.__TAURI_INTERNALS__.invoke === 'function') return window.__TAURI_INTERNALS__.invoke;
    return null;
  }
  function getListen() {
    if (window.__TAURI__ && window.__TAURI__.event && typeof window.__TAURI__.event.listen === 'function') return window.__TAURI__.event.listen;
    return null;
  }
  const isTauri = Boolean(getInvoke());
  const invoke = (cmd, args = {}) => {
    const fn = getInvoke();
    return fn ? fn(cmd, args) : window.SideGitLogDemo.invoke(cmd, args);
  };
  const listen = (ev, cb) => {
    const fn = getListen();
    return fn ? fn(ev, cb) : Promise.resolve();
  };

  function detectMac() {
    if (typeof window.__SIDEGIT_PLATFORM__ === 'string') {
      return window.__SIDEGIT_PLATFORM__ === 'macos';
    }
    return isTauri && /mac/i.test(navigator.platform || navigator.userAgent || '');
  }
  let isMac = detectMac();
  const modKey = () => (isMac ? '⌘' : 'Ctrl+');
  const modClick = () => (isMac ? '⌘+クリック' : 'Ctrl+クリック');
  function applyPlatformUI() {
    document.documentElement.classList.toggle('platform-macos', isMac);
    const search = $('lvSearch');
    if (search) search.placeholder = `件名・ハッシュで絞り込み (${modKey()}F)`;
    if ($('lvSide')?.children.length) renderSide();
  }
  async function syncPlatform() {
    if (typeof window.__SIDEGIT_PLATFORM__ === 'string') {
      isMac = window.__SIDEGIT_PLATFORM__ === 'macos';
      applyPlatformUI();
      return;
    }
    applyPlatformUI();
    if (!isTauri) return;
    try {
      const platform = await invoke('get_platform');
      if (typeof platform === 'string') {
        const next = platform.toLowerCase() === 'macos';
        if (next !== isMac) {
          isMac = next;
          applyPlatformUI();
        }
      }
    } catch {
      /* ignore when backend does not provide get_platform */
    }
  }

  const $ = (id) => document.getElementById(id);
  const LANE_COLORS = ['#58a6ff', '#a371f7', '#d29922', '#3fb950', '#f778ba'];
  const ROW_H = 26;
  const LANE_W = 14;
  const PAGE = 400;
  const VIEW_KEY = 'sidegit.logview.v1';
  const KIND_LABEL = { local: 'ローカル', remote: 'リモート', tag: 'タグ' };
  const METHOD_FLAG = { merge: '', 'no-ff': ' --no-ff', 'ff-only': ' --ff-only', squash: ' --squash' };
  const OP_LABEL = { merge: 'マージ', rebase: 'リベース', 'cherry-pick': 'チェリーピック', revert: 'revert' };

  const state = {
    repo: '',
    repoName: '',
    refs: [],
    head: '',
    headBranch: null,
    focusRef: null, // 一時的にこの ref だけの履歴を表示
    commits: [],
    limit: PAGE,
    logState: 'idle', // 'loading' | 'ready' | 'error'
    logError: '',
    changes: [],
    hidden: new Set(), // グラフに出さないブランチ (完全な ref 名)
    picked: [], // Ctrl+クリックで比較対象に選んだブランチ名
    anchor: null,
    revision: null,
    selected: null, // 'WT' またはコミットハッシュ
    search: '',
    author: '',
    mode: 'history', // 'history' | 'map' | 'compare'
    dateOrder: false, // 最後に要求した履歴の並び (マップは新しい順)
    mapExpanded: new Set(), // マップでコミットを開いているブランチ
    scrollAfterLoad: false, // 並びを読み直した後に、選んだ行まで移動する
    mapAll: false, // マップで未統合のブランチをすべて並べる
    cardOpen: false, // マップでコミットのカードを開いている
    pr: { status: 'idle', data: null, error: '', at: 0 }, // マップの PR 一覧
    mapMerges: new Set(), // PR のマージでできた可能性があるコミット
    prOpen: null, // カードを開いている PR の番号
    base: '',
    compare: '',
    method: 'no-ff',
    cmp: null,
    cmpState: 'idle',
    cmpError: '',
    diffKey: null,
    diffMode: loadSettings().diffMode === 'split' ? 'split' : 'unified',
    // リポジトリを往復しても元の Git 操作が終わるまで二重実行を防ぐ。
    operations: new Map(),
    get busy() { return this.operations.has(this.repo); },
    dirty: false,
    // Tauri ではウィンドウを起動時に隠したまま作るため、初めて開かれるまで何も読み込まない
    shown: !isTauri,
  };
  // 読み込んだ履歴から作る索引
  let graph = { byHash: new Map(), children: new Map(), headAncestors: new Set(), refsAt: new Map() };
  const detailCache = new Map();
  const prCache = new Map(); // PR のカード用。一覧を読み直した後は、表示したまま取り直す
  let prSeq = 0;
  let prDetailSeq = 0;
  const cardCache = new Map(); // マップのカード用。行数を含むため detailCache とは別に持つ
  let loadSeq = 0;
  let cmpSeq = 0;
  let detailSeq = 0;
  let diffSeq = 0;
  let repoVersion = 0;
  let cancelDialog = null;

  // ------------------------------------------------------------------ ユーティリティ
  const short = (h) => (h ? h.slice(0, 7) : '');
  const isHash = (s) => /^[0-9a-f]{7,64}$/i.test(s || '');
  const refByName = (name) => state.refs.find((r) => r.name === name);
  // git に渡す文字列: ブランチ・タグは完全な ref 名、コミットはハッシュのまま
  const revOf = (name) => (refByName(name) ? refByName(name).refname : name);
  const displayOf = (name) => (isHash(name) && !refByName(name) ? short(name) : name);
  const basename = (p) => String(p).replace(/\//g, '\\').split('\\').filter(Boolean).pop() || p;

  function fmtDate(ts) {
    const d = new Date(ts * 1000);
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}/${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }

  function loadView() {
    try {
      const all = JSON.parse(localStorage.getItem(VIEW_KEY) || '{}');
      return all[state.repo] || {};
    } catch {
      return {};
    }
  }
  function saveView(patch) {
    try {
      const all = JSON.parse(localStorage.getItem(VIEW_KEY) || '{}');
      all[state.repo] = Object.assign(all[state.repo] || {}, patch);
      localStorage.setItem(VIEW_KEY, JSON.stringify(all));
    } catch {
      /* 保存できなくても表示は続ける */
    }
  }

  let toastTimer;
  function toast(msg, kind = 'info') {
    document.querySelector('.lv-toast')?.remove();
    const t = document.createElement('div');
    t.className = `lv-toast ${kind === 'error' ? 'error' : ''}`;
    t.textContent = msg;
    t.setAttribute('role', 'status');
    document.body.appendChild(t);
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.remove(), kind === 'error' ? 8000 : 3000);
  }
  const errText = (e) => String(e && e.message ? e.message : e).replace(/^(CONFLICT|UNMERGED):/, '');

  // ------------------------------------------------------------------ ダイアログ
  function dialog({ title, message = '', code = '', input = null, buttons }) {
    closeMenu();
    cancelDialog?.();
    return new Promise((resolve) => {
      const ov = document.createElement('div');
      ov.className = 'lv-overlay';
      ov.innerHTML = `<div class="lv-dialog" role="dialog" aria-modal="true" aria-label="${esc(title)}">
        <h2>${esc(title)}</h2>
        ${message ? `<p>${esc(message)}</p>` : ''}
        ${code ? `<code>${esc(code)}</code>` : ''}
        ${input ? `<input class="lv-input" type="text" spellcheck="false" autocomplete="off" placeholder="${esc(input.placeholder || '')}" value="${esc(input.value || '')}">` : ''}
        <div class="actions">${buttons.map((b, i) => `<button type="button" data-i="${i}" class="${b.primary ? `lv-primary ${b.danger ? 'danger' : ''}` : 'lv-secondary'}">${esc(b.label)}</button>`).join('')}</div>
      </div>`;
      document.body.appendChild(ov);
      const field = ov.querySelector('input');
      const finish = (b) => {
        cancelDialog = null;
        ov.remove();
        document.removeEventListener('keydown', onKey, true);
        if (!b) return resolve(input ? null : undefined);
        if (input) return resolve(b.value === undefined ? null : field.value.trim() || null);
        resolve(b.value);
      };
      const cancel = buttons.find((b) => b.cancel) || null;
      cancelDialog = () => finish(cancel);
      const primary = buttons.find((b) => b.primary) || null;
      function onKey(e) {
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(cancel); }
        // ボタン上の Enter はブラウザーに任せ、選択中のボタンを確定する。
        else if (e.key === 'Enter' && primary && field && document.activeElement === field && !e.isComposing) {
          e.preventDefault(); e.stopPropagation(); finish(primary);
        }
      }
      document.addEventListener('keydown', onKey, true);
      ov.addEventListener('click', (e) => {
        if (e.target === ov) return finish(cancel);
        const i = e.target.closest('[data-i]')?.dataset.i;
        if (i != null) finish(buttons[i]);
      });
      const safeDefault = primary?.danger && cancel ? ov.querySelector(`[data-i="${buttons.indexOf(cancel)}"]`) : null;
      (field || safeDefault || ov.querySelector('.lv-primary') || ov.querySelector('button')).focus();
      if (field) field.select();
    });
  }
  const confirmDlg = (title, message, okLabel, { danger = false, code = '' } = {}) =>
    dialog({ title, message, code, buttons: [{ label: 'キャンセル', value: false, cancel: true }, { label: okLabel, value: true, primary: true, danger }] }).then(Boolean);
  const promptDlg = (title, message, value = '', placeholder = '') =>
    dialog({ title, message, input: { value, placeholder }, buttons: [{ label: 'キャンセル', cancel: true }, { label: 'OK', value: true, primary: true }] });

  // ------------------------------------------------------------------ 読み込み
  function visibleRefArg() {
    if (!state.refs.some((r) => state.hidden.has(r.refname))) return [];
    const shown = state.refs.filter((r) => !state.hidden.has(r.refname)).map((r) => r.refname);
    return shown.length ? shown : ['HEAD'];
  }

  function buildGraph() {
    const byHash = new Map(state.commits.map((c) => [c.hash, c]));
    const children = new Map();
    for (const c of state.commits) for (const p of c.parents) {
      if (!children.has(p)) children.set(p, []);
      children.get(p).push(c.hash);
    }
    const headAncestors = new Set();
    const stack = state.head ? [state.head] : [];
    while (stack.length) {
      const h = stack.pop();
      if (headAncestors.has(h) || !byHash.has(h)) continue;
      headAncestors.add(h);
      stack.push(...byHash.get(h).parents);
    }
    const refsAt = new Map();
    for (const r of state.refs) {
      if (!refsAt.has(r.target)) refsAt.set(r.target, []);
      refsAt.get(r.target).push(r);
    }
    graph = { byHash, children, headAncestors, refsAt };
  }

  async function loadAll({ jumpRef = null } = {}) {
    let select = null;
    if (!state.repo) {
      state.logState = 'idle';
      renderAll();
      return;
    }
    const seq = ++loadSeq;
    state.dateOrder = state.mode === 'map';
    state.logState = 'loading';
    if (!state.commits.length) renderHistory();
    try {
      const repoPath = state.repo;
      const [refs, status] = await Promise.all([
        invoke('lv_list_refs', { repoPath }),
        invoke('get_repo_status', { repoPath }).catch(() => null),
      ]);
      if (seq !== loadSeq) return;
      state.refs = refs.refs || [];
      if (state.headBranch !== refs.headBranch || !state.refs.some(r => r.refname === state.focusRef)) state.focusRef = null;
      select = state.refs.find(r => r.refname === jumpRef)?.target;
      state.head = refs.head || '';
      state.headBranch = refs.headBranch || null;
      state.changes = (status && status.changes) || [];
      state.repoName = (status && status.repoName) || basename(state.repo);
      const readLog = () => invoke('lv_get_log', {
        repoPath, refs: state.focusRef ? [state.focusRef] : visibleRefArg(),
        includeHead: !state.focusRef, limit: state.limit, dateOrder: state.dateOrder,
      });
      let commits = await readLog();
      if (seq !== loadSeq) return;
      if (select && !state.focusRef && !commits.some(c => c.hash === select)) {
        state.focusRef = jumpRef;
        commits = await readLog();
      }
      if (seq !== loadSeq) return;
      state.commits = commits || [];
      state.logState = 'ready';
      state.logError = '';
      detailCache.clear();
    } catch (e) {
      if (seq !== loadSeq) return;
      state.logState = 'error';
      state.logError = errText(e);
    }
    buildGraph();
    const valid = (h) => (h === 'WT' ? !state.focusRef && state.changes.length > 0 : graph.byHash.has(h));
    if (select || !valid(state.selected) || (state.anchor && !valid(state.anchor))) {
      if (state.revision) closeDiff();
      state.anchor = state.revision = null;
    }
    if (!valid(state.selected)) state.cardOpen = false;
    if (select && valid(select)) state.selected = select;
    else if (!valid(state.selected)) state.selected = valid('WT') ? 'WT' : valid(state.head) ? state.head : state.commits[0]?.hash || null;
    if (!state.base || (!refByName(state.base) && !isHash(state.base))) state.base = state.headBranch || '';
    renderAll();
    if (select || state.scrollAfterLoad) scrollToSelected();
    state.scrollAfterLoad = false;
    loadPrs();
    if (state.mode === 'compare') loadCompare();
  }

  // ------------------------------------------------------------------ ブランチ一覧
  function renderSide() {
    const allOn = !state.focusRef && !state.refs.some((r) => state.hidden.has(r.refname));
    const noneOn = !state.focusRef && state.refs.length > 0 && state.refs.every((r) => state.hidden.has(r.refname));
    let html = `<div class="lv-side-tools">
      <button type="button" class="lv-chip ${allOn ? 'on' : ''}" data-preset="all">すべて表示</button>
      <button type="button" class="lv-chip ${noneOn ? 'on' : ''}" data-preset="head">現在のブランチのみ</button>
      <button type="button" class="lv-chip" data-preset="local">ローカルのみ</button>
      ${state.focusRef ? '<button type="button" class="lv-chip" data-preset="restore">元の表示に戻す</button>' : ''}
    </div>`;
    for (const kind of ['local', 'remote', 'tag']) {
      const list = state.refs.filter((r) => r.kind === kind);
      if (!list.length && kind !== 'local') continue;
      html += `<div class="lv-group"><h3><span>${KIND_LABEL[kind]}</span><span>${list.length}</span></h3>`;
      for (const r of list) {
        const ab = r.kind === 'local' && (r.ahead || r.behind)
          ? `<span class="ab" title="上流 ${esc(r.upstream || '')} との差">${r.ahead ? `<span class="up">↑${r.ahead}</span>` : ''}${r.behind ? ` <span class="down">↓${r.behind}</span>` : ''}</span>` : '';
        const gone = r.gone ? '<span class="gone" title="上流ブランチが削除されています">gone</span>' : '';
        html += `<div class="lv-br ${r.isHead ? 'current' : ''} ${state.picked.includes(r.name) ? 'picked' : ''}" data-ref="${esc(r.name)}"
            title="クリック: そのコミットへ移動 / ${modClick()}: 比較対象に選ぶ / ダブルクリック: チェックアウト / 右クリック: 操作">
          <input type="checkbox" ${(state.focusRef ? state.focusRef !== r.refname : state.hidden.has(r.refname)) ? '' : 'checked'} data-toggle="${esc(r.refname)}" title="グラフに表示" aria-label="${esc(r.name)} をグラフに表示">
          ${r.isHead ? '<span class="head-dot" title="現在のブランチ (HEAD)"></span>' : ''}
          <span class="name" title="${esc(r.name)}&#10;クリックで先端へ移動 / ダブルクリックでチェックアウト">${esc(r.name)}</span>${ab}${gone}
          <button type="button" class="lv-chip ${state.focusRef === r.refname ? 'on' : ''}" data-history="${esc(r.refname)}" aria-label="${esc(r.name)} の履歴のみ表示" title="${esc(r.name)} の履歴のみ表示（チェックアウトしません）">履歴</button></div>`;
      }
      html += '</div>';
    }
    if (state.picked.length) {
      html += `<div class="lv-pick">${state.picked.map((n) => esc(n)).join(' と ')}${state.picked.length < 2 ? `<br>(もう 1 つを ${modClick()})` : ''}
        ${state.picked.length === 2 ? '<button type="button" id="lvPickedCompare">この 2 つを比較 →</button>' : ''}</div>`;
    }
    html += `<div class="lv-side-hint">名前をクリックで先端へ移動<br>「履歴」でそのブランチだけを表示<br>チェックで表示するブランチを絞り込み<br>${modClick()}で 2 つ選ぶと比較</div>`;
    $('lvSide').innerHTML = html;
  }

  function showRefHistory(refname) {
    if (state.mode !== 'history') setMode('history');
    closeDiff();
    state.focusRef = refname;
    state.limit = PAGE;
    loadAll({ jumpRef: refname });
  }

  function setHidden(next) {
    state.focusRef = null;
    state.hidden = next;
    saveView({ hidden: [...next] });
    loadAll();
  }

  $('lvSide').addEventListener('click', (e) => {
    const preset = e.target.closest('[data-preset]')?.dataset.preset;
    if (preset) {
      const all = state.refs.map((r) => r.refname);
      if (preset === 'restore') {
        state.focusRef = null;
        loadAll();
      } else if (preset === 'all') setHidden(new Set());
      else if (preset === 'head') setHidden(new Set(all));
      else setHidden(new Set(state.refs.filter((r) => r.kind !== 'local').map((r) => r.refname)));
      return;
    }
    if (e.target.id === 'lvPickedCompare') {
      const [a, b] = state.picked;
      state.picked = [];
      renderSide();
      // 現在のブランチを含むならそれをマージ先にする
      if (b === state.headBranch) openCompare(b, a);
      else openCompare(a, b);
      return;
    }
    if (e.target.dataset.history) return showRefHistory(e.target.dataset.history);
    const t = e.target.dataset.toggle;
    if (t) {
      const next = state.focusRef
        ? new Set(state.refs.map(r => r.refname).filter(ref => ref !== state.focusRef))
        : new Set(state.hidden);
      if (next.has(t)) next.delete(t); else next.add(t);
      setHidden(next);
      return;
    }
    const row = e.target.closest('[data-ref]');
    if (!row) return;
    const name = row.dataset.ref;
    if (e.ctrlKey || e.metaKey) return togglePick(name);
    const refname = row.querySelector('[data-toggle]').dataset.toggle;
    const r = state.refs.find(ref => ref.refname === refname);
    if (!r) return;
    if (state.mode === 'compare') setMode('history');
    if (state.focusRef) {
      if (state.focusRef === r.refname && graph.byHash.has(r.target)) return selectCommit(r.target, true);
      return showRefHistory(r.refname);
    }
    if (state.hidden.delete(r.refname)) {
      saveView({ hidden: [...state.hidden] });
      loadAll({ jumpRef: r.refname });
    } else if (state.logState === 'loading') {
      loadAll({ jumpRef: r.refname });
    } else if (!graph.byHash.has(r.target)) {
      showRefHistory(r.refname);
    } else {
      selectCommit(r.target, true);
    }
  });
  $('lvSide').addEventListener('dblclick', (e) => {
    const row = e.target.closest('[data-ref]');
    if (row && !e.target.closest('input, button')) checkoutRef(row.dataset.ref);
  });
  $('lvSide').addEventListener('contextmenu', (e) => {
    const row = e.target.closest('[data-ref]');
    if (!row) return;
    e.preventDefault();
    openMenu(e, refMenu(row.dataset.ref));
  });

  function togglePick(name) {
    state.picked = state.picked.includes(name) ? state.picked.filter((n) => n !== name) : [...state.picked, name].slice(-2);
    renderSide();
  }

  // ------------------------------------------------------------------ 履歴 (グラフ付きの表)
  function rowsForView() {
    const list = state.commits.slice();
    if (!state.focusRef && state.changes.length) {
      list.unshift({ hash: 'WT', parents: state.head && graph.byHash.has(state.head) ? [state.head] : [], subject: `未コミットの変更 (${state.changes.length})`, author: '*', timestamp: 0 });
    }
    return list;
  }

  // トポロジカル順のまま各コミットにレーンを割り当て、親への線 (どのレーンを通るか) を求める
  function layout(list) {
    const inSet = new Set(list.map((c) => c.hash));
    const lanes = [];
    const pos = new Map();
    const edges = [];
    let maxLane = 0;
    const free = () => {
      let i = lanes.indexOf(null);
      if (i < 0) { i = lanes.length; lanes.push(null); }
      return i;
    };
    list.forEach((c, row) => {
      let idx = lanes.indexOf(c.hash);
      if (idx < 0) idx = free();
      for (let i = 0; i < lanes.length; i++) if (lanes[i] === c.hash) lanes[i] = null;
      pos.set(c.hash, { row, lane: idx });
      c.parents.forEach((p, k) => {
        if (!inSet.has(p)) return;
        let L = lanes.indexOf(p);
        if (L < 0) {
          L = k === 0 && lanes[idx] === null ? idx : free();
          lanes[L] = p;
        }
        edges.push({ from: c.hash, to: p, lane: L, dashed: c.hash === 'WT' });
      });
      maxLane = Math.max(maxLane, idx, lanes.length - 1);
      while (lanes.length && lanes[lanes.length - 1] === null) lanes.pop();
    });
    return { pos, edges, laneCount: maxLane + 1 };
  }

  function graphSvg(list, pos, edges, width) {
    const x = (l) => 10 + l * LANE_W;
    const y = (r) => r * ROW_H + ROW_H / 2;
    const color = (l) => LANE_COLORS[l % LANE_COLORS.length];
    let svg = `<svg class="lv-graph" width="${width}" height="${list.length * ROW_H}" aria-hidden="true">`;
    for (const e of edges) {
      const a = pos.get(e.from);
      const b = pos.get(e.to);
      const L = e.lane;
      let d = `M${x(a.lane)} ${y(a.row)}`;
      if (b.row === a.row + 1 && a.lane !== L && b.lane !== L) {
        d += ` C${x(a.lane)} ${y(a.row) + ROW_H * 0.6} ${x(b.lane)} ${y(b.row) - ROW_H * 0.6} ${x(b.lane)} ${y(b.row)}`;
      } else {
        let curY = y(a.row);
        if (a.lane !== L) {
          d += ` C${x(a.lane)} ${y(a.row) + ROW_H * 0.6} ${x(L)} ${y(a.row) + ROW_H * 0.4} ${x(L)} ${y(a.row) + ROW_H}`;
          curY = y(a.row) + ROW_H;
        }
        if (b.lane !== L) {
          const endY = y(b.row) - ROW_H;
          if (endY > curY) d += ` L${x(L)} ${endY}`;
          d += ` C${x(L)} ${y(b.row) - ROW_H * 0.4} ${x(b.lane)} ${y(b.row) - ROW_H * 0.6} ${x(b.lane)} ${y(b.row)}`;
        } else {
          d += ` L${x(L)} ${y(b.row)}`;
        }
      }
      svg += `<path d="${d}" fill="none" stroke="${color(L)}" stroke-width="2"${e.dashed ? ' stroke-dasharray="3 3" opacity=".6"' : ''}/>`;
    }
    for (const c of list) {
      const p = pos.get(c.hash);
      const cx = x(p.lane);
      const cy = y(p.row);
      if (c.hash === 'WT') svg += `<circle cx="${cx}" cy="${cy}" r="4" fill="var(--bg)" stroke="${color(p.lane)}" stroke-width="2" stroke-dasharray="2 2"/>`;
      else if (c.parents.length > 1) svg += `<circle cx="${cx}" cy="${cy}" r="3.5" fill="var(--bg)" stroke="${color(p.lane)}" stroke-width="2"/>`;
      else if (c.hash === state.head) svg += `<circle cx="${cx}" cy="${cy}" r="5" fill="${color(p.lane)}" stroke="#fff" stroke-width="1.5"/>`;
      else svg += `<circle cx="${cx}" cy="${cy}" r="4" fill="${color(p.lane)}"/>`;
    }
    return `${svg}</svg>`;
  }

  function refBadges(hash) {
    let html = '';
    if (hash === state.head && !state.headBranch) html += '<span class="lv-ref detached" title="分離した HEAD">HEAD</span>';
    for (const r of graph.refsAt.get(hash) || []) {
      html += refBadge(r);
    }
    return html;
  }
  function refBadge(r) {
    return `<span class="lv-ref ${r.kind} ${r.isHead ? 'head' : ''}" data-refname="${esc(r.name)}" title="${esc(KIND_LABEL[r.kind])}: ${esc(r.name)} (右クリックで操作)">${r.kind === 'tag' ? '◆ ' : ''}${esc(r.name)}</span>`;
  }

  function matches(c) {
    if (c.hash === 'WT') return !state.search && !state.author;
    const q = state.search.trim().toLowerCase();
    return (!q || c.subject.toLowerCase().includes(q) || c.hash.startsWith(q)) && (!state.author || c.author === state.author);
  }

  function renderHistory() {
    const rowsEl = $('lvRows');
    if (!state.repo) {
      rowsEl.innerHTML = '<div class="lv-state">リポジトリが選ばれていません。<br>ミニ表示でリポジトリを選んでから開いてください。</div>';
      $('lvDetail').innerHTML = '';
      return;
    }
    if (state.logState === 'error') {
      ++detailSeq;
      $('lvDetail').replaceChildren();
      rowsEl.innerHTML = `<div class="lv-state error">履歴を読み込めませんでした\n${esc(state.logError)}</div>`;
      return;
    }
    if (state.logState === 'loading' && !state.commits.length) {
      rowsEl.innerHTML = '<div class="lv-state">読み込み中…</div>';
      return;
    }
    const list = rowsForView();
    if (!list.length) {
      rowsEl.innerHTML = '<div class="lv-state">コミットがまだありません。</div>';
      $('lvDetail').innerHTML = '';
      return;
    }
    if (state.mode === 'map') return renderMap(list);
    const { pos, edges, laneCount } = layout(list);
    const graphW = Math.max(60, laneCount * LANE_W + 16);
    $('lvHistory').style.setProperty('--lv-graph-w', `${graphW}px`);
    let html = graphSvg(list, pos, edges, graphW);
    for (const c of list) {
      const cls = ['lv-row', c.hash === 'WT' ? 'wt' : '', c.parents.length > 1 ? 'merge' : '', (state.selected === c.hash || state.anchor === c.hash) ? 'sel' : '', matches(c) ? '' : 'dim'].join(' ');
      html += `<div class="${cls}" data-hash="${c.hash}">
        <div></div>
        <div class="desc">${c.hash === 'WT' ? '' : refBadges(c.hash)}<span class="subj">${esc(c.subject)}</span></div>
        <div class="date">${c.timestamp ? fmtDate(c.timestamp) : ''}</div>
        <div class="author">${esc(c.author)}</div>
        <div class="hash">${c.hash === 'WT' ? '*' : short(c.hash)}</div></div>`;
    }
    rowsEl.innerHTML = html + moreButton();
    renderAuthors();
    renderDetail();
  }

  const moreButton = () => (state.commits.length >= state.limit
    ? `<div class="lv-more"><button type="button" class="lv-secondary" id="lvMore">さらに ${PAGE} 件読み込む</button></div>` : '');

  // ------------------------------------------------------------------ マップ (配置の計算は log-map.js)
  let mapSeen = { repo: '', hashes: new Set(), fresh: new Set(), at: 0 };

  const PR_FRESH = 60000; // 自動の再読み込みでは、この間は PR を問い合わせ直さない
  const PR_POLL = 120000;

  async function loadPrs(force = false) {
    if (state.mode !== 'map' || !state.repo || !state.shown || document.hidden) return;
    if (!force && (state.pr.status === 'loading' || Date.now() - state.pr.at < PR_FRESH)) return;
    const seq = ++prSeq;
    state.pr = { ...state.pr, status: 'loading', at: Date.now() };
    if (!state.pr.data && state.logState === 'ready') renderHistory();
    try {
      const data = await invoke('pr_list', { repoPath: state.repo });
      if (seq !== prSeq) return;
      state.pr = { status: 'ready', data, error: '', at: Date.now() };
      for (const entry of prCache.values()) entry.stale = true;
      if (!data.prs.some((p) => p.id === state.prOpen)) state.prOpen = null;
    } catch (e) {
      if (seq !== prSeq) return;
      state.pr = { ...state.pr, status: 'error', error: errText(e), at: Date.now() };
    }
    if (state.mode === 'map' && state.logState === 'ready') renderHistory();
  }

  function prNote() {
    const { status, data, error } = state.pr;
    if (status === 'error') return `<span class="bad" title="${esc(error)}">PR を更新できません: ${esc(error)}</span><button type="button" class="lv-chip" id="lvPrRetry">再試行</button>`;
    return status === 'loading' && !data ? 'PR を読み込み中…' : '';
  }

  function openPr(id) {
    state.cardOpen = false;
    state.prOpen = state.prOpen === id ? null : id;
    renderHistory();
  }

  /** fileKey: ファイルを押したときに開く差分の種類 (openFile の key の先頭) */
  function drawPrCard(card, pr, d, { fileKey, error = '' }) {
    const { avatar, ago, checks, review } = window.SideGitLogMap;
    const c = d?.checks || pr.checks;
    const sum = (key) => d.files.reduce((n, f) => n + (f[key] ?? 0), 0);
    const counted = d && d.files.some((f) => f.additions != null);
    const all = d && d.files.length === d.filesTotal;
    const bar = (f) => {
      const n = (f.additions || 0) + (f.deletions || 0);
      return n ? `<span class="lvm-bar" style="--w:${Math.max(4, Math.min(48, Math.round(Math.sqrt(n) * 4)))}px;--a:${Math.round((f.additions || 0) / n * 100)}%"></span>` : '';
    };
    const num = (f) => `${bar(f)}<span class="num">${f.additions == null ? '' : `<span class="p">+${f.additions}</span>`} ${f.deletions == null ? '' : `<span class="m">−${f.deletions}</span>`}</span>`;
    const attention = (c?.items || []).filter((i) => i.state !== 'passed');
    const when = (iso) => ago(Date.parse(iso) / 1000 || 0, new Date());
    const merged = pr.state === 'merged';
    card.classList.add('lvm-pr-card');
    card.setAttribute('aria-label', `PR #${pr.id}`);
    card.innerHTML = `<div class="lvm-card-head">${avatar(pr.author)}<b>${esc(pr.title)}</b><div class="lv-spacer"></div>
        <button type="button" class="lv-btn" data-copy="${esc(pr.url)}">URL をコピー</button><button type="button" class="lv-secondary" id="lvCardClose">閉じる</button></div>
      <div class="lvm-card-by">#${pr.id} · ${esc(pr.author)} · ${merged ? `<span class="merged">${when(pr.closedAt)}にマージ</span>` : `${when(pr.createdAt)}に作成`} · ${esc(pr.source)} → ${esc(pr.target)}${pr.draft ? ' · 下書き' : ''}${pr.conflict && !merged ? ' · <span class="bad">競合あり</span>' : ''}</div>
      ${error ? `<div class="lv-state error">${esc(error)}</div>` : !d ? '<div class="lvm-card-total">読み込み中…</div>' : `
      ${d.body ? `<pre>${esc(d.body)}</pre>` : ''}
      <div class="lvm-card-files">${d.files.map((f) => fileRow(`${fileKey}:${f.path}`, f.status, f.path, num(f))).join('') || '<div class="lv-empty">変更ファイルを表示できません</div>'}</div>
      ${all ? '' : `<div class="lv-empty">${d.filesTotal} 件中 ${d.files.length} 件を表示</div>`}
      <dl><dt>チェック</dt><dd>${c ? checks(c) || 'なし' : '取得できません'}</dd><dt>レビュー</dt><dd>${review(pr) || '—'}</dd>
        <dt>コミット</dt><dd>${d.commits ?? pr.commits ?? '—'}</dd><dt>行数</dt><dd>${counted ? `<span class="lv-added">+${sum('additions')}</span> <span class="lv-deleted">−${sum('deletions')}</span>${all ? '' : ' (表示分)'}` : '—'}</dd></dl>
      ${attention.length ? `<ul>${attention.map((i) => `<li class="${i.state === 'failed' ? 'bad' : ''}">${i.state === 'failed' ? '✕' : '…'} ${esc(i.name)}</li>`).join('')}</ul>` : ''}
      ${d.notes.map((n) => `<div class="lv-empty">${esc(n)}</div>`).join('')}`}`;
    markActiveFile();
  }

  async function renderPrCard() {
    const seq = ++prDetailSeq;
    const row = state.prOpen !== null && $('lvRows').querySelector(`[data-pr="${state.prOpen}"]`);
    if (!row) return;
    const pr = state.pr.data.prs.find((p) => p.id === state.prOpen);
    const card = document.createElement('div');
    card.className = 'lvm-card';
    card.setAttribute('role', 'region');
    card.style.top = `${row.offsetTop + 4}px`;
    $('lvRows').append(card);
    const draw = (d, error = '') => drawPrCard(card, pr, d, { fileKey: `p:${pr.id}`, error });
    const cached = prCache.get(pr.id);
    draw(cached?.detail || null);
    if (cached && !cached.stale) return;
    try {
      const d = await invoke('pr_detail', { repoPath: state.repo, id: pr.id });
      if (seq !== prDetailSeq) return;
      prCache.set(pr.id, { detail: d });
      draw(d);
    } catch (e) {
      if (seq === prDetailSeq && !cached) draw(null, errText(e));
    }
  }

  function openPrFile(path, key) {
    const pr = state.pr.data?.prs.find((p) => p.id === state.prOpen);
    const base = pr && state.refs.find((r) => r.kind === 'remote' && r.name === `${state.pr.data.remote}/${pr.target}`);
    if (!base || !graph.byHash.has(pr.head)) return toast('差分を開くには、この PR のコミットが表示中の履歴に必要です。Fetch するか、ブランチの表示を確認してください');
    openDiff(key, () => invoke('lv_compare_file_diff', { repoPath: state.repo, base: base.refname, compare: pr.head, filePath: path, ...wsArg() }));
  }

  function renderMap(list) {
    const { data } = state.pr;
    const focus = state.refs.find((r) => r.refname === state.focusRef);
    const note = prNote();
    const nowTop = () => $('lvRows').querySelector('.lvm-now')?.offsetTop;
    const before = nowTop();
    const view = loadView();
    const model = window.SideGitLogMap.build({
      seen: view.mapSeen || null, expanded: state.mapExpanded, knowsMe: Boolean(data?.knowsMe),
      // 1 つのブランチだけを見ているときは、そのブランチの PR に絞る
      prs: data?.provider ? data.prs.filter((p) => !focus || focus.name === p.source || focus.name.endsWith(`/${p.source}`)) : null,
      note,
      list, refs: state.refs, head: state.head, headBranch: state.headBranch,
      truncated: state.commits.length >= state.limit, showAll: state.mapAll,
    });
    // 表示中に増えたコミットだけを目立たせる (初回や追加読み込みでは動かさない)
    const added = mapSeen.repo === state.repo ? list.filter((c) => c.hash !== 'WT' && !mapSeen.hashes.has(c.hash)) : [];
    const same = mapSeen.repo === state.repo && !added.length;
    const fresh = same ? mapSeen.fresh : new Set(added.length <= 20 ? added.map((c) => c.hash) : []);
    mapSeen = { repo: state.repo, hashes: new Set(list.map((c) => c.hash)), fresh, at: same ? mapSeen.at : Date.now() };
    // PR が後から届いて描き直しても、強調の動きを最初からやり直さない
    $('lvRows').style.setProperty('--fresh-delay', `${mapSeen.at - Date.now()}ms`);
    const { html, width } = window.SideGitLogMap.render(model, {
      rowClass: (c, all) => [!all && (state.cardOpen && state.selected === c.hash || state.anchor === c.hash) ? 'sel' : '', (all || [c.hash]).some((h) => fresh.has(h.hash || h)) ? 'fresh' : ''].join(' '),
      badge: refBadge, note, openPr: state.prOpen, prMore: !focus && Boolean(data && (data.more || data.total > data.prs.length)),
    });
    $('lvHistory').style.setProperty('--lvm-graph-w', `${width}px`);
    state.mapTrunk = model.trunk?.ref || '';
    state.mapMerges = data?.provider ? model.merges : new Set();
    $('lvRows').innerHTML = html;
    $('lvRows').classList.toggle('pr-open', state.prOpen !== null);
    // PR が後から増減しても、読んでいるコミットの位置をずらさない
    if (before !== undefined && $('lvBody').scrollTop > before) $('lvBody').scrollTop += nowTop() - before;
    renderAuthors();
    renderDetail();
    renderPrCard();
  }

  // 確認した時点の各ブランチの先端を覚え、次からはそこから増えた分を分けて出す。押し間違いに備えて1つ前も残す
  function markSeen() {
    const last = loadView().mapSeen;
    setSeen({ prev: last ? { tips: last.tips, at: last.at } : null, tips: [...new Set([state.head, ...state.refs.map((r) => r.target)])].filter(Boolean), at: Math.floor(Date.now() / 1000) });
  }

  function setSeen(mapSeen) {
    saveView({ mapSeen });
    state.mapExpanded.clear();
    state.cardOpen = false;
    renderHistory();
  }

  function closeCard() {
    if (state.prOpen !== null) return openPr(state.prOpen);
    state.cardOpen = false;
    ++detailSeq;
    $('lvRows').querySelector('.lvm-card')?.remove();
    for (const row of $('lvRows').querySelectorAll('.lv-row.sel')) row.classList.toggle('sel', row.dataset.hash === state.anchor);
  }

  async function renderCard(seq) {
    $('lvRows').querySelector('.lvm-card')?.remove();
    const row = state.cardOpen && $('lvRows').querySelector(`.lv-row[data-hash="${state.selected}"]`);
    if (!row) return;
    const hash = state.selected;
    const card = document.createElement('div');
    card.className = 'lvm-card';
    card.setAttribute('role', 'region');
    card.setAttribute('aria-label', 'コミットの内容');
    $('lvRows').append(card);
    // 下に収まらず上に余裕があるときは、行の上に出す
    const place = () => {
      const body = $('lvBody');
      const below = row.offsetTop + row.offsetHeight;
      const up = below + card.offsetHeight > body.scrollTop + body.clientHeight && row.offsetTop - card.offsetHeight >= body.scrollTop;
      card.style.top = `${up ? row.offsetTop - card.offsetHeight : below}px`;
    };
    const count = (v, sign, cls) => (v == null ? '' : `<span class="${cls}">${sign}${v}</span>`);
    const draw = (body, files, note = '') => {
      const c = graph.byHash.get(hash);
      const counted = files && files.some((f) => f.additions != null || f.deletions != null);
      const sum = (key) => files.reduce((n, f) => n + (f[key] ?? 0), 0);
      card.innerHTML = `<div class="lvm-card-head">${c ? `${window.SideGitLogMap.avatar(c.author)}<b>${esc(c.author)}</b><span>${window.SideGitLogMap.ago(c.timestamp, new Date())}</span><span class="mono" title="${esc(hash)}">${short(hash)}</span>` : '<b>未コミットの変更</b>'}
          <div class="lv-spacer"></div><button type="button" class="lv-btn icon" id="lvCardClose" title="閉じる (Esc)" aria-label="閉じる">×</button></div>
        <div class="lvm-card-subject">${esc(c ? c.subject : 'コミットはミニ表示から行います。')}</div>
        ${body ? `<pre>${esc(body)}</pre>` : ''}
        <div class="lvm-card-total">${files ? `${files.length} ファイルを変更${c && c.parents.length > 1 ? ' (最初の親との差分)' : ''}${counted ? ` ${count(sum('additions'), '+', 'lv-added')} ${count(sum('deletions'), '−', 'lv-deleted')}` : ''}` : (note ? esc(note) : '読み込み中…')}</div>
        ${files ? `<div class="lvm-card-files">${files.map((f) => fileRow(f.key, f.status, f.path, `<span class="num">${count(f.additions, '+', 'p')} ${count(f.deletions, '−', 'm')}</span>`)).join('')}</div>` : ''}`;
      place();
    };
    if (hash === 'WT') {
      return draw('', state.changes.map((c) => {
        const st = c.workStatus && c.workStatus !== '.' ? c.workStatus : c.indexStatus;
        return { key: `w:${c.path}`, status: st === '?' ? 'U' : st, path: c.path };
      }));
    }
    const repoPath = state.repo;
    // マージでできたコミットなら、読み込めしだい PR の内容に切り替える
    const showPr = async (entry) => {
      const known = entry.pr;
      if (known) {
        drawPrCard(card, known.pr, known, { fileKey: `c:${hash}` });
        place();
      }
      if (known === null || (known && !known.checks?.pending) || !state.mapMerges.has(hash)) return;
      if (!known) card.querySelector('.lvm-card-total').insertAdjacentHTML('beforeend', '<span class="lvm-pr-note">PR を確認中…</span>');
      try {
        const found = await invoke('pr_for_commit', { repoPath, hash });
        if (repoPath === state.repo) entry.pr = found;
        if (seq !== detailSeq) return;
        if (found) {
          drawPrCard(card, found.pr, found, { fileKey: `c:${hash}` });
          place();
        } else card.querySelector('.lvm-pr-note')?.remove();
      } catch (e) {
        const el = seq === detailSeq && card.querySelector('.lvm-pr-note');
        if (el) {
          el.textContent = `PR を読み取れません: ${errText(e)}`;
          place();
        }
      }
    };
    const cached = cardCache.get(hash);
    if (cached) {
      draw(cached.body, cached.files);
      return showPr(cached);
    }
    draw('', null);
    const parent = graph.byHash.get(hash).parents[0];
    try {
      const [detail, files] = await Promise.all([
        invoke('get_commit_detail', { repoPath, hash }),
        // 最初のコミットには比べる親がないため、行数なしの一覧を使う
        parent ? invoke('lv_revision_files', { repoPath, from: parent, to: hash }) : invoke('get_commit_files', { repoPath, hash }),
      ]);
      if (seq !== detailSeq) return;
      const entry = { body: detail?.body || '', files: (files || []).map((f) => ({ ...f, key: `c:${hash}:${f.path}` })) };
      cardCache.set(hash, entry);
      draw(entry.body, entry.files);
      showPr(entry);
    } catch (e) {
      if (seq === detailSeq) draw('', null, errText(e));
    }
  }

  // 開いたままにしても現在時刻の線が古くならないようにする
  setInterval(() => {
    const el = $('lvMapNow');
    if (el) el.textContent = window.SideGitLogMap.clock(new Date());
    if (Date.now() - state.pr.at > PR_POLL && state.pr.status !== 'loading') loadPrs(true);
  }, 10000);

  function renderAuthors() {
    const sel = $('lvAuthor');
    const authors = [...new Set(state.commits.map((c) => c.author))].sort((a, b) => a.localeCompare(b, 'ja'));
    const cur = state.author;
    sel.innerHTML = `<option value="">作者: すべて</option>${authors.map((a) => `<option ${a === cur ? 'selected' : ''}>${esc(a)}</option>`).join('')}`;
  }

  function applyFilter() {
    for (const row of $('lvRows').querySelectorAll('.lv-row')) {
      const c = row.dataset.hash === 'WT' ? { hash: 'WT' } : graph.byHash.get(row.dataset.hash);
      row.classList.toggle('dim', !c || !matches(c));
    }
  }

  function selectCommit(hash, scroll = false, extend = false) {
    if (!hash) return;
    if (hash !== 'WT' && !graph.byHash.has(hash)) {
      toast('そのコミットは表示中の履歴にありません (ブランチの表示や読み込み件数を確認してください)');
      return;
    }
    // マップは新着しか並べないため、出ていないコミットは履歴で開く
    if (state.mode === 'map' && !$('lvRows').querySelector(`.lv-row[data-hash="${hash}"]`)) {
      state.scrollAfterLoad = true;
      setMode('history');
    }
    if (state.revision || extend) closeDiff();
    state.revision = null;
    if (extend && hash !== 'WT' && state.selected && state.selected !== 'WT') {
      if (hash === state.anchor || hash === state.selected) {
        if (hash === state.anchor) hash = state.selected;
        else if (state.anchor) hash = state.anchor;
        state.anchor = null;
      } else {
        state.anchor = state.selected;
      }
    } else {
      state.anchor = null;
    }
    state.selected = hash;
    state.cardOpen = !state.anchor;
    if (state.prOpen !== null) {
      state.prOpen = null;
      renderHistory();
    }
    for (const row of $('lvRows').querySelectorAll('.lv-row')) row.classList.toggle('sel', row.dataset.hash === hash || row.dataset.hash === state.anchor);
    renderDetail();
    if (scroll) scrollToSelected();
  }
  function scrollToSelected() {
    $('lvRows').querySelector(`.lv-row[data-hash="${state.selected}"]`)?.scrollIntoView({ block: 'nearest' });
  }

  $('lvRows').addEventListener('click', (e) => {
    if (e.target.id === 'lvMore') {
      state.limit += PAGE;
      loadAll();
      return;
    }
    const ref = e.target.closest('[data-refname]');
    if (ref && (e.ctrlKey || e.metaKey)) return togglePick(ref.dataset.refname);
    if (e.target.id === 'lvMapAll') {
      state.mapAll = !state.mapAll;
      return renderHistory();
    }
    if (e.target.id === 'lvCardClose') return closeCard();
    if (e.target.id === 'lvPrRetry') return loadPrs(true);
    if (e.target.id === 'lvMapSeen') return markSeen();
    if (e.target.id === 'lvMapUnseen') return setSeen(loadView().mapSeen?.prev || null);
    if (e.target.id === 'lvMapHistory') return setMode('history');
    const news = e.target.closest('[data-news]');
    if (news) {
      const { news: key } = news.dataset;
      if (!state.mapExpanded.delete(key)) state.mapExpanded.add(key);
      state.cardOpen = false;
      renderHistory();
      [...$('lvRows').querySelectorAll('[data-news]')].find((el) => el.dataset.news === key)?.querySelector('button').focus({ preventScroll: true });
      return;
    }
    if (e.target.dataset.copy) return copy(e.target.dataset.copy);
    const pr = e.target.closest('[data-pr]');
    if (pr) return openPr(Number(pr.dataset.pr));
    const compare = e.target.closest('[data-compare]');
    if (compare) return openCompare(state.mapTrunk, compare.dataset.compare);
    const file = e.target.closest('.lv-file');
    if (file) return openFile(file);
    const tip = e.target.closest('[data-tip]');
    if (tip) return selectCommit(tip.dataset.tip, true);
    const row = e.target.closest('.lv-row');
    if (state.mode === 'map' && state.cardOpen && row?.dataset.hash === state.selected && !e.ctrlKey && !e.metaKey) return closeCard();
    if (row) selectCommit(row.dataset.hash, false, e.ctrlKey || e.metaKey);
  });
  $('lvRows').addEventListener('dblclick', (e) => {
    const ref = e.target.closest('[data-refname]');
    if (ref) checkoutRef(ref.dataset.refname);
  });
  $('lvRows').addEventListener('contextmenu', (e) => {
    const ref = e.target.closest('[data-refname]');
    const row = e.target.closest('.lv-row');
    if (!ref && !row) return;
    e.preventDefault();
    if (state.anchor && row && [state.anchor, state.selected].includes(row.dataset.hash)) {
      // 履歴は新しい順。クリック順によらず下の行から上の行へ比較する。
      const [to, from] = state.commits.filter(c => c.hash === state.anchor || c.hash === state.selected);
      return openMenu(e, [
        { h: `${short(from.hash)} → ${short(to.hash)}` },
        { label: 'リビジョンの比較', action: () => compareRevisions(from.hash, to.hash) },
      ]);
    }
    if (ref) return openMenu(e, refMenu(ref.dataset.refname));
    selectCommit(row.dataset.hash);
    openMenu(e, row.dataset.hash === 'WT' ? worktreeMenu() : commitMenu(row.dataset.hash));
  });

  // ------------------------------------------------------------------ 詳細 (下段)
  function containingRefs(hash) {
    const desc = new Set([hash]);
    const stack = [hash];
    while (stack.length) {
      const h = stack.pop();
      for (const ch of graph.children.get(h) || []) if (!desc.has(ch)) { desc.add(ch); stack.push(ch); }
    }
    return state.refs.filter((r) => r.kind !== 'tag' && desc.has(r.target));
  }

  function fileRow(key, st, path, extra = '') {
    const active = state.diffKey === key ? 'active' : '';
    return `<div class="lv-file ${active}" data-key="${esc(key)}" data-path="${esc(path)}" title="${esc(path)}">
      <span class="st ${esc(st)}">${esc(st)}</span><span class="path"><bdi>${esc(path)}</bdi></span>${extra}</div>`;
  }

  function compareRevisions(from, to = null) {
    closeDiff();
    state.revision = { from, to };
    renderDetail();
  }

  const revisionActions = { A: '追加', M: '変更', D: '削除', T: '種類変更', U: '競合', R: '名前変更', C: 'コピー' };

  function revisionRow(f, from, to) {
    const path = esc(f.path);
    const name = f.path.split('/').pop();
    const dot = name.lastIndexOf('.');
    const ext = dot > 0 ? esc(name.slice(dot)) : '';
    const key = esc(`r:${from}:${to}:${f.path}`);
    return `<tr class="lv-file ${state.diffKey === key ? 'active' : ''}" data-key="${key}" data-path="${path}">
      <td class="path" title="${path}"><bdi>${path}</bdi></td>
      <td title="${ext}">${ext}</td>
      <td><span class="st ${esc(f.status)}">${esc(revisionActions[f.status] || f.status)}</span></td>
      <td class="lv-added">${f.additions ?? '—'}</td><td class="lv-deleted">${f.deletions ?? '—'}</td>
    </tr>`;
  }

  async function renderRevision(el, seq) {
    const { from, to } = state.revision;
    const describe = h => h ? esc(`${h}  ${graph.byHash.get(h)?.subject || ''}`) : '作業ツリー (未追跡ファイルを除く)';
    el.innerHTML = `<section class="lv-revision">
      <div class="lv-rev-bar">
        <strong>${to ? 'リビジョンの比較' : '作業ツリーと比較'}</strong>
        <span class="lv-rev-range"><span title="${describe(from)}">${short(from)}</span> →
          <span title="${describe(to)}">${to ? short(to) : '作業ツリー'}</span></span>
        <span class="lv-rev-total" aria-live="polite"></span>
        ${to ? '<button class="lv-btn" id="lvReverse">入れ替える</button>' : ''}
        <button class="lv-btn" id="lvEndRevision">比較を終了</button>
      </div>
      <div class="lv-files"><div class="lv-empty">読み込み中…</div></div>
    </section>`;
    try {
      const files = await invoke('lv_revision_files', { repoPath: state.repo, from, to });
      if (seq !== detailSeq) return;
      const sum = prop => files.reduce((n, f) => n + (f[prop] ?? 0), 0).toLocaleString('ja-JP');
      el.querySelector('.lv-rev-total').innerHTML = `${files.length} ファイル
        <span class="lv-added">+${sum('additions')}</span>
        <span class="lv-deleted">−${sum('deletions')}</span>`;
      el.querySelector('.lv-files').innerHTML = files.length ? `
        <table aria-label="差分ファイル">
          <thead><tr><th>ファイル</th><th>拡張子</th><th>アクション</th><th>追加した行</th><th>削除した行</th></tr></thead>
          <tbody>${files.map(f => revisionRow(f, from, to)).join('')}</tbody>
        </table>` : '<div class="lv-empty">差分はありません</div>';
    } catch (e) {
      if (seq === detailSeq) el.querySelector('.lv-files').innerHTML = `<div class="lv-state error">${esc(errText(e))}</div>`;
    }
  }

  async function renderDetail() {
    // キャッシュ済みの行や作業ツリーを選んだ場合も、前の行の応答を無効にする。
    const seq = ++detailSeq;
    const el = $('lvDetail');
    $('lvHistory').classList.toggle('with-revision', Boolean(state.revision));
    if (state.mode === 'map' && !state.revision) return renderCard(seq);
    const hash = state.selected;
    if (state.revision) return renderRevision(el, seq);
    if (!hash) { el.innerHTML = ''; return; }
    if (hash === 'WT') {
      const files = state.changes.map((c) => {
        const st = c.workStatus && c.workStatus !== '.' ? c.workStatus : c.indexStatus;
        const staged = c.indexStatus && c.indexStatus !== '.' && (!c.workStatus || c.workStatus === '.');
        return fileRow(`w:${c.path}`, st === '?' ? 'U' : st, c.path, staged ? '<span class="tag staged">ステージ済み</span>' : '');
      }).join('');
      el.innerHTML = `<div class="lv-meta"><dl><dt>ブランチ</dt><dd>${esc(state.headBranch || '(分離した HEAD)')}</dd></dl>
        <pre>作業ツリーの未コミットの変更です。コミットはミニ表示から行います。</pre></div>
        <div class="lv-files"><h4><span>変更ファイル</span><span>${state.changes.length}</span></h4>${files || '<div class="lv-empty">なし</div>'}</div>`;
      return;
    }
    const c = graph.byHash.get(hash);
    if (!c) { el.innerHTML = ''; return; }
    const refs = graph.refsAt.get(hash) || [];
    const contains = containingRefs(hash);
    const cached = detailCache.get(hash);
    const meta = (d) => `<dl>
        <dt>SHA-1</dt><dd>${esc(hash)}</dd>
        <dt>作者</dt><dd>${esc(c.author)}${d && d.email ? ` &lt;${esc(d.email)}&gt;` : ''}</dd>
        <dt>日付</dt><dd>${fmtDate(c.timestamp)}</dd>
        <dt>親</dt><dd>${c.parents.map(short).join(', ') || '(なし)'}</dd>
        ${refs.length ? `<dt>ref</dt><dd>${refs.map((r) => esc(r.name)).join(', ')}</dd>` : ''}
        <dt>含まれる</dt><dd>${contains.map((r) => esc(r.name)).join(', ') || '(表示中のブランチにはなし)'}</dd>
      </dl>
      <div class="subject">${esc(c.subject)}</div>
      ${d && d.body ? `<pre>${esc(d.body)}</pre>` : ''}`;
    const filesHtml = (files) => (files.length
      ? files.map((f) => fileRow(`c:${hash}:${f.path}`, f.status, f.path)).join('')
      : `<div class="lv-empty">${c.parents.length > 1 ? '最初の親との差分はありません' : '変更ファイルはありません'}</div>`);
    if (cached) {
      el.innerHTML = `<div class="lv-meta">${meta(cached.detail)}</div>
        <div class="lv-files"><h4><span>変更ファイル${c.parents.length > 1 ? ' (最初の親との差分)' : ''}</span><span>${cached.files.length}</span></h4>${filesHtml(cached.files)}</div>`;
      return;
    }
    el.innerHTML = `<div class="lv-meta">${meta(null)}</div><div class="lv-files"><h4>変更ファイル</h4><div class="lv-empty">読み込み中…</div></div>`;
    try {
      const [detail, files] = await Promise.all([
        invoke('get_commit_detail', { repoPath: state.repo, hash }),
        invoke('get_commit_files', { repoPath: state.repo, hash }),
      ]);
      if (seq !== detailSeq) return;
      detailCache.set(hash, { detail, files: files || [] });
      if (seq === detailSeq && state.selected === hash) renderDetail();
    } catch (e) {
      if (seq === detailSeq) el.querySelector('.lv-files').innerHTML = `<div class="lv-state error">${esc(errText(e))}</div>`;
    }
  }

  const wsArg = () => (loadSettings().ignoreWhitespace ? { ignoreWhitespace: true } : {});
  let lastDiffKey = null;
  let lastDiffLoader = null;

  function syncIgnoreWsButton() {
    const on = Boolean(loadSettings().ignoreWhitespace);
    const btn = $('lvIgnoreWs');
    if (btn) {
      btn.classList.toggle('active', on);
      btn.setAttribute('aria-pressed', String(on));
    }
  }
  syncIgnoreWsButton();

  $('lvDetail').addEventListener('click', (e) => {
    if (e.target.id === 'lvReverse') return compareRevisions(state.revision.to, state.revision.from);
    if (e.target.id === 'lvEndRevision') return selectCommit(state.selected);
    const f = e.target.closest('.lv-file');
    if (f) openFile(f);
  });

  function openFile(f) {
    const key = f.dataset.key;
    const path = f.dataset.path;
    if (key.startsWith('p:')) return openPrFile(path, key);
    if (key.startsWith('r:')) {
      openDiff(key, () => invoke('lv_revision_diff', { repoPath: state.repo, ...state.revision, filePath: path, ...wsArg() }));
    } else if (key.startsWith('w:')) {
      const c = state.changes.find((x) => x.path === path);
      if (!c) return;
      const unstaged = c.workStatus && c.workStatus !== '.';
      const isUntracked = c.workStatus === 'U' || c.workStatus === '?';
      openDiff(key, () => invoke('get_working_diff', { repoPath: state.repo, filePath: path, staged: !unstaged, isUntracked, ...wsArg() }));
    } else {
      const hash = state.selected;
      openDiff(key, () => invoke('get_commit_file_diff', { repoPath: state.repo, hash, filePath: path, ...wsArg() }));
    }
  }

  // 下段の高さを境界のドラッグで変える
  $('lvSplitter').addEventListener('mousedown', (e) => {
    e.preventDefault();
    const startY = e.clientY;
    const startH = $('lvDetail').getBoundingClientRect().height;
    const max = () => Math.max(160, $('lvHistory').getBoundingClientRect().height - 120);
    document.body.classList.add('lv-resizing');
    const move = (ev) => $('lvHistory').style.setProperty('--lv-detail-h', `${Math.round(Math.max(110, Math.min(max(), startH - (ev.clientY - startY))))}px`);
    const up = () => {
      document.body.classList.remove('lv-resizing');
      removeEventListener('mousemove', move);
      removeEventListener('mouseup', up);
      saveSettings({ logDetailHeight: Math.round($('lvDetail').getBoundingClientRect().height) });
    };
    addEventListener('mousemove', move);
    addEventListener('mouseup', up);
  });

  // ------------------------------------------------------------------ Diff (右から重ねる)
  async function openDiff(key, loader) {
    lastDiffKey = key;
    lastDiffLoader = loader;
    state.diffKey = key;
    state.diff = null;
    const seq = ++diffSeq;
    $('lvDiff').hidden = false;
    $('lvDiffTitle').textContent = '読み込み中…';
    $('lvDiffStats').innerHTML = '';
    $('lvDiffBody').innerHTML = '';
    markActiveFile();
    try {
      const d = await loader();
      if (seq !== diffSeq) return;
      state.diff = d;
      renderDiff();
    } catch (e) {
      if (seq !== diffSeq) return;
      state.diff = null;
      $('lvDiffTitle').textContent = '差分を表示できませんでした';
      $('lvDiffBody').innerHTML = `<div class="lv-state error">${esc(errText(e))}</div>`;
    }
  }
  function renderDiff() {
    const d = state.diff;
    $('lvUnified').classList.toggle('on', state.diffMode === 'unified');
    $('lvSplit').classList.toggle('on', state.diffMode === 'split');
    if (!d) return;
    $('lvDiffTitle').textContent = d.title || '';
    $('lvDiffTitle').title = d.title || '';
    $('lvDiffStats').innerHTML = d.imageDiff ? '' : `<span class="add">+${d.additions || 0}</span><span class="del">-${d.deletions || 0}</span>`;
    const viewDiff = loadSettings().ignoreWhitespace ? { ...d, ignoreWhitespace: true } : d;
    $('lvDiffBody').innerHTML = renderDiffBody(viewDiff, state.diffMode);
    if (bindImageDiff) bindImageDiff($('lvDiffBody'));
    $('lvDiffBody').scrollTop = 0;
  }
  function closeDiff() {
    ++diffSeq;
    $('lvDiff').hidden = true;
    state.diffKey = null;
    state.diff = null;
    markActiveFile();
  }
  function markActiveFile() {
    for (const f of document.querySelectorAll('.lv-file')) f.classList.toggle('active', f.dataset.key === state.diffKey);
  }
  const isDiffOpen = () => !$('lvDiff').hidden;
  $('lvDiffClose').addEventListener('click', closeDiff);
  $('lvPrevHunk').addEventListener('click', () => jumpHunk($('lvDiffBody'), -1));
  $('lvNextHunk').addEventListener('click', () => jumpHunk($('lvDiffBody'), 1));
  $('lvUnified').addEventListener('click', () => { state.diffMode = 'unified'; saveSettings({ diffMode: 'unified' }); renderDiff(); });
  $('lvSplit').addEventListener('click', () => { state.diffMode = 'split'; saveSettings({ diffMode: 'split' }); renderDiff(); });
  $('lvIgnoreWs').addEventListener('click', () => {
    saveSettings({ ignoreWhitespace: !loadSettings().ignoreWhitespace });
    syncIgnoreWsButton();
    if (isDiffOpen() && lastDiffLoader) openDiff(lastDiffKey, lastDiffLoader);
  });

  // ------------------------------------------------------------------ 比較
  function openCompare(base, compare) {
    if (base) state.base = base;
    if (compare) state.compare = compare;
    setMode('compare');
  }

  async function loadCompare() {
    const { base, compare } = state;
    const seq = ++cmpSeq;
    // 比較元・先が変わった直後に、古い結果でマージを実行できないようにする。
    state.cmp = null;
    if (!base || !compare || base === compare) {
      state.cmpState = 'idle';
      renderCompare();
      return;
    }
    state.cmpState = 'loading';
    renderCompare();
    try {
      const res = await invoke('lv_compare', { repoPath: state.repo, base: revOf(base), compare: revOf(compare) });
      if (seq !== cmpSeq) return;
      state.cmp = res;
      state.cmpState = 'ready';
    } catch (e) {
      if (seq !== cmpSeq) return;
      state.cmp = null;
      state.cmpState = 'error';
      state.cmpError = errText(e);
    }
    renderCompare();
  }

  function refOptions(selected) {
    let html = '';
    if (!selected) html += '<option value="" selected>選んでください</option>';
    if (selected && !refByName(selected)) html += `<option value="${esc(selected)}" selected>コミット ${esc(short(selected))}</option>`;
    for (const kind of ['local', 'remote', 'tag']) {
      const list = state.refs.filter((r) => r.kind === kind);
      if (!list.length) continue;
      html += `<optgroup label="${KIND_LABEL[kind]}">${list.map((r) => `<option value="${esc(r.name)}" ${r.name === selected ? 'selected' : ''}>${esc(r.name)}${r.isHead ? ' (現在)' : ''}</option>`).join('')}</optgroup>`;
    }
    return html;
  }

  function cmpCommitList(list) {
    if (!list.length) return '<div class="lv-empty">なし</div>';
    return list.map((c) => `<div class="lv-ccommit" data-jump="${c.hash}" title="ダブルクリックで履歴に表示&#10;${esc(c.subject)}">
      <span class="hash">${short(c.hash)}</span><span class="subj">${esc(c.subject)}</span><span class="author">${esc(c.author)}</span></div>`).join('');
  }

  function renderCompare() {
    const el = $('lvCompare');
    if (state.mode !== 'compare') return;
    const { base, compare, cmp } = state;
    const baseRef = refByName(base);
    const head = state.headBranch;
    let banner = '';
    let body = '';
    let stat = '';
    let canMerge = false;
    let canFF = false;
    if (!base || !compare) {
      banner = '<div class="lv-banner info">マージ先 (base) と取り込むブランチ (compare) を選んでください。</div>';
    } else if (base === compare) {
      banner = '<div class="lv-banner info">同じブランチ同士です。別のブランチを選んでください。</div>';
    } else if (state.cmpState === 'loading' && !cmp) {
      banner = '<div class="lv-banner info">比較しています…</div>';
    } else if (state.cmpState === 'error') {
      banner = `<div class="lv-banner error">比較できませんでした\n${esc(state.cmpError)}</div>`;
    } else if (cmp) {
      const n = cmp.compareOnly.length;
      canFF = cmp.baseOnly.length === 0;
      stat = `<span class="stat">取り込まれる <b>${n}</b> 件 / ${esc(displayOf(base))} にだけある <b>${cmp.baseOnly.length}</b> 件 / 変更ファイル <b>${cmp.files.length}</b></span>`;
      const how = '<span class="sub">(作業ツリーに触れずに git merge-tree で試算)</span>';
      if (!n) banner = `<div class="lv-banner info">✓ ${esc(displayOf(compare))} の変更はすべて ${esc(displayOf(base))} に入っています。マージは不要です。</div>`;
      else if (!cmp.mergeBase) banner = '<div class="lv-banner warn">⚠ 2 つの履歴に共通の祖先がありません。マージには --allow-unrelated-histories が必要なため、ここからはマージできません。</div>';
      else if (cmp.conflicts === null || cmp.conflicts === undefined) banner = `<div class="lv-banner info">コンフリクトは予測できませんでした <span class="sub">${esc(cmp.conflictError || '')}</span></div>`;
      else if (cmp.conflicts.length) banner = `<div class="lv-banner warn">⚠ ${cmp.conflicts.length} ファイルでコンフリクトが起きる見込みです ${how}</div>`;
      else banner = `<div class="lv-banner ok">✓ コンフリクトなしでマージできます${canFF ? ' (fast-forward 可能)' : ''} ${how}</div>`;
      canMerge = n > 0 && Boolean(cmp.mergeBase);
      const conflicts = new Set(cmp.conflicts || []);
      const files = cmp.files.slice().sort((a, b) => Number(conflicts.has(b.path)) - Number(conflicts.has(a.path)) || a.path.localeCompare(b.path));
      const fileHtml = files.length ? files.map((f) => {
        const nums = f.additions == null ? '<span class="num">bin</span>' : `<span class="num"><span class="p">+${f.additions}</span> <span class="m">-${f.deletions}</span></span>`;
        return fileRow(`x:${f.path}`, f.status, f.path, `${conflicts.has(f.path) ? '<span class="tag conflict">コンフリクト</span>' : ''}${nums}`);
      }).join('') : '<div class="lv-empty">差分はありません</div>';
      body = `<div class="lv-cmp-body">
        <div class="lv-col">
          <h4><span>${esc(displayOf(compare))} にだけあるコミット (取り込まれる)</span><span>${n}</span></h4>${cmpCommitList(cmp.compareOnly)}
          <h4><span>${esc(displayOf(base))} にだけあるコミット</span><span>${cmp.baseOnly.length}</span></h4>${cmpCommitList(cmp.baseOnly)}
        </div>
        <div class="lv-col">
          <h4><span>差分ファイル (共通祖先から ${esc(displayOf(compare))} まで)</span><span>${cmp.files.length}</span></h4>${fileHtml}
        </div></div>`;
    }
    if (state.method === 'ff-only' && cmp && !canFF) state.method = 'no-ff';

    let note = '';
    let noteWarn = false;
    if (base && baseRef && baseRef.kind !== 'local') { note = 'マージ先にはローカルブランチを選んでください'; noteWarn = true; canMerge = false; }
    else if (base && !baseRef) { note = 'マージ先にはローカルブランチを選んでください'; noteWarn = true; canMerge = false; }
    else if (base && base !== head) { note = `マージ前に ${base} をチェックアウトします (現在は ${head || '分離した HEAD'})`; noteWarn = true; }
    else if (base) note = `現在のブランチ ${base} にマージします`;
    if (canMerge && state.changes.length) { note += ' / 未コミットの変更があります'; noteWarn = true; }

    el.innerHTML = `
      <div class="lv-cmp-bar">
        <label for="lvBase">マージ先 (base)</label><select id="lvBase" class="lv-input">${refOptions(base)}</select>
        <button type="button" class="lv-btn icon" id="lvSwap" title="入れ替える" aria-label="入れ替える">⇄</button>
        <span class="arrow">←</span>
        <label for="lvCmp">取り込む (compare)</label><select id="lvCmp" class="lv-input">${refOptions(compare)}</select>
        ${stat}
      </div>
      ${banner}
      ${body || '<div></div>'}
      <div class="lv-cmp-foot">
        <span class="note ${noteWarn ? 'warn' : ''}">${esc(note)}</span>
        <select id="lvMethod" class="lv-input" title="マージ方式">
          <option value="merge" ${state.method === 'merge' ? 'selected' : ''}>通常 (fast-forward できれば FF)</option>
          <option value="no-ff" ${state.method === 'no-ff' ? 'selected' : ''}>マージコミットを作る (--no-ff)</option>
          <option value="ff-only" ${state.method === 'ff-only' ? 'selected' : ''} ${cmp && !canFF ? 'disabled' : ''}>fast-forward のみ (--ff-only)${cmp && !canFF ? ' ※不可' : ''}</option>
          <option value="squash" ${state.method === 'squash' ? 'selected' : ''}>1 コミットにまとめる (--squash)</option>
        </select>
        <button type="button" class="lv-primary" id="lvMerge" ${canMerge && !state.busy ? '' : 'disabled'}>${esc(displayOf(compare) || 'compare')} を ${esc(base || 'base')} にマージ</button>
      </div>`;
    markActiveFile();
  }

  $('lvCompare').addEventListener('change', (e) => {
    if (e.target.id === 'lvBase') state.base = e.target.value;
    else if (e.target.id === 'lvCmp') state.compare = e.target.value;
    else if (e.target.id === 'lvMethod') { state.method = e.target.value; saveView({ method: state.method }); renderCompare(); return; }
    else return;
    closeDiff();
    loadCompare();
  });
  $('lvCompare').addEventListener('click', (e) => {
    if (e.target.closest('#lvSwap')) {
      closeDiff();
      [state.base, state.compare] = [state.compare, state.base];
      loadCompare();
      return;
    }
    if (e.target.id === 'lvMerge') { mergeFromCompare(); return; }
    const f = e.target.closest('.lv-file');
    if (f) {
      const path = f.dataset.path;
      const { base, compare } = state;
      openDiff(f.dataset.key, () => invoke('lv_compare_file_diff', { repoPath: state.repo, base: revOf(base), compare: revOf(compare), filePath: path, ...wsArg() }));
    }
  });
  $('lvCompare').addEventListener('dblclick', (e) => {
    const j = e.target.closest('[data-jump]');
    if (!j) return;
    const hash = j.dataset.jump;
    if (!graph.byHash.has(hash)) {
      toast('そのコミットは履歴の表示範囲外です (表示するブランチを増やしてください)');
      return;
    }
    setMode('history');
    selectCommit(hash, true);
  });

  async function mergeFromCompare() {
    const { base, compare, method, cmp } = state;
    const version = repoVersion;
    if (!cmp) return;
    // マージメッセージを "Merge branch 'feat'" にするため、ブランチは短い名前のまま渡す (コミットはハッシュ)
    const target = compare;
    const lines = [];
    if (base !== state.headBranch) lines.push(`git checkout ${base}`);
    lines.push(`git merge --no-edit${METHOD_FLAG[method]} ${displayOf(target)}`);
    if (method === 'squash') lines.push('git commit --no-edit');
    const conflicts = cmp.conflicts || [];
    let message = conflicts.length
      ? `${conflicts.length} ファイルでコンフリクトが起きる見込みです。実行後に解決するか、中止して元に戻せます。`
      : '次のコマンドを実行します。';
    if (state.changes.length) message += '\n未コミットの変更があります。変更と重なるとマージは中断されます。';
    const ok = await confirmDlg(`${displayOf(compare)} を ${base} にマージ`, message, 'マージ', { code: lines.join('\n') });
    if (!ok) return;
    const done = await runOp(() => invoke('lv_merge', { repoPath: state.repo, base, target, method }), {
      busyMsg: 'マージしています…',
      okMsg: `${displayOf(compare)} を ${base} にマージしました`,
      conflictKind: 'merge',
    });
    if (done && version === repoVersion) {
      setMode('history');
      // runOp が履歴を更新済みなので、ここでは HEAD だけ選択する。
      selectCommit(state.head, true);
    }
  }

  // ------------------------------------------------------------------ 操作の実行
  // 成功したら true。競合したら中止するかどうかを尋ねる
  async function runOp(fn, { busyMsg = '', okMsg = '', conflictKind = null, errPrefix = '失敗しました', fetch = false } = {}) {
    if (state.busy) { toast('ほかの操作を実行中です'); return false; }
    const version = repoVersion;
    const repo = state.repo;
    state.operations.set(repo, fetch ? 'fetch' : 'git');
    renderFetchButton();
    if (busyMsg) toast(busyMsg);
    try {
      await fn();
      if (version !== repoVersion) return false;
      if (conflictKind === 'merge') state.focusRef = null;
      if (okMsg) toast(okMsg);
      return true;
    } catch (e) {
      if (version !== repoVersion) return false;
      const raw = String(e && e.message ? e.message : e);
      if (window.SideGitTransfers.cancelled(e)) {
        toast('転送をキャンセルしました');
      } else if (conflictKind && raw.startsWith('CONFLICT:')) {
        await handleConflict(conflictKind, raw.slice('CONFLICT:'.length));
      } else if (raw.startsWith('UNMERGED:')) {
        throw e;
      } else {
        toast(`${errPrefix}\n${errText(e)}`, 'error');
      }
      return false;
    } finally {
      state.operations.delete(repo);
      if (repo === state.repo) {
        renderFetchButton();
        await loadAll();
        if (fetch && repo === state.repo) loadPrs(true);
      }
    }
  }

  async function handleConflict(kind, files) {
    const version = repoVersion;
    document.querySelector('.lv-toast')?.remove();
    const label = OP_LABEL[kind] || kind;
    const choice = await dialog({
      title: `${label}でコンフリクトが発生しました`,
      message: `ミニ表示の変更一覧で解決してコミットするか、中止して元に戻せます。`,
      code: files.trim(),
      buttons: [{ label: 'このまま解決する', value: 'keep', cancel: true }, { label: `${label}を中止`, value: 'abort', primary: true, danger: true }],
    });
    if (choice !== 'abort') return;
    try {
      if (kind === 'merge') await invoke('lv_merge_abort', { repoPath: state.repo });
      else if (kind === 'rebase') await invoke('lv_rebase_abort', { repoPath: state.repo });
      else await invoke('ctx_abort_op', { repoPath: state.repo, kind });
      if (version === repoVersion) toast(`${label}を中止しました`);
    } catch (e) {
      if (version === repoVersion) toast(`中止できませんでした\n${errText(e)}`, 'error');
    }
  }

  async function checkoutRef(name) {
    const r = refByName(name);
    if (!r || r.isHead) return;
    if (r.kind === 'local') {
      await runOp(() => invoke('checkout_branch', { repoPath: state.repo, branchName: r.name, isRemote: false }), { okMsg: `${r.name} に切り替えました`, errPrefix: '切り替えられませんでした' });
    } else if (r.kind === 'remote') {
      const local = r.name.slice(r.name.indexOf('/') + 1);
      if (refByName(local) && refByName(local).kind === 'local') {
        await runOp(() => invoke('checkout_branch', { repoPath: state.repo, branchName: local, isRemote: false }), { okMsg: `${local} に切り替えました`, errPrefix: '切り替えられませんでした' });
      } else {
        await runOp(() => invoke('checkout_branch', { repoPath: state.repo, branchName: r.name, isRemote: true }), { okMsg: `${r.name} を追跡する ${local} を作って切り替えました`, errPrefix: '切り替えられませんでした' });
      }
    } else {
      checkoutDetached(r.target, r.name);
    }
  }

  async function checkoutDetached(hash, label) {
    const ok = await confirmDlg('HEAD を分離して切り替え', `${label || short(hash)} をチェックアウトすると、どのブランチにもいない状態 (分離した HEAD) になります。`, '切り替える');
    if (ok) await runOp(() => invoke('ctx_checkout_detached', { repoPath: state.repo, hash }), { okMsg: `${label || short(hash)} をチェックアウトしました`, errPrefix: '切り替えられませんでした' });
  }

  async function rebaseOnto(rev, label) {
    const head = state.headBranch;
    if (!head) { toast('HEAD が分離状態のためリベースできません', 'error'); return; }
    const ok = await confirmDlg(`${head} を ${label} の上へリベース`, `${head} のコミットを ${label} の上に付け直します。Push 済みのコミットをリベースすると、Push に --force が必要になります。`, 'リベース', { code: `git rebase ${label}` });
    if (ok) await runOp(() => invoke('lv_rebase', { repoPath: state.repo, onto: rev }), { busyMsg: 'リベースしています…', okMsg: `${head} を ${label} の上へリベースしました`, conflictKind: 'rebase', errPrefix: 'リベースできませんでした' });
  }

  async function deleteBranch(r) {
    const version = repoVersion;
    if (r.kind === 'remote') {
      const ok = await confirmDlg('リモートブランチを削除', `リモート上の ${r.name} を削除します。ほかの人にも影響します。`, '削除', { danger: true, code: `git push ${r.name.replace('/', ' --delete ')}` });
      if (ok) await runOp(() => invoke('ext_delete_remote_branch', { repoPath: state.repo, name: r.name }), { busyMsg: '削除しています…', okMsg: `${r.name} を削除しました`, errPrefix: '削除できませんでした' });
      return;
    }
    const ok = await confirmDlg('ブランチを削除', `ローカルブランチ ${r.name} を削除します。`, '削除', { danger: true });
    if (!ok) return;
    try {
      await runOp(() => invoke('ext_delete_branch', { repoPath: state.repo, name: r.name, force: false }), { okMsg: `${r.name} を削除しました`, errPrefix: '削除できませんでした' });
    } catch (e) {
      if (version !== repoVersion) return;
      const force = await confirmDlg('未マージのブランチです', `${r.name} にはどこにもマージされていないコミットがあります。削除するとそのコミットを辿れなくなります。強制的に削除しますか?`, '強制削除', { danger: true });
      if (force) await runOp(() => invoke('ext_delete_branch', { repoPath: state.repo, name: r.name, force: true }), { okMsg: `${r.name} を削除しました`, errPrefix: '削除できませんでした' });
    }
  }

  async function resetTo(hash) {
    const head = state.headBranch || 'HEAD';
    const mode = await dialog({
      title: `${head} を ${short(hash)} へリセット`,
      message: 'soft: 変更をステージしたまま残す\nmixed: 変更を作業ツリーに残す (ステージは解除)\nhard: 変更をすべて捨てる (元に戻せません)',
      buttons: [{ label: 'キャンセル', value: null, cancel: true }, { label: 'soft', value: 'soft' }, { label: 'mixed', value: 'mixed', primary: true }, { label: 'hard', value: 'hard' }],
    });
    if (!mode) return;
    if (mode === 'hard' && !(await confirmDlg('hard リセット', '未コミットの変更と、以降のコミットへの参照がすべて失われます。', 'リセット', { danger: true }))) return;
    await runOp(() => invoke('ctx_reset_to', { repoPath: state.repo, hash, mode }), { okMsg: `${short(hash)} へリセットしました (${mode})`, errPrefix: 'リセットできませんでした' });
  }

  async function copy(text) {
    try { await navigator.clipboard.writeText(text); toast('コピーしました'); } catch { toast('コピーできませんでした', 'error'); }
  }

  async function pushTag(name) {
    await runOp(
      () => window.SideGitTransfers.run(invoke, 'push', state.repo, 'ctx_push_tag', { name }),
      { okMsg: `タグ ${name} を Push しました`, errPrefix: 'タグを Push できませんでした' }
    );
  }

  async function deleteTag(name) {
    const ok = await confirmDlg('ローカルタグを削除', `ローカルのタグ ${name} を削除します。`, '削除', { danger: true, code: `git tag -d ${name}` });
    if (ok) await runOp(() => invoke('ctx_delete_tag', { repoPath: state.repo, name }), { okMsg: `タグ ${name} を削除しました`, errPrefix: 'タグを削除できませんでした' });
  }

  async function deleteRemoteTag(name) {
    const ok = await confirmDlg('リモートタグを削除', `リモート上のタグ ${name} を削除します。ほかの人にも影響します。`, '削除', { danger: true, code: `git push origin --delete refs/tags/${name}` });
    if (ok) await runOp(() => invoke('ctx_delete_remote_tag', { repoPath: state.repo, name }), { busyMsg: '削除しています…', okMsg: `リモートタグ ${name} を削除しました`, errPrefix: 'リモートタグを削除できませんでした' });
  }

  async function forcePushBranch(r) {
    const ok = await confirmDlg(
      'Force Push (--force-with-lease)',
      `${r.name} のリモート履歴をローカルの履歴で上書きします。\n他者が新しいコミットを Push していた場合は安全に中断されます。`,
      'Force Push',
      { danger: true, code: `git push --force-with-lease ${r.name}` }
    );
    if (ok) {
      await runOp(
        () => window.SideGitTransfers.run(invoke, 'push', state.repo, 'lv_push_branch', { name: r.name, forceWithLease: true }),
        { okMsg: `${r.name} を Force Push (--force-with-lease) しました`, errPrefix: 'Force Push できませんでした' }
      );
    }
  }

  // ------------------------------------------------------------------ 右クリックメニュー
  function refMenu(name) {
    const r = refByName(name);
    if (!r) return [];
    const head = state.headBranch;
    const isHead = r.isHead;
    const items = [
      { h: `${KIND_LABEL[r.kind]}: ${r.name}` },
      { label: r.kind === 'tag' ? 'チェックアウト (分離した HEAD)' : 'チェックアウト', key: 'ダブルクリック', action: () => checkoutRef(name), disabled: isHead },
      { sep: true },
      { label: head ? `"${head}" にマージ…` : '現在のブランチにマージ…', action: () => openCompare(head, r.name), disabled: isHead || !head },
      { label: head ? `"${head}" と比較` : '現在のブランチと比較', action: () => openCompare(head, r.name), disabled: isHead || !head },
      { label: head ? `"${head}" をこのブランチの上へリベース…` : 'リベース…', action: () => rebaseOnto(r.refname, r.name), disabled: isHead || !head },
      { sep: true },
      { label: 'ここから新しいブランチを作成…', action: () => createBranchFrom(r) },
    ];
    if (r.kind === 'local') {
      items.push(
        { label: 'Push', action: () => runOp(() => window.SideGitTransfers.run(invoke, 'push', state.repo, 'lv_push_branch', { name: r.name }), { okMsg: `${r.name} を Push しました`, errPrefix: 'Push できませんでした' }) },
        { label: 'Force Push (--force-with-lease)…', danger: true, action: () => forcePushBranch(r) },
        { label: '名前を変更…', action: () => renameBranch(r) },
        { label: '削除…', danger: true, action: () => deleteBranch(r), disabled: isHead },
      );
    } else if (r.kind === 'remote') {
      items.push({ label: 'リモートブランチを削除…', danger: true, action: () => deleteBranch(r) });
    } else if (r.kind === 'tag') {
      items.push(
        { label: 'タグを Push', action: () => pushTag(r.name) },
        { label: 'ローカルタグを削除…', danger: true, action: () => deleteTag(r.name) },
        { label: 'リモートタグを削除…', danger: true, action: () => deleteRemoteTag(r.name) },
      );
    }
    items.push({ sep: true }, { label: '名前をコピー', action: () => copy(r.name) });
    return items;
  }

  function commitMenu(hash) {
    const head = state.headBranch;
    const inHead = graph.headAncestors.has(hash);
    const c = graph.byHash.get(hash);
    return [
      { h: `${short(hash)} ${c ? c.subject : ''}` },
      { label: '作業ツリーと比較', action: () => compareRevisions(hash) },
      { sep: true },
      { label: head ? `"${head}" へマージ…` : '現在のブランチへマージ…', action: () => openCompare(head, hash), disabled: !head || inHead },
      { label: head ? `"${head}" をここへリベース…` : 'リベース…', action: () => rebaseOnto(hash, short(hash)), disabled: !head || hash === state.head },
      { label: 'このコミットをチェリーピック', action: () => runOp(() => invoke('ctx_cherry_pick', { repoPath: state.repo, hash }), { okMsg: `${short(hash)} をチェリーピックしました`, conflictKind: 'cherry-pick', errPrefix: 'チェリーピックできませんでした' }), disabled: inHead },
      { label: 'このコミットの変更を戻す (revert)', action: () => runOp(() => invoke('ctx_revert_commit', { repoPath: state.repo, hash }), { okMsg: `${short(hash)} を revert しました`, conflictKind: 'revert', errPrefix: 'revert できませんでした' }), disabled: !inHead },
      { label: head ? `"${head}" をここへリセット…` : 'ここへリセット…', action: () => resetTo(hash), disabled: hash === state.head },
      { sep: true },
      { label: 'ここで新しいブランチを作成…', action: () => createBranchAt(hash) },
      { label: 'ここでタグを作成…', action: () => createTagAt(hash) },
      { label: 'ここへ切り替え (分離した HEAD)', action: () => checkoutDetached(hash), disabled: hash === state.head },
      { sep: true },
      { label: 'ハッシュをコピー', key: short(hash), action: () => copy(hash) },
      { label: '件名をコピー', action: () => copy(c ? c.subject : '') },
    ];
  }

  function worktreeMenu() {
    return [
      { h: '未コミットの変更' },
      { label: 'ミニ表示でコミットする', action: () => toast('コミットはミニ表示のコミット欄から行います') },
    ];
  }

  async function createBranchFrom(r) {
    const name = await promptDlg('新しいブランチを作成', `${r.name} から作成して切り替えます。`, '', 'ブランチ名');
    if (name) await runOp(() => invoke('ext_create_branch_from', { repoPath: state.repo, newName: name, startPoint: r.refname }), { okMsg: `ブランチ ${name} を作成しました`, errPrefix: 'ブランチを作成できませんでした' });
  }
  async function createBranchAt(hash) {
    const name = await promptDlg('新しいブランチを作成', `${short(hash)} から作成して切り替えます。`, '', 'ブランチ名');
    if (name) await runOp(() => invoke('ctx_create_branch_at', { repoPath: state.repo, name, hash }), { okMsg: `ブランチ ${name} を作成しました`, errPrefix: 'ブランチを作成できませんでした' });
  }
  async function createTagAt(hash) {
    const name = await promptDlg('タグを作成', `${short(hash)} にタグを付けます。`, '', 'タグ名 (例: v1.0.0)');
    if (name) await runOp(() => invoke('ctx_create_tag', { repoPath: state.repo, name, hash, message: null }), { okMsg: `タグ ${name} を作成しました`, errPrefix: 'タグを作成できませんでした' });
  }
  async function renameBranch(r) {
    const name = await promptDlg('ブランチ名を変更', `${r.name} の新しい名前`, r.name);
    if (name && name !== r.name) await runOp(() => invoke('ext_rename_branch', { repoPath: state.repo, oldName: r.name, newName: name }), { okMsg: `${name} に変更しました`, errPrefix: '名前を変更できませんでした' });
  }

  let menuItems = [];
  function openMenu(e, items) {
    closeMenu();
    if (!items.length) return;
    menuItems = items;
    const m = document.createElement('div');
    m.className = 'lv-menu';
    m.setAttribute('role', 'menu');
    m.innerHTML = items.map((it, i) => (it.sep ? '<div class="sep"></div>' : it.h ? `<div class="mh">${esc(it.h)}</div>`
      : `<div class="mi ${it.danger ? 'danger' : ''} ${it.disabled ? 'disabled' : ''}" role="menuitem" tabindex="-1" data-i="${i}"><span>${esc(it.label)}</span>${it.key ? `<span class="key">${esc(it.key)}</span>` : ''}</div>`)).join('');
    document.body.appendChild(m);
    const r = m.getBoundingClientRect();
    m.style.left = `${Math.max(4, Math.min(e.clientX, innerWidth - r.width - 8))}px`;
    m.style.top = `${Math.max(4, Math.min(e.clientY, innerHeight - r.height - 8))}px`;
    m.addEventListener('click', (ev) => {
      const i = ev.target.closest('[data-i]')?.dataset.i;
      if (i == null) return;
      const it = menuItems[i];
      closeMenu();
      it.action();
    });
  }
  function closeMenu() { document.querySelector('.lv-menu')?.remove(); }
  addEventListener('mousedown', (e) => { if (!e.target.closest('.lv-menu')) closeMenu(); });
  addEventListener('blur', closeMenu);

  // ------------------------------------------------------------------ 全体
  function setMode(mode) {
    state.mode = mode;
    state.cardOpen = false;
    state.prOpen = null;
    renderHeader();
    for (const [id, name] of [['lvModeHistory', 'history'], ['lvModeMap', 'map'], ['lvModeCompare', 'compare']]) {
      $(id).classList.toggle('on', mode === name);
      $(id).setAttribute('aria-selected', String(mode === name));
    }
    $('lvHistory').hidden = mode === 'compare';
    $('lvHistory').classList.toggle('lv-map', mode === 'map');
    $('lvCompare').hidden = mode !== 'compare';
    $('lvSearch').disabled = mode !== 'history';
    $('lvAuthor').disabled = mode !== 'history';
    closeDiff();
    if (mode === 'compare') {
      if (!state.base) state.base = state.headBranch || '';
      loadCompare();
    } else {
      renderHistory();
      // 履歴はブランチ順、マップは新しい順で読み込むため、並びが違えば取り直す
      if (state.repo && state.logState !== 'idle' && (state.commits.length || state.logState === 'loading')
        && state.dateOrder !== (mode === 'map')) loadAll();
      else loadPrs();
    }
  }

  function renderFetchButton() {
    $('lvFetch').classList.toggle('busy', state.operations.get(state.repo) === 'fetch');
    $('lvFetch').disabled = !state.repo || state.busy;
  }

  function renderHeader() {
    renderFetchButton();
    $('lvRepoName').textContent = state.repo ? state.repoName || basename(state.repo) : 'リポジトリ未選択';
    $('lvRepoName').title = state.repo;
    $('lvHeadName').textContent = state.headBranch ? `· ${state.headBranch}` : state.head ? `· 分離した HEAD (${short(state.head)})` : '';
    $('lvHeadName').title = state.headBranch || state.head;
    const viewing = state.mode !== 'compare' && state.refs.find(r => r.refname === state.focusRef);
    $('lvViewing').hidden = !viewing;
    $('lvViewing').textContent = viewing ? `閲覧中: ${viewing.name}` : '';
    $('lvViewing').title = viewing ? viewing.refname : '';
    document.title = state.repo ? `SideGit ログ - ${state.repoName || basename(state.repo)}` : 'SideGit ログ';
  }

  function renderAll() {
    renderHeader();
    renderSide();
    if (state.mode === 'compare') renderCompare();
    else renderHistory();
  }

  function setRepo(repo) {
    if (repo === state.repo) return false;
    // メイン画面からのリポジトリ変更は、ログ画面の確認中にも届く。
    ++repoVersion;
    closeMenu();
    cancelDialog?.();
    clearTimeout(changeTimer);
    document.querySelector('.lv-toast')?.remove();
    state.repo = repo || '';
    window.SideGitTransfers.select(state.repo);
    ++loadSeq;
    ++detailSeq;
    ++cmpSeq;
    state.repoName = state.head = state.logError = state.cmpError = '';
    state.headBranch = null;
    state.focusRef = null;
    state.changes = [];
    state.logState = repo ? 'loading' : 'idle';
    state.cmpState = 'idle';
    state.search = state.author = $('lvSearch').value = '';
    $('lvAuthor').replaceChildren();
    $('lvDetail').replaceChildren();
    state.commits = [];
    state.refs = [];
    state.limit = PAGE;
    state.selected = state.anchor = state.revision = null;
    state.picked = [];
    state.base = '';
    state.compare = '';
    state.cmp = null;
    detailCache.clear();
    cardCache.clear();
    prCache.clear();
    ++prSeq;
    ++prDetailSeq;
    state.pr = { status: 'idle', data: null, error: '', at: 0 };
    state.prOpen = null;
    state.cardOpen = state.mapAll = state.scrollAfterLoad = false;
    state.mapExpanded.clear();
    const view = loadView();
    state.hidden = new Set(view.hidden || []);
    state.method = view.method || 'no-ff';
    closeDiff();
    buildGraph();
    renderAll();
    return true;
  }

  function reload() {
    state.pr.at = 0;
    loadAll();
  }
  $('lvModeHistory').addEventListener('click', () => setMode('history'));
  $('lvModeMap').addEventListener('click', () => setMode('map'));
  $('lvModeCompare').addEventListener('click', () => setMode('compare'));
  $('lvSearch').addEventListener('input', (e) => { state.search = e.target.value; applyFilter(); });
  $('lvAuthor').addEventListener('change', (e) => { state.author = e.target.value; applyFilter(); });
  $('lvReload').addEventListener('click', reload);
  $('lvFetch').addEventListener('click', async () => {
    await runOp(() => window.SideGitTransfers.run(invoke, 'fetch', state.repo), { fetch: true, okMsg: 'Fetch しました', errPrefix: 'Fetch できませんでした' });
  });

  document.addEventListener('keydown', (e) => {
    if (document.querySelector('.lv-overlay')) return;
    if (e.key === 'Escape') {
      if (document.querySelector('.lv-menu')) closeMenu();
      else if (isDiffOpen()) closeDiff();
      else if (state.mode !== 'compare' && (state.anchor || state.revision)) selectCommit(state.selected);
      else if (state.mode === 'map' && (state.cardOpen || state.prOpen !== null)) closeCard();
      else if (state.picked.length) { state.picked = []; renderSide(); }
      else if (document.activeElement === $('lvSearch') && state.search) { $('lvSearch').value = ''; state.search = ''; applyFilter(); }
      else if (isTauri) { state.shown = false; invoke('hide_log_window'); }
      return;
    }
    if ((e.ctrlKey || e.metaKey) && (e.key === 'f' || e.key === 'F')) {
      e.preventDefault();
      if (state.mode !== 'history') setMode('history');
      $('lvSearch').focus();
      $('lvSearch').select();
      return;
    }
    if (e.key === 'F5') { e.preventDefault(); reload(); return; }
    const typing = /^(INPUT|SELECT|TEXTAREA)$/.test(document.activeElement && document.activeElement.tagName);
    if (typing) return;
    if (isDiffOpen() && !e.ctrlKey && !e.metaKey && !e.altKey) {
      if (e.key === 'n' || e.key === 'N') { e.preventDefault(); jumpHunk($('lvDiffBody'), 1); return; }
      if (e.key === 'p' || e.key === 'P') { e.preventDefault(); jumpHunk($('lvDiffBody'), -1); return; }
    }
    if (state.mode !== 'compare' && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      e.preventDefault();
      const rows = [...$('lvRows').querySelectorAll('.lv-row:not(.dim)')].map((r) => r.dataset.hash);
      const i = rows.indexOf(state.selected);
      const next = rows[i < 0 ? 0 : i + (e.key === 'ArrowDown' ? 1 : -1)];
      if (next) selectCommit(next, true);
    }
  });

  // リポジトリの変更 (ファイル監視) はまとめて反映する。見えていないときは次に表示したときに読み直す
  let changeTimer;
  function onRepoChanged() {
    if (!state.shown || document.hidden) { state.dirty = true; return; }
    clearTimeout(changeTimer);
    changeTimer = setTimeout(() => { if (!state.busy) loadAll(); }, 400);
  }
  document.addEventListener('visibilitychange', () => {
    if (state.shown && !document.hidden && state.dirty) { state.dirty = false; loadAll(); }
  });

  // ミニ表示でリポジトリを切り替えたら追従する (設定は同じ localStorage を共有している)
  addEventListener('storage', (e) => {
    if (e.key !== 'sidegit.settings.v1' || !isTauri) return;
    const repo = loadSettings().lastRepo || '';
    if (!setRepo(repo)) return;
    if (state.shown) loadAll();
    else state.dirty = true;
  });

  async function init() {
    syncPlatform();
    const settings = loadSettings();
    if (settings.logDetailHeight) $('lvHistory').style.setProperty('--lv-detail-h', `${settings.logDetailHeight}px`);
    if (isTauri) {
      // 開かれる前に届いた log-open を取りこぼさないよう、読み込みより先に購読する
      listen('repo-changed', onRepoChanged);
      listen('log-hidden', () => { state.shown = false; });
      listen('log-open', async (ev) => {
        const p = ev.payload || {};
        state.shown = true;
        const changed = p.repoPath && setRepo(p.repoPath);
        const version = repoVersion;
        if (changed || state.dirty || !state.commits.length) {
          state.dirty = false;
          await loadAll();
        }
        if (version !== repoVersion) return;
        if (p.compare && p.compare !== state.headBranch) openCompare(state.headBranch, p.compare);
      });
      setRepo(settings.lastRepo || '');
      state.dirty = true;
      setMode('history');
      return;
    }
    setRepo('demo');
    setMode('history');
    await loadAll();
    const compare = new URLSearchParams(location.search).get('compare');
    if (compare && refByName(compare)) openCompare(state.headBranch, compare);
  }

  window.addEventListener('unhandledrejection', (e) => {
    console.error(e.reason);
    toast(`予期しないエラーが発生しました\n${errText(e.reason)}`, 'error');
  });

  init();
})();
