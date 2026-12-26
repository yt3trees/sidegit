# 自動アップデートの仕組みと公開手順

## 仕組み

1. 起動の20秒後と、その後6時間ごとに GitHub Releases の `update.json` と `update.json.sig` を取得します。
2. exe に埋め込んだ公開鍵で署名 (ECDSA P-256 + SHA-256) を検証し、今より大きい実行番号の版があれば `sidegit.exe` をダウンロードして SHA-256 を照合します。
3. 「再起動して更新」を押すと、今の exe のコピーが更新プログラムとして動き、元の exe を `sidegit.exe.bak` に退避して差し替えます。
4. 新しい版の画面が60秒以内に準備できなければ、元の exe に戻して起動します。失敗した版は自動では再試行しません。

チャンネルは次の2つです。既定では、今使っている版と同じチャンネルを確認します。

| チャンネル | 公開のきっかけ |
| --- | --- |
| Stable | `v1.2.3` 形式のタグの push |
| Latest | `main` への push |

新旧は、両チャンネル共通の GitHub Actions の実行番号で比べます。チャンネルを切り替えても、より新しい番号の版が公開されるまで更新しません。`.github/workflows/build.yml` の名前を変えると番号が1に戻るため、変えないでください。

設定は `%APPDATA%\dev.sidegit.app\update.json`、ダウンロードした exe とログ (`updater.log`) は `%LOCALAPPDATA%\dev.sidegit.app\updates` にあります。

## 初回の準備 (署名鍵の登録)

PowerShell 7 と GitHub CLI を使い、リポジトリの直下で実行します。

```powershell
./scripts/sign-update.ps1 NewKey -Path "$HOME\sidegit-update.pem"
```

```powershell
Get-Content -Raw "$HOME\sidegit-update.pem" | gh secret set SIDEGIT_UPDATE_PRIVATE_KEY
```

`sidegit-update.pem` はパスワード管理ツールなどに保管し、リポジトリには置かないでください。鍵を失う、または変えると、配布済みのアプリは新しい版を受け付けなくなり、手動での入れ替えが必要になります。

公開鍵はビルド時に秘密鍵から取り出して exe に埋め込みます。鍵が未登録の間、`main` のビルドは Artifacts にだけ残り、Releases には公開されません。

## 公開する

Latest は `main` に push すると公開されます。Stable はタグを push します。バージョンはタグから決まるため、設定ファイルの変更は不要です。

```powershell
git tag v0.2.0
```

```powershell
git push origin v0.2.0
```

Releases に `sidegit.exe`、`update.json`、`update.json.sig` の3つがあることを確認してください。変更内容には、前の `v` タグからのコミット件名 (最大50件) が載ります。

自動アップデートに未対応の exe を使っている場合は、最初の1回だけ Releases の `sidegit.exe` に手動で入れ替えます。
