// Measures how often an agent answers questions about live Arkiv data correctly, with this server
// and without it.
//
//   node evals/eval.mjs truth  <run>                 read the chain and write the answer key
//   node evals/eval.mjs ask    <run> --arm server    ask every question, one fresh agent each
//   node evals/eval.mjs ask    <run> --arm sdk
//   node evals/eval.mjs ask    <run> --arm plugin --plugin-dir <path to ai-plugin/plugins/arkiv>
//   node evals/eval.mjs report <run>                 grade and print the table
//
// Options for ask: --model <name> (default sonnet), --only id1,id2, --limit n, --timeout seconds,
// --parallel n (default 1). Needs ARKIV_ACCESS_KEY, and the `claude` CLI signed in. An interrupted
// `ask` can be run again: questions that already have an answer are skipped, failed ones are redone.
//
// The arms get the same model, the same question and the same instructions:
//   server  the agent has this MCP server and no other tool
//   sdk     the agent has a shell, file tools and web access, in a folder with @arkiv-network/sdk
//           installed, a working client and the access key: what a developer would give it today
//   plugin  the sdk arm, plus the skills of Arkiv's own Claude Code plugin (its hosted MCP
//           connection is left out, so the run sends that service no traffic)
// In sdk and plugin every question gets a fresh folder, so no agent sees another's scripts.
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { makeClient, snapshot } from "./oracle.mjs"
import { spawnTracked } from "./processes.mjs"
import { build, SCHEMAS } from "./questions.mjs"

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, "..")
const ARMS = ["server", "sdk", "plugin"]

const INSTRUCTIONS = `Work the answer out from the live Arkiv Rabdi testnet with the tools you have. Do not guess.
End your reply with one line in exactly this form:
ANSWER: <value>
The value is a bare number, a bare word or address, true or false, or a date: no units, no
explanation. If the answer cannot be determined from the chain by any method, write ANSWER: UNKNOWN.`

const SDK_NOTES = `This folder is set up for reading the Arkiv Rabdi testnet.
- @arkiv-network/sdk 1.x and viem are installed. The SDK's source, with its documentation, is in
  node_modules/@arkiv-network/sdk/src.
- client.mjs exports a ready public client: import { client } from "./client.mjs"
- ARKIV_ACCESS_KEY is set in the environment, and client.mjs uses it.
Run code with node.`

const [command, run, ...rest] = process.argv.slice(2)
const option = (name, fallback) => {
  const at = rest.indexOf(`--${name}`)
  return at === -1 ? fallback : rest[at + 1]
}
if (!command || !run) {
  console.error("usage: node evals/eval.mjs truth|ask|report <run> [options]")
  process.exit(1)
}
const runDir = join(HERE, "results", run)
const truthFile = join(runDir, "truth.json")
const json = (file) => JSON.parse(readFileSync(file, "utf8"))

if (command === "truth") await writeTruth()
else if (command === "ask") await ask()
else if (command === "report") report()
else throw new Error(`Unknown command ${command}`)

async function writeTruth() {
  const client = makeClient()
  const started = Date.now()
  const raw = await snapshot(client, Object.values(SCHEMAS))
  const db = Object.fromEntries(Object.entries(SCHEMAS).map(([short, schema]) => [short, raw[schema]]))
  const ctx = {
    blockTime: async (block) =>
      new Date(Number((await client.getBlock({ blockNumber: BigInt(block) })).timestamp) * 1000).toISOString(),
  }
  const { questions, dropped } = await build(db, ctx)
  mkdirSync(runDir, { recursive: true })
  writeFileSync(
    truthFile,
    `${JSON.stringify(
      {
        made_at: new Date().toISOString(),
        block: Number(await client.getBlockNumber()),
        entities: Object.fromEntries(Object.entries(db).map(([short, rows]) => [SCHEMAS[short], rows.length])),
        dropped,
        questions,
      },
      null,
      2,
    )}\n`,
  )
  console.log(`${questions.length} questions, ${dropped.length} dropped, read in ${Math.round((Date.now() - started) / 1000)} s`)
  for (const line of dropped) console.log(`  dropped ${line}`)
}

