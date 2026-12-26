# エージェント向けの作業ルール

## テスト

普段は変更に関連するテストだけを実行する。毎回すべてのテストを流さない。

- UI: `npx playwright test tests/log-map.spec.js tests/log-pr.spec.js` のように、変更した画面の `tests/*.spec.js` を指定する
- Rust: `cargo test --manifest-path src-tauri/Cargo.toml --locked --lib ext_pr` のように、変更したモジュール名で絞る

次のように影響範囲を絞れないときは、すべてのテストを実行する。

- 複数の画面で使う処理を変えたとき (`ui/index.html`、`ui/style.css`、`ui/diff-render.js`、`src-tauri/src/git.rs`、`src-tauri/src/lib.rs` の共通処理、`tests/fixture.js` など)
- 依存パッケージやテストの設定を変えたとき
- 関連テストの結果から、ほかの機能への影響が疑われるとき
- 利用者から頼まれたとき

すべて実行するコマンドは `npm test` と `cargo test --manifest-path src-tauri/Cargo.toml --locked --lib`。
結果を報告するときは、実行した範囲を書く。
