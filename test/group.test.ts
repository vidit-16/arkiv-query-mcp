import { describe, expect, test } from "vitest"
import { keyRanges } from "../src/scan.js"
import { aggregate, type ArkivReader, groupCount, type ToolContext } from "../src/tools.js"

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

describe("resuming a scan", () => {
  const rows = () => Array.from({ length: 450 }, (_, i) => ({ end: str(i < 300 ? "x" : "y") }))

  test("a partial result carries a resume id, and resuming adds to the same tally", async () => {
    const { context, queries } = node(rows())
    const first = await groupCount(context, { schema: "rentals", by: "end", max_scan: 200 })
    expect(first).toMatchObject({ scanned: 200, complete: false, groups: [{ value: "x", count: 200 }] })
    expect(first.note).toContain(`resume: "${first.resume}"`)

    const second = await groupCount(context, { resume: first.resume, max_scan: 200 })
    expect(second).toMatchObject({ scanned: 400, complete: false, resume: first.resume })

    const last = await groupCount(context, { resume: first.resume })
    expect(last).toEqual({
      by: "end",
      groups: [
        { value: "x", type: "str", count: 300 },
        { value: "y", type: "str", count: 150 },
      ],
      distinct_values: 2,
      scanned: 450,
      total_matching: "450",
      complete: true,
      block_number: "77",
    })
    // The matches were counted once, at the start, and no page was read twice.
    expect(queries.filter((q) => q.options.count)).toHaveLength(1)
    expect(queries.filter((q) => !q.options.count).map((q) => q.options.limit)).toEqual([100, 100, 100, 100, 100])
  })

  test("a finished scan cannot be resumed, nor an unknown one, nor one from another tool", async () => {
    const { context } = node(rows())
    const done = await groupCount(context, { schema: "rentals", by: "end" })
    expect(done.resume).toBeUndefined()
    await expect(groupCount(context, { resume: "nope" })).rejects.toThrow(/No unfinished scan "nope"/)

    const partial = await groupCount(context, { schema: "rentals", by: "end", max_scan: 100 })
    await expect(aggregate(context, { resume: partial.resume })).rejects.toThrow(/belongs to group_count/)
  })

  test("a node failure part-way keeps what was read; one before anything was read is an error", async () => {
    const { context } = node(rows())
    const inner = context.reader.query.bind(context.reader)
    let calls = 0
    let broken = true
    context.reader.query = async (...args) => {
      if (broken && ++calls > 3) throw new Error("429 Too Many Requests")
      return inner(...args)
    }
    const first = await groupCount(context, { schema: "rentals", by: "end" })
    expect(first).toMatchObject({ scanned: 200, complete: false })
    expect(first.note).toMatch(/rate limited by the node; wait before resuming/)

    await expect(groupCount(context, { resume: first.resume })).rejects.toThrow(/429/)
    broken = false
    expect(await groupCount(context, { resume: first.resume })).toMatchObject({ scanned: 450, complete: true })
  })

  test("group_count without by or resume says what is missing", async () => {
    await expect(groupCount(node([]).context, { schema: "s" })).rejects.toThrow(/needs "by"/)
  })
})

describe("aggregate", () => {
  const dec = (value: string) => ({ type: "dec", value })
  const rentals = [
    { provider: str("a"), price: dec("0.1") },
    { provider: str("a"), price: dec("0.2") },
    { provider: str("b"), price: dec("5") },
    { provider: str("b"), price: { type: "u64", value: 1n } },
    { provider: str("c"), price: { type: "i32", value: -2 } },
    { provider: str("c") },
    { provider: str("c"), price: str("free") },
  ]

  test("sums exactly, where floats would not", async () => {
    const result = await aggregate(node(rentals.slice(0, 2)).context, { schema: "r", of: "price" })
    // 0.1 + 0.2 is 0.30000000000000004 in floating point.
    expect(result).toEqual({
      of: "price",
      overall: { count: 2, sum: "0.3", avg: "0.15", min: "0.1", max: "0.2" },
      scanned: 2,
      total_matching: "2",
      complete: true,
      block_number: "77",
    })
  })

  test("breaks figures down per group, mixes numeric types, and reports what had no number", async () => {
    const { context, queries } = node(rentals)
    const result = await aggregate(context, { schema: "r", of: "price", by: "provider" })
    expect(queries[1]?.options.select).toEqual({ $key: true, price: true, provider: true })
    expect(result).toMatchObject({
      overall: { count: 5, sum: "4.3", avg: "0.86", min: "-2", max: "5" },
      by: "provider",
      sorted_by: "sum",
      groups: [
        { value: "b", type: "str", count: 2, sum: "6", avg: "3", min: "1", max: "5" },
        { value: "a", type: "str", count: 2, sum: "0.3", avg: "0.15", min: "0.1", max: "0.2" },
        { value: "c", type: "str", count: 1, sum: "-2", avg: "-2", min: "-2", max: "-2" },
      ],
      distinct_values: 3,
      without_value: 2,
      complete: true,
    })
  })

  test("sort and top choose which groups come back", async () => {
    const { context } = node(rentals)
    const byMin = await aggregate(context, { schema: "r", of: "price", by: "provider", sort: "min", top: 1 })
    expect(byMin.groups).toMatchObject([{ value: "b", min: "1" }])
    expect(byMin.distinct_values).toBe(3)
    const byAvg = await aggregate(context, { schema: "r", of: "price", by: "provider", sort: "avg" })
    expect(byAvg.groups?.map((group) => group.value)).toEqual(["b", "a", "c"])
  })

  test("large and long numbers stay exact", async () => {
    const big = 2n ** 255n
    const result = await aggregate(
      node([{ n: { type: "u256", value: big } }, { n: { type: "u256", value: big } }, { n: dec("0.000000000000000001") }]).context,
      { schema: "r", of: "n" },
    )
    expect(result.overall).toMatchObject({ sum: `${2n ** 256n}.000000000000000001`, max: big.toString() })
  })

  test("nothing numeric gives a count of zero, and a partial scan can be resumed", async () => {
    expect((await aggregate(node([{ price: str("x") }]).context, { schema: "r", of: "price" })).overall).toEqual({ count: 0 })

    const { context } = node(Array.from({ length: 250 }, () => ({ price: dec("1.5") })))
    const first = await aggregate(context, { schema: "r", of: "price", max_scan: 100 })
    expect(first).toMatchObject({ overall: { count: 100, sum: "150" }, complete: false })
    const rest = await aggregate(context, { resume: first.resume })
    expect(rest).toMatchObject({ overall: { count: 250, sum: "375", avg: "1.5" }, complete: true })
  })

  test("refuses a missing or system field", async () => {
    const { context } = node([])
    await expect(aggregate(context, { schema: "r" })).rejects.toThrow(/needs "of"/)
    await expect(aggregate(context, { schema: "r", of: "$expiresAt" })).rejects.toThrow(/not an attribute/)
    await expect(aggregate(context, { schema: "r", of: "n", by: "$key" })).rejects.toThrow(/Cannot group by/)
  })
})
