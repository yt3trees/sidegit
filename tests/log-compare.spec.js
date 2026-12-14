const { test, expect, branch } = require('./log-fixture');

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
