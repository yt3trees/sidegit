const { test, expect } = require('./fixture');

// 差分側で押したボタンがメイン画面に届いた後の Git 呼び出しと再選択まで確認する。
test.beforeEach(async ({ page, app }) => {
  await page.locator('.file-name').click();
  await expect(page.locator('#btnToggleDiff')).toHaveClass(/active/);
});

test('次のファイルを読み込み中に古い差分の Stage を押しても別ファイルを操作しない', async ({ page, app }) => {
  await page.evaluate(() => {
    const changes = git.statuses['/alpha'].changes;
    changes.push({ ...changes[0], name: 'next.txt', path: 'next.txt' });
  });
  await page.locator('#btnRefresh').click();
  await app.hold('get_working_diff');
  await page.getByText('next.txt', { exact: true }).click();
  await app.wait('get_working_diff');
  await app.emit('diff-request', { action: 'stage' });
  await app.finish('get_working_diff');
  expect(await app.calls('stage_file')).toEqual([]);
  expect((await app.calls('show_diff_window')).at(-1).diff.title).toBe('next.txt');
});

test('同じパスを選び直しても以前の差分から届いた通知は無視する', async ({ page, app }) => {
  const old = (await app.calls('show_diff_window'))[0].diff.diffId;
  await page.locator('.file-name').click();
  await app.emit('diff-request', { action: 'stage', diffId: old });
  expect(await app.calls('stage_file')).toEqual([]);
  await app.emit('diff-request', { action: 'stage' });
  expect(await app.calls('stage_file')).toHaveLength(1);
});

const partial = {
  action: 'hunk-apply', op: 'stage', group: 'u', path: 'alpha.txt',
  hunkIndex: 1, hunkHeader: '@@ -3 +3 @@', lines: [0, 1],
};

test('部分ステージにハンクと行番号を渡し、同じファイルを再表示する', async ({ app }) => {
  await app.emit('diff-request', partial);
  expect(await app.calls('hunk_apply')).toEqual([{
    cmd: 'hunk_apply', repoPath: '/alpha', filePath: 'alpha.txt', op: 'stage',
    hunkIndex: 1, hunkHeader: '@@ -3 +3 @@', lines: [0, 1],
  }]);
  expect(await app.calls('get_working_diff')).toHaveLength(2);
});

test('選択行の破棄をキャンセルすると Git には届かない', async ({ page, app }) => {
  const request = app.emit('diff-request', { ...partial, op: 'discard' });
  await expect(page.locator('#modalTitle')).toContainText('選択した行');
  await page.keyboard.press('Escape');
  await request;
  expect(await app.calls('hunk_apply')).toEqual([]);
});

test('部分ステージ中に差分を閉じた場合は処理完了後も閉じたままにする', async ({ app }) => {
  await app.hold('hunk_apply');
  const request = app.emit('diff-request', partial);
  await app.wait('hunk_apply');
  await app.emit('diff-closed');
  await app.finish('hunk_apply');
  await request;
  expect(await app.calls('show_diff_window')).toHaveLength(1);
});

test('差分から Stage → Unstage すると同じファイルの反対側を再表示する', async ({ page, app }) => {
  await app.emit('diff-request', { action: 'stage' });
  await expect(page.locator('.file-row.active.staged')).toHaveCount(1);
  await app.emit('diff-request', { action: 'unstage' });
  await expect(page.locator('.file-row.active[data-group=u]')).toHaveCount(1);
  expect((await app.calls('get_working_diff')).map(c => c.staged)).toEqual([false, true, false]);
});

test('ステージ失敗時はステージ済みの差分を開かない', async ({ page, app }) => {
  await app.hold('stage_file');
  const request = app.emit('diff-request', { action: 'stage' });
  await app.wait('stage_file');
  await app.finish('stage_file', 'index.lock');
  await request;
  await expect(page.locator('#toastMsg')).toContainText('index.lock');
  expect(await app.calls('get_working_diff')).toHaveLength(1);
  await expect(page.locator('.file-row.active[data-group=u]')).toHaveCount(1);
});

test('ステージ解除失敗時はステージ済みの差分を維持する', async ({ page, app }) => {
  await app.emit('diff-request', { action: 'stage' });
  await app.hold('unstage_file');
  const request = app.emit('diff-request', { action: 'unstage' });
  await app.wait('unstage_file');
  await app.finish('unstage_file', 'index.lock');
  await request;
  await expect(page.locator('#toastMsg')).toContainText('index.lock');
  await expect(page.locator('.file-row.active.staged')).toHaveCount(1);
  expect((await app.calls('get_working_diff')).map(c => c.staged)).toEqual([false, true]);
});

