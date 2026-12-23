# Plan: Phase 2 アプリの土台と CI

## Summary

`app/` に、起動時の設定の検証・安全なログ・JST の日付処理・`/healthz` だけを持つ小さなサーバーを作り、PR ごとに静的検査・型検査・テスト・イメージのビルドを行う `ci.yml` を加える。既存のフックとスクリプトのテストも同じ CI で動かす。外部のサービス（Slack・Google）にはつながない。

## User Story

As a 請求書送信エージェントの開発者,
I want 以後のすべての PR が同じ検査を通り、設定もれのあるアプリは起動しないようにしたい,
So that 誤送信や情報の漏れにつながる誤りを、マージとデプロイの前に見つけられる.

## Problem → Solution

アプリのコードも、テストを動かす CI もない → `app/` の土台があり、PR で検査が自動で動く。Phase 3（デプロイ）と Phase 4（機能）が、この上に作り始められる。

## Metadata

- **Complexity**: Medium（新しいコードは小さい。外部への接続はない）
- **Source PRD**: `docs/PRPs/prds/vivastack-invoice.prd.md`
- **PRD Phase**: 2「アプリの土台と CI」
- **Estimated Files**: 27（本番コード 16、ロックファイル 1、テスト 7、文書 3）
- **対象の要件**: NFR-05、NFR-06、起動時の設定の検証（TC-FR-05-10・TC-FR-07-05・TC-NFR-02-03）

### 対象のテストケースと、このフェーズで確かめる範囲

| ID | このフェーズ | 残り |
|---|---|---|
| TC-FR-05-10 | 「設定が空 → 起動時に失敗する」 | 「`VS` だけなら `VG` は対象にならない」は検索を作る Phase 4 |
| TC-FR-07-05 | すべて | - |
| TC-NFR-02-03 | すべて | - |
| TC-NFR-05-01 | 手元で、型エラー・テストの失敗・行カバレッジ不足のそれぞれで、CI と同じコマンドが失敗することを確かめる | PRD の文面どおり、PR を作った後に、メインのセッションが捨ての PR でも CI の失敗を確かめて閉じる（GATE 1 の 6 で B に決定。phase-implementer は行わない） |
| TC-NFR-06-01 | ログの仕組みだけ（許可した項目しか出ない、外部 API の形のエラーから値を除く）。テスト名は `NFR-06:` とし、`TC-NFR-06-01` を名乗らない | 依頼から送信・解除までのログは Phase 4〜6 |

---

## UX Design

N/A（利用者から見える変更はない）。開発者から見える変更は次のとおり。

| Touchpoint | Before | After | Notes |
|---|---|---|---|
| PR | 検査が動かない | `App checks` と `Hook and script tests` が動く | GitHub Free の private では、失敗してもマージのボタンは止まらない。人が結果を見る |
| 手元の検査 | フックのテストだけ | `cd app && pnpm check` で、静的検査・型検査・カバレッジ付きテスト | |

---

## Mandatory Reading

| Priority | File | Lines | Why |
|---|---|---|---|
| P0 | `docs/PRPs/prds/vivastack-invoice.prd.md` | 323-328 | Phase 2 の Goal・Scope・Success signal |
| P0 | `docs/PRPs/prds/vivastack-invoice.prd.md` | 171-180 | NFR-01〜06。ログに出してはいけないもの |
| P0 | `docs/PRPs/prds/vivastack-invoice.prd.md` | 209, 219, 247 | TC-FR-05-10・TC-FR-07-05・TC-NFR-02-03 |
| P1 | `.claude/docs/invoice-agent_design_doc.md` | 194-248 | CI の構成とリポジトリの構成（`develop`・Cloudflare・Resend は PRD で廃止） |
| P1 | `scripts/phase-1/common.js` | 1-40 | エラーから値を除く、既存の考え方 |
| P1 | `.claude/hooks/scripts/config-protection.js` | 1-32 | `biome.json` の作成が止まる理由 |
| P2 | `.github/workflows/delete-merged-branch.yml` | 1-20 | 既存のワークフローの書き方（`---`・`"on"`・`permissions`） |
| P2 | `AGENTS.md` | 7, 25, 47-61 | 直す箇所 |

## External Documentation

確かめた日は 2026-12-23。

| Topic | Source | Key Takeaway |
|---|---|---|
| Cloud Run の予約パス | <https://docs.cloud.google.com/run/docs/known-issues> | 末尾が `z` のパスの一部は使えない。`/healthz` は外からの URL では 404 になりうる。ヘルスチェックの probe への影響は書かれていない（Phase 3 で確かめる） |
| 構造化ログ | <https://docs.cloud.google.com/logging/docs/structured-logging> | 標準出力の 1 行の JSON は `jsonPayload` になり、`severity`・`message`・`time` は特別に扱われる |
| tsup | <https://github.com/egoist/tsup> | README に、保守されていないので `tsdown` を勧めると書かれている |
| Slack Bolt 5.2.1 | npm の型定義 `ExpressReceiver.d.ts` | `ExpressReceiver` は既存の Express の `app` を受け取れる。Express 5 に依存する |

### 手元の試作で確かめたこと

下のコードは、リポジトリの外に試作して動かしたものである（Node.js 26.13.1、pnpm 12.30.1）。`pnpm check` は 107 件すべて成功し、行カバレッジは 84.74% だった（計画のレビューの反映の後）。

- Node.js 26 は、TypeScript のファイルをそのまま実行できる。警告は出ない。`Temporal` も使える。
- `node:26-slim` には pnpm も corepack も入っていない。
- pnpm 12 は公開直後の版を避ける。Biome は最新の 2.6.12 でなく 2.6.11 が入った。
- イメージは 264MB。設定なしでは終了コード 1、設定ありでは `/healthz` が 200 を返し、`docker stop` は 0.4 秒で終わる。
- 不正な URL のエラー（router 2.3.0）は、`URIError` に `status: 400` を付けたもので、`expose` も `type` もない。body-parser のエラーには両方ある。外部の API のエラーを模した `status: 403` のエラーには、どちらもない。
- gitleaks 8.30.1 で、この repo の履歴（20 commits）と、試作・この計画を足したファイル全体を調べ、検出は 0 件だった。偽のトークンを置くと終了コード 1 になる。
- 既存のフック・スクリプトのテストは、`node:26-slim` に git と gitleaks を入れた環境で、detached HEAD でも全部通る。gitleaks がないと `.codex/hooks/run.test.js` の 1 件が失敗する。
- `scripts/` を消した後も、`node --test … "scripts/**/*.test.js"` は成功する（Phase 1 の T13 で `scripts/phase-1/` を消しても CI は壊れない）。

---

## Patterns to Mirror

### NAMING_CONVENTION

ファイル名は kebab-case（`scripts/phase-1/drive-share-check.js`）、関数と変数は camelCase、型とクラスは PascalCase、固定の値は UPPER_SNAKE_CASE。引用符は一重、字下げは空白 2 つ（`.prettierrc`）。

### ERROR_HANDLING・LOGGING_PATTERN

```js
// SOURCE: scripts/phase-1/common.js:3-9, 30-37
// Error messages never carry URLs, IDs, addresses or response bodies:
// Google error bodies and child-process errors can hold secrets (NFR-06).
const REASON_PATTERN = /^[\w.-]{1,64}$/;
return typeof candidate === 'string' && REASON_PATTERN.test(candidate) ? candidate : 'unknown';
```

同じ考え方で、エラーは「出してよい形の値だけを写す」。消したい値を探して消す方法には頼らない。

### REPOSITORY_PATTERN・SERVICE_PATTERN

N/A（データの読み書きも外部のサービスも、このフェーズにはない）。

### TEST_STRUCTURE

テスト名は、条件と期待する結果を英語で書く（`.claude/hooks/tests/`・`scripts/phase-1/` と同じ）。要件に対応するテストは、名前の先頭に ID を付ける。`app/` では Vitest を使い、`app/tests/` に `src/` と同じ構成で置く。

---

## Strategic Design

- **Approach**: 入口（`index.ts`）→ 設定の検証 → Express の `createApp` → コンテナ → CI までを、1 本でつなぐ。各部品は小さなファイルに分ける。
- **決めたことと理由**:

