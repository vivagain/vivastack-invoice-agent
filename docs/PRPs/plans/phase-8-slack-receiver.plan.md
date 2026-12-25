# Plan: Phase 8 Slack の受け口を小さいサービスに分ける

## Metadata

- **Target PRD**: `docs/PRPs/prds/vivastack-invoice.prd.md` Phase 8（Phase 5 の前提。番号は後ろだが、先に行う）
- **対象の要件**: FR-01、NFR-01、NFR-04、NFR-06（ほかの要件の動作は変えない）
- **PR の上限**: 1 スライスの本番コードおよそ 600 行・15 ファイル。スライス 1 は約 760 行で超える。約 120 行は既存コードの移動で、残りを分けると受け口が単独で動かず、結線を確かめられないため、1 つの PR にする
- **進め方の経緯**: スライス 1 は、`/dev-workflow` を使わずにメインのセッションが計画と実装を行い、計画のレビュー・コードのレビュー・記録を後から補った。スライス 2 からは `/dev-workflow --phase 8` で進める
- **警告の通知先**: スライス 2 の GATE 1 で決めた（2026-12-24）。アドレスは git と tfstate に入れない。通知先（notification channel）は Terraform の外でエージェントが作り、Terraform には、アドレスを含まない通知先の ID だけを変数で渡す

## 目的

停止した状態からでも、Slack に 3 秒以内に応答する。待機料金はかけない（最小のインスタンスは 0 のまま）。

いまは 1 つのアプリが全機能を持ち、受け口だけを使うときも約 1,150 個のファイルを読む。停止した状態からの応答は 4.75 秒で、3 秒を超える。`vivagain-invoice-agent`（AWS Lambda）と同じように、受け口だけの軽いサービスに分ける。

## 見込み

| 構成 | 読むファイル | 手元の読み込み | `dev` でのアプリの起動 |
|---|---|---|---|
| 今のアプリ | 1,154 | 557 ミリ秒 | 3.0〜4.4 秒 |
| Bolt・Firestore・Cloud Tasks のライブラリ | 974 | 384 ミリ秒 | 約 4 秒（Phase 4 のスライス 3・4 の版） |
| Express・Zod・pino | 248 | 103 ミリ秒 | 1.4〜2.0 秒（Phase 4 のスライス 2 までの版。7 回） |
| **`node:http`・Zod・pino（この計画）** | 124 | 81 ミリ秒 | 0.8〜1.5 秒（スライス 4 で測定） |

「`dev` でのアプリの起動」に、起動の確認（1 秒未満）と処理の時間が加わる。3 秒に収まる見込みだが、余裕は大きくない。スライス 4 で測ってから、Slack の向き先を切り替える。

## 構成

```text
Slack ─→ 受け口（vivastack-invoice-{env}-slack） ─→ Cloud Tasks ─→ 本体（vivastack-invoice-{env}-app）
          署名の検証・形とチャンネルの確認・投入            Firestore・Gemini・Drive・Sheets・Slack への投稿
```

- **受け口は 3 つだけ行う**：署名の検証、形とチャンネルの確認、Cloud Tasks への投入。Firestore・Slack・Drive は呼ばない。
- **軽くする**：`node:http` と `node:crypto` を使い、Bolt・Express・Google のライブラリを読み込まない。Cloud Tasks は REST API で呼び、トークンはメタデータサーバーから取る。
- **イメージは本体と同じものを使い、起動するファイルだけを変える**（`src/receiver.ts`）。ビルドと版の管理は 1 つのまま。
- **重複の防止**：タスクの名前に `event_id` を使う。同じ名前のタスクは Cloud Tasks が `ALREADY_EXISTS`（409）で断るので、成功として扱う。ほかの理由の 409 は失敗として 500 を返し、Slack の再送に任せる。同じ名前を断る期間（公式の資料では最長 24 時間）を過ぎた再送は、本体が Firestore で防ぐ（今の `claimPrepare`）。
- **権限を分ける**：アカウントを 2 つ足す。
  - `…-slack`：受け口の実行用。署名の鍵の読み取り、キューへの投入、`…-intake` の使用だけを許す。Drive・Gmail・顧客の情報には、直接は届かない。
  - `…-intake`：受け口のタスクの呼び出し用。本体は、このアカウントには `/internal/tasks/prepare` だけを許し、ほかの `/internal/*` は今の `…-tasks` だけに許す。受け口が乗っ取られても、Phase 5 の送信や Phase 6 の解除を呼べないようにするため。
  - 残るリスク：受け口が乗っ取られると、許可したチャンネルへの偽の依頼は作れる。プレビューまでしか進まず、送信には承認が要る。
