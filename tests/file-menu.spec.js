const { test, expect } = require('./fixture');

const item = (page, name) => page.locator('.ctx-menu').getByRole('menuitem', { name, exact: true });
async function menu(page) {
  await page.locator('.file-row').click({ button: 'right' });
  await expect(page.locator('.ctx-menu')).toBeVisible();
}

for (const [label, cmd] of [
  ['エクスプローラーで表示', 'ctx_reveal_in_explorer'],
  ['既定のアプリで開く', 'ctx_open_default'],
]) {
  test(label + ' では選択行のパスだけを渡し、差分を開かない', async ({ page, app }) => {
    await menu(page);
    await item(page, label).click();
    await expect(page.locator('.ctx-menu')).toHaveCount(0);
    expect(await app.calls(cmd)).toEqual([{ cmd, repoPath: '/alpha', filePath: 'alpha.txt' }]);
    expect(await app.calls('get_working_diff')).toEqual([]);
  });
}

test('ステージ後のメニューには破棄を出さず、ステージ解除を表示する', async ({ page, app }) => {
  await menu(page);
  await expect(item(page, '変更を破棄')).toBeEnabled();
  await expect(item(page, '.gitignore に追加')).toHaveCount(0);
  await item(page, 'ステージ').click();
  await expect(page.locator('.file-row.staged')).toBeVisible();
  await menu(page);
  await expect(item(page, '変更を破棄')).toHaveCount(0);
  await item(page, 'ステージ解除').click();
  await expect(page.locator('.file-row[data-group=u]')).toBeVisible();
  expect(await app.calls('get_working_diff')).toEqual([]);
});

for (const [suffix, pattern] of [
  ['', '/out/a\\[1\\].tmp'], [' (フォルダ: /out/)', '/out/'], [' (拡張子: *.tmp)', '*.tmp'],
]) {
  test('未追跡ファイルの除外パターン・' + pattern, async ({ page, app }) => {
    // ファイル名の角括弧はワイルドカードにせず、拡張子を選んだ場合だけ * を有効にする。
    await page.evaluate(() => Object.assign(git.statuses['/alpha'].changes[0], {
      name: 'a[1].tmp', path: 'out/a[1].tmp', dir: 'out', workStatus: 'U',
    }));
    await page.locator('#btnRefresh').click();
    await expect(page.locator('.file-name')).toHaveText('a[1].tmp');
    await menu(page);
    await item(page, '.gitignore に追加' + suffix).click();
    expect(await app.calls('ctx_add_to_gitignore')).toEqual([
      { cmd: 'ctx_add_to_gitignore', repoPath: '/alpha', pattern },
    ]);
  });
}

test('リポジトリ移動で元ファイルの右クリックメニューを閉じる', async ({ page, app }) => {
  await menu(page);
  await app.emit('tauri://drag-drop', { paths: ['/beta'] });
  await expect(page.locator('.ctx-menu')).toHaveCount(0);
  await expect(page.locator('.file-name')).toHaveText('beta.txt');
});

test('複数選択中の行を右クリックすると選択件数の一括ステージが表示され実行できる', async ({ page, app }) => {
  await page.evaluate(() => {
    git.statuses['/alpha'].changes = ['a.txt', 'b.txt', 'c.txt', 'd.txt'].map(name => ({
      path: name, name, dir: '', indexStatus: '.', workStatus: 'M',
    }));
  });
  await page.locator('#btnRefresh').click();
  const rows = page.locator('.file-row[data-group="u"]');
  await rows.nth(0).click({ modifiers: ['Shift'] });
  await rows.nth(2).click({ modifiers: ['Shift'] });

  await rows.nth(3).click({ button: 'right' });
  await expect(item(page, 'ステージ')).toBeVisible();
  await page.keyboard.press('Escape');

  await rows.nth(1).click({ button: 'right' });
  await expect(item(page, '選択した 3 件をステージ')).toBeVisible();
  await item(page, '選択した 3 件をステージ').click();
  await expect(page.locator('.file-row[data-group="s"]')).toHaveCount(3);
  expect(await app.calls('stage_files')).toEqual([
    { cmd: 'stage_files', repoPath: '/alpha', filePaths: ['a.txt', 'b.txt', 'c.txt'] },
  ]);
});
