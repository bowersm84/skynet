// woPost.mjs — bridge 1.13 (S17 D2a, D-ASM-61): the bridge posts a released assembly build to Fishbowl.
//
// One command, kind wo_post, queued by SkyNet at release (migration 2026-11-24_S17_D2a_auto_post.sql). The handler
// finishes the work order's pick lines on the lots the tablet recorded, then fulfills the work order with the good
// count as produced, the bad count as scrapped, the SkyNet finished lot and the destination. It sends only the
// request bodies probes 1 and 2 proved on Fishbowl 26.11 (D-ASM-59, D-ASM-60; Docs/probes/2026-11-24_*):
//
//   POST /api/picks/:id/start                    only while the pick is Entered (probe 1 started it first)
//   POST /api/legacy/external/GetPickRq          { "GetPickRq": { "PickNum": … } }
//   POST /api/legacy/external/SavePickRq         the pick back, each line to finish as probe 1's finish-pick set it
//   GET  /api/work-orders/:id                    the finished-good item id
//   POST /api/work-orders/:id/fulfill            finishedGoods only — rawGoods is never sent (D-ASM-59)
//
// Rules (D2a prompt §3): every check that can refuse runs before the first write, so a refusal (MoRefusal) writes
// nothing. The handler works from the state it reads in Fishbowl and never repeats a step because it failed: a pick
// already finished on the right lots is only fulfilled (resumed), an MO already fulfilled with the finished lot on
// hand is reported as done (already). Anything Fishbowl answers that the probes did not see is MoUnexpected, which
// stops MO and work-order writes on the bridge until it is restarted (push.mjs). GET /api/picks/:id is never called:
// it can change the pick (D-ASM-59); picks are read by SQL and fetched for saving with GetPickRq only. Every SQL
// statement is in queries.mjs.
//
// Bridge 1.15 (S17 D3b, D-ASM-69, amends D-ASM-62): each lot is picked from wherever it is in the MO's location group.
// Machined lots are added to Receiving, where Skybolt keeps stock, but Fishbowl's pick start may source the line from
// Stock (AB-00032). A line whose source location differs from the recorded lot's tag is re-pointed in the pick save:
// the line's Location and its Tag's Location are both the tag's location (route 1 of the sandbox probe of December 8,
// 2026: Docs/probes/2026-12-08_sandbox_pick_location_probe_results.md). A line whose source already holds the lot goes
// back exactly as probe 1 proved. Still refused before any write: a lot not on hand in the group, on hand only in
// another location group or only where Fishbowl does not pick from, or not on one tag that covers the line.
import { q } from './queries.mjs'
import { MoRefusal, MoUnexpected, MO_NUMBER_MAX, checkNumber, findMo, fenceExistingMo, moFenceRefusal, statusName, writer } from './mo.mjs'
import { versionAtLeast } from './fbVersion.mjs'

export const WO_POST_KIND = 'wo_post'

// Status ids as the probes read them on 26.11 (mostatus, wostatus, pickstatus, pickitemstatus).
const MO_ISSUED = 20
const MO_FULFILLED = 60
const WO_FULFILLED = 40
const PICK_STATUS = { 10: 'Entered', 20: 'Started', 40: 'Finished' } // 30 Committed: never seen by the probes
const LINE_STATUS = { 10: 'Entered', 20: 'Started', 40: 'Finished' } // 5 Short, 6 Hold, 11 EnteredNew, 30 Committed: never seen
const ENTERED = 10
const STARTED = 20
const FINISHED = 40
const WO_ORDER_TYPE = 30 // pickitem.orderTypeId of a work-order line
const LOT_TRACKING = 1 // part tracking id 1 = Lot Number
const OBJECT_TAG = 30 // Tag.TypeID in probe 1's SavePickRq
const LEGACY = '/api/legacy/external'

const refuse = (msg) => new MoRefusal(msg)
const unexpected = (msg) => new MoUnexpected(`Fishbowl did something unexpected: ${msg}. MO and work-order writes are stopped on this bridge until it is restarted.`)
// After the fulfill went through: a person must check it, and nobody may post it again.
const postedButDiffers = (moNum, what) => new MoUnexpected(
  `The post went through in Fishbowl (MO ${moNum} was fulfilled), but what Fishbowl shows afterwards differs: ${what}. ` +
  'Check the MO in Fishbowl before anything else; do not post this build again. MO and work-order writes are stopped on this bridge until it is restarted.')

// What still refuses about where a lot is (D-ASM-69; D-ASM-62's other-location refusal is retired): the recorded lot
// is on hand only in another location group, or only in locations Fishbowl does not pick from. Raised in step 7,
// before any write; a hand post, not a halt. tags: the lot's on-hand tags that show where it is.
function locationRefusal(l, tags, { otherGroup }) {
  const where = [...new Set(tags.map((t) => `${t.locationName || 'location'} (location ${t.locationId})`))].join(', ')
  return refuse(otherGroup
    ? `lot ${l.lot} of ${l.part} is not on hand in the MO's location group: it is in ${where}, in another location group. Nothing was written; post this build by hand`
    : `lot ${l.lot} of ${l.part} covers the line only in ${where}, where Fishbowl does not pick from (inactive or not pickable). Nothing was written; post this build by hand`)
}

