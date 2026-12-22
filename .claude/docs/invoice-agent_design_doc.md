# Design Doc: 請求書送信エージェント（`@viva-worker` / `vivastack-invoice`）

- **プロジェクト名**: `vivastack-invoice`
- **オーナー**: `vivastack`
- **環境**: `dev` / `prod`（GCP 2 プロジェクト完全分離・`asia-northeast1` 東京リージョン統一）

---

## 1. システムアーキテクチャ

### 1.1 全体構成
```text
[Slack Free (@viva-worker)]
   │  Events API (app_mention) / Interactivity (approve / reject)
   ▼
[Cloud Run Service: vivastack-invoice-{env}-app]  ◄──(OIDC検証)── [Cloud Scheduler (毎日 0:00 JST)]
   │  ① 3秒以内200 OK返却のため非同期投入
   ├──► [Cloud Tasks Queue] ──(OIDC検証)──► [Cloud Run /internal/tasks/*]
   ├──► [Firestore (Native)]         : 承認リクエスト状態管理・排他ロック・72h失効管理
   ├──► [Secret Manager]             : Slack / Gemini / Resend 秘匿情報
   ├──► [Gemini Developer API]       : 自然言語から取引先・対象月を構造化抽出
   ├──► [Google Drive / Sheets API]  : サービスアカウント経由（個人アカウントから編集者共有）
   └──► [Resend API]                 : From: billing@vivagain.jp (dev: dev-mail.vivagain.jp)
                                       └─ DNS (SPF/DKIM/DMARC) & Email Routing は Cloudflare 管理
```

### 1.2 採用 Tech Stack

| 領域 | 技術選定 | 用途・選定理由 |
| :--- | :--- | :--- |
| **Runtime / PM** | Node.js 26 LTS / `pnpm` | 長期サポート・高速な依存解決とマルチステージビルドキャッシュ |
| **Slack / HTTP** | `@slack/bolt` (`ExpressReceiver`) | Slack イベント受付と `/internal/*` 内部ルートを 1 サービスに統合 |
| **LLM** | `@google/genai` (Flash 系安定版) | Gemini Developer API の Structured Outputs で厳密な JSON 抽出 |
| **Validation** | `Zod` | Gemini 出力・環境変数・スプレッドシート行の型検証を統一 |
| **Google / GCP** | `googleapis`, `@google-cloud/firestore`, `@google-cloud/tasks` | Drive 共有操作・Sheets 読み書き・排他ロック・非同期キュー |
| **Mail** | `resend` | `EmailSender` インターフェース配下に隠蔽（将来の差し替え容易性） |
| **Logger** | `pino` | Cloud Logging 互換の構造化 JSON ログ出力 |
| **Build / Dev** | `tsup` + `tsc --noEmit` / `tsx` | 高速 ESM バンドル（`prompts/*.yaml` 同梱）と厳密な型チェック |
| **Lint / Test** | `Biome` / `Vitest` | 高速 Lint/Format とロールバック・排他制御のユニットテスト |
| **Prompt / Eval** | Git 内 YAML 管理 + `promptfoo` | プロンプトのバージョン管理と PR 時デグレ自動検知 |
| **IaC / CI・CD** | Terraform (`google` + `cloudflare`) / GitHub Actions (WIF) | インフラ・DNS・ラベルのコード管理と鍵なしデプロイ |

---

## 2. コンポーネント・エンドポイント設計

Cloud Run は **1 サービス統合構成（案 A）** とし、Slack 公開エンドポイントと内部エンドポイントを明確に分離する。

| パス | 呼び出し元 | 認証・保護方式 | 役割 |
| :--- | :--- | :--- | :--- |
| `POST /slack/events` | Slack | Slack Signing Secret 署名検証 ＋ `X-Slack-Retry-Num` 無視 ＋ 許可チャンネル ID 検証 | メンション受信後、即座に Cloud Tasks へ積んで `200 OK` 返却 |
| `POST /slack/interactions` | Slack | Slack Signing Secret 署名検証 ＋ 許可チャンネル ID 検証 | 承認／拒否ボタン押下を受付。Firestore トランザクション実行後、承認時は Cloud Tasks へ送信タスクを積んで `200 OK` 返却 |
| `POST /internal/tasks/prepare` | Cloud Tasks | Google 署名 OIDC トークン検証（`aud` ＋ 専用 SA 一致） | Gemini 意図抽出 → マスタ照合 → Drive 検索 → 重複確認 → Firestore 作成 → Slack スレッドへプレビュー投稿 |
| `POST /internal/tasks/send` | Cloud Tasks | 同上 | Drive 一括公開 → Resend 送信 → 失敗時一括ロールバック → Sheets ログ記録 → Slack スレッド更新 |
| `POST /internal/cron/revoke` | Cloud Scheduler | Google 署名 OIDC トークン検証（`aud` ＋ Scheduler 用 SA 一致） | 毎日 0:00 JST 起動。期限切れの `PUBLIC` ファイルを「制限付き」へ解除し Sheets 更新。エラー時 Slack アラート |
| `GET /healthz` | Cloud Run | なし | ヘルスチェック |

