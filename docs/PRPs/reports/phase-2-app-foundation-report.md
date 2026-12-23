# Implementation Report: Phase 2 アプリの土台と CI

- 計画: `docs/PRPs/plans/completed/phase-2-app-foundation.plan.md`
- PRD: `docs/PRPs/prds/vivastack-invoice.prd.md`（Phase 2）

フェーズに 1 つのレポートで、スライスごとに節を足す。このフェーズのスライスは 1 つだけ。

## スライス 1（設定を検証して起動し、`/healthz` に答えるコンテナと、PR の検査）

- ブランチ: `feat/phase-2`
- タスク: 1〜8（すべて完了）
- 外部のサービス（Slack・Google）・GCP には接続していない。commit・push は行っていない。
- `app/biome.json` はユーザーが作成済み。作り直しも変更もしていない（実装の前後で sha256 は `dfb85288…52161` のまま）。
- チェックポイントの tree は、各タスクが GREEN とリファクタリングで通った時点の作業ツリー全体（一時的な index で `git write-tree`）。

### タスク

| # | タスク | Status | チェックポイント（tree） |
|---|---|---|---|
| 1 | `app/` の骨組み（`.gitignore`・`.yamllint`・`package.json`・`tsconfig.json`・`vitest.config.ts`・`.env.example`） | complete | `cf307625e9dd35a9998533c6c6032bbb27f030e5` |
| 2 | 起動時の設定の検証（`src/config/env.ts`） | complete | `c848564bfe0da588a27960da0dafaa45a2fa0a38` |
| 3 | 安全なログ（`src/utils/sanitize.ts`・`logger.ts`） | complete | `551d7f262f157220a7ae958f95678b0b81c7cd36` |
| 4 | JST の日付処理（`src/utils/jst-date.ts`） | complete | `9abcc852d7112fbb8afc5dd7bac8090b72fb43d5` |
| 5 | `/healthz` と起動・終了（`src/app.ts`・`index.ts`） | complete | `2664bedbdc8222e4f179f6cdf23d9b965ca6db4d` |
| 6 | Dockerfile・`.dockerignore` | complete | `ba3d0d69c09fde49828bc9cb5ffc0672f706fa12` |
| 7 | `.github/workflows/ci.yml` | complete | `b39d885342667ae69f3f1fb082e7c4a1f8b6b2e3` |
| 8 | 文書（`AGENTS.md`）と TC-NFR-05-01 の手元の確認 | complete | `e2007f8c82f755a8ffc781f9b52ce4c5718aa847` |

### RED と GREEN

| # | RED（コマンドと失敗の要約） | GREEN |
|---|---|---|
| 1 | 設定ファイルのタスクなので、テストはなし。検証コマンドで確かめた（下の「Validation」） | `pnpm install --frozen-lockfile` 成功 |
| 2 | `pnpm vitest run tests/config` → `Cannot find module '../../src/config/env.ts'`（テストが 0 件で、スイートが失敗） | 64 件成功。`pnpm typecheck`・`pnpm lint` も成功 |
| 3 | `pnpm vitest run tests/utils/sanitize.test.ts tests/utils/logger.test.ts` → `Cannot find module '../../src/utils/logger.ts'`・`'…/sanitize.ts'`（2 スイートとも失敗） | 52 件成功（`sanitize` 34・`logger` 18）。ここまでの通し実行は 3 ファイル・116 件成功 |
| 4 | `pnpm vitest run tests/utils/jst-date.test.ts` → `Cannot find module '../../src/utils/jst-date.ts'` | 24 件成功。`TZ=America/Los_Angeles` でも 24 件成功 |
| 5 | `pnpm vitest run tests/app.test.ts tests/startup.test.ts` → `app.test.ts` は `Cannot find module '../src/app.ts'`、`startup.test.ts` は 7 件すべて失敗（`Cannot find module '…/src/index.ts'`。起動の 2 件は 20 秒の待ちでタイムアウト） | 17 件成功（`app` 10・`startup` 7）。`pnpm check` で全 157 件成功 |
| 6 | `docker build` → `failed to read dockerfile: open Dockerfile: no such file or directory` | ビルド成功。確認は下の「Validation」 |
| 7 | ワークフローがない状態が RED。実装の後に `actionlint`・`yamllint` と、起動を断る手順の 3 通りの確認で GREEN | 下の「Validation」 |
| 8 | 文書のタスク。TC-NFR-05-01 は、一時的な誤りで、コマンドが失敗することを確かめた | 下の「TC-NFR-05-01」 |

### 作成・変更したファイル

