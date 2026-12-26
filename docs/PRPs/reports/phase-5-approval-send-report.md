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

## スライス 2（2026-12-25、ブランチ `feat/phase-5-s2`）

### 概要

プレビューのボタンに、承認用と拒否用の別々の承認コード（案 A）を入れ、受け口が `/slack/interactions` でボタンの操作を受けて、本体の `/internal/tasks/decision` に渡す。本体は、文書・チャンネル・メッセージの `ts`・承認コード・状態・承認者・72 時間の期限を順に確かめ、押した本人だけに返事を出す。すべて通った正しい承認・拒否にも「この操作はまだ使えません」と返し、`approval_requests` の状態は変えない（確定はスライス 3・5）。

### タスク一覧

| # | タスク | 状態 | チェックポイント（tree） |
|---|---|---|---|
| 4 | 承認コードと、受け口の `/slack/interactions` | 完了 | `908779a460c5000d96a639e298ecc5f63f2e4d46`（タスク 5・6 と同じ。下の「計画からの逸脱」） |
| 5 | 操作の判定と、本人への返事 | 完了 | 同上 |
| 6 | manifest と手作業 | 完了（manifest。Slack の管理画面の設定は、マージとデプロイの後にユーザーが行う） | 同上 |

### TDD の記録

どのタスクも、先にテストを書き、失敗を確かめてから実装した。

- 承認コード（`approval-code.ts`）・ボタンの操作の検査（`slack-interaction.ts`）：モジュールがなく 2 ファイルとも失敗（RED）→ 実装して 32 件が通った（GREEN）。
- ボタンの値（`preview-formatter.ts`）：`{requestId}.{code}` のテストが 1 件失敗 → 通った。
- `approval_requests` の契約（`approveCodeHash`・`rejectCodeHash`）：4 件が失敗 → 通った。プレビューの処理（`preview-flow.ts`）：既存の 1 件と新しい 2 件を含む 6 件が失敗 → 通った（ハッシュ値だけを保存すること・ボタンのコードと一致すること・コードがログに出ないこと）。
- `tasks-rest.ts`（`enqueueDecisionTask`）：`prepare` の関数をパスと名前を受ける形に共通化した。既存の `prepare` のテスト 13 件を変えずに通した（共通化で、不正な ID の例外が同期から非同期に変わったので、`async` に戻して通した）。
- 受け口（`server.ts`）：`/slack/interactions` のテスト 19 件が、先に 404 で失敗 → 通った（1 件は、テストの本文が 256 KB を超えていたのでテストを直した）。
- `postEphemeral`：4 件が失敗することを、実装を元に戻して確かめた → 通った。
- 本体：`decision-store`・`decision-service`・`internal-decision` のテストを先に書き、モジュールがない状態から通した。`app.test.ts` の `decision` の 2 件が先に 403 で失敗 → ルーターを 2 ルートに直して通った。
- 受け口 → 本体の結びつき（`task-auth.test.ts`）：受け口が作る `decision` のタスクが、本体の許可・`aud`・本文の検査を通ること、`…-tasks` は 403、`…-intake` で `/internal/tasks/send` は 403 であること、ペイロードの固定値（`DECISION_PAYLOAD_OF_RECEIVER_V1`）を足した。

### 実装した内容

- `domain/approval-code.ts`（新規）：32 バイトの乱数の base64url（43 文字）・SHA-256・一定時間の比較（どちらも 32 バイトにそろえてから `timingSafeEqual`。形が誤ったハッシュ値は、例外でなく `false`）。
- `domain/slack-interaction.ts`（新規）：`block_actions` の検査。値は `actions[0].value` から読み、`message` のブロック・`response_url`・`trigger_id` はタスクに入れない。コードのない古い値は `code: null`。受け口が読み込むので、zod を import しない。承認・拒否のボタンなのに項目の形が想定と違うものは、`ignored` でなく `malformed`（`problems` に項目の固定の名前だけ）で返す。
- `receiver/server.ts`・`compose.ts`：`POST /slack/interactions`。署名の検査は `/slack/events` と同じ関数（`readSignedBody`）。本文の上限は 256 KB（`/slack/events` は 64 KB のまま）。成功は本文なしの 200、投入の失敗は 500、本文が `payload` の JSON でないときは 400、別のチャンネル・知らない `action_id` は投入せずに 200（INFO）。形が誤っている承認・拒否のボタン（`malformed`）は、ERROR（`slack.interaction_malformed`）を残して、投入せずに本文なしの 200。
- `services/tasks-rest.ts`：`enqueueDecisionTask`。名前を付けない。`prepare` のタスクの形（名前・URL・OIDC）は変えていない。
- `services/firestore.ts`：`ApprovalRequestSchema` に `approveCodeHash`・`rejectCodeHash`（SHA-256 の 16 進）を必須で足した。`withTimeout`・`resolveStoreConfig` を export した（decision-store が使う）。
- `services/decision-store.ts`（新規）：`approval_requests` の読み取りだけ。契約に合わない文書（新しい項目がない、デプロイ前の `PENDING` を含む）は例外にせず、合わない項目のパス（値は含めない・重複なし・20 件まで）を付けた `invalid` を返す。
- `services/decision-service.ts`（新規）：確かめる順番は ①文書・チャンネル・`ts` ②コード ③状態 ④承認者 ⑤期限。返事は計画の表のとおり。返事は `handleDecision` で 1 回だけ出し、戻り値は返事の理由だけ（200 はハンドラが決める）。返事が届かなくても 200（WARNING）。Firestore の読み取りの失敗は例外にして、Cloud Tasks に再試行させる。
- `handlers/internal-decision.ts`（新規）：`z.strictObject` の検査。不正な形は ERROR を残して 200。
- `app.ts`・`utils/oidc-auth.ts`：`createPrepareRouter` を `createReceiverRouter` にして、`prepare` と `decision` の 2 ルートを同じ規則（完全一致・POST だけ・認証は本文の解析より前）で作る。`decisionOidcAuth` は `…-intake` だけ。`prepare` の許可（`…-tasks` と `…-intake`）は変えていない。`decision` の本文の上限は 8 KB、`prepare` は 64 KB のまま。
- `services/slack-poster.ts`：`postEphemeral`（`chat.postEphemeral`）。`SlackPoster` の型は変えず、`SlackEphemeralPoster` を足した。
- `utils/logger.ts`：`component` に `decision`、`outcome` に `invalid_request`・`code_mismatch`・`not_approver`・`expired`・`not_available` を足した。
- `slack/manifest.dev.yaml`：`settings.interactivity`（`is_enabled: true`、`request_url` は `event_subscriptions` と同じホストの `/slack/interactions`）。`bot_events` は `app_mention` だけのまま。

### 検証

| 項目 | 結果 |
|---|---|
| `cd app && pnpm check` | 合格（38 ファイル・1,146 件、行カバレッジ 94.86%。レビューの修正の後） |
| `pnpm vitest run tests/receiver tests/app.test.ts tests/services tests/handlers` | 合格（18 ファイル・481 件） |
| `docker build -t viva app && docker run --rm viva node src/receiver.ts` | イメージのビルドは成功。設定なしでは `config.invalid`（`APP_ENV must be "dev" or "prod"`）で終わった。作ったイメージは消した |
| 受け口が読み込むファイル数（`tests/receiver/startup.test.ts` と同じ測り方） | 137（上限 160。前は約 135。増えたのは `slack-interaction.ts` と `approval-code.ts` の 2 つ）。Express・Google のライブラリ・`@slack` は読み込まない。zod は、前から `config/receiver-env.ts` が読み込んでいる（増えていない） |
| `markdownlint-cli2 "**/*.md" "#**/node_modules"` | 0 件 |
| `yamllint .` | 警告 2 件だけ（`.yamllint`・`app/pnpm-workspace.yaml` の `document-start`。変更していないファイル） |

### 計画からの逸脱

- **チェックポイントは、タスク 4・5・6 を 1 つにまとめた。**3 つのタスクを続けて進め、タスクごとの区切りで取るのを怠った。tree は、3 つのタスクがそろい、`pnpm check` が通った時点のもの 1 つ（上の表。コードだけで、この節とチェックリストの更新は含まない）。この tree には、メインのセッションが書いた `docs/PRPs/reports/phase-8-slack-receiver-report.md` の未 commit の変更も入っている（触っていない）。
- **本番コードが、見込みの 600 行・15 ファイルを超えた。**測った値は、追加 約 750 行（既存のファイルへの追加 約 280 行＋新規 467 行）、削除 約 50 行、19 ファイル（`app/src` 18 ファイル＋manifest。新規 5・更新 13。レビューの修正の後）。半分以上はドキュメントコメントとテストしやすさのための分割。無理に削らず、そのまま報告する。分け直す場合の候補は、`decision-service.ts`（182 行）と `decision-store.ts`（71 行）を、スライス 3 の拒否の確定と同じ PR に回す案（ただし、このスライスの「本人への返事」が欠ける）。
- **`SENT_SAVED` の返事は、まだない。**計画の表は「`PROCESSING` は『送信の処理中です』（`SENT_SAVED` なら『送信済みです』）」だが、`send.phase` はスライス 5 で契約に入る。今は `PROCESSING` を、いつも「送信の処理中です」と返す。スライス 5 で足す。
- `POSTING` は、`previewMessageTs` が `null` なので、③の前の「`ts` が合わない」で「無効」になる。③の表にも `POSTING → 無効` を持たせてある（`previewMessageTs` が入った `POSTING` はありえないが、念のため）。
- 受け口の応答は、ボタンの操作に限り、本文なしの 200（`{}` を返さない）にした。計画の「本文なしの 200」のとおり。`/slack/events` の応答は変えていない。
- `fake-firestore.ts` に、1 文書の読み取り（`doc(id).get()`）を足した。`tests/approval-request-fixture.ts` を新しく作り、判定のテストで共有する。

### 確かめられなかったこと

- Slack の実機での確認（外部のサービスは呼んでいない）。次は、マージとデプロイの後にユーザーが行う：管理画面の Interactivity を有効にして `request_url` を設定し、`dev` でボタンを押して「この操作はまだ使えません」が本人だけに出ること。
- ボタンの操作のデータに、元のメッセージのブロックが入ること（計画の Notes の未確認のまま。コードは、入っても入らなくても動く。入ったときの大きさは 256 KB の上限に収まる）。
- `chat.postEphemeral` がスレッドの中で本人に見えること（公式の資料では、配信は保証されない。失敗しても 200 で終え、WARNING を残す）。
- Cloud Tasks の `decision` のタスクが、実際の `dev` の `…-intake` の OIDC で通ること（テストでは、設定から作った 2 つのアカウントと `aud` で確かめた）。
- `dev` の `approval_requests` に残る、新しい項目のない `PENDING` の文書への実際の応答（テストでは「無効」の返事になることを確かめた）。

### レビューの指摘の修正（1 回目。R1-1〜R1-5・R1-7〜R1-10）

記録は `docs/PRPs/reviews/phase-5-approval-send-s2-review.md`。R1-6・R1-11〜R1-13 は、記録のとおり直さない。振る舞いが変わるものは、先にテストを書き、失敗を確かめてから直した。

