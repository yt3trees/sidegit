const { test, expect } = require('./fixture');

test('リポジトリを往復すると下書きと変更一覧がそれぞれ復元される', async ({ page, app }) => {
  const input = page.locator('#commitMessage');
  await input.fill('作業 A');
  await app.select('beta');
  await expect(input).toHaveValue('');
  await expect(page.locator('.file-name')).toHaveText('beta.txt');
  await input.fill('作業 B');
  await app.select('alpha');
  await expect(input).toHaveValue('作業 A');
  await expect(page.locator('.file-name')).toHaveText('alpha.txt');
  await app.select('beta');
  await expect(input).toHaveValue('作業 B');
});

test('古い更新が後から完了しても切り替え先の表示を上書きしない', async ({ page, app }) => {
  await app.hold('get_repo_status');
  await page.locator('#btnRefresh').click();
  await app.wait('get_repo_status');
  await app.select('beta');
  await expect(page.locator('#branchName')).toHaveText('dev');
  await app.finish('get_repo_status');
  await expect(page.locator('.file-name')).toHaveText('beta.txt');
  await expect(page.locator('#branchName')).toHaveText('dev');
});

test('Fetch 中に移動しても進捗と二重実行防止は元のリポジトリだけに効く', async ({ page, app }) => {
  const button = page.locator('#btnFetch');
  await app.hold('fetch_repo');
  await button.click();
  await app.wait('fetch_repo');
  await expect(button).toBeDisabled();
  await app.select('beta');
  await expect(button).toBeEnabled();
  await expect(page.locator('.transfer')).toHaveCount(0);
  // 他のリポジトリを表示している間にも元の Git プロセスは進む。
  await page.evaluate(() => git.pending.fetch_repo.progress.onmessage('Receiving objects: 47%'));
  await app.select('alpha');
  await expect(page.locator('#transfers progress')).toHaveAttribute('value', '47');
  await expect(button).toBeDisabled();
  await app.finish('fetch_repo');
  await expect(button).toBeEnabled();
  await expect(page.locator('.transfer')).toHaveCount(0);
  expect(await app.calls('fetch_repo')).toEqual([{ cmd: 'fetch_repo', repoPath: '/alpha' }]);
});
