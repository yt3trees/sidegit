const { test, expect, branch, menu } = require('./log-fixture');

test('ログ画面からタグの Push・ローカル削除・リモート削除と Force Push を実行できる', async ({ page, log }) => {
  await branch(page, 'v0.3.0').click({ button: 'right' });
  await menu(page, 'タグを Push').click();
  expect(await log.calls('ctx_push_tag')).toEqual([
    expect.objectContaining({ cmd: 'ctx_push_tag', repoPath: '/alpha', name: 'v0.3.0' }),
  ]);

  await branch(page, 'v0.3.0').click({ button: 'right' });
  await menu(page, 'リモートタグを削除…').click();
  await page.locator('.lv-dialog .danger').click();
  expect(await log.calls('ctx_delete_remote_tag')).toEqual([
    { cmd: 'ctx_delete_remote_tag', repoPath: '/alpha', name: 'v0.3.0' },
  ]);

  await branch(page, 'v0.3.0').click({ button: 'right' });
  await menu(page, 'ローカルタグを削除…').click();
  await page.locator('.lv-dialog .danger').click();
  expect(await log.calls('ctx_delete_tag')).toEqual([
    { cmd: 'ctx_delete_tag', repoPath: '/alpha', name: 'v0.3.0' },
  ]);

  await branch(page, 'main').click({ button: 'right' });
  await menu(page, 'Force Push (--force-with-lease)…').click();
  await page.locator('.lv-dialog .danger').click();
  expect(await log.calls('lv_push_branch')).toEqual([
    expect.objectContaining({ cmd: 'lv_push_branch', repoPath: '/alpha', name: 'main', forceWithLease: true }),
  ]);
});
