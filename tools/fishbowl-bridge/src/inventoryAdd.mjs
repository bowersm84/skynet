// inventoryAdd.mjs — bridge 1.14 (S17 D3a, D-ASM-65): the bridge adds a cleared machined lot to Fishbowl inventory.
//
// One command, kind inventory_add, queued by SkyNet when Roger clears a machined lot (migration
// 2026-12-07_S17_D3a_machined_orders.sql, _fb_clearance_try_queue): at his finishing-batch approval, or for an outsourced
// job when the last outside step is back. The lot is the finishing lot (FLN), the quantity his good count, the location
// Receiving. Payload:
//   { add_id, source, job_number, wo_number, part_number, lot, quantity, unit_cost, cost_source, location_id, note,
//     min_version, attempt, write_part_prefix }
//
// The cost (D-ASM-66, amending D-ASM-65; a machined lot is never held for cost): SkyNet's parts.unit_cost when above
// zero (cost_source skynet), else Fishbowl's standard cost when above zero (fishbowl_std) — both arrive as unit_cost;
// else unit_cost is null and cost_source fishbowl_avg, and the bridge reads the part's average cost in Fishbowl
// (partcost.avgCost) before the write and sends it, or "0" when Fishbowl has none — the same as a hand add today, which
// leaves the part's average where it was. The result carries the cost sent and its source on every path.
//
// It sends one call, with the body probes 1 and 2 proved on Fishbowl 26.11 (D-ASM-59 route B, D-ASM-60 T2;
// Docs/probes/2026-11-24_*):
//
//   POST /api/parts/:partId/inventory/add
//   { "location": { "id": … }, "quantity": "<qty>", "uom": { "id": 1 }, "unitCost": "<cost>",
//     "note": "<payload.note> [SkyNet add <add_id>]", "trackingItems": [ { "partTracking": { "id": 1 }, "value": "<lot>" } ] }
//
// Rules (D3a prompt §3, §4): every check that can refuse runs before the write, so a refusal (MoRefusal) writes nothing
// and sets no halt. The note carries the add's id; Fishbowl keeps it in inventorylog.info (read on the sandbox,
// 2026-12-07), which is how a second attempt of the same add finds the first one and writes nothing (already). Anything
// Fishbowl shows afterwards that is not "the lot's on-hand went up by exactly the quantity" is MoUnexpected, which stops
// MO, work-order and add writes on the bridge until it is restarted (push.mjs). A refused or unanswered call that left
// the on-hand unchanged finishes failed, without a halt. Nothing retries by itself: a person retries in SkyNet, and the
// retry's already-done check guards against an add that went through after all. Every SQL statement is in queries.mjs.
import { q } from './queries.mjs'
import { MoRefusal, MoUnexpected, moFenceRefusal, writer } from './mo.mjs'
import { versionAtLeast } from './fbVersion.mjs'

export const INVENTORY_ADD_KIND = 'inventory_add'
export const NOTE_MAX = 100 // inventorylog.info is varchar(100) on 26.11
export const LOT_MAX = 256  // trackingtext.info and trackinginfo.info are varchar(256) on 26.11
export const COST_SCALE = 9 // partcost.avgCost, costlayer costs and inventorylog.cost are decimal(28,9) on 26.11
export const COST_SOURCE_WORDS = { skynet: 'SkyNet', fishbowl_std: 'Fishbowl std', fishbowl_avg: 'Fishbowl average' }
export const AVG_SOURCE = 'fishbowl_avg'
const UOM_EACH = 1          // the only unit the probes added in
const LOT_TRACKING = 1      // part tracking id 1 = Lot Number
const INVENTORY_PART = 10   // part.typeId of an inventory part
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const refuse = (msg) => new MoRefusal(msg)
// After the add went through, or may have: a person checks the part, and nobody adds this lot again.
const addDiffers = (what) => new MoUnexpected(
  `The add went through in Fishbowl but what Fishbowl shows afterwards differs: ${what}. ` +
  'Check the part in Fishbowl; do not add this lot again. MO, work-order and add writes are stopped on this bridge until it is restarted.')

const truthy = (v) => v === true || v === 1 || v === '1' || v === 'true'
const whole = (v) => {
  if (typeof v === 'number') return Number.isInteger(v) ? v : null
  if (typeof v === 'string' && /^\d+$/.test(v.trim())) return Number(v.trim())
  return null
}
const positive = (v) => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^\d+(\.\d+)?$/.test(v.trim()) ? Number(v.trim()) : NaN
  return Number.isFinite(n) && n > 0 ? n : null
}
const nonEmpty = (v) => typeof v === 'string' && v.trim() !== ''
const fmt = (n) => (Number.isInteger(n) ? String(n) : String(Number(n.toFixed(6))))

