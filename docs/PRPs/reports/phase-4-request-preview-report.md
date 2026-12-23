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
