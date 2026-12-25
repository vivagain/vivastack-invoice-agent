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
