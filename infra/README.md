# infra

環境構築の手順書である。Terraform（`infra/`）で管理するものと、手作業にするものの区別は `AGENTS.md` の「環境構築（IaC）」が決めている。この文書は、Phase 1（前提検証と準備）で使う手順と、Phase 3（インフラとデプロイ）以降の、アプリのインフラの適用と秘密の値の手順を書く。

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
| 送信元の Gmail アカウントの作成（`dev` と `prod` で分ける） | [人] | `prod` は Phase 7 |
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
- 検証のスクリプトは、環境変数だけを読む。`node --env-file=<phase-1.env>` は、そのファイルの値を環境変数にするだけである。`phase-1.env` の代わりに、リポジトリの外の一時ファイル（0600。使い終えたら消す）を `--env-file` で渡してもよい。コマンドに値を直接書かない（シェルの履歴と、セッションの記録に残る）。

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
- このファイルは、検証用のサービスアカウントを消すときに、あわせて消す。`dev` では 2026-12-23 に消した（5）。**`dev` で作り直さない。**作ると、消したサービスアカウントと借用の権限の追加が `plan` に出る。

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

`dev` では片付け済みなので、この出力はもうない（5）。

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

`dev` の検証は終わり、検証用のサービスアカウントも消した（5）。この節は記録として残す。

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

- `dev` は 2026-12-23 に片付けた（フォルダの共有・サービスアカウント・借用の権限・`local.auto.tfvars`）。`plan` は `-var-file=dev.tfvars` だけで差分がない。残りは、下の `scripts/phase-1/` と Gmail のクライアント・トークンである。
- 消す順番：
  1. **[人]** テスト用の Drive のフォルダから、検証用のサービスアカウントの共有を外す。アカウントを消した後だと、相手の分からない共有が残る。**消す前に、外れたことを検証用のサービスアカウントの側から確かめる**。`dev` では共有が残っていて、この確認で気づいた。`infra/bootstrap` で次を実行し、`"files": []` になるまで 2 に進まない。残っていたら、Drive の画面で共有を外してやり直す。

     ```bash
     T="$(gcloud auth print-access-token --scopes=https://www.googleapis.com/auth/drive.readonly \
       --impersonate-service-account="$(terraform output -raw verify_service_account_email)")"
     curl --silent --header "Authorization: Bearer $T" \
       'https://www.googleapis.com/drive/v3/files?fields=files(name)'
     ```

  2. **[承認]** サービスアカウントと借用の権限を消す。`plan` を示して、個別に了承を得る。期待は **2 件の削除だけ**である。

  ```bash
  cd infra/bootstrap
  terraform init -input=false -lockfile=readonly \
    -backend-config="bucket=vivastack-invoice-dev-518512-tfstate"
  # -var は local.auto.tfvars より優先される
  terraform plan -input=false -var-file=dev.tfvars -var='verifier_members=[]' -out=cleanup.tfplan
  # 適用が成功したときだけ、消す
  terraform apply -input=false cleanup.tfplan && rm -f cleanup.tfplan local.auto.tfvars
  ```

  - `local.auto.tfvars` を先に消さない。適用が失敗したときに、元の状態の `plan` ができなくなる。
  - Gmail のクライアントとトークン・`scripts/phase-1/` は、T13 まで消さない。
  - 確かめること：`terraform plan -var-file=dev.tfvars -detailed-exitcode` が 0 で、`local.auto.tfvars` が残っていない。
- テスト用の 2 つの PDF とサブフォルダの共有が解除されていること（開けないこと）を、4-3 の 4・9・11 で確かめる。
- `scripts/phase-1/` は、トークンの確認（V-13・V-15）が済んだ後に消す。

## 6. Gmail の OAuth と下書きの検証

Gmail の検証は、`scripts/phase-1/gmail-draft-check.js` で行う。下書きを 1 回だけ送れること（FR-09 の前提）と、リフレッシュトークンが 7 日を過ぎても使えること（V-13）を確かめる。

### 6-0. 2 つのアカウントの区別

| 呼び方 | 何のアカウントか | 使う場面 |
|---|---|---|
| プロジェクトを設定するアカウント | `dev` の GCP プロジェクトの所有者 | OAuth の同意画面とクライアントの作成（6-1） |
| 認可するアカウント | 送信元の Gmail（`gmail.com`）の所有者 | 認可の画面で許可する（6-2） |

2 つは同じとは限らない。個人用のモードは、同じでなければ使えない（アプリを作ったアカウントしか認可できないため）。このフェーズでは個人用のモードを使わず、`dev` のプロジェクトの OAuth を設定する（案 A）。

### 6-1. OAuth の設定（[人]、プロジェクトを設定するアカウント）

1. （任意。V-07 の記録のため）個人用のモードの画面（`https://console.cloud.google.com/auth/overview/personal`）で、`dev` のプロジェクトを選べるかだけを見る。**「Continue」は押さない**（新しいプロジェクトができる）。
2. **プロジェクトを、プロジェクト ID `vivastack-invoice-dev-518512` で確かめる。** 表示名が同じ `vivastack-invoice-dev` のプロジェクトがもう 1 つある。表示名だけで選ばない。
3. Google Auth Platform の Branding で、アプリ名とサポートのアドレスを入れる。
4. Audience（対象）を設定する。`dev` のプロジェクトは組織に属するので、最初は**「内部」**と表示される。**「内部」のままでは、`gmail.com` のアカウントを認可できない。**「外部」に変える。
5. Data Access で、スコープに `https://www.googleapis.com/auth/gmail.compose` だけを足す。ほかのスコープは足さない。Gmail API は、bootstrap が有効にしている（3）。
6. 公開ステータスを「テスト」から**「本番環境（In production）」**にする（「アプリを公開」）。審査には出さない。**「テスト」のまま認可しない。**「テスト」のトークンは 7 日で切れる。「本番環境」にする前に得たトークンは、`revoke`（6-4）で失効させてから、認可し直す。
7. Clients で、種類「デスクトップ アプリ」のクライアントを作り、JSON をダウンロードする。**クライアントシークレットは、作成時にしかダウンロードできない。**
8. JSON を、リポジトリの外の決まった場所へ移し、元のファイルを消す。Windows のブラウザなら、ダウンロード先は `/mnt/c/Users/<ユーザー>/Downloads/` である。

   ```bash
   install -d -m 700 ~/.config/vivastack-invoice ~/.config/vivastack-invoice/dev
   install -m 600 "<ダウンロードした JSON>" ~/.config/vivastack-invoice/dev/gmail-client.json
   rm "<ダウンロードした JSON>"
   ```

   エクスプローラーで消したときは、ごみ箱も空にする。ダウンロード先が OneDrive などで同期されていれば、同期先とそのごみ箱からも消す。
9. `phase-1.env`（2）に、`GMAIL_EXPECTED_SENDER`（期待する送信元のアドレス）・`GMAIL_CLIENT_FILE`・`GMAIL_TOKEN_FILE`（絶対パス）を書く。

### 6-2. 認可（[人]、認可するアカウント）

```bash
node --env-file="$HOME/.config/vivastack-invoice/dev/phase-1.env" scripts/phase-1/gmail-draft-check.js authorize
```

1. 表示された URL を、**送信元の Gmail だけにログインした専用のブラウザのプロファイルかシークレットウィンドウ**で開く。別のアカウントにログインしたままだと、取り違えて許可する。
2. 警告の画面（「Google hasn't verified this app」）が出たら、詳細から進む。出たかどうかを、メインのセッションに伝える（V-07）。**先へ進めないときは、そこで止めて伝える。**OAuth 専用のプロジェクトを個人用のモードで作る方法（計画の T8 の案 B）に切り替えるかは、ユーザーが決める。
3. 許可すると、ブラウザは `http://127.0.0.1:<port>/?...` に戻る。スクリプトが受け取って、トークンを保存する。

スクリプトは、次のすべてを確かめてから、`{ refresh_token, obtained_at }` だけをトークンのファイルに保存する（0600）。1 つでも違えば、**保存せず、その場で失効させて**失敗にする。

- スコープが `gmail.compose` だけである。
- アクセストークンとリフレッシュトークンが返っている。
- リフレッシュトークンに期限がない（`refresh_token_expires_in` が返っていない）。
- 認可したアカウントが、`GMAIL_EXPECTED_SENDER` と同じである（前後の空白と大文字小文字は無視する。アドレスは表示しない）。

注意：

- `authorized account does not match the expected sender` と出たら、別のアカウントで許可している。トークンは保存されず、失効している。ブラウザのプロファイルを変えて、やり直す。
- 失効にも失敗したら、Google アカウントの「セキュリティ」の「サードパーティ製のアプリとサービス」から、このアプリを消す。
- 待つのは 10 分までである。Ctrl+C（SIGINT・SIGTERM・SIGHUP）でも、待ち受けを閉じる。トークンを得た後に中断したときは、失効を試みて結果を表示する。
- WSL2 では、Windows のブラウザから `127.0.0.1` に戻れないことがある。そのときは、ブラウザのアドレス欄の `http://127.0.0.1:<port>/?...` を、WSL の別の端末から `curl` で開く（`curl "<そのアドレス>"`）。`authorize` は、元の端末で動かしたままにする。`Authorization received` と返れば届いている。アドレスには 1 回だけ使える認可コードが入るので、コマンドの先頭に空白を入れるなどして履歴に残さない。
- 認可の URL は、人が開くために表示する。記録には写さない。

### 6-3. 下書きの検証（[承認]）

```bash
E="$HOME/.config/vivastack-invoice/dev/phase-1.env"
node --env-file="$E" scripts/phase-1/gmail-draft-check.js send
node --env-file="$E" scripts/phase-1/gmail-draft-check.js send --race   # 任意
```

宛先は、認可したアカウント自身だけである（引数や環境変数では変えられない）。順番の検証で 1 通、同時の検証（任意）で最大 2 通、**計で最大 3 通**が届く。順番の検証で 2 通届いた（2 回目が成功した）ときは、了承した通数を超えるので、同時の検証は行わない。実行の前に、ユーザーの了承を得る。

`send` は、次の順に行い、段階ごとに HTTP の値を表示する。

1. トークンを更新し、認可したアカウントが期待する送信元であることを確かめる。
2. 自分宛の下書きを作る。
3. 下書きを取得できることを確かめる（V-09）。
4. 1 回目の送信。`SENT` のラベルがあることを確かめる（V-09）。
5. 下書きが 404 `notFound` になることを確かめる（V-10）。
6. 同じ下書きの 2 回目の送信。結果を判定する（V-11）。
7. 直後に、認証済みの呼び出し（`getProfile`）が成功することを確かめる。

終了コード：

| コード | 意味 | 次にすること |
|---|---|---|
| 0 | 合格。2 回目が 404 `notFound` で、直後の呼び出しも成功した | 結果を記録する |
| 1 | 不合格、または判定不能（2 回目が成功した、401・403・408・429・5xx・通信の失敗、直後の呼び出しの失敗など） | 表示に従う。**2 回目が成功したか、結果が不明（408・5xx・通信の失敗）なら、`send` も `send --race` も実行せず、「送信済み」に同じ件名が 2 通ないかを確かめてユーザーに諮る。**そのほかは、原因を除き、了承を得て、新しい下書きでやり直す |
| 2 | 2 回目が 404 `notFound` 以外の確定した 4xx | 表示された HTTP の値と理由コードをユーザーに示し、合格にするかを決めてもらう |

**1 回目の結果が不明のとき**（時間切れ・通信の失敗・408・5xx）は、スクリプトは送り直さず、下書きも消さない。もう一度実行する前に、送信元の「送信済み」を確かめる。

`send --race` は、新しい下書きを 1 つ作り、同じ下書きの送信を同時に 2 回呼ぶ。成功の数と、失敗した側の HTTP の値・理由、2 つとも成功したときにメッセージの ID が同じかだけを表示する。2 つ成功しても終了コードは 0 だが、`exclusive locking is required` と表示する（Phase 5 の排他の根拠にする）。1 つが成功し、もう 1 つが 404 `notFound` 以外で失敗したときは、`UNDETERMINED` と表示して終了コード 1 にする（排他の根拠にしない）。結果が不明なときは、送り直さず、終了コード 1 で「送信済み」を確かめるよう表示する。

受信箱と「送信済み」の通数、差出人の表示名（`株式会社VivaStack`）と件名の文字化けの有無は、補助として人が確かめる。合否は API の応答で決める。

### 6-4. トークンの寿命と失効（T13）

- 取得したトークンは、V-13 の確認（取得から 8 日以上あと）まで、手元のファイルに置く。
- V-13：`refresh` で、リフレッシュトークンが使えること、取得からの日数を確かめる。メールは送らない。8 日未満か、日数が不明なら `not yet usable for the V-13 judgement` と表示する。終了コードが 0 でも、V-13 の合格にはしない。
- V-15：`revoke` で、Google 側で失効させ、その後の更新が失敗する（`invalid_grant` の見込み）ことを確かめてから、トークンのファイルを消す。失効が反映されるまで時間がかかることがあるので、更新が成功する間は 10 秒おきに 3 回まで試す。確かめられなければ、ファイルを残して失敗にする。

