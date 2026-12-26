# レビュー記録: 承認から送信まで（phase 5・スライス 8）

- 計画: docs/PRPs/plans/phase-5-approval-send.plan.md
- レポート: docs/PRPs/reports/phase-5-approval-send-report.md
- ブランチ: feat/phase-5-s8
- スライス: 8 / 12

## 1 回目（2026-12-26）

- 対象: 未 commit の全変更（38 ファイル、本番コード +790 / -111 行・17 ファイル）。チェックポイントはレポートのスライス 8 の節
- レビュー役: typescript-reviewer（sonnet）、code-reviewer（sonnet）、security-reviewer（sonnet）
- 件数: CRITICAL 0 / HIGH 0 / MEDIUM 6 / LOW 11（重複はまとめた）
- 修正前: 70562a41c6fa2c432709c6df988da927c9c0c626

| ID | 重大度 | 場所 | 指摘 | 修正案 | 判断 | 状態 | 対応 |
|---|---|---|---|---|---|---|---|
| R1-1 | MEDIUM | `app/src/services/send-service.ts`（`deleteDraft`・`rollback`・`giveUp`） | （code）「前の記録のない 404」で `SEND_UNKNOWN` にする保存が失敗すると、次の回は、この回が保存した `draftDeleteAttemptedAt` を「前の記録」と読み、`FAILED`（何も送られていません）で終える。人が送った可能性のある依頼が、確定した失敗になる | 404 を見た時点で `failureReason: 'draft_missing'` を保存し、次の回はそれを見て、消さずに `SEND_UNKNOWN` にする | 直す：7 回目の `giveUp` も `SEND_UNKNOWN` にする。この保存自体が失敗する窓は残るので、計画の「戻す順番」に書く | fixed | `send-service.ts`：404（前の記録なし）で、先に `failureReason: draft_missing`・`changedFileIds: []` を保存してから `SEND_UNKNOWN` で終える。`ROLLING_BACK` で始まる回は、保存が `draft_missing` なら下書きを消さずに `SEND_UNKNOWN`（45 分の規則より先）。`giveUp`（7 回目）も `draft_missing` なら `SEND_UNKNOWN`。テスト 5 件（`send-draft-recovery.test.ts`）。保存自体が失敗する窓は残る（計画の「戻す順番」の表の下に 1 文） |
| R1-2 | MEDIUM | `app/src/services/send-service.ts`（`createDraft`・`endingOf`） | （security・ts）`drafts.create` が時間切れになった、または ID の保存に失敗したとき、下書きが送信元に残っても、知らせにもログにも出ない。スライス 10 の後は、人がそれを送ると二重送信になりうる | 作る前に記録を保存し、ID が分からないまま残った可能性があれば、知らせとログに出す。または、その場で消す | 直す：作ろうとした回数を保存し、ID を保存できた数（0 か 1）より多ければ「残っている可能性がある」とする。その場で消す案は採らない（保存が実は成功していた場合に、次の回が 404 を「人が送った」と誤る） | fixed | `firestore.ts`：`send.draftCreateAttempts`（既定 0）。`send-service.ts`：差出人の後・作る直前に 1 増やして保存（認可切れの応答は戻す）。終わりで、回数が ID の数より多ければ、知らせに 1 文と WARNING `send.draft_unconfirmed` 1 件（`FAILED`・`SEND_UNKNOWN`・知らせのやり直しで同じ文）。`OUTWARD_RESERVE_MS` は 40 秒のまま内訳を更新。偽のタイマーのテストで 4 回目が 240 秒内。計画の「送信の状態」の表・`infra/README.md` 12 を更新 |
| R1-3 | MEDIUM | `app/src/services/send-service.ts`（`draft_missing` の文） | （security・code）「次のプレビューに警告が出ます」は、`file_states` を書くスライス 10 までは事実と違う | 括弧の文を外す | 直す：`history_changed` の文は変えない（履歴に別の送信があるときだけ出て、そのときは警告も出る） | fixed | `FAILURES.draft_missing` から括弧の文を外した（`history_changed` は変えない）。テスト 1 件。レポートのスライス 10 への引き継ぎに、`file_states` を書くときに文も見直すことを足した |
| R1-4 | MEDIUM | `app/tests/utils/mime.test.ts`（値を含めないことのテスト） | （ts）`buildRawMessage` が例外を投げなくなっても通る | 投げることを確かめてから、文を調べる | 直す（テスト） | fixed | `mime.test.ts`：`MimeError` が投げられることを確かめてから、文を調べる形にした |
| R1-5 | MEDIUM | `app/src/services/send-service.ts`（`runClaimed`） | （ts）約 190 行の関数の中で、入れ子の関数が 4 つの `let` を共有している。スライス 9・10 で状態が増える | 状態をまとめ、別のファイルに分ける | 直さない：このスライスで分けると、移動の分で差分が GATE 1 の目安（900 行）を超え、動きの変更と混ざって読みにくくなる。スライス 9 の最初に、動きを変えない分割として行う（引き継ぎに書く）。GATE 2 で示す | open | |
| R1-6 | MEDIUM | `app/src/services/send-service.ts`（`deleteDraft`） | （ts・security）1 回目の削除が失敗し、再試行までに人が下書きを送ると、404 を「自分で消した」とみなす | 応答が返った失敗では記録を戻す、知らせの文を弱める、`drafts.get` で先に確かめる | 直さない：計画の「戻す順番」の表（P-1）で受け入れた扱い。5xx でも消えていることがあり、記録を戻すと、公開が残る側に誤る。スライス 10 で `drafts.get` を足すときに見直すよう、引き継ぎに書く | open | |
| R1-7 | LOW | `app/src/services/send-service.ts`（`endingOf`） | （code）`files_changed` の後に `draft_missing` になると、知らせのやり直しにだけ、変わったファイル名が混ざる | `changedFileIds` を空にする | 直す（R1-1 と同じ保存で空にする） | fixed | R1-1 の保存で `changedFileIds` を空にした。テスト 1 件（知らせのやり直しにファイル名が混ざらない） |
| R1-8 | LOW | `app/src/domain/invoice-email.ts`（`allRecipients`） | （ts・code）本番のコードで使われていない | `failureReasonOf` で使う | 直す | fixed | `failureReasonOf` が `allRecipients` を使うようにした |
| R1-9 | LOW | `app/src/utils/mime.ts`（`ADDRESS_PATTERN`） | （ts・security）制御文字・全角・括弧などを通す。検査した値と送る値は同じなので、食い違いは起きない | ASCII の決まった文字だけにする | 直す：後のスライスが同じ部品で本当に送るため | fixed | `mime.ts` の `ADDRESS_PATTERN` を ASCII の決まった文字だけにした。断るテスト 11 件・通すテスト 2 件を足した |
| R1-10 | LOW | `app/src/services/send-service.ts`（`send.attempt_failed`） | （security）Gmail の失敗の種類がログに出ず、403 などの直らない失敗の原因が分かりにくい | `GmailError` の `kind` を `problems` に入れる | 直す：403 専用の理由は足さない（4 回目に ERROR で気づける） | fixed | `send.attempt_failed` に、`GmailError` のとき `problems: [kind]` を足した（状態コードは、すでに `error.status` に出ている）。テスト 2 件 |
| R1-11 | LOW | `app/src/services/gmail.ts`（`createApiClient`） | （ts）`as unknown as` で、ライブラリの型との食い違いが見つからない | 薄い関数で包む | 直す | fixed | `gmail.ts`：`wrapGmailApi`（薄い関数で包む。キャストなし）を `createApiClient` と `gmail-library.test.ts` が共有。型検査が通る |
| R1-12 | LOW | `app/tests/services/gmail.test.ts` | （ts）「自分の受信箱（me）」のテストが、`userId` を調べていない | `params` も調べる | 直す（テスト） | fixed | `gmail.test.ts`：`getProfile` の `userId: 'me'` と呼び出しの設定を調べる（3 つの操作とも調べる形になった） |
| R1-13 | LOW | `app/src/domain/preview-formatter.ts`（`sanitizeDriveUrl`） | （security）リンクの許可がホストだけで、パスを見ない | ファイル ID から組み立てる、またはパスを調べる | 直さない：値は Drive の応答を保存したもので、利用者は入れられない。D15 のとおり、保存した値を使う | open | |
| R1-14 | LOW | `app/src/utils/mime.ts`（`From`） | （ts）表示名が空だと空白が 2 つになる | 名前がなければアドレスだけにする | 直さない：表示名は固定の値 | open | |
| R1-15 | LOW | `app/src/utils/mime.ts`（`encodeWords`） | （ts）件名の 1 行目が、推奨の 78 字を 3 字超える | 1 語目の前で折る | 直さない：上限（998 字）の内。Phase 1 の V-09 で、同じ形が正しく届いた | open | |
| R1-16 | LOW | `app/tests/services/gmail.test.ts` | （ts）キャストが多い | 代役の型を付ける | 直さない：テストの中だけ | open | |
| R1-17 | LOW | `app/src/services/send-service.ts`（`notifyEnding`・`recordEnding`・`buildMail`） | （ts）成功を `'failed'` で返すので読みにくい。`buildMail` に戻り値の型がない | 真偽値で返す。型を書く | 直さない：R1-5 の分割のときに合わせて直す | open | |

