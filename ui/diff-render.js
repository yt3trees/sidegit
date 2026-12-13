// Shared diff renderer used by index.html (browser preview) and diff.html (Diff window).
(function (global) {
  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  // 共通の前後部分を除いた「変わった部分」だけをハイライトする
  function intraLine(oldText, newText) {
    const a = String(oldText);
    const b = String(newText);
    const max = Math.min(a.length, b.length);
    let pre = 0;
    while (pre < max && a[pre] === b[pre]) pre++;
    let suf = 0;
    while (suf < max - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;

    // ほぼ全体が変わっている行は、強調するとかえって読みにくいので塗らない
    const changedA = a.length - pre - suf;
    const changedB = b.length - pre - suf;
    if (pre + suf === 0 || (changedA > a.length * 0.8 && changedB > b.length * 0.8)) {
      return { oldHtml: escapeHtml(a), newHtml: escapeHtml(b) };
    }
    const wrap = (s) => {
      const head = escapeHtml(s.slice(0, pre));
      const mid = s.slice(pre, s.length - suf);
      const tail = escapeHtml(s.slice(s.length - suf));
      return head + (mid ? `<span class="hl">${escapeHtml(mid)}</span>` : '') + tail;
    };
    return { oldHtml: wrap(a), newHtml: wrap(b) };
  }

  // hunk 内の行を ctx / 変更ブロック (del の連続 + add の連続) に分ける
  function groupLines(lines) {
    const groups = [];
    let i = 0;
    while (i < lines.length) {
      const l = lines[i];
      if (l.kind === 'ctx') {
        groups.push({ type: 'ctx', line: l });
        i++;
        continue;
      }
      const dels = [];
      const adds = [];
      while (i < lines.length && lines[i].kind === 'del') dels.push(lines[i++]);
      while (i < lines.length && lines[i].kind === 'add') adds.push(lines[i++]);
      groups.push({ type: 'change', dels, adds });
    }
    return groups;
  }

  function changeHtml(dels, adds) {
    const delHtml = dels.map((l) => escapeHtml(l.text));
    const addHtml = adds.map((l) => escapeHtml(l.text));
    const pairs = Math.min(dels.length, adds.length);
    for (let k = 0; k < pairs; k++) {
      const r = intraLine(dels[k].text, adds[k].text);
      delHtml[k] = r.oldHtml;
      addHtml[k] = r.newHtml;
    }
    return { delHtml, addHtml };
  }

  function lineNo(n) {
    return n === null || n === undefined ? '' : n;
  }

  function renderUnified(hunk) {
    let html = '';
    groupLines(hunk.lines).forEach((g) => {
      if (g.type === 'ctx') {
        html += `<div class="diff-line ctx"><span class="diff-ln">${lineNo(g.line.oldLine)}</span><span class="diff-ln">${lineNo(g.line.newLine)}</span><span class="diff-sign"> </span><span class="diff-text">${escapeHtml(g.line.text)}</span></div>`;
        return;
      }
      const { delHtml, addHtml } = changeHtml(g.dels, g.adds);
      g.dels.forEach((l, k) => {
        html += `<div class="diff-line del"><span class="diff-ln">${lineNo(l.oldLine)}</span><span class="diff-ln"></span><span class="diff-sign">-</span><span class="diff-text">${delHtml[k]}</span></div>`;
      });
      g.adds.forEach((l, k) => {
        html += `<div class="diff-line add"><span class="diff-ln"></span><span class="diff-ln">${lineNo(l.newLine)}</span><span class="diff-sign">+</span><span class="diff-text">${addHtml[k]}</span></div>`;
      });
    });
    return html;
  }

  function renderSplit(hunk) {
    let html = '';
    groupLines(hunk.lines).forEach((g) => {
      if (g.type === 'ctx') {
        const t = escapeHtml(g.line.text);
        html += `<div class="diff-line split"><span class="diff-ln">${lineNo(g.line.oldLine)}</span><span class="split-cell ctx-l">${t}</span><span class="diff-ln">${lineNo(g.line.newLine)}</span><span class="split-cell">${t}</span></div>`;
        return;
      }
      // 削除行と追加行を同じ高さに並べる
      const { delHtml, addHtml } = changeHtml(g.dels, g.adds);
      const rows = Math.max(g.dels.length, g.adds.length);
      for (let k = 0; k < rows; k++) {
        const d = g.dels[k];
        const a = g.adds[k];
        html += '<div class="diff-line split">';
        html += d
          ? `<span class="diff-ln">${lineNo(d.oldLine)}</span><span class="split-cell del">${delHtml[k]}</span>`
          : '<span class="diff-ln"></span><span class="split-cell empty ctx-l"></span>';
        html += a
          ? `<span class="diff-ln">${lineNo(a.newLine)}</span><span class="split-cell add">${addHtml[k]}</span>`
          : '<span class="diff-ln"></span><span class="split-cell empty"></span>';
        html += '</div>';
      }
    });
    return html;
  }

  function renderDiffBody(diff, mode) {
    if (!diff) {
      return '<div class="diff-empty">変更ファイル、またはコミット内のファイルをクリックすると差分が表示されます。</div>';
    }
    if (diff.isBinary) {
      return '<div class="diff-empty">バイナリファイルのためテキスト差分を表示できません。</div>';
    }
    if (!diff.hunks || diff.hunks.length === 0) {
      return '<div class="diff-empty">差分はありません。</div>';
    }
    let html = '';
    diff.hunks.forEach((hunk, idx) => {
      html += `<div class="diff-hunk" data-hunk="${idx}">${escapeHtml(hunk.header)}</div>`;
      html += mode === 'split' ? renderSplit(hunk) : renderUnified(hunk);
    });
    return html;
  }

  // 次 / 前の hunk へスクロールする (dir: 1 or -1)
  function jumpHunk(bodyEl, dir) {
    const hunks = Array.from(bodyEl.querySelectorAll('.diff-hunk'));
    if (hunks.length === 0) return;
    const top = bodyEl.scrollTop;
    let target = null;
    if (dir > 0) {
      target = hunks.find((h) => h.offsetTop > top + 4);
    } else {
      const before = hunks.filter((h) => h.offsetTop < top - 4);
      target = before[before.length - 1] || null;
    }
    if (target) bodyEl.scrollTo({ top: target.offsetTop, behavior: 'smooth' });
  }

  const SETTINGS_KEY = 'sidegit.settings.v1';
  const DEFAULT_SETTINGS = {
    diffMode: 'unified',
    diffSide: 'auto',
    pinned: true,
    autoFetch: true,
    lastRepo: '',
    changesHeight: null,
    collapsed: { staged: false, unstaged: false },
  };

  function loadSettings() {
    try {
      const raw = localStorage.getItem(SETTINGS_KEY);
      const parsed = raw ? JSON.parse(raw) : {};
      return Object.assign({}, DEFAULT_SETTINGS, parsed, {
        collapsed: Object.assign({}, DEFAULT_SETTINGS.collapsed, parsed.collapsed || {}),
      });
    } catch {
      return Object.assign({}, DEFAULT_SETTINGS);
    }
  }

  function saveSettings(patch) {
    const next = Object.assign(loadSettings(), patch);
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(next));
    return next;
  }

  global.SideGitDiff = { escapeHtml, renderDiffBody, jumpHunk, loadSettings, saveSettings };
})(window);