```bash
E="$HOME/.config/vivastack-invoice/dev/phase-1.env"
node --env-file="$E" scripts/phase-1/gmail-draft-check.js refresh
node --env-file="$E" scripts/phase-1/gmail-draft-check.js revoke   # 了承を得てから
```

- **Phase 5 では、先に `revoke` しない。**`revoke` は、そのプロジェクトのすべてのトークン（`dev` のアプリのトークンを含む）を無効にする（計画の Q5 の表）。V-13・V-15 は、計画の Q5 の順（V-13 の合格の後に V-15。スライス 13）で行う。
- 上の Phase 5 の場合を除き、**途中でやめるときも `revoke` を実行する。** 使わなくなったクライアントは、コンソールで消す。
- 送信元の Gmail のパスワードを、V-13 の確認まで変えない（Gmail のスコープを含むトークンは無効になる）。
- 認可のやり直しは、`revoke` の後に行う（V-15 の後）。先にやり直していたら、`revoke` の後に新しいトークンが使えるかを確かめ、使えなければもう一度認可する。
- **`refresh`（V-13）が `invalid_grant` なら**、公開状態を見直す（計画の T8 の案 B への切り替えは、ユーザーが決める）。`revoke` の後の更新が `invalid_grant` になるのは、正常な結果である。
- トークンのファイルがあるときは、`authorize` は拒否される。先に `revoke` で失効させてから認可し直す（Phase 5 では V-15 の後）。ファイルが壊れていて `revoke` できないときは、Google アカウントの「サードパーティ製のアプリとサービス」からこのアプリを消し、ファイルを手で消す。
- 期限つきのトークンが返ったとき（`refresh_token_expires_in`）は、保存されず失効する。公開ステータスが「本番環境」かを確かめる。
- `dev` のアプリは、手元の 1 つ目のトークンと同じものを使う（計画の Q5 の案 A'。9-5）。ファイルは V-13・V-15 のために残す。トークンのファイルは V-15 の `revoke` が消す。認可をやり直したら、新しいトークンを 9-5 のとおり入れ直し、その後で手元のファイルを消す。

### 6-5. 中身を表示しない

env・クライアント・トークンのファイルの中身を、`cat`・`Read`・`jq` などで開かない。スクリプトに読ませるだけにする（2 の表のとおり、拒否の設定で止まらない経路がある）。例外は、9-5 の値の投入だけである（値は表示されない）。スクリプトは、トークン・認可コード・アドレス・下書きとメッセージの ID を表示しない。レポートには、日付・HTTP の値・理由コード・判定だけを書く。

## 7. `dev` の Slack アプリ（T10）

Slack アプリの設定は `slack/manifest.dev.yaml` で管理する。`prod` のアプリは Phase 7 で作る。

1. **[人]** `dev` で使うワークスペースで、Slack API の「Your Apps」から「Create New App」を選び、「From a manifest」で、`slack/manifest.dev.yaml` の内容を貼って作る。
2. **インストールはしない。** `event_subscriptions`・`interactivity` は、URL が決まる Phase 4・5 で manifest に足す。スコープ（`app_mentions:read`・`chat:write`）を変えると、アプリの再インストールが要る。
3. Signing Secret・トークンは、記録しない。
4. 確かめること：「Your Apps」に `viva-worker-dev` がある。

**Request URL（Slack の向き先）を変えるとき**：`dev` の向き先は、受け口（`vivastack-invoice-dev-slack`）の `/slack/events` である（Phase 8 のスライス 4 で、本体から変えた）。

1. 保存の直前に、新しい向き先の `/health` を呼んで起動しておく。保存のとき、Slack が検証のリクエスト（`url_verification`）を送り、3 秒以内の応答を求めるため。
2. **[人]** 「Your Apps」→ `viva-worker-dev` →「Event Subscriptions」の Request URL を変え、「Verified」を確かめて「Save Changes」を押す。
3. `slack/manifest.dev.yaml` の `request_url` を同じ値にする。テスト用の依頼を 1 件投稿し、プレビューが出ることを確かめる。

**本体に戻すとき**（受け口の障害など）：Phase 8 のスライス 5 で、本体から `/slack/events`（と Bolt・署名の鍵の設定）を外した。**Request URL を戻すだけでは戻らない**（本体は 404 を返す）。PR とデプロイが要るので、急ぎの復旧には向かない。受け口だけの障害なら、10 の再実行で前の版に戻すほうが早い。戻すときは、次の順で行う。

1. **スライス 6 を適用した後だけ**：スライス 6 を revert する PR を出し、マージして、main から `terraform apply` で適用する（了承を得る）。戻すのは、本体の、署名の鍵の読み取りとキューへの投入の権限、環境変数 `SLACK_SIGNING_SECRET`・`CLOUD_TASKS_QUEUE` である。**2 より先に行う。**逆にすると、2 の本体は設定が足りず、起動できない（`config.invalid`）。
2. スライス 5 を revert する PR を出し、マージして、`deploy-dev.yml` で `dev` にデプロイする。本体の `/health` が新しい版を返し、`POST /slack/events` が署名なしで 401 になる（404 でない）ことを確かめる。
3. 上の手順で、Request URL を `https://vivastack-invoice-dev-app-1089256227774.asia-northeast1.run.app/slack/events` に戻す。

## 8. アプリのインフラを `dev` に適用する（[承認]）

`infra/modules/gcp-app/` が、`dev` と `prod` に共通のモジュールである。`infra/envs/dev/` がその呼び出しと state の場所（`app/`）を持つ。state は bootstrap（`bootstrap/`）と同じバケットに置き、prefix で分ける。

Cloud Run のサービスは 2 つある。本体（`vivastack-invoice-<env>-app`）と、Slack の受け口（`vivastack-invoice-<env>-slack`。同じイメージを `node src/receiver.ts` で起動する。Phase 8）。どちらも `deploy.yml` がイメージを更新し、Terraform は見本のイメージで作って、その後の変更（イメージ・受け口の `args`）を無視する（`ignore_changes`）。

### 8-(a) 原則

- 適用は、常に main から行う。infra の変更は、コードと分けた小さい PR で先にマージして適用し、その後に、それを使うコードの PR をマージする。
- `app/` の state に、自分で書く設定（変数・リソースの値）として、秘密の値・人のメールアドレス・個人名を入れない。`terraform plan` 用のアカウントがこの state を読めるため。秘密の値は入れ物だけを Terraform で作り、値は [人] が入れる（9）。CI が、秘密の値を書く書き方（`google_secret_manager_secret_version`・`secret_data`）を止める。
  - 例外：provider が記録する Cloud Run の `creator`・`last_modifier` には、作成・更新した人のメールアドレスが入る。例外としてよいのは、state を読めるのがリポジトリに書き込める人だけで、同じアドレスが `projects.getIamPolicy` でも見えるため。`terraform-plan.yml` のログと要約は、閲覧だけの人にも見えるので、この 2 つの値を伏せて出す。
  - Slack のユーザー ID（`approver_user_ids`）は入れてよい。
- `terraform apply` の前に `plan` の結果を示し、了承を得る。変更や削除が出たら、適用しない。
- 失敗の警告（`google_monitoring_alert_policy`）の通知先は、Terraform の外で作る（8-(f)）。通知先のメールアドレスを state に入れないため、`google_monitoring_notification_channel` は resource も data も使わない。ID（`alert_notification_channel`）だけを変数で渡す。
- Cloud Run の最小のインスタンスは、待機料金がかかるので 0 のままにする。Slack には、受け口が、停止した状態からでも 3 秒以内に応答する（Phase 8）。本体が停止しているときは、プレビューが約 4 秒遅くなる。気になるときは、`keep_warm_schedule` に予定を書くと、Cloud Scheduler が本体の `/health` を定期的に呼び、停止を防ぐ（既定は `null` で、呼ばない）。Cloud Scheduler の無料枠は、請求先アカウントごとに 3 件まで（ほかのプロジェクトのジョブも数える）。

### 8-(b) 初回

初回の適用は 2 回に分ける。秘密の値の入れ物を先に作り、[人] が許可する宛先を入れてから、残りを作る（Cloud Run の作成が、参照する版の確認で失敗しないように）。手順は「9. 秘密の値を入れる」の表にある。警告の通知先の ID（8-(f)）は、1 回目の `plan` の前に要る（変数に値がないと、`plan` が始まらない）。

```bash
cd infra/envs/dev
terraform init -input=false -lockfile=readonly

# 1 回目 [承認]：API 11 件と秘密の値の入れ物 9 件（20 件の追加だけ）
terraform plan -input=false -out=app.tfplan \
  -target='module.app.google_secret_manager_secret.this'
terraform apply -input=false app.tfplan

# （9 の [人] の手順で、参照する入れ物のすべてに版 1 を入れる。Gmail の認証情報と署名は 9-5）

# 2 回目 [承認]：残り（39 件の追加だけ。受け口のサービスと 2 つのアカウント、送信のキューと投入の権限、警告を含む）
terraform plan -input=false -out=app.tfplan
terraform apply -input=false app.tfplan
rm -f app.tfplan
terraform plan -input=false -detailed-exitcode   # 0（差分なし）
curl --silent --output /dev/null --write-out '%{http_code}\n' \
  https://vivastack-invoice-dev-app-1089256227774.asia-northeast1.run.app/health   # 200（見本のイメージ）
```

- `-target` は、この初回の 1 回目だけに使う。
- API の有効化と IAM の反映には数分かかることがある。`SERVICE_DISABLED` か 403 なら、待ってから `plan` をやり直す。作れた分は state に残るので、残りの件数の追加だけになる。
  - **1 回目をやり直すときは、同じ `-target='module.app.google_secret_manager_secret.this'` を付けて `plan` する。** 付けないと、版 1 がまだない状態で、2 回目の分（Cloud Run など）まで含む `plan` になる。2 回目をやり直すときは、`-target` を付けない。
- 版が 1 でないとき（入れ直したとき）は、`infra/envs/dev/main.tf` の `allowed_recipients_version` を直す infra の PR を先にマージする。
- Firestore の場所は後から変えられない（`asia-northeast1`）。

順番を守らないと起きること：

| 状態 | 起きること | 直し方 |
|---|---|---|
| 参照する秘密の値の版が 1 つでもないまま、2 回目の適用をする | Cloud Run の作成が、秘密の値の参照の確認で失敗する見込み。ほかのリソースは作られる | 値を入れて、`plan` からやり直す。サービスだけが残ったら、(d) のとおりに戻す |
| 2 回目の適用の前に、`terraform-plan.yml` が動く | 認証で失敗する（連携の設定も、アカウントもない） | 適用してから、ジョブを再実行する |
| 2 回目の適用の前に、`deploy-dev.yml` が動く | 検査は通り、認証で失敗する。GCP には何も起きない | 適用してから、`deploy-dev.yml` を main で手動実行する |
| 2 回目以降の適用の途中で、main のデプロイが入る | 適用が、`plan` のときの古いイメージに黙って巻き戻る見込み（(c)） | 適用の後に版を確かめ、違えば main で手動デプロイする |
| 警告の通知先の ID がない（8-(f)） | `plan` が、変数の不足で止まる | 8-(f) で通知先を作り、ID を `infra/envs/dev/main.tf` に書く |
| infra の変更をマージして、適用していない | main の `terraform-plan.yml` が失敗のままになる | main から適用し、再実行して成功させる |
| `PROD_PROJECT_ID`・`PROD_PROJECT_NUMBER` がない（Phase 7 まで） | `deploy-prod.yml` は、最初の手順でメッセージを出して失敗する | Phase 7 で登録する |

### 8-(c) 2 回目以降の適用

保存した `plan` は、そのときの稼働中のイメージを含む。適用までの間に main のデプロイが入ると、`ignore_changes` があっても、古いイメージに黙って巻き戻る見込みである（計画のレビューの推測。実機では未確認）。そこで、次の順で行い、**終わるまで main にマージしない**。`deploy-dev.yml` ができる前は巻き戻りも起きないので、`gh` の行を除いて行う。

イメージは、2 つのサービス（本体 `app` と受け口 `slack`）の両方を確かめる。どちらかが読めない・食い違うときは、適用しない。**受け口のサービスを初めて作る適用だけ**は、まだ受け口がなく、読めないので、各ブロックの `services=` を `app` だけにする（作った後の適用からは、そのまま `app slack`）。

どのブロックも、それだけで動く（シェルを分けても、`cd` と関数の定義を含む）。

