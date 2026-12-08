import { describe, expect, test } from "vitest"
import { buildExpression, buildOrder, InputError } from "../src/filters.js"

const OWNER = "0x000000000000000000000000000000000000dEaD"
const KEY = `0x${"ab".repeat(32)}`

describe("buildExpression", () => {
  test("a schema name filters on the schema tag", () => {
    expect(String(buildExpression({ schema: "posts" }))).toBe("arkiv.schema = str('posts')")
  })

  test("joins every part with AND", () => {
    const expression = buildExpression({
      schema: "posts",
      owner: OWNER,
      where: [
        { attribute: "category", op: "eq", value: "docs" },
        { attribute: "score", op: "gte", type: "dec", value: "4.0" },
      ],
    })
    expect(String(expression)).toBe(
      `arkiv.schema = str('posts') AND $owner = addr(${OWNER}) AND ` +
        "category = str('docs') AND score >= dec(4)",
    )
  })

  test("renders each operator", () => {
    const render = (where: Parameters<typeof buildExpression>[0]["where"]) =>
      String(buildExpression({ where }))
    expect(render([{ attribute: "n", op: "between", type: "u64", low: 1, high: "5" }])).toBe(
      "n BETWEEN u64(1) AND u64(5)",
    )
    expect(render([{ attribute: "name", op: "starts_with", value: "ab" }])).toBe(
      "name STARTSWITH str('ab')",
    )
    expect(render([{ attribute: "reviewed", op: "exists" }])).toBe("EXISTS(reviewed)")
    expect(render([{ attribute: "q", op: "has_type", type: "dec" }])).toBe("TYPEOF(q) = dec")
    expect(render([{ attribute: "open", op: "eq", value: true }])).toBe("open = true")
    expect(render([{ attribute: "level", op: "lt", type: "i32", value: 10 }])).toBe(
      "level < i32(10)",
    )
  })

  test("system attributes get their fixed type", () => {
    expect(String(buildExpression({ where: [{ attribute: "$key", op: "gt", value: KEY }] }))).toBe(
      `$key > key(${KEY})`,
    )
    expect(
      String(buildExpression({ where: [{ attribute: "$expiresAt", op: "lte", value: 500 }] })),
    ).toBe("$expiresAt <= u64(500)")
  })

  test("escapes quotes in strings", () => {
    expect(String(buildExpression({ where: [{ attribute: "a", op: "eq", value: "it's" }] }))).toBe(
      "a = str('it''s')",
    )
  })

  test("refuses an empty filter", () => {
    expect(() => buildExpression({})).toThrow(InputError)
    expect(() => buildExpression({ where: [] })).toThrow(/at least one filter/)
  })

  test("refuses a number with no type, instead of guessing", () => {
    expect(() => buildExpression({ where: [{ attribute: "score", op: "gt", value: 4 }] })).toThrow(
      /names no type/,
    )
  })

  test("refuses the wrong type for a system attribute", () => {
    expect(() =>
      buildExpression({ where: [{ attribute: "$owner", op: "eq", type: "str", value: OWNER }] }),
    ).toThrow(/always addr/)
  })

  test("refuses system fields that are not indexed", () => {
    expect(() =>
      buildExpression({ where: [{ attribute: "$createdAt", op: "gt", value: 1 }] }),
    ).toThrow(/cannot be filtered on/)
  })

  test("explains a value that does not fit its type", () => {
    expect(() => buildExpression({ owner: "0x123" })).toThrow(/not a valid addr/)
    expect(() =>
      buildExpression({ where: [{ attribute: "n", op: "eq", type: "i32", value: "abc" }] }),
    ).toThrow(/not a valid i32/)
  })

  test("says which field an operator is missing", () => {
    expect(() => buildExpression({ where: [{ attribute: "n", op: "eq" }] })).toThrow(/needs "value"/)
    expect(() =>
      buildExpression({ where: [{ attribute: "n", op: "between", type: "u64", low: 1 }] }),
    ).toThrow(/needs "high"/)
  })
})

describe("buildOrder", () => {
  test("system attributes need no type", () => {
    expect(buildOrder({ attribute: "$key" })).toMatchObject({ name: "$key", direction: "asc" })
  })

  test("attributes carry their type and direction", () => {
    expect(buildOrder({ attribute: "score", type: "dec", direction: "desc" })).toMatchObject({
      name: "score",
      direction: "desc",
    })
  })

  test("refuses an attribute with no type", () => {
    expect(() => buildOrder({ attribute: "score" })).toThrow(/needs its "type"/)
  })

  test("refuses $createdAt", () => {
    expect(() => buildOrder({ attribute: "$createdAt" })).toThrow(/cannot be sorted on/)
  })
})

describe("any_of", () => {
  const open = { attribute: "state", op: "eq" as const, value: "open" }
  const closed = { attribute: "state", op: "eq" as const, value: "closed" }

  test("alternatives are joined with OR, inside the rest of the filter", () => {
    expect(String(buildExpression({ schema: "posts", any_of: [open, closed] }))).toBe(
      "arkiv.schema = str('posts') AND (state = str('open') OR state = str('closed'))",
    )
  })

  test("an alternative can be several conditions that hold together", () => {
    const expression = buildExpression({
      any_of: [open, [closed, { attribute: "score", op: "gt", type: "i32", value: 3 }]],
    })
    expect(String(expression)).toBe("state = str('open') OR state = str('closed') AND score > i32(3)")
  })

  test("on its own it counts as a filter, and one alternative needs no OR", () => {
    expect(String(buildExpression({ any_of: [open] }))).toBe("state = str('open')")
    expect(String(buildExpression({ schema: "posts", any_of: [[open]] }))).toBe(
      "arkiv.schema = str('posts') AND state = str('open')",
    )
  })

  test("an empty alternative is refused, and an empty list is no filter", () => {
    expect(() => buildExpression({ any_of: [[]] })).toThrow(InputError)
    expect(() => buildExpression({ any_of: [] })).toThrow(/at least one filter/)
  })
})
