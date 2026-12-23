# Implementation Report: Phase 1 前提検証と準備

- 計画: `docs/PRPs/plans/phase-1-prerequisites.plan.md`
- PRD: `docs/PRPs/prds/vivastack-invoice.prd.md`（Phase 1）

フェーズに 1 つのレポートで、スライスごとに節を足す。スライス 3 で「検証の記録」「引き継ぎ」「後日の記録」を書く。

## スライス 1（Terraform の bootstrap と Drive の検証の道具）

- ブランチ: `feat/phase-1`
- タスク: T1・T2・T3・T5a（すべて [A]）
- 実機への操作（`terraform apply`・GCP・Drive・Gmail・Slack）は行っていない。`plan` は読み取りだけである。

### タスク

チェックポイントの tree は、そのタスクの GREEN とリファクタリングの後の作業ツリー全体（commit していない）である。T5a の tree は、このレポートを書く前に取ったので、レポートを含まない。

| # | タスク | 状態 | チェックポイントの tree |
|---|---|---|---|
| 1 | Terraform の bootstrap と `.gitignore` | 完了 | `38527c0e3b57c8a6a075f1ec3f507ee2209bd326` |
| 2 | 検証スクリプトの共通処理（`common.js`） | 完了 | `82a8f3102f6b6ef66063f64188b6570b9ef5f67a` |
| 3 | Drive の検証スクリプト（`drive-share-check.js`） | 完了 | `4a9b54b05c1d7a50771e5d2476f63260b20898b0` |
| 5a | 手順書の土台と Drive の部分（`infra/README.md`） | 完了 | `5c9cee047b5f09b17fc850bd4f574ad5ab9f8696` |

### RED と GREEN

| # | RED（コマンドと失敗の要約） | GREEN |
|---|---|---|
| 1 | Terraform は TDD の対象外。`terraform fmt -check`・`validate`・`plan`・`trivy config` を検証にした | fmt 差分なし、validate 成功、`plan` は `8 to add, 0 to change, 0 to destroy`。`verifier_members` に `allUsers` を渡すと validation で拒否される。Trivy は `AVD-GCP-0066`（LOW）の 1 件だけ（計画どおり、対応しない） |
| 2 | `node --test scripts/phase-1/common.test.js`：`./common` が見つからず、テストファイルが読み込めずに失敗 | 22 件成功、`common.js` の行カバレッジ 100%。途中で 1 件失敗したが、テスト側の誤り（本文なしの 204 に `''` を渡していた）で、`new Response(null, ...)` に直した |
| 3 | `node --test scripts/phase-1/drive-share-check.test.js`：`./drive-share-check` が見つからず失敗 | 43 件成功（全体で 65 件）。途中で 1 件失敗：テストの擬似の失敗が `attempt` に吸収される経路を通っていたので、権限の一覧の失敗で後始末を起こす形に直した（実装は変えていない） |
| 5a | 文書のため RED なし。`markdownlint-cli2` で検証 | 指摘 0 件 |

### Validation Commands（スライス 1）

| 項目 | 結果 |
|---|---|
| 単体テスト | 95 件中 95 件成功（レビュー 2 回目の修正後。1 回目の修正後は 89 件、修正前は 65 件） |
| 行カバレッジ（`scripts/phase-1/`） | 99.65%（`common.js` 100%、`drive-share-check.js` 99.52%）。基準 80% を満たす。分岐 96.94%、関数 97.37%（レビュー 2 回目の修正後） |
| `terraform fmt -check -recursive` | 差分なし |
| `terraform validate` | 成功 |
| `terraform plan`（local の backend、`verifier_members` はダミーのアドレス） | `8 to add, 0 to change, 0 to destroy`。GCP の認証は通っていた |
| `trivy config .`（`infra/bootstrap`） | LOW 1 件（`AVD-GCP-0066`）だけ |
| `markdownlint-cli2 "infra/**/*.md" "docs/PRPs/**/*.md"` | 指摘 0 件 |
| `git check-ignore`（7 つの対象） | 7 行を表示 |
| `git check-ignore infra/bootstrap/.terraform.lock.hcl infra/bootstrap/dev.tfvars` | 対象外ではない（`OK`） |
| `gitleaks detect --no-git -s . --redact` | 漏れなし |
| 型・lint・ビルド | なし（アプリのコードがない。Biome は Phase 2 から） |

