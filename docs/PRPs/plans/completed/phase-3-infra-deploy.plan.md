# Plan: Phase 3 インフラとデプロイ

## Summary

`dev` の GCP の環境を Terraform で作り、`main` へのマージで `dev` に自動でデプロイされるようにする。GitHub Actions からは鍵を使わず（Workload Identity 連携）、デプロイ用と `terraform plan` 用の権限を分ける。信頼の境界は「main に書き込める人」で、いまの GitHub のプランでは、リポジトリに書き込める人と同じである。`prod` は、同じモジュールを呼ぶ設定と `deploy-prod.yml` を用意し、適用は Phase 7 で行う。

## User Story

開発を進める担当者として、main にマージしたら検査の後に `dev` へ自動で反映されてほしい。そうすれば、Phase 4 以降の機能を、手作業のデプロイなしで実機で確かめられる。

## Problem → Solution

`dev` の GCP には tfstate のバケットと検証用のサービスアカウントしかなく、アプリは手元と CI でしか動かない → Cloud Run で動き、マージのたびに新しい版に替わり、その版が応答することまで自動で確かめる。

## Metadata

- **Complexity**: Large
- **Source PRD**: `docs/PRPs/prds/vivastack-invoice.prd.md`
- **PRD Phase**: 3 インフラとデプロイ（対象の要件は NFR-04）
- **Estimated Files**: 本番コード 24（スライス 1 が 12、スライス 2 が 12。`ci.yml` は両方で変えるので、重なりを除くと 23）、テスト 4、文書 4
- **本番コードの見込み**: 約 920 行（スライス 1 が約 570、スライス 2 が約 360。うち自動生成の lock が 66）

---

## UX Design

利用者から見える変化はない（内部の変更）。開発者から見える変化は次のとおり。

```text
Before:  PR ─ CI ─ マージ ─（何も起きない）

After:   PR ─ CI（アプリ・Terraform・フック）＋ infra の変更なら terraform plan
          └ マージ ─ 同じ検査をもう一度 ─ main の commit か確かめる ─ 鍵なし認証 ─ イメージを作って push
                 │                                     └ Cloud Run を更新 ─ /health が新しい SHA を返すまで確かめる
                 └ infra の変更なら terraform plan（未適用の差分があれば失敗。適用の後に再実行して成功させる）
```

| Touchpoint | Before | After | Notes |
|---|---|---|---|
| ヘルスチェック | `GET /healthz` → `{"status":"ok"}` | `GET /health` → `{"status":"ok","version":"<commit の SHA>"}` | D1・D2 |
| main へのマージ | 何も起きない | `dev` へ自動でデプロイ | 同じ検査が失敗したら、デプロイのジョブは動かない。マージした人が成功まで見届ける |
| infra を変える PR | 手元の `plan` だけ | PR の Actions の画面に `plan` の結果が出る。マージの後は、適用するまで main の `plan` が失敗のままになる | `dev` だけ |
| `terraform apply` | メインのセッションが、了承を得て実行 | 同じ。常に main から適用する | CI からは適用できない |

---

## Mandatory Reading

| Priority | File | Lines | Why |
|---|---|---|---|
| P0 | `infra/bootstrap/main.tf` | 1-42 | 名前の付け方・`google_project_service`・コメントの書き方。5 つの API は bootstrap が持つ |
| P0 | `infra/bootstrap/versions.tf` | 1-21 | Terraform と provider の版、必須ラベル |
| P0 | `infra/bootstrap/variables.tf` | 1-31 | 変数と `validation` の書き方 |
| P0 | `.github/workflows/ci.yml` | 1-61 | action を SHA で固定する書き方、イメージの起動の確認 |
| P0 | `app/src/config/env.ts` | 1-93 | 設定の検証（`APP_VERSION` を足す） |
| P0 | `app/src/app.ts` | 31-46 | `/healthz` と `createApp` |
| P1 | `app/tests/app.test.ts` | 22-62 | `serve` の補助関数とヘルスチェックのテスト |
| P1 | `app/tests/startup.test.ts` | 57-80 | 実際に起動するテスト |
| P1 | `infra/README.md` | 1-24, 76-150, 214-222, 314-333 | 担当の印、bootstrap の適用、検証用のものの片付け、T13 |
| P1 | `AGENTS.md` | 「環境構築（IaC）」「コマンド」 | apply の了承・手作業の範囲、CI の説明 |
| P2 | `docs/PRPs/reports/phase-1-prerequisites-report.md` | 318-344 | Phase 1 からの引き継ぎ |
| P2 | `docs/PRPs/plans/completed/phase-2-app-foundation.plan.md` | 1184-1190 | Phase 2 からの引き継ぎ |
| P2 | `.claude/docs/invoice-agent_design_doc.md` | 165-206 | 元のインフラと CI/CD の設計（PRD の変更 11・13〜15・17・18 が優先） |

## External Documentation

2026-12-23 に確かめた。

| Topic | Source | Key Takeaway |
|---|---|---|
| Cloud Run の予約パス | <https://docs.cloud.google.com/run/docs/known-issues> | 末尾が `z` のパスの一部は使えない。末尾が `z` のパスはすべて避けるよう勧めている。`/healthz` の名指しはない |
| Cloud Run の公開 | <https://docs.cloud.google.com/run/docs/authenticating/public> | Invoker の IAM の確認を無効にする方法（`invoker_iam_disabled = true`）が推奨。`allUsers` は、ドメインを制限する組織のポリシーがあると失敗する |
| Cloud Run のデプロイの権限 | <https://docs.cloud.google.com/run/docs/reference/iam/roles> | サービスへの `run.developer`、実行用のサービスアカウントへの `iam.serviceAccountUser`、リポジトリの読み取り。どれもリソース単位で付けられる |
| Cloud Run の秘密の値 | <https://docs.cloud.google.com/run/docs/configuring/services/secrets> | 環境変数の値はインスタンスの起動時に読まれる。`latest` でなく版の番号の指定が推奨。デプロイ時に参照先が確かめられる |
| Cloud Run の probe | <https://docs.cloud.google.com/run/docs/configuring/healthchecks> | HTTP の startup probe は 2XX・3XX で成功 |
| WIF と GitHub | <https://docs.cloud.google.com/iam/docs/workload-identity-federation-with-deployment-pipelines> | 属性の条件は必須。名前でなく数値の ID（`repository_id`）を使う |
| WIF の属性 | <https://docs.cloud.google.com/iam/docs/workload-identity-federation> | 対応付けに CEL の三項演算子を使える。条件から、対応付けた `attribute.*` を参照できる。`google.subject` は 127 文字まで |
| GitHub の OIDC | <https://docs.github.com/en/actions/reference/security/oidc> | 2026-07-15 より後に作られたリポジトリの `sub` は、`repo:OWNER@OWNER-ID/REPO@REPO-ID:…` の形。`workflow_ref` は、起動したワークフローの場所と ref |
| 再利用するワークフロー | <https://docs.github.com/en/actions/reference/workflows-and-actions/reusing-workflow-configurations> | 呼ばれた側の `github` は呼び出し元のもの。権限は減らすことしかできない。呼び出し元の `env` は伝わらない。同じリポジトリのワークフローは呼べる |
| 再利用するワークフローの指定 | <https://docs.github.com/en/actions/how-tos/reuse-automations/reuse-workflows> | `{owner}/{repo}/.github/workflows/{filename}@{ref}` の `{ref}` は SHA・タグ・ブランチ名。例は `@main`。同じ名前のタグとブランチがあれば、タグが優先される。`./` は呼び出し元と同じ commit のものになる。`refs/heads` などの前置きは使えないという記述がある（`./` の説明の段落。`@{ref}` の形にも当たるかは、はっきりしない） |
| `job_workflow_ref` | <https://docs.github.com/en/actions/how-tos/secure-your-work/security-harden-deployments/oidc-with-reusable-workflows>・<https://docs.github.com/en/actions/reference/security/oidc> | 呼ばれた側のワークフローの場所と ref。`workflow_ref`・`ref` は呼び出し元のもの。値の例は `octo-org/octo-automation/.github/workflows/oidc.yml@refs/heads/main`。Google Cloud は、この独自の claim を条件に使える |
| GitHub のプランと保護 | <https://docs.github.com/en/actions/reference/workflows-and-actions/deployments-and-environments>・<https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches> | 非公開のリポジトリでは、ブランチの保護と ruleset は Pro・Team から、environment の required reviewers は Enterprise だけ |
| checkout の履歴 | <https://github.com/actions/checkout/blob/v7.0.1/src/ref-helper.ts> | `fetch-depth: 0` は、すべてのブランチを `refs/remotes/origin/*` に取る。祖先の確認に使える |
| Artifact Registry の上書き禁止 | <https://docs.cloud.google.com/artifact-registry/docs/repositories/create-repos>・<https://docs.cloud.google.com/artifact-registry/docs/repositories/cleanup-policy> | タグは、いつも同じ digest を指す。この設定では、**タグの付いたイメージは削除できない**（自動の片付けも効かない） |
| Cloud Run の作り直しの条件 | <https://github.com/hashicorp/terraform-provider-google/blob/v8.12.0/google/services/cloudrunv2/resource_cloud_run_v2_service.go> | 作り直しになるのは `name`・`location`・`project`・`tags` の変更だけ。公開の設定（`ingress`・`invoker_iam_disabled`）はその場で変わる。`resources` を書くと、`cpu_idle` は明示しないと無効になる |
| google-github-actions/auth | <https://github.com/google-github-actions/auth> | checkout の後に使う。認証のファイル（`gha-creds-*.json`）を作業ディレクトリに作るので、git とイメージから除く |
| Cloud Tasks の再試行 | <https://docs.cloud.google.com/tasks/docs/reference/rest/v2/RetryConfig> | `maxAttempts` と `maxRetryDuration`（最初の試行から数える）の**両方**に達して初めて止まる |
| Firestore の無料枠 | <https://docs.cloud.google.com/firestore/quotas> | 1 プロジェクトで 1 つのデータベースだけ。最初に作ったものに付く |
| Terraform の provider | `hashicorp/google` 8.12.0 の schema（`terraform providers schema -json`） | `invoker_iam_disabled`・`client`・`client_version`・`delete_protection_state` などの項目がある |

読み取りだけの調査で確かめたこと（2026-12-23）：

- 組織のポリシー（実効値）：`iam.allowedPolicyMemberDomains` は制限なし、`run.managed.requireInvokerIam` は無効、`iam.workloadIdentityPoolProviders` は制限なし。Cloud Run の公開と WIF を妨げない。サービスアカウントの鍵の作成は禁止されている（鍵なし認証と合う）。
- GitHub のリポジトリは private・所有者は組織・ID は `1506935399`。`use_immutable_subject` は `true`。branch protection・ruleset は、いまのプランでは使えない（403）。Actions の変数・秘密の値・environment は 1 つもない。
- `dev` の IAM は、所有者 1 人の `roles/owner` だけ。Firestore の API は無効で、データベースはない。

---

## 既存のものと、引き継ぎの扱い

| 引き継ぎ | この計画での扱い |
|---|---|
| Phase 1：bootstrap の 5 つの API を重ねて宣言しない | Task 1。モジュールは別の 8 つだけを宣言する |
| Phase 1：検証用のサービスアカウント・借用の権限・Drive の共有を消す | Task 9（スライス 3。個別の了承を得る） |
| Phase 1：認可のやり直しは V-13 と失効（T13、2026-12-31 以降）の後 | **Phase 3 では行わず、完了を待たせない。** 入れ物だけを作り、Cloud Run からは参照しない。値の投入は T13 の後、Phase 5 の着手のときに行う。T13 が使うのは手元の Gmail のトークンだけなので、Task 9 で検証用のサービスアカウントを消しても影響しない |
| Phase 2 ①：`INVOICE_FILE_PREFIXES=VS,VG` | Task 1（モジュールの既定値） |
| Phase 2 ②：`/healthz` が使えるか | D1。公式の文書が避けるよう勧めるので `/health` に変える |
| Phase 2 ③：`terraform plan` を CI に足す | Task 5。`ci.yml` でなく別のワークフローにする（D8） |
| Phase 2 ④：D1・D2・D8 を PRD の変更の表に足す | Task 6 |
| Phase 2 ⑤：`APP_ENV` と GCP プロジェクトの対応 | Task 1。モジュールの `environment` が `APP_ENV` になり、プロジェクト ID の先頭と合わなければ `plan` が失敗する |
| Phase 2 ⑥・R1-15：main で検査してからデプロイ | Task 5。`deploy-*.yml` が `ci.yml` を呼び、成功したときだけデプロイのジョブに進む |
| Phase 2 ⑦：`severity>=ERROR` のアラート | GATE 1 の 4（推奨は Phase 5 の最初） |
| Phase 2 ⑧：依存の更新の仕組み | GATE 1 の 5（推奨は Phase 7） |

## Phase 3 で作るもの・後のフェーズに残すもの

| リソース | Phase 3 | 残すもの |
|---|---|---|
| API | 8 つ（Cloud Run・Artifact Registry・Secret Manager・Firestore・Cloud Tasks・Sheets・Gemini・STS） | `cloudscheduler`（Phase 6） |
| Cloud Run | サービス、公開、実行用のサービスアカウント、アプリがいま読む 4 つの設定 | Slack・Gemini・Drive・Gmail の設定と秘密の値の参照は、読むコードと同じフェーズで足す（4・5） |
| Firestore | データベース（削除の保護あり）と読み書きの権限 | 索引・TTL（使うフェーズ） |
| Cloud Tasks | キュー 1 つ、呼び出し用のサービスアカウント、積む権限 | タスクを積む処理・OIDC の検証（4・5。拒否のテストが受入の条件） |
| Secret Manager | 入れ物 6 つ。アプリの読み取りの権限は `allowed-recipient-emails` だけに付ける | 残り 5 つの読み取りの権限は、結線するフェーズで付ける。値：Slack 2 つと Gemini は Phase 4、Gmail 2 つは T13 の後（Phase 5）。Phase 3 で入れるのは `allowed-recipient-emails` だけ |
| Cloud Scheduler とそのサービスアカウント | 作らない | Phase 6（呼び先がまだない）。`…-dev-scheduler` は 30 文字の上限を超えるので `-cron` などにする |
| Drive・スプレッドシートの共有 | しない | Phase 4 の実機の確認の前に [人] が、`app_service_account_email` に共有する |
| `prod` | モジュールの呼び出しと `deploy-prod.yml`（検証だけ） | プロジェクト・bootstrap・適用・変数の登録（Phase 7） |

---

## 設計の決定