- **ペイロードの変更の規則**：本体の検査は、知らない項目のある依頼を捨てる。項目を変えるときは、本体が新旧の両方を受ける PR を先に出し、受け口は次の PR で変える。戻すときは、受け口 → 本体の順にする。
- **実行中のプロジェクトの確認は、受け口では省く**：本体は起動のときに `GCP_PROJECT_ID` とメタデータを照合するが、受け口は起動を速くするため行わない。受け口が使う資源はキュー 1 つだけで、設定の検査がアカウントとプロジェクトの対応を確かめる。それでも食い違えば、別の環境のキューに権限がないので投入が失敗し（タスク 5 のテストで権限の範囲を固定する）、警告で気づく。
- Phase 5 の `/slack/interactions` は、最初から受け口に作る。

## 失敗したときの状態と再開

再開の方法は、どれも「もう一度メンションする」（新しい `event_id` になる）。

| 失敗 | 残る状態 | 気づく方法と再開 |
|---|---|---|
| 投入に失敗し、タスクがない | 500 と `slack.enqueue_failed` | Slack が再送する。すべて失敗したら、警告で気づいて再メンション |
| 時間切れになったが、タスクは作られていた | タスクあり、500 | 再送が `ALREADY_EXISTS` で 200 になる。処理は 1 回 |
| 本体が、再試行の上限（5 回かつ 20 分）まで失敗した | 本体のログだけ | 警告で気づいて再メンション |
| 受け口と本体の形が食い違い、本体が依頼を捨てた | `prepare.invalid_payload`（ERROR） | 警告で気づき、版をそろえて再メンション |
| 署名の鍵が食い違った | 401 と `slack.signature_rejected`（WARNING） | 切り替えのときは、Request URL の検証の失敗で分かる。その後は警告の対象にせず、依頼しても返事がないことで依頼した人が気づく。鍵を直して再メンション |
| デプロイで、本体だけが新しくなった | 新しい本体と古い受け口 | 上の規則を守っていれば動く。デプロイを再実行する |

## スライス

| # | 内容 | タスク | 見込み（本番コード） | Slack への影響 | ブランチ | Status | PR |
|---|---|---|---|---|---|---|---|
| 1 | 受け口のコードとテスト | 1〜4 | 約 750 行・13 ファイル（約 120 行は既存コードの移動） | なし | `feat/phase-8` | complete | #35 |
| 2 | 受け口のサービス・アカウント・権限・警告（infra） | 5・6 | 約 250 行・5 ファイル | なし | `feat/phase-8-s2` | complete | #37 |
| 3 | 本体の、アカウントごとの許可。両方のサービスへのデプロイ | 7・8 | 約 100 行・5 ファイル | なし | `feat/phase-8-s3` | complete | #38 |
| 4 | 停止した状態の測定と、Slack の向き先の切り替え、受入 | 9・10 | 約 5 行・1 ファイル | **切り替わる** | `feat/phase-8-s4` | complete | #41 |
| 5 | 本体から `/slack/events` と Bolt を外す（コードだけ） | 11 | 約 600 行の削除・約 9 ファイル | なし | `feat/phase-8-s5` | complete | #44 |
| 6 | 使わなくなった権限・環境変数・日中の呼び出しを外す。届けられなかったタスクを警告に足す（infra だけ） | 12 | 約 60 行・5 ファイル | なし | `feat/phase-8-s6` | in-progress | - |

