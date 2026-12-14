const { test: base, expect } = require('@playwright/test');

// 実際の HTML・CSS・イベント登録を使い、Tauri の境界だけを置き換える。
// テストごとに独立したブラウザーコンテキストなので下書きや設定も共有しない。
const test = base.extend({
  page: async ({ page }, use) => {
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await use(page);
    expect(errors, '未処理の JavaScript 例外').toEqual([]);
  },
  app: async ({ page }, use) => {
    await page.addInitScript(() => {
      localStorage.setItem('sidegit.repos.v1', JSON.stringify(['/alpha', '/beta']));
      if (!localStorage.getItem('sidegit.settings.v1')) {
        localStorage.setItem('sidegit.settings.v1', JSON.stringify({ autoFetch: false }));
      }
      const calls = [];
      const pending = {};
      const statuses = {};
      for (const name of ['alpha', 'beta']) {
        const file = name + '.txt';
        statuses['/' + name] = {
          repoPath: '/' + name, repoName: name, branch: name === 'alpha' ? 'main' : 'dev',
          ahead: 1, behind: 2, upstream: 'origin/main',
          changes: [{ path: file, name: file, dir: '', indexStatus: '.', workStatus: 'M' }],
        };
      }
      // 待ち時間に頼らず、任意の操作を保留し、別のボタンを押した後で完了させる。
      let diffOpen = false;
      window.git = { calls, statuses, pending, hold: null, unknown: [] };
      async function invoke(cmd, args = {}) {
        const { repoPath, progress, ...rest } = args;
        calls.push({ cmd, repoPath, ...rest });
        const status = statuses[repoPath];
        const snapshot = structuredClone(status);
        if (window.git.hold === cmd) {
          window.git.hold = null;
          await new Promise((resolve, reject) => {
            pending[cmd] = { resolve, reject, progress };
          });
        }
        switch (cmd) {
          case 'get_repo_status': return snapshot;
          case 'get_commit_log': return [{
            hash: 'ab12345678', shortHash: 'ab12345', subject: '前の件名', author: 'dev',
            timestamp: 1700000000, refs: [{ label: status.branch, kind: 'head' }],
            parents: [], lane: 0, parentLanes: [], activeLanes: [0],
          }];
          case 'get_commit_files':
          case 'get_repos_summary':
          case 'stash_list': return [];
          case 'ext_list_branches':
            return ['main', 'dev'].map(name => ({ name, isCurrent: name === status.branch, isRemote: false }));
          case 'checkout_branch': status.branch = args.branchName; break;
          case 'create_branch': status.branch = args.newBranchName; break;
          case 'stage_file':
          case 'stage_all':
          case 'unstage_file':
          case 'unstage_all':
            for (const file of status.changes) {
              if (cmd.endsWith('_file') && file.path !== args.filePath) continue;
              const stage = cmd.startsWith('stage');
              file.indexStatus = stage ? 'M' : '.';
              file.workStatus = stage ? '.' : 'M';
            }
            break;
          case 'discard_file': status.changes = status.changes.filter(f => f.path !== args.filePath); break;
          case 'commit_changes': status.changes = status.changes.filter(f => f.indexStatus === '.'); break;
          case 'get_commit_detail': return { subject: '前の件名', body: '本文' };
          case 'get_working_diff': return { title: args.filePath, hunks: [] };
          case 'get_autostart': return false;
          case 'get_dock_state': return { docked: false };
          case 'set_window_docked': return args.edge || 'right';
          case 'toggle_diff_window': diffOpen = !diffOpen; return diffOpen;
          case 'show_diff_window': diffOpen = true; break;
          case 'hide_diff_window': diffOpen = false; break;
          // これらは返り値を使わない。呼び出し先や回数を各テストで検証する。
          case 'ui_ready':
          case 'watch_repo':
          case 'set_tray_summary':
          case 'set_always_on_top':
          case 'show_log_window':
          case 'cancel_transfer':
          case 'fetch_repo':
          case 'pull_repo':
          case 'stash_push': break;
          default: window.git.unknown.push(cmd);
        }
      }
      window.__TAURI__ = { core: { invoke, Channel: class {} } };
    });
    await page.goto('index.html');
    await expect(page.locator('#branchName')).toHaveText('main');
    await use({
      calls: cmd => page.evaluate(cmd => git.calls.filter(c => c.cmd === cmd), cmd),
      hold: cmd => page.evaluate(cmd => { git.hold = cmd; }, cmd),
      wait: cmd => page.waitForFunction(cmd => !!git.pending[cmd], cmd),
      finish: (cmd, error) => page.evaluate(([cmd, error]) => {
        const task = git.pending[cmd];
        delete git.pending[cmd];
        if (error) task.reject(error);
        else task.resolve();
      }, [cmd, error]),
      select: async name => {
        await page.locator('#btnRepoPicker').click();
        await page.locator('.repo-item').filter({ hasText: name }).click();
        await expect(page.locator('#repoName')).toContainText(name);
      },
    });
    // 呼び出し名の変更や意図しない操作を、モックが黙って成功扱いしないようにする。
    expect(await page.evaluate(() => git.unknown), '未定義の Tauri コマンド').toEqual([]);
  },
});

module.exports = { test, expect };
