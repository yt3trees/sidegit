const { test, expect, branch, menu } = require('./log-fixture');

const feature = 'feature/log-view';
const row = (page, text) => page.locator('.lv-row').filter({ hasText: text });
const initial = page => row(page, 'initial commit');

test('リモートの履歴だけを開き、チェックアウトせず元の表示に戻す', async ({ page, log }) => {
  await page.locator('[data-preset=head]').click();
  await page.locator('#lvModeCompare').click();
  await page.getByRole('button', { name: 'origin/feature/log-view の履歴のみ表示', exact: true }).dblclick();
  await expect(page.locator('.lv-row.sel')).toContainText('origin/feature/log-view');
  await expect(page.locator('.lv-row.wt')).toHaveCount(0);
  await expect(row(page, 'コミット履歴の取得失敗')).toHaveCount(0);
  await expect(initial(page)).toBeVisible();
  await expect(page.locator('#lvHeadName')).toContainText('main');
  const viewing = page.locator('#lvViewing');
  await expect(viewing).toBeVisible();
  await expect(viewing).toHaveText('閲覧中: origin/feature/log-view');
  await page.locator('#lvModeCompare').click();
  await expect(viewing).toBeHidden();
  await page.locator('#lvModeHistory').click();
  await expect(viewing).toBeVisible();
  expect(await log.calls('checkout_branch')).toEqual([]);
  await page.getByText('元の表示に戻す').click();
  await expect(page.locator('.lv-row.wt')).toBeVisible();
  await expect(viewing).toBeHidden();
  await expect(page.locator('.lv-br input:checked')).toHaveCount(0);
});

test('読み込み範囲外のブランチ名をクリックすると先端から履歴を取得する', async ({ page, log }) => {
  await log.hold('lv_get_log');
  await page.locator('#lvReload').click();
  await log.wait('lv_get_log');
  await log.finish('lv_get_log', []);
  await expect(initial(page)).toHaveCount(0);
  await branch(page, feature).click();
  await expect(page.locator('.lv-row.sel')).toContainText(feature);
  await expect(page.locator('#lvViewing')).toHaveText('閲覧中: ' + feature);
  expect((await log.calls('lv_get_log')).at(-1)).toMatchObject({ refs: ['refs/heads/' + feature], includeHead: false });
  expect(await log.calls('checkout_branch')).toEqual([]);
});

test('ブランチの表示プリセットを変更しても現在の履歴は残る', async ({ page, log }) => {
  await page.locator('[data-preset=head]').click();
  await expect(page.locator('.lv-br input:checked')).toHaveCount(0);
  await expect(initial(page)).toBeVisible();
  expect((await log.calls('lv_get_log')).at(-1).refs).toEqual(['HEAD']);
  await page.locator('[data-preset=local]').click();
  const local = (await log.calls('lv_get_log')).at(-1).refs;
  expect(local.length).toBeGreaterThan(1);
  expect(local.every(ref => ref.startsWith('refs/heads/'))).toBe(true);
  await page.locator('[data-preset=all]').click();
  await expect(page.locator('.lv-br input:not(:checked)')).toHaveCount(0);
  expect((await log.calls('lv_get_log')).at(-1).refs).toEqual([]);
});

test('非表示にしたブランチ名のクリックで再表示し、先頭コミットに移動する', async ({ page, log }) => {
  await page.locator('[data-preset=head]').click();
  const toggle = page.locator('[data-ref="' + feature + '"] input');
  await expect(toggle).not.toBeChecked();
  await branch(page, feature).click();
  await expect(toggle).toBeChecked();
  await expect(page.locator('.lv-row.sel')).toContainText(feature);
  expect(await log.calls('checkout_branch')).toEqual([]);
});

test('ブランチの表示設定はリポジトリ単位で保存する', async ({ page, log }) => {
  await page.locator('[data-preset=head]').click();
  await log.open('/beta');
  await expect(page.locator('.lv-br input:not(:checked)')).toHaveCount(0);
  await log.open('/alpha');
  await expect(page.locator('.lv-br input:checked')).toHaveCount(0);
});

for (const source of [feature, 'origin/' + feature]) {
  test(source + ' のダブルクリックは既存のローカルブランチへ切り替える', async ({ page, log }) => {
    await page.getByRole('button', { name: source + ' の履歴のみ表示', exact: true }).click();
    await expect(page.locator('#lvViewing')).toBeVisible();
    await branch(page, source).dblclick();
    await expect(page.locator('#lvHeadName')).toContainText(feature);
    await expect(page.locator('#lvViewing')).toBeHidden();
    expect(await log.calls('checkout_branch')).toEqual([
      { cmd: 'checkout_branch', repoPath: '/alpha', branchName: feature, isRemote: false },
    ]);
  });
}

