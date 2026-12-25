# Implementation Report: Phase 8 Slack の受け口の分離

- **計画**: `docs/PRPs/plans/completed/phase-8-slack-receiver.plan.md`
- **PRD**: `docs/PRPs/prds/vivastack-invoice.prd.md`（Phase 8、Status: `in-progress`）

## スライス 1（2026-12-24、ブランチ `feat/phase-8`）

### 概要

Slack の受け口を、本体と同じイメージの別のエントリーポイント（`app/src/receiver.ts`）として作った。署名を検証し、依頼を Cloud Tasks に入れて応答するだけで、Bolt・Express・Google のライブラリを読み込まない。まだ配備していないので、Slack の動作は変わらない。

### 進め方の逸脱

- 起動時間の調査から続けて実装したため、`/dev-workflow` を使わずに始めた。計画と実装はメインのセッションが行った（`phase-planner`・`phase-implementer` は使っていない）。着手の宣言（ブランチの push）もしていない。
- 途中でユーザーと決めて、計画のレビュー・コードのレビュー・記録・PRD のフェーズの行を後から補った。タスクごとのチェックポイントはない。
- スライス 2 からは `/dev-workflow --phase 8` で進める。

### タスク一覧

| タスク | 内容 | 状態 |
|---|---|---|
| Task 1 | 共通の検査の切り出し（`event-id`・`slack-mention`・`slack-signature`・`env.ts`） | 完了 |
| Task 2 | Cloud Tasks の REST のクライアント（`tasks-rest.ts`） | 完了 |
| Task 3 | 受け口のサーバー・設定・組み立て・エントリーポイント | 完了 |
| Task 4 | CI で、受け口としての起動と、署名なしの 401 を確かめる | 完了 |

### TDD の記録

- 受け口と REST のクライアントのテストを先に書き、モジュールがないために失敗することを確かめてから実装した。
- レビューの指摘も、再現するテストを先に足した。31 件の失敗を確かめてから直した。

### 起動時間（手元の Docker。2 CPU、同じイメージ、7 回）

| | 中央値 | 最小〜最大 |
|---|---|---|
| 本体 | 0.80 秒 | 0.77〜0.85 秒 |
| 受け口 | 0.28 秒 | 0.27〜0.34 秒 |

`dev` では測っていない。手元で速くなっても `dev` で遅くなった例（#30）があるので、切り替えはスライス 4 の測定で決める。

### 検証

| 項目 | 結果 |
|---|---|
| `pnpm check` | 合格（756 件、行カバレッジ 93.77%） |
| イメージ | 受け口として起動し、`/health` は 200、署名なしの `/slack/events` は 401 |
| `yamllint`・`markdownlint-cli2` | 合格 |

### 次のスライスへの引き継ぎ

- 受け口は、呼び出し用のアカウントが `vivastack-invoice-<env>-intake` でないと起動しない。今の本体は、このアカウントを断る（403）。スライス 3 で本体を直すまで、受け口に依頼を流さない。
- 受け口に渡す環境変数は `APP_ENV`・`GCP_PROJECT_ID`・`GCP_REGION`・`CLOUD_TASKS_QUEUE`・`TASKS_INVOKER_SA_EMAIL`・`SERVICE_URL`（本体の URL）・`ALLOWED_CHANNEL_ID`・`SLACK_SIGNING_SECRET` だけである。
- 投入にかかった時間は、`slack.enqueued` の `duration_ms` に出る。

## スライス 2（2026-12-24、ブランチ `feat/phase-8-s2`）

### 概要

Slack の受け口の Cloud Run サービス（`vivastack-invoice-<env>-slack`）、2 つのアカウント（`…-slack`・`…-intake`）、その権限、失敗の警告を、モジュール `infra/modules/gcp-app/` に足した。`app/` は変えていない。`terraform apply` は行っていない（Slack の動作は変わらない）。

### タスク一覧

| タスク | 内容 | 状態 |
|---|---|---|
| Task 5 | 受け口のサービス・2 つのアカウント・権限・デプロイ用アカウントの権限・本体の `TASKS_INTAKE_SA_EMAIL`・README の 8 | 完了 |
| Task 6 | 警告（ログの一致の条件 1 つ）・通知先の ID の変数・`plan` 用のロールの権限・README の通知先の作り方・`AGENTS.md` の一覧 | 完了 |

### TDD の記録

タスク 5 と 6 は、同じモジュールの変数（`alert_notification_channel` が必須）とテストファイルを共有するので、テストを先にまとめて書き、1 回の RED → GREEN で進めた。

- **RED**（`terraform -chdir=infra/modules/gcp-app test`）：4 件の実行が失敗し、32 件がスキップされた（`Failure! 6 passed, 4 failed, 32 skipped.`）。
  - `dev_service_settings`：本体の環境変数に `TASKS_INTAKE_SA_EMAIL` がない。
  - `dev_plan_access_is_narrow`：`plan` 用のロールに `monitoring.alertPolicies.get` がない。
  - `dev_enables_the_apis_that_it_uses`：`monitoring.googleapis.com`・`logging.googleapis.com` がない（11 件でない）。
  - `dev_receiver_service_settings`：`google_cloud_run_v2_service.receiver` と `google_service_account.slack`・`intake` がない。
- **GREEN**：`42 passed, 0 failed`。途中で直したもの：テストの準備（`prod` の実行に `prod` の通知先を渡す、`refuses_mismatched_project_number` が両方のサービスの `precondition` を待つ、`enabled` を明示して値を持たせる）。
- **変異の確認**：`slack_acts_as_intake` の向き先を `tasks` に変えると `dev_receiver_roles` が失敗し、戻すと通る（アカウントの取り違えを検出できる）。そのため、テストファイルの先頭で、5 つのサービスアカウントに別々の値を `override_resource` で与えた（mock のままでは、全アカウントが同じ名前になり、取り違えを検出できない）。
- チェックポイント（commit なし）：
  - コードと、モジュールのテストが GREEN の時点（README・AGENTS.md の前）：`d6406f4882b6c61f370bfdd42e84db2a2b2863b6`
  - 文書・計画・レポートを含む最終：`35df2d9bb21e8c69eab54bfa461b493d72fce8d1`（このレポートを書く前の tree。レポートの追記後の最終の tree は報告に書く）

タスクごとに分けた tree はない（上のとおり、1 回の RED → GREEN で進めたため）。

### 変えたもの

