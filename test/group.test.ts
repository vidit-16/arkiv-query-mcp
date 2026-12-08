import { describe, expect, test } from "vitest"
import { type ArkivReader, groupCount, keyRanges, type ToolContext } from "../src/tools.js"

const keyOf = (n: number) => `0x${n.toString(16).padStart(64, "0")}`

/** A node holding `rows`, that pages by `$key > key(...)` and `limit` the way Arkiv does. */
function node(rows: Record<string, unknown>[], onQuery?: () => void) {
  const queries: { query: string; options: Record<string, unknown> }[] = []
  const sorted = rows
    .map((row, i) => ({ $key: keyOf(i + 1), ...row }))
    .sort((a, b) => (a.$key < b.$key ? -1 : 1))
  const reader = {
    async query(expression: unknown, options: Record<string, unknown>) {
      onQuery?.()
      const query = String(expression)
      queries.push({ query, options })
      const bound = (op: string) => new RegExp(`\\$key ${op} key\\((0x[0-9a-f]+)\\)`).exec(query)?.[1]
      const [gt, gte, lt] = [bound(">"), bound(">="), bound("<")]
      const matching = sorted.filter(
        (row) =>
          (gt === undefined || row.$key > gt) &&
          (gte === undefined || row.$key >= gte) &&
          (lt === undefined || row.$key < lt),
      )
      return {
        entities: matching.slice(0, options.limit as number),
        blockNumber: 77n,
        count: options.count ? BigInt(matching.length) : undefined,
      }
    },
  } as unknown as ArkivReader
  const context: ToolContext = { reader, chain: { id: 1, name: "Test" }, hasAccessKey: false }
  return { context, queries }
}

const str = (value: string) => ({ type: "str", value })

describe("group_count", () => {
  test("counts every match across pages, largest group first", async () => {
    const rows = Array.from({ length: 250 }, (_, i) => ({ provider: str(i % 5 === 0 ? "a" : i % 2 ? "b" : "c") }))
    const { context, queries } = node(rows)
    const result = await groupCount(context, { schema: "rentals", by: "provider" })

    expect(result).toEqual({
      by: "provider",
      groups: [
        { value: "b", type: "str", count: 100 },
        { value: "c", type: "str", count: 100 },
        { value: "a", type: "str", count: 50 },
      ],
      distinct_values: 3,
      scanned: 250,
      total_matching: "250",
      complete: true,
      block_number: "77",
    })
    // One count, then three pages: 100, 100 and the last 50.
    expect(queries).toHaveLength(4)
    expect(queries[0]?.options).toMatchObject({ select: { $key: true }, limit: 1, count: true })
    expect(queries[1]?.options).toMatchObject({ select: { $key: true, provider: true }, limit: 100 })
    expect(queries[1]?.query).toBe("arkiv.schema = str('rentals')")
    // Later pages continue after the last key seen.
    expect(queries[2]?.query).toBe(`arkiv.schema = str('rentals') AND $key > key(${keyOf(100)})`)
  })

  test("a large scan reads key ranges side by side and still counts each entity once", async () => {
    // Spread 3000 keys over the whole key space, as hashes are.
    const rows = Array.from({ length: 3000 }, (_, i) => ({
      $key: `0x${((i * 85) % 256).toString(16).padStart(2, "0")}${i.toString(16).padStart(62, "0")}`,
      end: str(i % 3 === 0 ? "failed" : "ok"),
    }))
    let running = 0
    let peak = 0
    const { context } = node(rows)
    const inner = context.reader.query.bind(context.reader)
    context.reader.query = async (...args) => {
      peak = Math.max(peak, ++running)
      await new Promise((resolve) => setTimeout(resolve, 1))
      try {
        return await inner(...args)
      } finally {
        running--
      }
    }
    const result = await groupCount(context, { schema: "rentals", by: "end", max_scan: 10000 })
    expect(result.groups).toEqual([
      { value: "ok", type: "str", count: 2000 },
      { value: "failed", type: "str", count: 1000 },
    ])
    expect(result).toMatchObject({ scanned: 3000, total_matching: "3000", complete: true })
    expect(peak).toBe(6)
  })

  test("key ranges cover the whole key space with no gap or overlap", () => {
    expect(keyRanges(1)).toEqual([{}])
    const ranges = keyRanges(4)
    expect(ranges[0]).toEqual({ before: `0x40${"0".repeat(62)}` })
    expect(ranges[3]).toEqual({ from: `0xc0${"0".repeat(62)}` })
    for (let i = 1; i < ranges.length; i++) expect(ranges[i]?.from).toBe(ranges[i - 1]?.before)
  })

  test("stops at max_scan and says the tally is partial", async () => {
    const { context, queries } = node(Array.from({ length: 500 }, (_, i) => ({ end: str(i < 150 ? "x" : "y") })))
    const result = await groupCount(context, { schema: "rentals", by: "end", max_scan: 150 })
    expect(result.groups).toEqual([{ value: "x", type: "str", count: 150 }])
    expect(result).toMatchObject({ scanned: 150, total_matching: "500", complete: false })
    expect(result.note).toMatch(/Stopped after 150 of 500 entities \(max_scan\)/)
    expect(queries.map((q) => q.options.limit)).toEqual([1, 100, 50])
  })

  test("stops when it runs out of time", async () => {
    const { context } = node(Array.from({ length: 500 }, () => ({ end: str("x") })))
    const result = await groupCount({ ...context, scanBudgetMs: 0 }, { schema: "rentals", by: "end" })
    expect(result).toMatchObject({ scanned: 0, complete: false })
    expect(result.note).toMatch(/time limit/)
  })

  test("top limits the groups returned, not the count of distinct values", async () => {
    const { context } = node(Array.from({ length: 30 }, (_, i) => ({ name: str(`n${i % 10}`) })))
    const result = await groupCount(context, { schema: "rentals", by: "name", top: 2 })
    expect(result.groups).toHaveLength(2)
    expect(result.distinct_values).toBe(10)
  })

  test("groups by owner, keeps types apart, and names what is unset", async () => {
    const { context } = node([
      { $owner: "0xA", n: { type: "i32", value: 5 } },
      { $owner: "0xA", n: { type: "u64", value: 5n } },
      { $owner: "0xB" },
      { $owner: "0xB", n: { type: "bytes", value: "0xff" } },
    ])
    expect((await groupCount(context, { schema: "s", by: "$owner" })).groups).toEqual([
      { value: "0xA", count: 2 },
      { value: "0xB", count: 2 },
    ])
    expect((await groupCount(context, { schema: "s", by: "n" })).groups).toEqual([
      { value: "(bytes)", type: "bytes", count: 1 },
      { value: "(not set)", count: 1 },
      { value: "5", type: "i32", count: 1 },
      { value: "5", type: "u64", count: 1 },
    ])
  })

  test("refuses fields that cannot be grouped, and an empty filter", async () => {
    const { context, queries } = node([])
    await expect(groupCount(context, { schema: "s", by: "$createdAt" })).rejects.toThrow(/Cannot group by/)
    await expect(groupCount(context, { by: "end" })).rejects.toThrow(/at least one filter/)
    expect(queries).toHaveLength(0)
  })

  test("no matches is a complete, empty answer", async () => {
    const { context } = node([])
    expect(await groupCount(context, { schema: "s", by: "end" })).toMatchObject({
      groups: [],
      scanned: 0,
      total_matching: "0",
      complete: true,
    })
  })
})
