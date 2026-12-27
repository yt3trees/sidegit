const { test, expect } = require('./fixture');

test.beforeEach(async ({ page, app }) => {
  await page.evaluate(() => {
    git.wt = {
      refs: ['refs/heads/main', 'refs/heads/dev', 'refs/heads/codex/task'],
      trees: [
        { path: '/alpha', current: true, primary: true, branch: 'main', changes: [], ahead: 0 },
        { path: '/AI work', branch: 'codex/task', changes: [
          { path: 'test.txt', index: 'M', work: 'M' }, { path: 'new.txt', index: '?', work: '?' },
        ], head: 'abc12345', ahead: 1, latest: { hash: 'abc12345', author: 'dev', subject: 'AI change', timestamp: 1700000000 } },
      ],
    };
    git.files = [{ path: 'note.txt', status: 'M' }];
  });
  await page.locator('#btnWorktrees').click();
  await expect(page.locator('#wtList')).toContainText('AI change');
});

test('レビューは選択した作業ツリーのみを読み、元のブランチを維持する', async ({ page, app }) => {
  const rows = page.locator('.wt-file');
  await expect(rows).toHaveCount(3);
  for (const row of await rows.all()) await row.click();
  expect(await app.calls('get_working_diff')).toMatchObject([
    { repoPath: '/AI work', staged: true, isUntracked: false },
    { repoPath: '/AI work', staged: false, isUntracked: false },
    { repoPath: '/AI work', staged: false, isUntracked: true },
  ]);
  await page.locator('[data-tab=commits]').click();
  await page.locator('#wtContent .wt-row').first().click();
  await expect(page.locator('#wtContent')).toContainText('本文');
  await rows.first().click();
  expect(await app.calls('get_commit_file_diff')).toMatchObject([{ hash: 'abc12345', filePath: 'note.txt', repoPath: '/AI work' }]);
  await page.locator('#wtBase').selectOption('refs/heads/dev');
  await page.locator('[data-tab=all]').click();
  await rows.first().click();
  expect((await app.calls('worktree_compare')).at(-1).base).toBe('refs/heads/dev');
  expect(await app.calls('worktree_diff')).toMatchObject([{ start: '00abc123', filePath: 'test.txt' }]);
  for (const c of await app.calls('show_diff_window')) expect(c.diff.context.kind).toBe('worktree');
  await page.locator('#wtExplorer').click();
  await page.locator('#wtCode').click();
  for (const cmd of ['open_in_explorer','worktree_code']) expect((await app.calls(cmd))[0].path).toBe('/AI work');
  await page.locator('#wtClose').click();
  await expect(page.locator('#sidebar')).toBeVisible();
  await expect(page.locator('#branchName')).toHaveText('main');
  expect(await app.calls('checkout_branch')).toEqual([]);
});

test('作成元と新規・既存ブランチを指定できる', async ({ page, app }) => {
  await page.locator('#wtAdd').click();
  await page.locator('#wtNew').fill('codex/second');
  await page.locator('#wtPath').fill('C:/AI work');
  await page.locator('#wtForm [type=submit]').click();
  await page.locator('#wtAdd').click();
  await page.locator('#wtMode').selectOption('existing');
  await page.evaluate(() => { git.folder = 'C:/dev'; });
  await page.locator('#wtPick').click();
  await page.locator('#wtForm [type=submit]').click();
  expect(await app.calls('worktree_add')).toMatchObject([
    { branch: 'codex/second', base: 'refs/heads/main', path: 'C:/AI work', existing: false },
    { branch: 'dev', path: 'C:/dev', existing: true },
  ]);
});

test('変更ありと現在地の削除を防ぎ、削除には明示確認が必要', async ({ page, app }) => {
  await expect(page.locator('#wtRemove')).toBeDisabled();
  await page.locator('[data-tree="0"]').click();
  await expect(page.locator('#wtRemove')).toBeDisabled();
  await page.evaluate(() => { git.wt.trees[1].changes = []; });
  await page.locator('#wtRefresh').click();
  await page.locator('[data-tree="1"]').click();
  await page.locator('#wtRemove').click();
  await page.keyboard.press('Escape');
  expect(await app.calls('worktree_remove')).toEqual([]);
  await page.locator('#wtRemove').click();
  await page.locator('#modalButtons .danger').click();
  expect(await app.calls('worktree_remove')).toMatchObject([{ repoPath: '/alpha', path: '/AI work', branch: 'codex/task', head: 'abc12345' }]);
});

