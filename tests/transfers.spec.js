const { test, expect } = require('./fixture');

test('変更があるときの Pull は確認をキャンセルすれば開始しない', async ({ page, app }) => {
  await page.locator('#btnPull').click();
  await page.locator('#modalButtons').getByText('キャンセル').click();
  await expect(page.locator('#modal')).toBeHidden();
  expect(await app.calls('pull_repo')).toEqual([]);
  await expect(page.locator('#btnPull')).toBeEnabled();
});

for (const operation of ['Fetch', 'Pull', 'Push']) {
  test(operation + ' の停止要求から終了通知まで再操作を防ぎ、終了後に状態を再取得する', async ({ page, app }) => {
    const cmd = operation === 'Push' ? 'ext_push_branch' : operation.toLowerCase() + '_repo';
    const workspace = page.locator('.workspace');
    const bounds = await workspace.boundingBox();
    const trigger = page.locator('#btn' + operation);
    await app.hold(cmd);
    await trigger.click();
    if (operation === 'Pull') await page.locator('#modalButtons .primary').click();
    await app.wait(cmd);
    const bar = page.getByRole('progressbar', { name: 'git ' + operation.toLowerCase() });
    await expect(bar).toBeVisible();
    await page.evaluate(cmd => git.pending[cmd].progress.onmessage('Writing objects: 63%'), cmd);
    await expect(bar).toHaveAttribute('value', '63');
    const cancel = page.locator('#transfers button');
    await expect(cancel).toBeHidden();
    // プロセス ID の通知と Git 本体の終了は別イベント。停止要求の成功だけでは完了しない。
    await page.evaluate(cmd => git.pending[cmd].progress.onmessage({ id: 42 }), cmd);
    expect(await workspace.boundingBox()).toEqual(bounds);
    await cancel.click();
    await expect(cancel).toBeDisabled();
    await expect(trigger).toBeDisabled();
    expect(await app.calls('cancel_transfer')).toEqual([{ cmd: 'cancel_transfer', jobId: 42 }]);
    const before = (await app.calls('get_repo_status')).length;
    await app.finish(cmd, 'TRANSFER_CANCELLED');
    await expect(page.locator('#toastMsg')).toContainText('キャンセルしました');
    await expect(page.locator('.transfer')).toHaveCount(0);
    expect(await workspace.boundingBox()).toEqual(bounds);
    await expect(trigger).toBeEnabled();
    expect((await app.calls('get_repo_status')).length).toBeGreaterThan(before);
  });
}

test('停止要求に失敗したら進捗を残しキャンセルを再試行できる', async ({ page, app }) => {
  await app.hold('fetch_repo');
  await page.locator('#btnFetch').click();
  await app.wait('fetch_repo');
  await page.evaluate(() => git.pending.fetch_repo.progress.onmessage({ id: 8 }));
  await app.hold('cancel_transfer');
  const button = page.locator('#transfers button');
  await button.click();
  await app.wait('cancel_transfer');
  await app.finish('cancel_transfer', 'busy');
  await expect(page.locator('#transfers [role=alert]')).toContainText('busy');
  await button.click();
  await expect(button).toBeDisabled();
  expect(await app.calls('cancel_transfer')).toHaveLength(2);
  await app.finish('fetch_repo', 'TRANSFER_CANCELLED');
  await expect(page.locator('#btnFetch')).toBeEnabled();
});
