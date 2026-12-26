const { test, expect } = require('./fixture');

const ready = {
  enabled: true, version: 'v1.0.0', channel: 'stable', applyOnExit: false,
  phase: 'ready', message: '', nextVersion: 'v1.1.0', notes: '- <b>追加</b>した機能',
};

async function openUpdate(page) {
  await page.locator('#btnMenu').click();
  await page.locator('#menuUpdate').click();
}

test('準備できた版をメニューで知らせ、下書きを確認してから適用する', async ({ page, app }) => {
  await page.evaluate(next => { Object.assign(git.update, next); }, ready);
  await app.emit('update-changed', ready);
  await expect(page.locator('#btnMenu')).toHaveClass(/has-update/);

  await openUpdate(page);
  await expect(page.locator('#upStatus')).toHaveText('v1.1.0 の準備ができました。');
  await expect(page.locator('#upNotes')).toHaveText('- <b>追加</b>した機能');

  await page.locator('#commitMessage').evaluate(el => { el.value = '書きかけ'; });
  await page.locator('#upApply').click();
  await expect(page.locator('#modalMessage')).toContainText('失われます');
  await page.keyboard.press('Escape');
  await expect(page.locator('#updateModal')).toHaveClass(/open/);
  expect(await app.calls('update_apply')).toHaveLength(0);

  await page.locator('#upApply').click();
  await page.locator('#modalButtons button', { hasText: '再起動して更新' }).click();
  expect(await app.calls('update_apply')).toHaveLength(1);
});

test('適用できないときは理由を示し、再試行できる', async ({ page, app }) => {
  await page.evaluate(next => { Object.assign(git.update, next); }, ready);
  await openUpdate(page);
  await app.hold('update_apply');
  await page.locator('#upApply').click();
  await expect(page.locator('#upApply')).toBeDisabled();
  await app.wait('update_apply');
  await app.finish('update_apply', '更新プログラムを起動できませんでした');
  await expect(page.locator('#toastMsg')).toContainText('更新プログラムを起動できませんでした');
  await expect(page.locator('#upApply')).toBeEnabled();
});

test('チャンネルを保存して確認し、無効にしたら確認しない', async ({ page, app }) => {
  await openUpdate(page);
  await page.locator('#upChannel').selectOption('latest');
  await expect.poll(() => app.calls('update_check')).toHaveLength(1);
  await page.locator('#upChannel').selectOption('off');
  await expect(page.locator('#upApplyOnExit')).toBeDisabled();
  expect((await app.calls('update_configure')).map(c => c.channel)).toEqual(['latest', 'off']);
  expect(await app.calls('update_check')).toHaveLength(1);

  await page.keyboard.press('Escape');
  await expect(page.locator('#updateModal')).not.toHaveClass(/open/);
});

test('ローカルビルドでは対応していないことを示す', async ({ page, app }) => {
  await page.evaluate(() => { git.update.enabled = false; });
  await openUpdate(page);
  await expect(page.locator('#upStatus')).toContainText('対応していません');
  await expect(page.locator('#upCheck')).toBeDisabled();
  await expect(page.locator('#upApply')).toBeHidden();
});

test('更新後の起動で結果を知らせる', async ({ page, app }) => {
  await page.evaluate(() => sessionStorage.setItem('mockUpdate', JSON.stringify({ notice: { ok: false, text: '元のバージョンに戻しました' } })));
  await page.reload();
  await expect(page.locator('#toastMsg')).toHaveText('元のバージョンに戻しました');
  await expect(page.locator('#toast')).toHaveClass(/error/);
});
