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