---

## 3. シーケンス・状態遷移設計

### 3.1 承認リクエスト状態遷移（Firestore: `approval_requests/{request_id}`）
- `PENDING` → `PROCESSING`（承認ボタン押下時のトランザクションで排他ロック）
  - `PROCESSING` → `SENT`（Drive 公開・Resend 送信成功）
  - `PROCESSING` → `FAILED`（失敗・ロールバック完了）
- `PENDING` → `REJECTED`（拒否ボタン押下時）
- `PENDING` → `EXPIRED`（`created_at` から **72 時間** 経過後にボタン押下された場合、または参照時に失効判定）

### 3.2 送信実行と一括ロールバック（`/internal/tasks/send`）
1. Firestore の状態が `PROCESSING` であることを確認する。
2. `dev` 環境ガードチェック: `ALLOWED_RECIPIENT_DOMAINS` が設定されている場合、`To` / `CC` / `BCC` の全ドメインを検証し、許可外が含まれていれば即座にエラー終了する（Drive 権限は触らない）。
3. 対象ファイル配列（N 件）を順番に Drive API で `type: "anyone", role: "reader"` を付与し、付与に成功した `{ fileId, permissionId }` を配列 `granted[]` に記録する。
4. 全件の共有付与が成功したら、Resend API で 1 通のメールを送信する（`From`, `To`, `CC`, `BCC`）。
5. **異常系ロールバック**: 手順 3 の途中または手順 4 で例外が発生した場合、`granted[]` に記録済みの全ファイルに対して `permissions.delete` を実行して「制限付き」へ戻す。ロールバック自体も失敗した場合は重大アラートとして Slack へ通知する。
6. 成功時: `send_logs` に 1 ファイル＝1 行で記録（共通の `request_id` と `resend_email_id` を付与）し、Firestore を `SENT` に更新、Slack スレッドのメッセージを「✅ 送信完了」へ書き換える。

### 3.3 日次共有解除バッチ（`/internal/cron/revoke`）
- **起動時刻**: 毎日 0:00 JST（`0 0 * * *`, `Asia/Tokyo`）
- **有効期限の境界**: 送信日（JST）＋ 7 日目の 23:59 まで有効。
  - 例: `2026-12-01 15:00` 送信 → `share_expires_at = 2026-12-08` → `2026-12-09 00:00` のバッチ（`share_expires_at < 実行日(JST)`）で解除。
- **処理**: `send_logs` から `share_status == "PUBLIC"` かつ `share_expires_at < todayJst` の行を抽出し、対象ファイルの `anyone` 権限を削除して `share_status = "REVOKED"`, `revoked_at` を更新する。
- **エラー処理**: `403` / `404`（アーカイブ移動済み等）や API エラー時は `share_status = "REVOKE_FAILED"` として記録し、Slack 許可チャンネルへ直投稿でアラート通知する（正常時はデフォルト無通知、環境変数でサマリー通知へ切替可能）。

---

## 4. データ設計

### 4.1 Google スプレッドシート（1 ファイル・2 タブ構成）

#### タブ 1: `customers`（顧客マスタ）

| 列名 | 型 | 必須 | 説明 | 例 |
| :--- | :--- | :--- | :--- | :--- |
| `customer_id` | string | ○ | 一意の顧客コード（Drive 命名の請求先コードと一致） | `CLS` |
| `company_name` | string | ○ | 正式社名（メール宛名・本文に使用） | `株式会社CLS` |
| `aliases` | string | - | 表記揺れ吸収用（カンマ区切り） | `CLS,シーエルエス,CLS様` |
| `contact_name` | string | - | 担当者名（空なら「経理ご担当者様」） | `山田 太郎` |
| `to_emails` | string | ○ | 宛先（カンマ区切り） | `accounting@example.com` |
| `cc_emails` | string | - | CC（カンマ区切り） | `sales@example.com` |
| `is_active` | boolean | ○ | 有効フラグ（`TRUE` / `FALSE`） | `TRUE` |

