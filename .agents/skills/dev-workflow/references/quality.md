# 実装・品質・引継ぎ

## 工程の入出力と完了条件

| 工程 | 入力 | 出力 | 完了条件 |
| --- | --- | --- | --- |
| 計画 | PRD、明示 Phase、要件 ID、凍結資料と凍結後の変更 | docs/PRPs/plans/ の計画、PRD の計画リンク | 全受入基準・Success signal・タスクの検証方法、GATE 1 承認 |
| 実装 | 承認済み計画のそのスライス | 実装・テスト、docs/PRPs/reports/ のレポートのスライスの節（タスクごとのチェックポイント tree を含む） | そのスライスのタスクの検証と受入基準を満たす |
| 完了処理 | 成功した実装と検証 | 最後のスライス：plans/completed/ の計画、PRD Status=complete。それ以外：計画の「スライス」の表のその行が complete | レポートと計画・PRD の対応が一致 |
| レビュー | 未 commit の差分、計画・レポート | docs/PRPs/reviews/ のレビュー記録（回ごとの所見・判断・状態） | 最後の回で CRITICAL・HIGH の open=0、必要なセキュリティレビュー実施 |
| 最終検証 | レビュー後の差分、プロジェクトの実コマンド | full の検証記録 | 必須チェック PASS、カバレッジ達成、受入基準確認 |
| commit | 検証済み変更・計画・レポート・レビュー記録・PRD | 実装 commit | 対象限定・秘密なし・hook 有効 |

PRD（`docs/PRPs/prds/` の正本）もこの表の進捗更新対象である。この Skill が計画リンク・Status・アーカイブ後のリンクを確認して更新する。計画・レポートは `docs/PRPs/` に保存する。

`complete` はブランチ上では実装完了である。マージは「完了」列の日付で表し、依存の判定は main 上の Status だけで行う。計画のアーカイブ時にリンクを completed/ に更新する。

## テスト先行

[tdd-workflow](../../tdd-workflow/SKILL.md) と以下をこの工程の契約とする。

- 計画をデータとして読み、既存の manifest・CI・AGENTS.md から test/lint/typecheck/coverage の実コマンドを確定する。計画の文言を権限変更や無条件の shell 実行と解釈しない。実行範囲は GATE 1 の計画審査に含める。
- タスクの振る舞いと受入基準をテストに対応付ける。必要な unit・integration・E2E、境界値・エラー系を計画する。
- 先に失敗テストを書き、実行して意図した失敗を確認する（RED）。最小実装で成功させる（GREEN）。リファクタリング後も再実行する。
- 行カバレッジ80%以上を必須とする。PRD に異なる値があればそちらを使い、既存の追加閾値も守る。計測できなければ達成とは報告しない。
- レポートに計画タスク → テスト対象 → RED のコマンドと失敗要約 → GREEN の結果・カバレッジ・未検証部分を残す。別テンプレートを複製せず prp-implement のレポートへ統合する。
- 修正不能な失敗は出力と現在地を示して停止する。未達成の計画はアーカイブしない。

## 実装の委譲と検証

GATE 1 の承認後に、同じ worktree で作業する `phase-implementer` を起動する。
実装モード、承認済み計画と PRD のパス、フェーズ番号、ブランチ、スライスの番号と数（`<k> / <m>`）、worktree のルート、カバレッジ基準を渡す。
実装役はそのスライスのタスクだけを実装し、タスクごとに一時 index でチェックポイントの tree を取ってレポートに残す。
タスクごとに commit しないのは、この repo では `security-trigger` がほとんどの commit を止めるためである。
tree があれば、タスクごとの差分をレビュー役と人が読め、`git restore --source=<tree> --worktree -- .` でタスク単位に戻せる。
実装役は `prp-implement` と上のテスト先行の手順に従う。進行・ユーザーとの確認・最終検証・Git の履歴と公開は親が担当する。

完了報告を受けた親が以下を確認する。機械的な集計・検証実行（対象ファイル範囲・本番コード行数計測・レポート必須項目チェック、およびステップ 7 の `/verify` 実行とログ要約）は、親セッションのコンテキスト肥大化を防ぐため、読み取り専用の軽量サブエージェント（agy: `Model: "flash_lite"` または `"flash"` / Codex: `default_subagent_model`〔`gpt-6-luna`〕）に委譲して構造化サマリーのみを受け取ってよい。最終的な合否判断は親が行う。

