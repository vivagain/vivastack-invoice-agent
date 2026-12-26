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
| Q5 | Gmail を使うスライス（7 以降）も、V-13・V-15 を待たずに進めるか（下の「Q5」） | **決定（2026-12-25）：案 A'。**手元にある 1 つ目のトークンをそのまま Secret Manager に入れて進める。V-13 は 2026-12-31 以降に 1 回で判定し、V-15 と認可のやり直しは受入（スライス 12）の最後に行う。**変更（2026-12-26）：**V-13・V-15・認可のやり直しは、スライス 13 に分けた（V-13 を待たずに、ほかの受入を先に終えるため） | スライス 7 の着手まで。**スライス 4〜6 は、どちらでも変わらない** |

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

### Q5: V-13・V-15 を待たずに、Gmail を使うスライスへ進むか

2026-12-25 に、ユーザーが「Gmail に依存しない部分を先に進める」と決めた（スライス 4〜6）。Q5 は、その先のスライス 7 以降の話である。

**案 A'（推奨）：手元のトークンで進める。**

1. スライス 7 で、2026-12-23 に取ったトークンとクライアントを、そのまま Secret Manager に入れる。許可し直さない。
2. 2026-12-31 以降に、手元の同じトークンで `refresh` を 1 回実行し、V-13 を判定する。スライスの進み具合とは関係なく、その日が来たら行う。
3. V-15（`revoke`）は、受入のいちばん最後（スライス 13。V-13 の合格の後）に行う。`dev` のアプリのトークンも同時に切れるので、承認すると公開せずに `FAILED` で終わること（TC-FR-08-06）も実機で確かめる。その後に認可をやり直し、新しい版を入れて適用する。

- **変更（2026-12-26 にユーザーが決定）**：決めたときは、2 と 3 をスライス 12 の着手の条件と最後の手順にしていた。V-13 を判定できるのは 2026-12-31 以降なので、待たずに進めるため、2・3 と後始末をスライス 13（タスク 20）に分けた。V-13・V-15 を Phase 5 の完了までに確かめることと、V-13 → V-15 の順は変えない。スライス 13 までは、`revoke` も `authorize` も実行しない。
- 前に「Phase 1 のトークンは移さない」と決めた理由は、V-15 の失効が新しいトークンを巻き込むことだった。案 A' でも、V-15 の後に認可をやり直すので守られる。
- 代償：同じトークンが、スライス 13 まで手元と Secret Manager の 2 か所にある。認可のやり直しと、版を上げる infra の PR が 1 回ずつ要る。
- `gmail-client.json`・`gmail-token.json` は手元にある（2026-12-25 に、中身を見ずに確認）。`phase-1.env` はなくなっているので、V-13 の前に `GMAIL_EXPECTED_SENDER`・`GMAIL_CLIENT_FILE`・`GMAIL_TOKEN_FILE` だけで作り直す（[人]。`infra/README.md` 2、6-1 の 9）。

**案 B：待つ。**スライス 7 の着手の条件を「V-13 の合格（2026-12-31 以降）→ V-15 → 認可のやり直し」にする。トークンが 2 か所に残らず、版を上げる PR も要らないが、スライス 7〜12 がそれまで止まる。

**採らない案：2 つ目のトークンを取る。**取っても 1 つ目は無効にならないが、許可し直すと 1 つ目の期限も延びる疑いを除けず、V-13 の判定が 8 日延びる。`authorize` が途中で失敗すると、1 つ目も失効する。

**公式の資料で確かめたこと（2026-12-25）：**

| 確かめたこと | 結果 | 根拠 |
|---|---|---|
| `revoke` は、1 つのトークンだけを無効にするか | **しない。すべて無効になる。**「Revocation removes all OAuth 2.0 scopes previously granted to a project, invalidating any issued access or refresh tokens for all clients registered under that project.」 | <https://developers.google.com/identity/protocols/oauth2/native-app#tokenrevoke> |
| 失効した後の更新の応答 | `invalid_grant`（期限切れか無効）。HTTP の値は V-15 で確かめる | <https://developers.google.com/identity/protocols/oauth2/web-server> |
| トークンの数の上限 | 1 アカウント・1 クライアントで 100 個。達すると、古いものから無効になる | <https://developers.google.com/identity/protocols/oauth2#expiration> |
| 7 日の期限は、いつから数えるか | 「テスト」の状態では、許可した時点から（「seven days from the time of consent」） | <https://support.google.com/cloud/answer/15549945> |

**V-13 が不合格だったときの手戻り**（どちらの案でも起きる）：

| 対応 | 手戻り |
|---|---|
| OAuth 専用のプロジェクトを、個人用モードで作る（Phase 1 の計画の案 B） | プロジェクトの作成と **Gmail API の有効化**、クライアントの作成、認可、秘密の値の新しい版と適用、手順書、PRD の決定（1 環境 1 プロジェクト）の見直し。**新しいトークンが 7 日を過ぎても使えることを、もう一度確かめる期間（8 日以上）**も要る。アプリのコードは、同じ API とスコープなので変わらない見込み。認可できるのは、そのプロジェクトを作ったアカウントだけ |
| Gmail API をやめる | スライス 8 と、10 の送信・結果不明の処理は作り直し。9 と 11 も、下書きに関わるところを直す |

案 A' は、結果が分かる前に 8〜11 を書き始めるので、2 行目になった場合に捨てるコードが多い。取得時の応答に期限（`refresh_token_expires_in`）はなく、公開ステータスも「本番環境」なので、不合格の見込みは低いと考える。

## User Story

請求書の承認者として、プレビューを確かめてボタンを押すだけで請求書を送りたい。二重に送られたり、失敗したときに請求書が公開されたまま残ったりしないようにするため。

## Problem → Solution

プレビューとボタンは出るが、押しても何も起きない。→ 受け口がボタンの操作を受け、本体が承認を確かめ、専用のキューで 1 回だけ送信する。

## Metadata

- **Complexity**: XL（13 スライス。2026-12-26 に受入を 2 つに分けた）
- **Source PRD**: `docs/PRPs/prds/vivastack-invoice.prd.md`
- **PRD Phase**: Phase 5: 承認から送信まで
- **Estimated Files**: 本番コード 約 35 ファイル、約 4,150 行（スライスの見込みの合計）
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
| FR-08 | TC-FR-08-05・06（06 の実機での確認は 13） | 8 |
| FR-10 | TC-FR-10-05（期限を 1 回だけ計算して保存する部分） | 8・10 |
| FR-08 | TC-FR-08-01・03・04・08 | 9 |
| FR-08・FR-09 | TC-FR-08-02、TC-FR-09-01・02（03〜05 は Phase 6） | 10 |
| FR-12 | TC-FR-12-01・03 | 10 |
| FR-15 | TC-FR-15-03・04・05（05 の「次の日次バッチが解除する」は Phase 6） | 11 |
| FR-13・NFR-02・04・06 | TC-FR-13-01、TC-NFR-02-02、TC-NFR-04-03（`dev` 側）、TC-NFR-06-01（送信まで） | 12 |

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
| ボタン | 動かない | 承認・拒否ができる | 返事だけ（スライス 2）→ 拒否（3）→ 承認から送信（5〜10） |

---

## Phase 8 との重なりと、マージの順番

| Phase 8 | 触るもの | Phase 5 との関係 | 順番 |
|---|---|---|---|
| スライス 4（着手済み。ブランチ `feat/phase-8-s4`） | `slack/manifest.dev.yaml` | スライス 2 が同じファイルに `interactivity` を足す | 8-s4 が先 |
| スライス 5 | `firestore.ts`（`EventStore`・`claimSlackEvent`。35〜62 行の型と、154〜253 行付近）、`index.ts`、`env.ts`（署名の鍵）、`tasks.ts` | **スライス 1 は `firestore.ts` の 387 行より後だけを変え、`index.ts`・`env.ts` は変えない。**文字の衝突はほぼ起きない | どちらが先でもよい。後からマージする側が main を取り込み、`pnpm check` を通す |
| スライス 5 | 同上と、`ci.yml`・`.env.example`・`tests/helpers.ts`（署名の鍵を外す） | スライス 2・3・5・8 が同じファイルを変える | 8-s5 が先（Phase 8 の完了を待つ） |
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
| `draftCreateAttempts` | 下書きを作ろうとした回数（既定 0）。差出人を読めた後・作る呼び出しの直前に 1 増やして保存する（保存は排他と期限も確かめる）。認可切れの応答（下書きができていない）なら戻す。ほかの失敗（400・403・429 を含む）は戻さず、多めに数える（知らせが余分に出る側に倒す）。終わりのとき、この回数が保存できた ID の数（`draftId` があれば 1、なければ 0）より多ければ、ID の分からない下書きが残っている可能性がある。知らせに 1 文（言い切らない）と、WARNING のログ `send.draft_unconfirmed` を 1 件出す。その場で消す処理は足さない（保存が実は成功していたとき、次の回が 404 を「人が送った」と誤るため）。スライス 8 のレビュー R1-2 |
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
| `SENDING`・`outcomeUnclear` なし | 順番の 2・3・7 | 違えば「戻す順番」。通れば 8 |
| `SENDING`・`outcomeUnclear` あり | **ほかの確認より先に `drafts.get`** | 下書きがあれば 2・3・7・8。404 なら `SEND_UNKNOWN`。確かめられなければ 503 |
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

「404・前の記録なし」で `SEND_UNKNOWN` にするときは、先に `failureReason = draft_missing`（`changedFileIds` は空）を保存してから、終わりの状態にする。`ROLLING_BACK` で始まる回が、`failureReason` が `draft_missing` なら、下書きを消さずに `SEND_UNKNOWN` で終える（45 分の規則・7 回目の上限より先に見る）。この保存自体が失敗する小さい窓は残る（スライス 8 のレビュー R1-1）。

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

