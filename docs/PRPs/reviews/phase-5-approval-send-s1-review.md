# レビュー記録: 承認から送信まで（phase 5）スライス 1

- 計画: docs/PRPs/plans/phase-5-approval-send.plan.md
- レポート: docs/PRPs/reports/phase-5-approval-send-report.md
- ブランチ: feat/phase-5
- スライス: 1 / 11

## 1 回目（2026-12-25）

- 対象: 未 commit の全変更（23 ファイル、本番コード 431 行追加・101 行削除・9 ファイル）。チェックポイントはレポートのスライス 1 の節
- レビュー役: code-reviewer（sonnet）、typescript-reviewer（sonnet）、security-reviewer（sonnet）
- 件数: CRITICAL 0 / HIGH 0 / MEDIUM 7 / LOW 10（重複をまとめた後）
- 修正前: 5f650e62ae8e7ef2e0d564cfc363b9875255790a

| ID | 重大度 | 場所 | 指摘 | 修正案 | 判断 | 状態 | 対応 |
|---|---|---|---|---|---|---|---|
| R1-1 | MEDIUM | `app/src/services/preview-flow.ts`（`buildFiles`）、`app/src/domain/invoice-history.ts` | （security）同じ請求書の記録が 3 つ以上あると、最後の送信より前のファイルの `REVOKE_FAILED` がプレビューに出ない。公開が残っていることに気づけない | 合う記録のうち、共有が残っているものを返して警告する | 直す：対象のファイル以外で、ID かキーが合う記録に `REVOKE_FAILED` があれば 🚨 を出す（R1-2 とまとめて 1 つの項目にする）。`PUBLIC` は、期限内なら正常なので出さない | fixed | `invoice-history.ts` の `resolveSendHistory` に `otherRevokeFailed` を足し、`preview-flow.ts`・`firestore.ts`（`files[]`）・`preview-formatter.ts` までつないだ。全記録から対象以外の `REVOKE_FAILED` を見る。テストあり |
| R1-2 | MEDIUM | `app/src/domain/preview-formatter.ts`（`describeLastSend`） | （security）訂正版の行では、前回のファイルの `REVOKE_FAILED` が文字だけで、🚨 が付かない | 履歴の種類によらず 🚨 の行を足す | 直す（R1-1 と同じ項目で） | fixed | R1-1 と同じ項目。`preview-formatter.ts` が履歴の種類によらず 🚨 の 1 行を出す（対象自身の行とは別の文） |
| R1-3 | MEDIUM | `app/src/domain/preview-formatter.ts`（`describeLastSend`） | （security）送信済みの PDF に上書きすると（PRD で禁止）、「訂正版として送ります（前回のファイルの共有状態）」と出て、同じファイルであることも、取引先が承認の前に訂正後の内容を見られることもわからない | 上書きされたことを警告する | 直す：警告だけにする。PRD は承認を止めることを求めていないので、ボタンは残す | fixed | `preview-formatter.ts` に `describeOverwrite` を足した。上書きの警告を出し、共有中（`PUBLIC`・`REVOKE_FAILED`）だけ「見える」と書く。承認のボタンは残した |
| R1-4 | MEDIUM | `app/src/services/preview-flow.ts`（`prevMonthGuidance`・`buildFiles`） | （ts）判定が見つからないと、黙って「未送信」になる。今は起きないが、二重送信を防ぐ判定なので、失敗側に倒すべき | 対象と同じ順の配列で返すか、なければ例外にする | 直す | fixed | `preview-flow.ts` の `resolveHistories` が、ファイルと判定の組を対象と同じ順で返す形にし、既定値をなくした |
| R1-5 | MEDIUM | `app/src/services/firestore.ts`、`app/src/services/drive.ts`、`app/src/domain/drive-matcher.ts` | （ts）SHA-256 の形と、請求書のキーの形が、複数の場所に定義されている | `domain/` の 1 か所に置く | 直す | fixed | `SHA256_HEX_PATTERN`・`INVOICE_KEY_PATTERN`・`MAX_SEQUENCE_DIGITS` を `domain/invoice-history.ts` に置き、`firestore.ts`・`drive.ts`・`invoice-request.ts` が import する |
| R1-6 | MEDIUM | `app/src/services/firestore.ts`（`sendHistory`・`shareStatusSchema`） | （ts）列挙値がドメインの型と二重に定義されている | `as const` の配列を `domain/` に置き、型と `z.enum` の両方を作る | 直す | fixed | `SHARE_STATUSES`・`SEND_HISTORIES`（`as const`）を `domain/invoice-history.ts` に置き、型と `z.enum` の両方をそこから作った |
| R1-7 | MEDIUM | `app/src/services/firestore.ts`（`FileStateSchema`） | （ts・security）新しい必須の項目のない `file_states` があると、プレビューが止まる（推測） | 既存の文書がないことを記録する | 直す（レポートに書くだけ）：2026-12-25 に `dev` を読み取りで確かめ、`file_states` は 0 件。`prod` はまだない | fixed | レポートの「確かめられなかったこと」から 2 件を外し、`dev` の読み取りの結果（2026-12-25）を書いた |
| R1-8 | LOW | `app/tests/domain/invoice-history.test.ts` | （code）ID もキーも同じで、ハッシュ値だけが違う場合のテストがない。レポートの D13 の項は、逸脱でなく、計画の表の読み方を決めたもの | テストを足し、レポートを直す | 直す | fixed | `invoice-history.test.ts` に、ID もキーも同じでハッシュ値だけが違うテストを足した。レポートの D13 の項を直した |
| R1-9 | LOW | `app/tests/fake-firestore.ts` | （code）Fake が、`in` の 30 件の上限を守らせない | 31 件以上で例外を投げる | 直す | fixed | `fake-firestore.ts`：`in` に 31 件以上で例外を投げる |
| R1-10 | LOW | `app/src/domain/invoice-history.ts`（`byNewestSend`） | （ts）`localeCompare` は実行環境のロケールに依存する | 文字コードの順で比べる | 直す | fixed | `invoice-history.ts`：`byNewestSend` を文字コードの順の比較にした（降順は同じ）。テストあり |
| R1-11 | LOW | `app/tests/services/preview-flow.test.ts` | （ts）テスト名は「送信日時かファイル名」だが、確かめているのは `shareExpiresAt` だけ | 名前を合わせ、ファイル名の検査を足す | 直す | fixed | `preview-flow.test.ts`：名前を内容に合わせ、保存済みのファイル名の `<!channel>` の検査を足した |
| R1-12 | LOW | `app/tests/domain/invoice-email.test.ts` | （ts）通常の文面で複数のファイルを並べる場合と、担当者名が空白だけの場合のテストがない | 足す | 直す | fixed | `invoice-email.test.ts`：複数ファイルの通常の文面と、空白だけの担当者名を足した |
| R1-13 | LOW | `app/src/domain/invoice-email.ts` | （security）`url: null` や署名の代わりの文言のまま、送信用のメールを作れる | 送信側では、URL と署名を必須にする | 直さない：送信側はまだない。計画の Gmail の下書きを作るタスクに書く | open | 計画に追記 |
| R1-14 | LOW | `app/src/domain/invoice-email.ts` | （security）本文の社名・担当者名の改行を潰していない（件名には入らない） | 1 行にする | 直さない：値は社内の顧客マスタで、承認者が本文を確かめる。R1-13 と同じタスクに書く | open | 計画に追記 |
| R1-15 | LOW | `app/src/services/drive.ts` | （code）Drive が大文字などの別の形でハッシュ値を返すと、すべての依頼が止まる（推測） | 小文字にしてから検査し、`dev` で確かめる | 直さない：止まるときは案内が出る。`dev` へのデプロイの後に、実際の PDF で確かめる | fixed | `dev` で確かめると、Drive が値を返さない PDF だった（形の違いではない）。中身から計算する修正を、別の PR（`fix/drive-hash-fallback`）で行った |
| R1-16 | LOW | `app/src/domain/invoice-history.ts` | （security）`unknown_result` の警告に、前回の試行と内容が違うかどうかが出ない | 行に足す | 直さない：PRD（TC-FR-06-03・TC-FR-15-07）のとおり | open | |
| R1-17 | LOW | `app/src/domain/invoice-email.ts` | （ts）`jpYm`・`jpDate` は形を検査しない | JSDoc に書く | 直さない：渡すのは検査済みの値だけ | open | |

