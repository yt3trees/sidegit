const { test, expect, branch, menu } = require('./log-fixture');

const feature = 'feature/log-view';
async function requestDelete(page) {
  await branch(page, feature).click({ button: 'right' });
  await menu(page, '削除…').click();
  await expect(page.locator('.lv-dialog')).toBeVisible();
}

test('ブランチ削除で最初に Enter を押しても実行しない', async ({ page, log }) => {
  await requestDelete(page);
  await expect(page.locator('.lv-dialog .lv-secondary')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.locator('.lv-dialog')).toHaveCount(0);
  expect(await log.calls('ext_delete_branch')).toEqual([]);
});

test('未マージの警告を閉じたとき強制削除を送らない', async ({ page, log }) => {
  await requestDelete(page);
  await log.hold('ext_delete_branch');
  await page.locator('.lv-dialog .lv-primary').click();
  await log.wait('ext_delete_branch');
  await log.finish('ext_delete_branch', null, 'UNMERGED:dev');
  await expect(page.locator('.lv-dialog')).toContainText('未マージ');
  await page.keyboard.press('Escape');
  expect(await log.calls('ext_delete_branch')).toEqual([
    { cmd: 'ext_delete_branch', repoPath: '/alpha', name: feature, force: false },
  ]);
});

test('削除に失敗してから再取得中に移動した場合も強制削除を促さない', async ({ page, log }) => {
  await requestDelete(page);
  await log.hold('ext_delete_branch');
  await page.locator('.lv-dialog .lv-primary').click();
  await log.wait('ext_delete_branch');
  // 操作失敗と再確認の間で、ブランチ一覧の再取得が完了するまで待たされる。
  await log.hold('lv_list_refs');
  await log.finish('ext_delete_branch', null, 'UNMERGED:dev');
  await log.wait('lv_list_refs');
  await log.open('/beta');
  await log.finish('lv_list_refs', { refs: [] });
  expect(await page.locator('.lv-dialog').count()).toBe(0);
});

test('古いリポジトリの比較起動要求が遅れても現在の履歴を切り替えない', async ({ page, log }) => {
  await log.hold('lv_get_log');
  const slow = log.open('/beta', feature);
  await log.wait('lv_get_log');
  await log.open('/gamma');
  await log.finish('lv_get_log', []);
  await slow;
  await expect(page.locator('#lvRepoName')).toHaveText('gamma');
  expect(await log.calls('lv_compare')).toEqual([]);
  await expect(page.locator('#lvHistory')).toBeVisible();
});

test('作業差分の途中で閉じた後、別ファイルの読み込み中に表示方式を変えても旧内容を出さない', async ({ page, log }) => {
  const files = page.locator('#lvDetail .lv-file');
  await log.hold('get_working_diff');
  await files.first().click();
  await log.wait('get_working_diff');
  await page.locator('#lvDiffClose').click();
  await log.finish('get_working_diff', { title: '古い結果', hunks: [] });
  await log.hold('get_working_diff');
  await files.last().click();
  await log.wait('get_working_diff');
  await page.locator('#lvSplit').click();
  await expect(page.locator('#lvDiffTitle')).toHaveText('読み込み中…');
  await log.finish('get_working_diff', { title: '新しい結果', hunks: [] });
  await expect(page.locator('#lvDiffTitle')).toHaveText('新しい結果');
});

test('差分取得の失敗を閉じてから同じファイルを選択し直せる', async ({ page, log }) => {
  const file = page.locator('#lvDetail [data-path="ui/log.html"]');
  await log.hold('get_working_diff');
  await file.click();
  await log.wait('get_working_diff');
  await log.finish('get_working_diff', null, '読み込み失敗');
  await expect(page.locator('#lvDiffBody .error')).toHaveText('読み込み失敗');
  await page.keyboard.press('Escape');
  await file.click();
  await expect(page.locator('#lvDiffTitle')).toHaveText('ui/log.html');
  await expect(page.locator('#lvDiffBody .error')).toHaveCount(0);
});

test('履歴読み込み失敗から F5 で復旧し、古い詳細をエラー画面に残さない', async ({ page, log }) => {
  await log.hold('lv_get_log');
  await page.locator('#lvReload').click();
  await log.wait('lv_get_log');
  await log.finish('lv_get_log', null, '履歴エラー');
  await expect(page.locator('#lvRows .error')).toContainText('履歴エラー');
  expect(await page.locator('#lvDetail .lv-file').count()).toBe(0);
  await page.keyboard.press('F5');
  await expect(page.locator('.lv-row.sel')).toBeVisible();
  await expect(page.locator('#lvDetail .lv-file').first()).toBeVisible();
});

test('同じコミットを開き直すと詳細を再利用し、F5 後は再取得する', async ({ page, log }) => {
  const initial = page.locator('.lv-row').filter({ hasText: 'initial commit' });
  await initial.click();
  await expect(page.locator('#lvDetail .lv-files')).toContainText('README.md');
  await page.locator('.lv-row.wt').click();
  await initial.click();
  await expect(page.locator('#lvDetail .lv-files')).toContainText('README.md');
  expect(await log.calls('get_commit_detail')).toHaveLength(1);
  await page.keyboard.press('F5');
  await expect.poll(() => log.calls('get_commit_detail')).toHaveLength(2);
});