| ファイル | 操作 | 行 |
|---|---|---|
| `.gitignore` | UPDATE | +11 |
| `.yamllint` | UPDATE | +4 |
| `AGENTS.md` | UPDATE | +7 / -4（7 行目・25 行目・markdownlint の行・「CI はまだない」の行だけ。環境の表には触れていない） |
| `docs/PRPs/prds/vivastack-invoice.prd.md` | UPDATE | Phase 2 の行の Status と PRP Plan のパスだけ（「完了」は `-` のまま。PR のマージ日を書く欄で、メインのセッションが戻した） |
| `app/package.json`・`app/tsconfig.json`・`app/vitest.config.ts`・`app/.env.example` | CREATE | 33・20・12・12 |
| `app/biome.json` | （ユーザーが作成済み） | 13 |
| `app/pnpm-lock.yaml` | CREATE（生成物） | 2,005 |
| `app/src/config/env.ts` | CREATE | 93 |
| `app/src/utils/sanitize.ts`・`logger.ts`・`jst-date.ts` | CREATE | 80・81・21 |
| `app/src/app.ts`・`index.ts` | CREATE | 45・42 |
| `app/Dockerfile`・`app/.dockerignore` | CREATE | 14・5 |
| `.github/workflows/ci.yml` | CREATE | 93 |
| `app/tests/helpers.ts`・`app.test.ts`・`startup.test.ts`・`config/env.test.ts`・`utils/{sanitize,logger,jst-date}.test.ts` | CREATE | 計 965 |
| `docs/PRPs/reports/phase-2-app-foundation-report.md` | CREATE | このファイル |
| `docs/PRPs/plans/phase-2-app-foundation.plan.md` | UPDATE・MOVE | `completed/` に移し、「スライス」の表を更新 |

- 本番コード（テスト・文書・`pnpm-lock.yaml` を除く）: **579 行・16 ファイル**（レビューの修正の後。修正の前は 557 行）。内訳は `src/` 362 行、`ci.yml` 93 行、設定ファイル・`Dockerfile`・`.gitignore` など 124 行。
- 上限（600 行・15 ファイル）に対して、行数は収まり、ファイルは 1 つ超える（計画で理由を書いてある）。

### 計画からの逸脱

1. **`tests/helpers.ts` の作り方（順序だけ）**: 計画は Task 2 で `helpers.ts` 全体を書くが、`createCapturingLogger` は Task 3 のロガーを import するので、Task 2 の RED が「ロガーがない」ことで二重に失敗する。Task 2 では `validEnv` だけを置き、Task 3 で `createCapturingLogger` を足した。最終のファイルは計画と同じ。
2. **`AGENTS.md` の markdownlint のコマンド**: 計画の Validation Commands と `AGENTS.md` は `markdownlint-cli2 "**/*.md"` だが、`app/` で `pnpm install` した後は `app/node_modules` の文書（LICENSE など）を拾って失敗する（試作では `node_modules` がなかったので気付けなかった）。設定ファイルは計画の範囲外なので触らず、コマンド側で `markdownlint-cli2 "**/*.md" "#**/node_modules"` とし、`AGENTS.md` の「コマンド」に反映した。この形で 781 ファイル・0 件。
3. **gitleaks のコマンド**: 手元の gitleaks は `git` サブコマンドがない古い版だった。計画の指示（「版が古く git がなければ detect に読み替える」）のとおり `gitleaks detect --redact --no-banner` を使った。CI は計画どおり 8.30.1 を入れ、`gitleaks git` を使う（ダウンロードした tar.gz の sha256 が `ci.yml` の値と一致することは確認した）。
4. **テストの整形**: Biome の `lint`（`biome ci`）が整形の差を指摘したので、`biome format --write` をテストファイルだけに掛けた（設定は変えていない）。`env.test.ts` の 1 件のテスト名を、実際の挙動に合わせて「`APP_ENV` がないとき、ほかの規則が決まらないので `APP_ENV` だけを示す」に改めた。
5. 計画に書いてあるテスト以外に、`logger.test.ts` で「イベント名が文字列でない」「`problems` が配列でない」「項目の getter が例外を投げる」、`app.test.ts` で「`Error` でない値を throw」を足した（計画の表の「ログの項目が読めない」「壊れたエラー」の具体化）。

### Validation

すべて `/home/biba/works/vivastack-invoice-agent` で実行した結果。

