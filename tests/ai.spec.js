const { test, expect } = require('./fixture');
const cmd = 'generate_commit_message';

async function open(page) {
  await expect(page.locator('#btnGenerate')).toBeDisabled();
  await expect(page.locator('#btnGenerate svg')).toBeVisible();
  await expect(page.locator('#btnGenerate')).toHaveAccessibleName('コミットメッセージを生成');
  await page.locator('.file-row').hover();
  await page.locator('.stage-btn').click();
  await page.locator('#btnGenerate').click();
  await expect(page.locator('#aiOptions')).toBeVisible();
}

test('プレフィックスと生成のアイコンは横並びで、生成時にメニューを閉じる', async ({ page, app }) => {
  await page.locator('.file-row').hover();
  await page.locator('.stage-btn').click();
  const prefix = page.getByRole('button', { name: 'プレフィックスを選択' });
  const star = page.locator('#btnGenerate');
  await expect(star).toBeEnabled();
  await expect(star).toHaveCSS('color', await prefix.evaluate(el => getComputedStyle(el).color));
  const a = await prefix.boundingBox();
  const b = await star.boundingBox();
  expect(a.y).toBe(b.y);
  expect(a.x + a.width).toBeLessThanOrEqual(b.x);
  await prefix.click();
  await expect(page.locator('.cc-pop')).toBeVisible();
  await star.click();
  await expect(page.locator('.cc-pop')).toBeHidden();
  await expect(page.locator('#aiOptions')).toBeVisible();
});

test('生成の同意と設定、種別、手動コミット', async ({ page, app }) => {
  await page.locator('#commitMessage').fill('feat(ui): 下書き');
  await open(page);
  await page.keyboard.press('Escape');
  expect(await app.calls(cmd)).toEqual([]);
  await page.locator('#btnGenerate').click();
  await page.locator('#aiInstructions').fill('件名のみ');
  await page.locator('#aiHistory').uncheck();
  await page.locator('#modalButtons .primary').click();
  await expect(page.locator('#commitMessage')).toHaveValue('feat(ui): 変更を反映');
  expect(await app.calls(cmd)).toEqual([{ cmd, repoPath: '/alpha', options: {
    model: 'default', language: '日本語', history: false, instructions: '件名のみ', prefix: 'feat(ui):',
  }}]);
  expect(await app.calls('commit_changes')).toEqual([]);
  await expect(page.locator('#toastMsg')).toContainText('claude-test-1');
  await page.locator('#btnGenerate').click();
  await expect(page.locator('#aiLastModel')).toContainText('claude-test-1');
  await expect(page.locator('#aiInstructions')).toHaveValue('件名のみ');
});

test('カスタム ID を検証して復元し、実際の複数モデルを表示する', async ({ page, app }) => {
  await open(page);
  await page.evaluate(() => { git.models = ['claude-a', 'claude-b']; });
  const model = page.locator('#aiModel');
  const custom = page.locator('#aiCustomModel');
  const generate = page.locator('#modalButtons .primary');
  await model.selectOption('custom');
  await expect(generate).toBeDisabled();
  await custom.fill('--help');
  await expect(generate).toBeDisabled();
  await custom.fill('claude-test-2');
  await generate.click();
  await expect(page.locator('#toastMsg')).toContainText('claude-a、claude-b');
  expect((await app.calls(cmd))[0].options.model).toBe('claude-test-2');
  await page.locator('#btnGenerate').click();
  await expect(model).toHaveValue('custom');
  await expect(custom).toHaveValue('claude-test-2');
  await model.selectOption('opus');
  await expect(custom).toBeHidden();
  await page.evaluate(() => { git.models = []; });
  await generate.click();
  await expect(page.locator('#toastMsg')).toContainText('不明');
  expect((await app.calls(cmd))[1].options.model).toBe('opus');
});

for (const scenario of ['入力', '切替', '失敗']) {
  test('生成中の下書きを保護 ' + scenario, async ({ page, app }) => {
    await page.locator('#commitMessage').fill('下書き');
    await open(page);
    await app.hold(cmd);
    await page.locator('#modalButtons .primary').click();
    await app.wait(cmd);
    await expect(page.locator('#btnGenerate .spinner')).toBeVisible();
    await expect(page.locator('#btnGenerate')).toBeDisabled();
    if (scenario === '切替') await app.select('beta');
    if (scenario !== '失敗') await page.locator('#commitMessage').fill('新しい入力');
    await app.finish(cmd, scenario === '失敗' ? 'ログインが必要です' : null);
    await expect(page.locator('#btnGenerate svg')).toBeVisible();
    await expect(page.locator('#commitMessage')).toHaveValue(scenario === '失敗' ? '下書き' : '新しい入力');
  });
}