検証の後、`.terraform/` と `backend_override.tf` は消した。state・plan のファイルはリポジトリに残っていない。`.terraform.lock.hcl`（google provider 8.12.0）だけを残した。

### 変更したファイル

| ファイル | 操作 | 行 |
|---|---|---|
| `.gitignore` | UPDATE | +15 |
| `infra/bootstrap/versions.tf` | CREATE | 21 |
| `infra/bootstrap/backend.tf` | CREATE | 6 |
| `infra/bootstrap/variables.tf` | CREATE | 31 |
| `infra/bootstrap/main.tf` | CREATE | 63 |
| `infra/bootstrap/outputs.tf` | CREATE | 9 |
| `infra/bootstrap/dev.tfvars` | CREATE | 2 |
| `infra/bootstrap/.terraform.lock.hcl` | CREATE | `terraform init` が生成 |
| `scripts/phase-1/common.js` | CREATE | 109 |
| `scripts/phase-1/drive-share-check.js` | CREATE | 401（レビューの修正後。初版は 340） |
| `scripts/phase-1/common.test.js` | CREATE | 237 |
| `scripts/phase-1/drive-share-check.test.js` | CREATE | 915（レビューの修正後。初版は 564） |
| `scripts/phase-1/sigint-child.fixture.js` | CREATE | 44（レビューの修正で追加。本物の SIGINT を受ける子プロセスのテスト用） |
| `infra/README.md` | CREATE | 209（レビューの修正後。初版は 142） |
| `docs/PRPs/reports/phase-1-prerequisites-report.md` | CREATE | このファイル |
| `docs/PRPs/plans/phase-1-prerequisites.plan.md` | UPDATE | 「スライス」の表のスライス 1 の行の Status だけ |

本番コードは、約 596 行・10 ファイル（初版。レビューの修正で `drive-share-check.js` が 61 行増え、約 657 行になった。レビュー 2 回目の修正でさらに 12 行増え、約 669 行・`drive-share-check.js` は 413 行になった。テスト用の `sigint-child.fixture.js` は含めない。上限 600 行を超えた分は、レビューの指摘への対応に要った分だけである）（`.tf` 6 本・lock・`.gitignore`・`common.js`・`drive-share-check.js`。テスト・文書を除く）。上限の 600 行・15 ファイル以内である。

### 計画からの逸脱

- `drive-share-check.js` は 340 行になった（計画の見込みは 260 行）。後始末（シグナル・自動の解除）、`assertInheritedTarget`、`lost-access` の分岐を、計画の記述どおりに実装した結果である。機能は削っていない。スライス全体は上限の内に収まった。
- `drive-share-check.js` の `main(argv, overrides)` は、環境変数・`fetch`・`execFileSync`・`sleep`・シグナル・終了・トークン取得を引数で差し替えられる。計画の「`fetchImpl` を引数で差し替える」を、テストのために広げたものである。
- `runCli` は、`main` が整数を返したときにそれを終了コードにする（計画は `exitCode` を持つ例外だけ）。スライス 2 の `send` が 2 を返せるようにするため。
- `grant` の 2 回目の付与が `ApiError` を返した場合は、失敗にせず値を記録して先へ進む（V-05 ①は合否なしのため）。通信の失敗・時間切れも記録だけで、その後の権限の一覧の確認と後始末は通常どおり行う。
- `inherited` は、対象の PDF の名前の目印と、サブフォルダの名前の目印の両方を確かめる。計画の文では目印の対象が曖昧だったので、両方にした。対象の PDF の権限の一覧を見て、`anyone` が一つもなければ（継承した権限が付いていなければ）「試すものがない」として失敗にする。権限を削除できたかと、その後も `anyone` が残るかを、同じ一覧で確かめる。
- 権限 ID の入力（`lost-access <権限 ID>`）は、`/^[A-Za-z0-9_-]{1,128}$/` に合わなければ受け付けない（URL に入るため）。

