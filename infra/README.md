# infra

環境構築の手順書である。Terraform（`infra/`）で管理するものと、手作業にするものの区別は `AGENTS.md` の「環境構築（IaC）」が決めている。この文書は、Phase 1（前提検証と準備）で使う手順を書く。

担当の印は次のとおりである。

| 印 | 意味 |
|---|---|
| **[A]** | エージェントだけでできる |
| **[承認]** | ユーザーの了承を得てから、メインのセッションが実行する |
| **[人]** | 人がブラウザなどで操作する |

## 1. 手作業にするもの

`AGENTS.md` の一覧が正である。Phase 1 で関わるものは次のとおりである。

| 作業 | 担当 | 補足 |
|---|---|---|
| Secret Manager に入れる秘密の値 | [人] | 入れ物は Terraform で作る（Phase 3 から） |
| 送信元の Gmail アカウントの作成（`dev` と `prod` で分ける） | [人] | |
| OAuth の同意画面・クライアントの作成と、Gmail の利用の許可 | [人] | |
| Drive のフォルダとスプレッドシートの、サービスアカウントへの共有 | [人] | |
| Slack アプリの作成 | [人] | 設定は `slack/manifest.*.yaml` で管理する |

## 2. 手元のファイルの置き場所

検証の入力・OAuth のクライアント・トークンは、リポジトリの外に置く。最初に親ディレクトリを作る。

```bash
install -d -m 700 ~/.config/vivastack-invoice ~/.config/vivastack-invoice/dev
```

```text
~/.config/vivastack-invoice/dev/phase-1.env        # 検証の入力。chmod 600
~/.config/vivastack-invoice/dev/gmail-client.json  # OAuth クライアント。chmod 600
~/.config/vivastack-invoice/dev/gmail-token.json   # スクリプトが 0600 で作る
```

`phase-1.env` のキーは次のとおりである。値はこの文書に書かない。

```bash
GCP_PROJECT_ID=
VERIFY_SA_EMAIL=
DRIVE_TEST_FOLDER_ID=
DRIVE_TEST_FILE_ID=
DRIVE_TEST_INHERITED_FILE_ID=
GMAIL_EXPECTED_SENDER=
GMAIL_CLIENT_FILE=
GMAIL_TOKEN_FILE=
```

注意：

- `node --env-file` は `~` や `$HOME` を展開しない。`GMAIL_CLIENT_FILE`・`GMAIL_TOKEN_FILE` は絶対パスで書く。
- `/mnt/c`（Windows 側）には置かない。0600 が効かず、同期されることがある。
- アドレス・ファイル ID・トークンは、コード・文書・レポート・commit に書かない。

だれがファイルを作るか：

- ディレクトリ・`phase-1.env`・OAuth クライアントの JSON は、**[人]** が作る。トークンは、スクリプトが作る。
- メインのセッション（Claude Code）は、`node --env-file` でスクリプトに読ませるだけにする。env・クライアント・トークンの中身を表示しない・書き写さない。

拒否の設定で守れる範囲（`.claude/settings.json` の `permissions.deny` が、`~/.config/vivastack-invoice/**` の `Read` と `Edit` を拒否している）：

| 読み取りの方法 | 止まるか |
|---|---|
| Claude Code の Read・Edit | 止まる（拒否される） |
| Bash の `cat` | 止まる（拒否される）。ほかの読み取りコマンド（`head`・`less` など）は確かめていない |
| `node` などのプログラムを通した読み取り（`node --env-file` を含む） | 止まらない |
| シェルの `.`（`source`）での読み込み | 止まらない |
| Codex・`agy` | 止まらない（この設定は Claude Code だけに効く） |

実測したのは、Read と、Bash の `cat` だけである。この 2 つは拒否され、`node --env-file`・`test`・`.` は実行できた。止まらない経路は、**中身を表示しないという取り決め**で守る。

## 3. bootstrap を `dev` に適用する（[承認]）

`infra/bootstrap/` は、tfstate 用のバケット、必要な API の有効化、Drive の検証用のサービスアカウントを作る。バケットが先に要るので、初回は local の backend で適用し、その後に GCS へ移す。