| ファイル | 内容 |
|---|---|
| `infra/modules/gcp-app/receiver.tf`（新） | 受け口のサービス。本体（`service.tf`）にならう（`invoker_iam_disabled`・`ingress`・`deletion_protection`・最小 0・最大 2・`cpu_idle`・CPU の増強・1 秒間隔の確認・`precondition`）。環境変数は 8 つだけ（`receiver-env.ts` と照合した）。`image` と `args` を `ignore_changes` に入れる |
| `infra/modules/gcp-app/alert.tf`（新） | 警告 1 つ・条件 1 つ（`condition_matched_log`）。通知の間隔の下限 1800 秒。説明文に確かめ方と再開の方法（もう一度メンションする）。依頼文・アドレスは含まない |
| `infra/modules/gcp-app/identities.tf` | `…-slack`・`…-intake`。`…-slack` の権限は、署名の鍵の読み取り・キューへの投入・`…-intake` への `serviceAccountUser` だけ（`…-tasks` は使わせない） |
| `infra/modules/gcp-app/github.tf` | デプロイ用アカウントに、受け口のサービスだけの `run.developer` と、`…-slack` だけの `serviceAccountUser` |
| `infra/modules/gcp-app/service.tf` | 本体に `TASKS_INTAKE_SA_EMAIL`（今の本体は読まない） |
| `infra/modules/gcp-app/main.tf` | `services` に `logging`・`monitoring` を足した（`infra/bootstrap` の 5 件と重ならないことを確かめた） |
| `infra/modules/gcp-app/plan-access.tf` | `plan` 用のロールに `monitoring.alertPolicies.get` だけ足した（通知先は管理しないので、通知先の権限は足さない） |
| `infra/modules/gcp-app/variables.tf` | `alert_notification_channel`（必須。`projects/<この環境の project_id>/notificationChannels/<数字>` だけ通す） |
| `infra/modules/gcp-app/tests/module.tftest.hcl` | 上のテスト |
| `infra/README.md` | 8 を 2 つのサービスに直した（稼働中のイメージの確認、復旧の読み替え、API・追加の件数）。8-(f)「警告の通知先を作る」を足した |
| `AGENTS.md` | 手作業にするものに、警告の通知先を 1 行足した |
| `docs/PRPs/plans/completed/phase-8-slack-receiver.plan.md` | スライス 2 の Status を `complete` にした（GATE 1 の決定の未 commit の変更は残した） |

本番コード（`.tf`、テスト・文書を除く）：約 277 行・10 ファイル（新 2・更新 8。レビューの修正と、`envs/dev`・`envs/prod` を含む）。

### 検証

| 項目 | 結果 |
|---|---|
| `terraform fmt -check -recursive infra` | 合格 |
| `terraform -chdir=infra/modules/gcp-app test` | 43 件合格（レビューの指摘 R1-2 で `dev_service_account_ids` を足した。初回は 42 件） |
| `terraform validate`（`bootstrap`・`envs/dev`・`envs/prod`・`modules/gcp-app` の 4 つ。`infra/` を一時ディレクトリに写し、`init -backend=false -lockfile=readonly` の後に実行） | 4 つとも合格（`envs/dev` は通知先の ID を入れた後。`envs/prod` は、レビューの指摘 R1-1 で `alert_notification_channel` を足した後） |
| `yamllint .`・`markdownlint-cli2` | 合格 |
| カバレッジ | 該当なし（`app/` は変えていない） |

`dev` の `plan`・`apply`・`import`・state の操作・`gcloud` での作成は行っていない。

### レビューの指摘の修正（R1-1・2・4・7・8・9・10）

詳細は `docs/PRPs/reviews/phase-8-slack-receiver-s2-review.md`。要点：`envs/prod` に必須の変数 `alert_notification_channel` を足した（変数は 10 → 11 個）。2 つ目の組の `requestUrl` を `/internal/tasks/` に広げ、`userAgent` を部分一致にした（RED：`dev_alert_policy` が失敗 → GREEN）。`intake`・`slack` の `account_id` のテストを足した。警告の説明文に 1 日 20 件の上限と、前の通知からのログも見ることを書き、件名を断定しない書き方にした。README の 8-(c)・8-(f) を直した（手順 3 のコマンドは、実行して確かめていない）。

2 回目のレビューの後、対象のパスをさらに `/internal/` に広げた（R2-2）。残した限界：User-Agent を偽った呼び出しを続けられると、通知の上限を使い切られ、本物の失敗の通知が隠れる（R2-1）。

### 計画からの逸脱と判断

- 本番の件数：API は 9 → 11 件（`logging`・`monitoring`）。モジュールの適用後の状態を数えた結果、初回の適用は 1 回目が 19 件（API 11・秘密の値の入れ物 8）、2 回目が 38 件。README の「17 件」「29 件」をこれに直した（適用後の状態は 57 件。足したのは 11 件で、残りの 46 件は、元の 17＋29 と合う）。
- 受け口の `timeout` は 30 秒にした（本体は 300 秒）。受け口は 10 秒で諦めるため、300 秒は要らない。計画に指定はなかった。
- `alert_notification_channel` は、形に加えて「この環境の `project_id` のもの」であることまで検査する（別の環境の通知先を渡す間違いを、`plan` の前に止める）。ID にプロジェクト番号を使うと通らない（`gcloud` が返す名前は、プロジェクト ID を使う見込み）。
- 警告の通知の間隔は 1800 秒にした（計画は「下限を付ける」だけ）。再試行は最長で約 20 分なので、1 件の失敗が 1 通にまとまる。ただし 30 分以内の別の失敗は、通知されない（再開の説明文に、30 分に 1 回までと書いた）。
- 警告に `severity = "ERROR"` と `enabled = true` を明示した（`enabled` は、書かないとテストで値が取れない）。
- README の 8-(c)：受け口のサービスを**初めて作る適用**だけ、`services=app` にする。まだ受け口がなく、イメージを読めないため。

### 確かめられなかったこと（`apply` の後に、メインのセッションが確かめる）

- `plan` が、期待の追加だけ（本体の `TASKS_INTAKE_SA_EMAIL` の追加と、本体のほかの差分なし。受け口のサービス・2 つのアカウント・IAM・警告・2 つの API の追加）になること。適用後の差分なし。
- `plan` 用のロールが、警告の再読み込みに足りること（`monitoring.alertPolicies.get` だけを足した。実機では未確認。足りなければ README の 8-(e) の 403 の手順）。
- フィルタの実機での一致：構文は公式の資料で確かめた（演算子の優先順位は NOT → OR → AND なので、すべての組を括弧で囲んだ。`log_id`・`:`・比較演算子）。`userAgent` が `Google-Cloud-Tasks` であることと、401 が WARNING であることは、依頼の文面にある実際のログの確認に依る。ERROR のログと、`prepare` の 2xx 以外を、わざと起こして通知が届くこと（計画のタスク 6 の検証）は未実施。
- 通知先を `gcloud beta monitoring channels create` で作ること（README の 8-(f) の手順は、手元で JSON の形と 0600 の権限だけを確かめた。`gcloud` は実行していない）。メールの通知先の `verificationStatus` が何になるかは未確認。
- 受け口の見本のイメージの `/health` が 200 になること（README の 8-(c) の確認の行）。
- 通知先のアドレスは、どのファイルにも書いていない。

### 実装の後に、メインのセッションが確かめたこと（2026-12-24）

- 通知先を `dev` に 1 件作り（無料。アドレスは表示していない）、ID を `infra/envs/dev/main.tf` に入れた。アドレスは README の `read -s` でなく、手元のファイルから 0600 の一時ファイルに写して渡した。`gcloud beta monitoring channels create` は動き、返る ID はプロジェクト ID を使う。`verificationStatus` は空、`enabled` は True。
- `envs/dev` の `terraform validate` は合格。読み取りだけの `plan`（`-lock=false`）は、追加 11・変更 2・削除 0。変更は、本体の `TASKS_INTAKE_SA_EMAIL` の追加と、`plan` 用のロールの権限の追加だけ。
- フィルタの `log_id`・`requestUrl`・`userAgent` の条件は、実際のログ（過去 7 日の Cloud Tasks からの 19 件）に一致した。2 つの組を OR でつないだ全体の一致と、通知が届くことは、適用の後に確かめる。

### 次のスライスへの引き継ぎ

