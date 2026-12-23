# レビュー記録: インフラとデプロイ（phase 3、スライス 3）

- 計画: docs/PRPs/plans/completed/phase-3-infra-deploy.plan.md
- レポート: docs/PRPs/reports/phase-3-infra-deploy-report.md
- ブランチ: feat/phase-3-s3
- スライス: 3 / 3

## 1 回目（2026-12-23）

- 対象: 未 commit の全変更（文書だけの 6 ファイル。本番コード 0 行）
- レビュー役: code-reviewer（sonnet）。コードの変更がないので、言語別の reviewer と security-reviewer は呼んでいない
- 件数: CRITICAL 0 / HIGH 0 / MEDIUM 2 / LOW 4

`L` は計画、`R` はレポート、`I` は `infra/README.md`。

| ID | 重大度 | 場所 | 指摘 | 修正案 | 判断 | 状態 | 対応 |
|---|---|---|---|---|---|---|---|
| R1-1 | MEDIUM | `R` の Task 7 | ラベルの確認の「6 件」が、リソースの数（8 件）と合わない | 種類別に書く | 直す | fixed | 確認では 3 種類の 8 件すべてを見ていた。「6 件」は Secret Manager だけの数だった。種類別に書いた |
| R1-2 | MEDIUM | `L` の Acceptance Criteria、`R` の Task 8 | 「`app/` 以外の state を読めない」を、`bootstrap/` だけの観測で書いている | 確かめた範囲を書く | 直す | fixed | 両方に、確かめたのは `bootstrap/` だけで、ほかの state はまだないと書いた |
| R1-3 | LOW | `I` の 5 | 記録にない経緯（画面で外したつもり）がある。確かめるコマンドと、残っていたときの扱いがない | 事実だけにし、コマンドを書く | 直す | fixed | 経緯を消し、コマンドと、残っていたときの扱いを書いた |
| R1-4 | LOW | `I` の 8-(e) | 1 回の観測を一般則のように書いている | 観測の回数を添える | 直す | fixed | 「1 回観測」と書いた。時刻の記録がない「約 30 秒後」は「直後」にした |
| R1-5 | LOW | `I` の 3-4・4・6-4 | `dev` ではもう実行できない手順に注記がない。認可のやり直しの時期が「Phase 3」のまま | 注記を足し、「Phase 5」に直す | 直す | fixed | そのとおり直した |
| R1-6 | LOW | `R` のスライス 1・2 の Next Steps | 終わった項目が `[ ]` のまま | `[x]` にする | 直す | fixed | そのとおり直した |

CRITICAL・HIGH がなく、直したのは文書の記述だけなので、2 回目のレビューはしない。
