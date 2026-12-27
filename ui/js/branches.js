// Feature: branches. Uses window.SideGit (see index.html).
(() => {
  const G = window.SideGit;
  if (!G) return;
  const { invoke, state, escapeHtml, showToast, showError, askChoice, copyText } = G;

  function repo() { return state.currentRepo; }

  function meta(b) {
    const parts = [];
    if (!b.isRemote) {
      if (b.gone) parts.push('<span class="br-sync br-gone" title="上流ブランチは削除されています">上流なし</span>');
      else if (b.upstream && (b.ahead || b.behind)) {
        const t = `${b.ahead ? '↑' + b.ahead : ''}${b.ahead && b.behind ? ' ' : ''}${b.behind ? '↓' + b.behind : ''}`;
        parts.push(`<span class="br-sync" title="${escapeHtml(b.upstream)} に対して 先行 ${b.ahead} / 遅れ ${b.behind}">${t}</span>`);
      }
    }
    if (b.commitTs) parts.push(`<span class="br-time">${escapeHtml(G.relTime(b.commitTs))}</span>`);
    return parts.length ? `<span class="br-meta">${parts.join('')}</span>` : '';
  }

  async function afterChange(msg, version = state.repoVersion) {
    if (version !== state.repoVersion) return;
    state.commitFilesCache && state.commitFilesCache.clear();
    state.expandedCommitHash = null;
    await G.refreshAll(true);
    if (version !== state.repoVersion) return;
    if (msg) showToast(msg, 'success');
  }

  async function checkout(b) {
    await G.handleCheckoutBranch(b);
  }

  async function rename(b) {
    const targetRepo = repo();
    const version = state.repoVersion;
    const name = await promptName('ブランチ名を変更', `「${b.name}」の新しい名前`, b.name);
    if (!name || name === b.name || version !== state.repoVersion) return;
    try {
      await invoke('ext_rename_branch', { repoPath: targetRepo, oldName: b.name, newName: name });
      await afterChange(`ブランチ名を変更しました: ${b.name} → ${name}`, version);
    } catch (err) {
      if (version === state.repoVersion) showError(err, 'ブランチ名を変更できませんでした');
    }
  }

  async function del(b) {
    if (b.isCurrent) { showToast('現在のブランチは削除できません', 'error'); return; }
    if (b.isRemote) return delRemote(b);
    const targetRepo = repo();
    const version = state.repoVersion;
    const ok = await askChoice({
      title: 'ブランチを削除',
      message: `ローカルブランチ「${b.name}」を削除しますか?`,
      buttons: [
        { label: 'キャンセル', value: null, autofocus: true },
        { label: '削除', value: true, kind: 'danger' },
      ],
    });
    if (!ok || version !== state.repoVersion) return;
    try {
      await invoke('ext_delete_branch', { repoPath: targetRepo, name: b.name, force: false });
      await afterChange(`ブランチを削除しました: ${b.name}`, version);
    } catch (err) {
      // 移動先に同名のブランチがあっても強制削除を提案しない。
      if (version !== state.repoVersion) return;
      if (String(err).startsWith('UNMERGED:')) {
        const force = await askChoice({
          title: '未マージのブランチです',
          message: `「${b.name}」にはまだマージされていないコミットがあります。\n強制削除すると、それらのコミットは(reflog 以外から)辿れなくなります。強制削除しますか?`,
          buttons: [
            { label: 'キャンセル', value: null, autofocus: true },
            { label: '強制削除 (-D)', value: true, kind: 'danger' },
          ],
        });
        if (!force || version !== state.repoVersion) return;
        try {
          await invoke('ext_delete_branch', { repoPath: targetRepo, name: b.name, force: true });
          await afterChange(`ブランチを強制削除しました: ${b.name}`, version);
        } catch (e2) {
          if (version === state.repoVersion) showError(e2, 'ブランチを削除できませんでした');
        }
      } else {
        showError(err, 'ブランチを削除できませんでした');
      }
    }
  }

  async function delRemote(b) {
    const targetRepo = repo();
    const version = state.repoVersion;
    const ok = await askChoice({
      title: 'リモートブランチを削除',
      message: `リモートの「${b.name}」を削除します (git push --delete)。\nサーバー上のブランチが消え、他のメンバーにも影響します。続けますか?`,
      buttons: [
        { label: 'キャンセル', value: null, autofocus: true },
        { label: 'リモートから削除', value: true, kind: 'danger' },
      ],
    });
    if (!ok || version !== state.repoVersion) return;
    try {
      await G.runBusy('push', G.$('btnPush'), () => invoke('ext_delete_remote_branch', { repoPath: targetRepo, name: b.name }));
      await afterChange(`リモートブランチを削除しました: ${b.name}`, version);
    } catch (err) {
      if (version === state.repoVersion) showError(err, 'リモートブランチを削除できませんでした');
    }
  }

  async function merge(b) {
    const targetRepo = repo();
    const version = state.repoVersion;
    const cur = state.status && state.status.branch;
    const ok = await askChoice({
      title: 'ブランチをマージ',
      message: `「${b.name}」を現在のブランチ「${cur || 'HEAD'}」にマージしますか?`,
      buttons: [
        { label: 'キャンセル', value: null },
        { label: 'マージ', value: true, kind: 'primary', autofocus: true },
      ],
    });
    if (!ok || version !== state.repoVersion) return;
    try {
      const out = await invoke('ext_merge_branch', { repoPath: targetRepo, name: b.name });
      if (version !== state.repoVersion) return;
      G.resetHeadState?.();
      await afterChange(/Already up to date|Already up-to-date/i.test(out || '') ? '既に最新です (マージするものはありません)' : `マージしました: ${b.name}`, version);
    } catch (err) {
      if (version !== state.repoVersion) return;
      const msg = String(err);
      if (msg.startsWith('CONFLICT:')) {
        await G.refreshAll(true);
        if (version !== state.repoVersion) return;
        const files = msg.slice('CONFLICT:'.length).split('\n').filter(Boolean);
        const choice = await askChoice({
          title: 'マージで競合が発生しました',
          message: `次のファイルで競合しています:\n${files.map((f) => '  ' + f).join('\n')}\n\n競合を解決してコミットするか、マージを中止して元の状態へ戻してください。`,
          buttons: [
            { label: '手動で解決する', value: null, autofocus: true },
            { label: 'マージを中止', value: 'abort', kind: 'danger' },
          ],
        });
        if (choice === 'abort' && version === state.repoVersion) {
          try {
            await invoke('ext_merge_abort', { repoPath: targetRepo });
            await afterChange('マージを中止しました', version);
          } catch (e2) {
            if (version === state.repoVersion) showError(e2, 'マージを中止できませんでした');
          }
        }
      } else {
        showError(err, 'マージできませんでした');
      }
    }
  }

  async function createFrom(b) {
    const targetRepo = repo();
    const version = state.repoVersion;
    const name = await promptName('新規ブランチを作成', `「${b.name}」から作成するブランチ名`, '');
    if (!name || version !== state.repoVersion) return;
    try {
      await invoke('ext_create_branch_from', { repoPath: targetRepo, newName: name, startPoint: b.name });
      if (version !== state.repoVersion) return;
      G.resetHeadState?.();
      await afterChange(`新規ブランチを作成しました: ${name}`, version);
    } catch (err) {
      if (version === state.repoVersion) showError(err, 'ブランチを作成できませんでした');
    }
  }

  // 簡易入力ダイアログ (askChoice は入力欄を持たないため専用に用意)
  function promptName(title, label, initial) {
    const shared = window.SideGit && window.SideGit.promptText;
    if (typeof shared === 'function') {
      return shared({ title, message: label, value: initial || '' }).then((v) => (v == null ? null : v.trim() || null));
    }
    return new Promise((resolve) => {
      const wrap = document.createElement('div');
      wrap.className = 'br-prompt-backdrop';
      wrap.innerHTML = `<div class="br-prompt" role="dialog" aria-modal="true"><div class="br-prompt-title">${escapeHtml(title)}</div><label class="br-prompt-label">${escapeHtml(label)}</label><input class="br-prompt-input" type="text" spellcheck="false"><div class="br-prompt-btns"><button class="br-btn" data-v="0">キャンセル</button><button class="br-btn primary" data-v="1">OK</button></div></div>`;
      document.body.appendChild(wrap);
      const input = wrap.querySelector('input');
      input.value = initial || '';
      const done = (v) => { wrap.remove(); resolve(v); };
      wrap.addEventListener('click', (e) => {
        if (e.target === wrap) done(null);
        const v = e.target.dataset && e.target.dataset.v;
        if (v === '0') done(null);
        if (v === '1') done(input.value.trim() || null);
      });
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); done(input.value.trim() || null); }
        if (e.key === 'Escape') { e.preventDefault(); done(null); }
      });
      input.focus();
      input.select();
    });
  }

  function menu(event, b) {
    const items = [
      { label: 'チェックアウト', action: () => checkout(b), disabled: b.isCurrent },
      { label: '現在のブランチにマージ', action: () => merge(b), disabled: b.isCurrent },
      { label: 'ログ画面で比較してマージ…', action: () => G.openLogWindow(b.name), disabled: b.isCurrent },
      { label: 'このブランチから新規ブランチ作成', action: () => createFrom(b) },
      { separator: true },
    ];
    if (!b.isRemote) items.push({ label: '名前を変更', action: () => rename(b) });
    items.push({ label: b.isRemote ? 'リモートから削除' : '削除', action: () => del(b), danger: true, disabled: b.isCurrent && !b.isRemote });
    items.push({ separator: true });
    items.push({ label: 'ブランチ名をコピー', action: () => copyText(b.name) });
    window.SideGitContextMenu.show(event, items);
  }

  window.SideGitBranches = { meta, menu };
})();