// The tag a line is finished on, from its candidates (on-hand tags of the lot in the MO's location group, in a location
// Fishbowl picks from, each covering the line, lowest id first): one in the line's source location wins, so the pick
// save is probe 1's body; otherwise the first, and the line is re-pointed to that tag's location (D-ASM-69). Before
// the pick is started the source is not known (srcId null): the first candidate, and the choice is made again after
// GetPickRq.
function chooseTag(l, srcId, srcName, locations) {
  const here = srcId === null ? null : l.candidates.find((t) => t.locationId === srcId)
  l.tag = here || l.candidates[0]
  l.repoint = srcId !== null && !here
    ? { from: { id: srcId, name: srcName ?? null }, to: locations.get(l.tag.locationId) }
    : null
}

// The legacy Location object of the tag's location, in the shape GetPickRq returns (the line's own Location is the
// template, every field set from the location row and its own tag) — the route the December 8 probe proved.
export function legacyLocation(template, loc) {
  const out = {
    ...(template && typeof template === 'object' ? template : {}),
    LocationID: loc.id, TypeID: loc.typeId, Name: loc.name, Description: loc.description ?? '', CountedAsAvailable: loc.countedAsAvailable,
    Default: true, Active: loc.active, Pickable: loc.pickable, Receivable: loc.receivable, LocationGroupID: loc.locationGroupId,
    LocationGroupName: loc.locationGroupName, SortOrder: loc.sortOrder, TagID: loc.tagId, TagNumber: String(loc.tagNum),
  }
  if (!loc.isDefault) delete out.Default // GetPickRq leaves Default out of a location that is not its type's default
  return out
}

// "· picked FLN-100267 from Receiving" for each re-pointed line ("· would pick …" in a dry run).
const routeNote = (lines, verb = 'picked') => lines.filter((l) => l.repoint)
  .map((l) => ` · ${verb} ${l.lot} from ${l.tag.locationName || `location ${l.tag.locationId}`}`).join('')

const truthy = (v) => v === true || v === 1 || v === '1' || v === 'true'
// A whole number from a payload value (a number, or a string of digits). Anything else -> null.
const whole = (v) => {
  if (typeof v === 'number') return Number.isInteger(v) ? v : null
  if (typeof v === 'string' && /^\d+$/.test(v.trim())) return Number(v.trim())
  return null
}
const nonEmpty = (v) => typeof v === 'string' && v.trim() !== ''
const lineStatusName = (id) => LINE_STATUS[Number(id)] || `status ${id}`

// ── A. The payload, checked with no I/O ─────────────────────────────────────────────────────────────────────
export function checkPayload(payload) {
  const p = payload || {}
  checkNumber('MO number', p.mo_number, MO_NUMBER_MAX)
  const moId = whole(p.fb_mo_id)
  if (moId === null || moId <= 0) throw refuse(`fb_mo_id ${JSON.stringify(p.fb_mo_id ?? null)} is not a whole number above 0`)
  if (!nonEmpty(p.part_number)) throw refuse('part_number is missing')
  const produced = whole(p.produced)
  if (produced === null || produced < 1) throw refuse(`produced ${JSON.stringify(p.produced ?? null)} is not a whole number of 1 or more`)
  const scrapped = whole(p.scrapped)
  if (scrapped === null || scrapped < 0) throw refuse(`scrapped ${JSON.stringify(p.scrapped ?? null)} is not a whole number of 0 or more`)
  const quantity = whole(p.quantity)
  if (quantity === null || quantity !== produced + scrapped) {
    throw refuse(`quantity ${JSON.stringify(p.quantity ?? null)} is not produced + scrapped (${produced} + ${scrapped}); a short build is posted by hand`)
  }
  if (!nonEmpty(p.finished_lot)) throw refuse('finished_lot is missing')
  checkNumber('Finished lot', p.finished_lot)
  const destId = whole(p.destination_location_id)
  if (destId === null || destId <= 0) throw refuse(`destination_location_id ${JSON.stringify(p.destination_location_id ?? null)} is not a whole number above 0`)
  if (!Array.isArray(p.lots) || p.lots.length === 0) throw refuse('lots is empty')
  const lots = new Map()
  for (const l of p.lots) {
    if (!l || !nonEmpty(l.part) || !nonEmpty(l.lot)) throw refuse(`lots has an entry without a part and a lot: ${JSON.stringify(l ?? null).slice(0, 120)}`)
    if (lots.has(l.part)) throw refuse(`lots names ${l.part} twice; a build with split lots is posted by hand`)
    lots.set(l.part, l.lot)
  }
  return {
    raw: p, moNumber: p.mo_number, moId, partNumber: p.part_number, quantity, produced, scrapped,
    finishedLot: p.finished_lot, destId, lots, minVersion: p.min_version ?? null,
  }
}

// ── B. Fence and version ────────────────────────────────────────────────────────────────────────────────────
export function fenceAndVersion(p, cfg, fishbowlVersion) {
  const why = moFenceRefusal(p.raw, p.partNumber, cfg)
  if (why) throw refuse(why)
  const min = cfg.mo?.postMinVersion || '26.11'
  if (!fishbowlVersion) throw refuse(`the Fishbowl server version is not known on this bridge; automatic posting needs ${min} or later`)
  if (!versionAtLeast(fishbowlVersion, min)) throw refuse(`Fishbowl is version ${fishbowlVersion}; automatic posting needs ${min} or later (FB_WO_POST_MIN_VERSION)`)
  if (p.minVersion !== null && p.minVersion !== undefined && p.minVersion !== '' && !versionAtLeast(fishbowlVersion, p.minVersion)) {
    throw refuse(`Fishbowl is version ${fishbowlVersion}; SkyNet asks for ${p.minVersion} or later (fb_auto_post_min_version)`)
  }
}

