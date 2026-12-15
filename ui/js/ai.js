(() => {
  const { $, state, invoke, isTauri, askChoice, showError, showToast, loadSettings, saveSettings, updateCommitState } = window.SideGit;
  const button = $('btnGenerate');
  const input = $('commitMessage');
  input.addEventListener('input', () => { state.generationId = null; });

  button.addEventListener('click', async () => {
    if (!isTauri) return showToast('生成には SideGit と Claude Code CLI が必要です');
    const repoPath = state.currentRepo;
    const version = state.repoVersion;
    const draft = input.value;
    const settings = loadSettings().aiByRepo || {};
    const saved = settings[repoPath] || {};
    $('aiModel').value = saved.model || 'haiku';
    $('aiLanguage').value = saved.language || '日本語';
    $('aiHistory').checked = saved.history !== false;
    $('aiInstructions').value = saved.instructions || '';
    const ok = await askChoice({
      ai: true, title: 'コミットメッセージを生成',
      message: 'ステージ済みの差分、ブランチ名、プレフィックスと指示を Claude に送ります。' +
        (draft ? '\n生成に成功すると現在の下書きを置き換えます。' : ''),
      buttons: [
        { label: 'キャンセル', value: false, autofocus: true },
        { label: '生成', kind: 'primary', value: true },
      ],
    });
    if (!ok || version !== state.repoVersion || button.disabled || input.value !== draft) return;
    const options = {
      model: $('aiModel').value, language: $('aiLanguage').value,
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
      saveSettings({ aiByRepo: { ...settings, [repoPath]: options } });
      const message = await invoke('generate_commit_message', { repoPath, options: { ...options, prefix } });
      if (state.repoVersion !== version) return;
      if (state.generationId !== id || input.value !== draft || state.amendMode || state.status?.operation) {
        showToast('編集中の下書きを残しました');
        return;
      }
      input.value = prefix ? prefix + ' ' + message.replace(/^[a-zA-Z][\w-]*(?:\([^\n)]*\))?!?:[ \t]*/, '') : message;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.focus();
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
