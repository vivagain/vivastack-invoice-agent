# Implementation Report: Phase 4 依頼からプレビューまで

- **計画**: `docs/PRPs/plans/completed/phase-4-request-preview.plan.md`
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
  - `docs/PRPs/plans/completed/phase-4-request-preview.plan.md`（UPDATE）: スライス 1 の Status を `complete` に更新。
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
| `markdownlint-cli2 "infra/README.md" "docs/PRPs/plans/completed/phase-4-request-preview.plan.md" "docs/PRPs/reports/phase-4-request-preview-report.md"` | PASS（編集後に再実行して確認） | 0 issues |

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

## スライス 2

### 概要

起動時環境変数（Phase 4 の新規 15 項目）の厳密検証、Cloud Run メタデータサーバーによる実行プロジェクト ID 照合、`/internal/*` への既定拒否 OIDC 検証ミドルウェア、暫定 `/internal/tasks/prepare` ハンドラ、および `app/.env.example`・`.github/workflows/ci.yml` の更新をテスト先行（TDD）で実装した。

### 決定事項

- `google-auth-library`（`11.4.1`）の追加および `pnpm audit --audit-level=high` は、サンドボックスのネットワーク制限（DNS 名前解決不可）のため親セッションがサンドボックス外で実行した。
- `app/src/app.ts` の `createApp` に `internal?: InternalAppRoutes`（`oidcAuth` と `prepareHandler`）を追加し、省略時も `/internal` に既定拒否ミドルウェア（`401 { error: 'unauthorized' }`）を適用することで、構成漏れによる保護欠落を防ぐ設計とした。
- `SLACK_SIGNING_SECRET` のダミー値は `gitleaks` の `generic-api-key` エントロピー検知を回避しつつ 16 文字以上の制約を満たす `test-secret-0000` を採用した。

### タスク一覧

| タスク | 内容 | 状態 | チェックポイント tree |
|---|---|---|---|
| Task 3 | 環境変数 15 項目検証（`env.ts`）・非 PII ログ項目 7 種（`logger.ts`）・OIDC 検証とメタデータ照合（`oidc-auth.ts`）・`.env.example`・`ci.yml` | 完了 | 未取得（サンドボックス内で `.git/` が読み取り専用のため `Read-only file system` で `checkpoint` 不可） |
| Task 4 | 暫定 `/internal/tasks/prepare`（`internal-prepare.ts`）・`app.ts` `/internal` 既定拒否＋64kb 制限・`index.ts` `async start()` | 完了 | 未取得（同上） |

### TDD 記録（RED → GREEN）

- **Task 3 RED**:
  - 先に `app/tests/helpers.ts`、`app/tests/config/env.test.ts`、`app/tests/utils/logger.test.ts`、`app/tests/utils/oidc-auth.test.ts` を作成・更新し、新規 15 環境変数（SA 一致・`SERVICE_URL` 厳密検証・空白/短 secret 拒否・`GEMINI_MODEL`/`SHARE_TTL_DAYS` 空文字拒否・`MAIL_SIGNATURE` 任意扱い）、安全ログ項目 7 種、OIDC トークン検証（欠落・非 Bearer・4096 文字超・JWT 3 セグメント外・署名失敗・`getPayload()` 未定義・`email_verified: false`・別 SA）と `verifyRuntimeProjectId` の失敗テストを追加した。
  - 実行コマンド: `cd app && pnpm test tests/config/env.test.ts tests/utils/logger.test.ts tests/utils/oidc-auth.test.ts`
  - 失敗要約: 3 ファイルすべて失敗（`oidc-auth.test.ts` はモジュール未実装、`logger.test.ts` は 2 件失敗、`env.test.ts` は 91 件失敗）。
- **Task 3 GREEN**:
  - `app/src/config/env.ts`・`app/src/utils/logger.ts`・`app/src/utils/oidc-auth.ts`・`app/.env.example`・`.github/workflows/ci.yml` を実装・更新し、同コマンド（および `env.test.ts` の `prod` 前提修正と `superRefine` の `GCP_PROJECT_ID` 前置確認追加）を再実行。
  - 結果: `3 passed (3), Tests 203 passed (203)`、`pnpm typecheck`・`pnpm lint` PASS。
- **Task 4 RED**:
  - 先に `app/tests/handlers/internal-prepare.test.ts` を作成し、`app/tests/app.test.ts`（`/internal/*` 既定拒否・パス変形 `/%69nternal/...`, `/INTERNAL/...`, `//internal/...`・64kb 上限・OIDC 前置実行）および `app/tests/startup.test.ts`（Phase 4 必須変数欠落・`K_SERVICE` 時メタデータ照合失敗）を更新した。
  - 実行コマンド: `cd app && pnpm test tests/handlers/internal-prepare.test.ts tests/app.test.ts tests/startup.test.ts`
  - 失敗要約: 3 ファイルすべて失敗（`internal-prepare.test.ts` と `app.test.ts` は `internal-prepare.ts` 未実装により失敗、`startup.test.ts` は `K_SERVICE` テストがタイムアウト失敗）。
- **Task 4 GREEN**:
  - `app/src/handlers/internal-prepare.ts`・`app/src/app.ts`・`app/src/index.ts` を実装・更新し、`cd app && pnpm check` を実行（Firestore 予約 ID 境界テスト `'____'` の補正後）。
  - 結果: `8 passed (8), Tests 318 passed (318)`、行カバレッジ `91.03%`（閾値 80% 以上）。

### 変更したファイル

- **本番コード（9 ファイル・+422 / -31 行、テスト・文書・`pnpm-lock.yaml` 除く）**:
  - `app/package.json`（UPDATE, +1 / -0 行、親セッションで `google-auth-library` `^11.4.1` を追加）
  - `app/src/config/env.ts`（UPDATE, +134 / -14 行）: Phase 4 の環境変数 15 項目の Zod 検証と `TASKS_INVOKER_SA_EMAIL` のプロジェクト SA 一致検証を追加。
  - `app/src/utils/logger.ts`（UPDATE, +48 / -0 行）: 非 PII 項目 7 種（`eventId`, `targetMonth`, `outcome`, `fileCount`, `durationMs`, `retryCount`, `component`）と実行時形式/enum 検証を追加。
  - `app/src/utils/oidc-auth.ts`（CREATE, 97 行）: `createOidcAuthMiddleware`（Bearer JWT 形式/長さ・`verifyIdToken`・`getPayload()`・`email_verified`・SA 一致検証）と `verifyRuntimeProjectId`（`K_SERVICE` 時メタデータ照合、`redirect: 'error'`・3 秒タイムアウト）を実装。
  - `app/src/handlers/internal-prepare.ts`（CREATE, 48 行）: `createPrepareTaskPayloadSchema` と暫定 `/internal/tasks/prepare` ハンドラを実装（不正時 `ERROR` ログ + HTTP 200 固定 JSON）。
  - `app/src/app.ts`（UPDATE, +25 / -3 行）: `addRoutes` スロット直後に `/internal` 既定拒否 OIDC ガード・`express.json({ limit: '64kb' })`・`/internal/tasks/prepare` を配線。
  - `app/src/index.ts`（UPDATE, +29 / -14 行）: `async start()`・`verifyRuntimeProjectId`・OIDC/`internal-prepare` 注入・`start().catch(...)` 安全捕捉に変更。
  - `app/.env.example`（UPDATE, +30 / -0 行）: Phase 4 環境変数の例（`gitleaks` 安全ダミー値）を追記。
  - `.github/workflows/ci.yml`（UPDATE, +10 / -0 行）: `Answer the health check` ステップに Phase 4 必須 env のダミー値を追加。
- **ロックファイル（生成物、1 ファイル）**:
  - `app/pnpm-lock.yaml`（UPDATE、親セッションで更新）
- **テスト（7 ファイル）**:
  - `app/tests/helpers.ts`（UPDATE, +13 / -1 行）
  - `app/tests/config/env.test.ts`（UPDATE, +197 / -9 行）
  - `app/tests/utils/logger.test.ts`（UPDATE, +49 / -0 行）
  - `app/tests/utils/oidc-auth.test.ts`（CREATE, 212 行）
  - `app/tests/handlers/internal-prepare.test.ts`（CREATE, 104 行）
  - `app/tests/app.test.ts`（UPDATE, +142 / -3 行）
  - `app/tests/startup.test.ts`（UPDATE, +28 / -4 行）
- **計画・レポート（2 ファイル）**:
  - `docs/PRPs/plans/completed/phase-4-request-preview.plan.md`（UPDATE）: スライス 2 の Status を `complete` に更新。
  - `docs/PRPs/reports/phase-4-request-preview-report.md`（UPDATE）: 本節を追記。

### Validation Commands 実行結果

| コマンド | 結果 | 備考 |
|---|---|---|
| `pnpm --dir app audit --audit-level=high` | PASS | 親セッションにてサンドボックス外で実行（`No known vulnerabilities found`） |
| `cd app && pnpm check` | PASS | `biome ci .`（21 files, 0 issues）、`tsc --noEmit` PASS、`vitest run --coverage`（8 files, 318 passed, 行カバレッジ `91.03%`） |
| `yamllint .github/workflows/ci.yml` | PASS | exit 0 |
| `gitleaks detect --no-git --redact --no-banner --source .` | PASS | `no leaks found`（修正前はいったん `dummy-signing-secret-01` が高エントロピー検知されたため `test-secret-0000` へ変更し解消） |
| `markdownlint-cli2`（変更文書） | PASS | `0 issues in 0 files` |

### 確認した受入条件（スライス 2 範囲）

- **TC-NFR-01-01（OIDC 拒否・既定拒否）**: トークン欠落・非 Bearer・4096 字超・非 JWT 形式・署名/`aud`/期限不正・`getPayload()` 未定義（401）、`email_verified: false`・SA 不一致（403）、未知パス `/internal/unknown`（未認証 401 / 認証済み 404）、パス変形（`/%69nternal/...`, `/INTERNAL/...`, `//internal/...`）の非迂回（401 または 404）、`createApp` 単体既定拒否を単体・結合テストで確認済み。
- **TC-NFR-05-01**: `cd app && pnpm check` で Biome・`tsc --noEmit`・Vitest 行カバレッジ `91.03%`（>= 80%）達成。
- **TC-NFR-06-01（ログ・エラー非漏洩）**: `ConfigError.problems`、`oidc.rejected`、`prepare.invalid_payload`、`prepare.received` のいずれにも秘密値・依頼文・メールアドレスが含まれないことをテストで確認済み。

### 逸脱・特記事項

- **チェックポイント tree**: スライス 1 と同様、サンドボックス内で `.git/` が読み取り専用のため `checkpoint()`（`git add -A` / `git write-tree`）は実行不可だった。
- **`createApp` シグネチャ**: 既存テストの互換性と既定拒否を両立するため、第 4 引数 `internal?: InternalAppRoutes` として追加した。
- **後続スライスへの引き継ぎ**: スライス 3 で `addRoutes(app)` に `@slack/bolt` の `receiver.router` をマウントする。`app.ts` では `addRoutes(app)` が `/internal` ミドルウェアの直前に配置済み。

### 1 回目レビュー修正（R1-1〜R1-6）

- **対象指摘**: `docs/PRPs/reviews/phase-4-request-preview-s2-review.md` の `R1-1`〜`R1-6`（すべて `fixed`）
- **TDD 記録**:
  - RED: `app/tests/config/env.test.ts`、`app/tests/utils/oidc-auth.test.ts`、`app/tests/handlers/internal-prepare.test.ts`、`app/tests/app.test.ts`、`app/tests/utils/logger.test.ts` に再現テストを追加・更新し、`cd app && pnpm test tests/config/env.test.ts tests/utils/oidc-auth.test.ts tests/handlers/internal-prepare.test.ts tests/app.test.ts tests/utils/logger.test.ts` で 5 ファイル（22 テスト）が意図通り失敗することを確認。
  - GREEN: 5 つの対象実装を修正後、対象 5 ファイルのテスト（`5 passed, 258 passed`）に続き、`cd app && pnpm check` で `biome ci .`・`tsc --noEmit`・`vitest run --coverage`（8 ファイル・342/342 テスト通過、行カバレッジ `91.48%`）が PASS することを確認。