- **切り替えの判断（スライス 4）**：停止した状態で、署名付きのメンションを受け口に直接送り、投入までの応答を 5 回以上測る。最大が 2.7 秒未満なら切り替える。毎回、`server.started` のログで、停止からの起動だったことを確かめる。`/health` の時間では判断しない（トークンの取得と、Cloud Tasks への最初の接続が入らないため）。
- **収まらなかったとき**：次の順に試し、そのつど測る。① Zod・pino を受け口から外すか、1 つのファイルにまとめる ② 日中の呼び出しの向き先を受け口に変える ③ 時間外の扱いを、料金と一緒にユーザーに諮る。
- **戻し方**：スライス 5 までは本体の `/slack/events` が残るので、Request URL を戻すだけで元に戻る。スライス 5 は、エラーと、本体の `/slack/events` への到着がないことを確かめてから**マージする**。はじめは切り替えから 1 日以上待つとしていたが、2026-12-25 にユーザーが約 4 時間に短縮した（`dev` に届くのはほぼテストの依頼だけで、待っても情報が増えにくいため。06:41 UTC までに、受け口は 6 件すべて 200、停止した状態からの応答は最大 2.4 秒、本体の `/slack/events` への到着と WARNING 以上のログは 0 件）。
- **人の作業**：Slack の管理画面で Request URL を変えること（1 回）。
- **了承が必要なこと**：スライス 2 と 6 の `terraform apply`。スライス 4 の測定で、署名の鍵を使うこと（表示せず、コマンドの中だけで使う）。

## タスク

| # | スライス | 内容 | 主なファイル | 検証 |
|---|---|---|---|---|
| 1 | 1 | 受け口と本体で共通の検査（`event_id`・メンション・署名のヘッダ・設定）を切り出す。本体の動作は変えない | `app/src/domain/{event-id,slack-mention}.ts`、`app/src/utils/slack-signature.ts`、`app/src/config/env.ts` | 既存のテストが、import の変更だけで通る |
| 2 | 1 | Cloud Tasks を REST で呼ぶクライアント。トークンは共有して使い回し、起動のときに先に取り始める | `app/src/services/tasks-rest.ts` | `tests/services/tasks-rest.test.ts` |
| 3 | 1 | 受け口のサーバー・設定・組み立て・エントリーポイント。読み込むファイルの数の上限（160）と、重いライブラリがないことを確かめる | `app/src/receiver/`、`app/src/config/receiver-env.ts`、`app/src/receiver.ts` | `tests/receiver/`、`tests/config/receiver-env.test.ts` |
| 4 | 1 | CI で、同じイメージが受け口として起動し、署名なしを 401 で断ることを確かめる | `.github/workflows/ci.yml` | CI の成功 |
| 5 | 2 | 受け口のサービスと 2 つのアカウント。設定は本体にならう（`invoker_iam_disabled`・`ingress`・`deletion_protection`・`cpu_idle`・最小 0・最大 2・CPU の増強・1 秒間隔の確認・秘密の値の権限への `depends_on`）。`SERVICE_URL` は本体の URL、秘密の値は `SLACK_SIGNING_SECRET` だけで、版は本体と同じ変数を使う。最初は見本のイメージなので `args` は書かず、`image` と同じく `ignore_changes` に入れる。デプロイ用アカウントには、このサービスだけの `run.developer` と、`…-slack` だけの `serviceAccountUser` を付ける。本体に `TASKS_INTAKE_SA_EMAIL` を足す（今の本体は読まない）。`infra/README.md` の 8（稼働中のイメージの確認・復旧）を 2 つのサービスに直す | `infra/modules/gcp-app/` | モジュールのテストで、受け口の環境変数と権限の一覧を固定する。`plan`、適用後の差分なし |
| 6 | 2 | 警告。料金を抑えるため、条件はログの一致の 1 つだけにする。1 つのフィルタで、両方のサービスの ERROR 以上のログと、Cloud Tasks（User-Agent が `Google-Cloud-Tasks`）からの `/internal/` 以下（今は `/internal/tasks/prepare` だけ）の 2xx 以外のリクエストログを対象にする。通知先は、ID の変数で受け取る（`google_monitoring_notification_channel` は、リソースも data も、アドレスが state に入るので使わない）。`plan` 用のロールに、警告の読み取りの権限を足す。通知先の作り方を `infra/README.md` に、手作業にすることを `AGENTS.md` の一覧に書く。再試行のたびに通知が続かないよう、通知の間隔に下限を付ける。署名の拒否（WARNING）は対象にしない。料金は、早くても 2027-09-01 から、1 環境で月 0.35 ドルの見込み（ログの一致の条件は、読み取った点の料金がかからない） | `infra/modules/gcp-app/` | モジュールのテストで、条件が 1 つであることを固定する。`dev` で、ERROR のログと `prepare` の 2xx 以外をそれぞれわざと起こし、どちらも通知が届くこと |
| 7 | 3 | 本体の OIDC の検査を、パスごとの許可アカウントにする。`/internal/tasks/prepare` は `…-tasks` と `…-intake`、ほかは `…-tasks` だけ | `app/src/utils/oidc-auth.ts`、`app/src/app.ts`、`app/src/config/env.ts`、`app/tests/helpers.ts`、`.github/workflows/ci.yml` | `…-intake` で `prepare` 以外を呼ぶと 403 |
| 8 | 3 | `deploy.yml` を「本体の更新 → 本体の版の確認 → 受け口の更新（`--args=node,src/receiver.ts`）→ 受け口の版の確認」にする。本体の確認に失敗したら、受け口に進まない。`infra/README.md` の 10 の失敗の表に、片方だけ更新された場合を足す | `.github/workflows/deploy.yml` | `deploy-dev.yml` の成功 |
| 9 | 4 | 停止した状態の測定（上の「切り替えの判断」） | レポート | 最大が 2.7 秒未満 |
| 10 | 4 | manifest と Slack の管理画面の Request URL を変え、受入の条件を `dev` で確かめる。保存の直前に受け口の `/health` を呼び、起動しておく | `slack/manifest.dev.yaml` | 受入の条件 |
| 11 | 5 | 本体から `/slack/events`・Bolt・`claimSlackEvent` などのリース・署名の鍵の設定を外す。Firestore の接続を閉じる処理は `eventStore` から移す。詳しくは下の「タスク 11 の詳細」 | `app/src/`・`app/tests/`・`app/package.json`・`ci.yml`・`infra/README.md`・`AGENTS.md` | 全テスト、`dev` での依頼 1 件 |
| 12 | 6 | 本体から、署名の鍵・キューへの投入・`…-tasks` の使用の権限と、不要な環境変数を外す（Phase 5 で本体が投入するなら、残す理由を書く）。3 秒に収まっていれば `keep_warm_schedule` を `null` にする。キューのログを有効にし、本体に届けられなかった試行（`cloud_tasks_queue` のこのキューの `attemptResponseLog.status` があり、`OK` でないもの。`!=` だけだと、この項目のないログにも一致しうる）を、警告の 1 つの条件に足す（スライス 2 のレビューの R1-5。条件の数は増やさない）。成功した試行では鳴らず、わざと失敗させると鳴ることを `dev` で確かめる。`infra/README.md` の 8-(a) の、日中の呼び出しの説明も直す | `infra/modules/gcp-app/`、`infra/envs/dev/` | `plan`、適用後の差分なし |

