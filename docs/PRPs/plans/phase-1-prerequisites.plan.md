# Plan: Phase 1 前提検証と準備

## Summary

設計が崩れうる 2 つの前提（サービスアカウントによる Drive の「リンクを知っている全員」の付与・削除、Gmail の下書きが 1 回だけ送れること）を実機で確かめ、人の作業と未決事項を片付ける。そのために、tfstate 用のバケットと検証用のサービスアカウントを作る `infra/bootstrap/`、使い捨ての検証スクリプト、手順書を用意し（スライス 1 は Terraform と Drive、スライス 2 は Gmail と Slack）、実機で検証して記録する（スライス 3）。

## User Story

As a 請求書送信エージェントの開発者,
I want Drive と Gmail の前提を、アプリを作る前に実機で確かめたい,
So that 設計の手戻りを防ぎ、年末年始に人の作業で止まらないようにできる.

## Problem → Solution

Drive の権限の操作・Gmail の認証の持続・使う Gemini のモデルが未確認で、GCP の `dev` には tfstate の置き場もない → 検証の記録で前提が確かまり、Open Questions の [Phase 1 必須] がすべて決まり、Phase 3・4 が始められる。

## Metadata

- **Complexity**: Medium（コードは小さいが、人の作業と外部のサービスに依存する）
- **Source PRD**: `docs/PRPs/prds/vivastack-invoice.prd.md`
- **PRD Phase**: 1「前提検証と準備」
- **Estimated Files**: 21（本番コード 13、テスト 3、文書 5）
- **対象の要件**: FR-08・FR-09・FR-10・NFR-03 の**前提**。アプリのテストケース（`TC-*`）はこのフェーズでは満たさない。検証項目には別の番号 `V-nn` を使い、`TC-*` を名乗らない。

---

## 担当の区別

| 印 | 意味 | だれが行うか |
|---|---|---|
| **[A]** | エージェントだけでできる | `phase-implementer`（スライス 1・2）、メインのセッション（スライス 3） |
| **[承認]** | ユーザーの了承を得てから、メインのセッションが実行する | メインのセッション。`terraform apply` は `plan` の結果を示してから |
| **[人]** | 人がブラウザなどで操作する | ユーザー |

`phase-implementer` に渡すのは **[A] だけのスライス 1・2** である。人を待つ作業はすべてスライス 3 に置くので、実装は途中で止まらない。

### 依存と順番

```text
今すぐ [人]   T11 モデルの決定
              T7 の 1〜2（テスト用フォルダと PDF） ・ T8 の 1（個人用のモードの画面の確認）

スライス 1 [A]   T1 bootstrap ・ T2 共通処理 ─ T3 Drive ─ T5a 手順書 ─ PR ─ マージ
                                                                             │
                    ┌────────────────────────────────────────────────────────┤
                    ▼                                                        ▼
スライス 3 の先行   T6 [承認] apply ─ T7 [人]・[承認] Drive の検証      スライス 2 [A]   T4 Gmail ─ T5b 手順書・manifest ─ PR ─ マージ
                    （失敗したらスライス 2 も止める）                                                                   │
                    │                                                                                                   ▼
スライス 3          │                              T8 [人] OAuth ─ T9 [人]・[承認] 下書き ・ T10 の 2〜3 [人] Slack アプリ
                    └──────────────────────────────┴─ T12 [A] 記録と PRD の更新 ─ PR
完了の後            T13 [承認]・[A] トークンを得て 8 日後の確認と失効 → その後に Phase 3 の認可のやり直し
```

- 最もリスクが高いのは T7 なので、**スライス 1 のマージの直後に T6・T7 を行う。スライス 2 を待たない。** どちらもリポジトリを変えない操作なので、スライス 2 の実装と並行してよい。
- T7 の結果は、そのとき開いているブランチのレポートに書く（なければスライス 3 で書く）。スライス 2 の PR は T7 の完了を待たない。ただし、T7 が失敗したら止める（下の「失敗したときの分岐」）。

---

## UX Design

N/A — internal change（利用者の画面は変わらない）。

---

## Mandatory Reading

| Priority | File | Lines | Why |
|---|---|---|---|
| P0 | `docs/PRPs/prds/vivastack-invoice.prd.md` | 257-286 | Technical Approach と Technical Risks（下書き・解除・`gmail.compose` だけ、失敗時の代替案） |
| P0 | `docs/PRPs/prds/vivastack-invoice.prd.md` | 316-321 | Phase 1 の Goal・Scope・Success signal |
| P0 | `docs/PRPs/prds/vivastack-invoice.prd.md` | 63-73 | Open Questions。スライス 3 で [Phase 1 必須] の 3 件を閉じる |
| P0 | `AGENTS.md` | 「環境構築（IaC）」 | 手作業にするもの、ラベル、プロジェクト ID、apply の了承 |
| P0 | `.claude/scripts/lib/viva-knowledge.js` | 159-210 | 真似る CLI の形（引数の解釈・main・終了コード・exports） |
| P0 | `.claude/scripts/lib/viva-knowledge.test.js` | 1-39, 107-126 | 真似るテストの形 |
| P1 | `docs/PRPs/prds/vivastack-invoice.prd.md` | 220-237 | TC-FR-08・09・10。検証がどの設計を支えるか |
| P1 | `.claude/docs/invoice-agent_prd.md` | 101-108 | Step 0（Drive の検証の元の定義。DNS と Cloudflare の項目は PRD で廃止） |
| P1 | `.claude/docs/invoice-agent_design_doc.md` | 165-190 | 環境の分離・ラベル・命名 |
| P2 | `.gitignore` | 全体 | `lib/`・`env/`・`var/`・`build/` が無視される。追記の場所 |

## External Documentation

2026-12-22 に確かめた。

| Topic | Source | Key Takeaway |
|---|---|---|
| Drive の共有 | <https://developers.google.com/workspace/drive/api/guides/manage-sharing> | マイドライブでは `owner` か `writer` が共有を変えられる（`writersCanShare=false` なら `owner` だけ）。`expirationTime` は `anyone` に使えない。継承した権限は子の側では消せない |
| 権限の付与 | <https://developers.google.com/workspace/drive/api/reference/rest/v3/permissions/create> | `POST /drive/v3/files/{fileId}/permissions`。スコープは `drive` か `drive.file`。サービスアカウントが `anyone` を付けられるかの明記はない（実機で確かめる理由） |
| 権限の削除 | <https://developers.google.com/workspace/drive/api/reference/rest/v3/permissions/delete> | 同じファイルの権限の同時変更は未対応で、最後の更新だけが残る。Phase 5・6 でも、1 ファイルの権限の操作は直列にする |
| Drive のエラー | <https://developers.google.com/workspace/drive/api/guides/handle-errors> | `insufficientFilePermissions`・`sharingRateLimitExceeded`・`notFound` など。マイドライブの継承権限の削除で返る理由コードは載っていないので、決め打ちしない |
| 下書き | <https://developers.google.com/workspace/gmail/api/guides/drafts> | 送ると下書きは自動で削除され、新しい ID のメッセージが `SENT` ラベルで作られる |
| 下書きの送信・取得・一覧 | <https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.drafts/send>、[get](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.drafts/get)、[list](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.drafts/list)、[getProfile](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users/getProfile) | どれも `gmail.compose` だけで呼べる |
| Gmail のスコープ | <https://developers.google.com/workspace/gmail/api/auth/scopes> | `gmail.compose` は Restricted |
| OAuth の公開状態 | <https://support.google.com/cloud/answer/15549945> | Testing の認可とリフレッシュトークンは 7 日で切れる。In production は切れない。未審査の Restricted スコープでは警告の画面が出て、利用者は通算 100 人まで |
| 審査が要らない場合 | <https://support.google.com/cloud/answer/13464323> | 100 人未満の限られた利用者なら、警告を進んで審査なしで使い続けられる |
| 個人用のモード | <https://support.google.com/cloud/answer/15544987#personal-mode-onboarding> | 審査・警告・7 日の期限がない。ただし、①アプリを作った Google アカウントしか認可できない ②選べるのは「新しいプロジェクト」か「既存の個人用モードのプロジェクト」 ③External・Internal とは相互に切り替えられない |
| リフレッシュトークンが切れる条件 | <https://developers.google.com/identity/protocols/oauth2#expiration> | 取り消し、6 か月の未使用、Gmail のスコープを含むときのパスワード変更、Testing の 7 日、1 アカウント・1 クライアントで 100 個の上限 |
| トークンの失効 | <https://developers.google.com/identity/protocols/oauth2/native-app#tokenrevoke>、[web-server](https://developers.google.com/identity/protocols/oauth2/web-server#tokenrevoke) | `POST https://oauth2.googleapis.com/revoke`。まとめて得た認可では、1 つを失効させると、その利用者の認可がすべて同時に消えると書かれている。同じクライアントで取り直した別のトークンが残るかは明記がない |
| アカウントの選択 | <https://developers.google.com/identity/protocols/oauth2/web-server> | `prompt` は空白区切りで `consent select_account` と並べられる |
| デスクトップの認可 | <https://developers.google.com/identity/protocols/oauth2/native-app> | `127.0.0.1` の空きポートで受ける。PKCE は S256。再発行には `prompt=consent` |
| クライアントシークレット | <https://support.google.com/cloud/answer/15549257> | 作成時に 1 回しか表示・ダウンロードできない |
| 鍵なしの借用 | <https://docs.cloud.google.com/iam/docs/reference/credentials/rest/v1/projects.serviceAccounts/generateAccessToken> | `projects/-/serviceAccounts/{email}:generateAccessToken`。`scope[]` に Drive を指定できる。`iam.serviceAccounts.getAccessToken` が要る（`roles/iam.serviceAccountTokenCreator`） |
| GCS の backend | <https://developer.hashicorp.com/terraform/language/backend/gcs> | バケットは先に要る。バージョニングを強く推奨。ロックに対応 |
| google provider | <https://registry.terraform.io/v1/providers/hashicorp/google> | 最新は 8.12.0（2026-11-17） |
| Gemini のモデル | <https://aistudio.google.com/docs/models>、[廃止予定](https://aistudio.google.com/docs/deprecations)、[料金](https://aistudio.google.com/docs/pricing) | 下の T11 の表。有料枠では入力が製品改善に使われない |
| Gemini の API の変更 | <https://aistudio.google.com/docs/whats-new-gemini-3.6> | 3.5 Flash-Lite 以降は `temperature`・`top_p`・`top_k` が廃止予定。すべてのリクエストから外すよう求めている |
| Slack の manifest | <https://docs.slack.dev/reference/app-manifest> | 必須は `display_information.name` だけ。`event_subscriptions` を書かなければ Request URL は要らない |

