# レビュー記録: 前提検証と準備（phase 1、スライス 1）

- 計画: docs/PRPs/plans/completed/phase-1-prerequisites.plan.md
- レポート: docs/PRPs/reports/phase-1-prerequisites-report.md
- ブランチ: feat/phase-1
- スライス: 1 / 3

## 1 回目（2026-12-22）

- 対象: 未 commit の全変更（17 ファイル、本番コード約 600 行）。タスクごとのチェックポイントはレポートのスライス 1 の節。`.claude/settings.json` の変更はその後に足した
- レビュー役: code-reviewer（sonnet）、typescript-reviewer（sonnet）、security-reviewer（sonnet）
- 件数（重複をまとめた後）: CRITICAL 0 / HIGH 1 / MEDIUM 12 / LOW 13
- 修正前: 2 回目の節に書く（この記録を書いた後に取るため）

`D` は `scripts/phase-1/drive-share-check.js`、`DT` は `scripts/phase-1/drive-share-check.test.js`、`R` は `infra/README.md`。

| ID | 重大度 | 場所 | 指摘 | 修正案 | 判断 | 状態 | 対応 |
|---|---|---|---|---|---|---|---|
| R1-1 | HIGH | `D` の `grantSteps`（公開を待つループの後） | 最後の未ログインの確認の最中に SIGINT・SIGTERM を受けると、「解除する」と表示した後に、解除せず終了コード 0 で終わる（擬似で再現済み） | ループを抜けた後にも中断を確かめて投げる。再現するテストを先に書く | 直す | fixed | `D` grantSteps: ループを抜けた後にも中断を確かめて投げ、後始末に回す。再現するテストを先に書いて失敗を確かめた |
| R1-2 | MEDIUM | `D` の `grantSteps` のループ | 待ち時間と未ログインの確認を中断できず、シグナルから解除まで最大で約 35 秒公開が続く | `AbortController` で `sleep` と未ログインの確認を中断する。権限の変更の要求は中断しない | 直す | fixed | `D`: `AbortController` で `sleep` と未ログインの確認（`checkAnonymous`）を中断する。権限を変える要求は中断せず、終わるのを待ってから解除する |
| R1-3 | MEDIUM | `D` の `cleanupPublic` | 例外をすべて握りつぶし、理由が表示されない。1 件の削除の失敗で残りを消さず、確認もしない | 削除ごとに結果を記録して続け、最後の `listAnyone` だけで判定する。例外は `safeMessage` を通して表示する | 直す | fixed | `D` cleanupPublic: 削除ごとに HTTP の値と理由を表示して残りも続け、最後の `listAnyone` だけで判定する。想定外の例外も `safeMessage` で表示する |
| R1-4 | MEDIUM | `D` の `grant` の後始末の表示 | 最初の付与が 403 などで失敗し、何も公開していないときも「removed」と表示する | 削除した件数で文を分ける | 直す | fixed | `D`: 後始末の結果を削除した件数で分ける（0 件なら「no public permission was left」） |
| R1-5 | MEDIUM | `DT` のシグナルのテスト | 最初の付与の最中しか試していない。待ちの最中・2 回目の付与の最中・要求が失敗で終わる場合・後始末の最中、本物の `process` への結線が通っていない | 足りない経路のテストを足す。子プロセスに SIGINT を送るテストを 1 件足す（外部に接続しない形で） | 直す | fixed | `DT`: 待ちの最中・2 回目の付与・一覧・要求の失敗・後始末の最中・最後の確認の最中・SIGHUP のテストと、子プロセスへ実際の SIGINT を送るテスト（`sigint-child.fixture.js`）を足した |
| R1-6 | MEDIUM | `D` の `PERMISSION_ID_PATTERN` | `.`・`..` が通り、URL が正規化されて、権限ではなくファイルなどへの `DELETE` になる | `/^[A-Za-z0-9_-]{1,128}$/` にし、テストを足す | 直す | fixed | `D`: `PERMISSION_ID_PATTERN` を `/^[A-Za-z0-9_-]{1,128}$/` にし、`.`・`..` などを拒否するテストを足した |
| R1-7 | MEDIUM | `D` のシグナルの処理、`R` の 4-2 | 端末を閉じたとき（SIGHUP）は解除を試みない。強制終了・ツールの時間切れでは公開が残るが、手順書に注意がない | SIGHUP も扱う。手順書に、実行の時間の目安・時間切れを長くすること・強制終了の後は `status` か `revoke` を実行することを書く | 直す | fixed | スクリプトの分は済み（`D`: SIGHUP も SIGINT・SIGTERM と同じく扱う）。手順書の分も済み（`R` 4-2: `grant` は数分かかることがあり、Bash ツールでは `timeout` 600000 の前景で実行すること、強制終了・時間切れの後は `status` を実行し、公開が残っていれば `revoke` することを追記） |
| R1-8 | MEDIUM | `.claude/settings.json`、`R` の 2 | 拒否の設定で守れる範囲と、だれがファイルを作るかが手順書にない | 手順書に書く | 直す（「`cat` も通る」は誤り。実測では、Read と `cat` は拒否され、`node --env-file`・`test`・シェルの `.` は通った。守れないのは、プログラムやシェルを通した読み取りと、Codex・`agy`。設定は変えない） | fixed | `R` 2: だれがファイルを作るか（[人] が作り、トークンはスクリプトが作り、メインのセッションは `node --env-file` で読ませるだけ）と、拒否の設定で止まる経路・止まらない経路の表を追記。中身を表示しない取り決めで守ると書いた |
| R1-9 | MEDIUM | `R` の 3 のコマンド | GCS への移行や最後の `plan` が失敗しても、次の行の `rm` が手元の state を消す | `&&` でつなぎ、移行の成功と差分なしを確かめたときだけ消す | 直す | fixed | `R` 3 を 3-1〜3-4 に分け、手元の state の削除を、移行の成功・`state list` が 8 件・`plan -detailed-exitcode` が 0 の `&&` の連なりにした。最初の `apply` が失敗したときは消さず・移さないと追記。計画の T6 も同じ形にした |
| R1-10 | MEDIUM | `DT` の `setup()` | `getToken` を必ず差し替えるので、入口から Drive の要求のヘッダーまでの結線がどのテストにも通らない。`fields` を誤っても通る（突然変異で確認済み） | 差し替えないテストを足し、トークン・`x-goog-user-project`・`fields` を確かめる。擬似の応答を `fields` で絞る | 直す | fixed | `DT`: `getToken` を差し替えず `main(["status"])` を呼ぶテストを足した（借用したトークンが Drive の Authorization に入ること、`x-goog-user-project` がトークンの交換に付くことを確認）。擬似の Drive は `fields` で絞る。トークンの取り違え・`fields` の欠落・ヘッダーの欠落でテストが落ちることを確かめた |
| R1-11 | MEDIUM | `D` の `revoke`・`lost-access`、`R` の 4-1 | 対象の目印を確かめるのは `grant` だけなのに、手順書は「`phase1-` の PDF だけを変える」と書いている。ID を誤ると、別のファイルの共有を外す | `files.get` で名前が読めて `phase1-` で始まらなければ止める。読めないときは復旧のために進める。手順書の文を合わせる | 直す（親フォルダは条件にしない。移動した後の解除を妨げるため） | fixed | スクリプトの分は済み（`D`: revoke・lost-access は `files.get` で名前が読めて `phase1-` で始まらなければ何も変えず止める。読めないときは進める。親フォルダは条件にしない）。手順書の分も済み（`R` 4-1: `grant`・`revoke`/`lost-access`・`inherited` ごとの確認の表と、ID の貼り間違いへの注意。実装で確認） |
| R1-12 | MEDIUM | `R` の 3・4-1 | サービスアカウントのアドレスの取り方がなく、準備の 3・4 で手が止まる | `terraform output -raw verify_service_account_email` を書く | 直す | fixed | `R` 3-4 に `terraform output -raw verify_service_account_email` を追記し、4-1 の 3・4 から参照。計画の T6・T7 にも追記 |
| R1-13 | MEDIUM | `R` の 3・5、計画の T6・T12・Validation Commands | `export` はメインのセッションの呼び出しをまたいで残らず、最後の `plan` でサービスアカウントの削除が出る | git に入らない `infra/bootstrap/local.auto.tfvars` に `verifier_members` を置く | 直す | fixed | 検証者を git に入らない `infra/bootstrap/local.auto.tfvars`（アドレスを画面に出さず、0600）に置く方法に変更（`R` 3-1・5、計画の T6・T12 の表・T13・Validation Commands のスライス 3、スライス 1 に 1 行）。ダミーのアドレスで `-var-file=dev.tfvars` と一緒に `plan` し、`8 to add` を確認。Phase 3 で消すときに、このファイルも消すと追記 |
| R1-14 | LOW | `D` の `grantSteps`（2 回目の ID の比較） | 1 回目の応答の本文が空だと `TypeError` になる（後始末は走る） | `first.data?.id` で比べる | 直す | fixed | `D`: `first.data?.id` で比べる |
| R1-15 | LOW | `D` の `listAnyone` | 200 の応答に `permissions` の配列がないとき、または続きのページがあるときも「非公開」と判定する | 配列でない・`nextPageToken` があるときは「判定できない」にする | 直す（非公開の判定の根拠なので、LOW でも直す） | fixed | `D` listAnyone: `permissions` が配列でない、または `nextPageToken` があれば `ApiError(incomplete_list)` として失敗にする。`fields` に `nextPageToken` を足した |
| R1-16 | LOW | `D` の後始末 | 付与の要求が時間切れになった後に、遅れて公開されることがある | 結果が不明の付与の後は、数秒おいてもう一度確かめ、`status` で確かめるよう表示する | 直す | fixed | `D`: 付与の結果が不明（HTTP 0）のときは、解除の確認の後、5 秒おいてもう一度確かめて解除する。表示に「run status again to check」を足した |
| R1-17 | LOW | `R` の 3 | `plan` の結果に、適用する人のアドレスが出る | 手順書に書き、記録やレポートに写さないよう注意する | 直す | fixed | `R` 3 の注意に、`plan`・`apply`・`state list` の表示にアドレスが出ることと、レポート・PR・レビュー記録に写すときは伏せることを追記。計画の T6 の GOTCHA にも追記 |
| R1-18 | LOW | `R` の 4-3・5 | 中断したときの片付けにサブフォルダが入っていない | 検証を終える条件に、2 つの PDF とサブフォルダのどれも開けないことを書く。`inherited` が失敗しても 11 を行うと書く | 直す | fixed | `R` 4-3 に、検証を終える条件（2 つの PDF とサブフォルダのどれも開けない）と、`inherited` が失敗しても途中でやめても 11 を行うことを追記。`R` 5 も 2 つの PDF とサブフォルダに合わせた |
| R1-19 | LOW | `R` の 4-3 の注意 | 8 が失敗したときの扱いがない | 「8 か 9 ができなければ」とする | 直す | fixed | `R` 4-3 の注意を「8 か 9 ができなければ」に変更 |
| R1-20 | LOW | レポート | 計画の T5a にある「検証の記録」の空の表がない。`inherited` の説明が実装（PDF の権限の一覧を見る）と違う | 表を足し、文を直す | 直す | fixed | レポートに「検証の記録」の表（V-01〜V-15、結果は空）を追記。`inherited` の説明を、対象の PDF の権限の一覧を見る実装に合わせた |
| R1-21 | LOW | `DT` | 擬似の Drive の作りや呼び出しの回数に頼るテストがある | 種類と状態で選ぶ形にする | | open | |
| R1-22 | LOW | `D` | 時間の値の直書きがあり、「60 s」の表示が実際の待ち時間と合わない | 定数にまとめる | | open | |
| R1-23 | LOW | `D` の `lostAccess` | 同じ形の呼び出しが 2 か所にある。`canShare` が読めないときの文が合わない | 補助の関数にし、文を分ける | | open | |
| R1-24 | LOW | `D` の `revoke` | 権限が 2 つ以上あると、表示の番号が実際とずれる | 1 件目の再削除をループの外に出す | | open | |
| R1-25 | LOW | `D` の `checkAnonymous` | 公開中でも、ダウンロードの制限で 403 が返ると `private` と表示する | 「非公開の根拠にならない」と同じ行に添える | | open | |
| R1-26 | LOW | `infra/bootstrap/variables.tf` | `verifier_members` は、`group:` と任意のドメインを通す | 使い捨てなので許容できる | | open | |