| # | 決定 | 理由 | 採らなかった案 |
|---|---|---|---|
| D1 | ビルドの工程を置かず、Node.js 26 で TypeScript を直接動かす。「ビルド」の検査は Docker イメージのビルドと起動で行う | 設計書の `tsup` は保守されていない。`tsx` も要らなくなり、依存とずれる場所が減る | `tsdown`（tsup の後継）。まとめたファイルが必要になれば、後から足せる |
| D2 | `express` を直接使い、Slack Bolt は Phase 4 で足す | Bolt を動かすにはトークンが要り、「外部のサービスに依存しない」と合わない。`ExpressReceiver` は `createApp` の `addRoutes` の中で同じ `app` に付けられる | Bolt を先に入れて、使わない設定を必須にする |
| D3 | 設定は、このフェーズで検証できる 5 つだけ（`APP_ENV`・`APPROVER_USER_IDS`・`ALLOWED_RECIPIENT_EMAILS`・`INVOICE_FILE_PREFIXES`・`PORT`） | ほかの変数は、使うフェーズで、使うコードと一緒に足す | 全変数を先に並べる |
| D4 | `INVOICE_FILE_PREFIXES` は、未設定でも空でも起動しない。`VS,VG` は `.env.example` と Phase 3 の Terraform に書き、コードの既定値にしない | 「設定が空 → 起動時に失敗」に合わせる。設定もれに気付ける | 未設定なら `VS,VG` で動かす |
| D5 | `prod` で許可リストが空なら制限なし、値があれば `prod` でも制限する。結果は `unrestricted` か `allowlist` の型で表す | 空の配列を「制限なし」と読み違える誤りを、型で防ぐ。`prod` の試験運用でも使える | 空の配列や `null` で表す |
| D6 | ログは、出してよい項目の一覧にあるものだけを出す。エラーの `message` は出さない | 自由な文字列を渡せると、宛先や依頼文が混ざる（NFR-06） | pino の `redact`（決めた場所しか消せず、`message` の中の値は残る） |
| D7 | CI に、既存のフック・スクリプトのテストも入れる | PRD の Goal は「すべての PR が同じ検査を通る」。`AGENTS.md` も CI ができるまで手元で動かすとしている。約 10 秒で終わる | アプリだけを検査する |
| D8 | `paths` で絞らず、すべての PR で全部のジョブを動かす | D7 と同じ。設計書 8 の `paths` フィルタより PRD の Goal を優先する。ジョブは 2 つで、月 2,000 分の枠に収まる見込み | `paths` で絞る |

---

## Files to Change

| File | Action | Justification |
|---|---|---|
| `.gitignore` | UPDATE | `.env`・鍵・証明書を対象外にする |
| `.yamllint` | UPDATE | 生成物（`app/pnpm-lock.yaml`・`node_modules/`）を除く。除かないと `yamllint .` に 428 件のエラーが出る |
| `app/package.json` | CREATE | 依存とコマンド |
| `app/pnpm-lock.yaml` | CREATE | `pnpm install` が作る。commit する |
| `app/tsconfig.json`・`app/biome.json`・`app/vitest.config.ts` | CREATE | 型検査・静的検査・カバレッジ 80% |
| `app/.env.example` | CREATE | 設定の例 |
| `app/src/config/env.ts` | CREATE | 起動時の設定の検証 |
| `app/src/utils/sanitize.ts`・`app/src/utils/logger.ts` | CREATE | 安全なログ |
| `app/src/utils/jst-date.ts` | CREATE | JST の日付処理 |
| `app/src/app.ts`・`app/src/index.ts` | CREATE | `/healthz`・エラー処理・起動と終了 |
| `app/Dockerfile`・`app/.dockerignore` | CREATE | Cloud Run 用のイメージ |
| `.github/workflows/ci.yml` | CREATE | PR の検査、秘密の値の検査 |
| `app/tests/` の 7 ファイル | CREATE | `helpers.ts`・`app.test.ts`・`startup.test.ts`・`config/env.test.ts`・`utils/{logger,sanitize,jst-date}.test.ts` |
| `AGENTS.md` | UPDATE | 「アプリのソースはなく」と「CI はまだない」の説明、`app/` のコマンド |
| `docs/PRPs/prds/vivastack-invoice.prd.md` | UPDATE | Phase 2 の行の Status・PR だけ |
| `docs/PRPs/reports/phase-2-app-foundation-report.md` | CREATE | 実装の記録 |

### Phase 1 の残りとの重なり

Phase 1 のスライス 2 は `scripts/phase-1/`・`slack/`・`infra/README.md`、スライス 3 は PRD と `AGENTS.md` の環境の表を変える。このフェーズは `infra/`・`scripts/`・`slack/` に触れない。

- `AGENTS.md` は、7 行目・25 行目・「コマンド」の節だけを変える。環境の表には触れない。
- PRD は Phase 2 の行だけを変える。Phase 1 の行と隣り合うので、git の競合が起きうる。起きたら、それぞれの行の新しい方を残す。
- D1・D2・D8 は設計書からの変更に当たるが、PRD の「元の文書からの変更」の表はスライス 3 も書き足すので、このフェーズでは変えない。Phase 3 の着手のときに足す。

## NOT Building

- Slack Bolt と `/slack/*`・`/internal/*`、署名と OIDC の検証（Phase 4 以降）
- Gemini・Drive・Sheets・Firestore・Gmail のクライアント、`services/`・`prompts/`・`evals/`・promptfoo
- Slack・Google などの秘密の値の環境変数、共有期間の設定値
- 期限の計算と判定の規則（FR-10）、対象年月を決める規則（FR-03）。ここでは日付の部品だけを作る
- デプロイ、`deploy-*.yml`、CI での `terraform plan`（鍵なし認証が要るので Phase 3）
- CI での markdownlint・yamllint、`main` への push での CI（必要なら Phase 3 で決める）
- `pnpm audit`・Dependabot（更新の仕組みは運用とまとめて決める）
- フック（`.claude/hooks/`）の変更

---

## スライス

上限: 本番コード 600 行・15 ファイル（1 スライスあたり）

| # | タスク | 内容 | 見込み（本番コード） | ブランチ | Status | PR |
|---|---|---|---|---|---|---|
| 1 | 1, 2, 3, 4, 5, 6, 7, 8 | 設定を検証して起動し、`/healthz` に答えるコンテナと、PR の検査 | 約 557 行・16 ファイル（ほかに `pnpm-lock.yaml` 約 2,000 行） | `feat/phase-2` | complete | #5 |

- 内訳：`src/` 約 340 行、`ci.yml` 93 行、設定ファイル・`Dockerfile`・`.gitignore` など約 124 行。
- ファイルは目安の 15 を 1 つ超える。4〜20 行の設定ファイルが 9 つあり、分けると CI かアプリのどちらかが単独で確かめられなくなるため、分けない。
- `pnpm-lock.yaml` は生成物なので、大きさに数えない。`slices.md` の測るコマンドは除かないので、`':(exclude,glob)**/pnpm-lock.yaml'` を足して測る。
- 開発環境はまだない（Phase 3）ので、受入スライスは作らない。PR の上で CI が動くことが、受入の確認になる。

---

## Step-by-Step Tasks

各タスクは、テストを先に書いて失敗を確かめてから実装する。

### Task 1: `app/` の骨組み

- **ACTION**: 設定ファイルを作り、依存を入れる。
- **IMPLEMENT**:

`.gitignore` の `# logs` の節と `# Node.js` の節の間に足す（末尾は Phase 1 が Terraform と OAuth の行を足した場所なので避ける）。

```gitignore
# Environment variables, keys and certificates
.env
.env.*
!.env.example
*.pem
*.key
*.p12
*.pfx
*service-account*.json
*credentials*.json
```

`.yamllint` の末尾に足す。

```yaml

ignore:
  - node_modules/
  - pnpm-lock.yaml
```

`app/package.json`（`pnpm install` で `pnpm-lock.yaml` を作る）

```json
{
  "name": "vivastack-invoice-app",
  "version": "0.0.0",
  "private": true,
  "type": "module",
  "packageManager": "pnpm@12.30.1",
  "engines": {
    "node": ">=26"
  },
  "scripts": {
    "dev": "node --watch --env-file=.env src/index.ts",
    "start": "node src/index.ts",
    "lint": "biome ci .",
    "format": "biome check --write .",
    "typecheck": "tsc --noEmit",
    "test": "vitest run",
    "test:coverage": "vitest run --coverage",
    "check": "pnpm lint && pnpm typecheck && pnpm test:coverage"
  },
  "dependencies": {
    "express": "^5.3.0",
    "pino": "^10.4.0",
    "zod": "^4.6.7"
  },
  "devDependencies": {
    "@biomejs/biome": "^2.6.11",
    "@types/express": "^5.0.6",
    "@types/node": "^26.6.12",
    "@vitest/coverage-v8": "^5.1.2",
    "typescript": "^7.1.2",
    "vitest": "^5.1.2"
  }
}
```