```text
KEY_INSIGHT: 個人用のモードは、既存の dev プロジェクトでは選べない見込み
APPLIES_TO: T8、AGENTS.md の「1 環境 = 1 プロジェクト」
GOTCHA: 使うなら OAuth 専用のプロジェクトが増える。External を一度設定すると、そのプロジェクトは個人用に戻せない

KEY_INSIGHT: 設計書 5.1 の temperature: 0 は、候補のモデルでは効かない
APPLIES_TO: T12（PRD への記録）、Phase 4
GOTCHA: 範囲内の値はエラーにならず無視されるので、実装しても気づけない

KEY_INSIGHT: 公開中のファイルは、共有を外されたサービスアカウントからも「リンクを知っている全員」として読める見込み
APPLIES_TO: T3・T7（V-05）、Phase 6 の TC-FR-10-04
GOTCHA: files.get の成功は「権限を操作できる」ことを示さない。非公開の根拠は、permissions.list が成功し、そこに anyone がないことだけにする
```

---

## Patterns to Mirror

### NAMING_CONVENTION・CLI

```js
// SOURCE: .claude/scripts/lib/viva-knowledge.js:191-210
if (require.main === module) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`[viva-knowledge] ${e.message}\n`);
    process.exit(1);
  }
}

module.exports = {
  HEADER,
  parseArgv,
};
```

ファイル名はケバブケース、関数はキャメルケース、定数は大文字。先頭に `'use strict';`。CommonJS、2 スペース、シングルクォート、セミコロンあり。コードとコメントは英語、文書は日本語。

### ERROR_HANDLING

```js
// SOURCE: .claude/scripts/lib/viva-knowledge.js:167-173
if (cmd !== 'upsert') {
  throw new Error(`unknown command: ${cmd || '(none)'} — expected "upsert"`);
}
```

### LOGGING_PATTERN

```js
// SOURCE: .claude/scripts/lib/viva-knowledge.js:185-189
process.stdout.write(`[viva-knowledge] upserted ${opts.category} -> ${out}\n`);
```

`[<スクリプト名>] ...` の形で、標準出力に結果、標準エラーに失敗を書く。`console.log` は使わない。

### REPOSITORY_PATTERN・SERVICE_PATTERN

該当なし（アプリのコードはまだない）。外部の呼び出しは `common.js` の `requestJson` に集め、`fetchImpl` を引数で差し替えられるようにする。

### TEST_STRUCTURE

```js
// SOURCE: .claude/scripts/lib/viva-knowledge.test.js:1-7, 23-26
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

test('oneLine: collapses newlines and runs of whitespace', () => {
  assert.equal(oneLine('a\n  b   c\n'), 'a b c');
});
```

---

## Strategic Design

- **Approach**: 検証の道具を先にマージし、人の作業と実機の検証は、main の手順書に沿って行う。検証スクリプトは Node 26 の標準機能だけで書き、依存を足さない。鍵ファイルは作らず、サービスアカウントを借用する。
- **Alternatives Considered**:
  - サービスアカウントの鍵を発行する → 秘密のファイルが増える。NFR-04 の鍵なしの方針にも反する。
  - `gcloud auth print-access-token --impersonate-service-account` に Drive のスコープを付ける → そのためのフラグが公式のリファレンスにない。REST の `generateAccessToken` は `scope[]` を公式に受け付ける。
  - tfstate のバケットを手で作る → PRD の変更 18 で Terraform にすると決まっている。
  - 全体を 1 スライスにする → 約 930 行で上限を超える。道具と検証を同じスライスにすると、PR が人の作業を待って開いたままになり、 `phase-implementer` は最後のスライスで PRD を `complete` にするため、検証の前に完了になってしまう。
  - 2 回目の送信は「4xx なら合格」とする → 認証切れや流量の制限も合格になる。確定した拒否だけを合格の候補にする（T4）。
  - `login_hint` で認可するアカウントを固定する → 画面に出す URL にアドレスが入る。代わりに、認可の後で `getProfile` と照合する。
- **Scope**: 下の「Files to Change」と T1〜T13。

## Files to Change

| File | Action | スライス | Justification |
|---|---|---|---|
| `.gitignore` | UPDATE | 1 | Terraform の state・plan・override と、OAuth のクライアント・トークンのファイルを除く |
| `infra/bootstrap/versions.tf` | CREATE | 1 | Terraform と provider の版、必須ラベル |
| `infra/bootstrap/backend.tf` | CREATE | 1 | GCS の backend |
| `infra/bootstrap/variables.tf` | CREATE | 1 | 入力 |
| `infra/bootstrap/main.tf` | CREATE | 1 | API・バケット・検証用サービスアカウント |
| `infra/bootstrap/outputs.tf` | CREATE | 1 | バケット名、サービスアカウント |
| `infra/bootstrap/dev.tfvars` | CREATE | 1 | `dev` の値（公開してよい値だけ） |
| `infra/bootstrap/.terraform.lock.hcl` | CREATE | 1 | `terraform init` が作る。commit する |
| `scripts/phase-1/common.js` | CREATE → UPDATE | 1・2 | 1: API の呼び出し・エラーの伏せ字。2: 秘密のファイルの読み書き |
| `scripts/phase-1/drive-share-check.js` | CREATE | 1 | Drive の検証（使い捨て） |
| `scripts/phase-1/gmail-draft-check.js` | CREATE | 2 | Gmail の検証（使い捨て。T13 まで使う） |
| `scripts/phase-1/common.test.js`・`drive-share-check.test.js`・`gmail-draft-check.test.js` | CREATE | 1・1・2 | 単体テスト（`common.test.js` はスライス 2 で書き足す） |
| `slack/manifest.dev.yaml` | CREATE | 2 | `dev` の Slack アプリを作るための最小の設定。Phase 4 で広げる |
| `infra/README.md` | CREATE → UPDATE | 1・2 | 人の作業と bootstrap の手順（`AGENTS.md` が置き場所を決めている） |
| `docs/PRPs/reports/phase-1-prerequisites-report.md` | CREATE → UPDATE | 1・2・3 | 検証の記録 |
| `docs/PRPs/prds/vivastack-invoice.prd.md` | UPDATE | 3 | Open Questions・Decisions Log・リスク・変更の表・Status |

## NOT Building

- `app/` と CI（Phase 2）。`.env` の `.gitignore` への追加も Phase 2 の完了の条件なので触れない
- Cloud Run・Tasks・Scheduler・Firestore・Secret Manager・Artifact Registry・WIF と、それらの API の有効化、アプリ用のサービスアカウント（Phase 3）
- `prod` の GCP プロジェクト・Slack アプリ・`slack/manifest.prod.yaml`、bootstrap の適用と `prod.tfvars`（Phase 7。2026-12-23 にユーザーの決定で移した）
- `prod` 用の Gmail アカウントと、`prod` の OAuth の設定（Phase 7）
- Slack のイベント・ボタン・スラッシュコマンドの設定、スコープの確定（Phase 4・5）
- 顧客マスタと `send_logs` のスプレッドシート（Phase 4 の `dev` での受入の前に用意する）
- Gemini の API キーの作成と、解釈の精度の評価（Phase 4 の `promptfoo`）
- DNS・Cloudflare・Resend の確認（PRD で廃止）
- Open Questions のうち [Phase 7 の開始まで] とあるものの決定

---

## スライス

上限: 本番コード 600 行・15 ファイル（1 スライスあたり）

| # | タスク | 内容 | 見込み（本番コード） | ブランチ | Status | PR |
|---|---|---|---|---|---|---|
| 1 | 1, 2, 3, 5a | Terraform の bootstrap と Drive の検証の道具。マージすればすぐに T6・T7 を始められる | 約 510 行・10 ファイル | `feat/phase-1` | complete | #3 |
| 2 | 4, 5b | Gmail の検証の道具と Slack の manifest | 約 420 行・4 ファイル | `feat/phase-1-s2` | complete | #4 |
| 3 | 6, 7, 8, 9, 10, 11, 12 | 実機での検証・人の作業・記録（受入スライス）。**T6・T7 の実行はスライス 1 のマージの直後に先行する** | 0 行・0 ファイル（問題が見つかれば、その修正だけ） | `feat/phase-1-s3` | in-progress | - |

内訳の見込み：スライス 1 は Terraform 153・`.gitignore` 15・`common.js` 80・Drive 260。スライス 2 は `common.js` の追加 60・Gmail 330・manifest 34。どちらも入口から検証の実行まで単独で動く。実装後に上限を超えていたら、機能を削らず、GATE 2 で大きさを報告する。

T13 はどのスライスにも含めず、完了の後に、記録と `scripts/phase-1/` の削除だけの PR にする。

---

## Step-by-Step Tasks

### スライス 1（すべて [A]）

#### Task 1: Terraform の bootstrap と `.gitignore`

- **ACTION**: `infra/bootstrap/` の 7 ファイルを作り、`.gitignore` の末尾に追記する。
- **IMPLEMENT**: 次の内容は、計画の作成時に scratchpad で `fmt`・`validate` と、`dev` に対する `plan`（読み取りだけ）を通してある（`8 to add, 0 to change, 0 to destroy`）。

  ```gitignore
  # Terraform
  .terraform/
  *.tfstate
  *.tfstate.*
  *.tfplan
  *.auto.tfvars
  override.tf
  *_override.tf
  crash*.log

  # OAuth client files downloaded from the Google Cloud console
  client_secret*.json
  gmail-client.json
  gmail-token.json
  ```

  ```hcl
  # versions.tf
  terraform {
    required_version = ">= 1.14.0"

    required_providers {
      google = {
        source  = "hashicorp/google"
        version = "~> 8.12"
      }
    }
  }

  provider "google" {
    project = var.project_id
    region  = var.region

    default_labels = {
      owner       = "vivastack"
      project     = "vivastack-invoice"
      environment = var.environment
    }
  }
  ```

  ```hcl
  # backend.tf（バケット名は init の -backend-config で渡す）
  terraform {
    backend "gcs" {
      prefix = "bootstrap"
    }
  }
  ```

  ```hcl
  # main.tf
  locals {
    name_prefix = "vivastack-invoice-${var.environment}"

    services = toset([
      "cloudresourcemanager.googleapis.com",
      "drive.googleapis.com",
      "gmail.googleapis.com",
      "iam.googleapis.com",
      "iamcredentials.googleapis.com",
    ])
  }

  resource "google_project_service" "this" {
    for_each = local.services

    service            = each.value
    disable_on_destroy = false
  }

  resource "google_storage_bucket" "tfstate" {
    name                        = "${var.project_id}-tfstate"
    location                    = var.region
    uniform_bucket_level_access = true
    public_access_prevention    = "enforced"

    versioning {
      enabled = true
    }

    # Deletes noncurrent versions only, and always keeps the 20 most recent ones.
    lifecycle_rule {
      condition {
        num_newer_versions = 20
        with_state         = "ARCHIVED"
      }

      action {
        type = "Delete"
      }
    }

    lifecycle {
      prevent_destroy = true
    }
  }

  # Throwaway identity for the Drive check. No key is created; it is used through impersonation only.
  resource "google_service_account" "verify" {
    count = length(var.verifier_members) > 0 ? 1 : 0

    account_id   = "${local.name_prefix}-verify"
    display_name = "Phase 1 Drive verification"

    depends_on = [google_project_service.this]
  }

  resource "google_service_account_iam_member" "verify_token_creator" {
    for_each = var.verifier_members

    service_account_id = google_service_account.verify[0].name
    role               = "roles/iam.serviceAccountTokenCreator"
    member             = each.value
  }
  ```

  - `variables.tf`: `project_id`（string）、`environment`（string。`contains(["dev", "prod"], ...)` の validation）、`region`（既定 `asia-northeast1`）、`verifier_members`（`set(string)`、既定 `[]`。git に入らない `local.auto.tfvars` で渡すと説明に書く）
  - `verifier_members` の validation（`allUsers`・`allAuthenticatedUsers`・`domain:` を拒否することを、計画の作成時に `plan` で確かめてある）：

    ```hcl
    validation {
      condition     = alltrue([for m in var.verifier_members : can(regex("^(user|group|serviceAccount):[^@\\s]+@[^@\\s]+$", m))])
      error_message = "Each member must be user:, group: or serviceAccount: followed by an email address."
    }
    ```

  - `outputs.tf`: `tfstate_bucket` = `google_storage_bucket.tfstate.name`、`verify_service_account_email` = `one(google_service_account.verify[*].email)`
  - `dev.tfvars`: `project_id = "vivastack-invoice-dev-518512"`、`environment = "dev"`