行番号は 2026-12-25 の main（`01f676b`）のもの。スライス 2 以降は、Phase 8 のスライス 5・6 の後にずれるので、着手のときに名前で探す。s4・s7 の行番号は、Phase 8 の後の main（`c5d039f`）で確かめた。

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
| P0（s2〜11） | PRD「受入基準」 | FR-07・FR-08・FR-09・FR-15 | 期待する結果の正本 |
| P0（s8〜10） | `scripts/phase-1/gmail-draft-check.js` | 67-190 | メールの組み立てと、応答の分類 |
| P0（s8〜10） | `docs/PRPs/reports/phase-1-prerequisites-report.md` | 268-342 | V-05・V-06・V-10・V-11・V-14 の観測値、V-13・V-15 の結果 |
| P0（s4） | `infra/modules/gcp-app/main.tf` | 19-29、103-126 | 秘密の値の入れ物の一覧と、今のキュー（`stackdriver_logging_config` を含む） |
| P0（s4） | `infra/modules/gcp-app/identities.tf` | 19-38、56-61 | 直すコメントと、投入の権限の書き方 |
| P0（s4） | `infra/modules/gcp-app/alert.tf` | 1-30、62-77 | 警告の条件（キューの組は 24-29）と説明文 |
| P0（s4） | `infra/modules/gcp-app/service.tf`、`receiver.tf` | 76-106、57-70 | 環境変数と、直すコメント（102、66） |
| P0（s4） | `infra/modules/gcp-app/tests/module.tftest.hcl` | 143-290、507-543、578-631 | 環境変数・入れ物・キュー・権限・警告の検査 |
| P1（s4） | `infra/README.md` | 388-532（8-(a)〜(c)）、564-641（8-(f)）、643-653（9 の表） | 適用の手順、件数、警告の試し方 |
| P0（s7） | `infra/README.md` | 284-308（6-2）、343-363（6-4）、731-816（9-2 のステップ 3・9-3） | 認可、トークンの寿命、値の入れ方 |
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
| トークンの寿命と失効 | Google「Using OAuth 2.0」ほか（URL は Q5） | `revoke` は、そのプロジェクトのすべてのトークンを無効にする |
| 秘密の値の料金 | Secret Manager「Pricing」 | 請求先アカウントごとに、有効・無効を合わせて 6 版まで無料。超えた分は 1 版あたり月に約 0.06 ドル。破棄した版と、版のない入れ物は無料 |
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
| `app/src/{app,index}.ts`、`app/src/utils/{oidc-auth,logger}.ts` | UPDATE | 2・5・6・8・9 | ルートと許可、組み立て、ログの値 |
| `slack/manifest.dev.yaml` | UPDATE | 2 | `interactivity` |
| `infra/modules/gcp-app/{main,identities,service,alert}.tf`、`infra/envs/dev/main.tf` | UPDATE | 4 | 送信のキュー・投入の権限・環境変数・警告・署名の入れ物・承認者 |
| `infra/modules/gcp-app/receiver.tf` | UPDATE | 4 | 古いコメントだけ |
| `infra/README.md`、`docs/PRPs/reports/phase-5-approval-send-report.md`、`docs/PRPs/reports/phase-1-prerequisites-report.md` | UPDATE | 4 | 手順書、スライス 3 の実機の結果、V-13 の条件とトークンの扱いの注記 |
| `infra/modules/gcp-app/{identities,service,variables}.tf`、`infra/envs/{dev,prod}/main.tf`、`infra/README.md` | UPDATE | 7 | Gmail と署名の読み取りの権限・版・環境変数・手順 |
| `infra/README.md` | UPDATE | 9・10 | 片付けの手順のうち、公開（9）と送信（10）が絡むもの |
| `app/src/handlers/internal-send.ts`、`app/src/services/{send-service,send-store}.ts` | CREATE | 5（6・8〜11 で UPDATE） | 送信の実行と状態 |
| `app/src/config/env.ts`、`.github/workflows/ci.yml`、`app/.env.example`、`app/tests/helpers.ts` | UPDATE | 5・8 | 必須の環境変数を足す（5 は `CLOUD_TASKS_SEND_QUEUE`、8 は Gmail と署名） |
| `app/src/services/{drive-files,send-log}.ts` | CREATE | 6（11 で UPDATE） | 照合と記録 |
| `app/src/services/gmail.ts`、`app/src/utils/mime.ts`、`app/package.json` | CREATE・UPDATE | 8（10 で UPDATE） | 下書き |
| `app/src/services/drive-share.ts` | CREATE | 9 | 公開と解除 |

各ファイルに対応するテスト（`app/tests/`・`module.tftest.hcl`）も足す。

## NOT Building

- 日次バッチ、`EXPIRED` への変更、途中で止まった送信の後始末、差し替えの警告（Phase 6）
- 送信済みかを Gmail で自動で確かめること（`gmail.compose` では読めない。PRD の決定）
- 待機料金のかかる構成（最小のインスタンスは 0 のまま）
- 警告の条件の追加（Phase 8 で、料金のため 1 つと決めた）。今の 1 つの条件の中で、送信のキューも対象にする（スライス 4）
- PDF が変わったときの、新しいプレビューの自動投稿（PRD の決定）
- 本体を非公開にすること、`prod` への適用（Phase 7）
- 承認者ごとの権限の細分化、承認の取り消し

## Phase 6・7 への引き継ぎ

- **`PROCESSING` の依頼のファイルは、期限の解除の対象にしない。**先に後始末で終わりの状態にしてから、解除を判定する。`SENT_SAVED` は、記録を補って `SENT` にする。
- 終わりの状態で `logRecordedAt`・`notifiedAt` が空の依頼は、記録と知らせを補う。ただし、**スライス 3〜5 の間に終わった依頼は、`send_logs` に書く処理がまだなかったので `logRecordedAt` が空である。補わずに除くのを推奨する**（`dev` のテストの依頼だけのため。スライス 6 を `dev` にデプロイした日時より前のものを除く）。
- 後始末で終わらせるときは、`invoice_locks` も外す。持ち主が自分の依頼のものだけを消す。
- 後始末でも「戻す順番」の表と `wasPublic` を使う。`outcomeUnclear` と `draftDeleteAttemptedAt` を見ずに、404 だけで判断しない。
- `REVOKE_FAILED` は毎日再試行する。送信の履歴がないファイル（一度も送れていないもの）にもこの状態がありうる。
- 送られずに残った下書き（D9、認証切れで消せなかったもの）は、プログラムからは見つけられない。人が送信元の Gmail の下書きを見て消す手順を、Phase 7 の手順書に書く。
- **記録は `PUBLIC` なのに、実際は公開されていないファイルを、日次バッチで見つけて警告する**（スライス 12 の受入で決定）。請求書のフォルダを「全員」に共有してから戻すと、送信済みのファイルの公開も消えるため。自動では共有し直さない（人が解除したものかもしれないため）。解除の処理は、公開がすでに消えているファイルを失敗にしない。
- 承認を連打すると「承認で送信を始めます」の知らせが重なり、送信のキューのログに、重複したタスクの作成（`ALREADY_EXISTS`）が ERROR で出る。送信は 1 回だけで、警告の条件には当たらない（スライス 12 の R1-2）。
- Phase 7 の着手の条件に「承認の偽造への対策を、案 B か C に強めるかを決める」を足す（PRD の変更はメインのセッションが行う）。
- Phase 7 で、`prod` の承認者に `*` を使えないようにする検査（Terraform の変数と `env.ts`）を足すかを、承認者を決めるときに合わせて決める。

---

## スライス

上限: 本番コード 600 行・15 ファイル（1 スライスあたり）

| # | タスク | 内容 | 見込み（本番コード） | ブランチ | Status | PR |
|---|---|---|---|---|---|---|
| 1 | 1〜3 | プレビューが、置き直した請求書の送信済みと訂正版を見分ける | 約 530 行・9 ファイル（約 40 行は移動） | `feat/phase-5` | complete | #40 |
| 2 | 4〜6 | ボタンを押すと、本人に返事が出る（無効・承認者でない・失効・処理済み）。正しい承認・拒否には「まだ使えません」と返す | 約 600 行・14 ファイル | `feat/phase-5-s2` | complete | #46 |
| 3 | 7 | 拒否が完了する | 約 200 行・6 ファイル | `feat/phase-5-s3` | complete | #47 |
| 4 | 8・9 | 送信のキュー・投入の権限・警告・承認者・署名の入れ物・手順書（infra だけ。Gmail のトークンに依存しない） | 約 80 行・6 ファイル | `feat/phase-5-s4` | complete | #48 |
| 5 | 10・11 | 承認が確定し、送信のタスクが 1 回だけ動く。宛先が許可リストになければ中止する。通っても、送らずに `FAILED`（準備中）で終える | 約 560 行・14 ファイル | `feat/phase-5-s5` | complete | #52 |
| 6 | 12・13 | 履歴と PDF を照合し、違えば中止して知らせる。拒否と失敗を `send_logs` に残す | 約 500 行・8 ファイル | `feat/phase-5-s6` | complete | #53 |
| 7 | 19 | Gmail と署名の秘密の値を、本体が読めるようにする（infra だけ） | 約 70 行・5 ファイル | `feat/phase-5-s7` | complete | #51 |
| 8 | 14 | 下書きを作り、消して終える。認証切れを、公開の前に検知する | 約 450 行・10 ファイル | `feat/phase-5-s8` | complete | #54 |
| 9 | 15 | 公開して 2 回目の照合をし、戻して終える | 約 470 行・7 ファイル | `feat/phase-5-s9` | complete | #55 |
| 10 | 16 | 送信する。結果不明・再開・完了の知らせと記録 | 約 450 行・7 ファイル | `feat/phase-5-s10` | complete | #56 |
| 11 | 17 | 訂正版を送った後に、旧ファイルの共有を解除する | 約 220 行・6 ファイル | `feat/phase-5-s11` | complete | #57 |
| 12 | 18 | 開発環境での受入（受入スライス）。V-13・V-15・認可のやり直しを除く | 約 20 行・2 ファイル | `feat/phase-5-s12` | complete | #60（キューの停止と再開は #58・#59） |
| 13 | 20 | トークンの確認（V-13・V-15）と、認可のやり直し・後始末（2026-12-31 以降） | 約 20 行・2 ファイル | `feat/phase-5-s13` | pending | - |

