# Implementation Report: Phase 3 インフラとデプロイ

- 計画: `docs/PRPs/plans/phase-3-infra-deploy.plan.md`
- PRD: `docs/PRPs/prds/vivastack-invoice.prd.md`（Phase 3）

フェーズに 1 つのレポートで、スライスごとに節を足す。

## スライス 1（Terraform のモジュールと `dev` の設定、CI での検査）

- ブランチ: `feat/phase-3`
- タスク: 1・2・3（すべて完了）。Task 4 以降とスライス 2 のものには手を付けていない。
- GCP・GitHub には接続していない。`terraform apply`・`terraform import`・`gcloud`・commit・push は行っていない。`terraform init` は、新しい 2 つのディレクトリ（`infra/modules/gcp-app`・`infra/envs/dev`）だけで行い、`infra/envs/dev` には `-backend=false` を付けた。`infra/bootstrap` の `init` はやり直していない。
- アプリのコード（`app/`）は変えていない。行カバレッジは、このスライスでは対象外（測っていない）。
- チェックポイントの tree は、各タスクが GREEN とリファクタリングで通った時点の作業ツリー全体（一時的な index で `git write-tree`）。Task 3 の tree は、このレポートと計画の Status の更新より前の状態である。

### タスク

| # | タスク | Status | チェックポイント（tree） |
|---|---|---|---|
| 1 | モジュールのテストとモジュール（`infra/modules/gcp-app/`） | complete | `d8f5d493065ea763efb5cc5a503ee0fec23fd8d7` |
| 2 | `dev` の設定（`infra/envs/dev/main.tf`・lock） | complete | `49ffbc229bba5b6c5968a722c6a1ae0c1d0b7633` |
| 3 | CI の検査と手順書（`ci.yml`・`infra/README.md`・`AGENTS.md`） | complete | `171bb30ae7be43acc1413e674af9e7e0532c24c2` |

### RED と GREEN

| # | RED（コマンドと失敗の要約） | GREEN |
|---|---|---|
| 1 | `terraform -chdir=infra/modules/gcp-app init -input=false && terraform -chdir=infra/modules/gcp-app test`（テストと `versions.tf` だけの状態）→ `Reference to undeclared resource`（`google_workload_identity_pool_provider.github`・`google_service_account_iam_member.deploy_federation` など。0 件成功・1 件失敗・6 件は skip） | `terraform test` が 7 件成功。`terraform fmt -check`・`terraform validate` も成功 |
| 2 | 設定のタスクなので、テストはなし。検証コマンドで確かめた | `terraform -chdir=infra/envs/dev init -backend=false -input=false` と `validate` が成功。2 つの `.terraform.lock.hcl` は `.gitignore` に当たらず、git の対象 |
| 3 | ワークフローと文書のタスクなので、テストはなし。検証コマンドで確かめた | 下の「Validation」 |

### Validation（計画の Validation Commands のスライス 1）

| コマンド | 結果 |
|---|---|
| `terraform fmt -check -recursive infra` | 成功（差分なし） |
| `terraform -chdir=infra/{bootstrap,envs/dev,modules/gcp-app} validate` | 3 つとも成功 |
| `terraform -chdir=infra/modules/gcp-app test` | 13 件成功・0 件失敗（レビューの修正の後。修正の前は 7 件） |
| `trivy config infra` | 新しいコード（`envs/dev`・モジュール）は 0 件。`bootstrap/main.tf` に LOW が 1 件（AVD-GCP-0066：tfstate のバケットが顧客管理の鍵を使わない）。Phase 1 から変わっていない既存のもので、このスライスでは `infra/bootstrap` を変えない（計画の NOT Building）。終了コードは 0（`trivy config infra` も `trivy config -q infra` も。最初のレポートの「1」は誤り。LOW の指摘だけでは失敗にならない） |
| `actionlint` | 成功（出力なし） |
| `yamllint .` | 終了コード 0。warning は 3 件で、いずれも `.yamllint` 自身の `document-start`（`./.yamllint` と `worktrees/*/.yamllint`）。今回の変更によるものではない |
| `markdownlint-cli2 "**/*.md" "#**/node_modules"` | 0 件 |
| `git status --short --ignored infra` | `.terraform/` と `infra/bootstrap/local.auto.tfvars` だけが無視され、lock は対象 |

### Files Changed

