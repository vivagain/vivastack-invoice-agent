# レビュー記録: 承認から送信まで（phase 5）スライス 3

- 計画: docs/PRPs/plans/phase-5-approval-send.plan.md
- レポート: docs/PRPs/reports/phase-5-approval-send-report.md
- ブランチ: feat/phase-5-s3
- スライス: 3 / 11

## 1 回目（2026-12-25）

- 対象: 未 commit の全変更（本番コード 475 行追加・131 行削除・7 ファイル）。チェックポイントはレポートのスライス 3 の節
- レビュー役: code-reviewer（sonnet）、typescript-reviewer（sonnet）、security-reviewer（sonnet）
- 件数: CRITICAL 0 / HIGH 0 / MEDIUM 3 / LOW 12（重複をまとめた後）
- 修正前: ae2f26fbfeccaa0349b7299abcd907c39247e730

| ID | 重大度 | 場所 | 指摘 | 修正案 | 判断 | 状態 | 対応 |
|---|---|---|---|---|---|---|---|
| R1-1 | MEDIUM | `app/src/services/decision-store.ts`（`confirmRejection`）、`app/src/services/decision-examination.ts` | （security）`examine` が `proceed` を返せば、操作の種類を見ずに `REJECTED` を書く。`proceed` は承認でも拒否でも同じ形なので、スライス 5 で分岐を組み替えると、承認を拒否として保存する余地がある（今は、サービスの分岐だけが歯止め） | `proceed` に操作の種類を持たせ、ストアが `reject` 以外なら書かずに例外にする | 直す | fixed | `decision-examination.ts` の `proceed` に `action` を足し、`decision-store.ts` の `confirmRejection` は `reject` 以外なら書かずに例外にした。テスト追加（`decision-store.test.ts`） |
| R1-2 | MEDIUM | `app/src/services/decision-service.ts`（`showRejection`） | （ts）`chat.update` の恒久的な拒否も、一時的な失敗と同じ 503 にする。再試行が尽きるとボタンが残り、`notifiedAt` は空のまま | 尽きたときの扱いを書くか、恒久的な失敗は 200 で終える | 直さない：再試行は 5 回で止まり（`infra/modules/gcp-app/main.tf:111`）、1 回目の 503 から既存の警告が届く。200 で終えると気づけなくなる。残ったボタンを押しても「拒否済みです」と返り、本人が押し直せば表示をやり直す。尽きた分は Phase 6 が補う（計画の「失敗ごとの、残る状態と再開」） | open | |
| R1-3 | MEDIUM | `app/tests/services/decision-service-reject.test.ts:337` | （ts）「項目ができる前の文書」のテストが `notifiedAt: null` を入れ直していて、項目のない文書を確かめていない。実質の検証は `decision-reject-flow.test.ts:259-277` にある | 消す | 直す | fixed | `decision-service-reject.test.ts` の該当テストを消した |
| R1-4 | LOW | `app/tests/services/decision-reject-flow.test.ts:191` | （ts）テスト名は「承認のコードでは拒否にできない」だが、拒否のコードを送っている | 承認のコードで `reject` を送るテストにする | 直す（承認のコードで拒否できないことは、守る必要のある動作） | fixed | `decision-reject-flow.test.ts`：承認のコードで `reject` を送るテストに直し、`SENT` への割り込みのテストは別に残した |
| R1-5 | LOW | `app/tests/services/decision-service-reject.test.ts:177` | （ts）テスト名は「Drive・Gmail に依存しない」だが、`confirmRejection` の引数のキーを見るだけ | 名前を内容に合わせる | 直す | fixed | `decision-service-reject.test.ts`：テスト名を内容に合わせた |
| R1-6 | LOW | `app/src/services/decision-examination.ts:5-7`、`app/src/services/decision-store.ts:35` | （ts）JSDoc は「ストアが同じ規則を使う」と言うが、実際はサービスが渡す。`{@link examineDecision}` は import がなく解決できない | 文を直す | 直す | fixed | `decision-examination.ts`・`decision-store.ts` の JSDoc を、サービスが `examine` を渡す形に直し、`{@link}` をやめた |
| R1-7 | LOW | `app/src/services/decision-store.ts:45-49` と実装 | （ts）`confirmRejection` の引数の型が 2 か所にある | `ConfirmRejectionParams` に切り出す | 直す | fixed | `decision-store.ts`：`ConfirmRejectionParams` に切り出した |
| R1-8 | LOW | `app/tests/fake-firestore.ts` | （ts・code）トランザクションの関数が 2 回呼ばれる場合を、どのテストも通っていない | 関数を 2 回呼び、1 回目の書き込みを捨てる代役を足し、確定が 1 回分と同じになることを確かめる | 直す | fixed | `fake-firestore.ts` に `replayTransactions`・`betweenReplays` を足し、`decision-store.test.ts` で確かめた |
| R1-9 | LOW | `app/src/services/firestore.ts`（`runTransactionWithTimeout`） | （ts）時間切れで例外を返した後に、裏で確定することがある。JSDoc にない | JSDoc に書く | 直す | fixed | `firestore.ts`：`runTransactionWithTimeout` の JSDoc に書いた |
| R1-10 | LOW | `app/tests/services/decision-reject-flow.test.ts:102` | （code）import に `send` を含めないというテストが、スライス 5 で送信のタスクの投入を足すと落ちる。引き継ぎにない | 引き継ぎに書く | 直す（レポートの引き継ぎに足す） | fixed | レポートのスライス 3 の引き継ぎに足した |
| R1-11 | LOW | `app/src/services/firestore.ts`（`approvedBy`） | （security）`REJECTED` の文書では、`approvedBy` が拒否した人を指す。状態を見ずに読むと、拒否した人を承認者として扱う | 契約のコメントに書くか、別の項目にする | 直す（コメントだけ。項目の意味は計画の Task 7 で決めたもの） | fixed | `firestore.ts`：`ApprovalRequestSchema` の JSDoc に `approvedBy` の意味を書いた |
| R1-12 | LOW | `app/src/services/decision-examination.ts`（`isRedisplayOfRejection`） | （security）再試行が尽きた後、表示を直せるのは拒否した本人だけ | ほかの承認者にも広げるか、Phase 6 の受入に入れる | 直さない：計画の Task 7 で決めた条件。誤送付にはならず、Phase 6 が補う | open | |
| R1-13 | LOW | `app/src/services/slack-poster.ts`（`updateMessage`） | （code）`chat.update` の拒否でも、エラーの文が `chat.postMessage` のまま | メソッド名を持てるエラーにする | 直さない：動作は変わらない。ログのイベント名（`decision.display_failed`）で区別できる | open | |
| R1-14 | LOW | `app/src/domain/preview-formatter.ts`（`buildRejectedMessage`） | （security）ファイル名の `*`・`_` や URL が、書式やリンクとして効きうる（Slack の動作は未確認） | コードの書式で囲むなど | 直さない：元のプレビューと同じ扱いで、メンションは作れない。ファイル名は自社の Drive のもの | open | |
| R1-15 | LOW | `app/src/services/decision-service.ts`（`handleDecision`） | （ts）承認の経路に、`redisplay` を除く型の絞り込みがない | スライス 5 で整理する | 直さない：スライス 5 で、承認の分岐を書き換えるときに整理する | open | |

