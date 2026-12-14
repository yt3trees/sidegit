# SideGit - 超軽量 Rust + Tauri v2 Git クライアント

画面の端にスリムなミニ表示で常駐させ、必要な時だけ差分 (Diff) を横展開できる軽量 Git クライアントです。

## 主な機能

- ミニ常駐モード (幅 368px / 最前面固定 Always on Top 切替 / システムトレイ常駐)
- 画面端に合わせたスマート Diff 展開 (右端に配置していれば左へ、左端に配置していれば右へ展開し、Esc でミニ表示へ復帰)
- 変更ファイル一覧 (M / U / A / D / R) とワンクリック Add / Unstage、全 Add / 全解除
- Ctrl+Enter での即時コミット、Push / Pull、Ahead/Behind バッジ表示
- Pull / Fetch は固定のタイムアウトなしで実行し、経過時間と Git の最新出力を表示。進捗バーの割合は工程ごとに更新
- 実行中の Pull / Fetch は「キャンセル」で停止可能。停止までに反映された変更は残ります
- SVG ブランチグラフ & コミットログ
- コミットログ行クリックで対象ファイル一覧をインライン展開し、ファイルクリックでそのコミットの Diff を表示
- Unified / Split 差分表示切替 (新規 Untracked ファイルのプレビューにも対応)
- ファイル保存の自動監視 (notify crate による自動リロード)
- 複数リポジトリの切り替え・記憶

## 動作に必要な環境 (Windows)

完成した `sidegit.exe` は単体のポータブル実行ファイルとして自己完結するため、実行先の Windows 10/11 PC には追加のランタイムやインストーラは不要です (OS 標準の WebView2 のみで動作します)。

### 方法A: GitHub Actions で自動ビルドする (手元の PC に Rust 不要)

このリポジトリを GitHub へプッシュすると、`.github/workflows/build.yml` が自動で `sidegit.exe` をビルドし、Actions 画面の Artifacts (`sidegit-windows-portable`) から単体 `.exe` をダウンロードできます。

### 方法B: 手元の PC でローカルビルドする

Node.js やフロントエンドのビルドツールは不要です。以下の 2 つを用意すればビルドできます。

1. Visual Studio C++ Build Tools (MSVC)
   - Microsoft 公式の「Build Tools for Visual Studio」から「C++ によるデスクトップ開発」ワークロードをインストールしてください。
2. Rust (rustup)
   - https://rustup.rs/ から rustup-init.exe をダウンロードして実行し、デフォルト設定でインストールしてください。
3. Tauri CLI (v2)
   - Rust インストール後、新しいターミナルを開いて以下を実行します。

```powershell
cargo install tauri-cli --version "^2"
```

## 起動とビルド

開発モードで起動する場合:

```powershell
cargo tauri dev
```

リリース用の実行ファイル (.exe / インストーラ) をビルドする場合:

```powershell
cargo tauri build
```

ビルドが完了すると `src-tauri/target/release/sidegit.exe` が生成されます。

## UI プレビュー (Rust 未導入時)

`ui/index.html` をそのままブラウザで開くと、デモデータを使ってミニ表示・ログ展開による対象ファイル一覧・Unified/Split Diff の見た目と操作感をプレビューできます。

## UI 回帰テスト

Windows では Node.js 22 と Microsoft Edge を使います。プロジェクトのルートで実行してください。

```powershell
npm ci            # 初回と package-lock.json の更新時
npm test          # UI テストを全件実行
npm run test:ui   # 操作ごとの画面を確認しながら実行
```

Playwright がメイン画面 (368×760) とログ画面 (1280×800) の HTML を直接開きます。Windows 以外では事前に `npx playwright install chromium` が必要です。

- メイン画面は `tests/fixture.js` で Tauri の呼び出しを記録し、テスト用の応答を返します。ログ画面は同梱のデモデータを使います。実際の Git 操作、Rust 側の処理、OS のウィンドウ制御は対象外です。
- `tests/ime.spec.js` は変換中のキーイベントを再現し、Enter や Esc で意図しない操作が起きないか確認します。OS の IME や候補ウィンドウ自体は操作しません。
- 不具合を再現する際は `tests/*.spec.js` に操作手順と期待する表示を追加します。処理中の切り替えは `tests/switch.spec.js` のように `app.hold` → `app.wait` → 別の画面操作 → `app.finish` で応答順を制御できます。
- 失敗時は `test-results/` 内のスクリーンショットと `trace.zip` を確認してください。`npx playwright show-trace "trace.zip のパス"` で各操作の前後を確認できます。GitHub Actions でも失敗時にこれらを7日間保存します。

## Rust と Git の回帰テスト

Git と Tauri のビルド環境がある Windows で、プロジェクトのルートから実行します。

```powershell
cargo test --manifest-path src-tauri/Cargo.toml --locked --lib
```

`src-tauri/src/git_workflow_tests.rs` ではテストごとに一時リポジトリを作り、実際の Git を使って部分ステージ、スタッシュの復元、競合の中断、改名前の履歴などを確認します。外部リモートへの接続は不要です。GitHub Actions では UI と Rust を別々のジョブで実行します。

## ショートカット

- Ctrl+Enter: コミット確定
- Esc: Diff パネルを閉じてミニ常駐モードへ戻る
- F5: リポジトリ状態とログを手動更新