| # | 決定 | 理由 | 採らなかった案 |
|---|---|---|---|
| D1 | ヘルスチェックを `/healthz` から `/health` に変える | Success signal は外からの URL で確かめるが、末尾が `z` のパスは Cloud Run の予約に当たりうる | `/healthz` のまま probe だけに使う（外から確かめられない）。両方を置く（使わない入口が残る） |
| D2 | イメージに commit の SHA を埋め込み、`/health` が返す | 「新しい版で応答する」を、デプロイのたびに機械で確かめられる | リビジョンの名前で見る（どの commit かが分からない） |
| D3 | 適用は常に main から行う。インフラは Terraform、イメージの版だけは `deploy.yml` が替える。Terraform は、イメージと `gcloud` が書く項目の差分を無視する | CI に適用の権限を持たせずに自動でデプロイでき、TC-NFR-04-02（差分なし）も保てる | CI で `terraform apply`（強い権限が要り、「apply の前に了承」にも反する）。スライスのブランチから適用する（main と実機がずれ、巻き戻しにもなる） |
| D4 | WIF の対応付けで `attribute.access` を `deploy`・`plan`・`none` に分け、サービスアカウントへの借用をこの値で許す | 許可の条件が 1 か所にまとまり、`dev`（main）と `prod`（`v*` タグ）を同じ形で書ける。新しい形の `sub` に依存しない | `sub` の完全一致（形の変更に弱く、タグの前方一致を書けない） |
| D5 | デプロイを許すのは、`dev` は main の `deploy-dev.yml`、`prod` は `v*` タグの手動実行の `deploy-prod.yml` で、**どちらも main の `deploy.yml` を実行しているジョブ**だけ（`job_workflow_ref` の完全一致）。`deploy.yml` は、認証の前に、commit が `origin/main` の祖先であることを環境によらず確かめる | PRD の変更 11。呼び出し元はタグやブランチで書き換えられるが、main の `deploy.yml` は書き換えられない。**信頼の境界は main に書き込める人**であり、main に書き込める人は `prod` にもデプロイできる | 呼び出し元だけを条件にする（タグの側で手順を書き換えられる）。`./` で呼ぶ（呼び出し元の commit のものになる）。`confirm` の入力に頼る（書き換えられるので、制御にならない） |
| D6 | 許可リストの宛先は Secret Manager に置き、版の番号で参照する | 個人のアドレスを git・state・`plan` の表示に残さない（NFR-06） | Terraform の変数や GitHub の変数 |
| D7 | Firestore は `(default)` でなく `vivastack-invoice-{env}-db` | `AGENTS.md` の命名の規則。最初に作るデータベースなので無料枠も付く。Phase 4 のクライアントは `databaseId` の指定が要る | `(default)` |
| D8 | `terraform plan` は別のワークフローにし、専用の読み取りのサービスアカウントを使う。PR では結果を見せ、main では未適用の差分があれば失敗する。権限は必要なものだけのカスタムロール。**不変条件：`app/` の state に、自分で書く設定（変数・リソースの値）として、秘密の値・人のメールアドレス・個人名を入れない。例外は、provider が記録する Cloud Run の `creator`・`last_modifier`（作成・更新した人のメールアドレス）。読めるのはリポジトリに書き込める人だけで、同じアドレスは `projects.getIamPolicy` でも見える。Slack のユーザー ID は入れてよい（レビューの R1-1）。CI が、秘密の値を書く書き方を止める（R1-5）** | `ci.yml` に `id-token: write` を足すと、呼び出し元のデプロイにも権限が広がる。`roles/viewer` は Firestore の文書とログも読める。PR はこのワークフロー自体を書き換えられるので、ファイル名の条件は強い制御ではない。守っているのは、読める範囲の狭さと不変条件である。`projects.getIamPolicy` は、`google_project_iam_member` の現状を読むのに要る（ほかの人の権限とアドレスも見えるが、見えるのはリポジトリに書き込める人だけ） | `roles/viewer`、`ci.yml` の中のジョブ |
| D9 | Cloud Run は、最初の適用では公式の見本のイメージで作る | アプリのイメージは、置き場とデプロイの仕組みができるまでない。見本は `/health` にも 200 を返すことを、手元の Docker で確かめた | 手元からイメージを push する |
| D10 | キューの再試行は、5 回と 1,200 秒の両方に達したら止まる | 1 回の上限を 300 秒とすると、最後の試行は**最初の試行から**約 30 分までに終わり、PRD の「1 時間以内」に収まる。すぐに失敗するときは 1,200 秒まで続くので、**5 回では止まらない** | `max_attempts` だけ（期間の上限なしの挙動が文書からはっきりしない） |
| D11 | `deploy.yml` の呼び出しは `@main` と書き、WIF の条件は `@refs/heads/main` にする | 公式の文書にある書き方が `@main` で、トークンの値は `…@refs/heads/main` になる。`main` という名前のタグを作られると、タグが優先されるが、値が `@refs/tags/main` になるので拒否される（デプロイは止まるが、通ることはない） | `@refs/heads/main` と書く（公式の文書に、前置きは使えないという記述がある） |
| D12 | イメージのタグ（commit の SHA）は上書き禁止にし、同じ SHA のイメージがあれば、作らずにその digest を使う | 再実行で中身が変わらず、push も失敗しない。タグの付いたイメージは削除できなくなるので、自動の片付けは置かない（効かないため） | 上書きできるタグと自動の片付け |
| D13 | `cpu_idle = true` と `deletion_protection = true` を明示する | 前者は、`resources` を書くと既定から外れ、待機中も課金される。後者は、作成に失敗して tainted になったサービスを、次の適用が作り直すのを止める | 既定値に任せる |

**サービスアカウントの権限**

| アカウント | 使う人 | 権限 |
|---|---|---|
| `…-app` | Cloud Run | Firestore の読み書き、キューへの追加、`…-tasks` としてタスクに署名、`allowed-recipient-emails` の読み取り |
| `…-tasks` | Cloud Tasks | なし（アプリが送り元を確かめるための名前） |
| `…-deploy` | GitHub Actions（デプロイ） | アプリのリポジトリへの push、このサービスの更新、`…-app` を実行用に指定すること |
| `…-plan`（`dev` だけ） | GitHub Actions（PR と main の `terraform-plan.yml`） | 設定の読み取り、`app/` の下の state の読み取り。秘密の値・Firestore の文書・ログは読めない |

---

## Patterns to Mirror

### NAMING_CONVENTION

SOURCE: `infra/bootstrap/main.tf:1-18`

```hcl
locals {
  name_prefix = "vivastack-invoice-${var.environment}"
}

resource "google_project_service" "this" {
  for_each = local.services

  service            = each.value
  disable_on_destroy = false
}
```

### ERROR_HANDLING

SOURCE: `infra/bootstrap/variables.tf:6-14`

```hcl
variable "environment" {
  description = "Environment name. Used for labels and resource names."
  type        = string

  validation {
    condition     = contains(["dev", "prod"], var.environment)
    error_message = "environment must be \"dev\" or \"prod\"."
  }
}
```

### WORKFLOW_PATTERN

SOURCE: `.github/workflows/ci.yml:23-30`（action は SHA で固定し、版をコメントに書く。checkout は `persist-credentials: false`）

```yaml
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1  # v7.0.1
        with:
          persist-credentials: false
```

### TEST_STRUCTURE

SOURCE: `app/tests/app.test.ts:52-62`（Arrange・Act・Assert を空行で分け、英語の文で名前を付ける）

ログ・データアクセス・サービス層の新しいコードはない。

---

## Files to Change

| File | Action | スライス | Justification |
|---|---|---|---|
| `infra/modules/gcp-app/{versions,variables,main,identities,service,github,plan-access,outputs}.tf` | CREATE | 1 | `dev`・`prod` 共通のモジュール |
| `infra/envs/dev/main.tf`・`infra/envs/prod/main.tf` | CREATE | 1（`dev`）・2（`prod`） | 環境ごとの値と state の場所 |
| `infra/{modules/gcp-app,envs/dev,envs/prod}/.terraform.lock.hcl` | CREATE | 1（`prod` は 2） | `terraform init` が作る。commit する |
| `infra/modules/gcp-app/tests/module.tftest.hcl` | CREATE | 1 | モジュールのテスト（外部に接続しない） |
| `.github/workflows/ci.yml` | UPDATE | 1・2 | Terraform の検査（1）、再利用・`/health`・`prod` の検査（2） |
| `infra/README.md` | UPDATE | 1・2 | 適用・秘密の値・デプロイの手順 |
| `AGENTS.md` | UPDATE | 1・2 | コマンドと CI・デプロイの説明 |
| `app/src/app.ts`・`app/src/config/env.ts`・`app/src/index.ts`・`app/Dockerfile` | UPDATE | 2 | `/health` と版 |
| `app/tests/app.test.ts`・`app/tests/startup.test.ts`・`app/tests/config/env.test.ts` | UPDATE | 2 | 上のテスト |
| `.github/workflows/{deploy,deploy-dev,deploy-prod,terraform-plan}.yml` | CREATE | 2 | デプロイと `terraform plan` |
| `.gitignore` | UPDATE | 2 | `gha-creds-*.json` |
| `docs/PRPs/prds/vivastack-invoice.prd.md` | UPDATE | 2・3 | 変更の表・`/health`（2）、Status（3） |
| `docs/PRPs/reports/phase-3-infra-deploy-report.md` | CREATE | 1〜3 | 実装と受入の記録 |

## NOT Building

- `prod` の GCP プロジェクト・bootstrap の適用・`terraform apply`・`deploy-prod.yml` の実行（Phase 7）
- Slack・Gemini・Drive・Gmail の設定の Cloud Run への結線と、値の投入（Phase 4・5）
- Gmail の認可のやり直し（T13 の後）
- Cloud Scheduler、Firestore の索引・TTL（Phase 4〜6）
- CI からの `terraform apply`、`prod` への PR の `plan`
- エラーのアラート・Dependabot（GATE 1 の 4・5 の推奨どおりなら）
- 公開用と非公開用のサービスの分割（GATE 1 の 8 の推奨どおりなら）
- commit の SHA を隠すこと（S-L2。リポジトリは非公開で、SHA から中身は読めない）
- 独自ドメイン・ロードバランサー・VPC・Cloud Armor
- `infra/bootstrap/` のコードの変更（検証用のサービスアカウントのコードは、`prod` の検証で使うことがあるので残す）

---

## スライス

上限: 本番コード 600 行・15 ファイル（1 スライスあたり）

| # | タスク | 内容 | 見込み（本番コード） | ブランチ | Status | PR |
|---|---|---|---|---|---|---|
| 1 | 1, 2, 3 | Terraform のモジュールと `dev` の設定、CI での検査。マージの直後に Task 4 の適用を始められる | 約 570 行・12 ファイル（うち lock が 44 行・2 ファイル） | `feat/phase-3` | complete | #9 |
| 2 | 5, 6 | `prod` の設定、デプロイのワークフロー、`terraform plan`、`/health` と版。マージすると最初のデプロイが走る | 約 360 行・12 ファイル（うち lock が 22 行・1 ファイル） | `feat/phase-3-s2` | complete | #10 |
| 3 | 4, 7, 8, 9, 10 | 適用・開発環境での受入・片付け・記録（受入スライス）。**Task 4 の実行はスライス 1 のマージの直後に先行する** | 0 行・0 ファイル | `feat/phase-3-s3` | complete | #13 |

- `prod` の設定は Phase 7 まで適用しないので、使う側の `deploy-prod.yml` と同じスライス 2 に置く。これで、どちらのスライスも上限に収まる。
- **infra の修正は、スライスの PR に混ぜない。** Task 4 で見つかった修正と、スライス 2 の PR で分かった `plan` 用の権限の不足は、main から切った小さい PR（`fix/phase-3-infra-<内容>`）で直し、マージ → main から適用 → 続きの作業、の順にする。前者はスライス 2 を始める前に終える。Task 7〜9 で見つかったものも同じ。
- `phase-implementer` に渡すのは、スライス 1 の Task 1〜3 と、スライス 2 の Task 5・6 である。どちらも GCP・GitHub の設定に触れず、人を待たずに終わる。Task 4・7〜10 はメインのセッションが行う。

### 順番と担当

```text
スライス 1 [A] Task 1〜3 ─ PR ─ マージ（GCP には何も起きない）
   ↓
Task 4 [承認] 適用 1 回目：API と秘密の値の入れ物（14 件の追加）
       [人]   許可する宛先を Secret Manager に入れる（版 1）
       [承認] 適用 2 回目：残り（23 件の追加。Cloud Run は見本のイメージ）
       （修正が要れば、小さい infra の PR ─ マージ ─ main から適用。終わるまで先へ進まない）
   ↓
スライス 2 [A] Task 5・6 ─ PR（ここで terraform-plan.yml が初めて動く。
       権限が足りなければ、小さい infra の PR ─ マージ ─ main から適用 ─ 再実行）─ マージ
   ↓     deploy-dev.yml が自動で走り、最初のデプロイになる
スライス 3  Task 7 [A] ─ Task 8 [承認] ─ Task 9 [承認]・[人] ─ Task 10 [A] ─ PR
```

**順番を守らないと起きること**

| 状態 | 起きること | 直し方 |
|---|---|---|
| 許可する宛先の版 1 がないまま、2 回目の適用をする | Cloud Run の作成が、秘密の値の参照の確認で失敗する見込み。ほかのリソースは作られる | 値を入れて、`plan` からやり直す。サービスだけが残ったら、README の 8 の (d) のとおりに戻す |
| 2 回目の適用の前に、スライス 2 の PR を作る | `terraform-plan.yml` が認証で失敗する（連携の設定も、アカウントもない） | 適用してから、ジョブを再実行する |
| 2 回目の適用の前に、スライス 2 をマージする | `deploy-dev.yml` の検査は通り、認証で失敗する。GCP には何も起きない | 適用してから、`deploy-dev.yml` を main で手動実行する |
| 2 回目以降の適用の途中で、main のデプロイが入る | 適用が、`plan` のときの古いイメージに黙って巻き戻す見込み（README の 8 の (c)） | 適用の後に版を確かめ、違えば main で手動デプロイする |
| infra の変更をマージして、適用していない | main の `terraform-plan.yml` が失敗のままになる | main から適用し、再実行して成功させる |
| `PROD_PROJECT_ID`・`PROD_PROJECT_NUMBER` がない（Phase 7 まで） | `deploy-prod.yml` は、最初の手順でメッセージを出して失敗する | Phase 7 で登録する |

GitHub 側の設定（変数・秘密の値・environment）は、`dev` では要らない。プロジェクト ID と番号は秘密でなく、`deploy.yml` と `terraform-plan.yml` に直接書く。

---

## Step-by-Step Tasks

担当の印は `infra/README.md` と同じ：**[A]** エージェントだけ、**[承認]** ユーザーの了承を得てメインのセッション、**[人]** 人の操作。

コードは、すべて試作で動かした（`terraform validate`・`terraform test` 7 件・`pnpm check` 179 件・`actionlint`・`yamllint`・`trivy`・イメージの起動・`deploy.yml` の「環境の選択」と「main の commit の確認」のシェル）。このまま使う。GitHub Actions と GCP の上では、まだ動かしていない。

### スライス 1

#### Task 1: [A] モジュールのテストとモジュール

- **ACTION**: `infra/modules/gcp-app/` を作る。先にテストを書いて失敗を確かめ（RED）、次に 8 つの `.tf` を書く（GREEN）。
- **IMPLEMENT**:

`infra/modules/gcp-app/tests/module.tftest.hcl`

