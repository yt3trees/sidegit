const { test: base, expect } = require('./fixture');

// 独立した差分ウィンドウで Tauri から届くデータと、メイン画面に返す操作を検証する。
const test = base.extend({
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
    const data = {
      diffId: 17, title: 'src/a.txt', additions: 2, deletions: 1, nav: { index: 1, total: 3 },
      context: { kind: 'work', path: 'src/a.txt', group: 'u', label: '未ステージ' },
      hunks: [{ header: '@@ -1,2 +1,3 @@', lines: [
        { kind: 'del', text: 'old', oldLine: 1 },
        { kind: 'add', text: 'new', newLine: 1 },
        { kind: 'ctx', text: 'same', oldLine: 2, newLine: 2 },
        { kind: 'add', text: '<tag> & text', newLine: 3 },
      ] }],
    };
    const show = (context = {}, patch = {}) => page.evaluate(payload => window.show(payload),
      { ...data, context: { ...data.context, ...context }, ...patch });
    await show();
    await use({ show, requests: () => page.evaluate(() => window.requests), saved: () => page.evaluate(() => window.saved) });
  },
});
test.use({ viewport: { width: 680, height: 760 } });

for (const [group, label, action] of [['u', 'Stage', 'stage'], ['s', 'Unstage', 'unstage']]) {
  test(label + ' は表示中の区分に対応した操作だけを送る', async ({ page, diff }) => {
    await diff.show({ group });
    await expect(page.locator('#btnStageToggle')).toHaveText(label);
    await expect(page.locator('#btnDiscardDiff')).toBeVisible({ visible: group === 'u' });
    await page.locator('#btnStageToggle').click();
    expect(await diff.requests()).toEqual([{ action, diffId: 17 }]);
  });
}

for (const [name, context, patch] of [
  ['過去のコミット', { kind: 'commit' }, {}],
  ['競合', { conflicted: true }, {}],
  ['未追跡', { untracked: true }, {}],
  ['バイナリ', {}, { isBinary: true }],
]) {
  test(name + ' に切り替えると直前のハンク操作が残らない', async ({ page, diff }) => {
    await expect(page.locator('.hunk-btn')).toHaveCount(2);
    await diff.show(context, patch);
    await expect(page.locator('.hunk-btn')).toHaveCount(0);
    await expect(page.locator('.hunk-selectable')).toHaveCount(0);
    if (context.kind === 'commit') await expect(page.locator('#diffWorkActions')).toBeHidden();
    if (context.conflicted) await expect(page.locator('#btnDiscardDiff')).toBeHidden();
    if (context.untracked) await expect(page.locator('.hunk-note')).toContainText('一括');
  });
}

for (const [gesture, expected] of [
  ['Shift', [0, 1, 3]], ['Control', [0, 3]], ['再クリック', null], ['本文', null],
]) {
  test('行選択・' + gesture + ' で送る行番号は元のハンク基準で共通行を除く', async ({ page, diff }) => {
    const signs = page.locator('.hunk-selectable .diff-sign');
    // 本文はコピー用。行番号か記号をクリックした場合だけ部分ステージになる。
    if (gesture === '本文') await page.locator('.diff-text').first().click();
    else {
      await signs.first().click();
      if (gesture === '再クリック') await signs.first().click();
      else await signs.last().click({ modifiers: [gesture] });
    }
    await page.locator('.hunk-btn:not(.danger)').click();
    expect(await diff.requests()).toEqual([{
      action: 'hunk-apply', diffId: 17, op: 'stage', path: 'src/a.txt', group: 'u',
      hunkIndex: 0, hunkHeader: '@@ -1,2 +1,3 @@', lines: expected, hunkCount: 1,
    }]);
  });
}

test('Split に切り替えると行選択を解除し、ブロック単位の破棄を送る', async ({ page, diff }) => {
  await page.locator('.hunk-selectable .diff-sign').last().click();
  await expect(page.locator('.hunk-btn.danger')).toContainText('選択行');
  await page.locator('#btnSplit').click();
  expect(await diff.saved()).toEqual([expect.objectContaining({ diffMode: 'split' })]);
  await expect(page.locator('.hunk-selectable')).toHaveCount(0);
  await expect(page.locator('.split-cell').last()).toHaveText('<tag> & text');
  await page.locator('.hunk-btn.danger').click();
  expect(await diff.requests()).toEqual([expect.objectContaining({ op: 'discard', lines: null })]);
  await page.locator('#btnUnified').click();
  await expect(page.locator('.hunk-selectable')).toHaveCount(3);
});

test('選択クリアで件数・操作ボタン・前後移動をリセットする', async ({ page, diff }) => {
  await expect(page.locator('#diffNavPos')).toHaveText('2/3');
  await page.evaluate(() => window.show(null));
  await expect(page.locator('#diffNavPos')).toBeEmpty();
  await expect(page.locator('#diffStats')).toBeEmpty();
  await expect(page.locator('#diffWorkActions')).toBeHidden();
  await expect(page.locator('#btnNextFile')).toBeDisabled();
  await expect(page.locator('#btnPrevFile')).toBeDisabled();
  await expect(page.locator('.diff-line')).toHaveCount(0);
});

test('ファイル移動のクリック・J/K・Alt+矢印が同じ方向を通知する', async ({ page, diff }) => {
  await page.locator('#btnNextFile').click();
  await page.locator('#btnPrevFile').click();
  for (const key of ['j', 'k', 'Alt+ArrowDown', 'Alt+ArrowUp']) await page.keyboard.press(key);
  expect(await diff.requests()).toEqual([1, -1, 1, -1, 1, -1].map(dir => ({ action: 'nav', dir })));
});

test('表示位置を左右に往復して Esc で閉じる', async ({ page, diff }) => {
  await page.locator('#btnFlipDiff').click();
  await expect(page.locator('#diffSideLabel')).toHaveText('左へ移動');
  await page.locator('#btnFlipDiff').click();
  await expect(page.locator('#diffSideLabel')).toHaveText('右へ移動');
  await page.keyboard.press('Escape');
  expect(await diff.requests()).toEqual([
    { action: 'side', side: 'right' }, { action: 'side', side: 'left' }, 'hide_diff_window',
  ]);
});
