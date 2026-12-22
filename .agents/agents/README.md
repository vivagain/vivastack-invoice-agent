# .agents/agents — Antigravity (`agy`) サブエージェント一覧

`.claude/agents/` の 27 本のサブエージェント定義を Antigravity（`agy`）向けに移植したディレクトリである。すべて `subagent: true`、`mainAgent: false` とし、`invoke_subagent`（または `run_workflow` の `type_name`）から呼び出す。

モデル Tier は役割に応じて割り当てている（既定は `inherit`）。

- **`pro`**（計画・設計・セキュリティ判断）：`phase-planner`, `architect`, `security-reviewer`
- **`flash`**（TDD 実装・修正・品質レビュー・受入の読み取り確認）：`phase-implementer`, `code-reviewer`, `python-reviewer`, `typescript-reviewer`, `react-reviewer`, `env-inspector`
- **`inherit`**（上記以外の汎用サブエージェント）：親セッションのモデルを引き継ぐ

## ツール対応

| Claude Code 元指定 | `agy` マッピング |
| --- | --- |
| `Read`, `Grep`, `Glob` | `read_file` |
| `Edit`, `MultiEdit` | `edit_file` |
| `Write` | `write_file` |
| `Bash` | `run_command`, `manage_task` |
| `WebSearch`, `WebFetch` | `search_web` |
| `mcp__playwright__*` | プラグイン／ユーザー設定側の MCP サーバーに委ねる（未接続時は `screenshot` / `code-only` へフォールバック） |

## 呼び出し例

```text
invoke_subagent(
  TypeName: "code-reviewer",
  Role: "Code Reviewer",
  Prompt: "未 commit の差分をレビューし、CRITICAL/HIGH の指摘と根拠を返してください。"
)
```

- 計画・設計: `phase-planner`, `planner`, `architect`, `code-architect`, `code-explorer`
- 実装・修正: `phase-implementer`, `env-inspector`（受入スライスの読み取り確認）, `tdd-guide`, `build-error-resolver`, `react-build-resolver`, `refactor-cleaner`, `code-simplifier`, `e2e-runner`
- レビュー: `code-reviewer`, `security-reviewer`, `typescript-reviewer`, `react-reviewer`, `python-reviewer`, `rust-reviewer`, `java-reviewer`
- PR 専門レビュー: `comment-analyzer`, `pr-test-analyzer`, `silent-failure-hunter`, `type-design-analyzer`
- GAN ハーネス: `gan-planner`, `gan-generator`, `gan-evaluator`
