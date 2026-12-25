# Plan: Phase 5 承認から送信まで

## Summary

プレビューの「承認して送信」「拒否」のボタンを動かし、承認した PDF を 1 回だけ、期限付きの共有リンクで取引先に送る。途中で失敗したら、公開と下書きを元に戻すか、人の確認に回す。最初のスライスは、送信に要る情報（PDF のハッシュ値・請求書のキー・訂正版の判定）をプレビューに足すだけで、Slack の入口にも Gmail にも触れない。

## GATE 1 の未決事項（ユーザーが決める）

**2026-12-25 に、この計画とスライス 1 の着手、Q1 の案 A を、ユーザーが承認した。**同じ日に、Q2〜Q4 も推奨のとおりに決めた。**自己承認（依頼者と承認者が同じ人）は、`prod` も含めて認める**ので、禁止の検査は作らない。

| ID | 決めること | 推奨 | いつまでに |
|---|---|---|---|
| Q1 | 受け口が乗っ取られたときの、承認の偽造への対策（下の案 A・B・C）。**決定（2026-12-25）：推奨のとおり** | Phase 5 は案 A で作り、`prod` の前（Phase 7 の着手の条件）に、案 B か C に強めるかをもう一度決める | スライス 2 の着手まで。**スライス 1 は、どの案でも変わらない** |
| Q2 | Phase 8 のスライス 6 で外す権限から、`…-app` が `…-tasks` を使う権限（`app_acts_as_tasks`）と、環境変数 `GCP_REGION` を除く（残す） | **決定（2026-12-25）：残す。**外すと、Phase 5 のスライス 4 で同じものを戻すことになる | Phase 8 のスライス 6 の着手まで |
| Q3 | `send_logs` の `requested_by`・`approved_by` に書く値。設計書は `Uxxxx (表示名)` だが、表示名を取るには Slack の権限 `users:read` の追加とアプリの入れ直しが要る | **決定（2026-12-25）：ユーザー ID だけにする** | スライス 6 の着手まで |
| Q4 | `dev` の承認者の Slack ユーザー ID（今は `*`）。Phase 3 の引き継ぎで、送信を作る前に明示した ID に替えることになっている | **決定（2026-12-25）：`U0ACZGLEVHB` の 1 人にする**（設定はスライス 4 で変える） | スライス 4 の着手まで |

`TASKS_INVOKER_SA_EMAIL` は、本体の `/internal` の既定の認証が使うので、Phase 8 でも外せない（Q2 の対象ではない）。

### Q1: 承認の偽造への対策

**何が起きるか。**受け口は署名の鍵を持ち、ボタンの操作を本体に伝える。乗っ取られると、押されていない承認や、別の人の名前での承認を伝えられる。Slack には、「この人がこのボタンを押したか」を後から問い合わせる API が見つからなかった。

**攻撃者にできること・できないこと。**

- できない：顧客マスタにない宛先に送ること、Drive の請求書のフォルダにない PDF を送ること、プレビューの後に変わった PDF を送ること。
- できる：受け口は `prepare` も投入できるので、**任意の取引先・月のプレビューを作れる。**承認の偽造と組み合わせると、確かめていない請求書や、承認者が誤りに気づいて拒否した請求書が、その取引先に届きうる。

| | 案 A：推測できない承認コード | 案 B：リアクションを Slack に確かめる | 案 C：承認者だけに見える 2 回目の確認 |
|---|---|---|---|
| しくみ | 本体がプレビューごとに、承認用と拒否用の別々の乱数を作り、ボタンの値に入れる。Firestore にはハッシュ値だけを置く | 承認者がプレビューに決めた絵文字を付けてからボタンを押す。本体が Bot トークンで `reactions.get` を呼び、承認者が付けたことを確かめる | ボタンの後、本体が承認者だけに見える確認のボタン（1 回限りのコード入り）を出し、それが押されたら承認とする |
| 防げる | だれも押していないプレビューの承認 | 承認者の絵文字がないプレビューの承認 | 押していない承認と、別人の名前での承認 |
| 防げない | ①**だれかが 1 度でも押した後のすり替え。**操作のデータには、元のメッセージのブロック（両方のボタンの値）も届くのが通常なので、「拒否」や承認者でない人の操作を、承認者の承認に変えられる。コードを分けても、これは防げない ②チャンネルの履歴を API で読める人やアプリは、押される前でもコードを読める。受け口と両方を押さえられると偽造できる | 承認者が先に絵文字を付けていると（確かめる途中の印や、別の意味で付けたもの）、押していなくても承認が通る。`users` の一覧は全員分とは限らない | 確認のボタンが届かないことがある（公式の資料で、本人だけに見える投稿は配信が保証されず、再読み込みで消える） |
| 使い勝手 | 変わらない | 操作が 1 つ増える | 押す回数が 2 回になり、間に本体の起動を待つ（投稿からプレビューまでの実測は約 8〜15 秒） |
| 料金 | なし | なし。Slack の権限 `reactions:read` の追加と、アプリの入れ直し（人の作業） | なし |
| 追加のコード | 約 40 行 | 案 A に加えて約 80 行 | 案 A に加えて約 120 行（スライスを 1 つ足す） |

**推奨の理由。**Phase 5 の間に送れるのは `dev` の許可リストの宛先だけなので、案 A で足りる。`prod` では、拒否した請求書が取引先に届く被害が実際に起こりうるため、Phase 7 の着手の条件として、案 B か C に強めるかを決め直す。案 A の部品はどちらでも使う。

どの案でも、次を足して気づけるようにする。

- 承認を確定した時点で、承認者へのメンション付きの投稿をスレッドに出す。覚えのない承認に、本人が気づける。
- コードが合わない操作は `decision.code_mismatch`（ERROR）で記録し、既存の警告で通知する。
- 受け口が受け取るイベントが `app_mention` だけであること（メッセージの本文を受け取る購読がないこと）を保つ。`slack/manifest.dev.yaml` では確認した。管理画面の実際の値は、受入で確かめる。
- コードがログに出ないことをテストで固定する。

**別の案を選んだときに変わるタスク：**

| 案 | 変わるタスク |
|---|---|
| B | タスク 5・7・10 に `reactions.get` の確認、タスク 6 に `reactions:read` とアプリの入れ直しを足す。ほかは同じ |
| C | スライス 3 の後に「確認のボタンを出して受ける」スライスを 1 つ足し、`approval_requests` に確認用のコードのハッシュ値・相手・期限を足す。タスク 10 は、確認を受けた後に進む形にする。ほかは同じ |

## User Story

請求書の承認者として、プレビューを確かめてボタンを押すだけで請求書を送りたい。二重に送られたり、失敗したときに請求書が公開されたまま残ったりしないようにするため。

## Problem → Solution

プレビューとボタンは出るが、押しても何も起きない。→ 受け口がボタンの操作を受け、本体が承認を確かめ、専用のキューで 1 回だけ送信する。

## Metadata

- **Complexity**: XL（11 スライス）
- **Source PRD**: `docs/PRPs/prds/vivastack-invoice.prd.md`
- **PRD Phase**: Phase 5: 承認から送信まで
- **Estimated Files**: 本番コード 約 35 ファイル、約 4,100 行（スライスの見込みの合計）
- **PR の上限**: 1 スライスの本番コードおよそ 600 行・15 ファイル

### 対象のテストケース

| 要件 | このフェーズで確かめる | スライス |
|---|---|---|
| FR-06 | TC-FR-06-05・06（02・03 は表示の変更に合わせて保つ） | 1 |
| FR-15 | TC-FR-15-01・02・06・07（判定と文面） | 1 |
| FR-07 | TC-FR-07-01・02 | 2 |
| FR-11 | TC-FR-11-01（押したときに断るところまで。`EXPIRED` への変更は Phase 6） | 2 |
| NFR-01 | TC-NFR-01-01（`/slack/interactions`・`decision`・`send`） | 2・5 |
| FR-07 | TC-FR-07-04 | 3 |
| FR-07 | TC-FR-07-03（05 は Phase 2 で済み） | 5 |
| NFR-02 | TC-NFR-02-01 | 5 |
| FR-08 | TC-FR-08-07・09・10・11 | 6 |
| FR-12 | TC-FR-12-02（拒否・失敗。失効は Phase 6） | 6 |
| FR-08 | TC-FR-08-05・06 | 7 |
| FR-10 | TC-FR-10-05（期限を 1 回だけ計算して保存する部分） | 7・9 |
| FR-08 | TC-FR-08-01・03・04・08 | 8 |
| FR-08・FR-09 | TC-FR-08-02、TC-FR-09-01・02（03〜05 は Phase 6） | 9 |
| FR-12 | TC-FR-12-01・03 | 9 |
| FR-15 | TC-FR-15-03・04・05（05 の「次の日次バッチが解除する」は Phase 6） | 10 |
| FR-13・NFR-02・04・06 | TC-FR-13-01、TC-NFR-02-02、TC-NFR-04-03（`dev` 側）、TC-NFR-06-01（送信まで） | 11 |

---

## UX Design

### Before

```text
@viva-worker 10月の請求書をCLSに → プレビュー [承認して送信] [拒否] → 押すとエラーが出る（受ける先がない）
```

### After

```text
依頼 → プレビュー（送信済み・訂正版・結果不明を区別）
  ├ [拒否]         → 「拒否しました」に変わり、ボタンが消える
  └ [承認して送信] → 「承認済み・送信中」に変わり、承認者へのメンション付きでスレッドに投稿
                       ├ 送信完了を投稿（記録だけ失敗したときは、その旨を添える）
                       ├ 送る前に PDF が変わっていた → 送らずに中止。依頼し直しを案内
                       ├ 途中で失敗                 → 公開と下書きを戻して中止
                       └ 結果が不明                 → Gmail の「送信済み」の確認を依頼
```

### Interaction Changes

| Touchpoint | Before | After | Notes |
|---|---|---|---|
| 同じ内容を送信済みのファイル | ファイル ID が同じときだけ警告 | 置き直したファイルでも「同じ内容を送信済み」 | スライス 1 |
| 訂正した PDF | 区別なし | 「訂正版として送ります」と、訂正版の件名・本文 | スライス 1 |
| 共有の状態 | 1 つだけ | 対象のファイル自身の状態と、前回送ったファイルの状態を分けて表示 | スライス 1 |
| 前回の送信日 | 日付だけ | 日時（JST） | スライス 1。受入基準は「送信日時」 |
| ハッシュ値を取れない PDF | 区別なし | ボタンを出さず、送れないことを知らせる | スライス 1 |
| ボタン | 動かない | 承認・拒否ができる | 返事だけ（スライス 2）→ 拒否（3）→ 承認から送信（5〜9） |

---

## Phase 8 との重なりと、マージの順番