for (const abort of [true, false]) {
  test('マージ競合を' + (abort ? '中止する' : '手動解決する') + 'ときの処理を区別する', async ({ page, log }) => {
    await log.open('/alpha', feature);
    await page.locator('#lvMerge').click();
    await log.hold('lv_merge');
    await page.locator('.lv-dialog .lv-primary').click();
    await log.wait('lv_merge');
    await log.finish('lv_merge', null, 'CONFLICT:a.txt\nb.txt');
    await expect(page.locator('.lv-dialog code')).toHaveText('a.txt\nb.txt');
    if (abort) await page.locator('.lv-dialog .danger').click();
    else await page.keyboard.press('Escape');
    expect(await log.calls('lv_merge')).toEqual([
      { cmd: 'lv_merge', repoPath: '/alpha', base: 'main', target: feature, method: 'no-ff' },
    ]);
    expect(await log.calls('lv_merge_abort')).toHaveLength(abort ? 1 : 0);
  });
}

test('マージ結果が遅れて別リポジトリへ届いた場合は競合ダイアログを出さない', async ({ page, log }) => {
  await log.open('/alpha', feature);
  await page.locator('#lvMerge').click();
  await log.hold('lv_merge');
  await page.locator('.lv-dialog .lv-primary').click();
  await log.wait('lv_merge');
  await log.open('/beta');
  await log.finish('lv_merge', null, 'CONFLICT:old.txt');
  await expect(page.locator('#lvRepoName')).toHaveText('beta');
  expect(await page.locator('.lv-dialog').count()).toBe(0);
  expect(await log.calls('lv_merge_abort')).toEqual([]);
});

test('Fetch 中に移動しても新リポジトリに処理中の表示を残さない', async ({ page, log }) => {
  const fetch = page.locator('#lvFetch');
  await log.hold('fetch_repo');
  await fetch.click();
  await log.wait('fetch_repo');
  await expect(fetch).toHaveClass(/busy/);
  await log.open('/beta');
  expect(await fetch.evaluate(el => el.classList.contains('busy'))).toBe(false);
  await log.finish('fetch_repo', '');
  await expect(page.locator('.lv-toast')).toHaveCount(0);
});

test('Fetch 中に往復すると元の進捗と二重実行防止が復元される', async ({ page, log }) => {
  const fetch = page.locator('#lvFetch');
  await log.hold('fetch_repo');
  await fetch.click();
  await log.wait('fetch_repo');
  await log.open('/beta');
  await expect(fetch).toBeEnabled();
  await expect(page.locator('.transfer')).toHaveCount(0);
  await log.open('/alpha');
  await expect(fetch).toBeDisabled();
  await expect(page.locator('.transfer')).toHaveCount(1);
  await log.finish('fetch_repo', '');
  await expect(fetch).toBeEnabled();
  await expect(page.locator('.transfer')).toHaveCount(0);
  expect(await log.calls('fetch_repo')).toHaveLength(1);
});

test('マージ成功後は履歴の新しい HEAD に移動して一度だけ再取得する', async ({ page, log }) => {
  // この2本はログ画面の初期実装から分岐し、それぞれ別のファイルを変更している。
  await log.open('/alpha', 'feature/merge-preview');
  await page.locator('#lvBase').selectOption(feature);
  await expect(page.locator('.lv-banner.ok')).toContainText('コンフリクトなし');
  await page.locator('#lvMerge').click();
  await page.locator('.lv-dialog .lv-primary').click();
  await expect(page.locator('#lvHistory')).toBeVisible();
  await expect(page.locator('#lvHeadName')).toContainText(feature);
  await expect(page.locator('.lv-row.sel')).toContainText("Merge branch 'feature/merge-preview'");
  expect(await log.calls('lv_get_log')).toHaveLength(2);
  expect(await log.calls('lv_merge')).toHaveLength(1);
});

test('リモート削除ではリモート名とスラッシュを含むブランチ名を区別する', async ({ page, log }) => {
  await branch(page, 'origin/' + feature).click({ button: 'right' });
  await menu(page, 'リモートブランチを削除').click();
  await expect(page.locator('.lv-dialog code')).toHaveText('git push origin --delete feature/log-view');
  await expect(page.locator('.lv-secondary').filter({ hasText: 'キャンセル' })).toBeFocused();
  await page.keyboard.press('Escape');
  expect(await log.calls('ext_delete_remote_branch')).toEqual([]);
});

test('名前変更ダイアログでは入力欄の Enter が引き続き確定になる', async ({ page, log }) => {
  await branch(page, feature).click({ button: 'right' });
  await menu(page, '名前を変更').click();
  const input = page.locator('.lv-dialog input');
  await input.fill(' release/next ');
  await input.press('Enter');
  expect(await log.calls('ext_rename_branch')).toEqual([{
    cmd: 'ext_rename_branch', repoPath: '/alpha', oldName: feature, newName: 'release/next',
  }]);
});