### タスク 11 の詳細

**外すもの**

- `app/src/handlers/slack-events.ts` と `app/src/services/tasks.ts`（ファイルごと）、それぞれのテスト
- `app/src/services/firestore.ts` の `EventStore`・`createEventStore`・`ClaimSlackEventResult` と、それだけが使う定数・関数。`EventStoreOptions` はほかのストアも使うので、残して `FirestoreStoreOptions` に改名する
- `app/src/index.ts` の結線。終了のときは `db.terminate()` を閉じる（今の `eventStore.close()` の代わり）
- `app/src/config/env.ts` の本体の `SLACK_SIGNING_SECRET` と `CLOUD_TASKS_QUEUE`。受け口（`config/receiver-env.ts`）には残す。キューの設定は、はじめ「残すもの」に入れていたが、レビューで外すほうに直した（R1-2。Phase 5 が使うのは送信専用の `CLOUD_TASKS_SEND_QUEUE` で、必須のまま残すと、スライス 6 で環境変数を外したときに本体が起動しない）
- `app/package.json` の `@slack/bolt` と `@google-cloud/tasks`（`pnpm-lock.yaml` も `pnpm remove` で更新する。ほかの依存の版は動かさない）
- `app/.env.example` と `ci.yml` の、本体の起動の `SLACK_SIGNING_SECRET` と `CLOUD_TASKS_QUEUE`（受け口の起動のほうは残す）

**残すもの**

