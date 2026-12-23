# Implementation Report: Phase 4 依頼からプレビューまで

- **計画**: `docs/PRPs/plans/phase-4-request-preview.plan.md`
- **PRD**: `docs/PRPs/prds/vivastack-invoice.prd.md`（Phase 4、Status: `in-progress`）
- **ブランチ**: `feat/phase-4`

## スライス 1

### 概要

Phase 4 で必要となる GCP インフラ設定（Secret Manager コンテナ 2 件の追加、最小権限 IAM への Phase 4 対象 5 Secret の追加、Cloud Run 環境変数結線、`dev`/`prod` 呼び出し更新、および `infra/README.md` §9 への 2 段階適用・Secret 投入・Drive/Sheets 準備手順の追記）をテスト先行で実装した。

### 決定事項（GATE 1 反映）

- `dev` の許可 Slack チャンネル ID（`allowed_channel_id`）: `C0CV1D0H1MY` を `infra/envs/dev/main.tf` に設定。
- `MAIL_SIGNATURE`: Phase 4 では環境変数任意（未設定時はプレースホルダ表示、Phase 5 で Secret 結線）。
- Secret 5 件の投入: スライス 1 マージ後の 2 段階適用で投入する手順を `infra/README.md` §9 に整備。

### タスク一覧

| タスク | 内容 | 状態 | チェックポイント tree |
|---|---|---|---|
| Task 1 | Terraform モジュール更新（`main.tf`, `identities.tf`, `variables.tf`, `service.tf`）とテスト（`tests/module.tftest.hcl`） | 完了 | 未取得（サンドボックス内で `.git/` が読み取り専用のため `Read-only file system` で `git write-tree` 不可） |
| Task 2 | `dev`/`prod` 呼び出し（`infra/envs/{dev,prod}/main.tf`）と `infra/README.md` §9 の更新 | 完了 | 未取得（同上） |

### TDD 記録（RED → GREEN）

- **Task 1 RED**:
  - 先に `infra/modules/gcp-app/tests/module.tftest.hcl` を更新し、新規環境変数（12 非秘密 env + 6 Secret 参照）、`secretAccessor` 6 件（`gmail-*` 除外）、8 つの Secret コンテナ、各変数の validation 拒否テスト（`project_number`, `allowed_channel_id`, `gemini_model`, `share_ttl_days` の `0`/`366`/`30.5`, Phase 4 の 5 Secret バージョンでの `latest` 拒否）を追加した。
  - 実行コマンド: `terraform -chdir=infra/modules/gcp-app test`
  - 失敗要約: `12 passed, 2 failed, 10 skipped`。`dev_service_settings` で新規環境変数・Secret 参照・IAM 6 件・Secret 8 件の不一致により失敗し、`refuses_malformed_project_number` で未宣言変数 `project_number` により失敗した。
- **Task 1 GREEN**:
  - `main.tf`・`identities.tf`・`variables.tf`・`service.tf` を実装し、同コマンドを再実行。
  - 結果: `Success! 24 passed, 0 failed.`

### 変更したファイル

- **本番コード（`infra/` Terraform、6 ファイル・+246 / -9 行）**:
  - `infra/modules/gcp-app/main.tf`（UPDATE, +2 / -0 行）: `local.secrets` に `drive-invoice-folder-id`・`spreadsheet-id` を追加（計 8 件）。
  - `infra/modules/gcp-app/identities.tf`（UPDATE, +8 / -1 行）: `google_secret_manager_secret_iam_member.app` を Phase 4 対象の 6 Secret（`allowed-recipient-emails` + Phase 4 の 5 Secret）に拡張し、`gmail-oauth-client`・`gmail-refresh-token` は除外のまま維持。
  - `infra/modules/gcp-app/variables.tf`（UPDATE, +92 / -0 行）: `project_number`・`allowed_channel_id`・`gemini_model`・`share_ttl_days`（整数制約 `floor(x) == x` 含む）・5 つの `*_version` 変数を validation 付きで追加。
  - `infra/modules/gcp-app/service.tf`（UPDATE, +87 / -0 行）: `local.service_url`・`local.secret_envs` を定義し、非秘密 env 9 件（計 12 件）と Secret 参照 5 件（`ALLOWED_RECIPIENT_EMAILS` と合わせ計 6 件）を追加。
  - `infra/envs/dev/main.tf`（UPDATE, +11 / -4 行）: `project_number = "1089256227774"`、`allowed_channel_id = "C0CV1D0H1MY"`、5 つの `*_version = "1"` を設定。
  - `infra/envs/prod/main.tf`（UPDATE, +46 / -4 行）: 新規必須変数 7 件を default なしで宣言し `module "app"` へ受け渡し。
- **テスト（1 ファイル）**:
  - `infra/modules/gcp-app/tests/module.tftest.hcl`（UPDATE, +190 / -23 行）: 既存テスト更新 + 11 件の拒否テスト追加（計 24 件）。
- **文書・計画（3 ファイル）**:
  - `infra/README.md`（UPDATE, +91 / -7 行）: §9 に Phase 4 の 5 Secret 入力スクリプト、Gemini API キー課金有効確認、`dev` テスト用 Drive/Sheets（`customers`・`send_logs` ヘッダー）準備手順、2 段階適用手順を追記。
  - `docs/PRPs/plans/phase-4-request-preview.plan.md`（UPDATE）: スライス 1 の Status を `complete` に更新。
  - `docs/PRPs/reports/phase-4-request-preview-report.md`（CREATE）: 本レポートを作成。

### Validation Commands 実行結果

