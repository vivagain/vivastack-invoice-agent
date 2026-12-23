# Implementation Report: Phase 3 インフラとデプロイ

- 計画: `docs/PRPs/plans/phase-3-infra-deploy.plan.md`
- PRD: `docs/PRPs/prds/vivastack-invoice.prd.md`（Phase 3）

フェーズに 1 つのレポートで、スライスごとに節を足す。

## スライス 1（Terraform のモジュールと `dev` の設定、CI での検査）

- ブランチ: `feat/phase-3`
- タスク: 1・2・3（すべて完了）。Task 4 以降とスライス 2 のものには手を付けていない。
- GCP・GitHub には接続していない。`terraform apply`・`terraform import`・`gcloud`・commit・push は行っていない。`terraform init` は、新しい 2 つのディレクトリ（`infra/modules/gcp-app`・`infra/envs/dev`）だけで行い、`infra/envs/dev` には `-backend=false` を付けた。`infra/bootstrap` の `init` はやり直していない。
- アプリのコード（`app/`）は変えていない。行カバレッジは、このスライスでは対象外（測っていない）。
- チェックポイントの tree は、各タスクが GREEN とリファクタリングで通った時点の作業ツリー全体（一時的な index で `git write-tree`）。Task 3 の tree は、このレポートと計画の Status の更新より前の状態である。

### タスク

| # | タスク | Status | チェックポイント（tree） |
|---|---|---|---|
| 1 | モジュールのテストとモジュール（`infra/modules/gcp-app/`） | complete | `d8f5d493065ea763efb5cc5a503ee0fec23fd8d7` |
| 2 | `dev` の設定（`infra/envs/dev/main.tf`・lock） | complete | `49ffbc229bba5b6c5968a722c6a1ae0c1d0b7633` |
| 3 | CI の検査と手順書（`ci.yml`・`infra/README.md`・`AGENTS.md`） | complete | `171bb30ae7be43acc1413e674af9e7e0532c24c2` |

### RED と GREEN

| # | RED（コマンドと失敗の要約） | GREEN |
|---|---|---|
| 1 | `terraform -chdir=infra/modules/gcp-app init -input=false && terraform -chdir=infra/modules/gcp-app test`（テストと `versions.tf` だけの状態）→ `Reference to undeclared resource`（`google_workload_identity_pool_provider.github`・`google_service_account_iam_member.deploy_federation` など。0 件成功・1 件失敗・6 件は skip） | `terraform test` が 7 件成功。`terraform fmt -check`・`terraform validate` も成功 |
| 2 | 設定のタスクなので、テストはなし。検証コマンドで確かめた | `terraform -chdir=infra/envs/dev init -backend=false -input=false` と `validate` が成功。2 つの `.terraform.lock.hcl` は `.gitignore` に当たらず、git の対象 |
| 3 | ワークフローと文書のタスクなので、テストはなし。検証コマンドで確かめた | 下の「Validation」 |

### Validation（計画の Validation Commands のスライス 1）

| コマンド | 結果 |
|---|---|
| `terraform fmt -check -recursive infra` | 成功（差分なし） |
| `terraform -chdir=infra/{bootstrap,envs/dev,modules/gcp-app} validate` | 3 つとも成功 |
| `terraform -chdir=infra/modules/gcp-app test` | 13 件成功・0 件失敗（レビューの修正の後。修正の前は 7 件） |
| `trivy config infra` | 新しいコード（`envs/dev`・モジュール）は 0 件。`bootstrap/main.tf` に LOW が 1 件（AVD-GCP-0066：tfstate のバケットが顧客管理の鍵を使わない）。Phase 1 から変わっていない既存のもので、このスライスでは `infra/bootstrap` を変えない（計画の NOT Building）。終了コードは 0（`trivy config infra` も `trivy config -q infra` も。最初のレポートの「1」は誤り。LOW の指摘だけでは失敗にならない） |
| `actionlint` | 成功（出力なし） |
| `yamllint .` | 終了コード 0。warning は 3 件で、いずれも `.yamllint` 自身の `document-start`（`./.yamllint` と `worktrees/*/.yamllint`）。今回の変更によるものではない |
| `markdownlint-cli2 "**/*.md" "#**/node_modules"` | 0 件 |
| `git status --short --ignored infra` | `.terraform/` と `infra/bootstrap/local.auto.tfvars` だけが無視され、lock は対象 |