- **MIRROR**: ラベルと命名は `AGENTS.md` の「環境構築（IaC）」。
- **IMPORTS**: なし。
- **GOTCHA**:
  - `verifier_members` の値はメールアドレスなので、`dev.tfvars` にもコードにも書かない。
  - バケットがまだないので、初回は local の backend で適用し、後で GCS に移す（T6）。そのための `backend_override.tf` は git に入れない。
  - `terraform init` で `.terraform/` ができる。検証の後に `.terraform/` と `backend_override.tf` を消し、`.terraform.lock.hcl` だけを残す。
  - Trivy は `AVD-GCP-0066`（CMEK を使っていない、LOW）だけを出す。鍵の管理が増えるので対応しない。
  - `phase-implementer` は `apply` をしない。
- **VALIDATE**: 「Validation Commands」のスライス 1 の Terraform の分。

#### Task 2: 検証スクリプトの共通処理

- **ACTION**: テストを先に書き、`scripts/phase-1/common.js` を作る（約 80 行）。
- **IMPLEMENT**:
  - `class ApiError extends Error`：`(operation, status, reason)`。メッセージは `${operation} failed: HTTP ${status} (${reason})` だけにする。
  - `class CheckError extends Error`：検証の不合格・使い方の誤り。自分で書いた固定の文だけを持つ。`exitCode` は既定 1、人の判断が要るときは 2。
  - `extractReason(data)`：`data.error.errors[0].reason` → `data.error.status` → `data.error`（OAuth の `invalid_grant` など）の順に見る。`/^[\w.-]{1,64}$/` に合わなければ `unknown`。
  - `async requestJson(operation, url, { method = 'GET', token, body, form, headers, fetchImpl = fetch })`：`AbortSignal.timeout(30_000)` を付ける。`body` は JSON、`form` は `URLSearchParams` で送る。2xx なら `{ status, data }` を返し（空の本文は `data: null`）、それ以外は `ApiError` を投げる。通信の失敗は `ApiError(operation, 0, 'network')`、時間切れは `ApiError(operation, 0, 'timeout')`。
  - `requireEnv(name, env = process.env)`：空なら `missing environment variable: <name>`。
  - `safeMessage(e)`：`ApiError`・`CheckError` ならそのメッセージ、それ以外は `unexpected error: <e.name>`。**例外を表示するところは、すべてこれを通す**（`runCli`、シグナルの処理、HTTP サーバーのコールバック、`execFileSync` の失敗）。
  - `runCli(name, main)`：失敗を `[name] <safeMessage>` で標準エラーに書き、`process.exitCode` に `exitCode`（なければ 1）を入れる。
- **MIRROR**: CLI・ERROR_HANDLING・LOGGING_PATTERN。
- **IMPORTS**: なし。
- **GOTCHA**: URL には Drive のファイル ID が、Google のエラーの本文にはファイル ID やアドレスが、`execFileSync` の例外にはコマンドの標準エラーが入る。どれも出力しない（NFR-06 の考え方を、使い捨てのスクリプトにも当てる）。`lib/` という名前のディレクトリは `.gitignore` に無視されるので作らない。
- **VALIDATE**: `node --test "scripts/phase-1/*.test.js"`

#### Task 3: Drive の検証スクリプト

- **ACTION**: テストを先に書き、`scripts/phase-1/drive-share-check.js` を作る（約 260 行）。
- **IMPLEMENT**: サブコマンドは `status`・`grant`・`revoke`・`lost-access`・`inherited`。入力は環境変数 `GCP_PROJECT_ID`・`VERIFY_SA_EMAIL`・`DRIVE_TEST_FOLDER_ID`・`DRIVE_TEST_FILE_ID`・`DRIVE_TEST_INHERITED_FILE_ID`（`inherited` だけ）。
  - `getSaToken()`：`execFileSync('gcloud', ['auth', 'print-access-token'])` で利用者のトークンを得て、`POST https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/<email>:generateAccessToken` に `{ scope: ['https://www.googleapis.com/auth/drive'], lifetime: '600s' }` を送る。ヘッダーに `x-goog-user-project: <GCP_PROJECT_ID>`。
  - `listAnyone(fileId)`：`permissions.list?fields=permissions(id,type,role,allowFileDiscovery)` から `type === 'anyone'` を返す。**非公開の判定は、この呼び出しが成功し、結果が空のときだけ「非公開」とする。** 403・404 は「判定できない。公開が残っている可能性がある」とし、失敗で終える。
  - `status`：`files.get?fields=mimeType,writersCanShare,capabilities(canShare),owners(permissionId)` と `listAnyone` を読み、`canShare`・`writersCanShare`・`anyone` の有無・`allowFileDiscovery` の値・未ログインで見えるか・PDF の所有者がテスト用フォルダの所有者と同じか（`permissionId` を比べ、一致か不一致だけ）を表示する。
  - `assertTestTarget(file)`：`grant` の前に、ファイルが PDF であること、名前が `phase1-` で始まること、`parents` に `DRIVE_TEST_FOLDER_ID` があることを確かめる。1 つでも違えば、何も変えずに止める。
  - `grant`：`assertTestTarget` を通し、`anyone` がすでにあれば止める。`permissions.create` に `{ type: 'anyone', role: 'reader', allowFileDiscovery: false }` を送り、返った権限の ID を表示する。続けて同じ付与をもう一度行い、HTTP の値と、ID が同じかを表示する。最後に、公開になるまで最大 60 秒、5 秒おきに確かめる。正常に終わったら、人が確かめるために公開のまま終える。
  - `grant` の後始末：最初の付与の要求を送ってから正常に終わるまでの失敗と、`SIGINT`・`SIGTERM` では、実行中の権限の要求が終わるのを待ってから `anyone` を削除し、`listAnyone` で確かめる。解除できてもできなくても 0 以外で終える。解除できなければ、Drive の画面で「制限付き」に戻す手順を表示する。2 回目のシグナルでは、その手順を表示してすぐに終える。
  - `revoke`：`listAnyone` で見つけた権限を削除し、**もう一度同じ ID を削除して** HTTP の値と理由を表示する。その後に `listAnyone` を呼び、「権限がない（成功）」と「ファイルを操作できない（失敗。公開が残っている可能性）」を分けて表示する。最後に未ログインの判定を表示する。最初から `anyone` がなければ `already private` で成功にする。最初の `listAnyone` が 403・404 なら失敗にする。
  - `lost-access <権限 ID>`：サービスアカウントが共有を外された状態で削除すると何が返るかを記録する。`files.get` の `capabilities.canShare` が `true` なら、共有の解除がまだ反映されていないので、削除せずに止める。`false`、または `files.get` が 403・404 なら、`permissions.delete` を呼び、`files.get`・`permissions.list`・`permissions.delete` の HTTP の値と理由を表示する。
  - `inherited`：対象の親フォルダの `parents` に `DRIVE_TEST_FOLDER_ID` があり、名前が `phase1-` で始まることを確かめる（直下ではなく 1 段下にあるため、`assertTestTarget` とは別にする）。ファイル側から `anyone` の削除を試し、HTTP の値と理由、試した後も `anyone` が残るかを表示する。
  - `checkAnonymous(fileId, fetchImpl)`：`https://drive.google.com/uc?export=download&id=<id>` を認証なしで開く。本文が `%PDF-` で始まれば `public`、最後の URL のホストが `accounts.google.com` か、401・403 なら `private`、それ以外は `unknown`。
- **MIRROR**: CLI。`parseArgv` は、知らないサブコマンドで使い方を示して投げる。
- **IMPORTS**: `node:child_process` の `execFileSync`、`node:timers/promises` の `setTimeout`、`./common`。
- **GOTCHA**:
  - **`files.get` の成功を、非公開や操作できることの根拠にしない。** 公開中のファイルは、共有を外されたサービスアカウントからもリンクの閲覧者として読める見込みである。
  - 未ログインの判定は文書化されていない URL の動きに頼るので、**参考値**とする。合否は、人がシークレットウィンドウで確かめて決める。`unknown` は失敗にせず、その旨を表示する。
  - 同じファイルの権限の変更は、必ず順に `await` する（同時の変更は最後の 1 つしか残らない）。
  - ファイル ID・フォルダ ID・ファイル名・URL・所有者を表示しない。権限の ID（`anyoneWithLink` のような固定の値の見込み）は表示してよい。
- **VALIDATE**: 単体テスト（下の「Testing Strategy」）。実機では動かさない。

#### Task 5a: 手順書の土台と Drive の部分

