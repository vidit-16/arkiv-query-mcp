import type { Expression, OrderTerm } from "@arkiv-network/sdk/query"
import { z } from "zod"
import {
  buildExpression,
  buildOrder,
  type FilterInput,
  InputError,
  OPERATORS,
  VALUE_TYPES,
} from "./filters.js"
import { BYTES_MODES, type BytesMode, toJson } from "./format.js"
import { BlockClock, withTimes } from "./time.js"

/** The node's largest page. */
export const MAX_LIMIT = 100
export const DEFAULT_LIMIT = 20

/**
 * The part of the SDK's public client the tools use. Narrow on purpose: nothing here can sign or
 * send a transaction, and a test can stand in for it.
 */
export type ArkivReader = {
  query(
    expression: Expression,
    options: {
      select?: "*" | Record<string, true>
      orderBy?: OrderTerm
      limit?: number
      offset?: number
      count?: boolean
    },
  ): Promise<{ entities: unknown[]; blockNumber: bigint; count: bigint | undefined }>
  getEntity(key: `0x${string}`): Promise<unknown>
  getBlock(args: { blockNumber: bigint }): Promise<{ timestamp: bigint }>
  getBlockTiming(): Promise<{
    currentBlock: bigint
    currentBlockTime: number
    blockDuration: number
  }>
}

export type ToolContext = {
  reader: ArkivReader
  chain: { id: number; name: string; explorer?: string | undefined }
  /** Whether requests carry an access key. Without one the public endpoint rate limits hard. */
  hasAccessKey: boolean
  /** Made on first use, and kept so block times are read once per server. */
  clock?: BlockClock
  /** How long one group_count may keep paging, in milliseconds. Defaults to {@link SCAN_BUDGET_MS}. */
  scanBudgetMs?: number
}

/** Entities group_count reads when not told otherwise, and the most it ever will. */
export const DEFAULT_SCAN = 2000
export const MAX_SCAN = 10000
/** Clients give up on a tool call after about a minute, so a scan stops well before that. */
export const SCAN_BUDGET_MS = 40_000

function clockOf(context: ToolContext): BlockClock {
  context.clock ??= new BlockClock(context.reader)
  return context.clock
}

const TIMES_NOTE =
  "Some $createdAtTime / $updatedAtTime values are missing: too many distinct blocks for one " +
  "call, or the node would not serve a block. Narrow the page and ask again."

const scalar = z.union([z.string(), z.number(), z.boolean()])

const condition = z.object({
  attribute: z
    .string()
    .describe("Attribute name, or one of $key, $owner, $creator, $expiresAt."),
  op: z.enum(OPERATORS),
  type: z
    .enum(VALUE_TYPES)
    .optional()
    .describe(
      "The attribute's type. Required when comparing a number, and for has_type. A value of the " +
        "wrong type matches nothing without an error, so check with describe_attributes first.",
    ),
  value: scalar.optional().describe("For eq, gt, gte, lt, lte and starts_with."),
  low: scalar.optional().describe("For between: inclusive lower bound."),
  high: scalar.optional().describe("For between: inclusive upper bound."),
})

const filterShape = {
  schema: z
    .string()
    .optional()
    .describe('Schema name: matches entities tagged with it, e.g. "posts".'),
  where: z
    .array(condition)
    .optional()
    .describe("Conditions that must all hold. Only indexed attributes can be filtered on."),
  owner: z.string().optional().describe("Only entities owned by this address."),
  creator: z.string().optional().describe("Only entities created by this address."),
}

const bytesMode = z
  .enum(BYTES_MODES)
  .optional()
  .describe(
    'How bytes attributes come back: "preview" (default, decoded text cut to 1000 characters), ' +
      '"full", or "omit" (size only).',
  )