// A unit cost as sent: at most COST_SCALE places (what Fishbowl keeps), no trailing zeros; "0" for nothing above zero.
export function costString(n) {
  const v = Number(n)
  if (!Number.isFinite(v) || v <= 0) return '0'
  const s = v.toFixed(COST_SCALE).replace(/0+$/, '').replace(/\.$/, '')
  return s === '' ? '0' : s
}
// A cost read from Fishbowl (a decimal 28,9) as a number at that scale.
const atScale = (n) => Number(Number(n).toFixed(COST_SCALE))

// The tag the bridge writes into the note, and finds again.
export const addTag = (addId) => `[SkyNet add ${addId}]`

// The note: the payload's note cut to what is left of the field, then the tag, whole.
export function noteFor(note, addId) {
  const tag = addTag(addId)
  const room = NOTE_MAX - tag.length - 1
  const base = String(note ?? '').replace(/\s+/g, ' ').trim().slice(0, Math.max(0, room)).trim()
  return base ? `${base} ${tag}` : tag
}

// ── 1. The payload, checked with no I/O ─────────────────────────────────────────────────────────────────────
export function checkAddPayload(payload) {
  const p = payload || {}
  if (typeof p.add_id !== 'string' || !UUID_RE.test(p.add_id)) throw refuse(`add_id ${JSON.stringify(p.add_id ?? null)} is not a uuid`)
  if (!nonEmpty(p.part_number)) throw refuse('part_number is missing')
  if (!nonEmpty(p.lot)) throw refuse('lot is missing')
  if (p.lot.length > LOT_MAX) throw refuse(`lot ${JSON.stringify(p.lot.slice(0, 40))}… is longer than ${LOT_MAX} characters (Fishbowl's lot field)`)
  const quantity = whole(p.quantity)
  if (quantity === null || quantity < 1) throw refuse(`quantity ${JSON.stringify(p.quantity ?? null)} is not a whole number above 0`)
  // D-ASM-66: a cost above zero (SkyNet's or Fishbowl's standard cost), or none with cost_source fishbowl_avg — then the
  // bridge reads the part's Fishbowl average before the write.
  const costSource = typeof p.cost_source === 'string' && p.cost_source.trim() ? p.cost_source.trim() : null
  let unitCost = null
  if (p.unit_cost === null || p.unit_cost === undefined) {
    if (costSource !== AVG_SOURCE) throw refuse(`unit_cost ${JSON.stringify(p.unit_cost ?? null)} is not a number above 0 (it may be left out only when cost_source is ${AVG_SOURCE})`)
  } else {
    unitCost = positive(p.unit_cost)
    if (unitCost === null) throw refuse(`unit_cost ${JSON.stringify(p.unit_cost)} is not a number above 0`)
  }
  const locationId = whole(p.location_id)
  if (locationId === null || locationId < 1) throw refuse(`location_id ${JSON.stringify(p.location_id ?? null)} is not a whole number above 0`)
  const attempt = whole(p.attempt)
  if (attempt === null || attempt < 1) throw refuse(`attempt ${JSON.stringify(p.attempt ?? null)} is not a whole number of 1 or more`)
  return {
    raw: p, addId: p.add_id.toLowerCase(), partNumber: p.part_number, lot: p.lot, quantity, unitCost, costSource, locationId, attempt,
    minVersion: p.min_version ?? null, note: noteFor(p.note, p.add_id.toLowerCase()),
  }
}

// ── 2–3. Fence and version ──────────────────────────────────────────────────────────────────────────────────
export function addFenceAndVersion(p, cfg, fishbowlVersion) {
  const why = moFenceRefusal(p.raw, p.partNumber, cfg)
  if (why) throw refuse(why.replace(/^BOM /, 'part '))
  const min = cfg.mo?.invAddMinVersion || '26.11'
  if (!fishbowlVersion) throw refuse(`the Fishbowl server version is not known on this bridge; an automatic add needs ${min} or later`)
  if (!versionAtLeast(fishbowlVersion, min)) throw refuse(`Fishbowl is version ${fishbowlVersion}; an automatic add needs ${min} or later (FB_INV_ADD_MIN_VERSION)`)
  if (p.minVersion !== null && p.minVersion !== undefined && p.minVersion !== '' && !versionAtLeast(fishbowlVersion, p.minVersion)) {
    throw refuse(`Fishbowl is version ${fishbowlVersion}; SkyNet asks for ${p.minVersion} or later`)
  }
}

// The lot's on-hand in the location: { qty, tags }.
async function onHand(fb, partId, p) {
  const tags = (await fb.query(q.invAddLotTags(partId, p.lot, p.locationId)))
    .map((t) => ({ tag_id: Number(t.tagId), tag_num: String(t.tagNum), qty: Number(t.qty || 0) }))
  return { qty: tags.reduce((s, t) => s + t.qty, 0), tags }
}

