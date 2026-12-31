// Feature: ctxmenu - 変更ファイル行 / コミット行の右クリックメニュー。 Uses window.SideGit (see index.html).
(() => {
  const SG = window.SideGit;
  const Menu = window.SideGitContextMenu;
  if (!SG || !Menu) return;
  const { invoke, state, showToast, showError, askChoice, copyText, refreshAll } = SG;

  const hasRepo = () => (typeof SG.hasRepo === 'function' ? SG.hasRepo() : Boolean(state.currentRepo));

  // -------------------------------------------------------------------------
  // Reusable text prompt dialog: promptText({title, message, placeholder, value}) -> string | null
  // -------------------------------------------------------------------------
  function promptText({ title = '', message = '', placeholder = '', value = '', allowEmpty = false } = {}) {
    SG.cancelPrompt?.();
    return new Promise((resolve) => {
      const back = document.createElement('div');
      back.className = 'modal-backdrop open ctxmenu-prompt';
      back.setAttribute('role', 'dialog');
      back.setAttribute('aria-modal', 'true');
      back.innerHTML = `
        <div class="modal">
          <div class="modal-title"></div>
          <div class="modal-message"></div>
          <input type="text" class="prompt-input" spellcheck="false" autocomplete="off">
          <div class="modal-buttons">
            <button type="button" class="modal-btn" data-r="cancel">キャンセル</button>
            <button type="button" class="modal-btn primary" data-r="ok">OK</button>
          </div>
        </div>`;
      back.querySelector('.modal-title').textContent = title;
      const msg = back.querySelector('.modal-message');
      msg.textContent = message;
      if (!message) msg.style.display = 'none';
      const input = back.querySelector('.prompt-input');
      input.placeholder = placeholder;
      input.value = value;
      let done = false;
      const finish = (v) => {
        if (done) return;
        done = true;
        SG.cancelPrompt = null;
        document.removeEventListener('keydown', onKey, true);
        back.remove();
        resolve(v);
      };
      SG.cancelPrompt = () => finish(null);
      const submit = () => {
        const v = input.value.trim();
        if (v || allowEmpty) finish(v);
        else input.focus();
      };
      function onKey(e) {
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(null); }
        else if (e.key === 'Enter' && document.activeElement === input) { e.preventDefault(); e.stopPropagation(); submit(); }
      }
      document.addEventListener('keydown', onKey, true);
      back.querySelector('[data-r="ok"]').addEventListener('click', submit);
      back.querySelector('[data-r="cancel"]').addEventListener('click', () => finish(null));
      back.addEventListener('mousedown', (e) => { if (e.target === back) finish(null); });
      document.body.appendChild(back);
      input.focus();
      input.select();
    });
  }
  SG.promptText = promptText;

  async function mutate(fn, okMsg, errPrefix, version = state.repoVersion) {
    try {
      await fn();
      if (version !== state.repoVersion) return false;
      await refreshAll(true);
      if (version !== state.repoVersion) return false;
      if (okMsg) showToast(okMsg, 'success');
      return true;
    } catch (err) {
      if (version === state.repoVersion) showError(err, errPrefix);
      return false;
    }
  }

  // -------------------------------------------------------------------------
  // Changed file rows
  // -------------------------------------------------------------------------
  const joinAbs = (rel) => {
    const base = state.currentRepo.replace(/[\\/]+$/, '');
    const isPosix = base.startsWith('/') || (base.includes('/') && !base.includes('\\'));
    if (isPosix) {
      return `${base}/${String(rel).replace(/\\/g, '/').replace(/^\/+/, '')}`;
    }
    return `${base}\\${String(rel).replace(/\//g, '\\').replace(/^\\+/, '')}`;
  };

  // .gitignore のパターンとして特別な意味を持つ文字をエスケープする (ファイル名をそのまま一致させる)
  function ignoreEscape(text) {
    let t = text.replace(/[\\*?[\]]/g, (c) => `\\${c}`);
    if (/^[#!]/.test(t)) t = `\\${t}`;
    return t.replace(/ +$/, (sp) => sp.replace(/ /g, '\\ '));
  }

  async function addIgnore(pattern) {
    const repo = state.currentRepo;
    const version = state.repoVersion;
    try {
      const added = await invoke('ctx_add_to_gitignore', { repoPath: repo, pattern });
      if (version !== state.repoVersion) return;
      await refreshAll(true);
      if (version !== state.repoVersion) return;
      showToast(added ? `.gitignore に追加しました: ${pattern}` : `既に .gitignore にあります: ${pattern}`, added ? 'success' : 'info');
    } catch (err) {
      if (version === state.repoVersion) showError(err, '.gitignore に追加できませんでした');
    }
  }

  function fileMenuItems(row) {
    const f = row._file;
    const group = row.dataset.group;
    const staged = group === 's';
    const path = f.path;
    const bulkSelected = state.selectedChangeKeys?.has(row.dataset.key) && state.selectedChangeKeys.size > 1
      ? SG.selectedFilesInGroup?.(group) || []
      : [];
    const items = [];
    const conflicted = !staged && f.workStatus === '!';
    if (conflicted) {
      const isRebase = state.status?.operation === 'rebase';
      items.push(
        {
          label: isRebase ? 'リベース先を採用 (--ours)' : '自分の変更を採用 (--ours)',
          action: () => mutate(
            () => invoke('ctx_resolve_conflict', { repoPath: state.currentRepo, filePath: path, side: 'ours' }),
            `${f.name || path} を --ours で解決しました`,
            '競合を解決できませんでした'
          ),
        },
        {
          label: isRebase ? '適用中の変更を採用 (--theirs)' : '相手の変更を採用 (--theirs)',
          action: () => mutate(
            () => invoke('ctx_resolve_conflict', { repoPath: state.currentRepo, filePath: path, side: 'theirs' }),
            `${f.name || path} を --theirs で解決しました`,
            '競合を解決できませんでした'
          ),
        },
        { separator: true }
      );
    }
    if (bulkSelected.length > 1) {
      items.push({
        label: staged ? `選択した ${bulkSelected.length} 件をステージ解除` : `選択した ${bulkSelected.length} 件をステージ`,
        action: () => (staged ? SG.unstageFiles(bulkSelected) : SG.stageFiles(bulkSelected)),
      });
    } else {
      items.push({
        label: staged ? 'ステージ解除' : 'ステージ',
        action: () => row._actions.toggleStage(),
      });
    }
    if (!staged && row._actions.discard) {
      items.push({ label: f.workStatus === 'U' ? 'ファイルを削除 (変更を破棄)' : '変更を破棄', danger: true, action: () => row._actions.discard() });
    }
    items.push({ separator: true });
    items.push({ label: 'Diff を開く', action: () => row._actions.open() });
    if (typeof SG.openStashForm === 'function') items.push({ label: 'すべての変更をスタッシュに退避...', action: () => SG.openStashForm() });
    if (typeof SG.openFileHistory === 'function') items.push({ label: 'ファイル履歴', action: () => SG.openFileHistory(path) });
    if (typeof SG.openBlame === 'function') items.push({ label: 'Blame', action: () => SG.openBlame(path) });
    items.push({ separator: true });
    items.push({
      label: SG.isMac ? 'Finder で表示' : 'エクスプローラーで表示',
      action: () => invoke('ctx_reveal_in_explorer', { repoPath: state.currentRepo, filePath: path }).catch((e) => showError(e)),
    });
    items.push({
      label: '既定のアプリで開く',
      action: () => invoke('ctx_open_default', { repoPath: state.currentRepo, filePath: path }).catch((e) => showError(e)),
    });
    items.push({ separator: true });
    items.push({ label: '相対パスをコピー', action: async () => { await copyText(path); showToast('相対パスをコピーしました', 'success'); } });
    items.push({ label: '絶対パスをコピー', action: async () => { await copyText(joinAbs(path)); showToast('絶対パスをコピーしました', 'success'); } });
    if (f.workStatus === 'U' && !staged) {
      items.push({ separator: true });
      items.push({ label: '.gitignore に追加', action: () => addIgnore(`/${ignoreEscape(path)}`) });
      const slash = path.lastIndexOf('/');
      if (slash > 0) {
        const dir = path.slice(0, slash);
        items.push({ label: `.gitignore に追加 (フォルダ: /${dir}/)`, action: () => addIgnore(`/${ignoreEscape(dir)}/`) });
      }
      const name = slash >= 0 ? path.slice(slash + 1) : path;
      const dot = name.lastIndexOf('.');
      if (dot > 0 && dot < name.length - 1) {
        items.push({ label: `.gitignore に追加 (拡張子: *${name.slice(dot)})`, action: () => addIgnore(`*${ignoreEscape(name.slice(dot))}`) });
      }
    }
    return items;
  }

  function commitFileMenuItems(row) {
    const path = row._commitFile.path;
    const commit = row._commit;
    const items = [
      { label: 'Diff を開く', action: () => row._actions.open() },
    ];
    if (commit && commit.hash && typeof SG.restoreFileAt === 'function') {
      items.push({
        label: 'このコミット時点のファイルを復元',
        danger: true,
        action: () => SG.restoreFileAt(commit.hash, path, commit.shortHash),
      });
    }
    items.push(
      { separator: true },
      {
        label: SG.isMac ? 'Finder で表示' : 'エクスプローラーで表示',
        action: () => invoke('ctx_reveal_in_explorer', { repoPath: state.currentRepo, filePath: path }).catch((e) => showError(e)),
      },
      { separator: true },
      { label: '相対パスをコピー', action: async () => { await copyText(path); showToast('相対パスをコピーしました', 'success'); } },
      { label: '絶対パスをコピー', action: async () => { await copyText(joinAbs(path)); showToast('絶対パスをコピーしました', 'success'); } },
    );
    return items;
  }

  // -------------------------------------------------------------------------
  // Commit rows
  // -------------------------------------------------------------------------
  async function conflictDialog(kind, label, detail) {
    const repo = state.currentRepo;
    const version = state.repoVersion;
    const r = await askChoice({
      title: `${label}で競合が発生しました`,
      message: `${detail.replace(/^CONFLICT:/, '').trim()}\n\n競合を解消してコミットするか、操作を中止 (--abort) してください。`,
      buttons: [
        { label: '閉じる (手動で解消)', value: null, autofocus: true },
        { label: `${label}を中止`, value: 'abort', kind: 'danger' },
      ],
    });
    if (version !== state.repoVersion) return;
    if (r === 'abort') {
      await mutate(() => invoke('ctx_abort_op', { repoPath: repo, kind }), `${label}を中止しました`, '中止できませんでした', version);
    } else {
      await refreshAll(true);
    }
  }

  async function pickOrRevert(c, cmd, kind, label) {
    const repo = state.currentRepo;
    const version = state.repoVersion;
    const ok = await askChoice({
      title: `${label}しますか?`,
      message: `${c.shortHash}  ${c.subject}\n\n現在のブランチに対して実行します。`,
      buttons: [{ label: 'キャンセル', value: null, autofocus: true }, { label, value: true, kind: 'primary' }],
    });
    if (!ok || version !== state.repoVersion) return;
    try {
      await invoke(cmd, { repoPath: repo, hash: c.hash });
      if (version !== state.repoVersion) return;
      SG.resetHeadState?.();
      await refreshAll(true);
      if (version !== state.repoVersion) return;
      showToast(`${label}しました: ${c.shortHash}`, 'success');
    } catch (err) {
      if (version !== state.repoVersion) return;
      const text = String(err && err.message ? err.message : err);
      if (text.startsWith('CONFLICT:')) await conflictDialog(kind, label, text);
      else { showError(err, `${label}できませんでした`); await refreshAll(true); }
    }
  }

  async function resetTo(c, mode) {
    const repo = state.currentRepo;
    const version = state.repoVersion;
    const names = { soft: 'Soft', mixed: 'Mixed', hard: 'Hard' };
    const desc = {
      soft: 'HEAD だけを移動します。変更はステージ済みのまま残ります。',
      mixed: 'HEAD とインデックスを移動します。変更は作業ツリーに残ります。',
      hard: 'HEAD・インデックス・作業ツリーを移動します。コミットしていない変更はすべて失われます。この操作は元に戻せません。',
    };
    const ok = await askChoice({
      title: `現在のブランチを ${c.shortHash} へ ${names[mode]} リセットしますか?`,
      message: `${c.subject}\n\n${desc[mode]}`,
      buttons: [
        { label: 'キャンセル', value: null, autofocus: true },
        { label: `${names[mode]} リセット`, value: true, kind: mode === 'hard' ? 'danger' : 'primary' },
      ],
    });
    if (!ok || version !== state.repoVersion) return;
    await mutate(async () => {
      await invoke('ctx_reset_to', { repoPath: repo, hash: c.hash, mode });
      if (version === state.repoVersion) SG.resetHeadState?.();
    }, `${c.shortHash} へリセットしました (${mode})`, 'リセットできませんでした', version);
  }

  async function checkoutDetached(c) {
    const repo = state.currentRepo;
    const version = state.repoVersion;
    const ok = await askChoice({
      title: `${c.shortHash} をチェックアウトしますか?`,
      message: `${c.subject}\n\nHEAD が分離 (detached HEAD) 状態になります。ブランチに戻るまで新しいコミットはどのブランチにも属しません。`,
      buttons: [{ label: 'キャンセル', value: null, autofocus: true }, { label: 'チェックアウト', value: true, kind: 'primary' }],
    });
    if (!ok || version !== state.repoVersion) return;
    await mutate(async () => {
      await invoke('ctx_checkout_detached', { repoPath: repo, hash: c.hash });
      if (version === state.repoVersion) SG.resetHeadState?.();
    }, `${c.shortHash} をチェックアウトしました`, 'チェックアウトできませんでした', version);
  }

  async function branchHere(c) {
    const repo = state.currentRepo;
    const version = state.repoVersion;
    const name = await promptText({ title: 'ここからブランチを作成', message: `${c.shortHash}  ${c.subject}\n作成後、そのブランチへ切り替えます。`, placeholder: 'ブランチ名' });
    if (!name || version !== state.repoVersion) return;
    await mutate(async () => {
      await invoke('ctx_create_branch_at', { repoPath: repo, name, hash: c.hash });
      if (version === state.repoVersion) SG.resetHeadState?.();
    }, `ブランチ ${name} を作成しました`, 'ブランチを作成できませんでした', version);
  }

  async function tagHere(c) {
    const repo = state.currentRepo;
    const version = state.repoVersion;
    const name = await promptText({ title: 'タグを作成', message: `${c.shortHash}  ${c.subject}`, placeholder: 'タグ名' });
    if (!name || version !== state.repoVersion) return;
    const msg = await promptText({ title: 'タグのメッセージ (任意)', message: '入力すると注釈付きタグになります。空のまま OK で軽量タグを作成します。', placeholder: 'メッセージ', allowEmpty: true });
    // 空文字は軽量タグの確定、null はダイアログのキャンセル。
    if (msg === null || version !== state.repoVersion) return;
    await mutate(
      () => invoke('ctx_create_tag', { repoPath: repo, name, hash: c.hash, message: msg || null }),
      `タグ ${name} を作成しました`,
      'タグを作成できませんでした',
      version
    );
  }

  async function pushTag(name) {
    const repo = state.currentRepo;
    const version = state.repoVersion;
    try {
      await window.SideGitTransfers.run(invoke, 'push', repo, 'ctx_push_tag', { name });
      if (version !== state.repoVersion) return;
      await refreshAll(true);
      if (version === state.repoVersion) showToast(`タグ ${name} を Push しました`, 'success');
    } catch (err) {
      if (version !== state.repoVersion) return;
      if (window.SideGitTransfers.cancelled(err)) {
        showToast(`タグ ${name} の Push をキャンセルしました`);
      } else {
        showError(err, 'タグを Push できませんでした');
      }
    }
  }

  async function deleteTag(name) {
    const repo = state.currentRepo;
    const version = state.repoVersion;
    const ok = await askChoice({
      title: 'ローカルタグを削除',
      message: `ローカルのタグ「${name}」を削除しますか?`,
      buttons: [
        { label: 'キャンセル', value: null, autofocus: true },
        { label: '削除', value: true, kind: 'danger' },
      ],
    });
    if (!ok || version !== state.repoVersion) return;
    await mutate(() => invoke('ctx_delete_tag', { repoPath: repo, name }), `タグ ${name} を削除しました`, 'タグを削除できませんでした', version);
  }

  async function deleteRemoteTag(name) {
    const repo = state.currentRepo;
    const version = state.repoVersion;
    const ok = await askChoice({
      title: 'リモートタグを削除',
      message: `リモートのタグ「${name}」を削除します (git push --delete refs/tags/${name})。\n他のメンバーにも影響します。続けますか?`,
      buttons: [
        { label: 'キャンセル', value: null, autofocus: true },
        { label: 'リモートから削除', value: true, kind: 'danger' },
      ],
    });
    if (!ok || version !== state.repoVersion) return;
    await mutate(() => invoke('ctx_delete_remote_tag', { repoPath: repo, name }), `リモートタグ ${name} を削除しました`, 'リモートタグを削除できませんでした', version);
  }

  function commitMenuItems(c) {
    const isHead = (c.refs || []).some((r) => r.kind === 'head');
    const items = [];
    if (isHead && typeof SG.enterAmendMode === 'function') {
      items.push({ label: '直前のコミットを修正 (amend)', action: () => SG.enterAmendMode() });
      if (typeof SG.undoLastCommit === 'function') {
        items.push({
          label: '直前のコミットを取り消す (変更はステージに残す)',
          disabled: !(c.parents && c.parents.length > 0),
          action: () => SG.undoLastCommit(),
        });
      }
      items.push({ separator: true });
    }
    items.push(
      { label: 'このコミットをチェックアウト', action: () => checkoutDetached(c) },
      { label: 'ここからブランチを作成...', action: () => branchHere(c) },
      { label: 'タグを作成...', action: () => tagHere(c) },
    );
    const tags = (c.refs || []).filter((r) => r.kind === 'tag');
    if (tags.length > 0) {
      for (const t of tags) {
        items.push(
          { label: `タグ "${t.label}" を Push`, action: () => pushTag(t.label) },
          { label: `タグ "${t.label}" を削除...`, danger: true, action: () => deleteTag(t.label) },
          { label: `リモートタグ "${t.label}" を削除...`, danger: true, action: () => deleteRemoteTag(t.label) },
        );
      }
    }
    items.push(
      { separator: true },
      { label: 'Cherry-pick (現在のブランチへ)', action: () => pickOrRevert(c, 'ctx_cherry_pick', 'cherry-pick', 'Cherry-pick') },
      { label: 'Revert', action: () => pickOrRevert(c, 'ctx_revert_commit', 'revert', 'Revert') },
      { separator: true },
      { label: '現在のブランチをここへリセット: Soft', action: () => resetTo(c, 'soft') },
      { label: '現在のブランチをここへリセット: Mixed', action: () => resetTo(c, 'mixed') },
      { label: '現在のブランチをここへリセット: Hard', danger: true, action: () => resetTo(c, 'hard') },
      { separator: true },
      { label: `ハッシュをコピー (${c.shortHash})`, action: async () => { await copyText(c.hash); showToast(`ハッシュをコピーしました: ${c.shortHash}`, 'success'); } },
      { label: 'メッセージをコピー', action: async () => { await copyText(c.subject); showToast('コミットメッセージをコピーしました', 'success'); } }
    );
    if (typeof SG.toggleCommitFiles === 'function') {
      items.push({ separator: true });
      items.push({
        label: state.expandedCommitHash === c.hash ? '変更ファイルを閉じる' : '変更ファイルを表示',
        action: () => SG.toggleCommitFiles(c),
      });
    }
    return items;
  }

  // -------------------------------------------------------------------------
  // Delegated listeners (capture phase so they run before the legacy per-row menu)
  // -------------------------------------------------------------------------
  const changes = document.getElementById('changesList');
  if (changes) {
    changes.addEventListener('contextmenu', (e) => {
      const row = e.target.closest('.file-row');
      if (!row || !row._file || !hasRepo()) return;
      e.preventDefault();
      e.stopPropagation();
      Menu.show(e, fileMenuItems(row));
    }, true);
  }

  const graph = document.getElementById('graphList');
  if (graph) {
    graph.addEventListener('contextmenu', (e) => {
      const fileRow = e.target.closest('.commit-file-row');
      if (fileRow && fileRow._commitFile && hasRepo()) {
        e.preventDefault();
        e.stopPropagation();
        Menu.show(e, commitFileMenuItems(fileRow));
        return;
      }
      const row = e.target.closest('.commit-row');
      if (!row || !row._commit || !hasRepo()) return;
      e.preventDefault();
      e.stopPropagation();
      Menu.show(e, commitMenuItems(row._commit));
    }, true);
  }
})();