- R1-1：`SLACK_USER_ID_PATTERN`・`SLACK_TS_PATTERN` を `slack-interaction.ts` から export し、`internal-decision.ts` の zod が使う。依頼 ID は `isValidEventId`。同じ値の一覧（依頼 ID 13・ユーザー ID 9・`ts` 10・コード 9 の 41 件）を、受け口の検査と本体の zod の両方に通し、結果が一致することを確かめるテストを足した（`internal-decision.test.ts`）。
- R1-2：`checkRequest` は `kind`（`reply` か `checked`）で判別する union を返す。状態・承認者・期限の判定は `judge`。返事は `handleDecision` で 1 回だけ。`handleDecision` は返事の理由だけを返し、200 はハンドラが決める（`DecisionResult` と `httpStatus` をやめた）。確かめる順番・ログの名前と重大度・返事の文は変えていない。
- R1-3：`parseBlockActionsPayload` に `malformed` を足した（`channel.id` が文字列でない・`action_id` を文字列として読めない・許可したチャンネルの承認・拒否のボタンでユーザー ID・`ts`・ボタンの値のどれかが誤っている）。受け口は `slack.interaction_malformed` を ERROR（`outcome` は `invalid_request`。許可リストは変えていない）で残して、投入せずに本文なしの 200。`problems` は固定の名前（`channel_id`・`action_id`・`user_id`・`message_ts`・`button_value`）だけ。テストで、値と承認コードがログに出ないことを固定した。別のチャンネル・知らない `action_id`・別の種類の操作は、今までどおり INFO。
- R1-4：`decision-store.ts` の `invalid` に、zod の issue のパス（`files.0.sha256` など。値・メッセージなし・重複なし・20 件まで）を持たせた。文書の `requestId` が文書 ID と違うときは `requestId`。`decision.invalid_request`（WARNING のまま）の `problems` に、`['missing']` か `['invalid', …パス]` を出す。ロガーは、`problems` の 1 件ごとに 256 文字までで（超えると `[invalid]`）、件数の制限はないので、件数の制限は decision-store に置き、ロガーの側はパスの形が通ることと長さの制限をテストで固定した（`logger.ts` は変えていない）。
- R1-5：`receiver-env.ts` のコメントを、`prepare` と `decision` に直した。infra の 3 か所は触っていない（下の引き継ぎ）。
- R1-7：`channel_mismatch` のときは `threadTs` を渡さない（`ts_mismatch` だけのときは、これまでどおりスレッドに返す）。
- R1-8：`matchesApprovalCode` が `hashApprovalCode` を使う。R1-9：`ACTIONS` の `action_id` を型ガード（`isDecisionActionId`）にして、断定をなくした。R1-10：テスト名を `reads the request exactly once, by its id` にした。

### 次のスライスへの引き継ぎ

- スライス 4 で、infra の 3 か所（`infra/modules/gcp-app/identities.tf:20`・`receiver.tf:66`・`service.tf:102`）のコメントを直す（「受け口のアカウントは `prepare` だけ」でなく、`prepare` と `decision`。R1-5）。
- スライス 3（拒否の確定）は、`decision-service.ts` の「すべて通った」の分岐（`not_available`）を、`reject` のときだけ確定に置き換える。確定は、①〜⑤をトランザクションの中でやり直す（`decision-store.ts` に足す）。再試行のために、コードの検査の後に「`REJECTED` で同じ人の拒否で `notifiedAt` が空」を見る（Task 7）。
- スライス 5 は、`approve` の分岐と、`PROCESSING` の `send.phase`（`SENT_SAVED` なら「送信済みです」）を足す。
- 承認コードの平文は、ボタンの値と Cloud Tasks の `decision` の本文にだけ現れる。ログ・エラー・例外のメッセージ・Firestore には出ない（受け口・本体・プレビューの処理のテストで固定した）。スライス 3 以降でも同じにする。
- `decision` のペイロードの形を変えるときは、`prepare` と同じ規則（本体が新旧の両方を受ける PR を先に出す）に従う。固定値は `task-auth.test.ts` の `DECISION_PAYLOAD_OF_RECEIVER_V1`。
- Q1 の案 A の限界（計画の Q1）は変わらない。`prod` の前（Phase 7 の着手の条件）に、案 B か C に強めるかを決め直す。

## スライス 3（2026-12-25、ブランチ `feat/phase-5-s3`）

### 概要

拒否のボタンを確定する。拒否の操作が確かめ（①〜⑤）を通ると、確定のトランザクションの中で①〜⑤をもう一度行い、`REJECTED`・`approvedBy`（押した人）にする。その後、プレビューを「要約を残す」形（拒否した人・会社名・対象月・ファイル名。ボタンなし）に替え、`notifiedAt` を保存する。承認は今までどおり「この操作はまだ使えません」（確定はスライス 5）。Drive・Gmail・`send_logs`・infra・manifest には触れない。

### タスク一覧

| # | タスク | 状態 | チェックポイント（tree） |
|---|---|---|---|
| 7 | 拒否の確定 | 完了 | `d8aa23dfa3fa9da50ae75beb62d138c7618ad514`（コードとテスト。この節と計画の Status は含まない） |

### TDD の記録

先にテストを書き、層ごとに実装した。

- `notifiedAt`（契約）：新しい文書が `notifiedAt: null` で作られること、項目のない文書が `null` として通ること、不正な値は通らないことの 2 件が失敗 → 通った。
- `updateMessage`（`chat.update`）：3 件が失敗 → 通った。
- `buildRejectedMessage`：5 件が失敗 → 通った。
- ストア（`confirmRejection`・`markNotified`）、判定の規則（`decision-examination.ts`）、サービス、結びつきのテスト（`decision-service-reject.test.ts`・`decision-reject-flow.test.ts`）：実装より先に書いたが、実装がない状態では型の検査で止まるため、そのままの失敗は実行していない。代わりに、実装の後に 3 通りの意図的な誤り（元に戻した）を入れて、テストが落ちることを確かめた：
  - 確定のトランザクションの中で判定をやり直さない → 11 件が失敗（確定と同時の別の操作・時刻の経過・同時押し・連打）。
  - 表示のやり直しの条件から `notifiedAt` が空であることを外す → 2 件が失敗。
  - 表示・`notifiedAt` の失敗を 503 にせず成功扱いにする → 4 件が失敗。
- ハンドラの 503（`retryable_error`）：実装を外して 1 件が失敗することを確かめた → 通った。

### 実装した内容

- `services/decision-examination.ts`（新規。約 190 行）：確かめる規則（①〜⑤と「表示のやり直し」）を、外に何も起こさない 1 つの関数 `examineDecision` にした。サービスの読み取りの結果と、ストアの確定のトランザクションの中の、どちらもこの 1 つを使う（規則を二重に書かない）。ログはここでは出さず、記録するべきもの（イベント名・重大度・outcome・`problems`）を値で返す（Firestore がトランザクションの関数を複数回呼んでも、副作用が重ならない）。`DecisionReply`・`DecisionLookup` もここに置いた（`decision-service.ts`・`decision-store.ts` から再 export。既存の import は変えていない）。
- `services/decision-store.ts`：`confirmRejection`（トランザクションの中で文書を読み直し、渡された判定を行い、`proceed` のときだけ `REJECTED`・`approvedBy`・`updatedAt` を書く。それ以外は何も書かずに判定を返す）と、`markNotified`（`notifiedAt` を保存する。すでにあれば最初の日時を残す。`REJECTED` でない文書は例外）。`createDecisionStore` は、時計を受けるようにした（`clockOrOptions`）。
- `services/decision-service.ts`：`handleDecision` が、読み取り → 判定 →（拒否なら）確定 → 表示の更新 → `notifiedAt` の保存。結果は `DecisionOutcome`（`DecisionReply`・`reject_confirmed`・`retryable_error`）。確定の後の表示の更新の失敗と `notifiedAt` の保存の失敗は、どちらも `retryable_error`（WARNING の `decision.display_failed`・`decision.notify_unsaved`。値は出さない）。確定は INFO の `decision.rejected`。承認は今までどおり `not_available`。
- `handlers/internal-decision.ts`：`retryable_error` のときだけ 503（`prepare` と同じ形の `{ status }`）、それ以外は 200。
- `services/slack-poster.ts`：`updateMessage`（`chat.update`。`SlackMessageUpdater`）。
- `domain/preview-formatter.ts`：`buildRejectedMessage`。「拒否しました」・`<@ユーザー ID>`・会社名・対象月・ファイル名（30 件まで。超えた分は「…他 N 件」）。会社名・ファイル名は `escapeMrkdwn`（改行は空白）を通し、ブロックは既存の `pushSections`（1 ブロック 3,000 文字・50 ブロック）。メール本文・宛先・リンクは出さない。申請者の表示の関数 `mentionOf` を取り出して共有した。
- `services/firestore.ts`：`ApprovalRequestSchema` に `notifiedAt`（`timestamp | null`、項目がなければ `null`）。新しい文書は `null` で作る。`runTransactionWithTimeout` を export した。
- テストの補助：`tests/fake-firestore.ts` に `serialTransactions`（トランザクションを 1 つずつ動かす。実際の Firestore が、重なったトランザクションを最初からやり直す結果と同じにする）、`tests/approval-request-fixture.ts` に `approvalFile` と `notifiedAt: null`。

### 検証

| 項目 | 結果 |
|---|---|
| `cd app && pnpm check` | 合格（40 ファイル・1,217 件。行カバレッジ 95.03%、分岐 93.66%。`decision-store.ts` 行 100%） |
| `pnpm vitest run tests/receiver tests/app.test.ts tests/services tests/handlers` | 合格（20 ファイル・596 件） |
| `docker build -t viva app && docker run --rm viva node src/receiver.ts` | イメージのビルドは成功。設定なしでは `config.invalid`（`APP_ENV must be "dev" or "prod"`）で終わった。作ったイメージは消した |
| `markdownlint-cli2 "**/*.md" "#**/node_modules"` | 0 件（421 ファイル） |
| `yamllint .` | 警告 2 件だけ（`.yamllint`・`app/pnpm-workspace.yaml` の `document-start`。変更していないファイル） |

### 本番コードの大きさ

追加 約 475 行（新規 1 ファイル 188 行＋既存への追加 約 287 行）、削除 約 131 行、7 ファイル（新規 1・更新 6。`app/src` だけ。文書・テストを除く）。見込み（約 200 行・6 ファイル）より大きいが、上限（600 行・15 ファイル）には収まる。増えた理由は、判定の規則を 1 つの純粋な関数に取り出したこと（ドキュメントコメントを含む）と、ストアとサービスの契約の説明。削除のうち約 100 行は、規則を `decision-examination.ts` に移した分。

### 計画からの逸脱