**番号の変更（2026-12-25）**：スライス 7（Gmail の秘密の値）を足し、前の 7〜11 を 8〜12 にずらした。1〜6 は変わらない。タスクの番号は、過去のレビューの記録が指しているので変えず、足した分を 19 にした。これより前に書いたレビューの記録（`docs/PRPs/reviews/`）の「スライス 11」は、今のスライス 12（受入）を指す。

**スライス 13 の追加（2026-12-26）**：受入のうち、V-13・V-15・認可のやり直し・後始末を、スライス 13（タスク 20）に分けた。1〜12 の番号は変わらない。これより前に書いた記録で、V-15 や認可のやり直しを「スライス 12」「タスク 18」としているものは、今のスライス 13・タスク 20 を指す。

### 着手の条件

| # | 条件 | V-13・V-15 |
|---|---|---|
| 1 | なし。Phase 8 と並行してよい | 待たない |
| 2 | スライス 1 のマージ、**Phase 8 の完了**（スライス 6 まで）、Q1 の決定 | 待たない |
| 3 | スライス 2 のマージ | 待たない |
| 4 | スライス 3 のマージ、Phase 8 のスライス 6 の適用、Q4 の決定（すべて済み） | 待たない |
| 5 | スライス 4 のマージと `dev` への適用 | 待たない |
| 6 | スライス 5 のマージ、Q3 の決定（済み）、`customers` のタブの保護（[人]。タスク 9） | 待たない |
| 7 | スライス 4 の適用（済み）、署名の文面の決定と値の投入（[人]）。**スライス 5・6 と並行してよい**（2026-12-26 に変更。下の「スライス 7 の並行」） | 待たない（Q5 は案 A' に決定） |
| 8 | スライス 6 のマージと、スライス 7 の `dev` への適用 | 待たない（`invalid_grant` は公式の資料の値で作り、V-15 で確かめる） |
| 9〜11 | 前のスライスのマージ。**9・10 は、片付けの手順の書き足し（タスク 15・16）が同じ PR に入っていることを、マージの条件にする** | 待たない。V-13 は、2026-12-31 以降にすぐ判定する |
| 12 | スライス 11 のマージ | 待たない（2026-12-26 に変更。前は、V-13 の合格を着手の条件にしていた） |
| 13 | スライス 12 のマージ、2026-12-31 以降（トークンの取得から 8 日以上） | **ここで確かめる。V-13 の合格の後に V-15。**どちらも Phase 5 の完了までに要る |

- **V-13 を待たない理由（2026-12-25 に決定）**：スライス 4〜6 は、Gmail の API もトークンも使わない。前は「`send` の一部だから」という理由だけで待っていた。
- **順番を変えても、誤送付・公開は起きない。**スライス 4〜6 の間、本体には下書き・送信・共有の変更のコードがない。Gmail の秘密の値を読む権限と環境変数も、スライス 7 を適用するまではない。スライス 4 では、承認は「まだ使えません」のまま。5・6 では、承認しても `send_not_ready` の `FAILED` で終わる。6 が Drive で呼ぶのは読み取りだけである（タスク 12 のテストで固定する）。スライス 7 を適用しても、読むコードがないので送信はできない。
- V-13 が不合格なら、V-15 に進まずに止め、OAuth の設定の見直しをユーザーが決める（`infra/README.md` 6-4。手戻りは Q5）。スライス 4〜6 は影響を受けない。
- スライス 5〜9 は、承認しても「準備中」で終わる。毎回 `FAILED` になるだけで、送信済みとしては扱われない。スライス 9 は `dev` のテスト用の PDF を短い間公開するので、公開が絡む片付けの手順を同じ PR に入れる（タスク 15）。
- スライス 3〜5 の間の拒否・失敗は、`send_logs` に残らない（`dev` だけ）。
- Phase 4 では、見込み 250 行が実際は 633 行になった。ここの見込みはドキュメントコメントの分を含めたが、実装後に大きさを測り、超えたら分け直す。
- スライス 4・7 は infra だけの PR にし、適用してから次のスライスをマージする。
- **スライス 7 の並行（2026-12-26 にユーザーが決定）**：スライス 7 は、スライス 5・6 のマージを待たずに進めてよい。`/dev-workflow` の「前のスライスの PR がマージされてから次を始める」の例外とする。
  - 理由：変えるのは infra と手順書だけで、5・6 のコードに依存しない。スライス 8 の前の待ち（値の投入と適用）がなくなる。
  - 受け入れること：本体が Gmail の秘密の値を読める期間が、5・6 の間まで延びる。読むコードも送るコードもないので、送信はできない。
  - ブランチは main から切り、スライス 5・6 のブランチに重ねない。後からマージする側が main を取り込む（重なるのは `infra/README.md`・計画・レポート）。
  - スライス 7 のマージから適用が終わるまで、ほかの PR を main にマージしない。ほかの infra の PR とも並行しない。
- **署名（`mail-signature`）の分け方**：入れ物だけをスライス 4 で作り、値と結線はスライス 7 に置く。スライス 5・6 は署名を使わない。4 で結線まですると、「入れ物 → 値 → 残り」の 2 回の適用と人の作業で、5 の着手が遅れる。入れ物を先に作っておけば、値はいつでも入れられ、4 も 7 も適用が 1 回で済む（7 で入れ物も作ると、合わせて 3 回になる）。版のない入れ物に料金はかからない。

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

### スライス 4（送信のキュー。infra だけ）

#### Task 8: 送信のキュー・警告・承認者

- **ACTION**: 送信のタスクに要る資源と設定を、コードより先に適用する。Gmail の秘密の値は扱わない（タスク 19）。
- **IMPLEMENT**:
  - `main.tf`：`google_cloud_tasks_queue.send`（名前 `${local.name_prefix}-send`）。`retry_config` は「排他と再試行の計算」の 5 つの値、`rate_limits { max_concurrent_dispatches = 1 }`、`stackdriver_logging_config { sampling_ratio = 1.0 }`（ないと、警告がキューの失敗を見つけられない）、`depends_on` は今のキューと同じ。`desired_state` は書かない（既定は `RUNNING`。緊急停止のときだけ足す）。
  - `main.tf`：`local.secrets` に `mail-signature` を足す（入れ物だけ。署名は氏名と電話番号を含むので、変数にしない）。
  - `identities.tf`：`google_cloud_tasks_queue_iam_member.app_send_enqueuer`（送信のキューだけに、`roles/cloudtasks.enqueuer` を `…-app` に付ける）。`app_acts_as_tasks` は今のまま使い、上のコメント（「Not used today」）を直す。
  - `service.tf`：環境変数 `CLOUD_TASKS_SEND_QUEUE`（キューの `name`）。
  - `alert.tf`：キューの組を `AND (resource.labels.queue_id="…-app" OR resource.labels.queue_id="…-send")` にする。**足さないと、本体に届かなかった送信のタスクに、誰も気づけない。**条件は 1 つのままなので、料金は増えない。説明文には次を足す。今の「再開の方法」（もう一度メンション）のとおりにすると、処理中の依頼と重なるか、送信済みのものを送り直すおそれがあるため。
    - 対象は、送信のキュー、または `/internal/tasks/decision`・`/internal/tasks/send` の失敗である。
    - 先に再試行が終わるまで待つ（送信のキューは、最初の実行から最長で約 40 分）。それでも終わらなければ、`infra/README.md` の「途中で止まった送信の片付け」を見る。
    - 送信のキューが `PAUSED` でないかを確かめる。
  - `alert.tf:56` と `module.tftest.hcl:612` の「5 回・約 20 分」は今のキューだけの話なので、送信のキュー（最長 約 40 分。通知は 2 回になりうる）と分けて書く。
  - `envs/dev/main.tf`：`approver_user_ids` を Q4 の ID にする。
  - 古いコメント 3 か所を、`prepare` と `decision` に直す：`identities.tf:20`・`receiver.tf:66`・`service.tf:102`。`alert.tf:11` の「a path other than prepare」も同じ理由で直す（4 か所）。
- **MIRROR**: `google_cloud_tasks_queue.app`（`main.tf:106-126`）、`slack_enqueuer`（`identities.tf:56-61`）
- **IMPORTS**: なし
- **GOTCHA**:
  - 環境変数を足しても、今のアプリは壊れない。`env.ts` は `z.object` なので、知らない変数を無視する。必須にするのはスライス 5。
  - 新しい変数はないので、`envs/prod/main.tf` は変えない（`validate` は今のまま通る）。
  - 適用すると、本体の新しいリビジョンができる（イメージは同じ）。`dev` で承認・拒否を押せるのは、指定した 1 人だけになる。
  - 料金：キューに待機料金はない（操作の回数への課金）。最小のインスタンスは 0 のまま。
  - `plan` 用のアカウントは、キューと入れ物を読む権限をすでに持つ（`plan-access.tf`）。
- **VALIDATE**: `module.tftest.hcl` で次を固定する。
  - 送信のキューの再試行の 5 つの値・同時の実行数 1・ログの割合 1
  - 送信のキューに投入できるのは `…-app` だけ（`app_send_enqueuer` の `name`・`role`・`member`）。`slack_enqueuer` の `name` は今のキューで、送信のキューの名前と違う。プロジェクトの単位の権限（`app_firestore`）が、投入の権限でない（プロジェクトの単位で付けると、すべてのキューに投入できるため）。テストでは宣言したものしか見られないので、`cloudtasks.enqueuer` の行が 2 つだけであることを grep でも確かめる（「Validation Commands」）
  - 本体の環境変数の一覧に `CLOUD_TASKS_SEND_QUEUE`（143-161 行の表）。受け口の一覧は変わらない
  - 入れ物は 9 件（`dev_service_settings` の `google_secret_manager_secret.this` の検査。文言の「8」も直す）。本体が読める秘密の値は 5 件のまま
  - 警告の条件が 1 つで、2 つのキューを含む。説明文に、片付けの案内・`PAUSED` の確認・待つ時間がある

