# vivastack-invoice-agent

Slack で `@viva-worker` に依頼すると、Google Drive の請求書 PDF と宛先を特定してプレビューを出し、人が承認してから取引先へメールで送るエージェント。要件は [PRD](docs/PRPs/prds/vivastack-invoice.prd.md)、環境構築は [infra/README.md](infra/README.md)、開発の進め方は [AGENTS.md](AGENTS.md) にある。

## ユースケース

利用者は株式会社VivaStack の事務担当者と承認者（同じ人でもよい）。取引先はメールを受け取るだけで、Slack は操作しない。実線は実装済み、点線は予定（Phase 5・6）を表す。

```mermaid
flowchart LR
    staff(["事務担当者"])
    approver(["承認者"])
    timer(["日次バッチ"])
    customer(["取引先"])

    subgraph agent["請求書送信エージェント"]
        uc1["UC-1<br/>請求書の送付を依頼する"]
        uc2["UC-2<br/>プレビューを確かめて<br/>承認・拒否する"]
        uc3["UC-3<br/>期限後に共有を解除する"]
        uc4["UC-4<br/>訂正版を送り直す"]
        uc5["UC-5<br/>失効・異常を知らせる"]
    end

    staff --> uc1
    staff --> uc4
    approver -.-> uc2
    timer -.-> uc3
    timer -.-> uc5
    uc1 -->|"プレビュー"| uc2
    uc4 -->|"プレビュー"| uc2
    uc2 -.->|"共有リンク付きのメール"| customer
```

| ID | ユースケース | きっかけ | 結果 | 状況 |
|---|---|---|---|---|
| UC-1 | 請求書の送付を依頼する | 担当者が、許可されたチャンネルで `@viva-worker` にメンションする | スレッドにプレビュー（宛先・ファイル・件名と本文・有効期限・送信済みの警告）が出る。PDF は非公開のまま。取引先や PDF を特定できないときは、推測で進めずに聞き返す | 実装済み |
| UC-2 | プレビューを確かめて承認・拒否する | 承認者が、プレビューのボタンを押す | 承認すると、PDF を 30 日間リンクで共有し、メールを 1 通だけ送る。拒否すると、共有も送信もしない。プレビューの後に PDF が変わっていれば、送らずに知らせる | 予定（Phase 5） |
| UC-3 | 期限後に共有を解除する | 日次バッチ（毎日 0:00 JST） | 期限が過ぎた共有を自動で解除する。失敗したら警告し、翌日もう一度試す | 予定（Phase 6） |
| UC-4 | 訂正版を送り直す | 担当者が、旧ファイルを `旧版` フォルダへ移し、訂正した PDF を同じ名前で置いて依頼する | 訂正版の文面でプレビューが出る。承認して送信が成功すると、旧ファイルの共有を解除する | プレビューは実装済み。送信と解除は予定（Phase 5） |
| UC-5 | 失効・異常を知らせる | 日次バッチ | 72 時間承認されない依頼を失効させる。送信した PDF の差し替えと、途中で止まった送信を見つけて知らせる | 予定（Phase 6） |

依頼の例：

| 依頼文 | 対象になる PDF |
|---|---|
| `@viva-worker 10月の請求書をCLSに送ってください` | CLS の 10 月分すべて（1 通にまとめる） |
| `@viva-worker CLSに請求書を送って` | CLS の当月分。当月が 0 件で前月に未送信があれば、前月分の依頼のしかたを案内する |
| `@viva-worker VS26-0731-01_CLS.pdf を送って` | 書かれたファイルだけ |

細かい条件と期待する結果は、PRD の [要件と受入基準](docs/PRPs/prds/vivastack-invoice.prd.md#要件と受入基準) にある。

## システム構成図

実線は実装済み、点線は予定（Phase 5：承認と送信、Phase 6：共有の自動解除）を表す。

```mermaid
flowchart TB
    staff["事務担当者<br/>承認者"]
    slack["Slack<br/>@viva-worker"]
    customer["取引先"]

    subgraph gcp["GCP プロジェクト（dev / prod、asia-northeast1）"]
        receiver["受け口<br/>Cloud Run …-slack<br/>署名の検証と<br/>投入だけ"]
        tasks["Cloud Tasks<br/>…-app キュー"]
        app["本体<br/>Cloud Run …-app<br/>解釈・照合<br/>プレビュー"]
        scheduler["Cloud Scheduler"]
        firestore[("Firestore<br/>依頼・承認<br/>送信履歴")]
        secrets["Secret Manager"]
        monitoring["Cloud Logging / Monitoring<br/>失敗の警告"]
    end

    subgraph google["Google の API"]
        gemini["Gemini API"]
        sheets["Google Sheets"]
        drive["Google Drive<br/>請求書 PDF"]
        gmail["Gmail API"]
    end

    staff -->|"依頼"| slack
    slack -->|"POST /slack/events"| receiver
    receiver -->|"依頼を投入"| tasks
    tasks -->|"POST /internal/tasks/prepare（OIDC）"| app
    app -->|"プレビューをスレッドに投稿"| slack
    scheduler -->|"平日の日中に GET /health<br/>（停止を防ぐ）"| app

    app <-->|"状態の読み書き"| firestore
    app -->|"依頼文の解釈"| gemini
    app -->|"顧客マスタの読み取り"| sheets
    app -->|"PDF の検索・読み取り"| drive
    secrets -->|"秘密の値"| receiver
    secrets -->|"秘密の値"| app
    receiver -->|"ログ"| monitoring
    app -->|"ログ"| monitoring

    slack -.->|"承認・拒否<br/>POST /slack/interactions"| receiver
    app -.->|"30 日間の共有と解除"| drive
    app -.->|"送信の記録"| sheets
    app -.->|"下書きの作成と送信"| gmail
    gmail -.->|"共有リンク付きのメール"| customer
    scheduler -.->|"日次の解除<br/>/internal/cron/revoke"| app
```

- Slack には 3 秒以内に応答する必要があるため、軽い受け口と、重い処理を非同期に行う本体に分けている。2 つのサービスは同じイメージを使い、起動するファイルだけが違う。
- 待機料金をかけないため、Cloud Run の最小のインスタンスは 0 にしている。
- LLM（Gemini）に任せるのは依頼文の解釈だけで、ファイルの特定・共有・送信はプログラムが決まった手順で行う。

### デプロイの構成

`prod` の環境は未作成（Phase 7 で作る）。

```mermaid
flowchart LR
    main["main へのマージ<br/>（app/ の変更）"]
    tag["v* タグから<br/>手動実行"]
    infra["infra/（Terraform）"]

    subgraph actions["GitHub Actions"]
        ci["ci.yml<br/>検査とテスト"]
        deploy["deploy.yml<br/>イメージのビルドとデプロイ"]
    end

    subgraph target["GCP プロジェクト（dev / prod）"]
        registry["Artifact Registry"]
        run["Cloud Run<br/>本体 → 受け口の順に更新"]
        resources["Cloud Run・Cloud Tasks・Firestore<br/>などのリソース"]
    end

    main -->|"dev"| ci
    tag -.->|"prod"| ci
    ci -->|"成功したときだけ"| deploy
    deploy -->|"push（鍵なし認証）"| registry
    deploy -->|"更新（鍵なし認証）"| run
    registry -->|"イメージ"| run
    infra -->|"了承を得て手元から apply"| resources
```
