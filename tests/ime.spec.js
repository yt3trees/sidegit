const { test, expect } = require('./fixture');

// Playwright の press は OS の日本語 IME を起動しない。
// 変換中の keydown を再現し、アプリが候補選択用のキーを横取りしていないか調べる。
async function compose(input, key = 'Enter', modifiers = {}) {
  await input.focus();
  return input.evaluate((el, init) => el.dispatchEvent(new KeyboardEvent('keydown', {
    ...init, isComposing: true, bubbles: true, cancelable: true,
  })), { key, ...modifiers });
}

for (const [trigger, field, value, cmd] of [
  ['btnRepoPicker', 'repoFilter', 'beta', 'watch_repo'],
  ['btnBranchPicker', 'branchFilter', '作業中', 'create_branch'],
  ['btnLogSearch', 'logSearch', '前の件名', 'get_commit_files'],
]) {
  test(field + ' で変換を確定しても選択や作成を実行しない', async ({ page, app }) => {
    await page.locator('#' + trigger).click();
    const input = page.locator('#' + field);
    await input.fill(value);
    const before = await app.calls(cmd);
    const untouched = await compose(input);
    expect(await app.calls(cmd)).toEqual(before);
    expect(untouched).toBe(true);
    await expect(input).toBeFocused();
  });
}

test('ブランチ名の候補を下矢印で選んでも一覧にフォーカスを移さない', async ({ page, app }) => {
  await page.locator('#btnBranchPicker').click();
  const field = page.locator('#branchFilter');
  await field.fill('新規');
  expect(await compose(field, 'ArrowDown')).toBe(true);
  await expect(field).toBeFocused();
});

test('パレットの変換確定で Fetch せず、通常の Enter で一度だけ実行する', async ({ page, app }) => {
  await page.keyboard.press('Control+k');
  const input = page.locator('#paletteInput');
  await input.fill('Fetch');
  await compose(input);
  expect(await app.calls('fetch_repo')).toEqual([]);
  await input.press('Enter');
  expect(await app.calls('fetch_repo')).toHaveLength(1);
});

test('コミット欄の変換中は Ctrl+Enter でも送信しない', async ({ page, app }) => {
  await page.locator('.file-row').press('Space');
  await expect(page.locator('.file-row.staged')).toHaveCount(1);
  const input = page.locator('#commitMessage');
  await input.fill('日本語の件名');
  await compose(input, 'Enter', { ctrlKey: true });
  expect(await app.calls('commit_changes')).toEqual([]);
  await input.press('Control+Enter');
  expect(await app.calls('commit_changes')).toHaveLength(1);
});

for (const key of ['Enter', 'Escape']) {
  test('スタッシュ入力中の ' + key + ' は変換だけに使う', async ({ page, app }) => {
    await page.keyboard.press('Control+k');
    await page.locator('#paletteInput').fill('スタッシュに退避');
    await page.locator('#paletteInput').press('Enter');
    const input = page.locator('.stash-msg');
    await input.fill('退避する理由');
    await compose(input, key);
    expect(await app.calls('stash_push_ext')).toEqual([]);
    expect(await input.count()).toBe(1);
    await expect(input).toHaveValue('退避する理由');
  });

  test('タグ名の変換中の ' + key + ' は入力ダイアログを閉じない', async ({ page, app }) => {
    await page.locator('.commit-row').click({ button: 'right' });
    await page.getByText('タグを作成...', { exact: true }).click();
    const input = page.locator('.prompt-input');
    await input.fill('公開版');
    await compose(input, key);
    expect(await input.count()).toBe(1);
    expect(await input.inputValue()).toBe('公開版');
    await expect(input).toHaveAttribute('placeholder', 'タグ名');
  });
}

test('コミット種別のスコープ変換確定で入力欄を閉じない', async ({ page, app }) => {
  await page.locator('.cc-toggle').click();
  await page.locator('[data-type=fix]').click();
  const input = page.locator('.cc-scope');
  await input.fill('設定');
  await compose(input);
  expect(await input.isVisible()).toBe(true);
  await input.press('Enter');
  await expect(page.locator('#commitMessage')).toHaveValue('fix(設定): ');
});

test('履歴検索の変換キャンセルで検索欄を閉じない', async ({ page, app }) => {
  await page.keyboard.press('Control+f');
  const input = page.locator('#logSearch');
  await input.fill('変換中');
  await compose(input, 'Escape');
  expect(await input.inputValue()).toBe('変換中');
  await expect(input).toBeFocused();
});

test('ログ画面の検索中に変換を取り消しても検索条件は維持する', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('log.html');
  const input = page.locator('#lvSearch');
  await input.fill('比較');
  await compose(input, 'Escape');
  expect(await input.inputValue()).toBe('比較');
  await input.press('Escape');
  await expect(input).toHaveValue('');
});
