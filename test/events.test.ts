import { describe, expect, test } from "vitest"
import { type ArkivReader, type EventLog, recentEvents, type ToolContext } from "../src/tools.js"

const KEY = `0x${"ab".repeat(32)}`
const OTHER = `0x${"cd".repeat(32)}`
const ALICE = `0x${"a1".repeat(20)}`
const BOB = `0x${"b0".repeat(20)}`
const HEAD = 10_000n
const HEAD_TIME = 1_800_000_000

const log = (eventName: string, block: bigint, logIndex: number, args: Record<string, unknown>): EventLog => ({
  eventName,
  args,
  blockNumber: block,
  transactionHash: `0x${block.toString(16).padStart(64, "0")}`,
  logIndex,
})

const LOGS = [
  log("EntityCreated", 9_990n, 0, { entityKey: KEY, owner: ALICE, expiresAt: 20_000n, creationFlags: 0 }),
  log("EntityPatched", 9_990n, 1, { entityKey: KEY, owner: ALICE }),
  log("OwnershipTransferred", 9_995n, 0, { entityKey: KEY, previousOwner: ALICE, newOwner: BOB }),
  log("EntityDeleted", 9_999n, 0, { entityKey: OTHER, owner: BOB }),
]

/** A node that filters logs by the indexed arguments it is asked for, as eth_getLogs does. */
function node(logs: EventLog[] = LOGS, fail?: (args: Record<string, unknown>) => void) {
  const calls: Record<string, unknown>[] = []
  const reader = {
    async getBlockTiming() {
      return { currentBlock: HEAD, currentBlockTime: HEAD_TIME, blockDuration: 2 }
    },
    async getLogs(args: Record<string, unknown>) {
      calls.push(args)
      fail?.(args)
      const name = (args.event as { name: string } | undefined)?.name
      const want = (args.args ?? {}) as Record<string, unknown>
      return logs.filter(
        (entry) =>
          (entry.blockNumber as bigint) >= (args.fromBlock as bigint) &&
          (name === undefined || entry.eventName === name) &&
          Object.entries(want).every(([field, value]) => entry.args[field] === value),
      )
    },
  } as unknown as ArkivReader
  const context: ToolContext = { reader, chain: { id: 1, name: "Test" }, hasAccessKey: false }
  return { context, calls }
}

describe("recent_events", () => {
  test("lists everything in the window, newest first, in one request", async () => {
    const { context, calls } = node()
    const result = await recentEvents(context, {})
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ fromBlock: 9_100n, toBlock: HEAD })
    expect(result).toMatchObject({
      returned: 4,
      total_in_window: 4,
      by_type: { EntityCreated: 1, EntityPatched: 1, OwnershipTransferred: 1, EntityDeleted: 1 },
      from_block: "9100",
      to_block: "10000",
      window_minutes: 30,
    })
    expect(result.events.map((event) => event.type)).toEqual([
      "EntityDeleted",
      "OwnershipTransferred",
      "EntityPatched",
      "EntityCreated",
    ])
    expect(result.events[3]).toEqual({
      type: "EntityCreated",
      entity_key: KEY,
      owner: ALICE,
      expires_at_block: "20000",
      block: "9990",
      // Ten blocks of two seconds before the head.
      time_estimate: new Date((HEAD_TIME - 20) * 1000).toISOString(),
      transaction: `0x${(9_990n).toString(16).padStart(64, "0")}`,
    })
    expect(result.events[1]).toMatchObject({ previous_owner: ALICE, new_owner: BOB })
  })

  test("never asks for more than the node keeps, whatever minutes says", async () => {
    const { context, calls } = node()
    await recentEvents(context, { minutes: 5 })
    expect(calls[0]).toMatchObject({ fromBlock: HEAD - 150n })
    await recentEvents(context, { minutes: 30 })
    expect(calls[1]).toMatchObject({ fromBlock: HEAD - 900n })
  })

  test("a key filter is sent to the node, once per event type", async () => {
    const { context, calls } = node()
    const result = await recentEvents(context, { key: KEY })
    expect(calls).toHaveLength(5)
    expect(calls.every((call) => (call.args as { entityKey: string }).entityKey === KEY)).toBe(true)
    expect(result.total_in_window).toBe(3)
  })

  test("an owner filter also finds transfers to and from that address, without duplicates", async () => {
    const { context, calls } = node()
    const result = await recentEvents(context, { owner: BOB })
    // Four types by owner, and transfers by previous and by new owner.
    expect(calls).toHaveLength(6)
    expect(result.events.map((event) => event.type)).toEqual(["EntityDeleted", "OwnershipTransferred"])

    const self = node([log("OwnershipTransferred", 9_999n, 0, { entityKey: KEY, previousOwner: BOB, newOwner: BOB })])
    expect((await recentEvents(self.context, { owner: BOB })).total_in_window).toBe(1)
  })

  test("types and limit narrow what comes back", async () => {
    const { context, calls } = node()
    const deleted = await recentEvents(context, { types: ["EntityDeleted"] })
    expect(calls).toHaveLength(1)
    expect(deleted.events).toHaveLength(1)

    const limited = await recentEvents(context, { limit: 1 })
    expect(limited).toMatchObject({ returned: 1, total_in_window: 4 })
    expect(limited.note).toMatch(/newest 1 of 4/)
  })

  test("when the node's window has shrunk, it retries with half", async () => {
    let failed = false
    const { context, calls } = node(LOGS, () => {
      if (failed) return
      failed = true
      throw new Error("golemdb segment_range_of(transactions): NotImplemented")
    })
    const result = await recentEvents(context, {})
    expect(calls.map((call) => call.fromBlock)).toEqual([9_100n, 9_550n])
    expect(result).toMatchObject({ total_in_window: 4, window_minutes: 15 })
  })

  test("other failures are passed on, and bad input never reaches the node", async () => {
    const broken = node(LOGS, () => {
      throw new Error("boom")
    })
    await expect(recentEvents(broken.context, {})).rejects.toThrow("boom")

    const { context, calls } = node()
    await expect(recentEvents(context, { key: "0x12" })).rejects.toThrow(/64 hex characters/)
    await expect(recentEvents(context, { owner: "bob" })).rejects.toThrow(/40 hex characters/)
    expect(calls).toHaveLength(0)
  })

  test("a quiet window is an empty answer, not an error", async () => {
    expect(await recentEvents(node([]).context, {})).toMatchObject({ events: [], total_in_window: 0, by_type: {} })
  })
})
