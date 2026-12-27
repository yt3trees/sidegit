const { test, expect } = require('./fixture');

const head = 'ab12345678';
const undo = '直前のコミットを取り消す (変更はステージに残す)';

async function choose(page, label) {
  await page.locator('.commit-row').click({ button: 'right' });
  await page.locator('.ctx-menu').getByText(label, { exact: true }).click();
}

for (const mode of ['Soft', 'Mixed', 'Hard']) {
  test(mode + ' リセットは Enter でキャンセルし、明示的な確定でだけ実行する', async ({ page, app }) => {
    // 作業内容を失う可能性があるため、ボタンの初期フォーカスも検証する。
    const label = '現在のブランチをここへリセット: ' + mode;
    await choose(page, label);
    await expect(page.locator('#modalButtons button').first()).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.locator('#modal')).toBeHidden();
    expect(await app.calls('ctx_reset_to')).toEqual([]);
    await choose(page, label);
    if (mode === 'Hard') await expect(page.locator('#modalMessage')).toContainText('元に戻せません');
    await page.locator('#modalButtons').getByText(mode + ' リセット').click();
    expect(await app.calls('ctx_reset_to')).toEqual([{
      cmd: 'ctx_reset_to', repoPath: '/alpha', hash: head, mode: mode.toLowerCase(),
    }]);
  });
}

for (const [label, cmd, kind] of [
  ['Cherry-pick (現在のブランチへ)', 'ctx_cherry_pick', 'cherry-pick'],
  ['Revert', 'ctx_revert_commit', 'revert'],
]) {
  for (const abort of [true, false]) {
    test(kind + ' の競合時に' + (abort ? '中止する' : '手動解決を選ぶ'), async ({ page, app }) => {
      await app.hold(cmd);
      await choose(page, label);
      await page.locator('#modalButtons .primary').click();
      await app.wait(cmd);
      await app.finish(cmd, 'CONFLICT:src/main.rs');
      await expect(page.locator('#modalTitle')).toContainText('競合');
      await expect(page.locator('#modalMessage')).toContainText('src/main.rs');
      if (abort) await page.locator('#modalButtons .danger').click();
      else await page.keyboard.press('Enter');
      await expect(page.locator('#modal')).toBeHidden();
      expect(await app.calls(cmd)).toEqual([{ cmd, repoPath: '/alpha', hash: head }]);
      expect(await app.calls('ctx_abort_op')).toEqual(abort
        ? [{ cmd: 'ctx_abort_op', repoPath: '/alpha', kind }] : []);
    });
  }
}

test('Revert の競合通知が移動先に届いても中止ダイアログを表示しない', async ({ page, app }) => {
  await app.hold('ctx_revert_commit');
  await choose(page, 'Revert');
  await page.locator('#modalButtons .primary').click();
  await app.wait('ctx_revert_commit');
  await app.select('beta');
  await app.finish('ctx_revert_commit', 'CONFLICT:alpha.txt');
  await expect(page.locator('#modal')).toBeHidden();
  expect(await app.calls('ctx_abort_op')).toEqual([]);
});

test('タグの注釈入力中にリポジトリを変更したら作成ごと中止する', async ({ page, app }) => {
  await choose(page, 'タグを作成...');
  await page.locator('.prompt-input').fill('v1');
  await page.keyboard.press('Enter');
  await expect(page.locator('.prompt-input')).toHaveAttribute('placeholder', 'メッセージ');
  await app.emit('tauri://drag-drop', { paths: ['/beta'] });
  await expect(page.locator('.ctxmenu-prompt')).toHaveCount(0);
  expect(await app.calls('ctx_create_tag')).toEqual([]);
});

for (const message of ['', 'リリース', null]) {
  test('タグ作成の2画面目・' + (message === null ? 'キャンセル' : message ? '注釈付き' : '軽量タグ'), async ({ page, app }) => {
    await choose(page, 'タグを作成...');
    const input = page.locator('.prompt-input');
    await input.fill(' v1.2 ');
    await input.press('Enter');
    await expect(input).toHaveAttribute('placeholder', 'メッセージ');
    // 空欄での確定は軽量タグ。キャンセルはタグそのものを作成しない。
    if (message === null) await input.press('Escape');
    else {
      await input.fill(message);
      await input.press('Enter');
    }
    await expect(input).toHaveCount(0);
    expect(await app.calls('ctx_create_tag')).toEqual(message === null ? [] : [{
      cmd: 'ctx_create_tag', repoPath: '/alpha', name: 'v1.2', hash: head, message: message || null,
    }]);
  });
}