| Phase 8 | 触るもの | Phase 5 との関係 | 順番 |
|---|---|---|---|
| スライス 4（着手済み。ブランチ `feat/phase-8-s4`） | `slack/manifest.dev.yaml` | スライス 2 が同じファイルに `interactivity` を足す | 8-s4 が先 |
| スライス 5 | `firestore.ts`（`EventStore`・`claimSlackEvent`。35〜62 行の型と、154〜253 行付近）、`index.ts`、`env.ts`（署名の鍵）、`tasks.ts` | **スライス 1 は `firestore.ts` の 387 行より後だけを変え、`index.ts`・`env.ts` は変えない。**文字の衝突はほぼ起きない | どちらが先でもよい。後からマージする側が main を取り込み、`pnpm check` を通す |
| スライス 5 | 同上と、`ci.yml`・`.env.example`・`tests/helpers.ts`（署名の鍵を外す） | スライス 2・3・5・7 が同じファイルを変える | 8-s5 が先（Phase 8 の完了を待つ） |
| スライス 6 | `identities.tf`・`service.tf`・`module.tftest.hcl`・`envs/dev/main.tf` | スライス 4 が同じファイルを変える。`app_acts_as_tasks` と `GCP_REGION` は残す（Q2） | 8-s6 が先 |

- 8-s5 は `slack_events.postAttempted` と `claimPrepare` を残す必要がある。プレビューの二重投稿を防いでいるため。
- 本体からの投入には、`tasks.ts`（重い Google のライブラリ）ではなく `tasks-rest.ts` を使う。8-s5 が `tasks.ts` と `@google-cloud/tasks` を消しても困らない。
- 8-s6 が共通のキューへの投入の権限（`app_enqueuer`）を外すのは問題ない。Phase 5 は送信専用のキューを使う。

---

## 設計の決定

| ID | 決定 | 理由 |
|---|---|---|
| D1 | 流れは「受け口 → `/internal/tasks/decision`（`…-intake` だけ）→ 本体が Firestore で確かめて `PROCESSING` にする → 送信専用のキュー → `/internal/tasks/send`（`…-tasks` だけ）」 | 受け口のアカウントから、送信を直接呼べないようにする |
| D2 | 送信専用のキュー `…-send` を足し、投入の権限は本体（`…-app`）だけに付ける。同時の実行は 1 にする | 今のキューには受け口も投入できる。タスク名 `send-<requestId>` を先に使われると、本物の送信が「重複」として消える（Phase 8 の R1-11）。待機料金はない。排他の正本は Firestore にする |
| D3 | `/internal/tasks/send` の本文は `{ requestId }` だけ。宛先・ファイル・承認者は Firestore から読む。`PROCESSING` であること、`approvedBy` が今の承認者の設定に含まれることを、もう一度確かめる | 連絡の中身を信用しない |
| D4 | 請求書のキーは `{yy}-{mmdd}-{採番の数値}_{請求先コードの小文字}`（例 `26-0731-1_cls`）。採番は 15 桁まで（JavaScript の数値で正確に表せる桁数） | 保存するので、この形は後から変えない。16 桁以上は、別の採番が同じキーになるか、指数表記になる。今のファイル名（1〜2 桁）は狭めない |
| D5 | `file_states` に `invoiceKey` と `lastSentSha256` を足し、キーでの検索は 1 項目の `in`（1 回に最大 30 件）で行う | 自動の索引で足り、infra の変更が要らない |
| D6 | `lastSentAt` は「最後に送信を試みた日時」とする。`SEND_UNKNOWN` でも必ず入れる | 「最後の送信が結果不明か」（TC-FR-15-07）を、日時の比較で決めるため |
| D7 | `invoice_locks` に、請求書のキー（`key_…`）とファイル ID（`file_…`）の両方のロックを、承認のトランザクションで取る | 別々のプレビューの同時承認は、依頼ごとの排他では防げない。名前を変えた同じファイルは、キーが違っても ID が同じ |
| D8 | 送信の途中の状態は `approval_requests` の `send`（次の節）に持つ | 1 つの文書で原子的に更新でき、Phase 6 の後始末が同じ文書を読める |
| D9 | 下書きの ID を保存する前に落ちたら、再試行は新しい下書きを作る。古い下書きは送られずに残る | 送られるのは保存した ID だけなので、二重送信にはならない |
| D10 | `send_logs` の `send_status` は `APPROVED_SENT`・`REJECTED`・`FAILED`・`EXPIRED`・`SEND_UNKNOWN`。追記も更新も `RAW` | 設計書の値に、PRD の変更 19 を足したもの。`RAW` は、`=` で始まる値を数式にしないため |
| D11 | 差出人のアドレスは、環境変数にせず Gmail の `getProfile` で取る | `gmail.compose` だけで取れることを確認済み（Phase 1 の V-11）。トークンと差出人が食い違わない |
| D12 | Gmail は `@googleapis/gmail` を使い、メールの組み立ては Phase 1 の `buildRawMessage` を移す | AGENTS.md の方針。`dev` で文字化けなく届くことを確認済み（V-09） |
| D13 | 訂正版（`correction`）は、最後の送信が `SENT` で、キーが同じで、ハッシュ値が違うときだけ | PRD の FR-15 と「採番を変えた再発行は別の請求書」 |
| D14 | 前月の案内では、キーで送信済みの請求書は、内容が違っても「未送信」としない | 意図しない案内を出さない側に倒す |
| D15 | 送信に使う会社名・担当者名・To・CC・対象月・ファイルは、プレビューのときに `approval_requests` に保存した値だけにする。`send` は顧客マスタを読まない。署名・差出人・期限の日数は、送信のときの設定を使う | 承認者が見た宛先に送るため |
| D16 | 送信の成功を保存するトランザクションでロックも外し、直後に完了を投稿する。`send_logs` と旧ファイルの解除はその後。`status` は、記録が終わるまで `PROCESSING` のまま | 記録の失敗で、完了の知らせとロックの解除を止めないため。TC-FR-09-01・05（記録だけを補い、終わったら `SENT`）と PRD の後始末の規則に合う |

### 送信の状態（`approval_requests/{requestId}`）

`send` の項目：

| 項目 | 内容 |
|---|---|
| `phase` | `CHECKING` → `DRAFTED` → `PUBLISHING` → `SENDING` → `SENT_SAVED`。戻すときは `ROLLING_BACK` |
| `leaseToken`・`leaseUntil` | 実行の排他。330 秒（1 リクエストの上限 300 秒より長い）。延長はしない |
| `attempts` | 排他を**取れた**回数。Cloud Tasks のヘッダの回数は使わない |
| `startedAt` | `PROCESSING` にした日時 |
| `shareExpiresAt` | 下書きを作る前に 1 回だけ計算する（送信日 JST + `SHARE_TTL_DAYS`） |
| `draftId` | 下書きの ID |
| `draftDeleteAttemptedAt`・`draftDeletedAt` | 下書きを消す直前と、消せた後に保存する |
| `files[]` | `{ fileId, wasPublic }`。最初の公開の前に 1 回だけ保存する |
| `sendAttemptedAt`・`outcomeUnclear` | 送る直前に 2 つとも保存する（送った直後に落ちても「不明」になる）。下ろし方は「送信の応答の扱い」 |
| `gmailMessageId`・`sentAt` | 送信の成功。これを保存した後は、共有を戻さない |
| `failureReason` | 固定の理由コード。`send_logs` の `note` にも使う |

依頼そのものに持つ項目（拒否でも使う）：`notifiedAt`（結果の投稿が済んだ日時）、`logRecordedAt`（`send_logs` に書けた日時）。終わりの状態（`REJECTED`・`FAILED`・`SEND_UNKNOWN`）でもどちらかが空なら、再試行はその分だけをやり直す。投稿の応答が時間切れのときは、もう一度出す（知らせが 2 回出ても、出ないよりよい）。

### 送信の順番

1. 排他を取る。ほかの実行が続いていれば 503。
2. 宛先（To・CC）が許可リストにあるか確かめる。Drive より前に行う。
3. 送信の履歴（ファイル ID とキー）を読み直す。最後の送信の `lastRequestId` がプレビューのときと違えば中止する（TC-FR-08-10）。
4. 全ファイルの名前・ゴミ箱・親フォルダ・ハッシュ値を Drive で確かめる（1 回目の照合）。
5. 期限を計算して保存し、下書きを作り、ID を保存する。
6. 元の公開の状態を保存してから、1 件ずつ公開する。
7. ハッシュ値をもう一度確かめる（2 回目の照合）。
8. `sendAttemptedAt` と `outcomeUnclear` を保存してから、下書きを送る。
9. 成功を `approval_requests` と `file_states` に 1 つのトランザクションで保存し、同じトランザクションでロックを外す。
10. 完了を、承認者へのメンション付きでスレッドに投稿する。
11. `send_logs` に記録し、訂正版なら旧ファイルの共有を解除して、`SENT` にする。

二重送信は 4 重に防ぐ：①承認は `PENDING` からの 1 回だけ ②請求書とファイルのロック ③送信の実行の排他 ④同じ下書きは 1 回しか送れない（Phase 1 の V-10・V-11。同時の 2 回は V-14 の 1 回の観測なので、これだけには頼らない）。

**外に影響する操作の直前の確認**：下書きの作成・削除、公開、送信、解除、記録の直前に、`leaseToken` が自分のもので、処理の期限（排他を取ってから 240 秒）まで時間が残っていることを確かめる。残っていなければ、排他を外して 503。1 回の API の時間切れは 15 秒なので、300 秒の上限と 330 秒の排他に収まる。

### 送信の応答の扱い

| 応答 | 扱い |
|---|---|
| 200 | 送信済み |
| 400・401・403・429 | この回は送られていない（確定した拒否）。`outcomeUnclear` を、**この回の前の値に戻す。**前の回から立っていれば残す。429 は再試行し、ほかは戻す |
| 404 `notFound` | 下書きがない。`SEND_UNKNOWN` |
| 408・5xx・時間切れ・通信断 | `outcomeUnclear` を立てたまま、503 で再試行する |

### 再開する場所

| 排他を取ったときの状態 | 最初にすること | 続き |
|---|---|---|
| `CHECKING` | 順番の 2 から | 中止は、そのまま `FAILED` |
| `DRAFTED` | 順番の 2〜4 をもう一度 | 中止は「戻す順番」を通す。通れば 6 へ |
| `PUBLISHING` | 同上 | 通れば、保存した `wasPublic` を使って 6 をもう一度（公開の 2 回目は 200 で、同じ権限になる。V-05） |
| `SENDING`・`outcomeUnclear` なし | 順番の 7 | 違えば「戻す順番」。通れば 8 |
| `SENDING`・`outcomeUnclear` あり | **ほかの確認より先に `drafts.get`** | 下書きがあれば 7・8。404 なら `SEND_UNKNOWN`。確かめられなければ 503 |
| `ROLLING_BACK` | 「戻す順番」の続き | 送信には進まない |
| `SENT_SAVED` | 順番の 10・11 のうち、済んでいないもの | 共有は戻さない |
| 終わりの状態で、`notifiedAt` か `logRecordedAt` が空 | 知らせと記録だけ | 状態は変えない |

**上限に達したとき**（`attempts` が 4 回目の処理で、一時的な失敗が続いた）：

| 段階 | 終わり方 |
|---|---|
| `CHECKING` | `FAILED`。ロックを外して知らせる |
| `DRAFTED`・`PUBLISHING`・`SENDING`（不明なし） | 「戻す順番」に入る |
| `SENDING`（不明あり） | 下書きを消せたら「戻す順番」の続き。消せなければ `SEND_UNKNOWN` |
| `ROLLING_BACK` | 7 回目まで続け、だめなら `FAILED`。解除できないファイルは `REVOKE_FAILED` と重大な警告 |
| `SENT_SAVED` | 7 回目まで続け、だめなら「送信は完了、記録だけ失敗」と知らせ、ERROR を残して 200。`status` は `PROCESSING` のまま、Phase 6 が補う |

