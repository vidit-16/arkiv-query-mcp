import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { describe, expect, test } from "vitest"
import { formatBytes, PREVIEW_LIMIT, toJson } from "../src/format.js"
import { createServer, redact } from "../src/server.js"
import type { ArkivReader, ToolContext } from "../src/tools.js"

const KEY = `0x${"ab".repeat(32)}`
const hex = (text: string) => `0x${Buffer.from(text, "utf8").toString("hex")}`

type Call = { query: string; options: Record<string, unknown> }

function fakeReader(overrides: Partial<ArkivReader> = {}) {
  const calls: Call[] = []
  const reader: ArkivReader = {
    async query(expression, options) {
      calls.push({ query: String(expression), options })
      return { entities: [], blockNumber: 7n, count: options.count ? 0n : undefined }
    },
    async getEntity(key) {
      return { $key: key, $expiresAt: 99n, $attributes: {} }
    },
    async getBlock({ blockNumber }) {
      return { timestamp: 1_700_000_000n - (10n - blockNumber) * 2n }
    },
    async getBlockTiming() {
      return { currentBlock: 10n, currentBlockTime: 1_700_000_000, blockDuration: 2 }
    },
    async getLogs() {
      return []
    },
    ...overrides,
  }
  return { reader, calls }
}

async function connect(reader: ArkivReader, accessKey?: string) {
  const context: ToolContext = {
    reader,
    chain: { id: 7794095, name: "Rabdi", explorer: "https://rabdi.explorer.arkiv.network" },
    hasAccessKey: Boolean(accessKey),
  }
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  await createServer(context, accessKey).connect(serverSide)
  const client = new Client({ name: "test", version: "0" })
  await client.connect(clientSide)
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args })
    const text = (result.content as { text: string }[])[0]?.text ?? ""
    return { isError: result.isError === true, text, json: () => JSON.parse(text) }
  }
  return { client, call }
}