export const inputs = {
  query_entities: {
    ...filterShape,
    select: z
      .array(z.string())
      .optional()
      .describe(
        "Fields to return: attribute names and/or $key, $owner, $creator, $createdAt, " +
          "$updatedAt, $expiresAt, $creationFlags, $attributes. Omit for everything.",
      ),
    order_by: z
      .object({
        attribute: z.string(),
        direction: z.enum(["asc", "desc"]).optional(),
        type: z.enum(VALUE_TYPES).optional().describe("Required unless sorting by a $ field."),
      })
      .optional()
      .describe("One sort key. Sort by $key to page reliably."),
    limit: z.number().int().min(1).max(MAX_LIMIT).optional().describe("Page size, 1-100. Default 20."),
    offset: z.number().int().min(0).optional().describe("Matches to skip before the page."),
    with_count: z.boolean().optional().describe("Also return how many entities match in total."),
    with_times: z
      .boolean()
      .optional()
      .describe(
        "Add wall-clock times next to block numbers: $createdAtTime and $updatedAtTime (exact, " +
          "read from the block) and $expiresAtEstimate. Costs one extra request per distinct " +
          "block, so it is off by default.",
      ),
    bytes: bytesMode,
  },
  get_entity: {
    key: z.string().describe("The entity key: 0x followed by 64 hex characters."),
    with_times: z
      .boolean()
      .optional()
      .describe("Add $createdAtTime, $updatedAtTime and $expiresAtEstimate. On by default."),
    bytes: bytesMode,
  },
  count_entities: filterShape,
  describe_attributes: {
    ...filterShape,
    sample: z
      .number()
      .int()
      .min(1)
      .max(MAX_LIMIT)
      .optional()
      .describe("How many matching entities to inspect, 1-100. Default 50."),
  },
  group_count: {
    ...filterShape,
    by: z
      .string()
      .describe("What to group on: an attribute name, or $owner or $creator. It need not be filterable."),
    top: z.number().int().min(1).max(200).optional().describe("Groups to return, largest first. Default 20."),
    max_scan: z
      .number()
      .int()
      .min(1)
      .max(MAX_SCAN)
      .optional()
      .describe(
        "Most entities to read, 1-10000. Default 2000. Each 100 is one request to the node, so " +
          "raise it only when the answer has to be complete.",
      ),
  },
  chain_status: {},
}

type Input<K extends keyof typeof inputs> = z.infer<z.ZodObject<(typeof inputs)[K]>>

function selection(fields: string[] | undefined): "*" | Record<string, true> {
  if (fields === undefined || fields.length === 0 || fields.includes("*")) return "*"
  return Object.fromEntries(fields.map((field) => [field, true as const]))
}

export async function queryEntities(context: ToolContext, input: Input<"query_entities">) {
  const limit = input.limit ?? DEFAULT_LIMIT
  const offset = input.offset ?? 0
  const page = await context.reader.query(buildExpression(input), {
    select: selection(input.select),
    ...(input.order_by && { orderBy: buildOrder(input.order_by) }),
    limit,
    ...(offset > 0 && { offset }),
    ...(input.with_count && { count: true }),
  })
  const mode: BytesMode = input.bytes ?? "preview"
  const returned = page.entities.length
  const timed = input.with_times
    ? await withTimes(clockOf(context), page.entities)
    : { rows: page.entities, skipped: 0 }
  return {
    entities: toJson(timed.rows, mode),
    returned,
    block_number: page.blockNumber.toString(),
    ...(page.count !== undefined && { total: page.count.toString() }),
    // A full page does not prove there is more, but a short one proves there is not.
    ...(returned === limit && { next_offset: offset + limit }),
    ...(timed.skipped > 0 && { note: TIMES_NOTE }),
  }
}

export async function getEntity(context: ToolContext, input: Input<"get_entity">) {
  if (!/^0x[0-9a-fA-F]{64}$/.test(input.key)) {
    throw new InputError("An entity key is 0x followed by 64 hex characters.")
  }
  const entity = await context.reader.getEntity(input.key as `0x${string}`)
  if (input.with_times === false) return toJson(entity, input.bytes ?? "preview")
  const timed = await withTimes(clockOf(context), [entity])
  return toJson(timed.rows[0], input.bytes ?? "preview")
}

export async function countEntities(context: ToolContext, input: FilterInput) {
  const page = await context.reader.query(buildExpression(input), {
    select: { $key: true },
    limit: 1,
    count: true,
  })
  if (page.count === undefined) throw new Error("The node returned no count.")
  return { total: page.count.toString(), block_number: page.blockNumber.toString() }
}

type AttributeSchema = Record<string, { type: string; indexed: boolean }>

export async function describeAttributes(
  context: ToolContext,
  input: Input<"describe_attributes">,
) {
  const page = await context.reader.query(buildExpression(input), {
    select: { $attributeSchema: true },
    limit: input.sample ?? 50,
    count: true,
  })
  const seen = new Map<string, { types: Set<string>; indexed: boolean; entities: number }>()
  for (const entity of page.entities) {
    const schema = (entity as { $attributeSchema?: AttributeSchema }).$attributeSchema ?? {}
    for (const [name, { type, indexed }] of Object.entries(schema)) {
      const entry = seen.get(name) ?? { types: new Set(), indexed: false, entities: 0 }
      entry.types.add(type)
      entry.indexed ||= indexed
      entry.entities += 1
      seen.set(name, entry)
    }
  }
  return {
    attributes: [...seen.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, entry]) => ({
        name,
        types: [...entry.types].sort(),
        filterable: entry.indexed,
        in_sampled_entities: entry.entities,
      })),
    sampled: page.entities.length,
    ...(page.count !== undefined && { total_matching: page.count.toString() }),
    block_number: page.blockNumber.toString(),
  }
}

const GROUPABLE_FIELDS = ["$owner", "$creator"]

