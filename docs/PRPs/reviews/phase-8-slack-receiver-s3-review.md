# レビュー記録: Slack の受け口の分離（phase 8）スライス 3

- 計画: docs/PRPs/plans/completed/phase-8-slack-receiver.plan.md
- レポート: docs/PRPs/reports/phase-8-slack-receiver-report.md
- ブランチ: feat/phase-8-s3
- スライス: 3 / 6

## 1 回目（2026-12-24）

- 対象: 未 commit の全変更（16 ファイル、本番コード 149 行追加・39 行削除・7 ファイル）。チェックポイントはレポートのスライス 3 の節
- レビュー役: code-reviewer（sonnet）、typescript-reviewer（sonnet）、security-reviewer（sonnet）
- 件数: CRITICAL 0 / HIGH 0 / MEDIUM 5 / LOW 7（重複をまとめた後）
- 修正前: `16dc30f4fb72c0bc66729d8a52f34502e9d73f91`（このファイルを足す前）

| ID | 重大度 | 場所 | 指摘 | 修正案 | 判断 | 状態 | 対応 |
|---|---|---|---|---|---|---|---|
| R1-1 | MEDIUM | `app/src/index.ts:95` | （code・ts）設定の 2 つのアカウントを認証に渡す結線を、どのテストも通らない。取り違えると、受け口のアカウントが `/internal/*` をすべて呼べる。`app.test.ts` も本番の組み立てを使っていない | `createInternalOidcAuth` が設定から直接アカウントを取る形にし、`loadConfig` の値でテストする。`app.test.ts` もこの関数を使う | 直す | fixed | `createInternalOidcAuth(config, logger, verifier?)` が設定を直接受ける形に（`oidc-auth.ts`・`index.ts`）。`task-auth.test.ts`・`app.test.ts` が同じ関数を使い、入れ替えると落ちることを確認 |
| R1-2 | MEDIUM | `app/src/handlers/internal-prepare.ts:79` | （security）受け口と本体のペイロードの形がずれると、依頼が 200 で捨てられる。「本体が新旧の両方を受ける」規則を確かめる仕組みがない（前からある設計） | 今の受け口が作るペイロードを固定した値にして、本体の検査が受け付けることをテストする | 直す（テストだけ。再試行の動きは変えない） | fixed | `task-auth.test.ts` に固定したペイロード（`PAYLOAD_OF_RECEIVER_V1`）を置き、本体の検査が受け付けること・受け口が同じものを作ることを確認。本番コードは変更なし |
| R1-3 | MEDIUM | `app/src/app.ts:96` | （ts）`prepare` を専用のルーターに移したので、残った `/internal` の `express.json` は、404 の前に本文を読むだけになった | 消す | 直す | fixed | `app.ts` の `/internal` の `express.json` を削除 |
| R1-4 | MEDIUM | `app/tests/app.test.ts:437` | （ts）パスの表記ゆれのテストが 403 と 404 のどちらでも通り、次の表と重なる | 行ごとに期待する値を持たせて 1 つにまとめる | 直す | fixed | `app.test.ts` の 2 つの表を 1 つにし、行ごとに …-intake と …-tasks の期待値を `toBe` で確認 |
| R1-5 | MEDIUM | `app/tests/receiver/task-auth.test.ts` | （ts）Cloud Tasks への呼び出しが見つからないと、原因の分からない `SyntaxError` で落ちる | 見つかったことを先に確かめる | 直す | fixed | `task-auth.test.ts` で呼び出しが見つかったことを先に `expect` |
| R1-6 | LOW | `app/src/app.ts:34` | （security）トークンのない `OPTIONS /internal/tasks/prepare` に、Express が認証の前に 200 を返す（実際に動かして確かめた。処理には届かない） | POST 以外はルーターを抜けて、既定の認証に進める | 直す（既定拒否に例外を作らない） | fixed | `app.ts` の `createPrepareRouter` が POST 以外を `next('router')` に。OPTIONS のテストを `app.test.ts` に追加（先に失敗を確認） |
| R1-7 | LOW | `infra/README.md` の 10 | （code）このスライスのマージより前の実行を再実行すると、古い `deploy.yml` が本体だけを古くする。Slack の切り替えの後だと、依頼がすべて 403 になる | 再実行しないことを書く | 直す | fixed | `infra/README.md` の 10 に、このスライスのマージより前の実行は再実行しない旨を追記 |
| R1-8 | LOW | `app/tests/receiver/task-auth.test.ts` | （ts）`as never`、1 つのテストに 3 つの確認、サーバーの終了を待たない | そろえて分ける | 直す | fixed | `task-auth.test.ts`：`as LoginTicket`、3 つのテストに分割、サーバーの終了を待つ |
| R1-9 | LOW | `infra/modules/gcp-app/{service,identities,alert}.tf` | （code・security）コメントが古い（「今の本体は読まない」）。`alert.tf` は、Cloud Tasks を通さない 403 が対象外だと書いていない | コメントを直す | 直さない：infra はコードと分ける規則なので、スライス 6 で直す（引き継ぎに書く） | open | |
| R1-10 | LOW | `.github/workflows/deploy.yml:103` | （security）`$RUNNER_TEMP` のスクリプトは、後から足した step が書き換えられる。今、書き換えられる経路はない | 1 つの step にまとめる | 直さない：step を分けたほうが、どちらで失敗したかが分かる | open | |
| R1-11 | LOW | `app/src/app.ts` | （ts）2 つの認証が同じ型なので、入れ替えても型検査を通る。`createPrepareRouter` の JSDoc に `@param` がない | 型を分ける、JSDoc を足す | 直す（JSDoc だけ。入れ替えは R1-1 のテストで分かる） | fixed | `app.ts` の `createPrepareRouter` の JSDoc に `@param`・`@returns` を追加 |
| R1-12 | LOW | `app/src/config/receiver-env.ts` | （ts）同じアカウントが、受け口では `TASKS_INVOKER_SA_EMAIL`、本体では `TASKS_INTAKE_SA_EMAIL` という名前になる | コメントで明示する | 直さない：受け口の側では「自分のタスクの呼び出し元」で正しい。型のコメントに `…-intake` と書いてある | open | |

