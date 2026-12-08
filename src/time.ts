/** What the clock needs from a client: one mined block's timestamp, and the head's timing. */
export type BlockSource = {
  getBlock(args: { blockNumber: bigint }): Promise<{ timestamp: bigint }>
  getBlockTiming(): Promise<{
    currentBlock: bigint
    currentBlockTime: number
    blockDuration: number
  }>
}

/** Most distinct blocks one tool call will read. Each is a round trip to the node. */
export const MAX_BLOCK_READS = 30
const CACHE_SIZE = 5000
const PARALLEL = 5

const iso = (seconds: number) => new Date(seconds * 1000).toISOString()

/**
 * Turns block numbers into wall-clock times.
 *
 * Arkiv reports when an entity was created or updated only as a block number. A mined block's
 * timestamp never changes, so each one is read once and kept.
 */
export class BlockClock {
  private readonly cache = new Map<bigint, number>()

  constructor(private readonly source: BlockSource) {}

  /**
   * Reads the timestamps of the given blocks, at most {@link MAX_BLOCK_READS} new ones.
   *
   * @returns The times it has, in seconds, and how many blocks it left unread. A block the node
   * will not serve is left out, not thrown: a missing time should not fail the read of the rows.
   */
  async timesOf(blocks: Iterable<bigint>): Promise<{ times: Map<bigint, number>; skipped: number }> {
    const wanted = [...new Set(blocks)]
    const missing = wanted.filter((block) => !this.cache.has(block))
    const toRead = missing.slice(0, MAX_BLOCK_READS)
    let failed = 0

    for (let start = 0; start < toRead.length; start += PARALLEL) {
      await Promise.all(
        toRead.slice(start, start + PARALLEL).map(async (blockNumber) => {
          try {
            const { timestamp } = await this.source.getBlock({ blockNumber })
            this.remember(blockNumber, Number(timestamp))
          } catch {
            failed += 1
          }
        }),
      )
    }

    const times = new Map<bigint, number>()
    for (const block of wanted) {
      const time = this.cache.get(block)
      if (time !== undefined) times.set(block, time)
    }
    return { times, skipped: missing.length - toRead.length + failed }
  }

  private remember(block: bigint, time: number) {
    if (this.cache.size >= CACHE_SIZE) {
      const oldest = this.cache.keys().next().value
      if (oldest !== undefined) this.cache.delete(oldest)
    }
    this.cache.set(block, time)
  }

  /** A function that estimates when a block that is not mined yet will be. */
  async estimator(): Promise<(block: bigint) => string> {
    const { currentBlock, currentBlockTime, blockDuration } = await this.source.getBlockTiming()
    return (block) => iso(currentBlockTime + Number(block - currentBlock) * blockDuration)
  }
}

type Row = Record<string, unknown>

/**
 * Adds wall-clock times next to the block numbers on each row: `$createdAtTime` and
 * `$updatedAtTime`, read from the blocks themselves, and `$expiresAtEstimate`, worked out from the
 * current block and the block time because that block does not exist yet.
 *
 * @returns The rows with times added, and how many blocks could not be read.
 */
export async function withTimes(
  clock: BlockClock,
  rows: unknown[],
): Promise<{ rows: unknown[]; skipped: number }> {
  const blocksOf = (row: unknown) =>
    [(row as Row).$createdAt, (row as Row).$updatedAt].filter(
      (block): block is bigint => typeof block === "bigint",
    )
  const { times, skipped } = await clock.timesOf(rows.flatMap(blocksOf))
  const expiring = rows.some((row) => typeof (row as Row).$expiresAt === "bigint")
  const estimate = expiring ? await clock.estimator() : undefined

  const timed = rows.map((row) => {
    if (typeof row !== "object" || row === null) return row
    const out: Row = { ...(row as Row) }
    for (const field of ["$createdAt", "$updatedAt"] as const) {
      const block = out[field]
      const time = typeof block === "bigint" ? times.get(block) : undefined
      if (time !== undefined) out[`${field}Time`] = iso(time)
    }
    if (estimate && typeof out.$expiresAt === "bigint") {
      out.$expiresAtEstimate = estimate(out.$expiresAt)
    }
    return out
  })
  return { rows: timed, skipped }
}
