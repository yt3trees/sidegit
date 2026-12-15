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
- Git Worktree のレビュー・追加・削除

## Worktree をレビューする

ブランチ名の横にある **2つのフォルダに分岐するアイコン** を押すと、選択中のリポジトリに登録された Worktree が表示されます。Codex / Claude の表示はパスとブランチ名からの推定です。Detached HEAD も選択できます。リポジトリやブランチを切り替えずにファイルを選ぶと、読み取り専用の Diff が開きます。

| タブ | 表示内容 |
| --- | --- |
| 未コミット | ステージ済み・未ステージ・未追跡の変更 |
| コミット | 比較元に含まれないコミット。行を開くと本文、変更ファイル、個別の差分を確認できます |
| 全差分 | 比較元との共通の分岐点から現在の作業ファイルまでの変更と未追跡ファイル |

比較元はローカルの `main`、`master` を優先し、リモート追跡ブランチも選べます。一覧の更新間隔は表示中が10秒、閉じている間が60秒です。未確認の更新には丸印が付きます。F5 ですぐに再取得できます。

**＋ 追加** では、新しいブランチと作成元、または他の Worktree で使用していないローカルブランチを選び、作成先の絶対パスを指定します。**削除** は確認後に作業フォルダを削除し、ブランチは残します。メイン、現在地、ロック中、変更あり、無視対象ファイルあり、ブランチで保持されていない Detached HEAD は削除できません。強制削除は行いません。

**Explorer** と **VS Code** で選択中のフォルダを開けます。Windows 版では VS Code のユーザー用・システム用の標準インストール先を検索します。

## AI コミットメッセージ生成（任意）

1. 最新の Claude Code CLI を PATH に追加し、端末で `claude auth login` を実行して Claude Pro / Max でログインします。
2. SideGit で変更をステージし、コミット欄右上の星アイコンを押します。隣のリストアイコンで選んだ `fix(ui):` などのプレフィックスは維持されます。
3. モデル、言語（既定は日本語）、履歴の利用、カスタム指示を確認し、「生成」を押します。設定はリポジトリごとに端末内に保存されます。指示の例は「件名は50文字以内。互換性に影響がある場合だけ本文に理由を書く」です。
4. 生成した下書きを確認・編集し、Ctrl+Enter でコミットします。自動コミットは行いません。

モデルは Default（Claude Code のアカウント標準）、Haiku、Sonnet、Opus、カスタム ID（`claude-` で始まる ID）から選択できます。未設定時は Default を使い、以前の選択は維持します。利用できるモデルは契約と CLI のバージョンによって変わります。生成直後の通知と次回の生成画面に CLI が報告した使用モデルを表示します。報告がない場合は「不明」と表示します。

「生成」でステージ済みの差分（最大64 KiB）、ブランチ名、接頭辞、指示を Claude に送ります。履歴の利用が有効な場合は直近10件の件名を送り、その中の本人の件名も文体の参考にします。送信前に機密情報が含まれていないか確認してください。競合中、amend 中、マージなどの操作中は生成できません。

SideGit は Claude Code のログイン状態を確認し、Pro / Max を確認できない場合は生成を中止します。API キーへの自動切り替えはありません。**追加料金を避けるには、Claude 側の有料追加利用を無効にしてください。** [サブスクリプションの利用枠](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan) と [追加利用の管理](https://support.claude.com/en/articles/12429409-manage-usage-credits-for-paid-claude-plans) を参照してください。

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