- **ACTION**: `infra/README.md` を作り、レポートに「検証の記録」の空の表を作る。
- **IMPLEMENT**:
  - 構成：①手作業にするものの一覧（`AGENTS.md` を参照） ②手元のファイルの置き場所 ③bootstrap の適用（T6 のコマンド） ④Drive の準備と検証（T7） ⑤検証用のものの片付け。それぞれに担当の印を付ける。
  - 手元のファイル（リポジトリの外）。最初に `install -d -m 700 ~/.config/vivastack-invoice ~/.config/vivastack-invoice/dev` で親ディレクトリを作る。

    ```text
    ~/.config/vivastack-invoice/dev/phase-1.env        # 検証の入力。chmod 600
    ~/.config/vivastack-invoice/dev/gmail-client.json  # OAuth クライアント。chmod 600
    ~/.config/vivastack-invoice/dev/gmail-token.json   # スクリプトが 0600 で作る
    ```

    ```bash
    # phase-1.env のキー（値は README に書かない）
    GCP_PROJECT_ID=
    VERIFY_SA_EMAIL=
    DRIVE_TEST_FOLDER_ID=
    DRIVE_TEST_FILE_ID=
    DRIVE_TEST_INHERITED_FILE_ID=
    GMAIL_EXPECTED_SENDER=
    GMAIL_CLIENT_FILE=
    GMAIL_TOKEN_FILE=
    ```

  - 注意として書くこと：`node --env-file` は `~` や `$HOME` を展開しないので、`GMAIL_*_FILE` は絶対パスで書く。`/mnt/c`（Windows 側）には置かない（0600 が効かず、同期されることがある）。env・クライアント・トークンの中身を `cat` などで表示しない。
  - 片付け：検証用のサービスアカウントとフォルダの共有は、Phase 3 でアプリ用のサービスアカウントができたら、個別の了承を得て消す。`scripts/phase-1/` は T13 の後に消す。
- **MIRROR**: 日本語の文書は `docs/PRPs/reviews/README.md` の書き方。
- **IMPORTS**: なし。
- **GOTCHA**: README にアドレス・ファイル ID・トークンの例を実物で書かない。
- **VALIDATE**: `markdownlint-cli2`。README だけを読んで T6・T7 を始められること。

### スライス 2（すべて [A]）

#### Task 4: Gmail の検証スクリプト

- **ACTION**: テストを先に書き、`common.js` に秘密のファイルの処理を足し（約 60 行）、`scripts/phase-1/gmail-draft-check.js` を作る（約 330 行）。
- **IMPLEMENT（`common.js`）**:
  - `assertOutsideRepo(filePath, repoRoot = path.resolve(__dirname, '../..'))`：両方を `fs.realpathSync` で解決してから `path.relative` で比べ、リポジトリの中なら投げる。まだないファイルは、存在するいちばん近い親を解決して残りをつなぐ。
  - `readJson(filePath)`、`writePrivateJson(filePath, value)`：ディレクトリは `0o700`、ファイルは `0o600`。既存のファイルにも `chmod` する。
- **IMPLEMENT（`gmail-draft-check.js`）**: サブコマンドは `authorize`・`send [--race]`・`refresh`・`revoke`。入力は環境変数 `GMAIL_EXPECTED_SENDER`・`GMAIL_CLIENT_FILE`（ダウンロードした JSON。`installed.client_id`・`installed.client_secret` を読む）・`GMAIL_TOKEN_FILE`。2 つのファイルは `assertOutsideRepo` を通す。
  - `assertExpectedSender(token)`：`getProfile` のアドレスと `GMAIL_EXPECTED_SENDER` を、前後の空白を除き小文字にして比べる。違えば `authorized account does not match the expected sender` だけを表示して失敗にする。アドレスは表示しない。
  - `authorize`：
    1. `127.0.0.1` の空きポートで待つ。`code_verifier`（`crypto.randomBytes(32)` の base64url）、S256 の `code_challenge`、`state` を作り、`https://accounts.google.com/o/oauth2/v2/auth` の URL を表示する。パラメーターは `response_type=code`・`scope=https://www.googleapis.com/auth/gmail.compose`・`access_type=offline`・`prompt=consent select_account`。**`login_hint` は使わない**（URL にアドレスが入るため）。待つのは 10 分まで。
    2. `state` が違えば拒否し、交換しない。`https://oauth2.googleapis.com/token` で交換する。
    3. `scope` が `gmail.compose` だけであること、`refresh_token` があること、`assertExpectedSender` を確かめる。
    4. すべて通ったときだけ、`{ refresh_token, obtained_at }` を `writePrivateJson` で保存する。`refresh_token_expires_in` が返ったら、その秒数だけを表示する。
    5. 3 で 1 つでも違えば、**保存せず、その場で失効させて**失敗にする。失効も失敗したら、Google アカウントの「サードパーティ製のアプリとサービス」から消すよう表示する。
  - `send`：次を順に行い、段階ごとに HTTP の値を表示する。
    1. リフレッシュトークンでアクセストークンを得て、`assertExpectedSender` を通す。
    2. **宛先を自分自身**（`getProfile` のアドレス）にした下書きを作る。From の表示名は `株式会社VivaStack`、件名は `[DEV] Phase 1 下書きの送信の検証 <ISO 日時>`、本文は固定の 1 文。
    3. `drafts.get` が 200。失敗したら下書きを削除する。
    4. 1 回目の `drafts.send`（本文は `{ id }`）が成功し、`labelIds` に `SENT` がある。
    5. `drafts.get` が 404・`notFound` になる（下書きが消えた）。ほかの値なら、2 回目を送らずに「判定不能」で失敗にする。
    6. 同じ ID の 2 回目の `drafts.send` を呼び、HTTP の値と理由を表示する。
    7. 失敗の直後に `getProfile` が成功すること（認証と通信が生きていること）を確かめる。成功しなければ「判定不能」で失敗にする。
  - 1 回目の失敗の扱い（`classifyFirstSend`）：

    | 1 回目の結果 | 扱い |
    |---|---|
    | 0（時間切れ・通信の失敗）・408・5xx | 結果不明。**送り直さず、下書きも消さず**、人が「送信済み」を確かめるよう表示して失敗にする |
    | 上以外の 4xx（確定した拒否） | 自分で作った下書きを削除して失敗にする。削除も失敗したら、手で消すよう表示する |

  - 2 回目の結果の扱い（`classifySecondSend`）：

    | 2 回目の結果 | 判定 | 終了コード |
    |---|---|---|
    | 404 かつ `notFound` | 合格 | 0 |
    | 2xx | 不合格。二重送信の前提が崩れた | 1 |
    | 401・403・429 | **判定不能（不合格）**。原因を除き、了承を得て、新しい下書きでやり直す | 1 |
    | 0・408・5xx | **結果不明（不合格）**。2 通目が届いている可能性がある。「送信済み」に同じ件名が 2 通ないかを人が確かめるまで、再実行しない | 1 |
    | それ以外の 4xx | 値を示し、**人が判断する** | 2 |

  - `send --race`（任意）：順番の検証の代わりに、新しい下書きを 1 つ作り、同じ ID の `drafts.send` を同時に 2 回呼ぶ。成功の数、失敗した側の HTTP の値と理由、2 つとも成功したときに返ったメッセージの ID が同じかどうかだけを表示する（ID は出さない）。結果が不明でも送り直さない。両方が確定した拒否なら下書きを削除する。成功が 2 つでも終了コードは 0 にし、`exclusive locking is required` と表示する。 1 つが成功し、もう 1 つが 404 `notFound` 以外で失敗したら、`UNDETERMINED` と表示して終了コード 1 にする。
  - `refresh`：アクセストークンを得て `drafts.list?maxResults=1` を呼び、成否と `obtained_at` からの経過日数を表示する。メールは送らない。
  - `revoke`：`https://oauth2.googleapis.com/revoke` に `form` で `token` を送る。その後に `refresh_token` での更新を試し、HTTP の値と理由（`invalid_grant` の見込み）を表示する。失効が反映されるまで時間がかかることがあるので、更新が成功する間は 10 秒おきに 3 回まで試す。**使えなくなったことを確かめてから**トークンのファイルを消す。確かめられなければ、ファイルを残して失敗にする。最初から `invalid_grant` なら、ファイルを消して成功にする。
  - `buildRawMessage({ from, to, subject, body })`：件名と表示名は RFC 2047（`=?UTF-8?B?...?=`）、本文は base64、全体は base64url。値に改行があれば拒否する。
- **MIRROR**: CLI。
- **IMPORTS**: `node:http`・`node:crypto`・`node:fs`・`./common`。
- **GOTCHA**:
  - 宛先を引数や環境変数で変えられるようにしない。`GMAIL_EXPECTED_SENDER` は照合だけに使い、宛先には使わない。
  - HTTP サーバーのコールバックの中の例外は `runCli` に届かない。Promise の失敗として外に渡し、`safeMessage` を通す。ブラウザに返す文にも、例外の中身を入れない。
  - RFC 2047 の 1 語は 75 文字までなので、長い件名は文字の境目で分ける。
  - アクセストークン・リフレッシュトークン・認可コード・アドレス・下書きとメッセージの ID を表示しない。認可の URL は人が開くために表示するが、記録には写さない。
  - WSL2 では、Windows のブラウザから `127.0.0.1` に戻れないことがある。そのときは、ブラウザに表示された `http://127.0.0.1:<port>/?...` を、WSL の別の端末から `curl` で開く（手順書に書く）。
- **VALIDATE**: 単体テスト。実機では動かさない。

#### Task 5b: 手順書の Gmail の部分と Slack の manifest

- **ACTION**: `slack/manifest.dev.yaml` を作り、`infra/README.md` に Gmail（T8・T9・T13）と、`dev` の Slack アプリ（T10）の節を足す。
- **IMPLEMENT**:
  - manifest（`dev` だけ。`prod` は Phase 7）：

    ```yaml
    ---
    display_information:
      name: viva-worker-dev
    features:
      bot_user:
        display_name: viva-worker-dev
        always_online: true
    oauth_config:
      scopes:
        bot:
          - app_mentions:read
          - chat:write
    settings:
      org_deploy_enabled: false
      socket_mode_enabled: false
      token_rotation_enabled: false
    ```

  - README の Gmail の節に必ず書くこと：
    - **2 つのアカウントの区別。**「プロジェクトを設定するアカウント」は GCP のプロジェクトの所有者、「認可するアカウント」は送信元の Gmail の所有者である。同じとは限らない。個人用のモードでは、同じでなければ使えない。
    - 認可は、送信元だけにログインした**専用のブラウザのプロファイルかシークレットウィンドウ**で行う。
    - クライアントの JSON の移し方と、元のファイルの消し方（T8 の 4）。
    - トークンの寿命：V-13 まで使い、`revoke` で失効させる。途中でやめるときも `revoke` を実行し、使わなくなったクライアントはコンソールで消す。
    - 中身を表示しないこと（T5a と同じ）。
- **MIRROR**: YAML は `.github/workflows/delete-merged-branch.yml:1`（`---` で始める）と `.yamllint`。
- **IMPORTS**: なし。
- **GOTCHA**: `event_subscriptions` と `interactivity` は、URL が決まる Phase 4・5 で足す。スコープを変えるとアプリの再インストールが要るので、ここではインストールしない。
- **VALIDATE**: `markdownlint-cli2`、`yamllint`。README だけを読んで T8〜T10・T13 を始められること。

### スライス 3（受入スライス。メインのセッションが進める）

検証の結果は、レポートの「検証の記録」に `V-nn` ごとに日付・観測した HTTP の値と理由コード・判定だけを書く。

**T7〜T9・T13 に共通の注意**：env・クライアント・トークンのファイルの中身を、`cat`・`Read`・`jq` などで開かない。スクリプトに読ませるだけにする。

