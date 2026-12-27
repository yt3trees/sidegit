const { test, expect } = require('./fixture');

async function openForm(page) {
  await page.keyboard.press('Control+k');
  await page.locator('#paletteInput').fill('スタッシュに退避');
  await page.locator('#paletteInput').press('Enter');
  await expect(page.locator('.stash-msg')).toBeFocused();
}

async function openList(page) {
  await page.evaluate(() => {
    git.stashes['/alpha'] = [{ index: 0, sha: 'stash-alpha', branch: 'main', message: '作業中' }];
    git.files = [{ path: 'draft.txt', name: 'draft.txt', dir: '', status: 'M' }];
  });
  await page.locator('#btnRefresh').click();
  await page.locator('.stash-header').click();
  await expect(page.locator('.stash-row')).toContainText('作業中');
}

for (const include of [true, false]) {
  test('スタッシュの未追跡設定を渡し、送信中の Enter を無視する・' + include, async ({ page, app }) => {
    await openForm(page);
    await page.locator('.stash-msg').fill('  残り作業  ');
    await page.locator('.stash-untracked').setChecked(include);
    await app.hold('stash_push_ext');
    await page.locator('.stash-do').click();
    await app.wait('stash_push_ext');
    await page.locator('.stash-msg').press('Enter');
    await app.finish('stash_push_ext');
    await expect(page.locator('.stash-row')).toContainText('残り作業');
    await expect(page.locator('.stash-form')).toHaveCount(0);
    expect(await app.calls('stash_push_ext')).toEqual([{
      cmd: 'stash_push_ext', repoPath: '/alpha', message: '残り作業', includeUntracked: include,
    }]);
  });
}

test('フォームでの Esc は退避を中止し、ウィンドウを収納しない', async ({ page, app }) => {
  await openForm(page);
  await page.keyboard.press('Escape');
  await expect(page.locator('#stashPanel')).toBeHidden();
  expect(await app.calls('stash_push_ext')).toEqual([]);
  expect(await app.calls('set_window_docked')).toEqual([]);
});

test('退避失敗時にメッセージとチェック状態を保ったまま再送できる', async ({ page, app }) => {
  await openForm(page);
  await page.locator('.stash-msg').fill('途中');
  await page.locator('.stash-untracked').uncheck();
  await app.hold('stash_push_ext');
  await page.locator('.stash-msg').press('Enter');
  await app.wait('stash_push_ext');
  await app.finish('stash_push_ext', 'busy');
  await expect(page.locator('.stash-do')).toBeEnabled();
  await expect(page.locator('.stash-msg')).toHaveValue('途中');
  await expect(page.locator('.stash-untracked')).not.toBeChecked();
  await page.locator('.stash-do').click();
  await expect(page.locator('.stash-row')).toContainText('途中');
});

for (const action of ['apply', 'pop', 'drop']) {
  test('スタッシュ ' + action + ' は対象の SHA と番号を渡し、親行を展開しない', async ({ page, app }) => {
    await openList(page);
    const row = page.locator('.stash-row');
    await row.hover();
    const button = row.locator('[data-act=' + action + ']');
    await button.click();
    if (action === 'drop') {
      // 削除は既定フォーカスのまま Enter を押しても実行されないこと。
      await expect(page.locator('#modalButtons button').first()).toBeFocused();
      await page.keyboard.press('Enter');
      expect(await app.calls('stash_drop')).toEqual([]);
      await row.hover();
      await button.click();
      await page.locator('#modalButtons .danger').click();
    }
    await expect(page.locator('#toastMsg')).toContainText('stash@{0}');
    expect(await app.calls('stash_' + action)).toEqual([{
      cmd: 'stash_' + action, repoPath: '/alpha', index: 0, sha: 'stash-alpha',
    }]);
    expect(await app.calls('get_commit_files')).toEqual([]);
    await expect(row).toHaveCount(action === 'apply' ? 1 : 0);
  });
}

test('スタッシュ行を再展開するとキャッシュを使い、ファイルから正しい差分を開く', async ({ page, app }) => {
  await openList(page);
  const row = page.locator('.stash-row');
  await row.press('Enter');
  const file = page.locator('.stash-item .commit-file-row');
  await expect(file).toContainText('draft.txt');
  await row.click();
  await expect(file).toHaveCount(0);
  await row.press('Space');
  await file.click();
  expect(await app.calls('get_commit_files')).toHaveLength(1);
  expect(await app.calls('get_commit_file_diff')).toEqual([{
    cmd: 'get_commit_file_diff', repoPath: '/alpha', hash: 'stash-alpha', filePath: 'draft.txt',
  }]);
  expect((await app.calls('show_diff_window'))[0].diff.context.label).toBe('stash@{0}');
});

test('古い退避処理の完了が移動先の入力フォームを閉じない', async ({ page, app }) => {
  await openForm(page);
  await app.hold('stash_push_ext');
  await page.locator('.stash-do').click();
  await app.wait('stash_push_ext');
  await app.select('beta');
  await openForm(page);
  await page.locator('.stash-msg').fill('beta の作業');
  await app.finish('stash_push_ext');
  await expect(page.locator('.stash-msg')).toHaveValue('beta の作業');
  await expect(page.locator('#toast.success')).toHaveCount(0);
});

test('スタッシュ適用中に別リポジトリへ移動しても移動先で完了トーストを出さない', async ({ page, app }) => {
  await openList(page);
  const row = page.locator('.stash-row');
  await row.hover();
  await app.hold('stash_pop');
  await row.locator('[data-act="pop"]').click();
  await app.wait('stash_pop');
  await app.select('beta');
  await app.finish('stash_pop');
  await expect(page.locator('#toast.success')).toHaveCount(0);
});
