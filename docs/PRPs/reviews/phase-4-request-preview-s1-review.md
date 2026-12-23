# レビュー記録: 依頼からプレビューまで（phase 4）

- 計画: docs/PRPs/plans/phase-4-request-preview.plan.md
- レポート: docs/PRPs/reports/phase-4-request-preview-report.md
- ブランチ: feat/phase-4
- スライス: 1 / 7

## 1 回目（2026-12-23）

- 対象: 未 commit の全変更（11 ファイル、本番コード +246 / -9 行・6 ファイル）。タスクごとの詳細はレポートのスライス 1 の節
- レビュー役: code-reviewer（flash）、security-reviewer（pro）
- 件数: CRITICAL 0 / HIGH 0 / MEDIUM 2 / LOW 4
- 修正前: `bbfb68ec0f8dc047e914a4fb26e8b4277a2891d9`（`git write-tree` で取ったスナップショット。2 回目の差分の起点）

| ID | 重大度 | 場所 | 指摘 | 修正案 | 判断 | 状態 | 対応 |
|---|---|---|---|---|---|---|---|
| R1-1 | MEDIUM | `infra/README.md:616-646`（security-reviewer #1, code-reviewer #2） | Secret 投入スクリプトで `IFS=` 未指定のため前後空白・タブ検査が効かず、内部空白・形式検証の欠落および途中失敗後の再実行により誤った値や古い版 1 がサイレントに有効のまま残る | `IFS= read -r -s` にして内部空白含む全空白を拒否し、5 件すべてを先に読み込んで形式検証（`slack-bot-token` は `^xoxb-[A-Za-z0-9-]+$`、`slack-signing-secret`/`gemini-api-key` は 16 字以上・空白なし、`drive-invoice-folder-id`/`spreadsheet-id` は `^[A-Za-z0-9_-]+$`）してから `gcloud secrets versions add` を実行する。再実行時の既存版確認・旧版無効化・`*_version` 更新手順も明記する | 直す | fixed | `infra/README.md` §9-2 ステップ 3 のスクリプトを `IFS= read -r -s`・全空白拒否・5 件一括形式検証・既存有効版確認付きに更新し、再実行時の旧版無効化・`*_version` 更新手順を追記 |
| R1-2 | MEDIUM | `infra/modules/gcp-app/variables.tf:72-80`, `infra/modules/gcp-app/service.tf:2`（security-reviewer #2） | `project_number` が `^[0-9]+$` のみで `"0"`・先頭ゼロを許容し、実プロジェクト番号（`var.project_id`）との突合がないため、誤入力時に誤った `SERVICE_URL` へ OIDC トークン付きリクエストを送るリスクがある | `regex("^[1-9][0-9]*$", var.project_number)` に引き締め、`data "google_project" "current" {}` を参照して `google_cloud_run_v2_service.app` の `lifecycle.precondition` で `data.google_project.current.number == var.project_number` を検証する（テストには `mock_data "google_project"` を追加） | 直す | fixed | `variables.tf` の `project_number` を `^[1-9][0-9]*$` に引き締め、`service.tf` に `data "google_project" "current"` と `lifecycle.precondition` を追加、`module.tftest.hcl` に `mock_data "google_project"` と先頭ゼロ・0・不一致の失敗テストを追加 |
| R1-3 | LOW | `infra/README.md:599`（code-reviewer #1） | ステップ 1 の `cd` からの継続シェルで `terraform -chdir=infra/envs/dev` を実行すると相対パス二重指定で失敗する | `terraform -chdir="$(git rev-parse --show-toplevel)/infra/envs/dev" output -raw app_service_account_email` に変更する | 直す | fixed | `infra/README.md` §9-2 ステップ 2 の `terraform -chdir=...` を `"$(git rev-parse --show-toplevel)/infra/envs/dev"` に変更 |
| R1-4 | LOW | `infra/modules/gcp-app/variables.tf:22-26, 92-101`（security-reviewer #3） | `gemini_model` が連続ドットや末尾記号を許容し、`var.region` にバリデーションがない | `gemini_model` を連続ドット・末尾記号不可の正規表現に引き締め、`region` に `^[a-z]+-[a-z]+[0-9]+$` の validation を追加しテストを足す | 直す | fixed | `variables.tf` の `gemini_model` 正規表現を連続ドット・先頭末尾記号不可に引き締め、`region` に `^[a-z]+-[a-z]+[0-9]+$` を追加し、`module.tftest.hcl` に 3 件の失敗テストを追加 |
| R1-5 | LOW | `infra/envs/prod/main.tf:1`, `infra/README.md:396, 403`（code-reviewer #3, security-reviewer #4） | `prod/main.tf` 冒頭コメントの変数数（`three variables`）と `infra/README.md` §8-(b) の件数（6→8 件 / 14→16 件 / 23→28 件）が Phase 4 変更後と不整合 | 実態に合わせてコメントと §8-(b) の件数を最新化する | 直す | fixed | `infra/envs/prod/main.tf` 冒頭コメントを `ten variables` に更新し、`infra/README.md` §8-(b) の件数を 8 件 / 16 件 / 28 件に更新 |
| R1-6 | LOW | `infra/README.md:595-606`（security-reviewer #4） | §9-2 ステップ 1 が既存の `dev` 更新向けである旨と、ステップ 2 の `dev`/`prod` のキー・Drive・Sheets 分離確認および Gemini API キーの API 制限設定（NFR-04 多層防御）が暗黙的 | §9-2 ステップ 1 に既存の `dev` 更新向けである旨を明記し、ステップ 2 に環境分離確認と Gemini API キーの API 制限設定を追記する | 直す | fixed | `infra/README.md` §9-2 ステップ 1 に既存 `dev` 更新向け注記を追加し、ステップ 2 に環境分離確認と `Generative Language API` 限定の API 制限設定を明記 |

## 2 回目（2026-12-23）

- 対象: 1 回目の後の修正差分（`git diff bbfb68ec0f8dc047e914a4fb26e8b4277a2891d9 5b830ca652286ba1219c3c4ae8c569702645d92a`）と 1 回目の open 指摘（`R1-1`〜`R1-6`）
- レビュー役: code-reviewer（flash）、security-reviewer（pro）
- 件数: CRITICAL 0 / HIGH 0 / MEDIUM 0 / LOW 2（`R1-1`〜`R1-6` はすべて解決済み確認）
- 判定: 完了（CRITICAL・HIGH・MEDIUM の open は 0 件）

| ID | 重大度 | 場所 | 指摘 | 修正案 | 判断 | 状態 | 対応 |
|---|---|---|---|---|---|---|---|
| R2-1 | LOW | `infra/README.md:657-663`（security-reviewer S2-1） | 既存有効版があっても警告のみで新版を追加するため、再実行時の旧版無効化・`*_version` 更新を見落とすと旧版が参照され続ける | 既存有効版がある場合に中止または明示確認を入れる | | open | |
| R2-2 | LOW | `infra/README.md:642-644`（security-reviewer S2-2） | `slack-signing-secret` / `gemini-api-key` で不可視文字・制御文字・非 ASCII を弾かない | `LC_ALL=C` のもとで `^[[:graph:]]{16,}$` 等で検証する | | open | |