- スライス 4（Slack の向き先を切り替える前）：Cloud Tasks が本体に届けられなかった失敗（OIDC のトークンを作れないなど）は、警告に出ない。キューのログを一時的に有効にして、失敗がどう記録されるかを確かめ、条件に足すかを決める（レビューの R1-5）。
- Phase 5 の計画：受け口は本体と同じキューに投入できる。送信・解除のタスク名を推測できない形にするか、キューを分ける（R1-11）。
- 本体はまだ `TASKS_INTAKE_SA_EMAIL` を読まず、`…-intake` を断る（403）。スライス 3 で直すまで、受け口に依頼を流さない。
- 受け口のサービスは、見本のイメージで作られる。`deploy.yml` が `--args=node,src/receiver.ts` を付けて更新するのは、スライス 3 のタスク 8。
- スライス 3 で直す README の 10（デプロイ）には触れていない。

### `dev` への適用（2026-12-24、PR #37 のマージの後）

- `infra/README.md` の 8-(c) の手順で、main から適用した（受け口を初めて作るので `services=app`）。追加 11・変更 2・削除 0。
- 適用の後、手元の `plan` は差分なし（終了コード 0）、main の `terraform-plan.yml` は成功。`plan` 用のロールは、警告の読み取りに `monitoring.alertPolicies.get` だけで足りた。
- 本体のイメージは適用の前と同じで、`/health` の版も変わらない。受け口の `/health` は、見本のイメージの HTML で 200。
- 警告の確認の 1 回目（12:34:46 UTC）：User-Agent を `Google-Cloud-Tasks` にした認証なしの POST は 401 になり、フィルタに一致したが、警告は発火しなかった。警告の作成（12:34:14）の 32 秒後だったため、まだ働いていなかったと見ている。
- やり直し（12:40:26 UTC）：同じ呼び出しで、12:40:50 に発火し、通知先にメールが届いた（ユーザーが確認）。
- 2 回目（13:17:05 UTC）：受け口の名前で、テスト用の ERROR ログを 1 件書いた。1 回目の警告は開いたまま。2 通目が届くかは、ユーザーの確認待ち。

## スライス 3（2026-12-24、ブランチ `feat/phase-8-s3`）

### 概要

本体の `/internal` の認証を、ルートごとの許可アカウントにした（`/internal/tasks/prepare` だけ `…-tasks` と `…-intake`、ほかは今までどおり `…-tasks` だけ）。`deploy.yml` を、本体の更新・確認の後に、受け口の更新・確認をする形にした。

### タスク一覧

| タスク | 内容 | チェックポイント（tree） |
|---|---|---|
| 7 | 本体の認証をルートごとの許可にする。`TASKS_INTAKE_SA_EMAIL` を本体の必須の設定にする | `97e793e71f8423862bf85f10760ba8bf783d61e6` |
| 8 | `deploy.yml`（本体 → 本体の確認 → 受け口 → 受け口の確認）と `infra/README.md` の 10・8 | `cd929b8ec7d6b5a180fbd1dc6b74c3d79e75cc16` |

### TDD の記録

- RED（タスク 7）：テストを先に書き、`pnpm exec vitest run tests/app.test.ts tests/utils/oidc-auth.test.ts tests/config tests/receiver/task-auth.test.ts` を実行。4 ファイルが失敗（60 件失敗・204 件成功）。理由は、`allowedServiceAccounts` を受け取らず `toLowerCase` で落ちること、`createInternalOidcAuth`・`TASKS_INTAKE_SA_EMAIL` がないこと。
- GREEN：実装の後、同じファイルに `tests/receiver`・`tests/startup.test.ts`・`tests/index.test.ts` を足して 10 ファイル・326 件が成功。受け口が読み込むファイルの数の上限（`tests/receiver/startup.test.ts`）も成功。本体の変更は、受け口が読むファイル（`config/env.ts` だけ。ファイルの数は変わらない）と `utils/oidc-auth.ts`（受け口は読まない）に収まる。
- 変異の確認：ルーターの `strict`・`caseSensitive` を外すと、末尾の `/`・大文字小文字のテスト 4 件が失敗する。prepare のルートの前に `app.use('/internal', prepareOidcAuth)` を置く形にしても、2 件が失敗する。

### 変えたもの

| ファイル | 変更 |
|---|---|
| `app/src/utils/oidc-auth.ts` | `allowedServiceAccount`（1 つ）を `allowedServiceAccounts`（複数。空は生成時に例外）に変更。`createGoogleIdTokenVerifier`・`createInternalOidcAuth(config, logger, verifier?)`（設定の `serviceUrl`・`tasksInvokerSaEmail`・`tasksIntakeSaEmail` を直接受け取る。既定は `…-tasks` だけ、`prepareOidcAuth` は `…-tasks` と `…-intake`。検証器を共有）を追加。メールの比較は同じ条件（小文字・`email_verified`） |
| `app/src/app.ts` | `InternalAppRoutes` に `prepareOidcAuth` を追加。`/internal/tasks/prepare`（POST）だけを `strict`・`caseSensitive` のルーターで先に受け、認証 → 本文の解析（64kb）→ ハンドラの順にする。POST 以外はルーターを抜けて既定の認証へ進む。それ以外は従来どおり `app.use('/internal', oidcAuth)`（既定拒否）。`/internal` の `express.json` は消した |
| `app/src/config/env.ts` | `TASKS_INTAKE_SA_EMAIL`（必須）を本体の設定に追加し、`…-intake`（`APP_ENV`・`GCP_PROJECT_ID` と一致）を検査する。検査を `checkAccount(field, role)` にまとめ、`checkTasksAccount` はその呼び出しにした。`receiver-env.ts` は変えていない |
| `app/src/index.ts` | `createInternalOidcAuth(config, defaultLogger)` で 2 つの認証を作る（項目の対応は書かない） |
| `app/.env.example`、`.github/workflows/ci.yml` | `TASKS_INTAKE_SA_EMAIL` を足す。ほかに環境変数の一覧を持つ文書・設定はなかった（grep で確認。`infra/` のモジュールは適用済み） |
| `.github/workflows/deploy.yml` | 「本体の更新 → 本体の確認 → 受け口の更新（`--args=node,src/receiver.ts`）→ 受け口の確認」。確認は、step が一時的なスクリプト（`$RUNNER_TEMP/wait-for-version.sh`）に書いて 2 回呼ぶ。URL の形・版の形の検査・12 回（5 秒おき）の待ちは同じ |
| `infra/README.md` | 10 の流れ・失敗の表（本体だけが新しい 2 行を追加）・戻す順番・ジョブだけの再実行、8 の見本のイメージの記述 |
| テスト | `tests/app.test.ts`（アカウントごとの許可、パスの変形、メソッド）、`tests/utils/oidc-auth.test.ts`、`tests/config/env.test.ts`、`tests/startup.test.ts`、`tests/helpers.ts`、新規 `tests/receiver/task-auth.test.ts` |

### 本体の認証についての確認

- 受け口が作るタスク（`tests/receiver/task-auth.test.ts`）：署名つきのメンションを受け口に送り、作られたタスクの `oidcToken`（アカウントと audience）と本文を、本体の `createApp` と `createInternalOidcAuth` に、本体の設定（`loadConfig`）から作った値で渡す。受け口の `TASKS_INVOKER_SA_EMAIL` は本体の `TASKS_INTAKE_SA_EMAIL` と同じ値にする。`/internal/tasks/prepare` は 200、同じトークンで `/internal/tasks/other` は 403、audience が違えば 401。検証器は Google の代わりの偽物（audience の一致とメールの取り出しだけを本物と同じにした）。署名の検証そのものは確かめていない。
- `…-intake` が届かないこと（13 通りと OPTIONS。1 つの表で、行ごとに …-intake と …-tasks の状態を `toBe` で確かめる）：未知のパス、`/prepare/send`、末尾の `/`、`PREPARE`、`/INTERNAL`、`//internal`、`/internal//tasks`、`%70repare`、`%69nternal`、`addRoutes` のルート、GET・PUT・DELETE。`/internal` の下は …-intake に 403、`/internal` の外（`//internal`・`%69nternal`）は 404。ハンドラは呼ばれない。`…-tasks` は、未知のパスで 404（今と同じ）。
- 認証は本文の解析より前（`{invalid-json` を別のアカウントで送ると 403）。