`app/tsconfig.json`

```json
{
  "compilerOptions": {
    "target": "esnext",
    "lib": ["esnext"],
    "module": "nodenext",
    "types": ["node"],
    "noEmit": true,
    "strict": true,
    "noUncheckedIndexedAccess": true,
    "exactOptionalPropertyTypes": true,
    "noUnusedLocals": true,
    "noUnusedParameters": true,
    "noImplicitReturns": true,
    "erasableSyntaxOnly": true,
    "verbatimModuleSyntax": true,
    "allowImportingTsExtensions": true,
    "skipLibCheck": true
  },
  "include": ["src", "tests", "vitest.config.ts"]
}
```

`app/biome.json`

```json
{
  "$schema": "./node_modules/@biomejs/biome/configuration_schema.json",
  "files": { "includes": ["**", "!coverage"] },
  "formatter": { "indentStyle": "space", "indentWidth": 2, "lineWidth": 120 },
  "javascript": {
    "formatter": { "quoteStyle": "single", "trailingCommas": "none", "arrowParentheses": "asNeeded" }
  },
  "linter": {
    "rules": {
      "suspicious": { "noConsole": "error", "noExplicitAny": "error" }
    }
  }
}
```

`app/vitest.config.ts`

```ts
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      thresholds: { lines: 80 }
    }
  }
});
```

`app/.env.example`

```bash
# 手元で動かすときの設定の例。.env に写して使う（.env は git に入れない）

# dev か prod
APP_ENV=dev
# 承認できる Slack のユーザー ID（コンマ区切り）。全員に認めるときは *
APPROVER_USER_IDS=U0000001
# 送ってよい宛先（コンマ区切り）。prod 以外では必須。prod で空なら制限しない
ALLOWED_RECIPIENT_EMAILS=allowed@example.com
# 請求書のファイル名の先頭に認める値（コンマ区切り）
INVOICE_FILE_PREFIXES=VS,VG
# 待ち受けるポート（省略すると 8080）
# PORT=8080
```

- **MIRROR**: NAMING_CONVENTION
- **IMPORTS**: なし
- **GOTCHA**:
  - **`biome.json` の作成は、フック `config-protection` が止める。**GATE 1 で決めた方法（「GATE 1 で確かめること」の 1）で作る。Bash で書いてフックを避けない。止められたら、作業を止めて報告する。
  - `.gitignore` は `lib/`・`env/`・`var/`・`build/`・`dist/`・`parts/` を無視する。`app/` の中でこれらの名前のディレクトリを作らない。`src/config/env.ts` はファイルなので対象にならない。
  - `erasableSyntaxOnly` を外さない。`enum`・`namespace`・コンストラクターの引数プロパティは、Node.js が直接実行できない。import には拡張子 `.ts` を付ける。
  - `noConsole` は NFR-06 のための規則である。ログは必ず `logger` を通す。
- **VALIDATE**: `cd app && pnpm install --frozen-lockfile` が成功する。`git check-ignore app/.env app/.env.local` が 2 行を返し、`git check-ignore app/.env.example app/src/config/env.ts` は何も返さない。`git ls-files | git check-ignore --no-index --stdin` も何も返さない（追跡中のファイルを巻き込んでいない）。`yamllint .` にエラーがない。

### Task 2: 起動時の設定の検証

- **ACTION**: `app/tests/helpers.ts` と `app/tests/config/env.test.ts` を書き、`app/src/config/env.ts` を作る。
- **IMPLEMENT**:

```ts
import { z } from 'zod';

const DEFAULT_PORT = 8080;
const MAX_PORT = 65535;
const ANYONE = '*';

export type ApproverPolicy = { kind: 'anyone' } | { kind: 'users'; userIds: readonly string[] };
export type RecipientPolicy = { kind: 'unrestricted' } | { kind: 'allowlist'; emails: readonly string[] };

export type Config = Readonly<{
  appEnv: 'dev' | 'prod';
  port: number;
  approvers: ApproverPolicy;
  recipients: RecipientPolicy;
  invoiceFilePrefixes: readonly string[];
}>;

/** 起動時の設定の誤り。problems は変数名と固定の文だけで、設定された値を含まない（NFR-06） */
export class ConfigError extends Error {
  readonly problems: readonly string[];

  constructor(problems: readonly string[]) {
    super(`invalid configuration: ${problems.join('; ')}`);
    this.name = 'ConfigError';
    this.problems = problems;
  }
}

const splitList = (value: string): string[] =>
  value
    .split(',')
    .map(item => item.trim())
    .filter(item => item !== '');

const list = <T extends z.ZodType<string, string>>(item: T) =>
  z.string().transform(splitList).pipe(z.array(item).min(1));

const approvers = z.union([
  z
    .string()
    .trim()
    .refine(value => value === ANYONE)
    .transform((): ApproverPolicy => ({ kind: 'anyone' })),
  list(z.string().regex(/^[UW][A-Z0-9]+$/)).transform((userIds): ApproverPolicy => ({ kind: 'users', userIds }))
]);

const allowlist = list(z.email().toLowerCase()).transform((emails): RecipientPolicy => ({ kind: 'allowlist', emails }));

const blankToUndefined = (value: unknown): unknown =>
  typeof value === 'string' && splitList(value).length === 0 ? undefined : value;

const common = {
  // 0 なら、空いているポートを OS が選ぶ（テストで使う）
  PORT: z.preprocess(blankToUndefined, z.coerce.number().int().min(0).max(MAX_PORT).default(DEFAULT_PORT)),
  APPROVER_USER_IDS: approvers,
  INVOICE_FILE_PREFIXES: list(z.string().regex(/^[A-Z]+$/))
};

const envSchema = z.discriminatedUnion('APP_ENV', [
  z.object({ APP_ENV: z.literal('dev'), ALLOWED_RECIPIENT_EMAILS: allowlist, ...common }),
  z.object({
    APP_ENV: z.literal('prod'),
    ALLOWED_RECIPIENT_EMAILS: z.preprocess(
      blankToUndefined,
      allowlist.optional().transform((policy): RecipientPolicy => policy ?? { kind: 'unrestricted' })
    ),
    ...common
  })
]);

const REQUIREMENTS: Readonly<Record<string, string>> = {
  APP_ENV: 'must be "dev" or "prod"',
  PORT: 'must be a port number',
  APPROVER_USER_IDS: 'must list one or more Slack user IDs, or be "*" to allow everyone',
  ALLOWED_RECIPIENT_EMAILS: 'must list one or more email addresses (may be empty only when APP_ENV is "prod")',
  INVOICE_FILE_PREFIXES: 'must list one or more prefixes of uppercase letters'
};

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const result = envSchema.safeParse(env);
  if (!result.success) {
    const names = new Set(result.error.issues.map(issue => String(issue.path[0])));
    throw new ConfigError([...names].map(name => `${name} ${REQUIREMENTS[name] ?? 'is invalid'}`));
  }
  const { data } = result;
  return {
    appEnv: data.APP_ENV,
    port: data.PORT,
    approvers: data.APPROVER_USER_IDS,
    recipients: data.ALLOWED_RECIPIENT_EMAILS,
    invoiceFilePrefixes: data.INVOICE_FILE_PREFIXES
  };
}
```

`app/tests/helpers.ts`（`createCapturingLogger` は Task 3 の後で使える）

```ts
import { createLogger, type Logger } from '../src/utils/logger.ts';

/** 出力を配列にためるロガー。1 行 = 1 件の JSON */
export function createCapturingLogger(): { logger: Logger; lines: string[] } {
  const lines: string[] = [];
  const logger = createLogger({
    write: line => {
      lines.push(line);
    }
  });
  return { logger, lines };
}

export const validEnv = {
  APP_ENV: 'dev',
  APPROVER_USER_IDS: 'U0000001',
  ALLOWED_RECIPIENT_EMAILS: 'allowed@example.com',
  INVOICE_FILE_PREFIXES: 'VS,VG'
} as const;
```

- **MIRROR**: ERROR_HANDLING
- **IMPORTS**: `zod`
- **GOTCHA**:
  - Zod のエラーの文面をそのまま出さない。出すのは変数名と `REQUIREMENTS` の固定の文だけにする。許可リストのアドレスがログに出るのを防ぐ。
  - `APP_ENV` が正しくないと、ほかの変数の誤りは一緒に出ない（どの規則で見るかが決まらないため）。これは仕様とする。
  - `*` とユーザー ID を混ぜた値は、誤りとして扱う。
  - `prod` の許可リストは、空・空白だけ・コンマだけなら制限なしになる（PRD のとおり）。変数名の打ち間違いも同じ結果になり、起動は止まらない。Task 5 の起動のログで気付けるようにする。
  - `PORT=0` は認める。テストで、空いているポートを OS に選ばせるためである。