| ID | 確かめること | 期待 | 支える設計 | タスク |
|---|---|---|---|---|
| V-01 | サービスアカウントが `anyone`・`reader` を付与できる | 成功 | FR-08 | 7 |
| V-02 | 付与後、シークレットウィンドウでログインなしに PDF が開く | 開ける | FR-08 | 7 |
| V-03 | `anyone` を削除できる | 成功 | FR-08・FR-10 | 7 |
| V-04 | 削除後、同じリンクがログインなしでは開けない | 開けない | FR-10 | 7 |
| V-05 | ①付与の 2 回目 ②削除の 2 回目（権限がすでにない） ③共有を外されたサービスアカウントからの削除、の応答 | HTTP の値と理由コードを記録する（合否なし）。②では、削除の後に権限がないことを `permissions.list` で確かめる | FR-09・FR-10 | 7 |
| V-06 | 親フォルダから継承した `anyone` を、ファイル側で削除できない | 削除できず、公開のまま | FR-10 | 7 |
| V-07 | OAuth の設定。個人用のモードを使えるか、警告の画面が出るか | 結果を記録する | FR-08 | 8 |
| V-08 | 認可されたスコープが `gmail.compose` だけで、認可したアカウントが期待する送信元と同じ | どちらも一致 | FR-08 | 8 |
| V-09 | 下書きを作って送れる | 成功（API の応答で判定する。受信箱は補助） | FR-08 | 9 |
| V-10 | 送った下書きが消える | `drafts.get` が 404・`notFound` | FR-09 | 9 |
| V-11 | 同じ下書きの 2 回目の送信（順番に） | 確定した拒否で失敗し、直後の認証済みの呼び出しは成功する。404・`notFound` は合格、ほかの確定した 4xx は人が判断。401・403・429 は判定不能、408・5xx・通信の失敗は結果不明（どちらも不合格） | FR-09 | 9 |
| V-12 | Gemini を使うプロジェクトで課金が有効 | 有効。API キーが有料枠で動くことの確認は Phase 4 | NFR-03 | 11 |
| V-13 | トークンを得て 7 日を過ぎても使える | 成功 | FR-08 | 13（後日） |
| V-14 | 同じ下書きに同時に 2 回送ったときの、成功の数とメッセージの ID の一致（任意） | 記録する（合否なし）。1 回通っても、二重送信が起きない保証にはならない | FR-09 | 9 |
| V-15 | 失効させた後のトークンの更新 | `invalid_grant` の見込み。HTTP の値と理由コードを記録する | FR-08（TC-FR-08-06） | 13（後日） |

#### Task 6: [承認] bootstrap を `dev` に適用する

- **ACTION**: メインのセッションが `plan` を示し、了承を得て `apply` し、state を GCS に移す。
- **IMPLEMENT**:

  ```bash
  cd infra/bootstrap
  # git に入らない local.auto.tfvars に検証者を置く（アドレスを画面に出さず、0600 にする）
  ( umask 077 && printf 'verifier_members = ["user:%s"]\n' "$(gcloud config get account)" > local.auto.tfvars )
  chmod 600 local.auto.tfvars
  printf 'terraform {\n  backend "local" {}\n}\n' > backend_override.tf
  terraform init -input=false
  terraform plan -input=false -var-file=dev.tfvars -out=bootstrap.tfplan
  # ここで plan の結果を示し、了承を得る
  terraform apply -input=false bootstrap.tfplan
  # apply が途中で失敗したら、state を消さず・移さず、直して plan からやり直す

  # apply が成功したときだけ。手元の state を消すのは、移行の成功・state list が 8 件・plan が 0 のすべてを満たしたときだけ
  rm -f backend_override.tf bootstrap.tfplan \
    && terraform init -migrate-state -force-copy -input=false \
         -backend-config="bucket=vivastack-invoice-dev-518512-tfstate" \
    && test "$(terraform state list | wc -l)" -eq 8 \
    && terraform plan -input=false -var-file=dev.tfvars -detailed-exitcode \
    && rm -f terraform.tfstate terraform.tfstate.backup
  terraform output -raw verify_service_account_email   # T7 の 3 で使う（phase-1.env の VERIFY_SA_EMAIL）
  ```

- **GOTCHA**:
  - 期待は 8 件の追加だけである。変更や削除が出たら適用しない。
  - `verifier_members` を渡さずに `plan` すると、サービスアカウントの削除が出る。`export` は呼び出しをまたいで残らないので、`infra/bootstrap/local.auto.tfvars`（git に入らない。`*.auto.tfvars`）に置く。`-var-file=dev.tfvars` と一緒に読み込まれる。Phase 3 で検証用のサービスアカウントを消すときに、このファイルも消す。
  - state にはメールアドレスが入る。`plan`・`apply`・`state list` の表示にも出るので、レポート・PR・レビュー記録に写すときは伏せる。
  - 手元の state は、GCS への移行の成功・`state list` が 8 件・`plan` の終了コード 0 のすべてを満たしたときだけ、`&&` でつないで消す。`apply` が途中で失敗したときは、state を消したり移したりしない。
  - 失敗した場所ごとの復旧（`infra/README.md` の 3-3 と同じ）：①`apply` の失敗は、原因を直して `plan` からやり直す（一部が作られていれば、期待は残りの件数の追加だけ）。②`init -migrate-state` の失敗は、3-2 に戻らず、原因を直して上の連なりをそのまま再実行する（先頭が `rm -f` なので止まらない）。③移行の後の `state list` か `plan` の失敗は、3-2 に戻らず（`Backend configuration changed` で止まる）、`-reconfigure` も使わず、手元の state を残したまま原因を調べ、残りの `state list`・`plan`・`rm -f` だけを実行する。
  - API の有効化と IAM の反映には数分かかることがある。`SERVICE_DISABLED`・403 なら、少し待って、上の復旧の表に従ってやり直す（`apply` の失敗なら `plan` から、移行の後なら 3-2 に戻らない）。
- **VALIDATE**: 最後の `plan` の終了コードが 0。`gcloud storage buckets describe` でラベル 3 つとバージョニングを確かめる。

#### Task 7: [人]・[承認] Drive の検証（最優先。スライス 1 のマージの直後）

- **準備**（1・2 はスライス 1 を待たずに始めてよい）:
  1. [人] 個人の Drive に、`dev` のテスト用フォルダを作る（**親をたどっても「全員」に共有していない場所**）。中身が空の PDF（取引先の情報を含まない）を `phase1-` で始まる名前で直下に 1 つ置く。
  2. [人] その中に `phase1-inherited` というサブフォルダを作って「リンクを知っている全員（閲覧者）」で共有し、`phase1-` で始まる別のテスト用 PDF を置く。
  3. [人] T6 の後、`terraform output -raw verify_service_account_email` で得たアドレスへ、テスト用フォルダを「編集者」で共有する。フォルダと 2 つの PDF の ID、このアドレスを `phase-1.env` に書く。
  4. [人] フォルダの所有者のアカウントの種類（個人か Google Workspace か）を伝える。アドレスは伝えなくてよい。
- **付与と解除**（V-01〜V-05 の①②）:
  5. [承認] `status` → `grant` を実行する（テスト用の PDF が公開される）。
  6. [人] `https://drive.google.com/file/d/<ID>/view` を新しいシークレットウィンドウで開き、ログインなしで PDF が見えることを確かめる。
  7. [承認] `revoke` を実行する。
  8. [人] **6 と同じ URL を、同じ条件（新しいシークレットウィンドウ）で、直後と 5 分後の 2 回**開き、開けないことを確かめる。
- **共有を外された状態での削除**（V-05 の③）:
  9. [承認] もう一度 `grant` を実行する。
  10. [人] テスト用フォルダの共有から、検証用のサービスアカウントを外す。
  11. [承認] `lost-access <grant で表示された権限 ID>` を実行し、値を記録する。
  12. [人] テスト用フォルダを、サービスアカウントに「編集者」で**共有し直す**。
  13. [承認] `revoke` を実行し、「権限がない」と表示されることを確かめる。[人] 6 と同じ URL が開けないことを確かめる。12・13 ができなければ、[人] Drive の画面で PDF を「制限付き」に戻す。**ここまで終えずに中断しない。**
- **継承**（V-06）:
  14. [承認] `inherited` を実行する。
  15. [人] サブフォルダの共有を「制限付き」に戻し、中の PDF が新しいシークレットウィンドウで開けないことを確かめる。
- **IMPLEMENT**: `node --env-file="$HOME/.config/vivastack-invoice/dev/phase-1.env" scripts/phase-1/drive-share-check.js <サブコマンド>`
- **GOTCHA**: 本番の請求書のフォルダやファイルを使わない。途中で止まったら `revoke` を実行し、それも失敗したら Drive の画面で共有を解除する。人が開けたかどうかを、スクリプトの参考値より優先する。
- **VALIDATE**: V-01〜V-06。レポートに、アカウントの種類、PDF の所有者がフォルダの所有者と同じか（`status` の表示）、`allowFileDiscovery` が `false` だったかも書く。

#### Task 8: [人] Gmail の OAuth の設定と認可

- **ACTION**:
  1. **プロジェクトを設定するアカウント**（`dev` のプロジェクトの所有者）でログインし、個人用のモードの画面（`https://console.cloud.google.com/auth/overview/personal`）で、**`dev` のプロジェクトを選べるかだけを見る。「Continue」は押さない**（新しいプロジェクトができる）。送信元が `gmail.com` で案 A に決まったので、V-07 の記録のためだけに見る（任意）。
  2. 結果にかかわらず、GATE 1 で決めた**案 A** で進める。案 B は、審査なしの公開が使えなかったときの代わりとして残す。

  | 案 | 内容 | 良い点 | 悪い点 |
  |---|---|---|---|
  | A（推奨） | `dev` のプロジェクトで External にし、「Publish app」で **In production** にする。審査は出さない | 1 環境 1 プロジェクトを保てる。Gmail API の有効化を Terraform で管理できる。7 日の期限がない | 認可のときに警告の画面が出る（通るのは送信元の所有者だけ） |
  | B | OAuth 専用のプロジェクトを個人用のモードで作る | 警告が出ない。公式に 7 日の期限の対象外 | 環境ごとにプロジェクトが増え、ラベル・API の有効化・`AGENTS.md` の表の扱いが要る。`prod` では、`prod` 用の Gmail アカウント自身がアプリを作る必要がある |

  3. 案 A では、プロジェクト ID（`vivastack-invoice-dev-518512`）を確かめてから、Google Auth Platform で Branding を入れ、Audience を「内部」（組織に属するプロジェクトの最初の値。`gmail.com` のアカウントは認可できない）から External に変え、Data Access に `gmail.compose` だけを足し、「Publish app」を押す。その後、デスクトップアプリのクライアントを作る。
  4. クライアントの JSON をダウンロードし、`gmail-client.json` として移す。Windows のブラウザなら、ダウンロード先は `/mnt/c/Users/<ユーザー>/Downloads/` である。

     ```bash
     install -d -m 700 ~/.config/vivastack-invoice ~/.config/vivastack-invoice/dev
     install -m 600 "<ダウンロードした JSON>" ~/.config/vivastack-invoice/dev/gmail-client.json
     rm "<ダウンロードした JSON>"
     ```

     エクスプローラーで消したときは、ごみ箱も空にする。ダウンロード先が OneDrive などで同期されていれば、同期先とそのごみ箱からも消す。
  5. `phase-1.env` の `GMAIL_EXPECTED_SENDER` に、期待する送信元のアドレスを書く。
  6. `authorize` を実行し、表示された URL を、**認可するアカウント（送信元の Gmail）だけにログインした専用のブラウザのプロファイルかシークレットウィンドウ**で開いて許可する。警告の画面が出たかを伝える。
