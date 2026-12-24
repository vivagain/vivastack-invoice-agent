# Plan: Phase 4 依頼からプレビューまで

## Summary

Slack の許可チャンネルでの `@viva-worker` メンションを受け付け（3 秒以内応答・署名検証・`event_id` トランザクション重複排除）、Cloud Tasks 経由の非同期処理（OIDC 検証・既定拒否）で Gemini による依頼解釈・正規表現によるファイル名解析・顧客マスタ照合（Sheets）・PDF 検索（Drive 読み取り専用）・送信履歴確認（Firestore `file_states`）を行い、対象ファイルと送信済み警告・承認/拒否ボタン付きのプレビューをスレッドに投稿する。計画レビュー（`P-1`〜`P-14`）の反映により安全境界と再分割を見直し、**全 7 スライス**（1 スライス = 1 PR、上限 600 行・15 ファイル以内）として、先にインフラ結線 PR をマージ・適用してから段階実装し、最後の受入スライスで `promptfoo` 評価（30 件）と `dev` 実機確認を完了する。

## User Story

事務担当者として、許可された Slack チャンネルで `@viva-worker` に「10月の請求書をCLSに送ってください」やファイル名指定でメンションするだけで、Drive の共有権限を変更されないまま、宛先・対象ファイル（複数件まとめ・送信済み警告付き）・メール本文・共有解除予定日の目安をスレッドで確認し、安全に承認判断できる状態にしたい。

## Problem → Solution

| 現状（Phase 3 完了時点） | Phase 4 の解決策 |
|---|---|
| `/health` のみ応答し、Slack 入口・非同期タスク処理がない | `@slack/bolt`（`App` + `ExpressReceiver`, `processBeforeResponse: true`, 安全ロガー）で `POST /slack/events` を追加し、署名検証・許可チャンネル制限・Firestore リーストークン付き `event_id` 重複排除後に Cloud Tasks へ積んで 3 秒以内に応答する |
| `/internal/*` に認証ガードがない（`invoker_iam_disabled = true`） | `app.use('/internal', requireOidcAuth(...))` を先頭に置き、既定拒否で Google 署名 OIDC トークン（`aud = SERVICE_URL`・許可 SA `…-tasks`・`email_verified`）を検証する |
| 依頼文からの取引先・年月・ファイル名特定が手動 | Gemini（`gemini-3.5-flash-lite`、`temperature`/`topP`/`topK` なし、顧客情報・PDF・メール非送信）と正規表現パーサー（`INVOICE_FILE_PREFIXES`・NFKC/ゼロ幅検査・暦日検証・無条件重複検出）を組み合わせ、曖昧・不整合・0 件・前月未送信ありの場合は推測せず聞き返す |
| 送信履歴と共有状態の事前確認手段がない | Sheets（`customers`、`spreadsheets.readonly`）・Drive（`drive.readonly`、ページング締切・フェイルクローズ）・Firestore（`file_states` Zod 検証）を参照し、Drive 権限を一切変更せずにファイルごとの警告とプレビューをスレッド投稿する |
| Secret 5 件と Cloud Run 環境変数が未結線 | スライス 1 の小さな `infra/` PR で `drive-invoice-folder-id`・`spreadsheet-id` の入れ物追加、最小権限 IAM（Gmail 2 件は Phase 5 まで付与しない）、環境変数結線を行い、`main` から適用する |

## Metadata

- **Complexity**: Large（全 7 スライス、本番コード合計見込み 約 2,319 行・ユニーク 33 ファイル（延べ 43 変更） ※生成物 `pnpm-lock.yaml`・テスト・文書を除く）
- **Branch**: `feat/phase-4`（スライス 2 以降は `feat/phase-4-s2` 〜 `feat/phase-4-s7`）
- **Target PRD**: `docs/PRPs/prds/vivastack-invoice.prd.md` Phase 4
- **PR 上限**: 1 スライスの本番コードおよそ 600 行・15 ファイルまで
- **Dependencies**: Phase 1・Phase 2・Phase 3 完了済み
- **対象の要件**: FR-01〜FR-06、NFR-01、NFR-03、および関連する NFR-05・NFR-06・起動時の検証（Phase 3 引き継ぎ）
- **新規環境変数**: 必須 12 件 + 既定値付き 2 件（`GEMINI_MODEL`, `SHARE_TTL_DAYS`）+ 任意 1 件（`MAIL_SIGNATURE`）= 計 15 件

### 対象のテストケースと、このフェーズで確かめる範囲

| TC ID | 内容（要約） | 検証する場所 | 備考 |
|---|---|---|---|
| TC-FR-01-01 | 許可外チャンネルのメンション → 無投稿・無処理 | `slack-events.test.ts` + スライス 7 実機 | 200 OK で即時終了 |
| TC-FR-01-02 | 同一 `event_id` 2 回到着 → プレビュー 1 つだけ | `firestore.test.ts` + `slack-events.test.ts` + `prepare-service.test.ts` + スライス 7 実機 | 受付・タスク・`postAttempted` の 3 段＋リーストークン検証で抑止 |
| TC-FR-01-03 | 1 回目のタスク登録失敗 → Slack 再送分で処理 | `firestore.test.ts` + `slack-events.test.ts` | 失敗時は `FAILED` に戻し HTTP 500。リース中 `ENQUEUING` は HTTP 503 |
| TC-FR-01-04 | Gemini・Drive が遅い → 3 秒以内応答・非同期継続 | `slack-events.test.ts` + スライス 7 実機 | `app_mention` は enqueue だけ待機 |
| TC-FR-02-01 | 請求書送信以外 → 使い方案内で終了 | `prepare-service.test.ts` + `promptfoo` | ファイル名ありでも `intent: 'unknown'` なら案内 |
| TC-FR-02-02 | 取引先が特定不能 → スレッドで聞き返す | `prepare-service.test.ts` + `promptfoo` | |
| TC-FR-03-01 | `VS26-0731-01_CLS.pdf` 指定 → 2026-07・その 1 件のみ | `invoice-request.test.ts` + `drive-matcher.test.ts` | |
| TC-FR-03-02 | 2027 年 1 月に「12月」→ `2026-12` | `invoice-request.test.ts` + `promptfoo` | 決定的ルールでも前年補正 |
| TC-FR-03-03 | 月未指定 → 実行日（JST）の当月（UTC 境界含む） | `invoice-request.test.ts` | `jstYearMonth` を再利用。年のみ指定は当月読み替え禁止 |
| TC-FR-03-04 | ファイル名と依頼文中の年・月・取引先が食い違う → 聞き返す | `invoice-request.test.ts` + `customer-matcher.test.ts` + `prepare-service.test.ts` + `promptfoo` | 年も食い違い判定対象。本文取引先非 null なら `explicitCustomerId` 1 社一致必須 |
| TC-FR-04-01 | 別名（`シーエルエス`）→ `CLS` | `customer-matcher.test.ts` | 正規化後の完全一致 |
| TC-FR-04-02 | 複数一致または `is_active` が `FALSE` → 進まず通知 | `customer-matcher.test.ts` + `prepare-service.test.ts` | 曖昧一致・重複 ID 検査は `is_active` フィルタ前に実施 |
| TC-FR-04-03 | `to_emails` 複数・`cc_emails` 空 → 全員 To・CC なし | `customer-matcher.test.ts` + `preview-formatter.test.ts` | プレビュー表示・Firestore 保存を確認（実送信は Phase 5） |
| TC-FR-04-04 | `to_emails` 空、または `to`/`cc` に不正形式・空要素 → マスタ修正要求 | `customer-matcher.test.ts` + `prepare-service.test.ts` | 1 社確定後に厳密検証。正常分だけでの続行を禁止 |
| TC-FR-05-01 | 2 件以上一致 → 採番昇順で 1 通にまとめる | `drive-matcher.test.ts` + `preview-formatter.test.ts` | |
| TC-FR-05-02 | `CLS` と `CLS2` が混ざらない | `drive-matcher.test.ts` + `customer-matcher.test.ts` | |
| TC-FR-05-03 | 0 件 → 見つからない旨を通知して終了 | `prepare-service.test.ts` | |
| TC-FR-05-04 | 月指定なし・当月 0 件・前月未送信あり → 前月依頼を案内し自動進行しない | `prepare-service.test.ts` | Firestore `file_states` 参照。`SEND_UNKNOWN` は未送信扱いせず別文言 |
| TC-FR-05-05 | 3 件中 2 件をファイル名指定 → 書かれた 2 件のみ | `drive-matcher.test.ts` | |
| TC-FR-05-06 | ファイル名間で取引先・月が異なる → 分けて依頼するよう聞き返す | `invoice-request.test.ts` + `drive-matcher.test.ts` | |
| TC-FR-05-07 | 指定ファイル名の一部が見つからない → 欠落名を通知し進めない | `drive-matcher.test.ts` + `prepare-service.test.ts` | |
| TC-FR-05-08 | 命名規則違反（`AB26-0731-01_CLS.pdf`・拡張子なし・`.pdf.exe`・`../`・ゼロ幅・不正日付等）→ 正しい形を示して聞き返す | `invoice-request.test.ts` | 当月等に読み替えない |
| TC-FR-05-09 | `VS,VG` 設定で両方存在 → 先頭によらず日付・採番昇順 | `drive-matcher.test.ts` | |
| TC-FR-05-10 | `VS` のみ設定 → `VG` 除外。空設定は起動失敗 | `drive-matcher.test.ts` | 空設定の起動失敗は Phase 2 `env.test.ts` で済み |
| TC-FR-05-11 | 同一 `(yy, mmdd, Number(seq), customerId.toLowerCase())` が複数存在（先頭違い・同名別 ID・大小・`01`/`1` 差）→ 重複として聞き返す | `drive-matcher.test.ts` | `by_month`・`explicit_files` 両方で無条件フェイルクローズ |
| TC-FR-06-01 | プレビュー時点で Drive 権限不変 | `drive.test.ts` + スライス 7 実機 | `drive.readonly` スコープのみ |
| TC-FR-06-02 | 送信済みファイル → 前回送信日時・共有状態をファイルごとに表示 | `preview-formatter.test.ts` + `prepare-service.test.ts` | `REVOKE_FAILED` と排他にせず併記 |
| TC-FR-06-03 | `SEND_UNKNOWN` → 送信済み可能性と「送信済み」確認の警告をファイルごとに表示 | `preview-formatter.test.ts` + `prepare-service.test.ts` | `REVOKE_FAILED` と排他にせず併記 |
| TC-FR-06-04 | 有効期限 → 本日承認時の目安と明記（承認時に再計算は Phase 5） | `preview-formatter.test.ts` | |
| TC-NFR-01-01 | Slack 署名・OIDC トークンの欠落/不正/SA 違い/aud 違い/期限切れ/パス変形 → 拒否 | `oidc-auth.test.ts` + `slack-events.test.ts` + `app.test.ts` + スライス 7 実機 | `/internal/*` は既定拒否 |
| TC-NFR-03-01 | Gemini 送信内容に依頼文と日時以外の顧客情報を含まない・`temperature`/`topP`/`topK` なし・メールマスク済み | `gemini.test.ts` + スライス 7 課金確認 | |
| TC-NFR-05-01 | 静的検査・型検査・テスト・行カバレッジ 80% 以上 | `pnpm check` + CI | |
| TC-NFR-06-01 | 成功時・外部 API エラー時のログに NFR-06 禁止値を含まない | `logger.test.ts` + 各 service/handler test + スライス 7 Cloud Logging | 送信・解除経路は Phase 5・6 で追加検証 |

## UX Design

### Before / After フロー

- **Before**: 事務担当者が Drive で PDF を探し、メールを手書きし、共有設定・解除を人手で管理する。
- **After（Phase 4 到達点）**:
  1. 許可チャンネルで `@viva-worker 10月の請求書をCLSに送ってください`（または `VS26-0731-01_CLS.pdf を送って`）とメンションする。
  2. 3 秒以内に Slack 側へ受理応答（ユーザーに見えない HTTP 200）。
  3. 非同期処理完了後、スレッドに次のいずれかを投稿する：
     - **プレビュー**: 顧客名（コード）・対象年月・To/CC（CC 空なら「なし」）・対象ファイル一覧（社内確認用 Drive リンク・ファイルごとの送信済み / `SEND_UNKNOWN` / 解除失敗警告）・メール件名（`dev` は `[DEV]` 接頭辞）と本文プレビュー（URL 欄は「承認・公開後に発行」）・共有解除予定日（**本日承認した場合の目安**）・「承認して送信」「拒否」ボタン（ボタン動作は Phase 5）。
     - **聞き返し / 案内 / 修正依頼**: 意図不明（使い方案内）、依頼文上限超過（1,000 字超）、取引先不明、顧客複数一致・重複 ID・非有効、メールアドレス不正、年のみ指定、命名規則違反（`{VS|VG}{YY}-{MMDD}-{採番}_{請求先コード}.pdf` の形を提示）、ファイル名と年/月/取引先の食い違い、ファイル名間の取引先/月不一致、重複ファイル衝突、一部ファイル欠落（欠落名を列挙）、0 件、前月未送信あり（前月依頼例を提示）、前月 `SEND_UNKNOWN` のみあり（「送信済み」確認を案内）。
     - **システムエラー通知**: 個人情報・エラー詳細・`reason` を含めない定型案内。