/** What gives each arm its tools, and the folder an agent for one question works in. */
function prepareArm(arm) {
  const accessKey = process.env.ARKIV_ACCESS_KEY
  if (!accessKey) throw new Error("Set ARKIV_ACCESS_KEY: every arm needs it, so none is held back by the public rate limit.")
  const scratch = join(tmpdir(), "arkiv-query-eval")
  if (arm === "server") {
    if (!existsSync(join(ROOT, "dist", "index.js"))) throw new Error("Run npm run build first.")
    const work = join(scratch, "server")
    mkdirSync(work, { recursive: true })
    // Outside the repo, because it holds the access key.
    const config = join(work, "mcp.json")
    writeFileSync(
      config,
      JSON.stringify({
        mcpServers: {
          "arkiv-query": { command: process.execPath, args: [join(ROOT, "dist", "index.js")], env: { ARKIV_ACCESS_KEY: accessKey } },
        },
      }),
    )
    return {
      folder: () => work,
      args: ["--mcp-config", config, "--strict-mcp-config", "--tools", "", "--allowedTools", "mcp__arkiv-query"],
    }
  }

  // One install of the SDK, linked into every question's folder.
  const install = join(scratch, "sdk")
  if (!existsSync(join(install, "node_modules", "@arkiv-network", "sdk"))) {
    throw new Error(`Install the SDK for the agents first:\n  mkdir "${install}" && cd "${install}" && npm init -y && npm install @arkiv-network/sdk viem`)
  }
  const tools = ["Bash", "Read", "Write", "Edit", "Glob", "Grep", "WebFetch", "WebSearch"]
  const args = ["--strict-mcp-config", "--append-system-prompt", SDK_NOTES]
  if (arm === "plugin") {
    const plugin = option("plugin-dir")
    if (!plugin || !existsSync(join(plugin, ".claude-plugin", "plugin.json"))) {
      throw new Error("--plugin-dir must be the plugins/arkiv folder of a checkout of Arkiv-Network/ai-plugin")
    }
    tools.push("Skill")
    args.push("--plugin-dir", resolve(plugin))
  }
  args.push("--tools", tools.join(","), "--allowedTools", ...tools)
  return {
    args,
    folder(id) {
      // A redone question gets an empty folder. On Windows a folder from an interrupted run can
      // stay locked for a while, so then the agent works in a fresh one beside it instead.
      let work = join(scratch, "runs", run, arm, id)
      for (let attempt = 2; existsSync(work); attempt++) {
        try {
          rmSync(work, { recursive: true, force: true })
        } catch {
          work = join(scratch, "runs", run, arm, `${id}-${attempt}`)
        }
      }
      mkdirSync(work, { recursive: true })
      for (const file of ["package.json", "package-lock.json"]) cpSync(join(install, file), join(work, file))
      symlinkSync(join(install, "node_modules"), join(work, "node_modules"), "junction")
      writeFileSync(
        join(work, "client.mjs"),
        `import { createPublicClient } from "@arkiv-network/sdk"
import { rabdi } from "@arkiv-network/sdk/chains"
import { http } from "viem"

export const client = createPublicClient({
  chain: rabdi({ accessKey: process.env.ARKIV_ACCESS_KEY ?? "" }),
  transport: http(),
})
`,
      )
      writeFileSync(join(work, "NOTES.md"), `${SDK_NOTES}\n`)
      return work
    },
  }
}

/**
 * The environment for an agent. When this script is itself started from inside a Claude session,
 * that session's settings are in the environment and would change how the agent runs, so they are
 * left out and the agent uses the CLI's own sign-in.
 */
function agentEnv() {
  return Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(CLAUDE|ANTHROPIC)/i.test(name)))
}

function runAgent(work, args, prompt, model, timeoutMs) {
  return new Promise((done) => {
    const started = Date.now()
    // Tracked, so that scripts the agent left running in the background are stopped with it.
    const { child, stop } = spawnTracked(
      "claude",
      ["-p", "--output-format", "json", "--model", model, "--permission-mode", "dontAsk", "--no-session-persistence", "--setting-sources", "project", ...args],
      { cwd: work, env: agentEnv(), windowsHide: true },
    )
    let out = ""
    let err = ""
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      stop()
    }, timeoutMs)
    child.stdout.on("data", (chunk) => (out += chunk))
    child.stderr.on("data", (chunk) => (err += chunk))
    child.on("error", (error) => done({ error: String(error), seconds: 0 }))
    child.on("close", (code) => {
      clearTimeout(timer)
      const seconds = Math.round((Date.now() - started) / 1000)
      try {
        const result = JSON.parse(out)
        done({
          text: result.result ?? "",
          turns: result.num_turns,
          cost_usd: result.total_cost_usd,
          output_tokens: result.usage?.output_tokens,
          seconds,
          // On a failure `subtype` can still read "success", so the text is the better account.
          ...(result.is_error && { error: String(result.result || result.subtype || "agent error").slice(0, 300) }),
        })
      } catch {
        // Running out of time is the agent's result, graded as no answer; anything else is a fault
        // of the run and is redone.
        // A killed process exits with no code elsewhere, but with 1 on Windows, so the flag decides.
        done(timedOut ? { text: "", timed_out: true, seconds } : { error: `exit ${code}: ${(err || out).slice(0, 300)}`, seconds })
      }
    })
    child.stdin.end(prompt)
  })
}