// ── 4–7. Read Fishbowl (SQL only) ───────────────────────────────────────────────────────────────────────────
export async function planAdd(fb, p) {
  // 4. The part: there, the same number, active, an inventory part, unit each, tracked by lot number only.
  const part = (await fb.query(q.invAddPart(p.partNumber)))[0]
  if (!part) throw refuse(`${p.partNumber} is not in Fishbowl`)
  if (part.num !== p.partNumber) throw refuse(`Fishbowl has ${part.num}, not ${p.partNumber}`)
  if (!truthy(part.activeFlag)) throw refuse(`${p.partNumber} is not active in Fishbowl`)
  if (Number(part.typeId) !== INVENTORY_PART) throw refuse(`${p.partNumber} is not an inventory part in Fishbowl (type ${part.typeId})`)
  const tracking = (await fb.query(q.woPostPartTracking([p.partNumber]))).filter((t) => t.partNum === part.num).map((t) => Number(t.partTrackingId))
  if (!tracking.includes(LOT_TRACKING)) throw refuse(`${p.partNumber} is not lot-tracked in Fishbowl`)
  if (tracking.length !== 1) throw refuse(`${p.partNumber} is tracked by ${tracking.join(', ')} in Fishbowl; an automatic add needs lot number only (tracking id 1)`)
  if (Number(part.uomId) !== UOM_EACH) throw refuse(`${p.partNumber}'s unit in Fishbowl is UOM id ${part.uomId}; an automatic add is proven with id 1 (each) only`)
  const partId = Number(part.id)

  // 5. The location exists and is active.
  const loc = (await fb.query(q.woPostLocation(p.locationId)))[0]
  if (!loc) throw refuse(`location ${p.locationId} is not in Fishbowl`)
  if (!truthy(loc.activeFlag)) throw refuse(`location ${p.locationId} (${loc.name}) is not active`)
  const location = { id: Number(loc.id), name: loc.name ?? null }

  // 6. Already done: an earlier attempt of this add left its tag in the inventory log.
  const logged = await fb.query(q.invAddLogged(partId, addTag(p.addId)))
  if (logged.length) return { already: true, partId, location, logged: logged[0] }

  // 7. The cost (D-ASM-66): the payload's, else the part's Fishbowl average now, else 0.
  const cost = p.unitCost !== null ? { sent: costString(p.unitCost), average: null } : await averageCost(fb, partId)

  // 8. The lot's on-hand before.
  return { already: false, partId, location, cost, before: await onHand(fb, partId, p) }
}

// The part's average cost in Fishbowl (partcost.avgCost): { sent, average } — sent "0" when there is none above zero.
async function averageCost(fb, partId) {
  const row = (await fb.query(q.invAddAvgCost(partId)))[0]
  const avg = row && row.avgCost !== null && row.avgCost !== undefined && Number.isFinite(Number(row.avgCost)) ? atScale(row.avgCost) : null
  return { sent: costString(avg), average: avg }
}

// The unit cost an earlier add was sent at: its cost layer's orgTotalCost / orgQty; null when the layer is not found.
function loggedCost(logged) {
  const qty = Number(logged?.layerQty)
  const total = Number(logged?.layerTotalCost)
  if (logged?.layerQty === null || logged?.layerQty === undefined || !Number.isFinite(qty) || qty <= 0 || !Number.isFinite(total)) return null
  return atScale(total / qty)
}

export function addBody(p, cost) {
  return {
    location: { id: p.locationId },
    quantity: String(p.quantity),
    uom: { id: UOM_EACH },
    unitCost: cost,
    note: p.note,
    trackingItems: [{ partTracking: { id: LOT_TRACKING }, value: p.lot }],
  }
}

// unit_cost is the cost sent (D-ASM-66: SkyNet keeps it on the row); on an add already done, the cost that add was sent at
// when its cost layer is found, else null. fishbowl_avg_cost is the average read for a fishbowl_avg add (null otherwise).
function resultOf(p, plan, extra) {
  const unitCost = plan.already ? loggedCost(plan.logged) : Number(plan.cost.sent)
  return {
    add_id: p.addId, fb_part_id: plan.partId, part_number: p.partNumber, lot: p.lot, quantity: p.quantity,
    unit_cost: unitCost, cost_source: p.costSource, fishbowl_avg_cost: plan.already ? null : plan.cost.average,
    location_id: p.locationId, location: plan.location?.name ?? null, ...extra,
  }
}

const msgOf = (body) => (body && typeof body === 'object' ? body.message || JSON.stringify(body) : String(body ?? '')).slice(0, 300)