```bash
# 1. plan を作る
git switch main && git pull --ff-only
# 実行中・待機中（in_progress・queued・pending）のデプロイがないことを確かめる。
# デプロイが走るのは、app/ を変えたマージと手動実行である。走っていれば、終わるのを待つ
gh run list --workflow deploy-dev.yml --limit 5

cd "$(git rev-parse --show-toplevel)/infra/envs/dev"
services="app slack"   # 受け口を初めて作る適用だけ、services=app
running_images() {
  local service image
  for service in $services; do
    image="$(gcloud run services describe "vivastack-invoice-dev-$service" \
      --project vivastack-invoice-dev-518512 --region asia-northeast1 \
      --format='value(spec.template.spec.containers[0].image)')" || return 1
    [ -n "$image" ] || return 1
    echo "$service $image"
  done
}
terraform init -input=false -lockfile=readonly
running_images > .terraform/planned-images || echo "A running image could not be read. Do not apply."   # .terraform/ は git に入らない
terraform plan -input=false -out=app.tfplan
# ここで plan の結果を示し、了承を得る
```

```bash
# 2. 適用の直前。違うとき・取れないときは、適用せずにそう表示する（上の 1 から作り直す）
cd "$(git rev-parse --show-toplevel)/infra/envs/dev"
services="app slack"   # 受け口を初めて作る適用だけ、services=app
running_images() {
  local service image
  for service in $services; do
    image="$(gcloud run services describe "vivastack-invoice-dev-$service" \
      --project vivastack-invoice-dev-518512 --region asia-northeast1 \
      --format='value(spec.template.spec.containers[0].image)')" || return 1
    [ -n "$image" ] || return 1
    echo "$service $image"
  done
}
gh run list --workflow deploy-dev.yml --limit 5
if [ ! -f app.tfplan ]; then
  echo "There is no app.tfplan. Nothing was applied."
elif now="$(running_images)" && [ -n "$now" ] && [ "$now" = "$(cat .terraform/planned-images 2>/dev/null)" ]; then
  # app.tfplan は、適用が成功したときだけ消す。失敗したら残るが、使い回さず、1 から作り直す
  terraform apply -input=false app.tfplan && rm -f app.tfplan
else
  echo "A running image differs from the one at plan time, or could not be read. Nothing was applied."
fi
```

```bash
# 3. 適用の後：2 つのイメージが前と同じで、/health の版が最後に成功したデプロイの commit と同じか
cd "$(git rev-parse --show-toplevel)/infra/envs/dev"
services="app slack"   # 受け口を初めて作る適用だけ、services=app
running_images() {
  local service image
  for service in $services; do
    image="$(gcloud run services describe "vivastack-invoice-dev-$service" \
      --project vivastack-invoice-dev-518512 --region asia-northeast1 \
      --format='value(spec.template.spec.containers[0].image)')" || return 1
    [ -n "$image" ] || return 1
    echo "$service $image"
  done
}
if now="$(running_images)" && [ -n "$now" ] && [ "$now" = "$(cat .terraform/planned-images 2>/dev/null)" ]; then
  echo "The images are the same as at plan time."
else
  # 違うときも、取れないときも、ここに来る。取れないときは、確かめ直す
  echo "An image differs from the one at plan time, or could not be read."   # 違うときだけ、main をデプロイし直す（下）
fi
curl --silent https://vivastack-invoice-dev-app-1089256227774.asia-northeast1.run.app/health
curl --silent https://vivastack-invoice-dev-slack-1089256227774.asia-northeast1.run.app/health   # 受け口（作った後）
#    違うときだけ：gh workflow run deploy-dev.yml --ref main（本体と受け口の両方を、同じ commit のイメージに更新する）

# 4. main の plan を再実行し、成功したら完了
gh workflow run terraform-plan.yml --ref main
```

受け口（`vivastack-invoice-dev-slack`）を Terraform で作ってから、Phase 8 のスライス 3 の PR のマージの後の最初のデプロイが成功するまでは、受け口は見本のイメージで、`/health` は JSON でなく HTML（見本のページ）を返す。これは異常ではない。そのデプロイが、受け口を本体と同じイメージ（`node src/receiver.ts`）に替え、同じ形の JSON（版は本体と同じ）を返すことを確かめる。

### 8-(d) 作成が途中で失敗したとき

次の表のとおりに戻す。どちらも、実行の前に了承を得る。表は本体（`vivastack-invoice-dev-app`、`module.app.google_cloud_run_v2_service.app`）のものである。**受け口のとき**は、サービスの名前を `vivastack-invoice-dev-slack`、リソースの名前を `module.app.google_cloud_run_v2_service.receiver` に読み替える（受け口の原因は、秘密の値の版・権限・probe のほか、`SLACK_SIGNING_SECRET` の読み取りの権限）。

| `plan`・`apply` の表示 | 状態 | 戻し方 |
|---|---|---|
| 409（すでにある） | サービスは GCP にあるが、state にない | `terraform import module.app.google_cloud_run_v2_service.app projects/vivastack-invoice-dev-518512/locations/asia-northeast1/services/vivastack-invoice-dev-app` の後に `plan` |
| `is tainted, so must be replaced`・削除の保護によるエラー | 作成に失敗したサービスが state にある | 原因（秘密の値の版・権限・probe）を直し、`terraform untaint module.app.google_cloud_run_v2_service.app` の後に `plan`。作り直しでなく変更だけになることを確かめる。`deletion_protection` は外さない。**差分が出ないとき**は下の段落のとおりにする |

`untaint` の後の `plan` に差分が出ないことがある（未確認）。そのときは、サービスの状態を確かめる。

```bash
gcloud run services describe vivastack-invoice-dev-app \
  --project vivastack-invoice-dev-518512 --region asia-northeast1 --format='yaml(status.conditions)'   # 受け口は -slack
```

- `type: Ready` の `status` が `'True'` なら、2 回目の最後の `plan`（終了コード 0）と、`/health` の確認へ進む。
- Ready でないのに差分がないときは、**止めて調べる。** 設定を手で変えない（`gcloud` で直さない）。表示された `conditions` の `message` を、ユーザーに示して決めてもらう。

### 8-(e) `terraform-plan.yml` の見方

`.github/workflows/terraform-plan.yml` は、`dev` の `terraform plan` を、読み取り専用のアカウント（`…-plan`）で動かす。

- PR（`infra/envs/dev/`・`infra/modules/`・このワークフローを変えるもの）：結果を、Actions の画面の要約に出す。差分があっても失敗にしない。
- main への push と手動実行：未適用の差分があると、終了コード 2 で失敗する。
- infra の変更をマージした直後は、まだ適用していないので、main の実行が失敗する。適用の後に再実行し（`gh workflow run terraform-plan.yml --ref main`）、成功したら完了。
- 失敗のまま残っていたら、適用していない変更があるか、手で変えたものがある。差分を読み、前者なら適用し、後者は Terraform に反映する。
- `app/` を変えるマージと infra を変えるマージが続くと、`plan`（`terraform-plan.yml`）とデプロイが同時に動くことがある。デプロイの成功の後に再実行した結果で判断する。
- 403 が出たら、`plan` 用のカスタムロール（`plan-access.tf`）に権限が足りない。足りない権限だけを、小さい infra の PR で足し、main から適用して再実行する。**ロールの変更は、反映に数分かかることがある。**適用の直後の再実行は同じ 403 で失敗し、数分後の再実行で成功した（2026-12-23 に 1 回観測）。適用の直後の 403 は、数分置いてもう一度実行してから判断する。

### 8-(f) 警告の通知先を作る（[承認]）

失敗の警告（`vivastack-invoice-dev-failures`）の通知先は、Terraform で作らない。メールアドレスが state に残り、`plan` 用のアカウントに読めてしまうため。通知先（notification channel）はこの手順で作り、Terraform には、アドレスを含まない ID（`projects/<project>/notificationChannels/<数字>`）だけを `alert_notification_channel` で渡す。

- アドレスを、画面・シェルの履歴・コマンドの引数・ファイルの内容の表示・ログに出さない。`read -s` で読み、`printf`（シェルの組み込み。引数に出ない）で、権限 0600 の一時ファイルに書き、`gcloud` にはファイルで渡す。終わったら一時ファイルを消す。
- `gcloud` の出力は、必ず `--format='value(...)'` で項目を絞る。絞らないと、`create`・`describe` の出力にアドレスが入る。`--log-http` は付けない。
- 確かめるときも、アドレスを表示しない（`labels` を出さない）。

```bash
# ( … ) で囲み、umask と trap が対話のシェルに残らないようにする
(
  umask 077
  channel_file="$(mktemp)"
  trap 'rm -f "$channel_file"' EXIT

  IFS= read -rsp 'Notification email address (not echoed): ' address; echo
  if [[ ! "$address" =~ ^[^[:space:]\"\\@]+@[^[:space:]\"\\@]+$ ]]; then
    echo "Not an email address. Nothing was created."
  else
    printf '{"type":"email","displayName":"vivastack-invoice-dev-failures","labels":{"email_address":"%s"}}\n' \
      "$address" > "$channel_file"
    unset address
    # 出力は ID だけ（projects/vivastack-invoice-dev-518512/notificationChannels/<数字>）
    gcloud beta monitoring channels create --project vivastack-invoice-dev-518512 \
      --channel-content-from-file "$channel_file" --format='value(name)'
  fi
  rm -f "$channel_file"
)
```

`read -s` は、人が対話で入れる手順である。エージェントが作るときは、アドレスだけを 1 行書いた手元のファイル（リポジトリの外、権限 0600）を使い、`read` の行を `IFS= read -r address < "$ADDRESS_FILE"` に替える。アドレスをコマンドに直接書かない。`cat`・`set -x` で中身を表示しない。`gcloud` のエラーにアドレスが含まれるかは未確認なので、`2>&1 | sed -E 's/[^ "]+@[^ "]+/(hidden)/g'` を通して出す。

`prod`（Phase 7 から）では、プロジェクト ID と `displayName` の `dev` を `prod` のものに読み替え、手順 1 の ID は `prod.tfvars` に書く（9-3）。

1. 出力された ID を、`infra/envs/dev/main.tf` の `module "app"` の `alert_notification_channel` に書く（ID は秘密ではなく、アドレスを含まない）。書いた後に `terraform validate` が通る。
2. 確認：`gcloud beta monitoring channels list --project vivastack-invoice-dev-518512 --format='value(name,type,displayName,enabled,verificationStatus)'`。`labels` は出さない。同じ表示名の通知先が 2 つ以上あれば、作り直したものなので、使わない方を消す（`gcloud beta monitoring channels delete <ID>`。[承認]）。
3. 適用の後、`dev` で 3 つの組を、わざと起こして通知が届くことを確かめる（Phase 8 のタスク 6 の検証。3 つとも [承認]）。通知は 30 分に 1 回までなので、それぞれの間は 30 分以上あける。2 通目が届くことで、警告が開いたままでも次の通知が出ることも確かめられる。1 回ごとに、1 日 20 件の上限を 1 件使う。**警告を作った直後は、一致しても発火しないことがある**（2026-12-24 は、作成の 32 秒後の呼び出しでは発火せず、約 6 分後の同じ呼び出しで発火した）。作成から 5 分以上あけて起こす。発火したかは、Monitoring のアラートの一覧で確かめられる。
   - 2 つ目の組（Cloud Tasks から本体への、受け付けられない依頼）：本体の URL の `/internal/tasks/prepare` に、User-Agent を `Google-Cloud-Tasks` にした POST を、認証なしで送る。401 になり、処理は動かない。

     ```bash
     curl --silent --output /dev/null --write-out '%{http_code}\n' --data '' \
       -H 'User-Agent: Google-Cloud-Tasks' \
       https://vivastack-invoice-dev-app-1089256227774.asia-northeast1.run.app/internal/tasks/prepare
     ```

   - 1 つ目の組（ERROR のログ）：Cloud Logging の `entries:write` で、`resource.type` が `cloud_run_revision`、`service_name` が受け口で、`severity` が `ERROR` のテスト用のログを 1 件書く。トークンは `gcloud auth print-access-token` で取り、表示しない（コマンドの引数にも出ないよう、`-H @<(…)` で渡す）。

     ```bash
     curl --silent --output /dev/null --write-out '%{http_code}\n' -X POST \
       -H @<(printf 'Authorization: Bearer %s\n' "$(gcloud auth print-access-token)") \
       -H 'Content-Type: application/json' \
       https://logging.googleapis.com/v2/entries:write \
       -d '{"entries":[{"logName":"projects/vivastack-invoice-dev-518512/logs/alert-test","severity":"ERROR","textPayload":"alert test, not a real failure","resource":{"type":"cloud_run_revision","labels":{"project_id":"vivastack-invoice-dev-518512","service_name":"vivastack-invoice-dev-slack","location":"asia-northeast1","revision_name":"alert-test","configuration_name":"vivastack-invoice-dev-slack"}}}]}'
     ```
   - 3 つ目の組（キューのログ。Cloud Tasks が本体に届けられなかった依頼も見つける）：届かない URL へのタスクをキューに 1 件入れる。本文もトークンもなく、`.invalid` は実在しない名前なので、外にも本体にも届かない。`OK` でない `status` がログに出るのを待ってから、再試行が続かないようタスクを消す。消し忘れても止まる：今のキュー（`…-app`）は約 20 分、送信のキュー（`…-send`）は最長で約 40 分で止まる（回数と期間の両方の上限に達するまで続く。5 回以上。間隔は 60・120・240・300 秒）。**キューは 2 つあるので、この組は両方で 1 回ずつ試す**（`Q` を変える。通知は 30 分に 1 回までなので、2 回目は 30 分以上あける）。

     ```bash
     # 今のキュー：Q=vivastack-invoice-dev-app、送信のキュー：Q=vivastack-invoice-dev-send
     P=vivastack-invoice-dev-518512 Q=vivastack-invoice-dev-app TASK=alert-test-$(date +%Y%m%d%H%M%S)
     gcloud tasks create-http-task "$TASK" --queue "$Q" --location asia-northeast1 --project "$P" \
       --url https://alert-test.invalid/ --method POST
     for _ in $(seq 12); do   # ログが出るまで、最長で約 1 分待つ
       STATUS=$(gcloud logging read "resource.type=\"cloud_tasks_queue\" AND \"$TASK\" AND jsonPayload.attemptResponseLog.status:*" \
         --project "$P" --freshness 10m --limit 1 --format='value(jsonPayload.attemptResponseLog.status)')
       [ -n "$STATUS" ] && break; sleep 5
     done; echo "status: ${STATUS:-（ログなし）}"
     gcloud tasks delete "$TASK" --queue "$Q" --location asia-northeast1 --project "$P" --quiet
     ```

   - 鳴らないことと、ログの中身：テスト用の依頼を 1 件 Slack に投稿し、プレビューが出た後に、そのタスクのキューのログを見る。成功した試行の `status` が `OK` であること（違えば、依頼のたびに警告が鳴り、1 日 20 件の上限を使い切る）と、項目の名前に、本文・ヘッダー・トークンに当たるものがないこと（NFR-06）を確かめる。項目の名前だけを出し、値は出さない。

     ```bash
     gcloud logging read 'resource.type="cloud_tasks_queue"' --project vivastack-invoice-dev-518512 --freshness 10m --format=json \
       | jq -c '.[] | {status: .jsonPayload.attemptResponseLog.status, keys: [paths(scalars) | map(tostring) | join(".")]}'
     ```