### 影響する状態・アクセシビリティ・安全配慮

- Slack `mrkdwn` に顧客名・担当者名・ファイル名・メール・`MAIL_SIGNATURE`・反射トークンを埋め込む際は `&` / `<` / `>` をエスケープし、反射トークンは表示文字数上限（例: 80 字・最大 10 件）で切る。
- `webViewLink` は `https://` かつ許可ホスト（`drive.google.com` / `docs.google.com`）、`|`・`<`・`>`・空白を含まないことを検証し、不正ならリンク化せずテキスト表示のみとする。
- Block Kit は 1 ブロック 3,000 文字上限・全体 50 ブロック上限を守って分割/要約し、通知用の `text` フォールバックは非 PII の定型文（例: `請求書送信の承認プレビューです`）にする。
- `users:read` スコープは追加しない（再インストール不要）。申請者は `<@userId>` で表示する。
- すべてのボタンに一意の `action_id`（`approve_invoice` / `reject_invoice`）・`value: requestId`・明確なラベル（`承認して送信` / `拒否`）を設定する。

## Mandatory Reading

| パス | 行範囲 | 読んだ内容・利用箇所 |
|---|---|---|
| `docs/PRPs/prds/vivastack-invoice.prd.md` | L125-215, L245-366, L385-445 | メール文面、FR-01〜FR-13、NFR-01〜06、TC、Technical Approach、Phase 4 スコープ、元の文書からの変更、Decisions Log |
| `.claude/docs/invoice-agent_prd.md` | L28-90 | 元の利用フロー・自然言語解釈・Drive 検索・二重送信防止（PRD 優先で読み替え） |
| `.claude/docs/invoice-agent_design_doc.md` | L27-164, L210-248 | Tech Stack、エンドポイント、顧客/ログ列定義、Firestore 設計、プロンプト/Zod/promptfoo、リポジトリ構成（PRD 優先で読み替え） |
| `app/package.json` | L1-33 | Node 26・pnpm 12.30.1・Express 5.3.0・Zod 4.6.7・Biome 2.6.11・Vitest 5.1.2 |
| `app/tsconfig.json` | L1-20 | `erasableSyntaxOnly`・`verbatimModuleSyntax`・`allowImportingTsExtensions`・`exactOptionalPropertyTypes`・`noUncheckedIndexedAccess` |
| `app/biome.json` | L1-13 | `includes: ["**", "!coverage"]`（`.mjs` も対象）・`noConsole: error`・`noExplicitAny: error` |
| `app/vitest.config.ts` | L1-12 | `tests/**/*.test.ts`・行カバレッジ 80% 閾値 |
| `app/Dockerfile` | L1-15 | `COPY src ./src` のみ（`prompts/` 追加要） |
| `app/.env.example` | L1-12 | 既存環境変数コメント形式 |
| `app/src/index.ts` | L1-42 | 起動・`ConfigError` 終了・`SIGTERM`・ログ |
| `app/src/app.ts` | L1-46 | `createApp(logger, version, addRoutes)`・`/health`・固定 JSON 404・`handleError` |
| `app/src/config/env.ts` | L1-105 | Zod v4 検証・`ConfigError.problems` 値非露出パターン |
| `app/src/utils/logger.ts` | L1-81 | 許可リスト `LogFields`・`EventName`・`pino` 構造化ログ |
| `app/src/utils/sanitize.ts` | L1-91 | `maskText`・`IDENTIFIERS`・`toSafeError` |
| `app/src/utils/jst-date.ts` | L1-21 | `Temporal` による `jstDate`・`jstYearMonth`・`addDays` |
| `app/tests/helpers.ts` | L1-19 | `createCapturingLogger`・`validEnv` |
| `app/tests/app.test.ts` | L1-226 | `serve` パターン・404/500/400/413・stderr 検査 |
| `infra/modules/gcp-app/main.tf` | L1-89 | API 8 件・Secret 6 件・Firestore 名前付き DB・Cloud Tasks キュー |
| `infra/modules/gcp-app/identities.tf` | L1-38 | `app` SA・`tasks` SA・IAM 最小権限（現在は `allowed-recipient-emails` のみ） |
| `infra/modules/gcp-app/variables.tf` | L1-70 | `project_id` 検証・`approver_user_ids`・`allowed_recipients_version` |
| `infra/modules/gcp-app/service.tf` | L1-91 | Cloud Run v2・`invoker_iam_disabled = true`・`cpu_idle = true`・`timeout = 300s`・`ignore_changes` |
| `infra/modules/gcp-app/outputs.tf` | L1-4 | `app_service_account_email` |
| `infra/modules/gcp-app/plan-access.tf` | L1-83 | `plan` アカウントの読み取り範囲（state に秘密/個人情報/ファイル ID を置かない制約） |
| `infra/modules/gcp-app/tests/module.tftest.hcl` | `run` 一覧 | モジュールテスト構成 |
| `infra/envs/dev/main.tf` | L1-45 | `dev` 呼び出し |
| `infra/envs/prod/main.tf` | L1-61 | `prod` 呼び出し（必須変数の整合維持） |
| `infra/README.md` | L1-618 | §2（ID/アドレスを git に書かない）・§7（Slack アプリ）・§8（適用手順）・§9（Secret 投入）・§10（デプロイ順序） |
| `slack/manifest.dev.yaml` | L1-16 | `app_mentions:read`・`chat:write`・`event_subscriptions` 未追加 |
| `.github/workflows/ci.yml` | L1-136 | `Answer the health check` の起動 env・Secret 値検査 |
| `.github/workflows/deploy-dev.yml` | L1-34 | `app/**` の `main` push で自動デプロイ |
| `docs/PRPs/reports/phase-1-prerequisites-report.md` | L318-342 | Phase 4 引き継ぎ（`temperature` 不送信、有料枠確認） |
| `docs/PRPs/reports/phase-3-infra-deploy-report.md` | L278-308 | Phase 4 引き継ぎ（適用順・DB/キュー名・URL 組立・`/internal/*` 受入条件・metadata 照合・Drive/Sheets トークン確認・コールドスタート・300s/再試行設計） |
| `docs/PRPs/plans/completed/phase-1-prerequisites.plan.md` | L106, L701-710 | `gemini-3.5-flash-lite` 選定根拠・`temperature` 廃止予定 |

## External Documentation

- `@slack/bolt`（`App` + `ExpressReceiver` + Express 5 + `processBeforeResponse` + custom `logger`）: <https://slack.dev/bolt-js/concepts/receiver> / <https://slack.dev/bolt-js/deployments/aws-lambda>
- `@slack/web-api`（`WebClient` `retryConfig: { retries: 0 }`, `rejectRateLimitedCalls: true`, custom `logger`）: <https://tools.slack.dev/node-slack-sdk/web-api/>
- `@google/genai`（`responseMimeType: 'application/json'`, `responseJsonSchema`, `z.toJSONSchema()`）: <https://ai.google.dev/gemini-api/docs/structured-output>
- `google-auth-library`（`OAuth2Client.verifyIdToken`）: <https://cloud.google.com/tasks/docs/creating-http-target-tasks>
- `@google-cloud/firestore`（Named database）: `new Firestore({ projectId, databaseId })`
- `promptfoo`（Google AI Studio provider `google:gemini-3.5-flash-lite`）: <https://www.promptfoo.dev/docs/providers/google/>

※実装時に各パッケージのインストール済み `.d.ts` で正確なシグネチャ・`ExpressReceiver` のエラーハンドラ応答コード・`@google/genai` の `systemInstruction` / `abortSignal` / 廃止プロパティ（`topP` / `topK` 等）を確認すること。

## 既存のものと、引き継ぎの扱い

| 引き継ぎ元 | 項目 | Phase 4 での扱い |
|---|---|---|
| Phase 1 | `temperature` 等を送らない。有料枠で動くことを確かめる | `gemini.ts`・プロンプト・`evals` で `temperature`/`topP`/`top_p`/`topK`/`top_k` を送らない。スライス 1 の `infra/README.md` とスライス 7 で課金確認 |
| Phase 2 | `createApp`・`loadConfig`・`logger`・`jst-date`・`erasableSyntaxOnly`・`noConsole` | すべて再利用・拡張 |
| Phase 3 | 値の投入 → `infra` の小さい PR → `main` から適用 → コード PR の順 | スライス 1（`infra/` PR）を先にマージ・適用し、その後スライス 2〜6 を進める |
| Phase 3 | Firestore は `vivastack-invoice-dev-db`、キューは `vivastack-invoice-dev-app`、URL はプロジェクト番号から組立 | `service.tf` で `https://${local.name_prefix}-app-${var.project_number}.${var.region}.run.app` を生成 |
| Phase 3 | `/internal/*` は既定拒否、`aud`/SA 未設定で起動失敗、拒否テスト＋実機確認 | スライス 2 で `app.use('/internal', requireOidcAuth(...))`・パス変形耐性・必須設定検証・テスト、スライス 7 で実機確認 |
| Phase 3 | 起動時に実行中 GCP プロジェクト ID と `APP_ENV` の一致確認 | `env.ts` 照合＋`index.ts` で `K_SERVICE` 設定時にメタデータサーバー `project-id` と一致確認（`redirect: 'error'`・`.trim()`） |
| Phase 3 | `dev` の Drive フォルダにはテスト用ファイルのみを置く | スライス 1 適用時・スライス 7 受入時のチェック項目に明記 |
| Phase 3 | Cloud Run 実行 SA で Drive・Sheets トークン取得を確認 | スライス 7 の実機受入で初回リクエストログ・API 成功を確認 |
| Phase 3 | `min_instance_count = 0` で 3 秒応答に間に合うか確認 | スライス 7 でコールドスタート時の Slack 再送有無を確認 |
| Phase 3 | 外部 API タイムアウト < 300s、非リトライ失敗は 2xx 終了、Firestore 排他 | タイムアウト 2s〜40s、業務/設定エラーは 200 終了、一時エラーのみ 503、全遷移でリーストークン検証トランザクション |
| Phase 7（メモ） | `prod` 予定 ID `vivastack-invoice-prod`（末尾 `-<数字>` なし） | Phase 4 は `variables.tf` と揃え `vivastack-invoice-${appEnv}-` 前方一致とし、Phase 7 で `env.ts`・`variables.tf`・`deploy.yml` を同時更新 |

## 設計の決定

| ID | 決定 | 理由 |
|---|---|---|
| D1 | Slack 入口に `@slack/bolt`（`new App(...)` + `ExpressReceiver`, `processBeforeResponse: true`, `endpoints: '/slack/events'`）を採用し、`app.use(receiver.router)` を `/internal` より前かつグローバル body-parser なしでマウントする | PRD 変更 #25 に準拠。`cpu_idle = true` 環境での CPU 制限回避と失敗時 HTTP 500 返却を両立（TC-FR-01-03）。`express.json({ limit: '64kb' })` は `/internal` 配下のみに適用 |
| D2 | `ExpressReceiver`・`App`・`slack-poster.ts` の `WebClient` すべてに安全ロガー（生引数破棄・固定イベント名のみ）を渡し、`WebClient` は `retryConfig: { retries: 0 }`・`rejectRateLimitedCalls: true` とする | NFR-06 違反（`console`・本文/ヘッダー漏洩）と自動再送による二重投稿を防止（P-2） |
| D3 | `drive-invoice-folder-id` と `spreadsheet-id` は Secret Manager の入れ物として Terraform に追加し、値は人が入れる。`allowed_channel_id` は Terraform 変数とする | `infra/README.md` §2（ID を git に書かない）と `plan-access.tf` の制約を守るため |
| D4 | `MAIL_SIGNATURE` は Phase 4 では任意設定（未設定時は「送信時に環境設定から挿入」表示、設定時は `escapeMrkdwn` 適用）とする | 送信元アドレス・電話番号等の個人情報を `app/` state に置かないため（Phase 5 で Secret 結線） |
| D5 | OIDC 検証の期待 `audience` は `SERVICE_URL` 固定とし、Cloud Tasks の `oidcToken.audience` と一致させる。`TASKS_INVOKER_SA_EMAIL` は環境とプロジェクトに限定検証する | `/internal/*` 全ルートで同一検証ミドルウェアを共有し、誤設定・他 SA 混入を防止 |
| D6 | Firestore に 3 コレクションを定義する（詳細契約は Task 11）：`slack_events/{eventId}`（受付・実行それぞれのリーストークン、`text` 非保存、`postAttempted`）、`approval_requests/{requestId}`（投稿前は `POSTING`、確定後に `PENDING`）、`file_states/{driveFileId}`（Zod 検証、Phase 5/6 が更新） | 競合・状態巻き戻り・二重投稿・再送失敗時の上書きを防ぎ、Phase 5/6 との契約を一意にする（P-1, P-3, P-4, P-7） |
| D7 | `promptfoo` 評価は GitHub Secrets を使わず手元で `GEMINI_API_KEY` を渡して実行し、`PROMPTFOO_DISABLE_TELEMETRY=1`・ダミー顧客名限定とする | PRD 変更 #28（秘密は Secret Manager のみ）に準拠し、テレメトリ・実顧客情報の外部流出を防ぐ |
| D8 | `GEMINI_MODEL`（既定 `gemini-3.5-flash-lite`）と `SHARE_TTL_DAYS`（既定 `30`）は環境変数で変更可（空文字は起動失敗） | 評価不合格時の `gemini-3.8-flash` 切替と共有期間変更をコード変更なしで可能にする |
| D9 | Drive / Sheets クライアントは `drive.readonly`・`spreadsheets.readonly` スコープのみ要求する | TC-FR-06-01（プレビュー時点で権限不変）を OAuth スコープでも保証（Phase 5 で拡張） |
| D10 | `POST_UNKNOWN`・`preview_unsaved` は自動再投稿せず `ERROR` ログと HTTP 200 で停止する | 二重投稿より停止して人が Slack スレッドを確認する方が安全（復旧手順は Task 10 に明記） |

