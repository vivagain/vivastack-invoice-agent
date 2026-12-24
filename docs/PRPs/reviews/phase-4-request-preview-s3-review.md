# レビュー記録: 依頼からプレビューまで（phase 4）

- 計画: `docs/PRPs/plans/phase-4-request-preview.plan.md`
- レポート: `docs/PRPs/reports/phase-4-request-preview-report.md`
- ブランチ: `feat/phase-4-s3`
- スライス: 3 / 7

## 1 回目（2026-12-24）

- 対象: 未 commit の全変更（14 ファイル、本番コード追加 551 行・削除 15 行・8 ファイル）。タスクごとのチェックポイントはレポートのスライス 3 の節
- レビュー役: `code-reviewer`（flash）、`typescript-reviewer`（flash）、`security-reviewer`（pro）
- 件数: CRITICAL 0 / HIGH 1 / MEDIUM 5 / LOW 4（誤指摘除外: `typescript-reviewer` #1 の `Promise.race` 遅延 reject による `unhandledRejection` は Node 26 実測で発生しないことを確認し除外。`Dockerfile` のベースイメージダイジェスト固定は既存構成のため本スライス対象外）
- 修正前: `83246edc70e12e9b87a70c689ec88896ecdaa062`

| ID | 重大度 | 場所 | 指摘 | 修正案 | 判断 | 状態 | 対応 |
|---|---|---|---|---|---|---|---|
| R1-1 | HIGH | `app/.dockerignore:1-5`, `app/Dockerfile:4` | `security-reviewer` #1: `Dockerfile` が `pnpm-workspace.yaml` を `COPY` するのに `.dockerignore` で許可されておらず `docker build` が必ず失敗する | `app/.dockerignore` に `!pnpm-workspace.yaml` を追加する | 直す | fixed | `app/.dockerignore`: `!pnpm-workspace.yaml` を追加 |
| R1-2 | MEDIUM | `app/src/handlers/slack-events.ts:127-137` | `security-reviewer` #2: `ExpressReceiver` の `bodyLimit` が未指定（既定 4 MB）で、未認証リクエストによるメモリ圧迫リスクがある | `ExpressReceiver` に `bodyLimit: '64kb'`（または `'128kb'`）を明示し、上限超過で 413 となる結合テストを追加する | 直す | fixed | `app/src/handlers/slack-events.ts`: `bodyLimit: '64kb'` を設定し 413 結合テストを追加 |
| R1-3 | MEDIUM | `app/src/services/firestore.ts:31-33, 58-125` | `security-reviewer` #3: `db.runTransaction` に `maxAttempts`・タイムアウトがなく、一時障害時に 3 秒を超えてハングしうる | `runTransaction` に `{ maxAttempts: 2 }` とアプリ側タイムアウト（既定 2000ms）を設定し、タイムアウト時のテストを追加する | 直す | fixed | `app/src/services/firestore.ts`: `maxAttempts: 2` と `runTransactionWithTimeout`（既定 2000ms、`finally` で `clearTimeout`）を追加 |
| R1-4 | MEDIUM | `app/src/handlers/slack-events.ts:94-96` | `typescript-reviewer` #2: Bolt が非コード付きエラーを `UnknownError`（`.original`）にラップし `slack.process_error` から元のエラー種別・スタックが欠落する。`EnqueueTaskError` も文字列比較になっている | `EnqueueTaskError` をモジュール上部へ移して `instanceof` に揃え、`slack.process_error` では `'original' in args.error` をほどいて `error` に渡す | 直す | fixed | `app/src/handlers/slack-events.ts`: `EnqueueTaskError` を上部へ移動し `instanceof` 判定と `unwrapBoltError` を導入 |
| R1-5 | MEDIUM | `app/src/handlers/slack-events.ts:107-254` | `typescript-reviewer` #3 / `security-reviewer` #5: `app_mention` ハンドラが約 107 行と肥大化し、二重 `as` キャスト・非文字列 `thread_ts` の暗黙フォールバック・空文字 `bot_id`/`subtype` 通過がある | `parseAppMentionEvent` 等に分割し、二重 `as` を排除、`thread_ts !== undefined && (typeof !== 'string' \|\| !SLACK_TS_PATTERN.test(...))` と `bot_id !== undefined` / `subtype !== undefined` で判定する | 直す | fixed | `app/src/handlers/slack-events.ts`: `parseAppMentionEvent`/`handleAppMention` へ分割し二重 `as` 排除・厳密判定へ変更 |
| R1-6 | MEDIUM | `app/src/index.ts:75-77` | `typescript-reviewer` #4: `SIGTERM` 時の `Promise.allSettled([eventStore.close(), taskEnqueuer.close()])` の reject がログに残らない | `rejected` 結果を `logger.error('server.close_failed', { error: result.reason })` で記録する | 直す | fixed | `app/src/index.ts`: `closeResources` を抽出し `rejected` 時に `logger.error('server.close_failed', { error: result.reason })` を記録 |
| R1-7 | LOW | `app/src/handlers/slack-events.ts:127-137` | `security-reviewer` #4: `@slack/bolt` の署名検証は未来タイムスタンプ上限・非負整数文字列・`v0=<64hex>` 形式を検査しない | `router` 先頭で `x-slack-request-timestamp`（`/^\d{1,12}$/` かつ `±300` 秒以内）と `x-slack-signature`（`/^v0=[0-9a-f]{64}$/`）を事前検証し、不一致時は 401 `{ error: 'unauthorized' }` を返す | 直す | fixed | `app/src/handlers/slack-events.ts`: `hasValidSlackSignatureHeaders` と `router.post` 前置ミドルウェアで 401 拒否（単体・結合テスト追加） |
| R1-8 | LOW | `app/src/services/firestore.ts:68-86` | `security-reviewer` #6: `postAttempted === true` および未知 `status` がフェイルクローズでない | `data.postAttempted === true` や未知 `status`（`ENQUEUED`/`ENQUEUING`/`FAILED` 以外）を `already_handled` として拒否する | 直す | fixed | `app/src/services/firestore.ts`: `postAttempted === true` および未知 `status` で `already_handled` を返すよう修正 |
| R1-9 | LOW | `app/src/handlers/slack-events.ts:235-248` | `security-reviewer` #7: `markEventEnqueued` が `false` を返しても警告がなく、例外後も `slack.enqueued` が出てログが矛盾する | `false` 時にも `WARN slack.enqueue_mark_failed` を出し、失敗分岐では `slack.enqueued` を出さずに `return` する | 直す | fixed | `app/src/handlers/slack-events.ts`: `marked === false` 時も `slack.enqueue_mark_failed` 警告を出し失敗分岐で `return` |
| R1-10 | LOW | `app/src/handlers/slack-events.ts:68-78, 139-145`, `app/src/services/firestore.ts:43-53, 68, 108`, `app/src/services/tasks.ts:43` | `security-reviewer` #8/#9 / `typescript-reviewer` #5: 空応答 5xx が `bad_request` になる、`App` の未使用 `convoStore` が有効、`DocumentData` 経由の `any` 伝播と不要な `as` キャスト | `>= 500` を `'internal_error'`・`413` を `'payload_too_large'`（または既存方針整合）に整理し、`convoStore: false` を指定、`Record<string, unknown>` 明示と `in` 絞り込みに置き換える | 直す | fixed | `slack-events.ts`: `emptyErrorCode`・`convoStore: false`、`firestore.ts`/`tasks.ts`: `Record<string, unknown>` 明示と `in` 絞り込みで `as` 排除 |

## 2 回目（2026-12-24）

- 対象: 1 回目の後の修正差分（`git diff 83246edc70e12e9b87a70c689ec88896ecdaa062 18e7eefb269e8b1d15f0fcf3bb0e1b57fb7da108`、9 ファイル）と 1 回目の指摘 `R1-1`〜`R1-10`
- レビュー役: `typescript-reviewer`（flash）、`security-reviewer`（pro）
- 件数: CRITICAL 0 / HIGH 0 / MEDIUM 0 / LOW 1（1 回目指摘 `R1-1`〜`R1-10` はすべて resolved）

| ID | 重大度 | 場所 | 指摘 | 修正案 | 判断 | 状態 | 対応 |
|---|---|---|---|---|---|---|---|
| R2-1 | LOW | `app/src/services/firestore.ts:56-72, 87-121` | `security-reviewer`: `Promise.race` タイムアウト後に `runTransaction` コールバックが継続し、遅延完了時に放棄済みリースが書き込まれうる（権限侵害・二重投稿は起きないが 503 再送遅延の可能性） | `runTransactionWithTimeout` で `timedOut` フラグを渡し、`tx.get(ref)` 直後にチェックして中断する | | open | |