```hcl
# Runs offline. `apply` against the mock provider creates nothing.
mock_provider "google" {
  mock_resource "google_service_account" {
    defaults = {
      name   = "projects/p/serviceAccounts/mock@p.iam.gserviceaccount.com"
      email  = "mock@p.iam.gserviceaccount.com"
      member = "serviceAccount:mock@p.iam.gserviceaccount.com"
    }
  }

  mock_resource "google_iam_workload_identity_pool" {
    defaults = {
      name = "projects/1/locations/global/workloadIdentityPools/mock"
    }
  }
}

variables {
  project_id                 = "vivastack-invoice-dev-000000"
  environment                = "dev"
  approver_user_ids          = ["*"]
  allowed_recipients_version = "1"
}

run "dev_accepts_only_known_workflows" {
  assert {
    condition = google_iam_workload_identity_pool_provider.github.attribute_mapping["attribute.access"] == join("", [
      "((assertion.event_name == 'push' || assertion.event_name == 'workflow_dispatch')",
      " && assertion.workflow_ref == 'vivagain/vivastack-invoice-agent/.github/workflows/deploy-dev.yml@refs/heads/main'",
      " && assertion.job_workflow_ref == 'vivagain/vivastack-invoice-agent/.github/workflows/deploy.yml@refs/heads/main') ? 'deploy'",
      " : ((assertion.event_name == 'pull_request'",
      " && assertion.workflow_ref.startsWith('vivagain/vivastack-invoice-agent/.github/workflows/terraform-plan.yml@refs/pull/'))",
      " || ((assertion.event_name == 'push' || assertion.event_name == 'workflow_dispatch')",
      " && assertion.workflow_ref == 'vivagain/vivastack-invoice-agent/.github/workflows/terraform-plan.yml@refs/heads/main')) ? 'plan'",
      " : 'none'",
    ])
    error_message = "dev must accept only push and workflow_dispatch of deploy-dev.yml with deploy.yml of main, and terraform-plan.yml on pull requests and on main."
  }

  assert {
    condition     = google_iam_workload_identity_pool_provider.github.attribute_condition == "assertion.repository_id == '1506935399' && attribute.access != 'none'"
    error_message = "Tokens of other repositories and other workflows must be refused."
  }

  assert {
    condition     = endswith(google_service_account_iam_member.deploy_federation.member, "/attribute.access/deploy") && endswith(google_service_account_iam_member.plan_federation[0].member, "/attribute.access/plan")
    error_message = "Each service account must accept only its own kind of access."
  }
}

# TC-NFR-04-01 (the condition; the refusal itself is checked in prod in Phase 7)
run "prod_deploys_from_version_tags_only" {
  variables {
    project_id                 = "vivastack-invoice-prod-000000"
    environment                = "prod"
    approver_user_ids          = ["U0000001"]
    allowed_recipients_version = null
  }

  assert {
    condition = google_iam_workload_identity_pool_provider.github.attribute_mapping["attribute.access"] == join("", [
      "(assertion.workflow_ref.startsWith('vivagain/vivastack-invoice-agent/.github/workflows/deploy-prod.yml@refs/tags/v')",
      " && assertion.event_name == 'workflow_dispatch'",
      " && assertion.job_workflow_ref == 'vivagain/vivastack-invoice-agent/.github/workflows/deploy.yml@refs/heads/main') ? 'deploy'",
      " : (false) ? 'plan' : 'none'",
    ])
    error_message = "prod must accept only deploy-prod.yml, started by hand on a v* tag, with deploy.yml of main."
  }

  assert {
    condition     = length(google_service_account.plan) == 0 && length(google_project_iam_member.plan) == 0
    error_message = "Pull requests must have no access to prod."
  }

  assert {
    condition     = !contains(google_cloud_run_v2_service.app.template[0].containers[0].env[*].name, "ALLOWED_RECIPIENT_EMAILS")
    error_message = "prod runs without a recipient restriction when no version is given."
  }
}

run "dev_service_settings" {
  assert {
    condition = {
      for e in google_cloud_run_v2_service.app.template[0].containers[0].env : e.name => e.value if e.name != "ALLOWED_RECIPIENT_EMAILS"
      } == {
      APP_ENV               = "dev"
      APPROVER_USER_IDS     = "*"
      INVOICE_FILE_PREFIXES = "VS,VG"
    }
    error_message = "The service must receive the settings that the app requires at startup."
  }

  assert {
    condition = one([
      for e in google_cloud_run_v2_service.app.template[0].containers[0].env : e.value_source[0].secret_key_ref[0].version if e.name == "ALLOWED_RECIPIENT_EMAILS"
    ]) == "1"
    error_message = "The recipient addresses must come from a pinned secret version."
  }

  assert {
    condition     = google_cloud_run_v2_service.app.template[0].containers[0].resources[0].cpu_idle && google_cloud_run_v2_service.app.deletion_protection
    error_message = "CPU must be billed only during requests, and Terraform must not replace the service."
  }

  assert {
    condition     = keys(google_secret_manager_secret_iam_member.app) == ["allowed-recipient-emails"]
    error_message = "The app must read only the secrets that it uses."
  }

  assert {
    condition     = google_artifact_registry_repository.app.docker_config[0].immutable_tags
    error_message = "Image tags must be immutable, because deploy.yml reuses them."
  }

  # The secret that the app reads is the one for recipients, and nothing else.
  assert {
    condition = one([
      for e in google_cloud_run_v2_service.app.template[0].containers[0].env : e.value_source[0].secret_key_ref[0].secret if e.name == "ALLOWED_RECIPIENT_EMAILS"
    ]) == "vivastack-invoice-dev-allowed-recipient-emails"
    error_message = "ALLOWED_RECIPIENT_EMAILS must come from the allowed-recipient-emails secret."
  }

  assert {
    condition     = google_cloud_run_v2_service.app.invoker_iam_disabled
    error_message = "Slack cannot send a Google token, so the service must be open to calls (the app checks them)."
  }

  assert {
    condition = (
      google_cloud_run_v2_service.app.template[0].containers[0].startup_probe[0].http_get[0].path == "/health"
      && google_cloud_run_v2_service.app.template[0].scaling[0].max_instance_count == 2
    )
    error_message = "The startup probe must call /health, and the service must stay within 2 instances."
  }

  assert {
    condition     = google_cloud_tasks_queue.app.retry_config[0].max_attempts == 5 && google_cloud_tasks_queue.app.retry_config[0].max_retry_duration == "1200s"
    error_message = "The queue must stop retrying within the time that the revoke batch relies on."
  }
}

# The roles that each account holds. A wider role would pass every other check.
run "dev_roles" {
  assert {
    condition     = google_project_iam_member.app_firestore.role == "roles/datastore.user"
    error_message = "The app must use Firestore as a user of the data only."
  }

  assert {
    condition     = google_cloud_run_v2_service_iam_member.deploy_developer.role == "roles/run.developer"
    error_message = "The deploy account must be a Cloud Run developer, not an admin."
  }

  assert {
    condition     = google_artifact_registry_repository_iam_member.deploy_writer.role == "roles/artifactregistry.writer"
    error_message = "The deploy account must only write images."
  }
}

# `terraform plan` reads state files. Anything it can read must never hold secrets or personal data.
run "dev_plan_access_is_narrow" {
  assert {
    condition = (
      google_storage_bucket_iam_member.plan_read[0].role == "roles/storage.objectViewer"
      && google_storage_bucket_iam_member.plan_read[0].bucket == "vivastack-invoice-dev-000000-tfstate"
      && google_storage_bucket_iam_member.plan_read[0].condition[0].expression == "resource.name.startsWith(\"projects/_/buckets/vivastack-invoice-dev-000000-tfstate/objects/app/\")"
    )
    error_message = "The plan account must read only the objects under app/ of the state bucket."
  }

  assert {
    condition = length([
      for permission in google_project_iam_custom_role.plan[0].permissions : permission
      if anytrue([for prefix in ["secretmanager.versions.", "datastore.entities.", "logging.", "storage.objects."] : startswith(permission, prefix)])
    ]) == 0
    error_message = "The plan role must not read secret values, Firestore documents, logs or objects."
  }
}

run "dev_requires_recipients" {
  command = plan

  variables {
    allowed_recipients_version = null
  }

  expect_failures = [var.allowed_recipients_version]
}

run "refuses_latest" {
  command = plan

  variables {
    allowed_recipients_version = "latest"
  }

  expect_failures = [var.allowed_recipients_version]
}

run "refuses_mismatched_project" {
  command = plan

  variables {
    environment = "prod"
  }

  expect_failures = [var.environment]
}

run "refuses_empty_approvers" {
  command = plan

  variables {
    approver_user_ids = []
  }

  expect_failures = [var.approver_user_ids]
}

run "refuses_malformed_approvers" {
  command = plan

  variables {
    approver_user_ids = ["U0000001", "not-an-id"]
  }

  expect_failures = [var.approver_user_ids]
}

run "refuses_wildcard_among_approvers" {
  command = plan

  variables {
    approver_user_ids = ["*", "U0000001"]
  }

  expect_failures = [var.approver_user_ids]
}

run "refuses_empty_file_prefixes" {
  command = plan

  variables {
    invoice_file_prefixes = []
  }

  expect_failures = [var.invoice_file_prefixes]
}

run "refuses_malformed_file_prefixes" {
  command = plan

  variables {
    invoice_file_prefixes = ["VS", "vg"]
  }

  expect_failures = [var.invoice_file_prefixes]
}
```

`infra/modules/gcp-app/versions.tf`

```hcl
terraform {
  required_version = ">= 1.14.0"

  required_providers {
    google = {
      source  = "hashicorp/google"
      version = "~> 8.12"
    }
  }
}
```

`infra/modules/gcp-app/variables.tf`

```hcl
variable "project_id" {
  description = "GCP project ID of the environment."
  type        = string
}

variable "environment" {
  description = "Environment name. Becomes APP_ENV and part of every resource name."
  type        = string

  validation {
    condition     = contains(["dev", "prod"], var.environment)
    error_message = "environment must be \"dev\" or \"prod\"."
  }

  # APP_ENV decides whether the recipient guard is mandatory, so it must match the project (NFR-02).
  validation {
    condition     = startswith(var.project_id, "vivastack-invoice-${var.environment}-")
    error_message = "project_id must start with \"vivastack-invoice-<environment>-\"."
  }
}

variable "region" {
  description = "Region of the regional resources."
  type        = string
  default     = "asia-northeast1"
}

variable "approver_user_ids" {
  description = "Slack user IDs allowed to approve, or [\"*\"] for everyone."
  type        = list(string)

  validation {
    condition     = length(var.approver_user_ids) > 0
    error_message = "approver_user_ids must not be empty."
  }

  # The same rule as APPROVER_USER_IDS in app/src/config/env.ts, so that a mistake fails here, not at startup.
  validation {
    condition     = (length(var.approver_user_ids) == 1 && var.approver_user_ids[0] == "*") || alltrue([for id in var.approver_user_ids : can(regex("^[UW][A-Z0-9]+$", id))])
    error_message = "approver_user_ids must be [\"*\"] alone, or Slack user IDs such as \"U0123ABCD\"."
  }
}

variable "invoice_file_prefixes" {
  description = "Accepted prefixes of invoice file names."
  type        = list(string)
  default     = ["VS", "VG"]

  # The same rule as INVOICE_FILE_PREFIXES in app/src/config/env.ts.
  validation {
    condition     = length(var.invoice_file_prefixes) > 0 && alltrue([for prefix in var.invoice_file_prefixes : can(regex("^[A-Z]+$", prefix))])
    error_message = "invoice_file_prefixes must list one or more prefixes of uppercase letters."
  }
}

variable "allowed_recipients_version" {
  description = "Version of the allowed-recipient-emails secret to use. Null means no restriction, which only prod may choose."
  type        = string
  nullable    = true

  validation {
    condition     = var.environment == "prod" || var.allowed_recipients_version != null
    error_message = "allowed_recipients_version is required unless environment is \"prod\"."
  }

  validation {
    condition     = var.allowed_recipients_version == null || can(regex("^[1-9][0-9]*$", var.allowed_recipients_version))
    error_message = "allowed_recipients_version must be a version number (not \"latest\")."
  }
}
```

`infra/modules/gcp-app/main.tf`

```hcl
locals {
  name_prefix = "vivastack-invoice-${var.environment}"

  # The five APIs that infra/bootstrap enables are not repeated here.
  services = toset([
    "artifactregistry.googleapis.com",
    "cloudtasks.googleapis.com",
    "firestore.googleapis.com",
    "generativelanguage.googleapis.com",
    "run.googleapis.com",
    "secretmanager.googleapis.com",
    "sheets.googleapis.com",
    "sts.googleapis.com",
  ])

  # Containers only. People add the values, so no secret reaches the state.
  secrets = toset([
    "allowed-recipient-emails",
    "gemini-api-key",
    "gmail-oauth-client",
    "gmail-refresh-token",
    "slack-bot-token",
    "slack-signing-secret",
  ])
}

resource "google_project_service" "this" {
  for_each = local.services

  service            = each.value
  disable_on_destroy = false
}

resource "google_artifact_registry_repository" "app" {
  repository_id = "${local.name_prefix}-app"
  location      = var.region
  format        = "DOCKER"

  # deploy.yml names an image after its commit and reuses it, so a tag must never move.
  # Tagged images cannot be deleted in this mode, so a cleanup policy would have no effect.
  docker_config {
    immutable_tags = true
  }

  depends_on = [google_project_service.this]
}

resource "google_secret_manager_secret" "this" {
  for_each = local.secrets

  secret_id = "${local.name_prefix}-${each.value}"

  replication {
    user_managed {
      replicas {
        location = var.region
      }
    }
  }

  depends_on = [google_project_service.this]
}

resource "google_firestore_database" "this" {
  name                    = "${local.name_prefix}-db"
  location_id             = var.region
  type                    = "FIRESTORE_NATIVE"
  delete_protection_state = "DELETE_PROTECTION_ENABLED"

  depends_on = [google_project_service.this]
}

# A task stops only after both limits are reached, so one that fails at once is tried more than 5 times.
# With the 300 s request timeout of the service, the last attempt ends within about 30 minutes of the
# first one, under the 1 hour that the revoke batch relies on.
resource "google_cloud_tasks_queue" "app" {
  name     = "${local.name_prefix}-app"
  location = var.region

  retry_config {
    max_attempts       = 5
    max_retry_duration = "1200s"
    min_backoff        = "10s"
    max_backoff        = "300s"
    max_doublings      = 4
  }

  depends_on = [google_project_service.this]
}
```

`infra/modules/gcp-app/identities.tf`

```hcl
resource "google_service_account" "app" {
  account_id   = "${local.name_prefix}-app"
  display_name = "Cloud Run service"
}

# Cloud Tasks signs its requests as this account. The app checks it (NFR-01).
resource "google_service_account" "tasks" {
  account_id   = "${local.name_prefix}-tasks"
  display_name = "Cloud Tasks caller"
}

resource "google_project_iam_member" "app_firestore" {
  project = var.project_id
  role    = "roles/datastore.user"
  member  = google_service_account.app.member
}

resource "google_cloud_tasks_queue_iam_member" "app_enqueuer" {
  name     = google_cloud_tasks_queue.app.name
  location = google_cloud_tasks_queue.app.location
  role     = "roles/cloudtasks.enqueuer"
  member   = google_service_account.app.member
}

resource "google_service_account_iam_member" "app_acts_as_tasks" {
  service_account_id = google_service_account.tasks.name
  role               = "roles/iam.serviceAccountUser"
  member             = google_service_account.app.member
}

# Only the secrets that the service reads today. Each phase adds the ones it connects.
resource "google_secret_manager_secret_iam_member" "app" {
  for_each = toset(["allowed-recipient-emails"])

  secret_id = google_secret_manager_secret.this[each.value].id
  role      = "roles/secretmanager.secretAccessor"
  member    = google_service_account.app.member
}
```

`infra/modules/gcp-app/service.tf`

```hcl
resource "google_cloud_run_v2_service" "app" {
  name     = "${local.name_prefix}-app"
  location = var.region
  ingress  = "INGRESS_TRAFFIC_ALL"

  # Slack cannot send a Google token. The app verifies Slack signatures and OIDC tokens itself (NFR-01).
  invoker_iam_disabled = true

  # A failed creation leaves the service tainted. This stops the next apply from replacing it.
  deletion_protection = true

  template {
    service_account = google_service_account.app.email
    timeout         = "300s"

    scaling {
      min_instance_count = 0
      max_instance_count = 2
    }

    containers {
      # Placeholder for the first apply. deploy.yml replaces it, and ignore_changes keeps the result.
      image = "us-docker.pkg.dev/cloudrun/container/hello"

      resources {
        # CPU only during requests. Without this line, a `resources` block switches it off.
        cpu_idle = true

        limits = {
          cpu    = "1"
          memory = "512Mi"
        }
      }

      env {
        name  = "APP_ENV"
        value = var.environment
      }

      env {
        name  = "APPROVER_USER_IDS"
        value = join(",", var.approver_user_ids)
      }

      env {
        name  = "INVOICE_FILE_PREFIXES"
        value = join(",", var.invoice_file_prefixes)
      }

      dynamic "env" {
        for_each = var.allowed_recipients_version[*]

        content {
          name = "ALLOWED_RECIPIENT_EMAILS"

          value_source {
            secret_key_ref {
              secret  = google_secret_manager_secret.this["allowed-recipient-emails"].secret_id
              version = env.value
            }
          }
        }
      }

      startup_probe {
        period_seconds    = 5
        timeout_seconds   = 3
        failure_threshold = 12

        http_get {
          path = "/health"
        }
      }
    }
  }

  lifecycle {
    ignore_changes = [
      client,
      client_version,
      template[0].containers[0].image,
      template[0].labels,
      template[0].annotations,
    ]
  }

  depends_on = [
    google_project_service.this,
    google_secret_manager_secret_iam_member.app,
  ]
}
```