### レビューの指摘の修正（R1-1〜R1-8・R1-11。記録は `docs/PRPs/reviews/phase-8-slack-receiver-s3-review.md`）

- R1-1：`createInternalOidcAuth` が設定（`Pick<Config, 'serviceUrl' | 'tasksInvokerSaEmail' | 'tasksIntakeSaEmail'>`）を受け取る形にし、`index.ts` から項目の対応を消した。`task-auth.test.ts` と `app.test.ts` の `serveWithInternal` が同じ関数を使う。2 つのアカウントを一時的に入れ替えると、`app.test.ts` 8 件・`task-auth.test.ts` 2 件が落ちることを確かめて戻した。
- R1-2：今の受け口のペイロードを固定した値（`PAYLOAD_OF_RECEIVER_V1`）にして、本体の検査が受け付けること・受け口が同じものを作ることをテストにした。変更の規則（本体が新旧を受ける PR を先に出す・値は書き換えずに足す）をコメントに書いた。本番コードは変えていない。
- R1-3：`app.use('/internal', express.json(...))` を消した。R1-4：パスの表記ゆれの 2 つの表を 1 つにまとめた。R1-5：Cloud Tasks への呼び出しが見つかったことを先に確かめる。
- R1-6：テスト（OPTIONS がトークンなしで 401・…-intake で 403）を先に書いて 200 で失敗することを確かめ、`createPrepareRouter` で POST 以外を `next('router')` にして直した。R1-11：`createPrepareRouter` の JSDoc に `@param`・`@returns` を足した。
- R1-7：`infra/README.md` の 10 に、このスライスのマージより前の実行は再実行しない、と足した。
- R1-8：`as LoginTicket`、`task-auth.test.ts` を 3 つの確認に分けた（受け付け・prepare 以外・audience 違い）、サーバーの終了を待つ。

### 検証

- `cd app && pnpm check`：lint・型 PASS、30 ファイル・800 件成功、カバレッジ 行 93.73%・分岐 91.77%・関数 93.94%（`oidc-auth.ts` は行 98.18%）。
- `yamllint .`：終了コード 0（`.yamllint` の警告は既存）。`markdownlint-cli2`：0 件。
- `actionlint`：`ci.yml` は問題なし。`deploy.yml` は、既存の `concurrency.queue`（手元の actionlint が未対応）だけを指摘する。その行を除いた写しでは、shellcheck も含めて問題なし。
- Docker（手元）：ci.yml の「Answer the health check」と同じ起動で、`/health` が 200 と本アプリの版を返す。認証なしの `POST /internal/tasks/prepare` は 401。作ったコンテナとイメージは消した。

### `deploy.yml` の手元の確認

`deploy.yml` は実行して確かめられない。「Define the version check」以降の step を、YAML から取り出してそのまま bash（`-eo pipefail`）で順に動かし、`curl`・`gcloud`・`sleep` を一時ディレクトリの偽物に替えた（repo には残していない）。1 つが失敗したら後の step を動かさない、という GitHub Actions と同じ扱いにした。

| 場面 | 結果 |
|---|---|
| 成功 | 5 つの step がすべて成功。`gcloud` は本体 → 受け口の順に 1 回ずつ。受け口には `--args=node,src/receiver.ts`。それぞれ版を確認して、サマリに書く |
| 本体の確認の失敗（古い版が返り続ける） | 本体の確認が 12 回で失敗（`::error::…-app: expected version …, but it answered with '1111…'`）。受け口の更新・確認は動かず、`gcloud` は本体の 1 回だけ |
| 受け口の確認の失敗（見本の HTML が 200 で返り続ける） | 12 回待って失敗。jq の解析の失敗は待ちを止めず、最後に `::error::…-slack: expected version …, but it answered with 'unknown'.` で終わる（終了コード 1） |

- 時間：`deploy-dev.yml` の直近 6 回は、チェックを含めて約 2.5〜3.5 分。デプロイのジョブの 15 分は、本体と受け口の 2 回の更新（それぞれ 1 分前後の見込み）と確認（最長 3 分）を足しても足りると判断し、変えていない。実機では未確認。
- 見本のイメージから替わる最初の更新：新しいリビジョンの準備ができるまでは、見本の HTML が返る。それは待ちの中で解消するはずだが、実機では未確認。

### 計画からの逸脱と判断

- 本体に `strict`・`caseSensitive` のルーターを使ったので、`…-tasks` が `/internal/tasks/prepare/`（末尾の `/`）や `PREPARE` を呼ぶと、今までのハンドラでなく 404 になる。Cloud Tasks は受け口・本体とも完全一致の URL で呼ぶので影響しない。許可を広げない側に倒した。
- 計画の「主なファイル」にない `app/tests/receiver/task-auth.test.ts` を足した（受入の「受け口が作るタスクを、本体の検査がそのまま受け付ける」を、アカウントと audience まで固定するため）。
- `infra/modules/gcp-app/service.tf` の `TASKS_INTAKE_SA_EMAIL` の上のコメントは、「今の本体は読まない」のまま古くなった。このスライスでは `.tf` を変えないので直していない（次の infra の変更で直す）。

### 確かめられなかったこと

- `deploy-dev.yml` の実行（マージの後）：受け口が見本から替わるときの版の確認、`--args` が `ignore_changes` と合うこと、受け口の起動。
- 本物の Google の ID トークンでの検証（偽の検証器を使った）。
- `dev` で、受け口のアカウントが `/internal/tasks/prepare` だけを通ること（スライス 4 の前に、メインのセッションが確かめる）。
- スライス 6（infra）で直すコメント：`service.tf`・`identities.tf` の「今の本体は読まない」「スライス 3」と、`alert.tf`（Cloud Tasks を通さずに送られた 403 は対象外であること）（レビューの R1-9）。
- スライス 4 で書くこと：Slack の向き先を替えた後に、本体の `…-intake` の許可を戻す（revert する）ときは、先に Slack の向き先を本体に戻す（R2-5）。
- `alert.tf` のコメントと違い、Cloud Tasks を通さずに直接送られた 403 は、警告に出ない（WARNING の `oidc.rejected` だけが残る）。

## スライス 4（2026-12-25、ブランチ `feat/phase-8-s4`）

### 概要

停止した状態からの応答を `dev` で測り、受け口の起動の確認を直してから（PR #39）、Slack の向き先を受け口に切り替えた。

### 停止した状態の測定（タスク 9）

受け口の `server.stopping` のログで停止を確かめた直後に、署名付きのメンションを受け口に直接送った。どの回も、送った後に新しいインスタンスの `server.started` があることを確かめた。署名の鍵は、メモリの中だけで使った。

単位はミリ秒。「到着 → 投入」と段階の内訳は、Cloud Run と受け口のログの時刻から計算した。「手元」は、手元の PC で測った応答までの経過時間（DNS・TLS・通信を含む）である。

