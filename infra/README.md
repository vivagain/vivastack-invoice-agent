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

- **途中でやめるときも `revoke` を実行する。** 使わなくなったクライアントは、コンソールで消す。
- 送信元の Gmail のパスワードを、V-13 の確認まで変えない（Gmail のスコープを含むトークンは無効になる）。
- Phase 3 の認可のやり直しは、`revoke` の後に行う。先にやり直していたら、`revoke` の後に新しいトークンが使えるかを確かめ、使えなければもう一度認可する。
- **`refresh`（V-13）が `invalid_grant` なら**、公開状態を見直す（計画の T8 の案 B への切り替えは、ユーザーが決める）。`revoke` の後の更新が `invalid_grant` になるのは、正常な結果である。
- トークンのファイルがあるときは、`authorize` は拒否される。先に `revoke` で失効させてから認可し直す。ファイルが壊れていて `revoke` できないときは、Google アカウントの「サードパーティ製のアプリとサービス」からこのアプリを消し、ファイルを手で消す。
- 期限つきのトークンが返ったとき（`refresh_token_expires_in`）は、保存されず失効する。公開ステータスが「本番環境」かを確かめる。
- クライアントのファイルは、Phase 3 で使うので残す。

### 6-5. 中身を表示しない

env・クライアント・トークンのファイルの中身を、`cat`・`Read`・`jq` などで開かない。スクリプトに読ませるだけにする（2 の表のとおり、拒否の設定で止まらない経路がある）。スクリプトは、トークン・認可コード・アドレス・下書きとメッセージの ID を表示しない。レポートには、日付・HTTP の値・理由コード・判定だけを書く。

## 7. `dev` の Slack アプリ（T10）

Slack アプリの設定は `slack/manifest.dev.yaml` で管理する。`prod` のアプリは Phase 7 で作る。

1. **[人]** `dev` で使うワークスペースで、Slack API の「Your Apps」から「Create New App」を選び、「From a manifest」で、`slack/manifest.dev.yaml` の内容を貼って作る。
2. **インストールはしない。** `event_subscriptions`・`interactivity` は、URL が決まる Phase 4・5 で manifest に足す。スコープ（`app_mentions:read`・`chat:write`）を変えると、アプリの再インストールが要る。
3. Signing Secret・トークンは、記録しない。
4. 確かめること：「Your Apps」に `viva-worker-dev` がある。
