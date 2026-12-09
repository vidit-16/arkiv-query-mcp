// Ground truth for the eval. Reads whole schemas straight from the chain with the SDK and nothing
// from src/, so a bug in the server cannot also be a bug in the answer key.
//
// It pages by offset in key order, where the server pages by key range: two different ways to
// read the same entities. That is safe here because the schemas chosen do not change while the
// read runs, and the read checks that by comparing its row count to the node's count.
import { createPublicClient } from "@arkiv-network/sdk"
import { rabdi } from "@arkiv-network/sdk/chains"
import { asc, eq } from "@arkiv-network/sdk/query"
import { str } from "@arkiv-network/sdk/schema"
import { http } from "viem"

const PAGE = 100
const PARALLEL = 12
const SYSTEM = ["$key", "$owner", "$creator", "$createdAt", "$updatedAt", "$expiresAt"]

export function makeClient(accessKey = process.env.ARKIV_ACCESS_KEY ?? "") {
  return createPublicClient({ chain: rabdi({ accessKey }), transport: http(undefined, { timeout: 30_000 }) })
}

const tagged = (schema) => eq("arkiv.schema", str(schema))

/** Every entity of a schema, with every attribute except bytes, as plain values. */
export async function readSchema(client, schema) {
  const first = await client.query(tagged(schema), { select: { $attributeSchema: true }, limit: PAGE, count: true })
  const total = Number(first.count)
  const names = new Set()
  for (const entity of first.entities) {
    for (const [name, { type }] of Object.entries(entity.$attributeSchema ?? {})) {
      if (type !== "bytes") names.add(name)
    }
  }
  const read = async (select) => {
    const offsets = Array.from({ length: Math.ceil(total / PAGE) }, (_, i) => i * PAGE)
    const pages = new Array(offsets.length)
    let next = 0
    await Promise.all(
      Array.from({ length: PARALLEL }, async () => {
        while (next < offsets.length) {
          const index = next++
          const offset = offsets[index]
          const page = await client.query(tagged(schema), {
            select,
            orderBy: asc("$key"),
            limit: PAGE,
            ...(offset > 0 && { offset }),
          })
          pages[index] = page.entities
        }
      }),
    )
    return pages.flat()
  }
  const select = (fields) => Object.fromEntries(fields.map((field) => [field, true]))
  let raw = await read(select([...SYSTEM, ...names]))
  // The first hundred entities may not carry every attribute the schema uses, so look again.
  const seen = new Set()
  for (const row of raw) for (const name of Object.keys(row)) if (!name.startsWith("$")) seen.add(name)
  const all = await read({ $key: true, $attributeSchema: true })
  const missing = new Set()
  for (const row of all) {
    for (const [name, { type }] of Object.entries(row.$attributeSchema ?? {})) {
      if (type !== "bytes" && !names.has(name)) missing.add(name)
    }
  }
  if (missing.size > 0) raw = await read(select([...SYSTEM, ...names, ...missing]))

  const rows = raw.map((row) => {
    const flat = {}
    for (const [name, value] of Object.entries(row)) {
      if (value === undefined || value === null) continue
      flat[name] = typeof value === "object" && "value" in value ? plain(value.value) : plain(value)
    }
    return flat
  })
  const keys = new Set(rows.map((row) => row.$key))
  if (rows.length !== total || keys.size !== total) {
    throw new Error(`${schema}: read ${rows.length} rows (${keys.size} distinct), node counts ${total}. It changed mid-read.`)
  }
  return rows
}

// u64 and u256 arrive as bigint; every value in these schemas fits a double exactly.
const plain = (value) => (typeof value === "bigint" ? Number(value) : value)

export async function snapshot(client, schemas) {
  const db = {}
  for (const schema of schemas) db[schema] = await readSchema(client, schema)
  return db
}

// Small helpers the questions use to state their answers.
export const count = (rows, test = () => true) => rows.filter(test).length
export const sum = (rows, field) => rows.reduce((total, row) => total + (row[field] === undefined ? 0 : Number(row[field])), 0)
export const values = (rows, field) => rows.filter((row) => row[field] !== undefined).map((row) => Number(row[field]))
export function tally(rows, field) {
  const counts = new Map()
  for (const row of rows) {
    const key = row[field] === undefined ? "(not set)" : String(row[field])
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
}
export function totals(rows, by, field) {
  const sums = new Map()
  for (const row of rows) {
    if (row[field] === undefined) continue
    const key = String(row[by])
    sums.set(key, (sums.get(key) ?? 0) + Number(row[field]))
  }
  return [...sums.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
}
/** The top entry, or null when the top two are too close to call a single winner. */
export function clearWinner(ranked) {
  if (ranked.length === 0) return null
  if (ranked.length > 1 && Math.abs(ranked[0][1] - ranked[1][1]) < 1e-9) return null
  return ranked[0][0]
}
