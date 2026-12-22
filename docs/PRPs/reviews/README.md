# レビュー記録

`/dev-workflow`（Claude Code / agy）と `$dev-workflow`（Codex）が、commit 前のレビューの結果をここに残す。1 PR につき 1 ファイルである。名前は、スライスが 1 つの計画では `<計画名>-review.md`（計画が `phase-2-foo.plan.md` なら `phase-2-foo-review.md`）、スライスが 2 つ以上の計画では `<計画名>-s<k>-review.md`（スライス 2 なら `phase-2-foo-s2-review.md`）である。ID はファイルごとに `R1-1` から付ける。

計画の段階のレビュー（`/dev-workflow` の 5-2）は、このファイルではなく計画の「計画のレビュー」の節に残す（ID は `P-<番号>`）。

このファイルは、レビューする側・直す側・PR を作る側の受け渡しに使う。レビューのたびに節を足し、前の節は消さない。実装・計画・レポート・PRD と一緒に commit する。

## 書く人と書く欄

| 欄 | 書く人 | 内容 |
|---|---|---|
| ID・重大度・場所・指摘・修正案 | メインのセッション（レビュー役の所見を写す） | レビュー役の agent は読み取り専用で、ファイルを書かない |
| 判断 | メインのセッション | `直す` か `直さない：<理由>`。CRITICAL・HIGH は `直す` だけ |
| 状態・対応 | 直した側 | `open` → `fixed`。直せなければ `open` のまま理由を書く |

指摘の本文・重大度・判断は、直す側が書き換えない。

`直さない` の理由は、プロジェクトが AGENTS.md や設計文書で定めた「仕組みで防ぐかどうか」の基準があれば、それに沿って書く（運用の手順で扱うなら、そう書く）。

## 形式

```markdown
# レビュー記録: <フェーズ名>（phase <n>）

- 計画: docs/PRPs/plans/[completed/]<計画名>.plan.md
- レポート: docs/PRPs/reports/<計画名>-report.md
- ブランチ: feat/phase-<n>（2 つ目以降のスライスは feat/phase-<n>-s<k>）
- スライス: <k> / <m>

## 1 回目（YYYY-MM-DD）

- 対象: 未 commit の全変更（<ファイル数> ファイル、本番コード <行> 行）。タスクごとのチェックポイントはレポートのそのスライスの節
- レビュー役: code-reviewer（sonnet）、python-reviewer（sonnet）、security-reviewer（opus）
- 件数: CRITICAL <n> / HIGH <n> / MEDIUM <n> / LOW <n>
- 修正前: <tree>（`git write-tree` で取ったスナップショット。2 回目の差分の起点）

| ID | 重大度 | 場所 | 指摘 | 修正案 | 判断 | 状態 | 対応 |
|---|---|---|---|---|---|---|---|
| R1-1 | HIGH | `src/app.py:42` | … | … | 直す | fixed | … |
| R1-2 | MEDIUM | `src/app.py:88` | … | … | 直さない：運用の手順で扱う | open | |

## 2 回目（YYYY-MM-DD）

- 対象: 1 回目の後の修正の差分（`git diff <修正前の tree> <修正後の tree>`）と、1 回目の open の指摘
- レビュー役: 1 回目に open の指摘を出したものと、差分が呼ぶ条件に当たるもの
- …
```

- ID は `R<回>-<番号>` とし、一度付けたら変えない。前の回と同じ指摘がまた出たら、新しい ID を付けず、前の ID を「再指摘」として 2 回目の表に載せる（同じ指摘を何回直したかを、これで数える）。
- LOW は表に載せるが、判断は空でよい。
- 最後の回で CRITICAL・HIGH の `open` が 0 件になったら、レビューは終わりである。
- 3 回目のレビューで止めた後、ユーザーの指示で phase-implementer を上位の model で呼んで直した回は、次の回の節に「修正: phase-implementer（<model>、ユーザーの指示）」と書く（`<model>` は Claude Code では `opus`、Codex では `gpt-6.2-sol`、agy では `pro`。`/dev-workflow` の 7-4、`$dev-workflow` の review.md）。
