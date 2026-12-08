import { ENTITY_EVENTS_ABI } from "@arkiv-network/sdk"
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
import { fromUnits, mean, NUMERIC_TYPES, toUnits } from "./decimal.js"
import { BYTES_MODES, type BytesMode, toJson } from "./format.js"
import { advance, NODE_PAGE, type Outcome, resumeScan, type Scan, startScan } from "./scan.js"
import { BlockClock, withTimes } from "./time.js"

export const MAX_LIMIT = NODE_PAGE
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
  getLogs(args: Record<string, unknown>): Promise<EventLog[]>
}

/** One decoded log from the Arkiv operation address. */
export type EventLog = {
  eventName: string
  args: Record<string, unknown>
  blockNumber: bigint | null
  transactionHash: string | null
  logIndex: number | null
}

export type ToolContext = {
  reader: ArkivReader
  chain: { id: number; name: string; explorer?: string | undefined }
  /** Whether requests carry an access key. Without one the public endpoint rate limits hard. */
  hasAccessKey: boolean
  /** True for a local node or a custom RPC URL, where Arkiv's access key and limits do not apply. */
  ownEndpoint?: boolean
  /** Made on first use, and kept so block times are read once per server. */
  clock?: BlockClock
  /** How long one call may keep reading a scan, in milliseconds. Defaults to SCAN_BUDGET_MS. */
  scanBudgetMs?: number
  /** When the node last said its rate limit resets, as a time in milliseconds. */
  rateLimit?: { resetsAt?: number }
  /** Scans a call left unfinished, by the id a later call resumes them with. */
  scans?: Map<string, Scan<unknown>>
}

/** Entities one group_count or aggregate call reads when not told otherwise, and the most it will. */
export const DEFAULT_SCAN = 10_000
/** Without an access key the node allows about 1000 queries an hour, so the default is smaller. */
export const DEFAULT_SCAN_NO_KEY = 2_000
export const MAX_SCAN = 100_000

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
  any_of: z
    .array(z.union([condition, z.array(condition).min(1)]))
    .optional()
    .describe(
      "OR: alternatives of which at least one must hold, on top of everything else in the " +
        "filter. Each alternative is one condition, or a list of conditions that must all hold " +
        'together. E.g. two conditions on "end" match entities with either value.',
    ),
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

const scanShape = {
  max_scan: z
    .number()
    .int()
    .min(1)
    .max(MAX_SCAN)
    .optional()
    .describe(
      "Most entities to read in this call, 1-100000. Default 10000, or 2000 when no access key " +
        "is set. Each 100 is one request to the node.",
    ),
  resume: z
    .string()
    .optional()
    .describe(
      "The resume id from a result that was not complete. Continues that scan and returns the " +
        "figures for everything read so far. Send it with no filter: the scan keeps its own.",
    ),
}

export const AGGREGATE_SORTS = ["sum", "avg", "min", "max", "count"] as const