| 検証 | 結果 |
|---|---|
| `cd app && pnpm install --frozen-lockfile` | 成功 |
| `pnpm lint`（`biome ci .`、Biome 2.6.11） | 成功（17 ファイル） |
| `pnpm typecheck`（`tsc --noEmit`、TypeScript 7.1.2） | 成功 |
| `pnpm test:coverage`（Vitest 5.1.2） | 6 ファイル・157 件すべて成功。行 84.74%（100/118）・文 85.07%・分岐 90.78%・関数 91.66%。閾値（行 80%）を満たす |
| `pnpm check` | 成功（終了コード 0） |
| ビルド | ビルドの工程はない（計画の D1）。`docker build` でイメージ（263,633,174 バイト）を作り、成功 |
| コンテナ: 設定なしで起動 | `exit=1`、`config.invalid`（`APP_ENV must be "dev" or "prod"`） |
| コンテナ: `--env-file .env.example` で起動 | `/healthz` が `{"status":"ok"}`、起動のログに方針と件数（アドレスなし）、`docker stop` は 0.44 秒で終了 |
| イメージに `src/.env` が入らない | `src/.env` を一時的に作ってビルドし、`COPY src` が CACHED（内容が変わらない）、イメージ内の `src` に `.env` がないことを確認 |
| `actionlint` | 成功 |
| `yamllint .` | エラー 0（`.yamllint` に `ignore` を足したため、`pnpm-lock.yaml`・`node_modules/` は対象外） |
| `markdownlint-cli2 "**/*.md" "#**/node_modules"` | 0 件（781 ファイル） |
| `(cd .claude/hooks && npm test)` | 27 ファイル成功・失敗 0 |
| `node --test .codex/hooks/run.test.js .agents/hooks/run.test.js .agents/*.test.js` | 53 件成功 |
| `node --test .claude/scripts/lib/viva-knowledge.test.js "scripts/**/*.test.js"` | 106 件成功 |
| `gitleaks detect --redact --no-banner`（履歴 22 commits） | 検出 0 件 |
| `gitleaks detect --no-git --redact`（`app/`・`.github/`・`docs/PRPs/plans/`） | 検出 0 件 |
| `git check-ignore app/.env app/.env.local` | 2 行 |
| `git check-ignore app/.env.example`・追跡中のファイルの検査 | 出力なし（終了コード 1） |
| ピン止めした Action の SHA | `git ls-remote` で、`actions/checkout` v7.0.1・`pnpm/action-setup` v6.1.1（注釈付きタグの先の commit）・`actions/setup-node` v7.2.0 と一致 |
| `ci.yml` の「起動を断る」手順（`bash -e`、`docker` を差し替えて 3 通り） | ①設定なし → 成功（終了コード 0）②設定ありで起動し続ける → 124 で失敗 ③別の理由で終了コード 1（`config.invalid` なし）→ 失敗 |
| `ci.yml` の「`/healthz` の確認」手順 | 手元で実行して成功（初回の接続の切断は `--retry-all-errors` で再試行され、`{"status":"ok"}`） |
| ポート使用中（手動の確認） | 2 つ目のプロセスが `process.crashed`（`EADDRINUSE`、安全な項目だけ）を記録して終了コード 1。1 つ目は `SIGTERM` で終了コード 0 |
| `console.` の使用 | `app/src/` に 0 件 |

### TC-NFR-05-01（手元の確認）

CI と同じコマンドで、一時的に誤りを作って確かめ、すべて戻した（`app/` の `pnpm check` は戻した後に成功）。

| 場合 | 一時的な誤り | コマンド | 結果 |
|---|---|---|---|
| 型エラー | `src/tmp-type-error.ts` に `const wrong: number = 'not a number'` | `pnpm typecheck` | `TS2322`、終了コード 2 |
| テストの失敗 | `tests/tmp-fail.test.ts` に `expect(1).toBe(2)` | `pnpm test:coverage` | 1 件失敗（157 件成功）、終了コード 1 |
| 行カバレッジ不足 | `src/tmp-uncovered.ts`（分岐 40 個の使われない関数） | `pnpm test:coverage` | テストは全件成功、`Coverage for lines (62.89%) does not meet global threshold (80%)`、終了コード 1 |

### GitHub での確認（2026-12-23、メインのセッション）

- PR #5 の初回の実行は、`App checks`（45 秒）・`Hook and script tests`（32 秒）とも成功した。gitleaks は 25 commits を検査し、検出は 0 件だった。
- TC-NFR-05-01：捨ての PR #6 に誤りを 1 つずつ push し、`App checks` がそれぞれ失敗することを確かめた。PR は閉じ、ブランチは消した。

