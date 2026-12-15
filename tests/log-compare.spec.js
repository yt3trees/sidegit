const { test, expect, branch } = require('./log-fixture');

test('履歴の右クリックで作業ツリーとの差分を開く', async ({ page, log }) => {
  const row = page.locator('.lv-row:not(.wt)').nth(2);
  const from = await row.getAttribute('data-hash');
  await row.locator('.date').click({ button: 'right' });
  await page.getByRole('menuitem', { name: '作業ツリーと比較' }).click();
  const file = page.locator('#lvDetail .lv-file').first();
  const filePath = await file.getAttribute('data-path');
  await file.click();
  await expect(page.locator('#lvDiff')).toBeVisible();
  expect(await log.calls('lv_revision_diff')).toEqual([
    { cmd: 'lv_revision_diff', repoPath: '/alpha', from, to: null, filePath },
  ]);
});

test('作業ツリー比較の表にアクションと行数を表示し、バイナリは行数に含めない', async ({ page, log }) => {
  await page.setViewportSize({ width: 720, height: 420 });
  await log.hold('lv_revision_files');
  await page.locator('.lv-row:not(.wt) .date').first().click({ button: 'right' });
  await page.getByRole('menuitem', { name: '作業ツリーと比較' }).click();
  await log.wait('lv_revision_files');
  await log.finish('lv_revision_files', [
    { path: 'README.md', status: 'M', additions: 7, deletions: 3 },
    { path: 'src/main.rs', status: 'A', additions: 366, deletions: 0 },
    { path: '.env', status: 'D', additions: 0, deletions: 9 },
    { path: '画像.png', status: 'A', additions: null, deletions: null },
  ]);
  const table = page.getByRole('table', { name: '差分ファイル' });
  await expect(table.locator('th')).toHaveText(['ファイル', '拡張子', 'アクション', '追加した行', '削除した行']);
  await expect(table.locator('tbody tr').nth(0).locator('td')).toHaveText(['README.md', '.md', '変更', '7', '3']);
  await expect(table.locator('tbody tr').nth(1).locator('td')).toHaveText(['src/main.rs', '.rs', '追加', '366', '0']);
  await expect(table.locator('tbody tr').nth(2).locator('td')).toHaveText(['.env', '', '削除', '0', '9']);
  await expect(table.locator('tbody tr').nth(3).locator('td')).toHaveText(['画像.png', '.png', '追加', '—', '—']);
  await expect(page.locator('.lv-rev-total')).toHaveText('4 ファイル +373 −12');
  await expect(table.locator('th').last()).toBeInViewport();
  expect(await table.locator('th').evaluateAll(cells => cells.every(c => c.scrollWidth <= c.clientWidth))).toBe(true);
});

for (const index of [0, 2]) {
  test('Ctrl で選択した2行のどちらからでも比較・反転できる ' + index, async ({ page, log }) => {
    const rows = page.locator('.lv-row:not(.wt)');
    const from = await rows.nth(2).getAttribute('data-hash');
    const to = await rows.first().getAttribute('data-hash');
    await rows.nth(index).locator('.date').click();
    await rows.nth(2 - index).locator('.date').click({ modifiers: ['Control'] });
    await rows.nth(index).locator('.date').click({ button: 'right' });
    await expect(page.locator('.lv-row.sel')).toHaveCount(2);
    await page.getByRole('menuitem', { name: 'リビジョンの比較' }).click();
    await expect(page.locator('#lvDetail .lv-file').first()).toBeVisible();
    await page.locator('#lvReverse').click();
    await expect(page.locator('#lvDetail .lv-file').first()).toBeVisible();
    expect(await log.calls('lv_revision_files')).toEqual([
      { cmd: 'lv_revision_files', repoPath: '/alpha', from, to },
      { cmd: 'lv_revision_files', repoPath: '/alpha', from: to, to: from },
    ]);
    expect(await log.calls('lv_compare')).toEqual([]);
    await page.keyboard.press('Escape');
    await expect(page.locator('.lv-row.sel')).toHaveCount(1);
    await expect(page.locator('#lvReverse')).toHaveCount(0);
  });
}