// ── C. Read Fishbowl (SQL only) and plan ────────────────────────────────────────────────────────────────────
async function finishedLotTags(fb, p) {
  return fb.query(q.woPostFinishedLotTags(p.partNumber, p.finishedLot))
}

// The locations the recorded lots sit in (D-ASM-69): Map id → the row and the location's own tag (the first, by id).
async function locationsOf(fb, ids) {
  const want = [...new Set(ids.map(Number).filter(Number.isFinite))]
  const out = new Map()
  if (!want.length) return out
  for (const r of await fb.query(q.woPostLocations(want))) {
    const id = Number(r.id)
    if (out.has(id)) continue
    out.set(id, {
      id, typeId: Number(r.typeId), name: r.name ?? null, description: r.description ?? '', countedAsAvailable: truthy(r.countedAsAvailable),
      isDefault: truthy(r.defaultFlag), active: truthy(r.activeFlag), pickable: truthy(r.pickable), receivable: truthy(r.receivable),
      locationGroupId: Number(r.locationGroupId), locationGroupName: r.locationGroupName ?? null, sortOrder: Number(r.sortOrder),
      tagId: r.locationTagId === null || r.locationTagId === undefined ? null : Number(r.locationTagId), tagNum: r.locationTagNum ?? null,
    })
  }
  return out
}

