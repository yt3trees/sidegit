const { test, expect } = require('./log-fixture');

const prs = page => page.locator('.lvm-pr');
const card = page => page.locator('.lvm-pr-card');
const byId = (page, id) => page.locator(`.lvm-pr[data-pr="${id}"]`);
const expand = (page, name) => page.locator(`.lvm-news[data-news="${name}"]`).getByRole('button').click();
const map = page => page.locator('#lvModeMap').click();
const reply = (list, extra = {}) => ({ provider: 'azure', remote: 'origin', total: list.length, more: false, prs: list, ...extra });
const pr = (id, extra = {}) => ({
  id, title: `PR ${id}`, url: `https://example.com/${id}`, author: 'A', createdAt: '2026-01-01T00:00:00Z', draft: false, source: `x/${id}`,
  target: 'main', head: 'gone', fromFork: false, conflict: false, mine: false, reviewRequested: false, mergeState: '', review: '', commits: null, checks: null, ...extra,
});

test('PR をチェック結果付きで並べ、PR のないブランチを分ける', async ({ page, log }) => {
  expect(await log.calls('pr_list')).toHaveLength(0);
  await map(page);
  await expect(prs(page)).toHaveCount(3);
  await expect(byId(page, 42)).toContainText('✓ 3/3');
  await expect(byId(page, 41)).toContainText('チェック中 2/3');
  await expect(byId(page, 38)).toContainText('1/2 失敗');
  await expect(byId(page, 42)).not.toContainText('履歴になし');
  await expect(byId(page, 41)).toContainText('履歴になし');
  await expect(page.locator('.lvm-up:not(.lvm-pr) .lvm-title')).toHaveText(['feature/merge-preview']);
});

test('カードに詳細を出し、差分、カードの順に Esc で閉じる', async ({ page, log }) => {
  await map(page);
  await byId(page, 42).getByRole('button').click();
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
  await byId(page, 41).click();
  await card(page).locator('.lv-file').click();
  await expect(page.locator('.lv-toast')).toContainText('Fetch');
  await expect(page.locator('#lvDiff')).toBeHidden();
});

