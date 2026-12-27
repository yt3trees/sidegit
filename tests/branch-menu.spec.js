const { test, expect } = require('./fixture');

async function open(page, name = 'dev') {
  await page.locator('#btnBranchPicker').click();
  await page.locator('.branch-option[title="' + name + '"]').click({ button: 'right' });
  await expect(page.locator('.ctx-menu')).toBeVisible();
}
const item = (page, name) => page.locator('.ctx-menu').getByRole('menuitem', { name, exact: true });

test('現在のブランチでは自身へのマージ・削除・チェックアウトを無効にする', async ({ page, app }) => {
  await open(page, 'main');
  for (const name of ['チェックアウト', '現在のブランチにマージ', '削除']) {
    await expect(item(page, name)).toBeDisabled();
  }
  await expect(item(page, '名前を変更')).toBeEnabled();
});

test('Esc は右クリックメニュー、ブランチ一覧の順で閉じる', async ({ page, app }) => {
  await open(page);
  await page.keyboard.press('Escape');
  await expect(page.locator('.ctx-menu')).toHaveCount(0);
  await expect(page.locator('#branchPopover')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('#btnBranchPicker')).toBeFocused();
  expect(await app.calls('set_window_docked')).toEqual([]);
});

test('比較画面には右クリックしたブランチを渡し、チェックアウトしない', async ({ page, app }) => {
  await open(page);
  await item(page, 'ログ画面で比較してマージ…').click();
  expect(await app.calls('show_log_window')).toEqual([
    { cmd: 'show_log_window', repoPath: '/alpha', compare: 'dev' },
  ]);
  expect(await app.calls('checkout_branch')).toEqual([]);
});

for (const name of ['dev', 'release/next']) {
  test('ブランチ名の確定・' + (name === 'dev' ? '同名なら処理しない' : '新しい名前を渡す'), async ({ page, app }) => {
    await open(page);
    await item(page, '名前を変更').click();
    const input = page.locator('.prompt-input');
    await expect(input).toHaveValue('dev');
    await input.fill(' ' + name + ' ');
    await input.press('Enter');
    expect(await app.calls('ext_rename_branch')).toEqual(name === 'dev' ? [] : [{
      cmd: 'ext_rename_branch', repoPath: '/alpha', oldName: 'dev', newName: name,
    }]);
  });
}

test('別ブランチから作成するときは現在の HEAD を起点にしない', async ({ page, app }) => {
  await open(page);
  await item(page, 'このブランチから新規ブランチ作成').click();
  await page.locator('.prompt-input').fill('feature/new');
  await page.keyboard.press('Enter');
  expect(await app.calls('ext_create_branch_from')).toEqual([{
    cmd: 'ext_create_branch_from', repoPath: '/alpha', newName: 'feature/new', startPoint: 'dev',
  }]);
});

for (const force of [false, true]) {
  test('未マージの削除で再確認し' + (force ? '明示的に強制削除する' : '既定選択で中止する'), async ({ page, app }) => {
    await open(page);
    await item(page, '削除').click();
    await app.hold('ext_delete_branch');
    await page.locator('#modalButtons .danger').click();
    await app.wait('ext_delete_branch');
    await app.finish('ext_delete_branch', 'UNMERGED:dev');
    await expect(page.locator('#modalTitle')).toContainText('未マージ');
    await expect(page.locator('#modalButtons button').first()).toBeFocused();
    if (force) await page.locator('#modalButtons .danger').click();
    else await page.keyboard.press('Enter');
    const first = { cmd: 'ext_delete_branch', repoPath: '/alpha', name: 'dev', force: false };
    expect(await app.calls('ext_delete_branch')).toEqual(force ? [first, { ...first, force: true }] : [first]);
  });
}

