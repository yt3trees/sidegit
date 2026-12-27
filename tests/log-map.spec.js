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

test('統合先を開くと、マージ済みのブランチをマージと分岐元のコミットにつなぐ', async ({ page, log }) => {
  await expand(page, 'main');
  const order = await page.locator('.lvm-row[data-hash], .lvm-news').evaluateAll(els => els.map(el => el.dataset.hash || el.dataset.news));
  expect(order[order.indexOf('c06f2c1d77ff') + 1]).toBe('fix/push-timeout');
  // 線の両端が、マージの丸と分岐元の丸の中心に重なる
  const gap = (attr, hash, end) => page.evaluate(([attr, hash, end]) => {
    const path = document.querySelector(`.lvm-graph path[${attr}]`);
    const row = document.querySelector(`.lvm-row[data-hash="${hash}"]`).getBoundingClientRect();
    const p = path.getPointAtLength(end ? path.getTotalLength() : 0);
    const at = new DOMPoint(p.x, p.y).matrixTransform(path.getScreenCTM());
    const y = row.top + row.height / 2;
    const dot = [...document.querySelectorAll('.lvm-graph circle')].map(c => c.getBoundingClientRect())
      .find(c => Math.abs(c.left + c.width / 2 - at.x) < 1 && Math.abs(c.top + c.height / 2 - at.y) < 1);
    return dot ? Math.abs(y - at.y) : Infinity;
  }, [attr, hash, end]);
  const linked = async () => {
    await expect.poll(() => gap('data-merge="c09d2f6a1822"', 'c06f2c1d77ff', false)).toBeLessThan(2);
    await expect.poll(() => gap('data-fork="c10e3b8f4544"', 'c10e3b8f4544', true)).toBeLessThan(2);
  };
  await linked();
  await expand(page, 'fix/push-timeout');
  await expect(row(page, '認証プロンプトを無効化')).toBeVisible();
  await linked();
  // 確認済みの側でも同じようにつながる
  await page.locator('#lvMapSeen').click();
  await expect(page.locator('.lvm-none')).toBeVisible();
  await expand(page, 'seen:main');
  await linked();
});

test('枝分かれが入り組んでいても、分岐元と違うコミットへ線をつながない', async ({ page, log }) => {
  const result = await page.evaluate(() => {
    const now = new Date();
    const build = (rows, tips, head) => {
      const list = rows.map(([hash, ...parents], i) => ({ hash, parents, subject: hash, author: 'A', timestamp: Math.floor(now / 1000) - i * 60 }));
      const refs = Object.entries(tips).map(([name, target]) => ({ name, kind: 'local', target }));
      const args = { list, refs, head: tips[head], headBranch: head, now };
      const keys = SideGitLogMap.build(args).lines.filter(l => l.key).map(l => l.key);
      const m = SideGitLogMap.build({ ...args, expanded: new Set(keys) });
      const of = name => m.lines.find(l => l.kind === 'news' && l.b.name === name).b;
      return { order: m.lines.filter(l => l.kind === 'commit').map(l => l.hash).join(' '), of };
    };
    // 作業中のブランチがすでにマージされている
    const active = build([['WT', 'f1'], ['m2', 'm1', 'f1'], ['f1', 'm1'], ['m1']], { main: 'm2', feat: 'f1' }, 'feat');
    // 同じブランチを 2 回マージしている
    const twice = build([['m3', 'm2', 'f2'], ['f2', 'f1'], ['m2', 'm1', 'f1'], ['f1', 'm1'], ['m1']], { main: 'm3', feat: 'f2' }, 'main');
    // 互いに取り込み合っていて、分岐元を下に置けない
    const mutual = build([['b2', 'b1', 'a2'], ['a2', 'a1', 'b1'], ['b1', 'a1'], ['a1', 'm1'], ['m1']], { main: 'm1', a: 'a2', b: 'b2' }, 'main');
    return {
      active: [active.order, active.of('feat').merge?.hash, active.of('feat').fork?.hash],
      twice: [twice.order, twice.of('feat').merge?.hash, twice.of('feat').fork?.hash],
      mutual: ['a', 'b'].map(n => mutual.of(n)).map(b => b.fork ? b.fork.hash : b.loose),
    };
  });
  expect(result.active).toEqual(['WT m2 f1 m1', 'm2', 'm1']);
  expect(result.twice).toEqual(['m3 m2 f2 f1 m1', 'm3', 'm1']);
  expect(result.mutual).toEqual(['m1', 'a1']);
});

test('マップカードのエラー表示は HTML/style をエスケープしてそのまま表示する', async ({ page, log }) => {
  await expand(page, 'main');
  await log.hold('get_commit_detail');
  await row(page, '横スクロール').click();
  await log.wait('get_commit_detail');
  await log.finish('get_commit_detail', undefined, '<style>body{display:none}</style><img src=x>取得失敗');
  await expect(card(page).locator('.lvm-card-total')).toContainText('<style>body{display:none}</style>');
  await expect(card(page).locator('style')).toHaveCount(0);
  await expect(card(page).locator('img')).toHaveCount(0);
});