## 2 回目（2026-12-24）

- 対象: 1 回目の後の修正の差分（`git diff f65c1a991cdca9f0657a6f8bdd0688a00c5c4430 475874630f5bf9a8397e38965326d84ad2a0940d`）と、1 回目の指摘
- レビュー役: code-reviewer（sonnet）、typescript-reviewer（sonnet）、security-reviewer（sonnet）
- 件数: CRITICAL 0 / HIGH 0 / MEDIUM 0 / LOW 5（重複をまとめた後）
- 1 回目に `直す` とした指摘は、すべて直ったと確認された。`直さない` の理由にも、事実の誤りはなかった
- 修正: メインのセッション（コメントとテストだけ。本番コードの動きは変えていない）

| ID | 重大度 | 場所 | 指摘 | 修正案 | 判断 | 状態 | 対応 |
|---|---|---|---|---|---|---|---|
| R2-1 | LOW | `app/src/app.ts` | （security・ts）`/internal` に共通の本文の解析がなくなったので、後でルートを足す人が付け忘れると、本文が空になる | JSDoc に書く | 直す | fixed | `createApp` の JSDoc に書いた |
| R2-2 | LOW | `app/tests/app.test.ts` | （security）POST 以外を断る表に HEAD と PATCH がない | 足す | 直す | fixed | 2 行足した |
| R2-3 | LOW | `app/tests/app.test.ts` | （code）OPTIONS のテストのコメントが読みにくい | 書き直す | 直す | fixed | 書き直した |
| R2-4 | LOW | `app/tests/receiver/task-auth.test.ts` | （code）固定したペイロードのテストが落ちたとき、理由と規則が分からない | 拒否された項目と、規則を示す | 直す | fixed | 検査の `issues` を比べ、規則をメッセージに書いた |
| R2-5 | LOW | `infra/README.md` の 10 | （code）Slack の切り替えの後にスライス 3 を revert しても、依頼がすべて 403 になる（推測） | 先に Slack の向き先を戻すと書く | 直さない：切り替えはスライス 4 で行うので、戻し方と一緒にスライス 4 で書く（引き継ぎに書く） | open | |