- **IMPLEMENT**: `node --env-file=... scripts/phase-1/gmail-draft-check.js authorize`
- **GOTCHA**:
  - **Testing のまま認可しない。** トークンは 7 日で切れる。In production にする前に得たトークンは、`revoke` で失効させてから認可し直す。
  - 「不一致」と出たら、別のアカウントで許可している。トークンは保存されず、失効している。ブラウザのプロファイルを変えてやり直す。
  - 途中でやめるときは、`revoke` を実行してトークンを失効させ、使わないクライアントをコンソールで消す。
  - クライアントシークレットは作成時にしかダウンロードできない。
  - External にしたプロジェクトは、個人用のモードにできない。1 を先に行う。
  - `prod` のプロジェクトでは OAuth を設定しない。`prod` の方式は、この結果を見て Phase 7 で決める。
- **VALIDATE**: V-07・V-08。

#### Task 9: [承認]・[人] Gmail の下書きの検証

- **ACTION**:
  1. メインのセッションが、次の文で了承を得る：「送信元の自分自身にテストメールを送る。順番の検証で 1 通、同時の検証（任意）で最大 2 通、**計で最大 3 通**届く。ほかの宛先には送らない」。
  2. [承認] `send` を実行する。合否は API の応答で決める。
  3. [承認]（任意）`send --race` を 1 回だけ実行する。
  4. [人] 補助として、受信箱と「送信済み」の通数、差出人の表示名と件名の文字化けの有無を確かめる。
- **IMPLEMENT**: `node --env-file=... scripts/phase-1/gmail-draft-check.js send`、`... send --race`
- **GOTCHA**:
  - 結果が不明になったら、もう一度実行する前に「送信済み」を確かめる。判定不能でやり直すと、了承した通数を超えることがある。超える前にもう一度了承を得る。
  - 順番の検証で 2 回目が成功したか、結果が不明のときは、`send --race` を実行しない。了承した通数を超えるため。
  - 終了コードが 2 のときは、HTTP の値と理由コードをユーザーに示し、合格にするかを決めてもらう。
  - V-14 で両方が成功しても、Phase 1 は止めない（PRD の Success signal は、順番の 2 回目の送信である）。「Firestore での排他が必須」として Phase 5 に引き継ぐ。1 つしか成功しなくても、保証にはならないので排他は省かない。
- **VALIDATE**: V-09〜V-11、V-14。トークンを得た日（時刻は要らない）をレポートに書く。

#### Task 10: [人] `dev` の Slack アプリ

- **ACTION**（manifest ができるスライス 2 の後）: `dev` で使うワークスペースで、`slack/manifest.dev.yaml` から Slack アプリを作る。**インストールはしない**（スコープと URL が決まる Phase 4 で行う）。
- **GOTCHA**: Slack の Signing Secret・トークンは記録しない。`prod` のアプリとプロジェクトは Phase 7 で作る。
- **VALIDATE**: [人] Slack の「Your Apps」に `viva-worker-dev` がある。

#### Task 11: [人] Gemini のモデルの決定と課金の確認

- **ACTION**: 下の表から選ぶ。**推奨は `gemini-3.5-flash-lite`。** Gemini を使うプロジェクト（`dev`）で課金が有効なことを確かめる（2026-12-22 の時点で `billingEnabled` は `True`）。

  | モデル | 状態 | 公開 | 廃止の予定 | 料金（入力 / 出力、100 万トークン） | 見立て |
  |---|---|---|---|---|---|
  | `gemini-3.5-flash-lite` | Stable | 2026-07-21 | 発表なし | $0.30 / $2.50 | 公式の用途に「単純なデータの抽出」があり、今回の仕事に合う |
  | `gemini-3.8-flash` | Stable | 2026-09-02 | 発表なし | $0.75 / $3.75（2027-01-01 から $1.50 / $7.50） | Lite の精度が足りないときの切り替え先 |
  | `gemini-helium` | Stable | 2026-12-18 | 発表なし | $1.50 / $7.50 | 公開から 4 日で、実績が少ない |
  | `gemini-3.1-flash-lite` | Stable | 2026-05-07 | 2027-05-07 | $0.25 / $1.50 | 廃止日が決まっているので選ばない |

  3 つの候補はどれも Structured Outputs に対応する。精度は Phase 4 の評価（20〜30 件すべて通る）で確かめ、通らなければ `gemini-3.8-flash` に切り替える。
- **GOTCHA**: API キーはこのフェーズでは作らない。課金の有効化と、キーが有料枠で動いていることの確認は別なので、後者は Phase 4 でキーを作るときに AI Studio の画面で確かめる。
- **VALIDATE**: V-12。

#### Task 12: [A] 記録と PRD の更新

- **ACTION**: メインのセッションが、レポートの「検証の記録」を埋め、次を更新する。
- **IMPLEMENT**:
  - PRD の Open Questions：[Phase 1 必須] の 3 件を `[x]` にし、結論とレポートへの参照を 1 行で書く。**Gmail の項目は「方式は決定。7 日を過ぎた後の確認は V-13（予定日）」と書き、「切れない」とは書かない。**
  - V-12 は「プロジェクトの課金は有効。API キーが有料枠で動くことの確認は Phase 4」と書く。
  - PRD の Decisions Log：Gemini のモデル、OAuth の方式（案 A か B）を足す。
  - PRD の Technical Risks：Drive・継承・Gmail の認証の行に、確かめた結果を書く。
  - PRD の「元の文書からの変更」：設計書 5.1 の `temperature: 0` を使わないことを足す（選んだモデルで廃止予定のため）。Phase 4 の計画がこれを読む。
  - `AGENTS.md`：変えない（案 B になる場合だけ、OAuth 用のプロジェクトの扱いを書く）。
  - レポートの「引き継ぎ」の節：下の表を、観測した値を入れて写す。
  - V-01〜V-12 がそろったら、PRD の Status を `complete` にし、計画を `completed/` に移す。V-13・V-15 は「後日の記録」として未確認のまま残し、予定日（トークンを得た日 + 8 日）を書く。V-14 は任意なので、行わなければ「未実施」と書く。

  | 引き継ぎ先 | 内容 |
  |---|---|
  | Phase 3 | `infra/bootstrap/` が有効にした 5 つの API（`cloudresourcemanager`・`drive`・`gmail`・`iam`・`iamcredentials`）は bootstrap が持つ。Phase 3 のモジュールで重ねて宣言しない |
  | Phase 3 | アプリ用のサービスアカウントができたら、検証用のサービスアカウント・借用の権限・Drive の共有を、個別の了承を得て消す。それまで `plan` には `infra/bootstrap/local.auto.tfvars` が要る。消すときは、このファイルもあわせて消す |
  | Phase 3 | Phase 1 のトークンは移さない。**V-13 の確認と失効（T13）が済んでから**認可をやり直し、新しいトークンを Secret Manager に入れる。クライアントの JSON も入れたら、手元のファイルを消す |
  | Phase 4 | `temperature` を送らない。API キーが有料枠で動くことを確かめる |
  | Phase 5 | **着手のときに V-13 の結果を確かめる。** 済んでいなければ、`send` の実装の前に終える |
  | Phase 5 | V-10・V-11 の HTTP の値と理由コード。401・403・408・429・5xx を「送信済み」と扱わない |
  | Phase 5 | V-14 の結果にかかわらず、Firestore での排他が必須。両方成功した場合は、下書きの仕組みだけでは二重送信を防げないと明記する |
  | Phase 5 | V-15 の値。TC-FR-08-06（認証切れの検知）の判定に使う |
  | Phase 5・6 | 1 ファイルの権限の操作は直列にする。付与では `allowFileDiscovery: false` を明示する |
  | Phase 6 | V-05 の値。TC-FR-10-04 では **404 だけで成功にしない。`permissions.list` が成功し、`anyone` がないことを確かめてから成功にする。** `files.get` の成功は根拠にしない |
  | Phase 6 | **解除の直後の約 2 分は、ログインなしのリンクがまだ開けることがある**（T7 で最大約 100 秒を観測。上限の保証ではない）。解除できたかは `permissions.list` で判定し、リンクが開けるかでは判定しない。共有を外されたサービスアカウントからの削除は 403 `insufficientFilePermissions` なので、`REVOKE_FAILED` として警告する |
  | Phase 7 | `prod` の置き場の条件（所有者のアカウントの種類、PDF の所有者とフォルダの所有者の一致）が Phase 1 と違えば、使い始める前に V-01〜V-06 と同じ検証をする |

- **GOTCHA**: メールアドレス・Drive のファイル ID・リンク・トークン・クライアント ID を書かない。commit の前に、下の漏れの確認を行う。
- **VALIDATE**: 「Validation Commands」のスライス 3。

#### Task 13: [承認]・[A] 8 日後のトークンの確認と失効（完了の後）

- **ACTION**:
  1. トークンを得た日から 8 日以上たってから `refresh` を実行する（V-13）。
  2. [承認] `revoke` を実行する。Google 側で失効させ、更新が失敗することを確かめ（V-15）、手元のトークンのファイルを消す。
  3. レポートの「後日の記録」に結果を書き、`scripts/phase-1/` を消す。小さな PR にする（ブランチは `docs/phase-1-token-check`）。
- **IMPLEMENT**: `node --env-file=... scripts/phase-1/gmail-draft-check.js refresh`、`... revoke`
- **GOTCHA**:
  - **Phase 3 の認可のやり直しは、`revoke` の後に行う。** 同じアカウントとクライアントの別のトークンも、失効に巻き込まれるおそれがある（公式には、まとめて得た認可は同時に失効するとだけある）。先にやり直していたら、`revoke` の後に新しいトークンが使えるかを確かめ、使えなければもう一度認可する。
  - それまで送信元の Gmail のパスワードを変えない（Gmail のスコープを含むトークンは無効になる）。
  - V-13 が `invalid_grant` なら公開状態を見直し、案 B に切り替えるかをユーザーが決める。
  - クライアントのファイルは、Phase 3 で使うので残す。
  - `infra/bootstrap/local.auto.tfvars` は、T13 では消さない（Phase 3 で検証用のサービスアカウントを消すまで、`plan` に要る。消すのはそのとき）。
