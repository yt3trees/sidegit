(() => {
  const { $, state, invoke, isTauri, askChoice, showError, showToast, loadSettings, saveSettings, updateCommitState } = window.SideGit;
  const button = $('btnGenerate');
  const input = $('commitMessage');
  const model = $('aiModel');
  const custom = $('aiCustomModel');
  let previewId = null;
  let plan;
  window.SideGit.syncSplitPlan = staged => {
    if (plan && (plan.version !== state.repoVersion || plan.branch !== state.status?.branch)) plan = null;
    $('splitPlan').hidden = !plan;
    if (!plan) return;
    const next = $('splitNext');
    next.textContent = '残りの分割案 · ' + plan.groups.length + '件';
    next.disabled = !!staged || state.amendMode || !!state.status.operation || state.busy.has('commit') || state.busy.has('generate');
    next.title = staged ? '現在の変更をコミット後に選択できます' : 'Claude に再送せず次のグループを選択';
  };
  $('splitClear').onclick = () => { plan = null; updateCommitState(); };
  $('splitNext').onclick = async () => {
    const current = plan, draft = input.value;
    const group = await chooseGroup(current.groups, current.models, true);
    if (!group || current !== plan || input.value !== draft || $('splitNext').disabled) return;
    await window.SideGit.runBusy('commit', $('btnCommit'), async () => {
      updateCommitState();
      try {
        const { repoPath, branch, tree } = current;
        await invoke('continue_split', { repoPath, branch, tree, selected: group.files });
        if (state.repoVersion !== current.version) return;
        current.groups = current.groups.filter(g => g !== group);
        if (!current.groups.length) plan = null;
        if (input.value === draft && !state.amendMode) {
          input.value = group.message;
          input.dispatchEvent(new Event('input', { bubbles: true }));
          input.focus();
        }
        await window.SideGit.refreshAll(true);
      } catch (err) {
        if (state.repoVersion === current.version) showError(err, '分割案の適用');
      }
    });
  };

  async function chooseGroup(groups, models, continuing = false) {
    const choice = askChoice({
      title: 'コミット分割案 · ' + groups.length + '件',
      message: (continuing ? '選んだグループをステージし、下書きを入れ替えます。' :
        '選んだグループだけをステージに残し、下書きを入れ替えます。ほかの変更は作業フォルダに残ります。') + '\n使用モデル：' + (models.join('、') || '不明'),
      buttons: [
        { label: 'キャンセル', value: false, autofocus: true },
        { label: '選択して下書きに反映', kind: 'primary', value: true },
      ],
    });
    let selected = groups[0];
    for (const group of groups) {
      const label = document.createElement('label');
      label.className = 'split-group';
      const radio = document.createElement('input');
      radio.type = 'radio';
      radio.name = 'split-group';
      radio.checked = selected === group;
      radio.onchange = () => { selected = group; };
      label.append(radio, ' ' + group.message);
      for (const paths of group.files) {
        const file = document.createElement('small');
        file.textContent = paths.join(' → ');
        label.append(file);
      }
      $('modalMessage').append(label);
    }
    return await choice ? selected : null;
  }

  function syncModel() {
    const active = model.value === 'custom';
    const invalid = active && !/^claude-[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(custom.value.trim());
    $('aiCustomRow').hidden = !active;
    custom.setAttribute('aria-invalid', String(invalid));
    $('modalButtons').querySelector('.primary').disabled = invalid || !previewId;
  }
  model.addEventListener('change', syncModel);
  custom.addEventListener('input', syncModel);
  input.addEventListener('input', () => { state.generationId = null; });

  button.addEventListener('click', async () => {
    if (!isTauri) return showToast('生成には SideGit と Claude Code CLI が必要です');
    const repoPath = state.currentRepo;
    const version = state.repoVersion;
    const draft = input.value;
    const settings = loadSettings().aiByRepo || {};
    const saved = settings[repoPath] || {};
    const customId = saved.model?.startsWith('claude-') ? saved.model : '';
    model.value = customId ? 'custom' : saved.model || 'default';
    custom.value = customId;
    $('aiLastModel').hidden = !saved.lastModel;
    $('aiLastModel').textContent = saved.lastModel ? '前回の使用モデル：' + saved.lastModel : '';
    $('aiLanguage').value = saved.language || '日本語';
    $('aiSplit').checked = false;
    $('splitOption').hidden = state.status.changes.filter(c => c.indexStatus !== '.').length < 2;
    $('aiHistory').checked = saved.history !== false;
    $('aiInstructions').value = saved.instructions || '';
    const choice = askChoice({
      ai: true, title: 'コミットメッセージを生成',
      message: '下記の差分、ブランチ名、プレフィックスと指示を Claude に送ります。' +
        (draft ? '\n生成に成功すると現在の下書きを置き換えます。' : ''),
      buttons: [
        { label: 'キャンセル', value: false, autofocus: true },
        { label: '生成', kind: 'primary', value: true },
      ],
    });
    const generate = $('modalButtons').querySelector('.primary');
    previewId = null;
    $('aiMode').textContent = 'ステージ済みの差分を確認中…';
    $('aiSize').textContent = '';
    $('aiSamples').hidden = true;
    $('aiSamples').open = false;
    $('aiPaths').textContent = '';
    syncModel();
    const current = () => generate.isConnected && $('modal').classList.contains('open') && version === state.repoVersion;
    invoke('preview_commit_message', { repoPath }).then(preview => {
      if (!current()) return;
      const { bytes, summary } = preview;
      if (summary?.grouped) {
        $('aiSplit').checked = false;
        $('splitOption').hidden = true;
      }
      const mode = !summary ? '差分全文' : summary.grouped ? 'ディレクトリ別集計' : 'ファイル一覧';
      const count = summary?.paths.length || 0;
      $('aiMode').textContent = '今回の送信内容：' + mode + (count ? '＋抜粋' : '');
      const size = bytes < 1024 ? bytes + ' B' : (bytes / 1024).toFixed(1) + ' KiB';
      $('aiSize').textContent = summary
        ? '差分が64 KiB超のため要約' + (summary.grouped ? '（一覧も24 KiB超）' : '') +
          '。全' + summary.files + '件中' + count + '件を抜粋。送信する差分は' + size
        : '差分は' + size + '（64 KiB以内）。省略せず送ります。';
      $('aiSamples').hidden = !count;
      if (count) $('aiPaths').textContent = summary.paths.join('\n');
      previewId = preview.previewId;
      syncModel();
    }).catch(err => {
      if (current()) $('aiMode').textContent = '差分を確認できません。' + String(err);
    });
    const ok = await choice;
    if (!ok || !previewId || version !== state.repoVersion || button.disabled || input.value !== draft) return;
    const options = {
      model: model.value === 'custom' ? custom.value.trim() : model.value, language: $('aiLanguage').value,
      history: $('aiHistory').checked, instructions: $('aiInstructions').value.trim(),
    };
    if ($('aiSplit').checked) options.split = true;
    const prefix = document.querySelector('.cc-toggle.on') ?
      draft.match(/^[a-zA-Z][\w-]*(?:\([^\n)]*\))?!?:/)?.[0] || '' : '';
    const id = Symbol();
    state.generationId = id;
    state.busy.add('generate');
    button.classList.add('busy');
    button.setAttribute('aria-busy', 'true');
    updateCommitState();
    try {
      const save = lastModel => saveSettings({ aiByRepo: { ...loadSettings().aiByRepo, [repoPath]: { ...options, lastModel } } });
      save(saved.lastModel);
      let { message, models, summary, groups, branch } = await invoke('generate_commit_message', { repoPath, options: { ...options, prefix, previewId } });
      const actual = models.join('、') || '不明（CLI から通知なし）';
      save(actual);
      if (state.repoVersion !== version) return;
      if (state.generationId !== id || input.value !== draft || state.amendMode || state.status?.operation) {
        showToast('編集中の下書きを残しました');
        return;
      }
      if (options.split) {
        if (!groups?.length) throw new Error('分割案がありません');
        if ($('modal').classList.contains('open')) return;
        const group = await chooseGroup(groups, models);
        const unchanged = () => state.repoVersion === version && state.generationId === id &&
          input.value === draft && !state.amendMode && !state.status?.operation;
        if (!group || !unchanged()) return;
        await window.SideGit.runBusy('commit', $('btnCommit'), async () => {
          const tree = await invoke('apply_split', { repoPath, branch, previewId, selected: group.files });
          if (state.repoVersion !== version) return;
          const remaining = groups.filter(g => g !== group);
          plan = remaining.length ? { repoPath, version, branch, tree, models, groups: remaining } : null;
          if (state.repoVersion === version) await window.SideGit.refreshAll(true);
        });
        if (!unchanged()) return;
        message = group.message;
      }
      input.value = prefix ? prefix + ' ' + message.replace(/^[a-zA-Z][\w-]*(?:\([^\n)]*\))?!?:[ \t]*/, '') : message;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.focus();
      showToast((summary ? summary + '\n' : '') + '使用モデル：' + actual, 'success');
    } catch (err) {
      if (version === state.repoVersion) showError(err, 'メッセージ生成');
    } finally {
      state.busy.delete('generate');
      button.classList.remove('busy');
      button.removeAttribute('aria-busy');
      updateCommitState();
    }
  });
})();