### Files Changed

| File | Action | 行（本番コード） |
|---|---|---|
| `infra/modules/gcp-app/{versions,variables,main,identities,service,github,plan-access,outputs}.tf` | CREATED | 472 |
| `infra/envs/dev/main.tf` | CREATED | 45 |
| `infra/modules/gcp-app/.terraform.lock.hcl`・`infra/envs/dev/.terraform.lock.hcl` | CREATED（`terraform init` が生成） | 44 |
| `.github/workflows/ci.yml` | UPDATED（`infra` ジョブを追加） | +37 |
| `infra/modules/gcp-app/tests/module.tftest.hcl` | CREATED | テスト |
| `infra/README.md` | UPDATED | 文書（+195 / -1） |
| `AGENTS.md` | UPDATED | 文書（+3 / -1） |

本番コードは 598 行・12 ファイル（計画の見込みは約 570 行・12 ファイル。上限は 600 行・15 ファイル）。テスト・文書を除く。レビューの修正（R1-5・R1-8・R1-10）で 30 行増えた（修正の前は 568 行）：`ci.yml` の秘密の値の検査 +11、承認者・ファイル名の先頭の検証 +12、`github.tf` の `push_or_manual` と条件 +4、`plan-access.tf` の例外のコメント +3。上限の 600 行の内側。

### Deviations from Plan

- `infra/README.md` の 8 と 9 は、計画の文面そのままではなく、スライスの番号を使わない言い方に直した（「スライス 2 のマージの前」→「`deploy-dev.yml` ができる前」など）。README は、スライスが終わった後も読まれるため。内容は変えていない。
- 8 の (e)（`terraform-plan.yml` の見方）は、計画の Task 6 が「スライス 2 で足す」としているので、まだ書いていない。8 の (c) の 4 番は、`terraform-plan.yml` ができてから行う、と書いた。
- 5 の片付けの手順は、計画の Task 3 の指示（Task 9 のコマンドを書く）に従い、削除の順番（[人] の共有の解除が先）と注意を足して書いた。

### Issues Encountered

- なし。

### Tests Written

| Test File | Tests | Coverage |
|---|---|---|
| `infra/modules/gcp-app/tests/module.tftest.hcl` | 13 件 | WIF の条件（`dev`・`prod`。TC-NFR-04-01 の条件の部分。`dev` は `push`・`workflow_dispatch` に限る）、サービスの設定（秘密の値の参照先・公開・probe・上限・キュー）、ロール、`plan` 用のアカウントの読み取りの範囲と権限、秘密の値の読み取り、イメージのタグ、誤った入力 8 通り |

### レビューの修正（R1-1〜R1-5・R1-7〜R1-11。記録は `docs/PRPs/reviews/phase-3-infra-deploy-s1-review.md`）