test('リモートは名前変更を出さず、削除には専用の確認とコマンドを使う', async ({ page, app }) => {
  await page.evaluate(() => { git.remotes = ['origin/dev']; });
  await open(page, 'origin/dev');
  await expect(item(page, '名前を変更')).toHaveCount(0);
  await item(page, 'リモートから削除').click();
  await expect(page.locator('#modalMessage')).toContainText('他のメンバー');
  await page.locator('#modalButtons .danger').click();
  expect(await app.calls('ext_delete_remote_branch')).toEqual([
    { cmd: 'ext_delete_remote_branch', repoPath: '/alpha', name: 'origin/dev' },
  ]);
  expect(await app.calls('ext_delete_branch')).toEqual([]);
});

for (const abort of [true, false]) {
  test('マージ競合で対象ファイルを表示し' + (abort ? '中止する' : '手動解決を選ぶ'), async ({ page, app }) => {
    await open(page);
    await item(page, '現在のブランチにマージ').click();
    await app.hold('ext_merge_branch');
    await page.locator('#modalButtons .primary').click();
    await app.wait('ext_merge_branch');
    await app.finish('ext_merge_branch', 'CONFLICT:a.txt\nb.txt');
    await expect(page.locator('#modalMessage')).toContainText(/a\.txt\s+b\.txt/);
    if (abort) await page.locator('#modalButtons .danger').click();
    else await page.keyboard.press('Enter');
    expect(await app.calls('ext_merge_branch')).toEqual([
      { cmd: 'ext_merge_branch', repoPath: '/alpha', name: 'dev' },
    ]);
    expect(await app.calls('ext_merge_abort')).toHaveLength(abort ? 1 : 0);
  });
}

// 古い確認画面での承認を別リポジトリへ持ち越してはいけない。
for (const [label, selector, cmd] of [
  ['削除', '#modal', 'ext_delete_branch'],
  ['名前を変更', '.ctxmenu-prompt', 'ext_rename_branch'],
  ['現在のブランチにマージ', '#modal', 'ext_merge_branch'],
]) {
  test(label + ' の確認中にドロップで移動すると確認を取り消す', async ({ page, app }) => {
    await open(page);
    await item(page, label).click();
    await expect(page.locator(selector)).toBeVisible();
    await app.emit('tauri://drag-drop', { paths: ['/beta'] });
    expect(await page.locator(selector).isVisible()).toBe(false);
    await expect(page.locator('#branchName')).toHaveText('dev');
    expect(await app.calls(cmd)).toEqual([]);
  });
}

test('マージ中に移動したら競合の解決を移動先に求めない', async ({ page, app }) => {
  await open(page);
  await item(page, '現在のブランチにマージ').click();
  await app.hold('ext_merge_branch');
  await page.locator('#modalButtons .primary').click();
  await app.wait('ext_merge_branch');
  await app.select('beta');
  await app.finish('ext_merge_branch', 'CONFLICT:alpha.txt');
  await expect(page.locator('#modal')).toBeHidden();
  expect(await app.calls('ext_merge_abort')).toEqual([]);
});

test('削除処理中に移動したら強制削除の再確認を移動先に表示しない', async ({ page, app }) => {
  await open(page);
  await item(page, '削除').click();
  await app.hold('ext_delete_branch');
  await page.locator('#modalButtons .danger').click();
  await app.wait('ext_delete_branch');
  await app.select('beta');
  await app.finish('ext_delete_branch', 'UNMERGED:dev');
  expect(await page.locator('#modal').isVisible()).toBe(false);
  expect(await app.calls('ext_delete_branch')).toHaveLength(1);
});

test('ブランチ名変更中に別リポジトリへ移動しても移動先へトーストを出さない', async ({ page, app }) => {
  await open(page);
  await item(page, '名前を変更').click();
  const input = page.locator('.ctxmenu-prompt .prompt-input');
  await input.fill('dev-renamed');
  await app.hold('ext_rename_branch');
  await page.locator('.ctxmenu-prompt .primary').click();
  await app.wait('ext_rename_branch');
  await app.select('beta');
  await app.finish('ext_rename_branch');
  await expect(page.locator('#toast.success')).toHaveCount(0);
});
