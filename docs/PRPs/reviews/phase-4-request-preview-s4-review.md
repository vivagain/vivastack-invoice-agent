# レビュー記録: Phase 4 依頼からプレビューまで（phase 4）

- 計画: `docs/PRPs/plans/phase-4-request-preview.plan.md`
- レポート: `docs/PRPs/reports/phase-4-request-preview-report.md`
- ブランチ: `feat/phase-4-s4`
- スライス: 4 / 7

## 1 回目（2026-12-24）

- 対象: 未 commit の全変更（13 ファイル、本番コード 749 行・7 ファイル）。タスクごとのチェックポイントはレポートのスライス 4 の節（サンドボックス制約により未取得）
- レビュー役: `code-reviewer`（flash）、`typescript-reviewer`（flash）、`security-reviewer`（pro）
- 件数: CRITICAL 0 / HIGH 2 / MEDIUM 4 / LOW 6
- 修正前: `86f12791adfff1379d6e8929015eb39e38b0a229`

| ID | 重大度 | 場所 | 指摘 | 修正案 | 判断 | 状態 | 対応 |
|---|---|---|---|---|---|---|---|
| R1-1 | HIGH | `app/src/domain/invoice-request.ts:56-59,107-109` | （security）`ZERO_WIDTH_RE` が bidi/不可視/ASCII 制御文字を見逃し、`CANDIDATE_RE` の `.pdf` 分岐が直後の `_`/`-`/英数字/`/`/`\` で切れるため、不正ファイル名が正当な `explicit_files` として通過する | 不可視/bidi/制御文字検出を NFKC 前に拡張し、`CANDIDATE_RE` の `.pdf` 分岐を `[A-Za-z0-9_./\\-]*\.pdf[A-Za-z0-9_./\\-]*`、第 2 分岐も `[A-Za-z]+` / `[A-Za-z0-9_-]+` に揃えて `STRICT_FILENAME_RE` で拒否する | 直す | fixed | `app/src/domain/invoice-request.ts`: NFKC 前に不可視/bidi/制御文字（`\t`,`\n`,`\r` 除く）を検出し `invalid_filename` 化、`CANDIDATE_RE` の `.pdf` 派生捕捉と第 2 分岐を拡張 |
| R1-2 | HIGH | `app/src/domain/preview-formatter.ts:110-130,204-216` | （security）3,000 文字 / 50 ブロック上限超過時に宛先・ファイル・警告・本文が通知なく欠落したまま「承認して送信」ボタンが表示される。`sanitizeList` も 11 件目以降を件数表示なしで破棄する | プレビューが上限超過で欠落する場合は `approve_invoice` ボタンを出さずフェイルクローズ案内に切り替え、`To:`/`CC:` は要素単位で折り返し、`sanitizeList` に `…他 N 件` を付与する | 直す | fixed | `app/src/domain/preview-formatter.ts`: 上限超過欠落時はボタンなしの分割依頼案内へ切替、`To:`/`CC:` 要素単位折り返し、`sanitizeList` 末尾に `…他 N 件` を追加 |
| R1-3 | MEDIUM | `app/src/domain/preview-formatter.ts:86-100,172-174,194,199,202` | （security）`escapeMrkdwn` が bidi/制御文字を除去せず、コードブロック内の ```` ``` ```` 脱出・インラインコード内の `` ` ``/改行、および `requestedBy`/`shareExpiresAt`/`lastSentAtJst`/`previewEstimatedExpiresAt` が未防御。`sanitizeDriveUrl` も `port === ''`・制御文字・`p.href` + `&` エスケープが未適用 | Slack サニタイザで bidi/制御文字除去とコードブロック/インラインコード無害化を行い、日付・`requestedBy` を検証/エスケープし、`sanitizeDriveUrl` で `port === ''`・制御文字禁止・`p.href` 返却と `&` エスケープを行う | 直す | fixed | `app/src/domain/preview-formatter.ts`: `escapeMrkdwn` 制御文字除去・コード/インラインコード無害化・`requestedBy` と日付検証/エスケープ・`sanitizeDriveUrl` 厳格化を実装 |
| R1-4 | MEDIUM | `app/src/domain/customer-matcher.ts:62-77` | （typescript, code）同一 `customerId` が 2 行以上ある場合、`finalizeMatchedRow` で `matches.length > 1` が先に `ambiguous` を返し `duplicate_id` に到達しない（特に `matchCustomerById`） | `matches.length > 1` のとき全行の正規化 `customerId` が単一値なら `duplicate_id` を返すよう修正しテストを追加する | 直す | fixed | `app/src/domain/customer-matcher.ts`: `finalizeMatchedRow` で `matches.length > 1` かつ全行正規化 `customerId` が単一非空なら `duplicate_id` を返すよう修正・テスト追加 |
| R1-5 | MEDIUM | `app/src/domain/customer-matcher.ts:116-124` | （code）`checkCustomerConflict` が `textCustomerQuery === null` のみで未指定判定しており、空文字 `""` や空白のみのときに `true`（取引先食い違い）と誤判定する | `textCustomerQuery === null \|\| textCustomerQuery.trim() === ''` で `false` を返すよう修正しテストを追加する | 直す | fixed | `app/src/domain/customer-matcher.ts`: `checkCustomerConflict` で `textCustomerQuery === null \|\| textCustomerQuery.trim() === ''` 時に `false` を返すよう修正・テスト追加 |
| R1-6 | MEDIUM | `app/prompts/extract-invoice-request.yaml:10,15-23,61-69` | （code, security）Few-shot Example 1 が `systemInstruction`・Example 7 と矛盾し `targetYear: 2026` を出力している。また拒否/キャンセル・指示上書き試行の `unknown` 例がない | Example 1 の `targetYear` を `null` に統一し、拒否/キャンセルおよび指示上書き試行を `unknown` とする Few-shot 例を追加する（計 10 例） | 直す | fixed | `app/prompts/extract-invoice-request.yaml`: Example 1 の `targetYear` を `null` に統一し、拒否/キャンセル・指示上書き試行の `unknown` 例 2 件を追加（計 10 例） |
| R1-7 | LOW | `app/src/domain/customer-matcher.ts:75-78,103-111` | （security）空 `customerId` の行が通過し、`matchCustomerById`/`duplicate_id` で NFKC 正規化が未適用 | `finalizeMatchedRow` で空 `customerId` を拒否し、ID 比較にも `.normalize('NFKC').trim().toLowerCase()` を適用する | 直す | fixed | `app/src/domain/customer-matcher.ts`: `finalizeMatchedRow` で空 `customerId` 行を拒否し、`matchCustomerById`・`duplicate_id`・`checkCustomerConflict` に NFKC 正規化を適用 |
| R1-8 | LOW | `app/src/domain/drive-matcher.ts:96-103` | （security）`matchDriveFiles` 直接呼出時に重複 `explicit_files` が重複排除されない | `matched` 構築時に `fileId` で重複除去する | 直す | fixed | `app/src/domain/drive-matcher.ts`: `explicit_files` の `matched` 構築時に `fileId` による重複除去を追加 |
| R1-9 | LOW | `app/src/domain/preview-formatter.ts:183,256` | （typescript）`buildClarificationMessage` に `as` キャストが残っており、`buildPreviewMessage` で `contactName.trim()` が未適用 | `buildClarificationMessage` を `switch (input.kind)` + `never` 網羅チェックに変更し、`buildPreviewMessage` でも `contactName.trim()` を使う | 直す | fixed | `app/src/domain/preview-formatter.ts`: `buildClarificationMessage` を `switch` + `never` 網羅で `as` 排除、`buildPreviewMessage` で `contactName.trim()` を適用 |
| R1-10 | LOW | `docs/PRPs/reports/phase-4-request-preview-report.md:322,363-367` | （code, security）`app/.dockerignore` に `!prompts/**` 追記済みかつ親セッションで `docker build` 確認済みである点とレポート記述が食い違っている | レポートの「変更したファイル」・Validation Commands・逸脱欄を実態に合わせて更新する | 直す | fixed | `docs/PRPs/reports/phase-4-request-preview-report.md`: `.dockerignore` 更新と親セッション `docker build` PASS を反映し、1 回目レビュー修正節を追記 |
| R1-11 | LOW | `app/src/domain/invoice-request.ts:64-69`, `app/tests/domain/*.test.ts` | （typescript）`previousYearMonth` の入力形式前提と一部ドメインテスト分岐（同一ファイル名重複、空文字クエリ、`explicit_files` 無効形式、`compareFiles` tie-breaker、`sanitizeDriveUrl` 例外）が未網羅 | `previousYearMonth` の JSDoc に形式前提を明記し、未網羅の単体テストケースを追加する | 直す | fixed | `app/src/domain/invoice-request.ts`・`app/tests/domain/*.test.ts`: `previousYearMonth` JSDoc に `YYYY-MM` 前提を明記し、全未網羅分岐の単体テストを追加 |
| R1-12 | LOW | `app/src/domain/invoice-request.ts:58-59,108` | （security）NFKC 異体字の正規化通過・Unicode ダッシュ付き拡張子なしの素通り・直接呼出時 O(n²) | スライス 4 では `resolveRequestTarget` 1,000 字上限で実害なし。必要時に R1-1 とあわせて Unicode ダッシュ対応を検討 | | open | |

## 2 回目（2026-12-24）

- 対象: 1 回目の後の修正の差分（`git diff 86f12791adfff1379d6e8929015eb39e38b0a229 e461135f9e2dac0eaddbb717f5b0cb6305a2d0d0`）と、1 回目の指摘（`R1-1`〜`R1-11`）
- レビュー役: `security-reviewer`（pro）、`typescript-reviewer`（flash）、`code-reviewer`（flash）
- 結果: 1 回目の担当指摘（`R1-1`〜`R1-11`）はすべて `resolved` を確認。新規指摘は CRITICAL 0 / HIGH 0 / MEDIUM 1 / LOW 4。

| ID | 重大度 | 場所 | 指摘 | 修正案 | 判断 | 状態 | 対応 |
|---|---|---|---|---|---|---|---|
| R2-1 | MEDIUM | `app/src/domain/invoice-request.ts:56-79`, `app/src/domain/preview-formatter.ts:15-34` | （security）UTF-16 `charCodeAt` の手動範囲判定のため、Unicode `\p{Cf}` の残り 141 文字（`U+E0001..U+E007F` 等）と異体字セレクタ（`U+FE00..U+FE0F`, `U+E0100..U+E01EF`）がすり抜ける | コードポイント単位の `\p{Cf}` / `\p{Cc}`（`\t`/`\n` 除外）＋異体字セレクタ検出へ統一する | 直さない：主要な不可視/bidi/制御文字は R1-1・R1-3 で対策済みであり、承認者がプレビューを目視確認する前提のため本スライスでは残す（スライス 5 の `gemini.ts` サニタイズと併せて対応検討、PR 本文に引き継ぎ） | open | |
| R2-2 | LOW | `app/src/domain/preview-formatter.ts:242,245,247,269,272,275,280` | （security）単一行表示項目が `\n` を許す `escapeMrkdwn` を使用している | 単一行項目用の `escapeSingleLineMrkdwn` を導入する | | open | |
| R2-3 | LOW | `app/src/domain/preview-formatter.ts:184-204,283,371-375` | （security）`email.body` 合計が 3,000 字超のときコードフェンス途中で `section` が分割される | 分割時にフェンスを閉じ再開始するかフェイルクローズにする | | open | |
| R2-4 | LOW | `app/src/domain/invoice-request.ts:60,81-82` | （security）`.pdf` 後続に `%`/`+` や単独 `\r` がある場合の抜け | 単独 `\r` の扱い統一と後続文字集合の見直しを検討する | | open | |
| R2-5 | LOW | `docs/PRPs/reports/phase-4-request-preview-report.md:304` | （code）概要の `Few-shot 8 例` が `R1-6` 後の実数（10 例）と不一致 | `Few-shot 10 例` に更新する | 直す | fixed | レポート概要を `Few-shot 10 例` に更新 |