- **判定の規則を新しいファイル `decision-examination.ts` に取り出した。**計画の「Files to Change」には、このファイルはない（`decision-service.ts`・`decision-store.ts` の更新だけ）。GATE 1 の補足 3（判定の規則をサービスとストアで二重に書かない・トランザクションの中で副作用を起こさない）を満たすため。
- **チェックポイントは、タスク 7 の 1 つだけ**（スライスの 1 タスク）。RED は層ごとに確かめた（上の「TDD の記録」）。
- **ストア・サービス・結びつきのテストは、実装の後に初めて実行した**（上のとおり、意図的な誤りで確かめた）。
- `SlackPostRejectedError` のメッセージは `Slack chat.postMessage rejected` のまま、`chat.update` の拒否にも使った（理由の文字列を含まないので、値の漏れはない。メッセージの文言だけが実際の API と違う）。
- 表示のやり直し（`decision.redisplay`）のログの outcome は、既存の一覧から `in_progress` を使った（新しい値は足していない）。
- `notifiedAt` を保存するのは、表示の更新の後（`markNotified`）。表示の更新が済んでも `notifiedAt` の保存が失敗すれば、再試行で表示をもう一度更新する（同じ内容の `chat.update` は何度でも同じ結果）。

### 確かめられなかったこと

- Slack の実機での確認（外部のサービスは呼んでいない）。マージとデプロイの後、`dev` で拒否のボタンを押し、プレビューが要約に替わってボタンが消えること、続けて押しても「拒否済みです」と返ることを確かめる。
- `chat.update` が、ボタン（actions ブロック）を含む元のメッセージを、ボタンのないブロックで置き換えること（Slack の公式の資料では、`blocks` を渡せば置き換わる。実機では未確認）。
- 本物の Firestore での同時押し（テストは、トランザクションを 1 つずつ動かす代役で、実際の再試行の動きと同じ結果を確かめた。Firestore の実際の競合の処理は確かめていない）。
- `dev` の `approval_requests` に残る、`notifiedAt` のない `PENDING` の文書への実際の拒否（テストでは、項目のない文書を拒否できることを確かめた。そのような文書は、承認コードのハッシュ値もない場合は「無効」の返事になる）。

### `dev` の実機での確認（2026-12-25）

スライス 3 のマージとデプロイの後に、`dev` で確かめた。

- Slack アプリの Interactivity を有効にした後、テスト用の取引先のプレビューで「拒否」を押した。約 1 秒で要約に替わり、ボタンが 2 つとも消えた。
- ログは `decision.rejected` で、再試行はない。
- Firestore には、`REJECTED`・`approvedBy`・`notifiedAt` が保存された。
- 未確認：2 人の同時押しと、PR #47 より前に作られた依頼の拒否。

### 次のスライスへの引き継ぎ

- スライス 5 は、`decision-service.ts` の承認の分岐（今は `not_available`）を、`confirmRejection` と同じ形の確定（`examineDecision` を渡す）に置き換える。`PROCESSING` の `send.phase` を足すときも、規則は `decision-examination.ts` の `REPLY_BY_STATUS` だけに足す。
- `DecisionOutcome` に値を足すときは、ハンドラの 503 の条件（`retryable_error` だけ）を確かめる。
- `notifiedAt` は、スライス 6 以降の「終わりの状態で、記録か投稿が済んでいない依頼を補う」処理が読む（計画の「送信の状態」）。拒否では `markNotified` が保存する。送信の完了・失敗の知らせも、同じ項目を使う。
- 承認コードの平文は、ログ・エラー・例外のメッセージ・Firestore に出ない（サービスとストアのテストで、すべての経路のログを調べて固定した）。会社名・ファイル名・メールアドレスもログに出さない。
- `send_logs` への拒否の記録はスライス 6。それまでの拒否は `send_logs` に残らない（計画の「着手の条件」のとおり）。
- `decision-reject-flow.test.ts` の import のテスト（`/drive|gmail|googleapis|send|mime/i` に合う import がないこと）は、スライス 5 が送信のタスクの投入を足すと落ちる。そのときに、承認の経路に合わせて書き換える（R1-10）。
- 承認の経路で `redisplay` を型で除く整理（R1-15）も、スライス 5 で承認の分岐を書き換えるときに行う。
- `confirmRejection` の歯止め（R1-1）は、`examine` が返す `action` を信じている。スライス 5 で承認の確定を足すときに、`examine` の型を操作ごとに狭めるかを見直す（R2-1）。
- `confirmRejection` は、`proceed` の `action` が `reject` 以外なら、何も書かずに例外にする。スライス 5 の承認の確定は、別の関数にし、`action` が `approve` の `proceed` だけを書く。

### レビューの指摘の修正（1 回目。R1-1・R1-3〜R1-11）

- R1-1：`proceed` に `action`（操作の種類）を持たせた（`decision-examination.ts`）。`confirmRejection` は、`reject` 以外の `proceed` なら何も書かずに例外にする（文に値は入れない）。先に、承認の `proceed` で文書が `PENDING` のまま変わらず例外になるテストを書き、失敗を確かめた（RED）。
- R1-3：`decision-service-reject.test.ts` の `retries a document made before the notice field` を消した（`decision-reject-flow.test.ts` の「項目のない文書」の 2 つのテストが実際に確かめている）。
- R1-4：`decision-reject-flow.test.ts` で、`PENDING` の文書に `reject` と承認用のコードを送ると `invalid` になり、文書も表示も変わらないテストに直した。元の中身（割り込みで `SENT` になった文書は変わらない）は、表に `SENT` がなかったので、別のテストとして残した。
- R1-5：`decision-service-reject.test.ts` のテスト名を、内容（ストアに渡すのは依頼の ID・押した人・判定だけ）に合わせた。
- R1-6：`decision-examination.ts` と `decision-store.ts` の JSDoc を、サービスが `examine` として渡す実際の形に合わせ、解決できない `{@link}` をやめた。
- R1-7：`ConfirmRejectionParams`（JSDoc 付き）を `decision-store.ts` に切り出した。
- R1-8：`fake-firestore.ts` に `replayTransactions`（トランザクションの関数を 2 回呼び、1 回目の書き込みを捨てる。既定はオフ）と `betweenReplays` を足した。`decision-store.test.ts` で、結果と文書が 1 回分と同じになること、2 回の間に `SENT` へ変わった文書には何も書かないことを確かめた。
- R1-9：`runTransactionWithTimeout` の JSDoc に、時間切れの後に裏で確定することがあること、再試行で保存済みの状態を読み直す必要があることを書いた。
- R1-10：上の引き継ぎに足した。
- R1-11：`ApprovalRequestSchema` の JSDoc に、`approvedBy` は操作を確定した人で、`REJECTED` では拒否した人を指すこと、承認者として読むのは承認が確定した状態のときだけであることを書いた。項目は変えていない。

## スライス 4（2026-12-25、ブランチ `feat/phase-5-s4`）

### 概要

送信のタスクに要る資源と設定を、コードより先に足した（infra と文書だけ。`app/` は変えていない）。

- 送信のキュー `vivastack-invoice-<env>-send`（再試行は 5 回・最長 1,800 秒・間隔 60〜300 秒、同時の実行は 1、すべての試行をログに出す）。
- 本体（`…-app`）だけに、そのキューへの投入の権限（`roles/cloudtasks.enqueuer`。キューの単位）。
- 本体の環境変数 `CLOUD_TASKS_SEND_QUEUE`。
- 警告の条件に、送信のキューを足した（条件は 1 つのまま）。説明文には、送信のキューか `/internal/tasks/decision`・`/internal/tasks/send` の失敗のときは、もう一度メンションしないことと、待つ時間（約 40 分）・`PAUSED` の確認・片付けの手順を足した。
- 署名 `mail-signature` の入れ物（値と結線はスライス 7）。
- `dev` の承認者を、Q4 で決めた 1 人にした。
- 古いコメント 4 か所（`identities.tf`・`receiver.tf`・`service.tf`・`alert.tf`）を、`prepare` と `decision` に直した。
- 手順書（`infra/README.md`）：件数の訂正、送信のキューでの警告の試し方、`customers` のタブの保護（9-4）、送信の緊急停止（11）、途中で止まった送信の片付け（12）。

### タスク一覧

| # | タスク | 状態 | チェックポイント（tree） |
|---|---|---|---|
| 8 | 送信のキュー・警告・承認者 | 完了 | `ed6612f8802d2dc62889e0abbcfb349c280f0cda`（コードとテスト。この後に `main.tf` のコメント 1 か所だけを直した。最終の tree は下の「タスク 9」の行） |
| 9 | 手順書と、引き継いだ記録 | 完了 | `54c6379dff7ed5d7c5c940f0c885fe2e962ff67d`（この行の記入前の状態。タスク 8・9 のコードと文書、計画のスライスの表の Status を含む） |

### TDD の記録

- テストを先に書き（`module.tftest.hcl`）、`terraform -chdir=infra/modules/gcp-app test` で失敗を確かめた（RED）：45 件のうち 2 件が通り、2 件が失敗し、41 件が飛ばされた。失敗の理由は `google_cloud_tasks_queue.send` と `app_send_enqueuer` が「Reference to undeclared resource」（まだ宣言していない）ことで、書き間違いではない。
- 実装の後に 45 件すべてが通った（GREEN）。
- 足したテスト：`dev_send_queue`（名前・場所・再試行の 5 つの値・同時の実行数 1・ログの割合 1・`desired_state` が既定のまま・今のキューの値が変わらないこと）、`dev_send_enqueuer`（送信のキューへの投入は `…-app` だけ。受け口は今のキューだけ。プロジェクトの単位の権限が投入の権限でないこと）。直したテスト：本体の環境変数の一覧（`CLOUD_TASKS_SEND_QUEUE`。受け口の一覧は変えていない）、入れ物 9 件・本体が読めるのは 5 件のまま（`mail-signature` を含まない）、警告の条件（2 つのキューを 1 つの組に）、説明文（片付けの案内・`PAUSED` の確認・約 40 分・2 つの `/internal/tasks/…`）。

### 検証

| 項目 | 結果 |
|---|---|
| `terraform fmt -check -recursive infra` | 合格 |
| `terraform -chdir=infra/modules/gcp-app test` | 合格（45 件・失敗 0） |
| `terraform validate`（`infra/envs/dev`・`infra/envs/prod`） | どちらも合格（`init -backend=false`。作業ツリーの外のコピーで行い、手元の初期化には触れていない） |
| `grep -rnE 'prepare only\|other than prepare' infra/modules/gcp-app` | 何も出ない |
| `grep -rn 'cloudtasks.enqueuer' infra/modules/gcp-app/*.tf` | 2 行だけ（`slack_enqueuer`・`app_send_enqueuer`。どちらもキューの単位） |
| `git diff --stat origin/main...HEAD -- app`（と、作業ツリーの `app`・`.claude`・`.codex`・`.agents`） | 何も出ない（infra と文書だけ。フックの設定にも触れていない） |
| `markdownlint-cli2 "**/*.md" "#**/node_modules"` | 0 件（422 ファイル） |
| `yamllint .` | 警告 2 件だけ（`.yamllint`・`app/pnpm-workspace.yaml` の `document-start`。変更していないファイル） |
| `pnpm check` | 実行していない（`app/` を変えていないため） |

### 本番コードの大きさ

追加 78 行・削除 16 行、6 ファイル（すべて更新。`infra/modules/gcp-app/{main,identities,service,alert,receiver}.tf` と `infra/envs/dev/main.tf`。テスト・文書を除く。コメントを含む）。見込み（約 80 行・6 ファイル）のとおり。

### 計画からの逸脱

