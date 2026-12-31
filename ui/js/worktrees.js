// Worktree review uses the shared read-only Diff window. Never switch the active repository.
(() => {
  const S = window.SideGit;
  const { $, invoke, state, escapeHtml: esc, relTime, showError } = S;
  const panel = $('worktrees'), trigger = $('btnWorktrees');
  const list = $('wtList'), detail = $('wtDetail'), base = $('wtBase');
  let data, selected, tab = 'changes', adding = false, busy = false;
  let listId = 0, viewId = 0, loading = false;
  const unread = new Set();
  const tree = () => data?.trees.find(t => t.path === selected);
  const name = t => t.branch || 'Detached HEAD · ' + t.head.slice(0, 8);
  const short = ref => ref.replace(/^refs\/(heads|remotes)\//, '');
  const options = refs => refs.map(r => `<option value="${esc(r)}">${esc(short(r))}</option>`).join('');
  const info = text => `<div class="wt-info">${esc(text)}</div>`;
  const error = text => `<div class="wt-info wt-error">${esc(text)}</div>`;

  async function call(cmd, args) {
    if (S.isTauri) return invoke(cmd, args);
    const commits = await invoke('get_commit_log', { limit: 2 });
    const changes = [{ path: 'ui/index.html', index: ' ', work: 'M' }];
    const refs = ['refs/heads/main', 'refs/heads/codex/search'];
    if (cmd === 'worktree_list') return { refs, base: args.base || refs[0], trees: [
      { path: 'C:/SideGit', current: true, primary: true, branch: 'main', changes: [], ahead: 0, latest: commits[1] },
      { path: 'C:/worktrees/search', branch: 'codex/search', changes, ahead: 2, latest: commits[0] },
    ] };
    if (cmd === 'worktree_commits') return commits;
    if (cmd === 'worktree_compare') return { files: changes, start: 'demo' };
    if (cmd === 'worktree_diff') return invoke('get_working_diff', args);
    throw new Error('この操作はデスクトップ版で利用できます');
  }

  function leaveReview() {
    ++viewId;
    S.beginDiffRequest();
    if (state.currentDiff?.context?.kind === 'worktree' && state.isExpanded) S.setExpanded(false);
  }

  function toggle(open) {
    panel.hidden = !open;
    $('sidebar').hidden = open;
    trigger.setAttribute('aria-expanded', String(open));
    adding = false;
    if (open) {
      if (state.isExpanded) S.setExpanded(false);
      render();
      refresh();
    } else {
      leaveReview();
      trigger.focus();
    }
  }

  S.worktreeReset = () => {
    if (!panel.hidden) toggle(false);
    ++listId;
    loading = false;
    data = selected = null;
    tab = 'changes';
    unread.clear();
    badge();
    base.replaceChildren();
    list.replaceChildren();
    detail.replaceChildren();
  };

  const overlapBox = $('wtOverlap');
  function renderOverlaps() {
    const items = data?.overlaps || [];
    const near = items.some(item => item.nearby);
    trigger.classList.toggle('overlap', !!items.length);
    trigger.classList.toggle('nearby', near);
    overlapBox.hidden = !items.length || adding;
    const rows = overlapBox.querySelector('div');
    rows.replaceChildren();
    if (!items.length) {
      overlapBox.open = false;
      return;
    }
    trigger.title += ' · 重複 ' + items.length + ' ファイル';
    overlapBox.querySelector('summary').textContent = '変更の重複 ' + items.length + '件' +
      (near ? ' · 同じ行付近あり' : '');
    for (const item of items) {
      const trees = item.trees.map(i => data.trees[i]);
      const row = document.createElement('button');
      row.className = 'wt-row' + (item.nearby ? ' nearby' : '');
      row.textContent = (item.nearby ? '行付近 · ' : '同一パス · ') + item.path;
      const sub = document.createElement('small');
      sub.textContent = trees.map(name).join(' / ') + ' · 差分を比較';
      row.title = item.path + '\n' + sub.textContent;
      row.append(sub);
      row.onclick = () => compareOverlap(item, trees);
      rows.append(row);
    }
  }

  async function compareOverlap(item, trees) {
    const current = S.beginDiffRequest(), id = viewId;
    const path = item.path;
    const combined = { title: path, hunks: [], additions: 0, deletions: 0, isBinary: false };
    try {
      for (const t of trees) {
        const f = t.changes.find(c => c.path === path);
        const args = { repoPath: t.path, filePath: path };
        const parts = [];
        if (f?.work === '?') parts.push(['未追跡', 'get_working_diff', { staged: false, isUntracked: true }]);
        else if (item.start) parts.push(['分岐点から', 'worktree_diff', { start: item.start }]);
        else if (f) {
          if (f.index !== ' ') parts.push(['Staged', 'get_working_diff', { staged: true, isUntracked: false }]);
          if (f.work !== ' ') parts.push(['未ステージ', 'get_working_diff', { staged: false, isUntracked: false }]);
        }
        for (const [label, cmd, extra] of parts) {
          const diff = await invoke(cmd, { ...args, ...extra });
          if (!current() || id !== viewId) return;
          const title = name(t) + ' · ' + label + '  ';
          combined.additions += diff.additions || 0;
          combined.deletions += diff.deletions || 0;
          if (!diff.hunks.length) combined.hunks.push({ header: title + (diff.isBinary ? 'バイナリ' : 'テキスト差分なし'), lines: [] });
          for (const h of diff.hunks) combined.hunks.push({ ...h, header: title + h.header });
        }
      }
      await S.showDiff(combined, { kind: 'worktree', label: '重複を比較', path });
    } catch (err) { if (current() && id === viewId) showError(err); }
  }

  function badge() {
    const count = data?.trees.filter(t => !t.primary).length ?? 0;
    $('wtCount').hidden = count === 0;
    $('wtCount').textContent = count ? String(count) : '';
    trigger.title = 'Worktree 一覧・追加・削除' + (data ? '（追加分 ' + count + ' 件）' : '') +
      (unread.size ? ' · 更新あり ' + unread.size + ' 件' : '');
    trigger.classList.toggle('updated', unread.size > 0);
    renderOverlaps();
  }

  async function refresh(auto = false) {
    if (!S.hasRepo() || busy || (auto && (loading || adding))) return;
    const id = ++listId;
    loading = true;
    try {
      const next = await call('worktree_list', { repoPath: state.currentRepo, base: base.value || data?.base || '' });
      if (id !== listId) return;
      const prev = data;
      if (prev) {
        for (const t of next.trees) {
          if (t.primary) continue;
          const old = prev.trees.find(o => o.path === t.path);
          if (!old || t.head !== old.head || JSON.stringify(t.changes) !== JSON.stringify(old.changes)) unread.add(t.path);
        }
        for (const p of unread) if (!next.trees.some(t => t.path === p)) unread.delete(p);
      }
      const before = tree();
      data = next;
      if (!tree()) {
        if (before) leaveReview();
        selected = next.trees.find(t => !t.current && !t.unavailable)?.path || next.trees[0]?.path;
        tab = 'changes';
      }
      if (!panel.hidden && !adding) unread.delete(selected);
      badge();
      if (panel.hidden || adding) return;
      if (auto && JSON.stringify(prev) === JSON.stringify(next) && !list.querySelector('.wt-error')) return;
      const changed = prev?.base !== next.base || JSON.stringify(before) !== JSON.stringify(tree());
      if (changed && before) leaveReview();
      render(!auto || changed);
    } catch (err) {
      if (id === listId && !panel.hidden) list.innerHTML = error(err);
    } finally {
      if (id === listId) loading = false;
    }
  }

  function render(updateDetail = true) {
    base.disabled = !data || adding;
    $('wtAdd').disabled = !data || adding || !data.refs.length;
    $('wtRefresh').disabled = adding;
    list.hidden = adding;
    overlapBox.hidden = adding || !data?.overlaps?.length;
    if (!data) {
      list.innerHTML = info('Worktree を取得中…');
      detail.replaceChildren();
      return;
    }
    base.innerHTML = options(data.refs);
    base.value = data.base;
    const scroll = list.scrollTop;
    list.innerHTML = data.trees.map((t, i) => {
      const ai = /(?:^|[\\/._-])(codex|claude)(?:[\\/._-]|$)/i.exec(t.path + '/' + t.branch)?.[1];
      const status = t.unavailable ? '利用不可' : t.error ? '取得失敗' :
        t.changes.length ? `<em>変更 ${t.changes.length}</em>` : 'Clean';
      return `<button class="wt-row ${t.path === selected ? 'selected' : ''}" data-tree="${i}" title="${esc(t.path)}">
        ${unread.has(t.path) ? '<em>● </em>' : ''}${ai ? '<b class="wt-agent" title="パス・ブランチ名から推定">' + esc(ai.toUpperCase()) + '</b> ' : ''}${esc(name(t))}
        <small>${t.current ? '現在地 · ' : ''}${t.locked ? 'ロック中 · ' : ''}${status} ${t.ahead == null ? '' : ' · コミット +' + t.ahead}</small>
        ${t.latest ? `<small><time>${relTime(t.latest.timestamp)}</time>${esc(t.latest.subject)}</small>` : ''}
      </button>`;
    }).join('');
    list.scrollTop = scroll;
    if (updateDetail) renderDetail();
  }

  function renderDetail() {
    const id = ++viewId, t = tree();
    if (!t || t.unavailable || t.error) {
      detail.innerHTML = error(t?.error || 'この Worktree は利用できません');
      return;
    }
    const blocked = t.primary || t.current || t.locked || t.changes.length;
    detail.innerHTML = info(name(t) + '\n' + t.path) + `
      <div class="wt-bar"><button id="wtExplorer">${S.isMac ? 'Finder' : 'Explorer'}</button><button id="wtCode">VS Code</button>
        <button id="wtRemove" class="wt-remove" ${blocked ? 'disabled title="メイン・現在地・ロック中・変更ありは削除できません"' : ''}>削除</button></div>
      <div class="wt-bar wt-tabs">${[['changes','未コミット'],['commits','コミット'],['all','全差分']].map(([key,label]) =>
        `<button data-tab="${key}" class="${tab === key ? 'selected' : ''}">${label}</button>`).join('')}</div>
      <div id="wtContent"></div>`;
    const content = $('wtContent');
    for (const [btn, cmd] of [['wtExplorer','open_in_explorer'],['wtCode','worktree_code']]) {
      $(btn).onclick = () => call(cmd, { path: t.path }).catch(err => showError(err));
    }
    $('wtRemove').onclick = () => removeTree(t);
    for (const btn of detail.querySelectorAll('[data-tab]')) btn.onclick = () => {
      leaveReview();
      tab = btn.dataset.tab;
      renderDetail();
    };

    function file(box, path, status, args) {
      const row = document.createElement('button');
      row.className = 'wt-row wt-file';
      row.dataset.status = status;
      row.title = path;
      row.innerHTML = '<b>' + esc(status) + '</b>' + esc(path);
      row.onclick = async () => {
        const current = S.beginDiffRequest();
        try {
          const { hash, start } = args;
          const cmd = hash ? 'get_commit_file_diff' : start ? 'worktree_diff' : 'get_working_diff';
          const diff = await callDiff(cmd, { repoPath: t.path, filePath: path, ...args });
          if (!current() || id !== viewId) return;
          detail.querySelector('.wt-file.selected')?.classList.remove('selected');
          row.classList.add('selected');
          S.markSelection('wt:' + path);
          const label = hash ? hash.slice(0, 8) : tab === 'all' ? '全差分' : args.staged ? 'Staged' : '未ステージ';
          await S.showDiff({ ...diff, title: name(t) + ' · ' + path }, { kind: 'worktree', label, path });
        } catch (err) { if (current() && id === viewId) showError(err); }
      };
      box.append(row);
    }
    function callDiff(cmd, args) {
      return cmd === 'worktree_diff' ? call(cmd, args) : invoke(cmd, args);
    }

    if (tab === 'changes') {
      for (const [label, key, untracked] of [['Staged','index',false],['Unstaged','work',false],['Untracked','work',true]]) {
        const rows = t.changes.filter(f => f[key] !== ' ' && (f[key] === '?') === untracked);
        if (!rows.length) continue;
        content.insertAdjacentHTML('beforeend', info(label));
        for (const f of rows) file(content, f.path, f[key], { staged: key === 'index', isUntracked: untracked });
      }
      if (!t.changes.length) content.innerHTML = info('未コミットの変更はありません');
      return;
    }
    const args = { repoPath: t.path, base: data.base };
    content.innerHTML = info('読み込み中…');
    if (tab === 'all') {
      call('worktree_compare', args).then(({ start, files }) => {
        if (id !== viewId) return;
        content.innerHTML = info(files.length ? '分岐点 ' + start.slice(0, 8) + ' → 作業ツリー' : '差分はありません');
        for (const f of files) file(content, f.path, f.work, f.work === '?' ? { staged: false, isUntracked: true } : { start });
      }).catch(err => { if (id === viewId) content.innerHTML = error(err); });
      return;
    }
    async function page(skip) {
      try {
        const commits = await call('worktree_commits', { ...args, skip });
        if (id !== viewId) return;
        if (!skip) content.innerHTML = commits.length ? '' : info('比較元にないコミットはありません');
        for (const c of commits) {
          const row = document.createElement('button'), files = document.createElement('div');
          row.className = 'wt-row';
          row.innerHTML = `<b>${esc(c.hash.slice(0, 8))}</b> ${esc(c.subject)}<small>${esc(c.author)} · ${relTime(c.timestamp)}</small>`;
          row.title = c.subject;
          content.append(row, files);
          row.onclick = async () => {
            if (files.childElementCount) { files.hidden = !files.hidden; return; }
            files.innerHTML = info('読み込み中…');
            try {
              const params = { repoPath: t.path, hash: c.hash };
              const [meta, paths] = await Promise.all([invoke('get_commit_detail', params), invoke('get_commit_files', params)]);
              files.innerHTML = info(meta.subject + '\n' + (meta.body || meta.date || ''));
              for (const f of paths) file(files, f.path, f.status, { hash: c.hash });
            } catch (err) { files.innerHTML = error(err); }
          };
        }
        if (commits.length === 100) {
          const more = document.createElement('button');
          more.textContent = 'さらに読み込む';
          more.onclick = () => { more.remove(); page(skip + commits.length); };
          content.append(more);
        }
      } catch (err) { if (id === viewId) content.innerHTML = error(err); }
    }
    page(0);
  }

  async function mutate(cmd, args) {
    if (busy) return;
    const version = state.repoVersion;
    busy = true;
    ++listId;
    loading = false;
    try {
      await call(cmd, { repoPath: state.currentRepo, ...args });
      if (version !== state.repoVersion) return;
      adding = false;
      selected = cmd === 'worktree_add'
        ? args.path.replaceAll('\\', '/').replace(/\/+$/, '')
        : null;
      tab = 'changes';
      leaveReview();
      S.showToast(cmd === 'worktree_add' ? 'Worktree を追加しました' : 'Worktree を削除しました');
      S.refreshAll();
    } catch (err) {
      if (version === state.repoVersion) showError(err);
    } finally {
      busy = false;
      if (!adding) refresh();
    }
  }

  async function removeTree(t) {
    const version = state.repoVersion;
    const ok = await S.askChoice({
      title: 'Worktree を削除しますか？',
      message: name(t) + '\n' + t.path + '\n\n作業フォルダを削除します。' +
        (t.branch ? 'ブランチとコミットは残ります。' : 'ブランチに保存されていないコミットがある場合は中止します。'),
      buttons: [{ label: '削除', kind: 'danger', value: true }, { label: 'キャンセル', autofocus: true }],
    });
    if (ok && version === state.repoVersion && selected === t.path && !panel.hidden) {
      await mutate('worktree_remove', { path: t.path, head: t.head, branch: t.branch });
    }
  }

  $('wtAdd').onclick = () => {
    leaveReview();
    adding = true;
    render(false);
    const local = data.refs.filter(r => r.startsWith('refs/heads/') && !data.trees.some(t => t.branch === short(r)));
    detail.innerHTML = `<form id="wtForm">
      <strong>Worktree を追加</strong>
      <label>ブランチ<select id="wtMode"><option value="new">新規作成</option>
        <option value="existing" ${local.length ? '' : 'disabled'}>既存のローカルブランチ</option></select></label>
      <label id="wtNewLabel">新しいブランチ名<input id="wtNew" placeholder="codex/feature" required></label>
      <label id="wtStartLabel">作成元<select id="wtStart">${options(data.refs)}</select></label>
      <select aria-label="既存のブランチ" hidden id="wtExisting">${options(local)}</select>
      <label>作成先（新規または空のフォルダ）
        <span class="wt-bar"><input id="wtPath" required placeholder="絶対パス"><button type="button" id="wtPick">参照</button></span>
      </label>
      <div class="wt-bar"><button type="submit">追加する</button><button type="button" id="wtCancel">キャンセル</button></div>
    </form>`;
    const form = $('wtForm');
    $('wtStart').value = data.base;
    $('wtMode').onchange = () => {
      const existing = $('wtMode').value === 'existing';
      $('wtNewLabel').hidden = $('wtStartLabel').hidden = existing;
      $('wtNew').required = $('wtExisting').hidden = !existing;
    };
    $('wtPick').onclick = async () => {
      try {
        const path = await call('pick_repo_folder', {});
        if (path && form.isConnected) $('wtPath').value = path;
      } catch (err) { showError(err); }
    };
    $('wtCancel').onclick = () => { adding = false; render(); refresh(); };
    form.onsubmit = async event => {
      event.preventDefault();
      const existing = $('wtMode').value === 'existing';
      const branch = existing ? short($('wtExisting').value) : $('wtNew').value.trim();
      const path = $('wtPath').value.trim();
      if (!branch || !path) return;
      const button = form.querySelector('[type=submit]');
      button.disabled = true;
      await mutate('worktree_add', { path, branch, existing, base: $('wtStart').value });
      button.disabled = false;
    };
    $('wtNew').focus();
  };

  trigger.onclick = () => toggle(panel.hidden);
  $('wtClose').onclick = () => toggle(false);
  $('wtRefresh').onclick = () => refresh();
  base.onchange = () => { leaveReview(); refresh(); };
  list.onclick = event => {
    const row = event.target.closest('[data-tree]');
    if (!row) return;
    leaveReview();
    selected = data.trees[row.dataset.tree].path;
    unread.delete(selected);
    badge();
    tab = 'changes';
    render();
  };

  // Poll only the active repository, without attaching a recursive watcher per worktree.
  let tick = 0;
  setInterval(() => {
    if (++tick % 6 === 0 || !panel.hidden) refresh(true);
  }, 10000);
})();
