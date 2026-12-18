const { test, expect } = require('./fixture');

const menuItem = (page, name) => page.locator('.ctx-menu').getByRole('menuitem', { name, exact: true });

test('マージ競合時はバナーを表示し、ours/theirs で解決後に続行できる', async ({ page, app }) => {
  await page.evaluate(() => {
    git.statuses['/alpha'].operation = 'merge';
    git.statuses['/alpha'].changes = [
      { path: 'conflict.txt', name: 'conflict.txt', dir: '', indexStatus: '.', workStatus: '!', conflicted: true },
    ];
  });
  await page.locator('#btnRefresh').click();

  await expect(page.locator('#operationBanner')).toBeVisible();
  await expect(page.locator('#operationBannerText')).toHaveText('マージ中 (競合 1 件)');
  await expect(page.locator('#btnOpContinue')).toBeDisabled();
  await expect(page.locator('#btnOpSkip')).toBeHidden();

  await page.locator('.file-row').first().click({ button: 'right' });
  await expect(menuItem(page, '自分の変更を採用 (--ours)')).toBeVisible();
  await menuItem(page, '相手の変更を採用 (--theirs)').click();

  expect(await app.calls('ctx_resolve_conflict')).toEqual([
    { cmd: 'ctx_resolve_conflict', repoPath: '/alpha', filePath: 'conflict.txt', side: 'theirs' },
  ]);
  await expect(page.locator('#operationBannerText')).toHaveText('マージ中 (続行できます)');
  await expect(page.locator('#btnOpContinue')).toBeEnabled();

  await page.locator('#btnOpContinue').click();
  expect(await app.calls('ctx_continue_op')).toEqual([
    { cmd: 'ctx_continue_op', repoPath: '/alpha', kind: 'merge' },
  ]);
  await expect(page.locator('#operationBanner')).toBeHidden();
});

test('リベース中は専用ラベル・スキップを表示し、通常コミットを防ぐ', async ({ page, app }) => {
  await page.evaluate(() => {
    git.statuses['/alpha'].operation = 'rebase';
    git.statuses['/alpha'].changes = [
      { path: 'conflict.txt', name: 'conflict.txt', dir: '', indexStatus: '.', workStatus: '!', conflicted: true },
    ];
  });
  await page.locator('#btnRefresh').click();

  await expect(page.locator('#operationBannerText')).toHaveText('リベース中 (競合 1 件)');
  await expect(page.locator('#btnOpSkip')).toBeVisible();
  await page.locator('#commitMessage').fill('誤コミット防止');
  await expect(page.locator('#btnCommit')).toBeDisabled();

  await page.locator('.file-row').first().click({ button: 'right' });
  await expect(menuItem(page, 'リベース先を採用 (--ours)')).toBeVisible();
  await expect(menuItem(page, '適用中の変更を採用 (--theirs)')).toBeVisible();
  await page.keyboard.press('Escape');

  await page.locator('#btnOpSkip').click();
  await expect(page.locator('#modalTitle')).toContainText('スキップ');
  await page.locator('#modalButtons .danger').click();
  expect(await app.calls('ctx_skip_op')).toEqual([
    { cmd: 'ctx_skip_op', repoPath: '/alpha', kind: 'rebase' },
  ]);
});

test('進行中の操作をバナーから確認付きで中止できる', async ({ page, app }) => {
  await page.evaluate(() => {
    git.statuses['/alpha'].operation = 'cherry-pick';
  });
  await page.locator('#btnRefresh').click();

  await page.locator('#btnOpAbort').click();
  await expect(page.locator('#modalTitle')).toContainText('中止');
  await page.locator('#modalButtons .danger').click();
  expect(await app.calls('ctx_abort_op')).toEqual([
    { cmd: 'ctx_abort_op', repoPath: '/alpha', kind: 'cherry-pick' },
  ]);
});

test('Pull オプションから --rebase と --ff-only を指定して実行できる', async ({ page, app }) => {
  await page.evaluate(() => { git.statuses['/alpha'].changes = []; });
  await page.locator('#btnRefresh').click();

  await page.locator('#btnPullMenu').click();
  await menuItem(page, 'Pull --rebase (リベースで取り込む)').click();
  await page.locator('#btnPullMenu').click();
  await menuItem(page, 'Pull --ff-only (Fast-Forward のみ)').click();

  expect(await app.calls('pull_repo')).toEqual([
    { cmd: 'pull_repo', repoPath: '/alpha', mode: 'rebase' },
    { cmd: 'pull_repo', repoPath: '/alpha', mode: 'ff-only' },
  ]);
});

test('Force Push は確認ダイアログを経由し、通常 Push の non-fast-forward 拒否時にも提案する', async ({ page, app }) => {
  await page.locator('#btnPushMenu').click();
  await menuItem(page, 'Force Push (--force-with-lease)…').click();
  await expect(page.locator('#modalTitle')).toContainText('--force-with-lease');
  await page.locator('#modalButtons button').first().click();
  expect(await app.calls('ext_push_branch')).toEqual([]);

  await app.hold('ext_push_branch');
  await page.locator('#btnPush').click();
  await app.wait('ext_push_branch');
  await app.finish('ext_push_branch', ' ! [rejected] main -> main (non-fast-forward)');

  await expect(page.locator('#modalTitle')).toContainText('履歴が分岐');
  await page.locator('#modalButtons .danger').click();
  await expect.poll(() => app.calls('ext_push_branch')).toEqual([
    { cmd: 'ext_push_branch', repoPath: '/alpha' },
    { cmd: 'ext_push_branch', repoPath: '/alpha', forceWithLease: true },
  ]);
});

test('コミット行の右クリックからタグの Push・ローカル削除・リモート削除を実行できる', async ({ page, app }) => {
  await page.evaluate(() => { git.tags = ['v1.2.3']; });
  await page.locator('#btnRefresh').click();

  const row = page.locator('.commit-row').first();
  await row.click({ button: 'right' });
  await menuItem(page, 'タグ "v1.2.3" を Push').click();
  expect(await app.calls('ctx_push_tag')).toEqual([
    { cmd: 'ctx_push_tag', repoPath: '/alpha', name: 'v1.2.3' },
  ]);

  await row.click({ button: 'right' });
  await menuItem(page, 'タグ "v1.2.3" を削除...').click();
  await page.locator('#modalButtons .danger').click();
  expect(await app.calls('ctx_delete_tag')).toEqual([
    { cmd: 'ctx_delete_tag', repoPath: '/alpha', name: 'v1.2.3' },
  ]);

  await row.click({ button: 'right' });
  await menuItem(page, 'リモートタグ "v1.2.3" を削除...').click();
  await page.locator('#modalButtons .danger').click();
  expect(await app.calls('ctx_delete_remote_tag')).toEqual([
    { cmd: 'ctx_delete_remote_tag', repoPath: '/alpha', name: 'v1.2.3' },
  ]);
});