#### タブ 2: `send_logs`（送信・共有・承認ログ：1 ファイル＝1 行）

| 列名 | 型 | 説明 |
| :--- | :--- | :--- |
| `request_id` | string | リクエスト ID（まとめ送信時は複数行で共通） |
| `target_month` | string | 対象年月（`YYYY-MM`） |
| `customer_id` | string | 顧客コード |
| `company_name` | string | 正式社名 |
| `drive_file_id` | string | Google Drive ファイル ID |
| `file_name` | string | PDF ファイル名（例: `VG26-0731-01_CLS.pdf`） |
| `to_emails` | string | 送信時点の To スナップショット |
| `cc_emails` | string | 送信時点の CC スナップショット |
| `requested_by` | string | Slack 申請者（`Uxxxx (表示名)`） |
| `approved_by` | string | Slack 承認者（`Uxxxx (表示名)`） |
| `send_status` | enum | `APPROVED_SENT` / `REJECTED` / `FAILED` / `EXPIRED` |
| `sent_at` | string | 送信日時（ISO 8601 JST） |
| `share_status` | enum | `PRIVATE` / `PUBLIC` / `REVOKED` / `REVOKE_FAILED` |
| `share_expires_at` | string | 共有有効期限日（`YYYY-MM-DD`、送信日＋7日） |
| `revoked_at` | string | 実際に制限付きへ戻した日時（ISO 8601 JST） |
| `resend_email_id` | string | Resend 返却メッセージ ID |
| `note` | string | 再送フラグ・エラー詳細など |

### 4.2 Firestore（`approval_requests/{request_id}`）
- `requestId`, `channelId`, `threadTs`, `previewMessageTs`
- `requestedBy`, `approvedBy`, `status` (`PENDING` | `PROCESSING` | `SENT` | `REJECTED` | `FAILED` | `EXPIRED`)
- `customer` (スナップショット), `targetMonth`, `files[]` (`{ fileId, fileName, webViewLink, alreadySent, lastSentAt }`)
- `createdAt`, `expiresAt` (`createdAt + 72h`), `updatedAt`

---

## 5. プロンプト管理・評価設計

### 5.1 プロンプト定義（`app/prompts/extract-invoice-request.yaml`）
- システムプロンプト、モデル名、`temperature: 0`、Few-shot 例を YAML で一元管理する。
- 実行時に現在日時（JST）を注入し、年未指定＋未来月→前年、月未指定→当月のルールを適用する。

### 5.2 Structured Outputs スキーマ（Zod）
```ts
const InvoiceRequestSchema = z.object({
  intent: z.enum(["send_invoice", "unknown"]),
  customerQuery: z.string().nullable(), // 例: "CLS", "シーエルエス"
  targetYear: z.number().int().nullable(), // 例: 2026
  targetMonth: z.number().int().min(1).max(12).nullable(), // 例: 10
  reason: z.string(), // 抽出根拠（デバッグ用）
});
```

### 5.3 自動評価（`promptfoo`）
- `app/evals/extract-invoice-request.yaml` に 20〜30 件のテストケース（月指定あり・月指定なし・年跨ぎ・表記揺れ・会社名漏れ・雑談）を定義。
- GitHub Actions 上で `app/prompts/**` または `app/evals/**` が変更された PR のみ自動実行し、抽出精度のデグレを防止する。

---

## 6. Google Drive 検索仕様

- **ルートフォルダ**: 環境変数 `DRIVE_INVOICE_FOLDER_ID`（`VivaGain > 08_経理関連 > 請求書（発行）` の ID）。
- **検索クエリ**: フォルダ直下かつ `mimeType = 'application/pdf'` かつ `trashed = false` のファイル一覧を取得。
- **厳密フィルタ（アプリ層）**:
  - 対象年月の下 2 桁 `YY`、2 桁月 `MM`、顧客コード `customer_id` を用い、正規表現 `^VG{YY}-{MM}\d{2}-\d+_{customer_id}\.pdf$`（`i` フラグ）で一致する全件を抽出。
  - ファイル名昇順（採番昇順）にソートして全件を対象とする。

---

## 7. インフラ・IaC・ラベル設計（Terraform）

### 7.1 環境分離と Bootstrap 境界

