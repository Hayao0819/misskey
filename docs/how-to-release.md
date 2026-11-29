# Hayao0819/misskeyのリリース手順

公開先は `ghcr.io/hayao0819/misskey` と [GitHub Releases](https://github.com/Hayao0819/misskey/releases) です。
ワークフローは手動実行のみで、`publish` の初期値は `false` です。ブランチやタグのpush、PRへのラベル付与では公開されません。

## ビルドの確認

[Actions](https://github.com/Hayao0819/misskey/actions) の `Build and publish Docker image` を開き、`Run workflow` で `taiyme-v12` を選びます。
`tag` を空欄、`publish` と `latest` を未選択にすると、そのコミットのamd64・arm64イメージをビルドしてネイティブ依存を確認します。イメージやリリースは公開しません。

ローカルでビルドする場合は、先に `git submodule update --init` を実行してください。Actionsでも同じルートの `Dockerfile` を使用します。
コンテナはNode.js 18.20.8とDebian Bookwormを使用します。Node.js 18自体はサポート終了済みであり、対応するメジャーバージョンへの移行は別途必要です。

## リリースの準備

公開する際に、`taiyme-v12` で次のファイルを更新します。ワークフローはバージョン更新、コミット、タグ作成、PRのマージを行いません。

- `package.json` の `version` を、このフォーク用の新しいバージョンに変更します。
- `CHANGELOG.md` の未リリース節を `## バージョン (YYYY/MM/DD)` に変更します。
- `docker-compose.yml` の `web.image` を `ghcr.io/hayao0819/misskey:バージョン` に変更します。

変更をコミットしてpushし、同じコミットに `package.json` のバージョンと完全に一致するタグを付けてpushします。
そのタグが `taiyme-v12` に含まれていること、バージョンと変更履歴が一致することをワークフローが確認します。

## 公開

`Release` の `Run workflow` で `taiyme-v12` と対象の `tag` を指定します。
まず `publish` を未選択で実行してビルドを確認し、公開するときだけ `publish` を選んで実行します。
両アーキテクチャのビルドが成功すると、タグ付きイメージと、そのタグの変更履歴を本文にしたGitHubリリースを公開します。
`latest` も選んだ場合に限り、イメージの `latest` タグとGitHubの最新リリース指定を更新します。

イメージだけ公開する場合は `Build and publish Docker image` で同じタグを指定し、`publish` を選びます。
GitHubリリースの作成だけが失敗した場合も、同じタグで `Release` を再実行できます。

認証にはリポジトリの `GITHUB_TOKEN` を使います。追加のシークレットは不要です。
初回公開後は、[Packages](https://github.com/Hayao0819?tab=packages) の `misskey` の設定で公開範囲を `Public` にしてください。
GHCRの公開範囲はリポジトリから自動継承されません。既存パッケージを使う場合は、`Manage Actions access` にこのリポジトリが含まれていることも確認してください。
