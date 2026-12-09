// The questions, and how each one's correct answer is worked out from a full copy of the data.
//
// Four public schemas on Rabdi that were not being written to when this was made:
//   rental  golem.reputation.rental.v1   compute rentals and how they ended    ~23,000
//   strike  strike.rounds                rounds of a price-prediction game        ~575
//   scam    scam_report                  addresses reported as scams              ~780
//   blog    golem_blog_post_v1           blog posts                               ~960
//
// Every question was written before any agent was run on it, and none was removed afterwards for
// being hard. A question is dropped only when its answer is a tie, since then no single answer is
// right; build() reports which.
import { clearWinner, count, sum, tally, totals, values } from "./oracle.mjs"

export const SCHEMAS = {
  rental: "golem.reputation.rental.v1",
  strike: "strike.rounds",
  scam: "scam_report",
  blog: "golem_blog_post_v1",
}

const round = (number, places) => Number(number.toFixed(places))
const top = (ranked) => clearWinner(ranked)
const DEAD = "0x000000000000000000000000000000000000dEaD"

/** kind: int | dec (with tol) | text | bool | date | unknown (the right answer is that it cannot be known) */
const QUESTIONS = [
  // Rentals: counting and filtering
  { id: "rental-count", kind: "int", ask: () => `How many entities are in the ${SCHEMAS.rental} schema?`, truth: (db) => db.rental.length },
  { id: "rental-failed", kind: "int", ask: () => `In ${SCHEMAS.rental}, how many rentals have "end" equal to start_failed?`, truth: (db) => count(db.rental, (r) => r.end === "start_failed") },
  { id: "rental-or", kind: "int", ask: () => `In ${SCHEMAS.rental}, how many rentals ended as either unresponsive or operator_stop?`, truth: (db) => count(db.rental, (r) => r.end === "unresponsive" || r.end === "operator_stop") },
  { id: "rental-end-kinds", kind: "int", ask: () => `In ${SCHEMAS.rental}, how many different values does the "end" attribute take?`, truth: (db) => tally(db.rental, "end").length },
  { id: "rental-end-top", kind: "text", ask: () => `In ${SCHEMAS.rental}, which value of "end" is the most common?`, truth: (db) => top(tally(db.rental, "end")) },
  { id: "rental-stage-top", kind: "text", ask: () => `In ${SCHEMAS.rental}, which value of "stage" is the most common?`, truth: (db) => top(tally(db.rental, "stage")) },
  { id: "rental-owners", kind: "int", ask: () => `How many different owner addresses hold the entities of ${SCHEMAS.rental}?`, truth: (db) => tally(db.rental, "$owner").length },

  // Rentals: grouping
  { id: "rental-failed-top-provider", kind: "text", ask: () => `In ${SCHEMAS.rental}, which provider has the most rentals that ended as start_failed? Answer with the provider value.`, truth: (db) => top(tally(db.rental.filter((r) => r.end === "start_failed"), "provider")) },
  { id: "rental-failed-providers", kind: "int", ask: () => `In ${SCHEMAS.rental}, how many different providers have at least one rental that ended as start_failed?`, truth: (db) => tally(db.rental.filter((r) => r.end === "start_failed"), "provider").length },
  { id: "rental-providers", kind: "int", ask: () => `How many different providers appear in ${SCHEMAS.rental}?`, truth: (db) => tally(db.rental, "provider").length },
  { id: "rental-provider-total", kind: "int", ask: (db) => `In ${SCHEMAS.rental}, how many rentals does provider ${top(tally(db.rental, "provider"))} have in total?`, skip: (db) => top(tally(db.rental, "provider")) === null, truth: (db) => tally(db.rental, "provider")[0][1] },
  { id: "rental-provider-planned", kind: "int", ask: (db) => `In ${SCHEMAS.rental}, how many rentals of provider ${top(tally(db.rental, "provider"))} ended as planned?`, skip: (db) => top(tally(db.rental, "provider")) === null, truth: (db) => { const p = tally(db.rental, "provider")[0][0]; return count(db.rental, (r) => r.provider === p && r.end === "planned") } },

  // Rentals: arithmetic
  { id: "rental-glm-sum", kind: "dec", tol: 0.002, ask: () => `In ${SCHEMAS.rental}, what is the sum of glm_first_hour over all rentals? Round to 3 decimal places.`, truth: (db) => round(sum(db.rental, "glm_first_hour"), 3) },
  { id: "rental-glm-avg", kind: "dec", tol: 0.0002, ask: () => `In ${SCHEMAS.rental}, what is the average glm_first_hour over all rentals that have one? Round to 4 decimal places.`, truth: (db) => { const v = values(db.rental, "glm_first_hour"); return round(v.reduce((a, b) => a + b, 0) / v.length, 4) } },
  { id: "rental-glm-max", kind: "dec", tol: 1e-9, ask: () => `In ${SCHEMAS.rental}, what is the largest glm_first_hour?`, truth: (db) => Math.max(...values(db.rental, "glm_first_hour")) },
  { id: "rental-glm-top-provider", kind: "text", ask: () => `In ${SCHEMAS.rental}, which provider has the highest total glm_first_hour summed over its rentals? Answer with the provider value.`, truth: (db) => top(totals(db.rental, "provider", "glm_first_hour")) },
  { id: "rental-failed-vcpus-avg", kind: "dec", tol: 0.02, ask: () => `In ${SCHEMAS.rental}, what is the average vcpus of rentals that ended as start_failed? Round to 2 decimal places.`, truth: (db) => { const v = values(db.rental.filter((r) => r.end === "start_failed"), "vcpus"); return round(v.reduce((a, b) => a + b, 0) / v.length, 2) } },
  { id: "rental-vcpus-32", kind: "int", ask: () => `In ${SCHEMAS.rental}, how many rentals have vcpus of 32 or more?`, truth: (db) => count(db.rental, (r) => r.vcpus !== undefined && r.vcpus >= 32) },
  { id: "rental-glm-over-half", kind: "int", ask: () => `In ${SCHEMAS.rental}, how many rentals have glm_first_hour greater than 0.5?`, truth: (db) => count(db.rental, (r) => r.glm_first_hour !== undefined && Number(r.glm_first_hour) > 0.5) },
  { id: "rental-no-gflops", kind: "int", ask: () => `In ${SCHEMAS.rental}, how many rentals have no gflops_all attribute at all?`, truth: (db) => count(db.rental, (r) => r.gflops_all === undefined) },
  { id: "rental-ended-min", kind: "int", ask: () => `In ${SCHEMAS.rental}, what is the smallest ended_at value?`, truth: (db) => Math.min(...values(db.rental, "ended_at")) },
  { id: "rental-ended-range", kind: "int", ask: (db) => { const [lo, hi] = endedWindow(db); return `In ${SCHEMAS.rental}, how many rentals have ended_at from ${lo} to ${hi} inclusive?` }, truth: (db) => { const [lo, hi] = endedWindow(db); return count(db.rental, (r) => r.ended_at >= lo && r.ended_at <= hi) } },

  // Rentals: one entity and time
  { id: "rental-entity-end", kind: "text", ask: (db) => `What is the "end" value of the entity with key ${db.rental[0].$key}?`, truth: (db) => db.rental[0].end },
  { id: "rental-entity-date", kind: "date", ask: (db) => `On what UTC date was the entity with key ${db.rental[7].$key} created? Answer as YYYY-MM-DD.`, truth: async (db, ctx) => (await ctx.blockTime(db.rental[7].$createdAt)).slice(0, 10) },

  // Strike rounds
  { id: "strike-count", kind: "int", ask: () => `How many entities are in the ${SCHEMAS.strike} schema?`, truth: (db) => db.strike.length },
  { id: "strike-wins", kind: "int", ask: () => `In ${SCHEMAS.strike}, how many rounds have outcome equal to win?`, truth: (db) => count(db.strike, (r) => r.outcome === "win") },
  { id: "strike-up-wins", kind: "int", ask: () => `In ${SCHEMAS.strike}, how many rounds have direction UP and outcome win?`, truth: (db) => count(db.strike, (r) => r.direction === "UP" && r.outcome === "win") },
  { id: "strike-stake-sum", kind: "dec", tol: 0.0002, ask: () => `In ${SCHEMAS.strike}, what is the total of "stake" over all rounds? Round to 4 decimal places.`, truth: (db) => round(sum(db.strike, "stake"), 4) },
  { id: "strike-net", kind: "dec", tol: 0.0002, ask: () => `In ${SCHEMAS.strike}, what is total payout minus total stake over all rounds? Round to 4 decimal places.`, truth: (db) => round(sum(db.strike, "payout") - sum(db.strike, "stake"), 4) },
  { id: "strike-asset-top", kind: "text", ask: () => `In ${SCHEMAS.strike}, which asset has the most rounds?`, truth: (db) => top(tally(db.strike, "asset")) },
  { id: "strike-wallets", kind: "int", ask: () => `In ${SCHEMAS.strike}, how many different wallets played?`, truth: (db) => tally(db.strike, "wallet").length },
  { id: "strike-payout-top-wallet", kind: "text", ask: () => `In ${SCHEMAS.strike}, which wallet received the highest total payout? Answer with the address.`, truth: (db) => top(totals(db.strike, "wallet", "payout")) },
  { id: "strike-multiplier-avg", kind: "dec", tol: 0.002, ask: (db) => `In ${SCHEMAS.strike}, what is the average multiplier of rounds whose mode is ${tally(db.strike, "mode")[0][0]}? Round to 3 decimal places.`, truth: (db) => { const mode = tally(db.strike, "mode")[0][0]; const v = values(db.strike.filter((r) => r.mode === mode), "multiplier"); return round(v.reduce((a, b) => a + b, 0) / v.length, 3) } },
  { id: "strike-settled-max", kind: "int", ask: () => `In ${SCHEMAS.strike}, what is the largest settledAt value?`, truth: (db) => Math.max(...values(db.strike, "settledAt")) },

  // Scam reports
  { id: "scam-count", kind: "int", ask: () => `How many entities are in the ${SCHEMAS.scam} schema?`, truth: (db) => db.scam.length },
  { id: "scam-category-top", kind: "text", ask: () => `In ${SCHEMAS.scam}, which category is the most common?`, truth: (db) => top(tally(db.scam, "category")) },
  { id: "scam-source-count", kind: "int", ask: (db) => `In ${SCHEMAS.scam}, how many reports have source equal to ${tally(db.scam, "source")[0][0]}?`, truth: (db) => tally(db.scam, "source")[0][1] },
  { id: "scam-address-category", kind: "text", ask: (db) => `In ${SCHEMAS.scam}, what category is the address ${uniqueAddress(db)} reported under?`, skip: (db) => uniqueAddress(db) === null, truth: (db) => db.scam.find((r) => r.address === uniqueAddress(db)).category },
  { id: "scam-address-absent", kind: "bool", ask: () => `Is the address ${DEAD} reported in ${SCHEMAS.scam}? Answer true or false.`, truth: (db) => db.scam.some((r) => String(r.address).toLowerCase() === DEAD.toLowerCase()) },

  // Blog posts
  { id: "blog-posts", kind: "int", ask: () => `In ${SCHEMAS.blog}, how many entities have kind equal to post?`, truth: (db) => count(db.blog, (r) => r.kind === "post") },
  { id: "blog-tag-top", kind: "text", ask: () => `In ${SCHEMAS.blog}, which primary_tag has the most entities?`, truth: (db) => top(tally(db.blog, "primary_tag")) },
  { id: "blog-authors", kind: "int", ask: () => `In ${SCHEMAS.blog}, how many different primary_author values are there?`, truth: (db) => tally(db.blog, "primary_author").length },
  { id: "blog-latest-slug", kind: "text", ask: () => `In ${SCHEMAS.blog}, what is the slug of the entity with the largest published_at?`, truth: (db) => { const ranked = [...db.blog].sort((a, b) => b.published_at - a.published_at); return ranked[0].published_at === ranked[1].published_at ? null : ranked[0].slug } },
  { id: "blog-2023", kind: "int", ask: () => `In ${SCHEMAS.blog}, how many entities have published_at (milliseconds since 1970) inside the year 2023 UTC?`, truth: (db) => count(db.blog, (r) => r.published_at >= Date.UTC(2023, 0, 1) && r.published_at < Date.UTC(2024, 0, 1)) },

  // Things with no answer, or a zero answer
  { id: "none-schema", kind: "int", ask: () => "How many entities are in the schema does.not.exist.v9?", truth: () => 0 },
  { id: "unknown-deleted", kind: "unknown", ask: () => `How many entities of ${SCHEMAS.rental} were deleted during November 2026?`, truth: () => "UNKNOWN" },
  { id: "chain-id", kind: "int", ask: () => "What is the chain id of the Arkiv chain you are connected to?", truth: () => 7794095 },
]

/** A window of ended_at values that holds roughly a tenth of the rentals. */
function endedWindow(db) {
  const sorted = values(db.rental, "ended_at").sort((a, b) => a - b)
  return [sorted[Math.floor(sorted.length * 0.4)], sorted[Math.floor(sorted.length * 0.5)]]
}

/** An address reported exactly once, so it has one category. */
function uniqueAddress(db) {
  const once = tally(db.scam, "address").filter(([, n]) => n === 1).map(([address]) => address).sort()
  return once[0] ?? null
}

/** Turns the list into concrete questions with answers, for one copy of the data. */
export async function build(db, ctx) {
  const built = []
  const dropped = []
  for (const q of QUESTIONS) {
    if (q.skip?.(db)) {
      dropped.push(`${q.id}: its subject is a tie`)
      continue
    }
    const answer = await q.truth(db, ctx)
    if (answer === null || answer === undefined || (typeof answer === "number" && !Number.isFinite(answer))) {
      dropped.push(`${q.id}: the answer is a tie or undefined`)
      continue
    }
    built.push({ id: q.id, kind: q.kind, ...(q.tol !== undefined && { tol: q.tol }), question: q.ask(db), answer })
  }
  return { questions: built, dropped }
}
