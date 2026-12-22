# サンプル（仮の PRD）

| 項目 | 内容 |
|---|---|
| ドキュメント | PRD（実装ロードマップ） |
| 作成日 | 2026-11-24 |
| 状態 | 仮。`/dev-workflow` の対象を置くための見本で、実際の要件ではない |

## この文書の位置付け

- この雛形から作るリポジトリで、本物の PRD（`/prp-prd` で作る）に置き換えるまでの仮の PRD である。置き換えたら本書は消す。
- `/dev-workflow`（Codex は `$dev-workflow`）が読む形を示す。特に [Implementation Phases](#implementation-phases) の表の列（Status・Parallel・Depends・PRP Plan・担当・開始・完了・PR）と、[Phase Details](#phase-details) の Goal・Scope・対象の要件・Success signal が必要である。
- 要件・設計を別の文書に置いて凍結する場合は、本書に写さず ID で参照し、凍結後の変更は「[凍結後の変更](#凍結後の変更)」に書く。

---

## Problem Statement

TBD。本物の PRD で、だれのどんな問題を、解かないと何が困るかを書く。

## Evidence

- 仮説 - 本物の PRD で裏付けを書く

## Proposed Solution

TBD。

## Key Hypothesis

TBD。

## What We're NOT Building

- TBD

## Success Metrics

| Metric | Target | How Measured |
|--------|--------|--------------|
| TBD | TBD | TBD |

## Open Questions

- [ ] 本物の PRD に置き換える

---

## Implementation Phases

<!--
  STATUS: pending | in-progress | complete
  PARALLEL: phases that can run concurrently (e.g., "with 3" or "-")
  DEPENDS: phases that must complete first (e.g., "1, 2" or "-")
  PRP: link to generated plan file once created
  担当・開始・完了・PR: /dev-workflow が書く。開始は着手の日、完了は PR のマージ日、PR は番号かリンク
-->

| # | Phase | Description | Status | Parallel | Depends | PRP Plan | 担当 | 開始 | 完了 | PR |
|---|-------|-------------|--------|----------|---------|----------|------|------|------|----|
| 1 | 土台（仮） | 骨組み・テスト・CI | pending | - | - | - | - | - | - | - |
| 2 | 機能 A（仮） | 最初の機能 | pending | with 3 | 1 | - | - | - | - | - |
| 3 | 機能 B（仮） | 2 つ目の機能 | pending | with 2 | 1 | - | - | - | - | - |

### Phase Details

各フェーズの完了の条件は、共通して「対象の要件の受入基準に対応するテストが CI で通る」「行カバレッジ 80% 以上」である。

**Phase 1: 土台（仮）**

- **Goal**: 以後のすべての PR が同じ検査を通るようにする
- **Scope**: TBD
- **対象の要件**: TBD
- **Success signal**: TBD

**Phase 2: 機能 A（仮）**

- **Goal**: TBD
- **Scope**: TBD
- **対象の要件**: TBD
- **Success signal**: TBD

**Phase 3: 機能 B（仮）**

- **Goal**: TBD
- **Scope**: TBD
- **対象の要件**: TBD
- **Success signal**: TBD

### Parallelism Notes

Phase 2 と 3 は Phase 1 だけに依存するため、並行して進められる（`/dev-workflow` はリモートのブランチ `feat/phase-<n>` で重複の着手を防ぐ）。

---

## Decisions Log

| Decision | Choice | Alternatives | Rationale |
|----------|--------|--------------|-----------|
| TBD | TBD | TBD | TBD |

---

## 凍結後の変更

なし。

---

*Status: DRAFT - 仮の PRD*