#### Task 9: 手順書と、引き継いだ記録

- **ACTION**: `infra/README.md` に、異常のときの手順と `customers` の保護を足し、前のスライスの記録を補う。
- **IMPLEMENT**:
  - 8-(b)：件数を直す（入れ物 8 → 9 件、1 回目 19 → 20 件、2 回目 35 → 37 件）。
  - 8-(f)：3 つ目の組の試し方を、送信のキュー（`Q=…-send`）でも行えるようにする。「5 回・20 分で止まる」は今のキューの値なので、送信のキューの値も書く。
  - 10：設定を読むコードを戻すときは、**コード → infra の順**にする、と 1 行足す（逆にすると、必須の環境変数がなくなり、本体の新しい版が起動しない）。
  - 6-4：「Phase 5 では、計画の Q5 に従う。先に `revoke` しない」と 1 行足す。
  - 9 の表：`mail-signature` の行（値と結線はスライス 7）。`gmail-*` の行と 6-4 の残りは、Q5 の決定に合わせてタスク 19 で直す。
  - 9：`customers` のタブを、サービスアカウントが編集できない保護範囲にする手順（[人]。スライス 6 の着手まで）。
  - 新しい節「送信の緊急停止」。まだ実装していない Gmail と公開の部分には、「スライス 8 以降」「スライス 9 以降」と印を付ける。
    - 順番：①送信のキューを止める（`gcloud tasks queues pause`）②Gmail の失効（送信元の Google アカウントから、このアプリを消す。スライス 8 以降）③公開の総点検（スライス 9 以降。失効では、公開したリンクは止まらない）④再開の確認（最後の項目）。
    - キューを止めても、実行中の 1 件は止まらない。待っているタスクも消えない。再開の前に、送りたくないものを消し、その依頼を片付ける。
    - 停止中は、失敗が起きないので警告も鳴らない。止めたままにしないよう、再開を最後の項目にする。
    - 手で止めた後は、すぐ Terraform に `desired_state = "PAUSED"` を反映する。反映するまでは、ほかの適用が黙って再開させる。再開も Terraform で行う。
    - Secret Manager の版を無効にするだけでは止まらない（動いているインスタンスは、起動時に読んだ値を持つ）。漏えいの疑いなら、OAuth のクライアントのシークレットも作り直す。
  - 新しい節「途中で止まった送信の片付け」。**スライス 5〜8 の間に起こる場合だけを書く。**この間は公開も送信も起きないので、残るのは `PROCESSING` とロック（スライス 8 では下書きも）だけである。公開が絡む場合はタスク 15、送信が絡む場合はタスク 16 が、実装した名前で書き足す。
    - 始めてよい条件：`startedAt` から 45 分以上たち、`leaseUntil` が過ぎていて、送信のキューに `send-<requestId>` のタスクがない。急ぐときは、先にタスクを消し、`leaseUntil` が過ぎるのを待つ。
    - 直し方：依頼を `FAILED` にし、その依頼が持つロックだけを消す（スライス 8 では、先に下書きを消す）。
    - 原則：下書き → 共有 → Firestore の順。Firestore を手で直すのは、`dev` でもユーザーの了承を得てから。
  - レポートの「スライス 3」の「確かめられなかったこと」の後に、節「`dev` の実機での確認（2026-12-25）」を足す：Interactivity を有効にした後、テスト用の取引先のプレビューで「拒否」を押し、約 1 秒で要約に替わり、ボタンが 2 つとも消えた。ログは `decision.rejected` で、再試行はない。Firestore には `REJECTED`・`approvedBy`・`notifiedAt` が保存された。未確認は、2 人の同時押しと、PR #47 より前に作られた依頼の拒否。
  - `phase-1-prerequisites-report.md` の引き継ぎの 2 行に注記する：「済んでいなければ、`send` の実装の前に終える」（326 行）には「2026-12-25 に変更。条件は Phase 5 の計画の『着手の条件』」、「Phase 1 のトークンは移さない」（324 行）には「Phase 5 の計画の Q5 に従う。V-15 の後に認可をやり直すことは変わらない」。
- **MIRROR**: README 8-(c)・9-2 の書き方（[人]・[承認] の印）
- **IMPORTS**: なし
- **GOTCHA**: 保護範囲にした後も、顧客マスタの読み取りができることをプレビュー 1 件で確かめる。Slack のユーザー ID・ファイル ID・アドレスを、レポートに書かない。
- **VALIDATE**: `markdownlint-cli2`。キューの停止と再開を `dev` で 1 回試す（スライス 12）

#### スライス 4 の適用（1 回）

1. PR の `terraform-plan.yml` で差分を見る。見込みは**追加 3・変更 2・削除 0**（追加：キュー・投入の権限・`mail-signature` の入れ物。変更：本体のサービス・警告）。違えば、理由が分かるまで進めない。
2. PR をマージする（main の `terraform-plan.yml` は、適用するまで失敗のままになる）。
3. `infra/README.md` の 8-(c) のとおり main から `plan` を作り、**結果をユーザーに示して了承を得てから**適用する。GATE 1 やマージの了承は、適用の了承を兼ねない。適用が終わるまで main にマージしない。
4. 適用の後：`/health` の版が前と同じ、`plan` に差分がない、`dev` のプレビューが 1 件出る。送信のキューでも警告が届く（8-(f)。[承認]）。**応答中のリビジョン（トラフィックを受けているもの）の `APPROVER_USER_IDS` が 1 つの ID で、`*` でない**こと。新しいリビジョンの起動に失敗すると、`*` の前の版が応答を続けるため。値は表示せず、個数と `*` の有無だけを出す。

   ```bash
   P=vivastack-invoice-dev-518512
   REV=$(gcloud run services describe vivastack-invoice-dev-app --region asia-northeast1 --project "$P" --format='value(status.traffic[0].revisionName)')
   gcloud run revisions describe "$REV" --region asia-northeast1 --project "$P" --format=json \
     | jq -r '[.spec.containers[0].env[] | select(.name=="APPROVER_USER_IDS") | .value][0] // error("APPROVER_USER_IDS is missing") | "count=\(split(",") | length) star=\(contains("*"))"'   # count=1 star=false
   ```

### スライス 5（承認の確定と、送信のタスク）

#### Task 10: 承認の確定

- **ACTION**: 承認で `PROCESSING` にし、送信のタスクを作る。
- **IMPLEMENT**: Task 5 の①〜⑤を通ったら、同じトランザクションで、全ファイルの請求書のキーとファイル ID のロック（D7）を取り、`PROCESSING`・`approvedBy`・`send`（`phase: 'CHECKING'`・`startedAt`・`attempts: 0`）を書く。ロックの持ち主が終わった依頼なら引き継ぎ、`PROCESSING` なら「同じ請求書を送信中か、前の送信が終わっていません」と本人に出して `PENDING` のままにする。その後、`enqueueSendTask`（名前 `send-<requestId>`、`…-tasks` の署名、期限 300 秒）で投入し、表示を「承認済み・送信中」に替え、「<@承認者> の承認で送信を始めます」とスレッドに投稿する（2026-12-26 に、順番を「表示 → 投稿 → 投入」に変更。スライス 5 の R1-1・R1-2）。
- **MIRROR**: `enqueuePrepareTask`（`ALREADY_EXISTS` は成功）
- **IMPORTS**: `Config` に `cloudTasksSendQueue` を足す
- **GOTCHA**: 保存の後に投入が失敗したら 503。再試行では、コードの検査を通った後に、`PROCESSING` で同じ承認者なら、確定はせずに、表示・投稿・投入をやり直す。Firestore のトランザクションは、書き込みの前にすべて読む。投稿の失敗では、投入を取り消さない。
- **VALIDATE**: TC-FR-07-03（同時の 2 回の承認で、投入は 1 つ）。同じ請求書の 2 つの依頼、名前を変えた同じファイルの 2 つの依頼は、片方だけ進む

#### Task 11: `/internal/tasks/send` の骨組み

- **ACTION**: 排他・再試行・終わらせ方と、宛先の確認を作る。
- **IMPLEMENT**:
  - `send-store.ts`：排他を取る（`attempts` を 1 増やす）・外す・持ち主と残り時間を確かめる、`FAILED` にしてロックを外す、`notifiedAt` を保存する。
  - `send-service.ts`：「再開する場所」の表を分岐の形にし、`CHECKING` と終わりの状態だけを実装する。45 分の規則。承認者の再確認（D3）。To・CC の許可リストの検査。通ったら、理由 `send_not_ready` で `FAILED` にし、「送信の機能は準備中です」と知らせる。
  - ログの重大度：ERROR は警告が鳴るので、人の片付けか調査が要るものだけにする。テストで固定する。

    | 終わり方 | 重大度 |
    |---|---|
    | `send_not_ready` | INFO |
    | 許可リストにない宛先、承認者から外れた、照合・履歴での中止（タスク 12） | WARNING（スレッドで本人に知らせる） |
    | 再試行の上限、45 分を過ぎた依頼 | ERROR |

  - ペイロードは `z.strictObject({ requestId })`。
  - `/internal/tasks/send` は、既定の `oidcAuth`（`…-tasks` だけ）に付ける。`…-intake` では 403 になることをテストで固定する（R1-17）。
  - 引き継ぎ（スライス 4 のレビュー）：排他中の 503 が警告の通知の枠（30 分に 1 回、1 日 20 件）を使うので、頻度を見直す（R1-15）。`infra/README.md` 12 のロックの手順は、持ち主を確かめて消すことを 1 つのトランザクションで行う形にする（R1-14）。
