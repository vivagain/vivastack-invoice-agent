# Implementation Report: Phase 5 承認から送信まで

- **計画**: `docs/PRPs/plans/phase-5-approval-send.plan.md`
- **PRD**: `docs/PRPs/prds/vivastack-invoice.prd.md`（Phase 5、Status: `in-progress`）

## スライス 1（2026-12-25、ブランチ `feat/phase-5`）

### 概要

プレビューが、置き直した請求書の送信済みと訂正版を見分けるようにした。Drive の `sha256Checksum` と請求書のキー（`26-0731-1_cls` の形）を取り、`file_states` をファイル ID とキーの両方で探し、「未送信・同じ内容・訂正版・内容が変わった・結果不明」を判定して、表示とメールの文面に反映する。ハッシュ値を取れない PDF があれば、ボタンを出さずに知らせる。Slack の入口（`app/src/receiver/`）・`index.ts`・`env.ts`・infra・Gmail には触れていない。

### タスク一覧

| タスク | 内容 | 状態 | チェックポイント（tree） |
|---|---|---|---|
| Task 1 | ハッシュ値と請求書のキー（`drive.ts`・`drive-matcher.ts`・`invoice-request.ts`） | 完了 | `352237e015ac37f087ac6e18a13bbd320ea13be3` |
| Task 2 | 履歴の契約・検索・判定（`firestore.ts`・`invoice-history.ts`） | 完了 | `687fa944b87686f56c33f54c2fb1d033dc5bd355` |
| Task 3 | 文面・表示・プレビューの処理（`invoice-email.ts`・`preview-formatter.ts`・`preview-flow.ts`・`jst-date.ts`） | 完了 | `ddc6709695798b5c2be6c164f3ddfabbe8adb8ff` |

### TDD の記録

| タスク | RED（コマンドと失敗の要約） | GREEN |
|---|---|---|
| 1 | `pnpm vitest run tests/domain/drive-matcher.test.ts tests/domain/invoice-request.test.ts tests/services/drive.test.ts` → 3 ファイル 11 件失敗（`invoiceKeyOf` がない、`fields` に `sha256Checksum` がない、`sha256` が入らない、16 桁の採番が通る） | 72 件通過 |
| 2 | `pnpm vitest run tests/domain/invoice-history.test.ts` → モジュールがなく読み込みに失敗。`pnpm vitest run tests/services/firestore.test.ts` → 16 件失敗（新しい項目の契約・`findFileStatesByInvoiceKeys` がない） | 12 件・92 件通過 |
| 3 | `jst-date.test.ts` 5 件失敗、`invoice-email.test.ts` はモジュールなし、`preview-formatter.test.ts` 11 件失敗、`preview-flow.test.ts` 18 件失敗（呼び出しの順・新しい表示・ハッシュ値なしの案内がない） | 各ファイル通過。`pnpm check` で 883 件通過 |

### 実装した内容（レビューで足した 3 点を含む）

- **A-12（対象のファイル自身の共有状態）**：`approval_requests.files[]` は、対象のファイル自身（`shareStatus`・`shareExpiresAt`）と、最後の送信（`lastFileId`・`lastRequestId`・`lastShareStatus`・`lastShareExpiresAt`・`alreadySent`・`lastSentAt`・`lastSendStatus`）を別の項目にした。`REVOKE_FAILED` は履歴によらず警告し、`PUBLIC` は最後に送ったファイルが自分でないときに警告する（テストあり）。
- **A-19（採番は 15 桁まで）**：`STRICT_FILENAME_RE` を `(\d{1,15})` にした。`1`・`01`・`99`・15 桁は通り、16 桁は通らない（`invoice-request.test.ts`）。キー（`invoiceKeyOf`）と契約の正規表現も 15 桁までにそろえた。
- **F10（新しい文のエスケープ）**：新しく出す日時・状態・期限・ファイル名は `toSingleLine` と `escapeMrkdwn` を通す（`inline`）。`<!channel>` と改行を入れても、そのままの文字で 1 行に出ることをフォーマッタとプレビューの処理の両方でテストした。

### 検証

| 項目 | 結果 |
|---|---|
| `pnpm check`（静的検査・型検査・カバレッジ付きテスト） | 合格（883 件、行カバレッジ 93.83%） |
| `pnpm vitest run`（スライス 1 の対象） | 合格 |
| `git diff --stat origin/main...HEAD -- app/src/receiver app/src/index.ts app/src/app.ts app/src/config` | 何も出ない |
| `markdownlint-cli2`（計画・レポート） | 合格（0 件）。`yamllint .` は `app/pnpm-workspace.yaml` の警告 1 件だけ（変更していないファイル） |

### 計画からの逸脱

