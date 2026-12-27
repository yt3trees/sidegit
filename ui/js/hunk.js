// Feature: hunk / line staging.
// 1) diff window (diff.html, body.diff-window): hunk buttons + line selection, requests are sent to the main window
// 2) main window (index.html): handles the 'hunk-apply' request via window.SideGitHunk
(() => {
  if (document.body.classList.contains('diff-window')) {
    initDiffSide();
  } else {
    initMainSide();
  }

  // -------------------------------------------------------------------------
  // diff window side
  // -------------------------------------------------------------------------
  function initDiffSide() {
    let pendingScroll = null; // { path, top, at } 適用後に再描画された diff でスクロール位置を復元する
    let drag = null;

    function decorate(diff, mode, send) {
      const body = document.getElementById('diffBody');
      if (!body) return;
      const ctx = diff && diff.context;
      if (pendingScroll) {
        const p = pendingScroll;
        pendingScroll = null;
        if (ctx && ctx.path === p.path && Date.now() - p.at < 8000) body.scrollTop = p.top;
      }
      if (!ctx || ctx.kind !== 'work' || ctx.conflicted || diff.isBinary || diff.ignoreWhitespace || !diff.hunks || diff.hunks.length === 0) return;
      const staged = ctx.group === 's';
      const untracked = Boolean(ctx.untracked);

      const sel = { hunk: -1, rows: new Set(), anchor: -1 };
      const hunkData = []; // [{ header, rows: [el|null per hunk.lines index], actions }]

      const headers = Array.from(body.querySelectorAll('.diff-hunk'));
      headers.forEach((hEl) => {
        const idx = Number(hEl.dataset.hunk);
        const hunk = diff.hunks[idx];
        if (!hunk) return;
        const info = { idx, hunk, rows: [], el: hEl };
        hunkData[idx] = info;

        // unified 表示のときだけ、行の DOM と hunk.lines を 1:1 で対応づけて行選択を有効にする
        if (mode !== 'split') {
          const rows = [];
          let n = hEl.nextElementSibling;
          while (n && !n.classList.contains('diff-hunk')) {
            if (n.classList.contains('diff-line')) rows.push(n);
            n = n.nextElementSibling;
          }
          const kindOk = rows.length === hunk.lines.length
            && rows.every((r, i) => r.classList.contains(hunk.lines[i].kind));
          if (kindOk && !untracked) {
            info.rows = rows;
            rows.forEach((r, i) => {
              if (hunk.lines[i].kind !== 'ctx') {
                r.classList.add('hunk-selectable');
                r.dataset.hl = String(i);
              }
            });
          }
        }

        const actions = document.createElement('span');
        actions.className = 'hunk-actions';
        hEl.classList.add('hunk-has-actions');
        hEl.appendChild(actions);
        info.actions = actions;
      });

      function selectedList(info) {
        return sel.hunk === info.idx && sel.rows.size > 0
          ? Array.from(sel.rows).sort((a, b) => a - b)
          : null;
      }

      function request(info, op) {
        const lines = selectedList(info);
        pendingScroll = { path: ctx.path, top: body.scrollTop, at: Date.now() };
        send({
          action: 'hunk-apply',
          op,
          path: ctx.path,
          group: ctx.group,
          hunkIndex: info.idx,
          hunkHeader: info.hunk.header,
          lines,
          hunkCount: diff.hunks.length,
        });
      }

      function renderActions(info) {
        const box = info.actions;
        box.innerHTML = '';
        if (untracked) {
          const note = document.createElement('span');
          note.className = 'hunk-note';
          note.textContent = '未追跡ファイルは一括でステージしてください';
          box.appendChild(note);
          return;
        }
        const lines = selectedList(info);
        const suffix = lines ? `選択行 (${lines.length})` : 'ブロック';
        const mk = (label, title, op, danger) => {
          const b = document.createElement('button');
          b.type = 'button';
          b.className = `hunk-btn${danger ? ' danger' : ''}`;
          b.textContent = label;
          b.title = title;
          b.addEventListener('mousedown', (e) => e.stopPropagation());
          b.addEventListener('click', (e) => {
            e.stopPropagation();
            request(info, op);
          });
          box.appendChild(b);
        };
        if (staged) {
          mk(lines ? `${suffix}をアンステージ` : 'アンステージ', `この${suffix}のステージを解除`, 'unstage', false);
        } else {
          mk(lines ? `${suffix}をステージ` : 'ステージ', `この${suffix}をステージに追加`, 'stage', false);
          mk(lines ? `${suffix}を破棄` : '破棄', `この${suffix}の変更を破棄 (元に戻せません)`, 'discard', true);
        }
      }

      function paint() {
        hunkData.forEach((info) => {
          if (!info) return;
          info.rows.forEach((r, i) => r.classList.toggle('hunk-selected', sel.hunk === info.idx && sel.rows.has(i)));
          info.el.classList.toggle('hunk-active', sel.hunk === info.idx && sel.rows.size > 0);
          renderActions(info);
        });
      }

      function isChange(info, i) {
        return info.hunk.lines[i] && info.hunk.lines[i].kind !== 'ctx';
      }

      function selectRange(info, from, to) {
        const [a, b] = from <= to ? [from, to] : [to, from];
        sel.rows = new Set();
        for (let i = a; i <= b; i++) if (isChange(info, i)) sel.rows.add(i);
      }

      function rowAt(target) {
        const row = target.closest && target.closest('.hunk-selectable');
        if (!row) return null;
        const hEl = (() => {
          let p = row.previousElementSibling;
          while (p && !p.classList.contains('diff-hunk')) p = p.previousElementSibling;
          return p;
        })();
        if (!hEl) return null;
        const info = hunkData[Number(hEl.dataset.hunk)];
        return info ? { info, i: Number(row.dataset.hl) } : null;
      }

      body.onmousedown = (e) => {
        if (e.button !== 0) return;
        // 行番号 / 記号の列だけを選択対象にして、本文のテキスト選択 (コピー) は邪魔しない
        if (!e.target.closest || !(e.target.closest('.diff-ln') || e.target.closest('.diff-sign'))) return;
        const hit = rowAt(e.target);
        if (!hit) return;
        e.preventDefault();
        const { info, i } = hit;
        if (sel.hunk !== info.idx) {
          sel.hunk = info.idx;
          sel.rows = new Set();
          sel.anchor = -1;
        }
        if (e.shiftKey && sel.anchor >= 0) {
          selectRange(info, sel.anchor, i);
        } else if (e.ctrlKey || e.metaKey) {
          if (sel.rows.has(i)) sel.rows.delete(i);
          else sel.rows.add(i);
          sel.anchor = i;
        } else if (sel.rows.size === 1 && sel.rows.has(i)) {
          sel.rows.clear();
          sel.anchor = -1;
        } else {
          sel.rows = new Set([i]);
          sel.anchor = i;
          drag = { info, from: i };
        }
        paint();
      };
      body.onmouseover = (e) => {
        if (!drag) return;
        const hit = rowAt(e.target);
        if (!hit || hit.info !== drag.info) return;
        selectRange(drag.info, drag.from, hit.i);
        paint();
      };
      document.onmouseup = () => {
        drag = null;
      };

      paint();
    }

    window.SideGitHunkDiff = { decorate };
  }

  // -------------------------------------------------------------------------
  // main window side
  // -------------------------------------------------------------------------
  function initMainSide() {
    async function handle(req) {
      if (!req || req.action !== 'hunk-apply') return;
      const SG = window.SideGit;
      if (!SG || !SG.state.currentRepo) return;
      const { state, invoke, askChoice, showToast, showError, refreshAll } = SG;
      const repo = state.currentRepo;
      const current = SG.beginDiffRequest();
      const partial = Array.isArray(req.lines);

      if (req.op === 'discard') {
        const ok = await askChoice({
          title: partial ? '選択した行の変更を破棄しますか?' : 'このブロックの変更を破棄しますか?',
          message: `${req.path}\n\nステージしていない変更が失われます。この操作は取り消せません。`,
          buttons: [
            { label: 'キャンセル', value: null, autofocus: true },
            { label: '変更を破棄', value: true, kind: 'danger' },
          ],
        });
        if (!ok || !current()) return !current();
      }

      try {
        await invoke('hunk_apply', {
          repoPath: repo,
          filePath: req.path,
          op: req.op,
          hunkIndex: req.hunkIndex,
          hunkHeader: req.hunkHeader,
          lines: partial ? req.lines : null,
        });
      } catch (err) {
        if (current()) {
          showError(err, '適用できませんでした');
          return false;
        }
        return true;
      }
      if (repo !== state.currentRepo) return true;

      await refreshAll(true);
      if (!current()) return true; // 別の行を選択済みなら元のハンクへ戻さない。
      const label = { stage: 'ステージしました', unstage: 'ステージを解除しました', discard: '変更を破棄しました' }[req.op];
      showToast(`${partial ? '選択行' : 'ブロック'}を${label}`);

      // 同じファイルの差分を開き直す (両グループに残っていれば元のグループを優先)
      const f = state.status && state.status.changes.find((c) => c.path === req.path);
      if (!f) {
        await SG.setExpanded(false);
        return true;
      }
      const hasS = f.indexStatus !== '.';
      const hasU = f.workStatus !== '.';
      let group = req.group;
      if (group === 's' && !hasS) group = hasU ? 'u' : null;
      else if (group === 'u' && !hasU) group = hasS ? 's' : null;
      if (!group) {
        await SG.setExpanded(false);
        return true;
      }
      await SG.openWorkingDiff(f, group);
      return true;
    }

    window.SideGitHunk = { handle };
  }
})();