- R1-6 は、このスライスでは `app/` を変えず、計画のスライス 2 の Task 5 に足した（記録の状態は open のまま）。
- R1-10：`github.tf` の `dev` のデプロイと main の `plan` の条件に `push`・`workflow_dispatch` を足した。スライス 2 の `deploy-dev.yml`（`push`・`workflow_dispatch`）と `terraform-plan.yml`（`pull_request`・`push`・`workflow_dispatch`）の起動の条件は、この 2 つのイベントと合う。ずれはない。
- RED：先にテストを変えて実行し、`dev_accepts_only_known_workflows`（R1-10）と `refuses_malformed_approvers`（R1-8）が失敗することを確かめた（後ろの 3 件は skip）。
- R1-3・R1-5 の assert は、最初から通る。リポジトリの外（スクラッチ）に写したモジュールで、19 通りの誤った設定（state の読み取り範囲・秘密の値の参照先・公開・probe・上限・キューの 2 つ・ロール 3 つ・権限の追加 4 通り・`dev` のデプロイと `plan` のイベント・承認者とファイル名の検証 3 通り）に変えると、どれも 1 件失敗することを確かめた。リポジトリの設定は変えていない。
- R1-5：CI の grep の手順は、見つかる・見つからない・grep の失敗（ディレクトリがない）の 3 通りを、スクラッチで終了コード 1・0・2 に分けて確かめた。
- R1-11：README 9 の入力の手順を本文から取り出し、偽の `gcloud` で 5 通り（一致・不一致・空・形の誤り・空白入り）と取り消しを、架空のアドレスで動かした。一致と空白入りだけ `gcloud` が呼ばれ、保存されたのは空白を除いた値だった。
- 逸脱：なし。計画の写し（D8・受入基準・Task 1 のコードとテスト・Task 3 の `ci.yml` と README・Task 4）を、変更に合わせて直した。計画の「テストは 7 件」は 13 件にした。

### Next Steps

- [ ] スライス 1 のレビューと PR（メインのセッション）
- [ ] マージの後、Task 4（`dev` への適用。[承認]・[人]）

## スライス 2（`/health` と版、`prod` の設定、デプロイのワークフロー、`terraform plan`）

- ブランチ: `feat/phase-3-s2`
- タスク: 5・6（完了）。Task 4（`dev` への適用）は、2026-12-23 にメインのセッションが完了済み（差分なし）。結果はスライス 3 のレポートに記録する。
- GCP・GitHub には接続していない。`terraform apply`・`plan`・`import`、`gcloud`、`gh`、commit・push・ブランチの操作は行っていない。`infra/envs/prod` の `init` は `-backend=false`。`infra/envs/dev` の `init` はやり直していない（`validate` はそのまま動いた）。`app/biome.json` は変えていない。
- ワークフローの action の SHA は、計画の値のまま。
- チェックポイントの tree は、各タスクが GREEN とリファクタリングで通った時点の作業ツリー全体（一時的な index で `git write-tree`）。Task 6 の tree は、このレポートと計画の Status の更新より前の状態である。

### タスク

| # | タスク | Status | チェックポイント（tree） |
|---|---|---|---|
| 5 | `/health` と版、R1-6、`prod` の設定、デプロイと `terraform plan` のワークフロー | complete | `031a34a02ad9b8e3cfbc517fcd67c71d1c04726e` |
| 6 | PRD・手順書・`AGENTS.md` | complete | `961de5e54b21a1f4f14f22acf2fa4d1326cac094` |

### RED と GREEN

| # | RED（コマンドと失敗の要約） | GREEN |
|---|---|---|
| 5（アプリ） | 先にテスト（`app.test.ts`・`startup.test.ts`・`env.test.ts`）を計画の差分と R1-6 のとおりに変え、`cd app && pnpm exec vitest run` → 180 件中 27 件が失敗（153 件成功）。`createApp(logger, VERSION, …)` の引数のずれで `app.test.ts` が失敗、`/health` が 404、`version` がない（`env.test.ts` の既定の設定・`APP_VERSION` の 7 件）、`prod` で空の値（`''`・`'   '`・`','`・`' , ,'`）が `ConfigError` にならず制限なしになる（`env.test.ts` の 4 件と `startup.test.ts` の 1 件） | `env.ts`（`APP_VERSION`・`prod` の許可リストを `blankToUndefined` なしの `optional()` に）・`app.ts`・`index.ts`・`Dockerfile` を直し、`pnpm check` が成功（`pnpm format` で `env.test.ts` の整形だけ直した）。180 件成功 |
| 5（インフラ・ワークフロー） | 設定とワークフローなので、テストはなし。検証コマンドで確かめた | `terraform -chdir=infra/envs/prod init -backend=false -input=false` と `validate` が成功。`actionlint`・`yamllint .` が成功 |
| 6 | 文書のタスクなので、テストはなし。検証コマンドで確かめた | `markdownlint-cli2` が 0 件 |