**`startedAt` から 45 分を過ぎた依頼**：`draftId` がなく公開もしていなければ、`FAILED` にし、ロックを外して知らせる。`SENT_SAVED` と終わりの状態は、記録と知らせだけを行う。それ以外は何もせず、ERROR を残して 200 で終える（Phase 6 の後始末か、手での片付けに任せる）。

### 戻す順番

`ROLLING_BACK` を保存 → 下書きを消す → この回の依頼が公開したファイル（`wasPublic` が `false`）だけを解除し、`permissions.list` で確かめる → `FAILED` にしてロックを外す → 知らせて記録する。

下書きを消した結果で、解除に進むかを決める。「前の記録」は、**今回の呼び出しより前に保存されていた** `draftDeleteAttemptedAt` のこと。

| 分類 | 消せた（`draftDeletedAt` がある） | 404・前の記録あり | 404・前の記録なし | 401 などで消せない |
|---|---|---|---|---|
| 送信を試みていない | 解除する | 自分で消したとみなし、解除する | 人が送った可能性がある。`SEND_UNKNOWN` | 解除する。残った下書きの片付けを人に頼む |
| 確定した拒否だけ | 解除する | 解除する | `SEND_UNKNOWN` | 解除する。同上 |
| 不明な試行がある | 解除する | `SEND_UNKNOWN` | `SEND_UNKNOWN` | 503 で再試行し、上限で `SEND_UNKNOWN` |

**`wasPublic` の決め方**（最初の公開の前に 1 回だけ）：

| Drive の `anyone` | `file_states` の記録 | `wasPublic` |
|---|---|---|
| なし | どれでも | `false` |
| あり | `PUBLIC`（以前の送信で公開中） | `true` |
| あり | `REVOKE_FAILED`・`REVOKED`（自分が公開したものの残り） | `false`。戻すときに一緒に解除する |
| あり | なし・`PRIVATE` | `true`。人が共有したものとして残し、スレッドと WARNING で知らせる |

親フォルダから引き継いだ `anyone` も「あり」に含める。ファイル側では消せない（403 `cannotDeletePermission`。V-06）ので、消そうとしない。送信は中止しない。PRD は、親フォルダを公開しない運用で防ぐと決めていて、中止は求めていないため。戻す途中で 403 になったものは `REVOKE_FAILED` にする。

### 排他と再試行の計算

Cloud Tasks は、`max_attempts` と `max_retry_duration` の**両方**に達するまで再試行を続ける（公式の資料「Configure Cloud Tasks queues」で確認した）。送信のキューは、`max_attempts = 5`、`max_retry_duration = 1800s`、`min_backoff = 60s`、`max_backoff = 300s`、`max_doublings = 4` にする。間隔は 60・120・240・300・300… 秒になる。

| 場合 | 排他を取れる時刻（最初の実行から。すぐ失敗したとき） |
|---|---|
| 一時的な失敗が続く（503 の前に排他を外す） | 0・60・180・420 秒で 4 回。続きの処理は 720・1020・1320 秒 |
| 開始の直後に落ちる | 60・180 秒は排他が残っていて 503。**420 秒で再開**（排他は 330 秒で切れる） |
| 300 秒の上限で打ち切られる | 次は 360 秒で、排他が切れているので再開 |
| 2 回落ちる | 0・420 秒の次は、720 秒が排他で 503、1020 秒で再開。1320・1620 秒が残る |

最後の実行は、遅くとも 1,800 + 300（間隔）+ 300（処理）= 2,400 秒（40 分）で終わる見込みで、45 分と、Phase 6 の後始末の 1 時間に収まる。キューで待つ時間は 45 分の規則で止める。503 で終えるときは、必ず排他を外す（排他を失っているときは外さない）。

### 失敗ごとの、残る状態と再開

「依頼し直す」は、もう一度メンションすること（新しい依頼になる）。

| 失敗 | 依頼の状態 | 共有 | 再開 |
|---|---|---|---|
| 受け口がタスクを作れない | `PENDING` のまま | なし | 押した人にエラーが出る。もう一度押す |
| 投稿の失敗などで `POSTING` のまま、ボタンだけ見える | `POSTING` | なし | 押すと「無効です」と返る。依頼し直す |
| 承認を保存した後、送信のタスクを作れない | `PROCESSING`（`CHECKING`） | なし | `decision` の再試行が、もう一度投入する。尽きたら警告で気づき、手で片付ける |
| 承認の後に承認者の設定が変わり、`approvedBy` が外れた | `FAILED` | なし（下書きの後なら戻す） | 今の承認者で依頼し直す |
| 許可リスト・履歴・照合で中止 | `FAILED` | なし（下書きの後なら戻す） | 依頼し直す |
| Gmail の認証切れ | `FAILED` | なし | 認可をやり直し、依頼し直す |
| 一時的な失敗が続く | 「上限に達したとき」のとおり | 同左 | 依頼し直す |
| 公開の途中・2 回目の照合・Gmail の拒否 | `FAILED` | この依頼で公開した分だけ戻す | 依頼し直す |
| 戻すことにも失敗 | `FAILED`。`file_states` は `REVOKE_FAILED` | **公開が残る** | 重大な警告。Drive で手動で解除する。Phase 6 の後は毎日再試行する |
| 送信の結果が不明 | `SEND_UNKNOWN` | 残す（期限で解除） | 人が Gmail の「送信済み」を確かめる。届いていなければ依頼し直す（警告付きのプレビューになる） |
| 送信の成功の後、記録に失敗 | `PROCESSING`（`SENT_SAVED`）。ロックはない | 残す | 再試行が記録だけを補う。尽きたら Phase 6（TC-FR-09-05） |
| 終わりの状態の後、記録か投稿に失敗 | 終わりの状態のまま | - | 再試行が、空の分だけをやり直す。尽きたら Phase 6 |
| 途中で落ち、再試行も尽きた | `PROCESSING` | 残ることがある | Phase 6 の日次バッチ。**Phase 6 が入るまでは自動で直らない。**ロックが残り、次の承認は断られる。`infra/README.md` の手順で、下書き → 共有 → Firestore の順に片付ける |

### `send_logs` の書き方

- 1 通分の行をまとめて、1 回の追記にする。Firestore に保存した後に行い、失敗しても送信はやり直さない。
- 追記の前に `request_id`・`drive_file_id` の列だけを読み、ない組だけを書く。
- 読み書きの範囲は、コードに固定した `send_logs!` で始まるものだけにする。列は 1 行目の見出しから決め、足りなければ書かずに ERROR にする。
- 失敗・拒否は、ファイルごとに 1 行。`share_status` は `PRIVATE`（以前からの公開が残るものは `PUBLIC`、解除に失敗したものは `REVOKE_FAILED`）、`note` は固定の理由。
- 行番号は保存しない。

### OAuth のスコープ

Drive のフォルダとスプレッドシートは、すでに編集者として共有してある（`infra/README.md` の 689・691 行。Phase 5 のため）。コードが求める権限の範囲は、次のとおり変える。読むだけの処理は、今の読み取り専用のままにする。

| 使うところ | スコープ | タスク |
|---|---|---|
| `drive.ts`（一覧）・`drive-files.ts`（照合） | `drive.readonly` | 1・12 |
| `sheets.ts`（顧客マスタ） | `spreadsheets.readonly` | 変えない |
| `send-log.ts` | `spreadsheets` | 13 |
| `gmail.ts` | `gmail.compose` | 14 |
| `drive-share.ts` | `drive` | 15 |

Sheets の権限はファイル単位なので、範囲の固定だけでは顧客マスタの書き換えを防げない。`customers` のタブを、サービスアカウントが編集できない保護範囲にする（人の作業。タスク 9）。

---

## Mandatory Reading

行番号は 2026-12-25 の main（`01f676b`）のもの。スライス 2 以降は、Phase 8 のスライス 5・6 の後にずれるので、着手のときに名前で探す。

| Priority | File | Lines | Why |
|---|---|---|---|
| P0（s1） | `app/src/services/preview-flow.ts` | 23-36, 118-270 | 変更の中心。`toPreviewFile`・`prevMonthGuidance`・`buildFiles`・`run` |
| P0（s1） | `app/src/services/firestore.ts` | 385-510, 523-590 | `FileStateSchema`・`ApprovalRequestSchema`・`ApprovalStore` |
| P0（s1） | `app/src/domain/preview-formatter.ts` | 50-60, 98-117, 150-160, 205-335, 364-370 | 表示・文面・案内 |
| P0（s1） | `app/src/domain/drive-matcher.ts`、`app/src/domain/invoice-request.ts` | 1-60、84-97・118-137 | `duplicateKey` と、ファイル名の形 |
| P1（s1） | `app/src/services/drive.ts` | 28-80, 100-125 | 取得する項目 |
| P1（s1） | `app/tests/fake-firestore.ts` | all | `where` を足す |
| P1（s1） | `app/tests/services/preview-flow.test.ts` | 1-135, 507-565 | テストの組み立て |
| P0（s2） | `app/src/receiver/server.ts` | all | `/slack/interactions` を足す |
| P0（s2） | `app/src/services/tasks-rest.ts` | 60-203 | 投入の共通化 |
| P0（s2） | `app/src/app.ts`、`app/src/utils/oidc-auth.ts` | 12-55、138-170 | ルートごとの許可 |
| P0（s2〜10） | PRD「受入基準」 | FR-07・FR-08・FR-09・FR-15 | 期待する結果の正本 |
| P0（s7〜9） | `scripts/phase-1/gmail-draft-check.js` | 67-190 | メールの組み立てと、応答の分類 |
| P0（s7〜9） | `docs/PRPs/reports/phase-1-prerequisites-report.md` | 268-342 | V-05・V-06・V-10・V-11・V-14 の観測値、V-13・V-15 の結果 |
| P1（s4） | `infra/README.md` | 8-(c)、9（680-783）、10 | 秘密の値と適用の順番 |
| P2 | `.claude/docs/invoice-agent_design_doc.md` | 60-75, 102-128 | 状態の遷移と `send_logs` の列（PRD を優先） |

## External Documentation

| Topic | Source | Key Takeaway |
|---|---|---|
| ボタンの操作 | Slack「Handling user interaction」「block_actions payload」 | 3 秒以内に 200。本文は `application/x-www-form-urlencoded` の `payload`。押したボタンの値は `actions[0].value`。元のメッセージのブロックが `message` に入るかは資料に明記がないが、入るものとして設計する |
| ボタンの値 | Slack「Button element」 | `value` は最大 2,000 文字 |
| 本人だけの投稿 | Slack「chat.postEphemeral」 | `chat:write` で足りる。配信は保証されず、スレッドでは動きのあるスレッドだけに出る |
| 再試行 | Cloud Tasks「Configure Cloud Tasks queues」 | 再試行が止まるのは、回数と時間の両方の上限に達したとき |
| キューの一時停止 | Terraform `google_cloud_tasks_queue` | `desired_state`（`RUNNING`・`PAUSED`）で止められる |
| ハッシュ値 | Drive「files」 | `sha256Checksum` は、Drive に中身があるファイルだけに付く。**普通の PDF でも付かないことがある**（2026-12-25 に `dev` で確認。仕様は「あれば返す」）。ないときは `services/drive-content.ts` で、中身から計算する |
| 下書きの送信 | Gmail「Drafts」 | 送ると下書きは消え、新しい ID のメッセージになる |
| Firestore の `in` | Firestore「Queries」 | 1 回に最大 30 個 |

