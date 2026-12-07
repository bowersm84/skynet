// inventoryAddFake.mjs — test support for inventoryAdd.test.mjs and push.test.mjs (D-ASM-65): a fake Fishbowl that
// answers the inventory add's own SQL (queries.mjs) and the one REST call probes 1 and 2 proved, and applies it the way
// the sandbox did: the lot's tag in the location grows by the quantity (a new tag when there is none) and the note lands
// in inventorylog.info (typeId 64). D3a2 (D-ASM-66): the add also makes a cost layer (costlayer.recordId = the log row,
// orgTotalCost / orgQty = the cost sent) and moves the part's average (partcost) the way Fishbowl does. Not a test file
// itself; no I/O.
import { INVENTORY_ADD_KIND } from './inventoryAdd.mjs'

export const quiet = { info: () => {}, warn: () => {}, error: () => {} }
export const PART = 'SKYTEST-STUD'
export const PART_ID = 11803
export const ADD_ID = '6f1c2b9e-3d4a-4e5f-8a7b-0c1d2e3f4a5b'

export const cfg = (mo = {}) => ({ host: 'test', version: 'x',
  mo: { enabled: true, dryRun: false, writePartPrefix: 'SKYTEST-', locationGroupId: 1, invAddEnabled: true, invAddMinVersion: '26.11', invAddTimeoutMs: 60000, ...mo } })
export const payload = (over = {}) => ({
  add_id: ADD_ID, source: 'batch', job_number: 'J-000427', wo_number: 'WO-2612-0001',
  part_number: PART, lot: 'FLN-100267', quantity: 49, unit_cost: 1.25, cost_source: 'skynet',
  location_id: 3, note: 'SkyNet J-000427 WO-2612-0001', min_version: '26.11', attempt: 1, write_part_prefix: 'SKYTEST-', ...over })
export const cmd = (over = {}) => ({ id: 71, kind: INVENTORY_ADD_KIND, dry_run: false, payload: payload(over) })
export const ctx = (over = {}) => ({ cfg: cfg(), log: quiet, dryRun: false, fishbowlVersion: '26.11', ...over })

export function world(mut = () => {}) {
  const w = {
    parts: { [PART]: { id: PART_ID, num: PART, activeFlag: true, uomId: 1, typeId: 10 } },
    tracking: { [PART]: [1] },
    locations: { 3: { id: 3, name: 'Receiving', activeFlag: true, locationGroupId: 1 } },
    tags: [], // { tagId, tagNum, partId, lot, locationId, qty }
    log: [],  // inventorylog: { id, partId, typeId, info, changeQty, endLocationId, recordId, dateCreated }
    layers: [], // costlayer: { recordId, partId, tableId, orgQty, orgTotalCost }
    // partcost by part id: the sandbox's SKYTEST-STUD figures (2026-12-07). Delete the row for "Fishbowl has no average".
    partcost: { [PART_ID]: { avgCost: 0.079681275, qty: 971, totalCost: 77.370518025 } },
    nextTag: 107000,
    nextLog: 880000,
    answer: null, // (body, w) => { status, body } | throws — replaces the sandbox's behaviour of the add
  }
  mut(w)
  return w
}

// What the sandbox did with an add: the lot's tag in the location grows (or is made) and the note is logged.
export function applyAdd(w, partId, body) {
  const lot = body.trackingItems[0].value
  const qty = Number(body.quantity)
  let t = w.tags.find((x) => x.partId === partId && x.lot === lot && x.locationId === body.location.id)
  if (!t) { t = { tagId: w.nextTag++, tagNum: String(150000 + w.tags.length), partId, lot, locationId: body.location.id, qty: 0 }; w.tags.push(t) }
  t.qty += qty
  const logId = w.nextLog++
  w.log.push({ id: logId, partId, typeId: 64, info: body.note, changeQty: qty, endLocationId: body.location.id, recordId: t.tagId, dateCreated: '2026-12-07 10:00:00' })
  if (body.unitCost === undefined) return // a test's hand-made add with no cost: no layer, as if none were found
  const total = qty * Number(body.unitCost)
  w.layers.push({ recordId: logId, partId, tableId: -1081854656, orgQty: qty, orgTotalCost: total })
  const pc = w.partcost[partId] || (w.partcost[partId] = { avgCost: 0, qty: 0, totalCost: 0 })
  pc.qty += qty
  pc.totalCost += total
  pc.avgCost = pc.qty > 0 ? Number((pc.totalCost / pc.qty).toFixed(9)) : 0
}

