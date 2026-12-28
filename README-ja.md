# SideGit

[English](README.md) · 日本語 · [Windows 版をダウンロード](https://github.com/yt3trees/sidegit/releases/latest)

SideGit は、エディタの横に置いて使う Windows 向けの Git クライアントです。幅 368 px のウィンドウで変更を追い、ファイルをクリックすると差分が開きます。`Esc` を押すと元の幅に戻ります。

[![SideGit の紹介動画を見る（60秒）](video/SideGit.jpg)](https://raw.githubusercontent.com/yt3trees/sidegit/main/video/SideGit.mp4)

[紹介動画を見る](video/SideGit.mp4) · 60秒 · 動画では画面を英訳しています。配布版の表示は日本語です。

## 最初のコミットまで

1. Windows 10 または 11 で、`git` コマンドが使えることと、WebView2 ランタイムが入っていることを確認します。
2. [Releases](https://github.com/yt3trees/sidegit/releases/latest) から `sidegit.exe` をダウンロードして起動します。インストールは不要です。
3. 手元の Git リポジトリを開きます。エディタでファイルを保存し、SideGit の変更一覧でそのファイルをクリックします。差分は `Unified`（行ごと）と `Split`（左右に並べて表示）を切り替えられます。
4. ファイルの `＋` を押してステージします。メッセージを入力し、`Ctrl+Enter` でコミットします。

画面を試すだけなら、このリポジトリを手元にコピーし、[ui/index.html](ui/index.html) をブラウザで開くとデモデータで操作できます。

## 変更をレビューする

- **履歴** — `Ctrl+L` でブランチグラフを開きます。コミットを右クリックすると作業ツリーと比較できます。`Ctrl` を押しながらもう1件選ぶと、2つのコミットを比較できます。
- **マップ** — 自分のレビューを待っている PR やチェック結果、前回の確認後に増えたコミットを一覧できます。PR の表示は GitHub.com と Azure DevOps に対応しています。
- **Worktree** — ブランチを切り替えずに、ほかの作業フォルダの変更を確認できます。複数の Worktree で同じファイルを編集しているときは、変更箇所が近いかどうかも表示します。競合が起きるかどうかの目安にしてください。

## AI でコミットメッセージを下書きする（任意）

Claude Code の `claude auth login` で Pro または Max アカウントにログインします。変更をステージし、星のアイコンから言語を選んで生成します。下書きを確認してからコミットしてください。複数のファイルをステージすると、コミットの分割案も作れます。

**生成前に機密情報が含まれていないか確認してください。** ステージ済みの差分（64 KiB を超える場合は要約）、ブランチ名、接頭辞、指示を Claude に送ります。履歴を使う場合は直近10件の件名、分割案を作る場合は対象ファイルすべてのパスも送ります。

## ソースからビルドする

Visual Studio のビルドツールで「C++ によるデスクトップ開発」を選び、[Rust](https://rustup.rs/) もインストールします。リポジトリのルートで次のコマンドを実行します。

```powershell
cargo install tauri-cli --version "^2"
cargo tauri dev
cargo tauri build
```

実行ファイルは `src-tauri/target/release/sidegit.exe` に出力されます。更新設定や署名の手順は[自動アップデートの説明](docs/auto-update.md)を参照してください。