function groupOf(value: unknown): { value: string; type?: string } {
  if (value === undefined || value === null) return { value: "(not set)" }
  if (typeof value === "object" && "type" in value && "value" in value) {
    const typed = value as { type: string; value: unknown }
    // Two blobs are almost never equal, and one can be 128 KB: not something to group on.
    if (typed.type === "bytes") return { value: "(bytes)", type: "bytes" }
    return { value: String(typed.value), type: typed.type }
  }
  return { value: String(value) }
}

/** Entities per parallel reader, and the most readers one scan runs. */
const SHARD_TARGET = 500
const MAX_SHARDS = 8
const KEY_SPACE = 2n ** 256n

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

/**
 * Counts matching entities per value of one field. Arkiv has no GROUP BY, so this reads the
 * matches itself, only the one field, and stops at a cap.
 *
 * It pages by key, not by offset: each page asks for keys after the last one seen, so an entity
 * written while the scan runs cannot shift the pages and be counted twice or missed. A large scan
 * reads several key ranges at once, since one page takes the node about a second.
 */
export async function groupCount(context: ToolContext, input: Input<"group_count">) {
  const { by } = input
  if (by.startsWith("$") && !GROUPABLE_FIELDS.includes(by)) {
    throw new InputError(`Cannot group by ${by}. Use an attribute, or ${GROUPABLE_FIELDS.join(" or ")}.`)
  }
  const maxScan = input.max_scan ?? DEFAULT_SCAN
  const deadline = Date.now() + (context.scanBudgetMs ?? SCAN_BUDGET_MS)

  const first = await context.reader.query(buildExpression(input), {
    select: { $key: true },
    limit: 1,
    count: true,
  })
  if (first.count === undefined) throw new Error("The node returned no count.")
  const total = first.count
  const toRead = Number(total < BigInt(maxScan) ? total : BigInt(maxScan))

  const groups = new Map<string, { value: string; type?: string; count: number }>()
  let scanned = 0
  let claimed = 0
  let outOfTime = false

  const readRange = async (range: { from?: string; before?: string }): Promise<boolean> => {
    let lastKey: string | undefined
    while (true) {
      const limit = Math.min(MAX_LIMIT, maxScan - claimed)
      if (limit <= 0) return false
      if (Date.now() >= deadline) {
        outOfTime = true
        return false
      }
      claimed += limit
      const where = [...(input.where ?? [])]
      if (lastKey !== undefined) where.push({ attribute: "$key", op: "gt", value: lastKey })
      else if (range.from) where.push({ attribute: "$key", op: "gte", value: range.from })
      if (range.before) where.push({ attribute: "$key", op: "lt", value: range.before })

      const page = await context.reader.query(buildExpression({ ...input, where }), {
        select: { $key: true, [by]: true },
        orderBy: buildOrder({ attribute: "$key" }),
        limit,
      })
      claimed -= limit - page.entities.length
      for (const entity of page.entities as Record<string, unknown>[]) {
        const group = groupOf(entity[by])
        const id = `${group.type ?? ""}:${group.value}`
        const entry = groups.get(id) ?? { ...group, count: 0 }
        entry.count += 1
        groups.set(id, entry)
        lastKey = entity.$key as string
      }
      scanned += page.entities.length
      // A page shorter than was asked for is the range's last. A full page proves nothing.
      if (page.entities.length < limit) return true
    }
  }

  const shards = Math.max(1, Math.min(MAX_SHARDS, Math.ceil(toRead / SHARD_TARGET)))
  const finished = toRead === 0 ? [true] : await Promise.all(keyRanges(shards).map(readRange))

  const ranked = [...groups.values()].sort(
    (a, b) => b.count - a.count || a.value.localeCompare(b.value),
  )
  const complete = finished.every(Boolean) || BigInt(scanned) >= total
  return {
    by,
    groups: ranked.slice(0, input.top ?? 20),
    distinct_values: ranked.length,
    scanned,
    total_matching: total.toString(),
    complete,
    block_number: first.blockNumber.toString(),
    ...(!complete && {
      note:
        `Stopped after ${scanned} of ${total} entities (${outOfTime ? "time limit" : "max_scan"}). ` +
        "The counts cover only those, so they are a partial tally, not the totals. Narrow the " +
        "filter or raise max_scan for a complete answer.",
    }),
  }
}

export async function chainStatus(context: ToolContext) {
  const timing = await context.reader.getBlockTiming()
  return {
    chain: context.chain.name,
    chain_id: context.chain.id,
    ...(context.chain.explorer && { explorer: context.chain.explorer }),
    current_block: timing.currentBlock.toString(),
    current_block_time: new Date(timing.currentBlockTime * 1000).toISOString(),
    block_duration_seconds: timing.blockDuration,
    access_key: context.hasAccessKey ? "configured" : "none (public endpoint, heavily rate limited)",
  }
}
