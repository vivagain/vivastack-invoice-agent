# AGENTS.md

Claude Code と Codex が共有する指示。Claude Code 固有の内容は CLAUDE.md に書く。

## このリポジトリ

- Claude Code（と Codex）で開発するための環境の設定（`.claude/`・`.codex/`・`.agents/`。フック・agent・skill・command・rules）と、請求書送信エージェントのアプリ（`app/`）・インフラ（`infra/`）を置くリポジトリ。
- agent・skill・command・rules の多くは ECC からのコピー。ECC との対応と、コピー後に書き換えた箇所は `docs/ecc/check-report.md` にまとめてある。
- 同じ仕組みを 3 つのツール向けに持つ。agent・skill・command を変えたら、対応するコピーも確かめる（内容はツールごとに調整してあるので、上書きコピーはしない）。
- Codex と `agy` のフックは `.claude/hooks/scripts/`・`lib/` を呼び出す。ここを変えたら、3 つのツールのフックのテストをすべて実行する。
- `.claude/` は Codex と `agy` から読み取り専用。

| | Claude Code | Codex | Antigravity（`agy`） |
|---|---|---|---|
| agent | `.claude/agents/` | `.codex/agents/*.toml` | `.agents/agents/` |
| skill・command | `.claude/skills/`・`.claude/commands/` | `.agents/skills/` | `.agents/skills/` |
| フック | `.claude/hooks/` | `.codex/hooks/run.js` | `.agents/hooks/run.js` |

## PRD と開発の進め方

- PRP の成果物（PRD・計画・レポート・レビュー記録）は、Claude Code と Codex で共有するため `docs/PRPs/{prds,plans,reports,reviews}/` に置く（`.claude/` は Codex から読み取り専用）。
- 実装は PRD の Implementation Phases の順に、1 フェーズずつ `/dev-workflow`（Codex は `$dev-workflow`）で進める（main の同期 → 着手の宣言 → `/prp-plan` → 実装 → レビュー（記録は `docs/PRPs/reviews/`）→ `/verify`・commit → `/prp-pr`）。進捗（Status・担当・開始・完了・PR）も同じ表で追う。並行して進めるときは、リモートのブランチ `feat/phase-<n>` を着手の印にする。
- 対象の PRD は `docs/PRPs/prds/vivastack-invoice.prd.md`（請求書送信エージェント）。元の要件書・設計書（`.claude/docs/invoice-agent_*.md`）と食い違うときは PRD を優先する。
- 設計書のうち、次は PRD で変わっている（全体は PRD の「元の文書からの変更」）：メールは Resend でなく Gmail API の下書き送信、Cloudflare は使わない、`develop` ブランチはない（`app/` を変える `main` へのマージで `dev`、`v*` タグからの手動実行で `prod`）、共有期間は 30 日。
- アプリは `app/` にある（Node.js 26・pnpm・TypeScript・Express・Zod・Biome・Vitest）。ビルドの工程はなく、Node.js が TypeScript を直接動かす（`erasableSyntaxOnly`。`enum` などは使えず、import には拡張子 `.ts` を付ける）。Slack の受け口は `node:http` の小さいサービス（`app/src/receiver.ts`。本体と同じイメージを、起動するファイルだけ変えて動かす。署名の検証と Cloud Tasks への投入だけを行い、Bolt は使わない）。アプリのログは `app/src/utils/logger.ts` だけを使い、`console` は使わない（NFR-06。Biome の `noConsole` で止める）。
- Google の API は、API ごとのパッケージ（`@googleapis/drive`・`@googleapis/sheets` など）を使う。全 API 入りの `googleapis` は読み込みが重く、停止した状態からの起動が遅くなるので使わない（待機料金をかけないため、Cloud Run の最小のインスタンスは 0 のまま）。
- コードを書くときは、言語に応じたドキュメントコメント（TypeScript / JavaScript の JSDoc、Python の docstring など）を必須とする。モジュール・公開関数・クラス・型に、役割・引数・戻り値・例外などの契約を明記する。
- `dev` の実機での確認は、MCP（Slack・Drive・Sheets・Gmail など）やコマンドでできるものなら、ユーザーに頼まず、エージェントが自分で行う（例：`dev` の Slack チャンネルで `@viva-worker` に依頼を投稿し、プレビューとログを確かめる）。使うのは、テスト用の取引先・宛先・PDF だけにする。ユーザーに頼むのは、MCP でできない操作（Slack のボタンを押す、管理画面の設定など）だけにする。`prod` での操作と、テスト用でない宛先への送信は、必ず先に了承を得る。

## 環境構築（IaC）

- 環境構築は、できるだけ IaC（Terraform、`infra/`）で行う。GCP のコンソールや `gcloud` でリソースを作成・変更しない。調査のための読み取りはよい。
- 急ぎで手で変更したときは、同じ変更をすぐ Terraform に反映し、`terraform plan` で差分がないことを確かめる。
- 手作業にするのは、Terraform で扱えないか、扱うと秘密の値が state に残るものだけにする。手順は `infra/README.md` に書く。
  - GCP プロジェクトの作成、請求先の紐づけ、プロジェクトのラベル
  - Secret Manager に入れる秘密の値（入れ物は Terraform で作る）
  - 送信元の Gmail アカウントの作成（`dev` と `prod` で分ける）
  - OAuth の同意画面・クライアントの作成と、Gmail の利用の許可
  - Drive のフォルダとスプレッドシートの、サービスアカウントへの共有
  - Slack アプリの作成（設定は `slack/manifest.*.yaml` で管理する）
  - 失敗の警告の通知先（メールアドレスが state に残るため。Terraform には、アドレスを含まない ID だけを変数で渡す）
