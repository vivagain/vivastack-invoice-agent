# レビュー記録: Phase 4 依頼からプレビューまで（phase 4）

- 計画: `docs/PRPs/plans/phase-4-request-preview.plan.md`
- レポート: `docs/PRPs/reports/phase-4-request-preview-report.md`
- ブランチ: `feat/phase-4-s5`
- スライス: 5 / 7

## 1 回目（2026-12-24）

- 対象: 未 commit の全変更（18 ファイル、本番コード +1,192 / -13 行・8 ファイル、`app/pnpm-lock.yaml` 除く）。タスクごとのチェックポイントはレポートのスライス 5 の節（サンドボックス制約により未取得）
- レビュー役: `code-reviewer`（flash）、`typescript-reviewer`（flash）、`security-reviewer`（pro）
- 件数: CRITICAL 0 / HIGH 1 / MEDIUM 4 / LOW 5
- 修正前: `229f42e26622efb69ac27f4e105cc2ad3ed4273d`

| ID | 重大度 | 場所 | 指摘 | 修正案 | 判断 | 状態 | 対応 |
|---|---|---|---|---|---|---|---|
| R1-1 | HIGH | `app/src/services/prepare-service.ts:224-273,322-369,453-478` | （typescript, code, security）`postOnceAndFinish` 内で `markPostAttempted` 成功後の Firestore 操作（`markPrepareDone`・`markPostUnknown`・`clearPostAttempted`）が `try/catch` 未保護のため、一時的な Firestore エラーが `handlePrepareTask` の外側 `catch`（`phase: 'before_post'`、`postAttemptedInRun = false` 固定）へ漏れ、誤った HTTP 503 再試行・`POST_UNKNOWN` 誤遷移・`LeaseLostError` を起こす。`sendErrorNotice` でも投稿と `markPrepareDone` が同一 `try` 内 | `postOnceAndFinish` 内の `clearPostAttempted`・`markPostUnknown`・`markPrepareDone` を個別の `try/catch` で保護し、`postAttempted: true` 確定後の Firestore 失敗は `releasePrepareForRetry`・`sendErrorNotice`・HTTP 503 に落とさず `ERROR` ログ + HTTP 200 で停止する。`sendErrorNotice` も投稿と `markPrepareDone` の `try/catch` を分離し、未使用の `postAttemptedInRun` 引数を整理する | 直す | fixed | `app/src/services/prepare-service.ts`: `postOnceAndFinish` の `clearPostAttempted`/`markPostUnknown`/`markPrepareDone` を個別 `try/catch` 化し `ERROR` (`component: 'firestore'`) + HTTP 200 で停止、`sendErrorNotice` の投稿/DB更新 `try/catch` 分離と `postAttemptedInRun` 削除（`prepare-service.test.ts` に再現テスト追加） |
| R1-2 | MEDIUM | `app/src/services/gemini.ts:17-23,77-87` | （security）`sanitizeForGemini` が不可視/制御/bidi 文字除去と NFKC 正規化を行わないため、全角 `＠`（`taro＠example.com`）やゼロ幅/全角山括弧（`</request\u200B_text>`, `＜/request_text＞`）がメールマスク・タグ無害化をすり抜ける（NFR-03） | `sanitizeForGemini` 先頭で改行・タブ以外（`\p{Cf}` / `\p{Cc}`・`U+034F`・`U+180E`・異体字セレクタ含む）を除去し `.normalize('NFKC')` を適用してからメンション除去・メールマスク・タグ無害化を実行し回帰テストを追加する | 直す | fixed | `app/src/services/gemini.ts`: `INVISIBLE_OR_CONTROL_RE` で改行・タブ以外の `\p{Cc}`/`\p{Cf}`/`U+034F`/`U+180E`/異体字セレクタを除去し `.normalize('NFKC')` を適用（`gemini.test.ts` に全角 `＠`/`＜`/`＞`/ゼロ幅文字混入テスト追加） |
| R1-3 | MEDIUM | `app/src/services/prepare-service.ts:89-104` | （typescript, security）`readHttpStatus` の `error.cause` 再帰に深さ上限・循環参照ガードがなく、循環 `cause` で `RangeError: Maximum call stack size exceeded` になる | `MAX_CAUSE_DEPTH = 3`（および訪問済み `Set` または深さ上限）を導入し上限超過時は `undefined` を返す | 直す | fixed | `app/src/services/prepare-service.ts`: `readHttpStatus` に `MAX_CAUSE_DEPTH = 3` と訪問済み `Set<object>` ガードを追加（`prepare-service.test.ts` に循環・深さ超過テスト追加） |
| R1-4 | MEDIUM | `app/src/services/firestore.ts:290-321` | （code, typescript, security）`claimPrepare` で `postAttempted === true` が有効リース中 `RUNNING` より先に評価され並行配信時に処理中ワーカーのリースを破壊する。また未知/破損 `prepareState`・非 boolean `postAttempted`・`prepareLeaseUntil` 欠落 `RUNNING` に対しフェイルオープンする | 有効リース中 `RUNNING`（`toMillis(prepareLeaseUntil) !== undefined && isLeaseActive(...)`）の判定を `postAttempted === true` より前に移動し、再取得許可を `undefined \| 'RETRYABLE_FAILED' \| 期限切れ 'RUNNING'`（`postAttempted` が `undefined` または `false`）に限定して未知・破損状態はフェイルクローズする | 直す | fixed | `app/src/services/firestore.ts`: `claimPrepare` で有効リース中 `RUNNING` 判定を `postAttempted === true` より前へ移動し、再取得許可条件を限定して未知/破損状態を `already_handled` でフェイルクローズ（`firestore.test.ts` に再現テスト追加） |
| R1-5 | MEDIUM | `app/src/services/prepare-service.ts:294-302` | （typescript）`handleRetryableError` で `releasePrepareForRetry` が `LeaseLostError` 以外のエラーを投げた場合に再送出され未捕捉 HTTP 500 になる | `LeaseLostError` 以外の失敗も `catch` で `logger.warn`/`error`（`component: 'firestore'`）を記録し HTTP 503 `{ status: 'retryable_error' }` を返す | 直す | fixed | `app/src/services/prepare-service.ts`: `handleRetryableError` で `releasePrepareForRetry` の一般例外を `catch` し `logger.error('prepare.release_retry_failed', { component: 'firestore', ... })` 記録後に HTTP 503 を返却（`prepare-service.test.ts` にテスト追加） |
| R1-6 | LOW | `app/src/services/prepare-service.ts:130-142,334-348`, `app/src/services/slack-poster.ts:96-102,122-125` | （security）`slack_post` の `definite_slack_reject` に HTTP `404` が含まれ、`slack-poster.ts` が `response.ok !== true`（欠落/非 boolean）を成功扱いする。`WebClient` に `allowAbsoluteUrls: false` が未指定 | `slack_post` の `definite_slack_reject` HTTP ステータスを `400/401/403/429` に限定し、`slack-poster.ts` で `response.ok !== true` は曖昧エラー、`allowAbsoluteUrls: false` を明示する | 直す | fixed | `app/src/services/prepare-service.ts`: `SLACK_TERMINAL_HTTP_STATUSES`（`400/401/403`）分離により `404` を `ambiguous_post` 扱い。`app/src/services/slack-poster.ts`: `allowAbsoluteUrls: false` 明示および `response.ok !== true` で汎用 `Error` 送出 |
| R1-7 | LOW | `app/src/services/sheets.ts:72`, `app/src/services/prepare-service.ts:83` | （typescript）回避可能な `as` キャスト（`indices` および `(target as Record<string, unknown>)[key]`）が残っている | `sheets.ts:72` をオブジェクトリテラル組み立て、`prepare-service.ts:83` を `Reflect.get(target, key)` にして `as` を除去する | 直す | fixed | `app/src/services/sheets.ts`: `requireHeaderIndex` によるオブジェクトリテラル組み立てで `as` 除去。`app/src/services/prepare-service.ts`: `readProp` を `Reflect.get(target, key)` へ置換 |
| R1-8 | LOW | `app/tests/services/prepare-service.test.ts:306-329` 他 | （typescript, code, security）テスト名 `'without calling Gemini/Sheets'` とアサーション（Gemini 1 回呼出）の不一致、およびエラー経路・`!snap.exists` のテスト不足 | テスト名を `'without calling Sheets'` に修正し、`markPrepareDone`/`markPostUnknown`/`clearPostAttempted` 失敗、`definite_slack_reject` 非リトライ、`releasePrepareForRetry` の `LeaseLostError`/一般失敗、`!snap.exists` のテストを追加する | 直す | fixed | `app/tests/services/prepare-service.test.ts` / `app/tests/services/firestore.test.ts`: テスト名修正とエラー経路・`!snap.exists` の各単体テストを追加 |
| R1-9 | LOW | `app/src/services/{gemini,sheets,slack-poster,prepare-service}.ts` | （typescript）一部公開関数・メソッドの `@throws` JSDoc が省略されている | `AGENTS.md` に従い `@throws` JSDoc を補完する | 直す | fixed | `app/src/services/{gemini,sheets,slack-poster,prepare-service}.ts`: 公開関数・インターフェースメソッドの `@throws` JSDoc を補完 |
| R1-10 | LOW | `app/src/services/{prepare-service,sheets,gemini}.ts` | （security）`before_post` 4xx の `component`、`sheets.ts` の不可視文字のみ `customerId`、`z.toJSONSchema()` の実 API 互換性確認（スライス 7 引き継ぎ） | `z.toJSONSchema()` 実 API 互換性はスライス 7 引き継ぎとしてレポートに記録する | | open | |

