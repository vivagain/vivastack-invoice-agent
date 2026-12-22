# Antigravity (`agy`) Hooks

`.claude/hooks/scripts/` と `.claude/hooks/lib/` の検証済みロジックを読み取り専用で再利用し、Antigravity（`agy`）のライフサイクルフック仕様（`.agents/hooks.json`）へ接続するアダプターである。

## 構成

- [`.agents/hooks.json`](../hooks.json): Antigravity 形式のフックマニフェスト（`SessionStart`, `PreToolUse`, `PostToolUse`, `Stop`）
- [`.agents/hooks/run.js`](./run.js): Antigravity の camelCase ペイロードと Claude 共通スクリプトの変換アダプター
- [`.agents/hooks/state.js`](./state.js): 状態・ログを Git 除外済みの `.agents/hooks/state/` に分離保存（`~/.claude/` や `.codex/hooks/state/` と混在しない）
- [`.agents/hooks/run.test.js`](./run.test.js): `node --test .agents/hooks/run.test.js` で実行する自動テスト

## イベント対応表

| `agy` イベント | 実行される主なチェック | 備考 |
| :--- | :--- | :--- |
| `SessionStart` | git 状態・前回活動サマリー・使用言語・モジュールコンテキストを `injectSteps` で注入 | 音声（`vivastack-audio`）は既定 `"enabled": true` |
| `PreToolUse` (`run_command`) | `--no-verify` 禁止、`--force` 禁止、`gitleaks` スキャン、`security-trigger`、`commit-quality` [strict] | 違反時は `{"decision":"deny","reason":"..."}`、通過時は `{"decision":"allow"}` |
| `PreToolUse` (ファイル編集系) | `.claude/` の編集禁止（`agy:pre:edit:claude-readonly`）、linter/formatter 設定保護、一時ファイル命名警告 | `edit_file` / `write_file` / `replace_file_content` / `multi_replace_file_content` / `write_to_file` を対象 |
| `PreToolUse` (`mcp_.*`) | MCP 障害時のバックオフ遮断（`mcp-health-check`） | `.agents/hooks/state/mcp-health-cache.json` を参照 |
| `PostToolUse` (実行・編集・MCP) | ツール利用メトリクス記録、マスク済みコマンドログ、編集ファイル蓄積、`quality-gate`、`console-warn`、`design-quality-check`、MCP エラー時バックオフ登録 | 読み取り専用ツールでは起動せず、常に `{}` を返却 |
| `Stop` | 編集された YAML (`yamllint`) / Markdown (`markdownlint-cli2`) / Shell (`shellcheck`) / Python (`ruff check`) / JS (`node --check`) の検査とセッション保存 | 継続ループは強制せず常に `{"decision":"stop"}` を返却 |

## プロファイルと無効化

Claude Code・Codex と同じ環境変数で制御する（既定 `VCW_HOOK_PROFILE=standard`）。

```bash
VCW_HOOK_PROFILE=minimal agy
VCW_HOOK_PROFILE=strict agy
VCW_DISABLED_HOOKS=project:pre:bash:security-trigger agy
```

- 音声通知を無効化したい場合は `.agents/hooks.json` の `"vivastack-audio"` で `"enabled": false` に切り替える。
- `gateguard` と `viva-plan-gate` は既定で非登録である。

## 非対応・代替項目（Claude Code との差分）

- `pr-created.js`: `agy` の `PostToolUse` ペイロードにはコマンド標準出力が含まれないため非対応。
- `cost-tracker.js`: `agy` の `Stop` ペイロードにトークン使用量が含まれないため非対応。
- `PreCompact` / `PostCompact` / `SessionEnd` / `WorktreeRemove` / `PermissionRequest` 等の Claude 固有イベントは `agy` の 6 イベント仕様に存在しないため対象外。
- `PostToolUseFailure` は `PostToolUse` の `error` フィールド検知で代替している。

## テスト

```bash
node --test .agents/hooks/run.test.js
```