- `buildInvoiceEmail` は、署名の「未設定のときの代わりの文言」を持たず、署名の全文（`signature`）を受ける。代わりの文言は `buildEmailPreview`（プレビュー側）が決める。送信側が、未設定の文言をそのまま送らないため。
- `resolveSendHistory` は、渡した記録の型をそのまま `last` に返す総称型にした（`FileState` の `Timestamp` を、表示用の変換の前に保つため）。`ShareStatus` の型は `preview-formatter.ts` から `invoice-history.ts` に移した（ほかに import している所はない）。
- D13 は逸脱ではなく、計画の表の「ID だけが同じ」を、キーが違う場合と読んだ。PRD の FR-15 に合う（ID もキーも同じでハッシュ値だけが違う場合は `correction`。`content_changed` は、ID だけが同じでキーが違う場合）。
- ハッシュ値のない PDF の確認は、`file_states` を読む前に行う（読む回数を減らすため）。計画の「照合が成功した後」の範囲内。
- 既存のテストのうち、`file_states` の文書・`approval_requests` の下書き・`FilePreviewState` の部品は、新しい必須の項目に合わせて直した。`fake-firestore.ts` に 1 項目の `in` の検索（`where().get()`）と `queryCalls` を足した。`prepare-service.test.ts` の承認ストアの部品に `findFileStatesByInvoiceKeys` を足した。

### 確かめられなかったこと

- `dev` の Slack での表示（外部のサービスは呼んでいない）。

### レビューの指摘の修正（1 回目。R1-1〜R1-12）

- **R1-1・R1-2**：`resolveSendHistory` の結果に `otherRevokeFailed`（真偽値）を足した。対象のファイル以外で、ID かキーが合う記録（送信を試みた記録に絞る前の全記録。最後の送信より前のものも含む）に `REVOKE_FAILED` があれば `true`。`approval_requests.files[]`（必須の `z.boolean()`）と `FilePreviewState` までつなぎ、履歴の種類によらず「🚨 この請求書の以前のファイルの共有解除に失敗しています（REVOKE_FAILED）」の 1 行を出す（対象のファイル自身の行とは別の文）。`PUBLIC` は対象にしない。先に失敗するテストを書いて確かめた（ドメイン 5 件・フォーマッタ 6 件・プレビュー処理 2 件が RED）。
- **R1-3**：訂正版で、最後に送ったファイルが対象のファイル自身（上書き）のとき、「⚠️ 送信済みのファイルに上書きされています」を足した。`PUBLIC` は「共有中のため」、`REVOKE_FAILED` は「共有の解除に失敗しているため」、取引先の手元のリンクで承認の前に訂正後の内容が見える、と書く。それ以外の共有状態では見えるとは書かない。承認のボタンは残す。
- **R1-4**：`resolveHistories` は、対象と同じ順の「ファイルと判定の組」を返す。判定がないファイルは作れず、`?? 'unsent'` の既定値をなくした。
- **R1-5**：SHA-256 の正規表現（`SHA256_HEX_PATTERN`）・請求書のキーの形（`INVOICE_KEY_PATTERN`）・採番の上限（`MAX_SEQUENCE_DIGITS` = 15）を `domain/invoice-history.ts` に置き、`firestore.ts`・`drive.ts`・`invoice-request.ts`（ファイル名の正規表現）が import する。向きは `services/` から `domain/` だけ。
- **R1-6**：`SHARE_STATUSES`・`SEND_HISTORIES`（`as const`）を `domain/invoice-history.ts` に置き、型と `z.enum` の両方がここから作る。
- **R1-7**：2026-12-25 に、メインのセッションが `dev` の Firestore を読み取りで確かめた。`file_states` は 0 件、`approval_requests` は 17 件で新しい項目がなかった。`where('invoiceKey','in',…)` も、実際の Firestore でエラーなく動いた（結果は 0 件）。「確かめられなかったこと」から、この 2 つを外した。
- **R1-8**：ID もキーも同じでハッシュ値だけが違うと `correction` になり、`last.fileId` が対象と同じになるテストを足した。D13 の項を直した。
- **R1-9**：`fake-firestore.ts` は、`in` に 31 件以上を渡すと例外を投げる。
- **R1-10**：`byNewestSend` の同時刻の比べ方を、`localeCompare` から文字コードの順（降順）にした。ロケールで結果が変わるテストを先に書いて確かめた。
- **R1-11**：プレビュー処理のテストの名前を内容に合わせ、保存済みのファイル名に `<!channel>` を入れた検査を足した（Drive の名前は命名規則を通ったものだけ表示されるので、保存済みの名前は出ない）。
- **R1-12**：メールのテストに、通常の文面で複数のファイルを並べる場合と、担当者名が空白だけ（全角空白を含む）の場合を足した。
- 直さなかった指摘（R1-13〜R1-17）は、レビュー記録の判断のとおり。

