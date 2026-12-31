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
      if (!localStorage.getItem('sidegit.repos.v1')) {
        localStorage.setItem('sidegit.repos.v1', JSON.stringify(['/alpha', '/beta']));
      }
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
      const stashes = { '/alpha': [], '/beta': [] };
      const repoSettings = {};
      for (const name of ['alpha', 'beta']) {
        repoSettings['/' + name] = {
          localUserName: name + '-user',
          localUserEmail: name + '@example.com',
          effectiveUserName: name + '-user',
          effectiveUserEmail: name + '@example.com',
          credentialHelper: 'manager-core',
          fallbackCredentialHelper: null,
          remotes: [{
            name: 'origin',
            url: `https://github.com/org/${name}.git`,
            provider: 'github',
            protocol: 'https',
            credentialKey: 'https://github.com',
            credentialUsername: name + '-acct',
            effectiveCredentialUsername: name + '-acct',
            urlUsername: null,
          }],
        };
      }
      const listeners = new Map();
      const dockStartup = sessionStorage.getItem('dockStartup');
      let dockQueries = 0;
      // ウィンドウ間通知も本番と同じ登録先へ届ける。UI の関数は直接呼び出さない。
      const event = {
        async listen(name, callback) {
          if (name === 'dock-restored' && (dockStartup === 'listen-error' || dockStartup === 'unresolved-wide' || dockStartup === 'resize-late')) {
            throw new Error(name);
          }
          if (!listeners.has(name)) listeners.set(name, new Set());
          const handlers = listeners.get(name);
          handlers.add(callback);
          return () => handlers.delete(callback);
        },
      };
      window.git = {
        calls, statuses, pending, hold: null, unknown: [], stashes, repoSettings,
        search: {}, files: [], remotes: [],
        update: { enabled: true, version: 'v1.0.0', channel: 'stable', applyOnExit: false, phase: '', message: '', ...JSON.parse(sessionStorage.getItem('mockUpdate') || '{}') },
        undo: { hasParent: true, onUpstream: false },
        emit(name, payload) {
          if (!listeners.has(name)) throw new Error('未登録のイベント: ' + name);
          return Promise.all([...listeners.get(name)].map(callback => callback({ payload })));
        },
      };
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
          case 'preview_commit_message': return { previewId: [1], bytes: 2048, summary: git.preview };
          case 'generate_commit_message': return { groups: git.groups, branch: status.branch, message: 'fix: 変更を反映', models: git.models ?? ['claude-test-1'], summary: git.summary };
          case 'get_repo_status': return snapshot;
          case 'worktree_list': return structuredClone({ ...git.wt, base: args.base || 'refs/heads/main' });
          case 'worktree_commits': return [git.wt.trees[1].latest];
          case 'worktree_compare': return { start: '00abc123', files: git.wt.trees[1].changes };
          case 'worktree_code':
          case 'worktree_remove':
          case 'worktree_add': break;
          case 'worktree_diff': return { title: args.filePath, hunks: [] };
          case 'get_commit_log': return [{
            hash: 'ab12345678', shortHash: 'ab12345', subject: '前の件名', author: 'dev',
            timestamp: 1700000000,
            refs: [{ label: status.branch, kind: 'head' }].concat((git.tags || []).map(label => ({ label, kind: 'tag' }))),
            parents: git.undo.hasParent ? ['ab00000000'] : [], lane: 0, parentLanes: [], activeLanes: [0],
          }];
          case 'get_commit_files': return structuredClone(git.files);
          case 'get_repos_summary': return args.repoPaths.map(path => ({
            path, ...statuses[path], changes: statuses[path].changes.length,
          }));
          case 'undo_commit_info': return structuredClone(git.undo);
          case 'undo_last_commit': return '復元した件名\n\n本文';
          case 'ctx_add_to_gitignore': return true;
          case 'search_commits': return git.search[args.text] || { hits: [], hasMore: false };
          case 'get_file_history': {
            const entries = git.history || [];
            const end = args.skip + args.limit;
            return { entries: entries.slice(args.skip, end), hasMore: entries.length > end };
          }
          case 'get_file_blame': return git.blame || { lines: [] };
          case 'stash_list': return structuredClone(stashes[repoPath]);
          case 'stash_push_ext':
            stashes[repoPath].unshift({ index: 0, sha: 'new', message: args.message, branch: status.branch });
            break;
          case 'stash_pop':
          case 'stash_drop':
            stashes[repoPath] = stashes[repoPath].filter(st => st.sha !== args.sha);
            break;
          case 'stash_apply': break;
          case 'ext_list_branches':
            return ['main', 'dev'].map(name => ({ name, isCurrent: name === status.branch, isRemote: false }))
              .concat(git.remotes.map(name => ({ name, isRemote: true, isCurrent: false })));
          case 'checkout_branch': status.branch = args.branchName; break;
          case 'create_branch': status.branch = args.newBranchName; break;
          case 'stage_file':
          case 'stage_files':
          case 'stage_all':
          case 'unstage_file':
          case 'unstage_files':
          case 'unstage_all':
            for (const file of status.changes) {
              if (cmd.endsWith('_file') && file.path !== args.filePath) continue;
              if (cmd.endsWith('_files') && !(args.filePaths || []).includes(file.path)) continue;
              const stage = cmd.startsWith('stage');
              file.indexStatus = stage ? 'M' : '.';
              file.workStatus = stage ? '.' : 'M';
            }
            break;
          case 'discard_file': status.changes = status.changes.filter(f => f.path !== args.filePath); break;
          case 'continue_split':
            for (const file of status.changes) {
              if (!args.selected.flat().includes(file.path)) continue;
              file.indexStatus = 'M';
              file.workStatus = '.';
            }
            break;
          case 'apply_split':
            for (const file of status.changes) {
              if (args.selected.flat().includes(file.path)) continue;
              file.indexStatus = '.';
              file.workStatus = 'M';
            }
            return 'snapshot';
          case 'undo_recent_commit': return 'original message';
          case 'commit_changes': status.changes = status.changes.filter(f => f.indexStatus === '.'); return git.receipt;
          case 'get_commit_detail': return { subject: '前の件名', body: '本文' };
          case 'get_file_commit_diff':
          case 'get_commit_file_diff':
          case 'get_working_diff': return { title: args.filePath, hunks: [] };
          case 'get_autostart': return false;
          case 'get_platform': return window.__SIDEGIT_PLATFORM__ || 'windows';
          case 'update_status':
          case 'update_check': return structuredClone(git.update);
          case 'update_configure': return Object.assign(git.update, { channel: args.channel, applyOnExit: args.applyOnExit });
          case 'update_open_notes':
          case 'update_apply': break;
          case 'pick_repo_folder': return git.folder || null;
          case 'get_dock_state':
            if (dockStartup === 'late' && ++dockQueries === 1) return { docked: false };
            if (dockStartup === 'unresolved-wide') {
              if (++dockQueries === 1) return { docked: false, edge: 'right', resolved: false };
              return { docked: true, edge: 'right', resolved: true };
            }
            if (dockStartup === 'resize-late') {
              return { docked: window.innerWidth <= 64, edge: 'right', resolved: true };
            }
            return { docked: !!dockStartup, edge: 'right', resolved: true };
          case 'set_window_docked': return args.edge || 'right';
          case 'toggle_diff_window': diffOpen = !diffOpen; return diffOpen;
          case 'show_diff_window':
            diffOpen = true;
            if (args.diff && window.deliverDiff) await window.deliverDiff(args.diff);
            break;
          case 'hide_diff_window': diffOpen = false; break;
          // これらは返り値を使わない。呼び出し先や回数を各テストで検証する。
          case 'ui_ready':
          case 'notify_new_commits':
          case 'ctx_resolve_conflict':
            for (const file of status.changes) {
              if (file.path === args.filePath) {
                file.indexStatus = 'M';
                file.workStatus = '.';
                file.conflicted = false;
              }
            }
            break;
          case 'ctx_restore_file_at': break;
          case 'ctx_continue_op':
          case 'ctx_skip_op':
          case 'ctx_abort_op':
            status.operation = null;
            break;
          case 'ctx_checkout_detached':
          case 'ctx_reset_to':
          case 'ctx_create_tag':
          case 'ctx_delete_tag':
          case 'ctx_push_tag':
          case 'ctx_delete_remote_tag':
          case 'ctx_create_branch_at':
          case 'ctx_cherry_pick':
          case 'ctx_revert_commit':
          case 'ctx_reveal_in_explorer':
          case 'ctx_open_default':
          case 'ext_rename_branch':
          case 'ext_create_branch_from':
          case 'ext_delete_branch':
          case 'ext_delete_remote_branch':
          case 'ext_merge_branch':
          case 'ext_merge_abort':
          case 'open_in_explorer':
          case 'hunk_apply':
          case 'ext_push_branch':
          case 'watch_repo':
          case 'set_tray_summary':
          case 'set_always_on_top':
          case 'show_log_window':
          case 'cancel_transfer':
          case 'fetch_repo':
          case 'pull_repo': break;
          case 'load_app_state': {
            try {
              const raw = sessionStorage.getItem('mockAppState');
              if (raw) return JSON.parse(raw);
            } catch {}
            return { repos: null, settings: null, accountPresets: null };
          }
          case 'save_app_state': {
            try {
              const prev = JSON.parse(sessionStorage.getItem('mockAppState') || '{}');
              const next = {
                repos: args.repos !== undefined ? args.repos : (prev.repos ?? null),
                settings: args.settings !== undefined ? args.settings : (prev.settings ?? null),
                accountPresets: args.accountPresets !== undefined ? args.accountPresets : (prev.accountPresets ?? null),
              };
              sessionStorage.setItem('mockAppState', JSON.stringify(next));
            } catch {}
            break;
          }
          case 'repo_get_settings': return structuredClone(repoSettings[repoPath]);
          case 'repo_save_settings': {
            const cur = repoSettings[repoPath];
            cur.localUserName = args.userName ?? null;
            cur.localUserEmail = args.userEmail ?? null;
            for (const u of (args.remoteUpdates || [])) {
              const r = cur.remotes.find(x => x.name === u.name);
              if (r) {
                r.url = u.url;
                r.credentialUsername = u.credentialUsername ?? null;
              }
            }
            return structuredClone(cur);
          }
          case 'repo_clear_credential': return 'リセットしました';
          case 'stash_push': break;
          default: window.git.unknown.push(cmd);
        }
      }
      window.__TAURI__ = { core: { invoke, Channel: class {} }, event };
    });
    await page.goto('index.html');
    await expect(page.locator('#branchName')).toHaveText('main');
    await use({
      calls: cmd => page.evaluate(cmd => git.calls.filter(c => c.cmd === cmd), cmd),
      emit: (name, payload) => page.evaluate(([name, payload]) => {
        if (name === 'diff-request') {
          const shown = git.calls.findLast(call => call.cmd === 'show_diff_window' && call.diff);
          payload = { diffId: shown?.diff.diffId, ...payload };
        }
        return git.emit(name, payload);
      }, [name, payload]),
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
