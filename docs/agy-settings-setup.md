# Antigravity (`agy`) CLI 設定プロファイルと根拠

`feat/agy-integration`（PR #33）で取り込まれた `.agents/` の Agents・Rules・Skills・Hooks・MCP プラグイン（[docs/agy-migration.md](./agy-migration.md)）を補完するため、Claude Code の `.claude/settings.json`・Codex CLI の `.codex/config.toml` に対応する **`agy` CLI 設定プロファイル（`.agents/settings.json`）** を追加した記録である。

確認日: 2026-11-27。検証環境: `agy` CLI `1.5.18`、Node.js（`node --test`）、`markdownlint-cli2 0.24.2`。

## Claude Code / Codex CLI / Antigravity (`agy`) 対応表

| 領域 | Claude Code（既存） | Codex CLI（既存） | Antigravity / `agy` | 自動読込 |
| --- | --- | --- | --- | --- |
| 共通ルール・モジュラールール | `CLAUDE.md`・`.claude/rules/` | `AGENTS.md` | `AGENTS.md`・`.agents/rules/*.md`（PR #33 で導入済み） | 自動 |
| スキル・サブエージェント | `.claude/skills/`・`.claude/agents/` | `.agents/skills/`・`.codex/agents/` | `.agents/skills/`・`.agents/agents/`（PR #33 で導入済み） | 自動 |
| フック・MCP | `.claude/hooks/`・`.mcp.json` | `.codex/hooks/`・`.codex/config.toml` | `.agents/hooks.json`・`.agents/plugins/vivastack-mcp/`（PR #33 で導入済み） | 自動 |
| CLI 権限・サンドボックス設定 | `.claude/settings.json` | `.codex/config.toml` | [`.agents/settings.json`](../.agents/settings.json)（今回追加） | `--settings` で指定、または `~/.gemini/antigravity-cli/settings.json` へ反映 |
| カスタムステータスライン | `.claude/settings.json`（`statusLine`） | `.codex/config.toml`（`[tui] status_line`） | [`.agents/statusline.js`](../.agents/statusline.js) + `.agents/settings.json` の `statusLine` | `--settings` で適用、または `/statusline`・グローバル `settings.json` へ反映 |

## 追加・更新したファイル

| ファイル | 役割 |
| --- | --- |
| [`.agents/settings.json`](../.agents/settings.json) | `agy` CLI 向けの安全・権限プロファイル（OS サンドボックス、`Deny > Ask > Allow` 権限、Artifact レビューゲート、`statusLine`） |
| [`.agents/settings.test.js`](../.agents/settings.test.js) | 公式スキーマ準拠・セキュリティ不変条件・`--settings` 制約・`statusLine` 設定の自動テスト |
| [`.agents/statusline.js`](../.agents/statusline.js) | Claude Code / Codex 風のカスタムステータスライン描画スクリプト（1 行目にセッション情報、2 行目に 5 時間・週間制限を表示。Node.js 標準ライブラリのみ・`jq` 不要） |
| [`.agents/statusline.test.js`](../.agents/statusline.test.js) | ペイロード整形・5 時間/週間クォータ抽出と色閾値・狭幅ターミナル縮小・制御文字サニタイズ・CLI 実行の自動テスト |
| [`.agents/install-statusline.js`](../.agents/install-statusline.js) | `~/.gemini/antigravity-cli/settings.json`（または `--settings` / `AGY_SETTINGS_PATH` 指定先）へ `statusLine` 設定を自動登録するインストーラー（既存設定を保持） |
| [`.agents/install-statusline.test.js`](../.agents/install-statusline.test.js) | インストーラーの新規作成・既存設定マージ・不正 JSON 保護・コマンドクォートの自動テスト |
| [`docs/agy-migration.md`](./agy-migration.md) | 取り込み構成表および利用手順へ `.agents/settings.json`・`.agents/statusline.js` を追記 |
| [`docs/agy-settings-setup.md`](./agy-settings-setup.md) | 公式根拠・設計判断・実機検証の証拠記録（本書） |

