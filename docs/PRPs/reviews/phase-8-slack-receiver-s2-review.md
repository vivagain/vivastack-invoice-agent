# レビュー記録: Slack の受け口の分離（phase 8）スライス 2

- 計画: docs/PRPs/plans/completed/phase-8-slack-receiver.plan.md
- レポート: docs/PRPs/reports/phase-8-slack-receiver-report.md
- ブランチ: feat/phase-8-s2
- スライス: 2 / 6

## 1 回目（2026-12-24）

- 対象: 未 commit の全変更（14 ファイル、本番コード約 268 行・9 ファイル）。チェックポイントはレポートのスライス 2 の節
- レビュー役: code-reviewer（sonnet）、security-reviewer（sonnet）
- 件数: CRITICAL 0 / HIGH 1 / MEDIUM 5 / LOW 7（重複をまとめた後）
- 修正前: `68430bdbfa5586abea0c5199327a7fb4d7a59087`（このファイルを足す前）
- 判断の前に確かめた公式の資料（Cloud Logging の「Monitor your logs」と「Configure log-based alerting policies」）: 警告が開いたままでも、通知の間隔を過ぎた後に一致すれば通知が出る。通知は、警告の設定ごとに 1 日 20 件まで

| ID | 重大度 | 場所 | 指摘 | 修正案 | 判断 | 状態 | 対応 |
|---|---|---|---|---|---|---|---|
| R1-1 | HIGH | `infra/envs/prod/main.tf:84` | （code）必須の変数 `alert_notification_channel` を `prod` が渡していないので、CI の `validate` が落ちる | `prod` に、既定値のない変数を足して渡す。先頭のコメントの変数の数も直す | 直す | fixed | `infra/envs/prod/main.tf` に既定値のない `alert_notification_channel` を足してモジュールに渡し、先頭のコメントを eleven に直した。`infra/README.md` 9-3 に、`prod.tfvars` に書くことを追記。4 つの `validate` 合格 |
| R1-2 | MEDIUM | `infra/modules/gcp-app/tests/module.tftest.hcl` | （code）アカウントのメールを差し替えているため、`account_id` が受け口の設定の検査（`receiver-env.ts`）とずれても、テストが通る。受け口は起動しなくなる | `intake`・`slack` の `account_id` を assert する | 直す | fixed | `tests/module.tftest.hcl` に `dev_service_account_ids` を足し、`intake`・`slack` の `account_id` を assert した |
| R1-3 | MEDIUM | `infra/modules/gcp-app/alert.tf` | （security・code）`auto_close` がなく、警告が開いている最長 7 日の間、次の失敗が通知されない恐れ | `auto_close` を 1800 秒にする | 直さない：誤指摘（公式の資料に、開いたままでも、間隔を過ぎた後の一致で通知が出るとある。実機での 2 通目の確認を、適用の後に行う） | open | |
| R1-4 | MEDIUM | `infra/modules/gcp-app/alert.tf` | （security）2 つ目の組が `/internal/tasks/prepare` だけなので、乗っ取られた受け口が `prepare` 以外を試した 403 や、Phase 5・6 のタスクの 4xx に気づけない | `requestUrl` を `/internal/tasks/` に広げる | 直す（今あるパスは `prepare` だけなので、今の動きは変わらない。計画のタスク 6 も直す） | fixed | `alert.tf` の `requestUrl` を `/internal/tasks/` に広げ、コメントも直した。先にテストの期待値を変えて RED（`dev_alert_policy` 失敗）を確かめ、GREEN。説明文の `/internal/tasks/` も合わせた |
| R1-5 | MEDIUM | `infra/modules/gcp-app/main.tf`（キュー） | （security）Cloud Tasks が OIDC のトークンを作れないなどで、本体に届かなかった失敗は、Cloud Run のログに出ず、警告に出ない | キューのログを有効にして、条件に足す | 直さない：キューのログに失敗が ERROR で出るかが、公式の資料に書かれていない。確かめずに足すと、効かない条件になりうる。設定の誤りなら全件が失敗するので、切り替えの前（スライス 4）の測定で分かる。スライス 4 で、キューのログの中身を確かめて決める | open | |
| R1-6 | MEDIUM | `infra/modules/gcp-app/receiver.tf` | （security）公開のサービスが 2 つになり、大量に呼ばれたときの料金の上限が増える | 請求先アカウントに予算の警告を付ける | 直さない：本体と同じ設計で、上限は最大 2 インスタンスと 30 秒で抑えてある。予算の警告は請求先アカウントの設定なので、ユーザーに示す | open | |
| R1-7 | LOW | `infra/README.md` 8-(f) | （security・code）エージェントが作るときの手順がない。`umask`・`trap` が対話のシェルに残る。わざと失敗を起こす方法がない | 手順を足し、サブシェルで囲む | 直す | fixed | `infra/README.md` 8-(f)：ブロックを `( … )` で囲み、エージェント向けの作り方を足し、手順 3 に 2 つの組を起こす方法（`[承認]`・30 分以上あける・未実行）を書いた |
| R1-8 | LOW | `infra/README.md` 8-(c) | （code）見本のイメージの間、受け口の `/health` は JSON でなく HTML を返す | そのことを書く | 直す | fixed | `infra/README.md` 8-(c) の手順 3 の後に、見本のイメージの間は `/health` が HTML を返すと書いた |
| R1-9 | LOW | `infra/modules/gcp-app/alert.tf` | （security）`userAgent` の完全一致は、版などが足されると黙って一致しなくなる | 部分一致にする | 直す | fixed | `alert.tf` の `userAgent` を部分一致（`:`）にし、テストの期待値も合わせた |
| R1-10 | LOW | `infra/modules/gcp-app/alert.tf` | （メイン）通知は 30 分に 1 回・1 日 20 件までで、間の別の失敗は通知されない。説明文が、それを踏まえた確かめ方になっていない | 説明文に上限と、前の通知からの間のログも見ることを書く。「失敗しました」は、再試行で成功することもあると分かるようにする | 直す | fixed | `alert.tf` の `documentation`：1 日 20 件の上限、前の通知からのログも見ること、再試行で成功していることもあることを書き、件名を「失敗した可能性があります」にした。テストで上限と「前の通知」の語を確かめる |
| R1-11 | LOW | `infra/modules/gcp-app/identities.tf` | （security）受け口が本体と同じキューに投入できるので、Phase 5・6 のタスク名が予想できると、先に同じ名前を作って処理を潰せる | キューを分けるか、タスク名に推測できない値を入れる | 直さない：今は `prepare` だけ。Phase 5 の計画で決める（引き継ぎに書く） | open | |
| R1-12 | LOW | `infra/modules/gcp-app/tests/module.tftest.hcl` | （code）受け口のアカウントに、ほかの権限が足されても検出できない | 全件から数える | 直さない：既存のアカウントのテストも同じ作り | open | |
| R1-13 | LOW | `infra/modules/gcp-app/identities.tf` | （security）署名の鍵を 2 つのサービスが持つ。受け口が乗っ取られると、Phase 5 の承認を偽造できる | 承認を本体が確かめ直す | 直さない：PRD の Phase 5 で決めることに書いてある。スライス 5・6 で本体から鍵を外す | open | |