## Patterns to Mirror

### NAMING_CONVENTION

- ファイル名: kebab-case。相対 import に `.ts` 拡張子必須（`allowImportingTsExtensions`）、型のみは `import type`（`verbatimModuleSyntax`）
- `enum` 不使用（`erasableSyntaxOnly`）。string literal union + `as const` / discriminated union を使用
- 定数 `UPPER_SNAKE_CASE`、関数・変数 `camelCase`、型・インターフェース `PascalCase`
- ログイベント名: `^[a-z0-9_]+(?:\.[a-z0-9_]+)+$`

### ERROR_HANDLING・LOGGING_PATTERN

- `app/src/utils/logger.ts` のみ使用、`console.*` 禁止（Biome `noConsole: error`）
- `LogFields` に追加するのは非 PII・検証済みの値のみ（`eventId`, `targetMonth` [`^\d{4}-\d{2}$`], `outcome` [許可 enum], `fileCount`, `durationMs`, `retryCount`, `component` [許可 enum]）。`text`/`email`/`contactName`/`companyName`/`reason`/`body`/`webViewLink`/`driveFileId`/トークン/署名/自由記述エラー文は絶対に入れない
- `ConfigError.problems` は変数名と固定文のみ（値非露出）
- `slack.enqueue_failed`・`prepare.invalid_payload`・`prepare.post_ambiguous`・`prepare.preview_unsaved`・`prepare.error_notice_failed` はすべて `ERROR` レベルで記録する

### SERVICE_PATTERN

- 外部 I/O（Firestore・Cloud Tasks・Gemini・Sheets・Drive・Slack）は DI 可能な `create*({ ... })` で実装し、単体テストではモック/スタブを注入
- 明示的タイムアウト（いずれも 300s 未満）: Tasks 2s、Metadata 3s、Slack 10s、Sheets 15s、Drive 15s/page・全体締切 40s、Gemini 25s
- 純粋ドメイン関数は副作用ゼロ・`Date` / `env` を引数受け取り

### TEST_STRUCTURE

- `app/tests/` 以下に `app/src/` と同構成で `*.test.ts` を配置
- `createCapturingLogger()` と `validEnv`（`app/tests/helpers.ts`）を再利用
- テスト・`.env.example`・`ci.yml` のダミートークンは `gitleaks` に引っかからない短い文字列（`xoxb-dummy` 等）にする
- Arrange-Act-Assert 構造、`afterEach` で `vi.restoreAllMocks()` / サーバー close

## Files to Change

| ファイル | 操作 | スライス | 役割 | 本番コード見込み |
|---|---|---|---|---|
| `infra/modules/gcp-app/main.tf` | UPDATE | 1 | `local.secrets` に `drive-invoice-folder-id`・`spreadsheet-id` 追加 | +3 行 |
| `infra/modules/gcp-app/identities.tf` | UPDATE | 1 | `app` SA の `secretAccessor` に Phase 4 の 5 secret 追加（Gmail 2 件除く） | +6 行 |
| `infra/modules/gcp-app/variables.tf` | UPDATE | 1 | 新規変数・validation（`share_ttl_days` は整数制約 `floor(x) == x` 含む） | +75 行 |
| `infra/modules/gcp-app/service.tf` | UPDATE | 1 | `service_url` 組立、非秘密 env 9 件・secret env 5 件追加 | +75 行 |
| `infra/envs/dev/main.tf` | UPDATE | 1 | 新規変数の受け渡し | +14 行 |
| `infra/envs/prod/main.tf` | UPDATE | 1 | 新規必須変数の宣言・受け渡し | +42 行 |
| `infra/modules/gcp-app/tests/module.tftest.hcl` | UPDATE（テスト） | 1 | 既存更新＋env/IAM/validation（小数 `share_ttl_days` 含む）検証 | 除外 |
| `infra/README.md` | UPDATE（文書） | 1 | §9 5 secret 投入・`GEMINI_API_KEY` 課金有効確認・Drive/Sheets 共有・2 段階適用 | 除外 |
| `app/package.json` | UPDATE | 2, 3, 5 | S2: `google-auth-library` / S3: `@slack/bolt`, `@google-cloud/firestore`, `@google-cloud/tasks` / S5: `@google/genai`, `googleapis`, `yaml`, `@slack/web-api` | +12 行（各 +4 行） |
| `app/pnpm-lock.yaml` | UPDATE（生成物） | 2, 3, 5 | `pnpm install` によるロック更新 | 除外（生成物） |
| `app/src/config/env.ts` | UPDATE | 2 | 新規 15 環境変数検証（SA 限定・URL 厳密検証・空文字/空白拒否） | +90 行 |
| `app/src/utils/logger.ts` | UPDATE | 2 | 非 PII `LogFields` 7 項目追加（enum/形式の実行時検証付き） | +22 行 |
| `app/src/utils/oidc-auth.ts` | CREATE | 2 | `/internal/*` OIDC 既定拒否（JWT 形式/長さ・`getPayload()`・`email_verified`）＋メタデータ照合（`redirect: 'error'`・`.trim()`） | +90 行 |
| `app/src/handlers/internal-prepare.ts` | CREATE/UPDATE | 2, 5 | S2: 厳密 payload 検証＋暫定 200 / S5: `prepareService` 結線 | +40 / +25 行 |
| `app/src/app.ts` | UPDATE | 2, 3 | S2: `/internal` OIDC＋64kb JSON / S3: `receiver.router` マウント | +12 / +6 行 |
| `app/src/index.ts` | UPDATE | 2, 3, 5, 6 | S2: `async start()`＋`verifyRuntimeProjectId` / S3: Firestore・Tasks・Bolt＋`SIGTERM` close / S5-S6: 依存結線 | +35 / +15 / +20 / +10 行 |
| `app/.env.example` | UPDATE | 2 | Phase 4 env 例（`gitleaks` 安全ダミー値） | +18 行 |
| `.github/workflows/ci.yml` | UPDATE | 2 | `Answer the health check` にダミー Phase 4 env | +14 行 |
| `app/src/services/firestore.ts` | CREATE/UPDATE | 3, 5, 6 | S3: `slack_events` 受付リース / S5: `prepare` リーストークン・`POST_UNKNOWN` / S6: `FileState` Zod・`ApprovalRequest` `POSTING`・`getFileStates`・`saveApprovalPreview` | +85 / +85 / +80 行 |
| `app/src/services/tasks.ts` | CREATE | 3 | Cloud Tasks 登録（決定的 ID・`ALREADY_EXISTS`・OIDC・2s timeout・`close()`） | +55 行 |
| `app/src/handlers/slack-events.ts` | CREATE | 3 | Bolt `App` + `ExpressReceiver` 安全ロガー・`app_mention` 検証・503/500/401/200 制御 | +125 行 |
| `app/prompts/extract-invoice-request.yaml` | CREATE | 4 | Gemini 抽出プロンプト（`temperature`/`topP`/`topK` なし・区切りタグ分離・Few-shot） | +70 行 |
| `app/Dockerfile` | UPDATE | 4 | `COPY prompts ./prompts` 追加 | +2 行 |
| `app/src/domain/invoice-request.ts` | CREATE | 4 | NFKC/ゼロ幅検査・候補境界・暦日検証・年/月食い違い・年のみ拒否・上限長 | +125 行 |
| `app/src/domain/customer-matcher.ts` | CREATE | 4 | フィルタ前曖昧/重複 ID 検査・確定後メール厳密検証・空要素拒否分割 | +95 行 |
| `app/src/domain/drive-matcher.ts` | CREATE | 4 | 厳密 PDF フィルタ・日付/採番昇順・無条件重複フェイルクローズ・欠落判定 | +95 行 |
| `app/src/domain/preview-formatter.ts` | CREATE | 4 | `webViewLink` 検証・`escapeMrkdwn`・50 ブロック上限・非 PII fallback・併用警告・メール文面 | +160 行 |
| `app/src/services/gemini.ts` | CREATE | 5 | `import.meta.url` 基準 YAML 読込・メールマスク・構造化出力・25s timeout | +105 行 |
| `app/src/services/sheets.ts` | CREATE | 5 | `spreadsheets.readonly`・重複ヘッダー/不完全行拒否・生文字列保持・15s timeout | +85 行 |
| `app/src/services/slack-poster.ts` | CREATE | 5 | `WebClient` 安全ロガー・`retries: 0`・`rejectRateLimitedCalls: true`・10s timeout | +50 行 |
| `app/src/services/prepare-service.ts` | CREATE/UPDATE | 5, 6 | S5: 統一エラー分類＋聞き返し経路 / S6: Drive・`file_states`・前月未送信/不明案内・プレビュー投稿完成 | +105 / +85 行 |
| `app/src/services/drive.ts` | CREATE | 6 | `drive.readonly`・ページング全体締切 40s・上限/締切残トークン時フェイルクローズ | +75 行 |
| `app/evals/extractor-provider.ts` | CREATE | 7 | 本番の `createGeminiExtractor` を呼ぶ promptfoo のカスタムプロバイダー（Biome 対象） | +50 行 |
| `app/evals/extract-invoice-request.yaml` | CREATE | 7 | `promptfoo` 評価ケース 30 件（ダミー顧客名・`temperature` なし） | +165 行 |
| `slack/manifest.dev.yaml` | UPDATE | 7 | `event_subscriptions`（`request_url`, `bot_events: [app_mention]`）追加 | +10 行 |
| `.gitignore` | UPDATE | 7 | `.promptfoo/`・`*.sqlite` 追加 | +3 行 |
| `app/tests/**/*.test.ts` | CREATE/UPDATE（テスト） | 2〜6 | 各モジュールの単体・結合テスト | 除外 |
| `docs/PRPs/reports/phase-4-request-preview-report.md` | CREATE（文書） | 2〜7 | スライスごとの実装・評価・受入記録 | 除外 |
| `docs/PRPs/prds/vivastack-invoice.prd.md` | UPDATE（文書） | 7 | 受入完了時に Status `complete`・完了日・PR 更新 | 除外 |

※ユニーク本番ファイル **33 件**、延べ変更 **43 件**、合計見込み **約 2,319 行**（`pnpm-lock.yaml`・テスト・文書を除く）。

## NOT Building

- `/slack/interactions`（承認・拒否ボタンの処理）と `/internal/tasks/send`（Phase 5）
- Drive への書き込み権限（`anyone` 付与・削除）と `drive` 書き込みスコープ（Phase 5）
- Gmail の下書き作成・送信、`gmail-oauth-client`・`gmail-refresh-token` の IAM/env 結線（Phase 5）
- `send_logs` タブへの記録（Phase 5・6）
- `MAIL_SIGNATURE` の Secret Manager 入れ物追加・実署名注入（Phase 5）
- `/internal/cron/revoke` と Cloud Scheduler、72 時間放置失効バッチ（Phase 6）
- `prod` 環境構築、`vivastack-invoice-prod` の `variables.tf` / `env.ts` / `deploy.yml` 制約変更（Phase 7）
- `users:read` スコープ追加・表示名取得（不要・再インストール回避）
- `promptfoo` の GitHub Actions ワークフロー（PRD 変更 #28 に従い GitHub Secrets を置かないため手元実行）
- `severity>=ERROR` ログアラート（Phase 5 最初で実施 — Phase 3 引き継ぎ）