- 送信の緊急停止の手順の「再開」は、`desired_state = "RUNNING"` に書き換えて適用する形にした（計画は、`PAUSED` を反映してから再開も Terraform で行う、まで）。プロバイダーの定義で `desired_state` は、省略可能で、省略したときの値が `RUNNING` と書かれているが、行を消したときに実際に再開されるかは確かめていないため。`main.tf` のコメントにも同じことを書いた。
- 手順書の新しい節の番号を、11（送信の緊急停止）と 12（途中で止まった送信の片付け）にした（計画に番号の指定はない）。警告の説明文と 8-(f) は、「12」と「`infra/README.md` の『途中で止まった送信の片付け』」で指している。
- チェックポイントのタスク 8 の tree は、`main.tf` のコメント 1 か所の修正の前に取った（上の表）。
- レビュー 1 回目の修正で、計画にないファイル `.github/workflows/ci.yml` を変えた：Terraform の検査に、`roles/cloudtasks.`・`cloudtasks.tasks.` の宣言が 2 件（`slack_enqueuer`・`app_send_enqueuer`）だけであることの検査を足した（R1-2。`module.tftest.hcl` では、受け口への余計な投入の権限を見つけられないため）。

### 確かめられなかったこと

- 実際の環境に対する `plan`・`apply`（この PR の範囲外。マージの後に、メインのセッションが行う）。計画の見込みは、追加 3（キュー・投入の権限・`mail-signature` の入れ物）・変更 2（本体のサービス・警告）・削除 0。
- 実際のキューのログに、本文などが出ないこと（NFR-06）。適用の後に、8-(f) のとおり確かめる。
- 送信のキューでの警告の発火（適用の後に、8-(f) の 3 つ目の組を `…-send` で試す）。
- `desired_state` の行を消したときの動き、`PAUSED` のキューを別の適用が再開させること（どちらも見込み）。
- `customers` のタブの保護（[人]。スライス 6 の着手まで。保護の後に、プレビューが 1 件出ることを確かめる）。
- 手順書の「途中で止まった送信の片付け」の項目の名前（`send.leaseUntil`・`invoice_locks` の持ち主など）は、スライス 5 を実装した後に、実際の名前と突き合わせて直す。Gmail・公開・送信に関わる部分は、スライス 8 以降の実装と突き合わせる前提で、印を付けてある。

### 次のスライスへの引き継ぎ

- 適用は、計画の「スライス 4 の適用（1 回）」のとおり。適用の後に、`/health` の版が前と同じこと、`plan` に差分がないこと、`dev` のプレビューが 1 件出ること、送信のキューでも警告が届くことを確かめる。
- スライス 5 は、`env.ts` に `CLOUD_TASKS_SEND_QUEUE` を必須として足す（infra は先に適用済みになる）。
- スライス 7 は、`mail-signature` の値の投入と、本体が読む権限・環境変数の結線を行う（入れ物は作ってある）。

### レビューの指摘の修正（1 回目。R1-1〜R1-6・R1-8〜R1-13・R1-16・R1-17）

- infra：停止の検査を「`PAUSED` でない」に変え、警告の説明文は禁止の段落を先に置いた（順番もテストで固定）。再試行の回数のコメントを直した（R1-1・R1-4・R1-10・R1-11）。CI に投入の権限の宣言の検査を足した（R1-2。逸脱）。
- 文書：`infra/README.md` の 11（`PAUSED` の PR でテストも変える・承認も止める方法・失効の遅れと再開の前の手順・`file_states` の探し方・再開後の 45 分）、12（探し方・省ける条件・スレッドへの連絡）、6-4（Phase 5 では先に `revoke` しない。範囲はプロジェクト）、8-(f)（5 回以上）を直した。計画の「スライス 4 の適用」に、応答中のリビジョンの承認者の確認を足し、Task 11 に `/internal/tasks/send` の認証のテストを足した（R1-3・R1-5・R1-6・R1-8・R1-9・R1-12・R1-13・R1-17）。
- 引き継ぎ（直さない）：R1-7 は計画の Task 16、R1-14・R1-15 は Task 11 に書いた。
- 2 回目（R2-1〜R2-5）：緊急停止で失効させた後の認可のやり直し、CI の検査の見逃し（`roles/editor`・`roles/owner` など）、テストの検査の変え方、承認者の確認のコマンド、片付けの探し方の位置を直した。最後の検証：モジュールのテスト 45 件、`validate`（dev・prod）、`pnpm check` 1,220 件（行 95.04%）、`actionlint`・`yamllint`・`markdownlint` が通った。
- 前提（新しい付与ではない）：デプロイ用のアカウントは、`github.tf` の設定で `…-app` としてコードを動かせるので、送信のキューへの投入にも届く。以前からの前提である（R1-16）。

## スライス 5（2026-12-26、ブランチ `feat/phase-5-s5`）

### 概要

承認のボタンを確定し、送信のタスクの骨組みを動かす。承認が確かめ（①〜⑤）を通ると、確定のトランザクションの中で、全ファイルの請求書のキーとファイル ID のロック（`invoice_locks`。D7）を取り、`PROCESSING`・`approvedBy`・`send`（`CHECKING`・`attempts: 0`・`startedAt`）を書く。その後、プレビューを「承認されました。送信中です」に替え、スレッドに「<@承認者> の承認で送信を始めます」と出してから、送信のキュー（`…-send`）に `send-<requestId>` のタスクを投入する。

`/internal/tasks/send`（`…-tasks` だけ）は、排他（330 秒）を取り、承認者の再確認（D3）・45 分の規則・宛先の許可リストを確かめて、通っても、送らずに理由 `send_not_ready` で `FAILED` にして（ロックを外し）、「送信の機能は準備中です」と知らせる。Drive・Gmail・Sheets・`send_logs` は一切呼ばない（import のテストで固定した）。

### タスク一覧

| # | タスク | 状態 | チェックポイント（tree） |
|---|---|---|---|
| 10 | 承認の確定 | 完了 | `73431c1c55008516b1ae30158f96683aa9dbded2`（タスク 11 と同じ。下の「計画からの逸脱」） |
| 11 | `/internal/tasks/send` の骨組み | 完了 | 同上（コードとテスト。`infra/README.md`・この節・計画の Status は含まない） |

### TDD の記録

**計画の TDD の順（RED を先に確かめる）を守れていない。**既存のコードの形を読んだ後、タスク 10・11 の実装を先にまとめて書き、既存のテストを直し、その後で新しいテストを書いた。代わりに、新しいテストが本当に誤りを見つけることを、意図的な誤りで確かめた（スライス 3 と同じ。誤りを入れて、テストが落ちるのを見てから、元に戻した）。

- 先に失敗を確かめたもの：型の変更で、既存のテスト 8 ファイル（テスト用の部品を含む）が型の検査で失敗した（承認が `not_available` を返す前提・`DecisionStore`・`RestTaskEnqueuer`・`InternalAppRoutes` の形）。これらを新しい契約に直し、1,229 件が通ってから、新しいテストを足した。
- 意図的な誤りの確認（8 通り。どれも、テストが落ちることを確かめ、元に戻した。うち「投入が重複でも、スレッドに知らせる」は、レビューの R1-2 でこれが正しい動きになったので、表から除いた）：

  | 入れた誤り | 落ちたテスト |
  |---|---|
  | ロックの持ち主が終わっていなくても引き継ぐ | 8 件 |
  | 持ち主の文書がない・契約に合わなくても引き継ぐ | 2 件 |
  | 失敗で外すロックの持ち主を確かめない | 1 件 |
  | 排他が続いていても取る | 2 件 |
  | 投入のやり直しの条件から「送信がまだ始まっていない」を外す | 2 件 |
  | 4 回目で `FAILED` にしない | 1 件 |
  | 45 分ちょうどを過ぎたものとして扱わない | 2 件 |

- 結びつきのテストは `fake-firestore.ts` の `serialTransactions`・`replayTransactions`・`betweenReplays` を使う。承認の確定・`FAILED` の保存・排他の取得は、関数を 2 回呼ばれても 1 回分と同じ文書になること、2 回の間に別の依頼がロックを取る・拒否される場合は何も書かないことを確かめた。`fake-firestore.ts` に、トランザクションの `delete` を足した。

### 実装した内容

- `services/firestore.ts`：`approval_requests` に `send`（`SendStateSchema`。`phase`・`leaseToken`・`leaseUntil`・`attempts`・`startedAt`・`failureReason`）を足した。項目がない文書は `null`。新しい文書は `send: null` で作る。後のスライスが足す項目は、ここでは読まない（書き換えるときは元の `send` を広げて残す）。
- `services/invoice-locks.ts`（新規）：ロックの文書 ID（`key_<請求書のキー>`・`file_<ファイル ID>`）と、持ち主（文書の `requestId`）の読み方。
- `services/decision-examination.ts`：判定の結果を操作ごとに狭めた（`RejectionExamination`＝返事・`proceed`（`reject`）・`redisplay`、`ApprovalExamination`＝返事・`proceed`（`approve`）・`resume`）。`examineDecision` は、狭めた操作の型を受けるオーバーロード。承認の経路には `redisplay` が型として現れない（スライス 3 の R1-15・R2-1）。`PROCESSING` の返事は、規則をここだけに置き、`send.phase` が `SENT_SAVED` なら「送信済みです」（`replyForStatus`）。返事の理由は、`not_available` を `locked`（同じ請求書を送信中か、前の送信が終わっていません）に置き換えた。
- `services/decision-store.ts`：`confirmApproval`（`confirmRejection` とは別の関数。`approve` の `proceed` だけを書き、拒否の `proceed` は何も書かずに例外）。トランザクションの中で、依頼 → ロック → ロックの持ち主の依頼の順に読み、すべて読んだ後で書く。持ち主が終わりの状態（`SENT`・`REJECTED`・`FAILED`・`EXPIRED`・`SEND_UNKNOWN`）なら引き継ぎ、`PROCESSING` などなら `blocked`（`in_progress`）、持ち主の文書がない・契約に合わない・ロックに持ち主がない・形が誤っている場合は `blocked`（`unknown_owner`。引き継がない）。`toApprovalLookup` を export した（送信のストアも使う）。
- `services/decision-service.ts`：承認の分岐（`handleApproval`）。確定 → 表示 → 知らせ → 投入。`blocked` は本人だけに「同じ請求書を送信中か、前の送信が終わっていません」と返し、`PENDING` のまま（`decision.locked`。持ち主が処理中なら WARNING、持ち主が分からなければ ERROR）。`DecisionOutcome` に `approve_confirmed` を足した。ハンドラの 503 の条件（`retryable_error` だけ）は変えていない（テストで `approve_confirmed`・`locked` が 200 であることを固定した）。
- `services/tasks-rest.ts`：`enqueueSendTask`（名前 `send-<requestId>`、本文 `{ requestId }`、期限 300 秒）。ほかのタスクの期限（180 秒）は変えていない。
- `services/send-store.ts`（新規）・`services/send-service.ts`（新規）・`handlers/internal-send.ts`（新規）：送信のタスクの骨組み。`z.strictObject({ requestId })`。ストアは、排他を取る（`claim`。切れていれば `attempts` を 1 増やし、330 秒）・外す（`release`。持ち主が自分のときだけ）・`FAILED` にして排他とロックを外す（`failAndUnlock`。1 つのトランザクション。持ち主・処理の期限 240 秒を確かめ、ロックは持ち主がこの依頼のものだけを消す）・`notifiedAt` を保存する（`markNotified`）。
- `app.ts`・`index.ts`・`config/env.ts`：`/internal/tasks/send` は、既定の `oidcAuth`（`…-tasks` だけ）の後ろに、完全一致・POST だけの専用のルーターで付けた（本文の上限 1 KB）。`CLOUD_TASKS_SEND_QUEUE` を必須にした（`env.ts`・`ci.yml`・`.env.example`・`tests/helpers.ts`）。受け口の側では必須にしていない。
- `domain/preview-formatter.ts`：`buildApprovedMessage`・`buildThreadNotice`。`buildRejectedMessage` と同じ要約の部品を使う（入力の `rejectedBy` を `decidedBy` に変えた）。
- `domain/invoice-email.ts`：`collectRecipients`（To と CC を小文字にそろえ、重複を除いた 1 つの配列。許可リストの検査と、後のメールの組み立てが同じ配列を使う）。
- `utils/logger.ts`：`component` に `send`。
- `infra/README.md` 12：項目の名前を実装と突き合わせて確かめ、ロックを消す手順を「依頼を `FAILED` にし、持ち主を確かめてロックを消す」を 1 つのトランザクションで行うスクリプトにした（スライス 4 の R1-14）。`send.phase` と 45 分の確認、持ち主の分からないロックの片付けも足した（R1-3・R1-4）。