- **MIRROR**: `prepare-service.ts` の `classifyPrepareError`、`updateWithLease`
- **IMPORTS**: 許可リストは `Config.recipients`
- **GOTCHA**: 503 で終えるすべての道で排他を外す（`finally` で行い、排他を失っていたら何もしない）。直らない失敗は、記録して 200 で終える（エラーを返すと 30 分は再試行が続く）。宛先は小文字にそろえて重複を除いた配列を 1 つ作り、検査とメールの組み立て（Task 14）の両方で使う。`CLOUD_TASKS_SEND_QUEUE` は必須なので、`ci.yml`・`.env.example`・`tests/helpers.ts` にも足す。
- **VALIDATE**: TC-NFR-02-01（Drive の呼び出しが 0 回）。顧客マスタを読まない（Sheets の読み取りが 0 回）。排他中は 503 で `attempts` が増えない、330 秒で再開できる、4 回で `FAILED`、45 分の規則、`FAILED` の後の投稿の失敗 → 再試行で投稿だけ。`PENDING` の依頼は何もしない。上の表の重大度。**マージの前に、`infra/README.md` の片付けの手順の項目名（`startedAt`・`leaseUntil`・ロックの持ち主・タスク名）を、実装した名前と突き合わせる**（違えば、同じ PR で手順書を直す）

### スライス 6（照合と記録）

#### Task 12: 送信前の照合

- **ACTION**: 「送信の順番」の 3・4 を作り、違えば中止して知らせる。
- **IMPLEMENT**: `drive-files.ts`（`files.get` で `id, name, trashed, parents, sha256Checksum, webViewLink`。`sha256Checksum` がなければ、プレビューと同じ `createDriveContentHasher` で中身から計算する。2 回目の照合と、Phase 6 の差し替えの警告も同じ）。中止したら、プレビューのボタンを消し、変わったファイル名と依頼し直すことを、依頼者と承認者へのメンション付きでスレッドに出す。
- **MIRROR**: `createDriveFolderReader`（時間切れ・最小のクライアント型）
- **IMPORTS**: `sanitizeDriveUrl`・`escapeMrkdwn`（表示するとき）
- **GOTCHA**: 照合できない一時的な失敗は 503。404・契約に合わない応答は中止。`file_states` は書かない（中止した依頼を送信済みとして扱わない。TC-FR-08-11）。
- **VALIDATE**: TC-FR-08-07・09・10・11。呼ぶ Drive の操作が `files.get` だけ。中止のログは WARNING（タスク 11 の表）。ロックを引き継いだ後に、前の送信より前に作った古いプレビューを承認すると、`lastRequestId` の不一致で中止する（スライス 5 の R1-11）

#### Task 13: `send_logs` への記録

- **ACTION**: 拒否と失敗を、1 ファイル 1 行で記録する。
- **IMPLEMENT**: `send-log.ts`。「`send_logs` の書き方」のとおり。記録したら `logRecordedAt` を保存する。`decision-service.ts` の拒否と、`send-service.ts` の終わりの状態の両方から呼ぶ。
- **MIRROR**: `createCustomerSheetReader`（見出しの検査・時間切れ）
- **IMPORTS**: `import { auth, sheets } from '@googleapis/sheets';`
- **GOTCHA**: 追記の応答が時間切れでも、書けていることがある。やり直す前に、必ず組を読み直す。記録に失敗しても、拒否・失敗の判定は変えず、503 で記録だけを再試行する。
- **VALIDATE**: TC-FR-12-02。2 回目の記録で行が増えない。`=` で始まる会社名が、そのままの文字で入る。すべての範囲が `send_logs!` で始まる。拒否を保存した後に記録が失敗 → 再試行で記録だけ

### スライス 7（Gmail と署名の秘密の値。infra だけ）

#### Task 19: 秘密の値の投入と結線

- **ACTION**: 本体が、Gmail の認証情報と署名を読めるようにする。Q5 の決定に従う（案 A' に決定。手元のトークンをそのまま入れる）。
- **本体が読む形**: クライアントとトークンは、入れ物 `gmail-oauth-client` の 1 つの版にまとめる。値は `{ client_id, client_secret, refresh_token }` だけの JSON、環境変数は `GMAIL_CREDENTIALS`。タスク 14 が、この形を起動時に検査する。`gmail-refresh-token` の入れ物は、空のまま残す（料金はかからず、消すと削除の承認が要る）。

  | まとめ方 | 有効な版（スライス 4 の後 → 7 の後） | 無料枠（6 版）を超える分 | 判断 |
  |---|---|---|---|
  | まとめない | 6 → 9 | 3 版、月 約 0.18 ドル | 採らない |
  | **クライアントとトークンをまとめる** | 6 → 8 | 2 版、月 約 0.12 ドル | **決定（2026-12-25 にユーザーが料金を承認）。**2 つは必ず一緒に使い、一緒に入れ替える |
  | さらに、署名・フォルダ ID・スプレッドシート ID も 1 つにまとめる | 6 → 6 | なし | 採らない。動いている設定の読み方を変え、値の入れ直しも要る。Phase 7 で `prod` の版が増えれば、同じ請求先アカウントなら結局超える。0 ドルを優先するなら、スライス 7 の着手までにこの案を選ぶ |

  今の 6 版は、2026-12-25 に `dev` で確かめた。無料枠は請求先アカウントごとなので、ほかのプロジェクトの版があれば、超える分は増える。
- **IMPLEMENT**:
  - [人] 値を入れる。入れ物はあるので、PR より先でもよい。中身を画面・シェルの変数・履歴に出さない。認証情報は、手元の 2 つのファイルから `jq` で必要な 3 項目だけを取り出し、`gcloud secrets versions add --data-file=-` に直接渡す。署名は `umask 077` の一時ファイルに書き、`--data-file` で渡してすぐ消す（複数行なので、README 9-2 の入力の検査は使えない）。確かめるのは版の数だけにする。
  - `identities.tf` の読み取りの権限に 2 件、`variables.tf` に版の変数 2 つ（`latest` を断る検査を付ける）、`service.tf` の `local.secret_envs` に `GMAIL_CREDENTIALS`・`MAIL_SIGNATURE`、`envs/dev/main.tf` に版、`envs/prod/main.tf` に変数（`validate` のため。先頭のコメントの変数の数も直す）。
  - `module.tftest.hcl`：先頭の `variables`、`dev_service_settings` の秘密の値の一覧・読み取りの権限の一覧（5 → 7 件。「`gmail-*` を読まない」の条件と文言も）、`refuses_latest_*` を 2 つ。
  - `infra/README.md`：値の入れ方、6-4 と 9 の表、8-(b)（1 回目の後に入れる値に 2 つを足す。2 回目は 37 → 39 件）、9-3 の `prod` の変数。
- **MIRROR**: `local.secret_envs`、版の変数の検査、`refuses_latest_spreadsheet_id_version`
- **IMPORTS**: なし
- **GOTCHA**:
  - 値の版がないまま適用すると、本体の新しい版が起動しない。2 つの版があることを確かめてから `plan` を作る。
  - 手元のクライアントとトークンのファイルを残すのは、V-13・V-15 のためだけである。**それまで `revoke` も `authorize` も実行しない**（本体のトークンも切れる）。送信元のパスワードも変えない。V-15 と認可のやり直しが済んだら、すぐ消す（タスク 20）。
  - **適用すると、コードを変えなくても、プレビューに実際の署名が出る**（今のアプリは `MAIL_SIGNATURE` を読む）。
  - スライス 8 の後に戻すときは、コード → infra の順にする。
  - 料金は毎月かかるので、`plan` の了承のときに示す（上の表）。
- **VALIDATE**: `terraform test`。`plan` を示して了承を得てから、1 回で適用する。見込みは追加 2・変更 1・削除 0。適用後の差分なし。プレビューに署名が出る（文面はレポートに書かない）

### スライス 8（下書き）

#### Task 14: Gmail の下書き

- **ACTION**: 期限を保存して下書きを作り、このスライスでは消して `FAILED`（準備中）で終える。
- **IMPLEMENT**:
  - `utils/mime.ts`：Phase 1 の `buildRawMessage` を TypeScript に移し、複数の To と CC に対応する。出すヘッダは `From`・`To`・`Cc`（CC があるときだけ）・`Subject`・`MIME-Version`・`Content-Type`・`Content-Transfer-Encoding` に限る。
  - `gmail.ts`：`getProfile`・`drafts.create`・`get`・`delete`。認証切れは、トークンの更新の `invalid_grant` と、Gmail の 401 とする。`invalid_grant` は公式の資料の値で、**V-15（スライス 13）の実際の値と違えば直す。**
  - 「戻す順番」のうち、下書きを消すところ（表の「送信を試みていない」の行）。`GMAIL_CREDENTIALS`（タスク 19 の JSON。Zod で形を検査し、エラーに値を出さない）と `MAIL_SIGNATURE` を必須にする。
  - 送信用のメールでは、全ファイルの URL と署名を必須にする。`buildInvoiceEmail` はプレビューのために `url: null` を受け取れるので、欠けたまま呼ぶと「（承認・公開後に発行）」入りのメールが取引先に届く。型で分けるか、欠けていたら例外にする。本文に入れる社名・担当者名の改行は、空白にする（スライス 1 のレビューの R1-13・R1-14）。
  - 許可リストの検査に使った宛先と、メールの宛先を同じにする。`collectRecipients`（`invoice-email.ts`）は To と CC を 1 つの配列で返すので、正規化した To と CC を分けて返す形に変え、`To`・`Cc` のヘッダはその値だけから作る。ヘッダの宛先がすべて、検査した宛先に含まれることをテストで固定する（スライス 5 の R1-10）。