## 2 回目（2026-12-25）

- 対象: 1 回目の後の修正の差分（`git diff 5f650e62ae8e7ef2e0d564cfc363b9875255790a 18509f66d76dee839cd22275eb9e1906556d2c10`）と、1 回目の指摘
- レビュー役: typescript-reviewer（sonnet）、security-reviewer（sonnet）。code-reviewer は、修正がインフラに触れず、受入基準のテストを変えたり消したりしていないので呼んでいない。code-reviewer が出した R1-8・R1-9 は、メインのセッションが差分を読んで確かめた
- 件数: CRITICAL 0 / HIGH 0 / MEDIUM 0 / LOW 4
- 1 回目の指摘: R1-1〜R1-12 はすべて直った。R1-13・R1-14 は、計画のタスク 14 への追記で足りる

| ID | 重大度 | 場所 | 指摘 | 修正案 | 判断 | 状態 | 対応 |
|---|---|---|---|---|---|---|---|
| R2-1 | LOW | `app/tests/services/preview-flow.test.ts` | （ts）R1-11 のテストが確かめているのは、保存済みのファイル名の無害化でなく、表示されないこと | テスト名に意図を書く | 直す（メインのセッション） | fixed | テスト名を直した。無害化は `preview-formatter.test.ts` が確かめている |
| R2-2 | LOW | `docs/PRPs/plans/phase-5-approval-send.plan.md`（タスク 14） | （security）改行を空白にすることが VALIDATE にない | 足す | 直す（メインのセッション） | fixed | VALIDATE に足した |
| R2-3 | LOW | `app/src/domain/preview-formatter.ts`（`describeOverwrite`） | （security）結果不明のときと、改名でキーも変わったときは、上書きの警告が出ない | 条件を広げるか、制約として書く | 直さない：どちらも送信済み・結果不明の警告と共有の状態は出る。レポートの引き継ぎに書いた | open | |
| R2-4 | LOW | `app/src/domain/preview-formatter.ts` | （security）以前のファイルの警告に、どのファイルかが出ない | 後で対象を示す | 直さない：今は不要 | open | |

`dev` に今ある 17 件の `approval_requests` が新しい形に合わないこと（security-reviewer）は、スライス 2 の引き継ぎと計画のタスク 5 で「無効なプレビュー」として扱う。
