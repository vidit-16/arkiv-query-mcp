import { localhost, rabdi } from "@arkiv-network/sdk/chains"
import { InputError } from "./filters.js"

export const NETWORKS = ["rabdi", "localhost"] as const
export type Network = (typeof NETWORKS)[number]

export type Settings = {
  chain: ReturnType<typeof rabdi> | typeof localhost
  /** Set when ARKIV_RPC_URL replaces the chain's own endpoint. */
  rpcUrl: string | undefined
  accessKey: string
  /** True when requests go to Arkiv's shared public endpoint with no key, which rate limits hard. */
  rateLimited: boolean
  /** Values that must never reach the model: they can carry credentials. */
  secrets: string[]
}

/**
 * Works out which chain to read and how, from the environment.
 *
 * - `ARKIV_NETWORK`: `rabdi` (default, the testnet) or `localhost` (a node on this machine).
 * - `ARKIV_ACCESS_KEY`: the Rabdi access key. Optional.
 * - `ARKIV_RPC_URL`: an endpoint to use instead of the chain's own, for a private or proxied node.
 *
 * @throws {InputError} On a network this server does not know, or an RPC URL that is not http(s).
 */
export function readSettings(env: Record<string, string | undefined>): Settings {
  const name = (env.ARKIV_NETWORK ?? "rabdi").trim().toLowerCase()
  if (!NETWORKS.includes(name as Network)) {
    throw new InputError(`ARKIV_NETWORK is "${name}". Use one of: ${NETWORKS.join(", ")}.`)
  }
  const accessKey = (env.ARKIV_ACCESS_KEY ?? "").trim()
  const rpcUrl = (env.ARKIV_RPC_URL ?? "").trim() || undefined
  if (rpcUrl !== undefined && !/^https?:\/\//i.test(rpcUrl)) {
    throw new InputError("ARKIV_RPC_URL must start with http:// or https://.")
  }
  const chain = name === "localhost" ? localhost : rabdi({ accessKey })
  return {
    chain,
    rpcUrl,
    accessKey,
    rateLimited: name === "rabdi" && rpcUrl === undefined && accessKey === "",
    secrets: [accessKey, rpcUrl ?? ""].filter((secret) => secret !== ""),
  }
}