- **VALIDATE**: `pnpm vitest run tests/config`

### Task 3: 安全なログ

- **ACTION**: `app/tests/utils/sanitize.test.ts` と `logger.test.ts` を書き、`sanitize.ts` と `logger.ts` を作る。
- **IMPLEMENT**:

`app/src/utils/sanitize.ts`

```ts
const MAX_CAUSE_DEPTH = 3;

const SENSITIVE =
  /https?:\/\/\S+|\b[Bb]earer\s+\S+|[^\s<>()[\],;:"']+@[^\s<>()[\],;:"']+|\beyJ[\w-]+(?:\.[\w-]+)*|\b(?:xox[a-z]|xapp)-[\w-]+|\bya29\.[\w.-]+|\bAIza[\w-]+|\bGOCSPX-[\w-]+|\b1\/\/[\w-]+/g;

/** 識別子の形：403、ECONNRESET・ERR_HTTP2_ERROR、not_found、notFound・Http2Error。長い英数字の並び（ファイル ID・キー）は通さない */
const IDENTIFIERS = [
  /^\d{1,5}$/,
  /^[A-Z][A-Z0-9]{0,19}(?:_[A-Z0-9]{1,20}){0,5}$/,
  /^[a-z][a-z0-9]{0,19}(?:_[a-z0-9]{1,20}){0,5}$/,
  /^[A-Za-z]{1,40}$/,
  /^[A-Za-z][A-Za-z0-9]{0,19}$/
];

/** 呼び出し位置だけに合う形。`https:` の URL や、メッセージの中の `at` で始まる行を通さない */
const CODE_LOCATION = /^at (?:.+ \()?((?:file:\/\/)?\/[\w@.+/-]+\.[cm]?[jt]s:\d+:\d+|node:[\w/]+:\d+:\d+)\)?$/;

export const INVALID = '[invalid]';

export type SafeError = {
  name: string;
  code?: string;
  status?: number;
  stack: string[];
  cause?: SafeError;
};

export const maskText = (text: string): string => text.replace(SENSITIVE, '[masked]');

/** getter が例外を投げる値でも、ログの処理を止めない */
function read(value: object, key: string): unknown {
  try {
    return (value as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function identifier(value: unknown): string | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  const text = String(value);
  return IDENTIFIERS.some(pattern => pattern.test(text)) ? maskText(text) : INVALID;
}

const codeLocations = (stack: unknown): string[] =>
  typeof stack === 'string' ? stack.split('\n').flatMap(line => CODE_LOCATION.exec(line.trim())?.[1] ?? []) : [];

/** 例外を、ログに出してよい項目だけに写す。message・config・response は、宛先やトークンを含みうるので写さない（NFR-06） */
export function toSafeError(error: unknown, depth = 0): SafeError {
  if (!(error instanceof Error)) return { name: 'NonError', stack: [] };

  const code = identifier(read(error, 'code'));
  const status = read(error, 'status');
  const cause = read(error, 'cause');
  return {
    name: identifier(read(error, 'name')) ?? INVALID,
    ...(code !== undefined && { code }),
    ...(typeof status === 'number' && { status }),
    stack: codeLocations(read(error, 'stack')),
    ...(cause !== undefined && depth < MAX_CAUSE_DEPTH && { cause: toSafeError(cause, depth + 1) })
  };
}
```

`app/src/utils/logger.ts`

```ts
import { type DestinationStream, pino } from 'pino';
import { INVALID, maskText, toSafeError } from './sanitize.ts';

/** ログに出してよい項目。増やすときは NFR-06 の対象（宛先・担当者名・依頼文・本文・共有リンク・ファイル ID・秘密の値）でないことを確かめる */
export type LogFields = {
  requestId?: string;
  customerId?: string;
  fileName?: string;
  appEnv?: string;
  recipientPolicy?: string;
  allowedRecipientCount?: number;
  approverPolicy?: string;
  port?: number;
  status?: number;
  signal?: string;
  problems?: readonly string[];
  error?: unknown;
};

/** 固定の名前だけを渡す（`config.invalid` など）。依頼文やエラーのメッセージを組み込まない */
export type EventName = `${string}.${string}`;

export type Logger = Record<'info' | 'warn' | 'error' | 'fatal', (event: EventName, fields?: LogFields) => void>;

const EVENT_NAME = /^(?=.{1,64}$)[a-z0-9_]+(?:\.[a-z0-9_]+)+$/;
const INVALID_EVENT = 'log.invalid_event';

const text = (value: unknown): string => (typeof value === 'string' ? maskText(value) : INVALID);
const number = (value: unknown): number | string => (Number.isFinite(value) ? (value as number) : INVALID);
const texts = (value: unknown): string[] | string => (Array.isArray(value) ? value.map(text) : INVALID);

/** 出力する項目名と、実行時に値の型を確かめて写す関数 */
const FIELDS = {
  requestId: ['request_id', text],
  customerId: ['customer_id', text],
  fileName: ['file_name', text],
  appEnv: ['app_env', text],
  recipientPolicy: ['recipient_policy', text],
  allowedRecipientCount: ['allowed_recipient_count', number],
  approverPolicy: ['approver_policy', text],
  port: ['port', number],
  status: ['status', number],
  signal: ['signal', text],
  problems: ['problems', texts],
  error: ['error', toSafeError]
} as const satisfies Record<keyof LogFields, readonly [string, (value: unknown) => unknown]>;

const SEVERITY: Readonly<Record<string, string>> = { info: 'INFO', warn: 'WARNING', error: 'ERROR', fatal: 'CRITICAL' };

/** 型を通らない値も防ぐため、実行時にも許可した項目と型だけを写す。ログの処理は例外を投げない */
function toOutput(fields: LogFields): Record<string, unknown> {
  try {
    return Object.fromEntries(
      Object.entries(FIELDS).flatMap(([key, [outputKey, convert]]) => {
        const value = fields[key as keyof LogFields];
        return value === undefined ? [] : [[outputKey, convert(value)]];
      })
    );
  } catch {
    return { fields: INVALID };
  }
}

const toMessage = (event: unknown): string =>
  typeof event === 'string' && EVENT_NAME.test(event) ? event : INVALID_EVENT;

export function createLogger(destination?: DestinationStream): Logger {
  const options = {
    base: null,
    messageKey: 'message',
    timestamp: () => `,"time":"${new Date().toISOString()}"`,
    formatters: { level: (label: string) => ({ severity: SEVERITY[label] ?? 'DEFAULT' }) }
  };
  const output = destination ? pino(options, destination) : pino(options);
  return {
    info: (event, fields = {}) => output.info(toOutput(fields), toMessage(event)),
    warn: (event, fields = {}) => output.warn(toOutput(fields), toMessage(event)),
    error: (event, fields = {}) => output.error(toOutput(fields), toMessage(event)),
    fatal: (event, fields = {}) => output.fatal(toOutput(fields), toMessage(event))
  };
}
```

- **MIRROR**: LOGGING_PATTERN
- **IMPORTS**: `pino`
- **GOTCHA**:
  - 文字列の伏せ字（`SENSITIVE`）は 2 番目の守りである。URL の形でない Drive のファイル ID や氏名は見つけられないので、`LogFields` に自由な文字列の項目を足さない。
  - `fileName` には、命名規則に合った名前だけを渡す。`customerId`・`fileName` の細かい形の検査は Phase 4 で決める。ここでは、文字列であることと伏せ字までにする。
  - ログの処理は例外を投げない。合わない値は `[invalid]`、合わないイベント名は `log.invalid_event` に置き換え、ログ自体は残す。
  - イベント名の検査は形だけなので、`failed.taro` のような値は通る。イベント名には必ず固定の文字列を書く。
  - `code` と `name` の形の検査は、文字と数字の並びを 1 区切り 20 文字までにしている。英字だけなら 40 文字まで通す（`insufficientFilePermissions` のため）。
  - 呼び出し位置は、関数名を捨ててファイルの場所だけを残す。メッセージの行が、実在のファイルの場所と同じ形のときだけは見分けられない。
  - テストのトークンの形の文字列は、組み立てて作る（`['xoxb', '…'].join('-')`）。そのまま書くと gitleaks のフックが止める。
  - 外部 API の理由コード（`insufficientFilePermissions` など）は、クライアントごとに場所が違う。クライアントを足すフェーズで、`SafeError` に `reason` を加える。