### レビュー 1 回目の修正（検証スクリプトの分）

`phase-implementer`（修正モード）が、`docs/PRPs/reviews/phase-1-prerequisites-s1-review.md` の 1 回目のうち R1-1〜R1-7（スクリプトの分）・R1-10・R1-11（スクリプトの分）・R1-14〜R1-16 を直した。手順書の分は、次の節（2 回目の呼び出し）で直した。実機には接続していない。

- R1-1・R1-2：中断を `AbortController` で扱う。待ち（`sleep`）と未ログインの確認に信号を渡し、ループの後にも中断を確かめる。権限を変える要求は中断せず、終わるのを待ってから解除する。`sleep` の第 2 引数は信号（既定は `delay(ms, undefined, { signal })`）。
- R1-3・R1-4・R1-16：後始末は削除ごとに結果を表示し、最後の `listAnyone` だけで判定する。想定外の例外は `safeMessage` で表示する。削除が 0 件なら「no public permission was left」と表示する。付与の結果が不明（HTTP 0）のときは、5 秒おいてもう一度確かめる。
- R1-6：権限 ID は `/^[A-Za-z0-9_-]{1,128}$/`。
- R1-7：SIGHUP も SIGINT・SIGTERM と同じく扱う。
- R1-10：`getToken` を差し替えない結線のテストを足した。`x-goog-user-project` は、計画どおりトークンの交換の要求だけに付く（Drive の要求には付かない）。テストはその前提で確かめている。トークンの取り違え・`fields` の欠落・ヘッダーの欠落の 3 つの変更で、テストが落ちることを確かめた。
- R1-11：revoke・lost-access は、`files.get` で名前が読めて `phase1-` で始まらなければ何も変えずに止める。lost-access は、既存の `files.get` の `fields` に `name` を足したので、要求は増えない。
- R1-14：`first.data?.id` で比べる。
- R1-15：`permissions` が配列でない、または `nextPageToken` があるときは失敗にする。
- テスト：65 件から 89 件になった（`drive-share-check.test.js` は 43 件から 67 件）。行カバレッジは 99.64%。RED は、新しいテスト 18 件が失敗することで確かめた（残りの新しいテストは、すでに満たしていた振る舞いを固定するもの）。本物の SIGINT のテストは、子プロセスの出力の `READY` を合図にし、時間に頼らない。
- 逸脱：`sleep` を使う後始末で、結果が不明の付与の後に 5 秒待つ（`RECHECK_DELAY_MS`）。

### レビュー 1 回目の修正（手順書・文書の分）

`phase-implementer`（修正モード）の 2 回目の呼び出しで、R1-7 の残り・R1-8・R1-9・R1-11 の残り・R1-12・R1-13・R1-17〜R1-20 を直した。スクリプト・`infra/bootstrap/*.tf`・`.claude/settings.json`・`.gitignore` は変えていない。実機への操作（`apply`・GCP・Drive）はしていない。