4. アドレスを変えるときは、新しい通知先を作って ID を差し替え、適用してから、古い通知先を消す。

通知が届いたときの確かめ方と再開の方法は、警告の説明文（`alert.tf` の `documentation`）に書いてある。再開の方法は、依頼した人が Slack でもう一度メンションすること。**ただし、送信のキューか `/internal/tasks/decision`・`/internal/tasks/send` の失敗のときは、もう一度メンションしない。**待ってから、12 の「途中で止まった送信の片付け」を見る。

## 9. 秘密の値を入れる（[人]）

秘密の値の入れ物は Terraform で作り（`infra/modules/gcp-app/main.tf`）、値は人が入れる。値は Terraform の変数・state・GitHub の変数に置かない。名前は `vivastack-invoice-<env>-<名前>` である。

| 入れ物（名前） | 入れる値 | 入れる時期 | Cloud Run からの参照 |
|---|---|---|---|
| `allowed-recipient-emails` | 許可する宛先（コンマ区切り） | Phase 3 の 8-(b) の 1 回目の適用の後 | する（版の番号で指定する） |
| `slack-bot-token`・`slack-signing-secret` | Slack アプリのトークンと署名の秘密 | Phase 4 の 2 段階適用の途中 | する（Phase 4 で結線。版の番号で指定） |
| `gemini-api-key` | Gemini の API キー（課金有効プロジェクト） | Phase 4 の 2 段階適用の途中 | する（Phase 4 で結線。版の番号で指定） |
| `drive-invoice-folder-id`・`spreadsheet-id` | 請求書 PDF の親 Drive フォルダ ID と管理スプレッドシート ID | Phase 4 の 2 段階適用の途中 | する（Phase 4 で結線。版の番号で指定） |
| `gmail-oauth-client` | OAuth のクライアントとトークンをまとめた JSON（`client_id`・`client_secret`・`refresh_token` の 3 項目だけ。9-5） | Phase 5 のスライス 7 の適用の前 | する（`GMAIL_CREDENTIALS`。版の番号で指定） |
| `gmail-refresh-token` | 入れない（トークンは `gmail-oauth-client` に入れる。空のまま残す） | - | しない |
| `mail-signature` | メールの署名（氏名と電話番号を含むので、Terraform の変数にしない） | Phase 5 のスライス 7 の適用の前（9-5） | する（`MAIL_SIGNATURE`。版の番号で指定） |

### 9-1. 許可する宛先の入力（Phase 3）

許可する宛先の入力（Phase 3 の Task 4）。自分の端末で実行する。2 回入力して一致と形を確かめ、件数だけを表示する。値は画面とシェルの履歴に残らない。件数を控えておき、デプロイの後の起動のログの件数（`allowed_recipient_count`）と比べる。

```bash
bash -c '
  read -r -s -p "allowed recipients (comma separated): " A; echo
  read -r -s -p "again: " B; echo
  [ "$A" = "$B" ] || { echo "The two inputs differ. Nothing was saved."; exit 1; }
  [ -n "$A" ] || { echo "Empty. Nothing was saved."; exit 1; }
  # コンマで分け、各要素の前後の空白だけを除く。内部の空白は、下の形の検査で拒否する。
  # 空の要素（a@x.y,,b@x.y、先頭・末尾のコンマ）も拒否する。
  LIST=()
  REST="$A,"
  while [ -n "$REST" ]; do
    X="${REST%%,*}"
    REST="${REST#*,}"
    X="${X#"${X%%[![:space:]]*}"}"
    X="${X%"${X##*[![:space:]]}"}"
    [[ "$X" =~ ^[^@[:space:]]+@[^@[:space:]]+\.[A-Za-z]{2,}$ ]] ||
      { echo "One of the addresses is empty or malformed. Nothing was saved."; exit 1; }
    LIST+=("$X")
  done
  C="$(IFS=,; printf %s "${LIST[*]}")"   # 保存する値は、整えた要素をコンマでつないだもの
  read -r -p "${#LIST[@]} address(es). Save? [y/N] " OK
  [ "$OK" = y ] || exit 1
  printf %s "$C" | gcloud secrets versions add vivastack-invoice-dev-allowed-recipient-emails \
    --data-file=- --project vivastack-invoice-dev-518512
'
```

```bash
# 版 1 が有効なことだけを確かめる（値は読まない）
gcloud secrets versions list vivastack-invoice-dev-allowed-recipient-emails \
  --project vivastack-invoice-dev-518512
```

### 9-2. Phase 4 の秘密の値・Drive・スプレッドシートの準備と 2 段階適用

Phase 4（スライス 1）のインフラ変更は、`main` マージ後に次の 2 段階で適用する。新しい入れ物（`drive-invoice-folder-id`・`spreadsheet-id`）と 5 件の秘密の値が揃う前に Cloud Run を更新すると、参照する版 1 がなく失敗するためである。

#### ステップ 1: 入れ物だけを先に作成する（[承認]）

この手順は Phase 3 を適用済みの既存 `dev` 環境を更新する場合のもの（新規環境では `8-(b)` と同様に既存分の入れ物も含めて先に作成する）。

```bash
git switch main && git pull --ff-only
cd "$(git rev-parse --show-toplevel)/infra/envs/dev"
terraform init -input=false -lockfile=readonly

# 新しい Secret コンテナ（drive-invoice-folder-id / spreadsheet-id）のみ先に作成
terraform plan -input=false -out=app.tfplan \
  -target='module.app.google_secret_manager_secret.this'
# ここで plan の結果（2 件の追加のみ）を示し、了承を得てから実行する
terraform apply -input=false app.tfplan
rm -f app.tfplan
```

#### ステップ 2: Gemini API キーの課金有効確認・API 制限・Drive/Sheets の準備（[人]）

`dev` と `prod` の資源・秘密の値は必ず分離し、`dev` から `prod` のキー・Drive フォルダ・スプレッドシートを参照しない（NFR-04）。

1. **Gemini API キーの課金有効確認・API 制限（NFR-03・NFR-04）**:
   - Google AI Studio（または GCP コンソール）で `dev` 専用の `GEMINI_API_KEY` を発行したプロジェクトを確認し、請求先アカウント（Cloud Billing）が紐づいて **有料枠（Pay-as-you-go / Tier 1 以上）** になっていることを確かめる（無料枠では入力が Google の製品改善に使われるため禁止）。
   - 多層防御として API キーの「API の制限」を有効にし、許可する API を `Generative Language API` のみに限定する（`prod` とは別のキーを使う）。
2. **`dev` テスト用 Drive フォルダの準備**:
   - `prod` とは分離した、実在する取引先の請求書を含まないテスト用フォルダを用意し、直下にダミーのテスト用 PDF のみを置く（親フォルダをたどって「全員」に共有されていない場所にする）。
   - `terraform -chdir="$(git rev-parse --show-toplevel)/infra/envs/dev" output -raw app_service_account_email` で得た Cloud Run 実行サービスアカウントに、テスト用フォルダを **編集者** で共有する（Phase 4 は読み取りのみだが、Phase 5 でファイルごとの共有設定を行うため）。
3. **`dev` テスト用スプレッドシートの準備**:
   - `prod` とは分離したテスト用ファイルに `customers` と `send_logs` の 2 タブを作成し、上記のサービスアカウントに **編集者** で共有する（Phase 4 は `customers` の読み取りのみ、Phase 5・6 で `send_logs` に追記する）。
   - `customers` タブの 1 行目ヘッダー（ダミー顧客データのみ登録）:
     `customer_id`, `company_name`, `aliases`, `contact_name`, `to_emails`, `cc_emails`, `is_active`
   - `send_logs` タブの 1 行目ヘッダー:
     `request_id`, `target_month`, `customer_id`, `company_name`, `drive_file_id`, `file_name`, `to_emails`, `cc_emails`, `requested_by`, `approved_by`, `send_status`, `sent_at`, `share_status`, `share_expires_at`, `revoked_at`, `gmail_message_id`, `note`
   - `send_logs` は人が読むための台帳で、判定には使わない。まれに、同じ `request_id`・`drive_file_id` の行が重なることがある（拒否・中止の記録が同時に 2 つ走ったとき）。1 件として読む。
   - フォルダ ID・スプレッドシート ID・テスト顧客のメールアドレスは git・ドキュメント・レポートに書かない。

#### ステップ 3: Phase 4 の 5 件の秘密の値を投入する（[人]）

自分の端末で実行する。入力は非表示（`IFS= read -r -s`）で受け取り、5 件すべてを読み込んで形式検証に通ってから一括で登録する（値は表示・履歴保存しない）。

```bash
bash -c '
  set -euo pipefail
  PROJECT_ID="vivastack-invoice-dev-518512"
  NAMES=(
    gemini-api-key
    slack-bot-token
    slack-signing-secret
    drive-invoice-folder-id
    spreadsheet-id
  )
  VALS=()
  trap "unset V1 V2 VALS" EXIT

  for SECRET_SUFFIX in "${NAMES[@]}"; do
    IFS= read -r -s -p "${SECRET_SUFFIX}: " V1; echo
    IFS= read -r -s -p "${SECRET_SUFFIX} (again): " V2; echo
    [ "$V1" = "$V2" ] || { echo "The two inputs differ for ${SECRET_SUFFIX}. Aborted."; exit 1; }
    [ -n "$V1" ] || { echo "Empty input for ${SECRET_SUFFIX}. Aborted."; exit 1; }
    [[ "$V1" =~ [[:space:]] ]] && { echo "Whitespace is not allowed for ${SECRET_SUFFIX}. Aborted."; exit 1; }

    case "$SECRET_SUFFIX" in
      slack-bot-token)
        [[ "$V1" =~ ^xoxb-[A-Za-z0-9-]+$ ]] || { echo "Invalid format for ${SECRET_SUFFIX}. Aborted."; exit 1; }
        ;;
      slack-signing-secret|gemini-api-key)
        [ "${#V1}" -ge 16 ] || { echo "${SECRET_SUFFIX} must be at least 16 characters. Aborted."; exit 1; }
        ;;
      drive-invoice-folder-id|spreadsheet-id)
        [[ "$V1" =~ ^[A-Za-z0-9_-]+$ ]] || { echo "Invalid format for ${SECRET_SUFFIX}. Aborted."; exit 1; }
        ;;
    esac

    VALS+=("$V1")
    unset V1 V2
  done

  for i in "${!NAMES[@]}"; do
    SECRET_SUFFIX="${NAMES[$i]}"
    SECRET_NAME="vivastack-invoice-dev-${SECRET_SUFFIX}"
    EXISTING="$(gcloud secrets versions list "$SECRET_NAME" \
      --project "$PROJECT_ID" --filter="state=ENABLED" --format="value(name)")"
    if [ -n "$EXISTING" ]; then
      echo "Warning: ${SECRET_NAME} already has enabled version(s): ${EXISTING//$'\''\n'\''/, }"
    fi
    printf %s "${VALS[$i]}" | gcloud secrets versions add "$SECRET_NAME" \
      --data-file=- --project "$PROJECT_ID"
  done
'
```