`terraform apply` は、`plan` の結果をユーザーに示して了承を得てから実行する。期待は **8 件の追加だけ**である（API 5 件・バケット 1 件・サービスアカウント 1 件・借用の権限 1 件）。変更や削除が出たら適用しない。

### 3-1. 準備：検証者のアドレスを `local.auto.tfvars` に置く

`verifier_members` に、適用する人のアドレスを渡す。環境変数の `export` は、呼び出しをまたいで残らない。渡し忘れると、最後の `plan` でサービスアカウントの削除が出る。そこで、git に入らない `infra/bootstrap/local.auto.tfvars` に置く（`.gitignore` の `*.auto.tfvars` に当たる）。アドレスを画面に出さずに書き込み、0600 にする。

```bash
cd infra/bootstrap
( umask 077 && printf 'verifier_members = ["user:%s"]\n' "$(gcloud config get account)" > local.auto.tfvars )
chmod 600 local.auto.tfvars
```

- `*.auto.tfvars` は自動で読み込まれ、`-var-file=dev.tfvars` と一緒に使える。
- `local.auto.tfvars` があるときは、環境変数の `TF_VAR_verifier_members` よりこちらが優先される（`-var` と `-var-file` を除く）。
- このファイルは、Phase 3 で検証用のサービスアカウントを消すときに、あわせて消す。

### 3-2. 適用

```bash
cd infra/bootstrap
printf 'terraform {\n  backend "local" {}\n}\n' > backend_override.tf
terraform init -input=false
terraform plan -input=false -var-file=dev.tfvars -out=bootstrap.tfplan
# ここで plan の結果を示し、了承を得る
terraform apply -input=false bootstrap.tfplan
```

`apply` が途中で失敗したら、`backend_override.tf`・`bootstrap.tfplan`・手元の state を **消さず・移さず**、原因を直して `plan` からやり直す。手元の state は、作れたものの記録である。一部のリソースが作られていれば、`plan` の期待は、残りの件数の追加だけになる（8 件から作れた分を引いた数）。

### 3-3. GCS への移行と後片付け

次の 1 つの連なりは、`apply` が成功したときだけ実行する。前の行が失敗すれば、そこで止まり、手元の state は消えない。手元の state を消すのは、移行の成功・`terraform state list` が 8 件・`plan` の終了コード 0（差分なし）のすべてを満たしたときだけである。先頭は `rm -f` なので、`init -migrate-state` が失敗した後に、そのまま再実行できる。

```bash
rm -f backend_override.tf bootstrap.tfplan \
  && terraform init -migrate-state -force-copy -input=false \
       -backend-config="bucket=vivastack-invoice-dev-518512-tfstate" \
  && test "$(terraform state list | wc -l)" -eq 8 \
  && terraform plan -input=false -var-file=dev.tfvars -detailed-exitcode \
  && rm -f terraform.tfstate terraform.tfstate.backup
```

`-detailed-exitcode` は、差分があると 2、失敗すると 1 を返すので、`&&` の先へ進むのは 0 のときだけである。

失敗した場所ごとの復旧：

| 失敗した場所 | 戻る先 |
|---|---|
| `apply`（3-2） | 原因を直して、3-2 の `plan` からやり直す。一部が作られていれば、期待は残りの件数の追加だけ |
| `init -migrate-state`（3-3 の連なり） | 3-2 には戻らない。原因を直して、3-3 の連なりをそのまま再実行する（先頭が `rm -f` なので、消えているファイルがあっても止まらない） |
| 移行の後の `state list` か `plan`（3-3 の連なり） | 3-2 には戻らない（`Backend configuration changed` で止まる）。`-reconfigure` も使わない。手元の state を残したまま原因を調べ、直したら、残りの `state list`・`plan`・`rm -f` だけを実行する。`plan` に差分が出たら、`local.auto.tfvars` と `dev.tfvars` を確かめる。それでも残るなら、`apply` せずにユーザーに諮る |

