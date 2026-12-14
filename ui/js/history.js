// Feature: file history / blame. Uses window.SideGit (see index.html).
// Rendering happens in the expanded diff area (diff.html) via js/history-view.js;
// this script fetches data and pushes it to the diff view as a `view` payload.
(() => {
  const SG = window.SideGit;
  if (!SG) return;
  const PAGE = 100;
  const { isTauri } = SG;

  // 現在表示中のビュー (戻る・続きの読み込み用)
  let cur = null;

  const demoHistory = (path) => ({
    entries: [
      { hash: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678', shortHash: 'a1b2c3d', subject: 'リファクタリング: 処理を分割', author: 'dev', timestamp: Math.floor(Date.now() / 1000) - 3600 * 5, path, oldPath: null },
      { hash: 'b2c3d4e5f60718293a4b5c6d7e8f901234567890', shortHash: 'b2c3d4e', subject: 'ファイルを移動', author: 'dev', timestamp: Math.floor(Date.now() / 1000) - 86400 * 4, path, oldPath: 'old/' + path },
      { hash: 'c3d4e5f60718293a4b5c6d7e8f90123456789012', shortHash: 'c3d4e5f', subject: '初期実装', author: 'alice', timestamp: Math.floor(Date.now() / 1000) - 86400 * 90, path: 'old/' + path, oldPath: null },
    ],
    hasMore: false,
  });

  const demoBlame = () => {
    const now = Math.floor(Date.now() / 1000);
    const commits = {
      a1b2c3d4e5f60718293a4b5c6d7e8f9012345678: { hash: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678', shortHash: 'a1b2c3d', author: 'dev', timestamp: now - 3600 * 5, summary: 'リファクタリング: 処理を分割', path: 'demo', previousHash: 'c3d4e5f60718293a4b5c6d7e8f90123456789012', previousPath: 'demo', uncommitted: false },
      c3d4e5f60718293a4b5c6d7e8f90123456789012: { hash: 'c3d4e5f60718293a4b5c6d7e8f90123456789012', shortHash: 'c3d4e5f', author: 'alice', timestamp: now - 86400 * 90, summary: '初期実装', path: 'demo', previousHash: null, previousPath: null, uncommitted: false },
      '0000000000000000000000000000000000000000': { hash: '0000000000000000000000000000000000000000', shortHash: '0000000', author: 'Not Committed Yet', timestamp: now, summary: '', path: 'demo', previousHash: null, previousPath: null, uncommitted: true },
    };
    const order = ['c3d4e5f60718293a4b5c6d7e8f90123456789012', 'c3d4e5f60718293a4b5c6d7e8f90123456789012', 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678', 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678', 'c3d4e5f60718293a4b5c6d7e8f90123456789012', '0000000000000000000000000000000000000000'];
    const texts = ['function main() {', '  init();', '  const result = compute();', '  render(result);', '}', '// TODO: 未コミットの行'];
    return { lines: order.map((hash, i) => ({ hash, finalLine: i + 1, text: texts[i] })), commits, truncated: false, binary: false, tooLarge: false };
  };

  async function call(cmd, args) {
    if (isTauri) return SG.invoke(cmd, args);
    if (cmd === 'get_file_history') return demoHistory(args.filePath);
    if (cmd === 'get_file_blame') return demoBlame();
    return SG.invoke('get_commit_file_diff', { repoPath: '', hash: args.hash, filePath: args.filePath });
  }

  function viewPayload() {
    const v = cur;
    const view = v.mode === 'blame'
      ? { type: 'blame', path: v.path, basePath: v.basePath, rev: v.rev, revLabel: v.revLabel, result: v.result, error: v.error, fresh: v.fresh }
      : { type: 'history', path: v.path, entries: v.entries, hasMore: v.hasMore, error: v.error, fresh: v.fresh };
    return view;
  }

  async function present(fresh) {
    cur.fresh = fresh;
    const view = viewPayload();
    SG.state.selectedDiffKey = `view:${cur.mode}:${cur.path}`;
    document.querySelectorAll('.nav-row.active').forEach((el) => el.classList.remove('active'));
    await SG.showDiff(
      { title: `${cur.mode === 'blame' ? 'Blame' : '履歴'} · ${cur.path}`, additions: 0, deletions: 0, isBinary: false, hunks: [], view },
      { kind: 'view', label: cur.mode === 'blame' ? 'Blame' : '履歴', path: cur.path },
    );
  }

  async function openFileHistory(path) {
    if (!path) return;
    if (isTauri && !SG.state.currentRepo) return;
    const current = SG.beginDiffRequest();
    // 取得中の結果はローカルに保持し、別の履歴や Blame のデータと混ぜない。
    const view = { mode: 'history', path, basePath: path, entries: [], hasMore: false };
    try {
      const page = await call('get_file_history', { repoPath: SG.state.currentRepo, filePath: path, skip: 0, limit: PAGE });
      view.entries = page.entries;
      view.hasMore = page.hasMore;
    } catch (err) {
      view.error = String(err);
    }
    if (!current()) return;
    cur = view;
    await present(true);
  }

  async function openBlame(path, rev, basePath) {
    if (!path) return;
    if (isTauri && !SG.state.currentRepo) return;
    const current = SG.beginDiffRequest();
    const view = { mode: 'blame', path, basePath: basePath || path, rev: rev || null, revLabel: rev ? String(rev).slice(0, 7) : null, result: null };
    try {
      view.result = await call('get_file_blame', { repoPath: SG.state.currentRepo, filePath: path, rev: rev || null });
    } catch (err) {
      view.error = String(err);
    }
    if (!current()) return;
    cur = view;
    await present(true);
  }

  async function loadMore() {
    if (!cur || cur.mode !== 'history' || !cur.hasMore) return;
    const target = cur;
    const current = SG.beginDiffRequest();
    try {
      const page = await call('get_file_history', { repoPath: SG.state.currentRepo, filePath: target.path, skip: target.entries.length, limit: PAGE });
      if (!current()) return;
      target.entries = target.entries.concat(page.entries);
      target.hasMore = page.hasMore;
    } catch (err) {
      if (current()) SG.showError(err);
      return;
    }
    if (cur === target) await present(false);
  }

  async function openCommit(req) {
    if (!cur) return;
    const current = SG.beginDiffRequest();
    try {
      const diff = await call('get_file_commit_diff', { repoPath: SG.state.currentRepo, hash: req.hash, filePath: req.path, oldPath: req.oldPath || null });
      if (!current()) return;
      await SG.showDiff(diff, { kind: 'commit', hash: req.hash, path: req.path, label: req.hash.slice(0, 7), back: cur.mode === 'blame' ? 'Blame に戻る' : '履歴に戻る' });
    } catch (err) {
      if (current()) SG.showError(err);
    }
  }

  async function onRequest(req) {
    if (!SG.state.selectedDiffKey?.startsWith('view:')) return;
    switch (req.action) {
      case 'hist-more': return loadMore();
      case 'hist-open': return openCommit(req);
      case 'hist-back':
        if (cur) {
          SG.beginDiffRequest();
          await present(false);
        }
        return undefined;
      case 'hist-switch': {
        if (!cur) return undefined;
        const base = cur.basePath || cur.path;
        return req.to === 'blame' ? openBlame(base) : openFileHistory(base);
      }
      case 'blame-rev': return openBlame(req.path, req.rev, cur && cur.basePath);
      default: return undefined;
    }
  }

  // 現在 Diff で選択中のファイル (パレット用)
  function currentFilePath() {
    const key = SG.state.selectedDiffKey || '';
    if (key.startsWith('work:')) return key.slice(7);
    if (key.startsWith('commit:')) {
      const rest = key.slice(7);
      return rest.slice(rest.indexOf(':') + 1);
    }
    if (key.startsWith('view:') && cur) return cur.basePath || cur.path;
    return null;
  }

  function paletteCommands() {
    const p = currentFilePath();
    if (!p) return [];
    return [
      { label: `ファイル履歴: ${p}`, hint: 'コマンド', run: () => openFileHistory(p) },
      { label: `Blame: ${p}`, hint: 'コマンド', run: () => openBlame(p) },
    ];
  }

  Object.assign(SG, { openFileHistory, openBlame, historyRequest: onRequest, historyPaletteCommands: paletteCommands });
})();