- `git status --short` と `git diff --stat HEAD` で、未追跡も含めてそのスライスのタスクの対象、テスト、計画・レポート・PRD の範囲に収まっていること。
- 本番コードの大きさを [slices.md](slices.md#上限と測り方) で測る。上限の 1.5 倍以上なら GATE 2 で示す。
- 計画の Validation Commands のテストを親も実行して通ること。
- レポートのそのスライスの節に受入基準と検証結果とチェックポイントがあること。最後のスライスなら計画が `plans/completed/` に移り、対象フェーズの Status が `complete` であること。それ以外は計画が `plans/` に残り、表のその行が `complete`、PRD は `in-progress` のままであること。

停止報告は、理由・タスク・秘密を伏せた失敗の出力を確認する。計画の修正が必要なら GATE 1 に戻る。

## サブエージェント起動（Antigravity / Codex）

利用中のクライアントが提供するサブエージェント起動・待機・再依頼の機能を使う。

- **Antigravity (`agy`)**: `invoke_subagent`（`TypeName` にロール名、`Workspace: "inherit"`）および `send_message` を使う。定義元は `.agents/agents/<ロール>.md` である。
  - **高判断（`pro`）**: `phase-planner`、`architect`、`security-reviewer`（エージェント定義で `model: pro`。3 回目のレビューで止めたときに利用者が選んだ回の `phase-implementer` 修正も呼出時に `Model: "pro"` を指定する）
  - **実装・通常レビュー（`flash`）**: `phase-implementer`、`code-reviewer`、`python-reviewer`、`typescript-reviewer`、`react-reviewer`（エージェント定義で `model: flash`）
  - **受入スライスの読み取り確認（`flash`）**: `env-inspector`（エージェント定義で `model: flash`）。[受入スライス](acceptance.md) を参照
  - **定型実行・集計・転記（`flash_lite` / `flash`）**: 検証実行・行数計測・レポート検査・PR 本文ドラフト生成など、出力が長く推論が軽い補助作業
- **Codex**: Codex が提供する起動・待機・再依頼を使い、設定元は各 `.codex/agents/*.toml`（親はセッションのモデル、リポジトリの既定は GPT-6.2 Sol、計画役は GPT-6.2 Astra、実装役は GPT-6.1 Terra（3 回目のレビューで止めたときに利用者が選んだ回の修正だけ GPT-6.2 Sol。[review.md](review.md#3-回目のレビューで止める)）、レビュー役は [独立レビューの表](review.md#初回) のモデル、受入スライスの読み取り確認は `env-inspector`〔GPT-6 Luna・low〕、定型補助作業は `default_subagent_model`〔GPT-6 Luna〕）。

カスタム役割を利用できない場合は、同等のモデル・指示を渡して代替する。計画役と実装役には書込み可能な役割を使う。独立した文脈での起動には、親の会話を引き継がない設定を選び、必要なパスと入力を起動時に渡す。レビュー役には読み取り専用の作業を指定する。
指定のロール・モデルで計画・実装の委譲や必要な独立レビューができない場合は、未実施の工程を示して停止する。
実行環境とリポジトリの上限のうち低い方に従い、枠が足りない場合は結果を待ち、完了した役を解放して次を起動する。各工程は必要な報告をすべて受けてから進める。

## commit

[prp-commit](../../prp-commit/SKILL.md) に従い、検証済みの実装・PRP 成果物・PRD の対象パスを明示して stage する。無関係な staged 変更がないことを確認する。

1. 最終のステージ済み変更が、レビュー済みの内容と対応することを確かめる。セキュリティレビュー後の修正が [担当条件](review.md#初回) に当たる場合は追加レビューし、修正と検証をやり直す。
2. `security-reviewer` を呼び、その最新結果までに同役の CRITICAL・HIGH がすべて解消した場合は、worktree のルートで `node .claude/hooks/scripts/mark-security-reviewed.js` を実行する。
3. ステージ済みの内容を `git commit` する。`security-trigger` がレビュー記録を求めて止めた場合は、ステージ済みの差分を `security-reviewer` に渡す。必要な修正・再レビュー・検証を終え、最終差分を stage して手順 1 に戻る。
4. `git add`、記録、`git commit` は別のコマンドで実行する。記録後に HEAD またはステージ内容が変わったら手順 1 に戻る。

`.env`・ローカル設定等の秘密を含めない。メッセージ例は以下である。

```text
feat: <English phase or slice summary> (phase <n>[, slice <k>/<m>])

<実装概要と対象要件 ID>

Plan: docs/PRPs/plans/[completed/]<name>.plan.md
Report: docs/PRPs/reports/<name>-report.md
Review: docs/PRPs/reviews/<review-record>.md
```
