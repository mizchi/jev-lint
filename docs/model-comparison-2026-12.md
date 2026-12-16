# Jev and Gemini Decision, December 2026

Jev 1.14 and Gemini Decision 2 each classified **73 of 74 function names**
correctly. Jev missed one misleading name. Decision 2 caught it and flagged
one clean name. On the larger set of 160 cases, Decision 2 caught all 52
defects and raised three false alarms. Decision 1 missed two defects and
raised four false alarms.

Jev 1.14 was the default at the time of this run. Of the two
[Google Decisions](reference.md#google-decisions-api) models, Decision 2
made fewer errors on these fixtures. Check representative cases from your
own project before using either model to block builds.

## What the comparison covers

On 17 December 2026 JST we ran both Google models at commit `552701b`.
OpenRouter returned HTTP 401 for Jev, so we rescored archived Jev answers.
The [November Jev 1.14 controls](model-comparison-2026-11.md#measurements)
cover the two function naming suites. The September Jev 1.13 baselines cover
all six suites. The archived rule hashes, file paths and line numbers match
the suites in this run.

The two samples overlap. Each case counts once, using the mean of three
scores and the model's default threshold for that rule. No case changed
its verdict between passes. These fixtures informed rule development and
threshold selection, so they do not provide an independent test of accuracy
on unseen code.

## Function names in TypeScript and Rust

All three models got the 35 TypeScript cases right. The differences came
from the 39 Rust cases. Each row covers 24 requests over three passes.

| Model | Correct | False positives | Misses | Input tokens | Cost (USD) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Jev 1.14.0, replay | 73/74 | 0 | 1 | 139,017 | 0.00584 |
| Decision 1 | 71/74 | 2 | 1 | 129,414 | 0.01294 |
| Decision 2 | 73/74 | 1 | 0 | 123,285 | 0.01233 |

Jev 1.14 missed [`summarize`](../rules/rust/fn-name-promises/fixtures/backoff.rs#L39),
which adds three unrelated numbers. Decision 2 caught it and flagged
[`remaining`](../rules/rust/fn-name-promises/fixtures/budget.rs#L16).
The latter divides cents by 100 despite a comment promising cents. The
naming rule treats the name itself as clean.

Jev cost comes from the original runs. All Google costs in this report use
the [paid input rate](https://aistudio.google.com/docs/pricing#gemini-decision)
of USD 0.10 per million tokens, before any free allowance.

### Request latency on the 74 cases

The November Jev run used four concurrent requests. Each Google model ran
one request at a time in December. The dates and concurrency differ, so these
measurements cannot establish a speed ratio between Jev and Google.

| Model | Run | Median HTTP latency | p95 |
| --- | --- | ---: | ---: |
| Jev 1.14.0 | November, archived | 208.2 ms | 259.7 ms |
| Decision 1 | December, live | 415.5 ms | 576 ms |
| Decision 2 | December, live | 440.5 ms | 661 ms |

## Six suites covering 160 cases

The full sample contains 52 defects and 108 clean cases. **The Jev row here
uses version 1.13** because version 1.14 only covered the 74 cases above.

| Model | Correct | False positives | Misses | Precision | Recall | F1 | Accuracy |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Jev 1.13.0, replay | 159/160 | 1 | 0 | 98.1% | 100% | 99.0% | 99.4% |
| Decision 1 | 154/160 | 4 | 2 | 92.6% | 96.2% | 94.3% | 96.3% |
| Decision 2 | 157/160 | 3 | 0 | 94.5% | 100% | 97.2% | 98.1% |

Each pair below gives **false positives / misses**.

| Suite | Cases | Jev 1.13 | Decision 1 | Decision 2 |
| --- | ---: | ---: | ---: | ---: |
| TypeScript function names | 35 | 0 / 0 | 0 / 0 | 0 / 0 |
| TypeScript declaration comments | 23 | 1 / 0 | 2 / 1 | 2 / 0 |
| TypeScript catch blocks | 17 | 0 / 0 | 0 / 0 | 0 / 0 |
| TypeScript log levels | 17 | 0 / 0 | 0 / 0 | 0 / 0 |
| TypeScript test names | 29 | 0 / 0 | 0 / 0 | 0 / 0 |
| Rust function names | 39 | 0 / 0 | 2 / 1 | 1 / 0 |

Two of Decision 2's false positives are [comments with debatable labels](../rules/typescript/comment-describes-declaration/expect.yml)
at `session_store.ts` lines 53 and 60. Jev 1.13 also flagged line 53.

Only the TypeScript declaration comment rule uses different thresholds.
Decision 1 uses [0.26](../experiments/models/2026-12-google-decisions/calibration.json)
and the others use 0.63. Applying 0.63 to Decision 1 would give three false
positives and three misses overall. We fitted no thresholds during this run.

### Google requests across all six suites

| Model | Requests | Median | p95 | Total HTTP time | Input tokens | Cost (USD) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Decision 1 | 42 | 428 ms | 577 ms | 18.516 s | 307,887 | 0.03079 |
| Decision 2 | 42 | 470.5 ms | 755 ms | 20.520 s | 293,718 | 0.02937 |

Both Google models processed the same 14 file batches three times with
the local verdict cache disabled. The two models ran concurrently. All 84
requests succeeded without retries. Each HTTP measurement runs from the
start of the request through reading the response body. Total HTTP time
sums these intervals and excludes local code analysis and CLI startup.
The median averages the middle pair and p95 uses nearest rank.

## Recorded data

[View the scores and timings](../experiments/models/2026-12-jev-vs-decision/results.json).
The record includes each model's thresholds, all three scores per case,
usage and HTTP timings. Each file's SHA-256 covers the JSON serialization
of the state and questions before Google request encoding. Scores and
Google requests follow pass order. To reproduce a verdict, flag the case
when the mean score reaches the threshold, then compare it with the label.