export async function planPost(fb, p, cfg) {
  // 1. The MO, by id, through the full fence; its BOM and finished good are the build's part.
  const mo = await findMo(fb, { id: p.moId })
  if (!mo) throw refuse(`MO id ${p.moId} is not in Fishbowl`)
  if (mo.num !== p.moNumber) throw refuse(`Fishbowl MO id ${mo.id} is ${mo.num}, not ${p.moNumber}`)
  const { items, bomNum } = await fenceExistingMo(fb, mo, p.raw, cfg)
  if (bomNum !== p.partNumber) throw refuse(`MO ${mo.num} is on BOM ${bomNum ?? 'unknown'}, not ${p.partNumber}`)
  const fgItems = items.filter((i) => i.typeId === 10)
  if (fgItems.length !== 1 || fgItems[0].partNum !== p.partNumber) {
    throw refuse(`MO ${mo.num} has finished good ${fgItems.map((i) => i.partNum).join(', ') || 'none'}, not ${p.partNumber}`)
  }

  // 2. Already fulfilled: done if the finished lot is on hand, otherwise a person looks.
  const lotOnHand = await finishedLotTags(fb, p)
  if (mo.statusId === MO_FULFILLED) {
    if (lotOnHand.length > 0) return { already: true, mo, lotOnHand }
    throw refuse(`MO ${mo.num} is already fulfilled in Fishbowl, but finished lot ${p.finishedLot} of ${p.partNumber} is not on hand — check the MO in Fishbowl`)
  }
  // 3. Otherwise it must be Issued.
  if (mo.statusId !== MO_ISSUED) throw refuse(`MO ${mo.num} is ${statusName(mo.statusId)}; only an Issued MO is posted automatically`)
  const moRow = (await fb.query(q.woPostMo(mo.id)))[0]
  const locationGroupId = Number(moRow?.locationGroupId)
  if (!Number.isFinite(locationGroupId)) throw refuse(`MO ${mo.num} has no location group`)

  // 4. Exactly one work order, not fulfilled, for the build quantity.
  const wos = await fb.query(q.woPostWorkOrders(mo.id))
  if (wos.length !== 1) throw refuse(`MO ${mo.num} has ${wos.length} work orders; an automatic post needs exactly one`)
  const wo = { id: Number(wos[0].woId), num: wos[0].woNum, statusId: Number(wos[0].statusId), qtyOrdered: Number(wos[0].qtyOrdered) }
  if (wo.statusId === WO_FULFILLED) throw refuse(`work order ${wo.num} is already fulfilled`)
  if (wo.qtyOrdered !== p.quantity) throw refuse(`work order ${wo.num} is for ${wos[0].qtyOrdered}, not the build's ${p.quantity}`)
  const woItems = await fb.query(q.woPostWoItems(wo.id))
  const fgWoItems = woItems.filter((wi) => Number(wi.typeId) === 10)
  if (fgWoItems.length !== 1 || fgWoItems[0].partNum !== p.partNumber) throw refuse(`work order ${wo.num} does not have exactly one finished-good line of ${p.partNumber}`)
  const fgWoItemId = Number(fgWoItems[0].woItemId)

  // 5. Exactly one pick, one line per part, and its parts exactly the build's lot parts.
  const picks = await fb.query(q.woPostPicks(wo.id))
  if (picks.length !== 1) throw refuse(`work order ${wo.num} has ${picks.length} picks; an automatic post needs exactly one`)
  const pick = { id: Number(picks[0].pickId), num: picks[0].pickNum, statusId: Number(picks[0].statusId) }
  const rows = await fb.query(q.woPostPickLines(pick.id))
  if (rows.length === 0) throw refuse(`pick ${pick.num} has no lines`)
  const seen = new Set()
  for (const r of rows) {
    if (Number(r.orderTypeId) !== WO_ORDER_TYPE) throw refuse(`pick ${pick.num} has a line (${r.pickItemId}) that is not a work-order line`)
    if (seen.has(r.partNum)) throw refuse(`pick ${pick.num} has ${r.partNum} on more than one line; a split line is posted by hand`)
    seen.add(r.partNum)
  }
  const lineParts = [...seen].sort()
  const lotParts = [...p.lots.keys()].sort()
  if (lineParts.join('|') !== lotParts.join('|')) {
    throw refuse(`pick ${pick.num} has lines for ${lineParts.join(', ')}; the build recorded lots for ${lotParts.join(', ')}`)
  }

  // 6. Statuses: only the ones the probes saw. A line already Finished must be on the build's lot (a resumed post).
  if (!PICK_STATUS[pick.statusId]) throw refuse(`pick ${pick.num} is status ${pick.statusId}, which the probes never saw; post it by hand`)
  const lines = rows.map((r) => ({
    pickItemId: Number(r.pickItemId), woItemId: Number(r.woItemId), part: r.partNum, qty: Number(r.qty), statusId: Number(r.statusId),
    srcLocationId: r.srcLocationId === null || r.srcLocationId === undefined ? null : Number(r.srcLocationId),
    srcLocationName: r.srcLocationName ?? null,
    srcTagId: r.srcTagId ?? null, srcTagNum: r.srcTagNum ?? null, lotNow: r.lotNumber ?? null, lot: p.lots.get(r.partNum),
  }))
  for (const l of lines) {
    if (!LINE_STATUS[l.statusId]) throw refuse(`pick line ${l.pickItemId} (${l.part}) is status ${l.statusId}, which the probes never saw; post it by hand`)
    if (!Number.isFinite(l.qty) || l.qty <= 0) throw refuse(`pick line ${l.pickItemId} (${l.part}) has quantity ${l.qty}`)
    if (l.statusId === FINISHED && l.lotNow !== l.lot) {
      throw refuse(`pick line ${l.pickItemId} (${l.part}) is already finished on lot ${l.lotNow ?? 'none'}, not the build's ${l.lot}`)
    }
  }
  if (pick.statusId === ENTERED && lines.some((l) => l.statusId !== ENTERED)) throw refuse(`pick ${pick.num} is Entered but has lines that are not; post it by hand`)
  if (pick.statusId === STARTED && lines.some((l) => l.statusId === ENTERED)) throw refuse(`pick ${pick.num} is Started but has lines still Entered; post it by hand`)
  if (pick.statusId === FINISHED && lines.some((l) => l.statusId !== FINISHED)) throw refuse(`pick ${pick.num} is Finished but has lines that are not; post it by hand`)
  const toFinish = lines.filter((l) => l.statusId !== FINISHED)

  // 7. A tag for each line still to finish (D-ASM-69, amends D-ASM-62): on hand, that part and lot, in the MO's
  //    location group, in a location Fishbowl picks from (active and pickable), whose available quantity covers the
  //    line; one tag per line, a line is never split. A tag in the line's source location wins; otherwise the lowest
  //    tag id, and the pick save re-points the line to that tag's location (route 1, proven on the sandbox on
  //    December 8, 2026). Before the start the source is not known: chooseTag runs again after GetPickRq on the same
  //    candidates. Refused here, before any write: the lot not on hand in the group, only in another location group,
  //    only where Fishbowl does not pick from, or no single tag that covers the line.
  const avail = (t) => t.qty - t.qtyCommitted
  for (const l of toFinish) {
    l.allTags = (await fb.query(q.woPostLotTags(l.part, l.lot)))
      .map((t) => ({ tagId: Number(t.tagId), tagNum: String(t.tagNum), qty: Number(t.qty), qtyCommitted: Number(t.qtyCommitted || 0),
        locationId: Number(t.locationId), locationName: t.locationName ?? null, locationGroupId: Number(t.locationGroupId) }))
      .sort((a, b) => a.tagId - b.tagId)
  }
  const locations = await locationsOf(fb, toFinish.flatMap((l) => l.allTags.filter((t) => t.locationGroupId === locationGroupId).map((t) => t.locationId)))
  const picksFrom = (t) => { const loc = locations.get(t.locationId); return Boolean(loc && loc.active && loc.pickable && loc.tagId !== null) }
  for (const l of toFinish) {
    const inGroup = l.allTags.filter((t) => t.locationGroupId === locationGroupId)
    if (inGroup.length === 0) {
      if (l.allTags.length) throw locationRefusal(l, l.allTags, { otherGroup: true })
      throw refuse(`lot ${l.lot} of ${l.part} is not on hand in the MO's location group; the line needs ${l.qty}`)
    }
    l.candidates = inGroup.filter((t) => picksFrom(t) && avail(t) >= l.qty)
    if (l.candidates.length === 0) {
      const unpickable = inGroup.filter((t) => avail(t) >= l.qty)
      if (unpickable.length) throw locationRefusal(l, unpickable, { otherGroup: false })
      const best = inGroup.reduce((m, t) => Math.max(m, avail(t)), 0)
      throw refuse(`no single tag of ${l.part} lot ${l.lot} covers the line: the largest available is ${best}, the line needs ${l.qty}`)
    }
    chooseTag(l, l.srcLocationId, l.srcLocationName, locations)
  }

  // 8. Tracking: the finished good, and every component the pick save names, tracked by lot number only (as on
  //    the probe), so the bodies are the ones the probes proved.
  const partNums = [p.partNumber, ...lineParts]
  const tracking = await fb.query(q.woPostPartTracking(partNums))
  for (const part of partNums) {
    const ids = tracking.filter((t) => t.partNum === part).map((t) => Number(t.partTrackingId))
    if (ids.length !== 1 || ids[0] !== LOT_TRACKING) {
      throw refuse(`${part} is tracked by ${ids.length ? ids.join(', ') : 'nothing'}; an automatic post needs lot number only (tracking id 1)`)
    }
  }

  // 9. The destination exists and is active.
  const dest = (await fb.query(q.woPostLocation(p.destId)))[0]
  if (!dest) throw refuse(`destination location ${p.destId} is not in Fishbowl`)
  if (!truthy(dest.activeFlag)) throw refuse(`destination location ${p.destId} (${dest.name}) is not active`)

  // 10. The finished lot may already be on hand, and that is normal (D-ASM-64): SkyNet numbers a finished lot by its
  //     combination of component lots (assembly_lot_index), so every build made from the same component lots carries
  //     the same finished lot. Nothing refuses here; the lot's quantity at the destination is recorded, and the
  //     fulfill adds to it.
  return {
    already: false, mo, locationGroupId, wo, fgWoItemId, pick, lines, toFinish, locations,
    needStart: toFinish.length > 0 && pick.statusId === ENTERED,
    destination: { id: Number(dest.id), name: dest.name },
    finishedLotBefore: lotAt(lotOnHand, p.destId),
  }
}

