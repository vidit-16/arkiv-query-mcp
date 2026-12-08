// Starts the built server the way an MCP client does and checks it answers. No network needed:
// listing tools never touches the chain. Pass a command to test an installed copy instead, e.g.
// `node scripts/smoke.mjs npx arkiv-query-mcp`.
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"

const EXPECTED = [
  "aggregate",
  "chain_status",
  "count_entities",
  "describe_attributes",
  "get_entity",
  "group_count",
  "query_entities",
  "recent_events",
]

const [command = process.execPath, ...rest] = process.argv.slice(2)
const args = process.argv.length > 2 ? rest : [fileURLToPath(new URL("../dist/index.js", import.meta.url))]
const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))

const client = new Client({ name: "smoke", version: "0" })
await client.connect(new StdioClientTransport({ command, args, stderr: "inherit" }))
try {
  const served = client.getServerVersion()
  if (served?.version !== version) {
    throw new Error(`Server reports version ${served?.version}, package.json says ${version}.`)
  }
  const { tools } = await client.listTools()
  const names = tools.map((tool) => tool.name).sort()
  if (names.join() !== EXPECTED.join()) throw new Error(`Unexpected tools: ${names.join(", ")}`)
  const writers = tools.filter((tool) => tool.annotations?.readOnlyHint !== true)
  if (writers.length > 0) throw new Error(`Not marked read-only: ${writers.map((tool) => tool.name).join(", ")}`)
  console.log(`ok: ${served.name} ${served.version}, ${names.length} read-only tools`)
} finally {
  await client.close()
}