- R1-7：`infra/README.md` の 4-2 に、`grant` は数分かかることがあり、Bash ツールでは `timeout` 600000 の前景で実行すること、SIGKILL・時間切れの後は必ず `status` を実行し、公開が残っていれば `revoke` することを書いた。
- R1-8：2 に、ディレクトリ・`phase-1.env`・クライアントの JSON は [人] が作り、トークンはスクリプトが作ること、メインのセッションは `node --env-file` で読ませるだけにすることを書いた。拒否の設定で止まる経路（Read・Edit・`cat`）と止まらない経路（プログラム・シェルの `.`・Codex・`agy`）の表を足した。
- R1-9：3 を 3-1〜3-4 に分けた。手元の state を消すのは、移行の成功・`state list` が 8 件・`plan -detailed-exitcode` が 0 のすべてを `&&` でつないだときだけにした。最初の `apply` が失敗したときは、state を消さず・移さないと書いた。計画の T6 も同じ形にした。
- R1-11：4-1 の最後の文を、サブコマンドごとの確認の表（`grant`・`revoke`/`lost-access`・`inherited`）に置き換えた。実装（`assertTestTarget`・`assertMarkedName`・`assertInheritedTarget`）で確かめた。ID の貼り間違いへの注意を足した。
- R1-12：3-4 に `terraform output -raw verify_service_account_email` を書き、4-1 の 3・4 から参照する。計画の T6・T7 にも足した。
- R1-13：検証者のアドレスを、git に入らない `infra/bootstrap/local.auto.tfvars` に置く方法に変えた（アドレスを画面に出さず、`umask 077` と `chmod 600`）。README の 3・5、計画の T6・T12 の表・T13・Validation Commands のスライス 3 を直した。Phase 3 で検証用のサービスアカウントを消すときに、このファイルも消す。スライス 1 の Validation Commands は、ダミーのアドレスのままで、`local.auto.tfvars` があるとそちらが優先されることを 1 行足した。`-var-file=dev.tfvars` との組み合わせは、下の「確かめたこと」のとおり。
- R1-17：3 の注意に、`plan`・`apply`・`state list` の表示に適用する人のアドレスが出ること、レポート・PR・レビュー記録に写すときは伏せることを書いた。
- R1-18・R1-19：4-3 に、検証を終える条件（2 つの PDF とサブフォルダのどれも、新しいシークレットウィンドウで開けない）と、`inherited` が失敗しても途中でやめても 11 を行うことを書いた。注意の「9 ができなければ」を「8 か 9 ができなければ」にした。
- R1-20：上の「計画からの逸脱」の `inherited` の説明を、実装（対象の PDF の権限の一覧を見る）に合わせ、末尾に「検証の記録」の表（V-01〜V-15、結果は空）を足した。

確かめたこと：ダミーのアドレスを `local.auto.tfvars` に書き、`-var-file=dev.tfvars` と一緒に `plan` して `8 to add, 0 to change, 0 to destroy` になった（local の backend）。確かめるために作ったファイルは消した。

### レビュー 2 回目の修正

`phase-implementer`（修正モード）で、R2-1〜R2-7 を直した（R2-8 と R1-21〜R1-26 は直さない）。実機への操作（`apply`・GCP・Drive）はしていない。

- R2-1：`drive-share-check.js` の `cleanupPublic` を、「削除 → 確認の一覧」を最大 2 周（`CLEANUP_ROUNDS`）するループにした。最初の一覧が失敗しても、確認の一覧で `anyone` が見つかれば、もう 1 周だけ削除して確かめる。「最後の一覧が成功して空のときだけ解除できた」の判定は変えていない。RED は、新しいテスト 3 件のうち 2 件（最初の一覧が失敗したあとの確認の一覧からの削除・周回の上限）が失敗することで確かめた（残りの 1 件は、すでに満たしていた振る舞いを固定するもの）。既存のテスト 2 件は、この経路で解除できないことを前提にしていたので直した（「every delete is tried」は 1 件目の削除を常に失敗させる形に、「unexpected error」は確認の一覧も不正な応答にする形に）。
- R2-2：`infra/README.md` の 3-3 の先頭を `rm -f` にし、失敗した場所ごとの復旧の表（`apply`・`init -migrate-state`・移行の後の `state list`/`plan`）を足した。3-2 と注意の「3-2 から同じ手順をやり直す」も直した。計画の T6 も同じにした。外部に接続しない確認：`terraform_data` 2 件だけの構成で、local の backend（`backend_override.tf`）に `apply` したあと、書き込めない場所を `-backend-config` で指定して `init -migrate-state` を失敗させ、同じ連なりを（場所を直して）再実行した。2 回目は移行・`state list` が 2 件・`plan` が 0・手元の state の削除まで通った。先頭が `rm` のままなら、1 回目で消えたファイルのために止まる。移行の後に 3-2 の `init` をやり直すと `Backend configuration changed` で止まることも再現した。GCS の認証や権限の失敗の形は再現できないので、実機は未確認（T6 で確かめる）。確かめた作業用のディレクトリは scratchpad に作り、消した。`infra/bootstrap/` には何も残していない。
- R2-3：`revoke` の `files.get` が 403・404 以外（5xx・通信の失敗）のとき、何も変えずに止まり、「run revoke again」と表示するようにした。テストを 3 件足した（404 で進む・5xx で止まる・通信の失敗で止まる）。RED は、5xx と通信の失敗の 2 件が失敗することで確かめた（404 は、すでに満たしていた振る舞い）。README の 4-1 の表と文も合わせた。
- R2-4：上の「計画からの逸脱」の権限 ID の式を `/^[A-Za-z0-9_-]{1,128}$/` にした。
- R2-5：「検証の記録」の「期待」を、計画の V-01〜V-15 の「期待」そのままに直した。
- R2-6：README の 4-2 の `lost-access` の行に、`HTTP 200 (incomplete_list)` は応答は 200 だが権限の一覧が不完全で判定できない、という意味だと書いた。
- R2-7：README の 2 の表を、実測した Read と Bash の `cat` に限った。ほかの読み取りコマンドは確かめていないと書いた。
- テスト：89 件から 95 件になった（`drive-share-check.test.js` は 67 件から 73 件）。行カバレッジは 99.65%。

