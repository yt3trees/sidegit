// Feature: stash management + Conventional Commits helper. Uses window.SideGit (see index.html).
(() => {
  const G = window.SideGit;
  if (!G) return;
  const { invoke, state, $, escapeHtml, showToast, showError, askChoice, runBusy, relTime, loadSettings, saveSettings } = G;

  // ---------------------------------------------------------------------------
  // Stash section
  // ---------------------------------------------------------------------------
  const ICON_CARET = '<svg class="codicon group-caret" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M6 4l4 4-4 4"/></svg>';
  const ICON_PLUS = '<svg class="codicon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M8 3.5v9M3.5 8h9"/></svg>';

  let stashes = [];
  let stashRepo = '';
  let lastKey = '';
  let formOpen = false;
  const expanded = new Set(); // sha
  let section = null;

  function hasRepo() {
    return !G.isTauri || Boolean(state.currentRepo);
  }

  function isCollapsed() {
    return !(loadSettings().collapsed || {}).stashOpen;
  }
  function setCollapsed(v) {
    const s = loadSettings();
    saveSettings({ collapsed: { ...(s.collapsed || {}), stashOpen: !v } });
  }

  function ensureSection() {
    if (section) return section;
    const anchor = $('changesPanel');
    if (!anchor) return null;
    section = document.createElement('section');
    section.className = 'panel stash-panel';
    section.id = 'stashPanel';
    anchor.insertAdjacentElement('afterend', section);
    return section;
  }

  async function loadStashes() {
    const { currentRepo: repo, repoVersion } = state;
    if (stashRepo !== repo || !hasRepo()) {
      stashes = [];
      stashRepo = repo;
      lastKey = '';
      expanded.clear();
      formOpen = false;
      render();
    }
    if (!hasRepo()) return;
    try {
      const list = await invoke('stash_list', { repoPath: repo });
      if (repoVersion !== state.repoVersion) return;
      const key = repo + JSON.stringify(list);
      if (key === lastKey) return;
      lastKey = key;
      stashes = list;
      render();
    } catch (err) {
      console.warn(err);
    }
  }

  // パレットや右クリックメニューから退避フォームを開く
  function openStashForm() {
    formOpen = true;
    if (isCollapsed()) setCollapsed(false);
    render();
    const root = ensureSection();
    const input = root && root.querySelector('.stash-msg');
    if (input) input.focus();
  }
  window.SideGit.openStashForm = openStashForm;

  function forceReload() {
    lastKey = '';
    return loadStashes();
  }

  function render() {
    const root = ensureSection();
    if (!root) return;
    const collapsed = isCollapsed();
    const keepFormText = root.querySelector('.stash-msg') ? root.querySelector('.stash-msg').value : '';
    const keepUntracked = root.querySelector('.stash-untracked') ? root.querySelector('.stash-untracked').checked : true;
    root.innerHTML = '';
    // スタッシュが 0 件のときはセクションごと隠す (フォームを開いているときは表示)
    root.hidden = !hasRepo() || (stashes.length === 0 && !formOpen);

    const header = document.createElement('div');
    header.className = 'group-header stash-header';
    header.tabIndex = 0;
    header.setAttribute('role', 'button');
    header.setAttribute('aria-expanded', String(!collapsed));
    header.innerHTML = `${ICON_CARET}<span class="group-title">スタッシュ</span><span class="group-spacer"></span>
      <button type="button" class="group-action stash-add" title="変更をスタッシュに退避" aria-label="変更をスタッシュに退避">${ICON_PLUS}</button>
      <span class="count-badge">${stashes.length}</span>`;
    if (collapsed) header.querySelector('.group-caret').style.transform = 'rotate(0deg)';
    const toggle = () => { setCollapsed(!collapsed); render(); };
    header.addEventListener('click', toggle);
    header.addEventListener('keydown', (e) => {
      if (e.target === header && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); toggle(); }
    });
    header.querySelector('.stash-add').addEventListener('click', (e) => {
      e.stopPropagation();
      formOpen = !formOpen;
      if (isCollapsed() && formOpen) setCollapsed(false);
      render();
    });
    root.appendChild(header);
    if (collapsed && !formOpen) return;

    if (formOpen) root.appendChild(buildForm(keepFormText, keepUntracked));

    if (!collapsed) {
      const list = document.createElement('div');
      list.className = 'stash-list';
      if (stashes.length === 0) {
        list.innerHTML = '<div class="empty-note">スタッシュはありません</div>';
      }
      stashes.forEach((st) => list.appendChild(buildRow(st)));
      root.appendChild(list);
    }
  }

  function buildForm(text, untracked) {
    const form = document.createElement('div');
    form.className = 'stash-form';
    form.innerHTML = `
      <input type="text" class="stash-msg" placeholder="メッセージ (省略可)" spellcheck="false" autocomplete="off">
      <label class="stash-check"><input type="checkbox" class="stash-untracked"> 未追跡ファイルも含める</label>
      <div class="stash-form-btns">
        <button type="button" class="stash-btn primary stash-do">退避する</button>
        <button type="button" class="stash-btn stash-cancel">キャンセル</button>
      </div>`;
    const input = form.querySelector('.stash-msg');
    input.value = text;
    form.querySelector('.stash-untracked').checked = untracked;
    const submit = async () => {
      const btn = form.querySelector('.stash-do');
      const message = input.value.trim();
      const includeUntracked = form.querySelector('.stash-untracked').checked;
      // 別リポジトリで開き直したフォームに古い完了通知を反映しない。
      const { currentRepo: repo, repoVersion } = state;
      await runBusy('stash:' + repo, btn, async () => {
        try {
          await invoke('stash_push_ext', { repoPath: repo, message: message || null, includeUntracked });
          if (repoVersion !== state.repoVersion) return;
          formOpen = false;
          await G.refreshAll(true);
          if (repoVersion !== state.repoVersion) return;
          await forceReload();
          if (repoVersion === state.repoVersion) showToast('変更をスタッシュに退避しました', 'success');
        } catch (err) {
          if (repoVersion === state.repoVersion) showError(err, 'スタッシュできませんでした');
        }
      });
    };
    form.querySelector('.stash-do').addEventListener('click', submit);
    form.querySelector('.stash-cancel').addEventListener('click', () => { formOpen = false; render(); });
    input.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') { e.preventDefault(); submit(); }
      else if (e.key === 'Escape') { formOpen = false; render(); }
    });
    setTimeout(() => { if (document.body.contains(input)) input.focus(); }, 0);
    return form;
  }

  function buildRow(st) {
    const wrap = document.createElement('div');
    wrap.className = 'stash-item';
    const open = expanded.has(st.sha);
    const row = document.createElement('div');
    row.className = 'stash-row';
    row.tabIndex = 0;
    row.setAttribute('role', 'button');
    const rel = relTime(st.time) || '';
    row.title = `stash@{${st.index}}\n${st.message || '(メッセージなし)'}\nブランチ: ${st.branch || '-'}`;
    row.innerHTML = `
      <span class="stash-idx">${st.index}</span>
      <span class="stash-main">
        <span class="stash-msg-text">${escapeHtml(st.message || '(メッセージなし)')}</span>
        <span class="stash-meta">${escapeHtml(st.branch || '')}${st.branch && rel ? ' · ' : ''}${escapeHtml(rel)}</span>
      </span>
      <span class="stash-actions">
        <button type="button" class="stash-btn" data-act="pop" title="復元して削除 (pop)">Pop</button>
        <button type="button" class="stash-btn" data-act="apply" title="復元のみ (apply)">Apply</button>
        <button type="button" class="stash-btn danger" data-act="drop" title="削除 (drop)">Drop</button>
      </span>`;
    row.querySelectorAll('[data-act]').forEach((b) => {
      b.addEventListener('click', (e) => { e.stopPropagation(); doAction(b.dataset.act, st); });
    });
    const toggleFiles = () => {
      if (expanded.has(st.sha)) expanded.delete(st.sha); else expanded.add(st.sha);
      render();
      if (expanded.has(st.sha)) loadFiles(st);
    };
    row.addEventListener('click', toggleFiles);
    row.addEventListener('keydown', (e) => {
      if (e.target === row && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); toggleFiles(); }
    });
    row.addEventListener('contextmenu', (e) => {
      if (!window.SideGitContextMenu) return;
      window.SideGitContextMenu.show(e, [
        { label: 'Pop (復元して削除)', action: () => doAction('pop', st) },
        { label: 'Apply (復元のみ)', action: () => doAction('apply', st) },
        { separator: true },
        { label: open ? '変更ファイルを閉じる' : '変更ファイルを表示', action: toggleFiles },
        { separator: true },
        { label: 'Drop (削除)', action: () => doAction('drop', st), danger: true },
      ]);
    });
    wrap.appendChild(row);

    if (open) {
      const box = document.createElement('div');
      box.className = 'commit-files stash-files';
      const files = state.commitFilesCache.get(st.sha);
      if (!files) {
        box.innerHTML = '<div class="commit-file-meta">読み込み中...</div>';
      } else if (files.length === 0) {
        box.innerHTML = '<div class="commit-file-meta">追跡ファイルの変更はありません (未追跡ファイルのみの可能性があります)</div>';
      } else {
        files.forEach((cf) => {
          const key = `commit:${st.sha}:${cf.path}`;
          const fr = document.createElement('div');
          fr.className = `commit-file-row nav-row${state.selectedDiffKey === key ? ' active' : ''}`;
          fr.tabIndex = 0;
          fr.dataset.key = key;
          fr.setAttribute('role', 'button');
          fr.title = cf.path;
          fr.innerHTML = `<span class="file-name">${escapeHtml(cf.name)}</span><span class="file-dir">${escapeHtml(cf.dir)}</span><span class="file-status st-${escapeHtml(cf.status)}">${escapeHtml(cf.status)}</span>`;
          const openDiff = () => openStashFileDiff(st, cf);
          fr._actions = { open: openDiff };
          fr.addEventListener('click', (e) => { e.stopPropagation(); openDiff(); });
          fr.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') { e.preventDefault(); openDiff(); }
          });
          box.appendChild(fr);
        });
      }
      wrap.appendChild(box);
    }
    return wrap;
  }

  async function loadFiles(st) {
    const cache = state.commitFilesCache;
    if (state.commitFilesCache.has(st.sha)) return;
    const repo = state.currentRepo;
    const version = state.repoVersion;
    try {
      const files = await invoke('get_commit_files', { repoPath: repo, hash: st.sha });
      if (version !== state.repoVersion) return;
      cache.set(st.sha, files);
    } catch (err) {
      if (version !== state.repoVersion || cache !== state.commitFilesCache) return;
      cache.set(st.sha, []);
      showError(err);
    }
    if (version === state.repoVersion) render();
  }

  async function openStashFileDiff(st, cf) {
    const current = G.beginDiffRequest();
    G.markSelection(`commit:${st.sha}:${cf.path}`);
    try {
      const diff = await invoke('get_commit_file_diff', { repoPath: state.currentRepo, hash: st.sha, filePath: cf.path });
      if (!current()) return;
      await G.showDiff(diff, { kind: 'commit', hash: st.sha, path: cf.path, label: `stash@{${st.index}}` });
    } catch (err) {
      if (current()) showError(err);
    }
  }

  async function doAction(act, st) {
    const repo = state.currentRepo;
    const version = state.repoVersion;
    const label = `stash@{${st.index}}`;
    if (act === 'drop') {
      const choice = await askChoice({
        title: 'スタッシュを削除しますか?',
        message: `${label}: ${st.message || '(メッセージなし)'}\n\n削除すると元に戻せません。`,
        buttons: [
          { label: 'キャンセル', value: 'cancel', autofocus: true },
          { label: '削除する', value: 'drop', kind: 'danger' },
        ],
      });
      if (choice !== 'drop' || version !== state.repoVersion) return;
    }
    try {
      await invoke(`stash_${act}`, { repoPath: repo, index: st.index, sha: st.sha });
      if (version !== state.repoVersion) return;
      state.commitFilesCache.delete(st.sha);
      expanded.delete(st.sha);
      await G.refreshAll(true);
      if (version !== state.repoVersion) return;
      await forceReload();
      if (version !== state.repoVersion) return;
      const done = { pop: '復元しました (pop)', apply: '適用しました (apply)', drop: '削除しました' }[act];
      showToast(`${label} を${done}`, 'success');
    } catch (err) {
      if (version !== state.repoVersion) return;
      await G.refreshAll(true).catch(() => {});
      if (version !== state.repoVersion) return;
      await forceReload();
      if (version !== state.repoVersion) return;
      const isConflict = /競合|conflict/i.test(String(err));
      showError(err, isConflict ? 'スタッシュの適用で競合が発生しました' : `スタッシュ操作に失敗しました (${act})`);
    }
  }

  document.addEventListener('sidegit:render', () => { loadStashes(); });
  document.addEventListener('DOMContentLoaded', () => ensureSection());
  ensureSection();
  loadStashes();

  // ---------------------------------------------------------------------------
  // Conventional Commits helper
  // ---------------------------------------------------------------------------
  const CC_DEFAULT_TYPES = ['feat', 'fix', 'docs', 'style', 'refactor', 'perf', 'test', 'build', 'ci', 'chore', 'revert'];
  const PREFIX_RE = /^([a-zA-Z][\w-]*)(?:\(([^)\n]*)\))?(!)?:[ \t]*/;
  const TYPE_NAME_RE = /^[a-zA-Z][\w-]*$/;

  // Types are kept in settings as [{ name, hidden }] so the user can add, hide, reorder and delete them.
  function loadTypes() {
    const raw = loadSettings().ccTypes;
    if (!Array.isArray(raw)) return CC_DEFAULT_TYPES.map((name) => ({ name, hidden: false }));
    return raw
      .filter((t) => t && typeof t.name === 'string' && TYPE_NAME_RE.test(t.name))
      .map((t) => ({ name: t.name.toLowerCase(), hidden: Boolean(t.hidden) }));
  }
  function saveTypes(list) {
    saveSettings({ ccTypes: list });
  }
  function knownTypes() {
    return new Set([...CC_DEFAULT_TYPES, ...loadTypes().map((t) => t.name)]);
  }

  const msgEl = $('commitMessage');
  if (msgEl) initConventional(msgEl);

  function parsePrefix(text) {
    const first = text.split('\n')[0];
    const m = PREFIX_RE.exec(first);
    if (!m || !knownTypes().has(m[1].toLowerCase())) return null;
    return { type: m[1].toLowerCase(), scope: m[2] || '', bang: Boolean(m[3]), len: m[0].length };
  }

  function setPrefix(type, scope, bang) {
    const text = msgEl.value;
    const cur = parsePrefix(text);
    const rest = cur ? text.slice(cur.len) : text;
    const prefix = type ? `${type}${scope ? `(${scope})` : ''}${bang ? '!' : ''}: ` : '';
    msgEl.value = prefix + rest;
    msgEl.dispatchEvent(new Event('input', { bubbles: true }));
  }

  function scopeSuggestions() {
    const counts = new Map();
    (state.commits || []).forEach((c) => {
      const m = /^[a-zA-Z][\w-]*\(([^)\n]+)\)!?:/.exec(c.subject || '');
      if (m) counts.set(m[1], (counts.get(m[1]) || 0) + 1);
    });
    return [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map((e) => e[0]);
  }

  function initConventional(ta) {
    const wrap = ta.closest('.commit-input-wrap');
    if (!wrap) return;
    const pop = document.createElement('div');
    pop.className = 'cc-pop';
    pop.hidden = true;
    wrap.appendChild(pop);
    const toggle = wrap.querySelector('.cc-toggle');

    // プレフィックスが入っているときはボタンを強調する (値そのものはメッセージ先頭に見えている)
    const sync = () => {
      toggle.classList.toggle('on', Boolean(parsePrefix(ta.value)));
    };
    ta.addEventListener('input', sync);
    document.addEventListener('sidegit:render', sync);

    function buildEditor() {
      let types = loadTypes();
      const render = () => {
        pop.innerHTML = `
          <div class="cc-edit-head">プレフィックスの編集 <span class="cc-edit-note">チェックを外すと一覧に出さない</span></div>
          <div class="cc-edit-list">${types.length ? types.map((t, i) => `
            <div class="cc-edit-row" data-i="${i}">
              <label class="stash-check" title="ピッカーに表示する"><input type="checkbox" class="cc-vis"${t.hidden ? '' : ' checked'}></label>
              <span class="cc-edit-name${t.hidden ? ' off' : ''}">${escapeHtml(t.name)}</span>
              <button type="button" class="cc-icon" data-act="up" title="上へ"${i === 0 ? ' disabled' : ''}>↑</button>
              <button type="button" class="cc-icon" data-act="down" title="下へ"${i === types.length - 1 ? ' disabled' : ''}>↓</button>
              <button type="button" class="cc-icon danger" data-act="del" title="削除">✕</button>
            </div>`).join('') : '<div class="cc-edit-note">プレフィックスがありません</div>'}</div>
          <div class="cc-scope-row">
            <input type="text" class="cc-scope cc-new" placeholder="新しいプレフィックス (例: wip)" spellcheck="false" autocomplete="off">
            <button type="button" class="cc-chip cc-add">追加</button>
          </div>
          <div class="cc-scope-row cc-edit-foot">
            <button type="button" class="cc-chip cc-reset">既定に戻す</button>
            <span style="flex:1"></span>
            <button type="button" class="cc-chip cc-done">完了</button>
          </div>`;
        const commit = () => { saveTypes(types); };
        pop.querySelectorAll('.cc-edit-row').forEach((row) => {
          const i = Number(row.dataset.i);
          row.querySelector('.cc-vis').addEventListener('change', (e) => {
            types[i].hidden = !e.target.checked; commit(); render();
          });
          row.querySelectorAll('[data-act]').forEach((b) => b.addEventListener('click', () => {
            const act = b.dataset.act;
            if (act === 'del') types.splice(i, 1);
            else {
              const j = act === 'up' ? i - 1 : i + 1;
              if (j < 0 || j >= types.length) return;
              [types[i], types[j]] = [types[j], types[i]];
            }
            commit(); render();
          }));
        });
        const newIn = pop.querySelector('.cc-new');
        const add = () => {
          const name = newIn.value.trim().toLowerCase();
          if (!name) return;
          if (!TYPE_NAME_RE.test(name)) { showToast('プレフィックスは英字で始まる英数字・- ・_ で入力してください', 'error'); return; }
          const hit = types.find((t) => t.name === name);
          if (hit) hit.hidden = false; else types.push({ name, hidden: false });
          commit(); render();
          pop.querySelector('.cc-new').focus();
        };
        pop.querySelector('.cc-add').addEventListener('click', add);
        newIn.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); add(); }
        });
        pop.querySelector('.cc-reset').addEventListener('click', () => {
          types = CC_DEFAULT_TYPES.map((name) => ({ name, hidden: false }));
          commit(); render();
        });
        pop.querySelector('.cc-done').addEventListener('click', () => buildPop());
      };
      render();
    }

    function buildPop() {
      const p = parsePrefix(ta.value);
      const scopes = scopeSuggestions();
      const visible = loadTypes().filter((t) => !t.hidden).map((t) => t.name);
      pop.innerHTML = `
        <div class="cc-types">${visible.map((t) => `<button type="button" class="cc-chip${p && p.type === t ? ' active' : ''}" data-type="${escapeHtml(t)}">${escapeHtml(t)}</button>`).join('')}<button type="button" class="cc-chip cc-edit" title="プレフィックスの追加・非表示・削除・並べ替え">編集…</button></div>
        <div class="cc-scope-row">
          <input type="text" class="cc-scope" placeholder="スコープ (任意・変更箇所 例: ui)" title="変更した範囲。feat(ui): のように括弧で入る" list="ccScopeList" spellcheck="false" autocomplete="off" value="${escapeHtml(p ? p.scope : '')}">
          <label class="stash-check" title="後方互換を壊す変更。feat!: のように ! が付く"><input type="checkbox" class="cc-bang"${p && p.bang ? ' checked' : ''}> 破壊的変更 (!)</label>
          <button type="button" class="cc-chip cc-clear" title="メッセージ先頭の feat: などを取り除く">外す</button>
        </div>
        <datalist id="ccScopeList">${scopes.map((s) => `<option value="${escapeHtml(s)}"></option>`).join('')}</datalist>
        <div class="cc-scopes">${scopes.map((s) => `<button type="button" class="cc-chip cc-scope-chip" data-scope="${escapeHtml(s)}">${escapeHtml(s)}</button>`).join('')}</div>`;
      const scopeIn = pop.querySelector('.cc-scope');
      const bangIn = pop.querySelector('.cc-bang');
      const apply = (type) => {
        const t = type || (parsePrefix(ta.value) || {}).type;
        if (!t) return;
        setPrefix(t, scopeIn.value.trim(), bangIn.checked);
        sync();
      };
      pop.querySelectorAll('[data-type]').forEach((b) => b.addEventListener('click', () => {
        apply(b.dataset.type);
        pop.querySelectorAll('[data-type]').forEach((x) => x.classList.toggle('active', x === b));
        if (!scopeIn.value.trim()) scopeIn.focus(); else closePop(true);
      }));
      pop.querySelectorAll('.cc-scope-chip').forEach((b) => b.addEventListener('click', () => {
        scopeIn.value = b.dataset.scope;
        apply();
      }));
      scopeIn.addEventListener('input', () => apply());
      scopeIn.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); closePop(true); }
      });
      bangIn.addEventListener('change', () => apply());
      pop.querySelector('.cc-clear').addEventListener('click', () => {
        setPrefix('', '', false);
        sync();
        closePop(true);
      });
      pop.querySelector('.cc-edit').addEventListener('click', () => buildEditor());
    }

    function closePop(focusMsg) {
      pop.hidden = true;
      toggle.setAttribute('aria-expanded', 'false');
      document.removeEventListener('mousedown', onOutside, true);
      if (focusMsg) ta.focus();
    }
    function onOutside(e) {
      if (!toggle.contains(e.target) && !pop.contains(e.target)) closePop(false);
    }
    toggle.addEventListener('click', () => {
      if (!pop.hidden) { closePop(false); return; }
      buildPop();
      pop.hidden = false;
      toggle.setAttribute('aria-expanded', 'true');
      document.addEventListener('mousedown', onOutside, true);
    });
    pop.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.stopPropagation(); closePop(true); }
    });
    sync();
  }
})();