### R1-6 の扱い（計画の差分との違い。逸脱に書く）

- `env.ts`：`prod` の `ALLOWED_RECIPIENT_EMAILS` から `blankToUndefined` を外した。変数が未設定のときだけ `unrestricted`。あるのに空（空文字・空白だけ・コンマだけ）なら `ConfigError`（変数名だけを表示）。`dev` は変えていない。`REQUIREMENTS` の文は `may be unset only when APP_ENV is "prod"` にした。
- `app/.env.example` の説明を、同じ規則に直した。
- `app/tests/config/env.test.ts`：`prod` で「空の値が `unrestricted`」だったテスト（`BLANK_VALUES` の 5 通り）を、空・空白だけ・コンマだけの 4 通りで `ConfigError` を期待するテストに変え、未設定のテストは「未設定のときだけ制限なし」に名前を直した。先に失敗（RED）を確かめた。
- `app/tests/startup.test.ts`：計画の `['prod', '', …]` の行をやめ、`prod` の行は変数を未設定にして起動する。`prod` で空の値なら終了コード 1・`config.invalid` を出すテストを 1 件足した。

### Validation（計画の Validation Commands のスライス 2）

| コマンド | 結果 |
|---|---|
| `(cd app && pnpm check)` | 成功。lint・型検査・テスト 180 件成功（6 ファイル）。行カバレッジ 86.36%（文 86.66%・分岐 89.53%・関数 92.15%）。`env.ts` は行 100%・分岐 90%。`index.ts` は 0%（計画の前から。実際に起動するテストが別のプロセスで動くため測れない） |
| `terraform fmt -check -recursive infra` | 成功（差分なし） |
| `terraform -chdir=infra/envs/prod validate`（先に `init -backend=false`） | 成功。ほかの `envs/dev`・`modules/gcp-app`・`bootstrap` も成功 |
| `terraform -chdir=infra/modules/gcp-app test` | 13 件成功（変更なし。確認のため再実行） |
| `actionlint && yamllint .` | どちらも成功（`yamllint` の終了コード 0。warning はスライス 1 と同じ `.yamllint` の 3 件） |
| `docker build --build-arg "APP_VERSION=$(git rev-parse HEAD)" --tag vivastack-invoice-app:local app` | 成功。`dev` の設定で起動し、`/health` が `{"status":"ok","version":"<その SHA>"}`（SHA が一致）。`prod` で `ALLOWED_RECIPIENT_EMAILS=` を空にして起動すると、`config.invalid`（変数名だけ）で終了コード 1 |
| `markdownlint-cli2 "**/*.md" "#**/node_modules"` | 0 件 |
| `grep -rn healthz app .github infra AGENTS.md` | `app/src/app.ts` のコメント 1 件だけ |

GitHub Actions と GCP の上でしか確かめられないものは、確かめていない：`terraform-plan.yml`（スライス 2 の PR）、`deploy.yml` の呼び出しと認証（スライス 2 のマージ）、`ci.yml` の `workflow_call` と `concurrency` の式、`ci.yml` のイメージの起動の確認（`jq` で版を比べる手順。同じ手順を手元の Docker で確かめた）。

### Files Changed

