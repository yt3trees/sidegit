const { test, expect, branch, menu } = require('./log-fixture');

const row = (page, text) => page.locator('.lvm-row').filter({ hasText: text });
const card = page => page.locator('.lvm-card');
const news = (page, name) => page.locator(`.lvm-news[data-news="${name}"]`);
const expand = (page, name) => news(page, name).getByRole('button').click();

test.beforeEach(async ({ page, log }) => {
  await page.locator('#lvModeMap').click();
  await expect(page.locator('.lvm-row').first()).toBeVisible();
  await expect(page.locator('.lvm-pr')).toHaveCount(3);
});

test('未統合のブランチだけを上に並べ、統合済みと幹は含めない', async ({ page, log }) => {
  await expect(page.locator('.lvm-up:not(.lvm-pr) .lvm-title')).toHaveText(['feature/merge-preview']);
  await expect(page.locator('.lvm-trunk')).toHaveText('main');
  await expect(news(page, 'fix/push-timeout')).toContainText('マージ済み');
  await expect(news(page, 'fix/push-timeout')).toContainText('120 秒のタイムアウト');
  await expand(page, 'main');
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
  await expand(page, 'main');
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
  await expand(page, 'main');
  await log.hold('lv_revision_files');
  await row(page, '横スクロール').click();
  await log.wait('lv_revision_files');
  await row(page, '横スクロール').click();
  await expect(card(page)).toHaveCount(0);
  await log.finish('lv_revision_files', []);
  await page.waitForTimeout(100);
  await expect(card(page)).toHaveCount(0);
});

test('未コミットの変更もカードで開ける', async ({ page, log }) => {
  await row(page, '未コミットの変更').click();
  await expect(card(page).locator('.lv-file')).toHaveCount(2);
  await expect(card(page)).toContainText('未コミットの変更');
});

test('ブランチの比較、右クリック、左の一覧からの移動が使える', async ({ page, log }) => {
  await expand(page, 'main');
  await expand(page, 'fix/push-timeout');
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
  await expand(page, 'main');
  await row(page, '横スクロール').click();
  await row(page, 'git check-ignore').click({ modifiers: ['Control'] });
  await row(page, 'git check-ignore').click({ button: 'right' });
  await menu(page, 'リビジョンの比較').click();
  await expect(page.locator('#lvDetail .lv-revision')).toBeVisible();
  await page.locator('#lvEndRevision').click();
  await expect(page.locator('#lvDetail')).toBeHidden();
});

test('表示中に増えたコミットを、折りたたんだ行でも開いた行でも強調する', async ({ page, log }) => {
  await expect(page.locator('.fresh')).toHaveCount(0);
  await page.evaluate(() => window.SideGitLogDemo.invoke('ctx_cherry_pick', { hash: 'c11e40c9d8dd' }));
  await page.locator('#lvReload').click();
  await expect(news(page, 'main')).toHaveClass(/fresh/);
  await expect(page.locator('.fresh')).toHaveCount(1);
  // 後から PR の一覧が届いて描き直しても、強調を保つ
  await page.waitForTimeout(400);
  await expect(news(page, 'main')).toHaveClass(/fresh/);
  await expand(page, 'main');
  await expect(page.locator('.lvm-row.fresh')).toHaveCount(1);
});