- **修正内容**:
  - `R1-1` (`app/src/config/env.ts`): `httpsOriginUrl` で `@` を拒否し、`raw === url.origin && url.port === '' && !url.hostname.endsWith('.')` を強制。
  - `R1-2` (`app/src/utils/oidc-auth.ts`): `OAuth2Client` を `issuers: ['https://accounts.google.com', 'accounts.google.com']` と `transporterOptions: { timeout: 5_000 }` 付きで生成し、`verifyIdToken` 全体に `verifyTimeoutMs`（既定 `8_000` ms、タイマー解放付き）を設定。
  - `R1-3` (`app/src/handlers/internal-prepare.ts`): `z.strictObject` へ変更し、`threadTs`/`messageTs`（`/^\d{1,16}\.\d{1,10}$/`）・`requestedBy`（`/^[UW][A-Z0-9]{1,32}$/`）の上限と `text.trim().length > 0` を追加。
  - `R1-4` (`app/src/app.ts`): `/internal` の OIDC ガードを `addRoutes(app)` より前に移動（`express.json({ limit: '64kb' })` は `/internal` 配下に維持）。
  - `R1-5` (`app/src/utils/oidc-auth.ts`): `typeof payload.email !== 'string'` で 403 に落とすガードを追加。
  - `R1-6` (`app/src/utils/logger.ts`): `eventId` に `/^[A-Za-z0-9_-]{1,128}$/` 検証を追加し、不一致時は `INVALID`（`'[invalid]'`）を出力。

## スライス 3

### 概要

Slack `@viva-worker` メンションの入口（`POST /slack/events`、`@slack/bolt` + `ExpressReceiver`、`processBeforeResponse: true`、安全ロガー、署名・タイムスタンプ検証、許可チャンネル制限）、Firestore `slack_events` 排他リース（`claimSlackEvent` / `markEventEnqueued` / `markEventFailed`、リーストークン検証、`text` 非保存）、Cloud Tasks 登録（決定的 ID `prepare-${eventId}`、OIDC トークン、`dispatchDeadline: 180s`、2000ms timeout、`ALREADY_EXISTS` 成功扱い）、および `SIGTERM` 時のクリーン終了処理をテスト先行（TDD）で実装した。

### 決定事項

- `@slack/bolt` の `App` は `token` を直接渡すと起動時（`tokenVerificationEnabled: true`）または初回イベント時に外部 `auth.test` API 呼び出しが発生し、テストやコールドスタート時の失敗要因となるため、`authorize: async () => ({ botToken })` を渡して外部通信を発生させない構成とした。
- `ExpressReceiver` の署名検証ミドルウェアは署名不正・タイムスタンプ 5 分超・ヘッダー欠落時に空ボディで HTTP 401 を返すため、`router.use('/slack/events', ...)` で 4xx の空ボディ応答を固定 JSON（401: `{ error: 'unauthorized' }`、400/413: `{ error: 'bad_request' }`）へ正規化した。
- `EnqueueInProgressError` と `EnqueueTaskError` に `code` プロパティを持たせ、`App.handleError` による `UnknownError` ラップを防いで `processEventErrorHandler` で HTTP 503 / 500 を正確に返し分けられるようにした。
- 計画 Task 6 の `slack.event_ignored`（`outcome: 'disallowed_channel'`）に合わせ、`app/src/utils/logger.ts` の `LOG_OUTCOMES` に `'disallowed_channel'` を追加した。
- `app/src/app.ts` はスライス 2 の R1-4 修正により `addRoutes(app)` が `/internal` の OIDC ガード後かつ `express.json({ limit: '64kb' })` より前に配置済みであったため、変更せず `index.ts` から `addRoutes` で `slackEventsRouter` をマウントした。

### タスク一覧

| タスク | 内容 | 状態 | チェックポイント tree |
|---|---|---|---|
| Task 5 | Firestore `slack_events` 排他リース（`firestore.ts`）・Cloud Tasks 登録（`tasks.ts`） | 完了 | 未取得（サンドボックス内で `.git/` が読み取り専用のため `Read-only file system` で `checkpoint` 不可） |
| Task 6 | `@slack/bolt` `/slack/events` ハンドラ（`slack-events.ts`）・`logger.ts` 更新・`index.ts` 結線と `SIGTERM` close | 完了 | 未取得（同上） |

### TDD 記録（RED → GREEN）

- **Task 5 RED**:
  - 先に `app/tests/services/firestore.test.ts` と `app/tests/services/tasks.test.ts` を作成し、`slack_events` 排他リース（未存在・終了状態・`ENQUEUED`・有効リース中・期限切れ/`FAILED` 再取得と既存フィールド保護・リーストークン検証・`text` 非保存・予約 ID 拒否・`close()`）および Cloud Tasks 登録（決定的 ID・OIDC・`dispatchDeadline: 180s`・2000ms timeout・`ALREADY_EXISTS` 成功扱い・予約 ID 拒否・`close()`）の失敗テストを書いた。
  - 実行コマンド: `cd app && pnpm test tests/services/firestore.test.ts tests/services/tasks.test.ts`
  - 失敗要約: 2 ファイルとも `firestore.ts` / `tasks.ts` 未実装により失敗。
- **Task 5 GREEN**:
  - `app/src/services/firestore.ts` と `app/src/services/tasks.ts` を実装し（`google-gax` 直接 import 回避と `firestore.test.ts` の Biome 修正後）、同コマンド・`tsc --noEmit`・`biome ci .` を再実行。
  - 結果: `2 passed (2), Tests 24 passed (24)`、型検査・lint とも PASS。
- **Task 6 RED**:
  - 先に `app/tests/handlers/slack-events.test.ts` を作成し、実 HTTP サーバー + HMAC-SHA256 署名で 401 固定 JSON（未署名・不正署名・5 分超・未署名 `url_verification`）・署名付き `url_verification` 200・非 `app_mention` 200・許可外チャンネル 200・`bot_id`/`subtype`/不正 `user`/予約 `event_id`/`ts`・`text` 欠落 200・重複 `event_id` 200・リース中 `ENQUEUING` 503・enqueue 失敗 500→再送 200・`markEventEnqueued` 失敗 WARN+200・3 秒以内応答・`console` 無出力・NFR-06 非漏洩のテストを書いた。
  - 実行コマンド: `cd app && pnpm test tests/handlers/slack-events.test.ts`
  - 失敗要約: `slack-events.ts` 未実装により失敗。
- **Task 6 GREEN**:
  - `app/src/utils/logger.ts`、`app/src/handlers/slack-events.ts`、`app/src/index.ts` を実装・更新し、初回 `pnpm check` で 503 判定（`App.handleError` の `asCodedError` ラップ）を検出して `code` プロパティ付与で修正後、`slack-events.test.ts`（19 passed → 追加テスト 3 件を加え 22 passed）および `cd app && pnpm check` を再実行。
  - 結果: `11 passed (11), Tests 388 passed (388)`、行カバレッジ `90%`（閾値 80% 以上）。

### 変更したファイル

- **本番コード（8 ファイル・新規 502 行 + 更新 +49 / -15 行、テスト・文書・`pnpm-lock.yaml` 除く）**:
  - `app/package.json`（UPDATE, +3 / -0 行、親セッションにて `@google-cloud/firestore` `^9.4.1`, `@google-cloud/tasks` `^7.4.1`, `@slack/bolt` `^5.2.1` を追加）
  - `app/pnpm-workspace.yaml`（CREATE, 2 行、親セッションにて `allowBuilds: { protobufjs: false }` を追加）
  - `app/Dockerfile`（UPDATE, +1 / -1 行、親セッションにて `COPY` に `pnpm-workspace.yaml` を追加）
  - `app/src/services/firestore.ts`（CREATE, 134 行）: `createFirestoreDb`、`createEventStore`（`claimSlackEvent`, `markEventEnqueued`, `markEventFailed`, `close`）、`isValidEventId`/`assertValidEventId` を実装。
  - `app/src/services/tasks.ts`（CREATE, 111 行）: `createTaskEnqueuer`（決定的 ID `prepare-${eventId}`, OIDC トークン, `dispatchDeadline: 180s`, 2000ms timeout, `ALREADY_EXISTS` 成功扱い, `close`）を実装。
  - `app/src/handlers/slack-events.ts`（CREATE, 255 行）: `createSafeBoltLogger`、`createSlackEventsRouter`（`ExpressReceiver` + `App`、`processBeforeResponse: true`、401/503/500/200 制御、チャンネル制限・イベント検証）を実装。
  - `app/src/utils/logger.ts`（UPDATE, +1 / -0 行）: `LOG_OUTCOMES` に `'disallowed_channel'` を追加。
  - `app/src/index.ts`（UPDATE, +44 / -14 行）: Firestore / Cloud Tasks / `slackEventsRouter` を結線し、`SIGTERM` 時の `server.close()` 完了後 `eventStore.close()`・`taskEnqueuer.close()` を実装。
- **ロックファイル（生成物、1 ファイル）**:
  - `app/pnpm-lock.yaml`（UPDATE、親セッションにて更新）
- **テスト（3 ファイル）**:
  - `app/tests/services/firestore.test.ts`（CREATE, 226 行）
  - `app/tests/services/tasks.test.ts`（CREATE, 108 行）
  - `app/tests/handlers/slack-events.test.ts`（CREATE, 429 行）
- **計画・レポート（2 ファイル）**:
  - `docs/PRPs/plans/completed/phase-4-request-preview.plan.md`（UPDATE）: スライス 3 の Status を `complete` に更新。
  - `docs/PRPs/reports/phase-4-request-preview-report.md`（UPDATE）: 本節を追記。

### Validation Commands 実行結果

| コマンド | 結果 | 備考 |
|---|---|---|
| `pnpm --dir app audit --audit-level=high` | PASS | 親セッションにて実行済み（`No known vulnerabilities found`） |
| `cd app && pnpm check` | PASS | `biome ci .`（28 files, 0 issues）、`tsc --noEmit` PASS、`vitest run --coverage`（11 files, 388 passed, 行カバレッジ `90%`：`firestore.ts` 94.64%, `tasks.ts` 100%, `slack-events.ts` 88.63%） |
| `gitleaks detect --no-git --redact --no-banner --source .` | PASS | `no leaks found` |
| `markdownlint-cli2 "docs/PRPs/plans/completed/phase-4-request-preview.plan.md" "docs/PRPs/reports/phase-4-request-preview-report.md"` | PASS | 下表実行後確認 |

### 確認した受入条件（スライス 3 範囲）

- **TC-FR-01-01**: 許可外チャンネルからの `app_mention` を HTTP 200 で無処理・無投稿終了（`slack.event_ignored` / `outcome: 'disallowed_channel'`）することを結合テストで確認済み。
- **TC-FR-01-02**: `slack_events/{eventId}` の `ENQUEUED` / 終了状態重複時に HTTP 200 で再登録しないことを単体・結合テストで確認済み。
- **TC-FR-01-03**: Cloud Tasks 登録失敗時に `markEventFailed`（`FAILED` 遷移）+ `slack.enqueue_failed`（`ERROR`）+ HTTP 500 を返し、続く再送分で再取得・登録成功し HTTP 200 を返すことを結合テストで確認済み。リース有効中競合（`enqueue_in_progress`）は HTTP 503 を返し再送を維持する。
- **TC-FR-01-04**: `app_mention` 受付で enqueue のみを待ち、実 HTTP 結合テストで 3 秒以内応答と非同期タスク生成を確認済み。
- **TC-NFR-01-01**: 未署名・署名不正・タイムスタンプ 5 分超・未署名 `url_verification` を HTTP 401 固定 JSON で拒否することを実 HTTP 結合テストで確認済み。
- **TC-NFR-05-01**: `cd app && pnpm check` で Biome・`tsc --noEmit`・Vitest 行カバレッジ `90%`（>= 80%）達成。
- **TC-NFR-06-01**: `createSafeBoltLogger` を `ExpressReceiver` と `App` の両方に渡し、`console` 出力がゼロであること、ログに署名・トークン・依頼文・メールアドレスが含まれないこと、Firestore `slack_events/{eventId}` に `text` が保存されないことを確認済み。

### 逸脱・特記事項

- **pnpm 12 ビルド許可設定と Dockerfile 更新**: 親セッションにて `protobufjs@7.6.6` の `ERR_PNPM_IGNORED_BUILDS` 対応として `app/pnpm-workspace.yaml`（`allowBuilds: { protobufjs: false }`）が追加され、`app/Dockerfile` の `COPY` に `pnpm-workspace.yaml` が追加された。
- **チェックポイント tree**: スライス 1・2 と同様、サンドボックス内で `.git/` が読み取り専用のため `checkpoint()`（`git add -A` / `git write-tree`）は `Read-only file system` で実行不可だった。
- **`app/src/app.ts` 非変更**: R1-4 修正により既に `addRoutes(app)` の配置が条件を満たしていたため、`app/src/app.ts` は変更せず `index.ts` からルートを注入した。

### 後続工程（Phase 5 / 運用監視）への引き継ぎ

- **監視必須ログ（`slack.enqueue_failed`）**: Cloud Tasks への登録失敗時に Slack が最大 3 回再送しても全敗した場合、依頼が失われ得るため、運用上 `message="slack.enqueue_failed"`（`severity="ERROR"`）を Phase 5 最初に入れるログベースのエラー監視アラート対象に含めること。

### 1 回目レビュー修正（R1-1〜R1-10）

