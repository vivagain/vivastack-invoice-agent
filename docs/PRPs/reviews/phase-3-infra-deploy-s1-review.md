# レビュー記録: インフラとデプロイ（phase 3）

- 計画: docs/PRPs/plans/completed/phase-3-infra-deploy.plan.md
- レポート: docs/PRPs/reports/phase-3-infra-deploy-report.md
- ブランチ: feat/phase-3
- スライス: 1 / 3

## 1 回目（2026-12-23）

- 対象: 未 commit の全変更（本番コード 568 行・12 ファイル）。タスクごとのチェックポイントはレポートのスライス 1 の節
- レビュー役: code-reviewer（sonnet）、security-reviewer（sonnet）
- 件数: CRITICAL 0 / HIGH 0 / MEDIUM 6 / LOW 9（重複をまとめた後）
- 修正前: `132173d73d329ff32697cf02a377f8f340d7e91b`

| ID | 重大度 | 場所 | 指摘 | 修正案 | 判断 | 状態 | 対応 |
|---|---|---|---|---|---|---|---|
| R1-1 | MEDIUM | `infra/modules/gcp-app/service.tf:1`、`infra/README.md:371`、計画の D8・Acceptance Criteria | Cloud Run の `creator`・`last_modifier` は、作成・更新した人のメールアドレスを state に残す。「人のメールアドレスを state に入れない」という不変条件が、最初の適用で成り立たなくなる | 例外として明記し、受入基準の文言を合わせる | 直す（文書とコメント。読める人はリポジトリに書き込める人だけで、同じアドレスは `projects.getIamPolicy` でも見えるため、例外とする。Slack のユーザー ID は入れてよいと書く） | fixed | README 8-(a)・`plan-access.tf` のコメント・計画の D8・受入基準・計画の README の写しを、「自分で書く設定には入れない。例外は provider が記録する `creator`・`last_modifier`」に直し、例外の理由と Slack のユーザー ID を書いた |
| R1-2 | MEDIUM | `infra/README.md:436-443`、計画の 8-(c) の写し | 2 つ目のブロックに `running_image` の定義と `cd` がない。別のシェルでは適用が黙って飛ばされ、`rm` で了承済みの plan だけが消える | ブロックごとに `cd` と関数の定義を書き、適用しなかったときに表示する。`rm` は適用が成功したときだけにする | 直す | fixed | README 8-(c) の 3 つのブロックに、それぞれ `cd`・`running_image` の定義を書いた。イメージが違う・取れない・`app.tfplan` がないときは、適用せずに表示する。`rm -f app.tfplan` は適用が成功したときだけ。適用の後の照合も、違うときに表示する。計画の写しも同じ |
| R1-3 | MEDIUM | `infra/modules/gcp-app/tests/module.tftest.hcl:79-112` | 設定を誤っても通るテストがある（state の読み取り範囲、秘密の値の参照先、ロール、公開、probe、キューの上限など。17 通りの変更で確認） | 守りたい設定の assert を足す | 直す | fixed | `tests/module.tftest.hcl` に `dev_roles`・`dev_plan_access_is_narrow` を足し、`dev_service_settings` に 4 つの assert を足した（state の読み取り範囲・秘密の値の参照先・公開・probe・上限・キュー・3 つのロール）。19 通りの誤った設定へ一時的に変えて失敗することを確かめ、戻した |
| R1-4 | MEDIUM | `infra/README.md:396-397`・`:444-451`・`:390-394` | 初回の適用の復旧に抜けがある。1 回目のやり直しに `-target` が要ること、`untaint` の後に差分が出ないときの扱い、`/health` の最終確認がない | 3 点を書き足す | 直す | fixed | README 8-(b) に、1 回目のやり直しは同じ `-target` を付けること、初回の最後の `/health` が 200 の確認を足した。8-(d) に、`untaint` の後に差分がないときは Ready を `gcloud run services describe` で確かめ、Ready でなければ止めて調べる（手で変えない）と書いた。計画の写しも同じ |
| R1-5 | MEDIUM | `infra/modules/gcp-app/plan-access.tf:57-58`、`.github/workflows/ci.yml` | 「state に秘密の値を入れない」が文章だけで守られている。一度でも入ると、バケットの古い世代に残り、PR から読める | CI で、秘密の値を state に入れる書き方を止める。`plan` 用のロールに読み取りすぎの権限がないことをテストで確かめる | 直す | fixed | `ci.yml` の `infra` ジョブに「No secret values in Terraform」を足した（grep の 1・0・それ以外を区別する。偽の `.tf` と存在しないディレクトリで、3 通りを確かめた）。テストに、`plan` 用のロールが 4 つの接頭辞の権限を持たない assert を足した |
| R1-6 | MEDIUM | `app/src/config/env.ts:63-66` | `prod` で許可リストの版を指定しても、中身が空だと黙って「制限なし」で起動する | 変数があるのに空なら起動しない。制限なしは、変数が未設定のときだけにする | 直さない：このスライスはアプリのコードを変えない。同じファイルを変えるスライス 2（Task 5）で直す。計画の Task 5 に足す。`prod` は Phase 7 まで存在しない | open | 計画のスライス 2 の Task 5 に、`prod` で変数があるのに中身が空なら起動しない、制限なしは未設定のときだけ、テスト（`app/tests/config/env.test.ts`）と `.env.example` の確認を足した。`app/` は変えていない（open のまま） |
| R1-7 | LOW | `infra/README.md:229-230` | 片付けの `rm` が、適用に失敗しても動く | `&&` でつなぐ | 直す | fixed | README 5 と計画の写しの `rm` を、`terraform apply … && rm -f …` にした |
| R1-8 | LOW | `infra/modules/gcp-app/variables.tf:28-42` | 承認者とファイル名の先頭の検証が `env.ts` より緩く、誤りが適用の後まで分からない | 同じ正規表現で検証する | 直す | fixed | `variables.tf` に、`env.ts` と同じ形の検証を足した（承認者は `["*"]` だけか、すべてが `^[UW][A-Z0-9]+$`。ファイル名の先頭は 1 つ以上で、すべてが `^[A-Z]+$`）。誤った入力の 4 つのテストを先に書いて失敗を確かめた。計画の写しも同じ |
| R1-9 | LOW | `infra/README.md:497` | 版の番号を指定する理由の説明が、逆に読める | 理由を書き直す | 直す | fixed | README 9 の末尾と計画の写しを、「番号で固定すると、変更が PR と新しいリビジョンに残り、参照先が確かめられる。`latest` は起動の時期で値が変わる」に直した |
| R1-10 | LOW | `infra/modules/gcp-app/github.tf:13`・`:21` | `dev` のデプロイと main の `plan` の条件に `event_name` がない。後で `pull_request_target` などを足すと、条件が黙って広がる | `push`・`workflow_dispatch` に絞る | 直す（適用の後に変えると、了承がもう一度要るため、いま直す） | fixed | `github.tf` に `push_or_manual` を足し、`dev` のデプロイと main の `plan` の条件に付けた（各項を括弧で囲んだ）。テストの期待値を先に変えて失敗を確かめた。スライス 2 の `deploy-dev.yml`（`push`・`workflow_dispatch`）と `terraform-plan.yml`（`pull_request`・`push`・`workflow_dispatch`）の起動の条件は、この 2 つのイベントと合う。計画の写しも同じ |
| R1-11 | LOW | `infra/README.md:478`・`:486` | 宛先の検証は空白を除いた値で行うが、保存するのは元の値 | 検証した値を保存する | 直す | fixed | README 9 と計画の写しで、空白を除いた値（`C`）で検証し、`C` を保存する。偽の `gcloud` で 5 通り（一致・不一致・空・形の誤り・空白入り）と、取り消しを架空のアドレスで確かめた。空白入りは、空白を除いた値が保存された。値は画面に出ない |
| R1-12 | LOW | `infra/modules/gcp-app/github.tf:20` | フォークの PR が `plan` の権限を取れないことは、GitHub の設定に頼っている | 設定を確かめる | 直さない：確認済み（2026-12-23、`gh api` の読み取り）。フォークは禁止（`allow_forking` が `false`）で、フォークの PR のワークフローも動かない設定 | open | |
| R1-13 | LOW | `infra/modules/gcp-app/github.tf:74-79` | `roles/run.developer` は、イメージの差し替えより広い（環境変数の変更・削除もできる） | カスタムロールに絞る | 直さない：使えるのは main の `deploy.yml` だけで、信頼の境界は計画の S-M1 のとおり。`deploy.yml` がイメージだけを変えることを、スライス 2 のレビューで見る | open | |
| R1-14 | LOW | `infra/modules/gcp-app/service.tf:23` | 最初の見本のイメージが digest で固定されていない | 固定する | 直さない：Google の公式の見本で、最初のデプロイまでしか使わない | open | |
| R1-15 | LOW | `infra/modules/gcp-app/main.tf:18` ほか | `allowed-recipient-emails` の文字列が 3 か所にある | `locals` にまとめる | 直さない：読む秘密の値が増える Phase 4 でまとめる。取り違えは R1-3 のテストで見つかる | open | |