## 2 回目（2026-12-26）

- 対象: 1 回目の後の修正の差分（`git diff 70562a41c6fa2c432709c6df988da927c9c0c626 8584c1c0a235f6ffc2eb268a16c4c4368a58d524`。本番コードは合計 +870 / -111 行・17 ファイル）と、1 回目の open の指摘
- レビュー役: typescript-reviewer（sonnet）、code-reviewer（sonnet）、security-reviewer（sonnet）
- 件数: CRITICAL 0 / HIGH 0 / MEDIUM 1 / LOW 6（重複はまとめた）
- 1 回目の「直す」の 10 件: すべて直っている（R1-10 と R1-7 を含む。R1-3 は、同じ誤りが手順書に残っていたので R2-1 とした）
- 修正: メインのセッション（文書とコメントだけ。3 回目のレビューは行わない）

| ID | 重大度 | 場所 | 指摘 | 修正案 | 判断 | 状態 | 対応 |
|---|---|---|---|---|---|---|---|
| R2-1 | LOW | `infra/README.md` 12（`SEND_UNKNOWN`） | （code）「次のプレビューに警告が出る」が残っている。手で片付けると `draft_missing` の印が消える | 文を外し、手で `FAILED` にする前に「送信済み」を確かめると書く | 直す（文書） | fixed | 括弧の文を外し、警告が出ないことと、`draft_missing` のまま残った依頼の確かめ方を書いた |
| R2-2 | MEDIUM | `app/src/services/send-service.ts`（`deleteDraft`） | （ts）`draft_missing` の保存そのものが失敗すると、R1-1 の読み違えが残る。コメントから読み取れない | 記録に回数を残して見分ける、またはコメントに書いて受け入れる | 直す（コメントだけ）：1 回目に受け入れた窓で、計画にも書いてある。404 の直後の 2 秒の保存が失敗し、かつ人が下書きを送っていた場合に限る | fixed | `deleteDraft` のコメントに、残る場合を書いた |
| R2-3 | LOW | `app/src/services/send-service.ts`（`draft_unconfirmed`） | （ts）送信に成功した依頼では、残った下書きが知らされない | スライス 10 で、成功のときも知らせる | 直さない：このスライスに成功の道はない。レポートの引き継ぎに書いた | open | |
| R2-4 | LOW | `app/src/services/send-service.ts`（`send.draft_unconfirmed`） | （security）人の片付けが要るのに WARNING で、警告が鳴らない | ERROR にする | 直さない：残っているとは限らず、依頼者と承認者にメンション付きで知らせる。残ったことが確かな `send.draft_left` は ERROR のまま | open | |
| R2-5 | LOW | `app/src/services/send-service.ts`（`DRAFT_UNCONFIRMED_TEXT`） | （security）下書きの探し方が知らせにない | 依頼の時刻の前後で探すよう書く | 直さない：探し方は `infra/README.md` 12 にある | open | |
| R2-6 | LOW | `app/src/services/send-service.ts`（`createDraft`） | （code・security・ts）確実に作られていない 400・403・429 や、回数の保存だけが成功した場合にも「残っている可能性」と知らせる | 4xx では回数を戻す、または計画に書く | 直す（計画に書く）：余分に知らせる側の誤りで、害は小さい | fixed | 計画の「送信の状態」の `draftCreateAttempts` の行に書いた |
| R2-7 | LOW | `app/src/utils/mime.ts`（`ADDRESS_PATTERN`） | （ts）`a@.` のような、形の崩れたドメインを通す | ラベルごとに検査する | 直さない：顧客マスタと許可リストが `z.email()` で先に断る。ヘッダへの注入もできない | open | |
