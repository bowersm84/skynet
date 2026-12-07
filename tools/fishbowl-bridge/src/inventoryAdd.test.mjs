// inventoryAdd.test.mjs — the inventory add (kind inventory_add, D-ASM-65) against a fake Fishbowl, no I/O.
// Run: node --test src/inventoryAdd.test.mjs
//
// The fake answers the handler's own SQL (queries.mjs) and the one REST call probes 1 and 2 proved, and applies it the
// way the sandbox did: the lot's tag in the location grows by the quantity, and the note lands in inventorylog.info.
import test from 'node:test'
import assert from 'node:assert/strict'
import { MoRefusal, MoUnexpected } from './mo.mjs'
import { runInventoryAdd, checkAddPayload, noteFor, addTag, costString, NOTE_MAX, LOT_MAX } from './inventoryAdd.mjs'
import { PART, PART_ID, ADD_ID, cfg, cmd, ctx, world, fakeFishbowl, applyAdd } from './inventoryAddFake.mjs'

const writesOf = (fb) => fb.calls.filter((c) => c.method !== 'GET')
const refused = (re) => (e) => e instanceof MoRefusal && !e.halt && re.test(e.message)
const halted = (re) => (e) => e instanceof MoUnexpected && e.halt === true && re.test(e.message)
const lotTag = (w, qty) => w.tags.push({ tagId: 106500, tagNum: '149900', partId: PART_ID, lot: 'FLN-100267', locationId: 3, qty })

// ── 1. A clean add ────────────────────────────────────────────────────────────────────────────────────────────
test('1. a clean add: one POST with the probed body, quantity and cost as strings, the note tagged; on hand 0 → 49', async () => {
  const fb = fakeFishbowl()
  const r = await runInventoryAdd(fb, cmd(), ctx())
  assert.equal(fb.calls.length, 1)
  assert.deepEqual([fb.calls[0].method, fb.calls[0].path, fb.calls[0].timeoutMs], ['POST', `/api/parts/${PART_ID}/inventory/add`, 60000])
  assert.deepEqual(fb.calls[0].body, {
    location: { id: 3 }, quantity: '49', uom: { id: 1 }, unitCost: '1.25',
    note: `SkyNet J-000427 WO-2612-0001 [SkyNet add ${ADD_ID}]`,
    trackingItems: [{ partTracking: { id: 1 }, value: 'FLN-100267' }],
  })
  assert.ok(!Object.hasOwn(fb.calls[0].body, 'rawGoods'))
  assert.deepEqual(
    [r.add_id, r.fb_part_id, r.part_number, r.lot, r.quantity, r.unit_cost, r.location_id, r.location, r.qty_before, r.qty_after, r.already],
    [ADD_ID, PART_ID, PART, 'FLN-100267', 49, 1.25, 3, 'Receiving', 0, 49, false])
  assert.equal(r.tag_id, fb.w.tags[0].tagId)
  assert.equal(r.inventory_log_id, fb.w.log[0].id)
  assert.deepEqual(r.writes, [{ call: `POST /api/parts/${PART_ID}/inventory/add`, status: 200 }])
})

test('1b. onto a tag of the same lot already there: on hand 10 → 59, that tag named', async () => {
  const fb = fakeFishbowl(world((w) => lotTag(w, 10)))
  const r = await runInventoryAdd(fb, cmd(), ctx())
  assert.deepEqual([r.qty_before, r.qty_after, r.tag_id], [10, 59, 106500])
})

test('1c. a cost with more places is sent as given; a quantity given as a string is accepted', async () => {
  const fb = fakeFishbowl()
  await runInventoryAdd(fb, cmd({ unit_cost: 0.0375, quantity: '12' }), ctx())
  assert.deepEqual([fb.calls[0].body.quantity, fb.calls[0].body.unitCost], ['12', '0.0375'])
})

