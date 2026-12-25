# レビュー記録: 承認から送信まで（phase 5）スライス 2

- 計画: docs/PRPs/plans/phase-5-approval-send.plan.md
- レポート: docs/PRPs/reports/phase-5-approval-send-report.md
- ブランチ: feat/phase-5-s2
- スライス: 2 / 11

## 1 回目（2026-12-25）

- 対象: 未 commit の全変更（本番コード 713 行追加・52 行削除・17 ファイル）。チェックポイントはレポートのスライス 2 の節
- レビュー役: code-reviewer（sonnet）、typescript-reviewer（sonnet）、security-reviewer（sonnet）
- 件数: CRITICAL 0 / HIGH 0 / MEDIUM 2 / LOW 11（重複をまとめた後）
- 修正前: fbe377ed744dd1985d95315cfc14e3a6cd2d1461

| ID | 重大度 | 場所 | 指摘 | 修正案 | 判断 | 状態 | 対応 |
|---|---|---|---|---|---|---|---|
| R1-1 | MEDIUM | `app/src/handlers/internal-decision.ts:12-33`、`app/src/domain/slack-interaction.ts:9-10` | （ts・code）依頼 ID・ユーザー ID・`ts` の形が、受け口側と本体側に二重に書かれている。片方だけ直すと、受け口は通すのに本体が捨て、押した人に返事が出ない | `slack-interaction.ts` から正規表現を export し、依頼 ID は `isValidEventId` を使う。同じ値を両方の検査に通すテストを足す | 直す | fixed | `slack-interaction.ts` が `SLACK_USER_ID_PATTERN`・`SLACK_TS_PATTERN` を export し、`internal-decision.ts` が使う（依頼 ID は `isValidEventId`）。41 件の値を両方の検査に通して一致を確かめるテストを足した |
| R1-2 | MEDIUM | `app/src/services/decision-service.ts:115,155` | （ts）`checkRequest` が「返した結果」と「文書」の union を返し、`'httpStatus' in checked` で見分ける。文書に同名の項目が増えると、型検査を通ったまま分岐が変わる。常に 200 の `httpStatus` も要らない | 判別用の `kind` を持たせ、返事は `handleDecision` で 1 回だけ出す。200 はハンドラが決める | 直す | fixed | `decision-service.ts`：`checkRequest` を `kind` の union にし、返事は `handleDecision` で 1 回だけ。戻り値は理由だけで、200 は `internal-decision.ts` が決める |
| R1-3 | LOW | `app/src/domain/slack-interaction.ts:71-92`、`app/src/receiver/server.ts` | （security）許可したチャンネルの承認・拒否のボタンでも、項目の形が想定と違うと INFO だけで消える。Slack の形が変わると、すべての操作が、返事も警告もなく消える | 別の種類の操作と分け、別の `outcome` で残す | 直す（ERROR にする。警告が届くのは ERROR からのため。知らない `action_id`・別のチャンネル・別の種類は INFO のまま） | fixed | `slack-interaction.ts` に `malformed`（`problems` は固定の名前）を足し、`server.ts` が `slack.interaction_malformed` を ERROR で残して 200（投入しない）。値・コードが出ないことをテストで固定した |
| R1-4 | LOW | `app/src/services/decision-store.ts:55-56`、`app/src/services/decision-service.ts:118-125` | （code）契約に合わない文書の、どの項目が合わないかが残らない。デプロイ前の文書と、契約の食い違いの不具合を区別できない | 合わない項目のパスだけ（値は含めない）を `problems` に出す | 直す | fixed | `decision-store.ts` の `invalid` に zod のパス（重複なし・20 件まで）を持たせ、`decision-service.ts` が `decision.invalid_request` の `problems` に出す。ロガーの長さの制限はテストで固定した |
| R1-5 | LOW | `app/src/config/receiver-env.ts:16`、`infra/modules/gcp-app/{identities.tf:20,receiver.tf:66,service.tf:102}` | （security・code）「受け口のアカウントは `prepare` だけ」というコメントが古い。今は `decision` も呼べる | コメントを直す | 直す（`receiver-env.ts` だけ。infra の 3 か所は、infra だけの PR にするスライス 4 で直す。レポートの引き継ぎに書く） | fixed | `receiver-env.ts` のコメントを `prepare` と `decision` に直した。infra の 3 か所はスライス 4（レポートの引き継ぎに記載） |
| R1-6 | LOW | `app/src/index.ts:82-105` | （code）本体の組み立てが、どのテストにも通っていない（型検査だけ） | 組み立てを関数に出し、受け口と同じ形のテストを足す | 直さない：前からの構成で、このスライスの結線は `dev` でボタンを押して確かめる | open | |
| R1-7 | LOW | `app/src/services/decision-service.ts:138` | （code）チャンネルが違うときに、別のチャンネルのスレッドの `ts` で返事を出す（Slack の応答は未確認） | そのときは `threadTs` を渡さない | 直す | fixed | `decision-service.ts`：`channel_mismatch` のときは `threadTs` を渡さない。先にテストで確かめた |
| R1-8 | LOW | `app/src/domain/approval-code.ts:40` | （ts）ハッシュの計算が `hashApprovalCode` と二重 | `hashApprovalCode` を使う | 直す | fixed | `approval-code.ts`：`hashApprovalCode` を使う |
| R1-9 | LOW | `app/src/domain/slack-interaction.ts:87-94` | （ts）`as keyof typeof ACTIONS` の断定 | 型ガードにする | 直す | fixed | `slack-interaction.ts`：型ガード `isDecisionActionId` にした |
| R1-10 | LOW | `app/tests/services/decision-service.test.ts` | （ts）テスト名が「状態を変えない」と言うが、確かめているのは読み取りの回数だけ | 名前を内容に合わせる | 直す | fixed | テスト名を `reads the request exactly once, by its id` にした |
| R1-11 | LOW | `app/src/services/decision-store.ts:45` | （ts）読み取りの制限時間の名前が `transactionTimeoutMs` | 改名する | 直さない：スライス 3 で、同じストアがトランザクションにも使う | open | |
| R1-12 | LOW | `app/src/services/slack-poster.ts`（`postEphemeral`） | （ts）`ok` の判定が `postThreadMessage` と二重 | 小さい関数にまとめる | 直さない：3 行の重複で、エラーの文が違う | open | |
| R1-13 | LOW | `app/src/receiver/server.ts`（`readSignedBody`） | （ts）`Buffer` か応答かを `Buffer.isBuffer` で見分ける | 判別用の項目を持たせる | 直さない：型の絞り込みが正しく働き、好みの範囲（レビュー役も同じ見方） | open | |

