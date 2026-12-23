# レビュー記録: 依頼からプレビューまで（phase 4）

- 計画: docs/PRPs/plans/phase-4-request-preview.plan.md
- レポート: docs/PRPs/reports/phase-4-request-preview-report.md
- ブランチ: feat/phase-4-s2
- スライス: 2 / 7

## 1 回目（2026-12-23）

- 対象: 未 commit の全変更（19 ファイル、本番コード +422 / -31 行・9 ファイル、`app/pnpm-lock.yaml`・テスト・文書除く）。タスクごとのチェックポイントはレポートの「スライス 2」参照
- レビュー役: code-reviewer（flash）、typescript-reviewer（flash）、security-reviewer（pro）
- 件数: CRITICAL 0 / HIGH 0 / MEDIUM 2 / LOW 6（code-reviewer 0 件、typescript-reviewer 0 件、security-reviewer 8 件）
- 修正前: `45f396efbcb43b76b69710501adf2d79c765486c`

| ID | 重大度 | 指摘元 | 場所 | 指摘 | 修正案 | 判断 | 状態 | 対応 |
|---|---|---|---|---|---|---|---|---|
| R1-1 | MEDIUM | security-reviewer | `app/src/config/env.ts:78-96` | `httpsOriginUrl` が `/a/..`・`\`・`%2e%2e`・`@`・`:443`・大文字ホスト・末尾ドット等の非正規 URL を通過させる。`SERVICE_URL` は OIDC `audience` にそのまま渡されるため正規形でないとサイレントに 401 失敗する | `@` を拒否し `raw === url.origin && url.port === '' && !url.hostname.endsWith('.')` を強制し、拒否テストを追加する | 直す | fixed | `app/src/config/env.ts`: `@` 拒否と `raw === url.origin && url.port === '' && !url.hostname.endsWith('.')` を強制し、`app/tests/config/env.test.ts` に拒否テストを追加 |
| R1-2 | MEDIUM | security-reviewer | `app/src/utils/oidc-auth.ts:40` | 既定の `OAuth2Client` は証明書取得にタイムアウトがなく（リトライあり）、`issuers` に `googleapis.com` を含む。未認証の偽 JWT で証明書取得が詰まると Cloud Run 枠を圧迫し得る | `new OAuth2Client({ issuers: ['https://accounts.google.com', 'accounts.google.com'], transporterOptions: { timeout: 5_000 } })` にし、`verifyIdToken` 全体に上限時間（例: 8 秒、タイマー解放付き）を設ける | 直す | fixed | `app/src/utils/oidc-auth.ts`: `OAuth2Client` の `issuers`・5 秒 `transporterOptions.timeout` と `verifyTimeoutMs`（既定 8 秒・タイマー解放付き）を追加し、`app/tests/utils/oidc-auth.test.ts` にタイムアウト・中断テストを追加 |
| R1-3 | LOW | security-reviewer | `app/src/handlers/internal-prepare.ts:10-20` | `z.object` が未知キーを黙って落とし、`threadTs`/`messageTs`/`requestedBy` の長さ上限や空白のみの `text` を検証していない | `z.strictObject` に変更し、`threadTs`/`messageTs`（`/^\d{1,16}\.\d{1,10}$/`）・`requestedBy`（`/^[UW][A-Z0-9]{1,32}$/`）の上限と `text.trim().length > 0` を追加する | 直す | fixed | `app/src/handlers/internal-prepare.ts`: `z.strictObject`、`threadTs`/`messageTs`/`requestedBy` の上限正規表現、`text.trim().length > 0` を追加し、`app/tests/handlers/internal-prepare.test.ts` にテストを追加 |
| R1-4 | LOW | security-reviewer | `app/src/app.ts:56-57` | `addRoutes(app)` が `/internal` OIDC ガードより前にマウントされており、将来 `addRoutes` が `/internal/*` に干渉する余地がある | `app.use('/internal', internal?.oidcAuth ?? rejectInternalByDefault(logger))` を `addRoutes(app)` より前に移動する（`express.json({ limit: '64kb' })` は `/internal` 配下に維持） | 直す | fixed | `app/src/app.ts`: `/internal` OIDC ガードを `addRoutes(app)` の前に移動し、`app/tests/app.test.ts` に `/internal/*` 遮断テストを追加 |
| R1-5 | LOW | security-reviewer | `app/src/utils/oidc-auth.ts:64` | `payload.email?.toLowerCase()` が文字列型を前提としており、非文字列が来た場合に 500 になり得る | `typeof payload.email !== 'string' \|\| payload.email.toLowerCase() !== expectedEmail` で 403 に落とす | 直す | fixed | `app/src/utils/oidc-auth.ts`: `typeof payload.email !== 'string'` で 403 拒否に変更し、`app/tests/utils/oidc-auth.test.ts` に非文字列 `email` テストを追加 |
| R1-6 | LOW | security-reviewer | `app/src/utils/logger.ts:76` | `eventId` が `text`（`maskText`）扱いであり、日本語の社名・氏名等が紛れ込んでも弾けない | `/^[A-Za-z0-9_-]{1,128}$/` の厳密 ID 検証（不一致は `'INVALID'`）にし、`logger.test.ts` を更新する | 直す | fixed | `app/src/utils/logger.ts`: `eventId` に `/^[A-Za-z0-9_-]{1,128}$/` 検証（不一致は `INVALID`=`'[invalid]'`）を導入し、`app/tests/utils/logger.test.ts` を更新 |
| R1-7 | LOW | security-reviewer | `app/src/app.ts:58` | 不正 JSON / 64kb 超ボディが `express.json` により 400/413 を返し Cloud Tasks で再試行される（`max_attempts = 5` で上限あり） | 仕様どおり 400/413 を維持するか `/internal` 専用エラーハンドラを置く | | | |
| R1-8 | LOW | security-reviewer | `app/src/config/env.ts:111-112,146,152` | `GCP_REGION`・`FIRESTORE_DATABASE_ID`・`GCP_PROJECT_ID` の正規表現が Terraform よりやや緩い（Cloud Run 上は `verifyRuntimeProjectId` と Terraform で担保） | Terraform の制約に合わせて厳密化する | | | |

## 2 回目（2026-12-23）

- 対象: 1 回目の後の修正差分（`git diff 45f396efbcb43b76b69710501adf2d79c765486c 4896bb681ea9e858cd5396ddc406f30df8992565`、10 ファイル）と 1 回目の `R1-1`〜`R1-6`
- レビュー役: security-reviewer（pro）、typescript-reviewer（flash）
- 件数: CRITICAL 0 / HIGH 0 / MEDIUM 0 / LOW 2（`R1-1`〜`R1-6` すべて解決済みを確認、typescript-reviewer 0 件、security-reviewer 新規 LOW 2 件）

| ID | 重大度 | 指摘元 | 場所 | 指摘 | 修正案 | 判断 | 状態 | 対応 |
|---|---|---|---|---|---|---|---|---|
| R2-1 | LOW | security-reviewer | `app/src/utils/logger.ts:67` | `eventId` が `EVENT_ID` 一致時に生値を返すため、`xoxb-`・`AIza` 等が誤って渡された場合に `maskText` が通らない | `EVENT_ID.test(value) ? maskText(value) : INVALID` にする | | | |
| R2-2 | LOW | security-reviewer | `app/src/utils/oidc-auth.ts:46-52,65-70` | `verifyWithTimeout` 超過後も `gaxios` 既定リトライがバックグラウンドで最大 15.6 秒ほど継続し得る | `transporterOptions` に `retryConfig: { retry: 0, noResponseRetries: 0 }` を追加する | | | |