test('Ctrl で選択を外し、比較結果の読み込み中に別の行へ移動できる', async ({ page, log }) => {
  const rows = page.locator('.lv-row:not(.wt)');
  const ctrl = { modifiers: ['Control'] };
  await rows.first().locator('.date').click();
  await rows.nth(2).locator('.date').click(ctrl);
  await rows.first().locator('.date').click(ctrl);
  const selected = await rows.nth(2).getAttribute('data-hash');
  await expect(page.locator('.lv-row.sel')).toHaveAttribute('data-hash', selected);
  await log.hold('lv_revision_files');
  await rows.nth(2).locator('.date').click({ button: 'right' });
  await page.getByRole('menuitem', { name: '作業ツリーと比較' }).click();
  await log.wait('lv_revision_files');
  await rows.first().locator('.date').click();
  await log.finish('lv_revision_files', [{ path: 'stale.txt', status: 'M' }]);
  await expect(page.locator('#lvDetail .lv-meta')).toContainText(await rows.first().getAttribute('data-hash'));
  await expect(page.locator('#lvDetail')).not.toContainText('stale.txt');
});

const feature = 'feature/log-view';
const other = 'feature/merge-preview';

async function compare(page, name = feature) {
  await page.locator('#lvModeCompare').click();
  await page.locator('#lvCmp').selectOption(name);
  await expect(page.locator('.lv-cmp-body')).toBeVisible();
}

for (const order of [['main', feature], [feature, 'main']]) {
  test('Ctrl 選択で現在のブランチをマージ先にする・最初の選択 ' + order[0], async ({ page, log }) => {
    for (const name of order) await branch(page, name).click({ modifiers: ['Control'] });
    await page.locator('#lvPickedCompare').click();
    await expect(page.locator('#lvBase')).toHaveValue('main');
    await expect(page.locator('#lvCmp')).toHaveValue(feature);
    await expect(page.locator('.lv-br.picked')).toHaveCount(0);
    await expect(page.locator('#lvPickedCompare')).toHaveCount(0);
    expect(await log.calls('lv_compare')).toEqual([{
      cmd: 'lv_compare', repoPath: '/alpha', base: 'refs/heads/main', compare: 'refs/heads/' + feature,
    }]);
  });
}

test('3つ選んだ場合は最後の2つだけ残し、Esc で選択を解除する', async ({ page, log }) => {
  for (const name of ['main', feature, other]) await branch(page, name).click({ modifiers: ['Control'] });
  await expect(page.locator('.lv-br.picked .name')).toHaveText([feature, other]);
  await page.keyboard.press('Escape');
  await expect(page.locator('.lv-br.picked')).toHaveCount(0);
  expect(await log.calls('hide_log_window')).toEqual([]);
});

test('比較からコミットをダブルクリックして該当する履歴行に移動する', async ({ page, log }) => {
  await compare(page);
  const commit = page.locator('.lv-ccommit').first();
  const hash = await commit.getAttribute('data-jump');
  await commit.dblclick();
  await expect(page.locator('#lvHistory')).toBeVisible();
  await expect(page.locator('.lv-row.sel')).toHaveAttribute('data-hash', hash);
});

for (const name of ['origin/main', 'v0.3.0']) {
  test(name + ' は比較可能だがマージ先にはできない', async ({ page, log }) => {
    await compare(page);
    await page.locator('#lvBase').selectOption(name);
    await expect(page.locator('.lv-cmp-foot .note')).toContainText('ローカルブランチ');
    await expect(page.locator('#lvMerge')).toBeDisabled();
    expect(await log.calls('lv_merge')).toEqual([]);
  });
}

test('履歴が分岐しているときは ff-only を無効にする', async ({ page, log }) => {
  await compare(page);
  await expect(page.locator('#lvMethod option[value="ff-only"]')).toBeDisabled();
  await expect(page.locator('.lv-cmp-foot .note')).toContainText('未コミット');
});