| 起動の確認 | 回 | 到着 → 投入 | 起動 → 待ち受け | 待ち受け → 確認の成功 | 確認の成功 → 投入 | 手元 |
|---|---|---|---|---|---|---|
| HTTP・1 秒おき（直す前） | 1 | 1,527 | 1,030 | 187 | 306 | 1,561 |
| 〃 | 2 | **2,779** | 1,486 | **988** | 298 | 2,697 |
| 〃 | 3 | 2,482 | 1,450 | 751 | 276 | 2,473 |
| TCP（直した後） | 1 | 1,386 | 1,061 | ほぼ 0 | 325 | 1,429 |
| 〃 | 2 | 1,094 | 772 | 12 | 307 | 1,133 |
| 〃 | 3 | 1,390 | 1,041 | ほぼ 0 | 347 | 1,434 |
| 〃 | 4 | **1,475** | 1,123 | 3 | 346 | 1,519 |
| 〃 | 5 | 1,406 | 1,092 | ほぼ 0 | 313 | 1,476 |

**判定：合格**（直した後の最大は、ログの時刻で 1.48 秒、手元で 1.52 秒。基準は 2.7 秒未満）。測定の 8 件の依頼は、本体がどれも 1 回で受け付け（200）、プレビューを 1 つずつ出した。投入からプレビューまでは約 3 秒（この間、本体は日中の呼び出しで起動していた）。

- 直す前の 2・3 回目は、手元の値がログの時刻から計算した値より短い（あり得ない）。手元の PC（WSL）の時計のずれと見ている。原因は確かめていないので、判断にはログの時刻を使う。直す前の 2 回目は、手元では 2.697 秒だが、実際には基準を超えていた。
- 直す前の応答がばらついたのは、1 秒おきの確認と待ち受けの開始がずれると、最大で約 1 秒待つためである。1 秒は設定できる最短の間隔である。
- 受け口の起動の確認を、Cloud Run の既定と同じ TCP（240 秒・1 回）に変えた（PR #39。main から適用し、適用の後の差分なし）。待ち受けとほぼ同時に確認が通るようになり、この待ちがなくなった。公式の資料には、TCP の確認がどれだけ早く気づくかは書かれていない。
- 直す前の測定は、適用のため 3 回で止めた。

### 計画からの逸脱と判断

- 計画の「収まらなかったとき」の順（① Zod・pino を外す）より先に、起動の確認を直した（ユーザーの判断、2026-12-25）。遅れの原因が、読み込みではなく確認の間隔だったためである。infra の変更なので、別の PR（#39）にした。
- 引き継ぎの R1-5（Cloud Tasks が本体に届けられなかった失敗が、警告に出ない）：公式の資料に、キューのログを `resource.type="cloud_tasks_queue"` と `jsonPayload.attemptResponseLog.status!="OK"` で選べると書かれていた。設定の誤りがないことは今回の測定で確かめたので、キューのログの有効化と警告の条件への追加は、infra だけを変えるスライス 6 で行う。

### 切り替えと受入（タスク 10）

- 2026-12-25 02:48 UTC に、ユーザーが Slack の管理画面で Request URL を受け口に変えた。Slack の検証（`url_verification`）には、受け口が 200 を返した。**スライス 5 は、この時刻から 1 日以上、エラーと、本体の `/slack/events` への到着がないことを確かめてから始める。**
- 投稿は、Slack の MCP でユーザーの名前から行った。取引先・宛先・PDF はテスト用である。停止は `server.stopping` のログで確かめてから投稿した。

| 受入の条件 | 結果 | 判定 |
|---|---|---|
| 停止した状態で投稿し、応答が 3 回とも 3 秒未満で、再送がない | 到着 → 投入は 1.68 秒・2.61 秒・1.94 秒。どの依頼も、Slack からの到着は 1 回だけ | 合格 |
| 署名なし・不正な署名・5 分を超えた時刻は 401。許可外のチャンネルは、投入せずに 200 | そのとおり（2 回ずつ）。同じ `event_id` の 2 回目は 200 で、タスクは増えない | 合格 |
| 依頼からプレビューまでが、今と同じ内容で 1 つだけ出る | 切り替えの直後の 1 件と、受入の 1 回目で、今と同じプレビューが 1 つずつ出た。受入の 2・3 回目は下の「受入の途中で入った変更」 | 合格（2 件で確認） |
| 失敗の警告が、通知先に届く | 今日の 00:37 UTC のテスト（下）と、スライス 2 のテスト 2 回の、計 3 通が届いた（ユーザーが確認）。警告が開いたままでも、新しい失敗は通知される | 合格 |
| ログに、依頼文・署名・トークンが出ない（NFR-06） | 2 つのサービスのログ 129 件で、依頼文・署名・トークン・メールアドレス・Drive のリンクは 0 件（監査ログを除く） | 合格 |

ほかに確かめたこと：

- `…-intake` の権限の範囲：`…-intake` のトークンを付けた Cloud Tasks のテスト用タスクで、登録のない `/internal/tasks/other` を呼ぶと 403（本物の Google の ID トークン）。`/internal/tasks/prepare` は 200。テスト用タスクは消した。
- 切り替えの後、本体の `/slack/events` への到着は 0 件。ERROR 以上のログは、2 つのサービスとも 0 件（00:33〜03:50 UTC）。
- 受け口が受け取ってからプレビューか案内が出るまでは、停止した状態から約 5〜6 秒（本体は起動していた）。

### 受入の途中で入った変更

03:14 UTC に、並行して進めている Phase 5 のスライス 1（PR #40）がマージされ、`dev` の本体が替わった。その後の依頼（受入の 2・3 回目）は、プレビューでなく「Drive から内容の識別値（SHA-256 ハッシュ値）を取得できない」という案内になった。依頼は受け口から本体に正しく届いているので、受け口の合否には影響しない。原因は Phase 5 の側で確かめる（Drive がテスト用の PDF の `sha256Checksum` を返していないように見えるが、確かめていない）。

### 次のスライスへの引き継ぎ

- 投入（トークンの取得とタスクの作成）は、11 回のうち 10 回は約 0.3 秒だが、1 回だけ 1.1 秒かかった（受入の 2 回目）。停止した状態からの起動と重なると 2.6 秒になる。Phase 5 の `/slack/interactions` は再送がないので、応答の時間を見直すときはこの分も見込む。
- スライス 5 の `dev` での依頼 1 件は、上の Phase 5 の問題が直ってから確かめる。
- 測定と受入で、`dev` のチャンネルにテスト用のプレビューが 10 件（測定のスレッドに 8 件）残っている。

## スライス 5（2026-12-25、ブランチ `feat/phase-8-s5`）

### 概要

本体から、Slack のイベントの入口（`POST /slack/events`）・Bolt・Firestore のエンキューのリース・Cloud Tasks のライブラリ・署名の鍵の設定を外した（コードだけ。infra は変えていない）。Slack の向き先は 2026-12-25 02:48 UTC から受け口なので、本体のこの入口は使われていない。マージの条件は、はじめ切り替えから 1 日以上としていたが、ユーザーの決定で約 4 時間に短縮した（計画の「戻し方」）。

### タスク一覧

タスク 11 は 1 つなので、3 つに分けてチェックポイントを取った。

