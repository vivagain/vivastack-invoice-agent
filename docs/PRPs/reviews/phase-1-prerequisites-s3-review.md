# レビュー記録: 前提検証と準備（phase 1、スライス 3）

- 計画: docs/PRPs/plans/completed/phase-1-prerequisites.plan.md
- レポート: docs/PRPs/reports/phase-1-prerequisites-report.md
- ブランチ: feat/phase-1-s3
- スライス: 3 / 3

## 1 回目（2026-12-23）

- 対象: `origin/main` との差分（文書だけの 5 ファイル。本番コード 0 行）
- レビュー役: code-reviewer（sonnet）。コードの変更がないので、言語別の reviewer と security-reviewer は呼んでいない
- 件数: CRITICAL 0 / HIGH 0 / MEDIUM 4 / LOW 3

`L` は計画、`P` は PRD、`R` はレポート。

| ID | 重大度 | 場所 | 指摘 | 修正案 | 判断 | 状態 | 対応 |
|---|---|---|---|---|---|---|---|
| R1-1 | MEDIUM | `L` の Acceptance Criteria・Completion Checklist | `[x]` の 3 件（クライアントの JSON の削除、Slack アプリ、スクリプトの出力）の根拠が、レポートにないか、ユーザーの申告だと区別されていない | 根拠を書く。なければ `[ ]` に戻す | 直す | fixed | 前の 2 件はユーザーの申告だと `R` に書いた。スクリプトの出力は、実行の記録を調べて結果と対象の範囲を `R` に足した |
| R1-2 | MEDIUM | `P` の Decisions Log（Gmail の OAuth の設定） | V-13 が未確認なのに「7 日の期限がない」と断定している | V-13 で確かめると書く | 直す | fixed | 取得時の応答に期限がなかったことと、V-13 で確かめることを分けて書いた |
| R1-3 | MEDIUM | `P` の Open Questions（Gmail の認証） | 「使い続けられるか」の答えが未確認なのに `[x]` になっている | 方式の決定と、継続利用の確認に分ける | 直す | fixed | 2 つに分け、継続利用の確認は `[ ]` のまま、期限を Phase 5 の `send` の実装までとした |
| R1-4 | MEDIUM | `P` の Phase 5 | V-13・V-15 の確認が着手の条件であることを、PRD から追えない | Phase 5 の節に書く | 直す | fixed | 「着手の条件」を足した |
| R1-5 | LOW | `R` の引き継ぎ、`P` の Risks | 1〜2 回の観測を、確定した挙動や上限のように書いている | 観測の回数を添える | 直す | fixed | 過去形にし、観測が少ないことを添えた。約 100 秒は「2 回の観測で。上限の保証ではない」とした |
| R1-6 | LOW | `P` の表の Phase 1 の行 | `complete` なのに「完了」が空 | 日付か注記を入れる | 直さない：マージ日を書く列で、マージの後に次の `/dev-workflow` が書く | open | |
| R1-7 | LOW | `R` の検証の記録 | 「スライス 3 で埋める」が古い | 言い回しを直す | 直す | fixed | V-13・V-15 だけが未確認だと書いた |

CRITICAL・HIGH がなく、直したのは文書の記述だけなので、2 回目のレビューはしない。