test('タグのダブルクリックでは分離 HEAD の確認をキャンセルできる', async ({ page, log }) => {
  await branch(page, 'v0.3.0').dblclick();
  await expect(page.locator('.lv-dialog')).toContainText('HEAD');
  await page.keyboard.press('Escape');
  expect(await log.calls('ctx_checkout_detached')).toEqual([]);
  await expect(page.locator('#lvHeadName')).toContainText('main');
});

test('作業ツリーのステージ済み・未ステージを区別して差分を要求する', async ({ page, log }) => {
  for (const path of ['ui/log.html', 'ui/js/log-view.js']) {
    await page.locator('#lvDetail [data-path="' + path + '"]').click();
    await expect(page.locator('#lvDiffTitle')).toHaveText(path);
    await page.locator('#lvDiffClose').click();
  }
  expect((await log.calls('get_working_diff')).map(c => [c.filePath, c.staged])).toEqual([
    ['ui/log.html', true], ['ui/js/log-view.js', false],
  ]);
});

test('比較中の Ctrl+F で履歴の検索欄へ戻り、既存の検索語を選択する', async ({ page, log }) => {
  await page.locator('#lvSearch').fill('old');
  await page.locator('#lvModeCompare').click();
  await page.keyboard.press('Control+f');
  await expect(page.locator('#lvSearch')).toBeFocused();
  await page.keyboard.type('initial');
  await expect(page.locator('#lvSearch')).toHaveValue('initial');
  await expect(page.locator('.lv-row:not(.dim)')).toHaveCount(1);
});

test('履歴の検索中は上下キーで一致した行だけ移動する', async ({ page, log }) => {
  await page.locator('#lvSearch').fill('fix:');
  const hits = page.locator('.lv-row:not(.dim)');
  const hash = await hits.nth(1).getAttribute('data-hash');
  await page.locator('#lvBody').focus();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await expect(page.locator('.lv-row.sel')).toHaveAttribute('data-hash', hash);
});

test('詳細の読み込み失敗が遅れても、作業ツリーのファイルを消さない', async ({ page, log }) => {
  await log.hold('get_commit_files');
  await initial(page).click();
  await log.wait('get_commit_files');
  await page.locator('.lv-row.wt').click();
  await log.finish('get_commit_files', null, '古い履歴のエラー');
  expect(await page.locator('#lvDetail').innerText()).toContain('ui/log.html');
  await expect(page.locator('#lvDetail .error')).toHaveCount(0);
});

test('履歴を隠している間の更新通知は再表示時にまとめて読み込む', async ({ log }) => {
  await log.emit('log-hidden');
  await log.emit('repo-changed');
  await log.emit('repo-changed');
  expect(await log.calls('lv_get_log')).toHaveLength(1);
  await log.open('/alpha');
  expect(await log.calls('lv_get_log')).toHaveLength(2);
});

test('リポジトリ切替で検索・選択・差分・右クリックメニューをリセットする', async ({ page, log }) => {
  await page.locator('#lvSearch').fill('initial');
  await branch(page, feature).click({ modifiers: ['Control'] });
  await initial(page).click();
  await page.locator('#lvDetail .lv-file').first().click();
  await branch(page, feature).click({ button: 'right' });
  await expect(page.locator('.lv-menu')).toBeVisible();
  await log.open('/beta');
  await expect(page.locator('#lvSearch')).toHaveValue('');
  await expect(page.locator('.lv-br.picked')).toHaveCount(0);
  await expect(page.locator('#lvDiff')).toBeHidden();
  expect(await page.locator('.lv-menu').count()).toBe(0);
});

test('削除確認を開いたままログの対象を変更したとき、古い承認を持ち越さない', async ({ page, log }) => {
  await branch(page, feature).click({ button: 'right' });
  await menu(page, '削除…').click();
  await expect(page.locator('.lv-dialog')).toBeVisible();
  await log.open('/beta');
  expect(await page.locator('.lv-dialog').count()).toBe(0);
  expect(await log.calls('ext_delete_branch')).toEqual([]);
});

test('削除のキャンセルにフォーカスを移したら Enter で削除されない', async ({ page, log }) => {
  await branch(page, feature).click({ button: 'right' });
  await menu(page, '削除…').click();
  const cancel = page.locator('.lv-dialog .lv-secondary');
  await cancel.focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('.lv-dialog')).toHaveCount(0);
  expect(await log.calls('ext_delete_branch')).toEqual([]);
});

test('リセットの選択肢で soft にフォーカスして Enter を押すと soft を実行する', async ({ page, log }) => {
  await initial(page).click({ button: 'right' });
  await menu(page, 'ここへリセット').click();
  await page.getByRole('button', { name: 'soft', exact: true }).press('Enter');
  expect((await log.calls('ctx_reset_to')).map(c => c.mode)).toEqual(['soft']);
});
