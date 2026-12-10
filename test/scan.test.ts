import { describe, expect, test } from "vitest"
import { keyRanges } from "../src/scan.js"
import { type ArkivReader, groupCount, type ToolContext } from "../src/tools.js"

const keyOf = (n: bigint | number) => `0x${BigInt(n).toString(16).padStart(64, "0")}`
const str = (value: string) => ({ type: "str", value })

/**
 * A node whose rows can change between pages, as a live chain's do. It pages by `$key` bounds and
 * `limit` the way Arkiv does; `between(n)` runs before the n-th query is answered.
 */
function liveNode(keys: string[], between?: (n: number, rows: Map<string, unknown>) => void) {
  const rows = new Map(keys.map((key) => [key, { $key: key, id: str(key) }]))
  let n = 0
  const reader = {
    async query(expression: unknown, options: Record<string, unknown>) {
      between?.(++n, rows)
      const query = String(expression)
      const bound = (op: string) => new RegExp(`\\$key ${op} key\\((0x[0-9a-f]+)\\)`).exec(query)?.[1]
      const [gt, gte, lt] = [bound(">"), bound(">="), bound("<")]
      const matching = [...rows.values()]
        .filter(
          (row) =>
            (gt === undefined || row.$key > gt) &&
            (gte === undefined || row.$key >= gte) &&
            (lt === undefined || row.$key < lt),
        )
        .sort((a, b) => (a.$key < b.$key ? -1 : 1))
      return {
        entities: matching.slice(0, options.limit as number),
        blockNumber: BigInt(n),
        count: options.count ? BigInt(matching.length) : undefined,
      }
    },
  } as unknown as ArkivReader
  const context: ToolContext = { reader, chain: { id: 1, name: "Test" }, hasAccessKey: false }
  return context
}

/** Every entity a scan read, as the groups of a tally by each entity's own key. */
async function readKeys(context: ToolContext, maxScan = 100_000) {
  const result = await groupCount(context, { schema: "s", by: "id", top: 100_000, max_scan: maxScan })
  return { result, keys: result.groups.map((group) => group.value), largest: result.groups[0]?.count ?? 0 }
}

describe("paging through a whole result set", () => {
  test("writes between pages neither repeat nor hide the entities that stay", async () => {
    // 250 keys, every other one, so there is room to write between them.
    const keys = Array.from({ length: 250 }, (_, i) => keyOf(2 * i + 2))
    const context = liveNode(keys, (n, rows) => {
      // Query 1 counts, query 2 reads the first page (keys up to 200). Before the second page:
      if (n !== 3) return
      rows.set(keyOf(1), { $key: keyOf(1), id: str(keyOf(1)) }) // behind the scan
      rows.set(keyOf(301), { $key: keyOf(301), id: str(keyOf(301)) }) // ahead of it
      rows.delete(keyOf(400)) // not read yet
    })
    const { result, keys: read, largest } = await readKeys(context)

    expect(largest).toBe(1)
    expect(result.complete).toBe(true)
    // Every entity that was there throughout is read once; a write ahead of the scan is read, one
    // behind it and a deletion are not. Paging by offset would instead have read key 200 twice.
    const stayed = keys.filter((key) => key !== keyOf(400))
    expect(read).toEqual(expect.arrayContaining([...stayed, keyOf(301)]))
    expect(read).not.toContain(keyOf(1))
    expect(read).not.toContain(keyOf(400))
    expect(read).toHaveLength(250)
  })

  test("a key exactly on a boundary between parallel ranges is read once", async () => {
    // Over 1000 matches, so the scan splits the key space into three ranges read side by side.
    const bounds = keyRanges(3).flatMap((range) => (range.from ? [range.from] : []))
    expect(bounds).toHaveLength(2)
    const step = 2n ** 256n / 1200n
    const keys = [...new Set([...bounds, ...Array.from({ length: 1198 }, (_, i) => keyOf(step * BigInt(i) + 7n))])]
    expect(keys).toHaveLength(1200)

    const { result, keys: read, largest } = await readKeys(liveNode(keys))
    expect(largest).toBe(1)
    expect(result).toMatchObject({ scanned: 1200, total_matching: "1200", complete: true })
    expect(read).toEqual(expect.arrayContaining(bounds))
  })

  test("a scan stopped at max_scan and resumed reads every entity once, in pages of any size", async () => {
    const keys = Array.from({ length: 1100 }, (_, i) => keyOf(BigInt(i + 1) * 2n ** 245n))
    const context = liveNode(keys)
    const seen: string[] = []
    let result = await groupCount(context, { schema: "s", by: "id", top: 100_000, max_scan: 333 })
    let calls = 1
    while (!result.complete) {
      expect(result.resume).toBeDefined()
      result = await groupCount(context, { resume: result.resume, top: 100_000, max_scan: 333 })
      calls++
    }
    seen.push(...result.groups.map((group) => group.value))
    expect(calls).toBe(4)
    expect(result.scanned).toBe(1100)
    expect(new Set(seen).size).toBe(1100)
    expect(result.groups.every((group) => group.count === 1)).toBe(true)
  })
})
