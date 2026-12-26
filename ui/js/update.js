// Feature module: アプリのアップデート (確認・ダウンロードは Rust 側、ここでは状態の表示と操作だけ)
(() => {
  const SG = window.SideGit;
  if (!SG) return;
  const { $, invoke, state } = SG;
  let status = null;
  let applying = false;

  const isOpen = () => $('updateModal').classList.contains('open');

  function render() {
    if (!status) return;
    const working = status.phase === 'checking' || status.phase === 'downloading';
    const ready = Boolean(status.nextVersion);
    $('btnMenu').classList.toggle('has-update', ready);
    $('btnMenu').title = ready ? 'メニュー (アップデートがあります)' : 'メニュー';
    $('menuUpdateLabel').textContent = ready ? `アップデート (${status.nextVersion})…` : 'アップデート…';

    $('upVersion').textContent = `現在: ${status.version}`;
    $('upChannel').value = status.channel;
    $('upApplyOnExit').checked = status.applyOnExit;
    $('upChannel').disabled = !status.enabled || working || applying;
    $('upApplyOnExit').disabled = !status.enabled || status.channel === 'off' || applying;
    $('upCheck').disabled = !status.enabled || working || applying;
    $('upApply').disabled = working || applying;
    $('upApply').hidden = !ready;

    let text = status.message;
    if (!status.enabled) text = 'このビルドは自動アップデートに対応していません。GitHub の Releases で配布している sidegit.exe を使ってください。';
    else if (ready && !working) text = `${status.nextVersion} の準備ができました。${text ? `\n直近の確認: ${text}` : ''}`;
    $('upStatus').textContent = text;
    $('upStatus').classList.toggle('error', status.phase === 'error');
    $('upNotes').hidden = !ready || !status.notes;
    $('upNotes').textContent = status.notes || '';
  }

  async function run(cmd, args, failed) {
    try {
      status = await invoke(cmd, args) || status;
    } catch (err) {
      SG.showError(err, failed);
    }
    render(); // 失敗したときは選択を元の値へ戻す
  }

  async function open() {
    $('updateModal').classList.add('open');
    $('upClose').focus();
    if (SG.isTauri) await run('update_status', {}, '更新の状態を取得できませんでした');
  }

  function close() {
    $('updateModal').classList.remove('open');
    $('btnMenu').focus();
  }

  const configure = () => run('update_configure', { channel: $('upChannel').value, applyOnExit: $('upApplyOnExit').checked }, '設定を変更できませんでした');
  const check = () => run('update_check', {}, '更新を確認できませんでした');

  async function apply() {
    if (state.busy.size) {
      SG.showToast('実行中の操作が終わってから更新してください');
      return;
    }
    if (SG.hasDraft()) {
      const ok = await SG.askChoice({
        title: '再起動して更新しますか?',
        message: '入力中のコミットメッセージは失われます。',
        buttons: [{ label: 'キャンセル', value: false, autofocus: true }, { label: '再起動して更新', value: true, kind: 'primary' }],
      });
      if (!ok) return;
    }
    applying = true;
    render();
    try {
      await invoke('update_apply'); // 成功するとアプリが終了する
    } catch (err) {
      SG.showError(err, '更新できませんでした');
      applying = false;
      render();
    }
  }

  $('menuUpdate').addEventListener('click', () => { $('appMenu').classList.remove('open'); $('btnMenu').classList.remove('active'); open(); });
  $('upClose').addEventListener('click', close);
  $('updateModal').addEventListener('click', (e) => { if (e.target === $('updateModal')) close(); });
  $('upChannel').addEventListener('change', async () => {
    await configure();
    if (status && status.channel !== 'off') check();
  });
  $('upApplyOnExit').addEventListener('change', configure);
  $('upCheck').addEventListener('click', check);
  $('upApply').addEventListener('click', apply);
  $('upOpenNotes').addEventListener('click', () => invoke('update_open_notes').catch((err) => SG.showError(err)));
  // 確認ダイアログが上に出ているときは、そちらの Esc に任せる
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !isOpen() || $('modal').classList.contains('open')) return;
    e.stopImmediatePropagation();
    close();
  }, true);

  SG.openUpdate = open;

  async function init() {
    if (!SG.isTauri) {
      status = { enabled: false, version: 'プレビュー', channel: 'stable', phase: '', message: '' };
      render();
      return;
    }
    await SG.listen('update-changed', (e) => { status = e.payload; render(); });
    status = await invoke('update_status');
    render();
    if (status.notice) SG.showToast(status.notice.text, status.notice.ok ? 'success' : 'error');
  }
  init().catch((err) => console.warn('アップデートの状態を取得できませんでした', err));
})();
