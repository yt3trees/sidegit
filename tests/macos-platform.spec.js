const { test: base, expect } = require('./fixture');

// macOS として起動し、POSIX パスのリポジトリを使う。
const test = base.extend({
  page: async ({ page }, use) => {
    await page.addInitScript(() => {
      window.__SIDEGIT_PLATFORM__ = 'macos';
      window.__copied = [];
      const clip = {
        async writeText(text) { window.__copied.push(text); },
      };
      Object.defineProperty(navigator, 'clipboard', { value: clip, configurable: true });
      localStorage.setItem('sidegit.repos.v1', JSON.stringify(['/Users/dev/project']));
      localStorage.setItem('sidegit.settings.v1', JSON.stringify({ autoFetch: false, lastRepo: '/Users/dev/project' }));
      let tauriVal;
      Object.defineProperty(window, '__TAURI__', {
        configurable: true,
        get() { return tauriVal; },
        set(v) {
          tauriVal = v;
          if (v && v.core && typeof v.core.invoke === 'function') {
            const origInvoke = v.core.invoke;
            v.core.invoke = async (cmd, args = {}) => {
              if (cmd === 'get_platform') return 'macos';
              if (cmd === 'get_repo_status' && args.repoPath === '/Users/dev/project') {
                return {
                  repoPath: '/Users/dev/project',
                  repoName: 'project',
                  branch: 'main',
                  ahead: 0,
                  behind: 0,
                  upstream: 'origin/main',
                  changes: [{ path: 'src/app.js', name: 'app.js', dir: 'src', indexStatus: '.', workStatus: 'M' }],
                };
              }
              if (cmd === 'get_repos_summary') {
                return (args.repoPaths || []).map((p) => ({
                  path: p, repoPath: p, repoName: 'project', branch: 'main', ahead: 0, behind: 0, changes: 1,
                }));
              }
              if (cmd === 'get_commit_log') return [];
              if (cmd === 'stash_list') return [];
              if (cmd === 'ext_list_branches') return [{ name: 'main', isCurrent: true, isRemote: false }];
              return origInvoke(cmd, args);
            };
          }
          return true;
        },
      });
    });
    await use(page);
  },
});

test('macOS ではメニュー・ショートカットヒント・コマンドパレットが macOS 表記になる', async ({ page, app }) => {
  await expect(page.locator('#commitMessage')).toHaveAttribute('placeholder', /⌘Enter/);
  await expect(page.locator('#btnOpenLog')).toHaveAttribute('title', /⌘L/);
  await expect(page.locator('.file-row').first()).toHaveAttribute('title', /⌘\+クリック/);

  await page.locator('#btnMenu').click();
  await expect(page.locator('#menuAutoStart')).toContainText('ログイン時に自動起動');
  await expect(page.locator('#menuPalette kbd')).toHaveText('⌘K');
  await page.keyboard.press('Escape');

  await page.locator('#btnRepoPicker').click();
  const folderBtn = page.locator('.repo-item .open-folder-btn').first();
  await expect(folderBtn).toHaveAttribute('title', 'Finder で開く');
  await expect(folderBtn).toHaveAttribute('aria-label', 'Finder で開く');
  await page.keyboard.press('Escape');

  await page.keyboard.press('Meta+k');
  await expect(page.locator('#palette')).toHaveClass(/open/);
  await expect(page.locator('#paletteList')).toContainText('ログイン時に自動起動を切り替え');
  await expect(page.locator('#paletteList')).toContainText('⌘L');
});

test('macOS の右クリックメニューで Finder 表示と POSIX 絶対パスコピーが動作する', async ({ page, app }) => {
  await page.locator('.file-row').first().click({ button: 'right' });
  const menu = page.locator('.ctx-menu');
  await expect(menu).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: 'Finder で表示', exact: true })).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: 'エクスプローラーで表示', exact: true })).toHaveCount(0);

  await menu.getByRole('menuitem', { name: '絶対パスをコピー', exact: true }).click();
  await expect.poll(() => page.evaluate(() => window.__copied)).toEqual(['/Users/dev/project/src/app.js']);
});

test('macOS の Worktrees ドロワーで Finder ボタンが表示される', async ({ page, app }) => {
  await page.evaluate(() => {
    git.wt = {
      refs: ['refs/heads/main'],
      trees: [
        { path: '/Users/dev/project', current: true, primary: true, branch: 'main', changes: [], ahead: 0 },
      ],
    };
  });
  await page.locator('#btnWorktrees').click();
  await expect(page.locator('#wtExplorer')).toHaveText('Finder');
});

base('get_platform IPC が macos を返したときも UI が切り替わる (log.html)', async ({ page }) => {
  await page.addInitScript(() => {
    const handlers = {};
    window.__logHandlers = handlers;
    window.__TAURI__ = {
      event: { listen: async (name, handler) => { handlers[name] = handler; } },
      core: {
        async invoke(cmd, args = {}) {
          if (cmd === 'get_platform') return 'macos';
          return window.SideGitLogDemo.invoke(cmd, args);
        },
      },
    };
  });
  await page.goto('log.html');
  await page.evaluate(() => window.__logHandlers['log-open']({ payload: { repoPath: '/Users/dev/project' } }));
  await expect(page.locator('#lvSearch')).toHaveAttribute('placeholder', /⌘F/);
  await expect(page.locator('.lv-side-hint')).toContainText('⌘+クリック');
  await expect(page.locator('.lv-br').first()).toHaveAttribute('title', /⌘\+クリック/);
});

base('log.html の Diff 表示中は Meta+N でハンク移動しない', async ({ page }) => {
  await page.addInitScript(() => {
    window.__SIDEGIT_PLATFORM__ = 'macos';
  });
  await page.goto('log.html');
  await expect(page.locator('.lv-row').first()).toBeVisible();
  await page.locator('.lv-row').filter({ hasText: 'initial commit' }).click();
  await page.locator('#lvDetail .lv-file[data-path="README.md"]').click();
  await expect(page.locator('#lvDiff')).toBeVisible();
  await expect(page.locator('#lvSearch')).toHaveAttribute('placeholder', /⌘F/);

  await page.keyboard.press('Meta+n');
  await expect(page.locator('#lvDiffBody .hunk-current, #lvDiffBody .diff-hunk.current')).toHaveCount(0);
});
