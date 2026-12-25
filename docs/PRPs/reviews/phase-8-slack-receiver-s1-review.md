# レビュー記録: Slack の受け口の分離（phase 8）スライス 1

- 計画: docs/PRPs/plans/completed/phase-8-slack-receiver.plan.md
- レポート: docs/PRPs/reports/phase-8-slack-receiver-report.md
- ブランチ: feat/phase-8
- スライス: 1 / 6

計画のレビュー（`architect`・`security-reviewer`）は、計画の「計画のレビュー」の節にある。

## 1 回目（2026-12-24）

- 対象: 未 commit の全変更（本番コード 616 行・12 ファイル）。タスクごとのチェックポイントはない（メインのセッションが実装したため）
- レビュー役: code-reviewer（sonnet）、typescript-reviewer（sonnet）、security-reviewer（sonnet）
- 件数: CRITICAL 0 / HIGH 1 / MEDIUM 7 / LOW 12（重複をまとめた後）
- 修正前: `1e7f2d39fa34ceacd908c76345d0d788a8e5958d`
- 修正: メインのセッション（スライス 1 は `/dev-workflow` の外で始めたため、`phase-implementer` を使っていない）

| ID | 重大度 | 場所 | 指摘 | 修正案 | 判断 | 状態 | 対応 |
|---|---|---|---|---|---|---|---|
| R1-1 | HIGH | `app/src/services/tasks-rest.ts` | （security・code）Cloud Tasks の 409 をすべて重複とみなす。`ABORTED` も 409 で返り、そのときはタスクがないのに 200 を返すので、依頼が黙って消える | 本文の `error.status` が `ALREADY_EXISTS` のときだけ重複にする | 直す | fixed | 直し、`ABORTED`・JSON でない本文・空の本文の 409 が失敗になるテストを足した |
| R1-2 | MEDIUM | `app/src/receiver/server.ts` | （security・typescript）署名の検証の前に、途中で切断するだけで ERROR のログを何件でも出せる | 切断は ERROR にしない | 直す | fixed | 本文の途中の切断はログを出さずに終える。テストを足した |
| R1-3 | MEDIUM | `app/src/services/tasks-rest.ts` | （security・typescript）同時の要求が、それぞれトークンを取りに行く。401 のときに、ほかの要求が取り直したトークンまで消す | 取得を 1 つにまとめ、断られた値だけを消す | 直す | fixed | `createTokenSource` に分けた。起動のときの先の取得とも共有する |
| R1-4 | MEDIUM | `app/src/services/tasks-rest.ts` | （security）401 のときに、その場でやり直さない | 同じ制限時間の中で 1 回だけやり直す | 直す | fixed | 直した。2 回目も 401 なら失敗にする |
| R1-5 | MEDIUM | `app/src/receiver/server.ts` | （typescript）切断された応答への書き込みのエラーで、プロセスが落ちうる | 切断済みなら書かない。`error` を受ける | 直す | fixed | 直し、投入の途中で切断されても応答を続けるテストを足した |
| R1-6 | MEDIUM | `app/src/receiver/server.ts` | （typescript）本文を残したまま 413 を返して閉じると、応答が届かないことがある | 残りを読み捨てる | 直す | fixed | `req.resume()` を足した |
| R1-7 | MEDIUM | `app/src/services/tasks-rest.ts` | （typescript）時間切れが `token_failed` に変わる。本文を捨てられないと、作成済みのタスクが失敗になる | 構文エラーだけを変え、捨てる処理の失敗は無視する | 直す | fixed | 直し、テストを足した |
| R1-8 | MEDIUM | `app/src/receiver.ts` | （code）設定から Cloud Tasks の要求までの結線を通るテストがない。値を入れ違えても気づけない | 組み立てを切り出し、署名付きの依頼を 1 件通す | 直す | fixed | `receiver/compose.ts` に分けた。すべて違う値の設定で確かめ、本体の検査にも通す |
| R1-9 | LOW | `app/src/receiver.ts` | （code、指摘は MEDIUM）本体にある、実行中のプロジェクトの確認がない | 軽いモジュールに分けて呼ぶか、省く理由を計画に書く | 直さない：食い違えば、別の環境のキューに権限がなく投入が失敗して分かる。起動を遅くしない。計画に理由を書いた | open | |
| R1-10 | LOW | `app/src/receiver/server.ts` | （security）署名の拒否のログがなく、鍵の食い違いに気づけない | 値を出さずに WARNING を残す | 直す | fixed | `slack.signature_rejected` を足した |
| R1-11 | LOW | `.github/workflows/ci.yml` | （code）受け口の CI が `/health` だけ | 署名なしが 401 になることを足す | 直す | fixed | 足した |
| R1-12 | LOW | `app/src/utils/slack-signature.ts` | （code）直接のテストがない | 境界の値のテストを足す | 直す | fixed | `tests/utils/slack-signature.test.ts` |
| R1-13 | LOW | `app/tests/receiver/startup.test.ts` | （typescript）ログの 1 行目を決め打ちしている。値が出ないことの確認が一部だけ | 行を探し、値そのもので確かめる | 直す | fixed | 直した |
| R1-14 | LOW | 各所 | （typescript）戻り値の型、重複した型、JSDoc の契約、`address()` の `as`、時間切れのテスト、`sharedFields` の固定 | それぞれ直す | 直す | fixed | 直した |
| R1-15 | LOW | `app/tests/receiver/startup.test.ts` | （code・typescript）読み込むファイルの数の上限（160）は、依存の更新で変わる | 主な検査は重いライブラリの有無にする | 直さない：両方を確かめている。上限を超えたら、`dev` で測り直すきっかけにする | open | |
| R1-16 | LOW | `app/src/receiver/server.ts` | （security）`content-length` が数値でないときに、上限の検査を通る | 明示して拒否する | 直さない：Node.js が先に 400 で断る（レビュー役が確認）。後ろのバイト数の検査もある | open | |

