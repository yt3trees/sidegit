const { test, expect } = require('./fixture');

// ログ画面は同梱のデモデータを使う。実 Git に依存せず、分岐やマージを含む履歴を操作できる。
test.use({ viewport: { width: 1280, height: 800 } });
test.beforeEach(async ({ page }) => {
  await page.goto('log.html');
  await expect(page.locator('.lv-row').first()).toBeVisible();
});

test('履歴と比較を往復しても検索語とフィルターが復元される', async ({ page }) => {
  const search = page.locator('#lvSearch');
  await search.fill('initial commit');
  await expect(page.locator('.lv-row:not(.dim)')).toHaveCount(1);
  for (let i = 0; i < 2; i++) {
    await page.locator('#lvModeCompare').click();
    await expect(page.locator('#lvHistory')).toBeHidden();
    await expect(page.locator('#lvCompare')).toBeVisible();
    await expect(page.locator('#lvModeCompare')).toHaveAttribute('aria-selected', 'true');
    await expect(search).toBeDisabled();
    await page.locator('#lvModeHistory').click();
    await expect(page.locator('#lvCompare')).toBeHidden();
    await expect(page.locator('#lvHistory')).toBeVisible();
    await expect(search).toHaveValue('initial commit');
    await expect(page.locator('.lv-row:not(.dim)')).toHaveText([/initial commit/]);
  }
});

test('作者と件名を組み合わせ、Esc で件名だけ解除する', async ({ page }) => {
  await page.locator('#lvAuthor').selectOption('山田');
  const matches = page.locator('.lv-row:not(.dim)');
  const count = await matches.count();
  expect(count).toBeGreaterThan(1);
  await page.locator('#lvSearch').fill('履歴の取得失敗');
  await expect(matches).toHaveCount(1);
  await page.keyboard.press('Escape');
  await expect(page.locator('#lvAuthor')).toHaveValue('山田');
  await expect(matches).toHaveCount(count);
});

test('比較元と先を交換し、同じブランチのマージを禁止する', async ({ page }) => {
  await page.locator('#lvModeCompare').click();
  const base = page.locator('#lvBase');
  const compare = page.locator('#lvCmp');
  await base.selectOption('main');
  await compare.selectOption('feature/log-view');
  await expect(page.locator('.lv-cmp-body')).toBeVisible();
  await page.locator('#lvSwap').click();
  await expect(base).toHaveValue('feature/log-view');
  await expect(compare).toHaveValue('main');
  await compare.selectOption('feature/log-view');
  await expect(page.locator('#lvMerge')).toBeDisabled();
});

async function openDiff(page) {
  await page.locator('.lv-row').filter({ hasText: 'initial commit' }).click();
  await page.locator('#lvDetail .lv-file[data-path="README.md"]').click();
  await expect(page.locator('#lvDiff')).toBeVisible();
}

test('差分を Split と Unified で切り替え、Esc で閉じる', async ({ page }) => {
  await openDiff(page);
  await page.locator('#lvSplit').click();
  await expect(page.locator('#lvDiffBody .split-cell').first()).toBeVisible();
  await page.locator('#lvUnified').click();
  await expect(page.locator('#lvDiffBody .split-cell')).toHaveCount(0);
  await expect(page.locator('#lvDiffBody .diff-line').first()).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('#lvDiff')).toBeHidden();
  await expect(page.locator('#lvDetail')).toContainText('README.md');
});

test('差分表示中に比較へ移ると、履歴に戻っても差分は閉じたまま', async ({ page }) => {
  await openDiff(page);
  await page.locator('#lvModeCompare').click();
  await expect(page.locator('#lvDiff')).toBeHidden();
  await page.locator('#lvModeHistory').click();
  await expect(page.locator('#lvDiff')).toBeHidden();
  await expect(page.locator('.lv-row.sel')).toContainText('initial commit');
});