- **VALIDATE**: `pnpm vitest run tests/utils/sanitize.test.ts tests/utils/logger.test.ts`

### Task 4: JST の日付処理

- **ACTION**: `app/tests/utils/jst-date.test.ts` を書き、`jst-date.ts` を作る。
- **IMPLEMENT**:

```ts
const TIME_ZONE = 'Asia/Tokyo';

/** `YYYY-MM-DD` */
export type IsoDate = string;
export type YearMonth = Readonly<{ year: number; month: number }>;

const jstPlainDate = (instant: Date): Temporal.PlainDate =>
  Temporal.Instant.fromEpochMilliseconds(instant.getTime()).toZonedDateTimeISO(TIME_ZONE).toPlainDate();

/** その時刻の、日本時間での日付 */
export const jstDate = (instant: Date): IsoDate => jstPlainDate(instant).toString();

/** その時刻の、日本時間での年月 */
export function jstYearMonth(instant: Date): YearMonth {
  const { year, month } = jstPlainDate(instant);
  return { year, month };
}

/** 日付に日数を足す。存在しない日付には RangeError を投げる */
export const addDays = (date: IsoDate, days: number): IsoDate =>
  Temporal.PlainDate.from(date, { overflow: 'reject' }).add({ days }).toString();
```

- **MIRROR**: NAMING_CONVENTION
- **IMPORTS**: なし（`Temporal` は Node.js 26 の組み込み）
- **GOTCHA**: 現在の時刻を関数の中で取らず、引数で受け取る。日付をまたぐ場合のテストと、期限を 1 回だけ計算する設計（FR-10）のためである。
- **VALIDATE**: `TZ=America/Los_Angeles pnpm vitest run tests/utils/jst-date.test.ts` でも成功する

### Task 5: `/healthz` と起動・終了

- **ACTION**: `app/tests/app.test.ts` と `app/tests/startup.test.ts` を書き、`app.ts` と `index.ts` を作る。
- **IMPLEMENT**:

`app/src/app.ts`

```ts
import express, { type ErrorRequestHandler, type Express } from 'express';
import type { Logger } from './utils/logger.ts';

const SERVER_ERROR = 500;

/**
 * リクエストの誤りだと分かるエラーだけを 4xx で返す。外部の API の 401・403・429 も `status` を持つので、
 * `status` だけでは決めない。不正な URL は router が URIError に、本文の誤りは body-parser が `expose` と `type` に印を付ける
 */
function responseStatus(error: unknown): number {
  if (!(error instanceof Error)) return SERVER_ERROR;
  const { status, expose, type } = error as Error & { status?: unknown; expose?: unknown; type?: unknown };
  const isRequestError = error instanceof URIError || (expose === true && typeof type === 'string');
  return isRequestError && typeof status === 'number' && status >= 400 && status < SERVER_ERROR ? status : SERVER_ERROR;
}

/** Express の既定の処理は、エラーのメッセージを標準エラー出力に書く。それを避けて、安全な項目だけを記録する（NFR-06） */
const handleError =
  (logger: Logger): ErrorRequestHandler =>
  (error, _req, res, _next) => {
    const status = responseStatus(error);
    if (status === SERVER_ERROR) logger.error('http.unhandled_error', { error });
    else logger.warn('http.bad_request', { status });
    if (res.headersSent) {
      res.destroy();
      return;
    }
    res.status(status).json({ error: status === SERVER_ERROR ? 'internal_error' : 'bad_request' });
  };

/** `addRoutes` には、Phase 4 以降の Slack と内部のルートを渡す */
export function createApp(logger: Logger, addRoutes: (app: Express) => void = () => {}): Express {
  const app = express();
  app.disable('x-powered-by');
  app.get('/healthz', (_req, res) => {
    res.json({ status: 'ok' });
  });
  addRoutes(app);
  app.use(handleError(logger));
  return app;
}
```

`app/src/index.ts`

```ts
import type { AddressInfo } from 'node:net';
import { createApp } from './app.ts';
import { ConfigError, loadConfig } from './config/env.ts';
import { createLogger } from './utils/logger.ts';

const logger = createLogger();

const exitOnCrash = (error: unknown): never => {
  logger.fatal('process.crashed', { error });
  process.exit(1);
};
process.on('uncaughtException', exitOnCrash);
process.on('unhandledRejection', exitOnCrash);

function start(): void {
  const config = loadConfig(process.env);
  const server = createApp(logger).listen(config.port, error => {
    if (error) return exitOnCrash(error);
    logger.info('server.started', {
      appEnv: config.appEnv,
      port: (server.address() as AddressInfo).port,
      recipientPolicy: config.recipients.kind,
      ...(config.recipients.kind === 'allowlist' && { allowedRecipientCount: config.recipients.emails.length }),
      approverPolicy: config.approvers.kind
    });
  });
  // コンテナの PID 1 には既定のシグナル処理が効かないため、明示して終える
  process.once('SIGTERM', signal => {
    logger.info('server.stopping', { signal });
    server.close();
  });
}

try {
  start();
} catch (error) {
  if (!(error instanceof ConfigError)) exitOnCrash(error);
  else {
    logger.fatal('config.invalid', { problems: error.problems });
    process.exitCode = 1;
  }
}
```

`app/tests/startup.test.ts`（本物の入口を子プロセスで動かし、起動の失敗を終了コードで確かめる）

```ts
import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, test } from 'vitest';
import { validEnv } from './helpers.ts';

const entryPoint = fileURLToPath(new URL('../src/index.ts', import.meta.url));
const TEST_TIMEOUT_MS = 30_000;
const START_TIMEOUT_MS = 20_000;

const children: ChildProcess[] = [];
afterEach(() => {
  for (const child of children.splice(0)) child.kill('SIGKILL');
});

function start(env: Record<string, string>) {
  const child = spawn(process.execPath, [entryPoint], { env: { PATH: process.env.PATH ?? '', ...env } });
  children.push(child);
  let output = '';
  const append = (chunk: Buffer) => {
    output += chunk.toString();
  };
  child.stdout.on('data', append);
  child.stderr.on('data', append);
  return { child, exited: once(child, 'close'), output: () => output };
}

describe('startup', { timeout: TEST_TIMEOUT_MS }, () => {
  test.each([
    ['TC-FR-05-10', 'INVOICE_FILE_PREFIXES', ''],
    ['TC-FR-07-05', 'APPROVER_USER_IDS', ''],
    ['TC-NFR-02-03', 'ALLOWED_RECIPIENT_EMAILS', ''],
    ['TC-NFR-02-03', 'APP_ENV', ''],
    ['NFR-06', 'ALLOWED_RECIPIENT_EMAILS', 'allowed@example.com,wrong-person']
  ])('%s: exits with a failure when %s is %j', async (_id, name, value) => {
    const { exited, output } = start({ ...validEnv, [name]: value });
    const [code] = await exited;
    expect(code).toBe(1);
    expect(output()).toContain('config.invalid');
    expect(output()).toContain(name);
    expect(output()).not.toMatch(/allowed@example\.com|wrong-person/);
  });

  test.each([
    ['dev', validEnv.ALLOWED_RECIPIENT_EMAILS, { recipient_policy: 'allowlist', allowed_recipient_count: 1 }],
    ['prod', '', { recipient_policy: 'unrestricted' }]
  ])('logs the policies in %s, serves /healthz and stops on SIGTERM', async (appEnv, emails, policy) => {
    // 0 番を渡すと、空いているポートを OS が選ぶ。実際の番号はログから読む
    const { child, exited, output } = start({
      ...validEnv,
      APP_ENV: appEnv,
      ALLOWED_RECIPIENT_EMAILS: emails,
      PORT: '0'
    });
    await expect.poll(output, { timeout: START_TIMEOUT_MS }).toContain('server.started');
    const started = JSON.parse(output().split('\n')[0] ?? '');
    expect(started).toMatchObject({ severity: 'INFO', app_env: appEnv, approver_policy: 'users', ...policy });
    expect(output()).not.toContain('allowed@example.com');

    const response = await fetch(`http://127.0.0.1:${started.port}/healthz`, { headers: { connection: 'close' } });
    expect(response.status).toBe(200);

    child.kill('SIGTERM');
    const [code] = await exited;
    expect(code).toBe(0);
    expect(output()).toContain('server.stopping');
  });
});
```

- **MIRROR**: ERROR_HANDLING、TEST_STRUCTURE
- **IMPORTS**: `express`
- **GOTCHA**:
  - Express の既定のエラー処理は、エラーの中身を標準エラー出力に書く。`handleError` は必ず最後に登録する。`next(error)` で既定の処理に渡さない。
  - `error.status` だけで 4xx を返さない。Google や Slack の 401・403・429 も `status` を持つ。4xx にするのは、`status` の付いた `URIError`（router）と、`expose` と `type` の付いたエラー（body-parser）だけである。`expose` だけで見分けると、不正な URL が 500 になる。
  - `server.started` には、宛先の方針・許可リストの件数・承認者の方針を出す。アドレスは出さない。`prod` の制限なしは通常の状態なので `info` のままにする。
  - 捕まえていない例外も、Node.js が中身を標準エラー出力に書く。`exitOnCrash` で記録してから終える。
  - `index.ts` は子プロセスで動くので、カバレッジでは 0% になる。処理を増やすときは、`index.ts` でなく `app.ts` などに置く。
  - `startup.test.ts` の子プロセスには、テストの環境変数を引き継がず、必要なものだけを渡す。
- **VALIDATE**: `pnpm check`

### Task 6: Dockerfile

- **ACTION**: `app/Dockerfile` と `app/.dockerignore` を作る。
- **IMPLEMENT**:

`app/Dockerfile`

```dockerfile
FROM node:26-slim AS deps
WORKDIR /app
RUN npm install --global pnpm@12.30.1
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --prod --frozen-lockfile