指摘ではない、後のスライスへの注意（security・code）：

- `decision` のタスクには名前がなく、同じ操作が複数回届く。スライス 3・5 の確定は、トランザクションの中で ①〜⑤ をやり直し、`PENDING` からの 1 回だけ通す。
- 承認コードは `decision` のタスクの本文に入る。キューのログは全件残すので、コードが出ていないことを、スライス 11 で確かめる（スライス 6 の確認では、キューのログに本文の項目はなかった）。

## 2 回目（2026-12-25）

- 対象: 1 回目の後の修正の差分（`git diff fbe377ed744dd1985d95315cfc14e3a6cd2d1461 407046d0883c0cfe6414b14ea4d4200bf8660162`）と、`fixed` にした 9 件
- レビュー役: typescript-reviewer（sonnet）、security-reviewer（sonnet）、code-reviewer（sonnet）
- 件数: CRITICAL 0 / HIGH 0 / MEDIUM 0 / LOW 2
- 1 回目の `直す` の 9 件（R1-1〜R1-5・R1-7〜R1-10）は、すべて直ったと確かめた（R1-5 は `receiver-env.ts` の分。infra の 3 か所はスライス 4）

| ID | 重大度 | 場所 | 指摘 | 修正案 | 判断 | 状態 | 対応 |
|---|---|---|---|---|---|---|---|
| R2-1 | LOW | `app/src/config/env.ts:127` | （security）R1-5 と同じ古いコメントが、本体の設定にも残っている | 「`prepare` と `decision`」に直す | 直す | fixed | コメントを直した（1 行だけなので、メインのセッションが直した） |
| R2-2 | LOW | `app/src/domain/slack-interaction.ts:105` | （ts）`problems` を作る検査と、型を絞り込むための検査が重なる。片方だけ変えると、`problems` が空の `malformed` ができうる | 1 回の検査から両方を作る | 直さない：今は起きず、起きても承認は通らない（投入せず ERROR で残る） | open | |

CRITICAL・HIGH の `open` は 0 件なので、レビューを終える。