`init -migrate-state` の失敗の後の再実行は、外部に接続しない構成（`terraform_data` だけで、backend は local どうし）で確かめた。1 回目は書き込めない場所を指定して失敗させ、2 回目は同じ連なりを再実行して、移行・`state list`・`plan`・手元の state の削除まで通った。GCS の認証や権限の失敗は、この形では再現できないので、実機の `dev` では未確認である。

### 3-4. サービスアカウントのアドレスを得る

適用の後に、検証用のサービスアカウントのアドレスを得る。4-1 の 3・4 で使う。

```bash
terraform output -raw verify_service_account_email
```

この値は `phase-1.env` の `VERIFY_SA_EMAIL` に書く（「2. 手元のファイルの置き場所」）。サービスアカウントのアドレスも、文書・レポート・commit には書かない。

### 注意

- `plan`・`apply`・`state list` の表示には、適用する人のアドレスが出る。レポート・PR・レビュー記録に写すときは、アドレスを伏せる。
- state にもメールアドレスが入る。
- API の有効化と IAM の反映には数分かかることがある。`SERVICE_DISABLED` か 403 が出たら、少し待って、失敗した場所に応じてやり直す（3-3 の復旧の表）。`apply` の失敗なら 3-2 から、移行の後の失敗なら 3-2 には戻らない。
- 確かめること：`gcloud storage buckets describe gs://vivastack-invoice-dev-518512-tfstate` でラベル 3 つとバージョニングが有効であること。
- `.terraform/`・`backend_override.tf`・`*.tfplan`・`*.tfstate`・`local.auto.tfvars` は git に入れない（`.gitignore` で対象外にしてある）。`.terraform.lock.hcl` は commit する。

## 4. Drive の準備と検証

### 4-1. 準備（[人]）

1. 個人の Drive に、`dev` のテスト用フォルダを作る。**親をたどっても「全員」に共有していない場所**にする。中身が空の PDF（取引先の情報を含まない）を、`phase1-` で始まる名前で直下に 1 つ置く。
2. そのフォルダの中に `phase1-inherited` というサブフォルダを作って「リンクを知っている全員（閲覧者）」で共有し、`phase1-` で始まる別のテスト用 PDF を置く。
3. 「3. bootstrap を `dev` に適用する」の後に、`terraform output -raw verify_service_account_email`（3-4）で得たアドレスへ、テスト用フォルダを「編集者」で共有する。
4. フォルダと 2 つの PDF の ID、3-4 で得たサービスアカウントのアドレスなどを `phase-1.env` に書く（「2. 手元のファイルの置き場所」）。
5. フォルダの所有者のアカウントの種類（個人か Google Workspace か）を、メインのセッションに伝える。アドレスは伝えなくてよい。

本番の請求書のフォルダやファイルは使わない。スクリプトが共有を変える前に確かめることは、サブコマンドで違う（`scripts/phase-1/drive-share-check.js` のとおり）。

| サブコマンド | 確かめること |
|---|---|
| `grant` | PDF であること・名前が `phase1-` で始まること・テスト用フォルダの直下にあること。どれか 1 つでも違えば、何も変えずに止まる |
| `revoke`・`lost-access` | `files.get` で名前が読めて `phase1-` で始まらなければ、何も変えずに止まる。403・404（名前が読めない）のときだけ、復旧のために進める。それ以外の失敗（5xx・通信の失敗）は、何も変えずに止まるので、もう一度実行する。`revoke` が繰り返し失敗したら、公開が残っている可能性があるので、Drive の画面で「制限付き」に戻す。親フォルダは確かめない（移動した後の解除を妨げるため） |
| `inherited` | 対象の PDF と、その親のサブフォルダの名前が `phase1-` で始まること、サブフォルダがテスト用フォルダの直下であること |

`revoke` と `lost-access` は、403・404 で名前が読めないときに止まらない。そのため、`phase-1.env` の ID の貼り間違いに注意する。

### 4-2. 検証の実行

すべて、次の形で実行する。

```bash
node --env-file="$HOME/.config/vivastack-invoice/dev/phase-1.env" scripts/phase-1/drive-share-check.js <サブコマンド>
```