| 場合 | 失敗した手順 | 出力 |
|---|---|---|
| 型エラー | Type check | `error TS2322` |
| テストの失敗 | Test with coverage | `expected 1 to be 2` |
| 行カバレッジ不足 | Test with coverage | `Coverage for lines (69.32%) does not meet global threshold (80%)` |

- **見つかった問題：**型エラーの回で、変更と関係のない `Hook and script tests` も失敗した（PR #5・#6 の 5 回のうち 1 回）。既存の `.claude/hooks/tests/sanitize.test.js:58` が 1 秒未満を求めるのに対し、ランナーで 1,017 ms 掛かったためである（手元では約 370 ms）。
- **計画からの逸脱：**上のテストの上限を 1 秒から 5 秒に変えた。計画は `.claude/hooks/` を変えないとしていたが、ユーザーに確かめて直した（#5 が先にマージされたので、追加の PR に入れた）。フックの本体は変えていない。

### 受入基準との対応

| 受入基準 | 状態 |
|---|---|
| PR で静的検査・型検査・テスト・ビルドが動く | `ci.yml` を作り、各手順を手元で確認。ランナーでも PR #5 で成功 |
| 必須の環境変数がないか、許可リスト（`prod` 以外）・承認者が空だと、起動時に失敗する | 達成（単体テストと `startup.test.ts`） |
| `.env` が git の対象外 | 達成 |
| TC-FR-05-10（起動の部分）・TC-FR-07-05・TC-NFR-02-03 のテストが CI で通る | テストは手元で成功。CI での実行は PR の後 |
| TC-NFR-05-01 の 3 つの場合で、コマンドが失敗することを確かめた記録がある | 達成（上の表）。PR の上でも #6 で確認した |
| NFR-06 のテストが CI で通る | テストは手元で成功。CI での実行は PR の後 |
| 行カバレッジ 80% 以上 | 84.74% |
| `AGENTS.md` の説明が、今の状態と合っている | 更新済み |

### Completion Checklist

- [x] `console` を使っていない。ログに自由な文字列の項目がない
- [x] テスト・例・CI に、実在のアドレスや秘密の値がない（`example.com` だけ。トークンの形の文字列は `join` で組み立て）
- [x] TC-NFR-05-01 の確認で作った一時的な誤りが残っていない
- [x] `VCW_DISABLED_HOOKS` は変えていない
- [x] NOT Building の項目に手を付けていない（`infra/`・`scripts/`・`slack/`・`.claude/`・`.codex/`・`.agents/` は無変更）
- [x] 確認のために作ったコンテナ・イメージ（`vivastack-invoice-app:local`・`:ci`）・子プロセス・一時ファイルは残していない（ベースイメージ `node:26-slim` はキャッシュとして残る）

### レビューの修正

レビュー記録（`docs/PRPs/reviews/phase-2-app-foundation-review.md`）の R1-1〜R1-7 を直した。テストを先に直して失敗を確かめてから、コードを直した。

| ID | 直したこと |
|---|---|
| R1-1 | `maskText` の入口で、長さが `MAX_MASKED_TEXT_LENGTH`（256）を超えたら `[invalid]` にする。テスト：上限ちょうどは通り、+1 は `[invalid]`。上限ちょうどでも住所は伏せる。10 万字が 1 秒未満で終わる（修正の前は 4.7 秒で失敗） |
| R1-2 | `addRoutes` の後、`handleError` の前に、404 と `{ error: 'not_found' }` を返す処理を足した（ログなし）。テスト：404・JSON・パスの中身が応答にない・ログが空・`addRoutes` のルートは通る |
| R1-3 | `cause` の深さのテストを `toBe(3)` にし、`first` を消した（変数名は `chain`・`causeCount`） |
| R1-4 | 呼び出し位置は、アプリのディレクトリ（`import.meta.url` から求める）の下で `..` を含まないものと `node:` だけを出す（`file://` 付きも同じ）。`maskText` は重ねていない。テスト：偽の行・偽のファイル ID のパス・`app/../` の行が出ない。アプリのコード・`node_modules/.pnpm/express@…`・`node:`・`file://` の位置は残る。`/app/src/…` のテストは、アプリのディレクトリから組み立てる形にした |
| R1-5 | `startup.test.ts` に、塞いだポートを `PORT` に渡して起動し、終了コード 1 と `process.crashed`（`EADDRINUSE`）を確かめるテストを足した（塞いだサーバーは `finally` で閉じる）。振る舞いは変えていないので、このテストは足した時点で成功した |
| R1-6 | `logger.test.ts` の「writes to the standard output …」を消した（標準出力は `startup.test.ts` が見ている）。不要になった `createLogger` の import も消した |
| R1-7 | 上の「作成・変更したファイル」の `AGENTS.md`（+7 / -4）と PRD の行を直した |