- **対象指摘**: `docs/PRPs/reviews/phase-4-request-preview-s3-review.md` の `R1-1`〜`R1-10`（すべて `fixed`）
- **TDD 記録**:
  - RED: `app/tests/services/firestore.test.ts`、`app/tests/handlers/slack-events.test.ts`、`app/tests/index.test.ts` に再現テストを追加・更新し、`cd app && pnpm test tests/services/firestore.test.ts tests/services/tasks.test.ts tests/handlers/slack-events.test.ts tests/index.test.ts` で対象ファイル（`firestore.test.ts` 5 件・`slack-events.test.ts` 21 件・`index.test.ts` 読込エラー）が意図通り失敗することを確認。
  - GREEN: 5 ファイル（`app/.dockerignore`・`app/src/services/firestore.ts`・`app/src/services/tasks.ts`・`app/src/handlers/slack-events.ts`・`app/src/index.ts`）を修正後、対象 4 テストファイル（`4 passed, 73 passed`）に続き、`cd app && pnpm check` で `biome ci .`（29 files, 0 errors）・`tsc --noEmit`・`vitest run --coverage`（12 ファイル・415/415 テスト通過、行カバレッジ `91.92%`）が PASS することを確認。
- **修正内容**:
  - `R1-1` (`app/.dockerignore`): `!pnpm-workspace.yaml` を追加し `Dockerfile` の `COPY` 対象から除外されないよう修正。
  - `R1-2` (`app/src/handlers/slack-events.ts`): `ExpressReceiver` に `bodyLimit: '64kb'` を明示し、超過時に 413 `{ error: 'payload_too_large' }` を返す結合テストを追加。
  - `R1-3` (`app/src/services/firestore.ts`): `runTransactionWithTimeout` で `maxAttempts: 2` とアプリ側タイムアウト（既定 `2000ms`、`EventStoreOptions.transactionTimeoutMs` で上書き可、`finally` で `clearTimeout`）を実装し、タイムアウト・タイマー解放テストを追加。
  - `R1-4` (`app/src/handlers/slack-events.ts`): `EnqueueTaskError` をモジュール上部へ移動して `instanceof` 判定に統一し、`unwrapBoltError` で Bolt の `UnknownError.original` をほどいて `slack.process_error` / `slack.post_ack_error` / 503 判定に渡すよう修正。
  - `R1-5` (`app/src/handlers/slack-events.ts`): `app_mention` 処理を `parseAppMentionEvent` と `handleAppMention` へ分割して二重 `as` キャストを排除し、`bot_id !== undefined` / `subtype !== undefined` と非文字列・不正形式 `thread_ts` 拒否へ修正。
  - `R1-6` (`app/src/index.ts`): `closeResources` を抽出し、`SIGTERM` 時の `Promise.allSettled` で `rejected` になった終了処理を `logger.error('server.close_failed', { error: result.reason })` で記録するよう修正（`app/tests/index.test.ts` 追加）。
  - `R1-7` (`app/src/handlers/slack-events.ts`): `hasValidSlackSignatureHeaders` と `router.post('/slack/events', ...)` 前置検証を追加し、`x-slack-request-timestamp`（`/^\d{1,12}$/` かつ `±300` 秒以内）と `x-slack-signature`（`/^v0=[0-9a-f]{64}$/`）の不一致時に 401 `{ error: 'unauthorized' }` を返すよう修正（単体・結合テスト追加）。
  - `R1-8` (`app/src/services/firestore.ts`): `claimSlackEvent` で `data.postAttempted === true` および未知 `status`（`undefined` 含む `'ENQUEUED'` / `'ENQUEUING'` / `'FAILED'` 以外）を `{ claimed: false, reason: 'already_handled' }` として拒否するよう修正。
  - `R1-9` (`app/src/handlers/slack-events.ts`): `markEventEnqueued` が `false` を返した場合も `WARNING slack.enqueue_mark_failed` を記録し、失敗・`false` 分岐では `slack.enqueued` を出さずに `return` するよう修正。
  - `R1-10` (`app/src/handlers/slack-events.ts`, `app/src/services/firestore.ts`, `app/src/services/tasks.ts`): `emptyErrorCode` で空応答 `>= 500` を `'internal_error'`・`413` を `'payload_too_large'`（401 は `'unauthorized'`、その他 4xx は `'bad_request'`）へ整理し、`new App({ ..., convoStore: false })` を指定、`firestore.ts` の `Record<string, unknown>` 明示と `toMillis` / `tasks.ts` `isAlreadyExistsError` の `in` 絞り込みで `as` キャストを排除。

## スライス 4

### 概要

Gemini 抽出プロンプト YAML（`app/prompts/extract-invoice-request.yaml`、`gemini-3.5-flash-lite`・`<request_text>...</request_text>` 分離・Few-shot 10 例・`temperature`/`topP`/`topK` 不使用）、`app/Dockerfile` への `COPY prompts ./prompts` 追加、および純粋ドメイン 4 モジュール（`invoice-request.ts`, `customer-matcher.ts`, `drive-matcher.ts`, `preview-formatter.ts`）と単体テスト（`app/tests/domain/*.test.ts`）をテスト先行（TDD）で実装した。

### タスク一覧

| タスク | 内容 | 状態 | チェックポイント tree |
|---|---|---|---|
| Task 7 | 抽出プロンプト YAML（`extract-invoice-request.yaml`）作成・`app/Dockerfile` 更新 | 完了 | 未取得（サンドボックス内で `.git/` が読み取り専用のため `Read-only file system` で `checkpoint` 不可） |
| Task 8 | 純粋ドメイン 4 モジュール（`invoice-request.ts`, `customer-matcher.ts`, `drive-matcher.ts`, `preview-formatter.ts`）および単体テスト実装 | 完了 | 未取得（同上） |

### TDD 記録（RED → GREEN → REFACTOR）

- **Task 8 RED**:
  - 先に `app/tests/domain/invoice-request.test.ts`・`customer-matcher.test.ts`・`drive-matcher.test.ts`・`preview-formatter.test.ts` を作成し、NFKC/ゼロ幅・暦日検証・年のみ指定・年/月/取引先食い違い・拡張子/パス不正・フィルタ前曖昧/重複 ID 検査・遅延メール検証・`by_month`/`explicit_files` 両方での無条件重複衝突・`webViewLink` 検証・`escapeMrkdwn`・50 ブロック/3000 字上限・警告併記・メール文面のテストを書いた。
  - 実行コマンド: `cd app && pnpm test tests/domain/invoice-request.test.ts tests/domain/customer-matcher.test.ts tests/domain/drive-matcher.test.ts tests/domain/preview-formatter.test.ts`
  - 失敗要約: 4 ファイルすべてが対象ドメインモジュール未実装（`Cannot find module '../../src/domain/...'`）により失敗。
- **Task 8 GREEN**:
  - 4 モジュールを実装し同コマンドを実行。4 ファイル・35 テストがすべて通過。
- **REFACTOR**:
  - `customer-matcher.test.ts` の non-null assertion 解消、`invoice-request.ts` の `noCommaOperator` 解消、`extract-invoice-request.yaml` の `yamllint` `braces` 準拠（ブロック YAML 化）、`preview-formatter.ts` のメール文面テンプレート整理と分岐網羅テスト追加を実施し、`cd app && pnpm check` を再実行。
  - 結果: `16 passed (16), Tests 450 passed (450)`、全体行カバレッジ `94.48%`（`src/domain` 行カバレッジ `99.56%`）。

### 変更したファイル

- **本番コード（7 ファイル・新規 917 行 + 更新 +2 / -0 行、テスト・文書除く、1 回目レビュー修正後）**:
  - `app/prompts/extract-invoice-request.yaml`（CREATE, 93 行）: `model: gemini-3.5-flash-lite`・`<request_text>...</request_text>` 分離・Few-shot 10 例（拒否/キャンセル・指示上書き試行の `unknown` 例含む）・サンプリングパラメータ非記載。
  - `app/Dockerfile`（UPDATE, +1 / -0 行）: `COPY src ./src` の直後に `COPY prompts ./prompts` を追加。
  - `app/.dockerignore`（UPDATE, +1 / -0 行）: `!prompts/**` を追記し、Docker ビルドコンテキストにプロンプト YAML を含める設定を追加。
  - `app/src/domain/invoice-request.ts`（CREATE, 190 行）: `ExtractedRequestSchema`・`MAX_REQUEST_TEXT_LENGTH`・NFKC 前不可視/bidi/制御文字検出・`extractFilenameCandidates`・`parseInvoiceFilename`・`previousYearMonth`・`resolveRequestTarget` を実装。
  - `app/src/domain/customer-matcher.ts`（CREATE, 137 行）: `normalizeCustomerToken`・`matchCustomer`・`matchCustomerById`・`checkCustomerConflict`（フィルタ前曖昧/重複 ID 検査・空 ID 拒否・NFKC 正規化・厳密メール分割・遅延メール検証）を実装。
  - `app/src/domain/drive-matcher.ts`（CREATE, 111 行）: `matchDriveFiles`（厳密フィルタ・昇順ソート・`by_month`/`explicit_files` 両方での無条件重複衝突・`fileId` 重複除去・欠落判定）を実装。
  - `app/src/domain/preview-formatter.ts`（CREATE, 386 行）: `escapeMrkdwn`・コード/インラインコード無害化・`sanitizeDriveUrl`・`buildEmailPreview`・`buildPreviewMessage`（要素単位折り返し・上限超過時ボタンなしフェイルクローズ）・`buildClarificationMessage`・`buildSystemErrorMessage` を実装。
- **テスト（4 ファイル）**:
  - `app/tests/domain/invoice-request.test.ts`（CREATE）
  - `app/tests/domain/customer-matcher.test.ts`（CREATE）
  - `app/tests/domain/drive-matcher.test.ts`（CREATE）
  - `app/tests/domain/preview-formatter.test.ts`（CREATE）
- **計画・レポート・レビュー記録（3 ファイル）**:
  - `docs/PRPs/plans/completed/phase-4-request-preview.plan.md`（UPDATE）: スライス 4 の Status を `complete` に更新。
  - `docs/PRPs/reports/phase-4-request-preview-report.md`（UPDATE）: 本節および 1 回目レビュー修正節を追記。
  - `docs/PRPs/reviews/phase-4-request-preview-s4-review.md`（UPDATE）: 1 回目レビュー指摘と修正状態を記録。

### Validation Commands 実行結果

| コマンド | 結果 | 備考 |
|---|---|---|
| `cd app && pnpm check` | PASS | `biome ci .`（38 files, 0 issues）、`tsc --noEmit` PASS、`vitest run --coverage`（16 files, 455 passed, 全体行カバレッジ `94.76%`, `src/domain` 行カバレッジ `99.3%`：`customer-matcher.ts` 100%, `drive-matcher.ts` 100%, `invoice-request.ts` 100%, `preview-formatter.ts` 98.47%） |
| `yamllint app/prompts/extract-invoice-request.yaml` | PASS | exit 0（0 errors, 0 warnings）。`temperature`/`topP`/`top_p`/`topK`/`top_k` 不在を確認済み |
| `docker build --tag vivastack-invoice-app:s4 app && docker run --rm --entrypoint ls vivastack-invoice-app:s4 /app/prompts` | PASS（親セッションで実施） | `app/.dockerignore` に `!prompts/**` を追記した状態で親セッションにて `docker build` および `/app/prompts` に `extract-invoice-request.yaml` のみが含まれることを確認済み |
| `markdownlint-cli2 "docs/PRPs/plans/completed/phase-4-request-preview.plan.md" "docs/PRPs/reports/phase-4-request-preview-report.md" "docs/PRPs/reviews/phase-4-request-preview-s4-review.md"` | PASS | 本節更新後に実行して確認 |

### 確認した受入基準（スライス 4 範囲）

- **TC-FR-02-01 / TC-FR-02-02**: `intent: 'unknown'`（有効ファイル名併記含む）での `usage_guidance` と、`customerQuery` 欠落時の `missing_customer` をテストで確認済み。
- **TC-FR-03-01〜04**: ファイル名優先（`explicit_files`）・年未指定未来月の前年補正・UTC 境界を跨ぐ JST 当月推論・年のみ指定の `missing_month`・ファイル名と年/月/取引先の食い違い検出をテストで確認済み。
- **TC-FR-04-01〜04**: 別名正規化一致・`is_active` フィルタ前での曖昧/重複 ID 検出・複数 To と空 CC・空 `to_emails` や空要素/不正メールの厳密拒否（遅延検証含む）をテストで確認済み。
- **TC-FR-05-01/02/05〜11**: 昇順ソート・`CLS`/`CLS2` 非混在・一部指定・取引先/月不揃い・欠落通知・不正ファイル名（`.pdf.exe`, `.pdf_bak`, `.pdf-copy`, `.pdf2`, `.pdf/../../other`, `.pdf\evil.exe`, `../`, 不可視/bidi/制御文字, 全角不正, `0230`, 拡張子なし, 助詞隣接）・`VS`/`VG` 昇順・無条件重複衝突（先頭違い/同名別 ID/大小/`01`/`1` 差を `by_month`・`explicit_files` 両方で検出）をテストで確認済み。
- **TC-FR-06-02〜04**: `SENT` / `SEND_UNKNOWN` と `REVOKE_FAILED` のファイルごと併記警告、本日承認時の目安期限注記、PRD 準拠メール文面、`escapeMrkdwn`・コードブロック/インラインコード無害化・`webViewLink` 厳格検証・非 PII fallback `text`・50 ブロック/3000 字超過時のボタンなしフェイルクローズ案内をテストで確認済み。
- **TC-NFR-03-01 / TC-NFR-05-01**: プロンプト YAML にサンプリングパラメータが含まれず `<request_text>` 分離されていること、`cd app && pnpm check`（行カバレッジ `94.76%` >= 80%）通過を確認済み。