export function fakeFishbowl(w = world()) {
  const calls = []
  const queries = []
  const fb = {
    calls, queries, w,
    async query(sql) {
      queries.push(sql)
      if (w.failQuery && w.failQuery(sql)) throw new Error('fake fishbowl: query failed')
      let m
      if ((m = sql.match(/^SELECT p\.id, p\.num, p\.activeFlag, p\.uomId, p\.typeId FROM part p WHERE p\.num = '(.*)'$/))) {
        const p = w.parts[m[1]]
        return p ? [{ ...p }] : []
      }
      if ((m = sql.match(/FROM parttotracking ptt .* WHERE part\.num IN \((.*)\) ORDER BY/s))) {
        const nums = [...m[1].matchAll(/'([^']*)'/g)].map((x) => x[1])
        return nums.flatMap((n) => (w.tracking[n] || []).map((id) => ({ partNum: n, partTrackingId: id })))
      }
      if ((m = sql.match(/^SELECT id, name, activeFlag, locationGroupId FROM location WHERE id = (\d+)$/))) return w.locations[m[1]] ? [{ ...w.locations[m[1]] }] : []
      if ((m = sql.match(/FROM inventorylog il\s+LEFT JOIN costlayer cl ON cl\.recordId = il\.id AND cl\.partId = il\.partId AND cl\.tableId = -1081854656\s+WHERE il\.partId = (\d+) AND il\.typeId = 64 AND il\.info LIKE '%(.*)%' ORDER BY il\.id$/s))) {
        return w.log.filter((l) => l.partId === Number(m[1]) && l.typeId === 64 && String(l.info).includes(m[2])).map((l) => {
          const cl = w.layers.find((x) => x.recordId === l.id && x.partId === l.partId && x.tableId === -1081854656)
          return { ...l, layerQty: cl ? cl.orgQty : null, layerTotalCost: cl ? cl.orgTotalCost : null }
        })
      }
      if ((m = sql.match(/^SELECT pc\.avgCost, pc\.qty, pc\.totalCost FROM partcost pc WHERE pc\.partId = (\d+)$/))) {
        const pc = w.partcost[m[1]]
        return pc ? [{ ...pc }] : []
      }
      if ((m = sql.match(/WHERE tag\.partId = (\d+) AND tag\.locationId = (\d+) AND tt\.info = '(.*)' AND tag\.qty > 0 ORDER BY tag\.id$/s))) {
        return w.tags.filter((t) => t.partId === Number(m[1]) && t.locationId === Number(m[2]) && t.lot === m[3] && t.qty > 0)
          .sort((a, b) => a.tagId - b.tagId).map((t) => ({ tagId: t.tagId, tagNum: t.tagNum, qty: t.qty, locationId: t.locationId }))
      }
      throw new Error(`fake fishbowl: unexpected query ${sql}`)
    },
    async call(method, path, body, timeoutMs) {
      calls.push({ method, path, body: body === undefined ? undefined : JSON.parse(JSON.stringify(body)), timeoutMs })
      if (method === 'GET' && /^\/api\/picks\//.test(path)) throw new Error('GET /api/picks/:id must never be called')
      const m = path.match(/^\/api\/parts\/(\d+)\/inventory\/add$/)
      if (method !== 'POST' || !m) throw new Error(`fake fishbowl: unexpected call ${method} ${path}`)
      if (w.answer) return w.answer(body, w, Number(m[1]))
      applyAdd(w, Number(m[1]), body)
      return { status: 200, body: '' }
    },
  }
  return fb
}