## 2 回目（2026-12-24）

- 対象: 1 回目の後の修正の差分（`git diff 229f42e26622efb69ac27f4e105cc2ad3ed4273d b452a5b29d9ee9045ddf3e4892c0c647634f29c4`）と、1 回目の指摘（`R1-1`〜`R1-9`）
- レビュー役: `security-reviewer`（pro）、`typescript-reviewer`（flash）、`code-reviewer`（flash）
- 結果: 1 回目の担当指摘（`R1-1`〜`R1-9`）はすべて `resolved` を確認。新規指摘は CRITICAL 0 / HIGH 0 / MEDIUM 0 / LOW 3。

| ID | 重大度 | 場所 | 指摘 | 修正案 | 判断 | 状態 | 対応 |
|---|---|---|---|---|---|---|---|
| R2-1 | LOW | `app/src/services/firestore.ts:69-82` | （typescript）`PrepareStore` 各メソッドの JSDoc に `@param`/`@returns`/`@throws` 契約が省略されている | 必要に応じ `PrepareStore` の詳細 JSDoc を補完する | | open | |
| R2-2 | LOW | `app/src/services/firestore.ts:121` | （security）既存 `toMillis` の `value instanceof Date` で `Number.isFinite` 未検査のため、不正 `Date(NaN)` で `canReclaim` が通過し得る（実 Firestore は `Timestamp` を返すため実害低） | `const ms = value.getTime(); return Number.isFinite(ms) ? ms : undefined;` に揃える | | open | |
| R2-3 | LOW | `app/src/services/prepare-service.ts:431-438` | （security）`postThreadMessage` 成功後に `markPrepareDone` が `LeaseLostError` を投げた場合の `outcome` が `'terminal_failed'` になっている（HTTP 200・`postAttempted: true` 維持で二重投稿は防止済み） | 運用検知の実態に合わせて `outcome: 'post_unknown'` を検討する | | open | |
