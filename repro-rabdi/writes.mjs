// Re-checks on Rabdi with SDK 1.0.1 that need a funded wallet. Fund one at
// https://hub.arkiv.network/faucet, then:
//
//   node --env-file=../mohar/.env repro-rabdi/writes.mjs
//
// Signs with WITNESS_A_KEY and creates entities under project = "mohar-repro".
//
// Results on 9 Dec 2026:
//   3. extendEntity with fromDays(14) on an entity that already had 14 days gained 4 blocks, so it
//      still sets a lifetime from now and does not add. The SDK now documents this.
//   5. Patching a readonly entity is rejected, and the error says it can still be extended,
//      transferred or deleted. Its owner deleted it. Documented behaviour now, with a clear message.
//   9. A batch of 1 or 2 creates of 39 KB each went through. A batch of 4 (156 KB) failed with
//      "Execution error without revert data": nothing in the error mentions size.
import { createPublicClient, createWalletClient, ExpirationTime } from "@arkiv-network/sdk"
import { rabdi } from "@arkiv-network/sdk/chains"
import { bytes, defineSchema, str } from "@arkiv-network/sdk/schema"
import { http, stringToBytes } from "viem"
import { privateKeyToAccount } from "viem/accounts"

const key = process.env.WITNESS_A_KEY
if (!key) throw new Error("Set WITNESS_A_KEY to a funded Rabdi test wallet's private key")
const chain = rabdi({ accessKey: process.env.ARKIV_ACCESS_KEY ?? "" })
const account = privateKeyToAccount(key)
const wallet = createWalletClient({ chain, transport: http(undefined, { retryCount: 0 }), account })
const reader = createPublicClient({ chain, transport: http() })
const firstLine = (e) => String(e.message).split("\n").filter(Boolean).slice(0, 2).join(" | ").slice(0, 240)

const Notes = defineSchema({ project: str().indexed(), body: bytes() })
const note = (text) => ({ project: "mohar-repro", body: stringToBytes(text) })

console.log("\n=== 3 extendEntity sets a lifetime from now, it does not add")
{
  const { entityKey } = await wallet.createEntity(Notes, note("repro"), {
    expiration: ExpirationTime.fromDays(14),
    flags: { permissionlessExtension: true },
  })
  const before = (await reader.getEntity(entityKey)).$expiresAt
  console.log("created", entityKey, "expiresAt", before)
  try {
    const { expiresAt: after } = await wallet.extendEntity({ entityKey, expiration: ExpirationTime.fromDays(14) })
    const { blockDuration } = await reader.getBlockTiming()
    console.log(`extended with fromDays(14): gained ${after - before} blocks (adding would be ${(14 * 86400) / blockDuration})`)
  } catch (e) {
    console.log("extend failed:", firstLine(e))
  }
}

console.log("\n=== 5 a readonly entity can still be deleted by its owner")
{
  const { entityKey } = await wallet.createEntity(Notes, note("sealed?"), {
    expiration: ExpirationTime.fromHours(1),
    flags: { readonly: true },
  })
  console.log("created readonly entity", entityKey)
  try {
    await wallet.patchEntity(Notes, entityKey, { set: { body: stringToBytes("edited") } })
    console.log("patch: ALLOWED (unexpected)")
  } catch (e) {
    console.log("patch: rejected:", firstLine(e))
  }
  try {
    const { txHash } = await wallet.deleteEntity({ entityKey })
    console.log("delete by owner: ALLOWED, tx", txHash)
  } catch (e) {
    console.log("delete by owner: rejected:", firstLine(e))
  }
}

console.log("\n=== 9 what the SDK says when a batch is over the request size limit")
{
  const Blobs = defineSchema({ project: str().indexed(), set_code: str().indexed(), body: bytes() })
  for (const sets of [1, 2, 4]) {
    const creates = Array.from({ length: sets }, (_, s) => ({
      schema: Blobs,
      values: { project: "mohar-repro", set_code: `L${s}`, body: stringToBytes("q".repeat(39 * 1024)) },
      expiration: ExpirationTime.fromHours(1),
    }))
    try {
      const result = await wallet.executeBatch({ creates })
      console.log(`${sets} x 39 KB: OK, tx ${result.txHash}`)
    } catch (e) {
      console.log(`${sets} x 39 KB: FAILED: ${e.name}: ${firstLine(e)}`)
    }
  }
}
process.exit(0)
