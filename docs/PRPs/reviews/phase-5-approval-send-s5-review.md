# レビュー記録: 承認から送信まで（phase 5・スライス 5）

- 計画: docs/PRPs/plans/phase-5-approval-send.plan.md
- レポート: docs/PRPs/reports/phase-5-approval-send-report.md
- ブランチ: feat/phase-5-s5
- スライス: 5 / 12

## 1 回目（2026-12-26）

- 対象: 未 commit の全変更（38 ファイル、本番コード +927 / -91 行・17 ファイル）。チェックポイントはレポートのスライス 5 の節
- レビュー役: typescript-reviewer（sonnet）、code-reviewer（sonnet）、security-reviewer（sonnet）
- 件数: CRITICAL 0 / HIGH 0 / MEDIUM 5 / LOW 8（重複と、小さい型の指摘はまとめた）
- 修正前: 2a91754fd57e22e6069ae4d9ddd5d987437b024a

| ID | 重大度 | 場所 | 指摘 | 修正案 | 判断 | 状態 | 対応 |
|---|---|---|---|---|---|---|---|
| R1-1 | MEDIUM | `app/src/services/decision-service.ts`（`startSending`）、`decision-examination.ts`（`isResumeOfApproval`） | （code）表示の更新が 1 回失敗すると、再試行の前に send が動いて `attempts` が 1 以上か `FAILED` になり、プレビューのボタンが残ったままになる。スレッドの知らせの順番も入れ替わりうる | 送信のタスクを作る前に表示を替える。`attempts` が 1 以上・`FAILED` の再試行のテストを足す | 直す：順番を「確定 → 表示 → 知らせ → 投入」にする。表示の失敗では投入を止めない（表示だけの失敗で、送信とロックが止まったままになるため）。投入の後にもう 1 回だけ試し、だめなら警告を残して 200 で終える | fixed | `decision-service.ts` `startSending`：確定 → 表示 → 知らせ → 投入の順に変更。表示の失敗では投入を止めず、投入後に 1 回だけ試し直し、2 回失敗なら `decision.display_failed`（WARNING）で `approve_confirmed`。503 は投入の失敗だけ。テスト足した（`decision-approve-flow.test.ts`） |
| R1-2 | MEDIUM | `app/src/services/decision-service.ts`（`startSending`） | （security）「承認で送信を始めます」の知らせは、タスクを新しく作れたときだけ出る。投入の応答が時間切れになると、知らせが出ないまま終わる。承認者が覚えのない承認に気づくための知らせ（計画の Q1）なので、抜けると困る | 再試行でも知らせを出す | 直す：知らせを投入の前に出し、`resume` でも出す（2 回出るほうが、出ないよりよい）。投稿そのものの失敗は、投入を止めず、ERROR で残す | fixed | `startSending`：知らせを投入の結果に依らず `proceed`・`resume` の両方で毎回出す（2 回出てよい）。知らせの失敗は投入を止めず `decision.notice_failed` を ERROR で残す。時間切れ後の重複でも出るテストを足した |
| R1-3 | MEDIUM | `app/src/services/decision-store.ts`（`unknown_owner`）、`decision-service.ts`、`infra/README.md` 12 | （code）持ち主の依頼がない・契約に合わないロックで承認が断られ続けても、WARNING だけで警告が鳴らず、片付けの手順もない | ログを ERROR にし、手順を足す | 直す | fixed | `decision-service.ts`：`unknown_owner` の `decision.locked` を ERROR に（`in_progress` は WARNING）。`infra/README.md` 12 に「持ち主の分からないロックの片付け」（ログの検索・1 つのトランザクションのスクリプト。持ち主の文書があれば消さずに止まる）を足した。スクリプトは偽の Firestore で通る場合・断る場合を確かめた |
| R1-4 | MEDIUM | `infra/README.md` 12 のスクリプト | （security）`startedAt` から 45 分たったことと、`send.phase` を、スクリプトが確かめない。依頼の取り違えで、再試行を待っている正常な依頼を `FAILED` にし、ロックを外せる | トランザクションの中で両方を確かめ、満たさなければ何も書かない | 直す：`CHECKING` 以外は必ず断る（スライス 8 以降が、手順と一緒に広げる）。45 分は、急ぐときだけ明示の指定で省けるようにする | fixed | `infra/README.md` 12 のスクリプト：トランザクションの中で `send.phase === 'CHECKING'`（必ず断る）と、`send.startedAt` から 45 分以上（`SKIP_AGE_CHECK=1` のときだけ省ける）を確かめ、満たさなければ何も書かずに例外。本文の説明も合わせた。偽の Firestore で、通る場合・断る場合を確かめた |
| R1-5 | MEDIUM | `app/src/services/send-service.ts`（`runClaimed`） | （ts）`retries_exhausted` の保存に失敗したときの `catch` が空で、2 つ目の失敗がどこにも残らない | ログに残す | 直す | fixed | `send-service.ts` `runClaimed`：空の `catch` をやめ、`send.fail_unsaved`（WARNING、`error` 付き）で残す。テストを足した |
| R1-6 | LOW | `app/src/services/send-service.ts`（`notifyFailure`）、`send-flow.test.ts` | （ts）コメントは「残りの分だけをやり直す」だが、`markNotified` だけが失敗しても投稿をやり直す。テスト名も中身と合わない | コメントとテスト名を直す | 直す（動きは変えない。計画のとおり 2 回出てよい） | fixed | `send-service.ts` `notifyFailure` のコメントと、`send-flow.test.ts` の `describe`・テスト名を、実際の動き（保存だけの失敗でも投稿をやり直す）に合わせた。動きは変えていない |
| R1-7 | LOW | `app/src/services/send-service.ts`（`UNKNOWN_FAILURE_TEXT`） | （security）手で片付けた依頼の知らせが「何も送られていません」と言い切る。スライス 8 以降では誤りになりうる | 言い切らない文にする | 直す | fixed | `send-service.ts`：`UNKNOWN_FAILURE_TEXT` を「送信は中止されました。詳しくは管理者に確かめてください。」にした。テストで「何も送られていません」を含まないことを確かめた |
| R1-8 | LOW | `send-store.ts`・`send-service.ts`・`decision-store.ts`・`decision-examination.ts`・`decision-service.ts` | （ts）型で守れるところのキャストと偽の既定値：`reason: string`、`failureTextOf` のキャスト、`failAndUnlock` の二重の条件、`owners[index] ?? ''`、`replyForStatus` のキャスト、`runClaimed`・`enqueued`・`settle` の型 | 既にある型（`SendFailureReason`・`SendClaim`・`EnqueueResult`）と型ガードを使う | 直す（行を増やさない範囲で） | fixed | `SendFailureReason` を `send-store.ts` に移し `FailAndUnlockParams.reason` に使用、`failureTextOf` を型ガード化、`failAndUnlock` の二重の条件を整理、`decision-store.ts` の `?? ''` をなくした、`replyForStatus` のキャストをなくした、`runClaimed` の引数を `Extract<SendClaim, …>`・戻り値を `Promise<SendOutcome>`、`settle` を `async`。`enqueued` は R1-2 の書き直しでなくなった |
| R1-9 | LOW | `send-store.ts`（`send` の書き換え）、`decision-service.ts`（`handleDecision`）、コレクション名と `requestRef` の重複、`tasks-rest.ts`（1 つのクライアントが 3 つの投入の関数を返す） | （ts）型の絞り込みと共通化の余地 | ヘルパー・ユニオン型・キューごとの型にする | 直さない：動きの誤りではなく、大きさが上限を超えているので、このスライスでは広げない | open | |
| R1-10 | LOW | `app/src/domain/invoice-email.ts`（`collectRecipients`） | （security）To と CC を 1 つの配列で返すので、スライス 8 のメールの組み立てで区別が失われるか、検査した値とずれうる | To と CC を分けて返す | 直さない：今は検査だけに使う。計画の Task 14 に引き継ぐ | open | |
| R1-11 | LOW | `app/src/services/decision-store.ts`（`FINISHED_STATUSES`） | （security）送信が終わった依頼のロックを引き継いだ後の、古いプレビューの承認を止めるのは、スライス 6 の履歴の読み直しだけである | スライス 6 のテストに明記する | 直さない：このスライスは送信しない。計画の Task 12 に引き継ぐ | open | |
| R1-12 | LOW | `app/src/services/tasks-rest.ts`、`decision-service.ts`（`resume`） | （security）再試行が尽きたタスクの名前は、しばらく再利用できない（公式の資料からの推定）。その間に押し直すと、重複として成功になり、動かない | `duplicate` を疑って警告を残す | 直さない：再試行が尽きた時点で警告が鳴り、片付けの手順がある | open | |
| R1-13 | LOW | `app/src/index.ts` | （code）送信のキューとサービスの組み立てを通るテストがない（読んで確かめた範囲では、infra の定義と揃っている） | 任意 | 直さない：`dev` で承認を 1 回押して確かめる | open | |

