// A channel belongs to one Git process. Keep running transfers attached to
// their repository even when the user switches away and back.
window.SideGitTransfers = (() => {
  const active = new Map();
  const host = document.getElementById('transfers');
  let current = '';

  function select(repo) {
    current = repo;
    host.replaceChildren();
    for (const job of active.values()) {
      if (job.repo === repo) host.append(job.row);
    }
  }

  function run(invoke, operation, repo, command = operation + '_repo', args = {}) {
    const key = operation + ':' + repo;
    if (active.has(key)) return active.get(key).promise;
    const row = document.createElement('div');
    row.className = 'transfer';
    const label = document.createElement('div');
    const bar = document.createElement('progress');
    bar.max = 100;
    bar.setAttribute('aria-label', 'git ' + operation);
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'btn-subtle';
    cancel.textContent = 'キャンセル';
    cancel.title = `git ${operation} を停止します。反映済みの変更は元に戻りません`;
    cancel.hidden = true;
    const error = document.createElement('div');
    error.setAttribute('role', 'alert');
    row.append(label, cancel, bar, error);
    const start = Date.now();
    let message = '実行中…';
    function render() {
      const seconds = Math.floor((Date.now() - start) / 1000);
      label.textContent = `git ${operation} · ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')} · ${message}`;
      label.title = message;
    }
    const Channel = window.__TAURI__?.core?.Channel;
    const progress = Channel ? new Channel() : null;
    let jobId;
    cancel.onclick = async () => {
      cancel.disabled = true;
      cancel.textContent = '停止中…';
      error.textContent = '';
      try {
        await invoke('cancel_transfer', { jobId });
      } catch (err) {
        cancel.disabled = false;
        cancel.textContent = 'キャンセル';
        error.textContent = error.title = '停止できませんでした ' + String(err);
      }
    };
    if (progress) progress.onmessage = line => {
      if (typeof line !== 'string') {
        if (line.reason) {
          error.textContent = error.title = 'キャンセルを利用できません ' + line.reason;
          return;
        }
        jobId = line.id;
        cancel.hidden = false;
        return;
      }
      message = line;
      const match = line.match(/\b(\d{1,3})%/);
      if (match) bar.value = Number(match[1]);
      else bar.removeAttribute('value');
      render();
    };
    render();
    const timer = setInterval(render, 1000);
    const promise = invoke(command, { ...args, repoPath: repo, progress }).finally(() => {
      clearInterval(timer);
      row.remove();
      active.delete(key);
    });
    active.set(key, { repo, row, promise });
    if (current === repo) host.append(row);
    return promise;
  }
  return { select, run, cancelled: err => err === 'TRANSFER_CANCELLED' };
})();
