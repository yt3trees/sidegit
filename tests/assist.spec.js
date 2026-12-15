const { test, expect } = require('./fixture');

test('重複警告から両方の差分を読み取り専用で開く', async ({ page, app }) => {
  await page.evaluate(() => {
    git.wt = {
      refs: ['refs/heads/main'],
      trees: ['main','codex/task'].map((branch,i) => ({
        path: i ? '/other' : '/alpha', branch, current: !i, primary: !i,
        changes: [{ path: 'note.txt', index: ' ', work: 'M' }],
      })),
      overlaps: [{ path: 'note.txt', trees: [0,1], nearby: true, start: 'common' }],
    };
  });
  await page.locator('#btnWorktrees').click();
  await expect(page.locator('#btnWorktrees')).toHaveClass(/nearby/);
  await page.locator('#wtOverlap summary').click();
  await page.locator('#wtOverlap button').click();
  expect((await app.calls('worktree_diff')).map(c => c.repoPath)).toEqual(['/alpha','/other']);
  const { diff } = (await app.calls('show_diff_window')).at(-1);
  expect(diff.context.kind).toBe('worktree');
  expect(diff.hunks.map(h => h.header)).toMatchObject([expect.stringContaining('main'), expect.stringContaining('codex/task')]);
  await page.evaluate(() => { git.wt.overlaps = []; });
  await page.locator('#wtRefresh').click();
  await expect(page.locator('#wtOverlap')).toBeHidden();
});

for (const cancel of [true,false]) test('AI分割案の' + (cancel ? 'キャンセル' : '選択と手動コミット'), async ({ page, app }) => {
  await page.evaluate(() => {
    const changes = git.statuses['/alpha'].changes;
    changes.push({ ...changes[0], name: 'b.md', path: 'b.md' });
    git.groups = changes.map(f => ({ message: 'update ' + f.path, files: [[f.path]] }));
  });
  await page.locator('#changesList .group-header').hover();
  await page.locator('#changesList .group-action').click();
  await page.locator('#commitMessage').fill('draft');
  await page.locator('#btnGenerate').click();
  await page.locator('#aiSplit').check();
  await page.locator('#modalButtons .primary').click();
  await page.locator('.split-group').last().click();
  if (cancel) {
    await page.keyboard.press('Escape');
    await expect(page.locator('#commitMessage')).toHaveValue('draft');
    expect(await app.calls('apply_split')).toEqual([]);
    return;
  }
  await page.locator('#modalButtons .primary').click();
  await expect(page.locator('#commitMessage')).toHaveValue('update b.md');
  expect(await app.calls('apply_split')).toMatchObject([{ selected: [['b.md']], previewId: [1], branch: 'main' }]);
  expect(await app.calls('commit_changes')).toEqual([]);
  await page.keyboard.press('Control+Enter');
  await expect(page.locator('#toastMsg')).toContainText('コミットしました');
  expect(await app.calls('commit_changes')).toHaveLength(1);
  await page.locator('#splitNext').click();
  await page.locator('#modalButtons .primary').click();
  await expect(page.locator('#commitMessage')).toHaveValue('update alpha.txt');
  expect(await app.calls('continue_split')).toMatchObject([{ tree: 'snapshot', selected: [['alpha.txt']] }]);
  expect(await app.calls('generate_commit_message')).toHaveLength(1);
  await expect(page.locator('#splitPlan')).toBeHidden();
});

test('成功通知のUndoはコミットの識別情報を渡し、次の下書きを保護する', async ({ page, app }) => {
  await page.evaluate(() => { git.receipt = { head: '12345678abc', branch: 'refs/heads/main' }; });
  await page.locator('.file-row').hover();
  await page.locator('.stage-btn').click();
  await page.locator('#commitMessage').fill('original message');
  await page.keyboard.press('Control+Enter');
  await expect(page.locator('#toastUndo')).toBeVisible();
  await page.locator('#commitMessage').fill('next');
  await page.locator('#toastUndo').click();
  await expect(page.locator('#toastMsg')).toContainText('取り消しました');
  await expect(page.locator('#commitMessage')).toHaveValue('next');
  expect(await app.calls('undo_recent_commit')).toMatchObject([{ receipt: { head: '12345678abc', branch: 'refs/heads/main' } }]);
  await expect(page.locator('#toastUndo')).toBeHidden();
});
