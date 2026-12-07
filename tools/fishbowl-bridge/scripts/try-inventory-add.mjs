// try-inventory-add.mjs — S17 D3a (D-ASM-65): drive the bridge's own inventory_add handler against the Fishbowl 26.11
// sandbox, with no SkyNet involved (D3a VERIFY 4). It builds the command SkyNet would queue and calls inventoryAdd.mjs.
//
//   FB_SANDBOX_URL=http://<sandbox>:2456 node scripts/try-inventory-add.mjs <part> <lot> <qty> <unit cost|avg|0> [location] [--write] [--add-id=<uuid>]
//
// DRY RUN unless --write is passed: every check runs and the body is logged, nothing is sent. --add-id reuses an earlier
// add's id (its already-done check); without it a new id is made. The location defaults to 3 (Receiving).
//
// The cost (D-ASM-66): a number above 0 is sent as SkyNet's cost (cost_source skynet). `avg` sends what SkyNet queues when
// it has no cost (unit_cost null, cost_source fishbowl_avg): the handler reads the part's Fishbowl average and sends it.
// `0` is the same payload, but this script answers the handler's average read with no row, so it takes the "Fishbowl has
// no average" path and sends 0 — the way to prove a $0 add on a part that does have an average.
//
// Fences (the probe's, D-ASM-59; sandboxGuard.mjs): the target is FB_SANDBOX_URL only and never the live server; after
// login the server must be 26.x and the company SANDBOX before anything else; only SKYTEST- parts and only lots starting
// SBX-; the only write let through is POST /api/parts/:id/inventory/add, never GET /api/picks/:id, never rawGoods.
// Run log: logs/try-inventory-add.jsonl (redacted).
import fs from 'node:fs'
import { resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { Fishbowl } from '../src/fishbowl.mjs'
import { runInventoryAdd, INVENTORY_ADD_KIND } from '../src/inventoryAdd.mjs'
import { ROOT, sandboxTarget, assertSandboxServer, bridgeCredentials, redact } from './sandboxGuard.mjs'

const LOG_DIR = resolve(ROOT, 'logs')
const RUN_LOG = resolve(LOG_DIR, 'try-inventory-add.jsonl')
const PART_PREFIX = 'SKYTEST-'
const LOT_PREFIX = 'SBX-'
const RECEIVING = 3
const cfg = { host: 'try-inventory-add', version: 'sandbox',
  mo: { enabled: true, dryRun: false, writePartPrefix: PART_PREFIX, invAddEnabled: true, invAddMinVersion: '26.11', invAddTimeoutMs: 60000 } }

const show = (x) => console.log(typeof x === 'string' ? x : JSON.stringify(redact(x), null, 2))
const log = { info: (m) => console.error(`[info] ${m}`), warn: (m) => console.error(`[warn] ${m}`), error: (m) => console.error(`[error] ${m}`) }
function record(entry) {
  fs.mkdirSync(LOG_DIR, { recursive: true })
  fs.appendFileSync(RUN_LOG, JSON.stringify(redact({ at: new Date().toISOString(), ...entry })) + '\n')
}

// The one write the handler makes, and nothing else.
function guardCall(method, path, body, part, lot) {
  if (method === 'GET' && /^\/api\/picks\//.test(path)) throw new Error('GET /api/picks/:id is never called (D-ASM-59) — refused')
  if (method === 'GET') return
  if (!/^POST \/api\/parts\/\d+\/inventory\/add$/.test(`${method} ${path}`)) throw new Error(`${method} ${path} is not a call this script makes — refused`)
  if (body && Object.hasOwn(body, 'rawGoods')) throw new Error('a call never sends rawGoods (D-ASM-59) — refused')
  if (!String(part).startsWith(PART_PREFIX)) throw new Error(`parts fence: ${part} — refused`)
  const lots = (body?.trackingItems || []).map((t) => String(t?.value ?? ''))
  if (lots.length !== 1 || lots[0] !== lot || !lot.startsWith(LOT_PREFIX)) throw new Error(`lot fence: the add names ${JSON.stringify(lots)}, not ${lot} — refused`)
}

// The handler sees this instead of the client: every query and call is fenced and written to the run log. With
// noAverage the part's average read (queries.invAddAvgCost) is answered with no row and never reaches Fishbowl.
const AVG_READ = /FROM partcost pc WHERE pc\.partId = \d+$/
function fenced(fb, part, lot, { noAverage = false } = {}) {
  return {
    async query(sql) {
      if (noAverage && AVG_READ.test(sql)) {
        record({ kind: 'query', sql, rows: 0, answered: 'no average (cost argument 0)' })
        return []
      }
      const rows = await fb.query(sql)
      record({ kind: 'query', sql, rows: rows.length })
      return rows
    },
    async call(method, path, body, timeoutMs) {
      guardCall(method, path, body, part, lot)
      const r = timeoutMs ? await fb.call(method, path, body, timeoutMs) : await fb.call(method, path, body)
      record({ kind: method === 'GET' ? 'read' : 'write', method, path, part, body: body ?? null, status: r.status, response: r.body })
      return r
    },
  }
}

async function openSandbox() {
  const target = sandboxTarget()
  const cred = bridgeCredentials()
  const fb = new Fishbowl({ host: target.host, port: target.port, user: cred.user, pass: cred.pass, appId: cred.appId,
    appName: 'SkyNet Bridge', appDescription: 'SkyNet MES sales order sync (read-only)', sessionMode: 'per_cycle', timeoutMs: 125000, importTimeoutMs: 300000 }, log)
  await fb.login()
  let sandbox
  try { sandbox = await assertSandboxServer(fb) } catch (e) { await fb.logout(); throw e }
  record({ kind: 'sandbox-check', target: target.origin, ...sandbox })
  return { fb, sandbox, target, close: () => fb.logout() }
}

const USAGE = 'usage: FB_SANDBOX_URL=http://host:2456 node scripts/try-inventory-add.mjs <part> <lot> <qty> <unit cost|avg|0> [location] [--write] [--add-id=<uuid>]'

// The cost argument → what goes in the payload (D-ASM-66).
function costArg(cost) {
  if (cost === 'avg') return { unitCost: null, costSource: 'fishbowl_avg', noAverage: false, words: 'Fishbowl average' }
  if (cost === '0') return { unitCost: null, costSource: 'fishbowl_avg', noAverage: true, words: 'Fishbowl average, answered as none, so 0' }
  const n = Number(cost)
  if (!Number.isFinite(n) || n <= 0) throw new Error(`unit cost ${cost}: a number above 0, avg or 0\n${USAGE}`)
  return { unitCost: n, costSource: 'skynet', noAverage: false, words: String(n) }
}

function args(argv) {
  const flags = argv.filter((a) => a.startsWith('--'))
  const pos = argv.filter((a) => !a.startsWith('--'))
  const unknown = flags.filter((f) => f !== '--write' && !f.startsWith('--add-id='))
  if (unknown.length) throw new Error(`unknown option(s) ${unknown.join(', ')}\n${USAGE}`)
  const [part, lot, qty, cost, loc] = pos
  if (!part || !lot || qty === undefined || cost === undefined) throw new Error(USAGE)
  if (!part.startsWith(PART_PREFIX)) throw new Error(`parts fence: ${part} — only ${PART_PREFIX} parts`)
  if (!lot.startsWith(LOT_PREFIX)) throw new Error(`lot fence: ${lot} — only lots starting ${LOT_PREFIX}`)
  const addId = (flags.find((f) => f.startsWith('--add-id=')) || '').slice('--add-id='.length) || randomUUID()
  return { part, lot, quantity: Number(qty), ...costArg(cost), locationId: loc === undefined ? RECEIVING : Number(loc), addId, write: flags.includes('--write') }
}

try {
  sandboxTarget() // fences 1 and 2, before anything touches the network
  const a = args(process.argv.slice(2))
  const payload = { add_id: a.addId, source: 'job', job_number: 'SBX-D3A-TRY', wo_number: null, part_number: a.part, lot: a.lot,
    quantity: a.quantity, unit_cost: a.unitCost, cost_source: a.costSource, location_id: a.locationId,
    note: 'SBX D3a try (S17) - sandbox only', min_version: '26.11', attempt: 1, write_part_prefix: PART_PREFIX }
  const cmd = { id: `try-${a.addId.slice(0, 8)}`, kind: INVENTORY_ADD_KIND, dry_run: !a.write, payload }
  console.error(`try-inventory-add: ${a.write ? 'WRITE' : 'DRY RUN (pass --write to add)'} — ${a.part} lot ${a.lot} × ${a.quantity} at ${a.words} into location ${a.locationId}, add ${a.addId}`)
  const s = await openSandbox()
  try {
    const r = await runInventoryAdd(fenced(s.fb, a.part, a.lot, { noAverage: a.noAverage }), cmd, { cfg, log, dryRun: !a.write, fishbowlVersion: s.sandbox.version })
    record({ kind: 'result', step: a.write ? 'add' : 'add --dry-run', add_id: a.addId, result: r })
    show({ dry_run: !a.write, ...r })
  } catch (e) {
    record({ kind: 'refused-or-failed', add_id: a.addId, name: e.name, message: e.message, halt: Boolean(e.halt) })
    throw e
  } finally { await s.close() }
} catch (e) {
  console.error(`try-inventory-add: ${e.name && e.name !== 'Error' ? `${e.name}: ` : ''}${e.message}`)
  process.exitCode = 1
}