```bash
# 5 件すべてで有効な版（初回なら版 1）が揃っていることだけを確かめる（値は読まない）
for SECRET_SUFFIX in \
  gemini-api-key \
  slack-bot-token \
  slack-signing-secret \
  drive-invoice-folder-id \
  spreadsheet-id
do
  echo "== $SECRET_SUFFIX"
  gcloud secrets versions list "vivastack-invoice-dev-${SECRET_SUFFIX}" \
    --project vivastack-invoice-dev-518512
done
```

途中失敗後の再実行や値の入れ直しにより版 2 以降が作成された場合は、古い版が有効のまま残らないよう以下を実施する。

1. 上記の `gcloud secrets versions list` で既存の有効な版番号を確認する。
2. 不要になった旧版を無効化する（値誤りの版 1 などが有効のまま残るのを防ぐ）：
   `gcloud secrets versions disable <旧版番号> --secret="vivastack-invoice-dev-<名前>" --project vivastack-invoice-dev-518512`
3. `infra/envs/dev/main.tf` の該当 `*_version` 変数を新しい版の番号へ更新し、`§9-3` の手順で infra の PR として適用する。

#### ステップ 4: 残りのインフラを通常適用する（[承認]）

5 件すべての版 1 を確認したら、`8-(c) 2 回目以降の適用` の手順どおりに `running_images` の確認付きで通常 `plan` / `apply` を実行し、最後に `gh workflow run terraform-plan.yml --ref main` の成功を確認する。

### 9-3. バージョン固定の運用

値を変えたとき（新しい版を足したとき）は、`infra/envs/dev/main.tf` の該当 `*_version` 変数を新しい版の番号にし、infra の PR でマージして、8-(c) の手順で適用する。Cloud Run は、環境変数の値をインスタンスの起動時に読む。版の番号で固定すると、値の変更が infra の PR と新しいリビジョンとして残り、デプロイのときに参照先が確かめられる。`latest` だと、インスタンスを起動した時期によって値が変わり、どの値で動いているか分からない。そのため `latest` は使えない（モジュールが拒否する）。

`prod`（`infra/envs/prod/main.tf`）では、`allowed_recipients_version` と、そのほかの各 `*_version`（Phase 4 の秘密の値、`gmail_credentials_version`、`mail_signature_version`）に既定値がない。`prod.tfvars` に必ず指定する（`allowed_recipients_version` は `null` か版番号のどちらか）。失敗の警告の通知先 `alert_notification_channel`（8-(f) で作った ID）も既定値がなく、同じく `prod.tfvars` に書く。書かないと `plan` が止まる。

### 9-4. `customers` のタブを保護する（[人]。Phase 5 のスライス 6 の着手まで）

Sheets の権限はファイル単位なので、サービスアカウントを編集者にしたままでは、顧客マスタ（`customers`）を書き換えられる。`customers` のタブだけ、サービスアカウントが編集できない保護範囲にする。`send_logs` のタブは保護しない（追記するため）。ブラウザーで、スプレッドシートのオーナーのアカウントで行う。

1. スプレッドシートを開き、下の `customers` のタブを右クリックして「シートを保護」を選ぶ。
2. 右に出る「保護されているシートと範囲」で「シートを保護」を押す。
3. 「権限を設定」を押し、「この範囲を編集できるユーザーを制限する」を選ぶ。
4. 編集できる人を「自分のみ」にする。**「この範囲を編集するときに警告を表示する」は選ばない。**警告だけだと、サービスアカウントは書き換えられる。
5. 「完了」を押す。サービスアカウントのアドレスが、編集できる人の一覧に出ていないことを確かめる。

確かめ方：保護した後で、`dev` の Slack チャンネルでテスト用の取引先を `@viva-worker` に依頼し、プレビューが 1 件出ること（保護しても、顧客マスタを読めること）。書き込みができないことは、スライス 6 のコードが入った後に、`send_logs` への追記だけが成功することで確かめる。スプレッドシートの ID は、git・文書・レポートに書かない。

### 9-5. Gmail の認証情報と署名を入れる（[人]。Phase 5 のスライス 7 の適用の前）

クライアントとトークンは必ず一緒に使い、一緒に入れ替えるので、1 つの版にまとめる。中身を画面・シェルの変数・履歴に出さない。**参照する版がないまま適用すると、本体の新しい版が起動しない。**1・2・4 は、頼まれたエージェントが行ってもよい。

1. 6-4 の `refresh` が終了コード 0 で終わり、クライアントとトークンの組が使えることを確かめる（メールは送らない）。
2. 認証情報を入れる。

   ```bash
   bash -c '
     set -euo pipefail
     D="$HOME/.config/vivastack-invoice/dev"
     json() {
       jq -cjn --slurpfile c "$D/gmail-client.json" --slurpfile t "$D/gmail-token.json" \
         "{client_id: \$c[0].installed.client_id, client_secret: \$c[0].installed.client_secret, refresh_token: \$t[0].refresh_token}"
     }
     json | jq -e "all(.[]; type == \"string\" and length > 0)" >/dev/null
     json | gcloud secrets versions add vivastack-invoice-dev-gmail-oauth-client \
       --data-file=- --project vivastack-invoice-dev-518512
   '
   ```

3. 署名を入れる（貼り付けるので、人が端末で行う）。`Paste` と出てから貼り付けて Enter を押し、最後に Ctrl-D を 1 回押す。すべて受け取ってから渡すので、`gcloud` が失敗しても、貼り付けた行がシェルに流れない。空か空白だけなら保存しない。署名のメールアドレスは、その環境の送信元と同じにする。

   ```bash
   bash -c '
     set -euo pipefail
     umask 077
     F="$(mktemp)"
     trap "rm -f \"$F\"" EXIT
     echo "Paste the signature, then press Enter and Ctrl-D:"
     cat > "$F"
     grep -q "[^[:space:]]" "$F" || { echo "Empty. Nothing was saved."; exit 1; }
     gcloud secrets versions add vivastack-invoice-dev-mail-signature \
       --data-file="$F" --project vivastack-invoice-dev-518512
   '
   ```

4. 版の番号と状態だけを確かめる（値は読まない）。**表示された有効な版の番号が、`infra/envs/dev/main.tf` の `gmail_credentials_version`・`mail_signature_version` と同じであること。**入れ直して番号が進んだら、9-3 のとおり変数を直す（直さないと、前の値のまま動く）。

   ```bash
   for S in gmail-oauth-client mail-signature; do
     gcloud secrets versions list "vivastack-invoice-dev-$S" --project vivastack-invoice-dev-518512
   done
   ```

- 適用すると、コードを変えなくても、プレビューに実際の署名が出る。
- **認可をやり直したら（V-15 の後など）**、前の版のトークンは使えない。1 から 4 をもう一度行い、`gmail_credentials_version` を新しい番号にする infra の PR をマージして適用する（8-(c)）。適用の後に、新しい版で動くこと（スライス 8 以降は、下書きを作れること。スライス 10 以降は、1 通送れること）を確かめてから、前の版を破棄する。適用より先に破棄すると、動いている本体の新しいインスタンスが起動できない。
- 有効な版が 2 つ増える。無料枠（請求先アカウントごとに 6 版）を超える分は、月 約 0.12 ドルかかる。無効にした版にも料金がかかるので、使わなくなった版は無効でなく破棄する：`gcloud secrets versions destroy <番号> --secret=vivastack-invoice-dev-<名前> --project vivastack-invoice-dev-518512`（元に戻せない）。
- スライス 8 の後に戻すときは、コード → infra の順にする（10 のとおり）。

## 10. デプロイ

`app/` を変える PR を main にマージすると、`.github/workflows/deploy-dev.yml` が動く。文書・infra・フック・ワークフローだけの変更では動かない（イメージの中身は `app/` だけで決まるため）。`deploy.yml`・`deploy-dev.yml` を変えたときは、マージの後に手動実行（`gh workflow run deploy-dev.yml --ref main`）で確かめる。流れは次のとおり。

1. `ci.yml` と同じ検査（`check`）。失敗したら、デプロイのジョブは動かない。
2. `deploy.yml`（`@main`）：同じ環境へのデプロイが動いていれば、終わるのを待つ → 環境の選択 → commit が `origin/main` の祖先かの確認 → 鍵なし認証 → イメージを作って push（同じ commit のイメージがあれば、それを使う）→ **本体**の Cloud Run の更新 → 本体の `/health` が、この commit の SHA を返すまで確かめる（5 秒おきに 12 回）→ **受け口**（同じイメージ。`--args=node,src/receiver.ts`）の更新 → 受け口の `/health` の確認（同じ確かめ方）。本体の確認に失敗すると、受け口は更新されない。受け口が先に新しくなって、古い本体がその依頼を捨てることを避けるため。

   2 つの確認は、同じ処理（`deploy.yml` のステップが一時的なスクリプトに書き、2 回呼ぶ）である。別のファイルや composite action にしないのは、呼び出し元の commit のものが動くのを避けるため（信頼の境界）。

Terraform は、イメージと `gcloud` が書く項目の差分を無視する（`ignore_changes`）。インフラは Terraform が、イメージの版はこのワークフローが替える。

古いイメージは、保存の料金を抑えるため、Artifact Registry が自動で消す（作ってから 14 日を過ぎたもの。新しい 15 版は残す。1 回のビルドが最大 3 版になるので、少なくとも 5 回分）。消えた版に戻すときは、下の再実行がイメージを作り直す。ベースイメージは固定していないので、作り直したものは前とまったく同じとは限らない。

### 信頼の境界

**main に書き込める人は、`dev` にも `prod` にもデプロイできる。** いまの GitHub のプランでは、非公開のリポジトリのブランチとタグを保護できないので、リポジトリに書き込める人がこれに当たる。

- GCP が受けるのは、main の `deploy.yml` を実行しているジョブだけである（`job_workflow_ref` の完全一致）。呼び出し元（`deploy-dev.yml`・`deploy-prod.yml`）は、ブランチやタグの側で書き換えられるが、`deploy.yml` は main のものしか通らない。
- `deploy.yml` は、認証の前に、commit が main の祖先であることを、環境によらず確かめる。タグが main にない commit を指していても、デプロイできない。
- `deploy-prod.yml` の `confirm` は、押し間違いを防ぐだけである。書き換えられるので、制御にならない。
- main に書き込める人は、アプリのサービスアカウントで任意のコードを動かせる。アプリが読める秘密の値にも届く。
- Pro か Team のプランにすると、非公開のリポジトリでも main と `v*` タグを保護できる。デプロイの承認者の指定（environment の required reviewers）は、非公開のリポジトリでは Enterprise だけで使える。

### 進め方

- **先に infra をマージして適用し、後でコードをマージする。** 新しい必須の設定を読むコードの PR に、infra の変更を混ぜない。新しい版は起動に失敗し、前の版が応答し続けるだけだが、デプロイは失敗する。
- **設定を読むコードを戻すときは、コード → infra の順にする。** 逆にすると、必須の環境変数がなくなり、本体の新しい版が起動しない。
- **`app/` を変える PR をマージした人が、`deploy-dev.yml` の成功まで見届ける。** 失敗したときの状態と対応は次の表。

| 失敗した場所 | 応答している版 | 残るもの | 対応 |
|---|---|---|---|
| 検査（`check`） | 前の版 | なし | revert か修正の PR |
| 環境の選択・main の commit の確認・認証 | 前の版 | なし | 設定・起動した ref・適用の状態を確かめる |
| イメージの作成・push | 前の版 | イメージが残ることがある | 再実行（同じ SHA のイメージがあれば、それを使う） |
| 本体の Cloud Run の更新（新しい版が起動しない） | 前の版（本体・受け口とも） | 起動しないリビジョン。サービスの設定は新しいイメージを指したままなので、**このまま `terraform apply` をしない** | revert か修正の PR。設定が足りないなら、適用してから再実行 |
| 本体の版の確認 | 新しい本体か、確かめられない。受け口は前の版のまま（更新されない） | 新しいリビジョン | `/health` とログを確かめる。壊れていれば、前に成功した実行の `deploy` のジョブだけを再実行し（下）、revert の PR |
| 受け口の Cloud Run の更新（新しい版が起動しない） | 新しい本体と、前の受け口（最初のデプロイでは見本のイメージ）。**本体だけが新しい** | 起動しない受け口のリビジョン。サービスの設定は新しいイメージを指したまま（**`terraform apply` をしない**） | 本体が新旧のペイロードを受ける規則を守っていれば、前の受け口は動き続ける。受け口のログで原因を確かめ、修正の PR（か、一時的な失敗なら `deploy` のジョブだけの再実行）。**Slack の向き先を受け口に替えた後は、受け口が止まっていないか、すぐ確かめる** |
| 受け口の版の確認 | 新しい本体と、新しい受け口か確かめられない。**本体だけが新しい**かもしれない | 新しい受け口のリビジョン | 受け口の `/health` とログを確かめる。版が違うだけなら、`deploy` のジョブだけの再実行（2 つのサービスが同じ commit にそろう） |