### 判断した点

- **承認の再試行（投入の失敗と、同じ人の連打）。**`PROCESSING` を保存した後に投入が失敗したら 503。再試行は、コードの検査の後に、`PROCESSING`・同じ承認者・`CHECKING`・排他を取れた回数が 0（送信がまだ始まっていない）なら、確定をせず、その後の仕事（表示 → 知らせ → 投入）をやり直す（`resume`。承認者の設定と 72 時間は見ない。承認は保存済みのため）。同じ人がもう一度押した場合と、途中で落ちた再試行は区別できないので、どちらも同じ動きにした：投入は、同じ名前なら `duplicate` で成功、表示の更新は何度しても同じ結果、**知らせは 2 回以上出ることがある**（出ないよりよい。承認者が覚えのない承認に気づくための知らせのため）。表示と知らせの失敗は、投入を止めない（表示は、投入の後に 1 回だけ試し直す。知らせの失敗は ERROR で残す）。
- **ロックの引き継ぎで、持ち主の文書がない・契約に合わない場合は引き継がない**（安全な側）。ユーザーには同じ文を出し、ログは `decision.locked` の `problems` で `unknown_owner`（`in_progress` と区別。ERROR なので警告が鳴る）。この場合は、ロックが手で片付けるまで残る（`infra/README.md` 12 の「持ち主の分からないロックの片付け」）。
- **`FAILED` の後の投稿・`notifiedAt` の保存の失敗**は、排他を持たずに 503 にする。再試行は `FAILED` の依頼を見て、知らせだけをやり直す（状態は変えない）。知らせは 2 回出ることがある（出ないよりよい。計画のとおり）。
- **4 回目の処理で、排他を取った後の保存が失敗した場合**だけ、`retries_exhausted`（ERROR）で `FAILED` にする。それも保存できなければ、排他を外して 503（5 回目の試行がある）。
- 排他中（`busy`）は、自分が取った排他ではないので、外さない。`attempts` も増えない。

### 検証

| 項目 | 結果 |
|---|---|
| `cd app && pnpm check` | 合格（44 ファイル・1,369 件。行カバレッジ 95.55%、分岐 94.17%。`send-store.ts`・`decision-store.ts`・`send-service.ts` は行 100%。`decision-examination.ts`・`decision-service.ts`・`internal-send.ts` はすべて 100%）。レビューの指摘の修正の後の結果は、「レビューの指摘の修正（1 回目）」 |
| `pnpm vitest run tests/services tests/handlers tests/utils tests/config`（計画の Validation Commands） | 合格（26 ファイル・951 件） |
| 本体を CI と同じ環境変数で起動（`node src/index.ts`。外部には接続しない） | `/health` が 200。`/internal/tasks/send` は、トークンなしで 401。`CLOUD_TASKS_SEND_QUEUE` がなければ `config.invalid` で終わる（`ci.yml` のイメージの起動の検査は、同じ環境変数を足した。docker は実行していない） |
| `markdownlint-cli2 "**/*.md" "#**/node_modules"` | 0 件（423 ファイル） |
| `yamllint .` | 警告 2 件だけ（`.yamllint`・`app/pnpm-workspace.yaml` の `document-start`。変更していないファイル） |
| `infra/README.md` 12 のスクリプト | 作業ツリーの外で、Firestore の代わりの偽物（トランザクションの読み書きだけを模したもの）に対して実行し、依頼が `FAILED` になり、持ち主が違うロックが残ることを確かめた。本物の Firestore には接続していない |

### 本番コードの大きさ

追加 951 行・削除 92 行、17 ファイル（新規 4・更新 13。レビューの指摘の修正（1 回目）の後の値。修正前は追加 927 行・削除 91 行。`app/src` 15 ファイル＋`ci.yml`・`.env.example`。テスト・文書を除く）。見込み（約 560 行・14 ファイル）を大きく超え、計画の上限（600 行・15 ファイル）も超えた。ドキュメントコメントと空行を除いた実質のコードは、新規 4 ファイルで約 316 行（`send-service.ts` 172・`send-store.ts` 112・`internal-send.ts` 23・`invoice-locks.ts` 9）。増えた理由は、承認の確定と送信のタスクの 2 つ（Task 10・11）を、再試行・排他・ロックの引き継ぎの各場合を含めて 1 つのスライスにしたこと。削った抽象化はない。分け直すなら、Task 10（承認の確定）と Task 11（送信のタスクの骨組み）の 2 つが自然な切れ目だが、`env.ts` の必須化と `index.ts` の結線は、承認の確定が投入先の設定を要るので、両方に関わる。

### 計画からの逸脱

- **チェックポイントを、タスク 10 と 11 で 1 つにまとめた**（スライス 2 と同じ理由。2 つを続けて進め、区切りで取らなかった）。tree は、`pnpm check` が通った時点のもの（コードとテスト。README・この節・計画の Status は含まない）。
- **TDD の順を守れなかった**（上の「TDD の記録」）。
- **計画の Files to Change にないファイル `app/src/services/invoice-locks.ts` を足した**（ロックの文書 ID と持ち主の読み方を、承認の確定と送信のストアで共有するため）。`domain/invoice-email.ts`・`domain/preview-formatter.ts`・`utils/logger.ts` も変えた（宛先の配列・承認後の表示と知らせ・ログの `component`）。
- **承認の後の仕事の順番を、計画の Task 10 の「投入 → 表示 → 投稿」から、「表示 → 投稿 → 投入」に変えた**（レビューの指摘 R1-1・R1-2。投入の応答が時間切れになっても、表示と知らせが出ているようにするため。表示と知らせの失敗は、投入を止めない）。
- **本番コードが、見込み・上限を超えた**（上の「本番コードの大きさ」）。
- `preview-formatter.ts` の `buildRejectedMessage` の入力を `rejectedBy` から `decidedBy` に変えた（承認と共有するため。テストも直した）。
- `decision-service.ts` に渡す `slackPoster` に、スレッドへの投稿（`postThreadMessage`）が要る。`DecisionServiceOptions` に `enqueueSendTask` を足した。本体が送信のキューに投入するための `createRestTaskEnqueuer`（受け口と同じ部品）を、`index.ts` で、送信のキューを指定して作る（制限時間は 10 秒。受け口の 2 秒は、Slack の 3 秒のため）。
- `infra/modules/gcp-app/service.tf` の `CLOUD_TASKS_SEND_QUEUE` のコメント（「スライス 5 まで必須にしない」）は、古くなった。infra の `.tf` は別の PR にする決まりなので、変えていない（下の引き継ぎ）。

### 排他中の 503 が警告の通知の枠を使う件（スライス 4 の R1-15）

今の警告は、`/internal/` への Cloud Tasks の 2xx 以外の応答と、キューの OK でない試行のすべてに当たる。送信のタスクの 503 は 2 種類：

- **排他中（`busy`）**：前の実行が排他を外さずに落ちたとき（排他は 330 秒残る）だけ起きる。キューの同時の実行は 1 なので、正常な運用では起きない。起きても、再試行の間隔（60・120・240 秒…）のうち、330 秒以内の最初の 2 回（60 秒後・180 秒後）だけで、1 回の事故につき 2 件以下。通知の枠（30 分に 1 回、1 日 20 件）では、1 回の事故が 1 件の通知にまとまる。
- **続きが残る失敗（`retryable_error`）**：Firestore・Slack の一時的な失敗。これらは前から警告の対象である。

見込みは、正常な運用では 0 件、事故のときは 1 回の事故につき通知 1 件。頻度が問題になる構成ではないので、infra は変えない。排他中だけを警告から外すには、警告の条件を分ける必要があり、計画の「警告の条件を増やさない（料金のため）」に反する。

### 確かめられなかったこと

- 本物の Firestore での、ロックの同時の取得・引き継ぎ（テストは、トランザクションを 1 つずつ動かす代役と、関数を 2 回呼ぶ代役で、結果が同じになることを確かめた。実際の競合の再試行は確かめていない）。
- 本物の Cloud Tasks への `send-<requestId>` の投入と、`…-tasks` の OIDC で `/internal/tasks/send` が呼ばれること（テストでは、投入の本文・名前・期限と、本体の認証の許可を別々に確かめた）。`dev` へのデプロイの後に、承認を 1 回押して確かめる：送信のキューにタスクができ、本体が `FAILED`（`send_not_ready`）にして、スレッドに「送信の機能は準備中です」と出ること。**このスライスの承認は、`dev` で、ロックと `FAILED` だけを残す（公開・送信はしない）。**
- 承認の後の Slack の実機での表示（`chat.update` の書き換え、スレッドのメンション）。
- `docker build` と、イメージでの起動の検査（`ci.yml`。手元では、同じ環境変数で `node src/index.ts` を起動して確かめた）。
- `infra/README.md` 12 の 2 つのスクリプトを、本物の Firestore で実行すること（偽物でだけ確かめた。手で片付けるときに初めて実行する）。

### 次のスライスへの引き継ぎ

