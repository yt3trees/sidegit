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

  function formatBytes(n) {
    if (n === null || n === undefined) return '';
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  }

  function renderImageDiff(img) {
    if (img.tooLarge) {
      const b = img.beforeBytes != null ? `変更前: ${formatBytes(img.beforeBytes)}` : '';
      const a = img.afterBytes != null ? `変更後: ${formatBytes(img.afterBytes)}` : '';
      const detail = [b, a].filter(Boolean).join(' / ');
      return `<div class="diff-empty">画像サイズが大きいためプレビューを省略しました${detail ? ` (${escapeHtml(detail)})` : ''}。</div>`;
    }
    const hasBefore = Boolean(img.before);
    const hasAfter = Boolean(img.after);
    if (!hasBefore && !hasAfter) {
      return '<div class="diff-empty">画像を表示できませんでした。</div>';
    }
    const both = hasBefore && hasAfter;
    const beforeMeta = formatBytes(img.beforeBytes);
    const afterMeta = formatBytes(img.afterBytes);
    const toolbar = both
      ? `<div class="img-diff-toolbar">
          <div class="segmented" role="group" aria-label="画像比較モード">
            <button type="button" class="seg-btn active" data-img-mode="side">並べて比較</button>
            <button type="button" class="seg-btn" data-img-mode="slider">スライダー</button>
          </div>
        </div>`
      : '';
    const card = (label, cls, src, meta) => `
      <div class="img-diff-card ${cls}">
        <div class="img-diff-head">
          <span class="img-diff-label">${label}</span>
          <span class="img-diff-meta"><span class="img-diff-dim"></span>${meta ? `<span>${escapeHtml(meta)}</span>` : ''}</span>
        </div>
        <div class="img-diff-stage"><img src="${escapeHtml(src)}" alt="${label}"></div>
      </div>`;
    const sideHtml = `<div class="img-diff-side">
      ${hasBefore ? card('変更前', 'before', img.before, beforeMeta) : ''}
      ${hasAfter ? card('変更後', 'after', img.after, afterMeta) : ''}
    </div>`;
    const sliderHtml = both
      ? `<div class="img-diff-slider-wrap">
          <div class="img-diff-slider-stage" style="--pos: 50%">
            <img class="img-diff-after" src="${escapeHtml(img.after)}" alt="変更後">
            <img class="img-diff-before" src="${escapeHtml(img.before)}" alt="変更前">
            <div class="img-diff-divider" aria-hidden="true"></div>
            <input type="range" class="img-diff-range" min="0" max="100" value="50" aria-label="画像比較スライダー">
          </div>
          <div class="img-diff-slider-legend"><span>← 変更前</span><span>変更後 →</span></div>
        </div>`
      : '';
    return `<div class="img-diff-view" data-mode="side">${toolbar}${sideHtml}${sliderHtml}</div>`;
  }

  function bindImageDiff(bodyEl) {
    const view = bodyEl && bodyEl.querySelector('.img-diff-view');
    if (!view) return;
    view.querySelectorAll('.img-diff-card img').forEach((img) => {
      const updateDim = () => {
        if (!img.naturalWidth || !img.naturalHeight) return;
        const dim = img.closest('.img-diff-card')?.querySelector('.img-diff-dim');
        if (dim) dim.textContent = `${img.naturalWidth}×${img.naturalHeight}`;
      };
      if (img.complete) updateDim();
      else img.addEventListener('load', updateDim, { once: true });
    });
    view.querySelectorAll('[data-img-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const mode = btn.dataset.imgMode;
        view.dataset.mode = mode;
        view.querySelectorAll('[data-img-mode]').forEach((b) => b.classList.toggle('active', b === btn));
      });
    });
    const range = view.querySelector('.img-diff-range');
    const stage = view.querySelector('.img-diff-slider-stage');
    if (range && stage) {
      range.addEventListener('input', () => {
        stage.style.setProperty('--pos', `${range.value}%`);
      });
    }
  }

  function renderDiffBody(diff, mode) {
    if (!diff) {
      return '<div class="diff-empty">変更ファイル、またはコミット内のファイルをクリックすると差分が表示されます。</div>';
    }
    if (diff.imageDiff) {
      return renderImageDiff(diff.imageDiff);
    }
    if (diff.isBinary) {
      return '<div class="diff-empty">バイナリファイルのためテキスト差分を表示できません。</div>';
    }
    if (!diff.hunks || diff.hunks.length === 0) {
      return diff.ignoreWhitespace
        ? '<div class="diff-empty">空白以外の差分はありません。</div>'
        : '<div class="diff-empty">差分はありません。</div>';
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
    ignoreWhitespace: false,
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
    const tauriInvoke = global.__TAURI__ && global.__TAURI__.core && global.__TAURI__.core.invoke;
    if (typeof tauriInvoke === 'function') {
      tauriInvoke('save_app_state', { settings: next }).catch((err) => {
        console.warn('save_app_state (settings) failed:', err);
      });
    }
    return next;
  }

  global.SideGitDiff = { escapeHtml, renderDiffBody, bindImageDiff, jumpHunk, loadSettings, saveSettings };
})(window);