`infra/modules/gcp-app/github.tf`

```hcl
locals {
  # Numeric IDs cannot be reused by someone else after a rename or a deletion.
  github_repository    = "vivagain/vivastack-invoice-agent"
  github_repository_id = "1506935399"

  workflows = "${local.github_repository}/.github/workflows"

  # The deploying job must run deploy.yml as it is on main. Editing the caller on a tag is not enough.
  runs_main_deploy = "assertion.job_workflow_ref == '${local.workflows}/deploy.yml@refs/heads/main'"

  # Only these events may deploy or plan from main. A trigger added later (pull_request_target, for one)
  # then gets no access until it is listed here.
  push_or_manual = "(assertion.event_name == 'push' || assertion.event_name == 'workflow_dispatch')"

  # Who may deploy: dev from main, prod from a v* tag started by hand (PRD change 11).
  deploy_conditions = {
    dev  = "${local.push_or_manual} && assertion.workflow_ref == '${local.workflows}/deploy-dev.yml@refs/heads/main' && ${local.runs_main_deploy}"
    prod = "assertion.workflow_ref.startsWith('${local.workflows}/deploy-prod.yml@refs/tags/v') && assertion.event_name == 'workflow_dispatch' && ${local.runs_main_deploy}"
  }
  # Who may read dev for `terraform plan`. A pull request can edit terraform-plan.yml itself, so this
  # does not hold back people who can push. What limits them is the role in plan-access.tf.
  plan_conditions = {
    dev = join(" || ", [
      "(assertion.event_name == 'pull_request' && assertion.workflow_ref.startsWith('${local.workflows}/terraform-plan.yml@refs/pull/'))",
      "(${local.push_or_manual} && assertion.workflow_ref == '${local.workflows}/terraform-plan.yml@refs/heads/main')",
    ])
    prod = "false"
  }

  deploy_condition = local.deploy_conditions[var.environment]
  plan_condition   = local.plan_conditions[var.environment]
  plan_enabled     = var.environment == "dev"

  principal_prefix = "principalSet://iam.googleapis.com/${google_iam_workload_identity_pool.github.name}/attribute.access"
}

resource "google_iam_workload_identity_pool" "github" {
  workload_identity_pool_id = "${local.name_prefix}-github"
  display_name              = "GitHub Actions"

  depends_on = [google_project_service.this]
}

resource "google_iam_workload_identity_pool_provider" "github" {
  workload_identity_pool_id          = google_iam_workload_identity_pool.github.workload_identity_pool_id
  workload_identity_pool_provider_id = "github-actions"
  display_name                       = "GitHub Actions"

  attribute_mapping = {
    "google.subject"   = "assertion.sub"
    "attribute.access" = "(${local.deploy_condition}) ? 'deploy' : (${local.plan_condition}) ? 'plan' : 'none'"
  }
  attribute_condition = "assertion.repository_id == '${local.github_repository_id}' && attribute.access != 'none'"

  oidc {
    issuer_uri = "https://token.actions.githubusercontent.com"
  }
}

resource "google_service_account" "deploy" {
  account_id   = "${local.name_prefix}-deploy"
  display_name = "GitHub Actions deploy"
}

resource "google_service_account_iam_member" "deploy_federation" {
  service_account_id = google_service_account.deploy.name
  role               = "roles/iam.workloadIdentityUser"
  member             = "${local.principal_prefix}/deploy"
}

resource "google_artifact_registry_repository_iam_member" "deploy_writer" {
  repository = google_artifact_registry_repository.app.name
  location   = google_artifact_registry_repository.app.location
  role       = "roles/artifactregistry.writer"
  member     = google_service_account.deploy.member
}

resource "google_cloud_run_v2_service_iam_member" "deploy_developer" {
  name     = google_cloud_run_v2_service.app.name
  location = google_cloud_run_v2_service.app.location
  role     = "roles/run.developer"
  member   = google_service_account.deploy.member
}

resource "google_service_account_iam_member" "deploy_acts_as_app" {
  service_account_id = google_service_account.app.name
  role               = "roles/iam.serviceAccountUser"
  member             = google_service_account.deploy.member
}
```

`infra/modules/gcp-app/plan-access.tf`

```hcl
# Read access for `terraform plan` in GitHub Actions. It covers the settings that Terraform refreshes,
# not Firestore documents, logs or secret values (roles/viewer would include the first two).
# projects.getIamPolicy is needed to refresh google_project_iam_member; it also shows who else has access.
resource "google_service_account" "plan" {
  count = local.plan_enabled ? 1 : 0

  account_id   = "${local.name_prefix}-plan"
  display_name = "GitHub Actions terraform plan"
}

resource "google_service_account_iam_member" "plan_federation" {
  count = local.plan_enabled ? 1 : 0

  service_account_id = google_service_account.plan[0].name
  role               = "roles/iam.workloadIdentityUser"
  member             = "${local.principal_prefix}/plan"
}

resource "google_project_iam_custom_role" "plan" {
  count = local.plan_enabled ? 1 : 0

  role_id     = "vivastackInvoice${title(var.environment)}Plan"
  title       = "${local.name_prefix}-plan"
  description = "Reads the settings that Terraform manages."
  permissions = [
    "artifactregistry.repositories.get",
    "artifactregistry.repositories.getIamPolicy",
    "cloudtasks.queues.get",
    "cloudtasks.queues.getIamPolicy",
    "datastore.databases.get",
    "datastore.databases.getMetadata",
    "iam.googleapis.com/workloadIdentityPoolProviders.get",
    "iam.googleapis.com/workloadIdentityPools.get",
    # The provider also lists the attestation rules when it reads the pool
    "iam.googleapis.com/workloadIdentityPools.getAttestationRules",
    "iam.roles.get",
    "iam.serviceAccounts.get",
    "iam.serviceAccounts.getIamPolicy",
    "resourcemanager.projects.get",
    "resourcemanager.projects.getIamPolicy",
    "run.services.get",
    "run.services.getIamPolicy",
    "secretmanager.secrets.get",
    "secretmanager.secrets.getIamPolicy",
    "serviceusage.services.get",
    "serviceusage.services.list",
    "storage.buckets.getIamPolicy",
  ]
}

resource "google_project_iam_member" "plan" {
  count = local.plan_enabled ? 1 : 0

  project = var.project_id
  role    = google_project_iam_custom_role.plan[0].id
  member  = google_service_account.plan[0].member
}

# Listing shows object names only. Reading is limited to the state of this configuration. What we write
# there (variables and resource values) must never be a secret value, an email address of a person or a
# name. Slack user IDs are fine. The one exception is what the provider records by itself: the Cloud Run
# `creator` and `last_modifier` hold the email address of whoever created or updated the service. Only
# people who can write to the repository can read them, and projects.getIamPolicy shows the same addresses.
resource "google_storage_bucket_iam_member" "plan_list" {
  count = local.plan_enabled ? 1 : 0

  bucket = "${var.project_id}-tfstate"
  role   = "roles/storage.legacyBucketReader"
  member = google_service_account.plan[0].member
}

resource "google_storage_bucket_iam_member" "plan_read" {
  count = local.plan_enabled ? 1 : 0

  bucket = "${var.project_id}-tfstate"
  role   = "roles/storage.objectViewer"
  member = google_service_account.plan[0].member

  condition {
    title      = "app-state-only"
    expression = "resource.name.startsWith(\"projects/_/buckets/${var.project_id}-tfstate/objects/app/\")"
  }
}
```

`infra/modules/gcp-app/outputs.tf`

```hcl
output "app_service_account_email" {
  description = "Runtime service account. The Drive folder and the spreadsheet are shared with it."
  value       = google_service_account.app.email
}
```

- **MIRROR**: NAMING_CONVENTION・ERROR_HANDLING
- **GOTCHA**:
  - サービスアカウントの ID は 30 文字まで。いちばん長い `vivastack-invoice-prod-deploy` で 29 文字。
  - WIF の対応付けの文字列は、テストが一字一句を見ている。書き換えるときはテストも直す。
  - 秘密の値を Terraform で扱わない（`google_secret_manager_secret_version` を作らない）。state に残るため。
  - `.gitignore` は `lib/` と `env/` を除いている。`infra/envs/`・`infra/modules/` は当たらない（確認済み）。
- **VALIDATE**: `terraform -chdir=infra/modules/gcp-app init -input=false && terraform -chdir=infra/modules/gcp-app test` が 13 件とも成功。GCP の認証は要らない。

#### Task 2: [A] `dev` の設定

- **ACTION**: `dev` の呼び出しを作り、`terraform init -backend=false` で lock ファイルを作る。
- **IMPLEMENT**:

`infra/envs/dev/main.tf`

```hcl
terraform {
  required_version = ">= 1.14.0"

  required_providers {
    google = {
      source  = "hashicorp/google"
      version = "~> 8.12"
    }
  }

  backend "gcs" {
    bucket = "vivastack-invoice-dev-518512-tfstate"
    prefix = "app"
  }
}

locals {
  project_id  = "vivastack-invoice-dev-518512"
  environment = "dev"
}

provider "google" {
  project = local.project_id
  region  = "asia-northeast1"

  default_labels = {
    owner       = "vivastack"
    project     = "vivastack-invoice"
    environment = local.environment
  }
}

module "app" {
  source = "../../modules/gcp-app"

  project_id                 = local.project_id
  environment                = local.environment
  approver_user_ids          = ["*"]
  allowed_recipients_version = "1"
}

output "app_service_account_email" {
  description = "Runtime service account."
  value       = module.app.app_service_account_email
}
```

- **GOTCHA**: 環境ごとにディレクトリを分け、`dev` のバケットは直接書く。`dev` の値を `prod` の state に適用する取り違えを防ぐため。state の `prefix` は `app`（bootstrap は `bootstrap`）で、`plan` 用の権限の条件（`objects/app/`）と揃える。
- **VALIDATE**: `terraform validate` が成功し、`terraform fmt -check -recursive infra` に差分がない。2 つの `.terraform.lock.hcl` が git の対象になっている。

#### Task 3: [A] CI の検査と手順書

- **ACTION**: `ci.yml` の `tooling` の前に次のジョブを足し、`infra/README.md` と `AGENTS.md` を直す。
- **IMPLEMENT**:

```yaml
  infra:
    name: Terraform checks
    runs-on: ubuntu-latest
    timeout-minutes: 10
    defaults:
      run:
        working-directory: infra
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1  # v7.0.1
        with:
          persist-credentials: false
      - uses: hashicorp/setup-terraform@dfe3c3f87815947d99a8997f908cb6525fc44e9e  # v4.0.1
        with:
          terraform_version: 1.14.0
          terraform_wrapper: false
      - run: terraform fmt -check -recursive -diff
      - name: Validate
        run: |
          for dir in bootstrap envs/dev modules/gcp-app; do
            echo "== $dir"
            terraform -chdir="$dir" init -backend=false -input=false -lockfile=readonly
            terraform -chdir="$dir" validate
          done
      - name: Test the module
        run: terraform -chdir=modules/gcp-app test
      # A secret value written in Terraform ends up in the state, which the plan account can read.
      # Secrets are created empty, and people add the values (infra/README.md, 9).
      - name: No secret values in Terraform
        run: |
          status=0
          grep -rnE --include='*.tf' 'google_secret_manager_secret_version|secret_data' modules envs || status=$?
          case "$status" in
            1) echo "No secret values are written in Terraform." ;;
            0) echo "::error::Do not write a secret value in Terraform. It would be kept in the state."; exit 1 ;;
            *) echo "::error::grep failed (exit status $status)."; exit "$status" ;;
          esac
```

`infra/README.md`（既存の節の番号は変えず、末尾に足す）：

1. 冒頭の「Phase 1 で使う手順を書く」を、Phase 3 以降の手順も含む説明に直す。
2. 「8. アプリのインフラを `dev` に適用する（[承認]）」：下の「README の 8 に書く内容」。
3. 「9. 秘密の値を入れる（[人]）」：6 つの入れ物の名前・入れる時期（「後のフェーズに残すもの」の表）・Task 4 の入力の方法。値を変えたときは、`infra/envs/dev/main.tf` の `allowed_recipients_version` を新しい版にし、infra の PR でマージして適用する。版の番号で固定する理由：変更が PR と新しいリビジョンとして残り、デプロイのときに参照先が確かめられる。`latest` だと、起動の時期で値が変わり、どの値で動いているか分からない。
4. 「5. 検証用のものの片付け」に、Task 9 のコマンドを書く。

**README の 8 に書く内容**

(a) **原則**：適用は常に main から行う。infra の変更は、コードと分けた小さい PR で先にマージして適用し、その後に、それを使うコードの PR をマージする。`app/` の state に、自分で書く設定（変数・リソースの値）として、秘密の値・人のメールアドレス・個人名を入れない。例外は provider が記録する Cloud Run の `creator`・`last_modifier`（読めるのがリポジトリに書き込める人だけで、同じアドレスが `projects.getIamPolicy` でも見えるため）。Slack のユーザー ID は入れてよい。CI が、秘密の値を書く書き方（`google_secret_manager_secret_version`・`secret_data`）を止める（D8）。

(b) **初回**：Task 4 のコマンドと、「順番を守らないと起きること」の表。

(c) **2 回目以降の適用**：保存した `plan` は、そのときの稼働中のイメージを含む。適用までの間に main のデプロイが入ると、`ignore_changes` があっても、古いイメージに黙って巻き戻る見込みである（計画のレビューの推測。実機では未確認）。そこで、次の順で行い、**終わるまで main にマージしない**。スライス 2 のマージの前は `deploy-dev.yml` がなく巻き戻りも起きないので、`gh` の行を除いて行う。

どのブロックも、それだけで動く（シェルを分けても、`cd` と関数の定義を含む）。

```bash
# 1. plan を作る
git switch main && git pull --ff-only
# 実行中・待機中（in_progress・queued・pending）のデプロイがないことを確かめる。
# infra の PR のマージでもデプロイは走るので、終わるのを待つ
gh run list --workflow deploy-dev.yml --limit 5

cd "$(git rev-parse --show-toplevel)/infra/envs/dev"
running_image() {
  gcloud run services describe vivastack-invoice-dev-app \
    --project vivastack-invoice-dev-518512 --region asia-northeast1 \
    --format='value(spec.template.spec.containers[0].image)'
}
terraform init -input=false -lockfile=readonly
running_image > .terraform/planned-image      # .terraform/ は git に入らない
[ -s .terraform/planned-image ] || echo "The running image could not be read. Do not apply."
terraform plan -input=false -out=app.tfplan
# ここで plan の結果を示し、了承を得る
```

```bash
# 2. 適用の直前。違うとき・取れないときは、適用せずにそう表示する（上の 1 から作り直す）
cd "$(git rev-parse --show-toplevel)/infra/envs/dev"
running_image() {
  gcloud run services describe vivastack-invoice-dev-app \
    --project vivastack-invoice-dev-518512 --region asia-northeast1 \
    --format='value(spec.template.spec.containers[0].image)'
}
gh run list --workflow deploy-dev.yml --limit 5
if [ ! -f app.tfplan ]; then
  echo "There is no app.tfplan. Nothing was applied."
elif now="$(running_image)" && [ -n "$now" ] && [ "$now" = "$(cat .terraform/planned-image 2>/dev/null)" ]; then
  # app.tfplan は、適用が成功したときだけ消す。失敗したら残るが、使い回さず、1 から作り直す
  terraform apply -input=false app.tfplan && rm -f app.tfplan
else
  echo "The running image differs from the one at plan time, or could not be read. Nothing was applied."
fi
```

