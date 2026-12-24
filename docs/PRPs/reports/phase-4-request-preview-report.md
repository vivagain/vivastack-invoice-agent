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
  - `docs/PRPs/plans/phase-4-request-preview.plan.md`（UPDATE）: スライス 2 の Status を `complete` に更新。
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
  - `docs/PRPs/plans/phase-4-request-preview.plan.md`（UPDATE）: スライス 3 の Status を `complete` に更新。
  - `docs/PRPs/reports/phase-4-request-preview-report.md`（UPDATE）: 本節を追記。

### Validation Commands 実行結果

| コマンド | 結果 | 備考 |
|---|---|---|
| `pnpm --dir app audit --audit-level=high` | PASS | 親セッションにて実行済み（`No known vulnerabilities found`） |
| `cd app && pnpm check` | PASS | `biome ci .`（28 files, 0 issues）、`tsc --noEmit` PASS、`vitest run --coverage`（11 files, 388 passed, 行カバレッジ `90%`：`firestore.ts` 94.64%, `tasks.ts` 100%, `slack-events.ts` 88.63%） |
| `gitleaks detect --no-git --redact --no-banner --source .` | PASS | `no leaks found` |
| `markdownlint-cli2 "docs/PRPs/plans/phase-4-request-preview.plan.md" "docs/PRPs/reports/phase-4-request-preview-report.md"` | PASS | 下表実行後確認 |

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
