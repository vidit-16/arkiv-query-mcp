import { describe, expect, test } from "vitest"
import { BlockClock, type BlockSource, MAX_BLOCK_READS, withTimes } from "../src/time.js"
import { getEntity, queryEntities, type ArkivReader, type ToolContext } from "../src/tools.js"

// Block 10 is the head, mined at 2023-11-14T22:13:20Z, with 2-second blocks.
const HEAD = 1_700_000_000
function source(failOn: bigint[] = []) {
  const reads: bigint[] = []
  const blocks: BlockSource = {
    async getBlock({ blockNumber }) {
      reads.push(blockNumber)
      if (failOn.includes(blockNumber)) throw new Error("block not served")
      return { timestamp: BigInt(HEAD) - (10n - blockNumber) * 2n }
    },
    async getBlockTiming() {
      return { currentBlock: 10n, currentBlockTime: HEAD, blockDuration: 2 }
    },
  }
  return { blocks, reads }
}

describe("BlockClock", () => {
  test("reads each block once, however often it is asked for", async () => {
    const { blocks, reads } = source()
    const clock = new BlockClock(blocks)
    await clock.timesOf([4n, 4n, 5n])
    const { times, skipped } = await clock.timesOf([5n, 4n])
    expect(reads.sort()).toEqual([4n, 5n])
    expect(times.get(5n)).toBe(HEAD - 10)
    expect(skipped).toBe(0)
  })

  test("stops at the cap and says how many it left", async () => {
    const { blocks, reads } = source()
    const wanted = Array.from({ length: MAX_BLOCK_READS + 3 }, (_, i) => BigInt(i))
    const { times, skipped } = await new BlockClock(blocks).timesOf(wanted)
    expect(reads).toHaveLength(MAX_BLOCK_READS)
    expect(times.size).toBe(MAX_BLOCK_READS)
    expect(skipped).toBe(3)
  })

  test("a block the node will not serve is skipped, not fatal", async () => {
    const { blocks } = source([4n])
    const { times, skipped } = await new BlockClock(blocks).timesOf([4n, 5n])
    expect([...times.keys()]).toEqual([5n])
    expect(skipped).toBe(1)
  })
})

describe("withTimes", () => {
  test("adds exact times for mined blocks and an estimate for the expiry", async () => {
    const { blocks } = source()
    const { rows, skipped } = await withTimes(new BlockClock(blocks), [
      { $key: "0x1", $createdAt: 5n, $updatedAt: 10n, $expiresAt: 40n },
    ])
    expect(skipped).toBe(0)
    expect(rows[0]).toEqual({
      $key: "0x1",
      $createdAt: 5n,
      $updatedAt: 10n,
      $expiresAt: 40n,
      $createdAtTime: "2023-11-14T22:13:10.000Z",
      $updatedAtTime: "2023-11-14T22:13:20.000Z",
      $expiresAtEstimate: "2023-11-14T22:14:20.000Z",
    })
  })

  test("rows without block fields cost no requests", async () => {
    const { blocks, reads } = source()
    let timings = 0
    const counted = { ...blocks, getBlockTiming: async () => (timings++, blocks.getBlockTiming()) }
    const { rows } = await withTimes(new BlockClock(counted), [{ $key: "0x1" }])
    expect(rows).toEqual([{ $key: "0x1" }])
    expect(reads).toHaveLength(0)
    expect(timings).toBe(0)
  })
})

describe("tools", () => {
  function context(failOn: bigint[] = []) {
    const { blocks, reads } = source(failOn)
    const reader = {
      ...blocks,
      async query() {
        return {
          entities: [
            { $key: "0xa", $createdAt: 4n },
            { $key: "0xb", $createdAt: 5n },
          ],
          blockNumber: 10n,
          count: undefined,
        }
      },
      async getEntity() {
        return { $key: "0xa", $createdAt: 4n, $updatedAt: 4n, $expiresAt: 20n }
      },
    } as unknown as ArkivReader
    const tools: ToolContext = { reader, chain: { id: 1, name: "Test" }, hasAccessKey: false }
    return { tools, reads }
  }

  test("query_entities leaves times out unless asked", async () => {
    const { tools, reads } = context()
    const page = await queryEntities(tools, { schema: "posts" })
    expect(page.entities).toEqual([
      { $key: "0xa", $createdAt: "4" },
      { $key: "0xb", $createdAt: "5" },
    ])
    expect(reads).toHaveLength(0)
  })

  test("query_entities adds them with with_times, and notes what is missing", async () => {
    const { tools } = context([5n])
    const page = await queryEntities(tools, { schema: "posts", with_times: true })
    expect(page.entities).toEqual([
      { $key: "0xa", $createdAt: "4", $createdAtTime: "2023-11-14T22:13:08.000Z" },
      { $key: "0xb", $createdAt: "5" },
    ])
    expect(page.note).toMatch(/values are missing/)
  })

  test("get_entity adds times by default, and one server keeps what it read", async () => {
    const { tools, reads } = context()
    const key = `0x${"ab".repeat(32)}`
    expect(await getEntity(tools, { key })).toMatchObject({
      $createdAtTime: "2023-11-14T22:13:08.000Z",
      $updatedAtTime: "2023-11-14T22:13:08.000Z",
      $expiresAtEstimate: "2023-11-14T22:13:40.000Z",
    })
    await getEntity(tools, { key })
    expect(reads).toEqual([4n])
  })
})