test('破棄確認中に別フォルダをドロップしても移動先では破棄しない', async ({ page, app }) => {
  const request = app.emit('diff-request', { action: 'discard' });
  await expect(page.locator('#modal')).toBeVisible();
  // モーダルの外側をクリックできなくても、OS のイベントで選択先は変わる。
  await app.emit('tauri://drag-drop', { paths: ['/beta'] });
  await expect(page.locator('#repoName')).toHaveText('beta');
  if (await page.locator('#modal').isVisible()) await page.locator('#modalButtons .danger').click();
  await request;
  expect(await app.calls('discard_file')).toEqual([]);
  await expect(page.locator('.file-row')).toContainText('beta.txt');
});

test('差分の次・前は一覧の端で折り返し、位置表示も一致する', async ({ page, app }) => {
  await page.evaluate(() => {
    const changes = git.statuses['/alpha'].changes;
    changes.push({ ...changes[0], name: 'last.txt', path: 'last.txt' });
  });
  await page.locator('#btnRefresh').click();
  await expect(page.locator('.file-row')).toHaveCount(2);
  await app.emit('diff-request', { action: 'nav', dir: -1 });
  await expect(page.locator('.file-row.active')).toContainText('last.txt');
  await app.emit('diff-request', { action: 'nav', dir: 1 });
  await expect(page.locator('.file-row.active')).toContainText('alpha.txt');
  expect((await app.calls('show_diff_window')).slice(-2).map(c => c.diff.nav)).toEqual([
    { index: 1, total: 2 }, { index: 0, total: 2 },
  ]);
});

test('破棄をキャンセルしたときは差分を維持し、最後のファイルを破棄したときだけ閉じる', async ({ page, app }) => {
  const cancel = app.emit('diff-request', { action: 'discard' });
  await page.locator('#modalButtons button').first().click();
  await cancel;
  expect(await app.calls('hide_diff_window')).toEqual([]);
  expect(await app.calls('discard_file')).toEqual([]);
  const confirm = app.emit('diff-request', { action: 'discard' });
  await page.locator('#modalButtons .danger').click();
  await confirm;
  expect(await app.calls('hide_diff_window')).toHaveLength(1);
  await expect(page.locator('#btnToggleDiff')).not.toHaveClass(/active/);
});

test('ステージ中に別ファイルを選んだら、そのファイルを表示し続ける', async ({ page, app }) => {
  await page.evaluate(() => {
    const changes = git.statuses['/alpha'].changes;
    changes.push({ ...changes[0], name: 'other.txt', path: 'other.txt' });
  });
  await page.locator('#btnRefresh').click();
  await app.hold('stage_file');
  const request = app.emit('diff-request', { action: 'stage' });
  await app.wait('stage_file');
  await page.getByText('other.txt', { exact: true }).click();
  await app.finish('stage_file');
  await request;
  expect((await app.calls('show_diff_window')).at(-1).diff.title).toBe('other.txt');
  await expect(page.locator('.file-row.active')).toContainText('other.txt');
});

test('ステージ中に同名ファイルのある別リポジトリへ移っても差分を開かない', async ({ page, app }) => {
  await page.evaluate(() => { git.statuses['/beta'].changes = structuredClone(git.statuses['/alpha'].changes); });
  await app.hold('stage_file');
  const request = app.emit('diff-request', { action: 'stage' });
  await app.wait('stage_file');
  await app.select('beta');
  await app.finish('stage_file');
  await request;
  expect(await app.calls('get_working_diff')).toHaveLength(1);
  await expect(page.locator('.file-row.active')).toHaveCount(0);
});

test('処理中の同一 diffId 連打で hunk-apply が並列実行されない', async ({ app }) => {
  const id = (await app.calls('show_diff_window')).at(-1).diff.diffId;
  await app.hold('hunk_apply');
  const first = app.emit('diff-request', { ...partial, diffId: id });
  await app.wait('hunk_apply');
  // 同じ diffId を連打しても 2 回目は無視される
  await app.emit('diff-request', { ...partial, diffId: id });
  await app.finish('hunk_apply');
  await first;
  expect(await app.calls('hunk_apply')).toHaveLength(1);
});
