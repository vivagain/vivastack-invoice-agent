# レビュー記録: 依頼からプレビューまで（phase 4）スライス 7

- 計画: docs/PRPs/plans/completed/phase-4-request-preview.plan.md
- レポート: docs/PRPs/reports/phase-4-request-preview-report.md
- ブランチ: feat/phase-4-s7
- スライス: 7 / 7

## 1 回目（2026-12-24）

- 対象: 未 commit の変更のうち、コードと設定の部分（評価・プロンプト・Slack の manifest）。`dev` の受入はまだ行っていない
- レビュー役: code-reviewer（sonnet）、typescript-reviewer（sonnet）、security-reviewer（sonnet）
- 件数: CRITICAL 0 / HIGH 0 / MEDIUM 5 / LOW 6（重複をまとめた後）
- 修正前: `02f4dd132778013722c13953c4bc4919981776d9`

| ID | 重大度 | 場所 | 指摘 | 修正案 | 判断 | 状態 | 対応 |
|---|---|---|---|---|---|---|---|
| R1-1 | MEDIUM | `app/src/domain/invoice-request.ts`（年の補完） | （security）「昨年の3月」「前年」「一昨年」などで、モデルが `targetYear` を null にすると、黙って別の年の請求書を探す | 年を表す言葉が本文にあるのに `targetYear` が null なら、コードで聞き返す | 直す | fixed | `invoice-request.ts`：年を表す言葉があり `targetYear` が null なら `relative_year_unresolved` で聞き返す（整形・`prepare-service` に結線、テスト追加） |
| R1-2 | MEDIUM | `app/src/domain/invoice-request.ts`（年の補完） | （security・code）「来月分」が 1 年前の月になる（10 月の依頼で前年の 11 月） | 「来月」「再来月」などを検出して聞き返す | 直す | fixed | `invoice-request.ts`：来月・翌月（再来月を含む）で `relative_month_unresolved` で聞き返す（結線・テスト追加） |
| R1-3 | MEDIUM | `app/evals/extract-invoice-request.yaml` | （code）プロンプトに足した「今月」「今年」の規則を、評価が押さえていない | ケースを足す。件数は PRD の上限の 30 件に収める | 直す | fixed | `extract-invoice-request.yaml`：02 を「今月分」、05 を「今年の12月分」に置換（30 件のまま。実 Gemini は未実行） |
| R1-4 | MEDIUM | `app/evals/extract-invoice-request.yaml` の判定 | （typescript）`expected` の書き漏れが TypeError になり、理由が出ない | 最初に確かめて、理由つきの不合格にする | 直す | fixed | `extract-invoice-request.yaml`：`expected` がオブジェクトでなければ理由つきの不合格 |
| R1-5 | MEDIUM | `app/tests/evals/extractor-provider.test.ts:186` | （typescript）「壊れた抽出器を保持しない」テストが 1 回しか呼ばず、何も確かめていない | 2 回呼んで、作り直すことを確かめる | 直す | fixed | `extractor-provider.test.ts`：2 回呼び、生成が 2 回・失敗を保持しないことと、直った後の成功を確かめる |
| R1-6 | LOW | `app/evals/extractor-provider.ts:136` | （typescript）抽出器の生成の失敗で、例外名が残らない | 同じ安全な整形を通す | 直す | fixed | `extractor-provider.ts`：生成の失敗にも安全な例外名を付ける（テスト追加） |
| R1-7 | LOW | `app/tests/evals/extractor-provider.test.ts:79` | （typescript）1 件だけ `.then` で書いている | `await` にそろえる | 直す | fixed | `extractor-provider.test.ts`：`.then` を `await` に変更 |
| R1-8 | LOW | `app/tests/evals/extractor-provider.test.ts:222` | （typescript）本番のプロンプトの文言に結合している | 日付と依頼文だけを確かめるか、意図を注記する | 直す | fixed | `extractor-provider.test.ts`：プロンプトの文言への結合を外し、日付と依頼文だけを確かめる |
| R1-9 | LOW | レポートの実行コマンド | （security）途中で落ちると一時ディレクトリが残る。`export` したキーは後のコマンドからも見える | `trap` を足し、キーは 1 つのコマンドだけに渡す | 直す（文書なのでメインが直す） | fixed | レポートのコマンドに `trap` と先の取得を足し、キーを `eval` の 1 コマンドだけに渡す形にした |
| R1-10 | LOW | `app/src/services/prepare-service.ts:534` | （security）モデルが本文の取引先を取りこぼすと、ファイル名の取引先で進む | 追加の対策は任意 | 直さない：プレビューに取引先・宛先が必ず出て、承認者が確かめる。評価の 21・22 番でも確かめている | open | |
| R1-11 | LOW | `app/tests/domain/invoice-request.test.ts` | （code）1 月に「先月」と依頼する結合のテストがない | ドメインのテストに足す | 直さない：モデルの出力（12 月・年なし）は評価の 6 番、その後段は TC-FR-03-02 のテストが、同じ値で確かめている | open | |

