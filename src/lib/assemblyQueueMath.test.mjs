// assemblyQueueMath.test.mjs — the Assembly Board's queue, component stock and "Coming from production" estimates
// (S17 D4b, D-ASM-68). Run: node --test src/lib/assemblyQueueMath.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  queueRows, orderedNote, partialTitle, PARTIAL_LABEL, queuePartNumbers, stockByPart, componentNeed, canBuild, estDay, estText,
  componentEstimates, pipelineEstimates, scheduleText, clearedText, finishingNote, QUEUE_SOURCES,
} from './assemblyQueueMath.js'

test('queue: both sources in one list by due date, none last, Order Queue first on a tie', () => {
  const requests = [
    { part_number: 'B-ASM', earliest_due: '2026-12-12', qty_total: 99.5 },
    { part_number: 'A-ASM', earliest_due: null, qty_total: 10 },
    { part_number: 'C-ASM', earliest_due: '2026-12-10', qty_total: 5 },
  ]
  const production = [
    { work_order_assembly_id: 'w1', wo_number: 'WO-2', part_number: 'C-ASM', due_date: '2026-12-10', build_quantity: 400, wo_quantity: 500 },
    { work_order_assembly_id: 'w2', wo_number: 'WO-1', part_number: 'D-ASM', due_date: '2026-12-09', build_quantity: null, wo_quantity: 50 },
    { work_order_assembly_id: 'w3', wo_number: 'WO-3', part_number: 'E-ASM', due_date: null, build_quantity: 7, wo_quantity: 7 },
  ]
  const rows = queueRows(requests, production)
  assert.deepEqual(rows.map((r) => r.key), ['wo:w2', 'rq:C-ASM', 'wo:w1', 'rq:B-ASM', 'rq:A-ASM', 'wo:w3'])
  assert.deepEqual(rows.map((r) => r.qty), [50, 5, 400, 100, 10, 7])
  assert.deepEqual(rows.map((r) => r.kind), ['production', 'order', 'production', 'order', 'order', 'production'])
  assert.deepEqual(queueRows(null, undefined), [])
  assert.deepEqual(queuePartNumbers(rows), ['A-ASM', 'B-ASM', 'C-ASM', 'D-ASM', 'E-ASM'])
  assert.ok(QUEUE_SOURCES.order.color && QUEUE_SOURCES.production.color)
})

test('queue: "of N ordered" only when the cleared components make fewer', () => {
  assert.equal(orderedNote({ build_quantity: 400, wo_quantity: 1500 }), 'of 1,500 ordered')
  assert.equal(orderedNote({ build_quantity: 500, wo_quantity: 500 }), null)
  assert.equal(orderedNote({ build_quantity: null, wo_quantity: 500 }), null)
  // D-ASM-70: what earlier builds of the work order made
  assert.equal(orderedNote({ build_quantity: 50, wo_quantity: 150, already_built: 100 }), 'of 150 ordered · 100 built')
  assert.equal(orderedNote({ build_quantity: 50, wo_quantity: 50, already_built: 0 }), null)
})

test('queue: a partial work order says what each component has cleared (D-ASM-70)', () => {
  const t = partialTitle({ components_cleared: [
    { component: 'SKYTEST-STUD', cleared: 1030, per: 1, still_in_production: true },
    { component: 'SKYTEST-CUP', cleared: 2000, per: 1, still_in_production: false },
  ] })
  assert.equal(t.split('\n').length, 3)
  assert.ok(t.includes('SKYTEST-STUD: 1,030 cleared, still in production'))
  assert.ok(t.includes('SKYTEST-CUP: 2,000 cleared') && !t.includes('SKYTEST-CUP: 2,000 cleared,'))
  assert.equal(partialTitle(null).split('\n').length, 1)
  assert.ok(PARTIAL_LABEL.startsWith('Partial'))
})

