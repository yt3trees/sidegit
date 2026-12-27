// Feature module: repository settings (local user.name/email, remotes, GitHub & Azure DevOps credentials, account presets)
(() => {
  const SG = window.SideGit;
  if (!SG) return;

  const PRESETS_KEY = 'sidegit.accountPresets.v1';

  const AUTH_ERROR_PATTERNS = [
    /\b403\b/i,
    /\b401\b/i,
    /permission to .+ denied/i,
    /authentication failed/i,
    /could not read username/i,
    /terminal prompts disabled/i,
    /invalid username or (?:password|token)/i,
    /access denied/i,
    /logon failed/i,
    /tf401019/i,
    /tf400813/i,
  ];

  function isAuthError(err) {
    const text = String(err && err.message ? err.message : err || '');
    return AUTH_ERROR_PATTERNS.some((re) => re.test(text));
  }

  function loadPresets() {
    try {
      const raw = localStorage.getItem(PRESETS_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  function savePresets(list) {
    try {
      localStorage.setItem(PRESETS_KEY, JSON.stringify(list));
    } catch {
      // ignore storage quota errors
    }
    if (SG.isTauri) {
      SG.invoke('save_app_state', { accountPresets: list }).catch((err) => {
        console.warn('save_app_state (accountPresets) failed:', err);
      });
    }
  }

  function providerLabel(provider) {
    if (provider === 'github') return 'GitHub';
    if (provider === 'azure') return 'Azure DevOps';
    return 'Git';
  }

  function providerPlaceholder(provider) {
    if (provider === 'github') return '例: yt3trees';
    if (provider === 'azure') return '例: user@company.com';
    return '例: username';
  }

  let currentRepo = '';
  let loadedSettings = null;
  let loadSeq = 0;

  function modalEl() {
    return document.getElementById('repoSettingsModal');
  }

  function isOpen() {
    const el = modalEl();
    return Boolean(el && el.classList.contains('open'));
  }

  function closeModal() {
    loadSeq++;
    loadedSettings = null;
    const el = modalEl();
    if (el) el.classList.remove('open');
  }

  function resetFormForLoading() {
    loadedSettings = null;
    const nameInput = document.getElementById('rsUserName');
    const emailInput = document.getElementById('rsUserEmail');
    const scopeBadge = document.getElementById('rsUserScopeBadge');
    const helperWarn = document.getElementById('rsHelperWarn');
    const remotesHost = document.getElementById('rsRemotesList');
    const saveBtn = document.getElementById('rsBtnSave');
    const savePresetBtn = document.getElementById('rsBtnSavePreset');

    if (nameInput) {
      nameInput.value = '';
      nameInput.placeholder = '読み込み中...';
      nameInput.disabled = true;
    }
    if (emailInput) {
      emailInput.value = '';
      emailInput.placeholder = '読み込み中...';
      emailInput.disabled = true;
    }
    if (scopeBadge) {
      scopeBadge.className = 'rs-badge';
      scopeBadge.textContent = '読み込み中...';
    }
    if (helperWarn) {
      helperWarn.hidden = true;
      helperWarn.textContent = '';
    }
    if (remotesHost) {
      remotesHost.innerHTML = '<div class="rs-hint">読み込み中...</div>';
    }
    if (saveBtn) saveBtn.disabled = true;
    if (savePresetBtn) savePresetBtn.disabled = true;
  }

  function renderPresets() {
    const host = document.getElementById('rsPresetsList');
    if (!host) return;
    const presets = loadPresets();
    if (presets.length === 0) {
      host.innerHTML = '<span class="rs-hint">プリセットは未登録です。下の欄を入力してから名前を付けて保存できます。</span>';
      return;
    }
    host.innerHTML = '';
    for (const p of presets) {
      const chip = document.createElement('div');
      chip.className = 'rs-preset-chip';

      const applyBtn = document.createElement('button');
      applyBtn.type = 'button';
      applyBtn.className = 'rs-preset-apply';
      applyBtn.title = [
        p.userName ? `名前: ${p.userName}` : '',
        p.userEmail ? `メール: ${p.userEmail}` : '',
        p.credUsername ? `認証: ${p.credUsername}` : '',
      ].filter(Boolean).join('\n');

      const badge = document.createElement('span');
      badge.className = `rs-badge ${p.provider || ''}`;
      badge.textContent = p.provider === 'github' ? 'GH' : p.provider === 'azure' ? 'AzDO' : 'All';

      const label = document.createElement('span');
      label.textContent = p.name;

      applyBtn.append(badge, label);
      applyBtn.addEventListener('click', () => applyPreset(p));

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'rs-preset-del';
      delBtn.textContent = '×';
      delBtn.title = `プリセット「${p.name}」を削除`;
      delBtn.addEventListener('click', () => {
        const next = loadPresets().filter((x) => x.id !== p.id);
        savePresets(next);
        renderPresets();
      });

      chip.append(applyBtn, delBtn);
      host.append(chip);
    }
  }

  function applyPreset(preset) {
    if (!loadedSettings) return;
    const nameInput = document.getElementById('rsUserName');
    const emailInput = document.getElementById('rsUserEmail');
    if (nameInput && preset.userName !== undefined) nameInput.value = preset.userName;
    if (emailInput && preset.userEmail !== undefined) emailInput.value = preset.userEmail;

    if (preset.credUsername !== undefined) {
      const cards = document.querySelectorAll('#rsRemotesList .rs-remote-card');
      cards.forEach((card) => {
        const prov = card.dataset.provider || 'other';
        if (preset.provider && preset.provider !== 'any' && preset.provider !== prov) return;
        const credInput = card.querySelector('.rs-cred-input');
        if (credInput) credInput.value = preset.credUsername;
      });
    }
    SG.showToast(`プリセット「${preset.name}」を入力欄に反映しました (保存で確定)`);
  }

  function renderSettings(settings) {
    loadedSettings = settings;
    const nameInput = document.getElementById('rsUserName');
    const emailInput = document.getElementById('rsUserEmail');
    const scopeBadge = document.getElementById('rsUserScopeBadge');
    const helperWarn = document.getElementById('rsHelperWarn');
    const remotesHost = document.getElementById('rsRemotesList');
    const saveBtn = document.getElementById('rsBtnSave');
    const savePresetBtn = document.getElementById('rsBtnSavePreset');

    if (saveBtn) saveBtn.disabled = false;
    if (savePresetBtn) savePresetBtn.disabled = false;

    const hasLocalUser = Boolean(settings.localUserName || settings.localUserEmail);
    if (scopeBadge) {
      scopeBadge.className = `rs-badge ${hasLocalUser ? 'local' : ''}`;
      scopeBadge.textContent = hasLocalUser ? 'ローカル設定あり' : 'グローバル設定を使用中';
    }

    if (nameInput) {
      nameInput.disabled = false;
      nameInput.value = settings.localUserName || '';
      nameInput.placeholder = settings.effectiveUserName
        ? `グローバル: ${settings.effectiveUserName}`
        : '未設定';
    }
    if (emailInput) {
      emailInput.disabled = false;
      emailInput.value = settings.localUserEmail || '';
      emailInput.placeholder = settings.effectiveUserEmail
        ? `グローバル: ${settings.effectiveUserEmail}`
        : '未設定';
    }

    if (helperWarn) {
      const h = (settings.credentialHelper || '').toLowerCase();
      if (h.includes('gh') && h.includes('git-credential')) {
        helperWarn.hidden = false;
        const fallback = settings.fallbackCredentialHelper;
        helperWarn.textContent = fallback
          ? `現在このリモートの認証ヘルパーに gh CLI が設定されています。「認証アカウント (ローカル固定)」を入力して保存すると、このリポジトリでは自動的に ${fallback} に切り替わり複数アカウントを使い分けられます。`
          : '現在 credential.helper に gh CLI が設定されています。GitHub のアカウント固定を有効にするには gh auth switch を使うか、manager-core に戻してください。';
      } else {
        helperWarn.hidden = true;
      }
    }

    if (!remotesHost) return;
    remotesHost.innerHTML = '';

    if (!settings.remotes || settings.remotes.length === 0) {
      remotesHost.innerHTML = '<div class="rs-hint">リモートリポジトリは登録されていません。</div>';
      return;
    }

    for (const r of settings.remotes) {
      const card = document.createElement('div');
      card.className = 'rs-remote-card';
      card.dataset.remoteName = r.name;
      card.dataset.provider = r.provider;
      card.dataset.protocol = r.protocol;

      const head = document.createElement('div');
      head.className = 'rs-remote-head';

      const nameWrap = document.createElement('div');
      nameWrap.className = 'rs-remote-name';
      nameWrap.innerHTML = `<span>${SG.escapeHtml(r.name)}</span>`;

      const provBadge = document.createElement('span');
      provBadge.className = `rs-badge ${r.provider === 'github' ? 'github' : r.provider === 'azure' ? 'azure' : ''}`;
      provBadge.textContent = providerLabel(r.provider);
      nameWrap.append(provBadge);

      if (r.protocol === 'ssh') {
        const sshBadge = document.createElement('span');
        sshBadge.className = 'rs-badge ssh';
        sshBadge.textContent = 'SSH';
        nameWrap.append(sshBadge);
      }

      head.append(nameWrap);
      card.append(head);

      const urlField = document.createElement('div');
      urlField.className = 'rs-field';
      const urlLabel = document.createElement('label');
      urlLabel.textContent = 'リモート URL';
      const urlInput = document.createElement('input');
      urlInput.type = 'text';
      urlInput.className = 'rs-input mono rs-url-input';
      urlInput.value = r.url || '';
      urlInput.spellcheck = false;
      urlInput.autocomplete = 'off';
      urlField.append(urlLabel, urlInput);
      card.append(urlField);

      if (r.protocol === 'https' || r.protocol === 'http') {
        const credField = document.createElement('div');
        credField.className = 'rs-field';
        const credLabel = document.createElement('label');
        const credTitle = document.createElement('span');
        credTitle.textContent = '認証アカウント (ローカル固定)';
        const credKeySpan = document.createElement('span');
        credKeySpan.className = 'rs-hint';
        credKeySpan.textContent = r.credentialKey || '';
        credLabel.append(credTitle, credKeySpan);

        const credInput = document.createElement('input');
        credInput.type = 'text';
        credInput.className = 'rs-input mono rs-cred-input';
        credInput.value = r.credentialUsername || '';
        credInput.placeholder = r.effectiveCredentialUsername
          ? `継承: ${r.effectiveCredentialUsername}`
          : r.urlUsername
            ? `URL内: ${r.urlUsername} (${providerPlaceholder(r.provider)})`
            : providerPlaceholder(r.provider);
        credInput.spellcheck = false;
        credInput.autocomplete = 'off';
        credField.append(credLabel, credInput);
        card.append(credField);

        const actions = document.createElement('div');
        actions.className = 'rs-remote-actions';
        const hint = document.createElement('span');
        hint.className = 'rs-hint';
        hint.textContent =
          r.provider === 'azure'
            ? 'Azure DevOps は組織ごとに認証が分かれます。別アカウントにしたい場合はリセットを押してください。'
            : '指定すると URL を書き換えずにこのアカウントで認証します。';

        const resetBtn = document.createElement('button');
        resetBtn.type = 'button';
        resetBtn.className = 'rs-btn small danger-subtle';
        resetBtn.textContent = '保存済み認証をリセット';
        resetBtn.addEventListener('click', async () => {
          const targetRepo = currentRepo;
          const seq = loadSeq;
          resetBtn.disabled = true;
          try {
            if (!SG.isTauri) {
              SG.showToast('プレビューでは認証リセットは実行されません');
              return;
            }
            const targetUrl = urlInput.value.trim() || r.url;
            const targetUser = credInput.value.trim() || r.credentialUsername || null;
            const msg = await SG.invoke('repo_clear_credential', {
              repoPath: targetRepo,
              remoteUrl: targetUrl,
              username: targetUser,
            });
            if (seq !== loadSeq) return;
            SG.showToast(msg, 'success');
          } catch (err) {
            if (seq === loadSeq) SG.showError(err, '認証リセットに失敗しました');
          } finally {
            if (seq === loadSeq) resetBtn.disabled = false;
          }
        });

        actions.append(hint, resetBtn);
        card.append(actions);
      } else if (r.protocol === 'ssh') {
        const sshHint = document.createElement('div');
        sshHint.className = 'rs-hint';
        sshHint.textContent = 'SSH 接続のリモートです。アカウント切替は ~/.ssh/config のホスト別名や URL で管理します。';
        card.append(sshHint);
      }

      remotesHost.append(card);
    }
  }

  async function openRepoSettings(repoPath = null) {
    const targetRepo = repoPath || SG.state.currentRepo;
    if (SG.isTauri && !targetRepo) {
      SG.showToast('先にリポジトリを選択してください');
      return;
    }
    const seq = ++loadSeq;
    currentRepo = targetRepo || '';

    const sub = document.getElementById('rsRepoSub');
    if (sub) {
      sub.textContent = currentRepo ? `${SG.basename(currentRepo)} (${currentRepo})` : 'プレビューリポジトリ';
    }

    // 前回開いたリポジトリの入力や有効な保存ボタンが残らないよう開く直前に初期化する
    resetFormForLoading();
    renderPresets();
    const el = modalEl();
    if (el) el.classList.add('open');

    try {
      let settings;
      if (SG.isTauri) {
        settings = await SG.invoke('repo_get_settings', { repoPath: currentRepo });
      } else {
        settings = {
          localUserName: null,
          localUserEmail: null,
          effectiveUserName: 'demo-user',
          effectiveUserEmail: 'demo@example.com',
          credentialHelper: 'manager-core',
          remotes: [
            {
              name: 'origin',
              url: 'https://github.com/demo/sample.git',
              provider: 'github',
              protocol: 'https',
              credentialKey: 'https://github.com',
              credentialUsername: null,
              effectiveCredentialUsername: null,
              urlUsername: null,
            },
          ],
        };
      }
      if (seq !== loadSeq || !isOpen()) return;
      renderSettings(settings);
    } catch (err) {
      if (seq !== loadSeq) return;
      SG.showError(err, 'リポジトリ設定の読み込みに失敗しました');
      closeModal();
    }
  }

  async function handleSave() {
    if (!loadedSettings) return;
    const saveBtn = document.getElementById('rsBtnSave');
    if (saveBtn) saveBtn.disabled = true;
    const targetRepo = currentRepo;
    const seq = loadSeq;
    try {
      const userName = (document.getElementById('rsUserName')?.value || '').trim();
      const userEmail = (document.getElementById('rsUserEmail')?.value || '').trim();
      const remoteUpdates = [];

      document.querySelectorAll('#rsRemotesList .rs-remote-card').forEach((card) => {
        const name = card.dataset.remoteName;
        const url = (card.querySelector('.rs-url-input')?.value || '').trim();
        const credEl = card.querySelector('.rs-cred-input');
        const credentialUsername = credEl ? credEl.value.trim() : null;
        if (name) {
          remoteUpdates.push({
            name,
            url,
            credentialUsername: credentialUsername || null,
          });
        }
      });

      if (SG.isTauri) {
        const updated = await SG.invoke('repo_save_settings', {
          repoPath: targetRepo,
          userName: userName || null,
          userEmail: userEmail || null,
          remoteUpdates,
        });
        if (seq !== loadSeq) return;
        renderSettings(updated);
      }
      closeModal();
      SG.showToast('リポジトリのローカル設定を保存しました', 'success');
    } catch (err) {
      if (seq === loadSeq) SG.showError(err, 'リポジトリ設定の保存に失敗しました');
    } finally {
      if (saveBtn && seq === loadSeq && loadedSettings) saveBtn.disabled = false;
    }
  }

  function handleSavePreset() {
    const presetNameInput = document.getElementById('rsPresetName');
    const providerSelect = document.getElementById('rsPresetProvider');
    const name = (presetNameInput?.value || '').trim();
    if (!name) {
      SG.showToast('プリセット名を入力してください');
      presetNameInput?.focus();
      return;
    }

    const userName = (document.getElementById('rsUserName')?.value || '').trim();
    const userEmail = (document.getElementById('rsUserEmail')?.value || '').trim();
    const firstCred = (document.querySelector('#rsRemotesList .rs-cred-input')?.value || '').trim();
    const provider = providerSelect?.value || 'any';

    const list = loadPresets();
    const existingIdx = list.findIndex((p) => p.name === name);
    const entry = {
      id: existingIdx >= 0 ? list[existingIdx].id : String(Date.now()),
      name,
      provider,
      userName,
      userEmail,
      credUsername: firstCred,
    };
    if (existingIdx >= 0) list[existingIdx] = entry;
    else list.push(entry);

    savePresets(list);
    if (presetNameInput) presetNameInput.value = '';
    renderPresets();
    SG.showToast(`プリセット「${name}」を保存しました`, 'success');
  }

  function bindModalEvents() {
    const el = modalEl();
    if (!el) return;

    document.getElementById('rsBtnClose')?.addEventListener('click', closeModal);
    document.getElementById('rsBtnCancel')?.addEventListener('click', closeModal);
    document.getElementById('rsBtnSave')?.addEventListener('click', handleSave);
    document.getElementById('rsBtnSavePreset')?.addEventListener('click', handleSavePreset);

    el.addEventListener('click', (e) => {
      if (e.target === el) closeModal();
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && isOpen()) {
        e.stopPropagation();
        closeModal();
      }
    });
  }

  bindModalEvents();

  Object.assign(SG, {
    openRepoSettings,
    closeRepoSettings: closeModal,
    isAuthError,
    isRepoSettingsOpen: isOpen,
  });
})();
