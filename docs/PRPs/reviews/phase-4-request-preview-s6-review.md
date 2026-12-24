# レビュー記録: Phase 4 依頼からプレビューまで（phase 4）

- 計画: `docs/PRPs/plans/phase-4-request-preview.plan.md`
- レポート: `docs/PRPs/reports/phase-4-request-preview-report.md`
- ブランチ: `feat/phase-4-s6`
- スライス: 6 / 7

## 1 回目（2026-12-24）

- 対象: 未 commit の全変更（11 ファイル、本番コード +725 / -92 行・5 ファイル）。タスクごとのチェックポイントはレポートのスライス 6 の節
- レビュー役: `code-reviewer`（sonnet）、`typescript-reviewer`（sonnet）、`security-reviewer`（sonnet）
- 件数（重複をまとめた後）: CRITICAL 0 / HIGH 0 / MEDIUM 7 / LOW 12
- 修正前: `f6cb7b677828237b70fd4a852924695b6f999e88`

| ID | 重大度 | 場所 | 指摘 | 修正案 | 判断 | 状態 | 対応 |
|---|---|---|---|---|---|---|---|
| R1-1 | MEDIUM | `app/src/services/preview-flow.ts:92-225` | （typescript）`run` が約 135 行で、照合・前月案内・`files` の組み立て・投稿・保存の再試行が混ざる。`not_found` の分岐は 4 段の入れ子。`posted.ts` がないときも `preview_unsaved` とだけ記録され、保存の失敗と区別できない | 前月案内の判定・`files` の組み立て・保存の再試行を関数に切り出し、`ts` がない場合はループの前で分ける | 直す | fixed | `preview-flow.ts`：`prevMonthGuidance`・`buildFiles`・`savePreview`・`finishPosted`・`buildDraft` に切り出し、`run` は 49 行。`ts` がないときは再試行の前で分け、`problems: [missing_message_ts]` で保存の失敗と区別（挙動は変えず） |
| R1-2 | MEDIUM | `app/src/services/preview-flow.ts:194-224`、`app/src/services/firestore.ts`（`saveApprovalPreview`） | （typescript, security, code）`withTimeout` はトランザクションを止めないので、1 回目が時間切れの後にコミットされると、2 回目が `LeaseLostError` になり、保存済み（`PENDING`・`DONE`）なのに `preview_unsaved` の ERROR が出る | `saveApprovalPreview` を冪等にする。イベントが `DONE`・`replyMessageTs` 一致で、承認依頼が `PENDING`・`previewMessageTs` 一致なら成功とする | 直す | fixed | `firestore.ts`：`saveApprovalPreview` を冪等にした（イベント `DONE`・`replyMessageTs` 一致かつ承認依頼 `PENDING`・`previewMessageTs` 一致なら何も書かず成功。不一致は `LeaseLostError`）。`firestore.test.ts` と `preview-flow.test.ts`（実ストア）にテスト |
| R1-3 | MEDIUM | `app/src/services/drive.ts:77-85`、`app/tests/services/drive.test.ts` | （code, typescript）テストがいつも `driveClient` を注入し、既定の `GoogleAuth` の分岐を通らない。書き込みスコープを渡しても落ちるテストがない（TC-FR-06-01）。`as DriveListClient` が型の不一致を隠す | `googleapis` をモックし、`scopes` が `[DRIVE_READONLY_SCOPE]` だけで `auth` が `google.drive` に渡ることを確かめる。キャストは外せれば外し、外せなければ根拠を書く | 直す | fixed | `drive.test.ts`：`googleapis` をモックし、`driveClient` を省いたとき `scopes` が `[DRIVE_READONLY_SCOPE]` だけで `google.drive` の `auth` に渡ることを確認。`drive.ts` の `as DriveListClient` は不要で、外した（`tsc` 通過） |
| R1-4 | MEDIUM | `app/src/services/drive.ts:54-59,103` | （typescript, security）`id`・`name` が文字列でない要素を黙って捨てるため、部分的な一覧で対象を決める経路が残る（P-1 に反する）。`incompleteSearch` も見ていない | 不正な要素は値を含まない専用エラーで止め、`classifyPrepareError` で `TERMINAL_FAILED` にする。`fields` に `incompleteSearch` を足し、`true` なら `DriveLimitError` にする | 直す | fixed | `drive.ts`：不正な要素は `DriveSchemaError`（値を含まない）で止め、`fields` に `incompleteSearch` を足し `true` なら `DriveLimitError`。`prepare-service.ts` の `classifyPrepareError` で `DriveSchemaError` も非リトライ |
| R1-5 | MEDIUM | `app/src/services/drive.ts:103`、`app/src/services/firestore.ts`（`ApprovalRequestSchema.files`） | （security）プレビューから承認までの最大 72 時間に、同じ `fileId` の PDF が差し替え・改名されても検知できない。見た内容と違う請求書を送る経路になる | `md5Checksum` などを `files[]` に保存し、Phase 5 が承認時に照合して、違えば止める | 直さない：PRD と計画の契約にない要件の追加なので、Phase 5 の着手前に PRD で決める。GATE 2 でユーザーに示し、レポートの引き継ぎに書く。承認・送信の処理はまだなく、このスライスでは誤送付は起きない | open | |
| R1-6 | MEDIUM | `app/src/services/preview-flow.ts:216`、`app/src/services/prepare-service.ts` | （security）`preview_unsaved`・`post_unknown`・`post_ambiguous` などを知らせる手段が ERROR ログだけで、通知先がない | アラートの対象のイベント名を引き継ぎに明記し、アラートが入るまでは受入でログを手で確かめる | 直す（文書。アラート自体は計画どおり Phase 5 の最初に入れる） | fixed | レポート「後続への引き継ぎ」に対象のイベント名と受入での手動確認を記載 |
| R1-7 | MEDIUM | レポート「後続への引き継ぎ」 | （code）`POSTING` のまま残った承認依頼にも、Slack ではボタンが見える。押したときの応答が決まっていない | 「`PENDING` 以外では、無効であることと再依頼を ephemeral で返す」と引き継ぎに書く | 直す（文書） | fixed | レポート「後続への引き継ぎ」に `PENDING` 以外のボタンの応答を記載 |
| R1-8 | LOW | レポート「不変条件」の表 | （code）保存も `TERMINAL_FAILED` への更新も失敗したとき、「リース切れ後の `claimPrepare` が `POST_UNKNOWN` にする」とあるが、200 を返すので再試行は来ない | `RUNNING` のまま残り、自動では遷移しないと直す | 直す（文書） | fixed | レポートの表を実装に合わせて修正 |
| R1-9 | LOW | `app/src/domain/preview-formatter.ts:276` | （security）顧客マスタの会社名・担当者名に改行があると、プレビューに偽の `To:` 行が出て、承認者が見る宛先を偽装できる | 名前の改行・タブを空白にする | 直す（承認者が宛先を確かめる画面なので、LOW でも直す） | fixed | `preview-formatter.ts`：ヘッダーの会社名・担当者名の改行・タブ（U+2028・U+2029 含む）を空白にする `toSingleLine`。5 種の改行でテスト |
| R1-10 | LOW | `app/src/domain/preview-formatter.ts:249-255` | （security）`SEND_UNKNOWN` かつ `PUBLIC` のとき、公開中であることが表示されない。TC-FR-12-03 では、この組み合わせが通常の状態になる | `SEND_UNKNOWN` の行に共有状態と期限を併記する | 直す | fixed | `preview-formatter.ts`：`SEND_UNKNOWN` の警告に `SENT` と同じ形で共有状態と期限を併記（今の文言は残す）。PUBLIC・PRIVATE でテスト |
| R1-11 | LOW | `app/src/services/firestore.ts:422-459` | （typescript）`file_states` の `fileId` と文書 ID の一致を確かめていない。`targetMonth` は `2026-13` を、期限日は `2026-13-45` を通す | 不一致は `FileStateSchemaError` にし、月と日付の範囲を検証する | 直す | fixed | `firestore.ts`：`fileId` と文書 ID の不一致は `FileStateSchemaError`。`z.iso.date()` で実在する日付だけ、`targetMonth` は月 01〜12 だけ（`ApprovalRequestSchema` も）。テスト追加 |
| R1-12 | LOW | `app/tests/services/preview-flow.test.ts` | （code）`ApprovalStore` が Fake なので、プレビュー経路が作る下書きが `ApprovalRequestSchema` を通ることを、組み合わせて確かめるテストがない | 実際の `createApprovalStore`（Fake の Firestore）とつなぐテストを 1 件足す | 直す | fixed | `preview-flow.test.ts`：実際の `createApprovalStore` を `tests/fake-firestore.ts`（`firestore.test.ts` から切り出して共有）につなぎ、`PENDING` で保存され `ApprovalRequestSchema` を通ることを確認 |
| R1-13 | LOW | `app/src/services/prepare-service.ts:44,450,451`、`app/src/utils/logger.ts:15` | （code）暫定案内を消したので `'accepted'` を使う本番の経路がない | 消すか、残す理由を書く | | open | |
| R1-14 | LOW | `app/src/services/firestore.ts`（`beginApprovalPosting`） | （code）孤立した `POSTING` の文書が、顧客名・宛先を持ったまま残る | Phase 6 の失効バッチで扱う。引き継ぎに書く | 直さない：Phase 6 で扱う（引き継ぎに記載） | open | |
| R1-15 | LOW | `app/src/services/prepare-service.ts:30` | （security）Drive はレート制限を HTTP 403 でも返すが、再試行せずに終わる | `reason` が rate 系のときだけ再試行にする | | open | |
| R1-16 | LOW | `app/src/services/preview-flow.ts:120,139` | （security）同じ請求書を再アップロードして `fileId` が変わると、送信済みの警告が出ない | 差し替えの運用を決めるか、ファイル名でも履歴を引く | 直さない：R1-5 と合わせて Phase 5 の着手前に決める（引き継ぎに記載） | open | |
| R1-17 | LOW | `app/src/services/drive.ts:84`、`app/src/services/preview-flow.ts:138` | （security）スコープは `drive.metadata.readonly` で足りる。保存する `webViewLink` は未検証の値 | スコープを絞る。使う側で `sanitizeDriveUrl` を通す | 直さない：スコープは計画の D9 のとおり。`webViewLink` は表示のときに必ず検証する（引き継ぎに記載） | open | |
| R1-18 | LOW | `app/src/services/preview-flow.ts:29-47`、`app/tests/services/drive.test.ts:115` | （typescript）helpers の引数が長い。`PrepareTaskResult` の型だけの循環がある。タイムアウトのテストが実時間 20ms に依存する | 引数をまとめ、型を別ファイルに移し、疑似タイマーを使う | | open | |
| R1-19 | LOW | `app/src/index.ts:71-76` | （code）`start()` の結線がどのテストにも通らず、型だけで守られている | 組み立てを関数に切り出してテストする | 直さない：スライス 7 の `dev` 実機受入で、実際の設定での動作を確かめる | open | |