| File | Action | 行（本番コード） |
|---|---|---|
| `app/src/app.ts`・`app/src/config/env.ts`・`app/src/index.ts`・`app/Dockerfile`・`app/.env.example` | UPDATED | +25 / -12 |
| `.github/workflows/{deploy,deploy-dev,deploy-prod,terraform-plan}.yml` | CREATED | 238 |
| `.github/workflows/ci.yml` | UPDATED | +9 / -5 |
| `.gitignore` | UPDATED | +3 |
| `infra/envs/prod/main.tf` | CREATED | 55 |
| `infra/envs/prod/.terraform.lock.hcl` | CREATED（`terraform init` が生成） | 22 |
| `app/tests/{app,startup,config/env}.test.ts` | UPDATED | テスト（+51 / -17） |
| `infra/README.md`・`AGENTS.md`・`docs/PRPs/prds/vivastack-invoice.prd.md` | UPDATED | 文書（README に 8-(e)・10 を追加。PRD の変更の表に 24〜28 を追加、Success signal を `/health` に） |
| `docs/PRPs/plans/phase-3-infra-deploy.plan.md` | UPDATED | スライスの表の 2 行目を `complete` に |

本番コードは、追加が 353 行・13 ファイル（新しいファイル 6、更新 7。レビューの修正の後は 383 行・13 ファイル。計画の見込みは約 360 行・12 ファイル。上限は 600 行・15 ファイル）。テスト・文書を除く。計画より 1 ファイル多いのは、`app/.env.example`（スライス 1 の R1-6）を変えたため。

### Deviations from Plan

- **R1-6 を、計画の差分より優先した**（メインのセッションの指示）：
  - 計画の `app/tests/startup.test.ts` の差分にある `['prod', '', { recipient_policy: 'unrestricted' }]` は使わず、`prod` の行は変数を未設定にして起動する。
  - 既存の `app/tests/config/env.test.ts` の「`prod` で空の値が unrestricted」のテストは、`ConfigError` を期待するテストに変えた（先に RED を確認）。
  - `REQUIREMENTS` の ALLOWED_RECIPIENT_EMAILS の文と `app/.env.example` の説明を、新しい規則に合わせた。`dev` の振る舞いは変えていない。
- `infra/README.md` の 8-(c) の 4 番の注記「（terraform-plan.yml ができてから）」は、`terraform-plan.yml` ができたので消した。
- README の 10 は、計画の Task 6 の内容を、スライスの番号を使わない言い方で書いた（スライス 1 と同じ扱い）。計画にはない 2 点を足した：デプロイの流れの説明（`check` → `deploy.yml` の手順）と、ワークフローのファイル名を変えると認証を通らなくなる注意。
- PRD の変更の表に足した 5 行（24〜28）の文面は、計画の要約（①〜⑤）から書いた。

### Issues Encountered

- 初回の `pnpm check` は、`env.test.ts` の整形で `biome ci` が失敗した。`pnpm format` で直した（`biome.json` は変えていない）。
- 最初の `pnpm check` は、前面で 120 秒の上限を超えてバックグラウンドに回り、出力が残らなかったので、`timeout` を長くして前面でやり直した。
- ほかになし。

### Tests Written

| Test File | Tests | Coverage |
|---|---|---|
| `app/tests/app.test.ts` | `/health` の 1 件を直した（版を返す）。`createApp` の引数の変更に合わせた | `/health`・`createApp` |
| `app/tests/config/env.test.ts` | 追加 7 件（`APP_VERSION` が空のとき `unknown` が 5、SHA が通る 1、SHA でない値の拒否 1）。`prod` の「空の値が制限なし」5 件を、「空・空白だけ・コンマだけで `ConfigError`」4 件に置き換えた。既定の設定のテストに `version` を追加 | `APP_VERSION`・R1-6 |
| `app/tests/startup.test.ts` | `/health` の版を確かめる（`dev`・`prod` の 2 件を直した）、`prod` で空の許可リストなら終了コード 1 の 1 件を追加 | 実際の起動・R1-6 |

テストの合計は、このスライスの前の 173 件から 180 件に増えた（+7 -1 +1。計画の見込みは 179 件で、R1-6 のテストの数が違う）。

### 確かめられなかったこと（スライス 2 の PR とマージで確かめる）

