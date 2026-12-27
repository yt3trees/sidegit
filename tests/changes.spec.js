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

async function seedFourChanges(page) {
  await page.evaluate(() => {
    git.statuses['/alpha'].changes = ['f1.txt', 'f2.txt', 'f3.txt', 'f4.txt'].map(name => ({
      path: name, name, dir: '', indexStatus: '.', workStatus: 'M',
    }));
  });
  await page.locator('#btnRefresh').click();
  await expect(page.locator('.file-row[data-group="u"]')).toHaveCount(4);
}

test('Shift+クリックで範囲選択し、行の＋ボタンで選択ファイルだけを一括ステージする', async ({ page, app }) => {
  await seedFourChanges(page);
  const rows = page.locator('.file-row[data-group="u"]');
  await rows.nth(0).click({ modifiers: ['Shift'] });
  await rows.nth(2).click({ modifiers: ['Shift'] });
  await expect(page.locator('.file-row.selected')).toHaveCount(3);
  await expect(page.locator('.change-group[data-group="u"] .selection-badge')).toHaveText('3件選択');
  expect(await app.calls('get_working_diff')).toEqual([]);

  await rows.nth(2).hover();
  await rows.nth(2).locator('.stage-btn').click();

  await expect(page.locator('.file-row[data-group="s"]')).toHaveCount(3);
  await expect(page.locator('.file-row[data-group="u"]')).toHaveCount(1);
  await expect(page.locator('.file-row[data-group="u"] .file-name')).toHaveText('f4.txt');
  await expect(page.locator('.file-row.selected')).toHaveCount(0);
  expect(await app.calls('stage_files')).toEqual([
    { cmd: 'stage_files', repoPath: '/alpha', filePaths: ['f1.txt', 'f2.txt', 'f3.txt'] },
  ]);
  expect(await app.calls('stage_all')).toEqual([]);
});

test('Shift+クリックで範囲選択し、見出しの＋ボタンでも選択ファイルだけを一括ステージし、ステージ済みも一括解除できる', async ({ page, app }) => {
  await seedFourChanges(page);
  const unstaged = page.locator('.file-row[data-group="u"]');
  await unstaged.nth(0).click({ modifiers: ['Shift'] });
  await unstaged.nth(2).click({ modifiers: ['Shift'] });
  await expect(page.locator('.file-row.selected')).toHaveCount(3);

  await page.locator('.change-group[data-group="u"] .group-action').click();
  await expect(page.locator('.file-row[data-group="s"]')).toHaveCount(3);
  await expect(page.locator('.file-row[data-group="u"]')).toHaveCount(1);
  expect(await app.calls('stage_files')).toEqual([
    { cmd: 'stage_files', repoPath: '/alpha', filePaths: ['f1.txt', 'f2.txt', 'f3.txt'] },
  ]);
  expect(await app.calls('stage_all')).toEqual([]);

  const staged = page.locator('.file-row[data-group="s"]');
  await staged.nth(0).click({ modifiers: ['Shift'] });
  await staged.nth(1).click({ modifiers: ['Shift'] });
  await expect(page.locator('.file-row.selected')).toHaveCount(2);
  await page.locator('.change-group[data-group="s"] .group-action').click();
  await expect(page.locator('.file-row[data-group="s"]')).toHaveCount(1);
  await expect(page.locator('.file-row[data-group="u"]')).toHaveCount(3);
  expect(await app.calls('unstage_files')).toEqual([
    { cmd: 'unstage_files', repoPath: '/alpha', filePaths: ['f1.txt', 'f2.txt'] },
  ]);
});

test('Ctrl+クリックで飛び飛びの複数選択、Escape で選択解除できる', async ({ page, app }) => {
  await seedFourChanges(page);
  const rows = page.locator('.file-row[data-group="u"]');
  await rows.nth(0).click({ modifiers: ['Control'] });
  await rows.nth(3).click({ modifiers: ['Control'] });
  await expect(page.locator('.file-row.selected')).toHaveCount(2);

  await page.keyboard.press('Escape');
  await expect(page.locator('.file-row.selected')).toHaveCount(0);

  await rows.nth(0).click({ modifiers: ['Control'] });
  await rows.nth(3).click({ modifiers: ['Control'] });
  await rows.nth(3).hover();
  await rows.nth(3).locator('.stage-btn').click();
  expect(await app.calls('stage_files')).toEqual([
    { cmd: 'stage_files', repoPath: '/alpha', filePaths: ['f1.txt', 'f4.txt'] },
  ]);
});