---

## Patterns to Mirror

### NAMING_CONVENTION

```ts
// SOURCE: app/src/domain/drive-matcher.ts:30-32
const duplicateKey = (p: ParsedInvoiceFilename): string =>
  `${p.yy}|${p.mmdd}|${p.seqNumber}|${p.customerId.toLowerCase()}`;
```

`domain/` は外部に触れない関数、`services/` は `createXxx(options)` で作る。型は `Readonly<{ … }>`、import は拡張子 `.ts` 付き。

### ERROR_HANDLING

```ts
// SOURCE: app/src/services/firestore.ts:386-392
/** `file_states` の文書が契約（{@link FileStateSchema}）に合わない、または Drive ファイル ID が不正なことを表すエラー。値は含めない。 */
export class FileStateSchemaError extends Error {
  constructor() {
    super('Invalid file_states document');
    this.name = 'FileStateSchemaError';
  }
}
```

エラーに値を入れない（NFR-06）。契約に合わないデータは、部分的に使わずに止める。

### LOGGING_PATTERN

```ts
// SOURCE: app/src/services/preview-flow.ts:208-214
    logger.error('prepare.preview_unsaved', {
      ...logFields,
      outcome: 'preview_unsaved',
      component: 'firestore',
      ...('problems' in outcome && { problems: outcome.problems }),
      ...(outcome.error !== undefined && { error: outcome.error })
    });
```

`component` と `outcome` は、`app/src/utils/logger.ts` の一覧にある値だけを使える。増やすときは一覧とテストに足す。

### REPOSITORY_PATTERN

```ts
// SOURCE: app/src/services/firestore.ts:541-546
    for (const snap of await withTimeout(transactionTimeoutMs, db.getAll(...refs))) {
      if (!snap.exists) continue;
      const parsed = FileStateSchema.safeParse(snap.data());
      if (!parsed.success || parsed.data.fileId !== snap.id) throw new FileStateSchemaError();
      states.set(snap.id, parsed.data);
    }
```

### SERVICE_PATTERN

`createDriveFolderReader`（`app/src/services/drive.ts:87`）：最小のクライアント型を定義し、テストで差し替える。時間切れは `AbortController` と `Promise.race`。

### TEST_STRUCTURE

```ts
// SOURCE: app/tests/services/preview-flow.test.ts:170-178
  test('supports an explicit file name request and keeps only the requested file', async () => {
    const s = setup({ files: [F1, F2], text: 'VS26-1031-02_CLS.pdf を送って' });

    const result = await s.run();

    expect(result.status).toBe('preview_sent');
    const files = vi.mocked(s.approvalStore.beginApprovalPosting).mock.calls[0]?.[0].request.files;
    expect(files?.map(f => f.fileId)).toEqual(['f2']);
  });
```

---

## Files to Change

| File | Action | スライス | Justification |
|---|---|---|---|
| `app/src/domain/invoice-history.ts` | CREATE | 1 | 送信の履歴と訂正版の判定 |
| `app/src/domain/invoice-email.ts` | CREATE | 1 | メールの文面。プレビューと送信で同じ関数を使う |
| `app/src/domain/{drive-matcher,invoice-request}.ts` | UPDATE | 1 | 請求書のキーを公開し、ハッシュ値を通す。採番の桁数の上限 |
| `app/src/domain/preview-formatter.ts` | UPDATE | 1・2・3 | 表示と案内。ボタンの値 |
| `app/src/services/drive.ts` | UPDATE | 1 | `sha256Checksum` を取る |
| `app/src/services/firestore.ts` | UPDATE | 1・2・3・5 | 契約の追加と、キーでの検索 |
| `app/src/services/preview-flow.ts` | UPDATE | 1・2 | 履歴の判定と、承認コード |
| `app/src/utils/jst-date.ts` | UPDATE | 1 | 日時の表示 |
| `app/src/domain/slack-interaction.ts` | CREATE | 2 | ボタンの操作の検査 |
| `app/src/receiver/{server,compose}.ts` | UPDATE | 2 | `/slack/interactions` |
| `app/src/services/tasks-rest.ts` | UPDATE | 2・5 | `decision`・`send` の投入 |
| `app/src/handlers/internal-decision.ts`、`app/src/services/{decision-service,decision-store}.ts` | CREATE | 2（3・5 で UPDATE） | 承認・拒否の判定 |
| `app/src/services/slack-poster.ts` | UPDATE | 2・3 | 本人だけへの投稿と、表示の更新 |
| `app/src/{app,index}.ts`、`app/src/utils/{oidc-auth,logger}.ts` | UPDATE | 2・5〜8 | ルートと許可、組み立て、ログの値 |
| `slack/manifest.dev.yaml` | UPDATE | 2 | `interactivity` |
| `infra/modules/gcp-app/{main,identities,service,variables}.tf`、`infra/envs/{dev,prod}/main.tf`、`infra/README.md` | UPDATE | 4 | 送信のキュー・秘密の値・承認者・手順書 |
| `app/src/handlers/internal-send.ts`、`app/src/services/{send-service,send-store}.ts` | CREATE | 5（6〜10 で UPDATE） | 送信の実行と状態 |
| `app/src/config/env.ts`、`.github/workflows/ci.yml`、`app/.env.example`、`app/tests/helpers.ts` | UPDATE | 5・7 | 必須の環境変数を足す（5 は `CLOUD_TASKS_SEND_QUEUE`、7 は Gmail と署名） |
| `app/src/services/{drive-files,send-log}.ts` | CREATE | 6（10 で UPDATE） | 照合と記録 |
| `app/src/services/gmail.ts`、`app/src/utils/mime.ts`、`app/package.json` | CREATE・UPDATE | 7（9 で UPDATE） | 下書き |
| `app/src/services/drive-share.ts` | CREATE | 8 | 公開と解除 |

各ファイルに対応するテスト（`app/tests/`・`module.tftest.hcl`）も足す。

## NOT Building

- 日次バッチ、`EXPIRED` への変更、途中で止まった送信の後始末、差し替えの警告（Phase 6）
- 送信済みかを Gmail で自動で確かめること（`gmail.compose` では読めない。PRD の決定）
- 待機料金のかかる構成（最小のインスタンスは 0 のまま）
- 警告の条件の追加（Phase 8 で、料金のため 1 つと決めた）
- PDF が変わったときの、新しいプレビューの自動投稿（PRD の決定）
- 本体を非公開にすること、`prod` への適用（Phase 7）
- 承認者ごとの権限の細分化、承認の取り消し

## Phase 6・7 への引き継ぎ

- **`PROCESSING` の依頼のファイルは、期限の解除の対象にしない。**先に後始末で終わりの状態にしてから、解除を判定する。`SENT_SAVED` は、記録を補って `SENT` にする。
- 終わりの状態で `logRecordedAt`・`notifiedAt` が空の依頼は、記録と知らせを補う。
- 後始末で終わらせるときは、`invoice_locks` も外す。持ち主が自分の依頼のものだけを消す。
- 後始末でも「戻す順番」の表と `wasPublic` を使う。`outcomeUnclear` と `draftDeleteAttemptedAt` を見ずに、404 だけで判断しない。
- `REVOKE_FAILED` は毎日再試行する。送信の履歴がないファイル（一度も送れていないもの）にもこの状態がありうる。
- 送られずに残った下書き（D9、認証切れで消せなかったもの）は、プログラムからは見つけられない。人が送信元の Gmail の下書きを見て消す手順を、Phase 7 の手順書に書く。
- Phase 7 の着手の条件に「承認の偽造への対策を、案 B か C に強めるかを決める」を足す（PRD の変更はメインのセッションが行う）。

---

## スライス

上限: 本番コード 600 行・15 ファイル（1 スライスあたり）

| # | タスク | 内容 | 見込み（本番コード） | ブランチ | Status | PR |
|---|---|---|---|---|---|---|
| 1 | 1〜3 | プレビューが、置き直した請求書の送信済みと訂正版を見分ける | 約 530 行・9 ファイル（約 40 行は移動） | `feat/phase-5` | complete | #40 |
| 2 | 4〜6 | ボタンを押すと、本人に返事が出る（無効・承認者でない・失効・処理済み）。正しい承認・拒否には「まだ使えません」と返す | 約 600 行・14 ファイル | `feat/phase-5-s2` | complete | #46 |
| 3 | 7 | 拒否が完了する | 約 200 行・6 ファイル | `feat/phase-5-s3` | complete | #47 |
| 4 | 8・9 | 送信のキュー・Gmail と署名の秘密の値・承認者・手順書（infra だけ） | 約 130 行・6 ファイル | `feat/phase-5-s4` | in-progress | - |
| 5 | 10・11 | 承認が確定し、送信のタスクが 1 回だけ動く。宛先が許可リストになければ中止する。通っても、送らずに `FAILED`（準備中）で終える | 約 560 行・14 ファイル | `feat/phase-5-s5` | pending | - |
| 6 | 12・13 | 履歴と PDF を照合し、違えば中止して知らせる。拒否と失敗を `send_logs` に残す | 約 500 行・8 ファイル | `feat/phase-5-s6` | pending | - |
| 7 | 14 | 下書きを作り、消して終える。認証切れを、公開の前に検知する | 約 450 行・10 ファイル | `feat/phase-5-s7` | pending | - |
| 8 | 15 | 公開して 2 回目の照合をし、戻して終える | 約 470 行・7 ファイル | `feat/phase-5-s8` | pending | - |
| 9 | 16 | 送信する。結果不明・再開・完了の知らせと記録 | 約 450 行・7 ファイル | `feat/phase-5-s9` | pending | - |
| 10 | 17 | 訂正版を送った後に、旧ファイルの共有を解除する | 約 220 行・6 ファイル | `feat/phase-5-s10` | pending | - |
| 11 | 18 | 開発環境での受入（受入スライス） | 約 20 行・2 ファイル | `feat/phase-5-s11` | pending | - |

### 着手の条件

| # | 条件 |
|---|---|
| 1 | なし。Phase 8 と並行してよい |
| 2 | スライス 1 のマージ、**Phase 8 の完了**（スライス 6 まで）、Q1 の決定 |
| 3 | スライス 2 のマージ |
| 4 | **V-13・V-15 の確認**（2026-12-31 以降）、認可のやり直し、Phase 8 のスライス 6 の適用、Q4 の決定。スライス 2・3 とは並行してよい |
| 5 | スライス 3 のマージ、スライス 4 の `dev` への適用、**V-13 の合格**。5・6 は Gmail を使わないが、`send` の一部なので、PRD の条件に合わせて待つ |
| 6 | スライス 5 のマージ、Q3 の決定 |
| 7 | スライス 6 のマージ、V-15 の値（TC-FR-08-06 の判定） |
| 8〜11 | 前のスライスのマージ |