FROM node:26-slim
ENV NODE_ENV=production
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
USER node
CMD ["node", "src/index.ts"]
```

`app/.dockerignore`（使うものだけを入れる。`src/` の中に `.env` があっても入らない）

```text
*
!package.json
!pnpm-lock.yaml
!src/**
**/.env*
```

- **MIRROR**: なし
- **IMPORTS**: なし
- **GOTCHA**: pnpm の版は `package.json` の `packageManager` と `Dockerfile` の 2 か所にある。上げるときは両方を変える。
- **VALIDATE**: 「Validation Commands」のコンテナの確認

### Task 7: `ci.yml`

- **ACTION**: `.github/workflows/ci.yml` を作る。
- **IMPLEMENT**:

```yaml
---
name: CI

"on":
  pull_request:

permissions:
  contents: read

concurrency:
  group: ci-${{ github.event.pull_request.number }}
  cancel-in-progress: true

jobs:
  app:
    name: App checks
    runs-on: ubuntu-latest
    timeout-minutes: 10
    defaults:
      run:
        working-directory: app
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1  # v7.0.1
        with:
          persist-credentials: false
      - uses: pnpm/action-setup@73e46992e05b19abd31f2f3c20e0e7370d762115  # v6.1.1
        with:
          package_json_file: app/package.json
      - uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce  # v7.2.0
        with:
          node-version: 26
          cache: pnpm
          cache-dependency-path: app/pnpm-lock.yaml
      - run: pnpm install --frozen-lockfile
      - name: Lint and format
        run: pnpm lint
      - name: Type check
        run: pnpm typecheck
      - name: Test with coverage
        run: pnpm test:coverage
      - name: Build the image
        run: docker build --tag vivastack-invoice-app:ci .
      - name: Refuse to start without settings
        run: |
          status=0
          output=$(timeout 30 docker run --rm vivastack-invoice-app:ci 2>&1) || status=$?
          echo "$output"
          if [ "$status" -ne 1 ] || ! grep --quiet '"message":"config.invalid"' <<< "$output"; then
            echo "::error::Expected exit code 1 with config.invalid, but got exit code $status."
            exit 1
          fi
      - name: Answer the health check
        run: |
          docker run --detach --name app --publish 8080:8080 \
            --env APP_ENV=dev --env APPROVER_USER_IDS=U0000001 \
            --env ALLOWED_RECIPIENT_EMAILS=ci@example.com --env INVOICE_FILE_PREFIXES=VS \
            vivastack-invoice-app:ci
          curl --fail --silent --show-error --retry 10 --retry-delay 1 --retry-all-errors \
            http://127.0.0.1:8080/healthz || { docker logs app; exit 1; }

  tooling:
    name: Hook and script tests
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1  # v7.0.1
        with:
          persist-credentials: false
          # The secret scan reads the whole history
          fetch-depth: 0
      - uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce  # v7.2.0
        with:
          node-version: 26
          package-manager-cache: false
      # Used by the secret scan and by the hooks (a Codex hook test fails when it is missing)
      - name: Install gitleaks
        env:
          VERSION: 8.30.1
          SHA256: 551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb
        run: |
          curl --fail --silent --show-error --location --output "$RUNNER_TEMP/gitleaks.tar.gz" \
            "https://github.com/gitleaks/gitleaks/releases/download/v${VERSION}/gitleaks_${VERSION}_linux_x64.tar.gz"
          echo "$SHA256  $RUNNER_TEMP/gitleaks.tar.gz" | sha256sum --check
          sudo tar --extract --gzip --file "$RUNNER_TEMP/gitleaks.tar.gz" --directory /usr/local/bin gitleaks
      - name: Scan the history for secrets
        run: gitleaks git --redact --no-banner .
      - name: Claude Code hooks
        run: npm test
        working-directory: .claude/hooks
      - name: Codex and Antigravity hooks
        run: node --test .codex/hooks/run.test.js .agents/hooks/run.test.js .agents/*.test.js
      - name: Repository scripts
        run: node --test .claude/scripts/lib/viva-knowledge.test.js "scripts/**/*.test.js"