test('取得に失敗しても履歴は使え、再試行で復帰する', async ({ page, log }) => {
  await log.hold('pr_list');
  await map(page);
  await log.wait('pr_list');
  await expect(page.locator('.lvm-note').first()).toContainText('読み込み中');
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
  await expect(page.locator('.lvm-note:not(.lvm-since)')).toHaveCount(0);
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
  await byId(page, 42).click();
  await log.wait('pr_detail');
  await byId(page, 41).getByRole('button').click();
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

const commit = (page, text) => page.locator('.lvm-row').filter({ hasText: text });
const anyCard = page => page.locator('.lvm-card');

test('マージ行を押すとマージ済み PR の内容を出し、差分も開ける', async ({ page, log }) => {
  await map(page);
  await expect(prs(page)).toHaveCount(3);
  await expand(page, 'main');
  await commit(page, "Merge branch 'fix/push-timeout'").click();
  await expect(card(page)).toContainText('Push と Fetch にタイムアウトを付ける');
  await expect(card(page)).toContainText('にマージ');
  await expect(card(page)).toContainText('応答がないまま待ち続けない');
  await expect(card(page).locator('dl')).toContainText('承認済み');
  await card(page).locator('.lv-file').first().click();
  await expect(page.locator('#lvDiff')).toBeVisible();
  expect((await log.calls('get_commit_file_diff')).at(-1)).toMatchObject({ hash: 'c06f2c1d77ff' });
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await expect(anyCard(page)).toHaveCount(0);
  // 2 回目は問い合わせずに出す
  await commit(page, "Merge branch 'fix/push-timeout'").click();
  await expect(card(page)).toBeVisible();
  expect(await log.calls('pr_for_commit')).toHaveLength(1);
});

test('PR でないコミットと未統合のコミットは通常のカードのまま', async ({ page, log }) => {
  await map(page);
  await expect(prs(page)).toHaveCount(3);
  await expand(page, 'main');
  await commit(page, '横スクロール').click();
  await expect.poll(async () => (await log.calls('pr_for_commit')).length).toBe(1);
  await expect(page.locator('.lvm-pr-note')).toHaveCount(0);
  await expect(anyCard(page)).toContainText('1 ファイルを変更');
  await expect(card(page)).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expand(page, 'feature/merge-preview');
  await commit(page, 'merge-tree で').click();
  await expect(anyCard(page)).toContainText('2 ファイルを変更');
  expect(await log.calls('pr_for_commit')).toHaveLength(1);
});

test('PR の確認に失敗してもコミットの内容を残し、遅れた応答は別のカードに出さない', async ({ page, log }) => {
  await map(page);
  await expect(prs(page)).toHaveCount(3);
  await expand(page, 'main');
  await log.hold('pr_for_commit');
  await commit(page, "Merge branch 'fix/push-timeout'").click();
  await log.wait('pr_for_commit');
  await log.finish('pr_for_commit', null, '接続できません');
  await expect(anyCard(page)).toContainText('PR を読み取れません: 接続できません');
  await expect(anyCard(page)).toContainText('ファイルを変更');
  await page.keyboard.press('Escape');
  await log.hold('pr_for_commit');
  await commit(page, "Merge branch 'fix/push-timeout'").click();
  await log.wait('pr_for_commit');
  await page.keyboard.press('Escape');
  await commit(page, '未コミットの変更').click();
  await log.finish('pr_for_commit');
  await page.waitForTimeout(150);
  await expect(card(page)).toHaveCount(0);
  await expect(anyCard(page)).toContainText('未コミットの変更');
});

const passed = { passed: 1, failed: 0, pending: 0, total: 1, partial: false, items: [] };
const failed = { ...passed, passed: 0, failed: 1 };
const steps = page => prs(page).evaluateAll(rows => rows.map(r => [Number(r.dataset.pr), r.dataset.section, r.querySelector('.lvm-next').textContent]));

async function showPrs(page, log, list, extra) {
  await log.hold('pr_list');
  await map(page);
  await log.wait('pr_list');
  await log.finish('pr_list', reply(list, extra));
  await expect(prs(page).first()).toBeVisible();
  await page.locator('#lvMapAll').click({ timeout: 300 }).catch(() => {});
}

test('PR を要対応の順に分け、次の一手を出す', async ({ page, log }) => {
  await showPrs(page, log, [
    pr(1, { checks: passed, mergeState: 'blocked' }),
    pr(2, { checks: passed, review: 'waiting' }),
    pr(3, { checks: { ...passed, passed: 0, pending: 1 } }),
    pr(4),
    pr(5, { checks: failed }),
    pr(6, { checks: passed, draft: true, mine: true, conflict: true }),
    pr(7, { checks: passed }),
    pr(8, { checks: passed, mine: true, review: 'approved' }),
    pr(9, { mine: true, checks: failed }),
    pr(10, { mine: true, checks: passed, review: 'changes' }),
    pr(11, { mine: true, checks: passed, conflict: true }),
    pr(12, { mine: true, checks: passed, mergeState: 'behind' }),
    pr(13, { checks: failed, reviewRequested: true }),
  ], { knowsMe: true });
  expect(await steps(page)).toEqual([
    [13, 'review', 'レビューする'],
    [9, 'fix', '失敗したチェックを直す'], [10, 'fix', '修正依頼に対応する'], [11, 'fix', '競合を解消する'], [12, 'fix', 'main を取り込む'],
    [8, 'merge', 'マージする'], [7, 'merge', 'マージする'],
    [6, 'wait', '下書き'], [1, 'wait', 'マージ条件が未達'], [2, 'wait', 'レビュー待ち'], [3, 'wait', 'チェックの完了待ち'], [4, 'wait', 'チェック未取得'], [5, 'wait', 'チェックの修正待ち'],
  ]);
  await expect(page.locator('.lvm-count.act')).toHaveText('要対応 7');
});

test('自分のアカウントがわからなければ、修正が必要な PR をまとめる', async ({ page, log }) => {
  await showPrs(page, log, [pr(1, { checks: failed })], { knowsMe: false });
  expect(await steps(page)).toEqual([[1, 'fix', '失敗したチェックを直す']]);
  await expect(page.locator('.lvm-section')).toContainText('修正が必要');
});