### 逸脱・特記事項

- **チェックポイント tree**: スライス 1〜3 と同様、サンドボックス内で `.git/` が読み取り専用のため `checkpoint()`（`git add -A` / `git write-tree`）は実行不可だった。
- **本番コード行数（1 回目レビュー修正後 919 行 / 7 ファイル）**: 計画目安 547 行 / 上限 600 行に対し、`AGENTS.md` 必須の JSDoc・Biome `lineWidth: 120` 整形・`yamllint` `braces` 準拠・1 回目レビュー指摘（不可視/bidi/制御文字対策・Slack 上限超過時フェイルクローズ・URL/mrkdwn 強化・Few-shot 10 例化）を反映した結果、7 ファイル合計 919 行（新規 917 行 + `Dockerfile` +1 行 + `.dockerignore` +1 行）となった。単一ファイルは最大 386 行で責務ごとに分割されている。
- **`app/.dockerignore` の更新と `docker build` 確認**: `app/Dockerfile` の `COPY prompts ./prompts` を機能させるため `app/.dockerignore` に `!prompts/**` を追記し、親セッションにて `docker build` と `/app/prompts` の配置を実機確認済みである（本レビュー修正サブエージェントのサンドボックス内では `/var/run/docker.sock` が利用不可のため、コード・YAML・テスト・lint の最終検証を実施）。

### 1 回目レビュー修正（R1-1〜R1-11）

- **修正前 tree**: `86f12791adfff1379d6e8929015eb39e38b0a229`
- **TDD（RED → GREEN）**:
  - **RED**: `app/tests/domain/{invoice-request,customer-matcher,drive-matcher,preview-formatter}.test.ts` に `R1-1`〜`R1-5`, `R1-7`〜`R1-9`, `R1-11` の再現テストを先行追加して `pnpm test` を実行し、4 ファイル中 10 テストが意図どおりに失敗することを確認した。
  - **GREEN**:
    - `R1-1`: `app/src/domain/invoice-request.ts` で NFKC 前の不可視/bidi/制御文字（`\t`, `\n`, `\r` 除く）検出と `CANDIDATE_RE` 拡張（`.pdf` 後ろの不正派生捕捉と第 2 分岐の `[A-Za-z]+` / `[A-Za-z0-9_-]+` 揃え）を実装。
    - `R1-2`: `app/src/domain/preview-formatter.ts` で 3,000 字 / 50 ブロック超過による欠落時に `approve_invoice`/`reject_invoice` ボタンを出さず分割依頼案内へフェイルクローズ、宛先 `To:`/`CC:` の要素単位折り返し、`sanitizeList` の `…他 N 件` 表示を実装。
    - `R1-3`: `escapeMrkdwn` での bidi/制御文字（`\n`, `\t` 除く）除去、コードブロック/インラインコード脱出無害化、`requestedBy` の `/^[UW][A-Z0-9]+$/` 検証、日付項目エスケープ、`sanitizeDriveUrl` の `port === ''`・制御文字禁止・`p.href` + `&` エスケープを実装。
    - `R1-4`・`R1-5`・`R1-7`: `app/src/domain/customer-matcher.ts` で空 `customerId` 拒否、`matches.length > 1` 時の正規化単一非空 ID による `duplicate_id` 判定、ID 比較の NFKC 正規化統一、`checkCustomerConflict` の空文字/空白のみ許容を実装。
    - `R1-6`: `app/prompts/extract-invoice-request.yaml` で Example 1 の `targetYear` を `null` に統一し、拒否/キャンセル・指示上書き試行を `unknown` とする Few-shot 例 2 件を追加（計 10 例、サンプリングパラメータ不在維持）。
    - `R1-8`: `app/src/domain/drive-matcher.ts` の `explicit_files` 構築時に `fileId` 重複除去を追加。
    - `R1-9`: `buildClarificationMessage` を `switch (input.kind)` + `never` 網羅チェック化して `as` キャストを排除し、`buildPreviewMessage` で `contactName.trim()` を適用。
    - `R1-10`・`R1-11`: `previousYearMonth` の JSDoc に `YYYY-MM` 前提を明記し、未網羅テストケースおよびレポート/レビュー記録を更新。
  - **再検証結果**: 対象ドメインテスト 4 ファイル（40/40 passed）確認後、`cd app && pnpm check`（`biome ci .`・`tsc --noEmit`・`vitest run --coverage`: 16 files, 455 passed, 全体行カバレッジ `94.76%`）、`yamllint app/prompts/extract-invoice-request.yaml`、`markdownlint-cli2` を実行して PASS を確認した。

## スライス 5

### 概要

Gemini 抽出サービス（`app/src/services/gemini.ts`、`import.meta.url` 基準 YAML 読込・送信前サニタイズ・`temperature`/`topP`/`topK` 不使用・25s timeout）、Sheets 顧客マスタ読取サービス（`app/src/services/sheets.ts`、`spreadsheets.readonly`・重複ヘッダー/不完全行拒否・生文字列保持・15s timeout）、Slack 投稿サービス（`app/src/services/slack-poster.ts`、`WebClient` 安全ロガー・`retries: 0`・`rejectRateLimitedCalls: true`・10s timeout）、Firestore `prepare` 実行リースと `POST_UNKNOWN` 管理（`app/src/services/firestore.ts`、`claimPrepare` 240s リース・全更新時の `prepareLeaseToken` トランザクション検証・`LeaseLostError`）、および `prepare-service.ts`（統一 `classifyPrepareError`・全投稿前 `markPostAttempted`・エラー通知 `try/catch`・聞き返し経路・`explicit_files` 時の `checkCustomerConflict` 呼び出し・スライス 6 接続前の暫定案内）と `/internal/tasks/prepare` の本配線をテスト先行（TDD）で実装した。

### 決定事項

- `app/src/services/firestore.ts` において、既存の `EventStore`（`slack-events.ts` とそのモックテストが依存）への破壊的変更を避けるため、`prepare` 実行リース・`postAttempted` / `POST_UNKNOWN` 操作は同一 `slack_events` コレクションを共有する独立ストア `createPrepareStore(db, clockOrOptions)`（`PrepareStore` 型）として実装し、`src/index.ts` で同一の `Firestore` インスタンスを渡して結線した。
- `app/src/services/gemini.ts` の送信前サニタイズ `sanitizeForGemini` では、Slack メンション除去および `<mailto:...>`・メールアドレスの `[email]` マスクに加え、スライス 4 からの引き継ぎ事項として `<request_text>` / `</request_text>` タグ脱出（大文字小文字・空白・属性・閉じ括弧欠落を含む）を `[tag]` へ無害化した上で `<request_text>...</request_text>` でデータ分離した。
- `app/src/services/prepare-service.ts` の `explicit_files` 経路では、先に `matchCustomerById` でファイル名側顧客の登録・重複・有効性・メールアドレスを確認し、`matched` 時に必ず `checkCustomerConflict` を呼んで本文中の取引先表現との食い違いを検出する順序とした。
- `app/src/utils/logger.ts` の `LOG_OUTCOMES` は既存 enum（`already_handled`, `post_ambiguous`, `in_progress`, `clarification_sent`, `usage_guidance`, `retryable_error`, `terminal_failed`, `post_unknown`, `accepted`）で不足なく表現できたため変更しなかった。
- `app/tests/app.test.ts` の `createInternalPrepareHandler` 呼び出しには、本配線で必須となった `prepareService` スタブを追加した。

### タスク一覧

| タスク | 内容 | 状態 | チェックポイント tree |
|---|---|---|---|
| Task 9 | `gemini.ts`・`sheets.ts`・`slack-poster.ts` 作成と `firestore.ts` `createPrepareStore` 拡張 | 完了 | 未取得（サンドボックス内で `.git/` が読み取り専用のため `Read-only file system` で `checkpoint` 不可） |
| Task 10 | `prepare-service.ts` 作成と `internal-prepare.ts`・`index.ts` 本配線 | 完了 | 未取得（同上） |

### TDD 記録（RED → GREEN）

- **Task 9 RED**:
  - 先に `app/tests/services/{gemini,sheets,slack-poster}.test.ts` を作成し、`app/tests/services/firestore.test.ts` に `createPrepareStore` の 11 テストを追加した。
  - 実行コマンド: `cd app && pnpm test tests/services/gemini.test.ts tests/services/sheets.test.ts tests/services/slack-poster.test.ts tests/services/firestore.test.ts`
  - 失敗要約: 3 ファイルが未実装モジュール読込エラー（`Cannot find module '../../src/services/...'`）で失敗し、`firestore.test.ts` は `createPrepareStore` 未実装により 11 テスト失敗（既存 20 テスト通過）。
- **Task 9 GREEN**:
  - `gemini.ts`・`sheets.ts`・`slack-poster.ts`・`firestore.ts` を実装し、テスト 4 ファイル全通過後に `tsc --noEmit` で検出した 2 点の型調整（`slack-poster.ts` の `blocks` 型絞り込み、`sheets.ts` の `values?: ... | undefined`）と `pnpm format` 整形を実施。
  - 再実行結果: `4 passed (4), Tests 54 passed (54)`、`tsc --noEmit`・`biome ci .` とも PASS。
- **Task 10 RED**:
  - 先に `app/tests/services/prepare-service.test.ts` を作成し、`app/tests/handlers/internal-prepare.test.ts` と `app/tests/app.test.ts` を `prepareService` 委譲および `X-CloudTasks-TaskRetryCount` 検証に更新した。
  - 実行コマンド: `cd app && pnpm test tests/services/prepare-service.test.ts tests/handlers/internal-prepare.test.ts tests/app.test.ts`
  - 失敗要約: `prepare-service.test.ts` が未実装モジュールエラーで失敗、`internal-prepare.test.ts` は暫定ハンドラのため 8 テストが失敗。
- **Task 10 GREEN**:
  - `prepare-service.ts`・`internal-prepare.ts`・`index.ts` を実装・更新し、`internal-prepare.test.ts` の HTTP ヘッダ仕様（OWS トリム）に合わせたヘッダテスト更新＋`parseTaskRetryCount` 直接単体テスト追加を経て `cd app && pnpm format && pnpm check` を実行。
  - 結果: `20 passed (20), Tests 517 passed (517)`、全体行カバレッジ `93.22%`。

### 変更したファイル

- **本番コード（8 ファイル・新規 958 行 + 更新 +234 / -13 行、ロックファイル・テスト・文書除く）**:
  - `app/package.json`（UPDATE, +4 / -0 行、親セッションにて `@google/genai`, `@slack/web-api`, `googleapis`, `yaml` を追加）
  - `app/src/services/gemini.ts`（CREATE, 185 行）: `import.meta.url` 基準 YAML 読込・Zod 検証、`sanitizeForGemini`、サンプリングパラメータ非送信、25s timeout、`GeminiOutputError`。
  - `app/src/services/sheets.ts`（CREATE, 162 行）: `spreadsheets.readonly`、ヘッダー解決（重複/欠落/不完全行で `SheetsSchemaError`）、生文字列保持、15s timeout。
  - `app/src/services/slack-poster.ts`（CREATE, 129 行）: `createSafeSlackWebLogger`、`createSlackWebClient`（`retries: 0`, `rejectRateLimitedCalls: true`, `timeout: 10000`）、`createSlackPoster`、`SlackPostRejectedError`。
  - `app/src/services/firestore.ts`（UPDATE, +178 / -6 行）: `LeaseLostError` と `createPrepareStore`（`claimPrepare` 240s リース、`markPostAttempted`、`clearPostAttempted`、`releasePrepareForRetry`、`markPrepareDone`、`markPostUnknown`）を追加。
  - `app/src/services/prepare-service.ts`（CREATE, 482 行）: `classifyPrepareError`、`postOnceAndFinish`（全投稿前 `markPostAttempted`・`definite_slack_reject`・`ambiguous_post`）、`sendErrorNotice`（`try/catch`・`prepare.error_notice_failed`・追い投稿禁止）、依頼長チェック・聞き返し・顧客照合・`checkCustomerConflict`・スライス 5 暫定案内を実装。
  - `app/src/handlers/internal-prepare.ts`（UPDATE, +26 / -6 行）: `parseTaskRetryCount` と `prepareService.handlePrepareTask` への本配線を実装。
  - `app/src/index.ts`（UPDATE, +26 / -1 行）: `prepareStore`, `geminiExtractor`, `customerSheetReader`, `slackPoster`, `prepareService` を生成し `createInternalPrepareHandler` に結線。