- スライス 6（照合と記録）は、`send-service.ts` の `failureReasonOf` の前に、「送信の順番」の 3・4（履歴の読み直し・Drive の照合）を足す。`FAILED` にする道は `fail(reason)` の 1 つ（排他とロックを外し、知らせる）。照合・履歴での中止は WARNING（`FAILURES` に足す）。`send_logs` に書く処理を足すときは、`logRecordedAt`（今の契約にはない）を `approval_requests` に足し、`settle`（終わりの状態で、記録か知らせが残るもの）に「記録だけをやり直す」を足す。
- スライス 6 以降で、`send.phase` が `CHECKING` 以外になる。今の `runClaimed` は、`CHECKING` 以外を ERROR（`send.unsupported_phase`）で止めて排他を外す。ここを「再開する場所」の表の分岐に置き換える。
- 送信のタスクがプレビューの表示を「送信済み」などに替えるようにするとき（スライス 10）は、`startSending` の 2 回目の表示の更新（投入の後）が、それを「送信中」で上書きしないようにする（R2-6）。
- 外に影響する操作の直前の確認（排他の持ち主と処理の期限 240 秒）は、今は `failAndUnlock` の中だけにある。スライス 8 以降で、操作ごとの確認（`SendStore` に追加）を足す。
- `infra/modules/gcp-app/service.tf` の `CLOUD_TASKS_SEND_QUEUE` の上のコメントの「The app does not require it until slice 5」を、infra の次の PR で直す（本体は、このスライスから必須にした）。
- `POSTING` のまま残った依頼や、`PROCESSING` のまま排他が切れた依頼は、`infra/README.md` 12 の手順で片付ける（Phase 6 の後始末が入るまで）。ロックは、持ち主の文書がない・契約に合わない場合、引き継がれずに残る（`decision.locked` の ERROR で気づき、同じ 12 の「持ち主の分からないロックの片付け」で消す）。
- 承認コードの平文・会社名・ファイル名・メールアドレスは、ログ・エラーのメッセージに出さない（承認・送信のテストで、すべての経路のログを調べて固定した）。

### レビューの指摘の修正（1 回目。R1-1〜R1-8）

記録は `docs/PRPs/reviews/phase-5-approval-send-s5-review.md`。R1-9〜R1-13 は直さない判断で、触れていない。動きが変わる R1-1・R1-2・R1-3 は、先にテストを書き、失敗（RED）を確かめてから直した（`decision-approve-flow.test.ts` の 13 件が失敗した：順番・投入の失敗の後の表示と知らせ・重複での知らせ・表示の失敗・知らせの失敗の重大度・`unknown_owner` の重大度）。

| ID | 直したこと |
|---|---|
| R1-1・R1-2 | `startSending`（`decision-service.ts`）の順番を、確定 → プレビューの表示の更新 → スレッドへの知らせ → 送信のタスクの投入に変えた。`proceed` と `resume` の両方で、同じ順に全部を行う（知らせは 2 回出てよい）。表示の失敗では投入を止めない：投入に成功した後に表示を 1 回だけ試し直し、それでも失敗したら `decision.display_failed`（WARNING）を残して `approve_confirmed`（200）で終える。知らせの失敗でも投入を止めず、`decision.notice_failed` を ERROR で残す。503 は投入の失敗（`retryable_error`）だけ。拒否の側（表示の失敗は 503）は変えていない。JSDoc を新しい順番に直した。 |
| R1-3 | `decision.locked` を、`unknown_owner` のときは ERROR にした（`in_progress` は WARNING のまま）。`infra/README.md` 12 に「持ち主の分からないロックの片付け」を足した（気づき方のログの検索、断られた依頼のファイルからロックの文書名を求めること、1 つのトランザクションで、持ち主の文書が本当にない（またはロックに正しい `requestId` がない）ロックだけを消すスクリプト。持ち主の文書があるものが 1 つでもあれば、何も消さずに止まる）。先にユーザーの了承を得ることは、既存の「原則」と同じ。 |
| R1-4 | 12 の既存のスクリプトに、トランザクションの中で、`send.phase === 'CHECKING'`（違えば必ず断る。`SKIP_AGE_CHECK` でも省けない）と、`send.startedAt` から 45 分以上（`SKIP_AGE_CHECK=1` を明示したときだけ省ける）の確認を足し、満たさなければ何も書かずに例外にした。始めてよい条件の説明も合わせ、下書きが絡む段階はスライス 8 以降が手順と一緒に広げる、と 1 行書いた。 |
| R1-5 | `runClaimed` の `retries_exhausted` の `fail()` の失敗を、`send.fail_unsaved`（WARNING。`error` と `retry_count` 付き）で残す（空の `catch {}` をなくした）。 |
| R1-6 | `notifyFailure` のコメントと、テストの `describe`・テスト名を、実際の動き（`markNotified` だけの失敗でも、投稿をやり直す）に合わせた。動きは変えていない。 |
| R1-7 | `UNKNOWN_FAILURE_TEXT` を「送信は中止されました。詳しくは管理者に確かめてください。」にした（`manual_cleanup` に「何も送られていません」と言い切らない）。 |
| R1-8 | `SendFailureReason` を `send-store.ts` に移し（`send-service.ts` は import）、`FailAndUnlockParams.reason` をその型にした。`failureTextOf` は型ガード（`isFailureReason`）に。`failAndUnlock` の二重の条件を、先に `lookup.kind !== 'found'` で返し、その後に `holdsLease` を見る形に整理した。`decision-store.ts` の `owners[index] ?? ''` をなくした（持ち主ごとに読んで `toApprovalLookup` に渡す）。`decision-examination.ts` の `replyForStatus` のキャストをなくした（`request.status` が `PENDING` でないと狭まった値を引数で受ける）。`runClaimed` の引数を `Extract<SendClaim, …>` に、戻り値を `Promise<SendOutcome>` にした。`settle` を `async` にした。`enqueued` の変数は、R1-2 の書き直しでなくなった。 |

テストの変更：`decision-approve-flow.test.ts`（順番、投入の失敗の後の表示と知らせ、重複でも知らせが出ること、表示が 1 回失敗しても投入されて表示が替わること、2 回とも失敗しても 200 で投入済みなこと、投入が失敗したら表示を試し直さないこと、知らせの失敗が ERROR で投入は行われること、連打の知らせは 1〜5 回、`unknown_owner` の ERROR）、`send-flow.test.ts`（`send.fail_unsaved`、手で片付けた依頼の文）。

`infra/README.md` 12 の 2 つのスクリプトは、作業ツリーの外の確認用の部品（一時ファイル。リポジトリには残していない）で、README の本文からスクリプトを取り出し、`new Firestore(…)` の行だけをテスト用の偽物（`app/tests/fake-firestore.ts`）に差し替えて、本物の Firestore には接続せずに動かした（16 通り、すべて期待どおり）。
- 既存のスクリプト：通る場合（`CHECKING`・50 分・自分のロックだけが消え、ほかの依頼のロックが残る・排他が切れている）、`CHECKING` 以外を断る（`SKIP_AGE_CHECK=1` でも断る）、45 分未満を断る・`SKIP_AGE_CHECK=1` なら通る、排他が続いていれば断る、`PROCESSING` でなければ断る。
- 持ち主の分からないロックのスクリプト：持ち主の文書がないロックを消す・`requestId` がない／形が誤っている／型が違うロックを消す・持ち主の文書があれば 1 つも消さずに止まる（一部だけ文書があるときも止まる）・ロックがなければ止まる・断られた依頼自身のロックは消さない・断られた依頼が `PENDING` でなければ止まる。

検証（最後に 1 回、同時に実行）：

| 項目 | 結果 |
|---|---|
| `pnpm exec biome ci .` | 合格 |
| `pnpm exec tsc --noEmit` | 合格 |
| `pnpm exec vitest run --coverage` | 合格（44 ファイル・1,371 件。行カバレッジ 95.57%、分岐 94.16%） |
| `markdownlint-cli2 "**/*.md" "#**/node_modules"` | 0 件 |
| `yamllint .` | 警告 2 件だけ（変更していないファイルの `document-start`） |

本番コードの大きさ：修正の前後で、追加 927 → 951 行・削除 91 → 92 行（17 ファイルのまま）。上限（600 行）を超えている状態は変わらず、指摘に直接関係しない整理・抽象化はしていない。

できなかったこと：なし。ただし、2 つのスクリプトを本物の Firestore で実行することと、承認の後の順番の Slack の実機での確認（`dev`）は、していない。

2 回目（R2-1・R2-3〜R2-6）：表示の組み立ての同期の例外でも知らせと投入を行う・1 回目の表示の失敗を `decision.display_retry` で残す・`resume` とハンドラの説明・計画の Task 10 の順番・手順書の 1 行・引き継ぎを直した。R2-2 は誤指摘（投入の失敗は 503 で、警告が鳴る）。最後の検証の結果は、PR に書く。

### `dev` の実機での確認（2026-12-26）

スライス 5 のマージの後、main の `316c49b` を `dev` にデプロイし、テスト用の取引先のプレビューで、ユーザーが「承認して送信」を 1 回押した。結果は計画どおり。

- 受け口の応答は 0.24 秒。`/internal/tasks/decision` は 200（0.79 秒）、`/internal/tasks/send` は 200（0.39 秒）。再試行はなかった。
- ログは `decision.approved` → `send.not_ready`（INFO）。ERROR はなかった。
- プレビューは「承認されました。送信中です」に替わり、ボタンが消えた。スレッドの知らせは「承認で送信を始めます」→「送信の機能は準備中です」の順に出た。
- Firestore は `FAILED`・`send_not_ready`・`attempts` 1・`notifiedAt` あり・排他なし。`invoice_locks` は 0 件。送信のキューも空だった。
- 未確認：本物の Firestore での、同じ請求書の同時の承認。`infra/README.md` 12 のスクリプト 2 つの実行。

## スライス 6（2026-12-26、ブランチ `feat/phase-5-s6`）

### 概要

送信前の照合（送信の順番の 3・4）と、`send_logs` への記録を足した。承認された依頼の送信のタスクは、宛先の確認の後、(1) 送信の履歴（`file_states`。ファイル ID とキー）を読み直し、最後の送信の `lastRequestId` がプレビューのときと違えば `history_changed` で中止する（TC-FR-08-10）。(2) 全ファイルを Drive の `files.get`（`drive.readonly`）で確かめ、名前・ゴミ箱・親フォルダ（請求書のフォルダの直下）・ハッシュ値のどれかが違えば `files_changed` で中止する（TC-FR-08-07・09）。どちらも通っても、これまでどおり `send_not_ready` で `FAILED` にする。中止の知らせは、依頼者と承認者へのメンション付きで、スレッドに出す（`files_changed` は、違いのあったファイルの名前を 1 行ずつ添える）。`file_states` は書かない（TC-FR-08-11）。

`FAILED` と `REJECTED` は、知らせ（と表示）に加えて `send_logs` にファイルごとに 1 行を記録し、`approval_requests` の `logRecordedAt` を保存する。知らせ・表示と記録は、一方が失敗しても、もう一方を行い、判定（`FAILED`・`REJECTED`）は変えない。失敗した分だけを、再試行（503）でやり直す。

### タスク一覧

| # | タスク | 状態 | チェックポイント（tree） |
|---|---|---|---|
| 12 | 送信前の照合 | 完了 | `22d560993e598ed8dfa0c39342a49e78cc7556d9`（タスク 13 の先に書いたテストが失敗している状態を含む） |
| 13 | `send_logs` への記録 | 完了 | `7bd9e2e484a424a97e49f86c7f06e77dd0bf0773`（コードとテスト。この節・`infra/README.md` 12 の 1 行・計画の Status は含まない） |

### TDD の記録

テストを先に書き、失敗（RED）を確かめてから実装した（スライス 5 では守れなかった点）。