- `terraform plan` の state のロックに書き込みの権限が要るという指摘（security-reviewer の LOW）は、計画の `terraform-plan.yml` がすでに `-lock=false` を使うため、表に載せない。

## 2 回目（2026-12-23）

- 対象: 1 回目の修正差分（`132173d73d329ff32697cf02a377f8f340d7e91b..37a8f74ab978d71f3f09a14ffde2c9db49a80683`、8 ファイル）
- レビュー役: code-reviewer（flash）、security-reviewer（pro）
- 1 回目の修正対象（R1-1〜R1-5・R1-7〜R1-11）の確認: すべて解消済み（両役 PASS）
- 新規件数: CRITICAL 0 / HIGH 0 / MEDIUM 1 / LOW 3

| ID | 重大度 | 場所 | 指摘 | 修正案 | 判断 | 状態 | 対応 |
|---|---|---|---|---|---|---|---|
| R2-1 | MEDIUM | `.github/workflows/ci.yml:88-96` | `No secret values in Terraform` が `--include='*.tf'`・`modules envs` のみで、`*.tf.json`・`bootstrap`・`google_secret_manager_regional_secret_version` が対象外。また `grep -rnE` が一致行（秘密値）をログに出力し、`--exclude-dir=.terraform` もない（security-reviewer） | `--exclude-dir=.terraform --include='*.tf' --include='*.tf.json'`・対象 `bootstrap modules envs`・`-rlE`（ファイル名のみ出力）にし、`google_secret_manager_regional_secret_version` を追加する | 直さない：現状でも `*.tf` の主要経路と別ジョブの `gitleaks --redact` で保護されており、本番コードが上限（598 / 600 行）に近いため、同じ `ci.yml` を変更するスライス 2 で合わせて直す（GATE 2・PR 本文に引き継ぐ） | open | |
| R2-2 | LOW | `infra/modules/gcp-app/tests/module.tftest.hcl:161-178` | `dev_plan_access_is_narrow` に `plan_list[0].role` の検証がなく、カスタムロール権限も 4 接頭辞の拒否リストのみで許可リスト完全一致ではない（security-reviewer） | `plan_list[0].role == "roles/storage.legacyBucketReader"` とカスタムロール権限の `toset(...)` 完全一致を検証する | 直さない：現行の 20 権限はすべて読み取り専用であることを確認済み。後続スライスでモジュールを更新する際にあわせて強化する | fixed | `fix/phase-3-infra-plan-permission` で、`plan_list` のロールと、カスタムロールの権限の一覧（完全一致）を確かめるテストにした |
| R2-3 | LOW | `infra/README.md:470-474` | 8-(c) ブロック 3 の適用後イメージ照合で、`running_image` 失敗かつ `.terraform/planned-image` 不在時に空文字同士が一致扱いになる（security-reviewer） | ブロック 2 と同様に `now="$(running_image)" && [ -n "$now" ]` で終了コードと非空を検証する | 直さない：ブロック 3 はブロック 2 の直後に実行する補助確認であり、実害が限定的。スライス 2 の README 更新（8-(e) 追加時）にあわせて直す | open | |
| R2-4 | LOW | `infra/README.md:519` | 許可宛先投入スクリプトの `C="${A// /}"` がアドレス内部の ASCII 空白も削除する（security-reviewer） | カンマ分割後に各要素の前後空白のみを除去し、内部空白は正規表現で拒否する | 直さない：2 回一致入力が必要で誤送付リスクは限定的。スライス 2 の README 更新時にあわせて直す | open | |