test('遅延した差分を別の Worktree に表示しない', async ({ page, app }) => {
  await app.hold('get_working_diff');
  await page.locator('.wt-file').first().click();
  await app.wait('get_working_diff');
  await page.locator('[data-tree="0"]').click();
  await app.finish('get_working_diff');
  await expect(page.locator('#wtContent')).toContainText('変更はありません');
  expect(await app.calls('show_diff_window')).toEqual([]);
});

test('追加分だけを数え、メインの変更では通知せず、追加分がなくなれば数字を隠す', async ({ page, app }) => {
  const count = page.locator('#wtCount');
  const button = page.locator('#btnWorktrees');
  await expect(count).toHaveText('1');
  await page.evaluate(() => {
    git.wt.trees[0].head = 'new-main';
    git.wt.trees[0].changes = [{ path: 'main.txt', index: '.', work: 'M' }];
    git.wt.trees[0].branch = 'feature';
  });
  await page.locator('#wtRefresh').click();
  await expect(page.locator('[data-tree="0"]')).toContainText('feature');
  await expect(button).not.toHaveClass(/updated/);
  await page.evaluate(() => { git.wt.trees.pop(); });
  await page.locator('#wtRefresh').click();
  await expect(count).toBeHidden();
  await expect(count).toBeEmpty();
  await expect(button).not.toHaveClass(/updated/);
  await expect(page.locator('#wtList [data-tree]')).toHaveCount(1);
});

test('自動更新で他の Worktree の更新を通知', async ({ page, app }) => {
  await page.locator('[data-tree="0"]').click();
  await page.evaluate(() => { git.wt.trees[1].head = 'new'; git.wt.trees[1].latest.subject = 'Updated'; });
  await expect(page.locator('#wtList')).toContainText('Updated', { timeout: 12000 });
  await expect(page.locator('#btnWorktrees')).toHaveClass(/updated/);
  await page.locator('[data-tree="1"]').click();
  await expect(page.locator('#btnWorktrees')).not.toHaveClass(/updated/);
});
test('ミニ表示でもブランチ名と操作ボタンが収まる', async ({ page, app }) => {
  const size = selector => page.locator(selector).evaluate(el => [el.clientWidth, el.clientHeight]);
  expect(await size('#btnWorktrees svg')).toEqual(await size('#btnFetch svg'));
  expect(await page.locator('#branchName').evaluate(el => el.clientWidth >= el.scrollWidth)).toBe(true);
  for (const selector of ['.syncbar', '#worktrees', '.wt-tabs']) {
    expect(await page.locator(selector).evaluate(el => el.clientWidth >= el.scrollWidth)).toBe(true);
  }
});

test('リポジトリ変更後に前の一覧を復元しない', async ({ page, app }) => {
  await app.hold('worktree_list');
  await page.locator('#wtRefresh').click();
  await app.wait('worktree_list');
  await app.select('beta');
  await app.finish('worktree_list');
  await expect(page.locator('#worktrees')).toBeHidden();
  await expect(page.locator('#wtList')).toBeEmpty();
  await expect(page.locator('#btnWorktrees svg')).toBeVisible();
  await expect(page.locator('#wtCount')).toBeHidden();
});

test('コミット済み差分のみの重複比較でも例外を起こさず差分を開く', async ({ page, app }) => {
  await page.evaluate(() => {
    git.wt.trees[0].changes = [];
    git.wt.trees[1].changes = [];
    git.wt.overlaps = [{ path: 'shared.js', trees: [0, 1], nearby: false, start: '00abc123' }];
  });
  await page.locator('#wtRefresh').click();
  await expect(page.locator('#wtOverlap')).toBeVisible();
  await page.locator('#wtOverlap summary').click();
  await page.locator('#wtOverlap .wt-row').click();
  expect(await app.calls('worktree_diff')).toEqual([
    { cmd: 'worktree_diff', repoPath: '/alpha', filePath: 'shared.js', start: '00abc123' },
    { cmd: 'worktree_diff', repoPath: '/AI work', filePath: 'shared.js', start: '00abc123' },
  ]);
  expect((await app.calls('show_diff_window')).at(-1).diff.title).toBe('shared.js');
});