## ベストプラクティス根拠（公式ドキュメント）

すべての設定項目は Google Antigravity の公式ドキュメントおよび JSON Schema に基づく。

1. **`settings.json` のスコープと `--settings` フラグ**
   - `agy` CLI が永続設定として自動読込するのは `~/.gemini/antigravity-cli/settings.json` のみであり、リポジトリ内の `settings.json` は自動読込されない（また `settings.json` 内の `hooks` キーは非推奨かつ未読込で、フックは `.agents/hooks.json` に置くのが正規仕様である）。
   - リポジトリ共通の推奨設定を適用するには、公式 CLI フラグ `--settings .agents/settings.json` でセッション限定適用するか、個人の `~/.gemini/antigravity-cli/settings.json` へマージする。
   - 公式ドキュメントでは `~/.gemini/antigravity-cli/settings.json` 向けに `"$schema": "https://antigravity.google/schemas/v1/settings.json"` の記述が案内されているが、`agy 1.5.18` の `--settings` フラグは `"$schema"` を `Error: --settings: unknown setting "$schema"` として拒否することを実機で確認した。そのため `.agents/settings.json` からは `"$schema"` を外し、`--settings` でそのまま起動できる形にした。
   - 根拠: [Settings](https://antigravity.google/docs/settings?tab=cli)、[CLI reference](https://antigravity.google/docs/cli/reference#configuration-keys-settingsjson)、[Settings JSON Schema](https://antigravity.google/schemas/v1/settings.json)
2. **OS ターミナルサンドボックスと実行モード**
   - `enableTerminalSandbox: true` と `toolPermission: "proceed-in-sandbox"` の併用は、公式の CLI ベストプラクティスおよび Terminal sandbox ガイドで明示的に推奨されている。Linux では kernel namespaces、macOS では `sandbox-exec` で隔離され、`~/.ssh`・`.env`・未許可ネットワークを遮断する。
   - `agentMode` は `"accept-edits"` を採用した。`"auto"` は個人アカウント限定であり、ビジネス／エンタープライズ環境では `"default"` へフォールバックして全編集に確認が入る。`"accept-edits"` + `enableTerminalSandbox: true` + `toolPermission: "proceed-in-sandbox"` の組み合わせは全アカウント種別で一貫動作し、Claude Code の `acceptEdits`・Codex の `workspace-write` とも整合する（個人アカウントで外部コマンドの自動評価を使いたい場合は `agy --settings .agents/settings.json --mode=auto` でセッション上書き可能）。
   - `allowNonWorkspaceAccess: false` でワークスペース外アクセスを既定で制限し、`artifactReviewPolicy: "asks-for-review"` で実装計画アーティファクトの確認ゲートを維持する（「Explore, plan, then execute」の実践）。
   - 根拠: [CLI best practices](https://antigravity.google/docs/cli/best-practices)、[Terminal sandbox](https://antigravity.google/docs/sandbox?tab=cli)、[Choose an execution mode](https://antigravity.google/docs/cli/modes)、[Verification and guardrails](https://antigravity.google/docs/learn/verification-and-guardrails)
3. **細粒度パーミッション（`Deny > Ask > Allow`）と多層防御**
   - 全ルールは公式スキーマの正規表現 `^(command|read_file|write_file|read_url|execute_url|mcp|unsandboxed)\(.*\)$` に準拠する。競合時は **`Deny > Ask > Allow`** の優先順位で評価される。
   - **`.claude/` 書き込み拒否の多層防御**: `AGENTS.md` で定める「`.claude/` は `agy` から読み取り専用」を、`agy:pre:edit:claude-readonly` フックに加えて権限エンジン層でも `deny: ["write_file(.claude/)"]` として強制する。
   - **シークレット・破壊的操作の遮断**: `read_file(secrets/)`（暗黙ルール「Deny read implies deny write」により読み書き双方を遮断）・`write_file(.env)`・`write_file(.git/)`・`command(rm -rf)`・`command(sudo)`・`command(ssh)`・`command(scp)`・`command(nc)`・`command(git push --force)`・`command(git push -f)`・`command(git commit --no-verify)` を `deny` に設定した。個人環境の `~/.ssh`・`~/.aws` は絶対パス依存のため、各自の `~/.gemini/antigravity-cli/settings.json` に追記する運用とする（サンドボックス有効時は OS 側でも隔離される）。
   - **サンドボックスのアウトバウンド既定遮断**: `read_url(...)` の許可ドメインはサンドボックスのアウトバウンド許可リストへ展開される仕様のため、`allow` に `read_url` を含めず、既定のネットワーク遮断を維持した。
   - **ワークスペース MCP プラグインとの整合**: PR #33 の `.agents/plugins/vivastack-mcp/`（プラグイン名 `vivastack-mcp`、サーバー名 `vivastack-context7` / `vivastack-deepwiki`）は `<plugin-name>_<server-name>` 形式で名前空間化されるため、参照専用ツールを `mcp(vivastack-mcp_vivastack-context7/*)` と `mcp(vivastack-mcp_vivastack-deepwiki/get-deepwiki-index)` として許可した（Codex 側の `get-deepwiki-index` 事前承認と整合）。
   - 根拠: [Agent permissions](https://antigravity.google/docs/permissions?tab=cli)、[Plugins](https://antigravity.google/docs/plugins#mcp-tools-and-credential-setup)、[Terminal sandbox](https://antigravity.google/docs/sandbox?tab=cli#cli-permissions-integration)
4. **カスタムステータスライン（`statusLine`・セッション行＋クォータ行）**
   - `agy` CLI は `settings.json` の `statusLine`（`type` / `command` / `enabled` / `padding` / `stack_with_default`）に対応し、実行ごとにセッション状態の JSON をスクリプトの `stdin` へ渡し、`stdout` の出力（複数行・ANSI カラー対応）をプロンプト下部に描画する。
   - 外部依存（`jq` 等）を不要にしクロスプラットフォームで高速に動かすため、Node.js 標準ライブラリのみで実装した [`.agents/statusline.js`](../.agents/statusline.js) を配置し、`.agents/settings.json` から `node .agents/statusline.js` を呼び出す構成とした。
   - **1 行目（セッション情報）**: `モデル名 (effort) │ ディレクトリ (Gitブランチ*) │ コンテキストバー XX% (使用/上限) │ コスト │ モード · sandbox · subagents/tasks · 状態` の順に表示し、コンテキスト使用率は本リポジトリの自動圧縮閾値（50%）に合わせて **50% 未満=緑 / 50〜79%=黄 / 80% 以上=赤** で色分けする。
   - **2 行目（5 時間制限・週間制限）**: ペイロードに `quota`（`gemini-5h` / `gemini-weekly` / `3p-5h` / `3p-weekly` 等のバケットマップ）または `rate_limits`（`five_hour` / `seven_day` / `windows` 配列）が含まれる場合、アクティブモデルに対応する 5 時間枠・週間枠を `Usage ██░░░░░░░░ 16% (resets in 1h 41m) | Weekly ██████████ 96% (resets in 23h 1m)` 形式で表示する（使用率 **70% 未満=緑 / 70〜89%=黄 / 90% 以上=赤**、`disabled: true` のバケットや他モデル群のバケットは除外。クォータ未取得時は 1 行のみ出力する）。
   - **狭幅ターミナル対応と安全性**: `terminal_width`（未指定時は `stdout.columns` または 120）に応じて、1 行目は詳細項目（トークン数→コスト/sandbox→バー→ディレクトリ名）を、2 行目はバー幅（10→8→6→なし）とリセット表記（`(resets in ...)`→`(...)`→省略）を段階的に縮小し、最後に ANSI エスケープを壊さずに切り詰める。`vcs.branch` がペイロードに含まれない場合は `git --no-optional-locks status --porcelain=v1 -b`（250ms タイムアウト）へフォールバックし、入力文字列の制御文字・ANSI シーケンスはサニタイズする。
   - **環境変数オプション**: `NO_COLOR=1`（または `AGY_STATUSLINE_NO_COLOR=1`）で色無効化、`AGY_STATUSLINE_NO_GIT=1` で Git フォールバック無効化、`AGY_STATUSLINE_NO_QUOTA=1` で 2 行目のクォータ表示無効化、`AGY_STATUSLINE_WIDTH=<列数>` で幅上書きが可能。
   - 根拠: [CLI reference (`statusLine`)](https://antigravity.google/docs/cli/reference)

## 利用方法

```bash
# プロジェクト推奨プロファイル（statusLine 含む）をセッション限定で適用して起動する
agy --settings .agents/settings.json

# 個人アカウントで auto モードを併用する場合
agy --settings .agents/settings.json --mode=auto

# ステータスライン単体のプレビュー確認（5時間制限・週間制限を含む）
printf '{"model":{"id":"gemini-4-neon","display_name":"Gemini 4 Neon (High)"},"workspace":{"current_dir":"%s"},"vcs":{"branch":"feat/agy-statusline-quota","dirty":true},"context_window":{"used_percentage":42,"context_window_size":200000},"quota":{"gemini-5h":{"remaining_fraction":0.84,"reset_in_seconds":6060},"gemini-weekly":{"remaining_fraction":0.04,"reset_in_seconds":82860}},"agent_mode":"accept-edits","sandbox":{"enabled":true},"agent_state":"idle"}\n' "$PWD" | node .agents/statusline.js
```

### ステータスラインの常時有効化（推奨: インストーラー実行）

手動でのファイルコピーや JSON 編集を行わず、付属の [`.agents/install-statusline.js`](../.agents/install-statusline.js) を実行するだけで `~/.gemini/antigravity-cli/settings.json` の `statusLine` を自動更新できる（既存の他設定および `statusLine` 内の既存フィールドは保持される）。

```bash
# 既定のユーザー設定（~/.gemini/antigravity-cli/settings.json）へ登録
node .agents/install-statusline.js

# 別の設定ファイルを指定して登録する場合
node .agents/install-statusline.js --settings /path/to/settings.json
# または環境変数で指定する場合
AGY_SETTINGS_PATH=/path/to/settings.json node .agents/install-statusline.js
```

標準ステータスラインと併記したい場合は、登録後に `settings.json` 内の `statusLine.stack_with_default` を `true` に変更する。リポジトリを移動・削除する運用でパスを切り離したい場合のみ、`.agents/statusline.js` を `~/.gemini/antigravity-cli/statusline.js` へコピーして手動設定する。

## 検証結果（証拠）

| 検証項目 | 実行コマンド・方法 | 結果 |
| --- | --- | --- |
| 公式 JSON Schema・不変条件テスト | `node --test .agents/settings.test.js`（`https://antigravity.google/schemas/v1/settings.json` 準拠、`--settings` 制約、`statusLine` スキーマ・スクリプト実在、`Deny` 必須項目、`read_url` 非開放を検証） | **PASS**（3/3 通過） |
| ステータスライン単体・CLI 結合テスト | `node --test .agents/statusline.test.js`（レイアウト・5 時間/週間クォータ抽出とリセット表示・色閾値・狭幅縮小・制御文字サニタイズ・Git フォールバック・不正 stdin 耐性を検証） | **PASS**（12/12 通過） |
| `agy 1.5.18 --settings` 実機ロード検証 | 隔離 `HOME` で `agy --settings .agents/settings.json -p "ping"` を実行 | **PASS**（`statusLine` を含む設定検証を通過して認証フェーズまで到達） |
| 既存 AGY フックテスト回帰確認 | `node --test .agents/hooks/run.test.js` | **PASS**（全件通過） |
| 既存 MCP プラグイン検証 | `agy plugin validate .agents/plugins/vivastack-mcp --strict` | **PASS**（`exit 0`） |
| Markdown lint・差分検査 | `markdownlint-cli2 "docs/agy-settings-setup.md" "docs/agy-migration.md"`・`git diff --check` | **PASS**（エラー 0 件） |