## スライス

上限: 本番コード 600 行・15 ファイル（1 スライスあたり）

| # | タスク | 内容 | 見込み（本番コード） | ブランチ | Status | PR |
|---|---|---|---|---|---|---|
| 1 | 1, 2 | インフラ結線（Secret コンテナ 2 件追加・最小権限 IAM・Cloud Run 環境変数・`infra/README.md`） | 215 行・6 ファイル | `feat/phase-4` | complete | #15 |
| 2 | 3, 4 | 起動設定検証（15 項目）・プロジェクト ID 照合・`/internal/*` OIDC ガード・暫定 `/internal/tasks/prepare`・`ci.yml` | 325 行・9 ファイル（lockfile 除く） | `feat/phase-4-s2` | complete | #16 |
| 3 | 5, 6 | `/slack/events`（Bolt 安全ロガー・署名・チャンネル制限）・`slack_events` 排他リース・Cloud Tasks 登録・`SIGTERM` close | 290 行・6 ファイル（lockfile 除く） | `feat/phase-4-s3` | complete | #17 |
| 4 | 7, 8 | 抽出プロンプト YAML・`Dockerfile` 同梱・純粋ドメイン 4 モジュール（ファイル名/年月・顧客照合・PDF マッチング・プレビュー/案内文） | 547 行・6 ファイル | `feat/phase-4-s4` | complete | #19 |
| 5 | 9, 10 | Gemini・Sheets・Slack 投稿・`prepare` リーストークン/`POST_UNKNOWN`・エラー分類・聞き返し経路の本配線 | 479 行・8 ファイル（lockfile 除く） | `feat/phase-4-s5` | complete | #20 |
| 6 | 11, 12 | Drive PDF 検索・`file_states` Zod/履歴警告・前月未送信/不明案内・`approval_requests`（`POSTING`→`PENDING`）・プレビュー投稿完成 | 250 行・4 ファイル | `feat/phase-4-s6` | complete | #21 |
| 7 | 13, 14 | `promptfoo` 評価（30 件）・`.gitignore`・`slack/manifest.dev.yaml`・`dev` 実機受入と記録（受入スライス） | 213 行・4 ファイル | `feat/phase-4-s7` | complete | #25 |

### 順番と依存の注意

- **スライス 1 はコード変更と分け、マージ後に `main` から `dev` へ適用してからスライス 2 を始める。**（`AGENTS.md`・`infra/README.md` §8・§10）
- スライス 1 の着手・適用前にユーザーから得る入力: `dev` の許可チャンネル ID（`allowed_channel_id`、`C...` または `G...`）。また適用途中で人が Secret Manager に 5 件の値を入れ、`GEMINI_API_KEY` が課金有効プロジェクトのものか確認し、Drive の `dev` テストフォルダ（テスト用 PDF のみ）とスプレッドシート（`customers`・`send_logs` タブ）を `app` SA に共有する。
- スライス 4 は純粋モジュール＋プロンプト YAML＋`Dockerfile` のみ（`slices.md` の例外に合致）。
- スライス 5 マージ時点では Drive 検索前のプレビュー未接続のため、Drive 検索が必要な正常依頼には暫定的に処理未完了案内を返す（`slack/manifest.dev.yaml` はスライス 7 まで未反映のため実トラフィックなし）。スライス 6 で全フローが完成する。

## Step-by-Step Tasks

### スライス 1（インフラ結線・手順書）

#### Task 1: Terraform モジュールの更新とテスト

- **ACTION**: UPDATE `infra/modules/gcp-app/main.tf`, `identities.tf`, `variables.tf`, `service.tf`, `tests/module.tftest.hcl`
- **DETAILS**:
  - `main.tf`: `local.secrets` に `"drive-invoice-folder-id"`・`"spreadsheet-id"` を追加（計 8 件）。
  - `identities.tf`: `google_secret_manager_secret_iam_member.app` の `for_each` に Phase 4 の 5 secret を追加。`gmail-oauth-client`・`gmail-refresh-token` は含めない（Phase 5）。
  - `variables.tf`: 次を追加（すべて validation 付き、`latest` 拒否）:
    - `project_number`（`/^[0-9]+$/`）
    - `allowed_channel_id`（`/^[CG][A-Z0-9]+$/`）
    - `gemini_model`（default `"gemini-3.5-flash-lite"`, `/^[a-z0-9][a-z0-9.-]*$/`）
    - `share_ttl_days`（number, default `30`, `var.share_ttl_days >= 1 && var.share_ttl_days <= 365 && floor(var.share_ttl_days) == var.share_ttl_days`）
    - 5 つの `*_version` 変数（`/^[1-9][0-9]*$/`）
  - `service.tf`: `locals` で `service_url = "https://${local.name_prefix}-app-${var.project_number}.${var.region}.run.app"` を組立。非秘密 env 9 件（`GCP_PROJECT_ID`, `GCP_REGION`, `FIRESTORE_DATABASE_ID`, `CLOUD_TASKS_QUEUE`, `TASKS_INVOKER_SA_EMAIL`, `SERVICE_URL`, `ALLOWED_CHANNEL_ID`, `GEMINI_MODEL`, `SHARE_TTL_DAYS`）と Secret 参照 5 件（`GEMINI_API_KEY`, `SLACK_BOT_TOKEN`, `SLACK_SIGNING_SECRET`, `DRIVE_INVOICE_FOLDER_ID`, `SPREADSHEET_ID`）を追加。
  - `tests/module.tftest.hcl`: 既存 `run` ブロック更新＋新規テストで (a) env と `service_url`、(b) `secretAccessor` が 6 件のみで `gmail-*` なし、(c) `latest`・不正チャンネル ID・不正 `project_number`・`share_ttl_days = 0` および小数 `30.5` の拒否を検証。
- **CAVEAT**: Secret 値を Terraform に書かない。`ignore_changes` と `deletion_protection = true` を維持。
- **VALIDATE**: `terraform fmt -check -recursive infra && terraform -chdir=infra/modules/gcp-app validate && terraform -chdir=infra/modules/gcp-app test`

#### Task 2: `dev` / `prod` 呼び出しと `infra/README.md` の更新

- **ACTION**: UPDATE `infra/envs/dev/main.tf`, `infra/envs/prod/main.tf`, `infra/README.md`
- **DETAILS**:
  - `infra/envs/dev/main.tf`: `project_number = "1089256227774"`, `allowed_channel_id = "<ユーザー確認値>"`, 5 つの `*_version = "1"` を渡す。
  - `infra/envs/prod/main.tf`: 同じ必須変数を default なしで宣言し `module "app"` に渡す。
  - `infra/README.md` §9: 5 secret の入力コマンド（値非表示・版 1 確認のみ）、`GEMINI_API_KEY` が課金有効プロジェクトで発行されていることの確認手順（NFR-03）、`dev` テスト用 Drive フォルダ（テスト用 PDF のみ）とスプレッドシート（`customers`・`send_logs` タブヘッダー）の共有手順、`main` マージ後の 2 段階適用手順（`-target='module.app.google_secret_manager_secret.this'` → 値投入 → §8-(c) 通常適用）を追記。
- **CAVEAT**: Drive フォルダ ID・スプレッドシート ID・API キー・Slack トークン・メールアドレスを文書・`.tf` に書かない。
- **VALIDATE**: `terraform -chdir=infra/envs/dev init -backend=false -input=false -lockfile=readonly && terraform -chdir=infra/envs/dev validate && terraform -chdir=infra/envs/prod init -backend=false -input=false -lockfile=readonly && terraform -chdir=infra/envs/prod validate`

---

### スライス 2（起動設定検証・OIDC ガード・暫定 `/internal/tasks/prepare`）

#### Task 3: 環境変数検証・安全ログ項目・OIDC 検証・メタデータ照合

- **ACTION**: UPDATE `app/package.json`（`google-auth-library` 追加）, `app/src/config/env.ts`, `app/src/utils/logger.ts`, `app/.env.example`, `.github/workflows/ci.yml`; CREATE `app/src/utils/oidc-auth.ts`
- **DETAILS**:
  - `env.ts`: 新規 15 件を検証（`ConfigError.problems` は値非露出の固定文のみ）:
    - 必須 12 件:
      - `GCP_PROJECT_ID`（`projectId.startsWith(\`vivastack-invoice-${appEnv}-\`)`）
      - `GCP_REGION`（`/^[a-z0-9-]+$/`）
      - `FIRESTORE_DATABASE_ID`（`/^[a-z0-9()-]+$/`）
      - `CLOUD_TASKS_QUEUE`（`/^[A-Za-z0-9-]+$/`）
      - `TASKS_INVOKER_SA_EMAIL`（`z.email().toLowerCase()` かつ `vivastack-invoice-${appEnv}-tasks@${projectId}.iam.gserviceaccount.com` 一致を `superRefine` で検証）
      - `SERVICE_URL`（生文字列末尾 `/` なし、`new URL()` で `protocol === 'https:'`、`pathname === '/'`、`search === ''`、`hash === ''`、`username === ''`、`password === ''` を検証）
      - `ALLOWED_CHANNEL_ID`（`/^[CG][A-Z0-9]+$/`）
      - `SLACK_BOT_TOKEN`（`/^xoxb-[A-Za-z0-9-]+$/`）
      - `SLACK_SIGNING_SECRET`（`trim()` 後も空白を含まず最小 16 字以上）
      - `GEMINI_API_KEY`（`trim()` 後も空白を含まず最小 16 字以上）
      - `DRIVE_INVOICE_FOLDER_ID`（`/^[A-Za-z0-9_-]+$/`）
      - `SPREADSHEET_ID`（`/^[A-Za-z0-9_-]+$/`）
    - 既定値付き 2 件（空文字・空白のみはエラーとして拒否、`blankToUndefined` を適用しない）:
      - `GEMINI_MODEL`（`undefined` 時のみ default `'gemini-3.5-flash-lite'`、`/^[a-z0-9][a-z0-9.-]*$/`）
      - `SHARE_TTL_DAYS`（`undefined` 時のみ default `30`、`/^[1-9][0-9]*$/` を数値変換し 1..365 整数）
    - 任意 1 件:
      - `MAIL_SIGNATURE`（未設定または空白のみは `undefined`）
  - `logger.ts`: `LogFields` に `eventId`, `targetMonth`（`/^\d{4}-\d{2}$/` 検証）, `outcome`（許可 enum のみ。外れは `INVALID`）, `fileCount`, `durationMs`, `retryCount`, `component`（`'slack' | 'gemini' | 'sheets' | 'drive' | 'firestore' | 'tasks' | 'oidc' | 'prepare'`）を追加。
  - `oidc-auth.ts`:
    - `createOidcAuthMiddleware`: `Authorization: Bearer <token>` 抽出 → 欠落/非 Bearer/長さ上限（4096 字）超過/JWT 3 セグメント形式（`^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$`）不一致は 401 → `verifyIdToken({ idToken, audience })` 失敗時は 401 → `ticket.getPayload()` 未定義時は 401 → `payload.email_verified !== true || payload.email?.toLowerCase() !== allowedServiceAccount.toLowerCase()` は 403 → ログは `oidc.rejected`（`status`, `component: 'oidc'`）のみ。
    - `verifyRuntimeProjectId(expectedProjectId, env, fetchImpl)`: `env.K_SERVICE` がある場合のみ `http://metadata.google.internal/computeMetadata/v1/project/project-id`（`Metadata-Flavor: Google`, `redirect: 'error'`, 3s timeout）を取得し、`.trim()` 後に `expectedProjectId` と不一致または取得失敗で例外を投げる。
  - `.env.example` と `ci.yml` のダミー値は `gitleaks` に引っかからない短い文字列（`xoxb-dummy`, `dummy-signing-secret-01`, `dummy-gemini-key-0001` 等）を使う。
- **VALIDATE**: `cd app && pnpm audit --audit-level=high && pnpm check`

#### Task 4: 暫定 `/internal/tasks/prepare`・`app.ts` 既定拒否・`index.ts` `async start()`