// The finished lot's on-hand tags, and its quantity at the destination (0 when it has none there) (D-ASM-64).
function lotAt(tags, destId) {
  const list = (tags || []).map((t) => ({ tag_id: Number(t.tagId), tag_num: String(t.tagNum), qty: Number(t.qty || 0), location_id: Number(t.locationId), location: t.locationName ?? null }))
  return { qty: list.filter((t) => t.location_id === destId).reduce((s, t) => s + t.qty, 0), tags: list }
}

// The dry run's note when the finished lot already exists.
function lotNote(before, p, destination) {
  if (!before?.tags?.length) return null
  const elsewhere = before.tags.filter((t) => t.location_id !== p.destId).reduce((s, t) => s + t.qty, 0)
  return `finished lot ${p.finishedLot} already exists: ${before.qty} at ${destination?.name ?? `location ${p.destId}`}` +
    `${elsewhere ? `, ${elsewhere} elsewhere` : ''}; the fulfill adds ${p.produced} to it`
}

// ── E. Writes ───────────────────────────────────────────────────────────────────────────────────────────────
// How each answer is recorded in `writes` (never the body: a legacy answer carries the session Ticket).
function describeAnswer(r) {
  const rs = r.body?.FbiJson?.FbiMsgsRs
  if (rs) {
    const inner = Object.keys(rs).find((k) => /Rs$/.test(k))
    const codes = `${rs.statusCode ?? '?'}/${inner ? rs[inner]?.statusCode ?? '?' : '?'}`
    return { entry: { legacy: inner ?? null, fbiStatus: codes }, note: ` · ${inner ?? 'legacy'} ${codes}` }
  }
  const s = typeof r.body?.status === 'string' ? r.body.status : null
  return { entry: { answer: s, number: typeof r.body?.number === 'string' ? r.body.number : null }, note: `${s ? ` · ${s}` : ''}${r.body?.number ? ` ${r.body.number}` : ''}` }
}

// The legacy wrapper answers HTTP 200 even when it fails, so its status codes are the test.
const legacyOk = (name) => (b) => {
  const rs = b?.FbiJson?.FbiMsgsRs
  if (!rs) return 'no FbiJson.FbiMsgsRs in the answer'
  if (Number(rs.statusCode) !== 1000) return `FbiMsgsRs.statusCode ${rs.statusCode}${rs.statusMessage ? ` (${String(rs.statusMessage).slice(0, 200)})` : ''}`
  const inner = rs[name]
  if (!inner) return `no ${name} in the answer`
  if (Number(inner.statusCode) !== 1000) return `${name}.statusCode ${inner.statusCode}${inner.statusMessage ? ` (${String(inner.statusMessage).slice(0, 200)})` : ''}`
  return null
}

const asList = (v) => (v === undefined || v === null ? [] : [].concat(v))

// The pick GetPickRq returned must be the one step C read, each line where step C left it. Anything else Fishbowl
// answers here is MoUnexpected (the halt). Each line to finish now has its source location (the start set it), so its
// tag is chosen again from the candidates step 7 kept: one in the source location, or the first and the line
// re-pointed (D-ASM-69). Nothing refuses here.
function checkLegacyPick(pick, plan) {
  if (!pick) throw unexpected(`GetPickRq returned no pick for ${plan.pick.num}`)
  if (Number(pick.PickID) !== plan.pick.id) throw unexpected(`GetPickRq returned pick ${pick.PickID}, not ${plan.pick.id}`)
  const items = asList(pick.PickItems?.PickItem)
  const want = new Map(plan.lines.map((l) => [l.pickItemId, l]))
  if (items.length !== want.size || items.some((it) => !want.has(Number(it.PickItemID)))) {
    throw unexpected(`GetPickRq returned pick lines ${items.map((it) => it.PickItemID).join(', ')}, not ${[...want.keys()].join(', ')}`)
  }
  for (const it of items) {
    const l = want.get(Number(it.PickItemID))
    if (it.Part?.Num !== l.part) throw unexpected(`GetPickRq line ${it.PickItemID} is ${it.Part?.Num}, not ${l.part}`)
    if (!l.tag) {
      if (Number(it.Status) !== FINISHED) throw unexpected(`GetPickRq line ${it.PickItemID} (${l.part}) is status ${it.Status}, not Finished`)
      continue
    }
    if (Number(it.Status) !== STARTED) throw unexpected(`GetPickRq line ${it.PickItemID} (${l.part}) is status ${it.Status}, not Started`)
    const pt = it.Part?.PartTrackingList?.PartTracking
    if (!pt || Array.isArray(pt) || Number(pt.PartTrackingID) !== LOT_TRACKING) {
      throw unexpected(`GetPickRq line ${it.PickItemID} (${l.part}) does not carry lot tracking alone`)
    }
    const srcId = whole(it.Location?.LocationID)
    if (srcId === null) throw unexpected(`GetPickRq line ${it.PickItemID} (${l.part}) has no source location`)
    chooseTag(l, srcId, it.Location?.Name ?? null, plan.locations)
  }
  return items
}

