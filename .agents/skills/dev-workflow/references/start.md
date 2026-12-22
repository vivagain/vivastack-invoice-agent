# 準備・同期・着手・再開

## 入力と書込先

最初の `.prd.md` パスと、正の整数の `--phase <n>` を解釈する。不正な指定・未知のオプションは確認する。省略時は `docs/PRPs/prds/*.prd.md` を検索し、1件なら採用、0件・複数なら選択を求める。黙ってどれかを優先しない。

`docs/PRPs/` は Claude Code・Codex・Antigravity が共有する PRD・計画・レポートの置き場であり、同じ正本を直接更新する。対象フェーズの Status・担当・開始・完了・PR・計画リンクを更新でき、PRD を複製しない。

パスは worktree ルートから解決する。`.claude/` 内に PRD があれば参照入力に限る。書込みが必要なら**リモート着手や計画作成の前に停止**し、`docs/PRPs/prds/` への移行を提案する。明示承認なしにコピーを新たな正本としたり、2つの進捗表を並行運用したりしない。

書込可能な PRD は Status・Depends・担当・開始・完了・PR と Phase Details を持つことを確認する。列不足は無言で補わず、計画前に整備方針を確認する。

## 準備と main

`gh auth status`、`git status --porcelain`、`git worktree list` を確認する。gh 不在・未認証、または新規着手時に dirty なら停止し、利用者に対応を伝える。レビュー中の再開は次節の条件で判断する。自動 stash はしない。

通常は `git switch main`、`git pull --ff-only` を順に実行する。別 worktree に main がある場合、その worktree が clean と確認できたときだけそこで同期する。main を強制 checkout したり、他 worktree の変更を処理したりしない。利用できなければ停止する。以降は同期した main を基点に対象 worktree で作業する。main が分岐していれば rebase/reset せず停止する。

`git fetch --prune origin`、`git ls-remote --heads origin 'feat/phase-*'` を実行する。通信失敗は「ロックなし」とみなさない。

先に自分のフェーズの続きのスライスを探す（[slices.md](slices.md)）。main の PRD で `in-progress`・担当が自分のフェーズについて、main の計画の「スライス」の表に、前のスライスがすべて complete で PR が `gh pr view <番号> --json state` で MERGED、自身は pending、リモートに `feat/phase-<n>-s<k>` がないスライスがあれば、それを対象とする。前のスライスの PR が未マージなら番号を示し、`--phase` 指定時は停止、それ以外は次の候補を探す。

続きのスライスがなければ、同期した main の PRD で、Status=pending、Depends が全て complete、リモートブランチなしを満たす最小番号を選ぶ。`--phase` がある場合も依存を無視しない。main の complete のみを依存達成とする。

## 再開

指定フェーズが着手済みなら担当・ローカル/リモートの履歴・計画を確認する。同名のローカルブランチだけで所有者と断定しない。他者の作業なら `git log -1 --format='%an %ad' origin/<ブランチ>`（スライス 1 は `feat/phase-<n>`、2 以降は `feat/phase-<n>-s<k>`）の作者・日時を示して停止する。自分の続きなら、clean な対象 worktree で `git pull --ff-only` する。計画を作り直すか、既存計画を承認して実装するか確認する。既存計画や complete の存在を承認の証拠にしない。commit 済みなら、保存済みのレビュー・検証と commit の対応を確認し、不足分を再実施する。

明示的にレビュー再開を依頼され、承認済みの計画が `plans/completed/` にあり、同じフェーズのレポートとレビュー記録がある場合は、[独立レビューと修正](review.md#再レビューと終了) の再開手順に従う。未 commit の変更がある場合は、ブランチを切り替える前に対象 worktree、所有者、リモートの先端、変更パスが承認済みのフェーズの範囲内にあることを確認する。確認できればその worktree で再開し、main の取込みは clean になってから公開手順で行う。

候補がなければ、着手中と依存待ちのフェーズを示して停止する。

## 着手宣言

選択したフェーズの情報を示してから `git switch -c feat/phase-<n> main` を行う。main を別 worktree で同期した場合も同じ基点を使う。対象ブランチが別 worktree にあれば重複作成せず、その所在を確認する。

PRD に `in-progress`、`git config user.name` の担当、当日の日付 `YYYY-MM-DD` の開始を記録する。担当が空なら確認する。Status=complete・完了日空欄の行は PR 列の最後の PR を `gh pr view <番号> --json state,mergedAt` で確認し、マージ済みならマージ日を記録する。未マージの closed は Status の扱いを質問する。タイムゾーンを日付の根拠に含める。

PRD のみを明示的に stage して `chore: start phase <n> (<フェーズ名>)` で commit し、通常の `git push -u origin feat/phase-<n>` を行う。この push は GATE 2 の対象である成果物公開とは別である。計画・実装前に行うことで計画中の重複を防ぐ。

2 以降のスライスでは `git switch -c feat/phase-<n>-s<k> main` を行い、PRD の代わりに計画の「スライス」の表のその行を `in-progress` にする（PRD の完了日の確認は上と同じ）。計画だけを stage して `chore: start phase <n> slice <k> (<スライスの内容>)` で commit し、通常の `git push -u origin feat/phase-<n>-s<k>` を行う。

push 失敗時は認証・通信障害と non-fast-forward を区別する。競合ならリモートの所有者・履歴を確認し、自分のローカル作業を残して停止する。無指定なら別の候補へ進む提案は可能であるが、失敗したブランチの削除やリモートへの上書きはしない。同時に作った同一内容の着手 commit は同一 hash となる可能性があり、このブランチ方式は厳密な排他ロックではない。push 成功時も担当・先端を確認し、不明なら停止する。

撤退時もロックは残す。`git push origin --delete feat/phase-<n>`（2 以降のスライスは `feat/phase-<n>-s<k>`）はユーザーが明示的に削除を指示した場合のみ行う。
