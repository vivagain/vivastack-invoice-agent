# 移行分析と機能対応

## 調査範囲

移行元 `.claude/skills/dev-workflow/` の全リソースは SKILL.md 1件である。専用テンプレート・スクリプト・assets は存在しない。
直接参照する commands の prp-plan・prp-implement・code-review・verify・prp-pr、Skills の tdd-workflow・verification-loop、security-reviewer と common/security の条件を確認した。prp-pr は pr の別入口、verify は verification-loop の shim である。計画・レポート・PR 本文のテンプレートはこれらの commands に内包されているため、既存の Codex 側 PRP Skills と pr の形式を再利用する。

## 依存と対応表

| Claude Code | Codex / Antigravity (`agy`) での対応 | 読込時点 |
| --- | --- | --- |
| `/dev-workflow`、`argument-hint`、`$ARGUMENTS` | `$dev-workflow <PRD> --phase <n>`（Codex）または `/dev-workflow <PRD> --phase <n>`（agy）の依頼文を解釈 | 起動時 |
| `disable-model-invocation: true` | `agents/openai.yaml` の `allow_implicit_invocation=false`（Codex）。agy でも明示起動で利用する | ホストによる選択時 |
| `/prp-plan` と phase-planner（Opus） | `phase-planner`（Codex: `GPT-6.2 Astra` / agy: `.agents/agents/phase-planner.md`, `pro`）が `../prp-plan/SKILL.md` を読み、GATE 1 の修正も担当 | 計画時 |
| `/prp-implement` と phase-implementer（Sonnet。3 回目のレビューで止めて利用者が選んだ回は Opus） | `phase-implementer`（Codex: `GPT-6.1 Terra`〔同条件で `GPT-6.2 Sol`〕 / agy: `.agents/agents/phase-implementer.md`, `flash`〔同条件で `pro`〕）に `../prp-implement/SKILL.md` を渡す。成果物は `docs/PRPs/` | GATE 1 後 |
| 受入スライスの読み取り確認を env-inspector（Haiku・low。原因の調査は Sonnet）に任せる | `env-inspector`（Codex: `GPT-6 Luna`・low〔原因の調査は `GPT-6.1 Terra`〕 / agy: `.agents/agents/env-inspector.md`, `flash`）に確認の一覧を渡し、件数と判定の表を受け取る。書き込み・デプロイ・利用者の操作は親が行う | 受入スライス |
| `tdd-workflow` | quality.md の RED/GREEN・受入基準・証跡契約 | 実装時 |
| スライス（PR の大きさの上限・縦の分割・`feat/phase-<n>-s<k>`） | slices.md。計画役が計画に「スライス」の表を書き、1 回の実行で 1 スライスを扱う | 計画時・着手時・公開時 |
| 計画のレビュー（architect・security-reviewer、GATE 1 の前） | planning.md の計画レビュー。条件に該当する役割のみ起動：`architect`（Codex: `GPT-6.2 Astra` / agy: `pro`）・`security-reviewer`（Codex: `GPT-6.2 Sol` / agy: `pro`） | 計画の作成後 |
| タスクごとのチェックポイント（一時 index の tree） | quality.md。実装役がレポートに tree を残す | 実装時 |
| レビュー（コード・言語別） | レビュー役（Codex: `GPT-6.1 Terra` / agy: `.agents/agents/*-reviewer.md`, `flash`）が独立レビューする。親は `../code-review/SKILL.md` の基準と `docs/PRPs/reviews/` の共有形式を使う | commit 前 |
| security-reviewer（Sonnet・high）、rules/common/security.md | `.codex/agents/security-reviewer.toml`（`GPT-6.2 Sol`）または `.agents/agents/security-reviewer.md`（`pro`）で条件付きレビュー | 該当変更のレビュー時 |
| 修正・再レビューを毎回新しく起動 | 新しい `phase-implementer` とレビュー役に指摘 ID・記録・修正差分を渡す | 修正時・修正後 |
| `/verify` → verification-loop | ../verify/SKILL.md full、80% 閾値をこの Skill で維持 | 最終検証時 |
| stage・セキュリティレビューの記録・commit | ../prp-commit/SKILL.md で対象を限定し、共有の記録スクリプトと `security-trigger` を利用 | 検証成功後 |
| `/prp-pr` → `/pr` | ../prp-pr/SKILL.md → ../pr/SKILL.md | GATE 2 後 |
| AskUserQuestion | 提供される入力ツール（agy は `ask_question`）、または通常の質問と回答待ち | GATE 1・2、曖昧な入力 |
| CLAUDE.md 等の Claude 設定 | AGENTS.md と実在する適用ルール（agy は `.agents/rules/*.md`） | 対象リポジトリの調査時 |
| PRP 成果物の保存先 | PRD・計画・レポート・レビュー記録とも Claude Code・Codex・Antigravity で共通の `docs/PRPs/` | 計画・実装・進捗更新時 |

