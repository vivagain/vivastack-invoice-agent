---
name: dev-workflow
description: "PRD の1フェーズ（大きさの上限を超えるフェーズは1スライス）を、サブエージェントによる計画・計画レビュー・テスト先行の実装・レビュー、計画承認、検証、公開承認、PR 作成まで進め、進捗を記録する。/dev-workflow（agy）または $dev-workflow（Codex）で明示実行する。"
---

# PRD の1フェーズ（または1スライス）を PR まで進める

計画は1フェーズに1つで、1回につき1スライス・1 PR である。PR の大きさの上限を超えるフェーズは計画の中でスライスに分ける。上限・分け方・ブランチ・進捗の規則は [スライスと PR の大きさ](references/slices.md) に従う。引数は `[path/to/*.prd.md] [--phase <n>]` である。
`$ARGUMENTS` の置換や Claude の Skill ツールは使わず、依頼文を解釈する。
各段階に入るときだけ、リンク先の Skill の本文を読み、その手順を適用する。

1. [準備と着手](references/start.md)を読む。再開は同文書の再開手順で扱う。新規着手では認証・clean な作業ツリー・PRD の書込先を確認し、main を同期する。自分の `in-progress` のフェーズに、前のスライスがマージ済みで未着手の次のスライスがあれば優先する。なければ main 上で依存が complete、pending、リモートの `feat/phase-<n>` がないフェーズを選ぶ。番号・名前・Depends・Goal・Scope・要件・Success signal を示す。
2. スライス 1 は `feat/phase-<n>` を作り、PRD の Status・担当・開始を記録して着手 commit を作る。2 以降のスライスは `feat/phase-<n>-s<k>` を作り、計画の「スライス」の表のその行を `in-progress` にする。**着手宣言だけの push** を force なしで行う。依頼がこの公開を含まなければ、実行直前に許可を得る。競合・再開は start.md に従う。
3. [計画の委譲](references/planning.md)に従い、`phase-planner` に対象の PRD・Phase・ブランチ・worktree・PR の大きさの上限を渡す。計画の保存先は `docs/PRPs/plans/<name>.plan.md` である。条件に当たる計画は、承認の前に `architect` と `security-reviewer` に計画をレビューさせ、計画役に反映させる。2 以降のスライスでは計画役を呼ばない。
4. **GATE 1：計画承認。** `phase-planner` の要約（スライスと計画レビューの反映を含む）を利用者に示す。2 以降のスライスでは、計画の「スライス」の表・今回のタスク・前のスライスの逸脱を示す。既存の明示承認がなければ回答を待つ。修正指示を受けたら計画役に反映を頼み、再承認を得る。中止はブランチと計画を残す。承認前に実装しない。
5. [品質と引継ぎ](references/quality.md)と [prp-implement](../prp-implement/SKILL.md) に従い、承認済みの計画のそのスライスを `phase-implementer` に委譲する。実装役はタスクごとにチェックポイントの tree をレポートに残す。最後のスライスが開発環境での受入（受入スライス）なら、実装役に委譲する代わりに [受入スライス](references/acceptance.md) に従う。完了報告を受けた親が対象ファイル、本番コードの大きさ、テスト、レポートを確認し、最後のスライスなら計画の completed/ への移動と PRD の complete を、それ以外なら計画の表のその行の complete を確認する。
6. **commit 前に** [独立レビューと修正](references/review.md) に従い、レビュー役に未 commit の全変更を渡す。親が指摘を検証して `docs/PRPs/reviews/<計画名>-review.md`（スライスが 2 つ以上なら `<計画名>-s<k>-review.md`）に記録し、修正を `phase-implementer` に委譲する。修正役と再レビュー役は毎回新しく起動し、2 回目以降のレビューには指摘 ID と修正差分を渡す。CRITICAL・HIGH が 0 件になるまで続ける。3 回目のレビュー後も CRITICAL・HIGH が残れば修正に進まず、続行（通常モデル〔Codex: GPT-6.1 Terra / agy: `flash`〕のまま・上位モデル〔Codex: GPT-6.2 Sol / agy: `pro`〕で修正）か中止かを利用者に確認する。
7. [verify](../verify/SKILL.md) の full を実施する。FAIL は修正し、必要な再レビューと再検証を行う。行カバレッジは80%以上（PRD の指定があれば優先）とする。必須検証の未実施を PASS としない。[コミット手順](references/quality.md#commit)に従い、対象を stage し、該当する場合はセキュリティレビュー済みと記録してから commit する。
8. [公開と報告](references/publish.md)を読み、**GATE 2：成果物の push と PR 作成の承認**を得る。本番コードの大きさと上限を示す。承認済みの範囲を再質問しない。main 取り込み後の差分を再検証し、[prp-pr](../prp-pr/SKILL.md)（内部で [pr](../pr/SKILL.md)）を適用する。PRD の PR 番号を commit・push し、URL と検証結果を報告する。マージしない。

## 共通の停止条件

dirty な新規着手、main の同期失敗、認証不足、対象なし、他者の着手、未承認のゲート、解消不能なテスト・レビュー・競合では停止し、現在地・成果物・再開条件を示す。失敗出力は秘密を伏せて提示する。ブランチ・計画・変更を勝手に消さない。

PRD・計画・レポート・レビュー記録は Claude Code・Codex・Antigravity で共通の `docs/PRPs/` に置く。`.claude/` と凍結文書は読み取り専用である。PRD の進捗更新は既存 PRP Skills に任せきりにせず、この Skill が確認・実施する。main への直接 commit、`--no-verify`、通常の `--force`、無断のリモートロック削除・上書きは禁止である。rebase 後の限定的な lease 付き push は publish.md に従う。

移行の依存関係・機能差・利用条件を調べる場合だけ [移行分析](references/compatibility.md)を読む。
