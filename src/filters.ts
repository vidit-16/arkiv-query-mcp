import {
  and,
  asc,
  between,
  desc,
  eq,
  exists,
  type Expression,
  gt,
  gte,
  hasType,
  lt,
  lte,
  type OrderTerm,
  or,
  startsWith,
} from "@arkiv-network/sdk/query"
import { addr, bool, dec, i32, key, str, u64, u256 } from "@arkiv-network/sdk/schema"

/** The attribute types a filter can compare against. `bytes` is never indexed, so never here. */
export const VALUE_TYPES = ["bool", "i32", "u64", "u256", "dec", "str", "addr", "key"] as const
export type ValueType = (typeof VALUE_TYPES)[number]

export const OPERATORS = [
  "eq",
  "gt",
  "gte",
  "lt",
  "lte",
  "between",
  "starts_with",
  "exists",
  "has_type",
] as const
export type Operator = (typeof OPERATORS)[number]

export type Scalar = string | number | boolean

export type Condition = {
  attribute: string
  op: Operator
  type?: ValueType | undefined
  value?: Scalar | undefined
  low?: Scalar | undefined
  high?: Scalar | undefined
}

export type FilterInput = {
  /** A named schema: matches entities tagged `arkiv.schema = <name>`. */
  schema?: string | undefined
  /** Conditions that must all hold. */
  where?: Condition[] | undefined
  /**
   * Alternatives, of which at least one must hold. An alternative is one condition, or a list of
   * conditions that must all hold together.
   */
  any_of?: (Condition | Condition[])[] | undefined
  owner?: string | undefined
  creator?: string | undefined
}

export type OrderInput = {
  attribute: string
  direction?: "asc" | "desc" | undefined
  type?: ValueType | undefined
}

/** A problem with what the caller asked for, as opposed to a failure of the network or node. */
export class InputError extends Error {
  override name = "InputError"
}

/** The system attributes a query can filter on, and the type each one always has. */
const SYSTEM_TYPES: Record<string, ValueType> = {
  $key: "key",
  $owner: "addr",
  $creator: "addr",
  $expiresAt: "u64",
}

const SCHEMA_TAG = "arkiv.schema"

function typeFor(condition: Condition, sample: Scalar): ValueType {
  const fixed = SYSTEM_TYPES[condition.attribute]
  if (fixed !== undefined) {
    if (condition.type !== undefined && condition.type !== fixed) {
      throw new InputError(`${condition.attribute} is always ${fixed}, not ${condition.type}.`)
    }
    return fixed
  }
  if (condition.attribute.startsWith("$")) {
    throw new InputError(
      `${condition.attribute} cannot be filtered on. Only ${Object.keys(SYSTEM_TYPES).join(", ")} ` +
        "and attributes can.",
    )
  }
  if (condition.type !== undefined) return condition.type
  if (typeof sample === "boolean") return "bool"
  if (typeof sample === "string") return "str"
  throw new InputError(
    `Condition on "${condition.attribute}" compares a number but names no type. Set "type" to ` +
      "i32, u64, u256 or dec: the node compares values of one type only, so a wrong guess " +
      "matches nothing without an error.",
  )
}

function typed(type: ValueType, value: Scalar, attribute: string) {
  try {
    switch (type) {
      case "bool":
        if (typeof value !== "boolean") throw new Error("expected true or false")
        return bool(value)
      case "i32":
        return i32(typeof value === "string" ? Number(value) : (value as number))
      case "u64":
        return u64(value as string | number)
      case "u256":
        return u256(value as string | number)
      case "dec":
        return dec(value as string | number)
      case "str":
        return str(String(value))
      case "addr":
        return addr(String(value))
      case "key":
        return key(String(value) as `0x${string}`)
    }
  } catch (error) {
    throw new InputError(
      `Value ${JSON.stringify(value)} for "${attribute}" is not a valid ${type}: ` +
        (error instanceof Error ? error.message : String(error)),
    )
  }
}

function need<T>(value: T | undefined, field: string, condition: Condition): T {
  if (value === undefined) {
    throw new InputError(
      `Condition on "${condition.attribute}" with op "${condition.op}" needs "${field}".`,
    )
  }
  return value
}

export function conditionToExpression(condition: Condition): Expression {
  const { attribute, op } = condition
  switch (op) {
    case "exists":
      return exists(attribute)
    case "has_type":
      return hasType(attribute, need(condition.type, "type", condition))
    case "starts_with":
      return startsWith(attribute, String(need(condition.value, "value", condition)))
    case "between": {
      const low = need(condition.low, "low", condition)
      const high = need(condition.high, "high", condition)
      const type = typeFor(condition, low)
      return between(attribute, typed(type, low, attribute), typed(type, high, attribute))
    }
    default: {
      const value = need(condition.value, "value", condition)
      const literal = typed(typeFor(condition, value), value, attribute)
      const compare = { eq, gt, gte, lt, lte }[op]
      return compare(attribute, literal)
    }
  }
}

function alternative(item: Condition | Condition[]): Expression {
  if (!Array.isArray(item)) return conditionToExpression(item)
  if (item.length === 0) throw new InputError('An "any_of" alternative cannot be an empty list.')
  const parts = item.map(conditionToExpression)
  return parts.length === 1 ? (parts[0] as Expression) : and(...parts)
}

/**
 * Builds the query expression for a filter. Every part must hold; `any_of` is one part, and holds
 * when any of its alternatives does.
 *
 * @throws {InputError} If the filter is empty: the query language cannot match every entity.
 */
export function buildExpression(filter: FilterInput): Expression {
  const parts: Expression[] = []
  if (filter.schema !== undefined) parts.push(eq(SCHEMA_TAG, typed("str", filter.schema, SCHEMA_TAG)))
  if (filter.owner !== undefined) parts.push(eq("$owner", typed("addr", filter.owner, "$owner")))
  if (filter.creator !== undefined) {
    parts.push(eq("$creator", typed("addr", filter.creator, "$creator")))
  }
  for (const condition of filter.where ?? []) parts.push(conditionToExpression(condition))
  const alternatives = (filter.any_of ?? []).map(alternative)
  if (alternatives.length === 1) parts.push(alternatives[0] as Expression)
  else if (alternatives.length > 1) parts.push(or(...alternatives))

  if (parts.length === 0) {
    throw new InputError(
      'A query needs at least one filter: "schema", "owner", "creator", a "where" condition or ' +
        '"any_of". ' +
        "Arkiv cannot list every entity on the chain.",
    )
  }
  return parts.length === 1 ? (parts[0] as Expression) : and(...parts)
}

export function buildOrder(order: OrderInput): OrderTerm {
  const direction = order.direction === "desc" ? desc : asc
  const fixed = SYSTEM_TYPES[order.attribute]
  if (fixed !== undefined) return direction(order.attribute)
  if (order.attribute.startsWith("$")) {
    throw new InputError(
      `${order.attribute} cannot be sorted on. Sort by ${Object.keys(SYSTEM_TYPES).join(", ")} ` +
        "or an attribute.",
    )
  }
  if (order.type === undefined) {
    throw new InputError(
      `Sorting by "${order.attribute}" needs its "type": the node sorts an attribute as one type.`,
    )
  }
  return direction(order.attribute, order.type)
}