// ── 2. The payload ────────────────────────────────────────────────────────────────────────────────────────────
test('2. payload refusals say what is wrong and touch nothing', async () => {
  const cases = [
    [{ add_id: 'not-a-uuid' }, /add_id "not-a-uuid" is not a uuid/],
    [{ add_id: undefined }, /add_id null is not a uuid/],
    [{ part_number: ' ' }, /part_number is missing/],
    [{ lot: '' }, /lot is missing/],
    [{ lot: 'L'.repeat(LOT_MAX + 1) }, /longer than 256 characters/],
    [{ quantity: 0 }, /quantity 0 is not a whole number above 0/],
    [{ quantity: 1.5 }, /quantity 1\.5 is not a whole number/],
    [{ quantity: 'abc' }, /quantity "abc"/],
    [{ unit_cost: 0 }, /unit_cost 0 is not a number above 0/],
    [{ unit_cost: -1 }, /unit_cost -1/],
    [{ unit_cost: null }, /unit_cost null/],
    [{ location_id: 0 }, /location_id 0 is not a whole number above 0/],
    [{ location_id: 'x' }, /location_id "x"/],
    [{ attempt: 0 }, /attempt 0 is not a whole number of 1 or more/],
  ]
  for (const [over, re] of cases) {
    const fb = fakeFishbowl()
    await assert.rejects(runInventoryAdd(fb, cmd(over), ctx()), refused(re), JSON.stringify(over).slice(0, 60))
    assert.equal(fb.calls.length + fb.queries.length, 0)
  }
  assert.throws(() => checkAddPayload(null), refused(/add_id null/))
})

test('2b. a command of another kind is refused', async () => {
  const fb = fakeFishbowl()
  await assert.rejects(runInventoryAdd(fb, { ...cmd(), kind: 'wo_post' }, ctx()), refused(/not an inventory_add command/))
  assert.equal(fb.calls.length + fb.queries.length, 0)
})

