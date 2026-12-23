# レビュー記録: アプリの土台と CI（phase 2）

- 計画: docs/PRPs/plans/completed/phase-2-app-foundation.plan.md
- レポート: docs/PRPs/reports/phase-2-app-foundation-report.md
- ブランチ: feat/phase-2
- スライス: 1 / 1

## 1 回目（2026-12-23）

- 対象: 未 commit の全変更（本番コード 557 行・16 ファイル。`app/pnpm-lock.yaml` を除く）。タスクごとのチェックポイントはレポートのスライス 1 の節
- レビュー役: code-reviewer（sonnet）、typescript-reviewer（sonnet）、security-reviewer（sonnet）
- 件数（重複をまとめた後）: CRITICAL 0 / HIGH 0 / MEDIUM 3 / LOW 13
- 修正前: 2 回目の節に書く（この記録を書いた後に取るため）

| ID | 重大度 | 場所 | 指摘 | 修正案 | 判断 | 状態 | 対応 |
|---|---|---|---|---|---|---|---|
| R1-1 | MEDIUM | `app/src/utils/sanitize.ts:3-4,28` | `maskText` の正規表現が、空白のない長い文字列で長さの 2 乗の時間を使う（実測：4 万字で約 0.7 秒、10 万字で 4.7 秒）。同期の処理なので、その間すべてのリクエストが止まる。今は長い値が届かないが、Phase 4 で依頼文に由来する値が入ると届く | `maskText` の入口で長さを制限し、超えたら `[invalid]` にする。上限の境目と、長い文字列が短い時間で終わることのテストを足す | 直す（量指定子の上限だけでは、伏せ残しが出るので使わない） | fixed | `sanitize.ts`：`maskText` の入口で 256 字（`MAX_MASKED_TEXT_LENGTH`）を超えたら `[invalid]`。境目・長い文字列のテストを足した |
| R1-2 | MEDIUM | `app/src/app.ts:32-40` | ルートにないリクエストに、Express の既定の HTML（`Cannot GET /<パス>`）を返す。ほかのエラーは JSON で、パスの中身も応答に写る | `addRoutes` の後、`handleError` の前に、404 と `{ error: 'not_found' }` を返す処理を足し、テストする | 直す（ログは足さない。Cloud Run のリクエストのログに残る） | fixed | `app.ts`：`handleError` の前に 404 と `{ error: 'not_found' }` を返す処理を足した（ログなし）。`app.test.ts` にテストを足した |
| R1-3 | MEDIUM | `app/tests/utils/sanitize.test.ts` の `cause` の深さのテスト | `toBeLessThanOrEqual(3)` なので、`cause` をまったく出さなくても通る。`first` は意味のない確認 | `toBe(3)` にし、`first` を消す | 直す | fixed | `sanitize.test.ts`：`toBe(3)` にし、`first` を消した |
| R1-4 | LOW | `app/src/utils/sanitize.ts:16,45-46` | メッセージに `at /victim@example.com.js:1:1` の形の行があると、呼び出し位置としてそのまま出る | 出す位置を、アプリのディレクトリの下と `node:` に限る | 直す（NFR-06 に当たる。`maskText` は重ねない。pnpm のパスの `express@5.x` に当たり、位置が消えるため） | fixed | `sanitize.ts`：位置はアプリのディレクトリの下（`..` なし）と `node:` に限った（`file://` 付きも）。偽の行・偽のパスのテストを足し、`/app/src` のテストはアプリのディレクトリから組み立てる形にした |
| R1-5 | LOW | `app/tests/startup.test.ts` | ポートが使用中で起動に失敗する経路（`process.crashed`、終了コード 1）が、手動でしか確かめられていない | 塞いだポートを `PORT` に渡すテストを足す | 直す | fixed | `startup.test.ts`：塞いだポートで起動し、終了コード 1 と `process.crashed` を確かめるテストを足した（振る舞いは変更なし） |
| R1-6 | LOW | `app/tests/utils/logger.test.ts:173-175` | 「標準出力に書く」というテストが、例外が出ないことしか見ていない | 実際に確かめることに合わせて名前を直すか、書き込みを確かめる。`startup.test.ts` が標準出力を見ているので、消してもよい | 直す | fixed | `logger.test.ts`：「標準出力に書く」のテストを消した（`startup.test.ts` が見ている） |
| R1-7 | LOW | レポートの「作成・変更したファイル」 | `AGENTS.md` の削除は 3 行でなく 4 行。PRD の「完了」は変えていない（マージ日を書く欄） | 数字と説明を直す | 直す | fixed | レポートの `AGENTS.md`（+7 / -4）と PRD の行の説明を直した |
| R1-8 | LOW | `app/src/utils/logger.ts` の `toOutput` | 1 項目の getter が例外を投げると、`error` を含む全項目が `[invalid]` になる | 項目ごとに `try` を置く | 記録だけ（イベント名と重大度は残る。渡すのは手元で組み立てた値） | open | |
| R1-9 | LOW | `app/src/utils/sanitize.ts:49-61` | `AggregateError` の中身、別の realm の `Error`、Google API の `reason` が落ち、原因を区別しにくい | `reason` を識別子として出す、`Error.isError` を使う | Phase 4 への引き継ぎ（クライアントを足すときに決める） | open | |
| R1-10 | LOW | `app/src/utils/sanitize.ts:9-12` | 英字だけの `code`・`name` は、氏名でも通る | - | 記録だけ（人名が入る経路がない） | open | |
| R1-11 | LOW | `app/src/utils/jst-date.ts` | `addDays` が `YYYY-MM-DD` 以外（`20260731`、時刻つき）も受け付ける | 形を先に確かめる | Phase 4 への引き継ぎ（今は呼び出し元がない） | open | |
| R1-12 | LOW | `app/src/config/env.ts:54` | `PORT` が `0x1F90`・`1e3` を通す | `^\d{1,5}$` を先に確かめる | 記録だけ（計画の P-13） | open | |
| R1-13 | LOW | `app/src/config/env.ts:49-50,63-66` | `prod` の許可リストが `,` だけでも「制限なし」になる | 区切りだけの値は失敗にする | 記録だけ（計画の P-3 で、起動のログで気付けるようにした） | open | |
| R1-14 | LOW | `.gitignore`（既存の行） | `app/src/` の下の `lib`・`build`・`env`・`target` などの名前のディレクトリが、黙って無視される | 根元に固定するか、`!app/src/**` を足す | 記録だけ（commit から漏れれば CI が import の失敗で赤くなる） | open | |
| R1-15 | LOW | `.github/workflows/ci.yml:3-5` | main への直接の push は検査されない | main への push でも同じ検査を動かす | Phase 3 への引き継ぎ | open | |
| R1-16 | LOW | `app/src/app.ts:12`、`index.ts`、`logger.ts:29,74`、`package.json:6`、`vitest.config.ts` | 型のキャスト、`number` という関数名、SIGTERM の強制終了のタイマー、`.env` がないときの `dev`、分岐のカバレッジの基準など、書き方の提案 | - | 記録だけ | open | |