test('通常クリックから Shift+クリックおよび逆方向の範囲選択が動作する', async ({ page, app }) => {
  await seedFourChanges(page);
  const rows = page.locator('.file-row[data-group="u"]');
  await rows.nth(0).click();
  await expect(page.locator('.file-row.selected')).toHaveCount(0);
  await rows.nth(2).click({ modifiers: ['Shift'] });
  await expect(page.locator('.file-row.selected')).toHaveCount(3);

  await rows.nth(3).click();
  await rows.nth(1).click({ modifiers: ['Shift'] });
  await expect(page.locator('.file-row.selected')).toHaveCount(3);
  await rows.nth(1).hover();
  await rows.nth(1).locator('.stage-btn').click();
  expect(await app.calls('stage_files')).toEqual([
    { cmd: 'stage_files', repoPath: '/alpha', filePaths: ['f2.txt', 'f3.txt', 'f4.txt'] },
  ]);
});

test('未選択行の＋ボタンは選択中の別ファイルを巻き込まずその行だけをステージする', async ({ page, app }) => {
  await seedFourChanges(page);
  const rows = page.locator('.file-row[data-group="u"]');
  await rows.nth(0).click({ modifiers: ['Shift'] });
  await rows.nth(1).click({ modifiers: ['Shift'] });
  await expect(page.locator('.file-row.selected')).toHaveCount(2);

  await rows.nth(3).hover();
  await rows.nth(3).locator('.stage-btn').click();
  expect(await app.calls('stage_file')).toEqual([
    { cmd: 'stage_file', repoPath: '/alpha', filePath: 'f4.txt' },
  ]);
  expect(await app.calls('stage_files')).toEqual([]);
  await expect(page.locator('.file-row[data-group="s"]')).toHaveCount(1);
});

test('キーボードの Shift+矢印で範囲選択し Space で一括ステージできる', async ({ page, app }) => {
  await seedFourChanges(page);
  const rows = page.locator('.file-row[data-group="u"]');
  await rows.nth(0).focus();
  await page.keyboard.press('Shift+ArrowDown');
  await page.keyboard.press('Shift+ArrowDown');
  await expect(page.locator('.file-row.selected')).toHaveCount(3);

  await page.keyboard.press('Space');
  await expect(page.locator('.file-row[data-group="s"]')).toHaveCount(3);
  expect(await app.calls('stage_files')).toEqual([
    { cmd: 'stage_files', repoPath: '/alpha', filePaths: ['f1.txt', 'f2.txt', 'f3.txt'] },
  ]);
});

test('別グループを Shift+クリックすると前のグループの選択は解除され混在しない', async ({ page, app }) => {
  await page.evaluate(() => {
    git.statuses['/alpha'].changes = [
      { path: 's1.txt', name: 's1.txt', dir: '', indexStatus: 'M', workStatus: '.' },
      { path: 'u1.txt', name: 'u1.txt', dir: '', indexStatus: '.', workStatus: 'M' },
      { path: 'u2.txt', name: 'u2.txt', dir: '', indexStatus: '.', workStatus: 'M' },
    ];
  });
  await page.locator('#btnRefresh').click();
  await page.locator('.file-row[data-group="u"]').nth(0).click({ modifiers: ['Shift'] });
  await page.locator('.file-row[data-group="u"]').nth(1).click({ modifiers: ['Shift'] });
  await expect(page.locator('.file-row.selected')).toHaveCount(2);

  await page.locator('.file-row[data-group="s"]').nth(0).click({ modifiers: ['Shift'] });
  await expect(page.locator('.file-row.selected')).toHaveCount(1);
  await expect(page.locator('.file-row[data-group="s"].selected')).toHaveCount(1);
});

test('ステージ済みリネームの解除で元ファイルパスも Git に渡す', async ({ page, app }) => {
  await page.evaluate(() => {
    git.statuses['/alpha'].changes = [
      { path: 'new.txt', origPath: 'old.txt', name: 'new.txt', dir: '', indexStatus: 'R', workStatus: '.' },
      { path: 'other.txt', name: 'other.txt', dir: '', indexStatus: 'M', workStatus: '.' },
    ];
  });
  await page.locator('#btnRefresh').click();
  await page.locator('.file-row[data-group="s"]').nth(0).locator('.stage-btn').click();
  expect(await app.calls('unstage_file')).toEqual([
    { cmd: 'unstage_file', repoPath: '/alpha', filePath: 'new.txt', origPath: 'old.txt' },
  ]);

  // 複数選択での一括解除でも元・先の両パスを渡す
  await page.evaluate(() => {
    git.statuses['/alpha'].changes = [
      { path: 'new.txt', origPath: 'old.txt', name: 'new.txt', dir: '', indexStatus: 'R', workStatus: '.' },
      { path: 'other.txt', name: 'other.txt', dir: '', indexStatus: 'M', workStatus: '.' },
    ];
  });
  await page.locator('#btnRefresh').click();
  const rows = page.locator('.file-row[data-group="s"]');
  await rows.nth(0).click({ modifiers: ['Shift'] });
  await rows.nth(1).click({ modifiers: ['Shift'] });
  await rows.nth(0).locator('.stage-btn').click();
  expect(await app.calls('unstage_files')).toEqual([
    { cmd: 'unstage_files', repoPath: '/alpha', filePaths: ['new.txt', 'old.txt', 'other.txt'] },
  ]);
});