### 実装の後に足した変更（メインのセッション）

- `.claude/settings.json` の `permissions.deny` に、`~/.config/vivastack-invoice/**` の `Read` と `Edit` を足した（ユーザーの了承済み。計画の「GATE 1 の決定」）。チェックポイントの tree には含まれない。

### 見つかった問題・残った問題

- `terraform init` が 1 回、DNS の時間切れ（registry.terraform.io に届かない）で失敗した。コードの問題ではなく、再実行で成功した。lock ファイルは変わっていない。
- `.terraform.lock.hcl` には、実行した環境（linux_amd64）のハッシュが入っている。ほかの環境で `init` するとき、lock の更新が出る場合がある（`terraform providers lock` で足せる）。
- 実機の動き（Drive の権限・未ログインの判定の URL の動き）は、単体テストの擬似でしか確かめていない。V-01〜V-06 はスライス 3（T7）で確かめる。
- `phase-implementer` は `apply` をしていない。T6（`apply`）はメインのセッションが、`plan` を示して了承を得てから行う。

## 検証の記録

計画の検証（V-01〜V-15）の結果を、スライス 3 で埋める。書くのは、日付・観測した HTTP の値と理由コード・判定だけである。メールアドレス・Drive のファイル ID・リンク・トークン・クライアント ID は書かない。V-13・V-15 はトークンを得た日から 8 日以上あとの確認で、「後日の記録」に書く。

