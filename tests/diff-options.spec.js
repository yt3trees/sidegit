const { test: base, expect } = require('./fixture');

// 1x1 の有効な PNG 画像 (赤 / 青)
const PNG_RED = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const PNG_BLUE = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

const diffTest = base.extend({
  diff: async ({ page }, use) => {
    await page.addInitScript(() => {
      const events = {};
      window.requests = [];
      window.saved = [];
      window.__TAURI__ = {
        event: { listen: async (name, handler) => { events[name] = handler; } },
        core: { invoke: async (cmd, args) => {
          // 設定の保存は画面の操作とは別に記録する
          if (cmd === 'save_app_state') window.saved.push(args.settings);
          else requests.push(cmd === 'diff_request' ? args.payload : cmd);
        } },
      };
      window.show = payload => events['diff-data']({ payload });
    });
    await page.goto('diff.html');
    const show = payload => page.evaluate(p => window.show(p), payload);
    await use({ show, requests: () => page.evaluate(() => window.requests), saved: () => page.evaluate(() => window.saved) });
  },
});
diffTest.use({ viewport: { width: 760, height: 760 } });

diffTest('空白無視 (-w) トグルで要求を送り、有効時は Hunk 操作を抑止する', async ({ page, diff }) => {
  const payload = {
    diffId: 21, title: 'src/a.txt', additions: 1, deletions: 1,
    context: { kind: 'work', path: 'src/a.txt', group: 'u', label: '未ステージ' },
    hunks: [{ header: '@@ -1,1 +1,1 @@', lines: [{ kind: 'del', text: '  a', oldLine: 1 }, { kind: 'add', text: '    a', newLine: 1 }] }],
  };
  await diff.show(payload);
  await expect(page.locator('.hunk-actions')).toHaveCount(1);

  await page.locator('#btnIgnoreWs').click();
  await expect(page.locator('#btnIgnoreWs')).toHaveAttribute('aria-pressed', 'true');
  expect(await diff.requests()).toEqual([{ action: 'ignore-ws', value: true }]);
  expect(await diff.saved()).toEqual([expect.objectContaining({ ignoreWhitespace: true })]);

  await diff.show({ ...payload, ignoreWhitespace: true });
  await expect(page.locator('.hunk-actions')).toHaveCount(0);
});

diffTest('画像差分は並べて比較・スライダー切替と解像度表示・過大サイズ省略に対応する', async ({ page, diff }) => {
  await diff.show({
    diffId: 22, title: 'assets/logo.png', isBinary: true, hunks: [],
    context: { kind: 'work', path: 'assets/logo.png', group: 'u', label: '未ステージ' },
    imageDiff: { before: PNG_RED, after: PNG_BLUE, beforeBytes: 70, afterBytes: 72, tooLarge: false },
  });

  await expect(page.locator('.img-diff-view')).toHaveAttribute('data-mode', 'side');
  await expect(page.locator('.img-diff-card')).toHaveCount(2);
  await expect(page.locator('.img-diff-dim').first()).toHaveText('1×1');

  await page.locator('[data-img-mode="slider"]').click();
  await expect(page.locator('.img-diff-view')).toHaveAttribute('data-mode', 'slider');
  await page.locator('.img-diff-range').evaluate(el => {
    el.value = '75';
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await expect(page.locator('.img-diff-slider-stage')).toHaveCSS('--pos', '75%');

  await diff.show({
    diffId: 23, title: 'assets/huge.png', isBinary: true, hunks: [],
    context: { kind: 'work', path: 'assets/huge.png', group: 'u', label: '未ステージ' },
    imageDiff: { before: null, after: null, beforeBytes: 9_000_000, afterBytes: 9_500_000, tooLarge: true },
  });
  await expect(page.locator('.diff-empty')).toContainText('大きいためプレビューを省略');
});

diffTest('コミット差分の「この時点へ復元」ボタンが restore-file 要求を送る', async ({ page, diff }) => {
  await diff.show({
    diffId: 24, title: 'ab12345 · src/a.txt', additions: 1, deletions: 0, hunks: [],
    context: { kind: 'commit', hash: 'ab12345678', path: 'src/a.txt', label: 'ab12345' },
  });
  await expect(page.locator('#btnRestoreFile')).toBeVisible();
  await page.locator('#btnRestoreFile').click();
  expect(await diff.requests()).toEqual([
    { action: 'restore-file', hash: 'ab12345678', path: 'src/a.txt', label: 'ab12345', diffId: 24 },
  ]);
});

base('メイン画面から -w 再取得とコミット展開ファイルの復元ができる', async ({ page, app }) => {
  await page.locator('.file-row').first().click();
  await app.emit('diff-request', { action: 'ignore-ws', value: true });
  await expect.poll(() => app.calls('get_working_diff')).toEqual([
    { cmd: 'get_working_diff', repoPath: '/alpha', filePath: 'alpha.txt', staged: false, isUntracked: false },
    { cmd: 'get_working_diff', repoPath: '/alpha', filePath: 'alpha.txt', staged: false, isUntracked: false, ignoreWhitespace: true },
  ]);

  await page.evaluate(() => {
    git.files = [{ path: 'src/old.txt', name: 'old.txt', dir: 'src', status: 'M' }];
  });
  await page.locator('.commit-row').first().click();
  const commitFile = page.locator('.commit-file-row').first();
  await expect(commitFile).toBeVisible();
  await commitFile.click({ button: 'right' });
  await page.locator('.ctx-menu').getByRole('menuitem', { name: 'このコミット時点のファイルを復元', exact: true }).click();
  await expect(page.locator('#modalTitle')).toContainText('復元');
  await page.locator('#modalButtons .danger').click();

  expect(await app.calls('ctx_restore_file_at')).toEqual([
    { cmd: 'ctx_restore_file_at', repoPath: '/alpha', hash: 'ab12345678', filePath: 'src/old.txt' },
  ]);
});