| サブコマンド | 何をするか |
|---|---|
| `status` | 共有の可否・`anyone` の有無・所有者の一致を表示する（変更しない） |
| `grant` | `anyone`・`reader` を付与する。同じ付与をもう一度行い、公開のまま終わる。失敗や中断では自動で解除を試みる |
| `revoke` | `anyone` を削除する。同じ権限をもう一度削除して応答を記録し、`permissions.list` で「権限がない」ことを確かめる |
| `lost-access <権限 ID>` | サービスアカウントが共有を外された状態での削除の応答を記録する。`permissions.list: HTTP 200 (incomplete_list)` は、応答は 200 だが、権限の一覧が不完全（`permissions` の配列がない、または次のページがある）で判定できない、という意味である |
| `inherited` | 親フォルダから継承した `anyone` を、ファイル側から削除できるかを試す |

`grant` は、数分かかることがある（公開の反映を待つため）。Bash ツールで実行するときは、`timeout` を 600000 にして前景で実行する。

スクリプトは、SIGINT・SIGTERM・SIGHUP を受けると、解除を試みる。しかし、SIGKILL やツールの時間切れによる強制終了では、解除が走らず、公開が残ることがある。強制終了や時間切れの後は、必ず `status` を実行し、公開が残っていれば `revoke` する。

スクリプトは、ファイル ID・フォルダ ID・ファイル名・URL・所有者を表示しない。「未ログインで見えるか」の判定は文書化されていない URL の動きに頼るので、参考値である。合否は、人がシークレットウィンドウで確かめて決める。

### 4-3. 手順

| 順 | 担当 | 内容 |
|---|---|---|
| 1 | [承認] | `status` → `grant`（テスト用の PDF が公開される） |
| 2 | [人] | `https://drive.google.com/file/d/<ID>/view` を新しいシークレットウィンドウで開き、ログインなしで PDF が見えることを確かめる |
| 3 | [承認] | `revoke` |
| 4 | [人] | 2 と同じ URL を、同じ条件（新しいシークレットウィンドウ）で、直後と 5 分後の 2 回開き、開けないことを確かめる |
| 5 | [承認] | もう一度 `grant` |
| 6 | [人] | テスト用フォルダの共有から、検証用のサービスアカウントを外す |
| 7 | [承認] | `lost-access <grant で表示された権限 ID>`。値を記録する |
| 8 | [人] | テスト用フォルダを、サービスアカウントに「編集者」で共有し直す |
| 9 | [承認]・[人] | `revoke` を実行し、「権限がない」と表示されることを確かめる。2 と同じ URL が開けないことも確かめる |
| 10 | [承認] | `inherited` |
| 11 | [人] | サブフォルダの共有を「制限付き」に戻し、中の PDF が新しいシークレットウィンドウで開けないことを確かめる。10 が失敗しても、途中でやめても、必ず行う |

- 8 か 9 ができなければ、[人] が Drive の画面で PDF を「制限付き」に戻す。**ここまで終えずに中断しない。**
- 検証を終える条件：2 つの PDF とサブフォルダのどれも、新しいシークレットウィンドウで開けないこと。`inherited` が失敗しても、途中でやめても、11 は必ず行う。
- 途中で止まったら `revoke` を実行する。それも失敗したら、Drive の画面で共有を解除する。
- 人が開けたかどうかを、スクリプトの参考値より優先する。
- `grant` の後に `files.get` が成功しても、非公開や操作できることの根拠にはならない。公開中のファイルは、共有を外されたサービスアカウントからも読める見込みである。非公開の根拠は、`permissions.list` が成功して `anyone` がないことだけである。

## 5. 検証用のものの片付け

- 検証用のサービスアカウント・借用の権限・フォルダの共有は、Phase 3 でアプリ用のサービスアカウントができたら、個別の了承を得て消す。それまで `plan` には `infra/bootstrap/local.auto.tfvars`（3-1）が要る。消すときは、このファイルもあわせて消す。
- テスト用の 2 つの PDF とサブフォルダの共有が解除されていること（開けないこと）を、4-3 の 4・9・11 で確かめる。
- `scripts/phase-1/` は、トークンの確認（V-13・V-15）が済んだ後に消す。