- **本体だけが新しい状態**（受け口の更新・確認の失敗）で、本体の検査が受け口の依頼を捨てないのは、ペイロードを変えるときの規則を守っているときだけである。本体が新旧の両方を受ける PR を先に出し、受け口は次の PR で変える。**戻すときは、受け口 → 本体の順**（受け口の変更の revert を先にデプロイし、その後で本体）にする。
- 2 つのサービスは、同じ commit のイメージで更新される。`deploy` のジョブだけを再実行すると、本体 → 受け口の順に、2 つが同じ版にそろう（途中で止まっていた場合の復旧にも使える）。前の版に戻す再実行は本体を先に替えるので、受け口のペイロードが前の版と違うときは、その数分間の依頼を、前の本体が捨てることがある（`prepare.invalid_payload` の警告。再メンションで直る）。ペイロードを変えた版から戻すときは、上の順番（受け口 → 本体）を、PR で 1 つずつデプロイして守る。
- 再実行（前の版に戻す）は応急処置である。前に成功した実行を開き、**`deploy` のジョブだけ**を再実行する。Actions の画面の「Re-run jobs」から `deploy` を選ぶか、`gh run rerun --job <job の ID>` を使う。ID は `gh run view <実行の ID> --json jobs --jq '.jobs[] | {name, databaseId}'` で得る `deploy` の `databaseId` である（ブラウザーの URL にある番号では 404 になる）。`check` は動かない。「Re-run all jobs」（すべてのジョブの再実行）だと `check` も動くので使わない。元の実行から 30 日以内だけできる。`deploy.yml` は、元の実行のときの版が使われる。**ジョブだけの再実行で、前の版に戻ることは、実機では未確認である。** main と稼働中の版が違うままになるので、戻した後に、続けて revert か修正の PR を出す。トラフィックや版を `gcloud` で手で変えない。
- **スライス 3（本体が `…-intake` を受ける版）のマージより前の実行は、再実行しない。** その実行の `deploy.yml` は、本体だけを、`…-intake` を知らない版に戻す。Slack の向き先を受け口に替えた後は、受け口の依頼がすべて 403 になる。
- **スライス 6 を適用した後は、スライス 5（本体から `/slack/events` を外した版）のマージより前の実行も、再実行しない。** 前の版の本体は、スライス 6 で外した環境変数を必須とするので、起動できない（新しい版が立ち上がらず、`deploy` が失敗する）。
- **本体の `…-intake` の許可（スライス 3）を revert するときは、先に Slack の向き先を本体に戻す**（7 の「本体に戻すとき」の順で行う。スライス 5・6 の後は、Request URL を戻すだけでは戻らない）。逆の順にすると、受け口は Slack に 200 を返すのに、本体が依頼をすべて 403 で断る。
- ワークフローのファイル名を変えると、認証を通らなくなる（GCP の条件がファイル名を見ている）。

### `prod`（Phase 7 から）

`deploy-prod.yml` は、`v*` タグから手動で実行する。`PROD_PROJECT_ID`・`PROD_PROJECT_NUMBER` を、GitHub の変数に先に登録しておく（ないと、最初の手順で失敗する）。

```bash
gh workflow run deploy-prod.yml --ref v1.0.0 -f confirm=prod
```

デプロイのジョブは、環境ごとに 1 つずつ動く（`deploy.yml` の `concurrency`）。2 つのタグで実行すると、後のものは待ち、待ち始めた順にデプロイされる。最後にデプロイされた版が残るので、古いタグを後から実行しない。

## 11. 送信の緊急停止（[承認]）

誤った宛先に送りそうなとき、公開したままのリンクが見つかったとき、トークンが漏れたかもしれないときの手順。**①〜④の順に行い、再開（④）は最後にする。**

Gmail（下書きの作成・取得・送信・削除）と Drive 公開・送信は実装済み（Phase 5 のスライス 8〜10）であり、下の②・③は実装した項目名（Secret Manager の入れ物、`permissions.list`・`delete`、`approval_requests` の `send.files`、`file_states`）に合わせて書いている。

`P` と `Q` は、手順のたびに入れる。`dev` の値は次のとおり。

```bash
P=vivastack-invoice-dev-518512 Q=vivastack-invoice-dev-send
```

**① 送信のキューを止める。**

```bash
gcloud tasks queues pause "$Q" --location asia-northeast1 --project "$P"
gcloud tasks queues describe "$Q" --location asia-northeast1 --project "$P" --format='value(state)'   # PAUSED
```

- 実行中の 1 件は止まらない。Cloud Run のログで、その依頼が終わったかを確かめる。
- 待っているタスクは、消えずに残る。
- 手で止めたら、**すぐ Terraform に同じ状態を反映する。** `infra/modules/gcp-app/main.tf` の `google_cloud_tasks_queue.send` の `desired_state` を `"PAUSED"` に書き換える infra の PR を出し、8-(c) の手順で適用する。**手での停止・再開は、`plan` に差分として出ない**（2026-12-26 に `dev` で確かめた。手で止めた後の `plan` も、前に適用した値からの変更だけを出した）。今の状態は `plan` でなく、必ず上の `describe` で確かめる。反映しないと、止まっていることが Terraform からは分からないまま残る。
- `desired_state = "PAUSED"` を入れる PR では、`infra/modules/gcp-app/tests/module.tftest.hcl` の `dev_send_queue` の検査（`PAUSED` でないこと）が落ちる。**同じ PR で、その検査の `!= "PAUSED"` を `== "PAUSED"` に変える（消さない）。**④で `RUNNING` に戻す PR で、`!=` に戻す。
- 止めている間は、タスクが実行されず、失敗も起きないので、失敗の警告は鳴らない。
- **承認ボタンは、送信のキューを止めても押せる。**押されると、`PROCESSING` の依頼とタスクが増える。承認も止めたいときは、今のキュー（`Q=vivastack-invoice-dev-app`、`google_cloud_tasks_queue.app`）も、同じ方法（`pause`・Terraform への反映・④の再開）で止める。プレビューも止まる。

**② Gmail の失効（スライス 8 以降）。** 送信元の Google アカウントの「サードパーティ製のアプリとサービス」から、このアプリを消す。以降の下書きと送信は、認証切れで失敗する。

- 失効は、すぐ効くとは限らない。得てあるアクセストークンは、しばらく使えることがある。**すぐ止めるのは①である。**実行中の依頼が終わり、失効が効いたこと（6-4 の `refresh` が `invalid_grant` になる）を確かめるまで、④に進まない。
- ②を行ったら、④の再開の前に、認可のやり直しが要る。Google 側ではもう失効しているので、`revoke` は要らない。手元のトークンのファイルを手で消し（あると `authorize` が拒否される）、6-2 で認可し、新しい版を入れて適用する。6-4 の「V-15 の後」の条件は、この場合は当てはめない。
- V-13（7 日を過ぎたトークンの確認）の前に②を行うと、確認に使うトークンも切れるので、新しいトークンで 8 日を数え直す。
- Secret Manager の版を無効にするだけでは止まらない。動いているインスタンスは、起動時に読んだ値を持っているため。
- 漏えいの疑いがあるときは、OAuth のクライアントのシークレットも作り直す（[人]。Google Cloud の「API とサービス」の「認証情報」）。

**③ 公開の総点検（スライス 9 以降）。** ②では、公開したリンクは止まらない。次の手順で確かめて戻す。

1. Firestore の `file_states`（`file_states/{driveFileId}` の独立したコレクション。`approval_requests` の項目ではない）で、`shareStatus` が `REVOKE_FAILED` の文書と、止めたい送信の `PUBLIC` の文書を探す。止めたい依頼が `approval_requests` に残っていれば、`send.files`（`{ fileId, wasPublic }`）と `send.revokeFailedFileIds` も確かめる。
2. 対象のファイルについて、Drive API の `permissions.list`（`pageSize=100`、`nextPageToken` がある間はページ送りして全件読む）で `type=anyone` の権限を探し、`type=anyone` だけを `permissions.delete` で消して、削除後にもう一度 `permissions.list`（同じく全ページ）を呼んで `anyone` がなくなっていることを確かめる。ただし、`send.files` で `wasPublic` が `true` のファイル（以前の送信で `PUBLIC` だったもの、人が共有したもの、親フォルダから継承したもの）は消さずに残す。
3. Drive の請求書のフォルダ全体（`旧版` フォルダを含む）を総点検する。
   - **先に、フォルダそのものに `type=anyone` の権限がないかを見る。あれば、消す前に、`file_states` が `PUBLIC` のファイルを控える。**フォルダの共有を戻すと、中のファイルの公開も消え、取引先に送ったリンクが切れる（2026-12-26 に `dev` で確かめた。システムが 1 件ずつ公開したファイルも消えた）。`file_states` と `send_logs` は `PUBLIC` のまま残り、知らせも出ない。漏えいを止めるのが先なので、控えたら、共有を戻すのを待たない。
   - 次に、ファイルに `type=anyone` の権限が残っていないかを見る。人が共有したものも含めて、持ち主に確かめてから解除する。
   - ふだんから、請求書のフォルダも、中のファイルも、手で「リンクを知っている全員」に共有しない。
4. 最後に `file_states/{driveFileId}` の `shareStatus`（および `revokedAt`）を実際の Drive の状態に合わせる（解除したものは `REVOKED`・`revokedAt`、解除できなかったものは `REVOKE_FAILED`。`lastSentAt` などの送信履歴の項目は変えない。一度も送信されておらず公開も残っていないファイルには文書を作らない。未送信ファイルの文書を `REVOKE_FAILED` で新規作成するときは、`FileStateSchema` の必須 10 項目 `fileId`・`fileName`・`invoiceKey`・`lastSentAt: null`・`lastSendStatus: null`・`lastSentSha256: null`・`shareStatus: 'REVOKE_FAILED'`・`shareExpiresAt: null`・`revokedAt: null`・`lastRequestId: null` をすべて揃える）。**3 でフォルダの共有を戻したために公開が消えただけのファイルは、5 で決めるまで変えない。**
5. 3 でフォルダの共有を戻したときだけ：切れたリンクを直す。4 が終わってから、[承認] 1 件ずつ、次を**すべて**満たすファイルだけを「リンクを知っている全員・閲覧者」に共有し直す（同じリンクがまた開ける）。1 つでも分からなければ、共有し直さない。
   - 3 で控えたファイルで、`permissions.list` に `anyone` がない。
   - 2・3 で、意図して解除したものではない（4 の後の `file_states` が `PUBLIC` のままである）。
   - 止めたい依頼（誤送付や漏えいの疑いがある送信）のファイルではない。
   - 期限（`shareExpiresAt`）を過ぎていない。
   - 送信を頼んだ人に、公開を続けてよいことを確かめた。

   共有し直さないファイルは、4 と同じく `file_states` を `REVOKED`・`revokedAt` に合わせる。

**④ 再開の確認（最後の項目）。**

1. 待っているタスクを見て、送りたくないものを消す。

   ```bash
   gcloud tasks list --queue "$Q" --location asia-northeast1 --project "$P" --format='value(name)'
   gcloud tasks delete <タスクの名前の最後の部分> --queue "$Q" --location asia-northeast1 --project "$P" --quiet
   ```

   止めた後に積まれた分も、この一覧に出る。タスクを消した依頼は、12 の手順で片付ける（`PROCESSING` のまま残るため）。
2. 原因が直ったことを確かめる。②を行ったときは、実行中の依頼が終わり、失効が効いたことも確かめ、認可のやり直し・新しい版・適用を済ませる。
3. Terraform で `desired_state = "RUNNING"` に書き換え、適用する。**行を消すだけにしない**（消したときに、再開されるかを確かめていないため）。`plan` で `PAUSED` から `RUNNING` への変更が出ることを確かめる。同じ PR で、`module.tftest.hcl` の `dev_send_queue` の検査を元に戻す。今のキューも止めたときは、それも同じ手順で再開する。
4. `gcloud tasks queues describe`（①の 2 行目）が `RUNNING` を返すこと（今のキューも止めたときは、両方）。止めたままにしない。
5. 再開しても、`send.startedAt` から 45 分を過ぎた依頼は、送られずに `FAILED` になる（スライス 5 以降）。

`dev` で、止める → 再開を 1 回試した（2026-12-26。Phase 5 のスライス 12）。止めている間に承認された依頼は `PROCESSING` のまま待ち、再開の適用から約 15 秒で送信された。

## 12. 途中で止まった送信の片付け

