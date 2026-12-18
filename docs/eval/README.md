# Evaluation

How ko-qmd's search quality is measured and guarded. Each stage records what is measured, how,
and the measured result with its conditions (machine, model, commit, repeat count).

## Stage 1 — lex (BM25) CI gate

**What.** CI benches the bm25 path, the only one that needs no model, on every push to `main`,
`develop` or `feat/**` and every pull request into `main` or `develop`. It runs the ko-vault goldset:
123 queries in `test/fixtures/ko-vault/ko-bench.json` against the 97 notes that `qmd update` indexes
from `wiki/` and `distractors/`. The gate fails a change that lowers recall@5 or
MRR by more than the query sample can explain.

**How.** `scripts/bench-lex-gate.sh` builds a fresh index with `qmd update` (no `qmd embed`) and runs
`qmd bench --backend bm25`. It does this five times and rebuilds the index each time. The `NOISE`
line counts queries whose metrics differ between the runs. The per-query mean is compared with the
committed baseline `test/fixtures/ko-vault/lex-baseline.json` by a paired bootstrap over queries:
10,000 resamples, seed 20261031, 95% interval of the mean change (`src/bench/gate.ts`).

- `FAIL`: the interval for recall@5 or MRR lies wholly below zero, or the query set differs from
  the baseline's.
- `WARN`: some queries score lower, but no interval lies below zero. The gate lists the lowered queries.
- `PASS`: no query scores lower.

bm25 has no sampling step. So the interval measures how much the result depends on which queries
were drawn. It does not measure run-to-run noise, which the `NOISE` line measures on every run. The
CI job is `lex-gate` in `.github/workflows/ci.yml`. To refresh the baseline after an intended
change, run `bash scripts/bench-lex-gate.sh --update-baseline`.

**Result.**

| Run | Conditions | Outcome |
|---|---|---|
| Baseline | Apple M3 Max, darwin-arm64, Node v24.20.0, commit `0c09d58`, 5 reps | r5 0.8875, MRR 0.8169, n=123; `NOISE differing=0 max_abs=0` |
| Same tree vs baseline | same machine, 5 reps | `GATE PASS`; Δr5 0.0000 [0.0000, 0.0000] |
| Hangul bigram tail dropped from the index | same machine, 1 rep, local only | `GATE WARN`; 5 queries lower; Δr5 −0.0041 [−0.0366, 0.0285], ΔMRR −0.0008 [−0.0045, 0.0030] |
| CJK runs indexed unspaced (deliberate break) | same machine, 1 rep, local only | `GATE FAIL`, exit 1; 45 queries lower; Δr5 −0.2222 [−0.2995, −0.1463], ΔMRR −0.2107 [−0.2824, −0.1424] |
| CI, unchanged tree | GitHub `ubuntu-latest`, Node 22, commit `3d6c962`, 5 reps | `GATE PASS`; r5 0.8875, MRR 0.8169 (identical to the local baseline); `NOISE differing=0` |
| CI, deliberate break pushed | same runner, commit `154b298`, 5 reps | job red, exit 1; `GATE FAIL`, same numbers as the local break; `NOISE differing=0` |
| CI, break reverted | same runner, commit `df6c639`, 5 reps | `GATE PASS`; no model cache found after the gate |

The CI runner (ubuntu, Node 22) reproduced the macOS baseline to the fourth decimal, so one
committed baseline serves both. A lex gate job takes about 40 s.

The bigram row shows the WARN tier at work. Dropping the bigram tail lowers 5 queries and raises
others, and the interval cannot tell the net change from zero. So the gate warns and names the 5
queries instead of failing.

## Stage 2 — LLM-as-judge relevance grading

**What.** A local model grades how relevant each retrieved document is to a query, on a 0–3 scale
(`test/fixtures/ko-vault/judge/rubric.md`: 3 answers the query, 2 explains it in part, 1 same field
but another concept, 0 unrelated). With those grades, nDCG@10 can be measured for queries that
have no answer key. The judge is only trusted as far as it agrees with reference labels on the
same rubric. The reference labels here come from a stronger model, not from people (see Kappa).

**How.** `scripts/judge-ko.sh` runs three steps.

1. `bench-ko.sh` retrieves the top 10 for 80 queries from bm25, hybrid and full (seam form, no
   query expansion). The query set is `judge/queries.json`. It holds 50 goldset queries sampled by
   type and 30 queries with no answer key; 3 of those 30 are off-corpus, such as "파스타 면 삶는 시간".
2. `scripts/judge/run.ts` grades each query's pool: the union of the three top-10 lists, plus any
   answer file all three missed. The judge is `qwen3:8b` on Ollama, with thinking off, temperature
   0 and a fixed sampling seed. Each document is cut to 900 characters.
   - **listwise** (default) puts the whole pool in one prompt. It runs twice, with the pool
     shuffled into a different order each time and the sampling seed unchanged. Any grade that
     moves between the two runs comes from document order alone.
   - **pointwise** (`JUDGE_MODE=pointwise`) sends each document alone through the same prompt.