## 2 回目（2026-12-26）

- 対象: 1 回目の後の修正の差分（`git diff 2a91754fd57e22e6069ae4d9ddd5d987437b024a 5785e7cd05d37614790e2a7ee247aabfda181a9b`）と、1 回目の指摘
- レビュー役: typescript-reviewer（sonnet）、code-reviewer（sonnet）、security-reviewer（sonnet）
- 1 回目の指摘: 直すと決めた R1-1〜R1-8 はすべて解決。R1-9〜R1-13 は直さない判断のまま（R1-10 は計画の Task 14、R1-11 は Task 12 に引き継いだ）
- 件数: CRITICAL 0 / HIGH 0 / MEDIUM 2 / LOW 6
- 修正: メインのセッション（数行の修正だけなので、phase-implementer は呼んでいない）。R2-1 は、失敗するテストを先に確かめてから直した
- レポートの復元: 1 回目の修正の作業で、レポートのスライス 2 の途中からスライス 5 の前半までが消えていた（置換の範囲の誤り）。2 回目のレビューの前に、修正前のスナップショットから戻し、main にある行が 1 行も消えていないことを確かめた

| ID | 重大度 | 場所 | 指摘 | 修正案 | 判断 | 状態 | 対応 |
|---|---|---|---|---|---|---|---|
| R2-1 | MEDIUM | `app/src/services/decision-service.ts`（`showApproval`） | （ts）表示の組み立てが同期で例外を出すと、`.then` では受けられず、知らせも投入も行われない | `async` の関数にし、テストを足す | 直す | fixed | `async` にした。同期の例外でも、知らせと投入が行われるテストを足した |
| R2-2 | MEDIUM | `decision-service.ts`（`decision.enqueue_failed`）、`internal-decision.ts` | （security）投入が失敗し続けると「送信中」と見えたままになり、WARNING だけなので警告が鳴らない | ERROR にする。ハンドラの説明も直す | 直さない：誤指摘（投入の失敗は 503 になり、`alert.tf` の「`/internal/` への Cloud Tasks の 2xx 以外の応答」と「キューの OK でない試行」の両方で警告が鳴る。片付けは `infra/README.md` 12）。ハンドラの説明だけ直す | fixed | `internal-decision.ts` の説明に、承認の投入の失敗を足した |
| R2-3 | LOW | `decision-service.ts`（`startSending`） | （ts・security）1 回目の表示の失敗が、ログに残らない | 警告を残す | 直す | fixed | `decision.display_retry`（WARNING）を足し、テストで固定した |
| R2-4 | LOW | `decision-examination.ts`、計画の Task 10、`decision-approve-flow.test.ts` のテスト名 | （code）`resume` の説明と計画の順番が、前の動きのまま | 今の動きに直す | 直す | fixed | 説明 3 か所・計画の IMPLEMENT と GOTCHA・テスト名を直した |
| R2-5 | LOW | `infra/README.md` 12（持ち主の分からないロック） | （code・security）終わった依頼のロックが混ざっていても止まることが、書かれていない | 1 行に足す | 直す（止まる向きなので、動きは変えない） | fixed | 「すでに終わったもの」を足した |
| R2-6 | LOW | `decision-service.ts`（`startSending`） | （code）後のスライスで、送信のタスクが表示を替えるようになると、2 回目の表示の更新が上書きしうる | 引き継ぎに書く | 直す（レポートの引き継ぎに足す） | fixed | レポートの「次のスライスへの引き継ぎ」に足した |
| R2-7 | LOW | `decision-service.ts`（`decision.display_failed`） | （code・security）表示が 2 回失敗すると、ボタンが残ったまま WARNING で終わる | 運用の判断 | 直さない：投入とスレッドの知らせは済んでいて、押し直しても「処理中」と返るだけで、二重には送られない | open | |
| R2-8 | LOW | `infra/README.md` 12 のスクリプト | （security）`SKIP_AGE_CHECK=1` なら、承認の直後の依頼も `FAILED` にできる | 投入前の依頼では省けないようにする | 直さない：明示の指定と、タスクがないことの確認が前提である。起きても、送信のタスクは `FAILED` を見て知らせるだけで、二重送信にも誤送付にもならない | open | |