| 段階 | 内容 | チェックポイント（tree） |
|---|---|---|
| (a) | 突き合わせ、移すテストの追加、RED | `065ac8438501c811c9893f02f053a3379fca1f47` |
| (b) | 本体のコードと依存の削除、GREEN | `5b7e7f2d89f4d85daf0c94c0277efaeb1a2221ee` |
| (c) | 文書（`infra/README.md`・`AGENTS.md`・このレポート・計画の表） | `5ff26e3f3623fb96efdd961304f5cd27db77e047`（この欄を書く前の状態） |

(b) の tree には、(b) の前に書いた `infra/README.md`・`AGENTS.md` の変更も入っている。(a) の tree には、まだ消していない `slack-events.test.ts`・`tasks.test.ts` が残っている。

### TDD の記録

- RED（(a)）：先に、本体が署名の鍵なしで読み込めること・読み込むファイルに Bolt と Cloud Tasks のライブラリがないこと・`POST /slack/events` が 404 になることのテストを書いた。
  - `pnpm exec vitest run tests/config`：4 件失敗・198 件成功。理由は、本体の設定が `slackSigningSecret` を返すこと、`SLACK_SIGNING_SECRET` が空・短いと `ConfigError` になること。
  - `pnpm exec vitest run tests/startup.test.ts`：7 件失敗・9 件成功。本体が `config.invalid`（`SLACK_SIGNING_SECRET must be at least 16 non-whitespace characters`）で終わるため。新しく書いた 2 件（404・読み込みの確認）のほか、本体を起動して待つ既存のテストも、同じ理由で失敗した（ここでは、署名の鍵を渡さない形に直したため）。
  - 読み込みの確認の正規表現（`@slack[/+](bolt|oauth|socket-mode)|@google-cloud[/+]tasks`）は、削除の前の本体が実際に `@google-cloud+tasks@7.4.1/…` を読み込んでいたことで、一致することを確かめた。
- 移したテスト（下の突き合わせ）は、すでにある本番コードを確かめるので、書いた時点で成功した（RED にならない）。
- GREEN（(b)）：削除の後、`pnpm typecheck` が通り、`tests/config`・`firestore`・`startup`・`index`・`receiver`・`domain` の 17 ファイル・538 件が成功。全体は `pnpm check` で、33 ファイル・937 件が成功した。
- 確かめられていないこと：終了のときに `db.terminate()` が呼ばれること。起動のテストは、SIGTERM で終了コード 0 になり、`server.close_failed` が出ないことだけを確かめる（Firestore に接続する前は、`terminate()` を呼ばなくても終了する）。呼び出しは 1 行（`closeResources([() => db.terminate()], …)`）。

### 消したテストと、受け口・domain 側のテストの突き合わせ

消したテストは `handlers/slack-events.test.ts`（520 行）・`services/tasks.test.ts`（108 行）と、`services/firestore.test.ts` の `createEventStore` の節。

#### `handlers/slack-events.test.ts`

| 消したテストが確かめていたこと | 受け口・domain 側のテスト | 結果 |
|---|---|---|
| 署名なし・別の鍵・6 分前の時刻・未来の時刻（+305 秒）・小数の時刻・形の誤った署名・署名なしの `url_verification` は 401。署名つきの `url_verification` は challenge を返す。署名の鍵がログに出ない | `tests/receiver/server.test.ts` の「signature (TC-NFR-01-01)」（6 通りの 401。ログは `slack.signature_rejected` の 1 行だけで署名・本文なし）と、`url_verification` のテスト | 対応あり |
| 本文を変えると 401、マルチバイトの本文を受け付ける | 同じ（「rejects a body that was changed after signing」「verifies the raw bytes」） | 対応あり（新しい確認） |
| `app_mention` 以外のイベント（`reaction_added`）は 200 で処理しない | `server.test.ts` の「another event type」・「another payload type」（`message` と `app_rate_limited`。`reaction_added` そのものではないが、同じ分岐） | 対応あり |
| 許可外のチャンネルは 200 で投入せず、`slack.event_ignored`・`disallowed_channel` を残す（TC-FR-01-01） | `server.test.ts` の「TC-FR-01-01: ignores a channel that is not allowed」。`domain/slack-mention.test.ts` にも追加 | 対応あり |
| 無視する形 14 通り（`bot_id`・空の `bot_id`・`subtype`・空の `subtype`・不正な user・user なし・不正な `event_id`・予約の `event_id`・ts なし・`thread_ts` の型と形・text なし・空白だけ・4001 字） | `server.test.ts` の 12 通りは、空の `bot_id`・空の `subtype`・user なし・`bad/id`・ts なし・`thread_ts` の文字列の誤り・text なしを**含まない**。`parseAppMentionEvent` には直接のテストがなかった | **足りなかったので移した**：新規 `tests/domain/slack-mention.test.ts`（16 通りの無視する形と、`event_id` が不正な 6 通り、`event` が不正な 3 通り、4000 字ちょうどの受け付け） |
| `event_id` の形（`bad/id`・予約形式・129 字）の検査 | `server.test.ts` は予約形式と欠落だけ。`domain/event-id.ts` に直接のテストがなかった | **移した**：新規 `tests/domain/event-id.test.ts`（受け付ける 6 つ・断る 8 つ・`assertValidEventId`） |
| 投入する内容（`threadTs` は、トップレベルの投稿では `ts`、スレッドでは `thread_ts`）（TC-FR-01-04） | `server.test.ts` は `thread_ts` ありの 1 通りだけ。`ts` への代替は受け口のテストになかった | **移した**：`domain/slack-mention.test.ts` の最初の 2 件 |
| 応答が 3 秒未満、ログに依頼文・宛先・Bot トークン・署名の鍵が出ない（NFR-06） | `server.test.ts` の「enqueues a mention…logs no request text」（依頼文・宛先・鍵の不在）。3 秒は、`dev` の測定（スライス 4）で確かめた | 対応あり（時間は自動テストなし） |
| 同じイベントの 2 回目は 200 で、再投入しない（TC-FR-01-02） | `server.test.ts` の「TC-FR-01-02」（`duplicate` で 200・`slack.event_duplicate`）。`tasks-rest.test.ts` の `ALREADY_EXISTS` | 対応あり。Firestore のリースによる判定は消えた |
| 投入の失敗は 500・ERROR ログ・失敗の内容がログに出ない。次の再送は成功する（TC-FR-01-03） | `server.test.ts` の「answers 500 when enqueueing fails」（`slack.enqueue_failed`・メールアドレスが出ない）。再送は新しいリクエストで、受け口に状態がないので、別のテストはない | 対応あり |
| 本文 64 KB 超は 413、不正な JSON は 400 | `server.test.ts` の「answers 413…（宣言あり・chunked）」「answers 400…」 | 対応あり |
| `enqueue_in_progress` で 503（リースが有効なとき） | なし | **対象外**：Firestore のリースがなくなったため。再送は `ALREADY_EXISTS` で判定する |
| `markEventEnqueued` の失敗・`false`、`markEventFailed` の失敗、`claimSlackEvent` の例外、Bolt の `UnknownError` の取り出し | なし | **対象外**：リースと Bolt がなくなったため |
| `createSafeBoltLogger`・`emptyErrorCode` | なし | **対象外**：Bolt と Express のルーターがなくなったため。受け口は、固定のエラー本文を持つ |

#### `services/tasks.test.ts`

