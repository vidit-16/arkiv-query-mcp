import { createPublicClient } from "@arkiv-network/sdk"
import { rabdi } from "@arkiv-network/sdk/chains"
import { http } from "viem"
import { describe, expect, test } from "vitest"
import {
  type ArkivReader,
  chainStatus,
  countEntities,
  describeAttributes,
  getEntity,
  queryEntities,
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
})
