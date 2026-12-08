#!/usr/bin/env node
import { createPublicClient } from "@arkiv-network/sdk"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import { http } from "viem"
import { readSettings, type Settings } from "./network.js"
import { createServer, SERVER_VERSION } from "./server.js"
import type { ArkivReader, ToolContext } from "./tools.js"

const HELP = `arkiv-query-mcp ${SERVER_VERSION}
Read-only MCP server for querying entities on Arkiv. Speaks MCP over stdio, so it is started by
an MCP client, not run by hand.

Settings (environment variables, all optional):
  ARKIV_ACCESS_KEY   Rabdi access key. Free at https://hub.arkiv.network/access-keys
  ARKIV_NETWORK      rabdi (default) or localhost
  ARKIV_RPC_URL      an RPC endpoint to use instead of the chain's own

Options:
  -h, --help         show this
  -v, --version      show the version
`

const flag = process.argv[2]
if (flag === "-v" || flag === "--version") {
  process.stdout.write(`${SERVER_VERSION}\n`)
  process.exit(0)
}
if (flag !== undefined) {
  const known = flag === "-h" || flag === "--help"
  ;(known ? process.stdout : process.stderr).write(known ? HELP : `Unknown option ${flag}.\n\n${HELP}`)
  process.exit(known ? 0 : 1)
}

// stdout carries the protocol, so anything a dependency logs has to go to stderr instead.
console.log = (...args: unknown[]) => console.error(...args)

let settings: Settings
try {
  settings = readSettings(process.env)
} catch (error) {
  console.error(`arkiv-query-mcp: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
}

const { chain } = settings
const rateLimit: NonNullable<ToolContext["rateLimit"]> = {}
const client = createPublicClient({
  chain,
  // No retries: a rate-limited node answers "retry after" with up to an hour, and the transport
  // would sit out that wait in silence. The tools report the failure and let the caller decide.
  transport: http(settings.rpcUrl, {
    retryCount: 0,
    timeout: 20_000,
    onFetchResponse(response) {
      if (response.status !== 429) return
      const seconds = Number(response.headers.get("retry-after"))
      if (Number.isFinite(seconds) && seconds > 0) rateLimit.resetsAt = Date.now() + seconds * 1000
    },
  }),
})

const server = createServer(
  {
    reader: client as unknown as ArkivReader,
    rateLimit,
    chain: { id: chain.id, name: chain.name, explorer: chain.blockExplorers?.default.url },
    hasAccessKey: settings.accessKey !== "",
    ownEndpoint: !settings.rateLimited && settings.accessKey === "",
  },
  settings.secrets,
)

await server.connect(new StdioServerTransport())
console.error(`arkiv-query-mcp running on ${chain.name} (stdio)`)
