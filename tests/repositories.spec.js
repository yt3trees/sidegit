const { test, expect } = require('./fixture');

async function remove(page, name) {
  await page.locator('#btnRepoPicker').click();
  const row = page.locator('.repo-item').filter({ hasText: name });
  await row.hover();
  await row.locator('.remove-repo-btn').click();
}

test('未選択のリポジトリを一覧から外しても作業中の入力と選択は維持される', async ({ page, app }) => {
  await page.locator('#commitMessage').fill('進行中');
  await remove(page, 'beta');
  await expect(page.locator('.repo-item')).toHaveCount(1);
  await expect(page.locator('#repoName')).toHaveText('alpha');
  await expect(page.locator('#commitMessage')).toHaveValue('進行中');
  expect(await app.calls('watch_repo')).toHaveLength(1);
  await page.reload();
  await page.locator('#btnRepoPicker').click();
  await expect(page.locator('.repo-item-name')).toHaveText(['alpha']);
});

test('最後のリポジトリを外してからウェルカム画面で再登録する', async ({ page, app }) => {
  await remove(page, 'alpha');
  await expect(page.locator('#repoName')).toHaveText('beta');
  await remove(page, 'beta');
  await expect(page.locator('#btnWelcomeOpen')).toBeVisible();
  await expect(page.locator('#btnBranchPicker')).toBeDisabled();
  await expect(page.locator('#btnCommit')).toBeDisabled();
  await expect(page.locator('.commit-row')).toHaveCount(0);
  await page.evaluate(() => { git.folder = '/alpha'; });
  await page.locator('#btnWelcomeOpen').click();
  await expect(page.locator('#branchName')).toHaveText('main');
  await expect(page.locator('.file-row')).toContainText('alpha.txt');
});

test('フォルダ選択のキャンセルは現在のリポジトリを再読み込みしない', async ({ page, app }) => {
  await page.locator('#btnRepoPicker').click();
  await page.locator('#btnAddRepoPop').click();
  await expect(page.locator('#repoPopover')).toBeHidden();
  expect(await app.calls('pick_repo_folder')).toHaveLength(1);
  expect(await app.calls('watch_repo')).toHaveLength(1);
});

test('フォルダを開くボタンは行のリポジトリ切り替えと独立している', async ({ page, app }) => {
  await page.locator('#btnRepoPicker').click();
  const beta = page.locator('.repo-item').filter({ hasText: 'beta' });
  await beta.hover();
  await beta.locator('.open-folder-btn').click();
  expect(await app.calls('open_in_explorer')).toEqual([{ cmd: 'open_in_explorer', path: '/beta' }]);
  await expect(page.locator('#repoName')).toHaveText('alpha');
  await expect(page.locator('#repoPopover')).toBeVisible();
});

test('ドラッグ中の表示は退出時に消え、登録済みフォルダのドロップは重複しない', async ({ page, app }) => {
  const overlay = page.locator('#dropOverlay');
  await app.emit('tauri://drag-enter');
  await expect(overlay).toHaveClass(/show/);
  await app.emit('tauri://drag-leave');
  await expect(overlay).not.toHaveClass(/show/);
  await app.emit('tauri://drag-enter');
  await app.emit('tauri://drag-drop', { paths: ['/beta'] });
  await expect(overlay).not.toHaveClass(/show/);
  await expect(page.locator('#repoName')).toHaveText('beta');
  await page.locator('#btnRepoPicker').click();
  await expect(page.locator('.repo-item-name')).toHaveText(['alpha', 'beta']);
});

test('無効な追加先は一覧に保存せず現在の選択を維持する', async ({ page, app }) => {
  await page.evaluate(() => { git.folder = '/invalid'; });
  await app.hold('get_repo_status');
  await page.locator('#btnRepoPicker').click();
  await page.locator('#btnAddRepoPop').click();
  await app.wait('get_repo_status');
  await app.finish('get_repo_status', 'not a git repository');
  await expect(page.locator('#toastMsg')).toContainText('invalid');
  await expect(page.locator('#repoName')).toHaveText('alpha');
  await page.locator('#btnRepoPicker').click();
  await expect(page.locator('.repo-item-name')).toHaveText(['alpha', 'beta']);
});

test('追加したリポジトリはアプリ設定ファイルへ保存され、localStorage が消えても復元される', async ({ page, app }) => {
  // まず alpha を外してから再追加する (/alpha はリロード後も fixture の statuses に存在する)
  await remove(page, 'alpha');
  await expect(page.locator('#repoName')).toHaveText('beta');

  await page.evaluate(() => { git.folder = '/alpha'; });
  await page.locator('#btnRepoPicker').click();
  await page.locator('#btnAddRepoPop').click();
  await expect(page.locator('#repoName')).toHaveText('alpha');

  const saves = await app.calls('save_app_state');
  expect(saves.some(c => Array.isArray(c.repos) && c.repos.includes('/alpha'))).toBe(true);

  // WebView2 の localStorage が失われた状態を模擬してリロード
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await expect(page.locator('#repoName')).toHaveText('alpha');
  await page.locator('#btnRepoPicker').click();
  await expect(page.locator('.repo-item-name')).toHaveText(['alpha', 'beta']);
});