- **ロックファイル（生成物、1 ファイル）**:
  - `app/pnpm-lock.yaml`（UPDATE、親セッションにて更新）
- **テスト（7 ファイル）**:
  - `app/tests/services/gemini.test.ts`（CREATE）
  - `app/tests/services/sheets.test.ts`（CREATE）
  - `app/tests/services/slack-poster.test.ts`（CREATE）
  - `app/tests/services/firestore.test.ts`（UPDATE）
  - `app/tests/services/prepare-service.test.ts`（CREATE）
  - `app/tests/handlers/internal-prepare.test.ts`（UPDATE）
  - `app/tests/app.test.ts`（UPDATE）
- **計画・レポート（2 ファイル）**:
  - `docs/PRPs/plans/completed/phase-4-request-preview.plan.md`（UPDATE）: スライス 5 の Status を `complete` に更新。
  - `docs/PRPs/reports/phase-4-request-preview-report.md`（UPDATE）: 本節を追記。

### Validation Commands 実行結果

| コマンド | 結果 | 備考 |
|---|---|---|
| `pnpm --dir app audit --audit-level=high` | PASS | 親セッションにて実行済み（`No known vulnerabilities found`） |
| `cd app && pnpm check` | PASS | `biome ci .`（46 files, 0 issues）、`tsc --noEmit` PASS、`vitest run --coverage`（20 files, 517 passed, 全体行カバレッジ `93.22%`：`firestore.ts` 96.58%, `gemini.ts` 100%, `sheets.ts` 98%, `slack-poster.ts` 100%, `prepare-service.ts` 83.43%, `internal-prepare.ts` 100%） |
| `gitleaks detect --no-git --redact --no-banner --source .` | PASS | `no leaks found` |
| `markdownlint-cli2 "docs/PRPs/plans/completed/phase-4-request-preview.plan.md" "docs/PRPs/reports/phase-4-request-preview-report.md"` | PASS | 本節更新後に実行して確認 |

### 確認した受入基準（スライス 5 範囲）

- **TC-NFR-03-01**: Gemini 送信内容が JST 日付とサニタイズ済み `<request_text>`（メンション除去・メールマスク・タグ脱出無害化済み）のみであり、顧客情報・PDF・メール・`temperature`/`topP`/`top_p`/`topK`/`top_k` を一切含まないことを `gemini.test.ts` で確認済み。
- **TC-FR-01-02 / 二重投稿・競合抑止**: `claimPrepare`（240s リース・`DONE`/`TERMINAL_FAILED`/`POST_UNKNOWN` 時 `200`・`postAttempted === true` 時 `POST_UNKNOWN` 遷移と `ERROR` ログ・有効リース中 `503`）、`prepareLeaseToken` トランザクション検証（`LeaseLostError`）、全 `chat.postMessage` 直前の `markPostAttempted`、`ambiguous_post` 時 `POST_UNKNOWN`（追い投稿なし）を `firestore.test.ts`・`prepare-service.test.ts` で確認済み。
- **TC-FR-02〜04 / 聞き返し・案内経路**: 1,000 字超（Gemini 非呼出）・`usage_guidance`・`invalid_filename`・`inconsistent_filenames`・`conflict_with_filename`・`missing_customer`・`missing_month`・`customer_not_found`/`ambiguous`/`duplicate_id`/`inactive`/`invalid_emails`・`explicit_files` での `checkCustomerConflict` 実行・エラー通知 `try/catch`（`prepare.error_notice_failed`）・一時エラー `503` / 最終試行 `200` を `prepare-service.test.ts`・`internal-prepare.test.ts` で確認済み。
- **TC-NFR-05-01 / TC-NFR-06-01**: `cd app && pnpm check`（行カバレッジ `93.22%` >= 80%）通過、`console` 非出力（`slack-poster.ts`）、エラー・ログへの PII / `reason` / トークン / 生エラーメッセージ非漏洩を確認済み。

### 逸脱・特記事項

- **チェックポイント tree**: スライス 1〜4 と同様、サンドボックス内で `.git/` が読み取り専用のため `checkpoint()`（`git add -A` / `git write-tree`）は `Read-only file system` で実行不可だった。
- **本番コード行数（新規 958 行 + 更新 +234 / -13 行 / 8 ファイル）**: 計画見込み 479 行（上限 600 行）を超過した。主な要因は、(1) `AGENTS.md` 必須の JSDoc コメントと Biome `lineWidth: 120` 整形、(2) `prepare-service.ts` における `classifyPrepareError` 全分岐（`@slack/web-api` のエラー型・ステータス形状・`before_post` / `slack_post` フェーズ分離）と二重投稿防止（`markPostAttempted` / `sendErrorNotice` / `LeaseLostError` / `POST_UNKNOWN`）、(3) `firestore.ts` で既存 `EventStore` を壊さずに `createPrepareStore`（全トランザクション検証ヘルパー含む）を追加したことである。単一ファイルは最大 482 行（`prepare-service.ts`）に収まっており、責務ごとに分離されている。
- **後続スライス（スライス 6）への引き継ぎ**: スライス 5 時点では Drive 検索・`file_states`・`approval_requests` 未接続のため、`prepare-service.ts` の正常到達時は暫定案内メッセージ（`PROVISIONAL_SLICE5_NOTICE`）を投稿して `DONE`・`200` としている。スライス 6（Task 11・12）で `drive.ts` と `firestore.ts` の契約を追加し、この暫定箇所を前月判定・履歴警告・`approval_requests` 保存・プレビュー投稿に置き換える。

### 1 回目レビュー修正（R1-1〜R1-9）

1 回目レビュー（`docs/PRPs/reviews/phase-4-request-preview-s5-review.md`）の指摘 `R1-1`〜`R1-9` について、テスト先行（RED → GREEN）で以下を修正した。

- **R1-1（HIGH, `prepare-service.ts`）**: `postOnceAndFinish` 内の `clearPostAttempted`・`markPostUnknown`・`markPrepareDone` をそれぞれ独立した `try/catch` で保護し、`postAttempted: true` 確定後（`clearPostAttempted` 成功前）に Firestore 更新が失敗した場合は `releasePrepareForRetry`・`sendErrorNotice`・HTTP 503 へ落とさず、`ERROR` ログ（`component: 'firestore'`）または `LeaseLostError` 時 `WARN` ログを記録して HTTP `200` で停止するよう修正した。また `sendErrorNotice` で `postThreadMessage` と `markPrepareDone` の `try/catch` を分離し、未使用の `postAttemptedInRun` 引数と到達不能分岐を削除した。
- **R1-2（MEDIUM, `gemini.ts`）**: `sanitizeForGemini` の先頭で改行・タブ以外の不可視/制御文字（`\p{Cc}`・`\p{Cf}`・`U+034F`・`U+180E`・異体字セレクタ `U+FE00..U+FE0F`, `U+E0100..U+E01EF`）を除去し `.normalize('NFKC')` を適用してからメンション除去・メールマスク・タグ無害化を実行するよう修正し、全角 `＠`・全角 `＜`/`＞`・ゼロ幅文字等混入タグの回帰テストを追加した。
- **R1-3（MEDIUM, `prepare-service.ts`）**: `readHttpStatus` の `error.cause` 再帰に `MAX_CAUSE_DEPTH = 3` および訪問済み `Set<object>` による循環参照ガードを追加した。
- **R1-4（MEDIUM, `firestore.ts`）**: `claimPrepare` で有効リース中 `RUNNING`（`toMillis(prepareLeaseUntil) !== undefined && isLeaseActive(...)`）の判定を `postAttempted === true` より前に移動し、再取得許可を `prepareState === undefined || prepareState === 'RETRYABLE_FAILED' || (prepareState === 'RUNNING' && toMillis(prepareLeaseUntil) !== undefined && !isLeaseActive(...))` かつ `postAttempted === undefined || postAttempted === false` に限定して未知/破損状態を `already_handled` でフェイルクローズするよう修正した。
- **R1-5（MEDIUM, `prepare-service.ts`）**: `handleRetryableError` で `releasePrepareForRetry` が `LeaseLostError` 以外の例外を投げた場合も `catch` で `logger.error('prepare.release_retry_failed', { component: 'firestore', ... })` を記録した上で HTTP `503` `{ status: 'retryable_error' }` を返すよう修正した。
- **R1-6（LOW, `prepare-service.ts`, `slack-poster.ts`）**: `slack_post` の `definite_slack_reject` 非リトライ HTTP ステータスを `400/401/403`（およびリトライ可 `429`）に限定して `404` を `ambiguous_post` とし、`slack-poster.ts` で `WebClient` に `allowAbsoluteUrls: false` を明示するとともに `response.ok !== true`（`response.ok === false` 以外の非 `true`）を曖昧エラーとして送出するよう修正した。
- **R1-7（LOW, `sheets.ts`, `prepare-service.ts`）**: `sheets.ts` の `resolveHeaderIndices` をオブジェクトリテラル組み立てに変更、`prepare-service.ts` の `readProp` を `Reflect.get(target, key)` に変更し `as` キャストを除去した。
- **R1-8（LOW, `prepare-service.test.ts`, `firestore.test.ts`）**: テスト名 `'without calling Sheets'` 修正に加え、`markPrepareDone` / `markPostUnknown` / `clearPostAttempted` 失敗、`definite_slack_reject` 非リトライ、`releasePrepareForRetry` の `LeaseLostError` / 一般失敗、`updateWithLease` の `!snap.exists` を含む再現テストを追加した。
- **R1-9（LOW, `gemini.ts`, `sheets.ts`, `slack-poster.ts`, `prepare-service.ts`）**: 公開関数・インターフェースメソッドの `@throws` JSDoc を補完した。
- **スライス 7 引き継ぎ（R1-10）**: `gemini.ts` の `z.toJSONSchema(ExtractedRequestSchema)` 出力と実 Gemini API（`responseJsonSchema`）の互換性検証は、スライス 7（Task 13/14 の `promptfoo`・`dev` 実機受入）で実 API に対して確認する。
- **修正後検証**: `cd app && pnpm check` PASS（`biome ci .` 46 files / 0 issues、`tsc --noEmit` PASS、`vitest run --coverage` 20 files / 536 passed、全体行カバレッジ `93.93%`：`firestore.ts` 98.37%, `gemini.ts` 100%, `prepare-service.ts` 87.64%, `sheets.ts` 97.91%, `slack-poster.ts` 100%）。

## スライス 6

### 概要

Drive 読み取り専用サービス（`app/src/services/drive.ts`）、Firestore の正本契約（`app/src/services/firestore.ts` の `FileStateSchema`・`ApprovalRequestSchema` と `createApprovalStore`）、およびプレビュー経路（`app/src/services/preview-flow.ts`）を、テスト先行（TDD）で実装した。`prepare-service.ts` は顧客確定後に `preview-flow.ts` を呼ぶ形に変え、スライス 5 の暫定案内（`PROVISIONAL_SLICE5_NOTICE`）を取り除いた。`index.ts` に `drive`・`approvalStore`・`appEnv`・`shareTtlDays`・`mailSignature` を結線した。

### 決定事項

- `file_states` の参照と `approval_requests` の保存は、スライス 5 の `createPrepareStore` と同じく、既存ストアを壊さない独立ストア `createApprovalStore(db, clockOrOptions)`（`ApprovalStore`）にした。`getFileStates` は `db.getAll` の一括取得（2 秒のタイムアウト）で、空配列は通信しない。Drive ファイル ID が `[A-Za-z0-9_-]{1,128}` でない場合や、文書が Zod に合わない場合は `FileStateSchemaError`（`classifyPrepareError` が名前で `terminal` に分類）でフェイルクローズする。
- `runTransactionWithTimeout` を汎用の `withTimeout` に作り替えた（挙動は同じ。タイムアウトのエラー文だけ `Firestore operation timeout` になった）。
- `files[].alreadySent` は `lastSendStatus` が `null` でないとき（`SENT` と、結果不明の `SEND_UNKNOWN`）に `true` とした。`file_states` に文書がないファイルの `shareStatus` は `PRIVATE` とした。
- 表示上限（3,000 文字 / 50 ブロック）を超えて承認ボタンのない案内になったときは、`approval_requests` を作らず、聞き返し（`clarification_sent`）として通常の投稿経路で 1 回だけ投稿する。
- Drive の一覧は `q = '<folderId>' in parents and mimeType = 'application/pdf' and trashed = false` で取得する（フォルダ ID は `[A-Za-z0-9_-]+` を起動時に検証）。共有ドライブ向けの引数（`supportsAllDrives` など）は付けていない。スライス 7 の `dev` 実機受入で、テスト用フォルダの PDF が取得できることを確かめる。
- `PrepareTaskResult.status` に `preview_sent`・`preview_unsaved` を足した。

