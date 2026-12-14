const { test, expect } = require('./fixture');

// 同じパスをもう一度選ぶケースもあるため、ファイル名だけでは応答の新旧を判定できない。
async function addSecondFile(page) {
  await page.evaluate(() => {
    const files = git.statuses['/alpha'].changes;
    files.push({ ...files[0], path: '次 #1.txt', name: '次 #1.txt' });
    git.files = [{ path: 'past.txt', name: 'past.txt', dir: '', status: 'M' }];
  });
  await page.locator('#btnRefresh').click();
  await expect(page.locator('.file-row')).toHaveCount(2);
}

for (const outcome of ['成功', '失敗']) {
  test('先に選んだファイルの遅い' + outcome + 'が新しい差分に干渉しない', async ({ page, app }) => {
    await addSecondFile(page);
    await app.hold('get_working_diff');
    await page.getByText('alpha.txt', { exact: true }).click();
    await app.wait('get_working_diff');
    await page.getByText('次 #1.txt', { exact: true }).click();
    await app.finish('get_working_diff', outcome === '失敗' ? 'old diff error' : null);
    await expect(page.locator('.file-row.active')).toContainText('次 #1.txt');
    expect((await app.calls('show_diff_window')).map(c => c.diff.title)).toEqual(['次 #1.txt']);
    await expect(page.locator('#toast.error')).toHaveCount(0);
  });
}

test('コミット差分の読み込み中に作業ファイルを選ぶと最後の選択が優先される', async ({ page, app }) => {
  await addSecondFile(page);
  await page.locator('.commit-row').click();
  await app.hold('get_commit_file_diff');
  await page.locator('.commit-file-row').click();
  await app.wait('get_commit_file_diff');
  await page.locator('.file-row .file-name').first().click();
  await app.finish('get_commit_file_diff');
  expect((await app.calls('show_diff_window')).map(c => c.diff.title)).toEqual(['alpha.txt']);
});

for (const [item, cmd] of [['ファイル履歴', 'get_file_history'], ['Blame', 'get_file_blame']]) {
  test(item + ' の応答前にリポジトリを移ると古い画面を開かない', async ({ page, app }) => {
    await app.hold(cmd);
    await page.locator('.file-row').click({ button: 'right' });
    await page.getByText(item, { exact: true }).click();
    await app.wait(cmd);
    await app.select('beta');
    await app.finish(cmd);
    expect(await app.calls('show_diff_window')).toEqual([]);
    await expect(page.locator('#btnToggleDiff')).not.toHaveClass(/active/);
  });
}

test('差分を閉じた直後に遅れて届いたデータで再度開かない', async ({ page, app }) => {
  await addSecondFile(page);
  await page.locator('.file-name').first().click();
  await app.hold('get_working_diff');
  await page.locator('.file-name').last().click();
  await app.wait('get_working_diff');
  await app.emit('diff-closed');
  await app.finish('get_working_diff');
  expect(await app.calls('show_diff_window')).toHaveLength(1);
  await expect(page.locator('#btnToggleDiff')).not.toHaveClass(/active/);
});

test('ファイル履歴から Blame へ切り替えた後、古い履歴が届いても戻らない', async ({ page, app }) => {
  await app.hold('get_file_history');
  await page.locator('.file-row').click({ button: 'right' });
  await page.getByText('ファイル履歴', { exact: true }).click();
  await app.wait('get_file_history');
  await page.locator('.file-row').click({ button: 'right' });
  await page.getByText('Blame', { exact: true }).click();
  await app.finish('get_file_history');
  expect((await app.calls('show_diff_window')).map(c => c.diff.view.type)).toEqual(['blame']);
});

test('コミット中に編集した下書きは他のリポジトリに移ってから完了しても残る', async ({ page, app }) => {
  await page.locator('.file-row').press('Space');
  await expect(page.locator('.file-row.staged')).toBeVisible();
  const input = page.locator('#commitMessage');
  await input.fill('送信分');
  await app.hold('commit_changes');
  await page.locator('#btnCommit').click();
  await app.wait('commit_changes');
  await input.fill('次の下書き');
  await app.select('beta');
  await input.fill('別件');
  await app.finish('commit_changes');
  await expect(input).toHaveValue('別件');
  await app.select('alpha');
  await expect(input).toHaveValue('次の下書き');
});

test('同じリポジトリの更新が逆順に完了しても最新の状態を維持する', async ({ page, app }) => {
  await app.hold('get_repo_status');
  await page.keyboard.press('F5');
  await app.wait('get_repo_status');
  await page.evaluate(() => { git.statuses['/alpha'].branch = 'latest'; });
  await page.locator('#btnRefresh').click();
  await expect(page.locator('#branchName')).toHaveText('latest');
  await app.finish('get_repo_status');
  await expect(page.locator('#branchName')).toHaveText('latest');
});

for (const cmd of ['get_repo_status', 'get_commit_log']) {
  test(cmd + ' が失敗しても片方は表示し、再読み込みで両方復旧する', async ({ page, app }) => {
    await app.hold(cmd);
    await app.select('beta');
    await app.wait(cmd);
    await app.finish(cmd, 'temporary error');
    const statusError = cmd === 'get_repo_status';
    await expect(page.locator(statusError ? '#changesList' : '#graphList')).toContainText('取得に失敗');
    await expect(page.locator(statusError ? '.commit-row' : '.file-row')).toBeVisible();
    await page.keyboard.press('F5');
    await expect(page.locator('.file-row')).toContainText('beta.txt');
    await expect(page.locator('.commit-row')).toContainText('前の件名');
  });
}

test('コミット送信後に入力した次の下書きを完了時に消さない', async ({ page, app }) => {
  await page.locator('.file-row').press('Space');
  await expect(page.locator('.file-row.staged')).toBeVisible();
  const input = page.locator('#commitMessage');
  await input.fill('送信する内容');
  await app.hold('commit_changes');
  await input.press('Control+Enter');
  await app.wait('commit_changes');
  await input.fill('次の作業');
  await app.finish('commit_changes');
  await expect(page.locator('#toastMsg')).toContainText('コミットしました');
  expect(await input.inputValue()).toBe('次の作業');
  expect((await app.calls('commit_changes'))[0].message).toBe('送信する内容');
});