## 2 回目（2026-12-24）

- 対象: 1 回目の後の修正の差分（`git diff 1e7f2d39fa34ceacd908c76345d0d788a8e5958d 9fe7cb49cab8a289a8901ce2d90ddf8c4771db4f`）と、1 回目の指摘
- レビュー役: code-reviewer（sonnet）、typescript-reviewer（sonnet）、security-reviewer（sonnet）
- 件数: CRITICAL 0 / HIGH 1 / MEDIUM 3 / LOW 8（重複をまとめた後）
- 結果: 1 回目に直した指摘は、どれも解決を確認した（R1-5 は残りを R2-2 とした）

| ID | 重大度 | 場所 | 指摘 | 修正案 | 判断 | 状態 | 対応 |
|---|---|---|---|---|---|---|---|
| R2-1 | HIGH | `app/src/config/env.ts` | （typescript。security は MEDIUM）受け口は `…-intake` を求めるが、インフラにアカウントがなく、本体も受け付けない。このままデプロイすると動かない | 先に入れるか、順番を PR に書く | 直さない：誤指摘（受け口は配備されていない。アカウントはスライス 2、本体の許可はスライス 3 で入れ、切り替えはスライス 4。code-reviewer が、この順で各スライスを単独でマージできることを確認した）。順番は PR に書く | open | |
| R2-2 | MEDIUM | `app/src/receiver/server.ts` | （typescript・security）応答の途中で例外が出ると、`catch` の中の `send` がまた例外を投げ、プロセスが落ちうる | ヘッダを送った後なら切る | 直す | fixed | `send` の先頭で確かめる |
| R2-3 | MEDIUM | `app/tests/handlers/slack-events.test.ts` | （code）署名のヘッダの境界のテストが、スライス 5 でハンドラと一緒に消える | `slack-signature.test.ts` に移す | 直す | fixed | 移した |
| R2-4 | MEDIUM | 計画のタスク 6 | （code）署名の拒否を 1 件ごとに知らせると、外からの探りで鳴り続ける | 件数のしきい値を決める | 直す | fixed | タスク 6 に書いた |
| R2-5 | LOW | `app/src/services/tasks-rest.ts` | （typescript・security）すでに時間切れだと、待ちが止まらない | 先に確かめる | 直す | fixed | 先に確かめ、時間切れならトークンも取りに行かない |
| R2-6 | LOW | `app/src/config/env.ts` | （3 者）受け口でも、文言が「tasks」のまま | `role` を入れる | 直す | fixed | 直した |
| R2-7 | LOW | `app/tests/config/env.test.ts` | （code）本体が `…-intake` を拒否することのテストがない | 足す | 直す | fixed | 足した |
| R2-8 | LOW | `app/tests/receiver/` | （typescript）切断のテストが、サーバーの処理を待っていない。`@` の検査が広すぎる | 合図を待つ。検査を絞る | 直す | fixed | 接続の数が 0 になるのを待つ。`gserviceaccount` に絞った |
| R2-9 | LOW | `.github/workflows/ci.yml` | （code）401 でないときに原因が分からない | ログを出す | 直す | fixed | 直した |
| R2-10 | LOW | 計画 | （code）プロジェクトの確認を省く理由、上限を超える理由、タスク 7 のファイルの漏れ | 書く | 直す | fixed | 書いた |
| R2-11 | LOW | `app/src/services/tasks-rest.ts` | （typescript）トークンの先の取得の失敗を、ログに残さない | 警告を出す | 直さない：次の依頼が取り直し、それも失敗すれば `slack.enqueue_failed` が出る | open | |

- CRITICAL・HIGH の `open` は、誤指摘とした R2-1 だけなので、レビューを終わる
- R2-2〜R2-10 の修正は小さく、レビュー役には見せ直していない。メインのセッションが差分とテストで確かめた