| 消したテストが確かめていたこと | 受け口側のテスト | 結果 |
|---|---|---|
| 決まったタスク名（`prepare-<event_id>`）・`dispatchDeadline` 180 秒・URL・ヘッダ・本文・OIDC トークンのアカウントと audience | `tests/services/tasks-rest.test.ts` の「creates a task named after the event, signed as the tasks account」。受け口が作るタスクを本体の検査が受け付けることは `tests/receiver/task-auth.test.ts` | 対応あり |
| `ALREADY_EXISTS` は成功。それ以外のエラーは投げ直す | `tasks-rest.test.ts` の「reports a task that already exists as a duplicate」「treats %s as a failure」（ほかの 409）・「throws the status only」（403） | 対応あり（gRPC の code 6 は HTTP の 409 に変わった） |
| 2 秒（既定）を超えたら失敗する | `tasks-rest.test.ts` の「gives up after the time limit」（上限は 200 ミリ秒に変えて確かめる。既定は 2000） | 対応あり |
| 不正・予約の `eventId` は、Cloud Tasks を呼ぶ前に断る | `tasks-rest.test.ts` の「refuses an invalid event id before any request」（`../x`）。形の検査そのものは `domain/event-id.test.ts` | 対応あり |
| `close` が Cloud Tasks のクライアントを閉じる | なし | **対象外**：REST で呼ぶのでクライアントがない |

#### `services/firestore.test.ts` の `createEventStore` の節

| 消したテストが確かめていたこと | 残した・移したテスト | 結果 |
|---|---|---|
| `claimSlackEvent`・`markEventEnqueued`・`markEventFailed`（新規・重複・リースの有効と期限切れ・`FAILED` の再取得・文書の閉じた失敗・リーストークンの照合） | なし | **対象外**：エンキューのリースがなくなったため |
| 古い入口が作った `status`（`ENQUEUING`・`FAILED`・`ENQUEUED`）と `enqueueLease*` を持つ文書を、`claimPrepare` が今と同じに扱う | **移した**：`createPrepareStore` の節に、3 つの状態の文書を `claimPrepare` で取得でき、`status`・`enqueueLeaseToken`・`channelId` が変わらないテストを足した | 移した（計画の「残すもの」） |
| 不正な `eventId` は例外 | **移した**：`createPrepareStore` の `claimPrepare`・`markPostAttempted`・`markPrepareDone`（`createPrepareStore` には、このテストがなかった） | 移した |
| トランザクションの `maxAttempts: 2` とタイマーの解除 | **移した**：`claimPrepare` で確かめる | 移した |
| トランザクションの時間切れ | **移した**：`claimPrepare`・`markPostAttempted`・`markPrepareDone` で確かめる | 移した |
| `close` が Firestore を終了する | なし（`db.terminate()` を `index.ts` で呼ぶ。上の「確かめられていないこと」） | 本番コードの 1 行だけ。テストなし |

### 変えたもの

| ファイル | 変更 |
|---|---|
| `app/src/handlers/slack-events.ts`・`app/src/services/tasks.ts` | 削除（287 行・138 行） |
| `app/src/services/firestore.ts` | `EventStore`・`createEventStore`・`ClaimSlackEventResult`・`ENQUEUE_LEASE_TTL_MS` を削除。`EventStoreOptions` を `FirestoreStoreOptions` に改名。モジュールの説明を直した。`claimPrepare`・`postAttempted`・`slack_events` は変えていない |
| `app/src/index.ts` | Slack のルーターとタスクの投入の結線を外し、`createApp` に追加のルートを渡さない。終了のときは `db.terminate()` を閉じる |
| `app/src/config/env.ts` | 本体の `SLACK_SIGNING_SECRET`・`slackSigningSecret` と `CLOUD_TASKS_QUEUE`・`cloudTasksQueue` を削除。`nonBlankSecret` を export（受け口が使う） |
| `app/src/config/receiver-env.ts` | `SLACK_SIGNING_SECRET` と `CLOUD_TASKS_QUEUE` を受け口の項目として足した（検査と文言は同じ） |
| `app/src/app.ts` | `addRoutes` のコメントだけ（Slack の入口はない、と直した） |
| `app/package.json`・`app/pnpm-lock.yaml` | `pnpm remove @slack/bolt @google-cloud/tasks`。ロックファイルは 149 行の削除だけで、追加はない（ほかの依存の版は動いていない）。`pnpm typecheck` が通り、残りの依存が Bolt の型などに頼っていないことを確かめた |
| `app/.env.example`・`.github/workflows/ci.yml` | 本体の起動の `SLACK_SIGNING_SECRET` と `CLOUD_TASKS_QUEUE` を外した（受け口の起動のほうは残した） |
| `infra/README.md` | 7 の「本体に戻すとき」：Request URL を戻すだけでは戻らない。戻す順は、スライス 6 の revert の適用（適用した後だけ）→ スライス 5 の revert のデプロイ → Request URL。10 の再実行と revert の説明も同じ前提に直した |
| `AGENTS.md` | 「Slack の受け口は Slack Bolt（`ExpressReceiver`）」を、`node:http` の小さいサービス（`app/src/receiver.ts`）に直した |
| テスト | 削除：`handlers/slack-events.test.ts`・`services/tasks.test.ts`。追加：`domain/slack-mention.test.ts`・`domain/event-id.test.ts`。変更：`config/env.test.ts`・`config/receiver-env.test.ts`（署名の鍵の検査を受け口へ）・`services/firestore.test.ts`・`startup.test.ts`（署名の鍵なしの起動・404・Bolt と Cloud Tasks のライブラリを読み込まないこと） |

古い言及の探索（`app/src`・`app/tests`・`.github`・`AGENTS.md`・`infra/README.md`）：Bolt・`services/tasks.ts`・本体の `/slack/events` に触れる記述は、上で直したものだけだった。`app/src/receiver/server.ts` の「Express・Bolt・Google のライブラリを読み込まない」は、受け口の説明なので残した。過去のレポート・レビュー記録・PRD の経緯は直していない。

### 検証

- `cd app && pnpm check`：lint・型 PASS。33 ファイル・937 件成功。カバレッジ 行 94.47%・分岐 92.77%・関数 95.46%・文 94.2%（基準 80%）。`firestore.ts` は行 98.7%、`config/env.ts` は 100%。`index.ts`・`receiver.ts`（エントリーポイント）は、プロセスを起動するテストで確かめるので、カバレッジには数えない（0〜28%）。
- `yamllint .`：終了コード 0（`.yamllint`・`pnpm-workspace.yaml` の `document-start` の警告は既存）。`markdownlint-cli2 "**/*.md" "#**/node_modules"`：0 件。
- Docker（手元。イメージ `phase8s5-check:tmp` を作り、終わったらコンテナとイメージを消した）：
  - 本体（`ci.yml` と同じ環境変数で、`SLACK_SIGNING_SECRET` なし）：`/health` が 200 と版を返す。`POST /slack/events` は 404。`server.started` のログが出る。
  - 受け口（`node src/receiver.ts`）：`/health` が 200 と同じ版を返す。署名なしの `POST /slack/events` は 401。
  - 設定なしの本体：`config.invalid` で終了コード 1。

### 計画からの逸脱と判断

- 計画にない `tests/domain/slack-mention.test.ts`・`tests/domain/event-id.test.ts` を足した。`parseAppMentionEvent` と `isValidEventId` に直接のテストがなく、消す `slack-events.test.ts` が間接的に確かめていた形（上の表の「移した」）を移すため。
- `config/env.ts` の `nonBlankSecret` を export した。受け口の設定が `SLACK_SIGNING_SECRET` の検査を持つため（`sharedFields` から外した）。
- `.env.example` は、署名の鍵の行を消し、受け口だけが使う、という 1 行の説明に替えた。
- `app.ts` のコメントの修正は、計画の「主なファイル」にないが、古い記述の修正にあたる。
- 計画の「`dev` での依頼 1 件」は、このセッションでは行っていない（GCP・Slack には触れない指示のため。下）。