- **MIRROR**: `scripts/phase-1/gmail-draft-check.js:67-175`
- **IMPORTS**: `import { gmail } from '@googleapis/gmail';`（新しい依存。2026-12-25 の最新は 22.2.0）
- **GOTCHA**: 見出しに入る値の改行を断る（宛先を足されないように）。`draftDeleteAttemptedAt` は、**今回の呼び出しの前に読んだ値**で判定する。今回保存した値を見ると、人が送った下書きまで「自分で消した」と誤る。トークンの更新の 5xx・時間切れは、認証切れにしない。必須の変数を足すので、`ci.yml`・`.env.example`・`tests/helpers.ts` も変える。
- **VALIDATE**: TC-FR-08-05・06。下書きを消した直後に落ちる場合と、消す応答が時間切れになる場合の両方で、次の回の 404 から「解除へ進む」になる。記録がない 404 は `SEND_UNKNOWN`。Drive の権限の操作が 0 回。保存された会社名・宛先だけがメールに入る。URL か署名が欠けていれば、下書きを作らない。社名・担当者名の改行は、本文で空白になる

### スライス 9（公開と、戻す処理）

#### Task 15: 公開・2 回目の照合・戻す

- **ACTION**: 「送信の順番」の 6・7 と、「戻す順番」の残りを作る。このスライスでは、照合の後に戻して `FAILED`（準備中）で終える。
- **IMPLEMENT**: `drive-share.ts`：`listAnyone`・`publish`（`type: 'anyone'`・`role: 'reader'`・`allowFileDiscovery: false`）・`unpublish`。`wasPublic` は表のとおり。解除の成功は、`permissions.list` が成功し、`anyone` がないことで決める。戻すのに失敗したら、`file_states` を `REVOKE_FAILED` にし（送信の履歴の項目は変えない）、重大な警告をスレッドに出し、ERROR を残す。
  - **同じ PR で**、`infra/README.md` の片付けと緊急停止に、公開が絡む場合を実装した名前で書き足す：対象のファイルの `permissions.list` で `type=anyone` だけを消し、同じ呼び出しで消えたことを確かめる。`wasPublic` が `true` のものは残す。請求書のフォルダ全体の `anyone` を総点検する。最後に `file_states` を実際の状態に合わせる。
- **MIRROR**: `createDriveFolderReader`
- **IMPORTS**: `import { auth, drive } from '@googleapis/drive';`
- **GOTCHA**: 再試行では、保存した `wasPublic` を使い、Drive を見直して上書きしない（前の回で公開した分を「以前から公開」と誤る）。1 ファイルの権限の操作は直列にする。解除の後も約 2 分はリンクが開けることがある（Phase 1 の観測）ので、リンクでは判定しない。
- **VALIDATE**: TC-FR-08-01・03・04・08。`wasPublic` の表の各行。各段階で落ちた後の再試行。呼ぶ Drive の操作が、`files.get` と `permissions.list`・`create`・`delete` だけであることを固定する（ファイルの更新・削除をしない）

### スライス 10（送信）

#### Task 16: 送信・結果不明・成功の記録

- **ACTION**: 「送信の順番」の 8〜11、「送信の応答の扱い」、「再開する場所」の残りを作り、「準備中」を置き換える。
- **IMPLEMENT**: 成功を 1 つのトランザクションで保存する（`sentAt`・`gmailMessageId`・`SENT_SAVED`、全ファイルの `file_states`、ロックの解除）。直後に完了を投稿し、`send_logs` に記録して `SENT` にする。`SEND_UNKNOWN` でも `file_states` の `lastSentAt`・`lastSentSha256`・`lastRequestId`・`shareStatus: PUBLIC`・`shareExpiresAt` を書き、ロックを外す。
  - **同じ PR で**、`infra/README.md` の片付けに、送信が絡む場合を実装した名前で書き足す。`send.phase` で分ける。`SENT_SAVED` は、共有もロックも触らず、Phase 6 に任せる。それ以外は、先に Gmail の「送信済み」を見る。送信済みなら、このタスクが書くのと同じ `file_states` の項目を書き、`SEND_UNKNOWN` にしてロックを外す（共有は残す）。送られていなければ、下書き → 共有 → Firestore の順に戻す。`send_logs` の補い方も書く。
  - 引き継ぎ（スライス 4 のレビュー R1-7）：送信のキューが `PAUSED` のまま放置されたことに気づく手段（停止・再開の監査ログを警告に足すなど）を、**このスライスのマージの前に**決める。
- **MIRROR**: `saveApprovalPreview` の冪等の扱い（`firestore.ts` の `alreadySaved`）
- **IMPORTS**: 追加なし
- **GOTCHA**: `sendAttemptedAt`・`outcomeUnclear` の保存に失敗したら送らない。確定した拒否で `outcomeUnclear` を下ろすときは、この回の前の値に戻す。送信の成功の後に保存が失敗したら、同じ処理の中で 1 回やり直し、だめなら 503。次の回は下書きが 404 なので `SEND_UNKNOWN` になる（二重に送るより、人が確かめるほうを選ぶ）。
- **VALIDATE**: TC-FR-08-02、TC-FR-09-01・02、TC-FR-10-05、TC-FR-12-01・03。「時間切れ → 次の回で 401」は、下書きを消せなければ `SEND_UNKNOWN` で、共有が残る。「1 回目で 401」は、下書きを消せなくても共有を戻す。記録の失敗でも、完了が知らされ、同じ請求書の次の承認が進む。どの再試行の順でも、`drafts.send` の成功は 1 回

### スライス 11（訂正版）

#### Task 17: 旧ファイルの共有の解除

- **ACTION**: 訂正版の送信が成功した後に、同じキーの旧ファイルだけを解除する。
- **IMPLEMENT**: `sendHistory` が `correction` のファイルについて、`findFileStatesByInvoiceKeys` で同じキーの別のファイル（`PUBLIC` か `REVOKE_FAILED`）を探して解除し、`file_states` を `REVOKED`・`revokedAt`、`send_logs` のそのファイルの行の `share_status`・`revoked_at` を `RAW` で更新する。失敗したら `REVOKE_FAILED` と警告にし、依頼は `SENT` にする。
- **MIRROR**: Task 15 の `unpublish`、Task 13 の読み方
- **IMPORTS**: 追加なし
- **GOTCHA**: **今送ったファイルは除く**（同じファイルに上書きした訂正では、旧ファイルと今のファイルが同じ ID になる）。行番号は保存せず、更新の直前に探す。Phase 6 の解除バッチが同じ関数を使えるようにする。
- **VALIDATE**: TC-FR-15-03〜05。同じ ID の訂正で、今の共有が消えない

### スライス 12（受入）

#### Task 18: `dev` での受入と記録

- **ACTION**: マージ済みの main で、下の「スライス 12」の手順を番号の順に確かめ、レポートに残す。V-13・V-15・認可のやり直しは含めない（タスク 20）。
- **IMPLEMENT**:
  1. 見つかった問題の修正。infra の変更（キューの停止と再開の PR を含む）は、このスライスの PR と分けて先にマージし、main から適用する。
  2. レポートに、受入の記録と、まだ書いていないスライス 8 の `dev` での確認結果（2026-12-26）を書く。
- **MIRROR**: `docs/PRPs/reports/phase-4-request-preview-report.md` の「`dev` 実機受入の記録」
- **IMPORTS**: なし
- **GOTCHA**: ボタンを押すのはユーザー。使うのは、テスト用の取引先・宛先・PDF だけ。**`revoke` も `authorize` も実行しない。**リポジトリは公開なので、アドレス・ファイル ID・リンク・依頼の ID をレポートに書かない。計画は `completed/` に移さず、PRD も `in-progress` のままにする。
- **VALIDATE**: 「スライス 12」のチェックリスト。`dev` で許可リストのアドレスに 1 通届く（Success signal）

### スライス 13（トークンの確認と後始末。2026-12-31 以降）

#### Task 20: V-13・V-15 と、認可のやり直し

- **ACTION**: V-13 を判定し、合格したら V-15・認可のやり直し・後始末を行う。結果は、レポートと、`phase-1-prerequisites-report.md` の「後日の記録」に書く。Phase 5 の最後のスライスなので、計画を `completed/` に移し、PRD を `complete` にする。
- **IMPLEMENT**:
  1. V-13：[人] が `phase-1.env` を作り直し（Q5）、手元のトークンで `refresh` を 1 回実行する。**不合格なら 2 に進まず、ユーザーが決める**（手戻りは Q5）。
  2. V-15：[承認] `revoke`。`dev` のアプリのトークンも切れるので、そのまま 1 件承認し、公開も送信もせずに `FAILED` になることを確かめる。応答が `invalid_grant` と違えば、`gmail.ts` を直す（タスク 14）。
  3. [人] 認可をやり直し、`gmail-oauth-client` に版 2 を入れる（タスク 19 と同じ形・同じ入れ方）。版を上げる小さい infra の PR をマージし、了承を得て適用する。1 通送れることを確かめてから、[承認] 版 1 を破棄する（無効にしただけでは料金がかかる）。
  4. 手元のトークン・クライアント・`phase-1.env` と、`scripts/phase-1/` を消す（Phase 1 の T13）。`infra/README.md` の 2・6 と `app/src/utils/mime.ts` のコメントの、消したファイルを指す記述も直す。
  5. 「Phase 6・7 への引き継ぎ」をレポートに写す。
- **MIRROR**: タスク 19（値の入れ方と適用）
- **IMPORTS**: なし
- **GOTCHA**: `revoke` から適用までの間、`dev` では送れない。動いている本体は、前に得たアクセストークンを持っていることがあるので、2 の承認は、本体が停止してから（最後の処理から 15 分以上あけて）行う。2 では ERROR のログが出て、警告が届く（正常）。
- **VALIDATE**: 「スライス 13」のチェックリスト。V-13・V-15 の結果が記録されている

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

### スライス 4・7

```bash
terraform fmt -check -recursive infra && terraform -chdir=infra/modules/gcp-app test
for e in dev prod; do terraform -chdir=infra/envs/$e init -backend=false -input=false && terraform -chdir=infra/envs/$e validate; done   # 適用に使う作業ツリーとは別の worktree で行う（`-backend=false` が手元の初期化に影響しないように）
grep -rnE 'prepare only|other than prepare' infra/modules/gcp-app   # スライス 4：何も出ない
grep -rn 'cloudtasks.enqueuer' infra/modules/gcp-app/*.tf            # 2 行だけ（どちらもキューの単位の権限）
git diff --stat origin/main...HEAD -- app       # 何も出ない（infra だけ）
```