## 2 回目（2026-12-24）

- 対象: 1 回目の後の修正の差分（`git diff 02f4dd132778013722c13953c4bc4919981776d9 fc190f07466d5c3d49445c3d55e7a5c3fa1a9d02`）と、1 回目の `open` の指摘
- 差分には、phase-implementer の修正の後にメインが足した分を含む（「翌年」「翌々月」「次月」の追加、年月がはっきりした依頼を止めない条件、案内文の短縮）
- レビュー役: code-reviewer（sonnet）、typescript-reviewer（sonnet）、security-reviewer（sonnet）
- 件数: CRITICAL 0 / HIGH 0 / MEDIUM 1 / LOW 4
- 結果: R1-1〜R1-9 は、どれも解決を確認した

| ID | 重大度 | 場所 | 指摘 | 修正案 | 判断 | 状態 | 対応 |
|---|---|---|---|---|---|---|---|
| R2-1 | MEDIUM | `app/src/domain/invoice-request.ts`（相対的な月の検出） | （code・typescript）「来月末までに10月分を」のように、月が書いてあっても聞き返す | 数字の月があれば検出を飛ばすか、許容するならコメントとテストに残す | 直さない：取り違えより聞き返しを選ぶ。数字の月で飛ばすと、12 月に頼んだ「来月（1月）分」が黙って当年の 1 月になる。年を書けば進める。意図をコメントとテストに残した | fixed | コメントと「failing closed」のテストを足した（メイン） |
| R2-2 | LOW | 同上 | （security）「きょねん」「らいげつ」などのひらがなが漏れる | 語を足す | 直す | fixed | ひらがなの読みを足し、テストに加えた（メイン） |
| R2-3 | LOW | `app/tests/domain/invoice-request.test.ts` | （typescript）テスト名にレビューの ID が入っている | ID を外す | 直す | fixed | 外した（メイン） |
| R2-4 | LOW | `app/src/domain/invoice-request.ts` | （security）モデルが返した年と「昨年」などの語のずれは見ていない | 語から年を計算して照合する | 直さない：プレビューに対象月が出て承認者が確かめる。評価の 5・30 番で「今年」「去年」の年を確かめている | open | |
| R2-5 | LOW | `app/src/domain/preview-formatter.ts` | （security）案内文の例が「2026年10月」に固定 | 実行日から作る | 直さない：書き方の例で、年が過ぎても意味は変わらない | open | |

- CRITICAL・HIGH の `open` は 0 件なので、コードと設定の部分のレビューを終わる。`dev` の受入で直しが出たら、次の回として続ける

## 3 回目（2026-12-24、受入で見つかったもの）

- 対象: 2 回目の後の修正（R2-1〜R2-3）と、受入で見つけた表示の修正
- レビュー役: 呼んでいない。固定の語の追加・コメント・案内の表示だけで、認証・秘密の値・外部 API に触れず、送付対象は聞き返す側にしか変わらない。メインが差分とテストで確かめた
- 件数: CRITICAL 0 / HIGH 0 / MEDIUM 0 / LOW 1

| ID | 重大度 | 場所 | 指摘 | 修正案 | 判断 | 状態 | 対応 |
|---|---|---|---|---|---|---|---|
| R3-1 | LOW | `app/src/domain/invoice-request.ts`（`formatExpectedFilenameFormat`） | 先頭が 1 つだけのとき、案内が `{VS}{YY}-…` となり、波かっこも書くように見える | 1 つなら `VS{YY}-…` と出す | 直す | fixed | テストを先に足して直した（メイン） |