- **VALIDATE**: V-13・V-15。トークンのファイルがないこと。Phase 5 の開始までに必ず終える。

### 失敗したときの分岐

| 起きたこと | すること |
|---|---|
| V-01・V-03 が失敗（サービスアカウントで操作できない） | まず `canShare`・`writersCanShare`・フォルダの共有の役割を確かめて 1 回だけやり直す。だめなら Phase 1 を `complete` にせず、PRD の代替案（Drive の所有者の OAuth で操作する）への変更をユーザーに諮る。Phase 3・4 は始めない |
| V-04 が失敗（5 分後も開ける） | 時間をおいて確かめ、反映までの時間を記録する。開けたままなら上と同じく止める |
| V-05 の③で、共有し直しても解除できない | [人] Drive の画面で「制限付き」に戻し、開けないことを確かめる。値を記録し、Phase 6 の設計で扱う |
| V-06 で、継承した権限をファイル側で消せた | 設計は変えない（親を公開しない方針のまま）。記録だけする |
| V-11 で 2 回目の送信が成功した | FR-09 の設計が成り立たない。止めてユーザーに諮る |
| V-11 が判定不能（401・403・429） | 合格にしない。原因（認証・流量）を除き、了承を得て、新しい下書きでやり直す |
| V-11 が結果不明（408・5xx・通信の失敗） | 合格にしない。「送信済み」に同じ件名が 2 通ないかを確かめるまで再実行しない。2 通あれば、2 回目が成功したものとして扱う |
| V-14 で両方が成功した | 止めない。「Firestore での排他が必須」と Phase 5 に引き継ぐ |
| T8 で認可そのものを拒否された（警告から先へ進めない） | 案 B に切り替えるかをユーザーが決める |
| `dev` の Slack アプリが 12/25 に間に合わない | ほかの検証の記録は進める。PRD の Scope に含まれるので、終わるまで `complete` にしない |

---

## Testing Strategy

### Unit Tests

外部には接続しない。`fetchImpl` に偽物を渡し、呼ばれた順序と内容を確かめる。

| Test | Input | Expected Output | スライス |
|---|---|---|---|
| `requestJson` のエラー | 403、本文にファイル ID とアドレス | メッセージは操作名・403・理由だけ。ID もアドレスも URL も含まない | 1 |
| `extractReason` | Drive の形、OAuth の形、長い文字列 | 理由、`invalid_grant`、`unknown` | 1 |
| `requestJson` の時間切れ・通信の失敗 | 例外を投げる fetch | `ApiError`、理由は `timeout` / `network` | 1 |
| `requireEnv` | 未設定・空文字 | 変数名入りのエラー | 1 |
| `safeMessage` | 標準エラーに秘密を含む `execFileSync` の例外 | 例外の名前だけを出す | 1 |
| `grant` の対象 | 名前の目印がない、親が違う、PDF でない | どれも付与を呼ばずに止まる | 1 |
| `grant` | `anyone` がすでにある | 付与を呼ばずに止まる | 1 |
| `grant` | `anyone` なし | `{type:'anyone',role:'reader',allowFileDiscovery:false}` を 2 回、順に送る。公開のまま 0 で終わる | 1 |
| `grant` の後始末 | 1 回目の付与の後に失敗、付与が時間切れ | 解除を試み、0 以外で終わる | 1 |
| `grant` の後始末 | 付与の途中で `SIGINT` | 実行中の要求を待ってから解除し、0 以外で終わる | 1 |
| `grant` の後始末 | 解除も失敗 | 手動の解除の手順を表示し、0 以外で終わる | 1 |
| `revoke` | 2 回目が 404、`permissions.list` は成功して空 | 「権限がない」で成功 | 1 |
| `revoke` | 2 回目が 404、`permissions.list` が 403・404 | 「公開が残っている可能性」で失敗。`files.get` が成功しても変わらない | 1 |
| `revoke` | 最初から `anyone` なし / 最初の一覧が 404 | `already private` で成功 / 失敗 | 1 |
| `lost-access` | `canShare` が `true` / `false` | 削除を呼ばずに止まる / 値と理由を表示する | 1 |
| `inherited` | 削除が 403、1 段下でない対象 | 値と理由を表示し、異常終了しない / 削除を呼ばずに止まる | 1 |
| `status` | 所有者が同じ・違う | 一致・不一致だけを表示する | 1 |
| `checkAnonymous` | PDF、`accounts.google.com` への移動、想定外の HTML | `public`・`private`・`unknown` | 1 |
| `assertOutsideRepo` | リポジトリの中・外、`..` を含むパス、まだないファイル | 中なら投げる | 2 |
| `assertOutsideRepo` | リポジトリの外にある、中を指す symlink | 投げる | 2 |
| `writePrivateJson` | 権限 0644 の既存ファイル | 0600 になる | 2 |
| 認可の URL | - | スコープは `gmail.compose` だけ。S256・`state`・`access_type=offline`・`consent select_account` を含み、`login_hint` を含まない | 2 |
| `authorize` の戻り | `state` が違う、コールバックの中で例外 | 交換しない / 伏せ字を通した失敗になる | 2 |
| `authorize` の照合 | 広いスコープ、期待と違う送信元 | 保存せず、失効を呼んで失敗。出力にアドレスを含まない | 2 |
| `authorize` の照合 | 大文字と小文字・前後の空白だけが違う | 一致として保存する | 2 |
| `send` の照合 | 期待と違う送信元 | 下書きを作らずに失敗 | 2 |
| `send` の正常 | get 200 → send 200 → get 404 → send 404/`notFound` → getProfile 200 | 終了コード 0 | 2 |
| `send` の 2 回目 | 200 | 不合格（1） | 2 |
| `send` の 2 回目 | 401、429、403／408、503、通信の失敗 | 判定不能（1）／結果不明（1） | 2 |
| `send` の 2 回目 | 400、404 で別の理由 | 値を示して 2 で終わる | 2 |
| `send` の 2 回目 | 404/`notFound` の後、`getProfile` が失敗 | 判定不能（1） | 2 |
| `send` の 1 回目 | 503、timeout | 送り直さず、下書きも消さず、人の確認を求める | 2 |
| `send` の 1 回目 | 400（確定した拒否） | 下書きを削除して失敗 | 2 |
| `send` の宛先 | - | 宛先は `getProfile` のアドレスと同じ。出力にアドレスを含まない | 2 |
| `send --race` | 1 つ成功、2 つ成功（ID が同じ・違う）、片方が不明 | 成功の数と ID の一致だけを表示し、送り直さない | 2 |
| `send --race` | 1 つ成功、もう 1 つが 404 `notFound` 以外 | `UNDETERMINED` を表示し、終了コード 1 | 2 |
| `revoke`（トークン） | 失効の後の更新が `invalid_grant` / 成功し続ける | ファイルを消して成功 / ファイルを残して失敗 | 2 |
| `buildRawMessage` | 日本語の件名、改行を含む件名 | 復号すると元に戻る、改行は拒否 | 2 |

### Edge Cases Checklist

- [ ] 入力が空（環境変数・ファイル）
- [ ] 知らないサブコマンド
- [ ] 通信の失敗・時間切れ
- [ ] 権限がない（403）
- [ ] 同時の変更（権限の操作が直列になっている）
- [ ] 途中で止まったときの復旧（`grant` の自動の解除、`revoke` のやり直し）
- [ ] 別の Google アカウントでの認可
- [ ] 「権限がない」と「ファイルを操作できない」の区別

---

## Validation Commands

### スライス 1

```bash
cd /home/biba/works/vivastack-invoice-agent

# 単体テストとカバレッジ
node --test --experimental-test-coverage "scripts/phase-1/*.test.js"

# Terraform（local の backend で。apply はしない）
cd infra/bootstrap
printf 'terraform {\n  backend "local" {}\n}\n' > backend_override.tf
terraform init -input=false
terraform fmt -check -recursive
terraform validate
# ダミーのアドレス。local.auto.tfvars があると、そちらが環境変数より優先される
TF_VAR_verifier_members='["user:someone@example.com"]' terraform plan -input=false -var-file=dev.tfvars
rm -rf .terraform backend_override.tf
trivy config .
cd ../..

# 文書
markdownlint-cli2 "infra/**/*.md" "docs/PRPs/**/*.md"

# git に入れてはいけないものが対象外になっている
git check-ignore infra/bootstrap/terraform.tfstate infra/bootstrap/backend_override.tf \
  infra/bootstrap/bootstrap.tfplan infra/bootstrap/.terraform/x client_secret_x.json \
  gmail-client.json gmail-token.json
git check-ignore infra/bootstrap/.terraform.lock.hcl infra/bootstrap/dev.tfvars && echo NG || echo OK

gitleaks detect --no-git -s . --redact
```

EXPECT: テストはすべて成功し、`scripts/phase-1/` の行カバレッジは 80% 以上。`plan` は `8 to add, 0 to change, 0 to destroy`。Trivy は LOW の 1 件だけ。`check-ignore` の 1 つ目は 7 行を表示し、2 つ目は `OK`。

`plan` は GCP を読むので認証が要る。認証が切れていたら、`phase-implementer` は止まらず、`validate` までの結果と「`plan` は未確認」をレポートに書いて先へ進む（T6 で必ず `plan` を行う）。

### スライス 2

```bash
cd /home/biba/works/vivastack-invoice-agent
node --test --experimental-test-coverage "scripts/phase-1/*.test.js"
markdownlint-cli2 "infra/**/*.md" "docs/PRPs/**/*.md"
yamllint slack
gitleaks detect --no-git -s . --redact
```

EXPECT: テストはすべて成功し（スライス 1 の分を含む）、`scripts/phase-1/` の行カバレッジは 80% 以上。

### スライス 3

```bash
cd /home/biba/works/vivastack-invoice-agent

# state が GCS にあり、差分がない（終了コード 0）
cd infra/bootstrap
test -f local.auto.tfvars && echo OK   # T6 で作った。なければ plan がサービスアカウントの削除を示すので、T6 の手順で作り直す
terraform plan -input=false -var-file=dev.tfvars -detailed-exitcode; echo "exit=$?"
cd ../..

# 秘密の値と個人情報の漏れ（どれも 0 件。値は表示しない）
gitleaks detect --no-git -s . --redact
(
  set -a; . "$HOME/.config/vivastack-invoice/dev/phase-1.env"; set +a
  printf '%s\n' "$DRIVE_TEST_FOLDER_ID" "$DRIVE_TEST_FILE_ID" "$DRIVE_TEST_INHERITED_FILE_ID" \
    "$GMAIL_EXPECTED_SENDER" "$(gcloud config get account)" | grep -v '^$' |
    git grep --untracked -lF -f - | wc -l
)
# OAuth のクライアントシークレット・リフレッシュトークン・クライアント ID の形
git grep --untracked -lE 'GOCSPX-[A-Za-z0-9_-]{10,}|1//[0-9A-Za-z_-]{20,}|[0-9]{6,}-[a-z0-9]{20,}\.apps\.googleusercontent\.com' | wc -l

markdownlint-cli2 "docs/PRPs/**/*.md" "AGENTS.md"
```

