# レビュー記録: 承認から送信まで（phase 5・スライス 6）

- 計画: docs/PRPs/plans/phase-5-approval-send.plan.md
- レポート: docs/PRPs/reports/phase-5-approval-send-report.md
- ブランチ: feat/phase-5-s6
- スライス: 6 / 12

## 1 回目（2026-12-26）

- 対象: 未 commit の全変更（26 ファイル、本番コード +644 / -63 行・10 ファイル）。チェックポイントはレポートのスライス 6 の節
- レビュー役: typescript-reviewer（sonnet）、code-reviewer（sonnet）、security-reviewer（sonnet）
- 件数: CRITICAL 0 / HIGH 0 / MEDIUM 6 / LOW 12（重複はまとめた）
- 修正前: 8a24b5a163ea9f663ca8c8b92f3fa41b47cd0e01

| ID | 重大度 | 場所 | 指摘 | 修正案 | 判断 | 状態 | 対応 |
|---|---|---|---|---|---|---|---|
| R1-1 | MEDIUM | `app/src/services/send-service.ts`（`runClaimed`・`reconcile`） | （code・security）照合に全体の時間の上限がない。処理の期限（240 秒）を過ぎると `failAndUnlock` が `lease_lost` を返し、例外にならないので、4 回目でも `retries_exhausted` にならない。再試行が尽きると `PROCESSING` とロックが残り、スレッドにも知らせが出ない | 照合に期限を付け、過ぎたら例外にして、`catch` の上限の道に乗せる。4 回目のテストを足す | 直す：照合の全体に、処理の期限より短い上限（200 秒）を付ける | fixed | `send-service.ts`：`reconcile` の全体を 200 秒の上限（`RECONCILE_LIMIT_MS`）で `runWithTimeout` に包み、過ぎたら例外にして既存の `catch` の道に乗せた。テスト（偽のタイマー）：1 回目は `retryable_error` で排他を外す、4 回目は `retries_exhausted` の `FAILED` で知らせと記録が出る（`send-reconcile.test.ts`） |
| R1-2 | MEDIUM | `app/src/services/send-log.ts`（`limited`）、`app/src/services/drive.ts`（`runWithTimeout`） | （ts）同じ時間切れの処理が二重にある | `utils/` に移し、エラーの文言だけを引数にする | 直す：`drive.ts`・`drive-content.ts`・`drive-files.ts`・`send-log.ts` で使う。前からある `sheets.ts`・`gemini.ts` の同じ処理は、このスライスでは変えない | fixed | `utils/timeout.ts` に `runWithTimeout(timeoutMs, 文言, run)` を移し、`drive.ts`・`drive-content.ts`・`drive-files.ts`・`send-log.ts`・`send-service.ts` で使う（文言は変えず。Drive は `DRIVE_TIMEOUT_MESSAGE`）。`limited` は薄い包みにした |
| R1-3 | MEDIUM | `app/src/services/send-log.ts`（`columnLetter`） | （ts）27 列目以降の列の文字がテストされていない。誤ると、重複の判定が黙って外れる | 見出しの列が 27 列目以降にあるときの、読み取りの範囲をテストする | 直す（テスト） | fixed | `send-log.test.ts`：鍵の列が Z と AA・AA と AB・AZ と BA にあるときの `batchGet` の範囲と重複の判定を追加（`columnLetter` は export せず、範囲の文字列で確かめる）。テストの代役の列の文字の読み方も、2 文字に対応させた |
| R1-4 | MEDIUM | `app/src/services/send-log.ts`（`record`）、`decision-service.ts`（`recordLog`） | （security）「読む → ない組だけ追記」に排他がない。`decision` のキューは同時の実行を 1 に絞っていないので、拒否を素早く 2 回押すと、記録が同時に 2 つ走り、同じ行が 2 つ入りうる。レポートの「起きにくい」は、この経路を考えていない | Firestore で短い排他を取る、または重なりうると文書に書く | 直す（文書だけ）：排他は足さない。`send_logs` は監査用の台帳で、判定には使わない（PRD）。重なった行は `request_id` と `drive_file_id` が同じなので、見分けられる。重なりうる条件と読み方を、レポートと `infra/README.md` 9 に書く | fixed | 文書だけ：レポートのスライス 6 の「確かめられなかったこと」を正しい説明にし、`infra/README.md` 9-2 と `send-log.ts` のモジュールのコメントに「まれに同じ行が重なる。1 件として読む」と追記した。排他は足していない |
| R1-5 | MEDIUM | `infra/README.md` 9-4 | （security）`customers` の保護が済んだ証拠が、変更の中にない | 保護が済んでいることを確かめて残す | 直さない：誤指摘（レポートのスライス 7 の「次のスライスへの引き継ぎ」に、2026-12-26 にユーザーが保護し、編集できるのがオーナーだけであることを確かめた、と書いてある）。保護の後の `send_logs` への追記は、`dev` での確認の項目 (3) にある | open | |
| R1-6 | MEDIUM | レポートのスライス 6 の「次のスライスへの引き継ぎ」 | （code）記録の再試行が尽きた `REJECTED` を Phase 6 が補うことが、引き継ぎに書かれていない（`FAILED` だけ） | `REJECTED` も補うと書く | 直す（文書） | fixed | レポートのスライス 6 の「次のスライスへの引き継ぎ」に、記録の再試行が尽きた依頼は `FAILED` だけでなく `REJECTED` も Phase 6 が補うことを追記した |
| R1-7 | LOW | `app/src/services/send-service.ts`（`files_changed` の文） | （code・security）ファイルが見つからない・確かめられないとき（共有が外れたときを含む）も「PDF が変わっていた」と言い切る | 「変わっていたか、確かめられなかった」にする | 直す | fixed | `send-service.ts`：`files_changed` の文を「PDF が変わっていたか、確かめられなかったため、…」にした（後ろの文はそのまま）。先に `send-reconcile.test.ts` の期待を変えて失敗を確かめた |
| R1-8 | LOW | `app/src/services/firestore.ts`（`files`） | （security）`files` が空の依頼は、照合を素通りする。スライス 8 以降は、この照合を信じて送る | スキーマで 1 件以上にする | 直す | fixed | `firestore.ts`：`ApprovalRequestSchema` の `files` を `.min(1)`。`send-flow.test.ts` に、`files` が空の依頼は照合に進まず `abandoned`（ERROR）になるテストを先に書いて失敗を確かめた。フィクスチャの既定の `files` を 1 件にし、`decision-store.test.ts` の空のファイルの 2 件を直した |
| R1-9 | LOW | `app/src/services/send-log.ts` | （ts）組のキーを 2 か所で組み立てている。見出しの判定に `as` のキャストがある | `pairKey` に切り出し、型ガードにする | 直す | fixed | `send-log.ts`：`pairKey` に切り出し、`as Header` を型ガード `isHeader` にした |
| R1-10 | LOW | `app/tests/services/send-log.test.ts` | （ts）見出しの行が空のときと、読み取りの列が空のときのテストがない | 1 件ずつ足す | 直す（テスト） | fixed | `send-log.test.ts`：見出しの行に `values` がない → 書かずに `SendLogSchemaError`、組の列に `values` がない → 全行を書く、の 2 件を追加 |
| R1-11 | LOW | `app/src/services/send-log.ts`（`toRecords`） | （code）拒否の行の `approved_by` が空なので、だれが拒否したかが台帳に残らない | 拒否した人を入れるか、空でよいか確かめる | 直さない：設計書の列の意味は「Slack 承認者」で、拒否した人を入れると取り違える。拒否した人は Firestore と Slack に残る。GATE 2 でユーザーに示す | open | |
| R1-12 | LOW | `app/src/services/send-log.ts` | （security）人が CSV に書き出して表計算ソフトで開くと、`=` などで始まる値が数式として動きうる | 注意を書く、または先頭に空白を足す | 直さない：値は、編集者を限った顧客マスタと、名前の形を検査したファイルから来る。シートの中では `RAW` で文字のまま | open | |
| R1-13 | LOW | `app/src/index.ts` | （code）結線がどのテストにも通っていない（読んで確かめた範囲では正しい） | 任意 | 直さない：`dev` で拒否と中止を 1 回ずつ行い、確かめる | open | |
| R1-14 | LOW | `app/tests/services/drive-files.test.ts` | （ts）404 のテストが、ライブラリの本物のエラーを使っていない（実物の `status` の形は、レビューで `gaxios` を読んで確かめた） | 契約テストを足す | 直さない：直接の依存ではない | open | |
| R1-15 | LOW | `app/src/services/decision-examination.ts`、`send-service.ts`（`settle`） | （security）スライス 3〜5 に終わった依頼も、もう一度タスクが来れば記録が補われる。計画の推奨（補わずに除く）は Phase 6 の話 | 日時で除く、またはレポートに書く | 直さない：`dev` のテストの依頼だけ。レポートの引き継ぎに書いてある | open | |
| R1-16 | LOW | `app/src/services/send-service.ts`（`abandoned`） | （security）扱えない `phase` の依頼は、`PROCESSING` とロックが残り、スレッドには知らせない | スライス 8 で手順を確かめる | 直さない：ERROR で警告が鳴る。今は起きない。スライス 5 の引き継ぎにある | open | |
| R1-17 | LOW | `app/src/services/send-log.ts`（`readHeader`） | （security）見出しが壊れている間、再試行のたびに ERROR が出る | 確認だけ | 直さない：意図どおり。通知は 30 分に 1 回にまとまる | open | |
| R1-18 | LOW | `app/src/services/drive-files.ts`（`FIELDS`） | （code）計画にある `webViewLink` を外した判断は妥当 | なし | 直さない：指摘ではなく確認 | open | |