- タスク 12：`tests/services/drive-files.test.ts`（19 件）は、モジュールがない状態で失敗（import できない）→ `drive-files.ts` で 19 件が通った。`tests/services/send-reconcile.test.ts`（照合と記録の呼び出し。23 件）は、実装の前に 20 件が失敗（履歴を読まない・Drive を呼ばない・`markLogRecorded` がない、など。期待どおりの理由）。照合の部分（15 件）は、`send-service.ts` で通った。途中で、フィクスチャのファイル ID に `.` が入っていて、実際のファイル ID の形（`getFileStates` が検査する）に合わないことが分かり、フィクスチャを直した（`id-<名前の . を - にしたもの>`。影響は `send-flow`・`decision-approve-flow` の 3 か所）。
- タスク 13：`tests/services/send-log.test.ts`（20 件）はモジュールがない状態で失敗 → `send-log.ts` で通った。`decision-reject-flow`（6 件）・`decision-store`（4 件）・`decision-examination`（1 件）・`firestore`（2 件）のテストを先に書いて失敗（12 件）を確かめた後、`logRecordedAt`・`markLogRecorded`・`recordRejection` を実装した。
- 意図的な誤りの確認（6 通り。どれもテストが落ちることを確かめ、元に戻した）：

  | 入れた誤り | 落ちたテスト |
  |---|---|
  | 履歴の読み直しの結果を使わない | 4 件 |
  | `lastRequestId` を比べない | 4 件 |
  | 追記の前に、組が既にあるかを確かめない | 3 件 |
  | `RAW` を `USER_ENTERED` にする | 2 件 |
  | ゴミ箱のファイルを違いとしない | 2 件 |
  | 記録の失敗で、知らせを行わない | 1 件 |

### 実装した内容

- `services/drive-files.ts`（新規）：`createDriveFileChecker`。`files.get`（`fields: 'id, name, trashed, parents, sha256Checksum'`）だけを呼ぶ。違いは、`unreadable`（404・契約に合わない応答・別のファイルの応答）・`trashed`・`moved`・`renamed`・`content_changed`。違いのあるものをすべて返す。`sha256Checksum` を返さないファイルは、プレビューと同じ `createDriveContentHasher` で、まとめて 1 回で計算する（計算できなければ、同じと言えないので `content_changed`）。404 以外の失敗・時間切れ（1 件 15 秒）は例外にして、再試行に任せる。
- `services/send-log.ts`（新規）：`createSendLogWriter`。1 行目の見出し（`send_logs!1:1`）から列を決め、17 の見出しが 1 つずつなければ、書かずに `send_log.header_invalid`（ERROR）で止める。`request_id`・`drive_file_id` の列だけを `batchGet` で読み、ない組だけを、1 回の `append`（`RAW`・`INSERT_ROWS`・範囲 `send_logs!A1`）で書く。範囲はすべて `send_logs!` で始まる。スコープは `spreadsheets`。見出しにない余分な列は空で書く。
- `services/send-service.ts`：`failureReasonOf`（45 分 → 承認者 → 宛先。通れば `undefined`）の後に、`reconcile`（履歴 → Drive）を足した。`FAILED` にする道は `fail(stop)` の 1 つのまま。`SendFailureReason` に `history_changed`・`files_changed`（どちらも WARNING。`send.history_changed`・`send.files_changed`）を足した。`concludeFailure` が、済んでいない分（`notifiedAt` が空なら知らせ、`logRecordedAt` が空なら記録）をそれぞれ行い、片方が失敗しても、もう片方は行う。`settle` は、`FAILED` で `notifiedAt` か `logRecordedAt` が空なら、その分だけをやり直す。
- `services/send-store.ts`：`failAndUnlock` が `changedFileIds` を `send` に残す（知らせの再試行でも、ファイル名を出すため）。`markLogRecorded` を足した（`markNotified` と同じ形。2 つを 1 つの関数にまとめた）。
- `services/firestore.ts`：`approval_requests` に `logRecordedAt`（なければ `null`。スライス 3〜5 で終わった既存の文書も契約を通る）、`send` に `changedFileIds`（なければ空）を足した。新しい文書は `logRecordedAt: null` で作る。
- `services/decision-service.ts`・`decision-store.ts`・`decision-examination.ts`：拒否の確定の後、表示と記録をそれぞれ行う（`finishRejection`）。`redisplay`（再試行）の条件を、「`notifiedAt` か `logRecordedAt` が空」にした。`markLogRecorded` を足した。記録の呼び出しは、`recordRejection`（関数）として渡す（`decision-service.ts` は、記録の部品を import しない）。
- `domain/preview-formatter.ts`：`bulletOf`（知らせの箇条書きの 1 行。ファイル名を 1 行にして、`mrkdwn` 用にエスケープする）。
- `index.ts`：照合・記録の部品の組み立て（Drive のクライアント・ハッシュ値の計算・履歴のストアは、プレビューのものと共有）。
- `infra/README.md` 12：手で片付けた依頼（`manual_cleanup`）に、記録も補われること（`logRecordedAt` が空のため）を 1 行足した。

### 判断した点

- **拒否の行の `approved_by` は空にした。**`approval_requests` の `approvedBy` は「拒否した人」だが、列の名前が `approved_by` なので、承認した人と取り違えないように、拒否の行では空にした。拒否した人は、Slack のスレッドで分かる。変えるなら、`toRecords`（`send-log.ts`）の 1 行。
- **中止したときのプレビューの表示は、替えない。**承認の時点で、プレビューは「承認されました。送信中です」に替わり、ボタンはすでにない（スライス 5）。計画の「ボタンを消し」は、これで満たされている。中止の知らせは、スレッドに出す。表示を「中止」に替えるかは、送信が実際に動くスライスで決める（送信のタスクに、表示を替える部品を渡すことになる）。
- **履歴の契約に合わない文書は、中止にせず、再試行（最後は `retries_exhausted`、ERROR）にした。**直らない異常なので、人が調べるのがよい。理由コードを増やさなかった。
- **`share_status` は、以前から公開が残るファイル（`PUBLIC`・`REVOKE_FAILED`）だけ、その状態と期限を出す。**ほかは `PRIVATE`・空。このスライスでは、公開も解除もしていないため。
- **`files.get` の `fields` に `webViewLink` を入れていない**（計画は入れる）。今は使わず、メール本文の URL は公開の後に作るため。スライス 8 以降で必要なら足す。
- **`send_logs` の `to_emails`・`cc_emails` は、コンマ（空白なし）でつなぐ。**
- 記録の失敗は WARNING（`send.log_failed`・`decision.log_failed`）。見出しの不足だけは ERROR（`send_log.header_invalid`。書き込み側が出す）。ERROR は警告が鳴るので、台帳の見出しが壊れたことに人が気づける。

### 検証

| 項目 | 結果 |
|---|---|
| `cd app && pnpm check` | 合格（2 回目のレビューの修正の後。48 ファイル・1,458 件。行カバレッジ 95.60%、分岐 94.16%。`drive-files.ts`・`send-log.ts`（分岐 83.78%）・`send-service.ts`（行 98.97%）・`send-store.ts`・`decision-service.ts`・`decision-store.ts`・`decision-examination.ts` は行 98% 以上） |
| `markdownlint-cli2 "**/*.md" "#**/node_modules"` | 0 件（426 ファイル） |
| 本体を CI と同じ環境変数で起動（`node src/index.ts`。外部には接続しない） | `/health` が 200。`/internal/tasks/send` は、トークンなしで 401 |
| `yamllint .` | 警告 2 件だけ（変更していないファイルの `document-start`） |

### 本番コードの大きさ

追加 714 行・削除 110 行、13 ファイル（新規 3・更新 10。`app/src` だけ。テスト・文書を除く。レビューの修正の後。修正の前は、追加 644 行・削除 63 行、10 ファイル）。見込み（約 500 行・8 ファイル）と上限（600 行）を、114 行（追加の行数）超えた。修正で、`runWithTimeout` を `utils/timeout.ts` に移した（`drive.ts` から 25 行減り、新規 33 行）。純増は 22 行（照合の上限・`pairKey`・`isHeader`・コメント）で、機能は足していない。ドキュメントコメントと空行を除いた実質のコードは、追加で約 472 行（新規 2 ファイルで約 242 行）。ファイル数は上限（15）の内。超えた分は、`send-log.ts`（219 行。見出しの検査・組の読み直し・行の組み立て・時間切れ）と `send-service.ts`（記録と知らせを別々に行う分）。削った抽象化はなく、`markNotified` と `markLogRecorded` は、1 つの関数にまとめて重複を避けた。

### 計画からの逸脱

- チェックポイントは、計画どおり、タスク 12 と 13 で別々に取った。タスク 12 の tree には、先に書いたタスク 13 のテスト（失敗している）が入っている。
- Files to Change にないファイルを変えた：`services/decision-store.ts`・`decision-examination.ts`・`decision-service.ts`・`services/send-store.ts`・`domain/preview-formatter.ts`・`index.ts`（拒否の記録・`logRecordedAt`・知らせの箇条書き・組み立て）。計画の Task 13 が、`decision-service.ts` の拒否と `send-service.ts` の終わりの状態の両方から呼ぶと決めているため、必要な変更。
- `files.get` の `fields` に `webViewLink` を入れていない（上の「判断した点」）。
- `send` に `changedFileIds` を足した（計画にない項目）。知らせの再試行でファイル名を出すため。
- テストの部品：`tests/services/send-flow-setup.ts`（`send-flow.test.ts` の組み立てを移して共有）を足した。フィクスチャのファイル ID の形を、実際の形（`.` を含まない）に直した。`decision-approve-flow.test.ts` の「`send-service.ts` は Drive・Sheets などを import しない」の検査は、照合と記録の部品の**型だけ**の import（`import type`）を許すように変えた（Google のライブラリは読まないまま）。
- 本番コードの行数が、上限を超えた（上の「本番コードの大きさ」）。

### 確かめられなかったこと

- 本物の Drive・Sheets・Firestore への接続（このスライスは、外部のサービスに接続しない決まり）。次を `dev` で確かめる：(1) 承認の後に PDF を差し替える・名前を変える・ゴミ箱に入れると、`files_changed` で中止して、スレッドに違いのあったファイル名が出る。(2) 拒否と中止で、`send_logs` に行が 1 ファイル 1 行で増え、`=` で始まる値が文字のまま入る。同じ依頼の再実行で行が増えない。(3) `customers` のタブの保護（`infra/README.md` 9-4）の後でも、`send_logs` への追記だけが成功する。(4) `drive.readonly` のスコープで、`files.get` がテスト用の PDF のメタデータを読める（`parents` が返ること）。
- Drive の `files.get` が `parents` を返すこと（公式の資料で確かめた形で作ったが、実機では未確認。返らなければ、全ファイルが `moved` で中止する。安全な側に倒れる）。
- Sheets の `append` で、`send_logs` の表の先頭（`A1`）から表の終わりを正しく見つけること（見出しの下に追記されること）。
- 同じ依頼の拒否・中止の記録が、同時に 2 つ動いたときの行の重複（読み直しと追記の間に、別の実行が追記する場合）。送信のキューは同時の実行が 1 なので、中止の記録は起きにくい。一方、`decision` のキューは同時の実行を 1 に絞っていないので、拒否を素早く 2 回押すと、拒否の確定は 1 回でも、記録が同時に 2 つ走り、同じ行が 2 つ入りうる。排他は足していない（`send_logs` は判定に使わない台帳なので、まれに重なった行は 1 件として読む。`infra/README.md` 9-2 と `send-log.ts` のコメントに書いた）。