| ID | 確かめること | 期待 | タスク | 日付 | 観測した値（HTTP の値・理由コード） | 判定 |
|---|---|---|---|---|---|---|
| V-01 | サービスアカウントが `anyone`・`reader` を付与できる | 成功 | 7 | 2026-12-23 | 200（権限の ID は `anyoneWithLink`、`allowFileDiscovery=false`） | 合格 |
| V-02 | 付与後、シークレットウィンドウでログインなしに PDF が開く | 開ける | 7 | 2026-12-23 | ログインしていないブラウザで PDF の画面が開いた（200） | 合格 |
| V-03 | `anyone` を削除できる | 成功 | 7 | 2026-12-23 | 204 | 合格 |
| V-04 | 削除後、同じリンクがログインなしでは開けない（直後と 5 分後） | 開けない | 7 | 2026-12-23 | 直後は開けることがあった（200 と 401 が混ざる）。5 分後はログイン画面になり開けない（401） | 合格（反映に時間差あり。下の「Drive の検証の補足」） |
| V-05 | ①付与の 2 回目 ②削除の 2 回目 ③共有を外されたサービスアカウントからの削除、の応答 | HTTP の値と理由コードを記録する（合否なし）。②では、削除の後に権限がないことを `permissions.list` で確かめる | 7 | 2026-12-23 | ① 200・同じ権限の ID ② 404 `notFound`。直後の `permissions.list` は成功し、`anyone` なし ③ `permissions.delete`・`permissions.list` とも 403 `insufficientFilePermissions`。`files.get` は 200（`canShare=false`） | 記録（合否なし） |
| V-06 | 親フォルダから継承した `anyone` を、ファイル側で削除できない | 削除できず、公開のまま | 7 | 2026-12-23 | 403 `cannotDeletePermission`。`anyone` は残った | 合格 |
| V-07 | OAuth の設定。個人用のモードを使えるか、警告の画面が出るか | 結果を記録する | 8 | | | |
| V-08 | 認可されたスコープが `gmail.compose` だけで、認可したアカウントが期待する送信元と同じ | どちらも一致 | 8 | | | |
| V-09 | 下書きを作って送れる | 成功（API の応答で判定する。受信箱は補助） | 9 | | | |
| V-10 | 送った下書きが消える | `drafts.get` が 404・`notFound` | 9 | | | |
| V-11 | 同じ下書きの 2 回目の送信（順番に） | 確定した拒否で失敗し、直後の認証済みの呼び出しは成功する。404・`notFound` は合格、ほかの確定した 4xx は人が判断。401・403・408・429・5xx・通信の失敗は判定不能（不合格） | 9 | | | |
| V-12 | Gemini を使うプロジェクトで課金が有効 | 有効。API キーが有料枠で動くことの確認は Phase 4 | 11 | | | |
| V-13 | トークンを得て 7 日を過ぎても使える | 成功 | 13（後日） | | | |
| V-14 | 同じ下書きに同時に 2 回送ったときの、成功の数とメッセージの ID の一致（任意） | 記録する（合否なし）。1 回通っても、二重送信が起きない保証にはならない | 9 | | | |
| V-15 | 失効させた後のトークンの更新 | `invalid_grant` の見込み。HTTP の値と理由コードを記録する | 13（後日） | | | |

### bootstrap の適用（T6、2026-12-23）

- ユーザーが `plan`（追加 8 件、変更と削除は 0 件）を了承した後に、`dev` へ適用した。8 件すべて成功。
- state を GCS に移した。`state list` は 8 件、`plan -detailed-exitcode` は 0。手元の state は消した。
- バケットは、必須のラベル 3 つ・バージョニング・公開の禁止・均一なアクセス制御が有効。

### Drive の検証の補足（T7、2026-12-23）

- テスト用フォルダの所有者は個人の Google アカウントで、PDF の所有者と同じ。`canShare`・`writersCanShare` はどちらも `true`。
- **解除の反映には時間差がある。** 解除（204）の直後に `permissions.list` から `anyone` は消えたが、ログインなしのリンクは、開けたり（200）開けなかったり（401）した。1 回目は約 15 秒後まで、2 回目は約 100 秒後まで、開けることがあった。その後は安定して開けない。測ったのは 2 回だけなので、上限の保証ではない。
- 親フォルダの共有を解除した後、中のファイルの `permissions.list` から継承した `anyone` が消えるまでに、最大で約 20 秒かかった。
- 終わりに、2 つの PDF とサブフォルダのどれにも `anyone` がなく、2 つの PDF がログインなしで開けないことを確かめた。

計画と手順書から変えたこと（ユーザーの指示で手作業を減らした）：

- テスト用のフォルダと PDF は、Drive の MCP で作り直した。MCP は、自分で作ったファイルの共有しか変えられないため。人が用意したものは使っていない。
- 「ログインなしで開けるか」は、人のシークレットウィンドウの代わりに、毎回新しいプロファイルで起動した、ログインしていないヘッドレスのブラウザの画面と、HTTP の値で確かめた。
- サービスアカウントの共有は、サービスアカウント自身が権限を削除して外し、MCP で共有し直した。サブフォルダの公開も、サービスアカウントで解除した。
- 検証の入力は、`phase-1.env` ではなく、リポジトリの外の一時ファイルから渡した。