- **ACTION**: CREATE `app/src/handlers/internal-prepare.ts`; UPDATE `app/src/app.ts`, `app/src/index.ts`; テスト `tests/handlers/internal-prepare.test.ts`, `tests/app.test.ts`, `tests/startup.test.ts`
- **DETAILS**:
  - `internal-prepare.ts`: `createPrepareTaskPayloadSchema(allowedChannelId)` で厳密検証:
    - `eventId`: `/^[A-Za-z0-9_-]{1,128}$/` かつ Firestore 予約 ID（`/^__.*__$/`）を拒否
    - `channelId`: `z.literal(allowedChannelId)`
    - `threadTs`, `messageTs`: `/^\d+\.\d+$/`
    - `requestedBy`: `/^[UW][A-Z0-9]+$/`
    - `text`: `z.string().min(1).max(4000)`
    - 不正 payload は `logger.error('prepare.invalid_payload', { component: 'prepare' })` を記録し HTTP `200` 固定 JSON で終了（無限再試行防止）。正当なら `prepare.received`（`requestId: eventId`, `outcome: 'stub'`）を記録して HTTP `200`。
  - `app.ts`: `addRoutes` で Slack ルート用スロット（S3 で注入）→ `app.use('/internal', oidcMiddleware)` → `app.use('/internal', express.json({ limit: '64kb' }))` → `app.post('/internal/tasks/prepare', ...)` の順で配線。パス変形（`/%69nternal/tasks/prepare`, `/INTERNAL/tasks/prepare`, `//internal/tasks/prepare`）で迂回されないこと（401 または 404 の固定 JSON）を `app.test.ts` で検証。
  - `index.ts`: `async function start()` に変更し、`loadConfig`（`ConfigError` は `config.invalid`＋`exitCode = 1`）と `await verifyRuntimeProjectId(...)` の両方を `start().catch(...)` で安全に捕捉（`ConfigError` の場合は `config.invalid`、それ以外は `exitOnCrash`）。
- **VALIDATE**: `cd app && pnpm check`

---

### スライス 3（`/slack/events`・`slack_events` 排他リース・Cloud Tasks 登録）

#### Task 5: Firestore `slack_events` 排他リースと Cloud Tasks 登録

- **ACTION**: UPDATE `app/package.json`（`@slack/bolt`, `@google-cloud/firestore`, `@google-cloud/tasks` 追加）; CREATE `app/src/services/firestore.ts`, `app/src/services/tasks.ts`; テスト `tests/services/firestore.test.ts`, `tests/services/tasks.test.ts`
- **DETAILS**:
  - `firestore.ts`: `new Firestore({ projectId, databaseId })` を使う `createEventStore(db, clock?)` を実装（`slack_events/{eventId}` には **`text` を一切保存しない**）。
    - `claimSlackEvent(eventId, channelId)`（トランザクション）:
      - `prepareState` が `'DONE' | 'TERMINAL_FAILED' | 'POST_UNKNOWN'` → `{ claimed: false, reason: 'already_handled' }`
      - `status === 'ENQUEUED'` → `{ claimed: false, reason: 'already_enqueued' }`
      - `status === 'ENQUEUING' && now < enqueueLeaseUntil` → `{ claimed: false, reason: 'enqueue_in_progress' }`
      - それ以外（未存在・`FAILED`・期限切れ `ENQUEUING`）→ `enqueueLeaseToken = crypto.randomUUID()`, `status: 'ENQUEUING'`, `enqueueLeaseUntil: now + 30s` を部分更新（`prepareState`・`postAttempted`・`replyMessageTs` を触らない）して `{ claimed: true, leaseToken }` を返す。
    - `markEventEnqueued(eventId, leaseToken)`（トランザクション）: `status === 'ENQUEUING' && enqueueLeaseToken === leaseToken` のときのみ `status: 'ENQUEUED'`, `enqueueLeaseToken: null`, `enqueueLeaseUntil: null`, `enqueuedAt: now` に部分更新。
    - `markEventFailed(eventId, leaseToken)`（トランザクション）: 同じく `status === 'ENQUEUING' && enqueueLeaseToken === leaseToken` のときのみ `status: 'FAILED'`, `enqueueLeaseToken: null`, `enqueueLeaseUntil: null`, `failedAt: now` に部分更新。
    - `close()`: `db.terminate()` を提供（`SIGTERM` 終了時用）。
  - `tasks.ts`: `createTaskEnqueuer(...)`（決定的 ID `prepare-${eventId}`、`eventId` 形式・予約 ID 検証、`oidcToken: { serviceAccountEmail, audience: serviceUrl }`、`dispatchDeadline: { seconds: 180 }`、呼出 timeout `2000ms`、gRPC `ALREADY_EXISTS` (code `6`) を登録済み成功扱い、`close()` で `client.close()`）。
- **VALIDATE**: `cd app && pnpm audit --audit-level=high && pnpm test tests/services/firestore.test.ts tests/services/tasks.test.ts`

#### Task 6: `@slack/bolt` `/slack/events` ハンドラと `SIGTERM` 終了処理

- **ACTION**: CREATE `app/src/handlers/slack-events.ts`; UPDATE `app/src/app.ts`, `app/src/index.ts`; テスト `tests/handlers/slack-events.test.ts`
- **DETAILS**:
  - 安全な `@slack/logger` 互換アダプターを `ExpressReceiver` と `new App(...)` の**両方**に渡す（生引数破棄・固定イベント名のみ。`console` 出力なし）。
  - `new ExpressReceiver({ signingSecret, processBeforeResponse: true, endpoints: '/slack/events', logger: boltLogger, dispatchErrorHandler, processEventErrorHandler })` + `new App({ token: botToken, receiver, processBeforeResponse: true, logger: boltLogger })`。
  - `app.ts` でグローバル body-parser より前に `app.use(receiver.router)` をマウント。
  - 未署名・署名不正・タイムスタンプ 5 分超・未署名 `url_verification` は HTTP 401 固定 JSON（`TC-NFR-01-01`）。`app_mention` 以外のイベントは HTTP 200 で無処理。
  - `app.event('app_mention', ...)` 処理:
    1. `event.channel !== allowedChannelId` → `slack.event_ignored`（`outcome: 'disallowed_channel'`）、HTTP 200 無投稿（`TC-FR-01-01`）。
    2. `event.bot_id` あり、`event.subtype` あり、`event.user` が `/^[UW][A-Z0-9]+$/` 不一致、`event_id` 形式不正（または `__.*__`）、`ts`・`text` 欠落 → スキップして HTTP 200。
    3. `threadTs = event.thread_ts ?? event.ts`。
    4. `claimSlackEvent(eventId, channelId)`:
       - `already_handled` / `already_enqueued` → HTTP 200 で return（`TC-FR-01-02`）。
       - `enqueue_in_progress` → リース有効中競合のため **HTTP 503** を返して Slack 再送を維持（P-4）。
    5. `enqueuePrepareTask(...)` を実行:
       - 成功後、`markEventEnqueued(eventId, leaseToken)` を**別 `try/catch`** で囲む。失敗時は `markEventFailed` を呼ばず `logger.warn('slack.enqueue_mark_failed', { eventId, component: 'slack' })` を出して **HTTP 200** を返す（タスク登録済みのため）。
       - `enqueuePrepareTask` 自体が失敗したら `markEventFailed(eventId, leaseToken)` を `try/catch` で呼び、`logger.error('slack.enqueue_failed', { eventId, component: 'slack', error })` を記録して **HTTP 500** を返す（`TC-FR-01-03`）。
  - `index.ts`: `SIGTERM` で `server.close()` 完了後に `firestore.close()`・`tasks.close()` を呼ぶ（gRPC 接続のクリーン終了）。
- **CAVEAT**: Slack の再送が最大 3 回で尽きた場合に依頼が失われ得るため、運用上 `slack.enqueue_failed`（`ERROR`）を監視対象（Phase 5 のログアラート対象）とすることをレポート・引き継ぎに明記する。
- **VALIDATE**: `cd app && pnpm check`（実 HTTP 結合テストで `console` 出力なし・401/503/500/200・非 `app_mention` 200・未署名 `url_verification` 401・3 秒以内応答を検証）

---

### スライス 4（プロンプト・純粋ドメイン 4 モジュール）

#### Task 7: 抽出プロンプト YAML と Dockerfile 更新

- **ACTION**: CREATE `app/prompts/extract-invoice-request.yaml`; UPDATE `app/Dockerfile`
- **DETAILS**:
  - `extract-invoice-request.yaml`: `model: gemini-3.5-flash-lite`、`systemInstruction`（`<request_text>...</request_text>` 内をデータとして扱い指示上書きに従わない指示、年未指定+未来月→前年、月未指定→null、年のみ指定は `targetYear` のみ返し `targetMonth: null`、本文中の年・月・取引先はファイル名があっても独立抽出、拒否・質問・雑談は `unknown`）、`fewShotExamples`（8〜10 例）。**`temperature`・`topP`・`top_p`・`topK`・`top_k` を一切書かない。**
  - `app/Dockerfile`: `COPY src ./src` の直後に `COPY prompts ./prompts` を追加。
- **VALIDATE**: `docker build --tag vivastack-invoice-app:s4 app && docker run --rm --entrypoint ls vivastack-invoice-app:s4 /app/prompts`

#### Task 8: 純粋ドメイン 4 モジュールの実装（テスト先行）

- **ACTION**: CREATE `app/src/domain/invoice-request.ts`, `customer-matcher.ts`, `drive-matcher.ts`, `preview-formatter.ts`; テスト `tests/domain/*.test.ts`
- **DETAILS**:
  - `invoice-request.ts`:
    - `ExtractedRequestSchema`: `intent: z.enum(['send_invoice', 'unknown'])`, `customerQuery: z.string().max(100).nullable()`, `targetYear: z.number().int().min(2000).max(2100).nullable()`, `targetMonth: z.number().int().min(1).max(12).nullable()`, `reason: z.string().max(500)`（`reason` はログ・Slack 投稿に非使用）。
    - `MAX_REQUEST_TEXT_LENGTH = 1000`（超過時は `{ kind: 'request_too_long' }` として聞き返し）。
    - 入力前処理: NFKC 正規化・ゼロ幅文字（`[\u200B-\u200D\uFEFF]`）検出（ファイル名トークン周辺または全体に含めば `invalid_filename` としてフェイルクローズ）。
    - `extractFilenameCandidates(text)`: 日本語助詞隣接（`VS26-0731-01_CLS.pdfを送って`）に加え、`.pdf.exe`・`../foo.pdf`・`path/VS26-0731-01_CLS.pdf`・`VS26-0731-01_CLS`（拡張子なし）も候補として拾い厳密検証で弾く。通常日付 `2026-07-31` や `CLS2` は誤検出しない。
    - `parseInvoiceFilename(token, prefixes)`: 厳密正規表現＋`Temporal.PlainDate.from(..., { overflow: 'reject' })` 暦日検証。
    - `resolveRequestTarget(...)`:
      - 不正ファイル名 → `{ kind: 'invalid_filename', invalidTokens, expectedFormat }`（`TC-FR-05-08`）
      - `intent !== 'send_invoice'` → `{ kind: 'usage_guidance' }`（`TC-FR-02-01`）
      - ファイル名あり: 取引先/年月不揃い → `inconsistent_filenames`（`TC-FR-05-06`）。本文の **`targetYear`（非 null 時）または `targetMonth`（非 null 時）**がファイル名の年・月と食い違う → `conflict_with_filename`（`TC-FR-03-04`）。一致なら `explicit_files`（`TC-FR-03-01`）。
      - ファイル名なし: `customerQuery` 欠落 → `missing_customer`（`TC-FR-02-02`）。**`targetYear !== null && targetMonth === null` → `{ kind: 'missing_month' }`（当月へ読み替えない）**。年未指定+未来月 → 前年（`TC-FR-03-02`）。月未指定 → JST 当月・`monthWasInferred: true`（`TC-FR-03-03`）。
  - `customer-matcher.ts`:
    - `RawCustomerRow` は `toEmailsRaw` / `ccEmailsRaw` を文字列のまま保持。`aliases` 分割時の空要素は無視。
    - 正規化（NFKC・trim・lowercase・末尾 `様`/`御中` 除去）後の完全一致（部分一致禁止: `TC-FR-05-02`）。
    - **曖昧一致（複数行一致）・重複 `customer_id` のチェックを `is_active` フィルタ前に実施**し、2 行以上一致すれば `ambiguous` で停止（`TC-FR-04-02`）。
    - 1 社確定後、`is_active` が大小無視 `'TRUE'` 以外 → `inactive`。
    - 厳密メール分割関数（空要素を黙って除去しない。`a@x.com,,b@x.com`・末尾コンマを拒否。`cc_emails` は生文字列が空白のみの場合だけ `[]`、`to_emails` は必須）＋全件 `z.email()` 検証（失敗時は `invalid_emails`、`TC-FR-04-03/04`）。
    - `checkCustomerConflict(explicitCustomerId, textCustomerQuery, rawCustomers)`: `textCustomerQuery` が非 null の場合、`matchCustomer` が `explicitCustomerId` 1 社に完全一致したとき以外はすべて食い違いとして `true`（`TC-FR-03-04`）。
  - `drive-matcher.ts`:
    - `prefixes` 適合・`customerId` 完全一致（`CLS` vs `CLS2`）。
    - **`prefix` の異同にかかわらず `(yy, mmdd, Number(seq), customerId.toLowerCase())` の衝突を `by_month`・`explicit_files` 両方で無条件にフェイルクローズ**（`duplicate_conflict`。同名別 `fileId`・大文字小文字違い・`01`/`1` 差も捕捉: P-5, `TC-FR-05-11`）。
    - `explicit_files` で 1 件でも見つからなければ `missing_files`（`TC-FR-05-07`）。
    - ソート順: `(yy, mmdd, Number(seq), prefix, name)` 昇順（`TC-FR-05-09`）。0 件 → `not_found`。
  - `preview-formatter.ts`:
    - `escapeMrkdwn`（`&`, `<`, `>` を置換）を顧客名・担当者名・メール・ファイル名・`MAIL_SIGNATURE`・反射トークン（1 件 80 字・最大 10 件）すべてに適用。
    - `sanitizeDriveUrl(url)`: `new URL()` で `protocol === 'https:'`、`hostname` が `drive.google.com` または `docs.google.com`、生文字列に `|`・`<`・`>`・空白を含まないことを検証（NG ならリンク化せずテキストのみ）。
    - メール文面: PRD「メールの文面」完全準拠（`dev` は先頭 `[DEV]`、空欄 `ご担当者様`、URL 欄 `（承認・公開後に発行）`、署名未設定時は `（署名は送信時に環境設定から挿入）`）。
    - ファイルごとの警告は排他にせず併記（`SENT` / `SEND_UNKNOWN` の行と `REVOKE_FAILED` の行を両方表示: `TC-FR-06-02/03`）。有効期限は「本日承認した場合の目安（翌日以降に承認すると承認日 + `{shareTtlDays}` 日で再計算）」と明記（`TC-FR-06-04`）。
    - Block Kit 3,000 字/ブロック・50 ブロック上限を守り、通知 `text` フォールバックは非 PII 定型文。各種聞き返し/案内（`request_too_long`, `missing_month`, `prev_month_available`, `prev_month_unknown_only` 等）のビルダーを含む。