**送信（`SENDING`・`SENT_SAVED`）を含む全段階（スライス 5〜10）の片付け手順である。** 項目の名前（`send.startedAt`・`send.leaseUntil`・`invoice_locks` の持ち主（文書の `requestId`）・タスク名 `send-<依頼の ID>`）はスライス 5、下書きの項目（`send.draftId`・`send.draftCreateAttempts`・`send.draftDeleteAttemptedAt`・`send.draftDeletedAt`・`send.phase` の `DRAFTED`・`ROLLING_BACK`）はスライス 8、公開の項目（`send.phase` の `PUBLISHING`・`send.files`（`{ fileId, wasPublic }`）・`send.revokeFailedFileIds`・`file_states/{driveFileId}` の `shareStatus`）はスライス 9、送信の項目（`send.phase` の `SENDING`・`SENT_SAVED`、`send.sendAttemptedAt`・`send.outcomeUnclear`・`send.gmailMessageId`・`send.sentAt`、理由コード `gmail_rejected`・`send_unconfirmed`）はスライス 10 の実装の名前である。

**探し方：** `approval_requests` で、`status` が `PROCESSING` で、`send.startedAt` が 45 分より前の依頼。

**始めてよい条件（すべて満たすとき）：**

- `approval_requests/<依頼の ID>` の `send.phase` が `CHECKING`・`DRAFTED`・`PUBLISHING`・`SENDING`・`ROLLING_BACK` のどれかである。**`SENT_SAVED` は送信成功の保存とロック解除まで終わっているため、共有もロックも触らず、送信タスクの再試行または Phase 6 の日次バッチに任せる**（下のスクリプトも `SENT_SAVED` は必ず断る）。
- `approval_requests/<依頼の ID>` の `send.startedAt` から 45 分以上たっている。
- `send.leaseUntil` が過ぎている。
- 送信のキューに、`send-<依頼の ID>` のタスクがない。

  ```bash
  gcloud tasks list --queue vivastack-invoice-dev-send --location asia-northeast1 --project vivastack-invoice-dev-518512 --format='value(name)'
  ```

急ぐときに省けるのは、45 分だけである（環境変数 `SKIP_AGE_CHECK=1` を明示したときだけ、スクリプトが 45 分を確かめない）。`send.phase` が `SENT_SAVED` でないこと、タスクがないこと、`send.leaseUntil` が過ぎていることは省けない。タスクがあれば先に消し（11 の④の 1）、`leaseUntil` が過ぎるのを待つ。

**直し方（`SENT_SAVED` 以外のとき）：**

まず **送信元の Gmail の「送信済み」で、この請求書のメールがすでに送られていないかを確かめる**（特に `send.phase` が `SENDING`、`send.outcomeUnclear` が `true`、`send.sendAttemptedAt` が入っている、または `send.failureReason` が `draft_missing`・`send_unconfirmed` の場合）。

- **すでに「送信済み」に入っていた場合（送信成功済み）：**
  **下書きを消さず、Drive の共有も解除しない。** ロックを外し、この依頼のアプリコードが書くのと同じ `file_states` と `approval_requests` を 1 つのトランザクションで更新する：
  - 各対象ファイルの `file_states/{driveFileId}` に `FileStateSchema` 必須 10 項目（`fileId`, `fileName`, `invoiceKey`, `lastSentAt`: `send.sendAttemptedAt` があればその日時・なければ現在日時, `lastSendStatus: 'SEND_UNKNOWN'`, `lastSentSha256`: 対象ファイルの `sha256`, `lastRequestId`: 依頼 ID, `shareStatus` / `shareExpiresAt` / `revokedAt`: 公開後 `send.files` に対象ファイルが含まれるなら `shareStatus: 'PUBLIC'`, `revokedAt: null`, `shareExpiresAt` は既存の有効な期限（`shareStatus` が `PUBLIC` または `REVOKE_FAILED` のもののみ）と `send.shareExpiresAt` の遅い方（`laterShareExpiresAt`）。公開前 `send.files === null`（または `send.files` に含まれない不整合時）なら既存の `shareStatus`・`shareExpiresAt`・`revokedAt` を維持し、新規文書なら `'PRIVATE'`・`null`・`null`）を書き込む。
  - `approval_requests/{requestId}` を `status: 'SEND_UNKNOWN'`, `send.leaseToken: null`, `send.leaseUntil: null`, `send.failureReason: 'manual_cleanup'`（または既存の `draft_missing` / `send_unconfirmed`）へ更新し、同じトランザクションで持ち主がこの依頼の `invoice_locks` を消す。
  - 次を 1 つのトランザクションで実行する（`validId`・`SENT_SAVED` 拒否・`leaseUntil` 確認・45 分確認付き）：

    ```bash
    cd app && REQ=<依頼の ID> node --input-type=module <<'EOF'
    import { Firestore, Timestamp } from '@google-cloud/firestore';
    const db = new Firestore({ projectId: 'vivastack-invoice-dev-518512', databaseId: 'vivastack-invoice-dev-db' });
    const id = process.env.REQ;
    const validId = v => typeof v === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(v) && !/^__.*__$/.test(v);
    if (!validId(id)) throw new Error('invalid request id');
    const laterShareExpiresAt = (existing, current) => {
      if (existing == null) return current ?? null;
      if (current == null) return existing;
      return existing >= current ? existing : current;
    };
    const ref = db.collection('approval_requests').doc(id);
    const released = await db.runTransaction(async tx => {
      const request = await tx.get(ref);
      const { status, send, files = [] } = request.data() ?? {};
      if (status !== 'PROCESSING' || !send) throw new Error('not a PROCESSING request');
      if (send.phase === 'SENT_SAVED') throw new Error('send.phase is SENT_SAVED (do not touch shares or locks; leave to Phase 6)');
      if (send.sentAt != null || send.gmailMessageId != null) {
        throw new Error('send.sentAt or send.gmailMessageId is already set');
      }
      if (!['CHECKING', 'DRAFTED', 'PUBLISHING', 'SENDING', 'ROLLING_BACK'].includes(send.phase)) {
        throw new Error('send.phase is not a cleanable phase');
      }
      if (send.leaseUntil && send.leaseUntil.toMillis() > Date.now()) throw new Error('the lease has not expired');
      const skipAgeCheck = process.env.SKIP_AGE_CHECK === '1';
      if (!skipAgeCheck && !(send.startedAt && Date.now() - send.startedAt.toMillis() >= 45 * 60_000)) {
        throw new Error('less than 45 minutes since send.startedAt');
      }
      const validKey = v => typeof v === 'string' && /^\d{2}-\d{4}-\d{1,15}_[a-z0-9_-]+$/.test(v);
      if (!Array.isArray(files) || files.length === 0) throw new Error('request.files is empty');
      if (!files.every(f => validId(f.fileId) && validKey(f.invoiceKey))) {
        throw new Error('invalid fileId or invoiceKey in request.files');
      }
      const lockNames = [...new Set(files.flatMap(f => [`key_${f.invoiceKey}`, `file_${f.fileId}`]))];
      const lockRefs = lockNames.map(name => db.collection('invoice_locks').doc(name));
      const fileIds = [...new Set(files.map(f => f.fileId))];
      const fileRefs = fileIds.map(fileId => db.collection('file_states').doc(fileId));
      const [locks, fileSnaps] = await Promise.all([
        Promise.all(lockRefs.map(r => tx.get(r))),
        Promise.all(fileRefs.map(r => tx.get(r)))
      ]);
      const fileMap = new Map(fileIds.map((fileId, i) => [fileId, fileSnaps[i]]));
      const nowTs = Timestamp.now();
      const lastSentAt = send.sendAttemptedAt ?? nowTs;
      const publishedFiles = Array.isArray(send.files) ? send.files : null;
      const shareExpiresAtCurrent = send.shareExpiresAt ?? null;
      for (const f of files) {
        const snap = fileMap.get(f.fileId);
        const existing = snap?.exists ? snap.data() : undefined;
        if (existing && existing.fileId !== f.fileId) throw new Error('file_states fileId mismatch');
        const publishedEntry = publishedFiles?.find(item => item.fileId === f.fileId);
        const activeExpiry =
          existing && (existing.shareStatus === 'PUBLIC' || existing.shareStatus === 'REVOKE_FAILED')
            ? (existing.shareExpiresAt ?? null)
            : null;
        const nextShare =
          publishedEntry !== undefined
            ? { shareStatus: 'PUBLIC', shareExpiresAt: laterShareExpiresAt(activeExpiry, shareExpiresAtCurrent), revokedAt: null }
            : {
                shareStatus: existing?.shareStatus ?? 'PRIVATE',
                shareExpiresAt: existing?.shareExpiresAt ?? null,
                revokedAt: existing?.revokedAt ?? null
              };
        tx.set(db.collection('file_states').doc(f.fileId), {
          fileId: f.fileId,
          fileName: f.fileName,
          invoiceKey: f.invoiceKey,
          lastSentAt,
          lastSendStatus: 'SEND_UNKNOWN',
          lastSentSha256: f.sha256,
          lastRequestId: id,
          ...nextShare
        });
      }
      const keepReason =
        send.failureReason === 'draft_missing' || send.failureReason === 'send_unconfirmed'
          ? send.failureReason
          : 'manual_cleanup';
      const mine = lockRefs.filter((_, i) => locks[i].data()?.requestId === id);
      tx.update(ref, {
        status: 'SEND_UNKNOWN',
        send: { ...send, leaseToken: null, leaseUntil: null, failureReason: keepReason },
        updatedAt: nowTs
      });
      for (const r of mine) tx.delete(r);
      return mine.length;
    });
    console.log(`SEND_UNKNOWN; released ${released} lock(s)`);
    process.exit(0);
    EOF
    ```

  - 続けて下の「`send_logs` の補い方」のとおり、`SEND_UNKNOWN`（公開済みなら `share_status: 'PUBLIC'`）の行を `send_logs` に補う。
- **「送信済み」になく、未送信であった場合：**
  下書き → 共有 → Firestore の順に戻す：

1. その依頼の下書きを、送信元の Gmail で消す。
   - `send.draftId` がある（`send.phase` が `DRAFTED`・`PUBLISHING`・`SENDING`・`ROLLING_BACK`）ときは、その下書きである。Gmail の下書きの一覧から、その ID の下書きを開いて消す（ID は、画面・ログ・レポートに貼らない）。`send.draftDeletedAt` があれば、消えているはずなので、一覧に残っていないことだけを確かめる。
   - `send.draftId` がない（`send.phase` が `CHECKING`）ときも、下書きを作った直後に落ちて、ID を保存できていないものが残っていることがある。下書きの一覧に、この依頼の件名（`請求書送付・VivaStack（<対象月>）`。`dev` は先頭に `[DEV]`）の下書きがあれば、未送信であることを確かめて消す。
   - 下書きを作る呼び出しが時間切れになった、または ID を保存できなかったときは、`send.draftId` がなくても（あっても別の下書きが）残っていることがある。`send.draftCreateAttempts` が、保存できた ID の数（`send.draftId` があれば 1、なければ 0）より多ければ、その可能性がある。このとき、終わりの知らせ（スレッド）に「下書きが残っている可能性があります」と出て、ログに `send.draft_unconfirmed`（WARNING）が出る。知らせが出たら、上と同じく件名で探して、未送信であることを確かめて消す。
   - 下書きを消せずに終わった依頼（認可が切れているとき）は、スレッドに「下書きが残っています」と出る。認可をやり直してから（9-5）、同じように消す。
2. `send.phase` が `PUBLISHING`・`SENDING`・`ROLLING_BACK` で `send.files` があるときは、公開したファイルの共有を戻す。**ただし、`send.phase === 'SENDING'`・`send.outcomeUnclear === true`・`send.sendAttemptedAt` が入っている・`send.failureReason` が `draft_missing`・`send_unconfirmed` の場合は、送信元の Gmail の「送信済み」で未送信を確認できるまで共有を解除しない**（すでに送信済みなら、相手がリンクを開くため）。
   - 対象は `send.files` のうち `wasPublic` が `false` のファイルだけである。**`wasPublic` が `true` のファイル（以前の送信で `PUBLIC` だったもの、人が共有したもの、親フォルダから継承したもの）は消さずに残す。**
   - 対象ファイルごとに Drive API の `permissions.list`（`pageSize=100`、`nextPageToken` がある間はページ送りして全件読む）で `type=anyone` の権限 ID を調べ、`type=anyone` だけを `permissions.delete` で消して、削除後にもう一度 `permissions.list`（同じく全ページ）を呼んで `anyone` がないことを確かめる。
   - あわせて、Drive の請求書のフォルダ全体（`旧版` フォルダを含む）に意図しない `anyone` が残っていないかを総点検する。**フォルダそのものに `anyone` があれば、消す前に、11 の③の 3 を読む**（消すと、送信済みの請求書のリンクも切れる）。
   - 最後に `file_states/{driveFileId}` の `shareStatus`（および `revokedAt`）を実際の Drive の状態に合わせる（`send.revokeFailedFileIds` にあったものなどを解除できたら `REVOKED`・`revokedAt`、解除できなければ `REVOKE_FAILED`。`lastSentAt` などの送信履歴の項目は変えない。一度も送信されておらず公開も残っていないファイルには文書を作らない。未送信ファイルの文書を `REVOKE_FAILED` で新規作成するときは、`FileStateSchema` の必須 10 項目 `fileId`・`fileName`・`invoiceKey`・`lastSentAt: null`・`lastSendStatus: null`・`lastSentSha256: null`・`shareStatus: 'REVOKE_FAILED'`・`shareExpiresAt: null`・`revokedAt: null`・`lastRequestId: null` をすべて揃える）。なお、手動で共有解除に失敗したまま手順 3 へ進み、かつ送信のタスクがキューに残っている場合、`approval_requests` の `send.revokeFailedFileIds` を更新していないと、残タスクが `send_logs` を書く際に `PRIVATE` として記録し得るため、必要に応じて `send.revokeFailedFileIds`（または `send_logs` の行）も合わせる。