- V-13 が不合格なら、スライス 4 以降を止め、OAuth の設定の見直しをユーザーが決める（`infra/README.md` 6-4）。
- スライス 5〜8 は、承認しても「準備中」で終わる。毎回 `FAILED` になるだけで、送信済みとしては扱われない。スライス 8 は `dev` のテスト用の PDF を短い間公開するので、マージの前にスライス 4 の手順書（片付け）が要る。
- スライス 3〜5 の間の拒否・失敗は、`send_logs` に残らない（`dev` だけ）。
- Phase 4 では、見込み 250 行が実際は 633 行になった。ここの見込みはドキュメントコメントの分を含めたが、実装後に大きさを測り、超えたら分け直す。
- スライス 4 は infra だけの PR にし、適用してからスライス 5 をマージする。

---

## Step-by-Step Tasks

### スライス 1（プレビュー）

#### Task 1: ハッシュ値と請求書のキー

- **ACTION**: Drive の一覧で `sha256Checksum` を取り、照合の結果に `sha256` と `invoiceKey` を付ける。
- **IMPLEMENT**:
  - `drive-matcher.ts`：`duplicateKey` を `export const invoiceKeyOf` に替え、形を D4 にする。`DrivePdfFile` に `sha256?: string`、`MatchedDriveFile` に `sha256?: string` と `invoiceKey: string` を足す。
  - `invoice-request.ts`：`STRICT_FILENAME_RE` の採番を `(\d+)` から `(\d{1,15})` にする。
  - `drive.ts`：`fields` を `nextPageToken, incompleteSearch, files(id, name, webViewLink, sha256Checksum)` にする。`toPdfFile` は `/^[0-9a-f]{64}$/` に合うときだけ `sha256` を入れる（合わなければ「なし」）。
- **MIRROR**: NAMING_CONVENTION、`toPdfFile` の `webViewLink` の扱い
- **IMPORTS**: 追加なし
- **GOTCHA**: ハッシュ値がないことを、一覧の失敗（`DriveSchemaError`）にしない。関係のないファイル 1 つで、すべての依頼が止まるため。`exactOptionalPropertyTypes` に合わせ、`undefined` を代入せず条件付きのスプレッドで足す。16 桁以上の採番は、書いて依頼すると「命名規則に合わない」と案内される。
- **VALIDATE**: `drive.test.ts`（項目の指定、大文字・短い値・なし）、`drive-matcher.test.ts`（`01` と `1`、`VS` と `VG`、大文字と小文字でキーが同じ。`CLS` と `CLS2` は違う）、`invoice-request.test.ts`（1・2・15 桁は通り、16 桁は通らない）

#### Task 2: 履歴の契約・検索・判定

- **ACTION**: `file_states` と `approval_requests` に項目を足し、キーで履歴を探して、送信済み・訂正版・結果不明を判定する。
- **IMPLEMENT**:
  - `FileStateSchema` に `invoiceKey`（`/^\d{2}-\d{4}-\d{1,15}_[a-z0-9_-]+$/`）と `lastSentSha256`（64 桁の 16 進か `null`）を足す。`lastSendStatus` が `null` でなければ、`lastSentAt`・`lastSentSha256`・`lastRequestId` も `null` でないことを検査する。コメントに D6 を書く。
  - `ApprovalRequestSchema.files[]` を、対象のファイル自身の値と、その請求書の最後の送信の値に分ける。

    | 項目 | 意味 |
    |---|---|
    | `invoiceKey`・`sha256` | 対象のファイルのキーとハッシュ値 |
    | `shareStatus`・`shareExpiresAt`（既存） | **対象のファイル自身**の共有の状態。記録がなければ `PRIVATE`・`null` |
    | `sendHistory` | 下の表の判定 |
    | `alreadySent`・`lastSentAt`・`lastSendStatus`（既存） | 最後の送信の値（別のファイルのことがある） |
    | `lastFileId`・`lastRequestId`・`lastShareStatus`・`lastShareExpiresAt` | 最後の送信のファイル・依頼・共有の状態。なければ `null` |

  - `ApprovalStore` に `findFileStatesByInvoiceKeys(keys): Promise<readonly FileState[]>` を足す。重複を除き、30 件ずつ `where('invoiceKey', 'in', …)` で読み、検査は `getFileStates` と同じにする。空なら通信しない。
  - `domain/invoice-history.ts` の `resolveSendHistory(file, records)`：ファイル ID かキーが合う記録のうち、`lastSendStatus` があり `lastSentAt` が最も新しいもの（`last`）で決める。

    | 条件（上から順に） | `sendHistory` |
    |---|---|
    | `last` がない | `unsent` |
    | `last` が `SEND_UNKNOWN` | `unknown_result` |
    | ハッシュ値が同じ | `same_content` |
    | キーが同じで、ハッシュ値が違う | `correction` |
    | ID だけが同じで、ハッシュ値が違う | `content_changed` |

- **MIRROR**: REPOSITORY_PATTERN、ERROR_HANDLING
- **IMPORTS**: `invoice-history.ts` は `services/` を import しない。記録の型は、`lastSentAt: { toMillis(): number } | null` のように必要な項目だけで受ける
- **GOTCHA**:
  - `firestore.ts` は 387 行より後だけを変える（Phase 8 のスライス 5 と重ねない）。
  - この変更の前に作られた `PENDING` の依頼には、新しい項目がない。スライス 2 は「無効なプレビュー」として扱う。
  - 今のコードは `file_states` に書かないので、古い形の文書はないはずだが、`dev` にテスト用に手で入れたものがないかは**未確認**。あれば `FileStateSchemaError` でプレビューが止まる。マージの前に `dev` を読み取りで確かめる。
- **VALIDATE**: `invoice-history.test.ts`（表の各行、TC-FR-15-06・07、日時の新旧）、`firestore.test.ts`（31 件で 2 回に分かれる、契約違反、時間切れ、空）

#### Task 3: 文面・表示・プレビューの処理

- **ACTION**: 訂正版の文面と表示を作り、プレビューの処理につなぐ。
- **IMPLEMENT**:
  - `domain/invoice-email.ts` の `buildInvoiceEmail`：`preview-formatter.ts` の件名・本文の組み立てと `jpYm`・`jpDate` を移す。入力の `files` は `{ fileName, url: string | null, isCorrection }`。`url` が `null` なら「（承認・公開後に発行）」。1 件でも訂正版なら、PRD「メールの文面」の訂正版の件名と 2 行にし、「（訂正版）」は訂正したファイルの名前の後ろだけに付ける。`buildEmailPreview` は、これを呼ぶだけの関数として残す。
  - `jst-date.ts` に `jstDateTime(instant)`（`YYYY-MM-DD HH:mm JST`）。
  - `preview-formatter.ts`：`FilePreviewState` に Task 2 の項目を足す。
    - 最後の送信：`same_content` は「同じ内容を送信済み（前回送信: …）」、`content_changed` は今の「送信済み（…）」、`correction` は「訂正版として送ります（前回送信: … / 前回のファイルの共有状態: …）」で、警告の印を付けない。`unknown_result` は今のまま。訂正版があれば、見出しに「種別: 訂正版」の行を足す。
    - 対象のファイル自身：`REVOKE_FAILED` は、履歴によらず今の警告を出す。`PUBLIC` は、最後に送ったファイルが自分でないとき（未送信・別のファイル）に「共有状態: PUBLIC」を出す。
    - 案内 `checksum_unavailable`（ファイル名の一覧）。
    - 新しく出す値（日時・状態・ファイル名）は、1 行の値なら `toSingleLine` を、すべて `escapeMrkdwn` を通す。
  - `preview-flow.ts`：`getFileStates` と `findFileStatesByInvoiceKeys` を並行して呼び、`resolveSendHistory` に渡す関数を 1 つ作って、`buildFiles` と `prevMonthGuidance` の両方で使う。照合が成功した後、ハッシュ値のないファイルが 1 件でもあれば `checksum_unavailable` を投稿して終える（承認依頼は作らない）。前月の案内は、`unsent` を未送信、`unknown_result` を結果不明、ほかを送信済みとする（D14）。
- **MIRROR**: `run` の `clarify` の流れ（`preview-flow.ts:233-242`）、`sanitizeList` での名前の表示
- **IMPORTS**: `import { buildInvoiceEmail, jpDate, jpYm } from './invoice-email.ts';`
- **GOTCHA**: `invoice-email.ts` から `preview-formatter.ts` を import しない（循環する）。既存の `buildEmailPreview` のテストが、そのまま通ることを先に確かめる。`preview-flow.ts` の `run` は 50 行に近いので、足す処理は関数に出す。
- **VALIDATE**: TC-FR-06-05・06、TC-FR-15-01・02・06・07 の名前を付けたテスト。対象のファイルが `REVOKE_FAILED` で、最後の送信が別のファイルのとき、両方が表示される。値に `<!channel>` と改行を入れても、そのままの文字で 1 行に出る。`fake-firestore.ts` に `where` を足し、実際のストアで保存まで通す。`cd app && pnpm check`

### スライス 2（ボタンの受付と返事）

#### Task 4: 承認コードと、受け口の `/slack/interactions`

- **ACTION**: プレビューのボタンにコードを入れ、受け口が操作をタスクにする。
- **IMPLEMENT**:
  - `preview-flow.ts`：承認用と拒否用に、別々の `randomBytes(32).toString('base64url')` を作り、ボタンの値を `{requestId}.{code}` にする。`approval_requests` には SHA-256 の `approveCodeHash`・`rejectCodeHash` だけを保存する（案 A）。
  - `domain/slack-interaction.ts`：`payload` の JSON から、`type` が `block_actions`、許可したチャンネル、`action_id` が `approve_invoice` か `reject_invoice`、ユーザー ID、メッセージの `ts` を検査し、`{ requestId, code, action, userId, channelId, messageTs }` だけを取り出す。値は **`actions[0].value` から読む**（`message` からは読まない）。コードのない古い値は `code: null` にする。
  - `receiver/server.ts`：`POST /slack/interactions`。署名の検査は `/slack/events` と同じ関数を使い、本文は `URLSearchParams` で読む。投入に成功したら本文なしの 200、失敗したら 500（押した人にエラーが出る）。
  - `tasks-rest.ts`：投入の処理を、パス・本文・名前（任意）を受ける形に共通化し、`enqueueDecisionTask` を足す。操作のタスクには名前を付けない。
- **MIRROR**: `handleSlackRequest`・`handleEvent`、`enqueuePrepareTask`
- **IMPORTS**: 受け口に Express・Google のライブラリを足さない。読み込むファイルは 160 まで（`tests/receiver/startup.test.ts`）
- **GOTCHA**: `/slack/interactions` の本文の上限は 256 KB にする。今のプレビューを URL の符号化で測ると、2 件で約 7 KB、10 件で約 11 KB、100 件で約 59 KB だった（2026-12-25、手元で計測。Slack が足す項目は含まない）。`/slack/events` の 64 KB は変えない。上限を超えたら 413。`prepare` のペイロードは変えない。
- **VALIDATE**: 署名なし・不正・古い時刻は 401。100 件のプレビューを含む本文が通る。別のチャンネル・知らない `action_id` は、投入せずに 200。元のメッセージ・`response_url` がタスクに入らない。受け口・本体のどちらのログにもコードが出ない