## 2 回目（2026-12-23）

- 対象: 1 回目の後の修正の差分（`git diff 2917cbb0a9d08848d1a5c0e3166702c1aeab3fa6 30b79d20731669b16fcd3c587e5aa8d9e976d3e6`）と、1 回目の直した指摘
- レビュー役: typescript-reviewer（sonnet）、security-reviewer（sonnet）。code-reviewer は、差分がインフラの定義にも受入基準のテストにも触れないので呼んでいない。R1-5・R1-7 はメインのセッションが差分で確かめた
- 件数（重複をまとめた後）: CRITICAL 0 / HIGH 0 / MEDIUM 1 / LOW 2
- 1 回目の指摘: R1-1〜R1-7 はすべて直っている。R1-4 は、残った形を R2-1 とした
- 確かめたこと: `CODE_LOCATION` の処理時間は長さにほぼ比例し、数 MB の行でも 22 ms 以下

| ID | 重大度 | 場所 | 指摘 | 修正案 | 判断 | 状態 | 対応 |
|---|---|---|---|---|---|---|---|
| R2-1 | MEDIUM | `app/src/utils/sanitize.ts` の `codeLocations` | メッセージに混ぜた偽の行のうち、アプリのディレクトリの下に見せかけたもの（`at /app/src/victim@example.com.ts:1:1`）と、`node:` で始まるもの（`at node:<ファイル ID>:1:1`）が、そのまま出る（どちらも実測） | メッセージに由来する行を除く | 直す（`error.message` の行と同じ行を、スタックから除く。今の場所の制限も残す。行数で飛ばす方法は、作成後に `message` を書き換えたエラーで本物の行を失うので使わない） | fixed | `codeLocations` が `message`（`read` で読み、文字列のときだけ）の行を trim して、同じ行をスタックから除く（`cause` にも効く）。作成後に `message` を書き換えたエラーの古い偽の行は残る限界をコメントに書いた。テストは `sanitize.test.ts` |
| R2-2 | LOW | `app/src/utils/sanitize.ts` の `CODE_LOCATION` | `at async file:///…/index.ts:5:3` のような、括弧のない `async` の行で位置が落ちる（1 回目より前からある） | 先頭を `^at (?:async )?(?:.+ \()?` にする | 直す（障害の位置が分からなくなるため） | fixed | `CODE_LOCATION` の先頭を `^at (?:async )?(?:.+ \()?` にした。括弧なし・ありの `async` 行のテストを足した |
| R2-3 | LOW | `app/src/utils/sanitize.ts` の `CODE_LOCATION` | 空白などを含むディレクトリに置くと、位置がすべて落ちる | 前からの比較にする | 記録だけ（コンテナでは `/app/` に決まっていて起きない） | open | |

