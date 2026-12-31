const { test: base, expect } = require('./fixture');

// ログ専用の Tauri 境界。通常の応答は同梱デモに任せ、テストで指定した
// 1 回だけ応答を保留できるようにして、切替・失敗・再試行の順序を固定する。
const test = base.extend({
  viewport: { width: 1280, height: 800 },
  log: async ({ page }, use) => {
    await page.addInitScript(() => {
      const handlers = {};
      const api = window.logApi = { calls: [], pending: {}, hold: null };
      api.emit = (name, payload) => handlers[name]({ payload });
      window.__TAURI__ = {
        event: { listen: async (name, handler) => { handlers[name] = handler; } },
        core: {
          async invoke(cmd, args = {}) {
            api.calls.push({ cmd, ...args });
            if (api.hold === cmd) {
              api.hold = null;
              const reply = await new Promise((resolve, reject) => {
                api.pending[cmd] = { resolve, reject };
              });
              if (reply !== undefined) return reply;
            }
            if (cmd === 'get_platform') return window.__SIDEGIT_PLATFORM__ || 'windows';
            const result = await window.SideGitLogDemo.invoke(cmd, args);
            if (cmd === 'get_repo_status') result.repoName = args.repoPath.slice(1);
            return result;
          },
        },
      };
    });
    await page.goto('log.html');
    const emit = (name, payload) => page.evaluate(([name, payload]) => logApi.emit(name, payload), [name, payload]);
    const open = (repoPath, compare) => emit('log-open', { repoPath, compare });
    await open('/alpha');
    await expect(page.locator('#lvRepoName')).toHaveText('alpha');
    await use({
      emit, open,
      calls: cmd => page.evaluate(cmd => logApi.calls.filter(c => c.cmd === cmd), cmd),
      hold: cmd => page.evaluate(cmd => { logApi.hold = cmd; }, cmd),
      wait: cmd => page.waitForFunction(cmd => !!logApi.pending[cmd], cmd),
      finish: (cmd, reply, error) => page.evaluate(([cmd, reply, error]) => {
        const pending = logApi.pending[cmd];
        delete logApi.pending[cmd];
        if (error) pending.reject(error);
        else pending.resolve(reply);
      }, [cmd, reply, error]),
    });
  },
});

const branch = (page, name) => page.locator('.lv-br[data-ref="' + name + '"] .name');
const menu = (page, text) => page.locator('.lv-menu .mi').filter({ hasText: text });
module.exports = { test, expect, branch, menu };