## 2 回目（2026-12-26）

- 対象: 1 回目の後の修正の差分（`git diff 8a24b5a163ea9f663ca8c8b92f3fa41b47cd0e01 e6a47724f798f050036f4ccdc38760345883d6a7`）と、1 回目の指摘
- レビュー役: typescript-reviewer（sonnet）、security-reviewer（sonnet）。code-reviewer は、差分がインフラの定義にも、受入基準のテストにも触れていないので呼んでいない（R1-1 は security-reviewer が、R1-6 はメインのセッションが確かめた）
- 1 回目の指摘: 直すと決めた 9 件はすべて解決。R1-5 を誤指摘とした根拠も正しいと確かめた。ほかは直さない判断のまま
- 件数: CRITICAL 0 / HIGH 0 / MEDIUM 1 / LOW 6
- 修正: メインのセッション（テストと文の補強だけなので、phase-implementer は呼んでいない）

| ID | 重大度 | 場所 | 指摘 | 修正案 | 判断 | 状態 | 対応 |
|---|---|---|---|---|---|---|---|
| R2-1 | MEDIUM | `app/tests/services/send-reconcile.test.ts`（上限のテスト） | （ts）別の理由の例外でも通る。上限の例外であることを確かめていない | エラーの文言を確かめる | 直す：ロガーは `message` を出さないので、文言の代わりに、上限の 1 ミリ秒前までは結果が出ず、上限で出ることを確かめる | fixed | `runUntilLimit` に足した。上限を 250 秒に変えると 2 件とも落ちることを確かめ、元に戻した |
| R2-2 | LOW | `app/src/services/send-service.ts`（`RECONCILE_LIMIT_MS`）、`send-reconcile.test.ts` | （security）処理の期限（240 秒）より短いことを守るものがない。テストの時計が止まっているので、期限に間に合うことを確かめていない | 期限から計算する、またはテストの時計を進める | 直す | fixed | `PROCESSING_DEADLINE_MS - 40_000` にし、テストの時計を偽のタイマーと一緒に進めた |
| R2-3 | LOW | `app/src/services/send-service.ts`（`runWithTimeout` の呼び出し） | （ts・security）上限を過ぎても、始めた読み取りは裏で続く。今は読み取りだけなので害はない | signal を渡す、またはコメントに残す | 直す（コメントだけ） | fixed | `RECONCILE_LIMIT_MS` のコメントに書いた |
| R2-4 | LOW | `app/src/utils/timeout.ts` | （ts）専用のテストがない | 足す | 直す（テスト） | fixed | `tests/utils/timeout.test.ts`（3 件） |
| R2-5 | LOW | `app/tests/services/firestore.test.ts` | （ts）空の `files` を契約が断ることを、契約に直接当てたテストがない | 1 件足す | 直す（テスト） | fixed | 1 件足した |
| R2-6 | LOW | `infra/README.md` 9-2、`app/src/services/send-log.ts` | （security）行が重なる条件に、中止の記録（送信のタスクの重複の配信）が抜けている | 「拒否・中止の記録」にする | 直す（文書） | fixed | 2 か所を直した |
| R2-7 | LOW | `app/tests/approval-request-fixture.ts` | （ts）既定のファイルを 1 件にしたことで、空に頼っていたテストの意味が変わりうる | なし（全テストが通っている） | 直さない：指摘ではなく確認 | open | |

CRITICAL・HIGH の `open` は 0 件なので、レビューを終える。