// ── 3. The fence ──────────────────────────────────────────────────────────────────────────────────────────────
test('3. fence refusals: no prefix on the bridge, a payload prefix that differs, a part outside it — nothing read or sent', async () => {
  const cases = [
    [{}, { writePartPrefix: '' }, /FB_WRITE_PART_PREFIX is not set/],
    [{ write_part_prefix: 'SK' }, {}, /payload write_part_prefix "SK" is not this bridge's "SKYTEST-"/],
    [{ part_number: 'SK4C5P' }, {}, /part "SK4C5P" does not start with "SKYTEST-"/],
  ]
  for (const [over, mo, re] of cases) {
    const fb = fakeFishbowl()
    await assert.rejects(runInventoryAdd(fb, cmd(over), ctx({ cfg: cfg(mo) })), refused(re))
    assert.equal(fb.calls.length + fb.queries.length, 0)
  }
})

test('3b. prefix * (payload * too) lets any part through the fence', async () => {
  const fb = fakeFishbowl()
  const r = await runInventoryAdd(fb, cmd({ write_part_prefix: '*' }), ctx({ cfg: cfg({ writePartPrefix: '*' }) }))
  assert.equal(r.qty_after, 49)
})

// ── 4. The version ────────────────────────────────────────────────────────────────────────────────────────────
test('4. version refusals: unknown, below FB_INV_ADD_MIN_VERSION, below the payload min_version', async () => {
  const cases = [
    [ctx({ fishbowlVersion: null }), {}, /version is not known on this bridge; an automatic add needs 26\.11 or later/],
    [ctx({ fishbowlVersion: '25.9' }), {}, /Fishbowl is version 25\.9; an automatic add needs 26\.11 or later \(FB_INV_ADD_MIN_VERSION\)/],
    [ctx({ cfg: cfg({ invAddMinVersion: '27.1' }) }), {}, /needs 27\.1 or later/],
    [ctx(), { min_version: '26.12' }, /SkyNet asks for 26\.12 or later/],
  ]
  for (const [c, over, re] of cases) {
    const fb = fakeFishbowl()
    await assert.rejects(runInventoryAdd(fb, cmd(over), c), refused(re))
    assert.equal(fb.calls.length + fb.queries.length, 0)
  }
})

// ── 5. The part and the location ──────────────────────────────────────────────────────────────────────────────
test('5. part and location refusals, before any write', async () => {
  const cases = [
    [(w) => { delete w.parts[PART] }, /SKYTEST-STUD is not in Fishbowl/],
    [(w) => { w.parts[PART].activeFlag = false }, /SKYTEST-STUD is not active in Fishbowl/],
    [(w) => { w.parts[PART].typeId = 20 }, /not an inventory part in Fishbowl \(type 20\)/],
    [(w) => { w.tracking[PART] = [] }, /SKYTEST-STUD is not lot-tracked in Fishbowl/],
    [(w) => { w.tracking[PART] = [1, 4] }, /tracked by 1, 4 in Fishbowl; an automatic add needs lot number only/],
    [(w) => { w.parts[PART].uomId = 2 }, /unit in Fishbowl is UOM id 2; an automatic add is proven with id 1/],
    [(w) => { delete w.locations[3] }, /location 3 is not in Fishbowl/],
    [(w) => { w.locations[3].activeFlag = false }, /location 3 \(Receiving\) is not active/],
  ]
  for (const [mut, re] of cases) {
    const fb = fakeFishbowl(world(mut))
    await assert.rejects(runInventoryAdd(fb, cmd(), ctx()), refused(re))
    assert.equal(writesOf(fb).length, 0)
  }
})

// ── 6. Already done ───────────────────────────────────────────────────────────────────────────────────────────
test('6. already done: the add tag is in the inventory log → done with already, nothing sent', async () => {
  const fb = fakeFishbowl(world((w) => applyAdd(w, PART_ID, { location: { id: 3 }, quantity: '49', note: `SkyNet J-000427 [SkyNet add ${ADD_ID}]`, trackingItems: [{ value: 'FLN-100267' }] })))
  const r = await runInventoryAdd(fb, cmd({ attempt: 2 }), ctx())
  assert.equal(fb.calls.length, 0)
  assert.deepEqual([r.already, r.inventory_log_id, r.logged_qty, r.qty_before, r.writes], [true, 880000, 49, null, []])
})

test('6b. a retry of an add that went through finds it; the second run sends nothing', async () => {
  const w = world()
  await runInventoryAdd(fakeFishbowl(w), cmd(), ctx())
  const fb = fakeFishbowl(w)
  const r = await runInventoryAdd(fb, cmd({ attempt: 2 }), ctx())
  assert.deepEqual([fb.calls.length, r.already, w.tags[0].qty], [0, true, 49])
})

test('6c. the tag of another add on the same part does not count', async () => {
  const other = '00000000-0000-4000-8000-000000000000'
  const fb = fakeFishbowl(world((w) => applyAdd(w, PART_ID, { location: { id: 3 }, quantity: '5', note: `x ${addTag(other)}`, trackingItems: [{ value: 'FLN-1' }] })))
  const r = await runInventoryAdd(fb, cmd(), ctx())
  assert.deepEqual([fb.calls.length, r.already], [1, false])
})

// ── 7. Dry run ────────────────────────────────────────────────────────────────────────────────────────────────
test('7. dry run: every check, the body it would send, the on hand before; nothing sent', async () => {
  const fb = fakeFishbowl(world((w) => lotTag(w, 7)))
  const r = await runInventoryAdd(fb, cmd(), ctx({ dryRun: true }))
  assert.equal(fb.calls.length, 0)
  assert.deepEqual([r.qty_before, r.qty_after, r.already, r.writes], [7, null, false, []])
  assert.equal(r.would[0].call, `POST /api/parts/${PART_ID}/inventory/add`)
  assert.deepEqual(r.would[0].body.trackingItems, [{ partTracking: { id: 1 }, value: 'FLN-100267' }])
})

// ── 8. What Fishbowl shows afterwards ─────────────────────────────────────────────────────────────────────────
test('8. 2xx but the on hand grew by something else → MoUnexpected (halt), do not add again', async () => {
  const fb = fakeFishbowl(world((w) => { w.answer = (body, x, id) => { applyAdd(x, id, { ...body, quantity: '48' }); return { status: 200, body: '' } } }))
  await assert.rejects(runInventoryAdd(fb, cmd(), ctx()), halted(/went through in Fishbowl but what Fishbowl shows afterwards differs: SKYTEST-STUD lot FLN-100267 at location 3 holds 48; it held 0 before and 49 were added\. Check the part in Fishbowl; do not add this lot again/))
})

test('8b. 2xx and nothing changed → MoUnexpected (halt)', async () => {
  const fb = fakeFishbowl(world((w) => { w.answer = () => ({ status: 200, body: '' }) }))
  await assert.rejects(runInventoryAdd(fb, cmd(), ctx()), halted(/holds 0; it held 0 before and 49 were added/))
})

test('8c. 4xx with nothing changed → failed with Fishbowl\'s message, no halt', async () => {
  const fb = fakeFishbowl(world((w) => { w.answer = () => ({ status: 400, body: { message: 'Location is not valid for this part' } }) }))
  await assert.rejects(runInventoryAdd(fb, cmd(), ctx()),
    refused(/^Fishbowl refused the add of SKYTEST-STUD lot FLN-100267 at location 3 \(400\): Location is not valid for this part\. Nothing was added$/))
  assert.equal(fb.calls.length, 1)
})

test('8d. 4xx but the on hand changed → MoUnexpected (halt)', async () => {
  const fb = fakeFishbowl(world((w) => { w.answer = (body, x, id) => { applyAdd(x, id, body); return { status: 500, body: { message: 'boom' } } } }))
  await assert.rejects(runInventoryAdd(fb, cmd(), ctx()), halted(/Fishbowl answered 500, but SKYTEST-STUD lot FLN-100267 at location 3 now holds 49; it held 0/))
})

test('8e. a timeout with nothing changed → failed, no halt; a retry looks first', async () => {
  const fb = fakeFishbowl(world((w) => { w.answer = () => { throw new Error('timeout after 60000 ms') } }))
  await assert.rejects(runInventoryAdd(fb, cmd(), ctx()),
    refused(/did not answer the add of SKYTEST-STUD lot FLN-100267 at location 3 \(timeout after 60000 ms\) and shows no change, so nothing was added\. A retry first looks for this add in Fishbowl/))
})

test('8f. a timeout but the add went through → MoUnexpected (halt)', async () => {
  const fb = fakeFishbowl(world((w) => { w.answer = (body, x, id) => { applyAdd(x, id, body); throw new Error('socket hang up') } }))
  await assert.rejects(runInventoryAdd(fb, cmd(), ctx()), halted(/Fishbowl did not answer \(socket hang up\), but .* now holds 49; it held 0/))
})

test('8g. the read afterwards fails → MoUnexpected (halt), whatever Fishbowl answered', async () => {
  for (const status of [200, 400]) {
    let sent = false
    const fb = fakeFishbowl(world((w) => {
      w.answer = (body, x, id) => { sent = true; if (status === 200) applyAdd(x, id, body); return { status, body: '' } }
      w.failQuery = (sql) => sent && /FROM tag JOIN trackingtext/.test(sql)
    }))
    await assert.rejects(runInventoryAdd(fb, cmd(), ctx()), halted(/read afterwards failed/))
  }
})

// ── 9. The note ───────────────────────────────────────────────────────────────────────────────────────────────
test('9. a long note is cut to the field, the add tag kept whole; no note → the tag alone', async () => {
  const long = noteFor('SkyNet ' + 'J-000427 WO-2612-0001 '.repeat(10), ADD_ID)
  assert.ok(long.length <= NOTE_MAX, `${long.length}`)
  assert.ok(long.endsWith(` [SkyNet add ${ADD_ID}]`))
  assert.ok(long.startsWith('SkyNet J-000427'))
  assert.equal(noteFor('', ADD_ID), `[SkyNet add ${ADD_ID}]`)
  assert.equal(noteFor(null, ADD_ID), `[SkyNet add ${ADD_ID}]`)
  assert.equal(checkAddPayload({ ...cmd().payload, add_id: ADD_ID.toUpperCase() }).note.endsWith(`[SkyNet add ${ADD_ID}]`), true)
  const fb = fakeFishbowl()
  await runInventoryAdd(fb, cmd({ note: 'x'.repeat(300) }), ctx())
  assert.equal(fb.calls[0].body.note.length, NOTE_MAX)
})

// ── 10. The cost (S17 D3a2, D-ASM-66: a machined lot is never held for cost) ──────────────────────────────────
const AVG = { unit_cost: null, cost_source: 'fishbowl_avg' }
const avgReads = (fb) => fb.queries.filter((s) => /FROM partcost pc/.test(s)).length

test('10. a null cost without cost_source fishbowl_avg is refused; fishbowl_avg with a cost of 0 too — nothing read or sent', async () => {
  const cases = [
    [{ unit_cost: null }, /unit_cost null is not a number above 0 \(it may be left out only when cost_source is fishbowl_avg\)/],
    [{ unit_cost: undefined }, /unit_cost null is not a number above 0 \(it may be left out only/],
    [{ unit_cost: null, cost_source: 'fishbowl_std' }, /left out only when cost_source is fishbowl_avg/],
    [{ unit_cost: null, cost_source: null }, /left out only when cost_source is fishbowl_avg/],
    [{ unit_cost: 0, cost_source: 'fishbowl_avg' }, /unit_cost 0 is not a number above 0$/],
  ]
  for (const [over, re] of cases) {
    const fb = fakeFishbowl()
    await assert.rejects(runInventoryAdd(fb, cmd(over), ctx()), refused(re), JSON.stringify(over))
    assert.equal(fb.calls.length + fb.queries.length, 0)
  }
})

test('10b. fishbowl_avg with an average above 0: the average is read before the write and sent at Fishbowl\'s scale', async () => {
  const fb = fakeFishbowl()
  const r = await runInventoryAdd(fb, cmd(AVG), ctx())
  assert.equal(fb.calls.length, 1)
  assert.equal(fb.calls[0].body.unitCost, '0.079681275')
  assert.ok(fb.queries.findIndex((s) => /FROM partcost pc/.test(s)) >= 0)
  assert.deepEqual([r.unit_cost, r.cost_source, r.fishbowl_avg_cost, r.qty_after], [0.079681275, 'fishbowl_avg', 0.079681275, 49])
  assert.equal(fb.w.partcost[PART_ID].avgCost, 0.079681275) // added at the average, the average stays where it was
  const long = fakeFishbowl(world((w) => { w.partcost[PART_ID].avgCost = 0.12345678912345 }))
  await runInventoryAdd(long, cmd(AVG), ctx())
  assert.equal(long.calls[0].body.unitCost, '0.123456789') // never more places than Fishbowl keeps
})

test('10c. fishbowl_avg with an average of 0, none or no partcost row: "0" is sent', async () => {
  const cases = [
    [(w) => { w.partcost[PART_ID].avgCost = 0 }, 0],
    [(w) => { w.partcost[PART_ID].avgCost = null }, null],
    [(w) => { delete w.partcost[PART_ID] }, null],
  ]
  for (const [mut, avg] of cases) {
    const fb = fakeFishbowl(world(mut))
    const r = await runInventoryAdd(fb, cmd(AVG), ctx())
    assert.equal(fb.calls[0].body.unitCost, '0')
    assert.deepEqual([r.unit_cost, r.cost_source, r.fishbowl_avg_cost, r.qty_after], [0, 'fishbowl_avg', avg, 49])
  }
})

test('10d. a cost above 0 is sent as given and Fishbowl\'s average is not read', async () => {
  for (const source of ['skynet', 'fishbowl_std']) {
    const fb = fakeFishbowl()
    const r = await runInventoryAdd(fb, cmd({ cost_source: source }), ctx())
    assert.deepEqual([fb.calls[0].body.unitCost, r.unit_cost, r.cost_source, r.fishbowl_avg_cost, avgReads(fb)], ['1.25', 1.25, source, null, 0])
  }
  assert.equal(costString(0.0375), '0.0375')
  assert.equal(costString(1.5e-10), '0')
  assert.equal(costString(-2), '0')
})

test('10e. the result carries unit_cost and cost_source when already done: the cost that add was sent at, or null with no layer', async () => {
  const w = world()
  await runInventoryAdd(fakeFishbowl(w), cmd(AVG), ctx())
  const again = await runInventoryAdd(fakeFishbowl(w), cmd({ ...AVG, attempt: 2 }), ctx())
  assert.deepEqual([again.already, again.unit_cost, again.cost_source, again.fishbowl_avg_cost], [true, 0.079681275, 'fishbowl_avg', null])
  const fb = fakeFishbowl(world((x) => applyAdd(x, PART_ID, { location: { id: 3 }, quantity: '49', note: `x [SkyNet add ${ADD_ID}]`, trackingItems: [{ value: 'FLN-100267' }] })))
  const r = await runInventoryAdd(fb, cmd({ attempt: 2 }), ctx())
  assert.deepEqual([r.already, r.unit_cost, r.cost_source, avgReads(fb)], [true, null, 'skynet', 0])
})

test('10f. dry run: the result carries the cost it would send and its source; a fishbowl_avg dry run logs the average', async () => {
  const lines = []
  const log = { info: (m) => lines.push(m), warn: () => {}, error: () => {} }
  const fb = fakeFishbowl()
  const r = await runInventoryAdd(fb, cmd(AVG), ctx({ dryRun: true, log }))
  assert.equal(fb.calls.length, 0)
  assert.deepEqual([r.unit_cost, r.cost_source, r.fishbowl_avg_cost, r.would[0].body.unitCost], [0.079681275, 'fishbowl_avg', 0.079681275, '0.079681275'])
  assert.match(lines.at(-1), /\(cost: Fishbowl average 0\.079681275 → sends 0\.079681275\)$/)
  const none = fakeFishbowl(world((w) => { delete w.partcost[PART_ID] }))
  await runInventoryAdd(none, cmd(AVG), ctx({ dryRun: true, log }))
  assert.match(lines.at(-1), /"unitCost":"0".*\(cost: Fishbowl average none → sends 0\)$/)
  const sky = await runInventoryAdd(fakeFishbowl(), cmd(), ctx({ dryRun: true, log }))
  assert.deepEqual([sky.unit_cost, sky.cost_source, sky.fishbowl_avg_cost], [1.25, 'skynet', null])
  assert.doesNotMatch(lines.at(-1), /Fishbowl average/)
})