EXPECT: 成功。適用後の `plan` に差分がない

### スライス 5・6・8〜11

```bash
cd app && pnpm vitest run tests/services tests/handlers tests/utils tests/config
```

### スライス 12（`dev`。ボタンはユーザーが押す）

**2026-12-26 に実施した。**結果と、手順から変えたこと（C は中身の差し替えでなく `旧版` への移動で確かめた、など）は、レポートのスライス 12 の節にある。

だれが：**エ** = エージェント（MCP・読み取りのコマンド・依頼の投稿）、**[人]** = ユーザー、**[承認]** = 了承の後にエージェント。

**テスト用の PDF**（架空の内容。同じテスト用の取引先・同じ対象月の命名規則で、採番を変える）。手順 1 で今あるものを数え、足りない分をエージェントが Drive の MCP で作る。MCP は、自分で作ったファイルでないと移動・ゴミ箱を断ることがあるので、A と D は新しく作る（できなければ [人]）。

| PDF | 使う手順 | 終わりの状態 |
|---|---|---|
| A・B | 拒否、1 通目の送信（2 件） | A は `旧版` で解除済み、B は公開中 |
| A2（A と同じ名前で、中身が違う） | 訂正版 | 公開中 |
| C と、差し替え用の中身 | 許可リストの外、差し替え、キューの停止と片付け | 公開中 |
| D | ゴミ箱 | ゴミ箱のまま |
| E | 継承した `anyone` | 公開中 |

フォルダに置くのは 6 件、差し替え用は手元の 1 件。届くメールは 4 通。公開中で残る 4 件（B・A2・C・E）は、期限（30 日）まで残し、Phase 6 の解除の確認に使う。

**順番と、ユーザーの操作**（ボタンは 10 回。同じ回のものは続けて押せる）：

| 回 | 手順 | [人] の操作 | [承認] |
|---|---|---|---|
| 準備 | 1〜4 | Slack の管理画面を見る。`customers` の 1 行を一時的に変えて戻す。C の中身を差し替える | - |
| 1 | 5 | 拒否を 1 回 | - |
| 2（15 分以上あける） | 6・7 | 承認を 2 回 | - |
| 3（15 分以上あける） | 8・9 | 承認を続けて 2 回。受信箱を見て、返信する | - |
| 4 | 10 | 承認を 1 回 | - |
| 5 | 11 | フォルダの共有を変える。承認を 1 回。共有を戻す | フォルダを短い間公開すること |
| 6 | 12 | 警告のメールを見る | テスト用のタスク 2 件 |
| 7 | 13〜17 | infra の PR 2 件のマージ。承認を 3 回 | 停止、適用 2 回、タスクの削除、Firestore の片付け |
| 終わり | 18〜20 | - | - |

回 1〜3 の最初のボタンが「停止した状態でのボタン」の 3 回を兼ねる。依頼の投稿でも受け口が起動するので、手順 5〜8 のプレビューは準備で先に出し、間の 15 分は受け口に何も送らない（その間に、エージェントがログと記録を調べる）。

**準備**

- [x] 1.（エ）`/health` の版が main のデプロイと同じ。送信のキューが `RUNNING` で空。`PROCESSING` の依頼と `invoice_locks` が 0 件。応答中のリビジョンの承認者が `count=1 star=false`（「スライス 4 の適用」のコマンド）。フォルダ（`旧版` を含む）の `anyone` と `file_states` の `PUBLIC` がどちらも 0 件。フォルダの PDF がテスト用だけ
- [x] 2.（エ）`send_logs` のスプレッドシートを閲覧できる人が、想定どおりである（人数と役割だけを記録する）。`customers` のタブの保護は、スライス 7 で確認済み（2026-12-26）
- [x] 3.（[人]）Slack の管理画面のイベントの購読が `app_mention` だけである
- [x] 4. プレビューを 4 つ出す。①（[人]）`customers` のテスト用の行で、CC に実在しない `.invalid` のアドレスを足し、会社名を `=` で始まる文字列（数式でなく文字）にする →（エ）C を、ファイル名を書いて依頼 →（[人]）行を戻す。②（エ）行が戻ったことを確かめ、C と D、A と B（拒否用）、A と B（送信用）を依頼する。③（[人]）Drive の「版を管理」で C の中身を差し替え、（エ）D をゴミ箱に入れる

**ボタンと送信**

- [x] 5.（[人] → エ）**停止した状態から**、A と B（拒否用）を拒否する。Slack にエラーが出ない（1 回目）。権限もメールも変わらない（TC-FR-07-04）
- [x] 6.（[人] → エ）**停止した状態から**、許可リストの外の依頼を承認する。エラーが出ない（2 回目）。`recipient_not_allowed` で止まる（C は差し替え済みなので、`files_changed` にならないことで、Drive の照合より前に止まったと分かる。TC-NFR-02-01）。`send_logs` に、`=` で始まる会社名が文字のまま入る
- [x] 7.（[人] → エ）続けて C と D の依頼を承認する。`files_changed` で中止し、スレッドに 2 件のファイル名が出る（差し替えとゴミ箱。TC-FR-08-07）。6・7 とも、プレビューが中止の表示に替わり、下書きと `anyone` がない
- [x] 8.（[人] → エ）**停止した状態から**、A と B（送信用）の承認を素早く 2 回押す。エラーが出ない（3 回目）。送信は 1 回（TC-FR-07-03）で、2 回目の返事が、押した本人だけに見える
  - 送信の後のプレビューが「送信中」で上書きされず、完了の表示になる。スレッドの完了の知らせは 1 回
  - `send_logs` が 2 行（`APPROVED_SENT`。TC-FR-12-01）。依頼は `SENT`、2 件の `file_states` は `PUBLIC` で期限が 30 日後、ロックは 0 件、`attempts` は 1
  - ログインなしの `curl` で 2 件のリンクが開ける（リンクは表示しない）
- [x] 9.（[人]。宛先の受信箱が MCP で読めるなら、本文の確認はエ）メールが 1 通だけ届き、`[DEV]`・差出人・署名・期限・リンクが正しい（TC-FR-08-05、TC-NFR-02-02）。送信元の Gmail の「送信済み」に 1 通あり、下書きが残っていない（TC-NFR-04-03 の `dev` 側）。返信すると、送信元の Gmail に届く（TC-FR-13-01）
- [x] 10.（エ → [人] → エ）A を `旧版` に移し、A2 を置いて、A2 だけを依頼する。プレビューとメールが訂正版になる。承認すると、A の共有だけが解除され、`file_states` と `send_logs` の A が `REVOKED` になる。**B の共有は残る**（TC-FR-15-03）
- [x] 11. **親フォルダから継承した `anyone`**（スライス 9 の R1-11）。10 の後に行う（先に行うと、A を解除できない）
  - （[承認]・[人]）請求書のフォルダを「リンクを知っている全員・閲覧者」にする。フォルダの PDF がすべて公開されるので、テスト用だけであることを直前にもう一度確かめる
  - （エ → [人]）E に継承した `anyone` が見えてから依頼し、承認する。合格：送信が終わり、「以前から公開」の知らせが出て、`wasPublic` が `true`。`permissions.create` の応答（成功か、エラーの理由）と、その後の `permissions.list` の形を記録する
  - （[人] → エ）フォルダの共有を戻す。約 20 秒後に、継承した `anyone` が消えたことを確かめる。**E のリンクがまだ開けるか**を記録する。開けなければ、送信済みのリンクが切れるということなので、直すかをユーザーが決める
- [x] 12.（[承認] → エ → [人]）送信のキューの警告と、受け口のアカウントの拒否。ほかの送信がないときに行う
  - `infra/README.md` 8-(f) の 3 つ目の組を `…-send` で試し、警告のメールが届く（スライス 4 で未確認）
  - 続けて、受け口の依頼用のアカウント（`…-intake`）のトークンを付けた本文のないテスト用のタスクで `/internal/tasks/send` を呼ぶと 403（Phase 8 の受入と同じ方法）。2 つのタスクを消し、キューが空になったことを確かめる

**キューの停止・再開と、片付け**（`infra/README.md` 11・12。13 から 17 が終わるまで、ほかの適用と main へのマージをしない）

- [x] 13.（[承認]・[人]）11 の①のとおりキューを止め、`PAUSED` を Terraform に反映する PR をマージして適用する。続けて `RUNNING` に戻す PR をマージし、`plan` に `PAUSED` から `RUNNING` への変更だけが出るところまで進める。**まだ適用しない**（承認から 45 分を過ぎると送られないので、承認は適用の直前に行う）
- [x] 14.（エ → [人] → エ）C の同じ依頼を 2 つ出し、1 つ目を承認する。`PROCESSING` のままで、送信が始まらない。2 つ目を承認すると、「同じ請求書を送信中」と断られ、`PENDING` のまま残る（本物の Firestore でのロックは、スライス 5 で未確認）
- [x] 15.（[承認]）1 つ目のタスクを消し、12 のスクリプトを `SKIP_AGE_CHECK=1` で実行する。`FAILED` になり、ロックが外れる（スクリプトの初めての実行）。12 の「原則」のとおり、スレッドに書き、`send_logs` を補う
- [x] 16.（[人]）2 つ目の依頼をもう一度承認する。今度は受け付けられるが、止まっているので送信は始まらない
- [x] 17.（[承認]）13 の `RUNNING` を適用する。待っていた 2 つ目が進み、1 通届く。キューが `RUNNING` で空、適用後の `plan` に差分がない。**手で止めた状態は `plan` に出ないので、必ず `gcloud tasks queues describe` でも確かめる**

**終わりの点検**（エ）

