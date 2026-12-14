const { test: base, expect } = require('./fixture');

// 本物のメイン画面と差分画面を別ページで動かす。Tauri のイベント転送だけを
// Playwright が仲介し、ボタン操作から再描画まで両方の UI を通して検証する。
const test = base.extend({
  viewer: async ({ page, app, context }, use) => {
    const viewer = await context.newPage();
    const errors = [];
    viewer.on('pageerror', err => errors.push(err.message));
    await viewer.setViewportSize({ width: 680, height: 760 });
    await viewer.exposeFunction('sendToMain', payload => app.emit('diff-request', payload));
    await viewer.addInitScript(() => {
      window.__TAURI__ = {
        event: { listen: async (name, handler) => {
          if (name === 'diff-data') window.receiveDiff = handler;
        } },
        core: { invoke: async (cmd, args) => {
          if (cmd !== 'diff_request') throw new Error('予期しない呼び出し ' + cmd);
          return window.sendToMain(args.payload);
        } },
      };
    });
    await viewer.goto('diff.html');
    await page.exposeFunction('deliverDiff', payload => viewer.evaluate(data => window.receiveDiff({ payload: data }), payload));
    await page.evaluate(() => {
      git.history = [{
        hash: 'a123456789', shortHash: 'a123456', timestamp: 1700000000,
        author: '佐藤', subject: '名前変更', path: 'alpha.txt', oldPath: 'old/a.txt',
      }];
      git.blame = {
        commits: {
          a123456789: {
            hash: 'a123456789', shortHash: 'a123456', path: 'alpha.txt', author: '佐藤',
            previousHash: 'b123456789', previousPath: 'old/a.txt', timestamp: 1700000000, summary: '修正',
          },
          '0000000': { uncommitted: true },
        },
        lines: [
          { hash: 'a123456789', finalLine: 1, text: '<b>そのまま表示</b>' },
          { hash: 'a123456789', finalLine: 2, text: '2行目' },
          { hash: '0000000', finalLine: 3, text: '未保存の行' },
        ],
      };
    });
    await use(viewer);
    expect(errors).toEqual([]);
    await viewer.close();
  },
});

async function open(page, label = 'ファイル履歴') {
  await page.locator('.file-row').click({ button: 'right' });
  await page.locator('.ctx-menu').getByText(label, { exact: true }).click();
}

test('名前変更をまたぐ履歴から旧パスを含めて差分を開き、再取得せずに戻る', async ({ page, viewer, app }) => {
  await open(page);
  await expect(viewer.locator('.hv-rename')).toHaveText('old/a.txt → alpha.txt');
  await viewer.locator('.hv-entry').click();
  await expect(viewer.locator('#btnBackView')).toContainText('履歴に戻る');
  expect(await app.calls('get_file_commit_diff')).toEqual([{
    cmd: 'get_file_commit_diff', repoPath: '/alpha', hash: 'a123456789',
    filePath: 'alpha.txt', oldPath: 'old/a.txt',
  }]);
  await viewer.locator('#btnBackView').click();
  await expect(viewer.locator('.hv-entry')).toHaveCount(1);
  await expect(viewer.locator('#btnBackView')).toBeHidden();
  expect(await app.calls('get_file_history')).toHaveLength(1);
});

test('履歴の101件目は追加読み込みで取得し、既存行を重複させない', async ({ page, viewer, app }) => {
  await page.evaluate(() => {
    const entry = git.history[0];
    git.history = Array.from({ length: 101 }, (_, i) => ({ ...entry, hash: 'hash' + i, subject: '変更' + i }));
  });
  await open(page);
  await expect(viewer.locator('.hv-entry')).toHaveCount(100);
  await viewer.locator('[data-hv=more]').click();
  await expect(viewer.locator('.hv-entry')).toHaveCount(101);
  await expect(viewer.locator('.hv-entry').last()).toContainText('変更100');
  await expect(viewer.locator('[data-hv=more]')).toHaveCount(0);
  expect((await app.calls('get_file_history')).map(c => [c.skip, c.limit])).toEqual([[0, 100], [100, 100]]);
});