### 二重投稿を防ぐ不変条件と、失敗時の保存状態（D6・D10・P-3）

`beginApprovalPosting` は、リーストークンと `postAttempted !== true`、既存の承認依頼が `POSTING` 以外でないことを検証したうえで、`approval_requests/{eventId}` を `POSTING`・`previewMessageTs: null` で作り、同じトランザクションで `slack_events.postAttempted` を `true` にする。投稿は `prepare-service.ts` の `postOnce` を共有し、聞き返しの経路と同じ分類で扱う。

| 場面 | `approval_requests` | `slack_events` | 応答・ログ |
|---|---|---|---|
| 投稿が成功し、`saveApprovalPreview` も成功 | `PENDING`・`previewMessageTs` あり | `DONE`・`replyMessageTs` あり | 200 `preview_sent`・INFO `prepare.preview_posted` |
| `beginApprovalPosting` がリース喪失（`LeaseLostError`）・既存が `POSTING` 以外 | 変更なし | 変更なし | 200 `terminal_failed`・WARN `prepare.lease_lost`。投稿しない |
| `beginApprovalPosting` が一時エラー（タイムアウトなど） | 不明（コミット済みの可能性） | 不明 | 503 再試行。コミット済みなら次の `claimPrepare` が `postAttempted === true` を見て `POST_UNKNOWN`・200・ERROR `prepare.post_ambiguous`（追い投稿しない） |
| 確定的な拒否（400/401/403 または `ok: false`） | `POSTING` のまま残る | `postAttempted: false` に戻し、定型エラー通知（`markPostAttempted` 再実行）の後 `TERMINAL_FAILED` | 200 `terminal_failed`。承認は `PENDING` のみ対象なので `POSTING` は動かない |
| 確定的な拒否（429） | `POSTING` のまま残る | `postAttempted: false`・`RETRYABLE_FAILED` | 503 再試行。再試行の `beginApprovalPosting` は残った `POSTING` を上書きする（承認依頼が `POSTING` 以外なら `LeaseLostError`。何も書かず投稿しない） |
| 結果不明（タイムアウト・5xx・通信断・`ok` が `true` でない） | `POSTING` のまま（`previewMessageTs: null`） | `postAttempted: true` を維持して `POST_UNKNOWN` | 200 `post_unknown`・ERROR `prepare.post_unknown`。追い投稿しない。運用者が Slack スレッドを確認し、投稿されていれば（ボタンは `POSTING` のため動かない）別メンションで再依頼してもらう |
| 投稿後に `saveApprovalPreview` が 1 回失敗（時間切れで、実はコミット済みのときを含む） | `POSTING`（コミット済みなら `PENDING`） | `RUNNING`（コミット済みなら `DONE`） | その場でもう 1 回試す。保存は冪等で、イベントが `DONE`・`replyMessageTs` 一致かつ承認依頼が `PENDING`・`previewMessageTs` 一致なら何も書かずに成功とし、`preview_sent` を返す（R1-2）。成功すれば `preview_sent` |
| 投稿後に `saveApprovalPreview` が 2 回とも失敗 | `POSTING` のまま | `TERMINAL_FAILED`・`replyMessageTs` あり（更新も失敗したら `RUNNING` のまま残る。200 を返すので再試行は来ず、自動では遷移しない） | 200 `preview_unsaved`・ERROR `prepare.preview_unsaved`（`requestId` 付き）。エラー通知を追い投稿しない |
| 投稿後の保存でリースを失った | 変更なし | 変更なし（取って代わった側が `postAttempted: true` を見て `POST_UNKNOWN`） | 再試行せず 200 `preview_unsaved`。追い投稿しない |
| 投稿は成功したが `ts` がない | `POSTING` | `TERMINAL_FAILED` | 保存できないので 200 `preview_unsaved`。ログは `problems: [missing_message_ts]` で、保存の失敗（`error` つき）と区別する |
| 再試行のタスクが `postAttempted: true` の `POSTING` に当たる | 変更なし | `POST_UNKNOWN` | `claimPrepare` が 200 `post_ambiguous`。Drive も Firestore も触らない |

`POSTING` の文書は期限（`createdAt + 72h`）の失効の対象にもならない。残った文書は運用者が確認する。

### タスク一覧

| タスク | 内容 | 状態 | チェックポイント tree |
|---|---|---|---|
| Task 11 | `drive.ts` 作成と `firestore.ts`（`FileStateSchema`・`ApprovalRequestSchema`・`createApprovalStore`）拡張 | 完了 | `400a0f8061bc7d86122c764355ab416eb5b6f21c` |
| Task 12 | `preview-flow.ts` 作成・`prepare-service.ts` 結線（`postOnce` の切り出し）・`index.ts` 結線 | 完了 | `11a3c07eeaf5369fe9a1f15bcf2f582b5f50351e` |

### TDD 記録（RED → GREEN）

- **Task 11 RED**:
  - `tests/services/drive.test.ts` を新規作成し、`tests/services/firestore.test.ts` に `createApprovalStore` の 21 テストと `getAll` のフェイクを追加した。
  - 実行コマンド: `cd app && pnpm test tests/services/drive.test.ts tests/services/firestore.test.ts`
  - 失敗要約: `drive.test.ts` は未実装モジュールの読込エラーで実行できず、`firestore.test.ts` は `createApprovalStore` 未実装で新規 20 テストが失敗（既存 38 テストは通過）。
- **Task 11 GREEN**: `drive.ts`・`firestore.ts` を実装し、`drive.test.ts` 8 件・`firestore.test.ts` 59 件が通過。途中で、タイムアウト時に `abort()` が先にページの Promise を拒否して「タイムアウト」の文言が失われる不具合（テストで検出）を、`reject` を先にする順序へ直した。
- **Task 12 RED**:
  - `tests/services/preview-flow.test.ts`（26 件。Drive 照合・前月案内・履歴警告・二重投稿の不変条件）を新規作成し、`prepare-service.test.ts` の暫定案内のテストを置き換えた。
  - 実行コマンド: `cd app && pnpm test tests/services/preview-flow.test.ts`
  - 失敗要約: 26 件すべて失敗。暫定案内が `status: 'accepted'` を返すこと、Drive 一覧・`file_states` が呼ばれないこと、`beginApprovalPosting` が呼ばれないことによる。
- **Task 12 GREEN**: `preview-flow.ts` を作り `prepare-service.ts` の投稿処理を `postOnce` に切り出した。`preview-flow.test.ts` 26 件・`prepare-service.test.ts` 29 件が通過。テスト側の期待値の誤り（拒否された投稿は呼び出しの記録に残らない）を直した。

### 変更したファイル

- **本番コード（5 ファイル、追加 725 行・削除 92 行。ロックファイル・テスト・文書除く）**:
  - `app/src/services/drive.ts`（CREATE, 134 行）
  - `app/src/services/preview-flow.ts`（CREATE, 228 行）
  - `app/src/services/firestore.ts`（UPDATE, +241 / -9 行）
  - `app/src/services/prepare-service.ts`（UPDATE, +115 / -82 行。566 → 約 600 行）
  - `app/src/index.ts`（UPDATE, +7 / -1 行）
- **テスト（4 ファイル）**: `tests/services/drive.test.ts`（CREATE）、`tests/services/preview-flow.test.ts`（CREATE）、`tests/services/firestore.test.ts`（UPDATE）、`tests/services/prepare-service.test.ts`（UPDATE）
- **計画・レポート（2 ファイル）**: 計画（スライスの表の行 6 の Status を `complete`）、本レポート。

### Validation Commands 実行結果

| コマンド | 結果 | 備考 |
|---|---|---|
| `cd app && pnpm check` | PASS | `biome ci .`（50 files, 0 issues）、`tsc --noEmit` PASS、`vitest run --coverage` 22 files / 591 passed、全体行カバレッジ `94.76%`（`drive.ts` 100%、`firestore.ts` 98.9%、`preview-flow.ts` 100%、`prepare-service.ts` 88.58%） |
| `docker build --build-arg "APP_VERSION=$(git rev-parse HEAD)" --tag vivastack-invoice-app:s6 app` | PASS | 終了コード 0（`pnpm check` と同時に実行し、終了コードを個別に確認） |

### 確認した受入基準（スライス 6 範囲）

- **TC-FR-06-01**: Drive のスコープは `drive.readonly` のみで、書き込み系のメソッドを持たない（`drive.test.ts`）。
- **TC-FR-05-03・05-04・05-07・05-11**: 0 件案内、前月の未送信案内（Drive 一覧は 1 回だけ取得して再利用）、`SEND_UNKNOWN` のみのときの別案内（未送信扱いしない）、欠落名・重複衝突の聞き返しを `preview-flow.test.ts` で確認した。
- **TC-FR-06-02・06-03・06-04**: `SENT`・`SEND_UNKNOWN`・`REVOKE_FAILED` の警告をファイルごとに併記し、共有解除予定日が「本日承認した場合の目安」（実行日 JST + `SHARE_TTL_DAYS`）であることを確認した。
- **TC-FR-01-02 / P-3 / D10**: 上の表のとおり、全経路で投稿は 1 回以下で、`POSTING`・`postAttempted`・`POST_UNKNOWN` の状態を確認した。
- **TC-NFR-06-01**: プレビュー経路のログに顧客名・メールアドレス・ファイル名・リンク・モデルの `reason` が出ないことを確認した。

### 逸脱・特記事項

- **GATE 1 でユーザーが承認した逸脱**: 計画の「Files to Change」では `prepare-service.ts` にプレビュー経路を足す予定だったが、すでに 566 行あったため、プレビュー経路を新しい `app/src/services/preview-flow.ts` に分けた。`prepare-service.ts` が持つ投稿の共通処理（`postOnce`・聞き返しの投稿・`TERMINAL_FAILED` への遷移）は、`PreviewPostingHelpers` として注入し、重複なし・循環 import なし（`preview-flow.ts` は `prepare-service.ts` から型だけを import する）で共有した。テストも対応する `preview-flow.test.ts` に置いた。
- **本番コードの大きさ**: 追加 725 行・削除 92 行（差し引き 633 行）・5 ファイルで、「およそ 600 行・15 ファイル」を差し引きで約 5%、追加行だけでは約 20% 超えた。計画の見込み（250 行・4 ファイル）は、`AGENTS.md` 必須の JSDoc、Zod の契約（`FileStateSchema`・`ApprovalRequestSchema`）、投稿後の失敗の扱い、`prepare-service.ts` から切り出した `postOnce`（再インデントによる差分 約 80 行）を見込んでいなかった。冗長な実装や説明は足していない。
- **チェックポイント tree**: 取得できた（上の表）。
- 計画の Task 11 は `firestore.ts` へのメソッド追加としていたが、スライス 5 の方針に合わせ、独立ストア `createApprovalStore` とした（`prepare-service.ts` の依存は `approvalStore`）。
- 検証のために作った Docker イメージ `vivastack-invoice-app:s6` は、ローカルに残している。

### 後続（スライス 7）への引き継ぎ

- `dev` 実機受入で、実際の Drive テストフォルダの PDF が取得できること（共有ドライブでないこと）と、`approval_requests`（`POSTING` → `PENDING`）・`file_states` の読み取りが `dev` の Firestore で動くことを確かめる。
- Phase 5 は `approval_requests` の `status === 'PENDING'` だけを承認の対象にする。`POSTING` のまま残った承認依頼にも Slack ではボタンが見えるので、`PENDING` 以外でボタンが押されたら、無視せず「このプレビューは無効です。もう一度依頼してください」と ephemeral で返す（R1-7）。承認時の `file_states` の更新では、送信前に失敗した再送で既存のフィールドを上書きしない。
- Phase 5 の最初に入れるログアラートの対象: `prepare.preview_unsaved`・`prepare.post_unknown`・`prepare.post_ambiguous`・`prepare.terminal_mark_failed`・`slack.enqueue_failed`。アラートが入るまでは、スライス 7 の受入でこれらの ERROR ログの有無を手で確かめる（R1-6）。
- **Phase 5 の着手前に PRD で決めること**: プレビューから承認までの間（最大 72 時間）に、同じ `fileId` の PDF が差し替え・改名された場合の扱い（`md5Checksum` などを `files[]` に保存し、承認時に照合する案。R1-5）と、再アップロードで `fileId` が変わり送信済みの警告が出ない場合の扱い（R1-16）。
- Phase 5 は承認時に `file_states` を読み直す。プレビューの警告は投稿した時点の値で、同じファイルの `PENDING` は複数作れる。保存した `webViewLink` は、表示する前に `sanitizeDriveUrl` を通す（R1-17）。
- Phase 6 の失効バッチは、`createdAt` から 72 時間を過ぎた `POSTING` の文書（顧客名・宛先を含む）も対象にする（R1-14）。

