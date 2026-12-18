const { test, expect } = require('./fixture');

for (const [scenario, reason] of [['listen-error', '通知登録失敗'], ['late', '初回の状態取得後に収納']]) {
  test(`起動時に右端のタブを復元できる（${reason}）`, async ({ page, app }) => {
    await page.evaluate(value => sessionStorage.setItem('dockStartup', value), scenario);
    await page.setViewportSize({ width: 46, height: 168 });
    await page.reload();
    await expect(page.locator('#dockHandle')).toBeVisible();
    await expect(page.locator('.app')).toBeHidden();
    await page.locator('#dockHandle').click();
    await expect(page.locator('body')).not.toHaveClass(/is-docked/);
    expect((await app.calls('set_window_docked')).map(c => c.docked)).toEqual([false]);
  });
}

test('起動時に通常幅のまま未確定状態が返っても確定後にタブを復元できる', async ({ page, app }) => {
  await page.evaluate(() => sessionStorage.setItem('dockStartup', 'unresolved-wide'));
  await page.setViewportSize({ width: 368, height: 760 });
  await page.reload();
  await expect(page.locator('#dockHandle')).toBeVisible();
  await expect(page.locator('.app')).toBeHidden();
  await page.locator('#dockHandle').click();
  await expect(page.locator('body')).not.toHaveClass(/is-docked/);
  expect((await app.calls('set_window_docked')).map(c => c.docked)).toEqual([false]);
});

test('起動完了後にウィンドウがタブ幅へ縮んだ場合もタブ表示へ追従する', async ({ page, app }) => {
  await page.evaluate(() => sessionStorage.setItem('dockStartup', 'resize-late'));
  await page.setViewportSize({ width: 368, height: 760 });
  await page.reload();
  await expect(page.locator('.app')).toBeVisible();
  await page.setViewportSize({ width: 46, height: 168 });
  await expect(page.locator('#dockHandle')).toBeVisible();
  await expect(page.locator('.app')).toBeHidden();
  await page.locator('#dockHandle').click();
  await expect(page.locator('body')).not.toHaveClass(/is-docked/);
  expect((await app.calls('set_window_docked')).map(c => c.docked)).toEqual([false]);
});

// OS 側のウィンドウ位置は検証できないので、表示と Tauri への要求が一致するかを見る。
test('最前面固定を解除して再起動すると設定を復元し、再度固定できる', async ({ page, app }) => {
  const pin = page.locator('#btnPin');
  await expect(pin).toHaveAttribute('aria-pressed', 'true');
  await pin.click();
  await expect(pin).toHaveAttribute('aria-pressed', 'false');
  await page.reload();
  await expect(page.locator('#branchName')).toHaveText('main');
  await expect(pin).toHaveAttribute('aria-pressed', 'false');
  await pin.click();
  await expect(pin).toHaveAttribute('aria-pressed', 'true');
  expect((await app.calls('set_always_on_top')).map(c => c.pinned)).toEqual([false, true]);
});

test('ドックへ収納してハンドルから戻った後もリポジトリを選べる', async ({ page, app }) => {
  await page.locator('#btnDock').click();
  await expect(page.locator('body')).toHaveClass(/is-docked/);
  await page.locator('#dockHandle').click();
  await expect(page.locator('body')).not.toHaveClass(/is-docked/);
  await app.select('beta');
  expect((await app.calls('set_window_docked')).map(c => c.docked)).toEqual([true, false]);
});

test('差分ボタンは開閉結果に合わせて選択表示を切り替える', async ({ page, app }) => {
  const toggle = page.locator('#btnToggleDiff');
  await toggle.click();
  await expect(toggle).toHaveClass(/active/);
  await toggle.click();
  await expect(toggle).not.toHaveClass(/active/);
  expect(await app.calls('toggle_diff_window')).toHaveLength(2);
});

test('パレットの検索を中断して開き直し、Enter でリポジトリを切り替える', async ({ page, app }) => {
  const input = page.locator('#paletteInput');
  await page.keyboard.press('Control+k');
  await input.fill('alpha');
  await input.press('Escape');
  await expect(input).toBeHidden();
  await page.keyboard.press('Control+k');
  await expect(input).toHaveValue('');
  await input.fill('beta');
  await input.press('Enter');
  await expect(input).toBeHidden();
  await expect(page.locator('#repoName')).toHaveText('beta');
  await expect(page.locator('#branchName')).toHaveText('dev');
});