- tfstate は GCS に置く。tfstate・秘密の値・個人情報は git に入れない。
- `terraform apply` の前に `plan` の結果をユーザーに示し、了承を得る。`prod` への適用と、リソースの削除・作り直しを含む適用は、必ず個別に確認する。
- 全リソースに `owner=vivastack`・`project=vivastack-invoice`・`environment=dev|prod` のラベルを付ける（ラベルに対応しないものは、名前を `vivastack-invoice-{env}-*` にする）。

| 環境 | GCP プロジェクト ID | リージョン |
|---|---|---|
| `dev` | `vivastack-invoice-dev-518512` | `asia-northeast1` |
| `prod` | 未作成 | `asia-northeast1` |

## コマンド

```bash
cd .claude/hooks && npm test                   # フックの全テスト（tests/ 以下の *.test.js を 1 ファイルずつ node で実行）
cd .claude/hooks && node tests/<name>.test.js  # 1 ファイルだけ
cd .claude/hooks && npm run coverage           # c8（先に npm ci。バージョンは package-lock.json で固定）。行・関数 80%、分岐 65%
node --test .codex/hooks/run.test.js           # Codex 用フック
node --test .agents/hooks/run.test.js          # agy 用フック
node --test .agents/*.test.js                  # agy の設定・ステータスライン
node --test .claude/scripts/lib/viva-knowledge.test.js
cd app && pnpm check                           # アプリ：静的検査・型検査・カバレッジ付きテスト（行 80%）
cd app && pnpm format                          # アプリ：Biome で整形（`biome ci` が通る形にする）
cd app && pnpm dev                             # アプリを起動（先に `.env.example` を `.env` に写す）
terraform fmt -check -recursive infra          # Terraform：整形の検査
terraform -chdir=infra/modules/gcp-app test    # Terraform：モジュールのテスト（外部に接続しない。初回は `init -backend=false` を先に）
markdownlint-cli2 "**/*.md" "#**/node_modules"   # app/ で pnpm install した後は、node_modules の文書を除く
yamllint .
```

PR では `.github/workflows/ci.yml` が、アプリの検査（静的検査・型検査・カバレッジ付きテスト・イメージのビルドと起動）と、Terraform の検査（整形・`validate`・モジュールのテスト）と、フック・スクリプトのテスト・秘密の値の検査を動かす。`app/` を変える main へのマージでは、`deploy-dev.yml` が同じ検査をもう一度行い、通ったときだけ `dev` へデプロイする（鍵なし認証。`prod` は `v*` タグからの手動実行）。ほかの変更だけのマージでは動かない。マージした人が、`deploy-dev.yml` の成功まで見届ける。infra の変更は、コードと分けた小さい PR で先にマージし、main から適用する（`infra/README.md` の 8・10）。`terraform-plan.yml` は、PR で `dev` の `plan` を見せ、main では未適用の差分があると失敗する。markdownlint と yamllint は CI にないので、commit の前に手元で実行する。**GitHub Free の private リポジトリでは、CI が失敗してもマージのボタンは止まらない。マージの前に、CI が成功していることを人が確かめる。**

## フックの仕組み

- すべてのフックは `node .claude/hooks/run-with-flags.js <hookId> <scriptPath> <profiles-csv>` 経由で動く。このディスパッチャーが、プロファイル判定（`VCW_HOOK_PROFILE` = `minimal` / `standard` / `strict`）、`VCW_DISABLED_HOOKS` による無効化、`VCW_PLUGIN_ROOT` の外にあるスクリプトの拒否、ログ記録を行い、スクリプトの `run(input)` を同じプロセスで呼ぶ。例外が起きても exit 0 で終わる（フックで Claude を止めない）。
- 1 フック = `scripts/` の 1 ファイル + `tests/` の 1 テスト。共通処理は `hooks/lib/`。テストでは `tests/helpers/test-utils.js` の `runHook`（ディスパッチャー経由のサブプロセス）か `runScript`（インプロセス）を使う。
- Hook ID は `vcw:` か `project:` で始まり、`<scope>:<event>:...:<name>` の形。
- git コマンドを見るフック（`block-no-verify`・`block-force-push`・`security-trigger`）は `hooks/lib/git-command.js` でコマンドを分解する。わざと回避する書き方までは止めない。対象外の書き方は `.claude/hooks/README.md` の「hook が見ない書き方」にある。
- 状態とログは `~/.claude/vivastack-cc-workflows/` に置く（`hooks/lib/state.js`）。
- `.codex/hooks/run.js` は Codex から同じフックを動かす。プロファイルと無効化 ID の扱いは Claude 側と同じにする（`run.test.js` で確認している）。
- フックごとの詳細は `.claude/hooks/README.md`。

## 注意

- `.gitignore` は `lib/` を無視していて、例外は `!.claude/*/lib` だけ。ほかの場所に `lib/` ディレクトリを作っても git に入らない。
- `security-trigger` が commit を止めたら、`security-reviewer` でレビューし、CRITICAL・HIGH がなくなってから `node .claude/hooks/scripts/mark-security-reviewed.js` を実行する。ステージの内容が変わると、また止まる。
- `config-protection` は linter・formatter の設定の編集だけでなく、新規作成も止める（`biome.json` など）。正当な変更のときは、ユーザーに確かめてから `VCW_DISABLED_HOOKS` に `vcw:pre:edit:config-protection` を足す。