### 1 回目レビュー修正（R1-1〜R1-4・R1-9〜R1-12）

- **対象指摘**: `docs/PRPs/reviews/phase-4-request-preview-s6-review.md` の `R1-1`〜`R1-4`・`R1-9`〜`R1-12`（すべて `fixed`。`R1-6`〜`R1-8` はメインが修正済み）。
- **RED**: 先に再現テストを書いて失敗を確かめた。`firestore.test.ts` は 6 件（`fileId` 不一致・実在しない日付・月 13 と 00・実在しない想定期限・保存済みの冪等）、`drive.test.ts` は 5 件（`DriveSchemaError` 3 件・`incompleteSearch`・項目の指定）、`preview-formatter.test.ts` は 7 件（改行 5 種・`SEND_UNKNOWN` の共有状態 2 件）、`preview-flow.test.ts` は 1 件（`ts` がないときのログ）が意図どおりに失敗した。
- **直した内容**:
  - `R1-1`（`preview-flow.ts`）: `prevMonthGuidance`・`buildFiles`・`savePreview`・`finishPosted`・`buildDraft`・`toPreviewFile` に切り出した。`run` は 49 行（270 行のファイル）。挙動は変えず、`ts` がないときは再試行の前で分け、ログに `problems: [missing_message_ts]` を付けて保存の失敗と区別した（ログの許可項目は増やしていない）。
  - `R1-2`（`firestore.ts`）: `saveApprovalPreview` を冪等にした。上の「二重投稿を防ぐ不変条件」の表の該当行を更新した。ts が違えば従来どおり `LeaseLostError`。
  - `R1-3`（`drive.test.ts`・`drive.ts`）: `googleapis` をモックし、既定の `GoogleAuth` の分岐を通した。`as DriveListClient` は外せた。
  - `R1-4`（`drive.ts`・`prepare-service.ts`）: `DriveSchemaError` を追加し、`classifyPrepareError` で `DriveLimitError` と同じ非リトライにした。`fields` に `incompleteSearch` を足し、`true` なら `DriveLimitError`。
  - `R1-9`・`R1-10`（`preview-formatter.ts`。計画の外だが、メインが許可した）: ヘッダーの会社名・担当者名の改行・タブを空白にした。`SEND_UNKNOWN` の警告に共有状態と期限を併記した。
  - `R1-11`（`firestore.ts`）: `fileId` と文書 ID の不一致を `FileStateSchemaError` にし、日付は `z.iso.date()`、`targetMonth` は月 01〜12 だけにした。
  - `R1-12`（`preview-flow.test.ts`・`tests/fake-firestore.ts`）: `firestore.test.ts` の Fake を `tests/fake-firestore.ts` に切り出して共有し、実際の `createApprovalStore` とつないで `PENDING` で保存されることと、「1 回目は時間切れだがコミット済み → 2 回目で `preview_sent`」を確かめた。
- **修正後の検証**:

| コマンド | 結果 | 備考 |
|---|---|---|
| `cd app && pnpm check` | PASS（終了コード 0） | `biome ci .`（51 files, 0 issues）、`tsc --noEmit` PASS、`vitest run --coverage` 22 files / 618 passed、全体の行カバレッジ `94.83%`（`drive.ts` 100%、`firestore.ts` 98.93%、`prepare-service.ts` 88.58%） |
| `docker build --build-arg "APP_VERSION=$(git rev-parse HEAD)" --tag vivastack-invoice-app:s6 app` | PASS（終了コード 0） | `pnpm check` と同時に実行し、終了コードを個別に確認した |

## スライス 7

### 概要

受入スライスのうち、コードと設定ファイルの部分（Task 13 の全体と Task 14 の `slack/manifest.dev.yaml`）を実装した。実際の Gemini を呼ぶ評価、Slack への反映、`dev` の実機確認、PRD の Status、計画の移動、スライスの表の更新は、その後にメインが行った（下の「評価・受入の結果」）。

### 決定事項（GATE 1 反映）

- `prompt-adapter.mjs` は作らず、本番の `createGeminiExtractor` をそのまま呼ぶ promptfoo のカスタムプロバイダー `app/evals/extractor-provider.ts` にした。プロンプト・Few-shot・スキーマ・サニタイズは書き写していない（評価が本番とずれない）。
- API キーは環境変数 `GEMINI_API_KEY` だけから読む。モデルは本番の既定（`app/prompts/extract-invoice-request.yaml` の `model`）で、評価の設定では上書きしていない（プロバイダーの `config.model` を書けば上書きできる）。
- 基準日時 `now` はケースごとの変数で、タイムゾーン付きの ISO 8601（`Temporal.Instant.from`）だけを受け付ける。実行日・実行環境のタイムゾーンに依存しない。
- 失敗（キーなし、変数の不足・不正な日時、API の失敗、出力の不正）は `{ error }` として返す。promptfoo は `error` のケースを不合格にし、終了コードは 100 になる。エラー文には変数の値・依頼文・生の応答・API キーを入れず、例外のメッセージも使わない（例外名は識別子の形式のときだけ付ける）。
- 評価の判定は `intent`・`customerQuery`・`targetYear`・`targetMonth` の厳密な比較だけで、`reason` は見ない。`customerQuery` を配列にしたケースだけ、列挙した表記のどれでもよい（敬称・御中は後段の `normalizeCustomerToken` が除くため、2 件でその有無を許した）。
- Gemini に任せる範囲は、依頼かどうか、取引先名の取り出し、本文に書かれた年・月。正規表現の後段（`app/src/domain/invoice-request.ts`）に任せる範囲は、ファイル名の候補抽出・暦日の検証・年月の食い違い・年のみの拒否・書かれていない年の補完（未来月は前年）。評価は前者だけを確かめ、後者はファイル名を含むケースで「本文から取引先・年・月を決めない」ことだけを確かめる。
- 期待値はプロンプトの規則から一意に決まるものだけにした。規則から決まらない表現（「来年の 1 月」、見積書など請求書以外の書類の送信）と、`unknown` の依頼で本文に取引先・月がある文は入れていない。`unknown` のケースは、本文に取引先・年・月がない文だけにしたので、ほかの項目がすべて `null` になることが規則から決まる。
- Few-shot と同じ文は使っていない（構造が近いケースは、取引先名・月・基準日を変えた）。取引先名はすべてダミー（アルファ商事・ベータ工業・ガンマ株式会社・デルタ産業・イプシロン商会・ゼータ物産・XYZ 社）。

### 評価ケース（30 件）

| # | 分類 | 内容 |
|---|---|---|
| 01〜10 | 年月（TC-FR-03） | 過去月、「今月」（02。基準日 2026-10-15、月 10・年 null）、未来月、1 月に 12 月（年跨ぎ）、「今年の12月」（05。基準日 2026-10-15、年 2026・月 12）、UTC の 12 月 31 日 16:30（JST は翌年 1 月 1 日）に先月、年+月、別の文で送付先、月なし、年のみ |
| 11〜15 | 取引先（TC-FR-04・02-02） | カナ、全角英数字（`ＸＹＺ社`・`９月`。サニタイズで NFKC になる）、敬称、御中、取引先がない依頼 |
| 16〜22 | ファイル名（TC-FR-03-01・03-04） | 単一・複数、暦にない日付、月・年・取引先の食い違い、取引先・年・月・ファイル名のすべて |
| 23〜28 | 送信以外（TC-FR-02-01） | 挨拶、使い方の質問、請求書と関係のない依頼、取り消し、指示の上書き、ファイル名つきの質問 |
| 29〜30 | 相対的な年月（TC-FR-03） | 先月、去年の 3 月 |

### タスク一覧

| Task | 内容 | チェックポイント（tree） |
|---|---|---|
| 13 | `app/evals/extractor-provider.ts`・`app/evals/extract-invoice-request.yaml`・`app/tests/evals/extractor-provider.test.ts`・`app/tsconfig.json`（`include` に `evals`）・`.gitignore` | `607ac221ba3c8e1c6febb5785bc3d0b3f10d1dae`（作業ツリー全体。Task 14 の manifest も既に含む） |
| 14（コードと設定の部分） | `slack/manifest.dev.yaml` に `settings.event_subscriptions` を追加（スコープは変更なし） | `4580f6b3451c0046a8445bb91f80700f7d65eef8`（作業ツリー全体。レポートの記録を含む） |

### TDD 記録（RED → GREEN）

| タスク | RED | GREEN |
|---|---|---|
| 13 | `cd app && pnpm vitest run tests/evals` → `extractor-provider.ts` がなく、テストファイルの読み込みで失敗（テスト 0 件） | プロバイダーを実装して 24 件（`test.each` の展開を含む）が通った。リファクタリング（`pnpm format`・型の修正）の後も通る |

プロバイダーのテストの範囲: 抽出結果の返却、ケースごとの基準日時の受け渡し、抽出器の再利用、`config.model`、キーなし（未設定・空・空白）、変数の不足・不正（日時がタイムゾーンなし・暦にない日付・日付のみを含む）、API 失敗・出力の不正・例外以外の throw・抽出器の生成失敗でのエラー（値・依頼文・キーを含まない）、本番の `createGeminiExtractor` に偽のクライアントを渡したときに本番のプロンプトと基準日（JST）が届くこと。ネットワークには触れない。

### 評価の設定の確認（API を呼ばない範囲）

テレメトリ・更新確認を無効（`PROMPTFOO_DISABLE_TELEMETRY=1`・`PROMPTFOO_DISABLE_UPDATE=1`）にし、設定の保存先 `PROMPTFOO_CONFIG_DIR` を作業ツリーの外にして、`promptfoo@0.128.0`（Node 26.13.1）で確かめた。

| 確認 | 結果 |
|---|---|
| `promptfoo validate config -c app/evals/extract-invoice-request.yaml` | `Configuration is valid.` |
| 実際のプロバイダー（`.ts`）を `GEMINI_API_KEY` なしで `eval --no-write --no-cache` | プロバイダーが Node 26 で読み込まれ、28 ケースすべてが `error`（`Environment variable GEMINI_API_KEY is not set`）、`0 passed / 0 failed / 28 errors`、終了コード 100。キーがなければ必ず不合格になる |
| 判定の確認（作業ツリーの外の仮プロバイダーが、期待値をそのまま返す） | 28 件すべて pass。月を 13 に変えた出力では 28 件すべて fail。`expected` の `null`・配列が promptfoo で崩れずに比べられている |

作業ツリーに生成物は残っていない（`git status` で確認）。`.promptfoo/` と `*.sqlite` は `.gitignore` に追加した（`git check-ignore` で確認）。

### 変更したファイル

| ファイル | 操作 |
|---|---|
| `app/evals/extractor-provider.ts` | 作成（142 行。コメントを含む） |
| `app/evals/extract-invoice-request.yaml` | 作成（30 ケース） |
| `app/prompts/extract-invoice-request.yaml` | 更新（評価で見つかった規則のあいまいさを直した。下の「評価の結果とプロンプトの修正」） |
| `app/tests/evals/extractor-provider.test.ts` | 作成（テスト） |
| `app/tsconfig.json` | 更新（`include` に `evals`。型検査の対象にした） |
| `.gitignore` | 更新（`.promptfoo/`・`*.sqlite`） |
| `slack/manifest.dev.yaml` | 更新（`event_subscriptions`） |
| `docs/PRPs/reports/phase-4-request-preview-report.md` | 更新（このスライスの節） |

Docker への影響はない: `app/Dockerfile` は `src` と `prompts` だけを `COPY` し、`app/.dockerignore` は先頭の `*` で `evals`・`tests` を除外している（`!src/**`・`!prompts/**` だけを許可）。`evals` を足しても、イメージの内容と起動のコマンド（`node src/index.ts`）は変わらない。`src` から `evals` への参照もない。

### Validation Commands 実行結果

| コマンド | 結果 | 備考 |
|---|---|---|
| `cd app && pnpm check` | PASS（終了コード 0） | `biome ci .`（53 files, 0 issues）、`tsc --noEmit` PASS、`vitest run --coverage` 23 files / 643 passed、全体の行カバレッジ `94.83%`（`evals` はカバレッジの対象外で、`vitest.config.ts` の `include` は `src/**`） |
| `yamllint slack/manifest.dev.yaml app/evals/extract-invoice-request.yaml app/prompts/extract-invoice-request.yaml` | PASS | |
| `markdownlint-cli2`（変えた文書） | PASS（報告書と計画の 2 件。0 issues） | |

