# Eval: answering questions about live Arkiv data

Does an agent answer questions about data on Arkiv better with this server than without it? This
eval asks the same questions of fresh agents that differ only in their tools, and grades the
answers against figures read from the chain independently.

## Result

Run of 9 December 2026 on Rabdi, Claude Sonnet, one fresh agent per question, 47 questions:

| Arm | Correct | No answer | Wrong | Median cost | Total cost | Median turns | Median time |
|---|---|---|---|---|---|---|---|
| `server`: this MCP server only | **47 / 47** | 0 | 0 | $0.019 | $0.99 | 3 | 16 s |
| `sdk`: shell and the SDK | 46 / 47 | 1 | 0 | $0.121 | $6.01 | 7 | 74 s |
| `plugin`: shell, SDK and Arkiv's skills | 46 / 47 | 1 | 0 | $0.087 | $4.20 | 7 | 36 s |

Cost is the API cost the CLI reports for each agent. Times depend on load: the arms ran at
different hours, the `sdk` and `plugin` arms three at a time, so compare cost and turns before
time.

**What it shows.** With a capable model, an agent with a shell and the SDK gets nearly every
answer right too, with or without Arkiv's skills. No arm gave a wrong number. What the server
changes is the cost of getting there: about a sixth of the cost of the `sdk` arm and a fifth of
the `plugin` arm, in under half the turns, and with no shell or code execution, so it fits
clients and deployments where giving an agent a shell is not acceptable. It is not evidence that
the server makes answers more accurate, and this run does not claim that.

The one question the arms split on is the one with no answer on the chain: how many rentals were
deleted in November. The `sdk` and `plugin` agents both spent the full ten minutes looking and
never answered. The `server` agent answered UNKNOWN in 35 seconds, because the server's
`recent_events` tool says the node keeps events for about 30 minutes. That is a single question,
so read it as an example, not a rate.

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

The `sdk` and `plugin` arms need the SDK installed once where the agents can reach it; `ask`
prints the command if it is missing. An interrupted `ask` can be run again: answered questions
are kept and failed runs redone.

`results/2026-12-09/` holds the answer key, every agent's final reply, and the report. The access
key is removed before anything is written.

## Limits

- One model, one run per question. A second model, or repeated runs, would show how stable these
  numbers are; this run does not.
- The schemas were chosen because they did not change while the key was being read. Live data
  moves, so a later run needs a fresh key from `truth`.
- The `sdk` and `plugin` agents can run any command. They ran on a developer machine, reading
  data that anyone can write to the chain.