#### Task 5: 操作の判定と、本人への返事

- **ACTION**: 本体の `/internal/tasks/decision` で操作を確かめ、本人だけに返事を出す。状態は変えない。
- **IMPLEMENT**:
  - 許可するアカウントは `…-intake` だけ（`…-tasks` も通さない）。`app.ts` の `createPrepareRouter` を、2 つのルートを同じ規則（完全一致・POST だけ・認証は本文の解析より前）で作る形にする。
  - ペイロードは `z.strictObject`。`requestId` は `prepare` の `eventId` と同じ形、`code` は 43 文字の base64url か `null`。
  - 確かめる順番：①文書があり、契約に合い、チャンネルとメッセージの `ts` が一致する ②コードのハッシュ値が一致する ③`PENDING` である ④承認者である ⑤`expiresAt` を過ぎていない。
  - 返事：

    | 場合 | 本人だけに出す文 |
    |---|---|
    | ①②で外れた、`POSTING`、コードのない古いボタン | このプレビューは無効です。もう一度依頼してください |
    | `PROCESSING` | 送信の処理中です（`SENT_SAVED` なら「送信済みです」） |
    | `SENT` | 送信済みです |
    | `REJECTED` | 拒否済みです |
    | `FAILED` | この依頼は中止されました。理由はスレッドを見てください |
    | `SEND_UNKNOWN` | 送信の結果を確認中です。送信元の Gmail の「送信済み」を確かめてください |
    | `EXPIRED`、⑤で外れた | 72 時間を過ぎたため失効しました |
    | ④で外れた | 承認者ではないため、操作できません |
    | すべて通った | この操作はまだ使えません（スライス 3・5 で置き換える） |

  - `slack-poster.ts` に `postEphemeral` を足す。
- **MIRROR**: `createInternalPrepareHandler`、`createPrepareTaskPayloadSchema`
- **IMPORTS**: `import { createHash, timingSafeEqual } from 'node:crypto';`
- **GOTCHA**: `timingSafeEqual` は長さが違うと例外を投げる。両方を SHA-256 のバイト列（32 バイト）にそろえてから比べる。コード違いは ERROR、`code: null` は INFO。本人だけの投稿は届かないことがあるので、失敗しても 200 で終える（WARNING）。不正な形のペイロードは、ERROR を残して 200。
- **VALIDATE**: TC-FR-07-01・02、TC-FR-11-01。表の各行。`…-tasks` で `decision` は 403、`…-intake` で `/internal/tasks/send` は 403。パスの表記ゆれ（末尾の `/`・大文字・`//`・`%` の符号化）の表に、2 つのパスを足す

#### Task 6: manifest と手作業

- **ACTION**: `slack/manifest.dev.yaml` に `settings.interactivity`（`is_enabled: true`、`request_url` は受け口の `/slack/interactions`）を足す。
- **IMPLEMENT**: マージとデプロイの後に、ユーザーが Slack の管理画面で同じ値を設定する。
- **MIRROR**: 同じファイルの `event_subscriptions`
- **IMPORTS**: なし
- **GOTCHA**: `bot_events` は `app_mention` だけのままにする（Q1）。デプロイより前に設定すると、押した人にエラーが出る（今と同じで、害はない）。
- **VALIDATE**: `yamllint .`

### スライス 3（拒否）

#### Task 7: 拒否の確定

- **ACTION**: 拒否を 1 回だけ確定し、プレビューの表示を替える。
- **IMPLEMENT**: Task 5 の①〜⑤をトランザクションの中で行い、`REJECTED`・`approvedBy`（操作した人）にする。その後、`updateMessage`（`chat.update`）でプレビューを「拒否しました」に替えてボタンを消し、`notifiedAt` を保存する。
- **MIRROR**: `beginApprovalPosting` のトランザクション、`saveApprovalPreview` の冪等の扱い
- **IMPORTS**: 追加なし
- **GOTCHA**: 判定を保存した後で表示の更新に失敗したら 503 を返す。再試行では、**コードの検査を通った後に**、`REJECTED` で同じ人の拒否で `notifiedAt` が空なら、表示の更新だけをやり直す。別の人の操作には「拒否済みです」と返す。
- **VALIDATE**: TC-FR-07-04。連打・同時押しで確定は 1 回。保存の後の失敗 → 再試行で表示が替わる

### スライス 4（infra だけ）

#### Task 8: 送信のキュー・秘密の値・承認者

- **ACTION**: 送信に要る資源と設定を、コードより先に適用する。
- **IMPLEMENT**:
  - キュー `…-send`（「排他と再試行の計算」の値と `max_concurrent_dispatches = 1`）と、`…-app` だけの投入の権限。環境変数 `CLOUD_TASKS_SEND_QUEUE`。
  - 秘密の値の入れ物 `mail-signature` を足す（署名は氏名と電話番号を含むので、変数にしない）。`gmail-oauth-client`・`gmail-refresh-token`・`mail-signature` の読み取りの権限、版の変数、環境変数 `GMAIL_OAUTH_CLIENT`・`GMAIL_REFRESH_TOKEN`・`MAIL_SIGNATURE`。
  - `dev` の `approver_user_ids` を Q4 の ID にする。
- **MIRROR**: `local.secret_envs`、`google_cloud_tasks_queue.app`、README 9-2 の 2 段階の適用
- **IMPORTS**: なし
- **GOTCHA**: 値の版がないまま環境変数を足すと、新しい版が起動しない。入れ物 → 値（人の作業）→ 残り、の順に適用する。`module.tftest.hcl` の「`gmail-*` を読まない」の検査（213 行付近）を直す。`envs/prod/main.tf` にも変数が要る（`validate` のため）。**適用すると、コードを変えなくても動作が 2 つ変わる：**今のアプリは `MAIL_SIGNATURE` を読むので、プレビューに実際の署名が出る。承認者も、指定した ID だけになる。
- **VALIDATE**: `terraform test` で、送信のキューの再試行の 5 つの値と同時の実行数、受け口がこのキューに投入できないことを固定する。`plan` をユーザーに示して了承を得る。適用後の差分なし

#### Task 9: 手順書と、人の作業

- **ACTION**: `infra/README.md` に、値の入れ方と、異常のときの手順を足す。
- **IMPLEMENT**:
  - 9：Gmail の 2 つの値と署名の入れ方。`customers` のタブを、サービスアカウントが編集できない保護範囲にする手順（[人]）。
  - 新しい節「送信の緊急停止」：①送信のキューを止める（`gcloud tasks queues pause`。急ぎの手作業なので、同じ変更をすぐ Terraform の `desired_state = "PAUSED"` に反映し、再開も Terraform で行う）②Gmail のトークンを無効にする（送信元の Google アカウントの「サードパーティ製のアプリとサービス」から消す）。すでに公開したリンクは止まらないので、Drive で手動で解除する。
  - 新しい節「途中で止まった送信の片付け」：①Gmail の「送信済み」と下書きを見て、送られていなければ下書きを消す ②`approval_requests` の `send.files` で `wasPublic` が `false` のファイルの共有を外す ③Firestore の依頼を `FAILED` に、`invoice_locks` の持ち主がその依頼のものを消す。送られていたら、共有は残し、`SEND_UNKNOWN` にする。Firestore を手で直すのは、`dev` でもユーザーの了承を得てから。
- **MIRROR**: README 8-(c)・9-2 の書き方（[人]・[承認] の印）
- **IMPORTS**: なし
- **GOTCHA**: 保護範囲にした後も、顧客マスタの読み取りができることをプレビュー 1 件で確かめる。
- **VALIDATE**: `markdownlint-cli2`。キューの停止と再開を `dev` で 1 回試す（スライス 11）

### スライス 5（承認の確定と、送信のタスク）

#### Task 10: 承認の確定

- **ACTION**: 承認で `PROCESSING` にし、送信のタスクを作る。
- **IMPLEMENT**: Task 5 の①〜⑤を通ったら、同じトランザクションで、全ファイルの請求書のキーとファイル ID のロック（D7）を取り、`PROCESSING`・`approvedBy`・`send`（`phase: 'CHECKING'`・`startedAt`・`attempts: 0`）を書く。ロックの持ち主が終わった依頼なら引き継ぎ、`PROCESSING` なら「同じ請求書を送信中か、前の送信が終わっていません」と本人に出して `PENDING` のままにする。その後、`enqueueSendTask`（名前 `send-<requestId>`、`…-tasks` の署名、期限 300 秒）で投入し、表示を「承認済み・送信中」に替え、「<@承認者> の承認で送信を始めます」とスレッドに投稿する。
- **MIRROR**: `enqueuePrepareTask`（`ALREADY_EXISTS` は成功）
- **IMPORTS**: `Config` に `cloudTasksSendQueue` を足す
- **GOTCHA**: 保存の後に投入が失敗したら 503。再試行では、コードの検査を通った後に、`PROCESSING` で同じ承認者なら投入だけをやり直す。Firestore のトランザクションは、書き込みの前にすべて読む。投稿の失敗では、投入を取り消さない。
- **VALIDATE**: TC-FR-07-03（同時の 2 回の承認で、投入は 1 つ）。同じ請求書の 2 つの依頼、名前を変えた同じファイルの 2 つの依頼は、片方だけ進む

#### Task 11: `/internal/tasks/send` の骨組み

- **ACTION**: 排他・再試行・終わらせ方と、宛先の確認を作る。
- **IMPLEMENT**:
  - `send-store.ts`：排他を取る（`attempts` を 1 増やす）・外す・持ち主と残り時間を確かめる、`FAILED` にしてロックを外す、`notifiedAt` を保存する。
  - `send-service.ts`：「再開する場所」の表を分岐の形にし、`CHECKING` と終わりの状態だけを実装する。45 分の規則。承認者の再確認（D3）。To・CC の許可リストの検査。通ったら、理由 `send_not_ready` で `FAILED` にし、「送信の機能は準備中です」と知らせる。
  - ペイロードは `z.strictObject({ requestId })`。
- **MIRROR**: `prepare-service.ts` の `classifyPrepareError`、`updateWithLease`
- **IMPORTS**: 許可リストは `Config.recipients`
- **GOTCHA**: 503 で終えるすべての道で排他を外す（`finally` で行い、排他を失っていたら何もしない）。直らない失敗は、記録して 200 で終える（エラーを返すと 30 分は再試行が続く）。宛先は小文字にそろえて重複を除いた配列を 1 つ作り、検査とメールの組み立て（Task 14）の両方で使う。`CLOUD_TASKS_SEND_QUEUE` は必須なので、`ci.yml`・`.env.example`・`tests/helpers.ts` にも足す。
- **VALIDATE**: TC-NFR-02-01（Drive の呼び出しが 0 回）。顧客マスタを読まない（Sheets の読み取りが 0 回）。排他中は 503 で `attempts` が増えない、330 秒で再開できる、4 回で `FAILED`、45 分の規則、`FAILED` の後の投稿の失敗 → 再試行で投稿だけ。`PENDING` の依頼は何もしない

### スライス 6（照合と記録）

#### Task 12: 送信前の照合