### 完了の後（T13）

```bash
E="$HOME/.config/vivastack-invoice/dev/phase-1.env"
node --env-file="$E" scripts/phase-1/gmail-draft-check.js refresh
node --env-file="$E" scripts/phase-1/gmail-draft-check.js revoke   # 了承を得てから
test ! -e "$HOME/.config/vivastack-invoice/dev/gmail-token.json" && echo OK
```

### Database Validation・Browser Validation

N/A。ブラウザでの確認は、T7〜T9 の人の作業である。

---

## Acceptance Criteria

PRD の Success signal と Scope に対応する。

- [ ] テスト用の PDF が、付与後はログインなしで開け、削除後は開けない（V-01〜V-04）
- [ ] 「権限がすでにない」と「共有を外された」ときの応答を区別して記録した（V-05）
- [ ] 親フォルダからの継承の動きを確かめた（V-06）
- [ ] Gmail の下書きを API で送れ、同じ下書きの 2 回目の送信は、確定した拒否で失敗する（V-09〜V-11）
- [ ] OAuth の設定（個人用のモードを使えるか、警告が出るか）を記録し、期待する送信元で認可した（V-07・V-08）
- [ ] Open Questions の [Phase 1 必須] の 3 件がすべて決まっている
- [ ] `infra/bootstrap/` が `dev` に適用され、state が GCS にあり、`plan` に差分がない
- [ ] `.gitignore` に Terraform の項目がある
- [ ] `dev` の Slack アプリがある（インストールはしない）
- [ ] V-13・V-15 は未確認のまま残し、予定日を書いた（完了は待たせない）
- [ ] Phase 3〜7 への引き継ぎをレポートに書いた

## Completion Checklist

- [ ] コード・計画・レポート・PRD に、秘密の値と個人情報がない
- [ ] スクリプトの出力に、トークン・アドレス・ファイル ID・URL（認可の URL を除く）がない
- [ ] テスト用の PDF の共有が解除されている（サブフォルダの共有も解除し、開けないことを確かめた）
- [ ] ダウンロードしたクライアントの JSON の元ファイルが、Windows 側・同期先・ごみ箱に残っていない
- [ ] NOT Building の項目に手を付けていない

## Risks

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| サービスアカウントで「全員」の権限を操作できない | M | 高（設計の見直し） | T6 の直後に T7 を行う。失敗時の分岐を上に決めた |
| 個人用のモードが `dev` のプロジェクトで使えない | H | 低 | 案 A・B を GATE 1 で先に決めておく |
| 未審査のまま In production にした OAuth の扱いを、Google が後から変える | L | 中 | V-13 で確かめる。切れても、公開の前に検知する設計（TC-FR-08-06）。案 B に移れる |
| Testing のまま認可し、7 日で切れる | M | 中 | T8 の手順で順番を固定し、V-13 で検出する |
| 別の Google アカウントで認可し、そのアカウントから送る | M | 中 | 期待する送信元と照合し、違えば保存せずに失効させる。`send` の前にも照合する |
| 判定不能の失敗を合格と取り違える | M | 高（二重送信・公開の残り） | 2 回目の送信と削除の判定を分類し、テストで固定した。Phase 5・6 に引き継ぐ |
| Phase 1 のトークンの失効に、Phase 3 の新しいトークンが巻き込まれる | M | 中 | T13 の後に認可をやり直す順番にした |
| 人の作業が 12/25 に間に合わない | M | 中 | スライス 1 を待たずに始められる作業を分けた |
| state の移行で手元の state を失う | L | 中 | GCS へ移って差分がないことを確かめてから消す。バケットはバージョニングを有効にする |
| テスト用の PDF が公開されたまま残る（V-05 の③では、サービスアカウントから解除できない時間がある） | M | 低 | 中身のない PDF を使う。`grant` は失敗したら自動で解除を試みる。T7 の 13・15 で、開けないことを確かめる |
| Phase 2 と並行して `.gitignore`・`AGENTS.md` が競合する | M | 低 | 追記は末尾に、変更は 1 か所にとどめる |
| Google の文書の内容が変わる | L | 低 | 確かめた日と URL を残した。画面の動きを優先して記録する |

## Notes

- `dev` の状態（2026-12-22、読み取りだけで確認）: プロジェクトは `ACTIVE`、ラベル 3 つあり、課金は有効。バケットとサービスアカウントはない。`drive`・`gmail`・`iam`・`iamcredentials` の API は無効。`gcloud` と ADC は認証済み。
- 手元の Terraform は 1.14.0 で、最新は 1.17.3。1.14.0 で動くことを確かめたので、更新はこのフェーズの前提にしない。
- Gemini のドキュメントは `ai.google.dev` から `aistudio.google.com/docs` に移っている（301）。Structured Outputs の説明は Interactions API（`response_format`）で書かれている。どちらの API を使うかは Phase 4 の計画で決める。
- commit のとき `security-trigger` が止めることがある。`AGENTS.md` の「注意」のとおり、`security-reviewer` のレビューの後に印を付ける。
- **信頼度: スライス 1 は 9/10、スライス 2 は 8/10、スライス 3 は 7/10**（スライス 3 は、外部のサービスの動きと、人の作業の時期に依存するため）。

---

## GATE 1 の決定（2026-12-22、ユーザーが承認）

| 項目 | 決定 | 使うタスク |
|---|---|---|
| スライス | 3 つに分ける。T6・T7 はスライス 1 のマージの直後に先行する | T6・T7 |
| 個人用モードを選べないときの OAuth | 案 A（`dev` のプロジェクトで External・In production） | T8・T12 |
| Gemini のモデル | `gemini-3.5-flash-lite`。Phase 4 の評価を通らなければ `gemini-3.8-flash` に切り替える | T11・T12 |
| `dev` の Slack アプリ | まだないので作る（インストールはしない） | T5b・T10 |
| `prod` の準備（2026-12-23） | GCP プロジェクトと Slack アプリは Phase 7 に移す。Phase 1 は `dev` だけで完了とする | T5b・T10・T12 |
| 手作業を減らす（2026-12-23） | MCP などで代われる操作は、メインのセッションが行う | T7〜T10 |
| `dev` の Gmail のトークン | 取得から 8 日後の確認まで手元のファイルに置き、その後に失効させる | T8・T13 |
| 同時送信の検証（`--race`） | 行う。テストメールは最大で計 3 通 | T9 |
| `.claude/settings.json` の `permissions.deny` | `~/.config/vivastack-invoice/**` の `Read`・`Edit` を足す（計画のレビューでは見送り、その後にユーザーが了承）。スライス 1 の PR に含める。このディレクトリのファイルは人が作る | T6〜T9・T13 |

`terraform apply`・Drive の公開・メールの送信・push は、この承認に含まない。それぞれ実行の前に了承を得る。

## 計画のレビュー

2026-12-22、`security-reviewer` 1 回。CRITICAL 0・HIGH 3・MEDIUM 6・LOW 3。`architect` は、呼ぶ条件に当たらないので呼んでいない。

| ID | 重大度 | 指摘 | 判断 | 反映 |
|---|---|---|---|---|
| P-1（H-1） | HIGH | 2 回目の削除の 404 は「権限がない」と「ファイルが見えない」の両方で起き、後者は公開が残りうる | 直す | T3 の `listAnyone`・`revoke`・`lost-access`、T7 の 9〜13、V-05、T12 の引き継ぎ（Phase 6）、テスト。**判定は `files.get` ではなく `permissions.list` に限った**（公開中のファイルは、共有を外されても読める見込みのため） |
| P-2（H-2） | HIGH | 2 回目の送信が認証切れ・流量の制限・5xx でも合格になる | 直す（404 だけを合格にする案は採らず、確定した 4xx は人が判断する） | T4 の `send` の 5〜7 と 2 つの判定表、T9、V-10・V-11、分岐の表、テスト |
| P-3（H-3） | HIGH | 別の Google アカウントで認可しても気づけない | 直す（`login_hint` は使わない） | T4 の `assertExpectedSender`・`authorize`・`send`、T5a の env、T5b、T8 の 1・5・6、V-08、テスト |
| P-4（M-1） | MEDIUM | 手元のトークンの寿命と失効の手順がない | 直す（`permissions.deny` の追加は見送り、ユーザーに別に確かめる） | T4 の `revoke`、T5b、T8 の GOTCHA、T13、V-15、スライス 3 の共通の注意、T12 の引き継ぎ（Phase 3・5）。**失効の後に Phase 3 の認可をやり直す順番**も加えた |
| P-5（M-2） | MEDIUM | クライアントの JSON の元ファイルが残る。symlink でリポジトリの中を指せる | 直す | T5a の注意、T8 の 4、T4 の `assertOutsideRepo`、Completion Checklist、テスト |
| P-6（M-3） | MEDIUM | 付与の後の失敗や中断で公開が残る。対象の取り違えを防げない | 直す | T3 の `assertTestTarget`・後始末・`inherited`、T7 の 1〜3・15、テスト。後始末は、結果が不明な付与（時間切れ）でも行う |
| P-7（M-4） | MEDIUM | 同時の 2 回の送信を確かめていない | 直す（任意の検証とし、Phase 1 は止めない） | T4 の `send --race`、T9、V-14、分岐の表、T12 の引き継ぎ（Phase 5） |
| P-8（M-5） | MEDIUM | 付与後と削除後の条件が揃っていない。検証した条件が記録されない | 直す | T3 の `status`・`grant`、T7 の 4・6・8 と VALIDATE、T12 の引き継ぎ（Phase 7） |
| P-9（M-6） | MEDIUM | 未確認のことを、確かめたように書くおそれがある | 直す | T12（Open Questions と V-12 の書き方、Phase 5 の着手時の確認）、V-12 |
| P-10（L-1） | LOW | 借用できる相手の制限、古い state の片付け、API の持ち主が決まっていない | 直す | T1 の validation と `lifecycle_rule`、T12 の引き継ぎ（Phase 3） |
| P-11（L-2） | LOW | 漏れの確認に OAuth の値の形がない | 直す（`*.env` は Phase 2 と重なるので足さない） | T1 の `.gitignore`、Validation Commands のスライス 1・3 |
| P-12（L-3） | LOW | コールバックと `execFileSync` の例外が伏せ字を通らない | 直す | T2 の `safeMessage`、T4 の GOTCHA、テスト |

大きさ：反映で約 930 行になったので、2 スライスから 3 スライスに分け直した（「スライス」の節）。