3. `scripts/judge/report.ts` reports these checks:
   - how many grades changed with the order (POSITION);
   - how many answer files the judge graded at least 2 (GOLD);
   - whether off-corpus pools got 0 (OFFCORPUS);
   - per-backend nDCG@10 against the pooled ideal, with 95% bootstrap intervals over queries;
   - kappa against the labels in `judge/labels.json`.

The label sample comes from `scripts/judge/label.ts`. For each goldset query it takes 5 documents:
the top 2 of `full` and 3 drawn at random from the rest of the pool. The order is shuffled, and the
judge's grade is never shown. The labeler sees the same 900 characters the judge saw. Only goldset
queries are labeled, so kappa does not cover the judge's grades on the 27 open queries.

**Result.** Conditions: Apple M3 Max, darwin-arm64, qwen3:8b on Ollama (`ollama --version` on the
day: 0.40.1; the version is not recorded in the judgments), 80 queries, 1076 (query, document)
pairs, no failed queries. Listwise ran at commit `131e590` and took 3906 s for two passes. That
commit's run.ts did not yet write `conditions.mode`; `"mode": "listwise"` was added to
`judgments.json` after the run, and `report.json` was regenerated from it. Pointwise ran at commit
`c9c7e7c` and took 2796 s for one pass.

| Check | listwise (pass 1) | pointwise |
|---|---|---|
| Grades changed by reordering the pool | 0.409 of 1076 (weighted kappa 0.622 between the two orders) | — (no list) |
| Answer files graded ≥ 2 | 56 / 59 | 58 / 59 |
| Off-corpus documents graded 0 | 38 / 39 | 39 / 39 |
| Agreement with the other mode (weighted kappa) | 0.635 (pass 2: 0.665) | — |

The listwise judge is not stable. Reordering the same documents changed 41% of the grades, and
120 of them moved by 2 or more. The second order also graded lower overall: 601 zeros against 486.
Pointwise grading removes document order as a variable. Its stability across reruns was not
measured. On the label-free checks it differs from listwise by 1–2 items (58 vs 56 of 59, 39 vs 38
of 39), which is too small to call better. Kappa below does not separate them either, so pointwise
stays the reported mode because document order cannot move its grades.

nDCG@10 with 95% bootstrap intervals over queries, from the pointwise grades. The judge is lenient
(see Kappa), so read these as relative between backends rather than as absolute quality.

| Query set | bm25 | hybrid | full | full − bm25 |
|---|---|---|---|---|
| goldset (50) | 0.726 [0.657, 0.792] | 0.868 [0.819, 0.910] | 0.891 [0.858, 0.918] | +0.164 [0.098, 0.234] |
| no answer key (27) | 0.716 [0.655, 0.776] | 0.794 [0.728, 0.855] | 0.823 [0.758, 0.878] | +0.107 [0.050, 0.163] |

The listwise grades (pass 1, one of the two orders) rank the backends in the same order. Their full − bm25 differences are
+0.126 [0.063, 0.194] on the goldset and +0.168 [0.093, 0.248] on the open queries. On both
query sets and with both judges, the interval for full − bm25 lies above zero.

**Kappa.** The labels are **not human**. The plan called for hand labels; the maintainer asked
for model labels instead. The 250 pairs were graded by Claude Opus 5.5 (`claude-opus-5-5`), five
instances of 50 pairs each, reading only `rubric.md` and the pair text. They never saw the judge's
grades, `queries.json` or the answer key. Kappa therefore measures how far the 8B judge agrees
with a much larger model on the same rubric, not agreement with people. Intervals are 95% bootstrap
over the 50 queries.

| Judge | weighted kappa | Cohen kappa | exact agreement |
|---|---|---|---|
| pointwise | 0.708 [0.646, 0.764] | 0.376 [0.290, 0.464] | 0.556 |
| listwise (pass 1) | 0.667 [0.576, 0.746] | 0.396 [0.312, 0.480] | 0.576 |

The intervals overlap, so neither mode agrees measurably better. Weighted kappa is in the range
usually called substantial; Cohen kappa is low because most disagreements are one grade apart.
The pointwise confusion matrix (rows reference 0–3, columns judge 0–3) shows where:

| ref \ judge | 0 | 1 | 2 | 3 |
|---|---|---|---|---|
| 0 | 40 | 22 | 1 | 1 |
| 1 | 35 | 46 | 15 | 23 |
| 2 | 0 | 3 | 3 | 8 |
| 3 | 0 | 1 | 2 | 50 |

- The judge rarely misses a relevant document: of 67 pairs the reference graded ≥ 2, it graded 63
  at ≥ 2, and 50 of the 53 reference 3s got a 3.