test('component stock: needed, Short / Low / OK, can build', () => {
  const rows = [
    { part_number: 'SKYTEST-STUD-ASSEMBLY', component_part_number: 'SKYTEST-STUD', qty_per: 1, available: 30, reorder_min: null },
    { part_number: 'SKYTEST-STUD-ASSEMBLY', component_part_number: 'SKYTEST-SPRING', qty_per: 2, available: 100, reorder_min: 50 },
    { part_number: 'SKYTEST-STUD-ASSEMBLY', component_part_number: 'SKYTEST-WASHER', qty_per: 1, available: 500, reorder_min: 100 },
    { part_number: 'OTHER', component_part_number: 'X', qty_per: 4, available: 3, reorder_min: null },
  ]
  const by = stockByPart(rows)
  assert.deepEqual(Object.keys(by), ['SKYTEST-STUD-ASSEMBLY', 'OTHER'])
  const [stud, spring, washer] = by['SKYTEST-STUD-ASSEMBLY']
  assert.deepEqual(componentNeed(stud, 40), { needed: 40, status: 'short' })      // 30 < 40
  assert.deepEqual(componentNeed(spring, 40), { needed: 80, status: 'low' })      // 100 - 80 = 20 < 50
  assert.deepEqual(componentNeed(washer, 40), { needed: 40, status: 'ok' })       // 460 left, over 100
  assert.deepEqual(componentNeed(stud, 30), { needed: 30, status: 'ok' })         // no reorder minimum
  assert.equal(canBuild(by['SKYTEST-STUD-ASSEMBLY']), 30)                         // min(30, 50, 500)
  assert.equal(canBuild(by.OTHER), 0)
  assert.equal(canBuild([]), null)
  assert.equal(canBuild([{ qty_per: 0.1, available: 0.3 }]), 3)                   // no float shortfall
})

test('estimates: dates as "Thu Dec 10"; a date with no time is that day', () => {
  assert.equal(estDay('2026-12-10'), 'Thu Dec 10')
  assert.equal(estDay(new Date(2026, 11, 9, 23, 30).toISOString()), 'Wed Dec 9')
  assert.equal(estDay(null), null)
  assert.equal(estDay('not a date'), null)
  assert.equal(estText(null), 'no estimate yet')
  assert.equal(scheduleText({ scheduled_start: new Date(2026, 11, 9, 7).toISOString(), scheduled_end: new Date(2026, 11, 10, 15).toISOString() }), 'Wed Dec 9 – Thu Dec 10')
  assert.equal(scheduleText({ scheduled_start: new Date(2026, 11, 9, 7).toISOString(), scheduled_end: new Date(2026, 11, 9, 15).toISOString() }), 'Wed Dec 9')
  assert.equal(scheduleText({}), null)
  assert.equal(clearedText({ components_cleared: 1, components_total: 3 }), '1/3 cleared')
})

test('estimates: outsourcing uses the vendor date as it is; the work order takes the latest, none while one is missing', () => {
  const machining = { stage: 'machining', est_first: new Date(2026, 11, 9, 12).toISOString(), est_ready: new Date(2026, 11, 11, 12).toISOString() }
  const vendor = { stage: 'outsourcing', vendor_due: '2026-12-14', est_first: '2026-12-14T00:00:00+00:00', est_ready: '2026-12-14T00:00:00+00:00' }
  const cleared = { stage: 'cleared', est_first: null, est_ready: null, cleared_qty: 500 }
  assert.deepEqual(componentEstimates(vendor), { first: '2026-12-14', ready: '2026-12-14' })
  assert.deepEqual(componentEstimates(cleared), { first: null, ready: null })
  const both = pipelineEstimates({ components: [machining, vendor, cleared] })
  assert.equal(estDay(both.start), 'Mon Dec 14')
  assert.equal(estDay(both.ready), 'Mon Dec 14')
  const one = pipelineEstimates({ components: [machining, cleared] })
  assert.equal(estDay(one.start), 'Wed Dec 9')
  assert.equal(estDay(one.ready), 'Fri Dec 11')
  // a component not scheduled yet: no estimate for the work order
  assert.deepEqual(pipelineEstimates({ components: [machining, { stage: 'not_scheduled' }] }), { start: null, ready: null })
  // outsourcing not sent yet (no return date): none either
  assert.deepEqual(pipelineEstimates({ components: [{ stage: 'outsourcing', vendor_due: null }] }), { start: null, ready: null })
  // no components array: the function's own values
  assert.deepEqual(pipelineEstimates({ est_start: 'a', est_ready: 'b' }), { start: 'a', ready: 'b' })
})

test('finishing note reads the setting', () => {
  assert.equal(finishingNote(24), "Estimates add 24 h after machining for finishing and Roger's review")
  assert.equal(finishingNote('36'), "Estimates add 36 h after machining for finishing and Roger's review")
  assert.equal(finishingNote(undefined), "Estimates add 24 h after machining for finishing and Roger's review")
  assert.equal(finishingNote('x'), "Estimates add 24 h after machining for finishing and Roger's review")
})