security-reviewer の「拒否が `send_logs` に残らない」は、計画どおり（スライス 6）の注記なので、表に入れない。

## 2 回目（2026-12-25）

- 対象: 1 回目の後の修正の差分（`git diff ae2f26fbfeccaa0349b7299abcd907c39247e730 75055506492bc15320fc84a5ab34cc2828cb2fbe`）と、1 回目の指摘
- レビュー役: code-reviewer（sonnet）、typescript-reviewer（sonnet）、security-reviewer（sonnet）
- 件数: CRITICAL 0 / HIGH 0 / MEDIUM 0 / LOW 1
- 1 回目の `直す` の 10 件は、すべて直ったことを確かめた。直さない MEDIUM（R1-2）の理由も、コードの事実と合っている

| ID | 重大度 | 場所 | 指摘 | 修正案 | 判断 | 状態 | 対応 |
|---|---|---|---|---|---|---|---|
| R2-1 | LOW | `app/src/services/decision-store.ts`（`confirmRejection`） | （security）歯止めは、`examine` が返した `action` を信じている。別の `examine` が違う操作を `reject` と印づけて返せば通る（今のサービスは `payload.action` をそのまま渡すので、起きない） | `examine` の型を拒否用に狭める | 直さない：今は起きない。スライス 5 で承認の確定を足すときに見直す（レポートの引き継ぎに書いた） | open | |

CRITICAL・HIGH の `open` は 0 件なので、レビューを終える。