| コマンド | 結果 | 備考 |
|---|---|---|
| `terraform fmt -check -recursive infra` | PASS | 差分なし |
| `terraform -chdir=infra/modules/gcp-app validate` | PASS | `Success! The configuration is valid.` |
| `terraform -chdir=infra/modules/gcp-app test` | PASS | `24 passed, 0 failed.`（offline mock provider） |
| `terraform -chdir=infra/envs/dev init -backend=false -input=false -lockfile=readonly` | 注記あり（失敗） | 既存の `.terraform/terraform.tfstate` が GCS backend を指しており、ADC 不在のオフライン環境で `storage.NewClient()` 失敗（CI の新規チェックアウト環境では成功する想定） |
| `terraform -chdir=infra/envs/dev validate` | PASS | 既存の `.terraform` 構成で `Success! The configuration is valid.` |
| `terraform -chdir=infra/envs/prod validate` | PASS | 既存の `.terraform` 構成で `Success! The configuration is valid.` |
| `trivy config --exit-code 1 --severity HIGH,CRITICAL infra` | PASS | HIGH/CRITICAL 0 件（全重要度実行時は `bootstrap/main.tf` 既存の LOW `AVD-GCP-0066` 1 件のみ、`envs/dev`・`envs/prod` は 0 件） |
| CI 相当の秘密値パターン grep（`google_secret_manager(_regional)?_secret_version\|secret_data`） | PASS | 一致なし（exit 1） |
| `gitleaks detect --no-git --redact --no-banner --source infra` | PASS | `no leaks found` |
| `markdownlint-cli2 "infra/README.md" "docs/PRPs/plans/phase-4-request-preview.plan.md" "docs/PRPs/reports/phase-4-request-preview-report.md"` | PASS（編集後に再実行して確認） | 0 issues |

### 逸脱・特記事項

- **チェックポイント tree**: サンドボックス環境で `.git/` が読み取り専用のため、`GIT_INDEX_FILE="$(git rev-parse --git-dir)/checkpoint-index" git add -A` および `git write-tree` が `Read-only file system` で失敗した。親セッションまたはサンドボックス外での commit/確認時に必要に応じ取得する。
- **`terraform init -backend=false`**: ローカル作業ツリーに Phase 3 時点の GCS backend 初期化済み `.terraform/` が残っていたため `envs/dev` で GCS 接続エラーとなった（`envs/prod` は `envs/dev` 失敗の `&&` で未実行だったため単独で `validate` を実行して PASS 確認）。`envs/dev`・`envs/prod` とも `terraform validate` は PASS 済み。
- **`service.tf` の実装形**: 5 件の Secret 環境変数は重複を避けるため `local.secret_envs` + `dynamic "env"` で記述した。

### 後続工程（スライス 1 マージ後）への引き継ぎ

- スライス 1 の PR をマージ後、スライス 2 に入る前に `infra/README.md` §9-2 の 2 段階手順（`-target='module.app.google_secret_manager_secret.this'` → Gemini 課金確認・Drive/Sheets 共有・5 Secret 投入 → 通常 `plan`/`apply` → `terraform-plan.yml` 成功確認）を `main` から実施すること。

### 1 回目レビュー修正（`R1-1`〜`R1-6`）

- **対象指摘**: `docs/PRPs/reviews/phase-4-request-preview-s1-review.md` の `R1-1`〜`R1-6`（すべて `fixed`）
- **TDD 記録（R1-2, R1-4）**:
  - RED: `infra/modules/gcp-app/tests/module.tftest.hcl` に `mock_data "google_project"` と 6 件の失敗テスト（`refuses_leading_zero_project_number`, `refuses_zero_project_number`, `refuses_mismatched_project_number`, `refuses_malformed_region`, `refuses_consecutive_dots_gemini_model`, `refuses_trailing_symbol_gemini_model`）を追加し、`terraform -chdir=infra/modules/gcp-app test` で `14 passed, 1 failed, 15 skipped`（`refuses_leading_zero_project_number` が想定通り失敗）を確認。
  - GREEN: `infra/modules/gcp-app/variables.tf`（`project_number`, `gemini_model`, `region` の validation）と `infra/modules/gcp-app/service.tf`（`data "google_project" "current"` と `lifecycle.precondition`）を実装し、`terraform -chdir=infra/modules/gcp-app test` で `30 passed, 0 failed` を確認。
- **その他修正（R1-1, R1-3, R1-5, R1-6）**:
  - `infra/envs/prod/main.tf`: 冒頭コメントの変数数を `ten variables` に更新。
  - `infra/README.md`: §8-(b) の件数（8 件 / 16 件 / 28 件）を最新化し、§9-2 ステップ 1 の既存 `dev` 更新注記、ステップ 2 の環境分離確認・Gemini API キーの API 制限設定（`Generative Language API`）・`terraform -chdir="$(git rev-parse --show-toplevel)/infra/envs/dev"` 修正、ステップ 3 の `IFS= read -r -s`・全空白拒否・5 件一括形式検証・既存版確認・再実行時無効化手順を反映。
- **レビュー後検証**:
  - `terraform fmt -check -recursive infra`: PASS
  - `terraform -chdir=infra/modules/gcp-app validate`: PASS
  - `terraform -chdir=infra/envs/dev validate`: PASS
  - `terraform -chdir=infra/envs/prod validate`: PASS
  - `terraform -chdir=infra/modules/gcp-app test`: PASS（`30 passed, 0 failed`）
  - `trivy config --exit-code 1 --severity HIGH,CRITICAL infra`: PASS
  - `gitleaks detect --no-git --redact --no-banner --source infra`: PASS
  - `markdownlint-cli2`（対象 5 ファイル）: PASS
