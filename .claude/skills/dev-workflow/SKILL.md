---
name: dev-workflow
description: Run one PRD phase — or one slice of a phase whose plan exceeds the PR size budget — end to end with the PRP series — sync main, cut a feature branch, plan with /prp-plan in the phase-planner subagent (split into slices when over budget), review the plan's failure paths before approval, implement test-first in the phase-implementer subagent, review with reviewer subagents until no CRITICAL/HIGH, asking the user after the third round (recorded in docs/PRPs/reviews/), /verify and commit, /prp-pr — and keep the PRD's progress columns (担当・開始・完了・PR) up to date. Use when the user types /dev-workflow to implement the next pending phase or slice of a .prd.md.
argument-hint: "[path/to/*.prd.md] [--phase <n>]"
disable-model-invocation: true
metadata:
  origin: project
---

# dev-workflow：PRD の 1 フェーズ（または 1 スライス）を PR まで進める

PRD の Implementation Phases から 1 フェーズを選び、次の順で PR まで進める。計画はフェーズに 1 つで、PR の大きさの上限を超えるフェーズは、計画の中で**スライス**に分ける（下の「スライス」）。1 回の実行で扱うのは 1 スライス（= 1 PR）だけである。上限に収まるフェーズは、スライス 1 つ（= 1 フェーズ = 1 PR）として扱う。

```text
main を最新にする → 着手を宣言する（ブランチを push）→ 計画（phase-planner が /prp-plan の手順で。上限を超えればスライスに分ける）
  → 計画のレビュー（失敗経路・誤送付）→【GATE 1：計画の承認】
  → 実装（phase-implementer。そのスライスのタスクだけ。タスクごとにチェックポイント）
  → レビュー（レビュー役 → 判断 → phase-implementer が修正、CRITICAL・HIGH がなくなるまで。3 回目で残ればユーザーに聞く）
  → /verify → commit →【GATE 2：push と PR の確認（大きさの確認を含む）】→ /prp-pr → PRD に PR 番号を記録
```

2 つ目以降のスライスは、前のスライスの PR がマージされてから、同じ手順で始める（計画は作り直さず、GATE 1 でそのスライスの範囲を確かめる）。

各段階の中身は、それぞれのコマンド（`.claude/commands/prp-plan.md` など）と agent が決める。この skill は、順番・段階の間の受け渡し・止める条件・PRD の進捗の列だけを受け持つ。コマンドの手順をここで書き直さない。

## 役割と model

考える工程（計画・指摘の判断）は Opus、手を動かす工程（TDD での実装と修正）は Sonnet に分ける。レビューは、実装の経緯を知らない別の文脈で行う。レビュー役はすべて Sonnet とし、見落としの損害が最も大きい `security-reviewer` と、層をまたぐ結線を見る `code-reviewer` だけ effort を high にする。レビュー役の誤った指摘は、メインのセッションが 7-2 でふるい落とす。

| 工程 | だれが | model・effort |
|---|---|---|
| 全体の進行・GATE・指摘の判断・`/verify`・commit・`/prp-pr` | メインのセッション | Opus（セッションの model・effort） |
| 計画（`/prp-plan` の手順）・スライスへの分割と、計画のレビュー・GATE 1 の指摘の反映 | `phase-planner` agent | Opus・high（agent の定義）。作った計画を新しい呼び出しで直すときだけ `effort: "medium"` を指定する |
| 計画のレビュー（失敗経路・コンポーネントをまたぐ設計） | `architect` | Opus・high（agent の定義） |
| 計画のレビュー（誤送付・情報漏えい・誰も気づけない欠落） | `security-reviewer` | Sonnet・high（agent の定義のまま。model・effort を指定しない） |
| 実装と、レビューの指摘の修正 | `phase-implementer` agent | Sonnet・high（agent の定義）。3 回目のレビューで止めたとき、ユーザーが Opus を選んだ回の修正だけ Opus |
| レビュー（言語ごとの品質） | 言語別の reviewer | Sonnet・medium（agent の定義のまま。model を指定しない） |
| レビュー（計画との突き合わせ・層をまたぐ結線） | `code-reviewer` | Sonnet・high（agent の定義のまま。model を指定しない） |
| レビュー（セキュリティ・誤送付） | `security-reviewer` | Sonnet・high（agent の定義のまま。model・effort を指定しない） |
| 受入スライスの読み取りだけの確認（ログ・メトリクス・項目・ドリフト・IAM のシミュレーション） | `env-inspector` agent | Haiku・low（agent の定義）。不一致の原因の調査だけ `model: "sonnet"` を指定する |
| 機械的な集計・検証の実行・PR 本文の下書き（任意） | `general-purpose` agent | Haiku・low（呼び出すときに `model: "haiku"` と `effort: "low"` を指定する） |