- **VALIDATE**: `cd app && pnpm check`

---

### スライス 5（Gemini・Sheets・Slack 投稿・聞き返し経路の本配線）

#### Task 9: Gemini・Sheets・Slack 投稿サービスと `firestore.ts` 実行リース

- **ACTION**: UPDATE `app/package.json`（`@google/genai`, `googleapis`, `yaml`, `@slack/web-api` 追加）, `app/src/services/firestore.ts`; CREATE `app/src/services/gemini.ts`, `app/src/services/sheets.ts`, `app/src/services/slack-poster.ts`; テスト `tests/services/{gemini,sheets,slack-poster,firestore}.test.ts`
- **DETAILS**:
  - `gemini.ts`:
    - `new URL('../../prompts/extract-invoice-request.yaml', import.meta.url)` 基準で読込・Zod 検証（`cwd` 非依存）。
    - 送信前サニタイズ: メンション除去に加え `<mailto:...>` とメールアドレス形式を `[email]` にマスクし、`<request_text>...</request_text>` タグでデータ分離。顧客情報・PDF・メール・担当者名・`reason` は渡さない（`TC-NFR-03-01`）。
    - `config`: `systemInstruction`, `responseMimeType: 'application/json'`, `responseJsonSchema: z.toJSONSchema(ExtractedRequestSchema)`。**`temperature`・`topP`・`top_p`・`topK`・`top_k` を一切含めない。** 25s timeout。
    - 応答 JSON を `ExtractedRequestSchema.parse` で検証（不正 JSON / Zod 不正は `GeminiOutputError`）。
  - `sheets.ts`:
    - `google.auth.GoogleAuth({ scopes: ['https://www.googleapis.com/auth/spreadsheets.readonly'] })`、15s timeout。
    - 1 行目ヘッダー名解決（必須ヘッダー欠落・**重複ヘッダー**は `SheetsSchemaError`）。空行スキップ。**`customer_id` が空で他列に値がある不完全行は `SheetsSchemaError`**。`to_emails`・`cc_emails` は生文字列のまま返す。
  - `slack-poster.ts`:
    - `new WebClient(botToken, { timeout: 10_000, logger: safeSlackLogger, retryConfig: { retries: 0 }, rejectRateLimitedCalls: true })`（P-2: `console` 非出力・自動再送なし・rate limit は即時拒否）。
  - `firestore.ts` 拡張（`prepare` 実行リース・`POST_UNKNOWN`）:
    - `claimPrepare(eventId)`: `prepareState` が `'DONE' | 'TERMINAL_FAILED' | 'POST_UNKNOWN'` → `already_handled`（200）。`postAttempted === true` → `prepareState: 'POST_UNKNOWN'` へ遷移し `post_ambiguous`（`ERROR`・200）。有効リース中 `RUNNING` → `in_progress`（503）。それ以外は `prepareLeaseToken = crypto.randomUUID()`, `prepareState: 'RUNNING'`, **`prepareLeaseUntil: now + 240s`（`dispatchDeadline: 180s` 超）** を書いて `claimed`。
    - 以降すべての更新メソッド（`markPostAttempted`, `clearPostAttempted`, `releasePrepareForRetry`, `markPrepareDone`, `markPostUnknown`）はトランザクション内で **`prepareState === 'RUNNING' && prepareLeaseToken === myToken`**（`markPostAttempted` は **`postAttempted !== true`** も）を検証。不一致時は `LeaseLostError` を投げる。
- **VALIDATE**: `cd app && pnpm audit --audit-level=high && pnpm check`

#### Task 10: `prepare-service.ts`（統一エラー分類・聞き返し経路）と `/internal/tasks/prepare` 本配線

- **ACTION**: CREATE `app/src/services/prepare-service.ts`; UPDATE `app/src/handlers/internal-prepare.ts`, `app/src/index.ts`; テスト `tests/services/prepare-service.test.ts`, `tests/handlers/internal-prepare.test.ts`
- **DETAILS**:
  - 統一 `classifyPrepareError(error)`（`status` / `code` / `response.status` を安全に読み取り、`message` はログに出さない）:
    - 非リトライ（`terminal`）: HTTP `400`/`401`/`403`/`404`、`SheetsSchemaError`、`DriveLimitError`、`GeminiOutputError`（JSON/Zod 不正）、`FileStateSchemaError`、`LeaseLostError`
    - 未投稿確定の Slack 拒否（`definite_slack_reject`）: Slack API の HTTP `400`/`401`/`403`/`429` または `data.ok === false` で確定した非送信エラー（`429` は `clearPostAttempted` + `releasePrepareForRetry` で 503 再試行可）
    - 投稿結果不明（`ambiguous_post`）: `chat.postMessage` 呼出中の timeout / 5xx / ネットワーク切断 → `clearPostAttempted` せず `markPostUnknown` + `ERROR` ログ + HTTP `200`（**復旧手順**: 運用者が Slack スレッドを確認し、未投稿なら別メンションで再依頼してもらう。同一 `eventId` の手動再投入はしない）
    - 一時エラー（`retryable`）: 外部 API（投稿前）の `429`/`5xx`/timeout/ネットワークエラー → `releasePrepareForRetry` し、最終試行（`retryCount >= 4`）なら定型エラー投稿 + `TERMINAL_FAILED` + `200`、それ以外は `503`。
  - 投稿ヘルパー `postOnceAndFinish(...)`: プレビュー・聞き返し・エラー通知の**すべての `chat.postMessage` 直前に `markPostAttempted(eventId, leaseToken)`** を呼ぶ。エラー通知投稿自体も `try/catch` で囲み、失敗時は `prepare.error_notice_failed`（`ERROR`）を記録し `TERMINAL_FAILED`・`200` で打ち切る（すでに `postAttempted === true` なら追い投稿しない）。
  - スライス 5 時点のフロー: `claimPrepare` → 依頼長チェック（1,000 字）→ Gemini → `resolveRequestTarget` → Sheets → `matchCustomer` / `checkCustomerConflict` → 聞き返し・案内系はすべて投稿して `DONE`・`200`（正常到達時はスライス 6 で Drive・プレビューへ接続）。
- **VALIDATE**: `cd app && pnpm check`

---

### スライス 6（Drive 検索・`file_states`・前月案内・プレビュー投稿完成）

#### Task 11: Drive 読み取り専用サービスと Firestore 契約（`FileState`・`ApprovalRequest`）

- **ACTION**: CREATE `app/src/services/drive.ts`; UPDATE `app/src/services/firestore.ts`; テスト `tests/services/drive.test.ts`, `tests/services/firestore.test.ts`
- **DETAILS**:
  - `drive.ts`:
    - `google.auth.GoogleAuth({ scopes: ['https://www.googleapis.com/auth/drive.readonly'] })`（書き込みメソッドなし: `TC-FR-06-01`）。
    - `folderId` を `/^[A-Za-z0-9_-]+$/` 検証、`pageSize: 1000`、`fields: 'nextPageToken, files(id, name, webViewLink)'`。
    - 1 ページ `15s` timeout、**ページ上限 20 ページ＋全体締切 `40s`**。上限または締切に到達して **`nextPageToken` が残っていれば `DriveLimitError` を投げてフェイルクローズ**（部分一覧で対象を決めることを防ぐ: P-1）。
  - `firestore.ts`（Phase 5・6 との正本契約 — P-7）:
    - 時刻形式: 瞬時は **Firestore `Timestamp`**、期限日は **JST `YYYY-MM-DD` 文字列**、対象月は **`YYYY-MM` 文字列**。
    - `FileStateSchema`（`file_states/{driveFileId}`、読取時は Zod 検証し不正形なら `FileStateSchemaError` でフェイルクローズ）:
      - `fileId: string`, `fileName: string`
      - `lastSentAt: Timestamp | null`
      - `lastSendStatus: 'SENT' | 'SEND_UNKNOWN' | null`
      - `shareStatus: 'PRIVATE' | 'PUBLIC' | 'REVOKED' | 'REVOKE_FAILED'`
      - `shareExpiresAt: string | null`（JST `YYYY-MM-DD`）
      - `revokedAt: Timestamp | null`
      - `lastRequestId: string | null`
      - **Phase 5 不変条件**: 再送が送信前に失敗した場合、既存の `file_states` フィールド（`lastSentAt`/`lastSendStatus`/`shareStatus`/`shareExpiresAt`）を上書きしない。
    - `ApprovalRequestSchema`（`approval_requests/{requestId}`, `requestId === eventId`）:
      - `requestId`, `eventId`, `channelId`, `threadTs`, `previewMessageTs: string | null`, `requestedBy`, `approvedBy: string | null`
      - `status: 'POSTING' | 'PENDING' | 'PROCESSING' | 'SENT' | 'REJECTED' | 'FAILED' | 'EXPIRED' | 'SEND_UNKNOWN'`（Phase 5/6 は `'PENDING'` のみ承認/失効対象とする）
      - `customer: { customerId, companyName, contactName, toEmails: string[], ccEmails: string[] }`
      - `targetMonth: string`, `files: Array<{ fileId, fileName, webViewLink, alreadySent: boolean, lastSentAt: Timestamp | null, lastSendStatus: 'SENT' | 'SEND_UNKNOWN' | null, shareStatus, shareExpiresAt: string | null }>`
      - `previewEstimatedExpiresAt: string`（JST `YYYY-MM-DD`）
      - `createdAt: Timestamp`, `expiresAt: Timestamp`（`createdAt + 72h`）, `updatedAt: Timestamp`
    - メソッド追加:
      - `getFileStates(fileIds)`: `db.getAll` 一括取得＋Zod 検証（空配列は通信なし）。
      - `beginApprovalPosting({ eventId, leaseToken, request })`（トランザクション）: リーストークン＆`postAttempted !== true` を検証し、`approval_requests/{requestId}` を `status: 'POSTING'`・`previewMessageTs: null` で作成し、同時に `postAttempted: true` を設定（P-3）。
      - `saveApprovalPreview({ eventId, leaseToken, requestId, previewMessageTs })`（トランザクション）: リーストークン検証後、`approval_requests/{requestId}` を `status: 'PENDING'`・`previewMessageTs` に、`slack_events/{eventId}` を `prepareState: 'DONE'`・`replyMessageTs` に更新。
- **VALIDATE**: `cd app && pnpm test tests/services/drive.test.ts tests/services/firestore.test.ts`

#### Task 12: `prepare-service.ts` プレビュー経路・前月判定・履歴警告の完成

