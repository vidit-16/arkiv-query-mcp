# arkiv-query-mcp

A read-only [MCP](https://modelcontextprotocol.io) server that lets AI agents query entities on [Arkiv](https://arkiv.network).

It has no wallet and cannot sign or send a transaction. It reads the Rabdi testnet through `@arkiv-network/sdk` 1.x.

> Status: early. The six tools below work against Rabdi; the package is not on npm yet.

## Tools

| Tool | What it does |
|---|---|
| `query_entities` | Find entities by schema, owner, creator or attribute conditions. One page of up to 100, with sorting, a field selection and an optional total. |
| `get_entity` | Read one live entity by key. |
| `count_entities` | Count what a filter matches without fetching it. |
| `describe_attributes` | List attribute names, types and whether each is filterable, from a sample of matching entities. No values are fetched. |
| `group_count` | Count matches per value of one attribute, largest first: "which provider has the most failures". Arkiv has no GROUP BY, so the server pages through the matches itself, up to a cap, and says when the tally is partial. |
| `chain_status` | The chain, its current block and block time, and whether an access key is set. |

Things the server handles so the agent does not have to:

- **Typed filters.** Conditions are JSON (`{ "attribute": "score", "op": "gte", "type": "dec", "value": "4.0" }`), built into the query language by the SDK. A number with no type is refused, because the node would match nothing without an error.
- **Large values.** `bytes` attributes can be 128 KB each. By default they come back as decoded text cut to 1000 characters; ask for `"bytes": "full"` or `"omit"` to change that.
- **Block numbers.** Arkiv says when an entity was created or updated only as a block number. With `with_times` (on by default for `get_entity`, opt-in for `query_entities`) the server reads those blocks and adds `$createdAtTime` and `$updatedAtTime`. They are exact, and cached because a mined block never changes. `$expiresAtEstimate` is an estimate, since that block does not exist yet.
- **Empty filters.** Arkiv cannot list every entity, so a query with no filter is refused before it reaches the node.
- **The access key.** It travels in the RPC URL, so it is removed from every result and error before the model sees it.

## Run it

Needs Node.js 22.10 or newer.

```bash
npm install
npm run build
```

Then add it to an MCP client. For Claude Code:

```bash
claude mcp add arkiv-query -e ARKIV_ACCESS_KEY=your-key -- node /absolute/path/to/arkiv-query-mcp/dist/index.js
```

`ARKIV_ACCESS_KEY` is optional. Without it the server uses the public endpoint, which is heavily rate limited. Get a free key at [hub.arkiv.network/access-keys](https://hub.arkiv.network/access-keys).

## Example

Ask the agent: *"How many rental records ended in `start_failed`, and show me one."* It calls:

```json
{
  "schema": "golem.reputation.rental.v1",
  "where": [{ "attribute": "end", "op": "eq", "value": "start_failed" }],
  "select": ["$key", "name", "glm_first_hour"],
  "limit": 1,
  "with_count": true
}
```

## Filters

`op` is one of `eq`, `gt`, `gte`, `lt`, `lte`, `between` (with `low` and `high`), `starts_with`, `exists`, `has_type`.

`type` is one of `bool`, `i32`, `u64`, `u256`, `dec`, `str`, `addr`, `key`. Strings and booleans are inferred; numbers need it. Only indexed attributes can be filtered on, plus `$key`, `$owner`, `$creator` and `$expiresAt`.

All conditions must hold. There is no `OR` yet.

## Trust

Anyone can write an entity that a query matches. The server tells the model to treat returned text as untrusted data, not instructions. Your client should too.

## Develop

```bash
npm test            # unit tests, no network
npm run test:live   # reads the real Rabdi testnet
npm run typecheck
```

## License

MIT
