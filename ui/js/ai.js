(() => {
  const { $, state, invoke, isTauri, askChoice, showError, showToast, loadSettings, saveSettings, updateCommitState } = window.SideGit;
  const button = $('btnGenerate');
  const input = $('commitMessage');
  const model = $('aiModel');
  const custom = $('aiCustomModel');
  function syncModel() {
    const active = model.value === 'custom';
    const invalid = active && !/^claude-[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(custom.value.trim());
    $('aiCustomRow').hidden = !active;
    custom.setAttribute('aria-invalid', String(invalid));
    $('modalButtons').querySelector('.primary').disabled = invalid;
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
    $('aiHistory').checked = saved.history !== false;
    $('aiInstructions').value = saved.instructions || '';
    const choice = askChoice({
      ai: true, title: 'コミットメッセージを生成',
      message: 'ステージ済みの差分、ブランチ名、プレフィックスと指示を Claude に送ります。' +
        (draft ? '\n生成に成功すると現在の下書きを置き換えます。' : ''),
      buttons: [
        { label: 'キャンセル', value: false, autofocus: true },
        { label: '生成', kind: 'primary', value: true },
      ],
    });
    syncModel();
    const ok = await choice;
    if (!ok || version !== state.repoVersion || button.disabled || input.value !== draft) return;
    const options = {
      model: model.value === 'custom' ? custom.value.trim() : model.value, language: $('aiLanguage').value,
      history: $('aiHistory').checked, instructions: $('aiInstructions').value.trim(),
    };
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
      const { message, models } = await invoke('generate_commit_message', { repoPath, options: { ...options, prefix } });
      const actual = models.join('、') || '不明（CLI から通知なし）';
      save(actual);
      if (state.repoVersion !== version) return;
      if (state.generationId !== id || input.value !== draft || state.amendMode || state.status?.operation) {
        showToast('編集中の下書きを残しました');
        return;
      }
      input.value = prefix ? prefix + ' ' + message.replace(/^[a-zA-Z][\w-]*(?:\([^\n)]*\))?!?:[ \t]*/, '') : message;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.focus();
      showToast('使用モデル：' + actual, 'success');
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