export const EVENT_TYPES = [
  "EntityCreated",
  "EntityPatched",
  "ExpiryExtended",
  "OwnershipTransferred",
  "EntityDeleted",
] as const
export const MAX_EVENT_MINUTES = 30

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
      .optional()
      .describe("What to group on: an attribute name, or $owner or $creator. It need not be filterable."),
    top: z.number().int().min(1).max(200).optional().describe("Groups to return, largest first. Default 20."),
    ...scanShape,
  },
  aggregate: {
    ...filterShape,
    of: z
      .string()
      .optional()
      .describe("The numeric attribute to add up (i32, u64, u256 or dec). It need not be filterable."),
    by: z
      .string()
      .optional()
      .describe("Optional: also break the figures down per value of this attribute, $owner or $creator."),
    sort: z
      .enum(AGGREGATE_SORTS)
      .optional()
      .describe("With by: which figure ranks the groups, largest first. Default sum."),
    top: z.number().int().min(1).max(200).optional().describe("With by: groups to return. Default 20."),
    ...scanShape,
  },
  recent_events: {
    key: z.string().optional().describe("Only events for this entity key."),
    owner: z
      .string()
      .optional()
      .describe("Only events for entities this address owns, or ownership transfers to or from it."),
    types: z.array(z.enum(EVENT_TYPES)).optional().describe("Only these event types. Default all."),
    minutes: z
      .number()
      .min(1)
      .max(MAX_EVENT_MINUTES)
      .optional()
      .describe("How far back to look, 1-30. Default 30, which is as far as the node keeps events."),
    limit: z.number().int().min(1).max(200).optional().describe("Events to return, newest first. Default 50."),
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

function checkGroupable(by: string): void {
  if (by.startsWith("$") && !GROUPABLE_FIELDS.includes(by)) {
    throw new InputError(`Cannot group by ${by}. Use an attribute, or ${GROUPABLE_FIELDS.join(" or ")}.`)
  }
}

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

const groupId = (group: { value: string; type?: string }) => `${group.type ?? ""}:${group.value}`

function filterOf(input: FilterInput): FilterInput {
  return { schema: input.schema, where: input.where, any_of: input.any_of, owner: input.owner, creator: input.creator }
}

const defaultScan = (context: ToolContext) =>
  context.hasAccessKey || context.ownEndpoint ? DEFAULT_SCAN : DEFAULT_SCAN_NO_KEY

/** What every scanning tool reports about how far it got. */
function progress(scan: Scan<unknown>, outcome: Outcome) {
  return {
    scanned: scan.scanned,
    total_matching: scan.total.toString(),
    complete: outcome.complete,
    block_number: scan.blockNumber.toString(),
    ...(!outcome.complete && {
      resume: scan.id,
      note:
        `Stopped after ${scan.scanned} of ${scan.total} entities (${outcome.reason}). The figures ` +
        "cover only those, so they are a partial tally, not the totals. To continue, call again " +
        `with only resume: "${scan.id}".`,
    }),
  }
}

type Tally = { by: string; groups: Map<string, { value: string; type?: string; count: number }> }

/**
 * Counts matching entities per value of one field. Arkiv has no GROUP BY, so this reads the
 * matches itself, only the one field. A scan too large for one call stops with a resume id.
 */
export async function groupCount(context: ToolContext, input: Input<"group_count">) {
  let scan: Scan<Tally>
  if (input.resume !== undefined) {
    scan = resumeScan(context, "group_count", input.resume)
  } else {
    if (input.by === undefined) throw new InputError('group_count needs "by": the attribute to group on.')
    checkGroupable(input.by)
    scan = await startScan(context, "group_count", filterOf(input), [input.by], {
      by: input.by,
      groups: new Map(),
    })
  }
  const { by, groups } = scan.data
  const outcome = await advance(context, scan, input.max_scan ?? defaultScan(context), (row) => {
    const group = groupOf(row[by])
    const entry = groups.get(groupId(group)) ?? { ...group, count: 0 }
    entry.count += 1
    groups.set(groupId(group), entry)
  })
  const ranked = [...groups.values()].sort((a, b) => b.count - a.count || a.value.localeCompare(b.value))
  const { scanned, total_matching, complete, block_number, ...rest } = progress(scan, outcome)
  return {
    by,
    groups: ranked.slice(0, input.top ?? 20),
    distinct_values: ranked.length,
    scanned,
    total_matching,
    complete,
    block_number,
    ...rest,
  }
}

type Figures = { count: number; sum: bigint; min: bigint; max: bigint }
type Sums = {
  of: string
  by: string | undefined
  overall: Figures | undefined
  groups: Map<string, { value: string; type?: string; figures: Figures }>
  /** Entities where the attribute was unset or not a number. */
  withoutValue: number
}

function add(figures: Figures | undefined, units: bigint): Figures {
  if (figures === undefined) return { count: 1, sum: units, min: units, max: units }
  figures.count += 1
  figures.sum += units
  if (units < figures.min) figures.min = units
  if (units > figures.max) figures.max = units
  return figures
}

function report(figures: Figures) {
  return {
    count: figures.count,
    sum: fromUnits(figures.sum),
    avg: fromUnits(mean(figures.sum, figures.count)),
    min: fromUnits(figures.min),
    max: fromUnits(figures.max),
  }
}

/**
 * Sum, average, smallest and largest of one numeric attribute over the matches, overall and
 * optionally per value of another field. Exact: no floating point.
 */
export async function aggregate(context: ToolContext, input: Input<"aggregate">) {
  let scan: Scan<Sums>
  if (input.resume !== undefined) {
    scan = resumeScan(context, "aggregate", input.resume)
  } else {
    if (input.of === undefined) throw new InputError('aggregate needs "of": the numeric attribute.')
    if (input.of.startsWith("$")) throw new InputError(`${input.of} is not an attribute.`)
    if (input.by !== undefined) checkGroupable(input.by)
    const fields = input.by === undefined ? [input.of] : [input.of, input.by]
    scan = await startScan(context, "aggregate", filterOf(input), fields, {
      of: input.of,
      by: input.by,
      overall: undefined,
      groups: new Map(),
      withoutValue: 0,
    })
  }
  const sums = scan.data
  const outcome = await advance(context, scan, input.max_scan ?? defaultScan(context), (row) => {
    const units = toUnits(row[sums.of])
    if (units === undefined) {
      sums.withoutValue += 1
      return
    }
    sums.overall = add(sums.overall, units)
    if (sums.by === undefined) return
    const group = groupOf(row[sums.by])
    const entry = sums.groups.get(groupId(group))
    if (entry) add(entry.figures, units)
    else sums.groups.set(groupId(group), { ...group, figures: add(undefined, units) })
  })

  const sort = input.sort ?? "sum"
  const rank = (figures: Figures) =>
    sort === "count" ? BigInt(figures.count) : sort === "avg" ? mean(figures.sum, figures.count) : figures[sort]
  const ranked = [...sums.groups.values()].sort((a, b) => {
    const [x, y] = [rank(a.figures), rank(b.figures)]
    return x === y ? a.value.localeCompare(b.value) : x < y ? 1 : -1
  })
  return {
    of: sums.of,
    overall: sums.overall ? report(sums.overall) : { count: 0 },
    ...(sums.by !== undefined && {
      by: sums.by,
      sorted_by: sort,
      groups: ranked.slice(0, input.top ?? 20).map(({ figures, ...group }) => ({ ...group, ...report(figures) })),
      distinct_values: ranked.length,
    }),
    ...(sums.withoutValue > 0 && {
      without_value: sums.withoutValue,
      without_value_note: `Entities where "${sums.of}" is unset or not one of ${NUMERIC_TYPES.join(", ")}; left out of every figure.`,
    }),
    ...progress(scan, outcome),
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
    access_key: context.hasAccessKey
      ? "configured"
      : context.ownEndpoint
        ? "not used (own endpoint)"
        : "none (public endpoint, heavily rate limited)",
  }
}

/** Where every entity event is emitted from. The SDK watches this address but does not export it. */
const ARKIV_ADDRESS = "0x4400000000000000000000000000000000000044"

/**
 * How far back recent_events will look. On Rabdi the node serves logs for about the last 1000
 * blocks; older ranges fail, or come back empty with no error. Staying inside 900 keeps every
 * answer one the node really has.
 */
export const EVENT_WINDOW_BLOCKS = 900

const eventAbi = (type: string) => ENTITY_EVENTS_ABI.find((item) => item.name === type)

function describeEvent(log: EventLog, timeOf: (block: bigint) => string) {
  const { args } = log
  const block = log.blockNumber as bigint
  return {
    type: log.eventName,
    entity_key: args.entityKey,
    ...(args.owner !== undefined && { owner: args.owner }),
    ...(args.previousOwner !== undefined && { previous_owner: args.previousOwner }),
    ...(args.newOwner !== undefined && { new_owner: args.newOwner }),
    ...(args.expiresAt !== undefined && { expires_at_block: String(args.expiresAt) }),
    block: block.toString(),
    time_estimate: timeOf(block),
    transaction: log.transactionHash,
  }
}

/**
 * What was created, changed, extended, transferred or deleted in the last few minutes. The node
 * keeps only a short window of events, so this is recent activity, not an entity's history.
 */
export async function recentEvents(context: ToolContext, input: Input<"recent_events">) {
  if (input.key !== undefined && !/^0x[0-9a-fA-F]{64}$/.test(input.key)) {
    throw new InputError("An entity key is 0x followed by 64 hex characters.")
  }
  if (input.owner !== undefined && !/^0x[0-9a-fA-F]{40}$/.test(input.owner)) {
    throw new InputError("An owner is an address: 0x followed by 40 hex characters.")
  }
  const types = input.types?.length ? [...new Set(input.types)] : [...EVENT_TYPES]
  const limit = input.limit ?? 50
  const timing = await context.reader.getBlockTiming()
  const head = timing.currentBlock
  const wanted = Math.ceil(((input.minutes ?? MAX_EVENT_MINUTES) * 60) / timing.blockDuration)

  const read = async (blocks: number): Promise<{ logs: EventLog[]; from: bigint }> => {
    const from = head > BigInt(blocks) ? head - BigInt(blocks) : 0n
    const range = { address: ARKIV_ADDRESS, fromBlock: from, toBlock: head }
    if (input.key === undefined && input.owner === undefined && types.length === EVENT_TYPES.length) {
      return { logs: await context.reader.getLogs({ ...range, events: ENTITY_EVENTS_ABI }), from }
    }
    // Key and owner are indexed, so the node filters on them, one event type per request.
    const calls = types.flatMap((type) => {
      const key = input.key !== undefined && { entityKey: input.key }
      const owners =
        input.owner === undefined
          ? [{}]
          : type === "OwnershipTransferred"
            ? [{ previousOwner: input.owner }, { newOwner: input.owner }]
            : [{ owner: input.owner }]
      return owners.map((owner) =>
        context.reader.getLogs({ ...range, event: eventAbi(type), args: { ...key, ...owner } }),
      )
    })
    return { logs: (await Promise.all(calls)).flat(), from }
  }

  let result: { logs: EventLog[]; from: bigint }
  const blocks = Math.min(EVENT_WINDOW_BLOCKS, wanted)
  try {
    result = await read(blocks)
  } catch (error) {
    // The node's window moves; when it has shrunk under us, half of it is still there.
    if (!(error instanceof Error) || !/NotImplemented|segment_range/i.test(error.message)) throw error
    result = await read(Math.ceil(blocks / 2))
  }

  const seen = new Set<string>()
  const logs = result.logs
    .filter((log) => {
      if (log.blockNumber === null || log.logIndex === null) return false
      const id = `${log.blockNumber}:${log.logIndex}`
      if (seen.has(id)) return false
      seen.add(id)
      return true
    })
    .sort((a, b) =>
      a.blockNumber === b.blockNumber
        ? (b.logIndex as number) - (a.logIndex as number)
        : (b.blockNumber as bigint) > (a.blockNumber as bigint)
          ? 1
          : -1,
    )
  const byType: Record<string, number> = {}
  for (const log of logs) byType[log.eventName] = (byType[log.eventName] ?? 0) + 1
  const timeOf = (block: bigint) =>
    new Date((timing.currentBlockTime - Number(head - block) * timing.blockDuration) * 1000).toISOString()

  return {
    events: logs.slice(0, limit).map((log) => describeEvent(log, timeOf)),
    returned: Math.min(limit, logs.length),
    total_in_window: logs.length,
    by_type: byType,
    from_block: result.from.toString(),
    to_block: head.toString(),
    window_minutes: Math.round((Number(head - result.from) * timing.blockDuration) / 60),
    ...(logs.length > limit && {
      note: `Showing the newest ${limit} of ${logs.length}. Narrow by key, owner, types or minutes to see the rest.`,
    }),
  }
}
