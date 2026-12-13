// File history / blame renderer used inside diff.html (the expanded diff area).
// Data is fetched by the main window (js/history.js) and delivered via the diff-data payload (`view`).
(function (global) {
  const esc = (s) => String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

  function rel(ts) {
    if (!ts) return '';
    const d = Math.max(0, Date.now() / 1000 - ts);
    if (d < 60) return 'たった今';
    if (d < 3600) return `${Math.floor(d / 60)}分前`;
    if (d < 86400) return `${Math.floor(d / 3600)}時間前`;
    if (d < 86400 * 30) return `${Math.floor(d / 86400)}日前`;
    if (d < 86400 * 365) return `${Math.floor(d / (86400 * 30))}か月前`;
    return `${Math.floor(d / (86400 * 365))}年前`;
  }

  function full(ts) {
    return ts ? new Date(ts * 1000).toLocaleString('ja-JP') : '';
  }

  function header(view, mode) {
    const other = mode === 'history' ? 'blame' : 'history';
    const otherLabel = mode === 'history' ? 'Blame' : '履歴';
    let extra = '';
    if (mode === 'blame' && view.rev) {
      extra = `<span class="hv-rev" title="${esc(view.rev)}">@ ${esc(view.revLabel || String(view.rev).slice(0, 7))}</span>`
        + '<button class="btn-subtle hv-btn" type="button" data-hv="blame-head">作業ツリーに戻る</button>';
    }
    return `<div class="hv-header">
      <span class="hv-kind">${mode === 'history' ? '履歴' : 'Blame'}</span>
      <span class="hv-path" title="${esc(view.path)}">${esc(view.path)}</span>${extra}
      <span class="hv-spacer"></span>
      <button class="btn-subtle hv-btn" type="button" data-hv="switch" data-to="${other}">${otherLabel}を表示</button>
    </div>`;
  }

  function renderHistory(view) {
    const entries = view.entries || [];
    let body;
    if (view.error) {
      body = `<div class="hv-empty">${esc(view.error)}</div>`;
    } else if (entries.length === 0) {
      body = '<div class="hv-empty">このファイルの履歴はありません。</div>';
    } else {
      body = entries.map((e) => {
        const renamed = e.oldPath ? `<span class="hv-rename" title="リネーム: ${esc(e.oldPath)} → ${esc(e.path)}">${esc(e.oldPath)} → ${esc(e.path)}</span>`
          : (e.path !== view.path ? `<span class="hv-rename" title="このコミット時点のパス">${esc(e.path)}</span>` : '');
        return `<div class="hv-entry" data-hash="${esc(e.hash)}" data-path="${esc(e.path)}" data-old="${esc(e.oldPath || '')}"
          title="${esc(e.subject)}\n${esc(e.author)} / ${esc(full(e.timestamp))}">
          <span class="hv-hash">${esc(e.shortHash)}</span>
          <span class="hv-subject">${esc(e.subject)}${renamed}</span>
          <span class="hv-author">${esc(e.author)}</span>
          <span class="hv-date">${esc(rel(e.timestamp))}</span>
        </div>`;
      }).join('');
      if (view.hasMore) body += '<div class="hv-more"><button class="btn-subtle" type="button" data-hv="more">さらに読み込む</button></div>';
    }
    return header(view, 'history') + `<div class="hv-list">${body}</div>`;
  }

  function renderBlame(view) {
    const r = view.result || {};
    let body;
    if (view.error) body = `<div class="hv-empty">${esc(view.error)}</div>`;
    else if (r.binary) body = '<div class="hv-empty">バイナリファイルのため Blame を表示できません。</div>';
    else if (r.tooLarge) body = '<div class="hv-empty">ファイルが大きすぎるため Blame を表示できません (2MB 超)。</div>';
    else if (!r.lines || r.lines.length === 0) body = '<div class="hv-empty">表示できる行がありません。</div>';
    else {
      const commits = r.commits || {};
      let min = Infinity;
      let max = 0;
      Object.values(commits).forEach((c) => {
        if (c.uncommitted || !c.timestamp) return;
        min = Math.min(min, c.timestamp);
        max = Math.max(max, c.timestamp);
      });
      const span = Math.max(1, max - min);
      const rows = [];
      let prev = null;
      r.lines.forEach((ln, i) => {
        const c = commits[ln.hash] || {};
        const first = ln.hash !== prev;
        prev = ln.hash;
        // 新しいほど濃く
        const age = c.uncommitted || !c.timestamp ? 1 : (c.timestamp - min) / span;
        const bg = c.uncommitted ? 'rgba(210,153,34,0.22)' : `rgba(88,166,255,${(0.04 + age * 0.26).toFixed(3)})`;
        let gutter = '';
        if (first) {
          const who = c.uncommitted ? '未コミット' : esc(c.author);
          const when = c.uncommitted ? '' : esc(rel(c.timestamp));
          const tip = c.uncommitted ? '未コミットの変更' : `${c.summary}\n${c.author} / ${full(c.timestamp)}\n${c.hash}`;
          gutter = `<span class="bl-hash">${c.uncommitted ? '0000000' : esc(c.shortHash)}</span><span class="bl-author">${who}</span><span class="bl-date">${when}</span>`
            + (c.previousHash ? `<button class="bl-prev" type="button" data-hv="blame-prev" data-rev="${esc(c.previousHash)}" data-path="${esc(c.previousPath || view.path)}" title="この行より前のリビジョンで Blame">この行より前のリビジョンで Blame</button>` : '');
          rows.push(`<div class="bl-row bl-first${c.uncommitted ? ' bl-unc' : ''}" data-hash="${esc(ln.hash)}" data-path="${esc(c.path || view.path)}" title="${esc(tip)}"><span class="bl-gutter" style="background:${bg}">${gutter}</span><span class="bl-num">${ln.finalLine || i + 1}</span><span class="bl-code">${esc(ln.text) || ' '}</span></div>`);
        } else {
          rows.push(`<div class="bl-row${c.uncommitted ? ' bl-unc' : ''}" data-hash="${esc(ln.hash)}" data-path="${esc(c.path || view.path)}" title="${esc(c.uncommitted ? '未コミットの変更' : `${c.summary}\n${c.author} / ${full(c.timestamp)}`)}"><span class="bl-gutter" style="background:${bg}"></span><span class="bl-num">${ln.finalLine || i + 1}</span><span class="bl-code">${esc(ln.text) || ' '}</span></div>`);
        }
      });
      body = `<div class="bl-table">${rows.join('')}</div>`;
      if (r.truncated) body += '<div class="hv-empty">行数が多いため先頭 10000 行のみ表示しています。</div>';
    }
    return header(view, 'blame') + `<div class="hv-blame">${body}</div>`;
  }

  function render(view, bodyEl, send) {
    const prevTop = bodyEl.scrollTop;
    const list = bodyEl.querySelector('.hv-blame, .hv-list');
    const prevInner = list ? list.scrollTop : 0;
    bodyEl.classList.add('hv-host');
    bodyEl.innerHTML = view.type === 'blame' ? renderBlame(view) : renderHistory(view);
    bodyEl.onclick = (ev) => {
      const t = ev.target.closest('[data-hv]');
      if (t) {
        ev.stopPropagation();
        const k = t.dataset.hv;
        if (k === 'more') send({ action: 'hist-more' });
        else if (k === 'switch') send({ action: 'hist-switch', to: t.dataset.to });
        else if (k === 'blame-head') send({ action: 'blame-rev', rev: null, path: view.basePath || view.path });
        else if (k === 'blame-prev') send({ action: 'blame-rev', rev: t.dataset.rev, path: t.dataset.path });
        return;
      }
      const row = ev.target.closest('.hv-entry, .bl-row');
      if (!row || !row.dataset.hash || /^0+$/.test(row.dataset.hash)) return;
      if (row.classList.contains('bl-row') && !ev.target.closest('.bl-gutter')) return;
      send({ action: 'hist-open', hash: row.dataset.hash, path: row.dataset.path, oldPath: row.dataset.old || null });
    };
    const scroller = bodyEl.querySelector('.hv-blame, .hv-list');
    if (!view.fresh && scroller) scroller.scrollTop = prevInner;
    bodyEl.scrollTop = view.fresh ? 0 : prevTop;
  }

  function leave(bodyEl) {
    bodyEl.classList.remove('hv-host');
    bodyEl.onclick = null;
  }

  global.SideGitHistoryView = { render, leave };
})(window);