test('確認済みにした行は薄く残し、増えた分と分けてリポジトリごとに出す', async ({ page, log }) => {
  await expect(page.locator('.lvm-since')).toContainText('直近 7 日の動き');
  await page.locator('#lvMapSeen').click();
  await expect(page.locator('.lvm-news:not(.done)')).toHaveCount(0);
  await expect(page.locator('.lvm-none')).toBeVisible();
  await expect(page.locator('.lvm-since')).toContainText('0 コミット');
  await expect(page.locator('.lvm-seen')).toContainText('ここまで確認済み');
  await expect(news(page, 'seen:main')).toHaveClass(/done/);
  // 確認済みの行も開いて中身を見られる
  await expand(page, 'seen:main');
  await row(page, '横スクロール').click();
  await expect(card(page)).toContainText('1 ファイルを変更');
  await page.keyboard.press('Escape');
  await expect(page.locator('#lvMapSeen')).toHaveCount(0);
  await expect(row(page, '未コミットの変更')).toBeVisible();
  await page.evaluate(() => window.SideGitLogDemo.invoke('ctx_cherry_pick', { hash: 'c11e40c9d8dd' }));
  await page.locator('#lvReload').click();
  await expect(page.locator('.lvm-news:not(.done)')).toHaveCount(1);
  await expect(news(page, 'main')).toContainText('1 コミット');
  await expect(news(page, 'seen:main')).toBeVisible();
  await expect(page.locator('.lvm-since')).toContainText('前回の確認');
  await log.open('/beta');
  await expect(page.locator('.lvm-since')).toContainText('直近 7 日の動き');
  await log.open('/alpha');
  await expect(page.locator('.lvm-since')).toContainText('前回の確認');
  await expect(page.locator('.lvm-news:not(.done)')).toHaveCount(1);
});

test('確認済みを元に戻すと、1つ前の確認の時点に戻る', async ({ page, log }) => {
  await page.locator('#lvMapSeen').click();
  await page.evaluate(() => window.SideGitLogDemo.invoke('ctx_cherry_pick', { hash: 'c11e40c9d8dd' }));
  await page.locator('#lvReload').click();
  await expect(news(page, 'main')).toContainText('1 コミット');
  await page.locator('#lvMapSeen').click();
  await expect(news(page, 'main')).toHaveCount(0);
  await page.locator('#lvMapUnseen').click();
  await expect(news(page, 'main')).toContainText('1 コミット');
  await page.locator('#lvMapUnseen').click();
  await expect(page.locator('.lvm-since')).toContainText('直近 7 日の動き');
  await expect(page.locator('.lvm-seen')).toHaveCount(0);
  await expect(page.locator('.lvm-news.done')).toHaveCount(0);
});

test('マップに出ていないコミットへの移動と Ctrl+F は履歴で開く', async ({ page, log }) => {
  await expect(page.locator('#lvSearch')).toBeDisabled();
  await branch(page, 'fix/push-timeout').click();
  await expect(page.locator('#lvModeHistory')).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('.lv-row.sel')).toContainText('120 秒のタイムアウト');
  await expect(page.locator('.lv-row.sel')).toBeInViewport();
  await page.locator('#lvModeMap').click();
  await page.locator('#lvMapHistory').click();
  await expect(page.locator('.lv-thead')).toBeVisible();
  await page.locator('#lvModeMap').click();
  await page.keyboard.press('Control+f');
  await expect(page.locator('#lvModeHistory')).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('#lvSearch')).toBeFocused();
});

test('内容が少なくても、一覧とマップがウィンドウの下端まで届く', async ({ page, log }) => {
  await page.setViewportSize({ width: 1280, height: 1200 });
  const bottom = () => page.locator('.lv-main').evaluate(el => el.getBoundingClientRect().bottom);
  await expect.poll(bottom).toBe(1200);
  await page.locator('#lvModeHistory').click();
  await expect.poll(bottom).toBe(1200);
});

test('確認済みにした後も、線の丸と行の高さが揃う', async ({ page, log }) => {
  const gaps = () => page.evaluate(() => {
    const rows = [...document.querySelectorAll('.lvm-news')].map(el => { const r = el.getBoundingClientRect(); return r.top + r.height / 2; });
    const dots = [...document.querySelectorAll('.lvm-graph circle[r="11"]')].map(el => { const r = el.getBoundingClientRect(); return r.top + r.height / 2; });
    return rows.length && rows.length === dots.length ? Math.max(...rows.map((y, i) => Math.abs(y - dots[i]))) : Infinity;
  });
  await expect.poll(gaps).toBeLessThan(2);
  await page.locator('#lvMapSeen').click();
  await expect(page.locator('.lvm-none')).toBeVisible();
  await expect.poll(gaps).toBeLessThan(2);
});