for (const method of ['merge', 'no-ff', 'squash']) {
  test('マージ方式 ' + method + ' を確認してキャンセルすると履歴を変更しない', async ({ page, log }) => {
    await compare(page);
    await page.locator('#lvMethod').selectOption(method);
    await page.locator('#lvMerge').click();
    const flag = method === 'merge' ? '' : ' --' + method;
    const commit = method === 'squash' ? '\ngit commit --no-edit' : '';
    await expect(page.locator('.lv-dialog code')).toHaveText('git merge --no-edit' + flag + ' ' + feature + commit);
    await page.keyboard.press('Escape');
    await expect(page.locator('.lv-dialog')).toHaveCount(0);
    await expect(page.locator('#lvMethod')).toHaveValue(method);
    expect(await log.calls('lv_merge')).toEqual([]);
  });
}

test('比較先を変更して応答待ちの間は以前の差分でマージできない', async ({ page, log }) => {
  await compare(page);
  await log.hold('lv_compare');
  await page.locator('#lvCmp').selectOption(other);
  await log.wait('lv_compare');
  expect(await page.locator('#lvMerge').isEnabled()).toBe(false);
  expect(await page.locator('.lv-cmp-body').count()).toBe(0);
  await log.finish('lv_compare', null, '比較失敗');
  await expect(page.locator('.lv-banner.error')).toContainText('比較失敗');
  await page.locator('#lvCmp').selectOption(feature);
  await expect(page.locator('#lvMerge')).toBeEnabled();
});

test('比較結果のファイルを開いた後、入れ替えたら旧方向の差分を閉じる', async ({ page, log }) => {
  // 右側の差分パネルと入れ替えボタンが同時に見える幅で操作する。
  await page.setViewportSize({ width: 1920, height: 900 });
  await compare(page);
  const file = page.locator('#lvCompare .lv-file').first();
  const path = await file.getAttribute('data-path');
  await file.click();
  await expect(page.locator('#lvDiff')).toBeVisible();
  expect(await log.calls('lv_compare_file_diff')).toEqual([{
    cmd: 'lv_compare_file_diff', repoPath: '/alpha', base: 'refs/heads/main',
    compare: 'refs/heads/' + feature, filePath: path,
  }]);
  await page.locator('#lvSwap').click();
  await expect(page.locator('#lvDiff')).toBeHidden();
});

for (const [reason, patch, text] of [
  ['共通祖先なし', { mergeBase: null }, '共通の祖先'],
  ['取り込み済み', { compareOnly: [] }, 'マージは不要'],
]) {
  test(reason + ' のときはマージボタンを無効化する', async ({ page, log }) => {
    await log.hold('lv_compare');
    await log.open('/alpha', feature);
    await log.wait('lv_compare');
    await log.finish('lv_compare', {
      mergeBase: 'base', compareOnly: [{ hash: '1111111', subject: '追加', author: 'dev' }],
      baseOnly: [], files: [], conflicts: [], ...patch,
    });
    await expect(page.locator('.lv-banner')).toContainText(text);
    await expect(page.locator('#lvMerge')).toBeDisabled();
  });
}

test('予測された競合ファイルを先頭に並べ、確認画面にも件数を出す', async ({ page, log }) => {
  await log.hold('lv_compare');
  await log.open('/alpha', feature);
  await log.wait('lv_compare');
  await log.finish('lv_compare', {
    mergeBase: 'base', compareOnly: [{ hash: '1111111', subject: '修正', author: 'dev' }], baseOnly: [],
    files: ['a.txt', 'z.txt'].map(path => ({ path, status: 'M', additions: 1, deletions: 1 })),
    conflicts: ['z.txt'],
  });
  await expect(page.locator('#lvCompare .lv-file').first()).toContainText('z.txt');
  await expect(page.locator('.tag.conflict')).toHaveCount(1);
  await page.locator('#lvMerge').click();
  await expect(page.locator('.lv-dialog p')).toContainText('1 ファイル');
  await page.locator('.lv-secondary').click();
  expect(await log.calls('lv_merge')).toEqual([]);
});
