const { test, expect } = require('./log-fixture');

const prs = page => page.locator('.lvm-pr');
const card = page => page.locator('.lvm-pr-card');
const map = page => page.locator('#lvModeMap').click();
const reply = (list, extra = {}) => ({ provider: 'azure', remote: 'origin', total: list.length, more: false, prs: list, ...extra });
const pr = (id, extra = {}) => ({
  id, title: `PR ${id}`, url: `https://example.com/${id}`, author: 'A', createdAt: '2026-01-01T00:00:00Z', draft: false, source: `x/${id}`,
  target: 'main', head: 'gone', fromFork: false, conflict: false, review: '', commits: null, checks: null, ...extra,
});

test('PR をチェック結果付きで並べ、PR のないブランチを分ける', async ({ page, log }) => {
  expect(await log.calls('pr_list')).toHaveLength(0);
  await map(page);
  await expect(prs(page)).toHaveCount(3);
  await expect(prs(page).nth(0)).toContainText('✓ 3/3');
  await expect(prs(page).nth(1)).toContainText('チェック中 2/3');
  await expect(prs(page).nth(2)).toContainText('1/2 失敗');
  await expect(prs(page).nth(0)).not.toContainText('履歴になし');
  await expect(prs(page).nth(1)).toContainText('履歴になし');
  await expect(page.locator('.lvm-up:not(.lvm-pr) .lvm-title')).toHaveText(['feature/merge-preview']);
});

test('カードに詳細を出し、差分、カードの順に Esc で閉じる', async ({ page, log }) => {
  await map(page);
  await prs(page).nth(0).getByRole('button').click();
  await expect(card(page)).toContainText('プレビュー用の PR の説明');
  await expect(card(page).locator('dl')).toContainText('承認済み');
  await card(page).locator('.lv-file').first().click();
  await expect(page.locator('#lvDiff')).toBeVisible();
  expect((await log.calls('lv_compare_file_diff')).at(-1)).toMatchObject({ base: 'refs/remotes/origin/main', compare: 'c03b2d4e10aa' });
  await page.keyboard.press('Escape');
  await expect(card(page)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(card(page)).toHaveCount(0);
  expect(await log.calls('hide_log_window')).toHaveLength(0);
});

test('手元にない PR のファイルは差分を開かず理由を伝える', async ({ page, log }) => {
  await map(page);
  await prs(page).nth(1).click();
  await card(page).locator('.lv-file').click();
  await expect(page.locator('.lv-toast')).toContainText('Fetch');
  await expect(page.locator('#lvDiff')).toBeHidden();
});

test('取得に失敗しても履歴は使え、再試行で復帰する', async ({ page, log }) => {
  await log.hold('pr_list');
  await map(page);
  await log.wait('pr_list');
  await expect(page.locator('.lvm-note')).toContainText('読み込み中');
  await log.finish('pr_list', null, '<b>サインインが必要です</b>');
  await expect(page.locator('.lvm-note .bad')).toContainText('<b>サインインが必要です</b>');
  await expect(page.locator('.lvm-up .lvm-title')).toHaveText(['feature/log-view', 'feature/merge-preview']);
  await page.locator('#lvPrRetry').click();
  await expect(prs(page)).toHaveCount(3);
  await expect(page.locator('#lvPrRetry')).toHaveCount(0);
});

test('対応するリモートがなければ PR の見出しを出さない', async ({ page, log }) => {
  await log.hold('pr_list');
  await map(page);
  await log.wait('pr_list');
  await log.finish('pr_list', reply([], { provider: '' }));
  await expect(page.locator('.lvm-note')).toHaveCount(0);
  await expect(page.locator('.lvm-head h3')).toContainText('main にまだ入っていないブランチ');
});

test('リポジトリを切り替えた後に届いた一覧と詳細を捨てる', async ({ page, log }) => {
  await log.hold('pr_list');
  await map(page);
  await log.wait('pr_list');
  await log.open('/beta');
  await expect(prs(page)).toHaveCount(3);
  await log.finish('pr_list', reply([pr(9)]));
  await page.waitForTimeout(100);
  await expect(prs(page)).toHaveCount(3);
  await log.hold('pr_detail');
  await prs(page).nth(0).click();
  await log.wait('pr_detail');
  await prs(page).nth(1).getByRole('button').click();
  await expect(card(page)).toHaveAttribute('aria-label', 'PR #41');
  await expect(card(page)).toContainText('ui/style.css');
  await log.finish('pr_detail', { body: '古い応答', files: [], filesTotal: 0, commits: 1, checks: null, notes: [] });
  await page.waitForTimeout(100);
  await expect(card(page)).not.toContainText('古い応答');
});

test('多い PR は 6 件に絞り、未取得のチェックを成功に見せない', async ({ page, log }) => {
  await log.hold('pr_list');
  await map(page);
  await log.wait('pr_list');
  await log.finish('pr_list', reply(Array.from({ length: 8 }, (_, i) => pr(i + 1)), { more: true }));
  await expect(prs(page)).toHaveCount(6);
  await expect(page.locator('.lvm-head .lvm-count')).toHaveText('8+');
  await expect(page.locator('.lvm-pr .lvm-checks')).toHaveCount(0);
  await page.locator('#lvMapAll').click();
  await expect(prs(page)).toHaveCount(8);
});

test('ファイル監視では問い合わせを繰り返さず、再読み込みと Fetch で取り直す', async ({ page, log }) => {
  await map(page);
  await expect(prs(page)).toHaveCount(3);
  const count = async () => (await log.calls('pr_list')).length;
  const first = await count();
  await log.emit('repo-changed', {});
  await page.waitForTimeout(700);
  expect(await count()).toBe(first);
  await page.keyboard.press('F5');
  await expect.poll(count).toBe(first + 1);
  await expect(prs(page)).toHaveCount(3);
  await page.locator('#lvFetch').click();
  await expect.poll(count).toBeGreaterThan(first + 1);
});
