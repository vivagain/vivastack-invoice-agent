# レビュー記録: インフラとデプロイ（phase 3）

- 計画: docs/PRPs/plans/completed/phase-3-infra-deploy.plan.md
- レポート: docs/PRPs/reports/phase-3-infra-deploy-report.md
- ブランチ: feat/phase-3-s2
- スライス: 2 / 3

## 1 回目（2026-12-23）

- 対象: 未 commit の全変更（本番コード 353 行・13 ファイル）。タスクごとのチェックポイントはレポートのスライス 2 の節
- レビュー役: code-reviewer（sonnet）、typescript-reviewer（sonnet）、security-reviewer（sonnet）
- 件数: CRITICAL 0 / HIGH 0 / MEDIUM 6 / LOW 14
- 修正前: 9156f98e3bdad116e006b5ec34455acbd2f15b7e（この行を書く前の tree）
- スライス 1 の記録の R1-6 は、このスライスの実装で直した（typescript-reviewer と security-reviewer が、`prod` で変数があるのに空なら起動しないことを確かめた）。

| ID | 重大度 | 場所 | 指摘 | 修正案 | 判断 | 状態 | 対応 |
|---|---|---|---|---|---|---|---|
| R1-1 | MEDIUM | `.github/workflows/ci.yml:95`、`infra/README.md:470-474`・`:519` | スライス 1 の R2-1・R2-3・R2-4 をスライス 2 で直すことにしていたが、直っておらず、レポートにも書かれていない（code-reviewer） | ① `-rlE`（ファイル名だけを出す）、対象に `bootstrap`、`*.tf.json`、`google_secret_manager_regional_secret_version`、`--exclude-dir=.terraform` ② ブロック 3 を、ブロック 2 と同じく取得の成功と非空を確かめる形にする ③ コンマで分けた後、各要素の前後の空白だけを除く | 直す | fixed | ci.yml：`-rlE`・`--exclude-dir=.terraform`・`*.tf`/`*.tf.json`・`bootstrap modules envs`・regional の版も当たる形に。README 8-(c) ブロック 3：取得の成功と非空を確かめる形に。README 9：コンマで分けて各要素の前後の空白だけを除き、内部の空白・空の要素は拒否、保存は整えた要素のコンマ連結 |
| R1-2 | MEDIUM | `infra/envs/prod/main.tf:49` | `allowed_recipients_version = null` に理由がなく、Phase 7 で版を入れても直し忘れると、`prod` が制限なしのまま黙って動く（security-reviewer） | モジュールに明示の変数を足す、起動のログを WARNING にする、など | 直す：モジュール（適用済み）は変えない。`envs/prod` に、既定値のない変数 `allowed_recipients_version` を置き、Phase 7 で制限なし（`null`）か版の番号かを必ず書かせる。説明に「`null` は制限なし」と書く。README の 9 に `prod` の場合を足す | fixed | `infra/envs/prod/main.tf`：既定値のない変数 `allowed_recipients_version`（null 可）を置いて渡した。README 9 に `prod` の場合を追記。未指定で `plan` が止まることをスクラッチで確認 |
| R1-3 | MEDIUM | `.github/workflows/terraform-plan.yml:56-61` | `plan` の差分に Cloud Run の `creator`・`last_modifier`（人のメールアドレス）が出ると、ログと要約に残り、閲覧だけの人にも見える（security-reviewer。推測。code-reviewer も LOW で同じ指摘） | `tee` の前に、該当の行の値を伏せる | 直す | fixed | `terraform-plan.yml`：`tee` の前に `sed` で `creator`・`last_modifier` の値を `(hidden)` にし、理由をコメントに書いた。偽の出力で追加・変更・削除と終了コード 1・2 の伝わりを確認 |
| R1-4 | MEDIUM | `infra/README.md` の 10、`.github/workflows/deploy-dev.yml:19` | 前の版に戻すときも `check` の全体が動き、アプリと関係のない失敗で戻せなくなる（code-reviewer） | README に手順を書く、`check` を絞る、など | 直す（README だけ）：「迂回の道がない」は誤り。GitHub の公式の文書では、特定のジョブだけを再実行でき、動くのはそのジョブとそれに依存するジョブだけである。戻すときは、前に成功した実行の `deploy` のジョブだけを再実行する、と書く（元の実行から 30 日以内。`deploy.yml` は元の実行のときの版が使われる。実機では未確認） | fixed | README 10：前に成功した実行の `deploy` のジョブだけを再実行する手順（`check` は動かない・30 日以内・実機では未確認）に直し、表も合わせた |
| R1-5 | MEDIUM | `app/Dockerfile:8-9` | `APP_VERSION` の `ENV` が `COPY` より前にあり、commit ごとに後ろの層のキャッシュが効かない（typescript-reviewer） | 最後の `COPY` の後に移す | 直さない：GitHub のランナーは毎回新しく、層のキャッシュを持ち越していない。後ろの層は `COPY` だけで、手元でも影響は小さい | open | |
| R1-6 | MEDIUM | `app/src/config/env.ts:58-64` | 表示だけに使う `APP_VERSION` の形が誤っていると、アプリが起動しない（typescript-reviewer） | 理由をコメントに書くか、`unknown` に落とす | 直さない：計画の決定どおり。誤った値は、`deploy.yml` が渡す引数の誤りであり、起動に失敗すれば前の版が応答し続ける。黙って `unknown` にすると、原因が見えにくくなる | open | |
| R1-7 | LOW | `.github/workflows/deploy-prod.yml:23-25` | `confirm` を間違えると、全ジョブが skip され、実行が成功に見える（security-reviewer・code-reviewer） | 不一致なら失敗する最初のジョブを置く | 直す | fixed | `deploy-prod.yml`：`confirm` が `prod` でなければ失敗する最初のジョブを置き、`check` はそれを `needs` にした（`if` は外した） |
| R1-8 | LOW | `.github/workflows/deploy-prod.yml:18-20` | グループが ref ごとなので、2 つのタグが並んで走り、古い版で終わりうる（security-reviewer・code-reviewer） | グループを環境ごとに固定する | 直さない：計画の P-14 の判断のとおり、README の 10 で扱う。`prod` を使い始める Phase 7 で見直す | open | |
| R1-9 | LOW | `app/tests/config/env.test.ts:34-47` | SHA の形の境界（39 桁・41 桁・大文字・短い SHA）を確かめていない（typescript-reviewer） | `test.each` で拒否を確かめる | 直す | fixed | `env.test.ts`：`APP_VERSION` の拒否を `test.each`（メール・短い SHA・39 桁・41 桁・大文字の 40 桁）にした |
| R1-10 | LOW | `app/tests/startup.test.ts:84-85` | `status` より先に本文を JSON として読むので、500 のとき原因が分かりにくい（typescript-reviewer） | `status` を先に確かめる | 直す | fixed | `startup.test.ts`：`/health` の `status` を本文より先に確かめる |
| R1-11 | LOW | `app/tests/startup.test.ts:58-66` | 新しい `prod` のテストが、値が出力に出ないことを確かめていない。`_unset` が未使用（typescript-reviewer） | 値を入れて確かめる | 直さない：値が空なので、出る値がない。アドレスを含む誤った値が出ないことは、隣の既存のテストが確かめている | open | |
| R1-12 | LOW | `docs/PRPs/prds/vivastack-invoice.prd.md` の変更の表 | `terraform plan` を `ci.yml` でなく別のワークフローにしたことが、変更の表にない（code-reviewer） | 変更 29 として足す | 直す | fixed | PRD の変更の表に 29 を足した |
| R1-13 | LOW | `infra/README.md` の 8-(e) | 最初のマージでは、main の `plan` と最初のデプロイが同時に動き、`plan` の結果が当てにならない（code-reviewer。推測） | デプロイの成功の後に再実行した結果で判断する、と書く | 直す | fixed | README 8-(e) に、main へのマージで `plan` とデプロイが同時に動くことがあり、デプロイの成功の後に再実行した結果で判断する、と足した |
| R1-14 | LOW | `infra/README.md` の 10「信頼の境界」 | main に書き込める人は、アプリのサービスアカウントで任意のコードを動かせるので、アプリが読める秘密の値にも届く。それが書かれていない（security-reviewer） | 1 行足す | 直す | fixed | README 10「信頼の境界」に、main に書き込める人はアプリのサービスアカウントで任意のコードを動かせ、秘密の値にも届く、と足した |
| R1-15 | LOW | `.github/workflows/deploy.yml`、`terraform-plan.yml` | シェルと、Terraform との名前の対応を守るテストがない（code-reviewer） | `ci.yml` で名前の対応を調べる | 直さない：名前がずれると、認証か更新が失敗して止まり、前の版が応答し続ける（黙って進まない） | open | |
| R1-16 | LOW | `infra/envs/prod/main.tf:38` | `prod` の承認者に `*` を置ける（security-reviewer） | `validation` で拒否する | 直さない：PRD が、明示すれば `*` を認めている（計画の P-12 の判断） | open | |
| R1-17 | LOW | `infra/envs/prod/main.tf:12-14` | state の prefix が `dev` と同じで、`dev` のバケットを渡すと `dev` の state に当たる（security-reviewer） | prefix を変える、バケット名を確かめる | 直さない：`plan` 用の権限も `app/` を前提にしている。Phase 7 の手順で、バケット名と、`plan` が追加だけであることを確かめる（引き継ぎ） | open | |
| R1-18 | LOW | `infra/modules/gcp-app/github.tf:27` | `prod` の差分を自動で検知しない。`dev` も infra の変更のときだけ（security-reviewer） | 定期実行を決める | 直さない：Phase 7 で決める（引き継ぎ） | open | |
| R1-19 | LOW | `app/src/app.ts:32` | `createApp` の引数が位置で渡され、増えると取り違えうる（typescript-reviewer） | オブジェクトで受け取る | 直さない：いまは 3 つで、型も異なる。Phase 4 で増えるときに見直す | open | |
| R1-20 | LOW | `app/src/app.ts:34-36` | `/health` が認証なしで commit の SHA を返す（typescript-reviewer・security-reviewer） | 方針を明記する | 直さない：計画の P-20 で判断済み | open | |