// ── The write and what Fishbowl shows afterwards ────────────────────────────────────────────────────────────
async function addAndCheck(fb, cmd, p, plan, { cfg, log }) {
  const path = `/api/parts/${plan.partId}/inventory/add`
  const body = addBody(p, plan.cost.sent)
  const writes = []
  let answer = null
  const describe = (r) => {
    answer = r
    return { entry: {}, note: r.status >= 300 && r.body ? ` · ${msgOf(r.body)}` : '' }
  }
  const write = writer(fb, log, cmd.id, writes, { timeoutMs: cfg.mo?.invAddTimeoutMs || 60000, describe })
  let sendError = null
  try { await write('POST', path, body) } catch (e) { sendError = e }

  const what = `${p.partNumber} lot ${p.lot} at location ${p.locationId}`
  let after
  try {
    after = await onHand(fb, plan.partId, p)
  } catch (e) {
    if (answer && answer.status >= 200 && answer.status < 300) throw addDiffers(`the read afterwards failed (${e.message})`)
    throw new MoUnexpected(`Fishbowl ${answer ? `answered the add of ${what} with ${answer.status}` : `did not answer the add of ${what} (${sendError?.message ?? 'no answer'})`}, ` +
      `and the read afterwards failed (${e.message}), so it is not known whether the lot was added. Check the part in Fishbowl before retrying. ` +
      'MO, work-order and add writes are stopped on this bridge until it is restarted.')
  }
  const before = plan.before.qty
  const changed = after.qty !== before

  if (answer && answer.status >= 200 && answer.status < 300) {
    if (after.qty !== before + p.quantity) throw addDiffers(`${what} holds ${fmt(after.qty)}; it held ${fmt(before)} before and ${p.quantity} were added`)
    const grew = after.tags.filter((t) => t.qty > (plan.before.tags.find((b) => b.tag_id === t.tag_id)?.qty ?? 0))
    const logged = await fb.query(q.invAddLogged(plan.partId, addTag(p.addId)))
    if (!logged.length) log.warn(`push #${cmd.id} inventory_add: ${what} was added, but its note is not in Fishbowl's inventory log; a retry could not tell it was done`)
    return resultOf(p, plan, {
      tag_id: grew.length === 1 ? grew[0].tag_id : null, qty_before: before, qty_after: after.qty, already: false,
      inventory_log_id: logged.length ? Number(logged[0].id) : null, writes,
    })
  }
  if (changed) {
    throw addDiffers(`${answer ? `Fishbowl answered ${answer.status}` : `Fishbowl did not answer (${sendError?.message ?? 'no answer'})`}, but ${what} now holds ${fmt(after.qty)}; it held ${fmt(before)}`)
  }
  // Nothing changed: a failure, not a halt.
  throw refuse(answer
    ? `Fishbowl refused the add of ${what} (${answer.status}): ${msgOf(answer.body)}. Nothing was added`
    : `Fishbowl did not answer the add of ${what} (${sendError?.message ?? 'no answer'}) and shows no change, so nothing was added. A retry first looks for this add in Fishbowl`)
}

// Runs one claimed inventory_add command. Returns the result for fb_push_finish; throws MoRefusal (nothing written, or
// Fishbowl refused and nothing changed), MoUnexpected (the shared halt applies) or a read error before the write.
export async function runInventoryAdd(fb, cmd, { cfg, log, dryRun, fishbowlVersion }) {
  if (cmd?.kind !== INVENTORY_ADD_KIND) throw refuse(`runInventoryAdd: not an ${INVENTORY_ADD_KIND} command (${cmd?.kind})`)
  const p = checkAddPayload(cmd.payload)
  addFenceAndVersion(p, cfg, fishbowlVersion)
  const plan = await planAdd(fb, p)
  if (plan.already) {
    log.info(`push #${cmd.id} inventory_add: ${p.partNumber} lot ${p.lot} was already added (inventory log ${plan.logged.id}, ${plan.logged.dateCreated ?? '?'}) — nothing sent`)
    return resultOf(p, plan, {
      tag_id: null, qty_before: null, qty_after: null, already: true,
      inventory_log_id: Number(plan.logged.id), logged_qty: Number(plan.logged.changeQty), logged_at: plan.logged.dateCreated ?? null, writes: [],
    })
  }
  if (dryRun) {
    const would = [{ call: `POST /api/parts/${plan.partId}/inventory/add`, body: addBody(p, plan.cost.sent) }]
    const avg = p.unitCost === null ? ` (cost: Fishbowl average ${plan.cost.average === null ? 'none' : plan.cost.average} → sends ${plan.cost.sent})` : ''
    log.info(`push #${cmd.id} inventory_add: DRY RUN — would POST /api/parts/${plan.partId}/inventory/add ${JSON.stringify(would[0].body)}${avg}`)
    return resultOf(p, plan, { tag_id: null, qty_before: plan.before.qty, qty_after: null, already: false, writes: [], would })
  }
  return addAndCheck(fb, cmd, p, plan, { cfg, log })
}