## 2 回目（2026-12-24）

- 対象: 1 回目の後の修正の差分（`git diff f6cb7b677828237b70fd4a852924695b6f999e88 50601e1eef6d922a18fea0d18e4ed040b176faad`）と、1 回目の指摘
- レビュー役: `code-reviewer`（sonnet）、`typescript-reviewer`（sonnet）、`security-reviewer`（sonnet）
- 件数: CRITICAL 0 / HIGH 0 / MEDIUM 0 / LOW 4
- 結果: R1-1〜R1-4・R1-6〜R1-12 は、どれも解決を確認した。CRITICAL・HIGH の `open` は 0 件なので、レビューを終わる。残る MEDIUM は R1-5 だけ（Phase 5 の着手前に PRD で決める）

| ID | 重大度 | 場所 | 指摘 | 修正案 | 判断 | 状態 | 対応 |
|---|---|---|---|---|---|---|---|
| R2-1 | LOW | `app/src/domain/preview-formatter.ts:349-366` | （security）聞き返しの文の会社名は 1 行にしていない。承認ボタンのない案内なので、宛先の偽装にはならない | `toSingleLine` を通す | | open | |
| R2-2 | LOW | `app/src/domain/preview-formatter.ts:215-218` | （security）メール本文のプレビューの会社名・担当者名は 1 行にしていない | Phase 5 で本文を組み立てるときに、1 行にする処理を共通にする | | open | |
| R2-3 | LOW | `app/src/services/firestore.ts:616-624` | （typescript, security）保存済みの判定がリーストークンと `eventId` を見ないことが、JSDoc から読み取りにくい。今は `requestId === eventId` なので実害はない | JSDoc に書き足し、`eventId` の一致も条件にする | | open | |
| R2-4 | LOW | `app/src/services/drive.ts` | （typescript）`incompleteSearch` と上限の超過が同じ `DriveLimitError` になり、ログで原因を分けられない | エラーを分ける | | open | |
