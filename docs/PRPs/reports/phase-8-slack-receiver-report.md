# Implementation Report: Phase 8 Slack の受け口の分離

- **計画**: `docs/PRPs/plans/phase-8-slack-receiver.plan.md`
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
| `docs/PRPs/plans/phase-8-slack-receiver.plan.md` | スライス 2 の Status を `complete` にした（GATE 1 の決定の未 commit の変更は残した） |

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
