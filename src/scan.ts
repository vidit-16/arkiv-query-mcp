import { randomUUID } from "node:crypto"
import { buildExpression, buildOrder, type Condition, type FilterInput, InputError } from "./filters.js"
import type { ToolContext } from "./tools.js"

/** The node's largest page. */
export const NODE_PAGE = 100
/** Clients give up on a tool call after about a minute, so one call stops reading well before that. */
export const SCAN_BUDGET_MS = 40_000
/** Entities per parallel reader, and the most readers one scan runs. */
const SHARD_TARGET = 500
const MAX_SHARDS = 16
const KEY_SPACE = 2n ** 256n
/** Unfinished scans kept for resuming, and for how long. */
const KEPT_SCANS = 8
const KEPT_FOR_MS = 15 * 60_000

type Range = { from?: string; before?: string; lastKey?: string; done: boolean }

/**
 * A read of every entity a filter matches, which may take more than one tool call. It pages by
 * key, not by offset: each page asks for keys after the last one seen, so an entity written while
 * the scan runs cannot shift the pages and be counted twice or missed.
 *
 * The node also returns a `cursor` with each page, and takes an `atBlock`. Neither is in the SDK,
 * and neither can carry a scan: a cursor is an offset tied to the block it was issued at, and the
 * node keeps state for the current block only, so both stop working about two seconds later
 * ("state for this block is not retained", seen on Rabdi on 8 Dec 2026). Arkiv tracks it in
 * https://github.com/Arkiv-Network/arkiv/issues/289; when that lands, a scan at one pinned block
 * would be a true snapshot and worth switching to.
 */
export type Scan<T> = {
  id: string
  tool: string
  filter: FilterInput
  fields: string[]
  ranges: Range[]
  scanned: number
  /** How many entities matched when the scan began. */
  total: bigint
  blockNumber: bigint
  /** What the tool has worked out from the rows so far. */
  data: T
  running: boolean
  touched: number
}

/**
 * Splits the key space into `count` equal ranges. Keys are hashes, so matches spread evenly over
 * them and each range holds about the same number.
 */
export function keyRanges(count: number): { from?: string; before?: string }[] {
  const bound = (i: number) => `0x${((KEY_SPACE * BigInt(i)) / BigInt(count)).toString(16).padStart(64, "0")}`
  return Array.from({ length: count }, (_, i) => ({
    ...(i > 0 && { from: bound(i) }),
    ...(i < count - 1 && { before: bound(i + 1) }),
  }))
}

/** Counts the matches and lays out the key ranges to read. Reads no rows yet. */
export async function startScan<T>(
  context: ToolContext,
  tool: string,
  filter: FilterInput,
  fields: string[],
  data: T,
): Promise<Scan<T>> {
  const first = await context.reader.query(buildExpression(filter), {
    select: { $key: true },
    limit: 1,
    count: true,
  })
  if (first.count === undefined) throw new Error("The node returned no count.")
  // One page takes the node about a second however many are in flight, so a large scan reads
  // several ranges at once.
  const shards = Math.min(MAX_SHARDS, Math.ceil(Number(first.count) / SHARD_TARGET))
  return {
    id: randomUUID().slice(0, 8),
    tool,
    filter,
    fields,
    ranges: keyRanges(shards).map((range) => ({ ...range, done: false })),
    scanned: 0,
    total: first.count,
    blockNumber: first.blockNumber,
    data,
    running: false,
    touched: Date.now(),
  }
}

/** Finds a scan an earlier call left unfinished. */
export function resumeScan<T>(context: ToolContext, tool: string, id: string): Scan<T> {
  const scan = context.scans?.get(id)
  if (scan === undefined || Date.now() - scan.touched > KEPT_FOR_MS) {
    context.scans?.delete(id)
    throw new InputError(
      `No unfinished scan "${id}": it finished, expired after 15 minutes, or the server restarted. ` +
        'Start again without "resume".',
    )
  }
  if (scan.tool !== tool) throw new InputError(`Scan "${id}" belongs to ${scan.tool}, not ${tool}.`)
  if (scan.running) throw new InputError(`Scan "${id}" is still running in another call.`)
  return scan as Scan<T>
}

export function isRateLimit(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  return (
    (error as { status?: number }).status === 429 ||
    /\b429\b|rate.?limit|ANON_COST_LIMITED/i.test(error.message)
  )
}

const firstLine = (text: string) => text.split("\n")[0] ?? ""

export type Outcome = { complete: true } | { complete: false; reason: string }

/**
 * Reads on from where the scan stands, handing each row to `onRow`, until every range is read,
 * `maxScan` more entities are read, time runs out or the node fails. An unfinished scan is kept so
 * a later call can resume it.
 *
 * @throws The node's error, if it failed before this call read anything.
 */
export async function advance<T>(
  context: ToolContext,
  scan: Scan<T>,
  maxScan: number,
  onRow: (row: Record<string, unknown>) => void,
): Promise<Outcome> {
  const deadline = Date.now() + (context.scanBudgetMs ?? SCAN_BUDGET_MS)
  const select = Object.fromEntries(["$key", ...scan.fields].map((field) => [field, true as const]))
  const before = scan.scanned
  let claimed = 0
  let outOfTime = false
  let failure: { error: unknown } | undefined

  const read = async (range: Range): Promise<void> => {
    while (!range.done && failure === undefined) {
      const limit = Math.min(NODE_PAGE, maxScan - claimed)
      if (limit <= 0) return
      if (Date.now() >= deadline) {
        outOfTime = true
        return
      }
      claimed += limit
      const where: Condition[] = [...(scan.filter.where ?? [])]
      if (range.lastKey !== undefined) where.push({ attribute: "$key", op: "gt", value: range.lastKey })
      else if (range.from) where.push({ attribute: "$key", op: "gte", value: range.from })
      if (range.before) where.push({ attribute: "$key", op: "lt", value: range.before })

      let rows: Record<string, unknown>[]
      try {
        const page = await context.reader.query(buildExpression({ ...scan.filter, where }), {
          select,
          orderBy: buildOrder({ attribute: "$key" }),
          limit,
        })
        rows = page.entities as Record<string, unknown>[]
      } catch (error) {
        claimed -= limit
        failure ??= { error }
        return
      }
      claimed -= limit - rows.length
      for (const row of rows) {
        onRow(row)
        range.lastKey = row.$key as string
      }
      scan.scanned += rows.length
      // A page shorter than was asked for is the range's last. A full page proves nothing.
      if (rows.length < limit) range.done = true
    }
  }

  scan.running = true
  try {
    await Promise.all(scan.ranges.map(read))
  } finally {
    scan.running = false
    scan.touched = Date.now()
  }

  if (failure !== undefined && scan.scanned === before) throw failure.error
  if (scan.ranges.every((range) => range.done) || BigInt(scan.scanned) >= scan.total) {
    context.scans?.delete(scan.id)
    return { complete: true }
  }
  keep(context, scan)
  const { error } = failure ?? {}
  return {
    complete: false,
    reason:
      failure !== undefined
        ? isRateLimit(error)
          ? "rate limited by the node; wait before resuming"
          : `the node failed: ${error instanceof Error ? firstLine(error.message) : String(error)}`
        : outOfTime
          ? "time limit"
          : "max_scan",
  }
}

function keep(context: ToolContext, scan: Scan<unknown>): void {
  context.scans ??= new Map()
  const scans = context.scans
  scans.delete(scan.id)
  scans.set(scan.id, scan)
  for (const [id, kept] of scans) {
    if (scans.size > KEPT_SCANS || Date.now() - kept.touched > KEPT_FOR_MS) scans.delete(id)
  }
}