// Probe 1's finish-pick (probe-sandbox-fulfill.mjs, the SavePickRq body): each line to finish gets Status 40, the
// chosen lot's tag and the lot as tracking; every other line goes back unchanged. D-ASM-69: a re-pointed line (its
// tag is in another location than its source) gets the tag's location as its own Location and as the Tag's Location
// (route 1 of the December 8 probe); any other line keeps the Location Fishbowl returned, as probe 1 sent it.
export function pickToSave(pick, plan) {
  const out = JSON.parse(JSON.stringify(pick))
  const byId = new Map(plan.toFinish.map((l) => [l.pickItemId, l]))
  for (const it of asList(out.PickItems?.PickItem)) {
    const l = byId.get(Number(it.PickItemID))
    if (!l) continue
    if (l.repoint) it.Location = legacyLocation(it.Location, l.repoint.to)
    const trackingItem = { PartTracking: it.Part?.PartTrackingList?.PartTracking, TrackingValue: l.lot }
    it.Status = FINISHED
    it.Tag = { TagID: l.tag.tagId, Num: String(l.tag.tagNum), PartNum: it.Part.Num, Location: it.Location, Quantity: l.tag.qty,
      QuantityCommitted: l.tag.qtyCommitted, Tracking: { TrackingItem: trackingItem }, TypeID: OBJECT_TAG }
    it.Tracking = { TrackingItem: trackingItem }
  }
  return out
}

// The fulfill body, exactly as probe 2 sent it (no rawGoods: the finished pick lines decide what is consumed).
export function fulfillBody(itemId, p) {
  return {
    finishedGoods: [{
      itemId,
      quantityUsed: String(p.produced),
      quantityScrapped: String(p.scrapped),
      destinationLocationId: p.destId,
      tracking: { trackingItems: [{ partTracking: { id: LOT_TRACKING }, value: p.finishedLot }] },
    }],
    splitWorkOrder: false,
  }
}

// Hard rule 3 (D-ASM-59): a fulfill body never carries rawGoods. Checked on the body as it is about to be sent.
export function guardFulfillBody(body) {
  if (body && typeof body === 'object' && Object.hasOwn(body, 'rawGoods')) {
    throw Object.assign(new Error('rule: a work-order fulfill never sends rawGoods (D-ASM-59) — not sent'), { plain: true, halt: true })
  }
  return body
}

function wouldCalls(plan, p) {
  const would = []
  if (plan.toFinish.length > 0) {
    if (plan.needStart) would.push({ call: `POST /api/picks/${plan.pick.id}/start` })
    would.push({ call: `POST ${LEGACY}/GetPickRq`, body: { GetPickRq: { PickNum: plan.pick.num } } })
    // D-ASM-69: where each lot is picked from. source_location_id is null before the start (the start sets it, and
    // the tag is chosen again then); repoint says the line is re-pointed to the lot's location in the pick save.
    would.push({ call: `POST ${LEGACY}/SavePickRq`, lines: plan.toFinish.map((l) => ({ pickItemId: l.pickItemId, part: l.part, qty: l.qty, Status: FINISHED, lot: l.lot,
      tag_id: l.tag.tagId, tag_num: l.tag.tagNum, location_id: l.tag.locationId, location: l.tag.locationName,
      source_location_id: l.srcLocationId, repoint: l.srcLocationId === null ? null : Boolean(l.repoint) })) })
  }
  would.push({ call: `GET /api/work-orders/${plan.wo.id}` })
  const note = lotNote(plan.finishedLotBefore, p, plan.destination)
  would.push({ call: `POST /api/work-orders/${plan.wo.id}/fulfill`, body: fulfillBody(plan.fgWoItemId, p),
    finished_lot_before: plan.finishedLotBefore, ...(note ? { note } : {}) })
  return would
}

function resultOf(plan, p, { writes, resumed = false, status = null, would = null, before = undefined, after = undefined }) {
  return {
    fb_mo_id: plan.mo.id, mo_number: plan.mo.num,
    wo_id: plan.wo?.id ?? null, wo_number: plan.wo?.num ?? null, pick_id: plan.pick?.id ?? null, pick_number: plan.pick?.num ?? null,
    status: status ?? statusName(plan.mo.statusId),
    produced: p.produced, scrapped: p.scrapped, finished_lot: p.finishedLot,
    destination: plan.destination ?? { id: p.destId, name: null },
    lots: (plan.lines || []).map((l) => (l.tag
      ? { part: l.part, lot: l.lot, tag_id: l.tag.tagId, tag_num: l.tag.tagNum, qty: l.qty, location_id: l.tag.locationId, location: l.tag.locationName,
        repointed: Boolean(l.repoint) }
      : { part: l.part, lot: l.lot, tag_id: l.srcTagId === null ? null : Number(l.srcTagId), tag_num: l.srcTagNum, qty: l.qty })),
    resumed, already: Boolean(plan.already), writes,
    ...(before !== undefined ? { finished_lot_before: before } : {}),
    ...(after !== undefined ? { finished_lot_after: after } : {}),
    ...(would ? { would } : {}),
  }
}