```bash
# 3. 適用の後：イメージが前と同じで、/health の版が最後に成功したデプロイの commit と同じか
cd "$(git rev-parse --show-toplevel)/infra/envs/dev"
running_image() {
  gcloud run services describe vivastack-invoice-dev-app \
    --project vivastack-invoice-dev-518512 --region asia-northeast1 \
    --format='value(spec.template.spec.containers[0].image)'
}
if [ "$(running_image)" = "$(cat .terraform/planned-image 2>/dev/null)" ]; then
  echo "The image is the same as at plan time."
else
  echo "The image differs from the one at plan time."   # 違うときだけ、main をデプロイし直す（下）
fi
curl --silent https://vivastack-invoice-dev-app-1089256227774.asia-northeast1.run.app/health
#    違うときだけ：gh workflow run deploy-dev.yml --ref main

# 4. main の plan を再実行し、成功したら完了（スライス 2 のマージの後から）
gh workflow run terraform-plan.yml --ref main
```

(d) **作成が途中で失敗したとき**：次の表と、その下の段落。どちらも、実行の前に了承を得る。

| `plan`・`apply` の表示 | 状態 | 戻し方 |
|---|---|---|
| 409（すでにある） | サービスは GCP にあるが、state にない | `terraform import module.app.google_cloud_run_v2_service.app projects/vivastack-invoice-dev-518512/locations/asia-northeast1/services/vivastack-invoice-dev-app` の後に `plan` |
| `is tainted, so must be replaced`・削除の保護によるエラー | 作成に失敗したサービスが state にある | 原因（秘密の値の版・権限・probe）を直し、`terraform untaint module.app.google_cloud_run_v2_service.app` の後に `plan`。作り直しでなく変更だけになることを確かめる。`deletion_protection` は外さない。**差分が出ないとき**は下の段落のとおりにする |

`untaint` の後の `plan` に差分が出ないことがある（未確認）。そのときは、サービスの状態を確かめる。

```bash
gcloud run services describe vivastack-invoice-dev-app \
  --project vivastack-invoice-dev-518512 --region asia-northeast1 --format='yaml(status.conditions)'
```

- `type: Ready` の `status` が `'True'` なら、2 回目の最後の `plan`（終了コード 0）と、`/health` の確認へ進む。
- Ready でないのに差分がないときは、**止めて調べる。** 設定を手で変えない（`gcloud` で直さない）。表示された `conditions` の `message` を、ユーザーに示して決めてもらう。

(e) **`terraform-plan.yml` の見方**（スライス 2 で足す）：infra の変更をマージした直後は、まだ適用していないので main の実行が失敗する。適用の後に再実行し、成功したら完了。失敗のまま残っていたら、適用していない変更があるか、手で変えたものがある。

`AGENTS.md`：「コマンド」に `terraform fmt -check -recursive infra` と `terraform -chdir=infra/modules/gcp-app test`（初回は `init`）を足し、CI の説明に Terraform の検査を足す。

- **MIRROR**: WORKFLOW_PATTERN
- **GOTCHA**: CI の Terraform は手元と同じ 1.14.0 に固定する。新しい版で state を書くと、古い版で読めなくなる。上げるときは一緒に上げる。
- **VALIDATE**: 「Validation Commands」のスライス 1 がすべて成功。

### スライス 1 のマージの後（スライス 3 に記録する）

#### Task 4: [承認]・[人] `dev` への適用

- **ACTION**: スライス 1 をマージした main を最新にしてから、メインのセッションが main で実行する。`plan` のたびに結果を示して了承を得る。この時点で `deploy-dev.yml` はまだないので、イメージの巻き戻りは起きない。
- **IMPLEMENT**:

```bash
cd infra/envs/dev
terraform init -input=false -lockfile=readonly

# 1 回目 [承認]：API 8 件と秘密の値の入れ物 6 件（14 件の追加だけ）
terraform plan -input=false -out=app.tfplan \
  -target='module.app.google_secret_manager_secret.this'
terraform apply -input=false app.tfplan
```

[人] が、自分の端末で許可する宛先を入れる。2 回入力して一致と形を確かめ、件数だけを表示する。値は画面・シェルの履歴に残らない（偽の `gcloud` で、一致・不一致・形の誤り・空・取り消しの動きを確かめた）。件数を控えておき、Task 7 で起動のログと比べる。

```bash
bash -c '
  read -r -s -p "allowed recipients (comma separated): " A; echo
  read -r -s -p "again: " B; echo
  [ "$A" = "$B" ] || { echo "The two inputs differ. Nothing was saved."; exit 1; }
  C="${A// /}"   # 検証も保存も、空白を除いた値で行う
  IFS=, read -r -a LIST <<< "$C"
  for X in "${LIST[@]}"; do
    [[ "$X" =~ ^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$ ]] ||
      { echo "One of the addresses is malformed. Nothing was saved."; exit 1; }
  done
  [ "${#LIST[@]}" -gt 0 ] || { echo "Empty. Nothing was saved."; exit 1; }
  read -r -p "${#LIST[@]} address(es). Save? [y/N] " OK
  [ "$OK" = y ] || exit 1
  printf %s "$C" | gcloud secrets versions add vivastack-invoice-dev-allowed-recipient-emails \
    --data-file=- --project vivastack-invoice-dev-518512
'
```

```bash
# 版 1 が有効なことだけを確かめる（値は読まない）
gcloud secrets versions list vivastack-invoice-dev-allowed-recipient-emails \
  --project vivastack-invoice-dev-518512

# 2 回目 [承認]：残り（23 件の追加だけ）
terraform plan -input=false -out=app.tfplan
terraform apply -input=false app.tfplan
rm -f app.tfplan
terraform plan -input=false -detailed-exitcode   # 0（差分なし）
curl --silent --output /dev/null --write-out '%{http_code}\n' \
  https://vivastack-invoice-dev-app-1089256227774.asia-northeast1.run.app/health   # 200（見本のイメージ）
```

- **GOTCHA**:
  - 変更や削除が出たら適用しない。`-target` は、この初回だけに使う。
  - API の有効化と IAM の反映には数分かかることがある。`SERVICE_DISABLED` か 403 なら、待ってから `plan` をやり直す。作れた分は state に残るので、残りの件数の追加だけになる。**1 回目のやり直しは、同じ `-target` を付けて `plan` する**（付けないと、版 1 がない状態で 2 回目の分まで含む）。2 回目のやり直しは付けない。
  - 版が 1 でないとき（入れ直したとき）は、`allowed_recipients_version` を直す infra の PR を先にマージする。
  - Cloud Run の作成が途中で失敗したら、README の 8 の (d) のとおりに戻す。
  - Terraform の修正が要ると分かったら、手元やスライス 2 で直さず、小さい infra の PR でマージし、main から適用する。スライス 2 を始める前に終える。
  - Firestore の場所は後から変えられない（`asia-northeast1`）。
- **VALIDATE**: 最後の `plan` の終了コードが 0、見本のイメージが 200。件数と判定だけをレポートに書く（アドレスは書かない）。

### スライス 2

#### Task 5: [A] `/health` と版、`prod` の設定、デプロイのワークフロー

- **ACTION**: アプリは、テストの差分を先に入れて失敗を確かめてから、本体を直す。次に `prod` の設定とワークフローを作り、`infra/envs/prod` で `terraform init -backend=false -input=false` を実行して lock ファイルを作る。
- **レビューの R1-6（`app/src/config/env.ts` の許可リスト）**: `prod` で `ALLOWED_RECIPIENT_EMAILS` があるのに中身が空（空・空白だけ・コンマだけ）なら起動しない。制限なし（`unrestricted`）は、変数が未設定のときだけにする。先に `app/tests/config/env.test.ts` に「`prod`・空の値・空白だけの値・コンマだけの値で `ConfigError`、未設定で `unrestricted`」のテストを書いて失敗を確かめてから、`env.ts`（`blankToUndefined` の使い方）を直す。あわせて `app/.env.example` の `ALLOWED_RECIPIENT_EMAILS` の説明が、この規則と合っているかを確かめる。`dev` の振る舞いは変えない。このスライス（スライス 1）の修正では `app/` を変えていない。
- **IMPLEMENT**:

`infra/envs/prod/main.tf`

```hcl
# The prod project does not exist yet. Phase 7 creates it and gives the two variables in prod.tfvars.
terraform {
  required_version = ">= 1.14.0"

  required_providers {
    google = {
      source  = "hashicorp/google"
      version = "~> 8.12"
    }
  }

  # The bucket name follows the project ID, so Phase 7 passes it with -backend-config="bucket=...".
  backend "gcs" {
    prefix = "app"
  }
}

locals {
  environment = "prod"
}

provider "google" {
  project = var.project_id
  region  = "asia-northeast1"

  default_labels = {
    owner       = "vivastack"
    project     = "vivastack-invoice"
    environment = local.environment
  }
}

variable "project_id" {
  description = "GCP project ID of prod."
  type        = string
}

variable "approver_user_ids" {
  description = "Slack user IDs allowed to approve in prod."
  type        = list(string)
}

module "app" {
  source = "../../modules/gcp-app"

  project_id                 = var.project_id
  environment                = local.environment
  approver_user_ids          = var.approver_user_ids
  allowed_recipients_version = null
}

output "app_service_account_email" {
  description = "Runtime service account."
  value       = module.app.app_service_account_email
}
```

アプリの差分：

```diff
--- app/src/app.ts
@@ -28,12 +28,13 @@
     res.status(status).json({ error: status === SERVER_ERROR ? 'internal_error' : 'bad_request' });
   };
 
-/** `addRoutes` には、Phase 4 以降の Slack と内部のルートを渡す */
-export function createApp(logger: Logger, addRoutes: (app: Express) => void = () => {}): Express {
+/** `version` は `/health` が返す。`addRoutes` には、Phase 4 以降の Slack と内部のルートを渡す */
+export function createApp(logger: Logger, version: string, addRoutes: (app: Express) => void = () => {}): Express {
   const app = express();
   app.disable('x-powered-by');
-  app.get('/healthz', (_req, res) => {
-    res.json({ status: 'ok' });
+  // `/healthz` は、Cloud Run の外からの URL では使えないことがある（末尾が z の予約パス）
+  app.get('/health', (_req, res) => {
+    res.json({ status: 'ok', version });
   });
   addRoutes(app);
   // Express の既定の 404 は HTML で、パスの中身を写す。ログは足さない（Cloud Run のリクエストのログに残る）
--- app/src/config/env.ts
@@ -3,6 +3,7 @@
 const DEFAULT_PORT = 8080;
 const MAX_PORT = 65535;
 const ANYONE = '*';
+const UNKNOWN_VERSION = 'unknown';
 
 export type ApproverPolicy = { kind: 'anyone' } | { kind: 'users'; userIds: readonly string[] };
 export type RecipientPolicy = { kind: 'unrestricted' } | { kind: 'allowlist'; emails: readonly string[] };
@@ -10,6 +11,7 @@
 export type Config = Readonly<{
   appEnv: 'dev' | 'prod';
   port: number;
+  version: string;
   approvers: ApproverPolicy;
   recipients: RecipientPolicy;
   invoiceFilePrefixes: readonly string[];
@@ -52,6 +54,14 @@
 const common = {
   // 0 なら、空いているポートを OS が選ぶ（テストで使う）
   PORT: z.preprocess(blankToUndefined, z.coerce.number().int().min(0).max(MAX_PORT).default(DEFAULT_PORT)),
+  // イメージを作るときに埋め込む commit の SHA。手元では付かない
+  APP_VERSION: z.preprocess(
+    blankToUndefined,
+    z
+      .string()
+      .regex(/^[0-9a-f]{40}$/)
+      .default(UNKNOWN_VERSION)
+  ),
   APPROVER_USER_IDS: approvers,
   INVOICE_FILE_PREFIXES: list(z.string().regex(/^[A-Z]+$/))
 };
@@ -71,6 +81,7 @@
 const REQUIREMENTS: Readonly<Record<string, string>> = {
   APP_ENV: 'must be "dev" or "prod"',
   PORT: 'must be a port number',
+  APP_VERSION: 'must be a full commit SHA',
   APPROVER_USER_IDS: 'must list one or more Slack user IDs, or be "*" to allow everyone',
   ALLOWED_RECIPIENT_EMAILS: 'must list one or more email addresses (may be empty only when APP_ENV is "prod")',
   INVOICE_FILE_PREFIXES: 'must list one or more prefixes of uppercase letters'
@@ -86,6 +97,7 @@
   return {
     appEnv: data.APP_ENV,
     port: data.PORT,
+    version: data.APP_VERSION,
     approvers: data.APPROVER_USER_IDS,
     recipients: data.ALLOWED_RECIPIENT_EMAILS,
     invoiceFilePrefixes: data.INVOICE_FILE_PREFIXES
--- app/src/index.ts
@@ -14,7 +14,7 @@
 
 function start(): void {
   const config = loadConfig(process.env);
-  const server = createApp(logger).listen(config.port, error => {
+  const server = createApp(logger, config.version).listen(config.port, error => {
     if (error) return exitOnCrash(error);
     logger.info('server.started', {
       appEnv: config.appEnv,
--- app/Dockerfile
@@ -5,7 +5,8 @@
 RUN pnpm install --prod --frozen-lockfile
 
 FROM node:26-slim
-ENV NODE_ENV=production
+ARG APP_VERSION=
+ENV NODE_ENV=production APP_VERSION=$APP_VERSION
 WORKDIR /app
 COPY --from=deps /app/node_modules ./node_modules
 COPY package.json ./
--- app/tests/app.test.ts
@@ -22,7 +22,7 @@
 /** 空いているポートで起動する。リクエストごとに接続を閉じる */
 async function serve(addRoutes?: (app: Express) => void) {
   const { logger, lines } = createCapturingLogger();
-  const app = createApp(logger, addRoutes);
+  const app = createApp(logger, VERSION, addRoutes);
   // Express の既定のエラー処理は、test 以外の環境で標準エラー出力に書く。それが使われていないことを確かめるため
   app.set('env', 'development');
   const server = await new Promise<ReturnType<Express['listen']>>(resolve => {
@@ -35,6 +35,7 @@
   return { get, base, lines, logged };
 }
 
+const VERSION = '0123456789abcdef0123456789abcdef01234567';
 const ADDRESS = 'taro.yamada@example.com';
 
 function spyOnStandardError(): () => string {
@@ -49,14 +50,14 @@
   return () => written.join('');
 }
 
-describe('GET /healthz', () => {
-  test('answers 200 with {"status":"ok"} and does not reveal the framework', async () => {
+describe('GET /health', () => {
+  test('answers 200 with the version and does not reveal the framework', async () => {
     const { get } = await serve();
 
-    const response = await get('/healthz');
+    const response = await get('/health');
 
     expect(response.status).toBe(200);
-    expect(await response.json()).toEqual({ status: 'ok' });
+    expect(await response.json()).toEqual({ status: 'ok', version: VERSION });
     expect(response.headers.get('x-powered-by')).toBeNull();
   });
 });
--- app/tests/startup.test.ts
@@ -6,6 +6,7 @@
 import { validEnv } from './helpers.ts';
 
 const entryPoint = fileURLToPath(new URL('../src/index.ts', import.meta.url));
+const COMMIT_SHA = '0123456789abcdef0123456789abcdef01234567';
 const TEST_TIMEOUT_MS = 30_000;
 const START_TIMEOUT_MS = 20_000;
 
@@ -57,12 +58,13 @@
   test.each([
     ['dev', validEnv.ALLOWED_RECIPIENT_EMAILS, { recipient_policy: 'allowlist', allowed_recipient_count: 1 }],
     ['prod', '', { recipient_policy: 'unrestricted' }]
-  ])('logs the policies in %s, serves /healthz and stops on SIGTERM', async (appEnv, emails, policy) => {
+  ])('logs the policies in %s, serves /health and stops on SIGTERM', async (appEnv, emails, policy) => {
     // 0 番を渡すと、空いているポートを OS が選ぶ。実際の番号はログから読む
     const { child, exited, output } = start({
       ...validEnv,
       APP_ENV: appEnv,
       ALLOWED_RECIPIENT_EMAILS: emails,
+      APP_VERSION: COMMIT_SHA,
       PORT: '0'
     });
     await expect.poll(output, { timeout: START_TIMEOUT_MS }).toContain('server.started');
@@ -70,7 +72,8 @@
     expect(started).toMatchObject({ severity: 'INFO', app_env: appEnv, approver_policy: 'users', ...policy });
     expect(output()).not.toContain('allowed@example.com');
 
-    const response = await fetch(`http://127.0.0.1:${started.port}/healthz`, { headers: { connection: 'close' } });
+    const response = await fetch(`http://127.0.0.1:${started.port}/health`, { headers: { connection: 'close' } });
+    expect(await response.json()).toEqual({ status: 'ok', version: COMMIT_SHA });
     expect(response.status).toBe(200);
 
     child.kill('SIGTERM');