### 確かめられなかったこと

- `dev` での依頼 1 件（検証欄の「`dev` での依頼 1 件」）：マージの後の `deploy-dev.yml` の成功の後に、メインのセッションが確かめる（スライス 4 の引き継ぎにある Drive の SHA-256 の問題は、PR #42 で直っている）。
- マージの条件（エラーと本体の `/slack/events` への到着がない）：実装の後、2026-12-25 06:41 UTC にメインのセッションがログで確かめた。本体の `/slack/events` への到着 0 件、両方のサービスの WARNING 以上のログ 0 件、受け口への 6 件はすべて 200。長い時間がたってから出る問題は、この確認では見つからない。
- 終了のときに `db.terminate()` が呼ばれること（上のとおり、テストなし）。
- 戻し方（`infra/README.md` の 7）の手順の実機での確認。

### レビューの後の修正（記録は `docs/PRPs/reviews/phase-8-slack-receiver-s5-review.md`）

- **`CLOUD_TASKS_QUEUE` も本体の設定から外した（R1-2）。**計画では残すとしていたが、Phase 5 が使うのは送信専用の `CLOUD_TASKS_SEND_QUEUE` だった。必須のまま残すと、スライス 6 で環境変数を外したときに、本体が `config.invalid` で起動しない。RED：キューの設定を渡さない形にテストを直すと、11 件が失敗した。
- `infra/README.md` の「本体に戻すとき」の順番を直した（R1-1）。スライス 6 の適用の後は、その revert の適用を、スライス 5 の revert のデプロイより先に行う。
- 受け口の 401 と 500 で、署名の鍵がログに出ないことをテストに足した（R1-5）。
- 修正の後の `pnpm check`：33 ファイル・940 件成功。行カバレッジ 94.47%。
- PR の CI で、「loads neither Bolt nor the Cloud Tasks library」のテストが 1 回失敗した。アプリの動作ではなく、読み込んだファイルの一覧（約 15 万字）を標準出力で受け渡す途中で JSON が壊れたため（何が割り込んだかは特定できていない。手元の 30 回と、読み取りを遅らせた実行では再現しなかった）。一覧をファイルで受け渡す形に直した。

### 次のスライスへの引き継ぎ

- 本体から外す環境変数は、`SLACK_SIGNING_SECRET` と `CLOUD_TASKS_QUEUE` の 2 つ。`GCP_REGION` は残す（Q2）。本体の、署名の鍵の読み取りとキューへの投入の権限も外す。
- スライス 5 が `dev` にデプロイされた後に適用する。先に適用すると、本体が起動しない。
- `module.tftest.hcl` の、本体が署名の鍵を読めることを確かめる検査を反転する（R1-6）。

### `dev` での確認（2026-12-25、PR #44 のマージの後）

- `deploy-dev.yml` は成功。両方のサービスの `/health` が `31f6ecc…` を返した。本体の `POST /slack/events` は 404、受け口は署名なしで 401。
- テストの依頼 1 件：受け口の応答 0.29 秒、投稿からプレビューまで約 6 秒、プレビューは 1 つ。確認のための署名なしの呼び出しのほかに、WARNING 以上のログはない。

## スライス 6（2026-12-25、ブランチ `feat/phase-8-s6`）

### 概要

本体から、使わなくなった権限と環境変数を外し、日中の呼び出しをやめ、届けられなかったタスクを警告に足した（infra だけ）。早く進めるため、phase-implementer を呼ばず、メインのセッションが実装した。

### TDD の記録

- RED：モジュールのテストを先に直し、`dev_service_settings` が 4 件の理由で失敗した（環境変数、秘密の値の環境変数、読める秘密の値の一覧、キューのログの設定がない）。`terraform test` は最初の失敗で残りを飛ばすので、警告の条件と日中の呼び出しのテストの失敗は、個別には見ていない。
- GREEN：43 件成功。`terraform validate`（`dev`・`prod`）、`terraform fmt`、`yamllint`、`markdownlint-cli2` も成功。

### 変えたもの

| ファイル | 変更 |
|---|---|
| `identities.tf` | 本体の、キューへの投入（`app_enqueuer`）と署名の鍵の読み取りの権限を削除。`app_acts_as_tasks` は残す（Q2） |
| `service.tf` | 本体の `SLACK_SIGNING_SECRET`・`CLOUD_TASKS_QUEUE` を削除。`GCP_REGION` は残す（Q2）。古い説明を直した |
| `main.tf`・`variables.tf` | キューのログを有効にした（すべての試行）。`keep_warm_schedule` の既定を `null` にした（仕組みは残す） |
| `alert.tf` | 1 つの条件に、キューの `OK` で終わらなかった試行を足した。条件の数は 1 のまま。説明文も直した |
| `README.md` | 構成図から日中の呼び出しを外し、キューのログを足した |
| `infra/README.md` | 8-(a) の日中の呼び出し、8-(b) の件数（38 → 35）、8-(f) の 3 つ目の組の確かめ方 |

`dev` への `plan`（2026-12-25、適用はしていない）：追加 0・変更 3・削除 3。削除は、本体の権限 2 つと Cloud Scheduler のジョブ。

### 確かめられなかったこと（適用の後に確かめる）

- キューのログの形。公式の「ログ」のページには、項目の名前も、依頼文（タスクの本文）が入らないことも書かれていない。条件は、スライス 4 で見つけた公式の例（`resource.type="cloud_tasks_queue"`・`attemptResponseLog.status`）に合わせた。適用の後に、成功した試行が `OK` になること、依頼文がログに出ないこと（NFR-06）、届かないタスクで警告が鳴ることを確かめる。形が違えば直す。
- 本体が 2xx 以外を返した試行も、キューのログに `OK` でない `status` で出るか。出るなら、User-Agent で見分ける 2 つ目の組（偽造できる）は要らなくなるので、外す PR を出せる（レビューの R1-1）。
- 本体が停止しているときの、プレビューまでの時間（見込みは約 10 秒）。
- 初回の適用の件数（35）は、差分から計算した値で、空の環境では確かめていない。

### `dev` への適用と確認（2026-12-25、PR #45 のマージの後）

マージの後に行ったので、Phase 5 のスライス 2 の PR で記録する。

- 適用：追加 0・変更 3・削除 3。適用後の `plan` に差分はなく、`terraform-plan.yml` の main での実行も、再実行で成功した。
- 依頼 1 件（08:25 UTC）：受け口の応答 0.27 秒、プレビュー 1 つ、投稿から約 6 秒（本体は起動していた）。
- キューのログ：成功した試行の `attemptResponseLog.status` は `OK`、`severity` は INFO。項目は試行の回数・時刻・宛先の URL・タスク名だけで、本文・ヘッダー・トークンの項目はなく、依頼文もない（NFR-06）。
- 届かないタスク（宛先が `.invalid`、08:31 UTC）：`status` は `UNKNOWN`、`severity` は ERROR。警告の条件に一致したのは、この試行だけだった。警告メールの到着は、ユーザーが確認した。タスクは消した。

残り：

- 本体が 401・403 を返した試行も、キューのログに `OK` 以外で出るか。出るなら、偽造できる User-Agent の組を `alert.tf` から外せる（レビューの R1-1）。
- 本体が停止しているときの、プレビューまでの時間（見込みは約 10 秒）。
