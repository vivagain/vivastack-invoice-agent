# 6：実装（phase-implementer）

最後のスライスが開発環境での受入（受入スライス）なら、このファイルではなく [acceptance.md](acceptance.md) に従う。

Agent ツールで `phase-implementer` を呼ぶ（`subagent_type: "phase-implementer"`。model は agent の定義の sonnet のまま）。プロンプトには次を書く。

- モード：実装
- 計画ファイルのパス、PRD のパス、フェーズ番号、ブランチ名（`feat/phase-<n>` か `feat/phase-<n>-s<k>`）
- スライスの番号と数（`<k> / <m>`）。最後のスライスかどうか
- 行カバレッジの基準（80%。PRD に別の値があればその値）

phase-implementer は `.claude/commands/prp-implement.md` と `tdd-workflow` skill の手順で、そのスライスのタスクだけを、テストを先に書いて実装する。タスクが 1 つ終わるたびにチェックポイント（作業ツリーの tree）を取ってレポートに書き、レポートのそのスライスの節を書く。最後のスライスなら PRD の Status を `complete` にして計画を `plans/completed/` に移し、それ以外なら計画の「スライス」の表のその行だけを `complete` にする。ここでの `complete` は「実装が終わった」の意味で、マージは「完了」・PR の列で表す。commit・push はしない。

チェックポイントは commit ではなく、一時的な index で取った tree である。タスクごとに commit すると、この repo では `security-trigger` の hook がほとんどの commit を止める（トークン・秘密・ダウンロードなどの語に当たるため）。tree なら hook に触れずに、タスクごとの差分（`git diff <前のタスクの tree> <そのタスクの tree>`）をレビュー役と人が読め、タスクの単位で戻せる（`git restore --source=<tree> --worktree -- .`。後から足したファイルは消えないので、`git status` で確かめて消す）。

完了の通知を受けたら、報告をうのみにせず、メインのセッションで次を確かめる。本番コードの大きさの測定とレポートの必須項目の確認は、SKILL.md の「役割と model」の軽量の agent に任せ、要約だけを受け取ってよい。

- 報告が「停止」なら、理由・止まったタスク・失敗の出力をユーザーに示して止める。計画が誤っていた場合は、直してから GATE 1 をやり直す。
- `git status` と `git diff --stat` で、計画のそのスライスのタスクの「Files to Change」とそのテスト、計画・レポート・PRD のほかに変わったファイルがないこと。
- 本番コードの大きさ（[slices.md](slices.md) の測り方）。上限を大きく（1.5 倍以上）超えていれば、GATE 2 で示す。
- 計画の Validation Commands のうちテストを、メインのセッションで 1 回実行して通ること。
- レポートにそのスライスの節とタスクごとのチェックポイントがあること。最後のスライスなら、計画が `completed/` に移り、PRD の Status が `complete` であること。それ以外なら、計画が `plans/` に残り、「スライス」の表のその行が `complete` で、PRD の Status が `in-progress` のままであること。
