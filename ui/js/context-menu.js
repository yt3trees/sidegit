// Shared context menu helper.
// Usage: window.SideGitContextMenu.show(event, [
//   { label: 'コピー', action: () => {}, kbd: 'Ctrl+C', danger: false, disabled: false },
//   { separator: true },
// ]);
(() => {
  let menuEl = null;

  function close() {
    if (menuEl) { menuEl.remove(); menuEl = null; }
    document.removeEventListener('mousedown', onOutside, true);
    document.removeEventListener('keydown', onKey, true);
    window.removeEventListener('blur', close);
    window.removeEventListener('resize', close);
  }
  function onOutside(e) { if (menuEl && !menuEl.contains(e.target)) close(); }
  function onKey(e) { if (e.key === 'Escape') { e.stopPropagation(); close(); } }

  function show(event, items) {
    if (event && event.preventDefault) event.preventDefault();
    close();
    menuEl = document.createElement('div');
    menuEl.className = 'ctx-menu';
    menuEl.setAttribute('role', 'menu');
    for (const item of items.filter(Boolean)) {
      if (item.separator) {
        const sep = document.createElement('div');
        sep.className = 'ctx-sep';
        menuEl.appendChild(sep);
        continue;
      }
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'menu-item ctx-item' + (item.danger ? ' danger' : '');
      btn.disabled = Boolean(item.disabled);
      btn.setAttribute('role', 'menuitem');
      const label = document.createElement('span');
      label.textContent = item.label;
      btn.appendChild(label);
      if (item.kbd) {
        const k = document.createElement('kbd');
        k.textContent = item.kbd;
        btn.appendChild(k);
      }
      btn.addEventListener('click', () => { close(); Promise.resolve().then(item.action); });
      menuEl.appendChild(btn);
    }
    document.body.appendChild(menuEl);
    const x = event ? event.clientX : 0;
    const y = event ? event.clientY : 0;
    const r = menuEl.getBoundingClientRect();
    menuEl.style.left = Math.max(4, Math.min(x, window.innerWidth - r.width - 4)) + 'px';
    menuEl.style.top = Math.max(4, Math.min(y, window.innerHeight - r.height - 4)) + 'px';
    document.addEventListener('mousedown', onOutside, true);
    document.addEventListener('keydown', onKey, true);
    window.addEventListener('blur', close);
    window.addEventListener('resize', close);
  }

  window.SideGitContextMenu = { show, close };
})();
