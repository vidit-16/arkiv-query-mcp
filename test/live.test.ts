import { createPublicClient } from "@arkiv-network/sdk"
import { rabdi } from "@arkiv-network/sdk/chains"
import { http } from "viem"
import { describe, expect, test } from "vitest"
import {
  aggregate,
  type ArkivReader,
  chainStatus,
  countEntities,
  describeAttributes,
  getEntity,
  groupCount,
  queryEntities,
  recentEvents,
  type ToolContext,
} from "../src/tools.js"

// Reads the real Rabdi testnet. Run with `npm run test:live`; set ARKIV_ACCESS_KEY to avoid the
// public endpoint's rate limit.
const accessKey = process.env.ARKIV_ACCESS_KEY ?? ""
const chain = rabdi({ accessKey })
const context: ToolContext = {
  reader: createPublicClient({ chain, transport: http() }) as unknown as ArkivReader,
  chain: { id: chain.id, name: chain.name },
  hasAccessKey: accessKey !== "",
}
const anyTagged = { where: [{ attribute: "arkiv.schema", op: "exists" as const }] }

describe("against Rabdi", () => {
  test("chain_status", async () => {
    const status = await chainStatus(context)
    expect(status.chain_id).toBe(7794095)
    expect(Number(status.current_block)).toBeGreaterThan(0)
  })

  test("query, then get the same entity by key", async () => {
    const page = await queryEntities(context, {
      ...anyTagged,
      order_by: { attribute: "$key" },
      limit: 2,
      with_count: true,
    })
    expect(page.returned).toBe(2)
    expect(Number(page.total)).toBeGreaterThan(2)
    expect(page.next_offset).toBe(2)

    const first = (page.entities as { $key: string; $attributes: Record<string, unknown> }[])[0]
    const entity = (await getEntity(context, { key: first!.$key })) as typeof first
    expect(entity!.$key).toBe(first!.$key)
    expect(Object.keys(entity!.$attributes)).toContain("arkiv.schema")
  })

  test("count and describe agree on the total", async () => {
    const described = await describeAttributes(context, { ...anyTagged, sample: 5 })
    expect(described.sampled).toBe(5)
    expect(described.attributes.find((a) => a.name === "arkiv.schema")).toMatchObject({
      types: ["str"],
      filterable: true,
    })
    const counted = await countEntities(context, anyTagged)
    expect(Number(counted.total)).toBeGreaterThanOrEqual(Number(described.total_matching) - 50)
  })

  test("times come from the blocks, and the expiry estimate is in the future", async () => {
    const page = await queryEntities(context, {
      ...anyTagged,
      select: ["$key", "$createdAt", "$expiresAt"],
      limit: 3,
      with_times: true,
    })
    expect(page.note).toBeUndefined()
    for (const row of page.entities as Record<string, string>[]) {
      const created = Date.parse(row.$createdAtTime!)
      expect(created).toBeGreaterThan(Date.parse("2026-01-01"))
      expect(created).toBeLessThan(Date.now())
      expect(Date.parse(row.$expiresAtEstimate!)).toBeGreaterThan(Date.now())
    }
  })

  test("a selection returns only what was asked for", async () => {
    const page = await queryEntities(context, { ...anyTagged, select: ["$key", "$expiresAt"], limit: 1 })
    expect(Object.keys((page.entities as object[])[0]!).sort()).toEqual(["$expiresAt", "$key"])
  })

  // The rest read a public schema of benchmark rentals that is on Rabdi at the time of writing.
  const RENTALS = "golem.reputation.rental.v1"
  const ended = (value: string) => ({ attribute: "end", op: "eq" as const, value })

  test("group_count reads a whole schema of tens of thousands, and its groups add up", async () => {
    const result = await groupCount(context, { schema: RENTALS, by: "end", max_scan: 100_000 })
    expect(result.complete).toBe(true)
    expect(result.scanned).toBeGreaterThan(10_000)
    expect(result.scanned).toBeGreaterThanOrEqual(Number(result.total_matching))
    expect(result.groups.reduce((sum, group) => sum + group.count, 0)).toBe(result.scanned)

    // OR over the two commonest values matches as many as the two counted apart.
    const [a, b] = result.groups
    const either = await countEntities(context, { schema: RENTALS, any_of: [ended(a!.value), ended(b!.value)] })
    expect(Number(either.total)).toBeGreaterThanOrEqual(a!.count + b!.count)
    expect(Number(either.total)).toBeLessThan(a!.count + b!.count + 500)
  }, 60_000)

  test("in any_of, conditions listed together bind tighter than the OR", async () => {
    const plain = await countEntities(context, { schema: RENTALS, where: [ended("start_failed")] })
    const mixed = await countEntities(context, {
      schema: RENTALS,
      any_of: [[ended("no-such-ending"), { attribute: "provider", op: "exists" }], ended("start_failed")],
    })
    expect(Number(plain.total)).toBeGreaterThan(0)
    expect(Math.abs(Number(mixed.total) - Number(plain.total))).toBeLessThan(50)
  })

  test("a stopped scan resumes to the same answer as one read in a single call", async () => {
    const filter = { schema: RENTALS, where: [ended("start_failed")] }
    const whole = await groupCount(context, { ...filter, by: "provider", top: 3, max_scan: 100_000 })
    const first = await groupCount(context, { ...filter, by: "provider", top: 3, max_scan: 1500 })
    expect(first).toMatchObject({ scanned: 1500, complete: false })
    const rest = await groupCount(context, { resume: first.resume, top: 3, max_scan: 100_000 })
    expect(rest.complete).toBe(true)
    expect(Math.abs(rest.scanned - whole.scanned)).toBeLessThan(50)
    expect(rest.groups[0]!.value).toBe(whole.groups[0]!.value)
  }, 60_000)

  test("paging query_entities by $key to the end reads each match once, as many as the count", async () => {
    // A provider with a hundred or so failed starts, read in pages of 25: several pages, quickly.
    const failed = await groupCount(context, {
      schema: RENTALS,
      where: [ended("start_failed")],
      by: "provider",
      top: 200,
      max_scan: 100_000,
    })
    const provider = failed.groups.find((group) => group.count >= 60 && group.count <= 600)
    expect(provider).toBeDefined()
    const filter = {
      schema: RENTALS,
      where: [ended("start_failed"), { attribute: "provider", op: "eq" as const, value: provider!.value }],
    }

    const keys: string[] = []
    let offset: number | undefined = 0
    while (offset !== undefined) {
      const page = await queryEntities(context, {
        ...filter,
        select: ["$key"],
        order_by: { attribute: "$key" },
        limit: 25,
        offset,
      })
      keys.push(...(page.entities as { $key: string }[]).map((row) => row.$key))
      offset = page.next_offset
    }
    const { total } = await countEntities(context, filter)
    expect(new Set(keys).size).toBe(keys.length)
    expect(keys).toEqual([...keys].sort())
    expect(keys.length).toBe(Number(total))
    // The tally was read a little earlier, by key ranges rather than offsets.
    expect(Math.abs(keys.length - provider!.count)).toBeLessThan(20)
  }, 60_000)

  test("aggregate adds up a decimal attribute, per provider", async () => {
    const result = await aggregate(context, {
      schema: RENTALS,
      where: [ended("start_failed")],
      of: "glm_first_hour",
      by: "provider",
      top: 5,
      max_scan: 100_000,
    })
    expect(result.complete).toBe(true)
    const overall = result.overall as { count: number; sum: string; avg: string; min: string; max: string }
    expect(overall.count + (result.without_value ?? 0)).toBe(result.scanned)
    expect(Number(overall.min)).toBeLessThanOrEqual(Number(overall.avg))
    expect(Number(overall.avg)).toBeLessThanOrEqual(Number(overall.max))
    const top = result.groups!
    expect(top).toHaveLength(5)
    expect(Number(top[0]!.sum)).toBeGreaterThanOrEqual(Number(top[1]!.sum))
    expect(top.reduce((sum, group) => sum + Number(group.sum), 0)).toBeLessThanOrEqual(Number(overall.sum))
  }, 60_000)

  test("recent_events reads the last half hour, and a key filter narrows it", async () => {
    const all = await recentEvents(context, {})
    expect(all.window_minutes).toBe(30)
    expect(Number(all.to_block) - Number(all.from_block)).toBe(900)
    expect(Object.values(all.by_type).reduce((sum, count) => sum + count, 0)).toBe(all.total_in_window)

    const [newest] = all.events
    // A testnet can be quiet for half an hour; then there is nothing more to check.
    if (newest === undefined) return
    expect(Math.abs(Date.parse(newest.time_estimate) - Date.now())).toBeLessThan(40 * 60_000)
    const one = await recentEvents(context, { key: newest.entity_key as string })
    expect(one.total_in_window).toBeGreaterThan(0)
    expect(one.total_in_window).toBeLessThanOrEqual(all.total_in_window + 20)
    expect(one.events.every((event) => event.entity_key === newest.entity_key)).toBe(true)
  })
})
