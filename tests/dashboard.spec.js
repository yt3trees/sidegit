const { test, expect } = require('./fixture');

const repo = (page, name) => page.locator('[data-status-path="/' + name + '"]');

test('リポジトリの変更・先行・遅れとトレイの集計を区別する', async ({ page, app }) => {
  // トレイはコミット数の合計ではなく、該当するリポジトリ数を示す。
  await page.evaluate(() => {
    Object.assign(git.statuses['/alpha'], { ahead: 7, behind: 3 });
    Object.assign(git.statuses['/beta'], { ahead: 0, behind: 0, changes: [] });
  });
  await page.locator('#btnRepoPicker').click();
  await expect(repo(page, 'alpha').locator('.dash-pill')).toHaveText(['変更 1', '↑7', '↓3']);
  await expect(repo(page, 'beta').locator('.dash-pill')).toHaveText(['クリーン']);
  expect((await app.calls('set_tray_summary')).at(-1).text)
    .toBe('SideGit — 未コミット 1 リポジトリ / 未Push 1 / 取込待ち 1');
});

test('アクセスできないリポジトリを一括 Fetch の対象から外す', async ({ page, app }) => {
  await page.evaluate(() => { git.statuses['/beta'].error = '移動済み'; });
  await page.locator('#btnRepoPicker').click();
  await expect(repo(page, 'beta').locator('.error')).toHaveAttribute('title', '移動済み');
  await page.locator('#btnFetchAllRepos').click();
  await expect(page.locator('#toastMsg')).toContainText('1 件');
  expect((await app.calls('fetch_repo')).map(c => c.repoPath)).toEqual(['/alpha']);
});

test('一括 Fetch 中に一覧を開き直しても再実行を防ぎ、失敗した次のリポジトリも取得する', async ({ page, app }) => {
  const picker = page.locator('#btnRepoPicker');
  const all = page.locator('#btnFetchAllRepos');
  await picker.click();
  await app.hold('fetch_repo');
  await all.click();
  await app.wait('fetch_repo');
  await picker.click();
  await picker.click();
  await expect(all).toBeDisabled();
  await app.finish('fetch_repo', 'offline');
  await expect(all).toBeEnabled();
  await expect(page.locator('#toast')).toHaveClass(/\berror\b/);
  await expect(page.locator('#toastMsg')).toContainText('1 件');
  await expect(page.locator('#toastMsg')).toContainText('1 件失敗');
  expect((await app.calls('fetch_repo')).map(c => c.repoPath)).toEqual(['/alpha', '/beta']);
});

test('一括 Fetch で全リポジトリが失敗したら成功ではなくエラー通知を出す', async ({ page, app }) => {
  await page.locator('#btnRepoPicker').click();
  await app.hold('fetch_repo');
  await page.locator('#btnFetchAllRepos').click();
  await app.wait('fetch_repo');
  await app.hold('fetch_repo');
  await app.finish('fetch_repo', 'offline-1');
  await app.wait('fetch_repo');
  await app.finish('fetch_repo', 'offline-2');
  await expect(page.locator('#toast')).toHaveClass(/\berror\b/);
  await expect(page.locator('#toast')).not.toHaveClass(/\bsuccess\b/);
  await expect(page.locator('#toastMsg')).toContainText('2 件のリポジトリの fetch に失敗しました');
});

for (const scenario of ['増加', '減少', '追跡先変更', '通知オフ']) {
  test('新規コミット通知・' + scenario, async ({ page, app }) => {
    // 前回の追跡先と件数を確定してから応答を変え、初回取得による誤通知も検出する。
    if (scenario === '通知オフ') {
      await page.locator('#btnMenu').click();
      await page.locator('#menuNotify').click();
      await expect(page.locator('#menuNotify')).toHaveAttribute('aria-checked', 'false');
      await page.keyboard.press('Escape');
    }
    await page.locator('#btnRepoPicker').click();
    await expect(repo(page, 'alpha').locator('.behind')).toHaveText('↓2');
    expect(await app.calls('notify_new_commits')).toEqual([]);
    await page.evaluate(scenario => {
      const status = git.statuses['/alpha'];
      status.behind = scenario === '減少' ? 1 : 5;
      if (scenario === '追跡先変更') status.upstream = 'origin/next';
    }, scenario);
    await page.locator('#btnFetchAllRepos').click();
    await expect(page.locator('#toastMsg')).toContainText('2 件');
    expect(await app.calls('notify_new_commits')).toEqual(scenario === '増加' ? [{
      cmd: 'notify_new_commits', title: 'SideGit', body: 'alpha: origin/main に新しいコミットが 3 件',
    }] : []);
  });
}

test('自動 Fetch は指定時間を過ぎたとき開いている対象だけ再取得し、オフで停止する', async ({ page, app }) => {
  // タイマーを登録する前に仮想時計に切り替え、実時間で数十分待つ必要をなくす。
  await page.clock.install();
  await page.reload();
  await expect(page.locator('#branchName')).toHaveText('main');
  await page.locator('#btnMenu').click();
  await page.locator('[data-bg-fetch="15"]').click();
  await expect(page.locator('[data-bg-fetch="15"]')).toHaveAttribute('aria-checked', 'true');
  await expect.poll(() => app.calls('fetch_repo')).toHaveLength(1);
  await page.clock.fastForward('14:00');
  expect(await app.calls('fetch_repo')).toHaveLength(1);
  await page.clock.fastForward('01:00');
  await expect.poll(() => app.calls('fetch_repo')).toHaveLength(2);
  await page.locator('[data-bg-fetch="0"]').click();
  await page.clock.fastForward('30:00');
  expect((await app.calls('fetch_repo')).map(c => c.repoPath)).toEqual(['/alpha', '/alpha']);
});