- It is lenient on near misses: of 119 pairs the reference graded 1 (same field, other concept), it
  graded 38 at ≥ 2, 23 of them 3. These inflate the nDCG ideal and the gains alike.
- The 0/1 line is loose in both directions (22 and 35 pairs). Index and topic pages that only
  list links account for many of them, and the reference labelers flagged that line as ambiguous.
  The gain gap between 0 and 1 is small, so this matters least for nDCG.

The rubric and model were not changed after this measurement. A stricter rubric line for 1 versus
3, or a larger judge, is the next lever if absolute nDCG values are needed. Rerun the report for
both modes with:

```sh
npx tsx scripts/judge/report.ts test/fixtures/ko-vault/judge/judgments.json test/fixtures/ko-vault/judge/queries.json test/fixtures/ko-vault/judge/labels.json test/fixtures/ko-vault/judge/report.json
npx tsx scripts/judge/report.ts test/fixtures/ko-vault/judge/judgments-pointwise.json test/fixtures/ko-vault/judge/queries.json test/fixtures/ko-vault/judge/labels.json test/fixtures/ko-vault/judge/report-pointwise.json
```

## Stage 3 — RAG answers with citations

**What.** `scripts/rag/ask.ts` answers a question from a qmd index. It retrieves the top 5 chunks
and has a local model answer in sentences, each citing the chunks it rests on. If the chunks do not
answer the question, the model says it does not know ("모른다"). `scripts/rag-ko.sh` measures three
things on a fixed question set:

- faithfulness: per answer, the share of its sentences that their cited chunks fully support,
  averaged over answered questions. It does not ask whether the answer is right: an answer to a
  near-miss question built from true but beside-the-point sentences still scores high;
- citation precision: per answer, the share of its citations whose chunk alone supports the
  sentence, averaged the same way;
- abstention: how often the model says it does not know, split into questions it should refuse
  and questions it should answer.

It compares one change, a stricter prompt, on the same questions and the same chunks. Generation
stays out of the `qmd` binary; whether it belongs there is a later decision.

**How.**

1. The question set is `test/fixtures/ko-vault/rag/questions.json`, 44 questions over the fixture.
   - 24 are answered by one note and 8 need two notes.
   - 8 are near misses: the corpus covers the topic but not the fact asked, such as who first
     proposed BM25. A grep over the whole corpus confirmed each fact is absent.
   - 4 are off-corpus, such as cooking a stew.

   Claude Opus 5.5 wrote the set after reading every note.
2. `bench-ko.sh` builds the isolated index. `scripts/rag/retrieve.ts` then fetches the top 5 chunks
   per question once, into `rag/contexts.json`. Retrieval is the `full` backend in seam form.
   Fixture notes fit in one chunk each, so a chunk is a whole note. Chunk size was therefore not a
   useful change to compare.
3. `scripts/rag/answer.ts` answers each question with `gemma3:4b` on Ollama (temperature 0, seed 42).
   The reply is JSON: a list of sentences with chunk numbers, or `unknown: true`. It runs once per
   prompt, so both prompts see the same chunks:
   - `baseline` asks for a concise answer with citations, and `unknown` when the documents cannot
     answer.
   - `grounded` adds four rules: use the documents only, write one claim per sentence, cite only
     chunks that state the sentence, and abstain when the exact fact is missing even if the topic
     is there.
4. `scripts/rag/grade.ts` has `qwen3:8b` grade every cited sentence on
   `rag/faithfulness.md`. The judge sees the question, the sentence and only the chunks it cites.
   It returns support (full, partial or none) and, for each cited chunk, whether that chunk alone
   supports the sentence. A sentence without a citation counts as unsupported.
5. `scripts/rag/report.ts` gives each metric with a 95% bootstrap interval over questions, and the
   grounded − baseline difference with a paired bootstrap over the questions both runs define.
   Each answers file records the hash of the contexts it came from, and each grades file the hash
   of the answers it graded. The report and `agreement.ts` refuse files whose hashes do not match.
   These fields, and the Ollama version, were added to the committed files after the run, at the
   review. The run's own code did not yet write them.

The judge was checked before its numbers were used. Claude Opus 5.5 graded the same 77 sentences
blind. Two instances took the sentences of both runs shuffled together; they read only the rubric
and each sentence's cited chunks. They saw neither the judge's grades nor which prompt wrote the
sentence. `scripts/rag/agreement.ts` compares the two sets of grades. These reference grades come
from a model, not from people.

**Result.** Conditions: Apple M3 Max, darwin-arm64, Ollama 0.40.1, one run each (temperature 0,
seed 42). Answers came from `gemma3:4b` at commit `ded6b84`, about 140 s per prompt. Judge grades
came from `qwen3:8b` at `320397e`, 90 s and 49 s. Retrieval used Qwen3-Embedding-0.6B and
Qwen3-Reranker-0.6B (`models.yml`) and put an expected note in the top 5 for all 32 answerable
questions.