- **ACTION**: 「送信の順番」の 3・4 を作り、違えば中止して知らせる。
- **IMPLEMENT**: `drive-files.ts`（`files.get` で `id, name, trashed, parents, sha256Checksum, webViewLink`。`sha256Checksum` がなければ、プレビューと同じ `createDriveContentHasher` で中身から計算する。2 回目の照合と、Phase 6 の差し替えの警告も同じ）。中止したら、プレビューのボタンを消し、変わったファイル名と依頼し直すことを、依頼者と承認者へのメンション付きでスレッドに出す。
- **MIRROR**: `createDriveFolderReader`（時間切れ・最小のクライアント型）
- **IMPORTS**: `sanitizeDriveUrl`・`escapeMrkdwn`（表示するとき）
- **GOTCHA**: 照合できない一時的な失敗は 503。404・契約に合わない応答は中止。`file_states` は書かない（中止した依頼を送信済みとして扱わない。TC-FR-08-11）。
- **VALIDATE**: TC-FR-08-07・09・10・11。呼ぶ Drive の操作が `files.get` だけ

#### Task 13: `send_logs` への記録

- **ACTION**: 拒否と失敗を、1 ファイル 1 行で記録する。
- **IMPLEMENT**: `send-log.ts`。「`send_logs` の書き方」のとおり。記録したら `logRecordedAt` を保存する。`decision-service.ts` の拒否と、`send-service.ts` の終わりの状態の両方から呼ぶ。
- **MIRROR**: `createCustomerSheetReader`（見出しの検査・時間切れ）
- **IMPORTS**: `import { auth, sheets } from '@googleapis/sheets';`
- **GOTCHA**: 追記の応答が時間切れでも、書けていることがある。やり直す前に、必ず組を読み直す。記録に失敗しても、拒否・失敗の判定は変えず、503 で記録だけを再試行する。
- **VALIDATE**: TC-FR-12-02。2 回目の記録で行が増えない。`=` で始まる会社名が、そのままの文字で入る。すべての範囲が `send_logs!` で始まる。拒否を保存した後に記録が失敗 → 再試行で記録だけ

### スライス 7（下書き）

#### Task 14: Gmail の下書き

- **ACTION**: 期限を保存して下書きを作り、このスライスでは消して `FAILED`（準備中）で終える。
- **IMPLEMENT**:
  - `utils/mime.ts`：Phase 1 の `buildRawMessage` を TypeScript に移し、複数の To と CC に対応する。出すヘッダは `From`・`To`・`Cc`（CC があるときだけ）・`Subject`・`MIME-Version`・`Content-Type`・`Content-Transfer-Encoding` に限る。
  - `gmail.ts`：`getProfile`・`drafts.create`・`get`・`delete`。認証切れは、トークンの更新の `invalid_grant` と、Gmail の 401 とする。**V-15 の実際の値で直す。**
  - 「戻す順番」のうち、下書きを消すところ（表の「送信を試みていない」の行）。`GMAIL_*` と `MAIL_SIGNATURE` を必須にする。
  - 送信用のメールでは、全ファイルの URL と署名を必須にする。`buildInvoiceEmail` はプレビューのために `url: null` を受け取れるので、欠けたまま呼ぶと「（承認・公開後に発行）」入りのメールが取引先に届く。型で分けるか、欠けていたら例外にする。本文に入れる社名・担当者名の改行は、空白にする（スライス 1 のレビューの R1-13・R1-14）。
- **MIRROR**: `scripts/phase-1/gmail-draft-check.js:67-175`
- **IMPORTS**: `import { gmail } from '@googleapis/gmail';`（新しい依存。2026-12-25 の最新は 22.2.0）
- **GOTCHA**: 見出しに入る値の改行を断る（宛先を足されないように）。`draftDeleteAttemptedAt` は、**今回の呼び出しの前に読んだ値**で判定する。今回保存した値を見ると、人が送った下書きまで「自分で消した」と誤る。トークンの更新の 5xx・時間切れは、認証切れにしない。必須の変数を足すので、`ci.yml`・`.env.example`・`tests/helpers.ts` も変える。
- **VALIDATE**: TC-FR-08-05・06。下書きを消した直後に落ちる場合と、消す応答が時間切れになる場合の両方で、次の回の 404 から「解除へ進む」になる。記録がない 404 は `SEND_UNKNOWN`。Drive の権限の操作が 0 回。保存された会社名・宛先だけがメールに入る。URL か署名が欠けていれば、下書きを作らない。社名・担当者名の改行は、本文で空白になる

### スライス 8（公開と、戻す処理）

#### Task 15: 公開・2 回目の照合・戻す

- **ACTION**: 「送信の順番」の 6・7 と、「戻す順番」の残りを作る。このスライスでは、照合の後に戻して `FAILED`（準備中）で終える。
- **IMPLEMENT**: `drive-share.ts`：`listAnyone`・`publish`（`type: 'anyone'`・`role: 'reader'`・`allowFileDiscovery: false`）・`unpublish`。`wasPublic` は表のとおり。解除の成功は、`permissions.list` が成功し、`anyone` がないことで決める。戻すのに失敗したら、`file_states` を `REVOKE_FAILED` にし（送信の履歴の項目は変えない）、重大な警告をスレッドに出し、ERROR を残す。
- **MIRROR**: `createDriveFolderReader`
- **IMPORTS**: `import { auth, drive } from '@googleapis/drive';`
- **GOTCHA**: 再試行では、保存した `wasPublic` を使い、Drive を見直して上書きしない（前の回で公開した分を「以前から公開」と誤る）。1 ファイルの権限の操作は直列にする。解除の後も約 2 分はリンクが開けることがある（Phase 1 の観測）ので、リンクでは判定しない。
- **VALIDATE**: TC-FR-08-01・03・04・08。`wasPublic` の表の各行。各段階で落ちた後の再試行。呼ぶ Drive の操作が、`files.get` と `permissions.list`・`create`・`delete` だけであることを固定する（ファイルの更新・削除をしない）

### スライス 9（送信）

#### Task 16: 送信・結果不明・成功の記録

- **ACTION**: 「送信の順番」の 8〜11、「送信の応答の扱い」、「再開する場所」の残りを作り、「準備中」を置き換える。
- **IMPLEMENT**: 成功を 1 つのトランザクションで保存する（`sentAt`・`gmailMessageId`・`SENT_SAVED`、全ファイルの `file_states`、ロックの解除）。直後に完了を投稿し、`send_logs` に記録して `SENT` にする。`SEND_UNKNOWN` でも `file_states` の `lastSentAt`・`lastSentSha256`・`lastRequestId`・`shareStatus: PUBLIC`・`shareExpiresAt` を書き、ロックを外す。
- **MIRROR**: `saveApprovalPreview` の冪等の扱い（`firestore.ts` の `alreadySaved`）
- **IMPORTS**: 追加なし
- **GOTCHA**: `sendAttemptedAt`・`outcomeUnclear` の保存に失敗したら送らない。確定した拒否で `outcomeUnclear` を下ろすときは、この回の前の値に戻す。送信の成功の後に保存が失敗したら、同じ処理の中で 1 回やり直し、だめなら 503。次の回は下書きが 404 なので `SEND_UNKNOWN` になる（二重に送るより、人が確かめるほうを選ぶ）。
- **VALIDATE**: TC-FR-08-02、TC-FR-09-01・02、TC-FR-10-05、TC-FR-12-01・03。「時間切れ → 次の回で 401」は、下書きを消せなければ `SEND_UNKNOWN` で、共有が残る。「1 回目で 401」は、下書きを消せなくても共有を戻す。記録の失敗でも、完了が知らされ、同じ請求書の次の承認が進む。どの再試行の順でも、`drafts.send` の成功は 1 回

### スライス 10（訂正版）

#### Task 17: 旧ファイルの共有の解除

- **ACTION**: 訂正版の送信が成功した後に、同じキーの旧ファイルだけを解除する。
- **IMPLEMENT**: `sendHistory` が `correction` のファイルについて、`findFileStatesByInvoiceKeys` で同じキーの別のファイル（`PUBLIC` か `REVOKE_FAILED`）を探して解除し、`file_states` を `REVOKED`・`revokedAt`、`send_logs` のそのファイルの行の `share_status`・`revoked_at` を `RAW` で更新する。失敗したら `REVOKE_FAILED` と警告にし、依頼は `SENT` にする。
- **MIRROR**: Task 15 の `unpublish`、Task 13 の読み方
- **IMPORTS**: 追加なし
- **GOTCHA**: **今送ったファイルは除く**（同じファイルに上書きした訂正では、旧ファイルと今のファイルが同じ ID になる）。行番号は保存せず、更新の直前に探す。Phase 6 の解除バッチが同じ関数を使えるようにする。
- **VALIDATE**: TC-FR-15-03〜05。同じ ID の訂正で、今の共有が消えない

### スライス 11（受入）

#### Task 18: `dev` での受入と記録

- **ACTION**: マージ済みの main で、下の「スライス 11」の手順を確かめ、レポートに残す。計画を `completed/` に移す。
- **IMPLEMENT**: 見つかった問題の修正だけ。
- **MIRROR**: `docs/PRPs/reports/phase-4-request-preview-report.md` の「`dev` 実機受入の記録」
- **IMPORTS**: なし
- **GOTCHA**: ボタンを押すのはユーザー。使うのは、テスト用の取引先・宛先・PDF だけ。
- **VALIDATE**: Success signal

---

## Testing Strategy

### Unit Tests

| Test | Input | Expected Output | Edge Case? |
|---|---|---|---|
| 置き直した同じ内容（TC-FR-06-05） | 別の ID・同じキー・同じハッシュ値 | 「同じ内容を送信済み」、通常の文面、ボタンあり | - |
| ハッシュ値なし（TC-FR-06-06） | 2 件のうち 1 件に値なし | ボタンなしの案内。承認依頼を作らない | Yes |
| 訂正版の混在（TC-FR-15-02） | 訂正 1 件・未送信 1 件 | 件名と本文は訂正版。「（訂正版）」は 1 件だけ | Yes |
| 結果不明の後（TC-FR-15-07） | 最後が `SEND_UNKNOWN`、ハッシュ値が違う | 結果不明の警告、通常の文面 | Yes |
| 訂正版を送った後（TC-FR-15-06） | 旧・新の 2 つの記録 | 新しいほうと比べて「同じ内容」 | Yes |
| 偽の承認 | コード違い・拒否用のコードでの承認・別の `ts`・`POSTING` | 状態が変わらない | Yes |
| 途中で落ちる | 「送信の順番」と「戻す順番」の各段階の後で例外 → 再試行 | 送信は 1 回以下。公開が残るのは、送信済み・結果不明・解除の失敗（警告あり）だけ | Yes |

### Edge Cases Checklist

- [ ] 空の一覧・31 件以上のキー
- [ ] 不正な形の操作・大きすぎる本文
- [ ] 同時の承認、同じ請求書の 2 つの依頼
- [ ] 外部の API の時間切れ・5xx・401・403・429
- [ ] JST の日付をまたぐ再試行
- [ ] ログに、宛先・ファイル ID・リンク・承認コード・トークンが出ない

---

## Validation Commands

### すべてのスライス

```bash
cd app && pnpm check
markdownlint-cli2 "**/*.md" "#**/node_modules" && yamllint .
```