- **ACTION**: UPDATE `app/src/services/prepare-service.ts`, `app/src/index.ts`; テスト `tests/services/prepare-service.test.ts`
- **DETAILS**:
  - ステップ 5 で取得したフォルダ直下の全 PDF 一覧を変数に保持し、ステップ 6（前月確認）で**そのまま再利用**する（Drive API 再呼び出しなし: P-1）。
  - `not_found` かつ `target.kind === 'by_month' && target.monthWasInferred`:
    - `previousYearMonth` で保持済み一覧を照合し、`getFileStates` を取得。
    - 未送信（doc 未存在または `lastSendStatus === null`）が 1 件以上 → `prev_month_available` 案内（`DONE`・`200`、自動進行しない: `TC-FR-05-04`）。
    - 未送信 0 件だが `SEND_UNKNOWN` のファイルあり → `prev_month_unknown_only`（「送信済み」確認案内。**未送信扱いしない**: P-7）。
    - それ以外 → 0 件案内（`TC-FR-05-03`）。
  - 対象ファイル確定後、`getFileStates` を取得 → `previewEstimatedExpiresAt = addDays(jstDate(now), shareTtlDays)` → `buildPreviewMessage` 生成。
  - `beginApprovalPosting` → `postThreadMessage` → `saveApprovalPreview`（最大 2 回・短時間インプロセス再試行）。もし `chat.postMessage` 成功後に `saveApprovalPreview` が全敗したら、**エラー通知を追い投稿せず** `markPrepareDone('TERMINAL_FAILED')` + `logger.error('prepare.preview_unsaved', { requestId, outcome: 'preview_unsaved' })` + HTTP `200` で終了（P-3）。
  - `index.ts`: `drive` サービスを `prepareService` に注入。
- **VALIDATE**: `cd app && pnpm check && docker build --build-arg "APP_VERSION=$(git rev-parse HEAD)" --tag vivastack-invoice-app:s6 app`

---

### スライス 7（受入スライス：`promptfoo` 評価・Slack manifest・`dev` 実機受入）

#### Task 13: `promptfoo` 評価ケース（30 件）と `.gitignore`

- **ACTION**: CREATE `app/evals/extractor-provider.ts`, `app/evals/extract-invoice-request.yaml`; UPDATE `.gitignore`
- **評価で分かった変更（2026-12-24）**: 年の記載がない依頼の年（前年にするか）は、モデルに補わせず `resolveRequestTarget` だけで決める。プロンプトは、本文に書かれた年（「去年」などを含む）だけを取り出す。「先月」「今月」は月だけを求める。詳しくはレポートのスライス 7
- **GATE 1 の変更（2026-12-24 承認）**: `prompt-adapter.mjs` でプロンプトとスキーマを書き写すのをやめ、本番の `createGeminiExtractor` をそのまま呼ぶ promptfoo のカスタムプロバイダーにする。写しが本番とずれると、評価に通っても本番の動作を確かめたことにならないため
- **DETAILS**:
  - `.gitignore`: `.promptfoo/`・`*.sqlite` を追加。
  - `extractor-provider.ts`: promptfoo のカスタムプロバイダー。`app/src/services/gemini.ts` の `createGeminiExtractor` を import し、ケースの変数（依頼文と基準日時）を `extract(text, now)` に渡して、抽出結果の JSON を返す。プロンプト・Few-shot・スキーマ・サニタイズを書き写さない。API キーは環境変数 `GEMINI_API_KEY` だけから読み、エラーには値と生の応答を含めない（`app/biome.json` の対象）。
  - `extract-invoice-request.yaml`: 上のプロバイダーを `file://` で指定する。モデルは本番の既定（`gemini-3.5-flash-lite`）（**`temperature`/`topP`/`topK` 不指定**）。**ダミー顧客名のみ**で 30 ケース定義（月指定、年+月、月なし、年のみ、年跨ぎ Dec/Jan、単一/複数ファイル名、不正ファイル名、別名/カナ/全角/接尾辞、顧客欠落、非請求書/挨拶/ヘルプ/否定、ファイル名と年/月/取引先の食い違い）。
  - 手元で `PROMPTFOO_DISABLE_TELEMETRY=1 npx promptfoo@<検証済み固定版> eval -c app/evals/extract-invoice-request.yaml` を実行し 30/30 pass を確認（不合格ならプロンプト修正、通らなければ `gemini-3.8-flash` 切替をユーザーに諮る）。`GEMINI_API_KEY` と出力一時ファイルは git・ログに残さない。
- **VALIDATE**: `cd app && pnpm lint` + 30/30 pass 記録

#### Task 14: `slack/manifest.dev.yaml` 更新と `dev` 実機受入・完了記録

- **ACTION**: UPDATE `slack/manifest.dev.yaml`; CREATE/UPDATE `docs/PRPs/reports/phase-4-request-preview-report.md`; UPDATE `docs/PRPs/prds/vivastack-invoice.prd.md`（受入後 Status `complete`）; 計画を `docs/PRPs/plans/completed/` へ移動
- **DETAILS**:
  - `slack/manifest.dev.yaml`: `settings.event_subscriptions`（`request_url: https://vivastack-invoice-dev-app-1089256227774.asia-northeast1.run.app/slack/events`, `bot_events: [app_mention]`）追加。スコープ変更なし。
  - `[人]` Slack 管理画面で反映（`url_verification` 疎通）し、ボットを許可チャンネルと拒否確認用チャンネルへ招待。
  - `dev` 実機確認（すべてレポート記録、値・ID・メール・依頼文は伏せる）:
    1. OIDC 拒否（NFR-01）: トークンなし `/internal/tasks/prepare`・`/internal/unknown` → 401。別 SA → 401/403。
    2. Slack 署名なし/不正/未署名 `url_verification` → 401。
    3. 許可外チャンネル（TC-FR-01-01）→ 無投稿・無処理。
    4. 代表的な依頼（FR-02〜06）→ 正しいプレビュー / 聞き返し。
    5. Drive 権限不変（TC-FR-06-01）→ プレビュー前後で `anyone` なし。
    6. Cloud Run 実行 SA の Drive/Sheets トークン取得成功。
    7. 重複 `event_id`（TC-FR-01-02）→ プレビュー 1 件のみ。
    8. コールドスタート 3 秒応答（TC-FR-01-04）。
    9. Gemini 有料枠確認（NFR-03）。
    10. Cloud Logging 検査（NFR-06）: 成功時・エラー時に禁止値なし。
    11. `terraform-plan.yml`（main）と `deploy-dev.yml` 成功。
    12. （GATE 1 で追加）請求書フォルダの中の `旧版` フォルダに同じ名前の PDF を置いて依頼（TC-FR-05-12）→ 重複にならず、プレビューが出る。
  - 発見した不具合の最小修正を含め、全件パス後に PRD を `complete`、計画を `completed/` へ移動。
- **VALIDATE**: `cd app && pnpm check`, `yamllint slack/manifest.dev.yaml app/prompts/extract-invoice-request.yaml app/evals/extract-invoice-request.yaml .github/workflows/ci.yml`, `markdownlint-cli2 "**/*.md" "#**/node_modules"`

## 計画のレビュー

| ID | 重大度 | 指摘 | 判断 | 反映 |
|---|---|---|---|---|
| P-1 | HIGH | `prepareLeaseUntil (90s)` が `dispatchDeadline (180s)` より短くリーストークン検証なし。Drive ページ上限超過・前月再取得が未定義 | 直す | Task 9 で `prepareLeaseToken` 発行と全更新のトランザクション検証・`markPostAttempted` の `postAttempted !== true` 条件・`prepareLeaseUntil = 240s` を明記。Task 11 で `drive.ts` 全体締切 40s と残トークン時フェイルクローズ、Task 12 でフォルダ一覧再利用を明記 |
| P-2 | HIGH | `slack-poster.ts` の `WebClient` と `App` に安全ロガー・リトライ無効化設定がない | 直す | D2・Task 6・Task 9 で `ExpressReceiver`/`App`/`WebClient` すべてに安全ロガー（生引数破棄）を渡し、`WebClient` に `retryConfig: { retries: 0 }`・`rejectRateLimitedCalls: true` を明記。テスト要件も追加 |
| P-3 | HIGH | 全投稿経路の `postAttempted`、結果不明 `POST_UNKNOWN`、プレビュー投稿後の `saveApprovalPreview` 失敗、エラー通知失敗時の扱いが抜けている | 直す | D10・Task 10・Task 11・Task 12 で全 `chat.postMessage` 前の `markPostAttempted`、timeout/5xx 時の `POST_UNKNOWN`（復旧手順付き）、`approval_requests` の `POSTING` 中間状態、短時間インプロセス再試行と `preview_unsaved` 終了、エラー通知の `try/catch` と追い投稿禁止を明記 |
| P-4 | HIGH | `slack_events` の `ENQUEUING` 競合・状態巻き戻り、リース中 200 による依頼消失、失敗検知の抜け | 直す | Task 5・Task 6 で `enqueueLeaseToken` と条件付き部分更新（`prepareState`/`postAttempted` 非変更）、終了状態チェック、リース中 `503` 維持、`markEventEnqueued` の `catch` 分離（`WARN`+200）、`markEventFailed` の `try/catch`、`ERROR` ログレベル化、再送切れ時の運用リスクを明記 |
| P-5 | HIGH | `drive-matcher.ts` の重複検出が先頭違いに限定され、同名別 ID・大小・`01`/`1` 差が漏れる | 直す | Task 8 で `prefix` 異同にかかわらず `(yy, mmdd, Number(seq), customerId.toLowerCase())` の衝突を `by_month`/`explicit_files` 両方で無条件フェイルクローズに変更 |
| P-6 | HIGH | `invoice-request.ts`/`customer-matcher.ts`/`sheets.ts` の誤送付防止境界の抜け（年食い違い、年のみ指定、本文取引先食い違い、曖昧/重複検査順、メール空要素/遅延検証、重複ヘッダー・不完全行） | 直す | Task 8 と Task 9 で 4 項目すべてを仕様・テストへ反映 |
| P-7 | HIGH | Phase 5・6 との Firestore 契約（型・列挙値・時刻形式・前月判定・警告併記・再送失敗不変条件）が未定義 | 直す | D6・Task 11・Task 12 で `FileStateSchema`・`ApprovalRequestSchema`（`POSTING` 含む）・`Timestamp`/JST `YYYY-MM-DD` 形式・Zod 検証フェイルクローズ・`SEND_UNKNOWN` の未送信除外と別案内・`REVOKE_FAILED` 併記・Phase 5 非上書き不変条件を明記 |
| P-8 | HIGH | スライス 4 が 530 行で P-1〜P-7 反映により上限 600 行を超える恐れ | 直す | 全体を 7 スライスへ再分割（各 213〜547 行、4〜9 ファイル、全スライス上限内・縦割り維持） |
| P-9 | MEDIUM | `classifyPrepareError` に 404・Drive 上限・Gemini JSON/Zod 不正・各 SDK エラー形状が抜けている | 直す | Task 10 に統一 `classifyPrepareError(error)` を定義し、`400/401/403/404`・`SheetsSchemaError`・`DriveLimitError`・`GeminiOutputError`・`FileStateSchemaError`・`LeaseLostError` を非リトライ `TERMINAL_FAILED`+通知+200 に分類 |
| P-10 | MEDIUM | ファイル名候補抽出の境界条件（`.pdf.exe`・`../`・全角・ゼロ幅）と入力長上限が未定義 | 直す | Task 4 で `text` 上限 4,000 字、Task 8 で NFKC・ゼロ幅検出・`.pdf` 境界・依頼文 1,000 字・`customerQuery` 100 字・`reason` 500 字上限を明記 |
| P-11 | MEDIUM | NFR-03 多層防御と `@google/genai` の `topP`/`topK` 検証不足 | 直す | Task 7・Task 9 でメールマスク・`<request_text>` 分離・`reason` 非出力・`temperature`/`topP`/`top_p`/`topK`/`top_k` 不在テストを明記 |
| P-12 | MEDIUM | 認証・入力境界・Bolt マウント・`async start()` の明確化不足 | 直す | Task 3・Task 4・Task 6 で SA プロジェクト限定・`SERVICE_URL` `URL` 検証・JWT 形式/長さ/`getPayload()`・`redirect: 'error'`・`async start()`・`new App`+`app.use(receiver.router)`・パス変形テスト・未署名 `url_verification` 401・`threadTs`・予約 ID 拒否・`channelId` 一致・`!event.subtype`・非 `app_mention` 200 を明記 |
| P-13 | LOW | `preview-formatter.ts` と `slack-events.ts` の硬化不足 | 直す | Task 6・Task 8 で `webViewLink` ホスト/文字検証、`MAIL_SIGNATURE` 含む `escapeMrkdwn`、反射トークン上限、50 ブロック上限、非 PII `text` フォールバック、`event.user` 形式確認を明記 |
| P-14 | LOW | `promptfoo`・`.gitignore`・`gitleaks` ダミートークン・env 空文字/整数制約・課金確認・ファイル数/env 数整合・Phase 7 メモ・`SIGTERM` | 直す | 全項目を Metadata・Files to Change・Task 1〜3・Task 5〜6・Task 9・Task 13・Validation Commands・引き継ぎ表へ反映 |

## Testing Strategy

### Unit Tests（`app/tests/`）