The judge agrees poorly with the reference grades:

| Agreement over 77 sentences | value |
|---|---|
| Cohen kappa, full vs not full (what faithfulness counts) | 0.347 [0.154, 0.539] |
| Cohen kappa, full / partial / none | 0.231 [0.088, 0.382] |
| Per-citation verdicts that match | 80 of 89 |

The confusion matrix shows two failures:

- The judge marks paraphrases down to partial. Of 58 sentences the reference graded full, it
  graded 20 partial.
- It misses fabrications. Of 11 sentences the reference graded none, it graded 2 none, 7 partial
  and 2 full. One of them: asked for BM25's usual saturation value, which no note gives, the
  baseline answered "60", and the judge called that partial.

Two changes to the judge were tried:

- Turning on qwen3:8b's thinking. The run failed on 3 of its first 9 questions and was stopped.
  Two failures came from a numbering bug: a sentence citing chunk 4 alone showed the judge a lone
  "[4]". The third was Node's 5-minute fetch timeout. The bug was fixed in `320397e`. Thinking was
  retried at `e194677` on the baseline answers and failed the same way on the second question: on
  one sentence qwen3:8b generated past 6,000 thinking tokens at about 36 tokens/s and hit the
  5-minute timeout. The retry was stopped. At that pace grading all 109 sentences would take hours
  and keep timing out, so thinking with this model is not a usable judge here.
- Showing the cited chunks numbered from 1, which is that fix, moved kappa from 0.329 to 0.347.

The first judge run is kept in commit `9688b5b`. Faithfulness below is therefore reported on the
reference grades (`rag/report-reference.json`), with the judge's numbers alongside
(`rag/report.json`).

| Metric | baseline | grounded | grounded − baseline |
|---|---|---|---|
| Faithfulness, reference grades | 0.667 [0.517, 0.806] (n=40) | 0.792 [0.615, 0.950] (n=24) | +0.097 [−0.125, 0.333] (n=24) |
| Faithfulness, qwen3:8b judge | 0.444 [0.295, 0.593] | 0.617 [0.421, 0.808] | +0.117 [−0.042, 0.283] |
| Citation precision, reference grades | 0.663 [0.522, 0.800] | 0.875 [0.727, 1.000] | +0.207 [0.000, 0.412] |
| Citation precision, qwen3:8b judge | 0.722 [0.587, 0.848] | 0.896 [0.761, 1.000] | +0.172 [0.042, 0.325] |
| Cites an expected note (no judge) | 0.906 (29 / 32) | 1.000 (20 / 20) | — |
| "모른다" on near-miss + off-corpus (higher is better) | 0.333 (4 / 12) | 0.667 (8 / 12) | +0.333 [0.083, 0.583] |
| "모른다" on answerable questions (lower is better) | 0.000 (0 / 32) | 0.375 (12 / 32) | +0.375 [0.219, 0.563] |

The baseline and grounded columns cover different questions: each run is averaged over the
questions it chose to answer. So 0.792 against 0.667 is not the effect. On the 24 questions both
prompts answered, reference faithfulness goes from 0.694 to 0.792, which is the +0.097 in the last
column. The judge's figures on the same 24 go from 0.500 to 0.617. Grounded also dropped harder
questions: on the 16 it refused, baseline's reference faithfulness was 0.625.

The faithfulness intervals for the change contain zero under both graders. This set therefore
cannot show that the stricter prompt makes answers more faithful.

What the change does show is a trade:

- It refuses twice as many unanswerable questions. Baseline answered all 8 near misses; grounded
  answered 4.
- It refuses 12 of 32 questions the chunks do answer, against none for baseline.
- Citation precision rises, but under the reference grades the interval only reaches zero.

For a user, the grounded prompt as written trades wrong answers for missing ones. The next lever is
the abstention rule, which is too broad as worded, measured on this set again.

**Narrowing the abstention rule.** Most of the 12 answerable questions grounded refused name the
topic in everyday words instead of the note's term: "체스 레이팅" for Elo, "25분 집중법" for Pomodoro. The `narrow` prompt is grounded
with its abstain rule replaced by two rules. One says to answer when a chunk describes the same thing
under another name. The other says to abstain only when the asked fact (a number, name or reason) is
in no chunk.

Conditions: same machine, contexts and models as above, one run. Answers by `gemma3:4b` at
`6d0db7f` (113 s). Judge grades by `qwen3:8b` at `585a9e7` (43 s), after a fix: a sentence ending in its own
"[1, 2, 5]" showed the judge the answer numbers past the renumbering, and the judge replied for
document 5. The judge no longer sees markers that end a sentence or clause (`stripInlineCitations`
in `scripts/rag/grade.ts`).
Four baseline sentences carry such markers and were graded before the fix. Reference grades for
the 32 cited sentences come from one Claude Opus 5.5 instance, blind to the judge and to the prompt,
the same way as above (`rag/grades-narrow-reference.json`, report in `rag/report-grounded-narrow-reference.json`).

