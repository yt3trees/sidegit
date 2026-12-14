const { test, expect } = require('./fixture');

// メニューを閉じる Escape がドック操作まで伝わると、ウィンドウごと隠れてしまう。
for (const [button, panel] of [
  ['btnRepoPicker', 'repoPopover'],
  ['btnBranchPicker', 'branchPopover'],
  ['btnMenu', 'appMenu'],
]) {
  test(button + ' は再クリックで閉じ、Esc ではフォーカスも戻す', async ({ page, app }) => {
    const trigger = page.locator('#' + button);
    const popup = page.locator('#' + panel);
    await trigger.click();
    await expect(popup).toBeVisible();
    await trigger.click();
    await expect(popup).toBeHidden();
    await trigger.click();
    await page.keyboard.press('Escape');
    await expect(popup).toBeHidden();
    await expect(trigger).toBeFocused();
    expect(await app.calls('set_window_docked')).toEqual([]);
  });
}

test('リポジトリ検索から Enter で開き、ログボタンに選択先を渡す', async ({ page, app }) => {
  await page.locator('#btnRepoPicker').click();
  await page.locator('#repoFilter').fill('BETA');
  await expect(page.locator('.repo-item')).toHaveCount(1);
  await page.locator('#repoFilter').press('Enter');
  await expect(page.locator('#branchName')).toHaveText('dev');
  await page.locator('#btnOpenLog').click();
  expect(await app.calls('show_log_window')).toEqual([
    { cmd: 'show_log_window', repoPath: '/beta', compare: null },
  ]);
});

test('HEAD の右クリックから amend を開始し、リポジトリ切り替えで修正モードを解除する', async ({ page, app }) => {
  await page.locator('.commit-row').click({ button: 'right' });
  await page.getByText('直前のコミットを修正 (amend)', { exact: true }).click();
  await expect(page.locator('#amendBanner')).toBeVisible();
  await expect(page.locator('#commitMessage')).toHaveValue('前の件名\n\n本文');
  await expect(page.locator('#btnCommit')).toBeEnabled();
  await app.select('beta');
  await expect(page.locator('#amendBanner')).toBeHidden();
  await expect(page.locator('#commitMessage')).toHaveValue('');
  await expect(page.locator('#btnCommit')).toBeDisabled();
});

async function chooseDev(page) {
  await page.locator('#btnBranchPicker').click();
  await page.locator('.branch-option').filter({ hasText: 'dev' }).click();
  await expect(page.locator('#modalTitle')).toContainText('未コミット');
}

for (const choice of ['キャンセル', 'そのまま切り替え', '退避して切り替え']) {
  test('未コミット変更があるブランチの切り替え・' + choice, async ({ page, app }) => {
    await chooseDev(page);
    await page.locator('#modalButtons').getByText(choice, { exact: true }).click();
    await expect(page.locator('#modal')).toBeHidden();
    const cancel = choice === 'キャンセル';
    await expect(page.locator('#branchName')).toHaveText(cancel ? 'main' : 'dev');
    // 退避が必要なときは checkout よりも先に一度だけ実行する。
    const ops = await page.evaluate(() => git.calls.map(c => c.cmd)
      .filter(cmd => ['stash_push', 'checkout_branch'].includes(cmd)));
    const expected = choice === '退避して切り替え' ? ['stash_push', 'checkout_branch'] : ['checkout_branch'];
    expect(ops).toEqual(cancel ? [] : expected);
    if (!cancel) expect(await app.calls('checkout_branch')).toEqual([
      { cmd: 'checkout_branch', repoPath: '/alpha', branchName: 'dev', isRemote: false },
    ]);
  });
}

test('退避に失敗したらブランチ切り替えを中止する', async ({ page, app }) => {
  await chooseDev(page);
  await app.hold('stash_push');
  await page.locator('#modalButtons .primary').click();
  await app.wait('stash_push');
  await app.finish('stash_push', 'stash error');
  await expect(page.locator('#toastMsg')).toContainText('退避');
  await expect(page.locator('#branchName')).toHaveText('main');
  expect(await app.calls('checkout_branch')).toEqual([]);
});

test('退避中にリポジトリを移動しても移動先を checkout しない', async ({ page, app }) => {
  await chooseDev(page);
  await app.hold('stash_push');
  await page.locator('#modalButtons .primary').click();
  await app.wait('stash_push');
  await app.select('beta');
  await app.finish('stash_push');
  expect(await app.calls('checkout_branch')).toEqual([]);
});

test('新規ブランチ名を Enter で確定し、作成コマンドを一度だけ呼ぶ', async ({ page, app }) => {
  await page.locator('#btnBranchPicker').click();
  await page.locator('#branchFilter').fill('feature/test');
  await expect(page.locator('.branch-option.create')).toBeVisible();
  await page.locator('#branchFilter').press('Enter');
  await expect(page.locator('#branchName')).toHaveText('feature/test');
  expect(await app.calls('create_branch')).toEqual([
    { cmd: 'create_branch', newBranchName: 'feature/test', repoPath: '/alpha' },
  ]);
});
