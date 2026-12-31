# 自動アップデートの仕組みと公開手順

## 仕組み

1. 起動の20秒後と、その後6時間ごとに GitHub Releases からプラットフォーム別の更新情報と署名を取得します。
   - Windows: `update.json` と `update.json.sig`
   - macOS: `update-macos.json` と `update-macos.json.sig`
2. アプリに埋め込んだ公開鍵で署名 (ECDSA P-256 + SHA-256) を検証し、今より大きい実行番号の版があればバイナリをダウンロードして SHA-256 を照合します。
   - Windows: `sidegit.exe`
   - macOS: `SideGit-macos-universal.app.tar.gz` (更新マニフェストの `asset` フィールドで指定)
3. 「再起動して更新」を押すと、現在のバイナリを退避して新しい版に差し替えます。
   - Windows: 今の exe のコピーが更新プログラムとして動き、元の exe を `sidegit.exe.bak` に退避して差し替えます。
   - macOS: `SideGit-macos-universal.app.tar.gz` を展開して `SideGit.app` を差し替えます。
4. 新しい版の画面が60秒以内に準備できなければ、元の版に戻して起動します。失敗した版は自動では再試行しません。

チャンネルは次の2つです。既定では、今使っている版と同じチャンネルを確認します。

| チャンネル | 公開のきっかけ |
| --- | --- |
| Stable | `v1.2.3` 形式のタグの push |
| Latest | `main` への push |

新旧は、各プラットフォームのワークフロー実行番号 (`GITHUB_RUN_NUMBER`) で比べます。チャンネルを切り替えても、より新しい番号の版が公開されるまで更新しません。Windows 用 (`.github/workflows/build.yml`) と macOS 用 (`.github/workflows/build-macos.yml`) は独立して公開されるため、macOS ランナーの待ち時間で Windows 版の配布が遅れることはありません。どちらのワークフローも名前を変えると実行番号が1に戻るため、変えないでください。

設定やログの保存先は次のとおりです。

- Windows: 設定は `%APPDATA%\dev.sidegit.app\update.json`、ダウンロードした exe とログ (`updater.log`) は `%LOCALAPPDATA%\dev.sidegit.app\updates`
- macOS: 設定・ダウンロードした更新ファイル・ログは `~/Library/Application Support/dev.sidegit.app/`

## リリースアセット

| プラットフォーム | ファイル | 用途 |
| --- | --- | --- |
| Windows | `sidegit.exe` | 単体実行ファイル |
| Windows | `update.json` / `update.json.sig` | 更新マニフェストと署名 |
| macOS | `SideGit-macos-universal.dmg` | 初回インストール用 Universal DMG (Apple Silicon / Intel) |
| macOS | `SideGit-macos-universal.app.tar.gz` | 自動アップデート用 Universal app アーカイブ |
| macOS | `update-macos.json` / `update-macos.json.sig` | 更新マニフェストと署名 (`asset` フィールドを含む) |

各ワークフローでは、クライアントが未アップロードのバイナリを参照しないよう、バイナリ (`sidegit.exe` または `SideGit-macos-universal.dmg`・`SideGit-macos-universal.app.tar.gz`) を先にアップロードし、更新マニフェストと署名を最後にアップロードします。

## 初回の準備 (署名鍵の登録)

PowerShell 7 と GitHub CLI を使い、リポジトリの直下で実行します。

```powershell
./scripts/sign-update.ps1 NewKey -Path "$HOME\sidegit-update.pem"
```

```powershell
Get-Content -Raw "$HOME\sidegit-update.pem" | gh secret set SIDEGIT_UPDATE_PRIVATE_KEY
```

`sidegit-update.pem` はパスワード管理ツールなどに保管し、リポジトリには置かないでください。鍵を失う、または変えると、配布済みのアプリは新しい版を受け付けなくなり、手動での入れ替えが必要になります。

公開鍵はビルド時に秘密鍵から取り出して各プラットフォームのバイナリに埋め込みます。鍵が未登録の間、`main` のビルドは Artifacts (`sidegit-windows-portable`、`sidegit-macos-universal`) にだけ残り、Releases には公開されません。

## macOS のコード署名と公証 (一般配布向け・任意)

個人利用では Apple Developer アカウントがなくてもそのままビルド・配布できます。以下のシークレットが未設定の場合、ワークフローはアドホック署名 (`-`) の Universal バイナリを生成します。

一般配布で Gatekeeper の警告を出さないようにする場合は、次の GitHub Secrets を登録してください。

- `APPLE_CERTIFICATE`: `.p12` 形式の Developer ID Application 証明書を base64 エンコードした文字列
- `APPLE_CERTIFICATE_PASSWORD`: `.p12` 証明書のパスワード
- `APPLE_SIGNING_IDENTITY`: 証明書の識別子 (例: `Developer ID Application: Your Name (TEAMID)`)
- 公証 (Apple ID を使う場合): `APPLE_ID`、`APPLE_PASSWORD` (アプリ用パスワード)、`APPLE_TEAM_ID`
- 公証 (App Store Connect API Key を使う場合): `APPLE_API_KEY`、`APPLE_API_ISSUER`、`APPLE_API_KEY_PATH`

## 公開する

Latest は `main` に push すると公開されます。Stable はタグを push します。バージョンはタグから決まるため、設定ファイルの変更は不要です。

```powershell
git tag v0.2.0
```

```powershell
git push origin v0.2.0
```

Releases に Windows 用 (`sidegit.exe`、`update.json`、`update.json.sig`) と macOS 用 (`SideGit-macos-universal.dmg`、`SideGit-macos-universal.app.tar.gz`、`update-macos.json`、`update-macos.json.sig`) の計7ファイルがあることを確認してください。変更内容には、前の `v` タグからのコミット件名 (最大50件) が載ります。

自動アップデートに未対応の旧版を使っている場合は、最初の1回だけ Releases の最新版に手動で入れ替えます。