| Metric, paired | grounded → narrow | narrow − grounded | narrow − baseline |
|---|---|---|---|
| Faithfulness, reference grades | 0.783 → 0.826 (n=23) | +0.043 [−0.130, 0.217] | +0.190 [0.024, 0.357] (n=28) |
| Faithfulness, qwen3:8b judge | 0.643 → 0.678 (n=23) | +0.035 [−0.113, 0.183] | — |
| Citation precision, reference grades | 0.870 → 0.841 (n=23) | −0.029 [−0.159, 0.101] | +0.225 [0.054, 0.398] (n=28) |
| "모른다" on near-miss + off-corpus | 8 / 12 → 8 / 12 | +0.000 [−0.250, 0.250] | +0.333 [0.083, 0.583] |
| "모른다" on answerable questions | 12 / 32 → 8 / 32 | −0.125 [−0.250, −0.031] | +0.250 [0.094, 0.406] |

- Narrow answers four answerable questions grounded refused (rag-15, 21, 35, 40). The reference
  grades every sentence of those four answers full.
- It keeps the unanswerable refusals at 8 of 12, but not the same 8. It answers near-miss rag-02 and
  refuses near-miss rag-31.
- It still refuses 8 answerable questions, all among the 12 grounded refused.
- Against baseline, narrow is the first prompt whose faithfulness interval excludes zero:
  +0.190 [0.024, 0.357] on the 28 questions both answered. It also refuses 8 of 32 answerable
  questions, which baseline never did.
- The judge agrees with the reference on these 32 sentences at kappa_full 0.345 [0.080, 0.636],
  in line with the 0.347 above.

Rerun everything, or new answers from the committed chunks, with the first two commands below.
The narrow run answered and graded narrow alone against the committed grounded files, with the
next three commands. The reference grades belong to the committed answers. `rag-ko.sh` removes a
variant's reference grades, and every reference report built from them, when it writes new answers
for that variant; git keeps the old ones. The last four commands rebuild the reference reports and
the agreement from the committed files.

```sh
bash scripts/rag-ko.sh
RAG_SKIP_RETRIEVE=1 bash scripts/rag-ko.sh
R=test/fixtures/ko-vault/rag
RAG_PROMPT=narrow npx tsx scripts/rag/answer.ts $R/contexts.json $R/answers-narrow.json
npx tsx scripts/rag/grade.ts $R/contexts.json $R/answers-narrow.json $R/grades-narrow.json
npx tsx scripts/rag/report.ts $R/contexts.json $R/answers-grounded.json $R/grades-grounded.json $R/answers-narrow.json $R/grades-narrow.json --out $R/report-grounded-narrow.json
npx tsx scripts/rag/report.ts $R/contexts.json $R/answers-baseline.json $R/grades-baseline-reference.json $R/answers-grounded.json $R/grades-grounded-reference.json --out $R/report-reference.json
npx tsx scripts/rag/report.ts $R/contexts.json $R/answers-grounded.json $R/grades-grounded-reference.json $R/answers-narrow.json $R/grades-narrow-reference.json --out $R/report-grounded-narrow-reference.json
npx tsx scripts/rag/agreement.ts $R/grades-baseline.json $R/grades-baseline-reference.json $R/grades-grounded.json $R/grades-grounded-reference.json
npx tsx scripts/rag/agreement.ts $R/grades-narrow.json $R/grades-narrow-reference.json
```

## Stage 4 — real queries: blind top-1 duels

**What.** The fixtures above are written for the test. Stage 4 measures queries people actually
sent to the daemon. It does not ask whether the top-1 is right; no answer key exists for these
queries. It asks whether a ranking change picked a better top-1 than before. For each query whose
top-1 changed, a local judge reads both notes and picks the one the searcher should open first.
The queries, notes and verdicts stay on the machine: `REAL_DIR` (default `tmp/real/`, gitignored)
holds them, and only aggregate numbers leave it.

**How.** All commands are under `scripts/real/`.

1. `goldset.ts` turns a snapshot of the local query log into 407 distinct queries. Near-duplicate
   queries form one cluster, and each cluster goes to either dev (60%) or held-out (40%). The split
   is 244 dev and 163 held-out. The group is the logged rerank setting: `off` (304 queries) or `on`
   (103).
2. `prep.ts` copies the user's index. `run.ts <label>` replays every query against the copy with the
   checkout's code and keeps the top 10 per backend. It writes nothing to the real index or the log.
