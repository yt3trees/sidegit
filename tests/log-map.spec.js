const { test, expect, branch, menu } = require('./log-fixture');

const row = (page, text) => page.locator('.lvm-row').filter({ hasText: text });
const card = page => page.locator('.lvm-card');

test.beforeEach(async ({ page, log }) => {
  await page.locator('#lvModeMap').click();
  await expect(page.locator('.lvm-row').first()).toBeVisible();
  await expect(page.locator('.lvm-pr')).toHaveCount(3);
});

test('未統合のブランチだけを上に並べ、統合済みと幹は含めない', async ({ page, log }) => {
  await expect(page.locator('.lvm-up:not(.lvm-pr) .lvm-title')).toHaveText(['feature/merge-preview']);
  await expect(page.locator('.lvm-trunk')).toHaveText('main');
  await expect(row(page, '120 秒のタイムアウト').locator('.lvm-chip')).toHaveText('fix/push-timeout');
  await expect(row(page, '取得失敗を画面に')).toContainText('未Push');
  await expect(row(page, '横スクロール')).not.toContainText('未Push');
});

test('マップは新しい順、履歴に戻すとブランチ順で読み直す', async ({ page, log }) => {
  await expect.poll(async () => (await log.calls('lv_get_log')).at(-1).dateOrder).toBe(true);
  await page.locator('#lvModeHistory').click();
  await expect.poll(async () => (await log.calls('lv_get_log')).at(-1).dateOrder).toBe(false);
  await expect(page.locator('.lv-thead')).toBeVisible();
  await expect(page.locator('#lvDetail')).toBeVisible();
});

test('カードに行数を出し、差分、カードの順に Esc で閉じる', async ({ page, log }) => {
  await row(page, '横スクロール').click();
  await expect(card(page)).toContainText('1 ファイルを変更 +7 −2');
  await card(page).locator('.lv-file').click();
  await expect(page.locator('#lvDiff')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('#lvDiff')).toBeHidden();
  await expect(card(page)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(card(page)).toHaveCount(0);
  await expect(page.locator('.lvm-row.sel')).toHaveCount(0);
  expect(await log.calls('hide_log_window')).toHaveLength(0);
});

test('同じ行をもう一度押すと閉じ、遅れた応答でカードが戻らない', async ({ page, log }) => {
  await log.hold('lv_revision_files');
  await row(page, '横スクロール').click();
  await log.wait('lv_revision_files');
  await row(page, '横スクロール').click();
  await expect(card(page)).toHaveCount(0);
  await log.finish('lv_revision_files', []);
  await page.waitForTimeout(100);
  await expect(card(page)).toHaveCount(0);
});

test('最初のコミットと未コミットの変更もカードで開ける', async ({ page, log }) => {
  await row(page, 'initial commit').click();
  await expect(card(page).locator('.lv-file')).toHaveCount(2);
  await row(page, '未コミットの変更').click();
  await expect(card(page).locator('.lv-file')).toHaveCount(2);
  await expect(card(page)).toContainText('未コミットの変更');
});

test('ブランチの比較、右クリック、左の一覧からの移動が使える', async ({ page, log }) => {
  await branch(page, 'fix/push-timeout').click();
  await expect(page.locator('#lvModeMap')).toHaveAttribute('aria-selected', 'true');
  await expect(row(page, '120 秒のタイムアウト')).toHaveClass(/sel/);
  await page.keyboard.press('Escape'); // 開いたカードが下の行に重なるため閉じる
  await row(page, '横スクロール').click({ button: 'right' });
  await expect(menu(page, 'チェリーピック')).toBeVisible();
  await page.keyboard.press('Escape');
  await page.locator('.lvm-up:not(.lvm-pr)').getByRole('button').click();
  await expect(page.locator('#lvBase')).toHaveValue('main');
  await expect(page.locator('#lvCmp')).toHaveValue('feature/merge-preview');
});

test('2 件を選んだ比較は下段に出し、終えると下段を隠す', async ({ page, log }) => {
  await expect(page.locator('#lvDetail')).toBeHidden();
  await row(page, '横スクロール').click();
  await row(page, 'git check-ignore').click({ modifiers: ['Control'] });
  await row(page, 'git check-ignore').click({ button: 'right' });
  await menu(page, 'リビジョンの比較').click();
  await expect(page.locator('#lvDetail .lv-revision')).toBeVisible();
  await page.locator('#lvEndRevision').click();
  await expect(page.locator('#lvDetail')).toBeHidden();
});

test('検索は一致しない行を薄くし、表示中に増えたコミットを強調する', async ({ page, log }) => {
  await page.locator('#lvSearch').fill('initial commit');
  await expect(page.locator('.lvm-row:not(.dim)')).toHaveCount(1);
  await page.locator('#lvSearch').fill('');
  await expect(page.locator('.lvm-row.fresh')).toHaveCount(0);
  await page.evaluate(() => window.SideGitLogDemo.invoke('ctx_cherry_pick', { hash: 'c11e40c9d8dd' }));
  await page.locator('#lvReload').click();
  await expect(page.locator('.lvm-row.fresh')).toHaveCount(1);
  // 後から PR の一覧が届いて描き直しても、強調を保つ
  await page.waitForTimeout(400);
  await expect(page.locator('.lvm-row.fresh')).toHaveCount(1);
});