- `terraform-plan.yml` が実際に動くか（PR で `Plan for dev` が成功し `No changes` と出るか。403 なら、足りない権限だけを小さい infra の PR で足す）。
- `deploy.yml` の `@main` の呼び出しと、`job_workflow_ref` の値が GCP の条件と合うか（マージで走る `deploy-dev.yml` で分かる）。
- `ci.yml` の `workflow_call` と、`concurrency` の式 `github.event.pull_request.number || github.run_id`。

### レビューの修正（R1-1〜R1-4・R1-7・R1-9・R1-10・R1-12〜R1-14。記録は `docs/PRPs/reviews/phase-3-infra-deploy-s2-review.md`）

スライス 1 の R2-1（CI の grep）・R2-3（README 8-(c) のブロック 3）・R2-4（README 9 の宛先の入力）を、ここで直した（R1-1。スライス 1 のレビュー記録は変えていない）。

- R1-1 ①：`ci.yml` の grep を `-rlE`・`--exclude-dir=.terraform`・`--include='*.tf' --include='*.tf.json'`・対象 `bootstrap modules envs`・パターン `google_secret_manager(_regional)?_secret_version|secret_data` にした。手順の本文を取り出したスクラッチで、見つかる（`.tf`・`.tf.json` の regional）が終了コード 1 でファイル名だけを出し、見つからない・`.terraform` の中は 0、grep の失敗（ディレクトリがない）は 2 になることを確かめた。いまのリポジトリは「見つからない」（0）。
- R1-1 ②：README 8-(c) のブロック 3 を、ブロック 2 と同じ `now="$(running_image)" && [ -n "$now" ] && …` の形にした。偽の `gcloud` で、同じ・違う・失敗・空の 4 通りを確かめた（同じのときだけ「同じ」と出る）。
- R1-1 ③：README 9 の入力を、コンマで分けて各要素の前後の空白だけを除く形にした（`${A// /}` はやめた）。内部の空白は形の正規表現で拒否し、空の要素（`,,`・先頭・末尾のコンマ・空白だけ）も拒否する。保存は、整えた要素のコンマ連結。本文から取り出し、偽の `gcloud` と架空のアドレスで 13 通り（一致・不一致・空・形の誤り・前後の空白・内部の空白 2 通り・空の要素 4 通り・取り消し・1 件）を確かめた。`gcloud` が呼ばれたのは一致・前後の空白・1 件だけで、保存された値は空白なしだった。`bash -c '…'` の中に単引用符は使っていない。
- R1-2：`infra/envs/prod/main.tf` に、既定値のない変数 `allowed_recipients_version`（string・null 可）を置き、説明に `null` は制限なし、版の番号なら許可リストが効く、どちらかを必ず書く、とした。コメントの変数の数を 3 つにした。`-backend=false` では `plan` が動かないので、バックエンドを除いたスクラッチの写しで `plan` を動かし、`No value for required variable` で止まることを確かめた（`validate` は通る）。README 9 に `prod` の場合を足した。
- R1-3：`terraform-plan.yml` の Plan に、`tee` の前の `sed`（`creator`・`last_modifier` の値を `(hidden)` にする）を足した。計画の例の正規表現に、引用符つきのキー（`"run.googleapis.com/creator"`）にも当たるよう `"?` を足した。偽の出力で、追加・変更（`"a" -> "b"` の両側）・削除の行が消え、ほかの行（`name`・`image`・1 行の `labels`）は変わらないこと、偽の `terraform` の終了コード 0・1・2 が pull_request と push のどちらでもジョブに伝わることを確かめた。
- R1-4：README 10 の再実行を「前に成功した実行の `deploy` のジョブだけを再実行する」に直した（`check` は動かない・元の実行から 30 日以内・`deploy.yml` は元の実行のときの版・「すべてのジョブの再実行」は `check` も動く）。**実機では未確認**と明記した。表の最後の行も合わせた。revert か修正の PR の注意は残した。
- R1-7：`deploy-prod.yml` に、`confirm` が `prod` でなければ `::error::` で失敗する最初のジョブ `confirm`（`permissions: {}`・`timeout-minutes: 2`・入力は `env` 経由）を置き、`check` はそれを `needs` にした。`deploy` は `check` を `needs` にしているので、`confirm` が失敗すると `check` も `deploy` も動かない（`always()` を使っていない）。シェルの手順は `prod`・`Prod`・空・`prod; x` で確かめた（`prod` だけ 0）。ref の確認は足していない。先頭のコメントを合わせた。ジョブの連鎖そのものは、実機では未確認。
- R1-9：`env.test.ts` の `APP_VERSION` の拒否を `test.each` の 5 件にした（メールのアドレス・短い SHA・39 桁・41 桁・大文字の 40 桁）。
- R1-10：`startup.test.ts` で `status` を本文より先に確かめる。
- R1-12：PRD の変更の表に 29 を足した（計画の D8）。
- R1-13・R1-14：README の 8-(e) と 10 の「信頼の境界」に 1 点ずつ足した。
- 検証：`pnpm check`（184 件通過。行カバレッジ 86.36%）・`terraform fmt -check -recursive infra`・`terraform -chdir=infra/envs/prod validate`・`actionlint`・`yamllint .github infra`・`markdownlint-cli2` はすべて通った。
- 計画からの違い：計画の Task 5 のコードの写し（`startup.test.ts` の `/health`・`env.test.ts` の拒否・`deploy-prod.yml`・`terraform-plan.yml` の Plan・`prod/main.tf`）は、ここの内容に合わせて直していない。実物はこの節のとおり。
- テストの件数：スライス 2 の合計は 180 件から 184 件（`APP_VERSION` の拒否が 1 件から 5 件になった）。`app/src/` は変えていない（本番のアプリのコードの変更は 0 行）。本番コードは、修正の前の 353 行から 383 行になった（ワークフロー 3 つと `infra/envs/prod/main.tf`）。