- `claimPrepare`・`postAttempted` と、`slack_events` コレクション（プレビューの二重投稿を防ぐ）。古い入口が作った `status` などの項目がある文書も、`claimPrepare` が今と同じに扱う
- `GCP_REGION`・`SERVICE_URL`・`TASKS_INVOKER_SA_EMAIL` の設定（Phase 5 の投入と、`/internal` の認証が使う）
- `createApp` の `addRoutes`（Phase 5 のルートの追加で使う。`/internal` の既定拒否のテストもこれを使う）
- `infra/` の Terraform（権限と環境変数はスライス 6）。本体に残る `SLACK_SIGNING_SECRET`・`CLOUD_TASKS_QUEUE` の環境変数は、本体が読まないだけで害はない

**テスト（先に書く）**

- `SLACK_SIGNING_SECRET` がなくても、本体の設定を読み込める。受け口では、ないと `ConfigError` になる
- 本体のエントリーポイントが読み込むファイルに、`@slack/bolt` と `@google-cloud/tasks` がない（`tests/receiver/startup.test.ts` のやり方にならう）
- 実際に起動した本体の `POST /slack/events` が 404 を返す。SIGTERM で終わる（既存のテストがあれば、それに足す）
- 消すテストのうち、`parseAppMentionEvent`・署名のヘッダ・投入のように、受け口でも要る振る舞いが、受け口か `domain` のテストで確かめられていることを、消す前に突き合わせる。なければ、そちらへ移す

**文書**

- `infra/README.md` の 7 の「本体に戻すとき」：Request URL を戻すだけでは戻らないと直す。戻す順は、スライス 6 の revert の適用（適用した後だけ）→ スライス 5 の revert のデプロイ → Request URL
- `infra/README.md` の 10 の、`…-intake` の許可の revert の説明：同じ前提に直す
- スライス 6 への引き継ぎ：本体から外す環境変数は `SLACK_SIGNING_SECRET` と `CLOUD_TASKS_QUEUE` の 2 つで、`GCP_REGION` は残す。`infra/modules/gcp-app/tests/module.tftest.hcl` の「The app still verifies Slack signatures…」の検査を反転する。スライス 5 が `dev` にデプロイされてから適用する
- `AGENTS.md` の「Slack の受け口は Slack Bolt（`ExpressReceiver`）」：受け口は `node:http` の小さいサービス（`app/src/receiver.ts`）と直す

## Validation Commands

```bash
cd app && pnpm check                                            # スライス 1・3・5
docker build -t viva app && docker run --rm viva node src/receiver.ts   # 設定なしでは config.invalid で終わる
terraform fmt -check -recursive infra && terraform -chdir=infra/modules/gcp-app test   # スライス 2・6
yamllint . && markdownlint-cli2 "**/*.md" "#**/node_modules"    # すべて
```

## NOT Building

- `/slack/interactions`（Phase 5 で、受け口に作る）
- 本体を非公開にすること（`invoker_iam_disabled` をやめる）。スライス 5 の後は公開する理由がなくなるので、Phase 7 の開始の条件にする
- 受け口だけの小さいイメージ（読むファイルの数は変わらず、効果が見込めないため）
- `prod` への配備（Phase 7）

## 受入の条件

`dev` で確かめるもの：

- 停止した状態で投稿し、Slack への応答が 3 回とも 3 秒未満で、再送がない
- 署名なし・不正な署名・5 分を超えた時刻は 401。許可外のチャンネルは、投入せずに 200
- 依頼からプレビューまでが、今と同じ内容で 1 つだけ出る
- 失敗の警告が、通知先に届く
- ログに、依頼文・署名・トークンが出ない（NFR-06）

自動テストで確かめるもの（`dev` では起こしにくい）：

- 投入の失敗は 500、同じ `event_id` の 2 回目は 200、`ALREADY_EXISTS` でない 409 は 500
- 受け口が作るタスクを、本体の検査がそのまま受け付ける

## リスク

| リスク | 対応 |
|---|---|
| 受け口も 3 秒に収まらない | スライス 4 で、切り替える前に分かる。上の「収まらなかったとき」の順に試す |
| 受け口が起動した後、本体の起動も待つので、プレビューが遅くなる | 応答は先に返るので、エラーにはならない。プレビューまでの時間（今は約 8 秒）をスライス 4 で測る |
| 署名の検証を自分で書くことになる | 今の Bolt と同じ条件のテストを先に書き、比較は `timingSafeEqual` を使う。`security-reviewer` のレビューを通す |
| 将来の変更で受け口が重くなる | 読み込むファイルの数の上限を、テストで確かめる |
| 依頼文が、タスクの本文としてキューに最長で約 20 分残る | 今と同じ。ログには出ないので NFR-06 の対象外 |