```

- **MIRROR**: `.github/workflows/delete-merged-branch.yml`
- **IMPORTS**: なし
- **GOTCHA**:
  - Action は commit の SHA で固定し、版をコメントに書く。
  - gitleaks を入れる手順を外さない。ないと Codex のフックのテストが失敗する。
  - `scripts/**/*.test.js` は引用符で囲む。囲まないと、Phase 1 の後で `scripts/` を消したときに失敗する。
  - `run:` は `bash -e` で動く。失敗するはずのコマンドの終了コードは `|| status=$?` で受ける。
  - 秘密の値の検査は、履歴を見るので `fetch-depth: 0` が要る。`--redact` を外さない（検出した値がログに出る）。`.gitleaksignore` の古い 1 行に警告が出るが、結果には影響しない。
  - テストの出力を `| tee` などにつながない。失敗が隠れる。
- **VALIDATE**: `actionlint` と `yamllint .github/workflows/ci.yml`。起動を断る確認の手順は、試作で、①設定なし → 成功 ②設定ありで起動し続ける → 124 で失敗 ③別の理由の終了コード 1 → 失敗、の 3 通りを確かめた

### Task 8: 文書と、CI が失敗することの確認

- **ACTION**: `AGENTS.md` を直し、TC-NFR-05-01 を確かめて、レポートに記録する。
- **IMPLEMENT**:
  - 7 行目：「アプリのソースはなく」をやめ、開発環境の設定（`.claude/`・`.codex/`・`.agents/`）と、請求書送信エージェントのアプリ（`app/`）・インフラ（`infra/`）を置くリポジトリだと書く。
  - 25 行目：`app/` はある、と直す。ビルドせずに Node.js で TypeScript を直接動かすこと、Slack Bolt は Phase 4 で足すこと、アプリのログは `src/utils/logger.ts` だけを使うことを書く。
  - 「コマンド」に、`cd app && pnpm check`（静的検査・型検査・カバレッジ付きテスト）、`pnpm format`、`pnpm dev`（`.env.example` を `.env` に写してから）を足す。
  - 61 行目：PR では `ci.yml` がアプリの検査と、フック・スクリプトのテストを動かす、と直す。markdownlint と yamllint は CI にないので手元で実行する、と書く。**GitHub Free の private では CI の失敗でマージが止まらないので、マージの前に CI が成功していることを人が確かめる**、とも書く。
  - TC-NFR-05-01：型エラー、失敗するテスト、カバレッジ 80% 未満を 1 つずつ一時的に作り、`pnpm typecheck`・`pnpm test:coverage` が 0 以外で終わることを確かめて戻す。
- **MIRROR**: `AGENTS.md` の今の書き方
- **IMPORTS**: なし
- **GOTCHA**: `AGENTS.md` の環境の表に触れない（Phase 1 のスライス 3 が変える）。
- **VALIDATE**: `markdownlint-cli2 "**/*.md"`。確認の後、`git status` に一時的な変更が残っていない

---

## Testing Strategy

### Unit Tests

| Test | Input | Expected Output | Edge Case? |
|---|---|---|---|
| 正しい設定 | 5 つの変数 | 型の付いた設定 | |
| TC-FR-05-10 | `INVOICE_FILE_PREFIXES` が未設定・空・空白・コンマだけ | `ConfigError` に変数名 | ○ |
| TC-FR-07-05 | `APPROVER_USER_IDS` が同上 | 同上 | ○ |
| TC-NFR-02-03 | `dev` で許可リストが同上。`APP_ENV` が未設定・空・`staging`・`PROD`・末尾に空白 | 同上 | ○ |
| 許可リストの不正な値 | `dev`・`prod` のそれぞれで `*`、`@example.com`、`example.com`、全角の区切り | 失敗 | ○ |
| `prod` の許可リスト | 未設定・空・空白・コンマだけ、値あり | `unrestricted`、`allowlist`（小文字にそろえる） | ○ |
| 承認者 | `*`、`*,U0000001`、小文字、全角の区切り、`＊` | `anyone`、残りは失敗 | ○ |
| ファイル名の先頭 | `vs`、`*`、`ＶＳ`、全角の区切り | 失敗 | ○ |
| `PORT` | 未設定・空、`-1`・`65536`・`abc`・`1.5` | 8080、失敗 | ○ |
| 誤りの一覧 | 3 つの変数が不正 | 3 件を一度に示し、設定された値を含まない | |
| ログの形と重大度 | 各レベル | `severity`・`message`・`time`・`request_id`・`customer_id`・`file_name` | |
| NFR-06 許可外の項目 | `email`・`text` を型を無視して渡す | 出力にない | ○ |
| NFR-06 型の違う値 | オブジェクト、`Error`、文字列のポート、配列の中のオブジェクト | `[invalid]` | ○ |
| NFR-06 イベント名 | アドレス・氏名入り、区切りなし、80 文字 | `log.invalid_event`。ほかの項目は残る | ○ |
| NFR-06 伏せ字 | アドレス、共有リンク、トークンの形 7 種（JWT・`Bearer` を含む） | `[masked]` | ○ |
| ログの項目が読めない | `null` | 例外を投げず、`fields` が `[invalid]` | ○ |
| NFR-06 外部 API のエラー | `message` にファイル ID、`cause`・`config`・`response` あり | 名前・コード・状態・呼び出し位置だけ | ○ |
| NFR-06 `code`・`name` | ファイル ID・API キー・16 進の並び・アドレスの形 | `[invalid]` | ○ |
| NFR-06 `message` | 複数行で偽の呼び出し行を含み、作成後に書き換える | 出力にない | ○ |
| 壊れたエラー | 文字列でない `stack`、自分を指す `cause`、getter が例外を投げる、`Error` でない値 | 例外を投げず、中身を出さない | ○ |
| JST の日付と年月 | 日付・月・年をまたぐ時刻、`Invalid Date` | 日本の日付、`RangeError` | ○ |
| `addDays` | 年・閏年またぎ、0 日、`2026-02-30`、1.5 日、`NaN`、無限大 | 日付、`RangeError` | ○ |
| `/healthz` | GET | 200、`{"status":"ok"}`、`x-powered-by` なし | |
| 処理中の例外 | アドレス入りのエラー | 500 と固定の本文。応答・ログ・標準エラー出力のどれにもアドレスがない | ○ |
| 外部 API の形のエラー | `status` が 401・403・429 | 500。`http.unhandled_error` に `status` が残る | ○ |
| 不正な URL | アドレス入りの `/items/…%E0%A4%A` | 400。`warn` で `status` だけを記録 | ○ |
| 本文の誤り | 壊れた JSON、大きすぎる本文 | 400、413。`warn` | ○ |
| 自分のコードの復号の誤り | `decodeURIComponent` の失敗 | 500 | ○ |
| 応答の途中の例外 | 一部を書いた後に throw | 接続を切り、記録する | ○ |

### Integration Tests（`startup.test.ts`）

| Test | Input | Expected Output |
|---|---|---|
| TC-FR-05-10・TC-FR-07-05・TC-NFR-02-03（2 件） | 変数を 1 つずつ空にして `src/index.ts` を起動 | 終了コード 1。`config.invalid` と変数名を出し、許可リストのアドレスを出さない |
| NFR-06 | 許可リストに不正な値を混ぜて起動 | 終了コード 1。その値も、正しいアドレスも出さない |
| 起動と終了（`dev`・`prod`） | 正しい設定、`SIGTERM` | 起動のログに方針と件数、`/healthz` が 200、終了コード 0 |

### Edge Cases Checklist

- [ ] 空・空白・コンマだけの設定
- [ ] 型を無視した値の受け渡し
- [ ] 日付・月・年のまたぎ、UTC 以外のタイムゾーンの端末
- [ ] ポートが使用中（`exitOnCrash` で終わる。手動で確かめる）
- 対象外：同時実行・権限の拒否・外部との通信の失敗（該当する処理がない）

---

## Validation Commands

### Static Analysis・Unit Tests

```bash
cd app
pnpm install --frozen-lockfile
pnpm check
```

EXPECT: エラー 0、テスト全件成功、行カバレッジ 80% 以上（試作では 84.74%）

### Container

```bash
cd app
docker build --tag vivastack-invoice-app:local .
docker run --rm vivastack-invoice-app:local; echo "exit=$?"
docker run --detach --rm --name vsi-local --publish 18080:8080 --env-file .env.example vivastack-invoice-app:local
curl --fail --retry 5 --retry-delay 1 --retry-all-errors http://127.0.0.1:18080/healthz
docker logs vsi-local
docker stop vsi-local
```

EXPECT: 設定なしは `exit=1` と `config.invalid`。設定ありは `{"status":"ok"}`

### Full Test Suite

```bash
(cd .claude/hooks && npm test)
node --test .codex/hooks/run.test.js .agents/hooks/run.test.js .agents/*.test.js
node --test .claude/scripts/lib/viva-knowledge.test.js "scripts/**/*.test.js"
actionlint
yamllint .
markdownlint-cli2 "**/*.md"
gitleaks git --redact --no-banner .   # 8.30.1。版が古く git がなければ detect に読み替える
```

EXPECT: すべて成功

### `.env` が git の対象外

```bash
git check-ignore app/.env app/.env.local
git check-ignore app/.env.example; echo "exit=$?"
```

EXPECT: 1 つ目は 2 行。2 つ目は出力なしで `exit=1`

### Manual Validation（PR を作った後）

- [ ] PR で `App checks` と `Hook and script tests` の両方が動き、成功する
- [ ] ログで、静的検査・型検査・テスト・イメージのビルド・起動の失敗の確認・`/healthz` の確認・秘密の値の検査が、すべて実行されている
- [ ] 所要時間をレポートに記録する（無料枠の見積もりのため）

### Database Validation・Browser Validation

N/A

---

## Acceptance Criteria

- [ ] PR で静的検査・型検査・テスト・ビルドが動く
- [ ] 必須の環境変数がないか、許可リスト（`prod` 以外）・承認者が空だと、起動時に失敗する
- [ ] `.env` が git の対象外になっている
- [ ] TC-FR-05-10（起動の部分）・TC-FR-07-05・TC-NFR-02-03 のテストが CI で通る
- [ ] TC-NFR-05-01 の 3 つの場合で、コマンドが失敗することを確かめた記録がある
- [ ] NFR-06 のテストが CI で通る
- [ ] 行カバレッジ 80% 以上
- [ ] `AGENTS.md` の説明が、今の状態と合っている

## Completion Checklist

- [ ] `console` を使っていない。ログに自由な文字列の項目がない
- [ ] テスト・例・CI に、実在のアドレスや秘密の値がない（`example.com` だけ）
- [ ] TC-NFR-05-01 の確認で作った一時的な誤りが残っていない
- [ ] `VCW_DISABLED_HOOKS` を一時的に変えたなら、元に戻した
- [ ] NOT Building の項目に手を付けていない

## Risks

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| `biome.json` の作成がフックに止められ、実装が止まる | H | 中 | GATE 1 で方法を決めておく |
| CI が失敗しても、マージを止められない（GitHub Free の private） | M | 中 | マージの前に人が結果を見る。`AGENTS.md` に書く |
| GitHub のランナーで、手元と違う結果になる（特に、固定した `pnpm/action-setup` と pnpm 12 の組み合わせ） | M | 低 | PR で確かめ、同じ PR で直す。既存のテストは、似た環境のコンテナで確かめた |
| `/healthz` が、Cloud Run の外からの URL では 404 になる | M | 低 | PRD のとおり `/healthz` で作り、probe だけで使う。Phase 3 で確かめ、だめならパスを変える |
| Phase 4 以降で、ログに自由な文字列の項目が足され、NFR-06 が崩れる | M | 高 | 型と実行時の両方で項目を絞り、`noConsole` を入れた。項目を足す PR ではレビューで確かめる |
| カバレッジの余裕が約 5 ポイントしかない | M | 低 | `index.ts` を薄く保つ。各フェーズのコードにテストを付ければ上がる |
| `prod` で許可リストの変数名を間違え、気付かずに制限なしで動く | M | 低 | `prod` は制限なしが通常の状態。起動のログの `recipient_policy` で分かる。`APP_ENV` を取り違えたときの守りは Phase 3・4 に引き継ぐ |
| 知らない形の秘密の値や氏名が、許可した文字列の項目に入る | L | 中 | 伏せ字は既知の形しか消せない。項目を増やさないことと、Phase 4 の形の検査で防ぐ |
| Phase 1 の PR と、PRD の隣り合う行で競合する | M | 低 | それぞれの行の新しい方を残す |

## Notes

- commit のとき `security-trigger` が止める見込みが高い（ログの処理に `token` などの語があり、`app/pnpm-lock.yaml` も除外の対象でない）。`AGENTS.md` の「注意」のとおり、`security-reviewer` のレビューの後に印を付ける。
- Phase 3 への引き継ぎ：①Cloud Run の環境変数に `INVOICE_FILE_PREFIXES=VS,VG` を入れる ②`/healthz` を probe で使えるか確かめる ③`terraform plan` を `ci.yml` に足す ④D1・D2・D8 を PRD の「元の文書からの変更」に足す ⑤`APP_ENV` と GCP プロジェクトの対応を確かめる ⑥CI の成功を確かめるか、同じ検査をしてからデプロイする ⑦`severity>=ERROR` のアラートを作る ⑧`pnpm audit`・Dependabot などの更新の仕組みを決める。
- Phase 4 への引き継ぎ：Slack は `createApp(logger, app => { … })` の中で `ExpressReceiver({ signingSecret, app })` を作って付ける。後から付けると、エラー処理が効かない。Bolt 自身のログにも依頼文が出うるので、`logger` を差し替える。`customerId`・`fileName` の形の検査を決める。1 月に前月（前年 12 月）を案内する場合のテストを書く（TC-FR-05-04）。
- Phase 4 以降への引き継ぎ：Gmail の送信元が、環境ごとの期待値と合うことを、送る前に確かめる。
- 実装のレビューからの引き継ぎ（レビュー記録の R1-9・R1-11・R1-15・R3-1）：Phase 3 は、main への push でも同じ検査を動かすかを決める。Phase 4 は、`addDays` に渡す日付の形（`YYYY-MM-DD`）を確かめ、外部の API のエラーの `reason` と `AggregateError` の中身を安全に出す方法を決める。 エラーを包むときは、`stack` をメッセージに埋め込まずに `cause` を使う（埋め込むと、ログの呼び出し位置が落ちる）。
- **信頼度: 9/10**。コードと既存のテストは試作で動かした。残る不確かさは、GitHub のランナーでの初回の実行である。

## GATE 1 で確かめること

**結果（2026-12-23、ユーザーが承認）**：1 は B（ユーザーが `app/biome.json` を作る。実装の担当は作らない・変えない）、2〜5 は A、6 は B（手元の確認に加え、捨ての PR で CI の失敗を確かめて閉じる。PR を作る前にもう一度ユーザーに確かめる）。

| # | 確かめること | 選択肢 | 推奨 |
|---|---|---|---|
| 1 | `app/biome.json` の作り方（`config-protection` が止める） | A: ユーザーが `.claude/settings.local.json` の `VCW_DISABLED_HOOKS` に `vcw:pre:edit:config-protection` を一時的に足し、作った後に外す（セッションの開き直しが要ることがある） / B: ユーザーが、Task 1 の内容で `app/biome.json` を自分で作る | B（フックを止めずに済み、作業は 1 回で終わる） |
| 2 | 設計書の `tsup`・`tsx` をやめ、Node.js で TypeScript を直接動かす（D1） | A: 直接動かす / B: `tsdown` でまとめる | A |
| 3 | Slack Bolt を Phase 4 で足す（D2） | A: Phase 4 / B: このフェーズで入れる | A |
| 4 | `INVOICE_FILE_PREFIXES` が未設定のとき（D4） | A: 起動しない / B: `VS,VG` で動かす | A |
| 5 | 既存のフックのテストも CI に入れ、すべての PR で動かす（D7・D8） | A: 入れる / B: アプリだけにし、`paths` で絞る | A |
| 6 | TC-NFR-05-01（「…がある PR → CI が失敗する」）の確かめ方 | A: 手元で、CI と同じコマンドが失敗することを確かめて記録する / B: 加えて、捨ての PR で CI が失敗することを確かめ、閉じる | A。CI の手順は、コマンドが失敗すればジョブも失敗する。ただし PRD の文面どおりに確かめるのは B なので、A なら「PR の上では未確認」とレポートに書く |

## 計画のレビュー

`security-reviewer` が 1 回レビューした（2026-12-23）。CRITICAL 0・HIGH 1・MEDIUM 6・LOW 9。変えたコード例は、すべて試作で動かした。

| ID | 重大度 | 指摘 | 判断 | 反映 |
|---|---|---|---|---|
| P-1（H1） | HIGH | `status` が 4xx のエラーをすべて 400・ログなしにするので、外部の API の権限や認証の失敗に気付けない | 直す | Task 5 の `app.ts`。リクエストの誤りと分かるものだけを 4xx と `warn`、残りを 500 と `error` にした。レビューの案（`expose` か `type`）だけでは不正な URL が 500 になることを実際に確かめ、`status` の付いた `URIError` を足した |
| P-2（M1） | MEDIUM | ログの値の型とイベント名を、実行時に確かめていない | 直す | Task 3 の `logger.ts`。項目ごとに型を確かめ、`[invalid]` か `log.invalid_event` に置き換える |
| P-3（M2） | MEDIUM | `prod` で許可リストの設定もれに気付けない | 直す | 挙動は PRD のまま。Task 5 の起動のログに方針と件数を出す。Phase 3・4 への引き継ぎを足した |
| P-4（M3） | MEDIUM | 秘密の値・依存の検査が CI にない | 一部直す | Task 7 に gitleaks の履歴の検査、Task 1 の `.gitignore` に鍵と証明書を足した。`pnpm audit`・Dependabot は直さない。無関係な PR が赤くなるため、更新の仕組みとして Phase 3 で決める |
| P-5（M4） | MEDIUM | CI の失敗がマージもデプロイも止めない | 直す | Task 8 の `AGENTS.md` の追記（前の計画では抜けていた）と、Phase 3 への引き継ぎに足した |
| P-6（M5） | MEDIUM | 起動を断る確認が、失敗の理由を見ていない | 直す | Task 7。`timeout`、終了コード 1、`config.invalid` を確かめる |
| P-7（M6） | MEDIUM | エラーの `code`・`name` から、ファイル ID やキーの形の値が出る | 直す | Task 3。`safe-error.ts` を `sanitize.ts` に改め、識別子の形だけを通して伏せ字もかける。JWT と `Bearer` を足した。呼び出し位置は、メッセージを取り除く方法をやめ、場所の形に合う行だけを残す |
| P-8 | - | 設定の不正な値のテストが足りない | 直す | Task 2 と Testing Strategy |
| P-9（L1） | LOW | エラーのログに気付く仕組みがない | 記録だけ | Phase 3 への引き継ぎ（`severity>=ERROR` のアラート） |
| P-10（L4） | LOW | `src/` の中の `.env` がイメージに入る | 直す | Task 6 の `.dockerignore`。入らないことを確かめた |
| P-11（L7） | LOW | 日付の不正な値のテストが足りない | 一部直す | Task 4 のテスト。1 月の前月は Phase 4 への引き継ぎ |
| P-12（L8） | LOW | `startup.test.ts` が不安定になりうる | 直す | Task 5。子プロセスを必ず止める、`PORT=0` で衝突をなくす、`fileURLToPath`、長めのタイムアウト、不正な値が出ないことの確認 |
| P-13（L2・L3・L5・L6・L9） | LOW | L2：`PORT` が `0x1F90`・`1e3` のような書き方も通す。L3：終了の仕方が `exitCode = 1` と `process.exit(1)` に分かれている。L5：ベースイメージに digest の固定がなく、pnpm の取得に検証がない。L6：`IsoDate` が `string` の別名で、UTC の日付と型で区別できない。L9：カバレッジの基準が全体の行だけで、ファイルごとの基準がない | 記録だけ | なし（影響が小さい） |
| P-14 | - | TC-NFR-05-01 を捨ての PR で確かめる案 | 行う（GATE 1 で決定） | PR を作った後に、メインのセッションが行う |
