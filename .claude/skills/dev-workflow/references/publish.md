# 8〜10：検証と commit・PR・報告

## 8. 検証して commit する

1. `/verify`（`verification-loop` skill）を実行する。FAIL なら直して、もう一度実行する。実行とログの要約はSKILL.md の「役割と model」の軽量の agent に任せてよい（phase ごとの PASS・FAIL、カバレッジの値、FAIL の出力の要点を返させる）。FAIL の修正と PASS の判断はメインのセッションが行う。
2. 変更をステージする（`git add`）。
3. 7 で `security-reviewer` を呼び、その最後の回で `security-reviewer` の CRITICAL・HIGH の `open` が 0 件なら、`node .claude/hooks/scripts/mark-security-reviewed.js` を実行する。これをしないと、commit の hook（`security-trigger`）が、レビューを済ませた変更でも止める。hook は、記録したときの HEAD とステージの内容と同じ commit だけを通す。
   - `security-reviewer` を呼んでいない場合や、1 の `/verify` で直したコードが `security-reviewer` の呼ぶ条件に当たる場合は、記録しない。commit が hook で止まったら、hook の指示どおり `security-reviewer` を呼んで（[review.md](review.md) の 7-1 と同じ頼み方）、CRITICAL・HIGH がなくなってから記録する。
4. 変更をまとめて commit する。`git add`・記録・`git commit` は別々のコマンドで実行する。同じコマンドでステージを変えると、記録があっても hook は止める。

```text
feat: <フェーズ名（スライスなら、そのスライスの内容）の英語の要約>（phase <n>[, slice <k>/<m>]）

<何を作ったか。対象の要件 ID>

Plan: docs/PRPs/plans/[completed/]<計画>.plan.md
Report: docs/PRPs/reports/<レポート>
Review: docs/PRPs/reviews/<レビュー記録>
```

commit には、計画・レポート・レビュー記録・PRD の変更も含める。秘密の値を含むファイル（`.env`・`settings.local.json` など）は入れない。

## 9. PR を作る（/prp-pr）

**GATE 2：push と PR の確認。**ブランチ名・スライス（`<k> / <m>`）・commit の一覧・変更したファイルの数・本番コードの大きさ（[slices.md](slices.md) の測り方で `origin/main...HEAD`）と上限・レビューで直さなかった MEDIUM（レビュー記録から）を示し、push して PR を作ってよいかを AskUserQuestion で聞く。本番コードが上限を 1.5 倍以上超えていれば、そう書き添える（PR を分け直すかはユーザーが決める。分け直すなら、計画の「スライス」の表を phase-planner に直させ、超えた分を次のスライスに回す）。やめる場合は、ローカルの commit を残したまま止める。

承認されたら、先に main の変更を取り込む。並行して進めたフェーズが先にマージされていると、PRD の表の隣り合う行で衝突することがある。

```bash
git fetch origin && git rebase origin/main
```

PRD の表で衝突した場合は、両方の行の変更を残して解決する（自分のフェーズの行は自分の変更、ほかのフェーズの行は main の変更）。コードで衝突した場合は、止めてユーザーに伝える。rebase の後は `git push --force-with-lease` で push する（`--force` は使わない）。

Skill ツールで `prp-pr` を呼ぶ。PR の本文には次のことを含める。

- PRD のフェーズの番号と名前、対象の要件 ID。スライスなら、`<k> / <m>` と、このスライスの範囲・残りのスライス
- 計画・レポート・レビュー記録のパス
- **読む順番：**計画のタスクの順に、タスクごとの主なファイルを並べる（例：設定・純粋なモジュール → 入口の handler → ステートマシン → CDK → テスト）。人が上から読めば、依存される側から順に読めるようにする
- **重点的に見てほしいところ：**状態の遷移・条件付きの書き込み・失敗のときの扱いなど、計画のリスクと計画のレビュー（5-2）で挙がった箇所の `file:line`
- レビューで直さなかった MEDIUM と、その理由（レビュー記録の「判断」から写す）

本文の下書きのうち機械的な転記と整形（読む順番の列挙、直さなかった MEDIUM の抜き出し）は、SKILL.md の「役割と model」の軽量の agent に任せてよい。重点的に見てほしいところの選び方と、本文の最終の確認は、メインのセッションが行う。

PR ができたら、PRD のそのフェーズの「PR」の列に `#<番号>` を書き足し（2 つ目以降のスライスは `, #<番号>` で並べる）、計画の「スライス」の表のその行の PR の列にも書いて commit し、push する。

```bash
git commit -am "docs: record PR #<番号> for phase <n>[ slice <k>] in PRD"
git push
```

## 10. 報告する

```text
## Phase <n>: <名前>（スライス <k> / <m>）

- ブランチ: feat/phase-<n>[-s<k>]
- 計画: docs/PRPs/plans/[completed/]<計画>.plan.md
- レポート: docs/PRPs/reports/<レポート>
- レビュー: docs/PRPs/reviews/<レビュー記録>（<回数> 回、CRITICAL 0 / HIGH 0 / 残した MEDIUM <件数>）
- 大きさ: 本番コード <行> 行・<ファイル数> ファイル（上限 <行>・<ファイル数>）
- 検証: /verify PASS（カバレッジ <n>%）
- PR: #<番号> <URL>

次: <残りのスライスがあれば「この PR のマージ後に /dev-workflow を実行すると、スライス <k+1> に進む」。なければ、Depends を満たす pending のフェーズの一覧>
最後のスライスの PR のマージ後に /dev-workflow を実行すると、このフェーズの「完了」の列にマージ日を書く。
```