describe("server", () => {
  test("offers eight tools, all marked read-only", async () => {
    const { client } = await connect(fakeReader().reader)
    const { tools } = await client.listTools()
    expect(tools.map((tool) => tool.name).sort()).toEqual([
      "aggregate",
      "chain_status",
      "count_entities",
      "describe_attributes",
      "get_entity",
      "group_count",
      "query_entities",
      "recent_events",
    ])
    for (const tool of tools) {
      expect(tool.annotations?.readOnlyHint).toBe(true)
      expect(tool.annotations?.destructiveHint).toBe(false)
      expect(tool.annotations?.idempotentHint).toBe(true)
      expect(tool.annotations?.openWorldHint).toBe(true)
    }
  })

  test("query_entities sends the filter, selection, sort and page", async () => {
    const { reader, calls } = fakeReader({
      async query(expression, options) {
        calls.push({ query: String(expression), options })
        return {
          entities: [{ $key: KEY, title: { type: "str", value: "Hello" } }],
          blockNumber: 42n,
          count: 3n,
        }
      },
    })
    const { call } = await connect(reader)
    const result = await call("query_entities", {
      schema: "posts",
      where: [{ attribute: "score", op: "gt", type: "dec", value: "4" }],
      select: ["$key", "title"],
      order_by: { attribute: "$key" },
      limit: 1,
      offset: 2,
      with_count: true,
    })

    expect(result.isError).toBe(false)
    expect(calls[0]?.query).toBe("arkiv.schema = str('posts') AND score > dec(4)")
    expect(calls[0]?.options).toMatchObject({
      select: { $key: true, title: true },
      limit: 1,
      offset: 2,
      count: true,
    })
    expect(result.json()).toEqual({
      entities: [{ $key: KEY, title: { type: "str", value: "Hello" } }],
      returned: 1,
      block_number: "42",
      total: "3",
      next_offset: 3,
    })
  })

  test("any_of reaches the node as an OR, through the tool's own input checks", async () => {
    const { reader, calls } = fakeReader()
    const { call } = await connect(reader)
    const result = await call("count_entities", {
      schema: "posts",
      any_of: [
        { attribute: "state", op: "eq", value: "open" },
        [
          { attribute: "state", op: "eq", value: "closed" },
          { attribute: "score", op: "gte", type: "i32", value: 5 },
        ],
      ],
    })
    expect(result.isError).toBe(false)
    expect(calls[0]?.query).toBe(
      "arkiv.schema = str('posts') AND (state = str('open') OR state = str('closed') AND score >= i32(5))",
    )
  })

  test("query_entities defaults to everything, 20 a page, and no next_offset on a short page", async () => {
    const { reader, calls } = fakeReader()
    const { call } = await connect(reader)
    const result = await call("query_entities", { schema: "posts" })
    expect(calls[0]?.options).toMatchObject({ select: "*", limit: 20 })
    expect(calls[0]?.options).not.toHaveProperty("offset")
    expect(result.json()).toEqual({ entities: [], returned: 0, block_number: "7" })
  })

  test("an empty filter is an error the model can act on, and never reaches the node", async () => {
    const { reader, calls } = fakeReader()
    const { call } = await connect(reader)
    const result = await call("query_entities", {})
    expect(result.isError).toBe(true)
    expect(result.text).toMatch(/at least one filter/)
    expect(calls).toHaveLength(0)
  })

  test("a page over 100 is rejected", async () => {
    const { call } = await connect(fakeReader().reader)
    const result = await call("query_entities", { schema: "posts", limit: 101 })
    expect(result.isError).toBe(true)
  })

  test("count_entities returns the total as a string", async () => {
    const { reader, calls } = fakeReader({
      async query(expression, options) {
        calls.push({ query: String(expression), options })
        return { entities: [], blockNumber: 9n, count: 12345678901234567890n }
      },
    })
    const { call } = await connect(reader)
    const result = await call("count_entities", { creator: "0x000000000000000000000000000000000000dEaD" })
    expect(result.json()).toEqual({ total: "12345678901234567890", block_number: "9" })
    expect(calls[0]?.options).toMatchObject({ count: true, limit: 1 })
  })

  test("get_entity checks the key before asking the node", async () => {
    const { call } = await connect(fakeReader().reader)
    expect((await call("get_entity", { key: "0x1234" })).text).toMatch(/64 hex characters/)
    expect((await call("get_entity", { key: KEY, with_times: false })).json()).toEqual({
      $key: KEY,
      $expiresAt: "99",
      $attributes: {},
    })
  })

  test("a missing entity comes back as an error, not a crash", async () => {
    const { reader } = fakeReader({
      async getEntity() {
        throw Object.assign(new Error("No live entity with key"), { name: "NoEntityFoundError" })
      },
    })
    const { call } = await connect(reader)
    const result = await call("get_entity", { key: KEY })
    expect(result.isError).toBe(true)
    expect(result.text).toBe("NoEntityFoundError: No live entity with key")
  })

  test("describe_attributes merges what the sample holds, without values", async () => {
    const { reader, calls } = fakeReader({
      async query(expression, options) {
        calls.push({ query: String(expression), options })
        return {
          entities: [
            { $attributeSchema: { score: { type: "i32", indexed: true }, body: { type: "bytes", indexed: false } } },
            { $attributeSchema: { score: { type: "dec", indexed: true } } },
          ],
          blockNumber: 5n,
          count: 40n,
        }
      },
    })
    const { call } = await connect(reader)
    const result = await call("describe_attributes", { schema: "posts" })
    expect(calls[0]?.options).toMatchObject({ select: { $attributeSchema: true }, limit: 50 })
    expect(result.json()).toEqual({
      attributes: [
        { name: "body", types: ["bytes"], filterable: false, in_sampled_entities: 1 },
        { name: "score", types: ["dec", "i32"], filterable: true, in_sampled_entities: 2 },
      ],
      sampled: 2,
      total_matching: "40",
      block_number: "5",
    })
  })

  test("chain_status reports the chain and whether a key is set", async () => {
    const { call } = await connect(fakeReader().reader)
    expect((await call("chain_status")).json()).toMatchObject({
      chain: "Rabdi",
      chain_id: 7794095,
      current_block: "10",
      current_block_time: "2023-11-14T22:13:20.000Z",
      block_duration_seconds: 2,
      access_key: expect.stringMatching(/^none/),
    })
  })

  test("a rate limit tells the model to wait and how to get a key", async () => {
    const { reader } = fakeReader({
      async query() {
        throw new Error("HTTP request failed. Status: 429 ANON_COST_LIMITED")
      },
    })
    const { call } = await connect(reader)
    const result = await call("count_entities", { schema: "posts" })
    expect(result.isError).toBe(true)
    expect(result.text).toMatch(/Rate limited/)
    expect(result.text).toMatch(/do not retry at once/)
    expect(result.text).not.toMatch(/resets in/)
  })

  test("a rate limit says when it resets, when the node told us", async () => {
    const { reader } = fakeReader({
      async query() {
        throw new Error("HTTP request failed. Status: 429 ANON_COST_LIMITED")
      },
    })
    const context: ToolContext = {
      reader,
      chain: { id: 1, name: "Test" },
      hasAccessKey: false,
      rateLimit: { resetsAt: Date.now() + 46.5 * 60_000 },
    }
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
    await createServer(context).connect(serverSide)
    const client = new Client({ name: "test", version: "0" })
    await client.connect(clientSide)
    const result = await client.callTool({ name: "count_entities", arguments: { schema: "posts" } })
    expect((result.content as { text: string }[])[0]?.text).toMatch(/resets in about 47 minutes/)
  })

  test("the access key never reaches the model, in errors or in results", async () => {
    const secret = "sdk_live/key 1"
    const url = `https://rpc.example/${encodeURIComponent(secret)}`
    const { reader } = fakeReader({
      async query() {
        throw new Error(`HTTP request failed. URL: ${url}`)
      },
      async getEntity() {
        return { note: `fetched with ${secret}` }
      },
    })
    const { call } = await connect(reader, secret)
    const failed = await call("count_entities", { schema: "posts" })
    expect(failed.text).not.toContain(secret)
    expect(failed.text).not.toContain(encodeURIComponent(secret))
    expect(failed.text).toContain("https://rpc.example/***")
    expect((await call("get_entity", { key: KEY })).text).not.toContain(secret)
  })
})

