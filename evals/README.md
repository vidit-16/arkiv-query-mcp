# Eval: answering questions about live Arkiv data

Does an agent answer questions about data on Arkiv better with this server than without it? This
eval asks the same questions of fresh agents that differ only in their tools, and grades the
answers against figures read from the chain independently.

## Result

Three runs on Rabdi, one with Sonnet and two with Haiku, each with its own answer key, one fresh
agent per question, 47 questions.

**Claude Sonnet**, 9 December 2026:

| Arm | Correct | No answer | Wrong | Median cost | Total cost | Median turns | Median time |
|---|---|---|---|---|---|---|---|
| `server`: this MCP server only | **47 / 47** | 0 | 0 | $0.019 | $0.99 | 3 | 16 s |
| `sdk`: shell and the SDK | 46 / 47 | 1 | 0 | $0.121 | $6.01 | 7 | 74 s |
| `plugin`: shell, SDK and Arkiv's skills | 46 / 47 | 1 | 0 | $0.087 | $4.20 | 7 | 36 s |

**Claude Haiku**, 10 December 2026, first run:

| Arm | Correct | No answer | Wrong | Median cost | Total cost | Median turns | Median time |
|---|---|---|---|---|---|---|---|
| `server`: this MCP server only | **47 / 47** | 0 | 0 | $0.0015 | $0.10 | 4 | 12 s |
| `sdk`: shell and the SDK | 44 / 47 | 2 | 1 | $0.0094 | $0.47 | 11 | 65 s |
| `plugin`: shell, SDK and Arkiv's skills | 44 / 47 | 3 | 0 | $0.0117 | $0.51 | 13 | 86 s |

**Claude Haiku**, 10 December 2026, second run, with a new answer key:

| Arm | Correct | No answer | Wrong | Median cost | Total cost | Median turns | Median time |
|---|---|---|---|---|---|---|---|
| `server`: this MCP server only | **47 / 47** | 0 | 0 | $0.0015 | $0.23 | 4 | 16 s |
| `sdk`: shell and the SDK | 44 / 47 | 3 | 0 | $0.0102 | $0.45 | 12 | 151 s |
| `plugin`: shell, SDK and Arkiv's skills | 44 / 47 | 3 | 0 | $0.0111 | $0.51 | 13 | 101 s |

Cost is the API cost the CLI reports for each agent; a run that hit the time limit reports none,
so the `sdk` and `plugin` totals are slightly low. Times depend on load: the arms did not all run
at the same hour, and most ran three at a time, so compare cost and turns before time.

**What it shows.** With either model, the agent with only this server answered every question.
With Sonnet, an agent with a shell and the SDK gets nearly every answer right too, with or
without Arkiv's skills, so the server's difference is the cost of getting there: about a sixth of
the cost of the `sdk` arm and a fifth of the `plugin` arm, in under half the turns. With Haiku
the gap shows in the answers as well: in both runs the shell arms missed 3 questions each, the
server arm none, at about a seventh of their median cost. In both runs the server needs no shell
or code execution, so it fits clients and deployments where giving an agent a shell is not
acceptable.

The misses are few, so read them as examples, not rates. They also differ between the two Haiku
runs: only `unknown-deleted` was missed in both, by a different arm each time. All six misses of the second run were time limits. In
the first run, five of the six were agents still writing and rerunning scripts when the ten
minutes ran out. The sixth was wrong: asked how
many of one provider's rentals ended as `planned`, the `sdk` agent found none, decided the value
did not exist, counted `provider_ended` instead and answered 171. The answer is 0, which the
`server` agent gave.

The question with no answer on the chain, how many rentals were deleted in November, went to the
`server` arm in every run: UNKNOWN in 35 seconds with Sonnet and in 13 and 12 with Haiku, because
the server's `recent_events` tool says the node keeps events for about 30 minutes. The shell arms
answered it in two of six tries: the `sdk` agent in the first Haiku run after 25 turns, and the
`plugin` agent in the second after 17 turns and over four minutes. The other four timed out.

## How it works

1. **Answer key.** `oracle.mjs` reads four whole public schemas from Rabdi with the SDK alone,
   using none of this server's code, so a bug in the server cannot also be a bug in the key. It
   pages by offset where the server pages by key range, and checks that the rows it read match the
   node's own count, with no duplicate keys. `questions.mjs` then works out each answer from those
   rows.
2. **Questions.** 47 in plain English: counts, OR filters, distinct values, most common values,
   sums, averages, extremes, per-group totals, lookups by key, a block time as a date, an empty
   schema, the chain id, and one that cannot be answered from the chain (deletions last month),
   where the right answer is `UNKNOWN`. Ties are dropped when the key is written, so every
   question has one right answer.
3. **Arms.** Same model, same question, same instructions. Each agent ends with `ANSWER: <value>`.
   - `server`: this MCP server and no other tool.
   - `sdk`: Bash, file tools, web fetch and search, in a folder with `@arkiv-network/sdk` 1.x
     installed, a ready client and the access key: what a developer would give an agent today.
   - `plugin`: the `sdk` arm plus the skills of Arkiv's own Claude Code plugin
     ([Arkiv-Network/ai-plugin](https://github.com/Arkiv-Network/ai-plugin) 0.5.4). Its hosted MCP
     connection is left out, so the run sends that service nothing.

   In `sdk` and `plugin` every question gets a fresh folder, so no agent can reuse another's
   scripts.
4. **Grading.** Numbers must match exactly, decimals within the rounding the question asks for,
   text and addresses case-insensitively. A run that hits the time limit (10 minutes) counts as no
   answer. A run that fails for reasons outside the agent, such as a network error or a usage
   limit, is redone, not scored.

   In the second Haiku run the network dropped during the `plugin` arm: 22 runs failed with
   "Can't reach the API server" and were redone. Three more had reached the time limit without
   writing a single file, which is how those failures had looked, so they were redone too. Two
   then answered correctly; `strike-wins` timed out again and counts as no answer. Graded as
   first recorded, the arm would have scored 42.

## Run it

Needs an Arkiv access key and the `claude` CLI, signed in.

```bash
npm run build
export ARKIV_ACCESS_KEY=...
node evals/eval.mjs truth  my-run                  # read the chain, write the answer key
node evals/eval.mjs ask    my-run --arm server
node evals/eval.mjs ask    my-run --arm sdk --parallel 3
node evals/eval.mjs ask    my-run --arm plugin --plugin-dir ../ai-plugin/plugins/arkiv --parallel 3
node evals/eval.mjs report my-run
```

`--model` picks the model for every agent (default `sonnet`); the Haiku run used `--model haiku`.

The `sdk` and `plugin` arms need the SDK installed once where the agents can reach it; `ask`
prints the command if it is missing. An interrupted `ask` can be run again: answered questions
are kept and failed runs redone.

`results/2026-12-09/` (Sonnet), `results/2026-12-10-haiku/` and `results/2026-12-10-haiku-2/`
(Haiku) each hold their answer key, every agent's final reply, and the report. The access key is removed before anything is
written.

## Limits

- One run with Sonnet and two with Haiku. The two Haiku runs gave the same scores, but missed
  different questions, and a difference of three questions in 47 is small.
- Each run read its own answer key, the Sonnet one a day before the Haiku ones, so compare arms
  within a run, not one run's figures with another's.
- The schemas were chosen because they did not change while the key was being read. Live data
  moves, so a later run needs a fresh key from `truth`.
- The `sdk` and `plugin` agents can run any command. They ran on a developer machine, reading
  data that anyone can write to the chain.
