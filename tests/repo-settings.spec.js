const { test, expect } = require('./fixture');

async function openSettings(page) {
  await page.locator('#btnMenu').click();
  await page.locator('#menuRepoSettings').click();
  await expect(page.locator('#repoSettingsModal')).toHaveClass(/\bopen\b/);
}

test('別リポジトリの設定を開く直前に前回フォームを初期化し読み込み中は保存を無効化する', async ({ page, app }) => {
  await openSettings(page);
  await expect(page.locator('#rsUserName')).toHaveValue('alpha-user');
  await expect(page.locator('#rsBtnSave')).toBeEnabled();
  await page.locator('#rsBtnClose').click();

  await app.select('beta');
  await app.hold('repo_get_settings');
  await openSettings(page);

  await expect(page.locator('#rsUserName')).toHaveValue('');
  await expect(page.locator('#rsUserEmail')).toHaveValue('');
  await expect(page.locator('#rsBtnSave')).toBeDisabled();
  await expect(page.locator('#rsRemotesList')).toContainText('読み込み中');

  await app.finish('repo_get_settings');
  await expect(page.locator('#rsUserName')).toHaveValue('beta-user');
  await expect(page.locator('#rsBtnSave')).toBeEnabled();
});

test('前リポジトリの遅れた設定応答が別リポジトリのフォームを上書きしない', async ({ page, app }) => {
  await app.hold('repo_get_settings');
  await openSettings(page);
  await app.wait('repo_get_settings');
  await page.locator('#rsBtnClose').click();

  await app.select('beta');
  await openSettings(page);
  await expect(page.locator('#rsUserName')).toHaveValue('beta-user');

  // リポジトリ alpha 側の遅延応答を到着させる
  await app.finish('repo_get_settings');
  await expect(page.locator('#rsUserName')).toHaveValue('beta-user');
  await expect(page.locator('#rsUserEmail')).toHaveValue('beta@example.com');
  await expect(page.locator('#rsRemotesList .rs-url-input')).toHaveValue('https://github.com/org/beta.git');

  await page.locator('#rsBtnSave').click();
  const saved = (await app.calls('repo_save_settings')).at(-1);
  expect(saved.repoPath).toBe('/beta');
  expect(saved.userName).toBe('beta-user');
  expect(saved.remoteUpdates[0].url).toBe('https://github.com/org/beta.git');
});

test('リポジトリ切替でリポジトリ設定モーダルが閉じる', async ({ page, app }) => {
  await openSettings(page);
  await expect(page.locator('#rsUserName')).toHaveValue('alpha-user');
  await app.emit('tauri://drag-drop', { paths: ['/beta'] });
  await expect(page.locator('#repoSettingsModal')).not.toHaveClass(/\bopen\b/);
  await expect(page.locator('#repoName')).toContainText('beta');
});