--- app/tests/config/env.test.ts
@@ -24,12 +24,23 @@
     expect(loadConfig(validEnv)).toEqual({
       appEnv: 'dev',
       port: 8080,
+      version: 'unknown',
       approvers: { kind: 'users', userIds: ['U0000001'] },
       recipients: { kind: 'allowlist', emails: ['allowed@example.com'] },
       invoiceFilePrefixes: ['VS', 'VG']
     });
   });
 
+  test.each(BLANK_VALUES)('reports the version as unknown when APP_VERSION is %j', value => {
+    expect(loadConfig({ ...validEnv, APP_VERSION: value }).version).toBe('unknown');
+  });
+
+  test('refuses an APP_VERSION that is not a full commit SHA, without echoing it', () => {
+    expect(problemsOf({ ...validEnv, APP_VERSION: 'allowed@example.com' })).toEqual([
+      'APP_VERSION must be a full commit SHA'
+    ]);
+  });
+
   test('accepts several values with spaces around the commas', () => {
     const config = loadConfig({
       ...validEnv,
```

`.github/workflows/ci.yml` の差分（スライス 1 の後の状態から）：

```diff
@@ -3,12 +3,14 @@
 
 "on":
   pull_request:
+  # deploy-*.yml runs the same checks before a deployment
+  workflow_call:
 
 permissions:
   contents: read
 
 concurrency:
-  group: ci-${{ github.event.pull_request.number }}
+  group: ci-${{ github.event.pull_request.number || github.run_id }}
   cancel-in-progress: true
 
 jobs:
@@ -39,7 +41,7 @@
       - name: Test with coverage
         run: pnpm test:coverage
       - name: Build the image
-        run: docker build --tag vivastack-invoice-app:ci .
+        run: docker build --build-arg "APP_VERSION=$GITHUB_SHA" --tag vivastack-invoice-app:ci .
       - name: Refuse to start without settings
         run: |
           status=0
@@ -55,8 +57,10 @@
             --env APP_ENV=dev --env APPROVER_USER_IDS=U0000001 \
             --env ALLOWED_RECIPIENT_EMAILS=ci@example.com --env INVOICE_FILE_PREFIXES=VS \
             vivastack-invoice-app:ci
-          curl --fail --silent --show-error --retry 10 --retry-delay 1 --retry-all-errors \
-            http://127.0.0.1:8080/healthz || { docker logs app; exit 1; }
+          body=$(curl --fail --silent --show-error --retry 10 --retry-delay 1 --retry-all-errors \
+            http://127.0.0.1:8080/health) || { docker logs app; exit 1; }
+          echo "$body"
+          [ "$(jq --raw-output .version <<< "$body")" = "$GITHUB_SHA" ]
 
   infra:
     name: Terraform checks
@@ -76,7 +80,7 @@
       - run: terraform fmt -check -recursive -diff
       - name: Validate
         run: |
-          for dir in bootstrap envs/dev modules/gcp-app; do
+          for dir in bootstrap envs/dev envs/prod modules/gcp-app; do
             echo "== $dir"
             terraform -chdir="$dir" init -backend=false -input=false -lockfile=readonly
             terraform -chdir="$dir" validate
```

`.github/workflows/deploy.yml`

```yaml
---
name: Deploy

# deploy-dev.yml and deploy-prod.yml call this file as it is on main (@main), and GCP accepts no other
# version. The callers can be edited on a branch or a tag, so nothing here trusts their input:
# `environment` only selects a fixed target, and the commit is always the one that started the run.
"on":
  workflow_call:
    inputs:
      environment:
        description: dev or prod
        required: true
        type: string

permissions: {}

jobs:
  deploy:
    name: Deploy to ${{ inputs.environment }}
    runs-on: ubuntu-latest
    timeout-minutes: 15
    permissions:
      contents: read
      id-token: write
    defaults:
      run:
        # Turns on pipefail
        shell: bash
    env:
      REGION: asia-northeast1
    steps:
      - name: Choose the project
        env:
          ENVIRONMENT: ${{ inputs.environment }}
          # Phase 7 creates the project and sets both repository variables
          PROD_PROJECT_ID: ${{ vars.PROD_PROJECT_ID }}
          PROD_PROJECT_NUMBER: ${{ vars.PROD_PROJECT_NUMBER }}
        run: |
          case "$ENVIRONMENT" in
            dev) id=vivastack-invoice-dev-518512 number=1089256227774 ;;
            prod) id=$PROD_PROJECT_ID number=$PROD_PROJECT_NUMBER ;;
            *) echo "::error::The environment must be dev or prod."; exit 1 ;;
          esac
          if ! [[ "$id" =~ ^vivastack-invoice-$ENVIRONMENT-[0-9]+$ && "$number" =~ ^[0-9]+$ ]]; then
            echo "::error::The project ID or the project number of $ENVIRONMENT is not set correctly."
            exit 1
          fi
          {
            echo "PROJECT_ID=$id"
            echo "PROJECT_NUMBER=$number"
            echo "NAME=vivastack-invoice-$ENVIRONMENT"
          } >> "$GITHUB_ENV"
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1  # v7.0.1
        with:
          persist-credentials: false
          ref: ${{ github.sha }}
          # The next step needs the history of main
          fetch-depth: 0
      # A tag can point to any commit. This applies to every environment, before any credentials exist.
      - name: Require a commit that is on main
        run: |
          if ! git merge-base --is-ancestor "$GITHUB_SHA" refs/remotes/origin/main; then
            echo "::error::Commit $GITHUB_SHA is not on main."
            exit 1
          fi
      - uses: google-github-actions/auth@9f7340860df7cdfaba9f643d21e26ff0024a5e77  # v3.1.0
        with:
          # yamllint disable-line rule:line-length
          workload_identity_provider: projects/${{ env.PROJECT_NUMBER }}/locations/global/workloadIdentityPools/${{ env.NAME }}-github/providers/github-actions
          service_account: ${{ env.NAME }}-deploy@${{ env.PROJECT_ID }}.iam.gserviceaccount.com
      - uses: google-github-actions/setup-gcloud@aa5489c8933f4cc7a4f7d45035b3b1440c9c10db  # v3.0.1
        with:
          version: 596.0.1
      # Tags are immutable, so a run that is started again must reuse the image of its commit.
      # If the lookup fails for another reason, the push of an existing tag is refused.
      - name: Build the image, unless this commit already has one
        run: |
          gcloud auth configure-docker "$REGION-docker.pkg.dev" --quiet
          repository="$REGION-docker.pkg.dev/$PROJECT_ID/$NAME-app/app"
          find_digest() {
            docker buildx imagetools inspect "$repository:$GITHUB_SHA" --format '{{json .Manifest}}' |
              jq --raw-output .digest
          }
          digest=$(find_digest) || digest=
          if [ -z "$digest" ]; then
            # The credentials file is in the root of the repository, outside this build context
            docker build --build-arg "APP_VERSION=$GITHUB_SHA" --tag "$repository:$GITHUB_SHA" app
            docker push "$repository:$GITHUB_SHA"
            digest=$(find_digest)
          fi
          [[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]]
          echo "IMAGE=$repository@$digest" >> "$GITHUB_ENV"
      - name: Deploy the image
        run: |
          gcloud run services update "$NAME-app" --image "$IMAGE" \
            --project "$PROJECT_ID" --region "$REGION" --quiet
      - name: Check that the new version answers
        run: |
          url="https://$NAME-app-$PROJECT_NUMBER.$REGION.run.app/health"
          version=
          for _ in $(seq 12); do
            # Print the version only, and only when it looks like one
            version=$(curl --fail --silent --max-time 10 "$url" | jq --raw-output .version) || version=
            [[ "$version" =~ ^[0-9a-f]{40}$ ]] || version=
            if [ "$version" = "$GITHUB_SHA" ]; then
              echo "$NAME-app answers with version $version" | tee -a "$GITHUB_STEP_SUMMARY"
              exit 0
            fi
            sleep 5
          done
          echo "::error::Expected version $GITHUB_SHA, but the service answered with '${version:-unknown}'."
          exit 1
```

`.github/workflows/deploy-dev.yml`

```yaml
---
name: Deploy to dev

"on":
  push:
    branches: [main]
  # Starts a deployment again. On other branches, GCP refuses the identity.
  workflow_dispatch:

permissions:
  contents: read

concurrency:
  # The ref keeps a run on another branch from replacing a waiting run of main
  group: deploy-dev-${{ github.ref }}
  cancel-in-progress: false

jobs:
  check:
    uses: ./.github/workflows/ci.yml

  deploy:
    needs: check
    permissions:
      contents: read
      id-token: write
    # @main, not ./: GCP accepts only the version on main
    uses: vivagain/vivastack-invoice-agent/.github/workflows/deploy.yml@main
    with:
      environment: dev
```

`.github/workflows/deploy-prod.yml`

```yaml
---
name: Deploy to prod

# Start it on a tag: gh workflow run deploy-prod.yml --ref v1.0.0 -f confirm=prod
# `confirm` only prevents a slip of the hand. The controls are in deploy.yml on main and in GCP,
# because this file can be edited on the tag. It does not check the ref, so that GCP refuses it.
"on":
  workflow_dispatch:
    inputs:
      confirm:
        description: Type "prod" to deploy to prod
        required: true
        type: string

permissions:
  contents: read

concurrency:
  group: deploy-prod-${{ github.ref }}
  cancel-in-progress: false

jobs:
  check:
    if: inputs.confirm == 'prod'
    uses: ./.github/workflows/ci.yml

  deploy:
    needs: check
    permissions:
      contents: read
      id-token: write
    # @main, not ./: GCP accepts only the version on main
    uses: vivagain/vivastack-invoice-agent/.github/workflows/deploy.yml@main
    with:
      environment: prod
```

`.github/workflows/terraform-plan.yml`

```yaml
---
name: Terraform plan

# Pull requests: shows what would change. main: fails while a merged change is not applied yet;
# run it again after the apply. Separate from ci.yml, so that ci.yml needs no GCP identity.
"on":
  pull_request:
    paths: &paths
      - infra/envs/dev/**
      - infra/modules/**
      - .github/workflows/terraform-plan.yml
  push:
    branches: [main]
    paths: *paths
  workflow_dispatch:

permissions: {}

concurrency:
  group: terraform-plan-${{ github.ref }}
  cancel-in-progress: ${{ github.event_name == 'pull_request' }}

jobs:
  dev:
    name: Plan for dev
    runs-on: ubuntu-latest
    timeout-minutes: 10
    permissions:
      contents: read
      id-token: write
    defaults:
      run:
        # Turns on pipefail, so that a failed plan fails the job
        shell: bash
        working-directory: infra/envs/dev
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1  # v7.0.1
        with:
          persist-credentials: false
      - uses: google-github-actions/auth@9f7340860df7cdfaba9f643d21e26ff0024a5e77  # v3.1.0
        with:
          # yamllint disable-line rule:line-length
          workload_identity_provider: projects/1089256227774/locations/global/workloadIdentityPools/vivastack-invoice-dev-github/providers/github-actions
          service_account: vivastack-invoice-dev-plan@vivastack-invoice-dev-518512.iam.gserviceaccount.com
      - uses: hashicorp/setup-terraform@dfe3c3f87815947d99a8997f908cb6525fc44e9e  # v4.0.1
        with:
          terraform_version: 1.14.0
          terraform_wrapper: false
      - run: terraform init -input=false -lockfile=readonly
      # The account can only read, so it cannot take the state lock
      - name: Plan
        run: |
          options=(-input=false -lock=false -no-color)
          # Exit code 2 (there are changes) fails the job on main
          if [ "$GITHUB_EVENT_NAME" != pull_request ]; then options+=(-detailed-exitcode); fi
          terraform plan "${options[@]}" | tee "$RUNNER_TEMP/plan.txt"
      - name: Show the plan in the summary
        if: always()
        run: |
          [ -f "$RUNNER_TEMP/plan.txt" ] || exit 0
          { echo '```text'; tail --lines=400 "$RUNNER_TEMP/plan.txt"; echo '```'; } >> "$GITHUB_STEP_SUMMARY"
```

`.gitignore` の末尾：

```text
# Credentials file written by google-github-actions/auth
gha-creds-*.json
```

- **MIRROR**: WORKFLOW_PATTERN・TEST_STRUCTURE
- **GOTCHA**:
  - `createApp` の引数が変わる（2 番目が `version`）。Phase 4 を並行して進めているときは、main を取り込んで `createApp(logger, version, app => { … })` に直す。
  - ワークフローのファイル名を変えると、認証を通らなくなる（WIF の条件がファイル名を見ている）。
  - `deploy.yml` を `./` で呼ばない。呼び出し元の commit のものになり、`job_workflow_ref` の条件に合わない。このため、`deploy.yml` の変更はマージするまで試せない。
  - `deploy.yml` に、commit・プロジェクト・確認の省略を選ぶ `inputs` を足さない。呼び出し元はタグの側で書き換えられる。`inputs` は `env` を通して渡し、スクリプトに直接埋め込まない。
  - `deploy-prod.yml` に ref の確認を足さない。書き換えられるので制御にならず、TC-NFR-04-01 の「認証で拒否される」も確かめられなくなる。
  - `shell: bash` を消さない。既定のシェルでは `pipefail` が効かず、パイプの前の失敗が隠れる。
  - `app/biome.json` は変えない（`config-protection` が止める）。
- **VALIDATE**: 「Validation Commands」のスライス 2 がすべて成功。PR で `Plan for dev` が成功し、`No changes` と出る。403 が出たら、足りない権限だけを別の infra の PR で足し、main から適用する。その後、スライス 2 のブランチに main を取り込んでから再実行する（取り込まないと、足した権限を消す差分が出る）。

#### Task 6: [A] PRD・手順書・AGENTS.md

- **ACTION**: 文書を実装に合わせる。
- **IMPLEMENT**:
  - PRD の「元の文書からの変更」に 5 行を足す（番号は続き）：①設計書 1.2 の `tsup`・`tsx` をやめ、Node.js で TypeScript を直接動かす（Phase 2 の D1） ②Slack Bolt は Phase 4 で足す（同 D2） ③設計書 8 の `paths` で絞らず、すべての PR で検査する（同 D8） ④設計書 2 の `/healthz` を `/health` に変え、版を返す ⑤設計書 8 の、GitHub の Secrets の `DEV_*`・`PROD_*` は使わず、秘密の値は Secret Manager だけに置く。
  - PRD の Phase 3 の Success signal の `/healthz` を `/health` に直す。Phase 2 の節は、当時の記録なので変えない。
  - `infra/README.md` の 8 に (e) を足し、「10. デプロイ」を書く：
    - 流れと、**信頼の境界**：main に書き込める人は、`dev` にも `prod` にもデプロイできる。いまのプランではブランチとタグを保護できないので、リポジトリに書き込める人がこれに当たる。`confirm` は押し間違いを防ぐだけ。Pro か Team のプランにすると、非公開のリポジトリでも main と `v*` タグを保護できる。デプロイの承認者の指定（environment の required reviewers）は、非公開のリポジトリでは Enterprise だけで使える。
    - **先に infra をマージして適用し、後でコードをマージする。** 新しい必須の設定を読むコードの PR に、infra の変更を混ぜない。
    - **マージした人が、`deploy-dev.yml` の成功まで見届ける。** 失敗ごとの状態は次の表。
    - 再実行（前に成功した実行を Actions の画面から再実行し、前の版に戻す）は応急処置である。main と稼働中の版が違うままになるので、続けて revert か修正の PR を出す。トラフィックや版を `gcloud` で手で変えない。
    - `deploy-prod.yml` の実行の方法（Phase 7 から）。同時に 2 つのタグで動かさない（グループが ref ごとなので、並んで走る）。

    | 失敗した場所 | 応答している版 | 残るもの | 対応 |
    |---|---|---|---|
    | 検査（`check`） | 前の版 | なし | revert か修正の PR |
    | 環境の選択・main の commit の確認・認証 | 前の版 | なし | 設定・起動した ref・適用の状態を確かめる |
    | イメージの作成・push | 前の版 | イメージが残ることがある | 再実行（同じ SHA のイメージがあれば、それを使う） |
    | Cloud Run の更新（新しい版が起動しない） | 前の版 | 起動しないリビジョン。サービスの設定は新しいイメージを指したままなので、**このまま `terraform apply` をしない** | revert か修正の PR。設定が足りないなら、適用してから再実行 |
    | 新しい版の確認 | 新しい版か、確かめられない | 新しいリビジョン | `/health` とログを確かめる。壊れていれば前の実行を再実行し、revert の PR |

  - `AGENTS.md`：「PR では `ci.yml` が…」の段落に、main へのマージで同じ検査の後に `dev` へデプロイされること、マージした人が成功まで見届けること、infra の変更は先に別の PR でマージして main から適用することを足す。**マージの前に CI を人が確かめる注意は残す。**
- **VALIDATE**: `markdownlint-cli2 "**/*.md" "#**/node_modules"` が 0 件。

### スライス 3（受入スライス）

#### Task 7: [A] 自動デプロイの確認（Success signal）

- **ACTION**: スライス 2 のマージで走った `deploy-dev.yml` を確かめる。
- **IMPLEMENT**:

```bash
gh run list --workflow deploy-dev.yml --limit 3
curl --silent https://vivastack-invoice-dev-app-1089256227774.asia-northeast1.run.app/health
git rev-parse origin/main     # 上の version と一致する

cd infra/envs/dev && terraform init -input=false -lockfile=readonly
terraform plan -input=false -detailed-exitcode   # TC-NFR-04-02：0（差分なし）

# 宛先の制限が効いているか：allowlist と、Task 4 で控えた件数
gcloud logging read 'resource.type="cloud_run_revision"
  AND resource.labels.service_name="vivastack-invoice-dev-app"
  AND jsonPayload.message="server.started"' \
  --project vivastack-invoice-dev-518512 --freshness=1d --limit 1 \
  --format='value(jsonPayload.app_env,jsonPayload.recipient_policy,jsonPayload.allowed_recipient_count)'
gh run list --workflow terraform-plan.yml --branch main --limit 1   # 成功
```

- **GOTCHA**: `gcloud` がほかの項目も書いていて `plan` に差分が出たら、その項目を見て、`ignore_changes` に足すか設定に書く。修正は小さい infra の PR でマージし、README の 8 の (c) で適用する。設定の値の差分（環境変数・権限など）は無視にしない。
- **VALIDATE**: 版が一致し、`plan` の終了コードが 0。ログが `dev`・`allowlist`・控えた件数と一致する。件数が違えば、宛先を入れ直す（README の 9）。必須のラベル 3 つが、Cloud Run・Artifact Registry・Secret Manager に付いている（`gcloud … describe` の `labels`）。

#### Task 8: [承認] 拒否されることの確認（TC-NFR-04-01 の仕組みと、`plan` 用の権限）

- **ACTION**: 了承を得て、使い捨てのブランチと、マージしない PR で確かめる。終わったら PR を閉じ、ブランチを消す。
- **IMPLEMENT**:

(1) **許可していないブランチからのデプロイ**。commit は main と同じにする。main にない commit だと、認証の前の祖先の確認で止まり、認証の拒否を確かめられない。

```bash
git push origin origin/main:refs/heads/test/phase-3-deploy
gh workflow run deploy-dev.yml --ref test/phase-3-deploy
```

(2) **`plan` 用のアカウントの範囲と、ほかの借用**。`test/phase-3-plan` を main から切り、`terraform-plan.yml` の認証の後の手順を次に置き換えて、「マージしない」と書いた PR を作る。

```yaml
      - name: Read this state, but not the other one
        run: |
          bucket=gs://vivastack-invoice-dev-518512-tfstate
          gcloud storage cat "$bucket/app/default.tfstate" > /dev/null
          if gcloud storage cat "$bucket/bootstrap/default.tfstate" > /dev/null; then exit 1; fi
      - uses: google-github-actions/auth@9f7340860df7cdfaba9f643d21e26ff0024a5e77  # v3.1.0
        id: deploy
        continue-on-error: true
        with:
          # yamllint disable-line rule:line-length
          workload_identity_provider: projects/1089256227774/locations/global/workloadIdentityPools/vivastack-invoice-dev-github/providers/github-actions
          service_account: vivastack-invoice-dev-deploy@vivastack-invoice-dev-518512.iam.gserviceaccount.com
          token_format: access_token
      - name: Refuse the deploy account
        run: '[ "${{ steps.deploy.outcome }}" = failure ]'
```

- **VALIDATE**:
  - (1) 検査と祖先の確認は通り、`google-github-actions/auth` が属性の条件による拒否で失敗する。イメージは push されず、`/health` の版も変わらない。
  - (2) `app/` の state は読め、`bootstrap/` は 403 になる。デプロイ用のアカウントの借用は、`iam.serviceAccounts.getAccessToken` の権限がないというエラーになる。通信の失敗など、ほかの理由の失敗は合格にしない（ログの理由を目で確かめる）。
- **GOTCHA**: 確かめられるのは `dev` の条件である。`prod` の条件は Task 1 のテストで文字列を確かめ、実際の拒否は Phase 7 で確かめる（GATE 1 の 3）。

#### Task 9: [承認]・[人] Phase 1 の検証用のものの片付け

- **ACTION**: 削除なので、`plan` を示して個別に了承を得る。
- **IMPLEMENT**:
  1. [人] テスト用の Drive のフォルダから、検証用のサービスアカウントの共有を外す（アカウントを消した後だと、相手の分からない共有が残る）。
  2. [承認] サービスアカウントと借用の権限を消す（期待は 2 件の削除だけ）。

```bash
cd infra/bootstrap
terraform init -input=false -lockfile=readonly \
  -backend-config="bucket=vivastack-invoice-dev-518512-tfstate"
# -var は local.auto.tfvars より優先される
terraform plan -input=false -var-file=dev.tfvars -var='verifier_members=[]' -out=cleanup.tfplan
# 適用が成功したときだけ、消す
terraform apply -input=false cleanup.tfplan && rm -f cleanup.tfplan local.auto.tfvars
```

- **GOTCHA**: `local.auto.tfvars` を先に消さない。適用が失敗したときに、元の状態の `plan` ができなくなる。Gmail のクライアントとトークン・`scripts/phase-1/` は、T13 まで消さない。
- **VALIDATE**: `terraform plan -var-file=dev.tfvars -detailed-exitcode` が 0。`local.auto.tfvars` が残っていない。

#### Task 10: [A] 記録と完了

- **ACTION**: レポートに Task 4・7〜9 の結果（日付・終了コード・件数・判定だけ）を書き、計画の「スライス」と PRD の Phase 3 の行を更新し、計画を `completed/` に移す。
- **IMPLEMENT**: レポートの「引き継ぎ」に次を書く。

| 引き継ぎ先 | 内容 |
|---|---|
| Phase 4 | **順番**：値の投入 → infra の小さい PR（`service.tf` の設定と `identities.tf` の読み取りの権限）をマージ → main から適用（README の 8 の (c)）→ コードの PR をマージ。1 つの PR に混ぜない |
| Phase 4 | Firestore は `databaseId` に `vivastack-invoice-dev-db`、キューは `vivastack-invoice-dev-app`。サービスの URL は `https://<サービス名>-<プロジェクト番号>.<リージョン>.run.app` で、**プロジェクト番号から組み立てる**（OIDC の `aud`・タスクの宛先・Slack の URL に使う。サービスの出力を自分の環境変数に入れると循環する） |
| Phase 4（受入の条件） | `/internal/*` を守るのはアプリのコードだけなので（NFR-01）、次を満たすまで完了にしない。①`/internal` の下は、検証を通ったものだけを通し、既定で拒否する ②`aud` と許可する送り元（`…-tasks`）の設定がなければ起動しない ③拒否のテスト：トークンなし・別のサービスアカウント・`aud` 違い・期限切れ ④`dev` の実機でも、トークンなしと別のサービスアカウントの拒否を確かめる |
| Phase 4 | 起動のときに、実行中の GCP のプロジェクト ID と `APP_ENV` が合うことを確かめる |
| Phase 4 | `dev` の Drive のフォルダには、テスト用のファイルだけを置く（着手の条件。承認者が `*` の間は特に） |
| Phase 4 | Cloud Run の実行用のアカウントで、Drive・Sheets のスコープのトークンが取れるかを先に確かめる（Phase 1 の検証は、借用で行った） |
| Phase 4 | 最小のインスタンスは 0。Slack の 3 秒の応答に間に合わなければ `min_instance_count` を見直す |
| Phase 5（最初に行う） | `severity>=ERROR` のアラートを、公開リンクを作るコードより先に入れる（Phase 6 では遅い）。通知先のアドレスは、`app/` の state に入れない方法を決める（D8） |
| Phase 5（着手の条件） | T13 を終え、認可をやり直して、Gmail の 2 つの値を入れる。`dev` の承認者を `*` から、明示した ID に替える |
| Phase 5（受入の条件） | `dev` の実機で、許可リストにない宛先への送信が、Drive に触れずに止まることを確かめる（TC-NFR-02-01） |
| Phase 5・6 | 1 リクエストの上限は 300 秒、キューの再試行は最初の試行から約 30 分で終わる。どちらかを変えるときは、1 時間以内に収まることを計算し直す。①`PROCESSING` にしてからの経過が、後始末の 1 時間に近ければ始めない ②外部の API の時間切れを 300 秒より短くする ③直らない失敗は、記録して 2xx で終える（エラーを返すと 1,200 秒まで再試行が続き、5 回では止まらない） ④同じ依頼の同時の実行は、キューでは防げない。Firestore で排他する |
| Phase 6 | `cloudscheduler` の API・ジョブ・サービスアカウント |
| Phase 6 か 7 | Firestore の復元（PITR・バックアップ）の要否と、秘密の値の入れ物の削除の保護を決める |
| Phase 7 | `prod` の ID は `vivastack-invoice-prod-<数字>` にする（モジュールと `deploy.yml` が確かめる）。`PROD_PROJECT_ID`・`PROD_PROJECT_NUMBER` を GitHub の変数に登録する。TC-NFR-04-01 を `prod` で確かめる（許可していないブランチ、main にない commit のタグ、タグの側で `deploy.yml` を `./` に書き換えたもの）。`prod` の試験運用で宛先を制限するなら、`allowed_recipients_version` を渡す |
| Phase 7 | **main に書き込める人は `prod` にデプロイできる。** `prod` を使い始める前に、書き込める人の一覧を確かめ、Pro か Team のプランにして main と `v*` タグを保護するかを決める（デプロイの承認者の指定は、非公開のリポジトリでは Enterprise だけ） |
| Phase 7 | 依存の更新の仕組み（GATE 1 の 5）と一緒に、ベースイメージの digest の固定と、古いイメージの片付け（タグが上書き禁止なので自動では消えない）を決める |

- **VALIDATE**: 「Acceptance Criteria」がすべて埋まる。

---

## Testing Strategy

| Test | Input | Expected Output | Edge Case? |
|---|---|---|---|
| WIF（`dev`） | モジュールを `dev` で評価 | main の `deploy-dev.yml` が main の `deploy.yml` を呼ぶときだけ `deploy`。`terraform-plan.yml` の PR と main だけ `plan`。ほかは拒否 | |
| WIF（`prod`）TC-NFR-04-01 | `prod` で評価 | `v*` タグの手動実行で、main の `deploy.yml` を呼ぶときだけ `deploy`。`plan` の経路はない | |
| サービスの設定 | `dev`・`prod` | アプリの必須の設定がそろう。`dev` の宛先は、番号を指定した秘密の値から来る。`cpu_idle` と削除の保護が有効。読める秘密の値は 1 つ。イメージのタグは上書き禁止 | |
| 誤った入力 | `dev` で宛先の版なし・`latest`・プロジェクトと環境の不一致・承認者が空 | `plan` が失敗する | ○ |
| `/health` | GET | 200、`status` と `version` | |
| `APP_VERSION` | 未設定・空・SHA でない値 | `unknown`、または起動しない（値は表示しない） | ○ |
| イメージ | CI で SHA を渡して起動 | `/health` の版が一致 | |
| `deploy.yml` の環境の選択（試作で確認済み） | `dev`・`prod`・`staging`・シェルの文字を含む値・別のプロジェクト | `dev` と、正しい `prod` だけが通る | ○ |
| `deploy.yml` の main の commit の確認（試作で確認済み） | main にある commit・ない commit | ない commit は失敗 | ○ |
| 宛先の入力（試作で確認済み） | 一致・不一致・形の誤り・空・取り消し | 一致のときだけ保存 | ○ |
| 実機 | Task 4・7・8 | 差分なし・新しい版・制限の種類と件数・拒否 | |

### Edge Cases Checklist

- [ ] 続けて 2 回マージする → `concurrency` で 1 つずつ動き、最後の commit が残る
- [ ] ほかのブランチで `deploy-dev.yml` を手動実行する → グループが違うので、main の待機中のデプロイを消さない。認証で拒否される（Task 8）
- [ ] main の検査が失敗する → デプロイのジョブは動かない
- [ ] 新しい版が起動しない → `gcloud` が失敗し、前の版が応答し続ける
- [ ] 同じ commit のデプロイを再実行する → 既にあるイメージを使う
- [ ] タグやブランチで呼び出し元を書き換える → main の `deploy.yml` でなければ認証で拒否。main の `deploy.yml` を呼べば、main にない commit は認証の前に止まる。**main 自体を書き換えられる人は止められない**
- [ ] 適用の途中で main のデプロイが入る → README の 8 の (c) で気づき、デプロイし直す

---

## Validation Commands

### スライス 1（[A]）

```bash
terraform fmt -check -recursive infra
for d in bootstrap envs/dev modules/gcp-app; do
  terraform -chdir="infra/$d" validate
done
terraform -chdir=infra/modules/gcp-app test
trivy config infra
actionlint && yamllint .
markdownlint-cli2 "**/*.md" "#**/node_modules"
git status --short --ignored infra   # .terraform/ だけが無視され、lock は対象になっている
```

`validate` の前に、新しい 2 つのディレクトリで `terraform init -backend=false -input=false` を実行する。`infra/bootstrap` は初期化済みなので、`init` をやり直さない（GCS の backend の設定が残っている）。

EXPECT: すべて成功。テストは 13 件（レビューの R1-3・R1-8 で 6 件を足した）。`infra` ジョブの「No secret values in Terraform」も成功する。

### スライス 2（[A]）

```bash
(cd app && pnpm check)
terraform fmt -check -recursive infra
terraform -chdir=infra/envs/prod validate   # 先に init -backend=false
actionlint && yamllint .
docker build --build-arg "APP_VERSION=$(git rev-parse HEAD)" --tag vivastack-invoice-app:local app
markdownlint-cli2 "**/*.md" "#**/node_modules"
grep -rn healthz app .github infra AGENTS.md   # app.ts のコメントだけ
```

EXPECT: すべて成功。テストは 179 件、行カバレッジは約 86%。

### スライス 3（[承認] を含む）

Task 4・7・8・9 のコマンド。

スライス 2 の中で、GitHub Actions の上でしか確かめられないもの：`terraform-plan.yml`（スライス 2 の PR）、`deploy.yml` の呼び出しと認証（スライス 2 のマージ）。

---

## Acceptance Criteria

- [x] main へのマージの後、`dev` の `/health` が新しい版で応答する（Success signal。Task 7）
- [x] TC-NFR-04-01：許可していないブランチからのデプロイが認証で拒否される（`dev` の実機とモジュールのテスト。`prod` の実機は Phase 7）
- [x] TC-NFR-04-02：デプロイ後の `dev` で `terraform plan` に差分がない
- [x] TC-NFR-04-03 は、送信の実装の後に確かめる（Phase 5・7）。Phase 3 では対象外と記録した（未確認）
- [x] サービスアカウントの鍵を作っていない。必須のラベルが付いている
- [x] `plan` 用のアカウントで、`app/` 以外の state を読めない（確かめたのは `bootstrap/`。ほかの state はまだない）。デプロイ用のアカウントを借用できない（Task 8）
- [x] 起動のログの宛先の制限が `allowlist` で、件数が入力と一致する（Task 7）
- [x] main の `terraform-plan.yml` が成功している（未適用の差分がない）
- [x] 秘密の値とメールアドレスが、git・app の state・ワークフローのログにない（state の例外は、provider が記録する Cloud Run の `creator`・`last_modifier` だけ。D8）
- [x] 行カバレッジ 80% 以上、CI が成功

## Completion Checklist

- [x] コードが既存の書き方（名前・コメント・SHA の固定）に合っている
- [x] 手順書・`AGENTS.md`・PRD を更新した
- [x] Phase 4〜7 への引き継ぎ（着手・受入の条件を含む）をレポートに書いた
- [x] 範囲外のものを足していない

## Risks

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| `gcloud run services update` が、無視にしていない項目も書き、`plan` に差分が出る | M | 低 | Task 7 で確かめ、小さい infra の PR で直して main から適用する |
| サービス単位の `run.developer` では、デプロイの権限が足りない（操作の状態の読み取りや、公開の設定があるサービスの更新） | L | 中 | 公式の文書はサービス単位の付与を認めている。足りなければ、足りない権限だけを、了承を得て足す |
| `plan` 用のカスタムロールに、足りない権限がある | M | 低 | スライス 2 の PR で分かる。エラーに出た権限だけを、小さい infra の PR で足し、main から適用して再実行する（PR と適用の了承が 1 回増える） |
| PR を作れる人が `terraform-plan.yml` を書き換え、`plan` 用の権限を使う | L | 低 | 防げない（ファイル名の条件は、PR の中で書き換えられる）。読めるのは、設定・権限の一覧・`app/` の state だけで、秘密の値・Firestore の文書・ログは読めない。state には秘密の値と個人情報を入れない（D8）。`prod` にはこの経路がない |
| main に書き込める人（乗っ取られたアカウントを含む）が、`prod` にデプロイする | M | 高 | 仕組みでは防げない。いまのプランでは main もタグも保護できない。タグの側の書き換えは、main の `deploy.yml` だけを許す条件と、commit の確認で防ぐ。`prod` を使い始める前に、書き込める人の確認と、有料プランでの保護を決める（Phase 7） |
| 適用の途中でデプロイが入り、古いイメージに巻き戻る | M | 中 | 手順で防ぐ（README の 8 の (c)）。巻き戻るという点は推測で、実機では未確認 |
| infra の変更をマージしたまま、適用を忘れる | M | 中 | main の `terraform-plan.yml` が失敗のまま残る。コードのマージは適用の後にする |
| `deploy.yml` を `@main` で呼ぶ形と、`job_workflow_ref` の値が、実機で合わない | L | 中 | 公式の文書の例と同じ形。スライス 2 のマージで分かり、合わなければ認証で失敗するだけで、GCP は変わらない。条件の文字列を infra の PR で直す |
| `main` という名前のタグが作られ、デプロイが止まる | L | 低 | 認証で拒否されるだけで、通ることはない。タグを消して再実行する |
| 古いイメージが消えず、保管の費用が少しずつ増える | H | 低 | 上書き禁止を優先した。Phase 7 で片付けの方法を決める |
| `/internal/*` の検証に漏れがあり、外から呼ばれる | M | 高 | Phase 3 にはまだない。Phase 4 の受入の条件にする。サービスを分ける案は GATE 1 の 8 |
| 新しい必須の設定を読むコードが、適用の前にマージされる | M | 低 | 新しい版は起動に失敗し、前の版が応答し続ける。infra の PR を先にマージして適用し、その後にコードの PR をマージする |
| WIF の条件の `startsWith` が、実機で使えない | L | 中 | CEL の標準の関数だが、Google の WIF の文書では例を確かめられなかった。`dev` の条件にも使うので、Task 4 の適用とスライス 2 の PR で分かる |
| 公開の URL に大量のアクセスが来る | L | 低 | 最大 2 インスタンス。Phase 3 で応答するのは `/health` と 404 だけ |
| 並行する Phase 4 と `app.ts`・`env.ts` で競合する | M | 低 | 変更は約 20 行。後からマージする側が取り込む |

## Notes

- 計画のレビュー：architect と security-reviewer が 1 回ずつ行い、下の「計画のレビュー」のとおり反映した。
- commit のとき、`security-trigger` が止める見込みが高い。`AGENTS.md` の「注意」のとおり、`security-reviewer` のレビューの後に印を付ける。
- **信頼度: 8/10**。スライス 1・2 のコードは手元で動かした。残る不確かさは、実機での適用・カスタムロールの過不足・`gcloud` による差分・`deploy.yml` の呼び出しと認証（マージするまで試せない）である。

## GATE 1 で確かめること

**決定（2026-12-23、ユーザーの承認）**: 計画を承認。1〜8 はすべて推奨の A とする（1・6・7・8 は個別に確認し、2〜5 は推奨どおりに進めると示したうえで承認を得た）。GCP への適用の了承は含まない。

| # | 確かめること | 選択肢 | 推奨 |
|---|---|---|---|
| 1 | ヘルスチェックのパス（PRD の Success signal の文言が変わる） | A: `/health` に変える / B: `/healthz` のまま試し、404 なら変える | A。公式の文書が、末尾が `z` のパスを避けるよう勧めている |
| 2 | PR での `terraform plan`（PR から `dev` の設定を読めるようになる） | A: 読み取り専用のアカウントで動かす / B: 作らず、手元の `plan` だけにする | A。Phase 2 からの引き継ぎどおり。読めるのは設定と state だけ |
| 3 | TC-NFR-04-01 の確かめ方（`prod` のプロジェクトがまだない） | A: Phase 3 は `dev` の実機とテストで仕組みを確かめ、`prod` の実機は Phase 7 / B: Phase 3 の完了を `prod` の作成まで待つ | A |
| 4 | `severity>=ERROR` のアラート（Phase 2 からの引き継ぎ） | A: Phase 5 の最初に、公開リンクを作るコードより先に入れる / B: いま作る（通知先のメールアドレスを、state に入れない方法を先に決める必要がある） | A。Phase 3・4 のアプリは何も公開・送信しない。Phase 6 では、公開が始まった後になり遅い |
| 5 | 依存の更新の仕組み（Dependabot など） | A: Phase 7 で、ベースイメージの固定・古いイメージの片付けとまとめて決める / B: いま `dependabot.yml` を足す | A。更新の PR を誰がどう見るかを、運用と一緒に決める |
| 6 | `dev` のサービスの公開 | A: Phase 3 から誰でも呼べる URL にする / B: Phase 4 まで公開しない | A。Slack から呼ぶには公開が要り、いま応答するのは `/health` と 404 だけ。B では、Success signal の確認に別の認証が要る |
| 7 | `dev` の承認者 | A: いまは `*` にし、Phase 5 の着手までに明示した ID に替える / B: いま ID を決める（Slack のユーザー ID が要る） | A。Phase 3 には承認の処理がなく、`*` でも動きは変わらない。PRD も `dev` の `*` を認めている |
| 8 | サービスの数 | A: PRD のとおり 1 つ。`/internal/*` はアプリの検証で守る / B: いま、公開用と非公開用の 2 つに分ける / C: 1 つで始め、Phase 4 の着手のときに決める | A。拒否のテストと実機での確認を、Phase 4 の受入の条件にする。下の比較のとおり、後から分けても作り直しにならない |

**8 の比較**

| | 1 つ（A） | いま 2 つ（B） | 後から足す（A・C の後） |
|---|---|---|---|
| `/internal/*` の守り | アプリのコードだけ。漏れがあれば外から届く | Google の IAM が、アプリに届く前に弾く（`run.invoker` を `…-tasks` だけに付ける）。アプリの検証と二重になる | B と同じになる |
| 既存のサービス | - | - | **作り直しにならない。**作り直しになるのは名前・場所・プロジェクト・リソースのタグの変更だけで（provider 8.12.0 のコードで確認）、非公開のサービスを 1 つ足せば済む。URL も変わらない |
| 手間 | なし | Terraform（サービス・権限）と、2 つのサービスへのデプロイ・版の確認。アプリに、どちらの入口を開くかの設定。スライス 1・2 が大きくなり、見積もりのやり直しが要る | B の手間に加え、タスクの宛先の切り替え（キューに残ったタスクは、前の URL に届く）と、公開側の `/internal` を閉じる変更 |
| 費用 | 待機 0 なので、ほぼ使った分だけ | 同じ（どちらも待機 0）。起動の待ち時間が、サービスごとに生じる | B と同じ |
| PRD | 変更なし | 「Cloud Run 1 サービスに Slack の入口と内部エンドポイントを置き」の変更が要る | 変更が要る |

## 計画のレビュー

architect（A-）と security-reviewer（S-）が 1 回ずつレビューし、メインのセッションが判断した（2026-12-23）。変えた Terraform とワークフローは、リポジトリの外の試作で確かめ直した。

| ID | 重大度 | 指摘 | 判断 | 反映 |
|---|---|---|---|---|
| P-1（A-H1） | HIGH | 保存した `plan` の適用までにデプロイが入ると、古いイメージに黙って巻き戻る | 直す | Task 3 の README の 8 の (c)、「順番を守らないと起きること」、Risks。推測で、実機では未確認と書いた |
| P-2（A-H2） | HIGH | どのブランチから適用するかが決まっていない | 直す（案 A） | D3、スライスの注、Task 3 の (a)、Task 4・6・7・10、Risks。infra の修正は独立した小さい PR にする |
| P-3（S-H1） | HIGH | タグの側で書き換えれば `prod` の権限を取れる。`confirm` は制御にならない | 直す | D5・D11、Task 1 の `github.tf` とテスト、Task 5 の `deploy*.yml`、Task 6・8・10、Risks（尤度を L から M に）。**書き方は `@refs/heads/main` でなく `@main` にした**（D11）。`inputs` は `environment` だけにし、プロジェクトは `deploy.yml` の中で決める |
| P-4（S-H2） | HIGH | `/internal/*` を守るのがアプリのコードだけになる | 直す（1 サービスのまま） | Task 10 の Phase 4 の受入の条件、GATE 1 の 8 と比較の表、Risks |
| P-5（A-M1） | MEDIUM | Cloud Run の作成が途中で失敗したときの復旧がない | 直す | Task 3 の README の 8 の (d)、`service.tf` の `deletion_protection`（D13）、Task 4 |
| P-6（A-M2） | MEDIUM | `cpu_idle` が既定から外れる | 直す | `service.tf`、テスト、D13 |
| P-7（A-M3） | MEDIUM | デプロイの失敗ごとの状態と、見届ける人が決まっていない | 直す | Task 6 の README の 10（表・見届け・再実行の扱い）、`AGENTS.md` |
| P-8（A-M4） | MEDIUM | キューの説明が不正確。Phase 5 への引き継ぎが足りない | 直す | D10、`main.tf` のコメント、Task 10 の Phase 5・6 |
| P-9（A-M5） | MEDIUM | 適用していない infra の変更に気づけない | 直す | `terraform-plan.yml`（main への push と手動実行）、WIF の `plan` の条件、Task 3 の (c)・(e)、Task 7、Acceptance Criteria |
| P-10（S-M1） | MEDIUM | 信頼の境界が明記されず、言い過ぎがある | 直す | Summary、D5、UX の表、Edge Cases、README の 10 |
| P-11（S-M2） | MEDIUM | 宛先の入力の誤りに気づけない | 直す | Task 4 の入力の手順、Task 7 の起動のログの確認、Task 10（Phase 4・5） |
| P-12（S-M3） | MEDIUM | `plan` 用の権限の範囲と説明。承認者の `*` | 直す | `github.tf` の条件とコメント、`plan-access.tf` のコメント、D8 の不変条件と `projects.getIamPolicy` を残す理由、GATE 1 の 7、Task 10 の着手の条件。`prod` の `*` を禁止する検証は足さない（PRD が、明示すれば認めている） |
| P-13（S-M4） | MEDIUM | エラーのアラートが Phase 6 では遅い | 直す | GATE 1 の 4、Task 10（Phase 5 の最初） |
| P-14（A-L1） | LOW | ほかのブランチの手動実行が、main の待機中のデプロイを消す | 直す | `deploy-dev.yml`・`deploy-prod.yml` の `concurrency`。`prod` は 2 つのタグが並んで走りうるので、README の 10 に書く |
| P-15（A-L2・S-L1） | LOW | 再実行でイメージの中身が変わりうる。`gcloud` の版が固定されていない | 直す | `main.tf` の `immutable_tags`、`deploy.yml` の再利用と `gcloud` 596.0.1、D12。**自動の片付けは外した**（タグの付いたイメージは消せず、効かないため） |
| P-16（S-L4） | LOW | アプリが、まだ使わない秘密の値も読める | 直す | `identities.tf`、テスト、「残すもの」の表、Task 10 |
| P-17（S-L5） | LOW | 応答の本文をそのまま出力する | 直す | `deploy.yml` の最後の手順 |
| P-18（S-L3） | LOW | `plan` 用のアカウントの範囲を実機で確かめていない | 直す | Task 8 の (2)。デプロイ用のアカウントの借用の拒否も確かめる |
| P-19（A-L3・A-L4・S-L6） | LOW | URL の組み立て、Firestore の復元、入れ物の削除の保護、ベースイメージの固定 | 引き継ぎだけ | Task 10 の Phase 4・6 か 7・7 |
| P-20（S-L2） | LOW | `/health` が commit の SHA を返す | 直さない | リポジトリは非公開で、SHA から中身は読めない。Success signal の確認に完全な SHA を使う |
