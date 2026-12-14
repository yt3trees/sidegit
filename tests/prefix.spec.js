const { test, expect } = require('./fixture');

test.beforeEach(async ({ page, app }) => {
  await page.locator('#commitMessage').fill('件名\n\n本文: 変更なし');
  await page.locator('.cc-toggle').click();
});

test('コミット種別・スコープ・破壊的変更を順に設定しても本文を維持する', async ({ page }) => {
  await page.locator('[data-type="feat"]').click();
  await page.locator('.cc-scope').fill('ui');
  await page.locator('.cc-bang').check();
  await page.locator('[data-type="fix"]').click();
  await expect(page.locator('#commitMessage')).toHaveValue('fix(ui)!: 件名\n\n本文: 変更なし');
  await page.locator('.cc-toggle').click();
  await page.locator('.cc-clear').click();
  await expect(page.locator('#commitMessage')).toHaveValue('件名\n\n本文: 変更なし');
  await expect(page.locator('#commitMessage')).toBeFocused();
});

test('既知の種別に見えないコロン付き件名を削らない', async ({ page }) => {
  await page.locator('.cc-toggle').click();
  await page.locator('#commitMessage').fill('Ticket: 123');
  await page.locator('.cc-toggle').click();
  await page.locator('[data-type="docs"]').click();
  await expect(page.locator('#commitMessage')).toHaveValue('docs: Ticket: 123');
});

test('種別は大文字小文字を区別せず重複を防ぎ、再読み込み後も選択できる', async ({ page }) => {
  await page.locator('.cc-edit').click();
  for (const value of [' WIP ', 'wip']) {
    await page.locator('.cc-new').fill(value);
    await page.locator('.cc-new').press('Enter');
  }
  await page.reload();
  await page.locator('.cc-toggle').click();
  await expect(page.locator('[data-type="wip"]')).toHaveCount(1);
  await page.locator('[data-type="wip"]').click();
  await expect(page.locator('#commitMessage')).toHaveValue('wip: ');
});

test('不正な名前を追加せずエラーを表示する', async ({ page }) => {
  await page.locator('.cc-edit').click();
  await page.locator('.cc-new').fill('123 bad');
  await page.locator('.cc-add').click();
  await expect(page.locator('#toastMsg')).toContainText('英字');
  await expect(page.locator('.cc-edit-name').filter({ hasText: '123 bad' })).toHaveCount(0);
});

test('並べ替え・非表示・削除を反映し、既定に戻すと元の順序に復元する', async ({ page }) => {
  const chips = page.locator('.cc-chip[data-type]');
  const original = await chips.allTextContents();
  await page.locator('.cc-edit').click();
  const rows = page.locator('.cc-edit-row');
  await expect(rows.first().locator('[data-act=up]')).toBeDisabled();
  await expect(rows.last().locator('[data-act=down]')).toBeDisabled();
  await rows.first().locator('[data-act=down]').click();
  await rows.nth(2).locator('.cc-vis').uncheck();
  await rows.last().locator('[data-act=del]').click();
  await page.locator('.cc-done').click();
  await expect(chips).toHaveText([original[1], original[0], ...original.slice(3, -1)]);
  await page.locator('.cc-edit').click();
  await page.locator('.cc-reset').click();
  await page.locator('.cc-done').click();
  await expect(chips).toHaveText(original);
});