// Steps E1–E4: finish the pick lines, then read them back. Returns nothing; throws MoUnexpected on any surprise.
async function finishPick(fb, plan, write, log, cmdId) {
  if (plan.toFinish.length === 0) return
  if (plan.needStart) {
    await write('POST', `/api/picks/${plan.pick.id}/start`, undefined, (b) => (b?.status !== 'Started' ? `the start left the pick ${JSON.stringify(b?.status ?? null)}` : null))
  }
  const g = await write('POST', `${LEGACY}/GetPickRq`, { GetPickRq: { PickNum: plan.pick.num } }, legacyOk('GetPickRs'))
  const pick = g.FbiJson.FbiMsgsRs.GetPickRs.Pick
  checkLegacyPick(pick, plan)
  await write('POST', `${LEGACY}/SavePickRq`, { SavePickRq: { Pick: pickToSave(pick, plan) } }, legacyOk('SavePickRs'))
  const after = await fb.query(q.woPostPickLines(plan.pick.id))
  const off = plan.lines.filter((l) => {
    const r = after.find((x) => Number(x.pickItemId) === l.pickItemId)
    return !r || Number(r.statusId) !== FINISHED || r.lotNumber !== l.lot
  }).map((l) => {
    const r = after.find((x) => Number(x.pickItemId) === l.pickItemId)
    return `${l.part} line ${l.pickItemId} is ${r ? lineStatusName(r.statusId) : 'gone'} on lot ${r?.lotNumber ?? 'none'} (expected Finished on ${l.lot})`
  })
  // D-ASM-69: each line finished now left the recorded tag, from the tag's location — the line's source tag and
  // location, and the inventory log's move off it (the probe's read-back). Ids and locations only: Fishbowl gives an
  // emptied tag's number to the next new tag.
  const moves = await fb.query(q.woPostPickMoves(plan.toFinish.map((l) => l.pickItemId)))
  const where = (l) => `${l.tag.locationName || 'location'} (location ${l.tag.locationId})`
  for (const l of plan.toFinish) {
    const r = after.find((x) => Number(x.pickItemId) === l.pickItemId)
    if (!r) continue
    if (Number(r.srcTagId) !== l.tag.tagId || Number(r.srcLocationId) !== l.tag.locationId) {
      off.push(`${l.part} line ${l.pickItemId} left tag ${r.srcTagId ?? 'none'} in location ${r.srcLocationId ?? 'none'}, not tag ${l.tag.tagId} in ${where(l)}`)
    }
    const rows = moves.filter((m) => Number(m.pickItemId) === l.pickItemId)
    const moved = rows.reduce((s, m) => s + Number(m.changeQty || 0), 0)
    if (rows.length === 0 || moved !== l.qty || rows.some((m) => Number(m.begLocationId) !== l.tag.locationId)) {
      off.push(`the inventory log shows ${l.part} line ${l.pickItemId} moving ${moved} from location(s) ${[...new Set(rows.map((m) => m.begLocationId))].join(', ') || 'none'}, not ${l.qty} from ${where(l)}`)
    }
  }
  if (off.length) throw unexpected(`after SavePickRq, ${off.join('; ')}`)
  log.info(`push #${cmdId} wo_post: pick ${plan.pick.num} finished on ${plan.lines.map((l) => `${l.part} ${l.lot}`).join(', ')}${routeNote(plan.toFinish)}`)
}