test('履歴から Blame を往復し、切り替えてもファイル全体のステージ操作は隠す', async ({ page, viewer, app }) => {
  await open(page);
  await viewer.locator('[data-to=blame]').click();
  await expect(viewer.locator('.bl-row')).toHaveCount(3);
  await expect(viewer.locator('#diffWorkActions')).toBeHidden();
  await viewer.locator('[data-to=history]').click();
  await expect(viewer.locator('.hv-entry')).toHaveCount(1);
  await expect(viewer.locator('.bl-row')).toHaveCount(0);
  expect((await app.calls('get_file_history')).map(c => c.filePath)).toEqual(['alpha.txt', 'alpha.txt']);
});

test('Blame の前リビジョンは旧パスを使い、作業ツリーに戻ると元のパスを使う', async ({ page, viewer, app }) => {
  await open(page, 'Blame');
  await viewer.locator('.bl-row').first().hover();
  await viewer.locator('.bl-prev').click();
  await expect(viewer.locator('.hv-rev')).toContainText('b123456');
  await expect(viewer.locator('.hv-path')).toHaveText('old/a.txt');
  await viewer.locator('[data-hv=blame-head]').click();
  await expect(viewer.locator('.hv-path')).toHaveText('alpha.txt');
  expect((await app.calls('get_file_blame')).map(c => [c.filePath, c.rev])).toEqual([
    ['alpha.txt', null], ['old/a.txt', 'b123456789'], ['alpha.txt', null],
  ]);
  expect(await app.calls('get_file_commit_diff')).toEqual([]);
});

test('Blame の本文と未コミット行をクリックしても差分を開かない', async ({ page, viewer, app }) => {
  await open(page, 'Blame');
  const code = viewer.locator('.bl-code').first();
  await expect(code).toHaveText('<b>そのまま表示</b>');
  await expect(code.locator('b')).toHaveCount(0);
  await code.click();
  await viewer.locator('.bl-unc .bl-gutter').click();
  // 同じコミットが続く行では作者名を繰り返さず、余白クリックは有効。
  await expect(viewer.locator('.bl-row').nth(1).locator('.bl-author')).toHaveCount(0);
  await viewer.locator('.bl-gutter').nth(1).click();
  await expect(viewer.locator('#btnBackView')).toContainText('Blame に戻る');
  expect((await app.calls('get_file_commit_diff')).map(c => c.hash)).toEqual(['a123456789']);
  await viewer.locator('#btnBackView').click();
  await expect(viewer.locator('.bl-row')).toHaveCount(3);
});

for (const [reason, result, expected] of [
  ['バイナリ', { binary: true }, 'バイナリ'],
  ['サイズ上限', { tooLarge: true }, '大きすぎる'],
  ['空ファイル', { lines: [] }, '表示できる行がありません'],
]) {
  test('Blame の' + reason + '表示から履歴に戻れる', async ({ page, viewer }) => {
    await page.evaluate(data => { git.blame = data; }, result);
    await open(page, 'Blame');
    await expect(viewer.locator('.hv-empty')).toContainText(expected);
    await viewer.locator('[data-to=history]').click();
    await expect(viewer.locator('.hv-entry')).toBeVisible();
  });
}

test('履歴の読み込みエラーを表示し、再取得したときに消す', async ({ page, viewer, app }) => {
  await app.hold('get_file_history');
  await open(page);
  await app.wait('get_file_history');
  await app.finish('get_file_history', '履歴の取得失敗');
  await expect(viewer.locator('.hv-empty')).toHaveText('履歴の取得失敗');
  await open(page);
  await expect(viewer.locator('.hv-entry')).toBeVisible();
  await expect(viewer.locator('.hv-empty')).toHaveCount(0);
});

test('通常の作業差分に戻ると履歴専用の操作が残らない', async ({ page, viewer, app }) => {
  await open(page);
  await expect(viewer.locator('.hv-entry')).toBeVisible();
  await page.locator('.file-name').click();
  await expect(viewer.locator('#btnStageToggle')).toBeVisible();
  await expect(viewer.locator('.hv-header')).toHaveCount(0);
  await expect(viewer.locator('#diffBody')).not.toHaveClass(/hv-host/);
  await viewer.locator('#btnStageToggle').click();
  await expect(viewer.locator('#btnStageToggle')).toHaveText('Unstage');
  expect(await app.calls('stage_file')).toHaveLength(1);
});