参照表の `../` は dev-workflow ディレクトリを基準とする。実行用リンクは SKILL.md に集約している。

## Hooks・MCP・実行環境

元 Skill に固有の hook 登録・MCP 呼出しはない。Git/gh・ファイル操作と各工程が使うテスト環境が実行依存である。調査で外部ライブラリの仕様が必要な場合だけ、既存 `.codex/config.toml`（Codex）や `.agents/plugins/vivastack-mcp/`（Antigravity）の context7/deepwiki または公式資料を利用する。新たな MCP サーバー登録は不要である。

Git のチェックと編集後 lint は、Codex では `.codex/hooks.json` と `.codex/hooks/run.js`、Antigravity では `.agents/hooks.json` と `.agents/hooks/run.js` が担当する。セキュリティの commit ガードは双方のシェル実行前イベントから共有の `security-trigger` を呼ぶ。セキュリティレビューの委譲とレビュー済みの記録はこの Skill が担当する。hook の実行は信頼設定とプロファイルに従い、品質検証は別途行う。

役割ごとのモデルと設定は Codex では `.codex/agents/*.toml`、Antigravity では `.agents/agents/*.md` と `invoke_subagent` で指定する。計画は planning.md、実装と起動条件は quality.md、差分と指摘 ID の引き継ぎは review.md に示す。

## 非互換と意図した差分

- Claude の slash command と Skill/AskUserQuestion API を模倣しない。Codex・Antigravity の実在する Skill 読込と対話ツールを使う。
- 実装と修正、独立レビュー、親による判断の分担を Codex・Antigravity の役割に対応づける。レビュー記録は共通の `docs/PRPs/reviews/` に置き、記録から再開できるようにする。
- PRP の成果物は Claude Code・Codex・Antigravity で共通の `docs/PRPs/` に置き、同じ PRD の正本を直接更新する。`.claude/` のファイルは読み取り専用である。`.claude/` に残る旧 PRD への書込みは着手前に停止して方針を確認する。黙って複製して正本を分岐させない。
- 元の「GATE 2 前の push 禁止」は着手 push と矛盾するため、着手宣言だけを例外として明記した。公開許可が依頼に含まれない場合は実行前に確認する。成果物公開の承認ゲートは維持する。
- push 競合時に元はローカルブランチを強制削除するが、移行版は作業を保存して停止する。認証障害を他者着手と誤判定しない。
- リモートブランチ方式は同一 hash の着手を排除できない。厳密なロックを保証しない。所有確認不能時は停止する。
- rebase 後は元と異なりレビューと検証を再実施する。lease は確認済みの SHA に限定し、他者更新を上書きしない。
- 元の失敗出力の「そのまま表示」は秘密を伏せた出力に置き換える。

## 呼び出し

リポジトリまたは worktree のルートで Codex または Antigravity (`agy`) を起動し、スキル一覧で `dev-workflow` を確認する。変更が反映されない場合は再起動する。明示的な例は次である。

```text
# Antigravity (agy)
/dev-workflow docs/PRPs/prds/sample.prd.md --phase 2
/dev-workflow

# Codex
$dev-workflow docs/PRPs/prds/sample.prd.md --phase 2
$dev-workflow
```

省略時に候補が複数なら選択を求める。各依存 Skill をまとめて読み込まず、その工程に到達してから読む。

形式・配置・明示起動・段階読込・ポリシーは [OpenAI Skills ガイド](https://learn.chatgpt.com/docs/build-skills)、基本メタデータは [Agent Skills 仕様](https://agentskills.io/specification)、委譲と権限は [Codex サブエージェント仕様](https://learn.chatgpt.com/docs/agent-configuration/subagents) に基づく（確認日: 2026-11-24）。
