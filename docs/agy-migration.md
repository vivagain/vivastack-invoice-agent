# Claude Code 構成の Antigravity（`agy`）取り込みガイド

リポジトリ内の Claude Code 向け資産（`.claude/` および `.mcp.json`・`workflows/`）を、元の `.claude/`・`.codex/` を変更せずに Antigravity（`agy`）のワークスペース仕様（`.agents/`）へ取り込んだ記録と利用ガイドである。

## 取り込み構成

| 種別 | 配置先 | 内容 |
| :--- | :--- | :--- |
| **Agents** | [`.agents/agents/`](../.agents/agents/README.md) | `.claude/agents/` の 26 サブエージェントを `subagent: true`、`mainAgent: false`、役割別 `model` Tier（`pro` / `flash` / `inherit`）、`agy` ツール名へ変換 |
| **Rules** | `.agents/rules/*.md` | `.claude/rules/` の 32 ルールをフラット配置へ変換し、軽量 Python 規約を追加した計 33 ルール（`common-*` 10 本は `trigger: always_on`、`typescript-*`・`python-*`・`react-*`・`web-*`・`java-*` 23 本は `trigger: glob` + `globs`、`react-*` の `hooks` glob はフロントエンド配下へ限定） |
| **Skills** | `.agents/skills/*/SKILL.md` | 既存 30 スキルを `agy` / Codex 両対応へ調整し、`.claude/skills/` から有効 8 本＋参照中核 9 本（計 17 本）を追加（合計 47 スキル）。`orch-review` には `run_workflow` 用 Python スクリプト（`scripts/orch_review_workflow.py`）を追加 |
| **Hooks** | [`.agents/hooks.json`](../.agents/hooks.json), [`.agents/hooks/README.md`](../.agents/hooks/README.md) | `SessionStart` / `PreToolUse` / `PostToolUse` / `Stop` を `agy` スキーマで登録。`.agents/hooks/run.js` が `.claude/hooks/scripts/`・`lib/` を読み取り専用で再利用し、`.claude/` 編集保護（`agy:pre:edit:claude-readonly`）も強制 |
| **MCP** | [`.agents/plugins/vivastack-mcp/`](../.agents/plugins/vivastack-mcp/plugin.json) | `.mcp.json` の `context7`・`deepwiki` をワークスペースプラグイン（`plugin.json` + `mcp_config.json`）として配置 |
| **Settings** | [`.agents/settings.json`](../.agents/settings.json), [`docs/agy-settings-setup.md`](./agy-settings-setup.md) | `agy` CLI 向けの OS サンドボックス・細粒度権限（`Deny > Ask > Allow`）・Artifact レビュー・`statusLine` 設定プロファイル（`--settings` で適用） |
| **Status Line** | [`.agents/statusline.js`](../.agents/statusline.js), [`.agents/statusline.test.js`](../.agents/statusline.test.js), [`.agents/install-statusline.js`](../.agents/install-statusline.js) | Claude Code / Codex 風のカスタムステータスライン（1 行目にモデル・ディレクトリ/Git ブランチ・コンテキストバー・モード/状態、2 行目に 5 時間制限・週間制限とリセット残り時間を表示）およびグローバル設定用インストーラー |

## 意図的に対象外とした項目

- `.claude/` 配下は読み取り専用とし、一切編集していない。
- `.claude/settings.json` の `skillOverrides: "off"` で無効化されている動画・メディア・SNS・Java/Rust/Angular 等のスキル群（29 本）は、`agy` のプロンプトコンテキスト予算を圧迫しないため `.agents/skills/` へコピーしていない（`python-patterns`・`python-testing` は本リポジトリの実装言語および `python-reviewer` 参照のため取り込み済み）。
- `agy` に該当イベント・ペイロードが存在しないフック（`pr-created.js`、`cost-tracker.js`、`PreCompact` / `SessionEnd` 等の Claude 固有イベント）は未登録。`vivastack-audio` は既定 `"enabled": true`、`gateguard`・`viva-plan-gate` は非登録とした。

## `agy` 上での使い方

### 1. スキルの呼び出し

リポジトリ（またはこの worktree）のルートで `agy` を起動し、スラッシュコマンドまたは自然言語で呼び出す。

```text
/dev-workflow docs/PRPs/prds/sample.prd.md --phase 3
/prp-plan docs/PRPs/prds/sample.prd.md
/code-review
/orch-review
/verify
```

### 2. サブエージェントの委譲

`.agents/agents/*.md` の 26 ロールは親セッションから `invoke_subagent`（`TypeName: "code-reviewer"` 等）または `run_workflow`（`type_name="security-reviewer"` 等）で呼び出せる。

### 3. フックの制御と動作確認

```bash
# プロファイル切替（既定: standard）
VCW_HOOK_PROFILE=minimal agy
VCW_HOOK_PROFILE=strict agy

# 特定フックの無効化
VCW_DISABLED_HOOKS=project:pre:bash:security-trigger agy

# フック単体・結合テスト
node --test .agents/hooks/run.test.js

# MCP プラグインの検証
agy plugin validate .agents/plugins/vivastack-mcp --strict
```

### 4. CLI 設定プロファイルとステータスラインの適用

`agy` の `settings.json` はリポジトリ内からは自動読込されないため、セッション単位で適用する場合は `--settings` を指定する。ステータスラインを常時有効化（`~/.gemini/antigravity-cli/settings.json` へ登録）する場合は、付属のインストーラーを実行する（詳細は [`docs/agy-settings-setup.md`](./agy-settings-setup.md) を参照）。

```bash
# ステータスラインをユーザー設定（~/.gemini/antigravity-cli/settings.json）へ自動登録
node .agents/install-statusline.js

# プロジェクト推奨プロファイルをセッション限定で適用して起動
agy --settings .agents/settings.json

# 設定ファイル・ステータスラインの検証テスト
node --test .agents/settings.test.js .agents/statusline.test.js .agents/install-statusline.test.js
```