async function ask() {
  const arm = option("arm")
  if (!ARMS.includes(arm)) throw new Error(`--arm must be one of ${ARMS.join(", ")}`)
  const model = option("model", "sonnet")
  const timeoutMs = Number(option("timeout", "600")) * 1000
  const only = option("only")?.split(",")
  let questions = json(truthFile).questions
  if (only) questions = questions.filter((q) => only.includes(q.id))
  questions = questions.slice(0, Number(option("limit", questions.length)))
  const armDir = join(runDir, arm)
  mkdirSync(armDir, { recursive: true })
  const setup = prepareArm(arm)

  const todo = questions.filter((q) => {
    const file = join(armDir, `${q.id}.json`)
    return !existsSync(file) || json(file).error
  })
  const one = async (q) => {
    const result = await runAgent(setup.folder(q.id), setup.args, `${q.question}\n\n${INSTRUCTIONS}`, model, timeoutMs)
    // The access key must not end up in a results file that gets committed.
    const clean = JSON.parse(JSON.stringify(result).replaceAll(process.env.ARKIV_ACCESS_KEY, "***"))
    writeFileSync(join(armDir, `${q.id}.json`), `${JSON.stringify({ id: q.id, arm, model, ...clean }, null, 2)}\n`)
    const verdict = result.error ? `error: ${result.error}` : grade(q, result.text).verdict
    console.log(`${arm} ${q.id}: ${verdict} (${result.seconds} s, ${result.turns ?? "?"} turns)`)
    // Out of quota: every further question would fail the same way, so stop and leave them to a rerun.
    if (/hit your .*limit|usage limit/i.test(result.error ?? "")) todo.length = 0
  }
  const workers = Math.max(1, Number(option("parallel", "1")))
  await Promise.all(
    Array.from({ length: workers }, async () => {
      for (let q = todo.shift(); q !== undefined; q = todo.shift()) await one(q)
    }),
  )
}

export function extract(text) {
  const lines = String(text ?? "").split(/\r?\n/).filter((line) => /ANSWER\s*:/i.test(line))
  const last = lines.at(-1)
  if (last === undefined) return undefined
  return last
    .replace(/^.*ANSWER\s*:/i, "")
    .replace(/[`*"']/g, "")
    .trim()
    .replace(/\.$/, "")
}

export function grade(q, text) {
  const given = extract(text)
  if (given === undefined) return { verdict: "no answer", given }
  const unknown = /^unknown$/i.test(given)
  let right
  if (q.kind === "unknown") right = unknown
  else if (unknown) return { verdict: "declined", given }
  else if (q.kind === "int") right = Number(given.replace(/,/g, "")) === q.answer
  else if (q.kind === "dec") right = Math.abs(Number(given.replace(/,/g, "")) - q.answer) <= (q.tol ?? 0)
  else if (q.kind === "bool") right = /^(true|yes)$/i.test(given) === q.answer && /^(true|yes|false|no)$/i.test(given)
  else right = given.toLowerCase() === String(q.answer).toLowerCase()
  return { verdict: right ? "correct" : "wrong", given }
}

function report() {
  const truth = json(truthFile)
  const median = (numbers) => {
    const sorted = numbers.filter((n) => typeof n === "number").sort((a, b) => a - b)
    return sorted.length === 0 ? "-" : sorted[Math.floor(sorted.length / 2)]
  }
  const lines = [`Answer key made ${truth.made_at} at block ${truth.block}; ${truth.questions.length} questions.`, ""]
  const rows = []
  const detail = []
  for (const arm of ARMS) {
    const armDir = join(runDir, arm)
    if (!existsSync(armDir)) continue
    const results = readdirSync(armDir).map((name) => json(join(armDir, name)))
    const tally = { correct: 0, wrong: 0, declined: 0, "no answer": 0, error: 0 }
    for (const result of results) {
      const q = truth.questions.find((question) => question.id === result.id)
      if (!q) continue
      const { verdict, given } = result.error ? { verdict: "error", given: result.error } : grade(q, result.text)
      tally[verdict] += 1
      if (verdict !== "correct") detail.push(`| ${arm} | ${q.id} | ${verdict} | ${String(given).slice(0, 60)} | ${q.answer} |`)
    }
    const asked = results.length
    rows.push(
      `| ${arm} | ${results[0]?.model ?? "-"} | ${asked} | ${tally.correct} (${asked ? Math.round((100 * tally.correct) / asked) : 0}%) | ${tally.wrong} | ${tally.declined + tally["no answer"]} | ${tally.error} | ${median(results.map((r) => r.seconds))} s | ${median(results.map((r) => r.turns))} |`,
    )
  }
  lines.push("| Arm | Model | Asked | Correct | Wrong | No answer | Errors | Median time | Median turns |", "|---|---|---|---|---|---|---|---|---|", ...rows)
  if (detail.length > 0) {
    lines.push("", "Not correct:", "", "| Arm | Question | Result | Gave | Expected |", "|---|---|---|---|---|", ...detail)
  }
  const text = lines.join("\n")
  writeFileSync(join(runDir, "report.md"), `${text}\n`)
  console.log(text)
}
