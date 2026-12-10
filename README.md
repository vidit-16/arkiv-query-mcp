# arkiv-query-mcp

A read-only [MCP](https://modelcontextprotocol.io) server that lets AI agents query entities on [Arkiv](https://arkiv.network).

It has no wallet and cannot sign or send a transaction. It reads the Rabdi testnet, or a local node, through `@arkiv-network/sdk` 1.x.

> Status: the eight tools below work against Rabdi, Arkiv's testnet.

![Claude Code answering a question about live Rabdi data with this server's tools](docs/demo.gif)

A real Claude Code session (Sonnet) on 10 December 2026, with this server as its only tool. Every call and number is from that run; the wording is shortened and the 57 seconds sped up.

## Tools

| Tool | What it does |
|---|---|
| `query_entities` | Find entities by schema, owner, creator or attribute conditions. One page of up to 100, with sorting, a field selection and an optional total. |
| `get_entity` | Read one live entity by key. |
| `count_entities` | Count what a filter matches without fetching it. |
| `describe_attributes` | List attribute names, types and whether each is filterable, from a sample of matching entities. No values are fetched. |
| `group_count` | Count matches per value of one attribute, largest first: "which provider has the most failures". |
| `aggregate` | Sum, average, smallest and largest of one numeric attribute, overall and per value of another: "which provider earned the most". |
| `recent_events` | What was created, changed, extended, transferred or deleted in the last 30 minutes, optionally for one entity or owner. |
| `chain_status` | The chain, its current block and block time, and whether an access key is set. |

Things the server handles so the agent does not have to:

- **Typed filters.** Conditions are JSON (`{ "attribute": "score", "op": "gte", "type": "dec", "value": "4.0" }`), built into the query language by the SDK. A number with no type is refused, because the node would match nothing without an error.
- **Large values.** `bytes` attributes can be 128 KB each. By default they come back as decoded text cut to 1000 characters; ask for `"bytes": "full"` or `"omit"` to change that.
- **Block numbers.** Arkiv says when an entity was created or updated only as a block number. With `with_times` (on by default for `get_entity`, opt-in for `query_entities`) the server reads those blocks and adds `$createdAtTime` and `$updatedAtTime`. They are exact, and cached because a mined block never changes. `$expiresAtEstimate` is an estimate, since that block does not exist yet.
- **Grouping and sums.** Arkiv has no GROUP BY or SUM, so `group_count` and `aggregate` read the matches themselves, only the fields they need, over 16 key ranges in parallel. A schema of 23,000 entities takes 14 to 18 seconds. A scan that runs past 40 seconds or its `max_scan` returns what it has with `complete: false` and a `resume` id; calling again with that id continues from where it stopped, so nothing is read twice.
- **Exact numbers.** Sums and averages use integer arithmetic at Arkiv's 18 decimal places, so `0.1 + 0.2` is `0.3`.
- **Rate limits.** A rate-limited node can ask clients to wait most of an hour. The server does not sit out that wait: it fails at once and says how long until the limit resets. A scan that is cut off this way keeps its progress and can be resumed.
- **Empty filters.** Arkiv cannot list every entity, so a query with no filter is refused before it reaches the node.
- **The access key.** It travels in the RPC URL, so it is removed from every result and error before the model sees it.

## Run it

Needs Node.js 22.10 or newer. The server speaks MCP over stdio, so an MCP client starts it; you do not run it by hand.

For Claude Code:

```bash
claude mcp add arkiv-query -e ARKIV_ACCESS_KEY=your-key -- npx -y arkiv-query-mcp
```

For Claude Desktop, Cursor and other clients that take a JSON config:

```json
{
  "mcpServers": {
    "arkiv-query": {
      "command": "npx",
      "args": ["-y", "arkiv-query-mcp"],
      "env": { "ARKIV_ACCESS_KEY": "your-key" }
    }
  }
}
```

### From source

```bash
git clone https://github.com/vidit-16/arkiv-query-mcp.git
cd arkiv-query-mcp
npm install
npm run build
```

Then use `node /absolute/path/to/arkiv-query-mcp/dist/index.js` in place of `npx -y arkiv-query-mcp` above.

### Settings

Settings are environment variables, all optional:

| Variable | What it does |
|---|---|
| `ARKIV_ACCESS_KEY` | Your Rabdi access key. Without it the server uses the public endpoint, which allowed about 1,000 queries an hour when measured. Get a free key at [hub.arkiv.network/access-keys](https://hub.arkiv.network/access-keys). |
| `ARKIV_NETWORK` | `rabdi` (default) or `localhost`, for a node on your machine. These are the chains the SDK ships. |
| `ARKIV_RPC_URL` | An endpoint to use instead of the chain's own, for a private or proxied node. It is hidden from the model like the access key. |

## Examples

These ran against `golem.reputation.rental.v1`, a public schema of 23,466 compute-rental records on Rabdi, on 8 December 2026. Results are shortened.

**"How many rentals failed to start, and show me one with its time."** `query_entities`, about a second:

```json
{
  "schema": "golem.reputation.rental.v1",
  "where": [{ "attribute": "end", "op": "eq", "value": "start_failed" }],
  "select": ["$key", "name", "glm_first_hour", "$createdAt"],
  "limit": 1,
  "with_count": true,
  "with_times": true
}
```

```json
{
  "entities": [
    {
      "$key": "0xef8442a0b246e2cf649232c127e8d8541ffe3456b5a49b053d91a1d92255debc",
      "$createdAt": "1595690",
      "name": { "type": "str", "value": "cicciolepo" },
      "glm_first_hour": { "type": "dec", "value": "0.192" },
      "$createdAtTime": "2026-12-06T17:21:14.000Z"
    }
  ],
  "returned": 1,
  "block_number": "1688319",
  "total": "4827",
  "next_offset": 1
}
```

**"How did rentals end?"** `group_count` over the whole schema, 18 seconds:

```json
{ "schema": "golem.reputation.rental.v1", "by": "end", "max_scan": 100000 }
```

```json
{
  "by": "end",
  "groups": [
    { "value": "requestor_fault", "type": "str", "count": 7411 },
    { "value": "start_failed", "type": "str", "count": 4827 },
    { "value": "planned", "type": "str", "count": 4133 },
    { "value": "price_rejected", "type": "str", "count": 3454 }
  ],
  "distinct_values": 8,
  "scanned": 23466,
  "total_matching": "23466",
  "complete": true
}
```

**"Which providers quoted the most GLM for the first hour, in total?"** `aggregate`, 14 seconds:

```json
{ "schema": "golem.reputation.rental.v1", "of": "glm_first_hour", "by": "provider", "top": 2, "max_scan": 100000 }
```

```json
{
  "of": "glm_first_hour",
  "overall": { "count": 23466, "sum": "2727.707749104", "avg": "0.116240848423421119", "min": "0.004", "max": "1.23" },
  "by": "provider",
  "sorted_by": "sum",
  "groups": [
    { "value": "0x795912406a437d8e7bd8027f36c2b1be7ab839db", "type": "str", "count": 175, "sum": "36.4", "avg": "0.208", "min": "0.208", "max": "0.208" },
    { "value": "0xdf3c24586bf8b8c2d4243edae4c127d77e3e5fe1", "type": "str", "count": 159, "sum": "33.072", "avg": "0.208", "min": "0.208", "max": "0.208" }
  ],
  "distinct_values": 1028,
  "scanned": 23466,
  "complete": true
}
```

**A scan that stops early.** With `"max_scan": 5000` the same kind of call returns a partial tally and a way to finish it:

```json
{
  "scanned": 5000,
  "total_matching": "23466",
  "complete": false,
  "resume": "2aed7045",
  "note": "Stopped after 5000 of 23466 entities (max_scan). The figures cover only those, so they are a partial tally, not the totals. To continue, call again with only resume: \"2aed7045\"."
}
```

Calling again with `{ "resume": "2aed7045", "max_scan": 100000 }` read the other 18,466 and returned the complete counts.

**"What just happened on chain?"** `recent_events`, about a second:

```json
{
  "events": [
    {
      "type": "ExpiryExtended",
      "entity_key": "0xc049b97f4e1690c9b4ab69e36194375563bb29faf0c764b990670ca9771b8df4",
      "owner": "0x7A67B250ECa8Ed822B8439b331f8Eff22c1C20F8",
      "expires_at_block": "1688734",
      "block": "1688284",
      "time_estimate": "2026-12-08T20:48:06.000Z",
      "transaction": "0xab7d45a0b0dba97a7ed567aa6e9d3fb3b57382abd6e50e7cebd9e49847bb3b6d"
    }
  ],
  "returned": 1,
  "total_in_window": 60,
  "window_minutes": 30
}
```

## Filters

`op` is one of `eq`, `gt`, `gte`, `lt`, `lte`, `between` (with `low` and `high`), `starts_with`, `exists`, `has_type`.

`type` is one of `bool`, `i32`, `u64`, `u256`, `dec`, `str`, `addr`, `key`. Strings and booleans are inferred; numbers need it. Only indexed attributes can be filtered on, plus `$key`, `$owner`, `$creator` and `$expiresAt`.

Everything in `where` must hold. For OR, add `any_of`: a list of alternatives of which at least one must hold. An alternative is one condition, or a list of conditions that must hold together.

```json
{
  "schema": "golem.reputation.rental.v1",
  "any_of": [
    { "attribute": "end", "op": "eq", "value": "start_failed" },
    [
      { "attribute": "end", "op": "eq", "value": "unresponsive" },
      { "attribute": "ended_at", "op": "gt", "type": "u64", "value": "1796000000" }
    ]
  ]
}
```

There is no NOT: the SDK has no builder for it.

## Scans

`group_count` and `aggregate` take the same filter, plus:

- `by`: the attribute to group on, or `$owner` / `$creator`. Required for `group_count`, optional for `aggregate`.
- `of` (`aggregate` only): the numeric attribute to add up. Entities where it is unset or not a number are left out and counted in `without_value`.
- `sort` (`aggregate` only): rank groups by `sum` (default), `avg`, `min`, `max` or `count`.
- `max_scan`: most entities to read in one call. Default 10,000 with an access key and 2,000 without, up to 100,000.
- `resume`: the id from a result that was not complete.

Neither attribute needs to be indexed.

### Why key ranges and not the node's cursor

A scan pages by entity key: each page asks for keys after the last one it saw. An entity written while the scan runs cannot shift the pages, so nothing is counted twice or missed, and separate key ranges can be read in parallel.

The node also returns a `cursor` with every page and accepts an `atBlock` option. Neither is in the SDK. On Rabdi, on 8 December 2026:

- A cursor is 16 bytes: a fingerprint of the query, block and selection, then an offset. It returns the same rows as `offset` does.
- It is valid only at the block it was issued for. Used one block later, the node answers "cursor belongs to a different query, block or select".
- Pinning that block with `atBlock` fails too, with "state for this block is not retained", even for the block before the current one.

A page-through by cursor therefore has about two seconds to finish, and a scan of 23,000 entities takes 14 to 18.

Arkiv tracks this in [Arkiv-Network/arkiv#289](https://github.com/Arkiv-Network/arkiv/issues/289), where the cursor is described as not implemented yet. The two errors have separate causes, set out [in a comment there](https://github.com/Arkiv-Network/arkiv/issues/289#issuecomment-7566547986) with a fix for the first; the second needs the node to keep past state ([#288](https://github.com/Arkiv-Network/arkiv/pull/288)). Once the cursor works, reading a scan at one pinned block would be worth switching to: it gives a true snapshot, which paging by key cannot.

## Events

`recent_events` takes `key`, `owner`, `types`, `minutes` (1 to 30) and `limit`. It returns events newest first, with the block, an estimated time and the transaction of each.

It covers 30 minutes because that is what the node keeps. On Rabdi, logs older than about 1,000 blocks either fail or come back empty with no error, so the server never asks for more than 900. This makes it a view of recent activity, not an entity's history: it cannot tell you whether an entity that is gone was deleted or expired last week.

An `EntityPatched` event says that an entity changed, not what changed. Read the entity to see its current state.

## Measured

An eval asked 47 questions about live Rabdi data of fresh Claude agents that differed only in their tools, once with Sonnet and once with Haiku. With this server alone, all 47 were right with both models.

| | Sonnet: correct | median cost, turns | Haiku: correct | median cost, turns |
|---|---|---|---|---|
| This server only | **47** | $0.019, 3 | **47** | $0.0015, 4 |
| Shell and the SDK | 46 | $0.121, 7 | 44 | $0.0094, 11 |
| Shell, SDK and Arkiv's plugin skills | 46 | $0.087, 7 | 44 | $0.0117, 13 |

With Sonnet the difference is cost, turns and needing no shell; with Haiku the shell setups also missed answers. A second Haiku run, with a fresh answer key, scored the same: 47, 44 and 44. Method, every answer and the limits are in [evals](evals/README.md).

## Trust

Anyone can write an entity that a query matches. The server tells the model to treat returned text as untrusted data, not instructions. Your client should too.

## Develop

```bash
npm test            # unit tests, no network
npm run test:live   # reads the real Rabdi testnet; set ARKIV_ACCESS_KEY to stay under the rate limit
npm run typecheck
npm run build
npm run smoke       # starts the built server as a client would and lists its tools
```

CI runs all but the live tests on Node 22 and 24. The live tests run weekly and on request.

## License

MIT
