const { test, expect } = require('./fixture');

function hit(hash, subject) {
  return { hash, shortHash: hash.slice(0, 7), subject, author: 'dev', timestamp: 1700000000 };
}

test.beforeEach(async ({ page, app }) => {
  // ページ外のコミットを返し、画面上だけの暫定フィルターでは通らないようにする。
  await page.evaluate(data => { git.search = data; }, {
    first: { hits: [hit('1111111111', '遅い結果')] },
    second: { hits: [hit('2222222222', '新しい結果'), hit('3333333333', '別の結果')] },
    more: { hits: [hit('4444444444', '最初のページ')], hasMore: true },
    '<tag>': { hits: [hit('5555555555', 'fix <tag> & <b>本文</b>')] },
  });
  await page.keyboard.press('Control+f');
  await expect(page.locator('#logSearch')).toBeFocused();
});

test('空白を含む作者・パスと日付・ブランチを区別して渡す', async ({ page, app }) => {
  await page.locator('#logSearch').fill('fix author:"A B" path:"src/a b" after:2025-01-01 before:2026-01-01 branch:feature/a');
  await expect.poll(() => app.calls('search_commits')).toEqual([{
    cmd: 'search_commits', repoPath: '/alpha', text: 'fix', author: 'A B', path: 'src/a b',
    after: '2025-01-01', before: '2026-01-01', refname: 'feature/a', limit: 300,
  }]);
});

test('別の検索結果を表示した後で古い応答が届いても順番を戻さない', async ({ page, app }) => {
  await app.hold('search_commits');
  await page.locator('#logSearch').fill('first');
  await app.wait('search_commits');
  await page.locator('#logSearch').fill('second');
  await expect(page.locator('.commit-subject')).toHaveText(['新しい結果', '別の結果']);
  await app.finish('search_commits');
  await expect(page.locator('.commit-subject')).toHaveText(['新しい結果', '別の結果']);
});

for (const action of ['Esc', 'リポジトリ切替']) {
  test('検索中の' + action + 'で入力と検索結果をリセットする', async ({ page, app }) => {
    await app.hold('search_commits');
    await page.locator('#logSearch').fill('first');
    await app.wait('search_commits');
    if (action === 'Esc') await page.keyboard.press('Escape');
    else await app.select('beta');
    await app.finish('search_commits');
    await expect(page.locator('#logSearch')).toHaveValue('');
    await expect(page.locator('.commit-subject')).toHaveText('前の件名');
    await expect(page.locator('.search-loading')).toBeHidden();
    expect(await app.calls('set_window_docked')).toEqual([]);
  });
}

test('検索結果を矢印で選択し Enter で該当するコミットだけ展開する', async ({ page, app }) => {
  await page.locator('#logSearch').fill('second');
  await expect(page.locator('.commit-row')).toHaveCount(2);
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await expect(page.locator('.search-sel')).toContainText('別の結果');
  await page.keyboard.press('Enter');
  await expect(page.locator('.commit-row.expanded')).toContainText('別の結果');
  expect((await app.calls('get_commit_files')).map(c => c.hash)).toEqual(['3333333333']);
});

test('追加検索では上限を増やし、別の検索では初期値に戻す', async ({ page, app }) => {
  const input = page.locator('#logSearch');
  await input.fill('more');
  await expect(page.locator('.search-count')).toContainText('以上');
  await page.evaluate(() => { git.search.more.hasMore = false; });
  await page.locator('#graphList .load-more').click();
  await expect(page.locator('#graphList .load-more')).toHaveCount(0);
  await input.fill('second');
  await expect(page.locator('.commit-row')).toHaveCount(2);
  expect((await app.calls('search_commits')).map(c => c.limit)).toEqual([300, 600, 300]);
});

test('検索結果が空でも検索中の表示を終了する', async ({ page, app }) => {
  await app.hold('search_commits');
  await page.locator('#logSearch').fill('missing');
  await app.wait('search_commits');
  await expect(page.locator('.search-loading')).toBeVisible();
  await app.finish('search_commits');
  await expect(page.locator('.search-count')).toHaveText('0 件');
  await expect(page.locator('.search-loading')).toBeHidden();
  await expect(page.locator('#graphList')).toContainText('一致するコミットはありません');
});

test('検索失敗後に次の検索でエラーを消す', async ({ page, app }) => {
  await app.hold('search_commits');
  await page.locator('#logSearch').fill('first');
  await app.wait('search_commits');
  await app.finish('search_commits', '検索失敗\n詳細');
  await expect(page.locator('.search-err')).toHaveText('検索失敗');
  await page.locator('#logSearch').fill('second');
  await expect(page.locator('.commit-row')).toHaveCount(2);
  await expect(page.locator('.search-err')).toHaveCount(0);
});

test('HTML に似た検索語と件名を文字列として強調表示する', async ({ page }) => {
  await page.locator('#logSearch').fill('<tag>');
  const subject = page.locator('.commit-subject');
  await expect(subject).toHaveText('fix <tag> & <b>本文</b>');
  await expect(subject.locator('b, tag')).toHaveCount(0);
  await expect(subject.locator('mark')).toHaveText('<tag>');
});