## 2 回目（2026-12-22）

- 対象: 1 回目の後の修正の差分と、1 回目の指摘のうち直したもの
- レビュー役: code-reviewer（sonnet）、typescript-reviewer（sonnet）、security-reviewer（sonnet）
- 修正前: `105d13def58eced8997f136e93c205f5cfcee6e1`
- `variables.tf` の `verifier_members` の説明と計画の T1 の記述は、R1-13 に合わせてメインのセッションが直した
- 結果: 1 回目に直すとした 20 件のうち 19 件は解決。R1-9 は、手元の state を消す条件は直ったが、失敗した後の復旧の説明に誤りがあり、R2-2 として扱う。R1-20 の残りは R2-5
- 件数（新しい指摘。重複をまとめた後）: CRITICAL 0 / HIGH 0 / MEDIUM 2 / LOW 6

| ID | 重大度 | 場所 | 指摘 | 修正案 | 判断 | 状態 | 対応 |
|---|---|---|---|---|---|---|---|
| R2-1 | MEDIUM | `D` の `cleanupPublic` | 最初の一覧の取得が一時的に失敗すると、確認の一覧で公開が残っているとわかっても、削除を 1 回も試さずに手動の手順だけを表示する | 確認の一覧で公開が見つかったら、もう 1 周だけ削除して確かめる | 直す | fixed | `D`: `cleanupPublic` を「削除 → 確認の一覧」の最大 2 周（`CLEANUP_ROUNDS`）にし、確認の一覧で `anyone` が見つかれば削除する。テスト 3 件を足し、前提が変わった 2 件を直した |
| R2-2 | MEDIUM | `R` の 3-3 と 3 の注意、計画の T6 | 移行の連なりが途中で失敗すると、先頭の `rm` で止まって再実行できない。「3-2 からやり直す」は、移行の後の失敗では `Backend configuration changed` で止まる（再現済み。state は失わない） | 先頭を `rm -f` にし、失敗した場所ごとの復旧を書く | 直す | fixed | `R`: 3-3 の先頭を `rm -f` にし、失敗した場所ごとの復旧の表を足した。3-2・注意・計画の T6 も同じにした。local の backend どうしの移行で、失敗後の再実行が通ることを確かめた（GCS の認証の失敗は未確認） |
| R2-3 | LOW | `D` の `revoke` | `files.get` が 5xx・通信の失敗のときも、名前を確かめずに進む。`lost-access` は 403・404 だけで進むので、揃っていない | 403・404 のときだけ進み、それ以外は止めて再実行を求める | 直す | fixed | `D`: `revoke` は `files.get` が 403・404 のときだけ進み、それ以外は何も変えずに止めて再実行を求める。テスト 3 件。`R` の 4-1 も合わせた |
| R2-4 | LOW | レポート | 変更前の権限 ID の正規表現が残っている | 新しい式に直す | 直す | fixed | レポート: 権限 ID の式を `/^[A-Za-z0-9_-]{1,128}$/` にした |
| R2-5 | LOW | レポートの「検証の記録」 | 「期待」が計画の表より短く、V-09・V-11・V-14 の条件が抜けている | 計画の表をそのまま写す | 直す（合否の誤りにつながるため） | fixed | レポート: 「検証の記録」の「期待」を、計画の V-01〜V-15 のとおりに写した |
| R2-6 | LOW | `D` の `lost-access` の表示 | 200 で一覧が不完全なときの `HTTP 200 (incomplete_list)` の意味がわかりにくい | 手順書に意味を書く | 直す | fixed | `R`: 4-2 の表に、`HTTP 200 (incomplete_list)` の意味を書いた |
| R2-7 | LOW | `R` の 2 の表 | 「`cat` など」と書いているが、実測したのは Read と `cat` だけ | 実測した範囲に限る | 直す | fixed | `R`: 2 の表を、実測した Read と Bash の `cat` に限った |
| R2-8 | LOW | `DT`、`sigint-child.fixture.js` | 本物の `timers/promises` の待ちの中断が、どのテストにも通っていない | 既定の `sleep` を `AbortController` で確かめる | | open | |

