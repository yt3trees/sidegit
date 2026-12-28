# SideGit

[English](README.md) · 日本語 · [Windows 版をダウンロード](https://github.com/yt3trees/sidegit/releases/latest)

SideGit は、エディタの横に置いて使う Windows 向けの Git クライアントです。変更一覧でファイルをクリックすると差分が開き、`Esc` で閉じられます。

[![SideGit の紹介動画を見る（60秒）](video/SideGit-ja.jpg)](https://raw.githubusercontent.com/yt3trees/sidegit/main/video/SideGit-ja.mp4)

動画ではサンプルデータを使っています。[英語版の動画を見る](https://raw.githubusercontent.com/yt3trees/sidegit/main/video/SideGit.mp4)

## 最初のコミットまで

Windows 10 / 11、Git（PATH に登録済み）、WebView2 ランタイムが必要です。

1. [Releases](https://github.com/yt3trees/sidegit/releases/latest) から `sidegit.exe` をダウンロードして起動します。インストールは不要です。
2. Git リポジトリのフォルダを SideGit にドロップします。
3. ファイルをクリックし、差分を `Unified`（行ごと）か `Split`（左右に並べて表示）で確認します。
4. コミットに含めるファイルの「＋」を押してステージします。メッセージを入力し、`Ctrl+Enter` でコミットします。

サンプルデータで試すには、手元にコピーした SideGit の [ui/index.html](ui/index.html) をブラウザで開きます。

## 変更をレビューする

`Ctrl+L` でログ画面を開きます。

| タブ | 操作 |
| --- | --- |
| 履歴 | コミットを右クリックすると作業ツリーと比較できます。`Ctrl` を押しながらもう1件選ぶと、2つのコミットを比較できます。 |
| マップ | GitHub.com や Azure DevOps の PR とチェック結果を表示します。「確認済みにする」を押すと、次回から新着コミットを区別できます。 |
| 比較 | マージ先と取り込むブランチを選び、マージ前に差分を確認します。 |

メイン画面の「Worktrees」では、ほかの作業フォルダの変更を確認できます。複数の作業フォルダで同じファイルの近い箇所を編集している場合は、競合の可能性を知らせます。

## Claude Code でコミットメッセージを下書きする（任意）

`claude auth login` で Pro または Max アカウントにログインします。変更をステージし、星のアイコンから日本語か英語を選びます。下書きを確認してからコミットしてください。

**生成前に機密情報が含まれていないか確認してください。** SideGit はステージ済みの差分、ブランチ名、接頭辞、指示を Claude に送ります。差分が 64 KiB を超える場合は、要約と抜粋を送ります。履歴を使う場合は直近10件までのコミットの件名も送ります。分割案を作る場合は、ステージした全ファイルのパスも送ります。

## ソースからビルドする

Visual Studio のビルドツールで「C++ によるデスクトップ開発」を選び、[Rust](https://rustup.rs/) もインストールします。リポジトリのルートで次のコマンドを実行します。

```powershell
cargo install tauri-cli --version "^2"
cargo tauri build --no-bundle
```

実行ファイルは `src-tauri/target/release/sidegit.exe` に出力されます。開発中は `cargo tauri dev` で起動できます。更新チャンネルや署名の手順は[自動アップデートの説明](docs/auto-update.md)を参照してください。
