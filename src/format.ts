/** How `bytes` attributes are returned. They can be up to 128 KB each, far too much for a model. */
export const BYTES_MODES = ["preview", "full", "omit"] as const
export type BytesMode = (typeof BYTES_MODES)[number]

/** Characters of decoded text, or bytes of hex, that a preview keeps. */
export const PREVIEW_LIMIT = 1000

type ArkivValueLike = { type: string; value: unknown }

function isValue(value: unknown): value is ArkivValueLike {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as ArkivValueLike).type === "string" &&
    "value" in value
  )
}

function hexToBytes(hex: string): Uint8Array {
  return Uint8Array.from(Buffer.from(hex.slice(2), "hex"))
}

function decodeUtf8(bytes: Uint8Array): string | undefined {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes)
  } catch {
    return undefined
  }
}

export function formatBytes(hex: string, mode: BytesMode) {
  const bytes = hexToBytes(hex)
  const base = { type: "bytes", size: bytes.length }
  if (mode === "omit") return base

  const text = decodeUtf8(bytes)
  if (mode === "full") return text === undefined ? { ...base, hex } : { ...base, text }

  if (text !== undefined) {
    return text.length > PREVIEW_LIMIT
      ? { ...base, text: text.slice(0, PREVIEW_LIMIT), truncated: true }
      : { ...base, text }
  }
  return bytes.length > PREVIEW_LIMIT
    ? { ...base, hex: hex.slice(0, 2 + PREVIEW_LIMIT * 2), truncated: true }
    : { ...base, hex }
}

/**
 * Makes an SDK result safe to send as JSON: bigints become decimal strings, and `bytes` values are
 * decoded, cut or dropped as the mode says.
 */
export function toJson(value: unknown, mode: BytesMode): unknown {
  if (typeof value === "bigint") return value.toString()
  if (Array.isArray(value)) return value.map((item) => toJson(item, mode))
  if (isValue(value) && value.type === "bytes" && typeof value.value === "string") {
    return formatBytes(value.value, mode)
  }
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, field]) => field !== undefined)
        .map(([name, field]) => [name, toJson(field, mode)]),
    )
  }
  return value
}