## 3 回目（2026-12-22）

- 対象: 2 回目の後の修正の差分と、2 回目の指摘のうち直したもの
- レビュー役: code-reviewer（sonnet）、typescript-reviewer（sonnet）、security-reviewer（sonnet）
- 修正前: `9e5ab765ea62b37b0089f4b779a6fc56ecfa0ddc`
- 結果: 2 回目に直すとした R2-1〜R2-7 はすべて解決
- 件数（新しい指摘）: CRITICAL 0 / HIGH 0 / MEDIUM 0 / LOW 5
- R3-1〜R3-3 は、手順書の文だけをメインのセッションが直した（コードは変えていない）。CRITICAL・HIGH の `open` が 0 件なので、レビューを終える

| ID | 重大度 | 場所 | 指摘 | 修正案 | 判断 | 状態 | 対応 |
|---|---|---|---|---|---|---|---|
| R3-1 | LOW | `D` の `revoke` | `files.get` が 5xx などで失敗し続けると、公開が残っている可能性と手動の手順が表示されない | 表示を足すか、手順書に書く | 直す（手順書） | fixed | `R` の 4-1 に、繰り返し失敗したら Drive の画面で戻すと書いた |
| R3-2 | LOW | `R` の 4-1 の表 | `lost-access` は「もう一度実行する」と表示しないのに、表示すると書いている | 文を実装に合わせる | 直す | fixed | 「止まるので、もう一度実行する」に直した |
| R3-3 | LOW | `R` の 3-3 の復旧の表 | 移行の後の `plan` に差分が出たときの扱いがない | 入力を確かめ、残るなら `apply` せずに諮ると書く | 直す | fixed | 復旧の表に書いた |
| R3-4 | LOW | `DT` | 後始末の回数の上限のテストは、最初の一覧も失敗する場合を通っていない | 失敗させる回を足す | | open | |
| R3-5 | LOW | `DT` | 付与の結果が不明なときの再確認と、2 周の後始末を組み合わせたテストがない | テストを 1 件足す | | open | |