// Steps E5–E7: the work order's finished-good item, the fulfill, and the read-back.
async function fulfill(fb, plan, p, write, timeoutMs) {
  const w = timeoutMs ? await fb.call('GET', `/api/work-orders/${plan.wo.id}`, undefined, timeoutMs) : await fb.call('GET', `/api/work-orders/${plan.wo.id}`)
  if (w.status !== 200) throw unexpected(`GET /api/work-orders/${plan.wo.id} answered ${w.status}`)
  const fgs = asList(w.body?.woItems).filter((it) => it?.type?.id === 10 || it?.type?.name === 'Finished Good')
  if (fgs.length !== 1) throw unexpected(`work order ${plan.wo.num} shows ${fgs.length} finished-good items over the REST API`)
  if (Number(fgs[0].id) !== plan.fgWoItemId) throw unexpected(`work order ${plan.wo.num}'s finished-good item is ${fgs[0].id} over the REST API and ${plan.fgWoItemId} in the database`)
  if (fgs[0].part?.name && fgs[0].part.name !== p.partNumber) throw unexpected(`work order ${plan.wo.num}'s finished good is ${fgs[0].part.name}, not ${p.partNumber}`)

  // D-ASM-64: the finished lot as it stands just before the fulfill (another build may already have received it).
  const before = lotAt(await fb.query(q.woPostFinishedLotTags(p.partNumber, p.finishedLot)), p.destId)

  const body = guardFulfillBody(fulfillBody(plan.fgWoItemId, p))
  await write('POST', `/api/work-orders/${plan.wo.id}/fulfill`, body, (b) => (b?.status !== 'Fulfilled' ? `the fulfill left the work order ${JSON.stringify(b?.status ?? null)}` : null))

  // E7: read back by SQL. Any difference: the post went through, a person checks it, nobody posts it again.
  const diffs = []
  const mo = (await fb.query(q.woPostMo(plan.mo.id)))[0]
  if (Number(mo?.statusId) !== MO_FULFILLED) diffs.push(`the MO is ${statusName(mo?.statusId)}, not Fulfilled`)
  const items = await fb.query(q.woPostWoItems(plan.wo.id))
  const fg = items.find((i) => Number(i.woItemId) === plan.fgWoItemId)
  if (!fg) diffs.push('the finished-good line is gone')
  else {
    if (Number(fg.qtyUsed) !== p.produced) diffs.push(`the finished good shows ${fg.qtyUsed} made, not ${p.produced}`)
    if (Number(fg.qtyScrapped || 0) !== p.scrapped) diffs.push(`the finished good shows ${fg.qtyScrapped ?? 0} scrapped, not ${p.scrapped}`)
  }
  for (const l of plan.lines) {
    const used = items.filter((i) => Number(i.typeId) === 20 && i.partNum === l.part).reduce((s, i) => s + Number(i.qtyUsed || 0), 0)
    if (used !== l.qty) diffs.push(`${l.part} shows ${used} used, not the pick line's ${l.qty}`)
  }
  // D-ASM-69: each component consumed from the recorded lot (the work order's raw-good tracking, as the probe read it).
  const consumed = await fb.query(q.woPostConsumedLots(plan.wo.id))
  for (const l of plan.lines) {
    const lots = [...new Set(consumed.filter((c) => c.partNum === l.part).map((c) => c.lotNumber))]
    if (lots.length !== 1 || lots[0] !== l.lot) diffs.push(`${l.part} was consumed from lot ${lots.join(', ') || 'none'}, not ${l.lot}`)
  }
  // The lot must hold at least what was produced and at least what it held before. Not an exact before + produced
  // match: on live stock someone can pick from the lot in the same seconds, and a halt stops every MO write (D-ASM-64).
  const after = lotAt(await fb.query(q.woPostFinishedLotTags(p.partNumber, p.finishedLot)), p.destId)
  if (after.qty < p.produced || after.qty < before.qty) {
    diffs.push(`lot ${p.finishedLot} holds ${after.qty} at location ${p.destId} after the fulfill; it held ${before.qty} before and ${p.produced} were produced`)
  }
  if (diffs.length) throw postedButDiffers(plan.mo.num, diffs.join('; '))
  return { before, after }
}

async function runSteps(fb, cmd, { cfg, log, dryRun, fishbowlVersion }, { pickOnly = false } = {}) {
  const p = checkPayload(cmd.payload)
  fenceAndVersion(p, cfg, fishbowlVersion)
  const plan = await planPost(fb, p, cfg)
  if (plan.already) {
    log.info(`push #${cmd.id} wo_post: MO ${plan.mo.num} is already fulfilled with lot ${p.finishedLot} on hand — nothing sent`)
    return resultOf(plan, p, { writes: [], status: 'Fulfilled' })
  }
  const resumed = plan.toFinish.length === 0
  if (dryRun) {
    const would = wouldCalls(plan, p)
    log.info(`push #${cmd.id} wo_post: DRY RUN — would ${would.map((w) => w.call).join(', then ')}${routeNote(plan.toFinish, 'would pick')}`)
    return resultOf(plan, p, { writes: [], resumed, would, before: plan.finishedLotBefore })
  }
  const writes = []
  const timeoutMs = cfg.mo?.postTimeoutMs || null
  const write = writer(fb, log, cmd.id, writes, { timeoutMs, describe: describeAnswer })
  await finishPick(fb, plan, write, log, cmd.id)
  if (pickOnly) return { ...resultOf(plan, p, { writes, resumed, status: statusName(plan.mo.statusId) }), pick_only: true }
  const lot = await fulfill(fb, plan, p, write, timeoutMs)
  if (lot.before.tags.length) log.info(`push #${cmd.id} wo_post: finished lot ${p.finishedLot} already existed (${lot.before.qty} at location ${p.destId}); now ${lot.after.qty}`)
  return resultOf(plan, p, { writes, resumed, status: 'Fulfilled', before: lot.before, after: lot.after })
}

// Runs one claimed wo_post command to the end. Returns the result for fb_push_finish; throws MoRefusal (nothing
// written by this run), MoUnexpected (the existing halt applies) or a read error, which the caller records.
export async function runWoPost(fb, cmd, ctx) {
  if (cmd?.kind !== WO_POST_KIND) throw refuse(`runWoPost: not a ${WO_POST_KIND} command (${cmd?.kind})`)
  return runSteps(fb, cmd, ctx)
}

// For scripts/try-wo-post.mjs only (D2a VERIFY 10, the resume test): every check, then steps E1–E4 — the pick lines
// finished, no fulfill. The bridge never calls this; runWoPost always runs to the end.
export async function runWoPostPickOnly(fb, cmd, ctx) {
  if (cmd?.kind !== WO_POST_KIND) throw refuse(`runWoPostPickOnly: not a ${WO_POST_KIND} command (${cmd?.kind})`)
  return runSteps(fb, cmd, ctx, { pickOnly: true })
}