3. 依頼を `FAILED` にし、その依頼が持つロックを消す。**1 つのトランザクションで行う。** ロックを確かめてから消すまでの間に、別の依頼が引き継ぐ（終わった依頼のロックは引き継げる）ことがあるため、Console で 1 件ずつ消さない。次を実行すると、トランザクションの中で、依頼が `PROCESSING` で `send.phase` が `CHECKING`・`DRAFTED`・`PUBLISHING`・`SENDING`・`ROLLING_BACK` のどれか（`SENT_SAVED` および `send.sentAt` / `send.gmailMessageId` 設定済みは拒否）で、排他が切れていて、`send.startedAt` から 45 分以上たっている（`SKIP_AGE_CHECK=1` のときだけ、この 45 分は確かめない）こと、および `SENDING`・`outcomeUnclear: true`・`send.sendAttemptedAt` 設定済み・`draft_missing`・`send_unconfirmed` では `ALLOW_UNCLEAR_SEND=1`（または `ALLOW_DRAFT_MISSING=1`）が明示されていることと、各ロックの持ち主がその依頼であることを確かめ、そうでなければ何も書かずに例外で止まる。ほかの依頼のロックは消さない。実行するには、`gcloud auth application-default login` の済んだ手元の環境が要る。**条件に合わずに断られたら、2 分ほど待ってからやり直す。**2026-12-26 に `dev` で、断られた直後にもう一度実行すると、約 90 秒待った後に何も書かずに終わった（断られた実行のトランザクションが、ロックを持ったまま終わったためと考えられる。原因は確かめていない）。その後の実行はすぐに成功した。`FAILED; released …` と出なければ、書かれていない。

   ```bash
   cd app && REQ=<依頼の ID> node --input-type=module <<'EOF'
   import { Firestore, Timestamp } from '@google-cloud/firestore';
   const db = new Firestore({ projectId: 'vivastack-invoice-dev-518512', databaseId: 'vivastack-invoice-dev-db' });
   const id = process.env.REQ;
   const validId = v => typeof v === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(v) && !/^__.*__$/.test(v);
   if (!validId(id)) throw new Error('invalid request id');
   const ref = db.collection('approval_requests').doc(id);
   const released = await db.runTransaction(async tx => {
     const request = await tx.get(ref);
     const { status, send, files = [] } = request.data() ?? {};
     if (status !== 'PROCESSING' || !send) throw new Error('not a PROCESSING request');
     if (send.phase === 'SENT_SAVED') throw new Error('send.phase is SENT_SAVED (do not touch shares or locks; leave to Phase 6)');
     if (send.sentAt != null || send.gmailMessageId != null) {
       throw new Error('send.sentAt or send.gmailMessageId is already set');
     }
     if (!['CHECKING', 'DRAFTED', 'PUBLISHING', 'SENDING', 'ROLLING_BACK'].includes(send.phase)) {
       throw new Error('send.phase is not a cleanable phase');
     }
     const unclear =
       send.phase === 'SENDING' ||
       send.outcomeUnclear === true ||
       send.sendAttemptedAt != null ||
       send.failureReason === 'draft_missing' ||
       send.failureReason === 'send_unconfirmed';
     if (unclear && process.env.ALLOW_UNCLEAR_SEND !== '1' && process.env.ALLOW_DRAFT_MISSING !== '1') {
       throw new Error('unclear send state: check Gmail Sent first, then set ALLOW_UNCLEAR_SEND=1');
     }
     if (send.leaseUntil && send.leaseUntil.toMillis() > Date.now()) throw new Error('the lease has not expired');
     const skipAgeCheck = process.env.SKIP_AGE_CHECK === '1';
     if (!skipAgeCheck && !(send.startedAt && Date.now() - send.startedAt.toMillis() >= 45 * 60_000)) {
       throw new Error('less than 45 minutes since send.startedAt');
     }
     const validKey = v => typeof v === 'string' && /^\d{2}-\d{4}-\d{1,15}_[a-z0-9_-]+$/.test(v);
     if (!Array.isArray(files) || files.length === 0) throw new Error('request.files is empty');
     if (!files.every(f => validId(f.fileId) && validKey(f.invoiceKey))) {
       throw new Error('invalid fileId or invoiceKey in request.files');
     }
     const names = new Set(files.flatMap(f => [`key_${f.invoiceKey}`, `file_${f.fileId}`]));
     const refs = [...names].map(name => db.collection('invoice_locks').doc(name));
     const locks = await Promise.all(refs.map(r => tx.get(r)));
     const mine = refs.filter((_, i) => locks[i].data()?.requestId === id);
     tx.update(ref, {
       status: 'FAILED',
       send: { ...send, leaseToken: null, leaseUntil: null, failureReason: 'manual_cleanup' },
       updatedAt: Timestamp.now()
     });
     for (const r of mine) tx.delete(r);
     return mine.length;
   });
   console.log(`FAILED; released ${released} lock(s)`);
   process.exit(0);
   EOF
   ```

   `failureReason` の `manual_cleanup` は、手で片付けた印である。`notifiedAt` と `logRecordedAt` は空のままなので、送信のタスクが残っていれば、知らせを出し、`send_logs` に記録（`note` は `manual_cleanup`）して終わる（先にタスクを消してあれば、何も起きない）。

**`send_logs` の補い方：**

タスクを消して手で片付けた後（または `SENT_SAVED` で `send_logs` 記録が 7 回失敗して残った後）に `send_logs` を補うときは、先に `request_id` と `drive_file_id` の組がすでに書かれていないかを確かめ、書かれていないファイル分だけを 1 ファイル＝1 行で末尾に追記する（値入力はテキストのまま `RAW` 相当、数式にしない）。

- `SENT_SAVED`（送信済み）の補完：`send_status` = `APPROVED_SENT`、`sent_at` = `send.sentAt`（ISO 8601 JST、例 `2026-10-15T11:05:09+09:00`）、`share_status` = `PUBLIC`、`share_expires_at` = プレビュー時点の有効な期限（`PUBLIC`・`REVOKE_FAILED`）と `send.shareExpiresAt` の遅い方（`laterShareExpiresAt`）、`gmail_message_id` = `send.gmailMessageId`、`approved_by` = `approvedBy`、`note` = 空。補った後、`approval_requests` の `logRecordedAt` を入れ、全補完が済んでいれば `status: 'SENT'`・`send.leaseToken: null`・`send.leaseUntil: null` に更新する。
- `SEND_UNKNOWN` の補完：`send_status` = `SEND_UNKNOWN`、`sent_at` / `gmail_message_id` = 空、`share_status` = 公開後（`send.files !== null` かつ対象ファイルを含む）なら `PUBLIC`（`share_expires_at` はプレビュー時点の有効な期限（`PUBLIC`・`REVOKE_FAILED`）と `send.shareExpiresAt` の遅い方（`laterShareExpiresAt`））、公開前（または対象ファイルを含まない場合）なら既存の公開状態、`note` = `draft_missing` や `send_unconfirmed` などの `send.failureReason`。
- `FAILED` の補完：`send_status` = `FAILED`、`sent_at` / `gmail_message_id` = 空、`share_status` = 解除失敗は `REVOKE_FAILED`・元から公開は `PUBLIC`・解除済みは `PRIVATE`、`note` = `manual_cleanup` などの `send.failureReason`。

**送られたかが分からない依頼（`SEND_UNKNOWN`）：** 送信や戻す途中で下書きが見つからないか結果を確認できず、人が送った可能性があるときの終わりである（スレッドに知らせが出る。ロックは外れ、`file_states` にも `SEND_UNKNOWN` が記録される）。送信元の Gmail の「送信済み」で、この請求書のメールがないかを確かめる。届いていなければ、もう一度メンションして依頼し直す（次のプレビューには `SEND_UNKNOWN` の警告が出る）。届いていれば、依頼し直さない。`send.failureReason` が `draft_missing`・`send_unconfirmed` のまま `PROCESSING` で残った依頼も、上の手順で `FAILED` にする前に、同じように「送信済み」を確かめる（未送信の確認後に `ALLOW_UNCLEAR_SEND=1` を付けて実行する）。

**原則：** 下書き → 共有 → Firestore の順に片付ける（`SENT_SAVED` は共有もロックも触らない）。Firestore を手で直すのは、`dev` でも、先にユーザーの了承を得てから行う。直した後は、その依頼のスレッドに「送信されずに終わった」（または送信済みの確認結果）を書く（`FAILED` のときはプレビューの表示が変わらないため）。同じ請求書を送り直すときは、もう一度メンションして、新しい依頼として始める。

### 持ち主の分からないロックの片付け

**気づき方：** 承認を押した人に「同じ請求書を送信中か、前の送信が終わっていません」と返り続け、`decision.locked` が **ERROR** で、`problems` が `["unknown_owner"]` のログが出る（`in_progress` は WARNING で、持ち主が処理中なので、そのうち終わる）。ERROR なので、警告が鳴る。ログの `request_id` が、断られた依頼である。

```bash
gcloud logging read 'jsonPayload.message="decision.locked" AND severity=ERROR' --project vivastack-invoice-dev-518512 --freshness 1d --format='value(jsonPayload.request_id)'
```

`unknown_owner` は、ロックの持ち主の依頼の文書がない・契約に合わない、またはロックに正しい `requestId` がない、という意味である。このロックは引き継がれないので、人が片付けるまで、同じ請求書は断られ続ける。

**直し方：** 断られた依頼（`PENDING`）のファイルから、ロックの文書名（`key_<請求書のキー>` と `file_<ファイル ID>`）を求め、**1 つのトランザクションで**、各ロックの持ち主の依頼の文書が本当にない（またはロックに正しい `requestId` がない）ことを確かめ、そのロックだけを消す。次のスクリプトがこれを行う。

- 持ち主の文書があるロックが 1 つでもあれば（契約に合わないだけのもの、処理中のもの、すでに終わったもの）、何も消さずに例外で止まる。人が文書の中身を調べて、直すか、処理が終わるのを待つ。
- 消せるロックが 1 つもなければ、例外で止まる。
- 断られた依頼が `PENDING` でなければ、止まる。

```bash
cd app && REFUSED=<断られた依頼の ID> node --input-type=module <<'EOF'
import { Firestore } from '@google-cloud/firestore';
const db = new Firestore({ projectId: 'vivastack-invoice-dev-518512', databaseId: 'vivastack-invoice-dev-db' });
const refusedId = process.env.REFUSED;
const ref = db.collection('approval_requests').doc(refusedId);
const validId = v => typeof v === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(v) && !/^__.*__$/.test(v);
const removed = await db.runTransaction(async tx => {
  const request = await tx.get(ref);
  const { status, files = [] } = request.data() ?? {};
  if (status !== 'PENDING') throw new Error('the refused request is not PENDING');
  const names = new Set(files.flatMap(f => [`key_${f.invoiceKey}`, `file_${f.fileId}`]));
  const lockRefs = [...names].map(name => db.collection('invoice_locks').doc(name));
  const locks = await Promise.all(lockRefs.map(r => tx.get(r)));
  const owners = locks.map(lock => (lock.exists ? lock.data()?.requestId : undefined));
  const ownerIds = [...new Set(owners.filter(owner => validId(owner) && owner !== refusedId))];
  const ownerDocs = await Promise.all(ownerIds.map(owner => tx.get(db.collection('approval_requests').doc(owner))));
  if (ownerDocs.some(doc => doc.exists)) throw new Error('a lock has an owner document: inspect it by hand');
  const orphans = lockRefs.filter((_, i) => locks[i].exists && owners[i] !== refusedId);
  if (orphans.length === 0) throw new Error('no lock without an owner');
  for (const r of orphans) tx.delete(r);
  return orphans.length;
});
console.log(`removed ${removed} lock(s) without an owner`);
process.exit(0);
EOF
```

消した後、断られた人にもう一度承認を押してもらう。先にユーザーの了承を得ることは、上の原則と同じである。