| 層 | `dev` | `prod` |
| :--- | :--- | :--- |
| **GCP プロジェクト** | `vivastack-invoice-dev`（仮） | `vivastack-invoice-prod`（仮） |
| **リージョン** | `asia-northeast1` | `asia-northeast1` |
| **Slack WS / App** | 開発用フリー WS（`@viva-worker-dev`） | 本番フリー WS（`@viva-worker`） |
| **Drive / Sheets** | テスト用フォルダ＆シート | 本番フォルダ＆シート |
| **送信ドメイン** | `dev-mail.vivagain.jp` | `vivagain.jp` |
| **送信ガード** | `ALLOWED_RECIPIENT_DOMAINS=vivagain.jp` | 未設定（制限なし） |

- **初回手動（Bootstrap）**: GCP 2 プロジェクト作成、請求先紐づけ、`tfstate` 用 GCS バケット作成、プロジェクトラベル付与、Secret Manager への秘密値登録、Drive フォルダ・シートのサービスアカウント共有、Cloudflare Email Routing 転送先初回認証。
- **Terraform 管理**: GCP API 有効化、サービスアカウント（アプリ実行用 / Scheduler 用 / GitHub Actions デプロイ用）、最小権限 IAM、Workload Identity Federation、Cloud Run、Cloud Tasks、Cloud Scheduler、Firestore、Artifact Registry、Secret Manager（リソース本体のみ）、Cloudflare DNS（Resend SPF/DKIM/DMARC）および Email Routing ルール。

### 7.2 GCP 必須ラベル強制
Terraform `google` プロバイダの `default_labels` で全対応リソースへ自動付与する。
```hcl
default_labels = {
  owner       = "vivastack"
  project     = "vivastack-invoice"
  environment = var.environment # "dev" or "prod"
}
```
※ Labels 非対応リソース（Cloud Tasks / Cloud Scheduler / Service Account / Firestore 等）は、命名規則 `vivastack-invoice-{env}-*` およびプロジェクト本体のラベルで管理する。

---

## 8. CI/CD 設計（GitHub Free Private 対応）

GitHub Free（Private）では Environments・Branch Protection が使えないため、以下の設計で安全性を担保する。

- **Secrets / Variables 分離**: Repository Secrets に `DEV_*` / `PROD_*` プレフィックスを付与して分離。
- **GCP WIF 側での物理ブランチ制限**:
  - `dev` プロジェクトの WIF 属性条件: 対象リポジトリの PR または `refs/heads/develop` のみ許可。
  - `prod` プロジェクトの WIF 属性条件: 対象リポジトリの `refs/heads/main`（または `refs/tags/v*`）のみ許可。
- **ワークフロー構成**:
  - **PR 時（`ci.yml`）**: `paths` フィルタ＋`concurrency` 自動キャンセル有効。`Biome` → `tsc --noEmit` → `Vitest` →（`prompts/` 変更時のみ `promptfoo`）→ `terraform plan`。
  - **`develop` マージ時（`deploy-dev.yml`）**: Docker Build & Push → Cloud Run `dev` 自動デプロイ。
  - **本番デプロイ（`deploy-prod.yml`）**: `main`（または `v*` タグ）から **`workflow_dispatch` 手動実行**（入力確認 `confirm: "prod"` 必須）。
- **無料枠節約**: Artifact 保持期限は `retention-days: 3` に短縮。

---

## 9. リポジトリ構成（モノレポ）

```text
vivastack-invoice/
├── docs/
│   ├── PRD.md
│   └── DESIGN.md
├── app/
│   ├── src/
│   │   ├── index.ts                 # エントリポイント（Slack Bolt + 内部ルート）
│   │   ├── config/                  # Zod 環境変数バリデーション
│   │   ├── handlers/                # Slack イベント・インタラクション・内部タスク・Cron
│   │   ├── services/                # Gemini / Drive / Sheets / Firestore / EmailSender
│   │   └── utils/                   # 日付(JST)・正規表現・OIDC検証・ロガー
│   ├── prompts/
│   │   └── extract-invoice-request.yaml
│   ├── evals/
│   │   └── extract-invoice-request.yaml
│   ├── tests/
│   ├── Dockerfile
│   ├── biome.json
│   ├── package.json
│   └── tsconfig.json
├── infra/
│   ├── modules/
│   │   ├── gcp-app/                 # Cloud Run / Tasks / Scheduler / Firestore / IAM / WIF
│   │   └── cloudflare-mail/         # Resend DNS / Email Routing
│   └── envs/
│       ├── dev/
│       └── prod/
├── slack/
│   ├── manifest.dev.yaml
│   └── manifest.prod.yaml
└── .github/
    └── workflows/
        ├── ci.yml
        ├── deploy-dev.yml
        └── deploy-prod.yml
```