| File | Action | 行（本番コード） |
|---|---|---|
| `infra/modules/gcp-app/{versions,variables,main,identities,service,github,plan-access,outputs}.tf` | CREATED | 472 |
| `infra/envs/dev/main.tf` | CREATED | 45 |
| `infra/modules/gcp-app/.terraform.lock.hcl`・`infra/envs/dev/.terraform.lock.hcl` | CREATED（`terraform init` が生成） | 44 |
| `.github/workflows/ci.yml` | UPDATED（`infra` ジョブを追加） | +37 |
| `infra/modules/gcp-app/tests/module.tftest.hcl` | CREATED | テスト |
| `infra/README.md` | UPDATED | 文書（+195 / -1） |
| `AGENTS.md` | UPDATED | 文書（+3 / -1） |

本番コードは 598 行・12 ファイル（計画の見込みは約 570 行・12 ファイル。上限は 600 行・15 ファイル）。テスト・文書を除く。レビューの修正（R1-5・R1-8・R1-10）で 30 行増えた（修正の前は 568 行）：`ci.yml` の秘密の値の検査 +11、承認者・ファイル名の先頭の検証 +12、`github.tf` の `push_or_manual` と条件 +4、`plan-access.tf` の例外のコメント +3。上限の 600 行の内側。

### Deviations from Plan

- `infra/README.md` の 8 と 9 は、計画の文面そのままではなく、スライスの番号を使わない言い方に直した（「スライス 2 のマージの前」→「`deploy-dev.yml` ができる前」など）。README は、スライスが終わった後も読まれるため。内容は変えていない。
- 8 の (e)（`terraform-plan.yml` の見方）は、計画の Task 6 が「スライス 2 で足す」としているので、まだ書いていない。8 の (c) の 4 番は、`terraform-plan.yml` ができてから行う、と書いた。
- 5 の片付けの手順は、計画の Task 3 の指示（Task 9 のコマンドを書く）に従い、削除の順番（[人] の共有の解除が先）と注意を足して書いた。

### Issues Encountered

- なし。

### Tests Written

| Test File | Tests | Coverage |
|---|---|---|
| `infra/modules/gcp-app/tests/module.tftest.hcl` | 13 件 | WIF の条件（`dev`・`prod`。TC-NFR-04-01 の条件の部分。`dev` は `push`・`workflow_dispatch` に限る）、サービスの設定（秘密の値の参照先・公開・probe・上限・キュー）、ロール、`plan` 用のアカウントの読み取りの範囲と権限、秘密の値の読み取り、イメージのタグ、誤った入力 8 通り |

### レビューの修正（R1-1〜R1-5・R1-7〜R1-11。記録は `docs/PRPs/reviews/phase-3-infra-deploy-s1-review.md`）

- R1-6 は、このスライスでは `app/` を変えず、計画のスライス 2 の Task 5 に足した（記録の状態は open のまま）。
- R1-10：`github.tf` の `dev` のデプロイと main の `plan` の条件に `push`・`workflow_dispatch` を足した。スライス 2 の `deploy-dev.yml`（`push`・`workflow_dispatch`）と `terraform-plan.yml`（`pull_request`・`push`・`workflow_dispatch`）の起動の条件は、この 2 つのイベントと合う。ずれはない。
- RED：先にテストを変えて実行し、`dev_accepts_only_known_workflows`（R1-10）と `refuses_malformed_approvers`（R1-8）が失敗することを確かめた（後ろの 3 件は skip）。
- R1-3・R1-5 の assert は、最初から通る。リポジトリの外（スクラッチ）に写したモジュールで、19 通りの誤った設定（state の読み取り範囲・秘密の値の参照先・公開・probe・上限・キューの 2 つ・ロール 3 つ・権限の追加 4 通り・`dev` のデプロイと `plan` のイベント・承認者とファイル名の検証 3 通り）に変えると、どれも 1 件失敗することを確かめた。リポジトリの設定は変えていない。
- R1-5：CI の grep の手順は、見つかる・見つからない・grep の失敗（ディレクトリがない）の 3 通りを、スクラッチで終了コード 1・0・2 に分けて確かめた。
- R1-11：README 9 の入力の手順を本文から取り出し、偽の `gcloud` で 5 通り（一致・不一致・空・形の誤り・空白入り）と取り消しを、架空のアドレスで動かした。一致と空白入りだけ `gcloud` が呼ばれ、保存されたのは空白を除いた値だった。
- 逸脱：なし。計画の写し（D8・受入基準・Task 1 のコードとテスト・Task 3 の `ci.yml` と README・Task 4）を、変更に合わせて直した。計画の「テストは 7 件」は 13 件にした。

### Next Steps

- [ ] スライス 1 のレビューと PR（メインのセッション）
- [ ] マージの後、Task 4（`dev` への適用。[承認]・[人]）