## 3 回目（2026-12-23）

- 対象: 2 回目の後の修正の差分（`git diff 7fa71134ffda2251d176ad7b84745c6f774b37ad 02808a53cd1145d51f7bb81bb68179e5affd3861`）と、R2-1・R2-2
- レビュー役: typescript-reviewer（sonnet）、security-reviewer（sonnet）
- 件数（重複をまとめた後）: CRITICAL 0 / HIGH 0 / MEDIUM 1 / LOW 3
- 2 回目の指摘: R2-1・R2-2 は直っている（`\r\n`・U+2028・`cause`・`AggregateError` の形でも、偽の行が出ないことを実測）。処理時間は長さにほぼ比例し、20 MB でも 0.2 秒以下
- CRITICAL・HIGH の `open` が 0 件なので、レビューを終える

| ID | 重大度 | 場所 | 指摘 | 修正案 | 判断 | 状態 | 対応 |
|---|---|---|---|---|---|---|---|
| R3-1 | MEDIUM | `app/src/utils/sanitize.ts` の `codeLocations` | 別のエラーの `stack` をメッセージに埋め込んで投げ直すと（`new Error(inner.stack)`）、呼び出し側の本物の行もメッセージの行と一致し、投げた場所の行のほかは落ちる（実測） | スタックの先頭の見出し（`name: message`）を位置で除き、合わないときだけ行ごとに除く | 直さない：今のコードにこの書き方はなく、投げた場所は残る。漏えいを防ぐほうを優先する。Phase 4 への引き継ぎとして、エラーを包むときは `stack` を埋め込まずに `cause` を使う（`cause` なら両方の位置が残る） | open | |
| R3-2 | LOW | 同上 | クラスの `name` に改行と偽の行があると出る | R3-1 の修正案で直る | 記録だけ（`name` はコードが決める値で、外から入る経路がない） | open | |
| R3-3 | LOW | `app/src/utils/sanitize.ts:23` | `CODE_LOCATION` のコメントが、メッセージの行を除く役割も持つように読める | 役割を書き分ける | 記録だけ | open | |
| R3-4 | LOW | `app/tests/utils/sanitize.test.ts` | `message` を書き換えたエラーで古い偽の行が残る、という限界をテストで固定していない | 限界として確認を足す | 記録だけ（コードのコメントに書いた） | open | |