3. `pair.ts grade --before A --after B --split S` asks the judge about every query whose answer
   top-1 differs between the runs. The answer is the `off` list for group off and `on` for group on.
   The judge sees the query and both notes and replies `{"winner": "A" | "B" | "tie"}`. It is asked
   twice, with the notes swapped. Only the same note picked both times is a win; any other pair of
   answers is a tie. Verdicts are cached per (query, note, note) pair.
4. `pair.ts report` prints wins, losses and ties per group. It also prints the net wins per query
   (win +1, loss −1, unchanged or tie 0) with a paired bootstrap 95% interval (`src/bench/gate.ts`).

Changes are chosen on dev only. Held-out is measured at the end.

**The judge check.** A pointwise judge (0–3 grade per note) came first and failed: its weighted
kappa against blind reference labels peaked at 0.562 (`qwen3:30b` with thinking), below the 0.7
bar. The duel judge was checked the same way. Two duel sets were drawn from dev queries whose
top-1 differs between rerank off and on, or between bm25 and vector: tune and check, 40 duels
each, no query in both. Claude Opus 5.5, in the session that built this stage, labelled them blind (first, second or
tie) before seeing any judge verdict. These are model labels, not human ones.

| Judge | Cohen κ tune / check | Direction tune / check |
|---|---|---|
| `qwen3:8b` | 0.052 / 0.035 | — |
| `qwen3:30b` | 0.085 / 0.216 | — |
| `qwen3:30b` + thinking | 0.361 / 0.518 | 16/17 · 17/19 |

Without thinking, both models mostly answered by position. `qwen3:8b` picked A in both orders on
46 of 80 duels, and `qwen3:30b` picked B on 55, so the two orders cancelled out into ties.
Thinking removed that bias. Its remaining misses sit on the tie boundary: it often names a
winner where the reference called a tie. Direction counts only the duels where both the judge and
the reference named a winner, and gives how often they named the same note. No judge reached
κ 0.7. The maintainer accepted direction ≥ 0.85 on both sets as the bar instead. Net wins are
less sensitive than κ to errors that land on either side of a tie. The judge is
`qwen3:30b` with thinking, about 36 s per duel (both orders) on an Apple M3 Max.

**Result.** The rerank-off answer order (`rrfAnswerOrder` in `src/store.ts`, CHANGELOG
Unreleased). Base and change are the same index copy, commits `7ac42cf` and this branch.

| Split | Group | Queries | Changed | Win / loss / tie | Net per query [95%] |
|---|---|---|---|---|---|
| dev | off | 183 | 31 | 18 / 6 / 7 | 0.066 [0.016, 0.120] |
| held-out | off | 121 | 17 | 8 / 1 / 8 | 0.058 [0.017, 0.107] |
| held-out | on | 42 | 0 | — | — |

Nine weightings were judged on dev. The chosen one was the best, and its neighbours scored 0.055
to 0.060. The first version also counted Hangul words. It scored the same on held-out (18 changed,
8 / 1 / 9, 0.058 [0.017, 0.107]) but lowered ko-vault `hybrid_r1` from 0.5630 to 0.5296.
Counting Latin words only left the dev duels unchanged and ko-vault at its reference. So held-out
was read twice, once per version. The second read was forced by the fixture gate, not chosen by
held-out. Rerank-on answers were not changed: applying the same order before the reranker moved 6
dev top-1s (0 / 1 / 5).

## Stage 5 — daemon latency replay

**What.** How long the HTTP daemon takes to answer the searches agents actually send, per path
(rerank on / off) and per stage (`refresh`, `embed`, `vec`, `rerank`, …), for back-to-back calls
(warm), calls after an idle gap (cold) and four calls at once (burst).

**How.** `scripts/bench-replay.mjs` replays the structured searches of the daemon's query log
(`queries-YYYY-MM.jsonl`). `prep` takes a `.backup` copy of the index with `llm_cache` emptied, APFS
clones of the collections' notes and a config pointing at them; `run` starts the daemon built under
a label on its own port with `X-QMD-No-Log: 1`, so neither the real index, the real daemon nor the
query log is touched, and every run starts from the same index and an empty rerank cache. Stage
times come from a load hook that reports each entry's `stages` with the request's id. Query text,
note paths and results stay in the 0700 work directory; `report`, `diff` and `gate` print numbers
and query ordinals only. `run --vs b,c` replays the same queries against several builds at once,
one daemon each, sending every query to each build in turn, so load from other processes falls on
all of them alike. `floor` times `LlamaCpp.rerank` alone on synthetic documents (documents ×
tokens), and `floor --compare` scores each batch with and without the prefix reuse below.

**Result.** Apple M3 Max 36 GB, macOS 26.6.2, Node v24.20.0, node-llama-cpp 3.22.3, base
`7ac42cf` (2.9.0-ko.1). 124 logged searches from 2026-11-01 to 2026-12-03 (rerank on 65, off 59).
Another session ran Ollama judges (qwen3:8b, then qwen3:30b) on the same GPU for all runs but the
first row group, so their absolute times are inflated; compare builds within a paired run only. The
first group was replayed after the judges finished (llama-server peaked at 167 % CPU during it, idle
otherwise).