test('コミットからのブランチ作成では空白を拒否し、選んだハッシュを渡す', async ({ page, app }) => {
  await choose(page, 'ここからブランチを作成...');
  const input = page.locator('.prompt-input');
  await input.fill('  ');
  await input.press('Enter');
  await expect(input).toBeFocused();
  expect(await app.calls('ctx_create_branch_at')).toEqual([]);
  await input.fill(' feature/test ');
  await page.locator('.ctxmenu-prompt .primary').click();
  expect(await app.calls('ctx_create_branch_at')).toEqual([{
    cmd: 'ctx_create_branch_at', repoPath: '/alpha', name: 'feature/test', hash: head,
  }]);
});

test('分離した HEAD になることを確認してからチェックアウトする', async ({ page, app }) => {
  await choose(page, 'このコミットをチェックアウト');
  await expect(page.locator('#modalMessage')).toContainText('detached HEAD');
  expect(await app.calls('ctx_checkout_detached')).toEqual([]);
  await page.locator('#modalButtons .primary').click();
  expect(await app.calls('ctx_checkout_detached')).toEqual([
    { cmd: 'ctx_checkout_detached', repoPath: '/alpha', hash: head },
  ]);
});

test('親のない初回コミットはメニューから取り消せない', async ({ page, app }) => {
  await page.evaluate(() => { git.undo.hasParent = false; });
  await page.locator('#btnRefresh').click();
  await page.locator('.commit-row').click({ button: 'right' });
  await expect(page.getByRole('menuitem', { name: undo })).toBeDisabled();
});

for (const draft of ['', '別の下書き']) {
  test('コミット取り消し時に' + (draft ? '下書きを保持する' : '元の件名と本文を復元する'), async ({ page, app }) => {
    const input = page.locator('#commitMessage');
    await input.fill(draft);
    await choose(page, undo);
    await expect(input).toBeFocused();
    await expect(input).toHaveValue(draft || '復元した件名\n\n本文');
    expect(await app.calls('undo_last_commit')).toEqual([{ cmd: 'undo_last_commit', repoPath: '/alpha' }]);
  });
}

test('Push 済みの取り消しは警告を表示し、Esc では何も変更しない', async ({ page, app }) => {
  await page.evaluate(() => { git.undo.onUpstream = true; });
  await choose(page, undo);
  await expect(page.locator('#modalMessage')).toContainText('force push');
  await page.keyboard.press('Escape');
  expect(await app.calls('undo_last_commit')).toEqual([]);
});

for (const cmd of ['undo_commit_info', 'undo_last_commit']) {
  test(cmd + ' の途中で移動した場合は新しいリポジトリの入力に触れない', async ({ page, app }) => {
    await app.hold(cmd);
    await choose(page, undo);
    await app.wait(cmd);
    await app.select('beta');
    await app.finish(cmd);
    expect(await page.locator('#commitMessage').inputValue()).toBe('');
    expect(await app.calls('undo_last_commit')).toHaveLength(cmd === 'undo_commit_info' ? 0 : 1);
    await expect(page.locator('#toast.success')).toHaveCount(0);
  });
}

test('amend モードはブランチ切替・リセット・detached checkout で自動解除される', async ({ page, app }) => {
  await page.evaluate(() => { git.statuses['/alpha'].changes = []; });
  await page.locator('#btnRefresh').click();

  // 1. ブランチ切替
  await choose(page, '直前のコミットを修正 (amend)');
  await expect(page.locator('#amendBanner')).toBeVisible();
  await page.locator('#btnBranchPicker').click();
  await page.locator('.branch-option', { hasText: 'dev' }).click();
  await expect(page.locator('#branchName')).toHaveText('dev');
  await expect(page.locator('#amendBanner')).toBeHidden();
  await expect(page.locator('#btnCommit')).toBeDisabled();

  // 2. Soft リセット
  await choose(page, '直前のコミットを修正 (amend)');
  await expect(page.locator('#amendBanner')).toBeVisible();
  await choose(page, '現在のブランチをここへリセット: Soft');
  await page.locator('#modalButtons .primary').click();
  await expect(page.locator('#amendBanner')).toBeHidden();

  // 3. detached checkout
  await choose(page, '直前のコミットを修正 (amend)');
  await expect(page.locator('#amendBanner')).toBeVisible();
  await choose(page, 'このコミットをチェックアウト');
  await page.locator('#modalButtons .primary').click();
  await expect(page.locator('#amendBanner')).toBeHidden();
});
