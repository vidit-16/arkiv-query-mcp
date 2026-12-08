import { DECIMAL_SCALE } from "@arkiv-network/sdk/schema"

/**
 * Exact arithmetic on Arkiv's numeric attributes. Every number is held as a bigint count of the
 * smallest `dec` unit, so sums over thousands of entities never drift the way floats do.
 */
const UNIT = 10n ** BigInt(DECIMAL_SCALE)

export const NUMERIC_TYPES = ["i32", "u64", "u256", "dec"]

/** The units of a numeric attribute as the SDK returns it, or undefined if it is not a number. */
export function toUnits(attribute: unknown): bigint | undefined {
  if (typeof attribute !== "object" || attribute === null) return undefined
  const { type, value } = attribute as { type?: unknown; value?: unknown }
  if (typeof type !== "string" || !NUMERIC_TYPES.includes(type)) return undefined
  if (typeof value === "bigint") return value * UNIT
  if (typeof value === "number") return Number.isInteger(value) ? BigInt(value) * UNIT : parse(String(value))
  if (typeof value === "string") return parse(value)
  return undefined
}

function parse(text: string): bigint | undefined {
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(text.trim())
  if (!match) return undefined
  const [, sign, whole, fraction = ""] = match
  const units = BigInt(whole as string) * UNIT + BigInt(fraction.padEnd(DECIMAL_SCALE, "0").slice(0, DECIMAL_SCALE))
  return sign === "-" ? -units : units
}

export function fromUnits(units: bigint): string {
  const sign = units < 0n ? "-" : ""
  const magnitude = units < 0n ? -units : units
  const fraction = (magnitude % UNIT).toString().padStart(DECIMAL_SCALE, "0").replace(/0+$/, "")
  return `${sign}${magnitude / UNIT}${fraction && `.${fraction}`}`
}

/** The mean, cut (not rounded) at the smallest unit. */
export function mean(sum: bigint, count: number): bigint {
  return sum / BigInt(count)
}