- [x] 18. フォルダ（`旧版` を含む）で `anyone` の権限があるファイルと、`file_states` の `PUBLIC` が一致する（B・A2・C・E の 4 件）
- [x] 19. 受入の間の Cloud Logging（本体・受け口・2 つのキュー）に、NFR-06 の値と承認コードが出ていない（TC-NFR-06-01）。キューのログは、項目の名前だけを見る（8-(f)）。想定していない WARNING・ERROR がない
- [x] 20. `PROCESSING` の依頼・`invoice_locks`・残った下書きが 0 件。`customers` の行が元のまま

**`dev` では行わず、自動テストだけにするもの**（わざと障害を起こす必要があるため。レポートに未確認として残す）：同じ依頼の再実行で `send_logs` が増えないこと、`SEND_UNKNOWN` の知らせの表示、Gmail・Drive の失敗と再試行の上限、旧ファイルの解除の失敗、下書き・公開が残った状態からの片付け、持ち主の分からないロックの片付け、2 人の同時押し。認証切れは、スライス 13 で確かめる。

### スライス 13（`dev`。2026-12-31 以降。上から順に行う）

使う PDF は、未送信のもの 1 件（足りなければエージェントが作る）。ボタンは 2 回、届くメールは 1 通。

- [ ] 1. V-13（[人]：`phase-1.env` を作り直す → エ：`refresh`）：更新が成功し、取得からの日数が 8 日以上と出る。**不合格なら、ここで止める**
- [ ] 2.（エ）未送信の PDF のプレビューを出し、本体が停止するまで 15 分以上待つ
- [ ] 3. V-15（[承認]）：`revoke` の後の更新が `invalid_grant`
- [ ] 4.（[人] → エ）その状態で 2 の依頼を承認すると、公開も送信もせず `FAILED` になり、再認証が必要だとスレッドに出る（TC-FR-08-06）。`anyone` と下書きがない
- [ ] 5.（[人]・[承認]）認可をやり直し、版 2 を入れ、版を上げる PR をマージして適用する。適用後の `plan` に差分がない
- [ ] 6.（エ → [人] → エ）同じ PDF をもう一度依頼して承認し、1 通送れる
- [ ] 7.（[承認]）版 1 を破棄する。有効な版が 1 つで、`infra/envs/dev/main.tf` の番号と同じ
- [ ] 8.（エ）手元のファイルと `scripts/phase-1/` を消し、README の直しに残りがない（`git grep -n 'scripts/phase-1' -- app infra .github AGENTS.md` に、消したファイルを指す行がない）

---

## Acceptance Criteria

- [ ] 「対象のテストケース」がすべて CI で通る
- [ ] `dev` で、許可リストのアドレスに 1 通届く（PRD の Success signal）
- [ ] 各段階で失敗を起こすテストが、TC-FR-08 と TC-FR-09-01・02 の結果になる
- [ ] V-13 が合格し、V-15 の結果が記録されている（スライス 13）
- [ ] 待機料金のかかる資源を足していない（例外は秘密の値の版だけ。タスク 19 の表で了承を得た分）

## Completion Checklist

- [ ] ドキュメントコメントがある
- [ ] エラーとログに、秘密の値と個人情報がない
- [ ] infra の変更は、コードと分けた PR で先に適用した
- [ ] 「Phase 6・7 への引き継ぎ」をレポートに写した

## Risks

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| V-13 が不合格で、7 日ごとに認証が切れる | L | 認証情報の取り直しと、8 日以上の再確認。Gmail API をやめる場合は、スライス 8〜11 の作り直し | 2026-12-31 以降、すぐ判定する。手戻りは Q5。スライス 4〜6 は影響を受けない |
| `revoke` や認可のやり直しを早く実行し、`dev` のアプリのトークンも切れる | L | `dev` の送信が止まり、V-13 の判定が 8 日以上延びる | `infra/README.md` 6-4 に注意を書く（タスク 9）。`revoke` はスライス 13 だけで、V-13 の合格の後に行う |
| V-13 を待たずに受入（スライス 12）を行い、後で V-13 が不合格になる | L | OAuth の設定の見直しと、送信に関わる受入の一部（1 通の送信・認証切れなど）のやり直し | 2026-12-31 以降、すぐスライス 13 で判定する。合格するまで Phase 5 を完了にしない |
| 片付けの手順が、実装とずれる | M | 手で直すときに、公開やロックを残す | 実装したスライスの PR で書き足し、マージの条件にする。受入で 1 回試す |
| Phase 8 の測定で、受け口が 3 秒に収まらない | M | スライス 2 以降が遅れる | Phase 8 の「収まらなかったとき」に従う。スライス 1 は影響を受けない |
| 承認のすり替え（Q1 の案 A で防げないもの） | L | 拒否した請求書が届く | `dev` は許可リストで止まる。`prod` の前に対策を決め直す |
| Phase 6 が入るまで、途中で止まった送信が自動で直らない | M | `dev` で共有やロックが残る | 警告で気づき、手順書で片付ける。`prod` は Phase 6 の後 |
| 時間切れの後に送り直し、前の送信も成立する | L | 二重送信 | 同じ下書きだけを、60 秒以上あけて送る。V-14 は 1 回の観測なので、保証ではない |
| 照合した直後（送信までの間）に PDF が差し替えられる | L | 承認していない内容が届く | 送信の直前に照合する。残りは Phase 6 の警告（FR-14） |
| Phase 8 のスライス 6 が、要る権限を外す | M | スライス 4 で戻す手間 | Q2 |
| スライスが 13 に増え、日程の目安（1/8 まで）を超える | M | Phase 6・7 が遅れる | V-13 を待たずに進める（Q5） |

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

### 見直し（2026-12-25、待たない進め方）

ユーザーの指示による計画の変更で、レビューの指摘ではない。上の表の指摘と判断は変えていない。

- **変えたこと**：V-13・V-15 を待つのを、必要なところだけにした。前のスライス 4 を、送信のキュー（4）と Gmail の秘密の値（7）に分け、後ろの番号を 1 つずらした（「番号の変更」）。Q5 を足した。
- **上の表の読み替え**：P-20（適用すると動作が変わる）のうち、承認者はタスク 8、署名はタスク 19 の GOTCHA にある。P-8・P-18 の片付けと緊急停止は、タスク 9・15・16 に分けた。
- **変えていないこと**：送信の設計（D1〜D16、状態・再試行・戻す順番）、要件、テストケース。
- **見直しで見つけたこと**：送信のキューが警告の対象から漏れていた（タスク 8 に足した）。`revoke` は、同じプロジェクトのトークンをすべて無効にする（Q5）。

#### 見直しのレビュー（2 回目、2026-12-25）

`architect`（A）と `security-reviewer`（S）。CRITICAL 0・HIGH 2・MEDIUM 9、残りは LOW。

| ID | 重大度 | 指摘 | 判断 | 反映 |
|---|---|---|---|---|
| P-31（A-1・A-2・S-M2） | HIGH | 片付けの手順を、実装の前の項目名で書くと、ずれても気づけない。始めてよい条件と、送信済みの場合の扱いも足りない | 直す。起こりうるスライスごとに分けて書く | Task 9・11・15・16・18、「着手の条件」 |
| P-32（A-1・A-3・S-M4） | MEDIUM | 警告の説明文のとおりに動くと、再試行の途中で依頼し直す | 直す。条件は 1 つのまま | Task 8 |
| P-33（A-4・S-M4・S-L3） | MEDIUM | 緊急停止の順番、残るタスク、停止中に鳴らない警告、失効の範囲が書かれていない | 直す | Task 9 |
| P-34（A-5） | MEDIUM | 2 つ目のトークンを取ると、V-13 の判定が延び、失効の危険も増える | 直す。手元のトークンを使う案 A' を推奨にする | Q5、Task 18・19、「着手の条件」 |
| P-35（A-6） | MEDIUM | V-13 が不合格のときの手戻りが足りない | 直す | Q5 の手戻りの表 |
| P-36（A-7） | MEDIUM | 中止と「準備中」のログの重大度が決まっていない | 直す | Task 11・12 |
| P-37（S-M1・S-M3、A-9・A-10・A-12・S-L1・S-L2） | MEDIUM | 秘密の値の入れ方・読む形・手元のファイルの寿命・件数とテスト・戻す順番・料金が足りない | 直す。クライアントとトークンを 1 つの版にまとめる | Task 9・14・18・19 |
| P-38（A-11） | LOW | 「5 回・約 20 分」が送信のキューに合わない。grep が `alert.tf:11` を見つけない | 直す | Task 8・9、Validation Commands |
| P-39（A-13・A-14） | LOW | PRD の 1 文が長い。リスクの書き方がそろっていない | 直す | PRD の Parallelism Notes、Risks |
| P-40（A-15） | LOW | スライス 3〜5 の依頼は `logRecordedAt` が空のまま残る | 直す。除くのを推奨 | 「Phase 6・7 への引き継ぎ」 |
| P-41（S-L4） | LOW | 受け口が送信のキューに投入できないことの検査が弱い | 直す | Task 8、Validation Commands |
| P-42（S-L6） | LOW | `prod` で承認者の `*` を断る検査がない | Phase 7 に引き継ぐ | 「Phase 6・7 への引き継ぎ」 |
| P-43（A-8） | LOW | 前の案 A についての指摘 | 直さない：案 A' では不要になった | - |
| P-44（S-L5） | LOW | 承認者の Slack のユーザー ID の書き方 | 直さない：レポートには書かず、infra と Q4 には決定として残す。矛盾ではない | - |

## Notes

- **信頼度**: スライス 4 は 9/10、全体は 7/10（V-13・V-15 の値が未確定のため）。
- **未確認**: `dev` の `file_states` に古い形の文書がないこと、ボタンの操作のデータに元のメッセージのブロックが入ること、V-13・V-15、請求先アカウントのほかのプロジェクトに Secret Manager の版があるか、Slack の管理画面の購読の実際の値。
- PRD の Open Questions の V-13 と、レポートの「後日の記録」は、確かめたセッションが更新する。
