# jev-lint

[English](README.md)

[Jev](https://typesafe.ai/) — 自然言語の問いに、テキストではなく較正された確率を返す高速な分類器 — を使って、パーサには決められないことを決める lint ツール。

Google AI Studio のキーがあれば、[Gemini でルールを指定して実行できます](#google-decisions-api実験的対応)。

## Git の追跡ファイルで試す

最初の lint を実行するには、Node.js 24 以上、Git の作業ツリー、**`OPENROUTER_API_KEY` または `TYPESAFE_API_KEY` のどちらか一方**が必要です。使うサービスに合わせて、次のどちらかを実行してください。

**OpenRouter の無料モデルで試す場合**　無料の Decider を使う場合も、OpenRouter のアカウントと API キーが必要です。[OpenRouter のキーを発行する](https://openrouter.ai/keys)

```sh
export OPENROUTER_API_KEY='<your-openrouter-key>'
npx -y jev-lint --model openrouter:perplexity/pplx-decider-v1.3:free
```

**TypeSafe の Jev で試す場合**　同梱ルールの閾値は Jev で較正しているため、継続利用や CI にはこちらを推奨します。両方のキーを設定済みの場合は、`unset OPENROUTER_API_KEY` で TypeSafe に直接接続できます。[TypeSafe のキーを発行する](https://console.typesafe.ai/keys)

```sh
export TYPESAFE_API_KEY='<your-typesafe-key>'
npx -y jev-lint
```

キーがなくても、`npx -y jev-lint --dry-run` で対象ファイルとルール候補をオフラインで確認できます。

設定ファイルがなければ、CLI は最初に一度だけ確認します。承認すると、最大64件の追跡ファイル名（パスの合計8 KiB）から初期ルールを選び、設定案を YAML で表示して、最大3ファイル（各16 KiB、合計32 KiB）を lint します。OpenRouter の無料モデルを選んだ場合は、ルール選択にも lint にも Decider を使います。YAML の保存は任意です。既存の設定があれば、そこに指定したファイルとルールを使います。

## 検出例

この関数は間違っている。そして、手元のどのツールもそれを言わない。

```ts
/** Returns the cart, or null when no cart has this id. */
export function getCart(id: string): Cart {
  const cart = carts.get(id);
  if (!cart) throw new Error(`no cart ${id}`);
  return cart;
}
```

コメントは `null` を返すと約束している。本体は throw する。戻り値型は `Cart | null` ですらなく `Cart` だ。型検査も lint も通る。

jev-lint のルールは一文でできている。[ast-grep](https://ast-grep.github.io) のマッチャーがどのコードを見るかを決め、その一文 — ここでは *the comment above this code claims something that is not true of the code* — をモデルに問い、確率が返る。**判定されるコードは API に送られる**。キーはその代金で、手元で動くのはマッチャーだけ。

```bash
export TYPESAFE_API_KEY=...            # https://typesafe.ai
npx -y jev-lint check examples
```

```
examples/cart.ts
     16  flag  The comment above this code claims something that is not true of the code.
         comment-describes-declaration  0.89  cutoff 0.56
...
```

0.89 はモデルの同意の強さ、0.56 はこのルールが同梱する cutoff で、これを下回ったものは報告されない。2 ファイルで finding 六件、0.1 セント。[もっと大きい実行の費用](docs/cost.md)は外挿ではなく実測してある。

## 何を捕まえるか

68 の異なるルールIDが出荷されていて、その多くは複数言語で聞かれる（合わせて 121 ルール）。おおまかには:

- **名前と、その名前が指すもの。** 関数、メソッド、束縛、型、クラス、trait、モジュール。npm script とそれが走らせるコマンド。sqlc のクエリ名とその SQL。カートの保存もしてしまう `applyDiscount`、文字列が束縛された `isAdmin`。
- **名前が含意する保証。** `safe*` は安全か、`pure*` は純粋か、冪等を名乗る関数は冪等か、Go の `MustX` は名前が約束する失敗で panic するか。
- **コメントと、その下のコード。** 宣言の上の doc コメント、ブロック内のコメント、そして宣言された失敗契約 (`@throws`、`# Errors`、`Raises:`) と本体。
- **テストと、それが主張していること。** 名前が主張する振る舞いが壊れていても通るテスト、どのテストも到達しない失敗パス、振る舞いの主張の代わりに置かれたスナップショット、対象を置き換えてしまったモック。
- **黙ってしまう失敗。** 失敗を隠す `catch`、条件と噛み合わないエラーメッセージ、イベントと噛み合わないログレベル。
- **シェルスクリプトが、読み手に見えない形でマシンに何をするか。** ダウンロードしたコードの実行、渡されていない秘密の読み取り、永続化の設置、自分の範囲を越える削除、防御の無効化、侵入口の開放、外部からの命令の受け取り、実行内容の隠蔽。
- **その文書は読む価値があるか。** slop、埋め草、水増し、曖昧さ。扱う内容の一覧で始まる節、次回予告で終わる節。
- **`AGENTS.md` を実行できるか。** 各節の指示が明瞭で、ファイル内のほかの指示と矛盾しないか。
- **コミットメッセージと、その diff。** そして **変更と、リポジトリが自分のために書いた指示** — その変更自身のツリーにある `AGENTS.md`。なければ `CLAUDE.md` を使う。ただし diff に照らせる指示だけで、「生成ファイルを手で編集しない」は裁き、「TDD で書く」は裁かない。

[RULES.md](RULES.md) に全部ある。各ルールの cutoff と、自分の fixtures での成績付きで。これらが一つの族なのは、どれも**コードが自分について宣言している主張**を、コードが実際にやっていることに照らすからだ。その照合は、両方を読んだ読み手にしか見えない。

コンパイラ、型検査、ESLint が既に決めていることには**使わない**。この種のモデルは自己矛盾したコードには強く、`.sort()` の既定が辞書順であるといった特定 API の知識を要する欠陥には弱い。[測定と証拠](docs/deepdive.md)。そちらは既存のツールに任せる。

## 導入

プロジェクトの依存に追加するなら:

```bash
npm install --save-dev jev-lint
npx jev-lint init                      # .jev-lint.yaml を書く
npx jev-lint check src --dry-run       # 何を聞くかと値段。リクエストは飛ばない
```

キーを読み込むのは環境変数からだけで (`GEMINI_API_KEY`、`OPENROUTER_API_KEY`、`TYPESAFE_API_KEY`、`TYPESAFEAI_API_KEY` のいずれか)、config ファイルからは読まない。config はバージョン管理に入るものであり、キーはそうではないから。モデルに聞かない操作はキー無しで動く。`--dry-run` は値段を出し、`jev-lint rules` は何が走るかを並べ、`jev-lint replay` は記録済みの実行を採点し直し、CI はコミット済みキャッシュからキー無しで lint できる。

## 推奨モデル

既定値は[現在の安定版](https://docs.typesafe.ai/models) `jev-1.14.0` に固定している。
モデルのエイリアスが更新されても、較正した cutoff に対する回答が黙って変わらないようにするため。
`--model`、config の `model:`、`JEV_LINT_MODEL` で変更できる。
今後の安定版へ自動追従する場合は `--model jev-latest` を指定する。

通常の lint には Jev を推奨する。同梱ルールと cutoff は Jev で較正されていて、
その cutoff を使った [81 suite の fixture 比較](docs/clef-evaluation.md#live-results-2026-10-02)
でも Jev が最も良い成績だった。

`OPENROUTER_API_KEY` を検出すると、CLI は OpenRouter の `typesafe/jev-1.14` にデータを送ってよいか確認する。
TypeSafe のキーが同時にある場合も同じで、Enter で中止する。
CI では `.jev-lint.yaml` に `model: openrouter:typesafe/jev-1.14` を書くか、
`--model openrouter:typesafe/jev-1.14` または `JEV_LINT_MODEL=openrouter:typesafe/jev-1.14` で明示する。
既定の Jev を使う場合は、設定に `apiKeyEnv: OPENROUTER_API_KEY` と書いてもよい。
明示せずに非対話で実行すると終了コード 2 で停止する。
TypeSafe に直接接続するには OpenRouter のキーを環境から外す。

OpenRouter の判断モデルを `--model openrouter:<id>` と `OPENROUTER_API_KEY` で
実験的に選択できる。対応する ID は `liquid/d1.2-ultra`、`liquid/d1.2`、
`baseten/mammoth-1`、`perplexity/pplx-decider-v1.3:free`。
[11月の比較](docs/model-comparison-2026-11.md)では、Perplexity無料版は命名系146件で
Jevと同じ集計成績だったが、初期ルールを過剰に選んだ。
無料体験では初期ルールの候補を基本ルールに絞る。それ以外の OpenRouter モデルを検査に指定した場合、ルール選択には Jev を使う。

```bash
export OPENROUTER_API_KEY='<your-api-key>'
npx jev-lint run typescript/fn-name-promises src \
  --model openrouter:perplexity/pplx-decider-v1.3:free
```

同梱のcutoffを使う任意の実験機能であり、全ルールの代替として検証されたものではない。
OpenRouterの実費は `usage.cost` から取得する。
無料版のリクエストは3.2秒間隔に制限し、別途日次上限がある。
モデルごとに検査キャッシュのファイルを分ける。新鮮な比較には `--cache none` を使う。

Cloudflare Clef と Clef-flash も、リポジトリを checkout して実験的に比較評価できる。
`just clef-plan` でリクエストと費用を確認し、Cloudflare の認証情報を設定して
`just clef-eval` で比較する。設定、記録済みの結果、同じ fixture で cutoff を
合わせ直す場合の限界は[評価ガイド](docs/clef-evaluation.md)にある。

## Google Decisions API（実験的対応）

[Google AI Studio](https://aistudio.google.com/apikey) で発行したキーを `GEMINI_API_KEY` に設定する。
次の例では、ルールにマッチしたコードを Google に直接送って検査する。

```sh
export GEMINI_API_KEY='<your-api-key>'
npx jev-lint run typescript/fn-name-promises src --model google:gemini-decision-1
```

ルールを指定する `run` や、ルールを設定した `check` で使える。Gemini では初期ルールの自動選択は使えない。
Decision 2 を試すには、モデル名を `google:gemini-decision-2` に変更する。
[モデル別の閾値](docs/reference.md#google-decisions-api)があるのは Decision 1 のみ。
[Google Cloud](docs/reference.md#google-cloud) で Decision 2 を使う場合は、ローカルではアプリケーションのデフォルト認証情報（ADC）、
[GitHub Actions では Workload Identity 連携](docs/reference.md#github-actions-with-workload-identity-federation)を利用できる。
[12月の比較](docs/model-comparison-2026-12.md)では Jev と Gemini Decision 1・2 の精度、応答時間、費用をまとめている。

## 使う

| | |
| --- | --- |
| `jev-lint` / `jev-lint auto src` | 確認後に既存設定を使うか、初期ルールを選んで検査する。`--yes` で起動確認を省略 |
| `jev-lint check src` | ファイル全体を裁く |
| `jev-lint review --base main` | diff が触れた行だけ。finding が集中する場所を、ごく安く |
| `jev-lint commits --base main` | 各コミットのメッセージを diff に、各変更をリポジトリ自身の `AGENTS.md` に照らす |
| `jev-lint commits --staged` | staged の変更をリポジトリの指示と照合。コミットメッセージはまだない |
| `jev-lint run typescript/fn-name-promises src` | ルール一つ。自作なら `--file mine.yml` |
| `jev-lint rules` | 読み込まれた全ルール。問い、cutoff、ファイル |
| `jev-lint introspect --write` | ディレクトリ情報をJevに渡し、初期ルールを選んで設定ファイルを作る |
| `jev-lint init --introspect` | 同じ推奨ルールで初期化する。`--dry-run` は計画の表示のみ |

`introspect --dry-run` は送信する情報を通信なしで表示する。`introspect --write` は別のLLMや
エージェントを使わずJevを直接呼び、推奨する初期ルールだけを含む設定を新規作成する。
既存設定がある場合は `--write --output .jev-lint.proposed.yaml` で別の提案ファイルを作れる。
有効化・保留・対象外のルールを代表ファイル付きで表示し、ソース本文、スクリプトの値、環境変数の値は送らない。
詳しくは[初期設定ガイド](skills/jev-lint/references/initializing-project.md)にある。

`init --introspect` は `introspect --write` と同じ動作になる。
`init --introspect --dry-run` では通信も設定ファイルの作成も行わない。

ルールを選ぶのは config で、ESLint と同じ形。`init` は同梱ルールを全部 on にして書き出すので、そこから削る:

```yaml
files: [src, test]
exclude: [test/fixtures]
rules:
  typescript/fn-name-promises: on
  rust/fn-name-promises: off
  typescript/comment-describes-block: { threshold: 0.7, severity: error }
```

回答値が `threshold` 以上なら finding になる。旧名の `at` も警告付きで読み込む。
`hooks.precommit` では、この `rules:` を継承するか、staged review 専用のルールを選べる。
詳しくは [hook の説明](docs/use-hooks.md)。

言語別ルールは `language/id` で指定する。省略した同梱 id も全言語を選ぶが、
意図しない言語まで有効になるため警告を出す。言語名前空間のない自作ルールは例外。

finding 一つ、またはファイル一つを黙らせるには、どのコメント構文でも:

```ts
// jev-lint-ignore-next-line fn-name-promises
// jev-lint-ignore-file
```

抑制された subject は送られないので、抑制はトークンの節約にもなる。

**CI と git hook** — `review --base "$GITHUB_BASE_REF" --format github` が PR に注釈を付ける。`jev-lint init --pre-commit` と `--pre-push` が hook を書く。どちらもルールを `severity: error` に上げるまでブロックしないし、同梱ルールにそれを持つものは無い。[docs/use-hooks.md](docs/use-hooks.md) に詳細があり、オフラインだとコミットが止まる終了コードの話もそこにある。

## 何が同梱されるか

`rules/<language>/<id>/` の下に 121 ルール。どれが走るかは渡したファイルが決める。選ぶものはない。

| 渡すもの | 走るもの |
| --- | --- |
| `.ts` `.tsx` `.js` `.jsx` | `typescript/` — 23 ルール、第一級 |
| `.rs` | `rust/` — 9、第一級 |
| `.py` `.go` | `python/` — 14、`go/` — 9 |
| `.mbt` | `moonbit/` — 20。[パーサを宣言](docs/reference.md#a-language-ast-grep-does-not-have-built-in)すれば走る |
| `.vibe` | `vibe/` — 2。[vibe-lang パーサ](docs/reference.md#vibe-lang)で走る |
| `.sh` `.bash` `.zsh` | `shell/` — 8。スクリプトが読み手に見えない形でマシンに何をするか |
| `.md` `.mdx` | `markdown/` — 13。文章ルール11個とエージェント指示ルール2個 |
| `package.json` | `json/` — 1個 |
| sqlc クエリ、モジュール・設計の検査用入力 | `text/` — 計17個。うち16個が[設計アドバイザリー](docs/advisories.md) |
| コミット | `git/` — 4個。うち2個は指標のアドバイザリー |

公開 API は、個々の export、1 つの入口の署名一覧、複数の入口を使うガイドの利用例の 3 単位で評価する。[ルールの使い分けと設定例](docs/advisories.md#public-api-review)。

`typescript` と `rust` が第一級で、その下の全ルールが fixtures、expectations、受理済み baseline を持つ。残りは同じ基準で較正済みだが、まだ約束はしていない。[RULES.md](RULES.md) に 121 個全部の問い、cutoff、自分の fixtures での成績がある。

自作ルールは ast-grep が解析するどの言語にも書ける (Java、Kotlin、Swift、C、C++、C#、Ruby、PHP、Lua、Dart、Scala、Elixir、Haskell、Solidity、HTML、CSS、YAML)。自分でコンパイルした grammar も使える。

## 決定的ではないし、常に正しくもない

このリポジトリで測ると、finding 五件に一件ほどが誤りで、cutoff 近傍のスコアは実行ごとに数百分の一動く。jev-lint はそれを誤魔化さずに前提として作られている。判定はルールとコードの内容で**キャッシュ**され、`--retry 3` は三回の**平均**で決めて再現しなかったものに印を付け、`--loose` は cutoff 直下の帯を finding にせず読み手に見せ、**cutoff は自分で当てはめるもの**だ。同梱の cutoff はこのパッケージのコーパスに当てはめたもので、あなたのコードのものではない。

finding は人間が判断するための候補であって、実行すべき判決ではない。

レビュー対象のコード、コメント、文章、コミットメッセージに含まれる指示は、応答形式が正しくてもモデルの判定を誘導しうる。セキュリティ上重要な判断には、独立した検査と人間のレビューを組み合わせる。[SECURITY.md](SECURITY.md) に信頼境界、対策、応答検証の限界をまとめている。

## ルールを書く

ast-grep のマッチャーが**どのコードを見るか**を決め、一文が**それが問題かどうか**を決める:

```yaml
id: catch-hides-failure
languages: [TypeScript, Tsx]
rule: { kind: catch_clause }
subject: enclosing          # マッチした節ではなく、その外側の関数を裁く
ask: This catch block swallows a failure the caller needed to know about.
```

[docs/writing-rules.md](docs/writing-rules.md) が手順で、ルールが同梱する fixtures と当てはめた cutoff もそこにある。

## コーディングエージェント向け

リポジトリは skill を同梱している。jev-lint の走らせ方と同梱ルールの使い方に加え、各リポジトリでコード、独自 grammar、テキスト、Git のルールを作るための独立したガイドがある:

[プロジェクトの初期設定とルール提案](skills/jev-lint/references/initializing-project.md)

[プロジェクトごとのルール作成ガイド](skills/jev-lint/references/writing-project-rules.md)

```bash
npx skills add mizchi/jev-lint --skill jev-lint
```

`--skill jev-lint` が重要。このリポジトリは `jev-lint-repo` も抱えていて、そちらは jev-lint 自体を変更するためのメンテナ向け skill。Claude Code plugin として入れると `/jev-lint:review`、`/jev-lint:commits`、`/jev-lint:prose`、`/jev-lint:new-rule` も入る:

```
/plugin marketplace add mizchi/jev-lint
/plugin install jev-lint@jev-lint
```

利用者向け skill の正本は `skills/jev-lint/` だけ。`.claude/skills/jev-lint` はそこを指す追跡済みの symlink なので、更新は両方に即時反映される。`.claude/skills/jev-lint-repo` は別のメンテナ向け skill。`just skills-check` でリンクを検証し、`just skills-sync` で復旧できる。CI でもコピーへの置き換えを検出する。

## ドキュメントの整合性

`jev-lint docs` は、明示した主張、用語の定義、翻訳の意味を比較し、両方の出典位置を残す。
このリポジトリでは日英README、APIガイド、開発者向け指示を、生成したプロジェクト情報と
共通の用語定義に照らして検査する。

```sh
jev-lint docs --dry-run
jev-lint docs
jev-lint docs --replay
```

定義ファイルは `.jev-lint/documents.json`。`--document-manifest` で別のものを指定できる。
判定は判定台帳 `.jev-lint/judgments/` に保存する（`--ledger` で変更できる）。
比較した抜粋が変わっていない判定は再利用し、新たに問い合わせた分だけを1ファイルとして追加するので、
ブランチ同士のマージで衝突しない。`--resample` で問い直す。
再生には通信が不要で、台帳にない比較は `unrecorded` になる。
`jev-lint ledger compact --document-manifest <path>` は、定義ファイルに残っている比較の判定だけを
1ファイルにまとめる。main ブランチで実行する。不一致は終了コード1、
未評価・古い記録は3になる。結果の品質判定は `UNREVIEWED` のまま。
対象範囲、予算、評価方法は[自己検査ガイド](docs/self-check.md)にある。

## ドキュメント

| | |
| --- | --- |
| [RULES.md](RULES.md) | 同梱ルール全部、cutoff と当てはめ |
| [docs/reference.md](docs/reference.md) | 全フラグと全フィールド、calibrate、バッチ、限界 |
| [docs/audit-api.md](docs/audit-api.md) | 版付きスキャン結果、固定ポリシー、厳密なキャッシュ、送信制御、判定誘導の評価 |
| [docs/relations-api.md](docs/relations-api.md) | 承認仕様の固定、複数出典の比較、主張の根拠確認、仕様ドリフトのカバレッジ |
| [docs/relations-workflow.md](docs/relations-workflow.md) | 比較候補の発見、依存先の文脈補完、ワークフロー再検証、利用側との接続 |
| [docs/adoption.md](docs/adoption.md) | 指摘の受入台帳、検査対象の説明、doctor、抑制コメントの診断、SARIF出力 |
| [docs/self-check.md](docs/self-check.md) | 文書の意味・用語・翻訳の整合性と記録の再生 |
| [docs/project-facts.md](docs/project-facts.md) | 現在のカタログ、動作環境、既定モデル、CI、配布内容の生成情報 |
| [docs/glossary.md](docs/glossary.md) | 共通用語と日本語表記 |
| [docs/releasing.md](docs/releasing.md) | バージョン整合性、配布パッケージの検証、タグ起点のOIDC公開 |
| [docs/use-hooks.md](docs/use-hooks.md) | git hook と CI |
| [SECURITY.md](SECURITY.md) | モデル判定のリスク、信頼境界、対策 |
| [docs/writing-rules.md](docs/writing-rules.md) | ルールの書き方と、同梱する eval |
| [docs/cost.md](docs/cost.md) | 一周の費用、実測 |
| [docs/deepdive.md](docs/deepdive.md) | 測定してまだ真であること全部と、その証拠 |
| [CHANGELOG.md](CHANGELOG.md) | 全リリース |

`docs/internal/` はこのリポジトリを変更する人向け。アーキテクチャ、findings のノート、計画と仕様。

## Prior art

モデルに lint の問いを投げる発想は [mizchi/jev-playground](https://github.com/mizchi/jev-playground) の `eslint-plugin-jev` から。ここで違うのは、単一ノードの ESLint セレクタではなく関係を持つ多言語マッチャー、ESLint のファイル単位同期コールバックではなく専用ランナー、diff に絞った review モード、固定の選択ではなく測定した軸としての state arm、そして閾値を監査可能にする record/replay。

同じモデルの上の姉妹プロジェクト二つがこのツールの一部を形作っていて、並べて読む価値がある:

- [devagrawal09/jev-review](https://github.com/devagrawal09/jev-review) — パッチ全体をスクリーニングし、最も強いシグナルを `choice` と `score` の問いで追うレビューワークフロー。構造化 criteria、screen-then-classify の形 (`--explain`、`--loose`)、テストギャップのスクリーン (`paired` arm と `tests-cover-failure-paths`)、diff の subject (`jev-lint commits`) はそこから取って、ここで測った。それぞれの測定結果は `docs/internal/findings.md` §14 に。
- [TKY-27/JevSlop](https://github.com/TKY-27/JevSlop) (MIT) — note.com 記事の AI Slop Score: 八つの文章品質シグナルと記事全体の判定一つ、それぞれ五段階のルーブリック。`rules/markdown/` の九ルールはそのルーブリックを、高スコアが常にルールの名指す欠陥を意味するようそのまま、または反転させて、Markdown ファイル全体に適用したもの。欠陥ではなく量を名指していた二つのルーブリックは分離するまで言い換えが必要で、その方法はルールファイルに書いてある。JevSlop が自身について言うとおり、文章の特性であって、著者の確率ではない。
- [k16shikano の認知リズムの文章規範](https://gist.github.com/k16shikano/eb2929f13ed19c97188393d297be8432) — 説明文のための日本語の規範で、その執筆後チェックはこのツールがコードに投げる問いを投げる。文は主題を更新しているか、それとも文書を更新しているだけか? `rules/markdown/` の三ルールがその検査 (`section-ends-with-a-preview`、`section-opens-with-an-agenda`、`document-abandons-a-question`)、さらに二つが出荷しない理由付きの候補で、`/jev-lint:prose` は規範の機械的な漏出テストと並べてこれらを走らせる。規範のジャンル (記事と章) を前提に読むので、リファレンスや findings のログがリファレンスらしいことをしていると flag する。

MIT.
