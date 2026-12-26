// ログ画面をブラウザで直接開いたとき (Tauri 外) のデモ用バックエンド。Tauri の lv_* などと同じ形で返す
(function (global) {
  'use strict';
  const NOW = Math.floor(Date.now() / 1000);
  const H = 3600;
  const C = (hash, parents, subject, author, hoursAgo, files) => ({ hash, parents, subject, author, timestamp: NOW - hoursAgo * H, files: files || [] });

  let commits = [
    C('c01a7e91f2c3', ['c03b2d4e10aa'], 'feat: 比較モードに差分ファイル一覧を出す', '佐藤', 1, [['M', 'ui/js/log-view.js', 64, 12], ['M', 'ui/css/log-view.css', 22, 3]]),
    C('c02f91b7aa41', ['c04c8e2a51bb'], 'fix: コミット履歴の取得失敗を画面に表示する', '山田', 2, [['M', 'ui/index.html', 18, 6], ['M', 'src-tauri/src/git.rs', 9, 2]]),
    C('c03b2d4e10aa', ['c05d71a0c3cc'], 'feat: ログ画面の右クリックにマージとリベースを追加', '佐藤', 5, [['M', 'ui/js/ctxmenu.js', 48, 4], ['M', 'ui/js/log-view.js', 30, 8]]),
    C('c11e40c9d8dd', ['c12a8b33f1ee'], 'feat: merge-tree でコンフリクトを事前に予測する', '鈴木', 7, [['A', 'src-tauri/src/ext_logview.rs', 120, 0], ['M', 'src-tauri/src/lib.rs', 3, 0]]),
    C('c04c8e2a51bb', ['c06f2c1d77ff'], 'fix: unified diff の横スクロールで背景が切れる問題を修正', '山田', 9, [['M', 'ui/style.css', 7, 2]]),
    C('c05d71a0c3cc', ['c08b6f5e0200'], 'feat: ログ画面の左にブランチ一覧を置く', '佐藤', 20, [['M', 'ui/js/log-view.js', 88, 5], ['M', 'ui/index.html', 26, 0]]),
    C('c12a8b33f1ee', ['c08b6f5e0200'], 'feat: マージ方式 (--no-ff / --squash) を選べるようにする', '鈴木', 24, [['M', 'src-tauri/src/ext_branches.rs', 34, 9], ['M', 'ui/js/branches.js', 21, 6]]),
    C('c06f2c1d77ff', ['c07a90e3b411', 'c09d2f6a1822'], "Merge branch 'fix/push-timeout'", '山田', 28),
    C('c09d2f6a1822', ['c13f5a7c2033'], 'fix: push/pull/fetch に 120 秒のタイムアウトを追加', '田中', 30, [['M', 'src-tauri/src/git.rs', 41, 12]]),
    C('c07a90e3b411', ['c10e3b8f4544'], 'perf: git check-ignore を常駐化する', '山田', 33, [['M', 'src-tauri/src/lib.rs', 52, 20], ['M', 'ui/index.html', 4, 1]]),
    C('c08b6f5e0200', ['c10e3b8f4544'], 'feat: ログ画面の枠を作る (別ウィンドウ)', '佐藤', 40, [['A', 'ui/js/log-view.js', 140, 0], ['A', 'ui/css/log-view.css', 96, 0], ['M', 'ui/index.html', 12, 2]]),
    C('c13f5a7c2033', ['c10e3b8f4544'], 'fix: 認証プロンプトを無効化する', '田中', 46, [['M', 'src-tauri/src/git.rs', 8, 1]]),
    C('c10e3b8f4544', ['c14b72d1e655'], 'feat: スタッシュ一覧を追加', '山田', 60, [['A', 'ui/js/stash.js', 410, 0], ['A', 'src-tauri/src/ext_stash.rs', 186, 0]]),
    C('c14b72d1e655', ['c15c03a8b966'], 'feat: ファイル履歴と blame を表示する', '鈴木', 80, [['A', 'src-tauri/src/ext_history.rs', 240, 0], ['A', 'ui/js/history.js', 190, 0]]),
    C('c15c03a8b966', ['c16a4e9f0277'], 'feat: ハンク単位のステージングに対応', '佐藤', 100, [['A', 'src-tauri/src/ext_hunk.rs', 417, 0]]),
    C('c16a4e9f0277', ['c17d8b1c3388'], 'feat: コミットの右クリックメニューを追加', '山田', 130, [['A', 'ui/js/ctxmenu.js', 380, 0]]),
    C('c17d8b1c3388', ['c18e2f7d4099'], 'feat: ブランチ一覧と切り替え', '山田', 160, [['A', 'ui/js/branches.js', 220, 0]]),
    C('c18e2f7d4099', ['c19a6c0e51ab'], 'feat: SVG ブランチグラフとコミットログ', '山田', 200, [['M', 'ui/index.html', 300, 40]]),
    C('c19a6c0e51ab', [], 'initial commit', '山田', 260, [['A', 'README.md', 60, 0], ['A', 'src-tauri/src/main.rs', 5, 0]]),
  ];
  let refs = [
    { name: 'main', kind: 'local', target: 'c02f91b7aa41', upstream: 'origin/main' },
    { name: 'feature/log-view', kind: 'local', target: 'c01a7e91f2c3', upstream: 'origin/feature/log-view' },
    { name: 'feature/merge-preview', kind: 'local', target: 'c11e40c9d8dd', upstream: null },
    { name: 'fix/push-timeout', kind: 'local', target: 'c09d2f6a1822', upstream: 'origin/fix/push-timeout' },
    { name: 'origin/main', kind: 'remote', target: 'c04c8e2a51bb' },
    { name: 'origin/feature/log-view', kind: 'remote', target: 'c03b2d4e10aa' },
    { name: 'origin/fix/push-timeout', kind: 'remote', target: 'c09d2f6a1822' },
    { name: 'v0.3.0', kind: 'tag', target: 'c10e3b8f4544' },
    { name: 'v0.2.0', kind: 'tag', target: 'c16a4e9f0277' },
  ];
  let headBranch = 'main';
  let headDetached = null;
  let worktree = [
    { path: 'ui/js/log-view.js', name: 'log-view.js', dir: 'ui\\js', indexStatus: '.', workStatus: 'M' },
    { path: 'ui/log.html', name: 'log.html', dir: 'ui', indexStatus: 'A', workStatus: '.' },
  ];

  const prefix = { local: 'refs/heads/', remote: 'refs/remotes/', tag: 'refs/tags/' };
  const byHash = () => new Map(commits.map((c) => [c.hash, c]));
  const refOf = (r) => refs.find((x) => x.name === r || prefix[x.kind] + x.name === r);
  const headHash = () => headDetached || (refOf(headBranch) || {}).target;
  function resolve(rev) {
    if (rev === 'HEAD') return headHash();
    const r = refOf(rev);
    if (r) return r.target;
    const c = commits.find((x) => x.hash.startsWith(rev));
    if (!c) throw new Error(`unknown revision: ${rev}`);
    return c.hash;
  }
  function ancestors(hash) {
    const map = byHash();
    const seen = new Set();
    const stack = [hash];
    while (stack.length) {
      const h = stack.pop();
      if (!h || seen.has(h) || !map.has(h)) continue;
      seen.add(h);
      stack.push(...map.get(h).parents);
    }
    return seen;
  }
  const range = (a, b) => {
    const ex = ancestors(resolve(a));
    const inc = ancestors(resolve(b));
    return commits.filter((c) => inc.has(c.hash) && !ex.has(c.hash));
  };
  const plain = (c) => ({ hash: c.hash, parents: c.parents.slice(), subject: c.subject, author: c.author, timestamp: c.timestamp });
  function aggregate(list) {
    const m = new Map();
    for (const c of list) for (const [st, path, a, d] of c.files) {
      const cur = m.get(path) || { path, status: st, additions: 0, deletions: 0 };
      cur.additions += a;
      cur.deletions += d;
      if (st === 'A') cur.status = 'A';
      m.set(path, cur);
    }
    return [...m.values()].sort((x, y) => x.path.localeCompare(y.path));
  }
  function diffFor(title) {
    return {
      title, additions: 2, deletions: 1, isBinary: false,
      hunks: [{ header: '@@ -10,4 +10,5 @@ function renderLog() {', lines: [
        { kind: 'ctx', oldLine: 10, newLine: 10, text: 'function renderLog() {' },
        { kind: 'del', oldLine: 11, newLine: null, text: '  const rows = state.commits;' },
        { kind: 'add', oldLine: null, newLine: 11, text: '  const rows = visibleCommits();' },
        { kind: 'add', oldLine: null, newLine: 12, text: '  layoutGraph(rows);' },
        { kind: 'ctx', oldLine: 12, newLine: 13, text: '  return rows;' },
        { kind: 'ctx', oldLine: 13, newLine: 14, text: '}' },
      ] }],
    };
  }
  const check = (name, state) => ({ name, state });
  const checksOf = (...items) => {
    const n = (s) => items.filter((i) => i.state === s).length;
    return { total: items.length, passed: n('passed'), failed: n('failed'), pending: n('pending'), partial: false, items };
  };
  const PR = (id, title, author, hoursAgo, source, head, extra) => ({
    id, title, author, source, head, url: `https://example.com/demo/pull/${id}`, createdAt: new Date((NOW - hoursAgo * H) * 1000).toISOString(),
    target: 'main', mine: false, reviewRequested: false, mergeState: '', draft: false, fromFork: false, conflict: false, review: '', commits: 1, checks: checksOf(), ...extra,
  });
  // #42 は取得済みのブランチ、ほかの 2 件はまだ手元にない PR
  const prs = [
    PR(42, 'ログ画面を追加する', '佐藤', 3, 'feature/log-view', 'c03b2d4e10aa', { commits: 3, mine: true, review: 'approved', checks: checksOf(check('ui-tests', 'passed'), check('rust-tests', 'passed'), check('build', 'passed')) }),
    PR(41, 'ダークテーマの配色を見直す', '高橋', 6, 'feature/dark-theme', 'd41000000000', { commits: 2, review: 'waiting', reviewRequested: true, checks: checksOf(check('ui-tests', 'passed'), check('rust-tests', 'passed'), check('build', 'pending')) }),
    PR(38, 'README に英語版を追加', 'Jane Doe', 50, 'docs/english', 'd38000000000', { fromFork: true, conflict: true, review: 'changes', checks: checksOf(check('ui-tests', 'failed'), check('build', 'passed')) }),
  ];
  const mergedPr = PR(30, 'Push と Fetch にタイムアウトを付ける', '田中', 40, 'fix/push-timeout', 'c09d2f6a1822', {
    state: 'merged', closedAt: new Date((NOW - 28 * H) * 1000).toISOString(), mergeCommit: 'c06f2c1d77ff', commits: 2, review: 'approved', checks: checksOf(check('build', 'passed')),
  });
  const newHash = () => Array.from({ length: 12 }, () => '0123456789abcdef'[Math.floor(Math.random() * 16)]).join('');
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const fail = (msg) => Promise.reject(msg);

  async function invoke(cmd, a = {}) {
    switch (cmd) {
      case 'lv_list_refs': {
        const out = refs.map((r) => {
          let ahead = 0;
          let behind = 0;
          if (r.kind === 'local' && r.upstream && refOf(r.upstream)) {
            ahead = range(r.upstream, r.name).length;
            behind = range(r.name, r.upstream).length;
          }
          return { name: r.name, refname: prefix[r.kind] + r.name, kind: r.kind, target: r.target, upstream: r.upstream || null, ahead, behind, gone: false, isHead: !headDetached && r.name === headBranch };
        });
        return { refs: out, head: headHash(), headBranch: headDetached ? null : headBranch };
      }
      case 'lv_get_log': {
        const starts = (a.refs && a.refs.length ? a.refs : refs.map((r) => r.name)).map(resolve);
        if (a.includeHead !== false) starts.push(headHash());
        const reach = new Set();
        starts.forEach((h) => ancestors(h).forEach((x) => reach.add(x)));
        return commits.filter((c) => reach.has(c.hash)).slice(0, a.limit || 400).map(plain);
      }
      case 'pr_list': {
        await wait(150);
        return { provider: 'github', remote: 'origin', knowsMe: true, total: prs.length, more: false, prs: JSON.parse(JSON.stringify(prs)) };
      }
      case 'pr_detail': {
        await wait(150);
        const pr = prs.find((p) => p.id === a.id);
        const files = pr.id === 42 ? aggregate(range('main', pr.head)) : [{ path: pr.id === 41 ? 'ui/style.css' : 'README.en.md', status: pr.id === 41 ? 'M' : 'A', additions: 57, deletions: pr.id === 41 ? 14 : 0 }];
        return { pr, body: 'プレビュー用の PR の説明です。\nブランチを選んで履歴を見られるようにします。', files, filesTotal: files.length, commits: pr.commits, checks: pr.checks, notes: [] };
      }
      case 'pr_for_commit': {
        await wait(150);
        if (a.hash !== mergedPr.mergeCommit) return null;
        const files = aggregate(commits.filter((c) => ['c09d2f6a1822', 'c13f5a7c2033'].includes(c.hash)));
        return { pr: mergedPr, body: '応答がないまま待ち続けないようにします。', files, filesTotal: files.length, commits: 2, checks: mergedPr.checks, notes: [] };
      }
      case 'lv_revision_files': {
        const to = a.to || headHash();
        const reversed = range(to, a.from).map(c => ({
          ...c,
          files: c.files.map(([status, path, add, del]) => [
            status === 'A' ? 'D' : status === 'D' ? 'A' : status, path, del, add,
          ]),
        }));
        const files = aggregate([...range(a.from, to), ...reversed]);
        if (!a.to) {
          for (const c of worktree) {
            if (!['?', 'U'].includes(c.workStatus) && !files.some(f => f.path === c.path)) {
              const status = c.workStatus === '.' ? c.indexStatus : c.workStatus;
              files.push({ path: c.path, status, additions: 2, deletions: status === 'A' ? 0 : 1 });
            }
          }
        }
        return files;
      }
      case 'lv_revision_diff': return diffFor(`${a.from} → ${a.to || '作業ツリー'} · ${a.filePath}`);
      case 'lv_compare': {
        await wait(150);
        const cmpOnly = range(a.base, a.compare);
        const baseOnly = range(a.compare, a.base);
        const touched = (list) => new Set(list.flatMap((c) => c.files.map((f) => f[1])));
        const tb = touched(baseOnly);
        const conflicts = [...touched(cmpOnly)].filter((p) => tb.has(p));
        return { compareOnly: cmpOnly.map(plain), baseOnly: baseOnly.map(plain), files: aggregate(cmpOnly), mergeBase: 'demo', conflicts, conflictError: null };
      }
      case 'lv_compare_file_diff': return diffFor(`${a.base}...${a.compare} · ${a.filePath}`);
      case 'lv_merge': {
        await wait(300);
        const cmpOnly = range(a.base, a.target);
        const baseOnly = range(a.target, a.base);
        const tb = new Set(baseOnly.flatMap((c) => c.files.map((f) => f[1])));
        const conflicts = [...new Set(cmpOnly.flatMap((c) => c.files.map((f) => f[1])))].filter((p) => tb.has(p));
        headBranch = a.base;
        headDetached = null;
        if (conflicts.length) return fail(`CONFLICT:${conflicts.join('\n')}`);
        if (!cmpOnly.length) return 'Already up to date.';
        const head = refOf(a.base);
        const target = resolve(a.target);
        if (a.method === 'ff-only' && baseOnly.length) return fail('fatal: Not possible to fast-forward, aborting.');
        if (a.method === 'ff-only' || (a.method === 'merge' && !baseOnly.length)) {
          head.target = target;
        } else if (a.method === 'squash') {
          const c = C(newHash(), [head.target], `Squashed commit of '${a.target}'`, 'あなた', 0, aggregate(cmpOnly).map((f) => [f.status, f.path, f.additions, f.deletions]));
          commits.unshift(c);
          head.target = c.hash;
        } else {
          const c = C(newHash(), [head.target, target], `Merge branch '${a.target}'`, 'あなた', 0);
          commits.unshift(c);
          head.target = c.hash;
        }
        return '';
      }
      case 'lv_merge_abort': case 'lv_rebase_abort': case 'ctx_abort_op': return '';
      case 'lv_rebase': return fail('デモではリベースを実行しません');
      case 'lv_push_branch': case 'fetch_repo': await wait(500); return '';
      case 'get_repo_status': return { repoPath: 'C:\\work\\demo', repoName: 'demo (Preview)', branch: headBranch, changes: JSON.parse(JSON.stringify(worktree)), operation: null };
      case 'get_commit_detail': {
        const c = byHash().get(a.hash);
        return { hash: c.hash, shortHash: c.hash.slice(0, 7), author: c.author, email: 'dev@example.com', date: new Date(c.timestamp * 1000).toLocaleString('ja-JP'), subject: c.subject, body: c.parents.length > 1 ? '' : 'プレビュー用のコミット本文です。' };
      }
      case 'get_commit_files': {
        const c = byHash().get(a.hash);
        return (c ? c.files : []).map(([status, path]) => ({ path, name: path.split('/').pop(), dir: path.split('/').slice(0, -1).join('\\'), status }));
      }
      case 'get_commit_file_diff': return diffFor(`${a.hash.slice(0, 7)} · ${a.filePath}`);
      case 'get_working_diff': return diffFor(a.filePath);
      case 'checkout_branch': {
        const name = a.isRemote ? a.branchName.replace(/^[^/]+\//, '') : a.branchName;
        if (a.isRemote && !refOf(name)) refs.splice(refs.filter((r) => r.kind === 'local').length, 0, { name, kind: 'local', target: resolve(a.branchName), upstream: a.branchName });
        headBranch = name;
        headDetached = null;
        return '';
      }
      case 'ctx_checkout_detached': headDetached = resolve(a.hash); return null;
      case 'ctx_create_branch_at':
      case 'ext_create_branch_from': {
        const name = (a.name || a.newName).trim();
        if (refOf(name)) return fail(`fatal: a branch named '${name}' already exists`);
        refs.splice(refs.filter((r) => r.kind === 'local').length, 0, { name, kind: 'local', target: resolve(a.hash || a.startPoint), upstream: null });
        headBranch = name;
        headDetached = null;
        return null;
      }
      case 'ctx_create_tag': refs.push({ name: a.name.trim(), kind: 'tag', target: resolve(a.hash) }); return null;
      case 'ctx_delete_tag': refs = refs.filter((x) => !(x.kind === 'tag' && x.name === a.name)); return null;
      case 'ctx_push_tag': return '';
      case 'ctx_delete_remote_tag': return '';
      case 'ext_rename_branch': { const r = refOf(a.oldName); r.name = a.newName.trim(); if (headBranch === a.oldName) headBranch = r.name; return ''; }
      case 'ext_delete_branch': {
        const r = refOf(a.name);
        const merged = ancestors(headHash()).has(r.target);
        if (!merged && !a.force) return fail(`UNMERGED:error: the branch '${a.name}' is not fully merged.`);
        refs = refs.filter((x) => x !== r);
        return '';
      }
      case 'ext_delete_remote_branch': refs = refs.filter((x) => !(x.kind === 'remote' && x.name === a.name)); return '';
      case 'ctx_cherry_pick': case 'ctx_revert_commit': {
        const src = byHash().get(resolve(a.hash));
        const head = refOf(headBranch);
        const c = C(newHash(), [head.target], cmd === 'ctx_revert_commit' ? `Revert "${src.subject}"` : src.subject, 'あなた', 0, src.files);
        commits.unshift(c);
        head.target = c.hash;
        return null;
      }
      case 'ctx_reset_to': refOf(headBranch).target = resolve(a.hash); return null;
      case 'hide_log_window': return null;
      default: return null;
    }
  }

  global.SideGitLogDemo = { invoke };
})(window);