## 2 回目（2026-12-23）

- 対象: 1 回目の後の修正の差分（`git diff 9156f98e3bdad116e006b5ec34455acbd2f15b7e 72adb4911a7590f00c978d3ee29334391bc6004f`）と、1 回目に直すとした指摘
- レビュー役: code-reviewer（sonnet）、typescript-reviewer（sonnet）、security-reviewer（sonnet）
- 件数: CRITICAL 0 / HIGH 0 / MEDIUM 0 / LOW 5。1 回目に直すとした 10 件は、すべて直ったと確かめられた。「直さない」とした判断の根拠に、誤りの指摘はなかった
- 修正: LOW は文書だけなので、メインのセッションが直した（コードとワークフローは変えていない）

| ID | 重大度 | 場所 | 指摘 | 修正案 | 判断 | 状態 | 対応 |
|---|---|---|---|---|---|---|---|
| R2-1 | LOW | `infra/README.md:593` | 戻す手順に、`--job` に渡す ID の取り方がない（code-reviewer） | `gh run view` の書き方を足す | 直す | fixed | ID の取り方と、URL の番号では 404 になることを書いた |
| R2-2 | LOW | `infra/README.md:593` | 再実行で使われる `deploy.yml` の版を断定している（code-reviewer。推測） | 断定を弱める | 直さない：公式の文書に、特定のジョブの再実行では最初の実行と同じ commit の再利用ワークフローが使われる、とある | open | |
| R2-3 | LOW | レポートのスライス 2 の節 | 本番コードの行数とファイル数が実際と合わない（code-reviewer） | 数え直す | 直す | fixed | 修正の前は 353 行・13 ファイル、後は 383 行・13 ファイルに直した |
| R2-4 | LOW | `infra/README.md` の 9 | 宛先の入力の形の検査がアプリ（`z.email()`）より緩く、`a@b.c` などを保存できる。起動に失敗して、デプロイの後に気づく（security-reviewer） | 末尾を 2 文字以上の英字にする | 直す | fixed | 末尾を `[A-Za-z]{2,}` にした。手順の本文を取り出し、偽の `gcloud` で確かめた |
| R2-5 | LOW | `.github/workflows/terraform-plan.yml`、`infra/README.md` の 8-(a) | 標準エラー出力は伏せる対象でない（推測。実例はない）。また、「読めるのは書き込める人だけ」という説明が、ログには当てはまらない（security-reviewer） | 説明を揃える | 直す（説明だけ）：標準エラー出力にアドレスが出る例は見つかっていない | fixed | 8-(a) に、ログと要約では伏せることを書いた |