describe("redact", () => {
  test("hides every secret it is given", () => {
    expect(redact("key-1 at https://node.example/p", ["key-1", "https://node.example/p"])).toBe("*** at ***")
  })

  test("leaves text alone when there is no key", () => {
    expect(redact("nothing to hide", "")).toBe("nothing to hide")
    expect(redact("nothing to hide", undefined)).toBe("nothing to hide")
  })
})

describe("bytes formatting", () => {
  test("preview decodes text and cuts long values", () => {
    expect(formatBytes(hex("héllo"), "preview")).toEqual({ type: "bytes", size: 6, text: "héllo" })
    const long = formatBytes(hex("a".repeat(PREVIEW_LIMIT + 5)), "preview")
    expect(long).toMatchObject({ size: PREVIEW_LIMIT + 5, truncated: true })
    expect((long as { text: string }).text).toHaveLength(PREVIEW_LIMIT)
  })

  test("binary data stays hex", () => {
    expect(formatBytes("0xff00", "preview")).toEqual({ type: "bytes", size: 2, hex: "0xff00" })
    expect(formatBytes("0xff00", "full")).toEqual({ type: "bytes", size: 2, hex: "0xff00" })
  })

  test("full keeps everything, omit keeps only the size", () => {
    const value = hex("a".repeat(PREVIEW_LIMIT + 5))
    expect((formatBytes(value, "full") as { text: string }).text).toHaveLength(PREVIEW_LIMIT + 5)
    expect(formatBytes(value, "omit")).toEqual({ type: "bytes", size: PREVIEW_LIMIT + 5 })
  })

  test("toJson handles bigints, nested bytes and unset fields", () => {
    expect(
      toJson(
        { $expiresAt: 5n, gone: undefined, $attributes: { body: { type: "bytes", value: hex("hi") }, n: { type: "u64", value: 9n } } },
        "preview",
      ),
    ).toEqual({
      $expiresAt: "5",
      $attributes: { body: { type: "bytes", size: 2, text: "hi" }, n: { type: "u64", value: "9" } },
    })
  })
})
