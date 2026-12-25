# レビュー記録: Slack の受け口の分離（phase 8）スライス 5

- 計画: docs/PRPs/plans/completed/phase-8-slack-receiver.plan.md
- レポート: docs/PRPs/reports/phase-8-slack-receiver-report.md
- ブランチ: feat/phase-8-s5
- スライス: 5 / 6

## 1 回目（2026-12-25）

- 対象: 未 commit の全変更（25 ファイル、本番コードは追加 約 30 行・削除 約 600 行）。タスクごとのチェックポイントはレポートのスライス 5 の節
- レビュー役: code-reviewer（sonnet）、typescript-reviewer（sonnet）、security-reviewer（sonnet）、メインのセッション
- 件数: CRITICAL 0 / HIGH 0 / MEDIUM 3 / LOW 9
- 修正前: `4e29e7df0eca5294bb34802637d627e706f29a86`
- 修正: メインのセッション（文書・テストの追記と、設定 1 項目の移動だけのため、phase-implementer は呼んでいない）

| ID | 重大度 | 場所 | 指摘 | 修正案 | 判断 | 状態 | 対応 |
|---|---|---|---|---|---|---|---|
| R1-1 | MEDIUM | `infra/README.md` の 7「本体に戻すとき」 | スライス 6 の適用の後は、手順の順番が逆。権限と環境変数を戻す前に、スライス 5 の revert をデプロイすると、本体が起動しない。戻すものの一覧も、残すと決めた `…-tasks` の使用の権限を含んでいる | 場合分けし、一覧をスライス 6 が外すものに合わせる | 直す | fixed | スライス 6 の revert の適用 → スライス 5 の revert → Request URL の順にした。一覧と計画の文も直した |
| R1-2 | MEDIUM | `app/src/config/env.ts` | 本体が使わない `CLOUD_TASKS_QUEUE` と `GCP_REGION` を必須のままにしている。メインのセッションの確認で、Phase 5 は `CLOUD_TASKS_SEND_QUEUE` を使うので `CLOUD_TASKS_QUEUE` は不要で、スライス 6 で外すと本体が起動しなくなることが分かった | 本体から外すか、残す理由を書く | 直す | fixed | `CLOUD_TASKS_QUEUE` を受け口の項目に移した（RED：11 件失敗、`config.invalid`）。`GCP_REGION` は残す（Phase 5 の投入で使う。Q2 の決定） |
| R1-3 | MEDIUM | `infra/modules/gcp-app/service.tf:21` | 本体のアカウントが、使わない署名の鍵を読める。本体が乗っ取られると、受け口に偽の依頼を送れる | スライス 6 を早めに進める。`prod` の前に必ず外す | 直さない：スライス 6（タスク 12）で外すと決まっている。コードより先に権限を外すと、本体が起動しない | open | |
| R1-4 | LOW | `infra/README.md` の 10 | スライス 6 の適用の後は、スライス 5 より前の実行を再実行しても起動しない | 1 行足す | 直す | fixed | 足した |
| R1-5 | LOW | `app/tests/receiver/server.test.ts` | 401 と 500 の経路で、署名の鍵がログに出ないことを確かめていない（消したテストは確かめていた） | 正規表現に足す | 直す | fixed | 2 か所に足した |
| R1-6 | LOW | `infra/modules/gcp-app/tests/module.tftest.hcl:549` | 「The app still verifies Slack signatures…」が事実でなくなる | スライス 6 で反転する | 直さない：infra はスライス 6。計画の引き継ぎに書いた | open | |
| R1-7 | LOW | `app/src/index.ts`・`app/src/app.ts` | `addRoutes` を使う本番のコードがなく、`undefined` を渡している。JSDoc が Phase 5 に触れている | 外すか、説明を絞る | 直さない：Phase 5 のルートで使い、`/internal` の既定拒否のテストも使う | open | |
| R1-8 | LOW | 計画の「スライス」の表 | マージの前なのに `complete` | 注記を足す | 直さない：この表の `complete` は「実装が終わった」の意味（`slices.md`）。マージの条件は「戻し方」に書いてある | open | |
| R1-9 | LOW | `phase-5-approval-send.plan.md`・PRD | スライス 5 と関係のない決定（Q2〜Q4・自己承認）が混ざっている | 別の commit にするか、PR に書く | 直す | fixed | 別の commit にし、PR の説明にも書く |
| R1-10 | LOW | `app/src/receiver/server.ts` | 署名の鍵が食い違うと、依頼がすべて 401 になり、警告も鳴らない | 鍵を替える手順に、直後の確認を足す | 直さない：この変更で増えた問題ではない。計画の「失敗したときの状態」で、依頼した人が気づくと決めてある | open | |
| R1-11 | LOW | 同じ署名つきのリクエストの再送 | 専用のテストがない（前からない） | 任意 | 直さない：`event_id` の重複のテストで足りる | open | |
| R1-12 | LOW | `phase-5-approval-send.plan.md` の Q4・PRD の自己承認 | Slack のユーザー ID が文書にある。自己承認では、別の人の確認が入らない | 公開の前に伏せる。Phase 7 で許可リストを確かめる | 直さない：private のリポジトリで、ID は資格情報ではない。自己承認はユーザーの決定で、PRD に記録した | open | |

## 2 回目（2026-12-25）

- 対象: 1 回目の後の修正の差分（`git diff 4e29e7df0eca5294bb34802637d627e706f29a86 b5129e196afd712140084c319078afc97e2b039f`）と、1 回目の open の指摘
- レビュー役: code-reviewer（sonnet）、typescript-reviewer（sonnet）。security-reviewer は呼んでいない（1 回目の指摘は、テストの追記・文書・スライス 6 の infra で、修正の差分は署名の検証・認証・送付先の処理に触れない。設定の必須の検査が受け口に残ることは、メインのセッションが差分とテストで確かめた）
- 件数: CRITICAL 0 / HIGH 0 / MEDIUM 0 / LOW 4
- 確認: R1-1・R1-2・R1-4・R1-5 は直っている

| ID | 重大度 | 場所 | 指摘 | 修正案 | 判断 | 状態 | 対応 |
|---|---|---|---|---|---|---|---|
| R2-1 | LOW | レポートの「変えたもの」 | 修正の前の内容のまま（キューの設定、戻す順） | 合わせる | 直す | fixed | 4 行を直した |
| R2-2 | LOW | `infra/README.md` の 10（`…-intake` の許可の revert） | スライス 6 の順に触れていない | 7 の手順を参照する | 直す | fixed | 参照にした |
| R2-3 | LOW | 計画の「残すもの」 | 本体に残る環境変数を 1 つしか挙げていない | `CLOUD_TASKS_QUEUE` を足す | 直す | fixed | 足した |
| R2-4 | LOW | `app/tests/receiver/server.test.ts` | ログの検査が、鍵の値が `test-secret` で始まることに頼っている | 定数を使う | 直さない：もとからある検査（282 行）と同じ書き方で、今の鍵で漏れを検出できる | open | |
