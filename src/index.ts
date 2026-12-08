#!/usr/bin/env node
import { createPublicClient } from "@arkiv-network/sdk"
import { rabdi } from "@arkiv-network/sdk/chains"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import { http } from "viem"
import { createServer } from "./server.js"
import type { ArkivReader } from "./tools.js"

// stdout carries the protocol, so anything a dependency logs has to go to stderr instead.
console.log = (...args: unknown[]) => console.error(...args)

const accessKey = (process.env.ARKIV_ACCESS_KEY ?? "").trim()
const chain = rabdi({ accessKey })
const client = createPublicClient({ chain, transport: http() })

const server = createServer(
  {
    reader: client as unknown as ArkivReader,
    chain: { id: chain.id, name: chain.name, explorer: chain.blockExplorers?.default.url },
    hasAccessKey: accessKey !== "",
  },
  accessKey,
)

await server.connect(new StdioServerTransport())
console.error(`arkiv-query-mcp running on ${chain.name} (stdio)`)