検証（修正後）：`pnpm lint` 0・`pnpm typecheck` 0・`pnpm test:coverage` 0（32 ファイル・909 件、行カバレッジ 93.88%）。

### 次のスライスへの引き継ぎ

- 「Phase 6・7 への引き継ぎ」（計画）は、フェーズの完了のチェックリストの項目なので、最後のスライスのレポートに写す。
- スライス 2 は、この変更の前に作られた `PENDING` の依頼（新しい項目がない）を「無効なプレビュー」として扱う。
- 上書きの警告は、訂正版（`correction`）のときだけ出る。最後の送信が結果不明のときと、改名でキーも変わったときは、上書きされていても、送信済み・結果不明の警告と共有の状態だけが出る（レビューの R2-3）。
- `dev` へのデプロイの後に、実際の PDF で `sha256` が取れてプレビューが出ることを確かめる（レビューの R1-15）。

## スライス 1 の後の修正：Drive がハッシュ値を返さない PDF（2026-12-25、ブランチ `fix/drive-hash-fallback`）

### 起きたこと

スライス 1（PR #40）を `dev` にデプロイした後、テスト用の PDF への依頼が、すべて「ハッシュ値を取得できないため、送信できません」という案内になった（Phase 8 のスライス 4 の受入で気づいた）。レビューの R1-15 で、デプロイの後に確かめるとしていた点である。

### 原因

Drive が、この PDF の `sha256Checksum` を持っていない。所有者のアカウントで `files.get` を呼ぶと、`md5Checksum` と `size` だけが返る（`VS26-1231-01_TEST.pdf`。ユーザーが API Explorer で確認）。R1-15 が推測した「大文字などの別の形」ではない。公式の仕様は「あれば返す」で、どの PDF にないかは書かれていない。

### 直したこと

- `app/src/services/drive-content.ts`（新規）：依頼の対象のうち、Drive がハッシュ値を返さない PDF だけを読み、SHA-256 を計算する。中身は保存せず、読みながら計算する。上限は 1 件 20 MiB・30 秒、全体で 60 秒。
- 計算できなかったときの扱い：

  | 失敗 | 扱い |
  |---|---|
  | 上限より大きい、見つからない（404）、ダウンロードの禁止（403） | 今までどおり承認のボタンを出さずに知らせる。理由は、ログの `drive.hash_file_too_large`・`drive.hash_read_refused` で分かる |
  | 利用の制限（403 の `userRateLimitExceeded` など・429）、時間切れ、通信・Drive の一時的な失敗 | Cloud Tasks の再試行に任せる |
  | ほかの 403（アプリの権限が外れたなど）、全体の 60 秒を過ぎた | 失敗を知らせて終える。ERROR のログが出るので、警告が届く |

- 権限は増やしていない（`drive.readonly` のまま）。
- PRD の FR-08・TC-FR-06-06・Decisions Log と、計画の Task 12（送信前の照合も同じ部品を使う）を直した。

### TDD の記録

- RED：`tests/services/drive-content.test.ts`（モジュールなし）と、`tests/services/preview-flow.test.ts` の 4 件が失敗。
- GREEN：本物の `@googleapis/drive` のクライアントをローカルの HTTP サーバーにつなぎ、中身の読み込み・403・途中で止まる・途中で切れる場合も確かめた。
- ストリームで読む要求では、エラーの理由（`reason`）が `response.data` でなく、`message` に JSON の文字列で入る。偽のクライアントだけでは気づけず、本物のクライアントのテストが見つけた。Phase 5 の送信で 403 を分けるときも同じ点に注意する。

### レビュー（commit の前）

`typescript-reviewer` と `security-reviewer`：CRITICAL 0 / HIGH 0 / MEDIUM 2（重複をまとめた後）。

- 直した MEDIUM：403 をすべて「読めない PDF」として扱っていた。上の表のとおりに分けた。
- 直さない MEDIUM：PDF を 1 件ずつ読むので、大きい PDF が多いと 60 秒を過ぎうる。請求書は小さく、過ぎても失敗を知らせて警告も届くので、並行して読む複雑さを足さない。
- 直した LOW：ログに依頼の ID を足した、JSDoc、上限を超えたら読み込みを止めることのテスト。
- 直さない LOW：一覧で `size` を取って照合する（途中で切れた読み込みは例外になり、送信の前の照合でも止まる）。

### 確かめること

- `dev` へのデプロイの後に、同じ依頼でプレビューが出ること（マージの後に行う）。