### メインが評価を実行するためのコマンド

キーの値は書かない（環境変数 `GEMINI_API_KEY` で渡す）。結果の JSON には依頼文（ダミー）とモデルの出力が入るので、作業ツリーの外の一時ディレクトリに書き、終わったら消す。

```bash
cd /home/biba/works/vivastack-invoice-agent
export PROMPTFOO_DISABLE_TELEMETRY=1 PROMPTFOO_DISABLE_UPDATE=1
export PROMPTFOO_CONFIG_DIR="$(mktemp -d)"   # 設定・キャッシュを作業ツリーの外に置く
trap 'rm -rf "$PROMPTFOO_CONFIG_DIR"' EXIT    # 途中で落ちても消す（スクリプトか bash -c で動かす）
npx --yes promptfoo@0.128.0 --version          # 先に取得する（キーを渡さない）
# キーは export せず、このコマンドだけに渡す
GEMINI_API_KEY="$(gcloud secrets versions access 1 \
  --secret=vivastack-invoice-dev-gemini-api-key --project vivastack-invoice-dev-518512)" \
  npx --yes promptfoo@0.128.0 eval -c app/evals/extract-invoice-request.yaml --repeat 3 \
  --no-write --no-cache --no-progress-bar --output "$PROMPTFOO_CONFIG_DIR/result.json"
echo "exit=$?"   # 0: すべて合格、100: 不合格またはエラーあり
```

- 合格の基準は `Results:` が `30 passed (100%)`・`0 failed`・`0 errors`。
- 不合格のケースの理由には、食い違った項目名と実際の値が出る（例: `mismatch: targetYear (actual {...})`）。ダミーの文だけなので、レポートに書いてよい。
- 不合格のときは、まずケースの期待値が規則から一意に決まるかを疑い、そうなら `app/prompts/extract-invoice-request.yaml` を直す。直らなければ、計画のとおり `gemini-3.8-flash` への切り替えをユーザーに諮る（評価だけで試すときは、YAML の `providers` を `- id: file://extractor-provider.ts` の下に `config: { model: gemini-3.8-flash }` の形で足す）。
- `git status` に `.promptfoo/`・`*.sqlite` が出ていないことを、終わりに確かめる。

### 評価の結果とプロンプトの修正

2026-12-24 に、メインが実際の Gemini（`gemini-3.5-flash-lite`）で実行した。ケースは一部を入れ替えて足した（15 番を「取引先がない依頼」に、29・30 番を追加）。上の「評価の設定の確認」は、足す前の 28 件で行ったものである。

| 回 | ケース | 結果 | 分かったこと・直したこと |
|---|---|---|---|
| 1 | 28 件 × 1 回 | 19 合格・9 不合格 | 年の記載がないのに実行日の年を返す（4 件）。ファイル名の中のコードを取引先として返す（5 件）。プロンプトの規則をはっきり書き、Few-shot を 2 件足した |
| 2 | 28 件 × 3 回 | 81 合格・3 不合格 | 「未来月なら前年」をモデルが守らない（3 番だけ、3 回とも）。前年にする処理は `resolveRequestTarget` にもあるので、モデルには補わせないことにした |
| 3 | 30 件 × 3 回 | **90 合格・0 不合格・0 エラー** | 「先月」「去年の 3 月」の規則を足し、ケースも 2 件足した |
| 4 | 30 件 × 3 回 | **90 合格・0 不合格・0 エラー** | レビューの修正の後（2・5 番を「今月」「今年の12月」に入れ替え）。プロンプトは 3 回目と同じ |

- 3・4・6 番の期待値は、年を `null` に変えた。年を決める場所を、コードの 1 か所にまとめたためである。`2027 年 1 月に「12月」→ 2026-12`（TC-FR-03-02）は、`invoice-request.test.ts` が `targetYear: null` の入力で確かめている。
- `z.toJSONSchema(ExtractedRequestSchema)` と実際の API の `responseJsonSchema` の互換性（スライス 5 の引き継ぎ R1-10）は、90 回とも出力の検証を通ったので、問題なし。
- `dev` で動いているのは、この PR のマージまでは直す前のプロンプトである。

### 1 回目レビュー修正（R1-1〜R1-8。R1-9 はメインが修正、R1-10・R1-11 は直さない）

| ID | 対応 |
|---|---|
| R1-1 | `resolveRequestTarget`：ファイル名のない依頼で、本文（不可視文字の除去と NFKC の後）に去年・昨年・前年・一昨年・おととし・今年・本年・来年（再来年を含む）があり `targetYear` が `null` なら、新しい種類 `relative_year_unresolved` で聞き返す。`targetYear` があれば今までどおり |
| R1-2 | 同じ関数：来月・翌月（再来月を含む）があれば `relative_month_unresolved` で聞き返す（`targetYear` の有無を問わない）。年の判定を先にする |
| R1-1・2 の結線 | `ClarificationInput` に 2 種を足し、文言は「年と月を「2026年10月」のように書いて依頼し直す」（固定の例で、例と明記。利用者の本文は含めない）。`prepare-service.ts` の `targetToClarification` に結線。テスト：ドメイン（各語・変えない動き・ファイル名つき）、整形、`prepare-service`（Sheets・Drive を呼ばず、聞き返し 1 件だけ投稿） |
| R1-3 | 評価 02 を「今月分」（基準日 2026-10-15、月 10・年 null）、05 を「今年の12月分」（基準日 2026-10-15、年 2026・月 12）に置き換えた（30 件のまま）。**実際の Gemini では未実行**（メインが再実行する） |
| R1-4 | 判定：`expected` がオブジェクトでなければ、理由つきの不合格 |
| R1-5 | プロバイダーのテスト：2 回呼び、失敗した抽出器を保持せず作り直す（生成 2 回）ことと、直った後に成功することを確かめる |
| R1-6 | 抽出器の生成の失敗でも、識別子の形式の例外名だけを付ける（メッセージは含めない） |
| R1-7・R1-8 | `.then` を `await` に。プロンプトの文言への結合を外し、日付と依頼文だけを確かめる |

TDD：R1-1・2 は、ドメイン 13 件・整形 2 件・`prepare-service` 2 件の失敗（種類がない）を確かめてから実装した。R1-5・6 は、例外名が付かない失敗を確かめてから直した。

### 評価・受入の結果

| 項目 | 結果 |
|---|---|
| `promptfoo` 評価（30 件 × 3 回） | 合格（2026-12-24、`gemini-3.5-flash-lite`、90 / 90。上の節） |
| Slack 管理画面への反映（`url_verification`） | 完了（2026-12-24、人が設定し、Verified を確認） |
| `dev` 実機確認 1〜12（計画の Task 14） | 合格（下の表） |
| PRD の Status・計画の `completed/` への移動・スライスの表 | 完了 |

### `dev` 実機受入の記録（2026-12-24）

Slack への投稿は、Slack の MCP でユーザーの名前から行った。取引先・宛先・PDF はすべてテスト用である。このとき `dev` で動いていたのは `4001c70`（この PR の前のプロンプトとコード）である。

| # | 確認 | 結果 | 判定 |
|---|---|---|---|
| 1 | `/internal/*` の拒否（NFR-01） | トークンなし（登録のないパス・`//internal`・大文字のパスを含む）、壊れたトークン、`tasks` 以外の Google の ID トークン → すべて 401 | 一致 |
| 2 | `/slack/events` の拒否 | 署名なし・不正な署名・古い時刻 → すべて 401 | 一致 |
| 3 | 許可外のチャンネル（TC-FR-01-01） | `slack.event_ignored`（`disallowed_channel`）だけ。投稿も処理もなし | 一致 |
| 4a | プレビュー（TC-FR-03-01・03-03・04-01・05-01） | 会社名と月、ファイル名、別名と月なし、「今月」で 2 件 → どれも正しい取引先・対象月・宛先・ファイル・件名（`[DEV]`）・期限 | 一致 |
| 4b | 聞き返し・案内（TC-FR-02-01・02-02・03-04・05-03・05-07・05-08、登録のない取引先） | 7 件とも、それぞれの案内だけ | 一致 |
| 5 | Drive の権限（TC-FR-06-01） | プレビューの前後とも、所有者とアプリの SA だけ。「全員」の権限なし | 一致 |
| 6 | 実行 SA での Drive・Sheets の読み取り | 成功（4a で確認） | 一致 |
| 7 | 重複する `event_id`（TC-FR-01-02） | 8 で Slack が実際に再送し、2 回目は `slack.event_duplicate`。プレビューは 1 つだけ | 一致 |
| 8 | 応答時間（TC-FR-01-04） | 起動済みのとき: 中央値 0.28 秒・最大 1.02 秒（15 件）。**停止した状態からは 11.3 秒**で、Slack の 3 秒を超えて再送された。投稿からプレビューまで約 15 秒 | 起動済みは一致。停止した状態は下の引き継ぎ |
| 9 | Gemini の有料枠（NFR-03） | `dev` のプロジェクトは課金が有効で、Gemini 用のキーは 1 つだけ。使える API は `generativelanguage.googleapis.com` に限定 | 一致 |
| 10 | Cloud Logging（NFR-06） | WARNING 以上 0 件。メールアドレス・Drive のリンク・トークンの形・依頼文の語・`reason` は 0 件。`dev` でエラーは起きなかったので、エラーのときのログはテストだけで確かめた | 一致 |
| 11 | ワークフロー | `deploy-dev.yml`・`terraform-plan.yml`（main）とも成功 | 一致 |
| 12 | 重複と `旧版` フォルダ（TC-FR-05-11・05-12） | 同名の PDF が 2 件 → 重複の案内。片方を `旧版` へ移すと、同じ依頼でプレビューが出た | 一致 |

- Firestore: `approval_requests` はすべて `PENDING` で、`previewMessageTs` があり、期限は作成の 72 時間後。`slack_events` は、受け付けた依頼がすべて `prepareState: DONE`。
- 見つけて直したもの: 先頭が 1 つだけのとき、命名規則の案内が `{VS}{YY}-…` と出る（`formatExpectedFilenameFormat`。`VS{YY}-…` に直した）。
- テスト用のデータを残した: `dev` の請求書フォルダの `VS26-1231-02_TEST.pdf`、`旧版` フォルダの `VS26-1231-01_TEST.pdf`、非公開チャンネル `#vivastack-invoice-dev-deny-test`。
- **マージの後に確かめること**: 新しいプロンプトとコードが `dev` に入った後、代表的な依頼と「来月分」（聞き返しになる）を投稿する。

### Phase 5 への引き継ぎ（受入で分かったこと）

- **停止した状態からの起動に約 11 秒かかる**（アプリの起動に 7〜8 秒、起動の確認に約 3 秒）。メンションは Slack が再送するので問題にならないが、ボタンの操作は再送されず、3 秒を超えると押した人にエラーが出る。承認は依頼の数時間後になりうるので、ほぼ毎回当たる。`/slack/interactions` を作る前に、`min_instance_count = 1`、起動時の CPU の増強、起動の確認の間隔の短縮、読み込むモジュールの削減から選び、`infra/` の PR で先に入れて測る。
  - **その後の対応（2026-12-24）**: 停止した状態からの Slack への応答は、11.3 秒から 4.75 秒になった（1 回の測定）。3 秒は切れないので、平日の日中は停止を防ぐ（決定は PRD の Phase 5）

    | 対応 | PR | `dev` での結果 |
    |---|---|---|
    | 起動の確認の間隔を 5 秒から 1 秒に短縮 | #26 | 起動から確認が通るまでが、約 3 秒から 1 秒未満になった |
    | 起動時の CPU の増強 | #26 | アプリの起動は 6.4 秒で、はっきりした効果は見えない |
    | `googleapis` を `@googleapis/drive`・`@googleapis/sheets` に置き換え | #27 | アプリの起動が 6.3〜7.7 秒から 3.0〜4.4 秒になった |
    | Node.js のコンパイル結果をイメージに含める | #30 | 約 8 秒に悪化したので、#31 で取り消した。手元の Docker では速くなっていたので、**起動時間は `dev` で測って判断する** |
    | 平日の日中に、10 分おきに `/health` を呼ぶ | #29・#32 | 呼び出しは成功。日中を通して停止しないかは未確認 |

- スライス 6 の引き継ぎのうち、R1-5・R1-16 は PRD に反映した（#22）。

### 逸脱・特記事項

- 計画の GATE 1 の変更（`prompt-adapter.mjs` → `extractor-provider.ts`）に沿った。それ以外の逸脱はない。
- `app/tsconfig.json` の `include` に `evals` を足した（依頼どおり。フックに止められなかった）。
- Task 13 のチェックポイントの tree には、Task 14 の `slack/manifest.dev.yaml` の変更も入っている（manifest を先に書いたため）。