### 次のスライスへの引き継ぎ

- スライス 8 以降が `send.phase` を増やすときも、照合（`reconcile`）は `CHECKING` の入口と、`DRAFTED`・`PUBLISHING` の再開（順番の 2〜4 をもう一度）で使う。2 回目の照合（公開の後）は、`driveFileChecker.checkFiles` をそのまま使える。
- `send_logs` の成功の行（`APPROVED_SENT`・`SEND_UNKNOWN`）は、`SendLogEntry`（`send-log.ts`）の `status` と、`toRecords` の `sent_at`・`gmail_message_id`・共有の列を広げる。`send_status` を増やすときは、`approved_by` の扱い（拒否では空）を、状態ごとに決める。
- 中止したときのプレビューの表示（「承認されました。送信中です」のまま）を替えるかを、スライス 8 で決める。
- Phase 6：**スライス 3〜5 の間に終わった依頼は、`logRecordedAt` が空のままである**（記録する処理がなかった）。補わずに除くことを勧める（スライス 6 を `dev` にデプロイした日時より前のもの。`dev` のテストの依頼だけ）。`logRecordedAt` が空の `FAILED` の依頼に送信のタスクが来ると、記録（と、知らせが空なら知らせ）を補う。
- 見出しの `send_logs` が壊れたとき（`send_log.header_invalid` の ERROR）は、台帳の 1 行目を `infra/README.md` 9 の見出しに戻せば、次の再試行で記録される。尽きた分は Phase 6 が補う。
- Phase 6：記録の再試行が尽きた依頼は、`FAILED` だけでなく `REJECTED` も補う。拒否のタスクが尽きるともう来ないため、`logRecordedAt` が空のまま残る（見出しの崩れや権限切れが長く続いたときも同じ）。

### レビューの指摘の修正（1 回目。R1-1・R1-2・R1-3・R1-4・R1-6〜R1-10）

動きが変わる R1-1・R1-7・R1-8 は、テストを先に書いて、失敗を確かめてから直した。

| 指摘 | 対応 |
|---|---|
| R1-1 | `send-service.ts`：`reconcile` の全体を、200 秒の上限（`RECONCILE_LIMIT_MS`。処理の期限 240 秒より短くする理由をコメントに書いた）で包み、過ぎたら例外にして既存の `catch` の道に乗せた。偽のタイマーのテスト 2 件（照合が終わらないとき、1 回目は `retryable_error` で排他を外し、知らせも記録も出さない／4 回目は `retries_exhausted` の `FAILED` で、ロックが外れ、知らせと記録が出る）は、直す前は 5 秒で時間切れ（RED）だった。 |
| R1-2 | `utils/timeout.ts`（新規）に `runWithTimeout(timeoutMs, 文言, run)` を移した。`drive.ts`・`drive-content.ts`・`drive-files.ts`・`send-log.ts`・`send-service.ts` で使う。エラーの文言は変えていない（Drive は `drive.ts` の `DRIVE_TIMEOUT_MESSAGE`）。`sheets.ts`・`gemini.ts` は変えていない。 |
| R1-3 | `send-log.test.ts`：鍵の列が Z と AA・AA と AB・AZ と BA にあるときの `batchGet` の範囲と、重複の判定のテスト 3 件。テストの代役の列の文字の読み方が、1 文字だけに対応していたので直した（本番コードの誤りではない）。`columnLetter` は export していない。 |
| R1-4 | 文書だけ：「確かめられなかったこと」を正しい説明にし、`infra/README.md` 9-2 と `send-log.ts` のコメントに、まれに同じ行が重なること・1 件として読むことを書いた。排他は足していない。 |
| R1-6 | 「次のスライスへの引き継ぎ」に、記録の再試行が尽きた `REJECTED` も Phase 6 が補うことを足した。 |
| R1-7 | `files_changed` の文を「PDF が変わっていたか、確かめられなかったため、…」にした（`send-reconcile.test.ts` の期待を先に変え、失敗を確かめた）。 |
| R1-8 | `firestore.ts`：`files` を `.min(1)`。`send-flow.test.ts` に、`files` が空の依頼は照合（Drive）に進まず、`abandoned`（ERROR `send.invalid_request`）になるテストを足した（直す前は失敗）。フィクスチャ `approvalRequest` の既定の `files` が空だったため、1 件にし、`decision-store.test.ts` の空のファイルの 2 件（ロックを取らない前提のもの）を、1 件の依頼の前提（ロック 2 件）に直した。 |
| R1-9 | `send-log.ts`：`pairKey` に切り出し、`as Header` を型ガード `isHeader` にした。 |
| R1-10 | `send-log.test.ts`：見出しの行に `values` がない → 書かずに `SendLogSchemaError`（ERROR）、組の列に `values` がない → 全行を書く、の 2 件。 |

検証（最後に 1 回）：`pnpm check` 合格（biome ci・tsc・47 ファイル 1,454 件。行 95.60%・分岐 94.16%）、`markdownlint-cli2` 0 件、`yamllint .` は警告 2 件だけ（変更していないファイルの `document-start`）。

### レビューの指摘の修正（2 回目。R2-1〜R2-6）

メインのセッションが直した。テストと文の補強だけで、動きは変えていない。

- R2-1・R2-2：照合の上限（200 秒）を、処理の期限（240 秒）から計算する形にした。テストは、上限の 1 ミリ秒前までは結果が出ないことと、時計を進めても 4 回目の `FAILED` が期限に間に合うことを確かめる。上限を 250 秒に変えると 2 件とも落ちることを確かめ、元に戻した。
- R2-3：上限を過ぎても、始めた読み取りは裏で続く（結果は捨てる）ことを、コメントに書いた。スライス 8 以降で照合に書き込みを足すときは、signal で止める。
- R2-4・R2-5：`utils/timeout.ts` のテスト 3 件と、空の `files` を契約が断るテスト 1 件を足した。
- R2-6：`send_logs` の行が重なる条件を、「拒否・中止の記録が同時に 2 つ走ったとき」に直した。

## スライス 7（2026-12-26、ブランチ `feat/phase-5-s7`。スライス 5・6 と並行）

### 概要

本体が、Gmail の認証情報と署名を Secret Manager から読めるようにした（infra と文書だけ。`app/` は変えていない）。

- `gmail-oauth-client`（クライアントとトークンをまとめた JSON）を `GMAIL_CREDENTIALS`、`mail-signature` を `MAIL_SIGNATURE` として、版の番号を固定して渡す。
- 読み取りの権限は、本体（`…-app`）だけに 2 件足した（5 → 7 件）。`gmail-refresh-token` の入れ物は、使わないので空のまま残す。
- 版の変数 `gmail_credentials_version`・`mail_signature_version`（`latest` は断る）。`prod` の変数は 13 個になった。
- 手順書（`infra/README.md`）：値の入れ方と入れ替え（9-5）、6-4・6-5・8-(b)・9 の表・9-3。
- `dev` の 2 つの入れ物に、版 1 を入れた（ユーザーの了承の後、メインのセッションが行った）。担当者名と電話番号は仮の値である。`prod` の値は Phase 7 で入れる。

### タスク一覧

| # | タスク | 状態 |
|---|---|---|
| 19 | 秘密の値の投入と結線 | 完了（`dev` への適用は、マージの後） |

### TDD の記録

- テストを先に直し、`terraform -chdir=infra/modules/gcp-app test` で失敗を確かめた（RED）：40 件が通り、2 件が失敗し、5 件が飛ばされた。理由は、権限の一覧に 2 件がないことと、`gmail_credentials_version` が宣言されていないこと。
- 実装の後に 47 件すべてが通った（GREEN）。
- 直したテスト：秘密の値の環境変数の一覧、読み取りの権限の一覧（7 件の完全一致と、役割・相手・対象）、入れ物の説明文。足したテスト：`refuses_latest_gmail_credentials_version`・`refuses_latest_mail_signature_version`。

### 検証

| 項目 | 結果 |
|---|---|
| `terraform -chdir=infra/modules/gcp-app test` | 合格（47 件・失敗 0） |
| `terraform fmt -check -recursive infra` | 合格 |
| `terraform validate`（`infra/envs/dev`・`infra/envs/prod`） | どちらも合格（`init -backend=false`） |
| 9-5 の認証情報のスクリプト | 偽の `gcloud` とダミーの値で、3 項目だけの JSON が渡ること、トークンがないと保存せずに止まることを確かめた|
| 9-5 の署名のスクリプト | 偽の `gcloud` で、成功・空白だけ（保存しない）・`gcloud` の失敗の 3 つを確かめた。どれも一時ファイルが残らない |
| `dev` に対する `terraform plan`（読み取りだけ） | 追加 2・変更 1・削除 0。変更は、本体の環境変数 2 つの追加だけ |
| CI の「Cloud Tasks roles are only the two that are allowed」・gitleaks（`infra`・`docs/PRPs`） | どちらも合格 |
| `gmail-draft-check.js refresh` | 終了コード 0。取得から 2 日なので、V-13 の判定には使わない |
| `pnpm check` | 実行していない（`app/` を変えていないため。CI では動く） |

### 本番コードの大きさ

追加 48 行・削除 3 行、6 ファイル（テスト・文書を除く。コメントを含む）。見込み（約 70 行・5 ファイル）に収まる。1 ファイル多いのは、`main.tf` のコメントを直したため。

### 計画からの逸脱

- `/dev-workflow` を起動せず、メインのセッションが同じ順番で直接行った（ユーザーが、途中でこのまま続けると決めた）。GATE 1 は、流れを示して了承を得ただけで、正式には行っていない。タスクごとのチェックポイントはない。
- 署名の手順は、計画のとおり `umask 077` の一時ファイルを使うが、エディターで書かず、貼り付けた内容を受ける形にした。エディターの一時ファイルと履歴に、氏名と電話番号を残さないため（レビューの R1-3・R2-1）。
- 認証情報のファイルの項目名を、値を表示せずに `jq` で確かめた。手順書の 6-5 は、`jq` で開かないことにしている。9-5 の投入だけを例外として書き足した。

### 確かめられなかったこと

- `dev` に対する `apply`（マージの後に、`plan` を示して了承を得てから行う）。見込みは、追加 2・変更 1・削除 0。
- 適用の後の、差分がないこと、`/health` の版が前と同じこと、`dev` のプレビューに署名が出ること。

### 次のスライスへの引き継ぎ

- スライス 8 は、`GMAIL_CREDENTIALS`（`client_id`・`client_secret`・`refresh_token` の 3 項目の JSON）と `MAIL_SIGNATURE` を必須にする。
- V-15 の後は、`infra/README.md` 9-5 のとおり版を入れ替える（タスク 18）。
- `customers` のタブは、2026-12-26 にユーザーが保護した。編集できるのがオーナーだけであることと、保護の後もプレビューが 1 件出ることを確かめた（スライス 6 の着手の条件）。