| Run | Build | rerank on p50 / p90 | rerank stage p50 / p90 | rerank off p50 / p90 |
|---|---|---|---|---|
| warm, paired, 3 runs (median), GPU idle | base | 1466 / 2389 | 1399 / 2335 | 42 / 76 |
| | + prefix reuse | 1195 / 1899 | 1152 / 1843 | 43 / 79 |
| | + least-busy embed | 1247 / 1999 | 1189 / 1950 | 43 / 71 |
| warm, paired, 3 runs (median) | base | 1725 / 3054 | 1667 / 2969 | 58 / 84 |
| | + prefix reuse | 1479 / 2638 | 1410 / 2577 | 57 / 82 |
| | + least-busy embed | 1467 / 2706 | 1425 / 2600 | 56 / 83 |
| burst, paired, 2 runs | base | 2724 / 5124, 2 rerank timeouts | 2644 / 4588 | 123 / 356 (embed p90 300) |
| | + both | 2339 / 4230, 0 timeouts | 2280 / 4096 | 122 / 216 (embed p90 182) |
| cold 600 s, paired, 1 run, 6 per path | base | 2023 / 2907 | 1472 / 2193 | 401 / 921 |
| | + both | 1477 / 3306 | 880 / 2356 | 204 / 681 |
| | + both + `QMD_LLM_MLOCK=1` (reverted) | 2859 / 5042 | 2380 / 3454 | 516 / 1560 |

Top-10 lists, order included, are identical for all 124 searches between base and the prefix
reuse (warm, both replays) and between base and both changes (GPU idle). In burst the one changed top-1 is a search that hit the rerank deadline on base and
was answered in RRF order; with the changes it was reranked in time.

The target of a tenth of the logged latency (rerank on ≤ 300 / 950 ms, off ≤ 66 / 430 ms) is not
reached. Rerank is about 93 % of a rerank-on search when warm, and what is left of it after the
prefix reuse is decoding each document's own tokens: in a profile of one rerank call, 8 documents
of 256 tokens took 524–762 ms with less than 3 ms of KV erasing, under the same GPU contention. A
single document measured 14 ms earlier on a quieter GPU. The floor without contention, and
therefore the adjusted rerank-on target, was not measured in this run. The lever left open was decoding several
documents in one batch (multiple sequences per ranking context), which node-llama-cpp 3.22 does not
expose for ranking contexts. Both are measured under "The rerank decode floor" below. Rerank off is inside its target when warm (43 / 71 ms with the GPU idle) and not when
cold (204 / 681 ms), where embedding dominates; locking the model weights in RAM did not help and
added 1.36 GB of footprint, so it was reverted.

**Cold searches in daily use (2026-12-18).** The daemon's own query log tells a different
story from the warm replay. From 2026-12-05 to 2026-12-18 (95 searches, 2.9.0-ko.2, a 48 GB
M-series Mac) rerank-off searches took p50 689 / p90 3397 ms and rerank-on p50 3333 / p90
8430 ms, against 34 and 690 ms warm. The embed stage alone was p50 541 ms, where it takes 12 ms
warm, and the refresh stage reached p90 920 ms. The running daemon showed why: footprint
4115 MB with 97 MB resident, and 13.6 of 15 GB of swap in use. Between searches the
machine pushes the daemon's memory out, and the next search pages it back in. In one process,
LlamaCpp held 2236 MB after a single query embedding (eight 2048-token embedding contexts)
and 4334 MB after a rerank (four ranking contexts). An embedding context measured 338 MB at
2048 tokens and 91 MB at 512, and the same query embedded at both sizes gave an identical
vector (largest difference 0). `useMlock` was measured and rejected: it copies the weights out
of the mapped file, and footprint went from 472 MB to 1389 MB.

Two changes follow. The refresh watches collection folders and walks a collection only after a
file event. Queries embed on at most two 512-token contexts, so a daemon that only searches
never builds the document pool. Paired replay of the same 227 logged searches, base `f71456a`
against the branch:

| Run | Build | rerank on p50 / p90 | rerank off p50 / p90 | refresh (off) p50 / p90 | embed (off) p50 / p90 | footprint MB |
|---|---|---|---|---|---|---|
| warm, 1 run | base | 690 / 1204 | 34 / 53 | 1 / 1 | 12 / 32 | 4551 |
| | branch | 697 / 1255 | 32 / 45 | 1 / 1 | 12 / 22 | 2870 |
| cold 600 s, 5 per path | base | 1249 / 1730 | 96 / 143 | 14 / 27 | 67 / 88 | 4251 |
| | branch | 1164 / 1688 | 106 / 183 | 2 / 3 | 85 / 149 | 2531 |

