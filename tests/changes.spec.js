const { test, expect } = require('./fixture');

test('コミット欄は10行まで伸び、空にすると元の高さに戻る', async ({ page, app }) => {
  const input = page.locator('#commitMessage');
  const height = () => input.evaluate(el => el.clientHeight);
  const initial = await height();
  await input.fill('一行目\n二行目');
  await input.press('Enter');
  const three = await height();
  expect(three).toBeGreaterThan(initial);
  await input.fill('行\n'.repeat(9) + '末尾');
  const ten = await height();
  expect(ten).toBeGreaterThan(three);
  expect(await input.evaluate(el => el.scrollHeight)).toBeLessThanOrEqual(ten + 1);
  await input.press('Enter');
  expect(await height()).toBe(ten);
  expect(await input.evaluate(el => el.scrollHeight)).toBeGreaterThan(ten);
  await input.fill('');
  expect(await height()).toBe(initial);
});

async function stage(page) {
  await page.locator('.file-row').hover();
  await page.locator('.stage-btn').click();
  await expect(page.locator('.file-row.staged')).toBeVisible();
}

test('行内の＋と−はステージだけを変更し、親行の差分表示を呼ばない', async ({ page, app }) => {
  await stage(page);
  await page.locator('.file-row').hover();
  await page.locator('.stage-btn').click();
  await expect(page.locator('.file-row[data-group="u"]')).toBeVisible();
  for (const cmd of ['stage_file', 'unstage_file']) {
    expect(await app.calls(cmd)).toEqual([{ cmd, repoPath: '/alpha', filePath: 'alpha.txt' }]);
  }
  expect(await app.calls('get_working_diff')).toEqual([]);
});

test('同じファイルでもステージ前後で差分の取得対象が変わる', async ({ page, app }) => {
  await page.locator('.file-name').click();
  await stage(page);
  await page.locator('.file-name').click();
  expect((await app.calls('get_working_diff')).map(c => c.staged)).toEqual([false, true]);
  await expect(page.locator('.file-row.staged')).toHaveClass(/active/);
});

test('変更グループを折りたたんで再読み込みし、Enter で展開する', async ({ page, app }) => {
  await page.locator('#changesList .group-title').click();
  await expect(page.locator('.file-row')).toBeHidden();
  await page.reload();
  await expect(page.locator('#changesList .group-header')).toHaveAttribute('aria-expanded', 'false');
  await page.locator('#changesList .group-header').press('Enter');
  await expect(page.locator('.file-row')).toBeVisible();
});

for (const action of ['click', 'Enter', 'Space']) {
  test('一括ステージの ' + action + ' は見出しの開閉に伝播しない', async ({ page, app }) => {
    // 見出しとその中のボタンが両方キーボード操作に対応するため、両者を区別する。
    await page.locator('#changesList .group-header').hover();
    const button = page.locator('#changesList .group-action');
    if (action === 'click') await button.click();
    else await button.press(action);
    await expect(page.locator('.file-row.staged')).toBeVisible();
    await page.locator('#changesList .group-header').hover();
    await button.click();
    await expect(page.locator('.file-row[data-group="u"]')).toBeVisible();
    expect(await app.calls('stage_all')).toHaveLength(1);
    expect(await app.calls('unstage_all')).toHaveLength(1);
  });
}

for (const code of ['M', 'U']) {
  test('破棄の確認とキャンセル、確定時の未追跡フラグ ' + code, async ({ page, app }) => {
    await page.evaluate(code => { git.statuses['/alpha'].changes[0].workStatus = code; }, code);
    await page.locator('#btnRefresh').click();
    await expect(page.locator('.file-status')).toHaveText(code);
    const open = async () => {
      await page.locator('.file-row').hover();
      await page.locator('.discard-btn').click();
      await expect(page.locator('#modalButtons button').first()).toBeFocused();
    };
    await open();
    await page.keyboard.press('Escape');
    await expect(page.locator('#modal')).toBeHidden();
    expect(await app.calls('discard_file')).toEqual([]);
    await open();
    const confirm = page.locator('#modalButtons .danger');
    await expect(confirm).toHaveText(code === 'U' ? 'ファイルを削除' : '変更を破棄');
    await confirm.click();
    await expect(page.locator('.file-row')).toHaveCount(0);
    expect(await app.calls('discard_file')).toEqual([
      { cmd: 'discard_file', repoPath: '/alpha', filePath: 'alpha.txt', isUntracked: code === 'U' },
    ]);
    expect(await app.calls('get_working_diff')).toEqual([]);
  });
}

test('未ステージ・空白だけの入力ではコミットできない', async ({ page, app }) => {
  const input = page.locator('#commitMessage');
  await input.fill('作業中');
  await expect(page.locator('#btnCommit')).toBeDisabled();
  await input.press('Control+Enter');
  await input.fill('   ');
  await stage(page);
  await expect(page.locator('#btnCommit')).toBeDisabled();
  await input.press('Control+Enter');
  expect(await app.calls('commit_changes')).toEqual([]);
});

test('競合中は破棄を隠し、ステージ済みの変更があってもコミットを禁止する', async ({ page, app }) => {
  await page.evaluate(() => {
    const changes = git.statuses['/alpha'].changes;
    changes[0].workStatus = '!';
    changes.push({ ...changes[0], path: 'b', name: 'b', indexStatus: 'M', workStatus: '.' });
  });
  await page.locator('#btnRefresh').click();
  await page.locator('#commitMessage').fill('競合あり');
  await expect(page.locator('#commitHint')).toContainText('競合が 1 件');
  await expect(page.locator('.discard-btn')).toHaveCount(0);
  await expect(page.locator('#btnCommit')).toBeDisabled();
});

test('送信中の Ctrl+Enter を無視し、失敗時は入力を保持して再試行できる', async ({ page, app }) => {
  await stage(page);
  const input = page.locator('#commitMessage');
  const button = page.locator('#btnCommit');
  await input.fill('  修正  ');
  await app.hold('commit_changes');
  await button.click();
  await app.wait('commit_changes');
  await expect(button).toBeDisabled();
  await input.press('Control+Enter');
  expect(await app.calls('commit_changes')).toHaveLength(1);
  await app.finish('commit_changes', 'hook failed');
  await expect(page.locator('#toastMsg')).toContainText('コミットできませんでした');
  await expect(input).toHaveValue('  修正  ');
  await expect(button).toBeEnabled();
  await input.press('Control+Enter');
  await expect(input).toHaveValue('');
  await expect(button).toBeDisabled();
  expect(await app.calls('commit_changes')).toEqual(Array(2).fill({
    cmd: 'commit_changes', repoPath: '/alpha', message: '修正', amend: false,
  }));
});