最後の行は、推論は軽いが出力が長い補助の作業（6 の本番コードの大きさの測定とレポートの必須項目の確認、8 の `/verify` の実行とログの要約、9 の PR 本文の下書き）を、メインのセッションの文脈を増やさないために任せてよい、というものである。任せるときは、ファイルを書かない（`/verify` が作る成果物は除く）・結果は構造化した要約で返す、とプロンプトに書く。合否と判断はメインのセッションが要約と根拠の出力で行い、要約だけで PASS としない。

effort は agent の定義に書く。セッションの effort が引き継がれるのは、親と同じモデルで動く subagent だけで、別のモデル（sonnet・haiku）で動く subagent には適用されないためである。呼び出すときに `effort` を渡すのは、上の表で指定するとした場合だけにする。

subagent はバックグラウンドで動く。呼んだら完了の通知を待ち、結果を受け取ってから次に進む。結果を推測して先に進まない。

## 入力

- `$ARGUMENTS` の最初の `.prd.md` のパスを PRD とする。省略した場合は `docs/PRPs/prds/*.prd.md` を探し、1 つだけならそれを使う。0 個か 2 個以上なら、どれを使うかユーザーに聞く。
- `--phase <n>` があれば、そのフェーズを対象にする。なければ、3 の条件を満たすもののうち、番号が最も小さいものを対象にする。

## 手順：段階に入るときに、その段階のファイルを読む

各段階の手順は、この SKILL.md と同じディレクトリの `references/` に分けてある。**その段階に入るときに、そのファイルだけを Read で読む。**先の段階のファイルを前もって読まない。メインのセッションは、待ち合わせや判断のたびに文脈の全体を読み直すため、まだ使わない手順を文脈に置かないためである。前の段階のファイルは、読み直さなくてよい（その段階に戻るときだけ読み直す）。

| 段階 | ファイル | 中身 |
|---|---|---|
| スライスの上限・分け方・測り方、着手のロック | [references/slices.md](references/slices.md) | 3・4 の前と、大きさを測るとき（6・9）に読む |
| 1〜4：準備・main の同期・対象の決定・着手の宣言 | [references/start.md](references/start.md) | 作業ツリーと `gh` の確認、`git switch main && git pull --ff-only`、続きのスライスと新しいフェーズの選び方、前回の続き、着手の commit と push |
| 5：計画・計画のレビュー・GATE 1 | [references/planning.md](references/planning.md) | phase-planner への頼み方、5-2 の architect・security-reviewer、GATE 1、2 つ目以降のスライスの GATE 1 |
| 6：実装 | [references/implement.md](references/implement.md) | phase-implementer への頼み方、チェックポイント、完了の確かめ方 |
| 6（受入スライス）：開発環境での結合の確認 | [references/acceptance.md](references/acceptance.md) | 最後のスライスが受入スライスのとき、implement.md の代わりに読む。読み取りの確認は `env-inspector` に任せる |
| 7：レビュー・判断・修正 | [references/review.md](references/review.md) | 7-1 のレビュー役と観点、2 回目以降、7-2 の判断、7-3 の修正の頼み方、3 回目で止める条件、7-4 |
| 8〜10：検証と commit・GATE 2・PR・報告 | [references/publish.md](references/publish.md) | `/verify`、`mark-security-reviewed.js`、commit のメッセージ、GATE 2、rebase、`/prp-pr`、PR 番号の記録、報告の形式 |

## 止める条件

次の場合は、その場で止めて状態をユーザーに伝える。勝手に回避しない。

- 作業ツリーに変更がある、main を fast-forward できない、`gh` が使えない
- 対象にできるフェーズ・スライスがない、または指定したフェーズ（スライス）をほかの人が着手している
- `--phase <n>` で指定したフェーズの次のスライスが、前のスライスの PR のマージを待っている
- GATE 1・GATE 2 でユーザーがやめると答えた
- 検証やテストが、直しても通らない
- phase-implementer が「停止」を報告した
- 3 回目以降のレビューで CRITICAL・HIGH の `open` が残っている（7-4 で続けるかを聞く）

止めたときは、そこまでに作ったブランチ・計画・変更を消さない。

## してはいけないこと

- 1 回の実行で 2 つ以上のフェーズ・スライスを扱う
- 前のスライスの PR がマージされる前に、次のスライスを始める（PR を積み重ねる）
- 本番コードの大きさが上限を超えると見込まれるのに、スライスに分けずに 1 つの PR で進める（GATE 1 でユーザーが 1 つにすると決めた場合を除く）
- phase-planner・phase-implementer に commit・push・ブランチの操作をさせる。レビュー役にファイルを書かせる
- GATE 1 の前に実装を始める。GATE 2 の前に push する
- ユーザーが 7-4 で選んでいないのに、phase-implementer を Opus で呼ぶ
- `--no-verify`・`--force` での push（rebase の後の `--force-with-lease` だけは可）・main への直接の commit
- リモートの `feat/phase-<n>`・`feat/phase-<n>-s<k>` を、ユーザーの指示なく消す・上書きする
- PR をマージする（マージは人が行う）
- 凍結した設計文書（`docs/archive/` など）を書き換える。要件や設計を変える必要が出たら、PRD の「凍結後の変更」に書く案をユーザーに示す