- `@` を含むパスは `express@5.x` のために通すので、アプリのディレクトリの下にある偽の行（`at <アプリのディレクトリ>/src/victim@example.com.ts:1:1`）は出る。メッセージを書き換えられる経路が今はないため、この範囲に留めた。
- 検証（`/home/biba/works/vivastack-invoice-agent/app` で `pnpm check`）：lint 成功（17 ファイル）、型検査成功、6 ファイル・164 件すべて成功。行カバレッジ 85.93%（110/128）・文 86.11%・分岐 90.47%・関数 91.83%。`markdownlint-cli2 "docs/PRPs/**/*.md"` は 0 件（8 ファイル）。
- 本番コードの大きさ：579 行・16 ファイル（`sanitize.ts` +18、`app.ts` +4）。

#### 2 回目の指摘（R2-1・R2-2）

テストを先に足して、6 件が失敗することを確かめてから直した（失敗の内訳：`async` の行 1・メッセージの偽の行 4・`message` の getter が例外を投げるエラーの確認 1。最後の 1 件は、スタックを読む時点で例外になり位置が空になる V8 の挙動のため、後で「例外にならない」確認に改めた）。

| ID | 直したこと |
|---|---|
| R2-1 | `codeLocations` が、エラーの `message`（`read` で読み、文字列のときだけ）を行に分けて trim し、同じ行をスタックから除く。そのあとの場所の制限（アプリのディレクトリの下と `node:`）は今のまま。`cause` の中のエラーにも同じ処理が効く。テスト：`at <APP_DIR>src/victim@example.com.ts:1:1` と `at node:<ファイル ID>:1:1` が、最後の行・途中の行・前後に空白がある行・`cause` の中で出ず、本物の位置は残る。作成後に `message` を書き換えたエラーで本物の位置が残り例外にならない。`message` が数値・`undefined`・getter が例外を投げるときも例外にならない。**限界：** 作成後に書き換えたエラーの古いメッセージの偽の行は除けない（コードのコメントに記載） |
| R2-2 | `CODE_LOCATION` の先頭を `^at (?:async )?(?:.+ \()?` にした。テスト：`at async file://…/index.ts:5:3`（括弧なし）と `at async Layer.handle (file://…)`（括弧あり）の位置が残る |

- 上の「アプリのディレクトリの下にある偽の行は出る」は、R2-1 で除けるようになった（作成後に `message` を書き換えた場合を除く）。
- 検証（`app` で `pnpm check`）：lint 成功（17 ファイル。`biome format --write` を 2 ファイルに掛けた、設定は変えていない）、型検査成功、6 ファイル・173 件すべて成功（+9 件）。行カバレッジ 86.25%（113/131）・文 86.57%・分岐 89.53%・関数 92.15%。`markdownlint-cli2 "docs/PRPs/**/*.md"` は 0 件（8 ファイル）。
- 本番コードの大きさ：590 行・16 ファイル（`sanitize.ts` が 80 行から 91 行）。

### 見つかった問題・残った問題

1. **markdownlint の設定**: `app/` で `pnpm install` した環境では、`markdownlint-cli2 "**/*.md"` が `node_modules` の文書で失敗する。今は `AGENTS.md` のコマンドに除外を足して対応した。設定ファイル（`.markdownlint-cli2.jsonc` の `ignores` など）で直すかは、メインのセッションが決める（計画の範囲外）。
2. **`index.ts` のカバレッジは 0%**: 子プロセスで動かすので計測されない（計画のとおり）。行カバレッジの余裕は約 4.7 ポイント。処理を増やすときは `app.ts` など、計測される場所に置く。
3. **CI の GitHub 上の初回の実行**: 確認済み。固定した `pnpm/action-setup` と pnpm 12 の組み合わせも動いた。
4. **commit のとき `security-trigger` が止める見込み**: 計画の Notes のとおり、`security-reviewer` のレビューの後に印を付ける。
5. 計画の Phase 3 への引き継ぎ・Phase 4 への引き継ぎは、計画の Notes のとおり（このフェーズでは変更なし）。

## Next Steps

- [ ] レビュー（`security-reviewer`・`typescript-reviewer`）
- [ ] `/verify`・commit・`/prp-pr`
- [ ] PR で `App checks` と `Hook and script tests` が成功することと所要時間を確かめる
- [ ] 捨ての PR で、型エラー・テストの失敗・カバレッジ不足のそれぞれで CI が失敗することを確かめて閉じる（TC-NFR-05-01）