- `config/env.test.ts`: 新規 15 項目（必須 12・既定 2 空文字拒否・任意 1）、`GCP_PROJECT_ID` 不一致、`TASKS_INVOKER_SA_EMAIL` プロジェクト外、`SERVICE_URL` パス/クエリ/userinfo/末尾 `/`、`SLACK_SIGNING_SECRET`/`GEMINI_API_KEY` 空白・短すぎ、`ConfigError.problems` 値非露出
- `utils/logger.test.ts`: 新規 7 項目と `outcome`/`component`/`targetMonth` 検証、禁止値非出力
- `utils/oidc-auth.test.ts`: 欠落・非 Bearer・JWT 長さ/形式・検証例外・`getPayload()` undefined・`email_verified: false`・別 SA・`verifyRuntimeProjectId`（`redirect: 'error'`・`.trim()`・不一致・timeout）
- `domain/invoice-request.test.ts`: TC-FR-03-01〜04（年食い違い・年のみ指定含む）、TC-FR-05-06、TC-FR-05-08（`.pdf.exe`・`../`・ゼロ幅・全角・`0230`・助詞隣接）、1,000 字超、通常日付誤検出なし
- `domain/customer-matcher.test.ts`: TC-FR-04-01〜04、TC-FR-05-02、フィルタ前曖昧一致/重複 ID、遅延メール検証（他社不正メールの影響を受けない）、空要素拒否分割、`aliases` 空要素無視、ファイル名顧客食い違い
- `domain/drive-matcher.test.ts`: TC-FR-05-01/02/05/06/07/09/10/11（先頭違い・同名別 ID・大小・`01`/`1` 差を `by_month`・`explicit_files` 両方で確認）
- `domain/preview-formatter.test.ts`: メール文面完全一致（`dev` `[DEV]`・`ご担当者様`・複数・目安期限 TC-FR-06-04）、TC-FR-06-02/03＋`REVOKE_FAILED` 併記、CC 空、`webViewLink` 検証、`escapeMrkdwn`（`MAIL_SIGNATURE` 含む）、反射トークン上限、50 ブロック上限、非 PII `text` フォールバック
- `services/firestore.test.ts`: `claimSlackEvent`（`enqueueLeaseToken`・部分更新・終了状態・期限切れ・リース中）、`claimPrepare`（240s・`prepareLeaseToken`・不一致 `LeaseLostError`・`post_ambiguous`）、`getFileStates` Zod 不正形フェイルクローズ、`beginApprovalPosting`（`POSTING`）・`saveApprovalPreview`、`text` 非保存
- `services/tasks.test.ts`: OIDC `audience`/SA、`dispatchDeadline: 180s`、`ALREADY_EXISTS`、予約 ID 拒否、2s timeout、`close()`
- `services/gemini.test.ts`: `import.meta.url` 読込、TC-NFR-03-01（メールマスク・`<request_text>` 分離・顧客情報/PDF 非送信、`temperature`/`topP`/`top_p`/`topK`/`top_k` 不在）、Zod 不正出力、25s timeout、エラー非漏洩
- `services/sheets.test.ts`: ヘッダー解決、重複ヘッダー/空 `customer_id` 不完全行、生文字列保持、15s timeout、エラー非漏洩
- `services/drive.test.ts`: `drive.readonly` のみ、pagination、20 ページ上限/40s 締切到達＋残 `nextPageToken` 時 `DriveLimitError`、エラー非漏洩
- `services/slack-poster.test.ts`: `console` 非出力、`retryConfig: { retries: 0 }`、`rejectRateLimitedCalls: true`、10s timeout、エラー非漏洩
- `services/prepare-service.test.ts`: 全業務分岐、`classifyPrepareError` 全分類、前月 Drive 一覧再利用（API 1 回のみ）、`SEND_UNKNOWN` 未送信除外と別案内、全投稿前 `markPostAttempted`、timeout/5xx 時 `POST_UNKNOWN`・200、`saveApprovalPreview` 失敗時 `preview_unsaved`（追い投稿なし）、エラー通知失敗時 `prepare.error_notice_failed`・200、`reason` 非出力、NFR-06

### Integration Tests

- `tests/handlers/slack-events.test.ts`: 実 HTTP サーバー + HMAC-SHA256 署名で `url_verification`（署名あり 200 / 未署名 401）、署名不正/期限切れ 401、非 `app_mention` 200、`subtype`・不正 `user`/予約 `event_id` 200 無処理、許可外チャンネル 200、重複 `event_id` 200、リース中 `ENQUEUING` 503、enqueue 失敗 500→再送 200、`markEventEnqueued` 失敗 WARN+200、`console` 出力なし、3s 以内応答
- `tests/handlers/internal-prepare.test.ts` + `tests/app.test.ts`: `/internal/tasks/prepare`・`/internal/unknown`・パス変形（`/%69nternal/...`, `/INTERNAL/...`, `//internal/...`）の拒否、64kb 上限、不正 `channelId`/予約 ID/`threadTs`/`text` 4000 字超の 200＋`ERROR` ログ
- `tests/startup.test.ts`: 新規必須変数欠落・`async start()` の `ConfigError` 捕捉・`K_SERVICE` 時プロジェクト ID 不一致での起動失敗
- `infra/modules/gcp-app/tests/module.tftest.hcl`: モジュール offline テスト（小数 `share_ttl_days` 拒否含む）

## Validation Commands

### スライス 1

```bash
terraform fmt -check -recursive infra
terraform -chdir=infra/modules/gcp-app validate
terraform -chdir=infra/modules/gcp-app test
terraform -chdir=infra/envs/dev init -backend=false -input=false -lockfile=readonly && terraform -chdir=infra/envs/dev validate
terraform -chdir=infra/envs/prod init -backend=false -input=false -lockfile=readonly && terraform -chdir=infra/envs/prod validate
markdownlint-cli2 "infra/README.md" "docs/PRPs/plans/phase-4-request-preview.plan.md"
```

### スライス 2

```bash
cd app && pnpm audit --audit-level=high && pnpm check
yamllint .github/workflows/ci.yml
git diff --numstat origin/main...HEAD -- . ':(exclude,glob)**/tests/**' ':(exclude,glob)**/*.test.*' ':(exclude,glob)**/*.md' ':(exclude,glob)docs/**' ':(exclude)app/pnpm-lock.yaml'
```

### スライス 3

```bash
cd app && pnpm audit --audit-level=high && pnpm check
git diff --numstat origin/main...HEAD -- . ':(exclude,glob)**/tests/**' ':(exclude,glob)**/*.test.*' ':(exclude,glob)**/*.md' ':(exclude,glob)docs/**' ':(exclude)app/pnpm-lock.yaml'
```

### スライス 4

```bash
cd app && pnpm check
docker build --tag vivastack-invoice-app:s4 app && docker run --rm --entrypoint ls vivastack-invoice-app:s4 /app/prompts
```

### スライス 5

```bash
cd app && pnpm audit --audit-level=high && pnpm check
git diff --numstat origin/main...HEAD -- . ':(exclude,glob)**/tests/**' ':(exclude,glob)**/*.test.*' ':(exclude,glob)**/*.md' ':(exclude,glob)docs/**' ':(exclude)app/pnpm-lock.yaml'
```

### スライス 6

```bash
cd app && pnpm check
docker build --build-arg "APP_VERSION=$(git rev-parse HEAD)" --tag vivastack-invoice-app:s6 app
```

### スライス 7（受入スライス）

```bash
# 1. promptfoo 評価（手元実行。ダミー顧客名のみ、テレメトリ無効）
PROMPTFOO_DISABLE_TELEMETRY=1 npx promptfoo@<検証済み固定版> eval -c app/evals/extract-invoice-request.yaml
# 2. 静的検査・YAML・Markdown（Biome は app/evals/extractor-provider.ts も検査）
cd app && pnpm check
yamllint slack/manifest.dev.yaml app/prompts/extract-invoice-request.yaml app/evals/extract-invoice-request.yaml .github/workflows/ci.yml
markdownlint-cli2 "**/*.md" "#**/node_modules"
# 3. dev 実機 OIDC 拒否確認（トークンなし → 401）
curl --silent --output /dev/null --write-out '%{http_code}\n' -X POST \
  https://vivastack-invoice-dev-app-1089256227774.asia-northeast1.run.app/internal/tasks/prepare
curl --silent --output /dev/null --write-out '%{http_code}\n' -X POST \
  https://vivastack-invoice-dev-app-1089256227774.asia-northeast1.run.app/internal/unknown
# 4. dev 実機 Slack 署名なし拒否確認（→ 401）
curl --silent --output /dev/null --write-out '%{http_code}\n' -X POST \
  https://vivastack-invoice-dev-app-1089256227774.asia-northeast1.run.app/slack/events \
  -H 'content-type: application/json' -d '{"type":"url_verification","challenge":"test"}'
# 5. Cloud Logging 抽出検査（NFR-06）は gcloud logging read で確認（値はレポートに貼らない）
```

## Acceptance Criteria

- [ ] 全 7 スライスの PR が個別に CI 通過し、スライス 1 の `dev` 適用後に `terraform-plan.yml`（main）が成功する
- [ ] `cd app && pnpm check`（Biome・`tsc --noEmit`・Vitest 行カバレッジ >= 80%）と `pnpm audit --audit-level=high` が通る
- [ ] `promptfoo` 評価（30 件・ダミー顧客名のみ）が全件合格する（不合格なら `gemini-3.8-flash` 切替判断済み）
- [ ] `dev` 実機で代表的な依頼のプレビュー / 聞き返しが正しく出て、Drive 権限は不変（`drive.readonly`＋実機 `permissions` 確認）
- [ ] `/internal/*` が既定拒否（パス変形含む）で、トークンなし・別 SA・`aud` 違い・期限切れが拒否される（テスト＋実機）
- [ ] Slack 署名なし/不正（未署名 `url_verification` 含む）・許可外チャンネル・重複 `event_id`・リース中 503・登録失敗 500 再送・3 秒以内応答が検証済み
- [ ] Gemini 送信に顧客情報・PDF・メール・`temperature`/`topP`/`topK` を含まず、`dev` 課金有効が確認済み
- [ ] 成功時・エラー時ログに NFR-06 禁止値・`reason`・`console` 出力がない（テスト＋Cloud Logging 確認）

## Completion Checklist

- [ ] スライス 1〜7 すべての Status が `complete`、PR 列が埋まっている
- [ ] `docs/PRPs/reports/phase-4-request-preview-report.md` に全スライスの結果・`promptfoo` 結果・`dev` 受入結果・Phase 5 への引き継ぎ（`file_states` 不変条件、`slack.enqueue_failed` / `POST_UNKNOWN` 監視含む）が記録されている
- [ ] `docs/PRPs/prds/vivastack-invoice.prd.md` の Phase 4 行が `complete`・完了日・PR 一覧に更新されている
- [ ] この計画ファイルが `docs/PRPs/plans/completed/` に移動されている
- [ ] Secret・ファイル ID・スプレッドシート ID・メールアドレス・個人名・`.promptfoo/`・`*.sqlite` が git に含まれていない

## Risks

| リスク | 影響 | 対策 |
|---|---|---|
| Slack の最大 3 回再送が尽き、`slack.enqueue_failed` が解消しない | 依頼が失われる | `ERROR` レベルで記録し、Phase 5 最初に入れるログアラート対象へ追加。運用手順で「返信がない場合の再メンション」を明記 |
| `POST_UNKNOWN` / `preview_unsaved` 発生 | 自動では再投稿せず停止する | `ERROR` ログで検知し、運用者が Slack スレッドを確認して未投稿なら再依頼（二重投稿防止を優先） |
| `min_instance_count = 0` のコールドスタートで 3 秒超過 | 1 回目タイムアウト→再送（重複排除で 1 件だが遅延） | スライス 7 で実測し、必要なら `min_instance_count = 1` を別 PR で判断 |
| `@slack/bolt` の Express 5 上のエラー応答コード・ログ挙動 | TC-FR-01-03 失敗・NFR-06 違反 | スライス 3 で安全ロガー注入（`ExpressReceiver`+`App`）と実 HTTP 結合テストで検証 |
| `gemini-3.5-flash-lite` が評価ケースで不合格 | 誤抽出 | 決定的ルールで補強、通らなければ `GEMINI_MODEL=gemini-3.8-flash` へ切替 |
| `promptfoo` が `gemini-3.5-flash-lite` や `responseSchema` に未対応 | 評価実行不可 | スライス 7 で確認し、必要なら custom HTTP provider 経由で評価 |
| スライス 1 適用前にスライス 2 以降をマージ | `deploy-dev.yml` 起動失敗（旧版維持だがデプロイ赤） | 「スライス 1 のマージ＋適用完了後にスライス 2 開始」を徹底 |
| `dev` の `allowed_channel_id` とテスト用 Drive/Sheets が未準備 | スライス 1 適用が停止 | スライス 1 着手前にユーザーへ確認・準備を依頼 |