Top-10 lists, order included, are identical for all 227 searches (warm). On the rerank-on
path the branch's refresh p90 is 120 ms: the first search after start-up walks every collection
once. The target of a tenth of the logged latency (rerank off ≤ 70 / 340 ms) is **not shown**.
The replay daemons are fresh and the machine did not push them out within 600 s: base cold was
only 2.8× its warm time, against 20× in the daemon's log, so this bench cannot reproduce the
memory-pressure loss that the footprint cut is aimed at. Cold rerank-off at 5 searches per path
does not separate the builds. Whether the 1.7 GB smaller footprint shortens cold searches under
real pressure is left to the daemon's own query log after installing the branch: compare
`embed` and `refresh` stage p50 / p90 over a week of `queries-YYYY-MM.jsonl` against the
figures above.

**The rerank decode floor (2026-12-18).** Can a warm rerank-on search get ten times faster
(≤ 70 / 130 ms) with the same ranking? No. Same machine, GPU idle, base `475084d`, 232 logged
searches (rerank on 90, off 142): rerank-on takes p50 697–711 / p90 1222–1243 ms over two warm
runs, 96 % of it in the rerank stage.

- **The GPU decodes at one rate.** A probe evaluated 40 documents of 256 tokens on the reranker
  model at 9.0–10.8k tokens/s in every shape tried: one context or four, 4 to 40 sequences in one
  context, batch sizes from 1,024 to 10,240, flash attention on or off. More contexts or bigger
  batches only remove per-call overhead: a 64-token document took 11.3 ms alone and 6.0 ms in a
  batch of 16, a 256-token one 28.2 ms and 24.9 ms.
- **Today's cost per document.** `floor --label base --docs 8,40 --tokens 32,64,128,256` fits
  ms/doc = 9.0 + 0.089 × tokens at 40 documents.
- **What a search sends.** A trace of the replay counted 141 rerank calls for the 90 searches,
  8 documents per call at the median (27 at p90), with the median document at the 256-token cap:
  432,430 document tokens in 57.7 s of rerank time. At 0.089 ms per token, decoding alone is
  38.5 s, two thirds of it. Removing every other cost would make rerank 1.5× faster, not 10×.
- **Batched decoding, tried.** A proof of concept (branch `poc/rerank-batch-decode`, not merged)
  scores a rerank call on one plain context with 16 sequences of 1,024 tokens and reads the
  yes/no logits of the last token through `controlledEvaluate`, which is public API. Top-10 lists,
  order included, were identical for all 232 searches. Rerank-on went from p50 711 to 656 ms and
  697 to 666 ms in two paired runs, p90 from 1222 to 1359 ms and 1243 to 1388 ms, and footprint
  from 2783–2853 MB to 4731–5802 MB. With 8 sequences of 768 tokens it was p50 735 → 697 ms,
  p90 1312 → 1445 ms.
- **Batched decoding, tuned.** A second version queues every evaluation of a round in the same
  tick, so a round is one decode, uses 14 sequences of 640 tokens and keeps one ranking context
  instead of four. Three paired warm runs (medians): rerank-on p50 684 → 633 ms (−7 %), p90
  1189 → 1225 ms, footprint 2652–2914 → 2813–3668 MB, top-10 identical for all 232. `floor`
  shows more (8 documents of 256 tokens 280 → 216 ms, 27 documents 863 → 749 ms) because it
  repeats one query, which every sequence then already holds. With a new query per call each
  sequence evaluates the query again: 287 → 225 ms at 8 documents and 962 → 902 ms at 27.
  Evaluating the query once and copying it to the other sequences
  (`_copyStateFromOtherSequence`) was slower (255 and 931 ms), moved scores by up to 2.5e-3
  and changed the order at 27 documents. Not adopted: 7 % at the median, nothing at p90, and
  about 770 MB more memory.

Within 70 ms the GPU decodes about 800 tokens, and one rerank call sends 2,048 document tokens at
the median. Getting there means fewer candidates, a lower token cap or a smaller model. Each of those changes the
ranking, so it is a quality decision to judge with Stages 1–4, not a speed-up.

To reproduce:

```sh
node scripts/bench-replay.mjs prep                       # QMD_REPLAY_LOG_DIR / QMD_REPLAY_LIMIT_ROWS to pick logs
node scripts/bench-replay.mjs build --label base         # on the base commit; again per change
node scripts/bench-replay.mjs run --label base --vs new --mode warm --runs 3
node scripts/bench-replay.mjs run --label base --vs new --mode cold --idle 600 --n 6
node scripts/bench-replay.mjs report --labels base,new --mode warm
node scripts/bench-replay.mjs diff --base base --new new
node scripts/bench-replay.mjs floor --label new --compare
```
