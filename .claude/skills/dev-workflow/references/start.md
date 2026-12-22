# 1〜4：準備・main の同期・対象の決定・着手の宣言

スライスの規則と着手のロックは [slices.md](slices.md) にある。

## 1. 準備

```bash
gh auth status
git status --porcelain
```

- 作業ツリーに変更があれば止める。「commit か stash をしてから実行してください」と伝える。
- `gh` が使えなければ止める（`/prp-pr` で必要）。

## 2. main を最新にする

```bash
git switch main && git pull --ff-only
```

fast-forward できなければ止めて、ユーザーに伝える（main で勝手に rebase・reset しない）。

## 3. 対象のフェーズ（とスライス）を決める

着手済みのフェーズとスライスを調べる。

```bash
git fetch --prune origin
git ls-remote --heads origin 'feat/phase-*'
```

まず、**自分のフェーズの続きのスライス**を探す。main の PRD で Status が `in-progress`、担当が自分のフェーズについて、main にある計画（`docs/PRPs/plans/` のもの）の「スライス」の表を読み、次をすべて満たすスライスがあれば、それを候補にする。フェーズを途中で残さないため、新しいフェーズより優先する。

- Status が `pending` で、それより前のスライスがすべて `complete` かつ PR がマージ済み（main の表に `complete` とあり、PR の列の PR が `gh pr view <番号> --json state` で `MERGED`）
- リモートに `feat/phase-<n>-s<k>` がない

前のスライスの PR がまだマージされていなければ、その PR の番号を伝え、ほかのフェーズの候補を探す（`--phase <n>` で指定していれば止める）。

続きのスライスがなければ、main の PRD の Implementation Phases の表を読み、次の条件をすべて満たすフェーズを候補にする。対象はそのフェーズのスライス 1 である。

- Status が `pending`
- Depends のフェーズが、すべて `complete`（= マージ済み）
- リモートに `feat/phase-<n>` がない（だれも着手していない）

| 状態 | 扱い |
|---|---|
| 候補がある | 4 へ進む |
| `--phase <n>` のフェーズのリモートのブランチ（スライス 1 は `feat/phase-<n>`、2 以降は `feat/phase-<n>-s<k>`）があり、それが自分の作業の続き（手元に同じブランチがある、または担当が自分） | 前回の続き。そのブランチに `git switch <ブランチ> && git pull --ff-only` で切り替える。スライス 1 で計画ファイルがあり、まだ実装していなければ、計画を作り直すか 6 の実装に進むかをユーザーに聞く。計画の「スライス」の表でそのスライスが `complete` で、レビュー記録（`docs/PRPs/reviews/` のそのスライスのもの）があれば、7 のレビューの続きから再開できる |
| `--phase <n>` のフェーズを、ほかの人が着手している | 止める。リモートのブランチの最新の commit の作者と日時（`git log -1 --format='%an %ad' origin/<ブランチ>`）を伝える |
| 候補がない | 止める。着手中のフェーズとスライス（リモートのブランチ）、マージ待ちのスライスの PR、依存を待っているフェーズを伝える |

対象のフェーズの番号・名前・Depends・Phase Details（Goal・Scope・対象の要件・Success signal）をユーザーに示す。続きのスライスなら、計画の「スライス」の表（全スライスと、今回のスライス）も示す。

## 4. 着手を宣言する（ブランチを切って push する）

```bash
git switch -c feat/phase-<n>
```

**5 の計画の前に行う。**ほかの人が同じフェーズを選ぶのを、計画を作っている間も防ぐため。また、計画づくりは PRD を書き換え、計画ファイルを作る。main の上で行うと、その変更が main の作業ツリーに残る。phase-planner と phase-implementer も「ブランチが `feat/phase-<n>` でない」として止まる。

PRD の進捗の列を更新する。

- 対象のフェーズの Status を `in-progress` に、「担当」に `git config user.name` を、「開始」に今日の日付（`YYYY-MM-DD`）を書く。
- Status が `complete` で「完了」が空のフェーズは、PR の列の最後の PR を `gh pr view <番号> --json state,mergedAt` で確かめる。マージ済みなら「完了」にマージ日を書く。閉じられた（マージされていない）場合は、ユーザーに伝えて Status をどうするか聞く。

着手の commit を作り、force なしで push する。

```bash
git commit -am "chore: start phase <n> (<フェーズ名>)"
git push -u origin feat/phase-<n>
```

push が拒否された場合は、ほかの人が先に着手している。手元のブランチを消して main に戻り（`git switch main && git branch -D feat/phase-<n>`）、3 に戻って次の候補を選ぶ。`--phase` で指定していた場合は止めて、先に着手した人を伝える。

**2 つ目以降のスライス**では、`git switch -c feat/phase-<n>-s<k>` で main から切り、PRD の代わりに計画の「スライス」の表のその行の Status を `in-progress` にする（PRD の「完了」の確かめは上と同じに行う）。commit のメッセージは `chore: start phase <n> slice <k> (<スライスの内容>)`、push 先は `feat/phase-<n>-s<k>` である。拒否されたときの扱いはスライス 1 と同じである。