EXPECT: エラーなし。行カバレッジ 80% 以上

### スライス 1

```bash
cd app && pnpm vitest run tests/domain tests/services/drive.test.ts tests/services/firestore.test.ts tests/services/preview-flow.test.ts tests/utils/jst-date.test.ts
git diff --stat origin/main...HEAD -- app/src/receiver app/src/index.ts app/src/app.ts app/src/config
```

EXPECT: 2 つ目は何も出ない（受け口・入口・設定に触れていない）

### スライス 2・3

```bash
cd app && pnpm vitest run tests/receiver tests/app.test.ts tests/services tests/handlers
docker build -t viva app && docker run --rm viva node src/receiver.ts   # 設定なしでは config.invalid で終わる
```

### スライス 4

```bash
terraform fmt -check -recursive infra && terraform -chdir=infra/modules/gcp-app test
```

EXPECT: 成功。適用後の `plan` に差分がない

### スライス 5〜10

```bash
cd app && pnpm vitest run tests/services tests/handlers tests/utils tests/config
```

### スライス 11（`dev`。ボタンはユーザーが押す）

- [ ] 許可リストの宛先に 1 通届く。`[DEV]`・差出人・署名・期限・リンクが正しく、ログインなしで開ける（TC-FR-08-05、TC-NFR-02-02）
- [ ] 2 件をまとめて送ると、`send_logs` が 2 行になる（TC-FR-12-01）
- [ ] 連打しても 1 通（TC-FR-07-03）。拒否で、権限もメールも変わらない（TC-FR-07-04）
- [ ] プレビューの後に PDF を差し替えると、送らずに中止する（TC-FR-08-07）
- [ ] 許可リストにない宛先は、Drive に触れずに止まる（TC-NFR-02-01）
- [ ] 訂正版を送ると、旧ファイルの共有だけが解除される（TC-FR-15-03）
- [ ] 返信が送信元の Gmail に届く（TC-FR-13-01）
- [ ] 停止した状態でボタンを押しても、エラーが出ない（3 回）
- [ ] 受け口のアカウントで `/internal/tasks/send` を呼ぶと 403
- [ ] **フォルダ（`旧版` を含む）で `anyone` の権限があるファイルと、`file_states` の `PUBLIC` が一致する**
- [ ] `send_logs` のスプレッドシートを閲覧できる人が、想定どおりである。`customers` のタブをサービスアカウントが編集できない
- [ ] Slack の管理画面のイベントの購読が `app_mention` だけである
- [ ] 送信のキューを止めると送信が始まらず、再開すると進む。適用後の `plan` に差分がない
- [ ] Cloud Logging に、NFR-06 の値と承認コードが出ていない（TC-NFR-06-01）

---

## Acceptance Criteria

- [ ] 「対象のテストケース」がすべて CI で通る
- [ ] `dev` で、許可リストのアドレスに 1 通届く（PRD の Success signal）
- [ ] 各段階で失敗を起こすテストが、TC-FR-08 と TC-FR-09-01・02 の結果になる
- [ ] 待機料金のかかる資源を足していない

## Completion Checklist

- [ ] ドキュメントコメントがある
- [ ] エラーとログに、秘密の値と個人情報がない
- [ ] infra の変更は、コードと分けた PR で先に適用した
- [ ] 「Phase 6・7 への引き継ぎ」をレポートに写した

## Risks

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| V-13 が不合格で、7 日ごとに認証が切れる | L | スライス 4 以降が止まる | 2026-12-31 以降、最初に確かめる。それまでスライス 1〜3 を進める |
| Phase 8 の測定で、受け口が 3 秒に収まらない | M | スライス 2 以降が遅れる | Phase 8 の「収まらなかったとき」に従う。スライス 1 は影響を受けない |
| 承認のすり替え（Q1 の案 A で防げないもの） | L | 拒否した請求書が届く | `dev` は許可リストで止まる。`prod` の前に対策を決め直す |
| Phase 6 が入るまで、途中で止まった送信が自動で直らない | M | `dev` で共有やロックが残る | 警告で気づき、手順書で片付ける。`prod` は Phase 6 の後 |
| 時間切れの後に送り直し、前の送信も成立する | L | 二重送信 | 同じ下書きだけを、60 秒以上あけて送る。V-14 は 1 回の観測なので、保証ではない |
| 照合した直後（送信までの間）に PDF が差し替えられる | L | 承認していない内容が届く | 送信の直前に照合する。残りは Phase 6 の警告（FR-14） |
| Phase 8 のスライス 6 が、要る権限を外す | M | スライス 4 で戻す手間 | Q2 |
| スライスが 11 に増え、日程の目安（1/8 まで）を超える | M | Phase 6・7 が遅れる | 1〜3 を V-13 の前に進め、4 は 2・3 と並行する |

## 計画のレビュー（2026-12-25）

`architect`（A）と `security-reviewer`（F）が 1 回ずつ行った。ID は `P-<番号>`、元の ID を括弧に書く。

| ID | 重大度 | 指摘 | 判断 | 反映 |
|---|---|---|---|---|
| P-1（A-1） | HIGH | 下書きを消した直後に落ちると、次の回の 404 を「人が送った」と誤り、公開が残る | 直す | `draftDeleteAttemptedAt`・`draftDeletedAt`、「戻す順番」の表、Task 14 |
| P-2（A-2・F2） | HIGH | 後の回の確定した拒否が、前の回の結果不明を消す | 直す。F2 の「拒否の応答を判断に使わない」は採らない：1 回目の 401 でも公開が残るため | 「送信の応答の扱い」、「戻す順番」の 3 分類、Task 16 |
| P-3（A-3） | HIGH | 再試行がどの段階から再開するか決まっていない | 直す | 「再開する場所」と「上限に達したとき」の表、Task 11 |
| P-4（A-4） | HIGH | 終わりの状態の後に記録か投稿が失敗すると失われる | 直す | `notifiedAt`・`logRecordedAt`、Task 7・11・13、Phase 6 への引き継ぎ |
| P-5（A-5） | HIGH | 送信に成功しても、記録できないと完了が知らされず、ロックが残る | 直す。TC-FR-09-01・05 とは矛盾しない（`status` は記録が終わるまで `PROCESSING`） | D16、「送信の順番」9〜11、Task 16 |
| P-6（A-6・F1） | HIGH | 排他の期限と再試行が合わない | 直す。F1 の「5 回で尽きる」は成り立たない（公式の資料で、回数と時間の両方に達するまで続くと確認）。排他の延長は足さない | 「排他と再試行の計算」、Task 8・11。`max_retry_duration` は、2 回落ちても再開できるよう 1,800 秒にした |
| P-7（A-7） | MEDIUM | 排他を失った古い実行が続けうる | 直す | 「外に影響する操作の直前の確認」（240 秒） |
| P-8（A-8） | MEDIUM | 45 分を過ぎた依頼の終わり方がない | 直す | 「再開する場所」の後の規則、Task 9・11 |
| P-9（A-9） | MEDIUM | 解除に失敗したファイルを「以前から公開」と誤る | 直す。記録のない公開を `false` にする案は採らない：人が付けた共有を消すため | `wasPublic` の表、Task 15 |
| P-10（A-10） | MEDIUM | 処理済みの依頼への返事が、依頼し直しを促す | 直す | Task 5 の返事の表 |
| P-11（A-11） | MEDIUM | 古いプレビューのボタンが無反応になる | 直す | Task 4・5（`code: null`、`actions[0].value`） |
| P-12（A-12） | MEDIUM | 対象のファイル自身の共有の警告が消える | 直す | Task 2・3（スライス 1） |
| P-13（A-13） | MEDIUM | 必須の環境変数を足すときの変更ファイルが漏れている | 直す | Files to Change、Task 11・14 |
| P-14（F3） | MEDIUM | Q1 の書き方が楽観的 | 直す | Q1 を書き直した。Task 4・10・18、Phase 6・7 への引き継ぎ |
| P-15（F3） | MEDIUM | 送信のタスクを 60 秒遅らせ、取り消せるようにする | 直さない：すべての送信が遅れ、止めるにはキューの操作が要るため | - |
| P-16（F3） | MEDIUM | `prod` で `APPROVER_USER_IDS=*` を拒否する | 直さない：PRD の変更 3 が、`*` の明示を認めているため。`prod` の承認者は PRD の Open Questions で決める | - |
| P-17（F4） | MEDIUM | 権限の引き上げが計画にない | 直す。編集者での共有は `infra/README.md` の 689・691 行にあり、足りなかったのはコードのスコープの記載 | 「OAuth のスコープ」、Task 9・12・13・15・18 |
| P-18（F5） | MEDIUM | 公開が残ったことに気づく方法が弱い | 直す。警告の追加は採らない：条件は 1 つと決めているため。`prod` の歯止めは採らない：Phase 7 は Phase 6 の完了を待つため | Task 9（緊急停止）、Task 18 |
| P-19（F6） | MEDIUM | 送信に使う値が、承認したときの値と違いうる | 直す。許可リストをプレビューでも調べる案は採らない：PRD（NFR-02・TC-NFR-02-01）が求めるのは送信のときの検査のため | D15、Task 11・14 |
| P-20（A-14） | LOW | 「先に適用しても動作は変わらない」は誤り | 直す | Task 8 の GOTCHA |
| P-21（A-15） | LOW | `TASKS_INVOKER_SA_EMAIL` は外せない | 直す | Q2 |
| P-22（A-16） | LOW | 名前を変えた同じファイルを、ロックで防げない | 直す | D7、Task 10 |
| P-23（A-17・F12） | LOW | Phase 6 への引き継ぎが足りない | 直す | 「Phase 6・7 への引き継ぎ」 |
| P-24（A-18） | LOW | 承認者の設定が変わった場合がない | 直す | 失敗の表、Task 11 |
| P-25（A-19） | LOW | 採番の桁数に上限がない | 直す。上限は 15 桁（今の 1〜2 桁は狭めない） | D4、Task 1（スライス 1） |
| P-26（F7） | LOW | 引き継いだ `anyone` の扱いがない | 直す。送信の中止はしない：PRD は、親フォルダを公開しない運用で防ぐと決めているため | `wasPublic` の表の下 |
| P-27（F8） | LOW | ペイロードの検査・コードの比較・再試行の順番・許可するアカウント | 直す | Task 5・7・10・11 |
| P-28（F9） | LOW | 本文の上限 2 MB が大きい | 直す（256 KB。実測の最大は、100 件で約 59 KB）。HMAC の逐次計算は採らない：本文の解析に全体が要るため | Task 4 |
| P-29（F10） | LOW | 新しい表示と `send_logs` への注入 | 直す | Task 3（スライス 1）・12、D10 |
| P-30（F11） | LOW | 宛先の検査とメールの組み立てで、値がずれうる | 直す | Task 11・14 |

## Notes

- **信頼度**: スライス 1 は 9/10、全体は 7/10。V-13・V-15 の値と、Phase 8 の後のコードが未確定のため。
- **未確認**: `dev` の `file_states` に古い形の文書がないこと、ボタンの操作のデータに元のメッセージのブロックが入ること、V-13・V-15、Slack の管理画面の購読の実際の値。
- PRD の Open Questions の V-13 と、レポートの「後日の記録」は、確かめたセッションが更新する。