## 2 回目（2026-12-24）

- 対象: 1 回目の後の修正の差分（`git diff b569ac1076079777595298fd6f8810978d39471f 92c99ac3cc0affbad0b41a89d77f4dd6a37a3b7d`）と、1 回目の指摘
- レビュー役: code-reviewer（sonnet）、security-reviewer（sonnet）
- 件数: CRITICAL 0 / HIGH 0 / MEDIUM 3 / LOW 5
- 1 回目に `直す` とした R1-1・2・4・7・8・9・10 は、すべて直ったと確認された。`直さない` の理由にも、事実の誤りはなかった
- 修正前: `92c99ac3cc0affbad0b41a89d77f4dd6a37a3b7d`
- 修正: メインのセッション（警告のパス 1 か所と、そのテスト・コメント・文書だけの小さい直しのため）。CRITICAL・HIGH がないので 3 回目のレビューは行わず、メインのセッションがテストと差分で確かめた

| ID | 重大度 | 場所 | 指摘 | 修正案 | 判断 | 状態 | 対応 |
|---|---|---|---|---|---|---|---|
| R2-1 | MEDIUM | `infra/modules/gcp-app/alert.tf` | （security）User-Agent を偽って 30 分ごとに呼ぶだけで、通知の上限（30 分に 1 回・1 日 20 件）を使い切り、本物の失敗の通知を隠せる | 受け入れて書く、401 を除く、または別の条件にする | 直さない：401 を除くと、トークンを付けられない失敗が見えなくなる。別の条件は料金がかかる。限界を `alert.tf` と計画に書き、GATE 2 でユーザーに示す | open | |
| R2-2 | MEDIUM | `infra/modules/gcp-app/alert.tf` | （security）`/internal/tasks/` だけだと、乗っ取られた受け口が Phase 6 の `/internal/cron/…` を試した 403 に気づけない | `/internal/` に広げる | 直す | fixed | `/internal/` に広げた。テストの期待値を先に変えて RED（`dev_alert_policy`）を確かめ、GREEN。説明文・計画も合わせた |
| R2-3 | MEDIUM | `infra/README.md` 8-(f) | （code）`prod` の通知先の作り方がない | 読み替えを書く | 直す | fixed | プロジェクト ID・`displayName` の読み替えと、ID を `prod.tfvars` に書くことを足した |
| R2-4 | LOW | `infra/README.md` 8-(f) | （code）本文のない POST は、411 で断られることがある（推測） | `--data ''` を付ける | 直す | fixed | 付けた |
| R2-5 | LOW | `infra/README.md` 8-(f) | （security）アクセストークンが `curl` の引数に出る | ファイル記述子で渡す | 直す | fixed | `-H @<(printf …)` にした |
| R2-6 | LOW | `infra/README.md` 8-(f) | （security）エージェントが作るときの手順が具体的でない | コマンドの形と、してはいけないことを書く | 直す | fixed | 書いた |
| R2-7 | LOW | `infra/README.md` 8-(f) | （security）わざと起こす確認も、1 日の上限を使う | 書く | 直す | fixed | 書いた |
| R2-8 | LOW | `infra/modules/gcp-app/tests/module.tftest.hcl` | （code）`account_id` のテストは `dev` の値だけを見る | `prod` の値も通す | 直さない：同じ式から作る。Phase 7 で足す | open | |