### Next Steps

- [ ] スライス 2 のレビューと PR（メインのセッション。PR で `terraform-plan.yml` が初めて動く）
- [ ] マージの後、`deploy-dev.yml` の成功までを見届ける（スライス 3 の Task 7）

### マージの後（2026-12-23）と、`plan` 用の権限の修正

- PR #10 のマージ（main `52c1a57`）で `deploy-dev.yml` が成功し、`/health` が `52c1a57` の版を返した。手元の `terraform plan` は差分なし。起動のログは `allowlist`・2 件。
- `terraform-plan.yml` は、PR でも main でも 403 で失敗した。`…-plan` のロールに `iam.workloadIdentityPools.getAttestationRules` がない。provider は、プールを読むときに `:listAttestationRules` も呼ぶ。鍵なし認証と state の読み取りは通っている。
- 修正（`fix/phase-3-infra-plan-permission`）：`plan-access.tf` に `iam.googleapis.com/workloadIdentityPools.getAttestationRules` を足した。`TF_LOG=DEBUG` で見た、プールとプロバイダーの読み取りの呼び出しは 3 つで、足りないのはこの 1 つだけ。
- テスト：権限の一覧の完全一致と、`plan_list` のロール・バケットの検査を足した（スライス 1 のレビューの R2-2）。禁止する接頭辞の検査は残し、鍵の読み取り・アカウントの借用を足した。権限を足す前は 12 件成功・1 件失敗、足した後は 13 件成功。
- レビュー（security-reviewer、1 回）：CRITICAL・HIGH は 0 件。MEDIUM 2 件のうち、権限の名前とカスタムロールで使えるかは `gcloud iam list-testable-permissions` で確かめた（GA）。禁止する接頭辞の検査がなくなっていた点は、上のとおり戻した。
- main から適用した後、`terraform-plan.yml` を再実行して確かめる（結果はスライス 3 に記録する）。
