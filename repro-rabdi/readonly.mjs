// Read-only re-checks on Rabdi with SDK 1.0.1 of frictions first found on Tiramisu / SDK 0.8.1.
// No funded wallet needed: the one wallet client here uses a throwaway key and sends nothing.
import { createPublicClient, createWalletClient } from "@arkiv-network/sdk"
import { rabdi } from "@arkiv-network/sdk/chains"
import { exists } from "@arkiv-network/sdk/query"
import { http, webSocket } from "viem"
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts"

const RPC = "https://rpc.rabdi.db-chain.testnet.arkiv.network"
const chain = rabdi({ accessKey: "" })
const reader = createPublicClient({ chain, transport: http() })
const post = (body) => fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
const only = process.argv[2]
const section = async (id, title, fn) => { if (only && only !== id) return; console.log(`\n=== ${id} ${title}`); try { await fn() } catch (e) { console.log("ERROR", e.name, String(e.message).split("\n")[0].slice(0, 300)) } }

await section("4", "predictEntityKeys on the wallet client", async () => {
  const wallet = createWalletClient({ chain, transport: http(), account: privateKeyToAccount(generatePrivateKey()) })
  console.log("wallet.predictEntityKeys:", typeof wallet.predictEntityKeys)
  console.log("reader.predictEntityKeys:", typeof reader.predictEntityKeys)
})

await section("7", "keyless query budget headers", async () => {
  for (let i = 1; i <= 5; i++) {
    const res = await post({ jsonrpc: "2.0", id: i, method: "arkiv_query", params: ["EXISTS(arkiv.schema)", { select: { key: true }, limit: "0x1" }] })
    const h = (n) => res.headers.get(n)
    console.log(`query ${i}: HTTP ${res.status}, ratelimit="${h("ratelimit")}", ratelimit-policy="${h("ratelimit-policy")}", Arkiv-Cost=${h("arkiv-cost")}, Arkiv-Quota-Used-Percent=${h("arkiv-quota-used-percent")}, retry-after=${h("retry-after")}`)
    if (i === 1) console.log("  all arkiv/rate headers:", [...res.headers].filter(([k]) => /arkiv|rate|retry|quota/i.test(k)).map(([k, v]) => `${k}=${v}`).join("; ") || "(none)")
  }
  const g = await post({ jsonrpc: "2.0", id: 8, method: "arkiv_getEntity", params: ["0x" + "11".repeat(32)] })
  console.log(`arkiv_getEntity: HTTP ${g.status}, Arkiv-Cost=${g.headers.get("arkiv-cost")}, ratelimit="${g.headers.get("ratelimit")}"`)
  const b = await post({ jsonrpc: "2.0", id: 9, method: "eth_blockNumber" })
  console.log(`eth_blockNumber: HTTP ${b.status}, Arkiv-Cost=${b.headers.get("arkiv-cost")}, ratelimit="${b.headers.get("ratelimit")}"`)
})

await section("8", "createdAt is a block number", async () => {
  const page = await reader.query(exists("arkiv.schema"), { select: { $key: true, $createdAt: true }, limit: 20 })
  const first = page.entities[0]
  console.log(`${page.entities.length} entities in 1 query, $createdAt is a ${typeof first.$createdAt} (${first.$createdAt})`)
  const raw = await (await post({ jsonrpc: "2.0", id: 1, method: "arkiv_getEntity", params: [first.$key] })).json()
  console.log("raw arkiv_getEntity fields:", Object.keys(raw.result ?? raw).join(", "))
  console.log("any timestamp field:", Object.keys(raw.result ?? {}).filter((k) => /time|stamp|date/i.test(k)).join(", ") || "none")
  const blocks = [...new Set(page.entities.map((e) => e.$createdAt))]
  const t0 = Date.now(); let ok = 0, fail
  for (const b of blocks) { try { await reader.getBlock({ blockNumber: b }); ok++ } catch (e) { fail ??= String(e.shortMessage ?? e.message).split("\n")[0] } }
  console.log(`turning them into times: ${blocks.length} distinct blocks, ${ok} eth_getBlockByNumber calls worked, ${Date.now() - t0} ms${fail ? `, first failure: ${fail}` : ""}`)
  try { await reader.query(exists("arkiv.schema"), { select: { $key: true }, limit: 200 }) } catch (e) { console.log("limit 200:", e.message.slice(0, 120)) }
})

await section("9", "request size limit (eth_estimateGas with N KB of data)", async () => {
  for (const kb of [100, 120, 127, 128, 200, 256, 400, 512, 1024]) {
    const data = "0x" + "00".repeat(kb * 1024)
    const res = await post({ jsonrpc: "2.0", id: 1, method: "eth_estimateGas", params: [{ from: "0x000000000000000000000000000000000000dEaD", to: "0x000000000000000000000000000000000000dEaD", data }] })
    console.log(`${String(kb).padStart(4)} KB data, body ${Math.round((data.length + 150) / 1024)} KB -> ${res.status} ${(await res.text()).slice(0, 110)}`)
  }
})

await section("6", "EntityCreated event fields (watching other apps' creates for up to 40s)", async () => {
  const live = createPublicClient({ chain, transport: webSocket() })
  const ev = await new Promise((resolve) => {
    const stop = live.watchEntityEvents({ onEntityCreated: (e) => { stop(); resolve(e) }, onError: (e) => { stop(); resolve({ error: e.message.split("\n")[0] }) } })
    setTimeout(() => { stop(); resolve(undefined) }, 40000)
  })
  if (!ev) return console.log("no create seen in 40s")
  console.log("event fields:", Object.keys(ev).join(", "))
  console.log("has attributes / creator:", "attributes" in ev, "creator" in ev)
})
process.exit(0)