## 計画のレビュー（2026-12-24）

`architect` と `security-reviewer` が 1 回ずつ行った。CRITICAL 0 / HIGH 8 / MEDIUM 11 / LOW 6。重なる指摘はまとめた。

| ID | 重大度 | 指摘 | 判断 | 反映 |
|---|---|---|---|---|
| P-1 | HIGH | 受け口が `…-tasks` を使うと、乗っ取られたときに本体の `/internal/*` をすべて呼べる。Phase 5 の後は、承認を飛ばした送信につながる | 直す | `…-intake` を足し、本体でパスごとに許可する（タスク 5・7） |
| P-2 | HIGH | 受け口が 200 を返した後の失敗や、投入の失敗が続いたときに、だれも気づけない（2 件をまとめた） | 直す | 「失敗したときの状態と再開」を足し、警告を切り替えの前に入れる（タスク 6） |
| P-3 | HIGH | 受け口と本体の形が食い違うと、依頼が 200 で捨てられる | 直す | ペイロードの変更の規則、警告の対象 |
| P-4 | HIGH | 初回の適用で、見本のイメージに `args` を渡すと起動に失敗しうる | 直す | `args` は `deploy.yml` が渡す（タスク 5・8） |
| P-5 | HIGH | デプロイ用アカウントに、受け口のアカウントの `serviceAccountUser` が要る | 直す | タスク 5 |
| P-6 | HIGH | `/health` の時間では、3 秒に収まるかを判断できない | 直す | 投入までを 5 回以上測り、最大値で判断する。トークンを先に取る（タスク 2・9） |
| P-7 | HIGH | 切り替えと古い受け口の削除を 1 つの PR にすると、戻せなくなる | 直す | スライス 4〜6 に分けた |
| P-8 | MEDIUM | 3 秒に収まらないときの次の手が弱い | 直す | 「収まらなかったとき」 |
| P-9 | MEDIUM | `infra/README.md` の更新がどのスライスにもない | 直す | タスク 5・8 |
| P-10 | MEDIUM | `deploy.yml` の途中で失敗したときの動きが決まっていない | 直す | タスク 8 |
| P-11 | MEDIUM | 受け口のサービスの設定と、デプロイ用の権限の範囲が書かれていない | 直す | タスク 5 |
| P-12 | MEDIUM | 本体に、署名の鍵などの不要な権限が残る | 直す | タスク 11・12 |
| P-13 | MEDIUM | 本体を非公開にする時期が決まっていない | 直す | NOT Building と PRD の Phase 7 |
| P-14 | MEDIUM | 本体に届く前に打ち切られたタスクは、再送が 409 で「成功」になり、消える | 直す | 警告で気づく（タスク 6）。再開は再メンション |
| P-15 | LOW | 接続を閉じる処理、受入の条件の分け方、URL の検証の時間切れ、上限のテスト、秘密の値の範囲の固定、キューに残る依頼文 | 直す | タスク 3・5・10・11、受入の条件、リスク |

レビューの後の変更（2026-12-24、ユーザーの判断）：警告の条件を 3 つから 1 つにまとめ、署名の拒否を対象から外した（タスク 6）。条件ごとに料金がかかるためである。外からの探りには、警告では気づけない。

スライス 2 の GATE 1 での変更（2026-12-24、ユーザーの判断）：`prepare` の 2xx 以外を、Cloud Tasks からの呼び出しに絞った（タスク 6）。URL は公開されていて、外から叩かれるだけで警告が鳴るためである（過去 7 日の 2xx 以外 6 件は、すべて `curl` への 401。Cloud Tasks からの 19 件はすべて 200）。User-Agent は偽装できるので、わざと鳴らすことまでは防げない。通知は 30 分に 1 回・1 日 20 件までなので、偽の呼び出しを続けられると、本物の失敗の通知が埋もれるか、出なくなる。レビューの指摘（R1-4・R2-2）で、対象のパスを `prepare` だけから `/internal/` 以下に広げた。

確かめて問題がなかったこと：切り替えの途中に新旧の両方へ届いても、同じキューと同じタスク名なので二重にならない。`plan` 用のアカウントは、受け口のサービスだけなら権限の追加が要らない（警告のリソースを足すときは要る）。
