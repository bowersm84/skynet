// assemblyClearanceMath.test.mjs — the words on the "Machined lots to Fishbowl" list and the build card's work order line
// (S17 D3a, D-ASM-65). Run: node --test src/lib/assemblyClearanceMath.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  clearanceStatusText, clearanceTone, needsAttention, clearanceReason, canRetry, costSourceText, fmtUnitCost, costText,
  splitClearanceAdds, settingOn, clearanceEmptyText, monthDay, workOrderLine, clearanceAt,
} from './assemblyClearanceMath.js'

test('status in words and tone: held, queued, added, failed, added by hand', () => {
  assert.deepEqual(['held', 'queued', 'done', 'failed', 'manual'].map((status) => clearanceStatusText({ status })),
    ['Held', 'Queued', 'Added', 'Failed', 'Added by hand'])
  assert.deepEqual(['held', 'queued', 'done', 'failed', 'manual', 'odd', undefined].map((status) => clearanceTone({ status })),
    ['held', 'queued', 'done', 'failed', 'manual', 'queued', 'queued'])
  assert.equal(clearanceStatusText({ status: 'odd' }), 'odd')
  assert.equal(clearanceStatusText(null), '—')
})

test('attention: the view\'s needs_attention, else held / failed; the reason in the server\'s words', () => {
  assert.equal(needsAttention({ status: 'held' }), true)
  assert.equal(needsAttention({ status: 'failed' }), true)
  assert.equal(needsAttention({ status: 'done' }), false)
  assert.equal(needsAttention({ status: 'done', needs_attention: true }), true)
  assert.equal(clearanceReason({ status: 'failed', error: 'Fishbowl refused the add (400): nope. Nothing was added' }), 'Fishbowl refused the add (400): nope. Nothing was added')
  assert.equal(clearanceReason({ status: 'held', hold_reason: 'No finishing lot (FLN) on this batch.' }), 'No finishing lot (FLN) on this batch.')
  assert.equal(clearanceReason({ status: 'failed' }), 'The bridge could not add it.')
  assert.equal(clearanceReason({ status: 'done' }), null)
})

test('retry is not offered for a job with more than one finishing lot, nor for a row that needs nothing', () => {
  assert.equal(canRetry({ status: 'held', hold_code: 'no_lot' }), true)
  assert.equal(canRetry({ status: 'failed', hold_code: null }), true)
  assert.equal(canRetry({ status: 'held', hold_code: 'multi_lot' }), false)
  assert.equal(canRetry({ status: 'queued' }), false)
})

test('cost and its source', () => {
  assert.equal(costSourceText('skynet'), 'SkyNet')
  assert.equal(costSourceText('fishbowl_std'), 'Fishbowl std')
  assert.equal(costSourceText(null), null)
  assert.equal(fmtUnitCost(1.25), '$1.25')
  assert.equal(fmtUnitCost('0.0375'), '$0.0375')
  assert.equal(fmtUnitCost(12), '$12.00')
  assert.equal(fmtUnitCost(null), '—')
})

test('D-ASM-66: the cost-source words, and a Fishbowl average row shows its figure only once the bridge has sent it', () => {
  assert.deepEqual(['skynet', 'fishbowl_std', 'fishbowl_avg'].map(costSourceText), ['SkyNet', 'Fishbowl std', 'Fishbowl average'])
  assert.equal(costText({ status: 'queued', unit_cost: null, cost_source: 'fishbowl_avg' }), 'Fishbowl average')
  assert.equal(costText({ status: 'done', unit_cost: 0.079681275, cost_source: 'fishbowl_avg' }), '$0.0797 (Fishbowl average)')
  assert.equal(costText({ status: 'done', unit_cost: 0, cost_source: 'fishbowl_avg' }), '$0.00 (Fishbowl average)')
  assert.equal(costText({ status: 'done', unit_cost: 1.25, cost_source: 'skynet' }), '$1.25 (SkyNet)')
  assert.equal(costText({ status: 'queued', unit_cost: '0.0375', cost_source: 'fishbowl_std' }), '$0.0375 (Fishbowl std)')
  assert.equal(costText({ unit_cost: 2, cost_source: null }), '$2.00')
  assert.equal(costText({ unit_cost: null, cost_source: null }), '—')
  assert.equal(costText(null), '—')
})

test('the list: attention rows first (newest first), then the rest by when they last moved', () => {
  const rows = [
    { id: 'a', status: 'done', created_at: '2026-12-01T10:00:00Z', done_at: '2026-12-06T10:00:00Z' },
    { id: 'b', status: 'held', created_at: '2026-12-02T10:00:00Z' },
    { id: 'c', status: 'queued', created_at: '2026-12-05T10:00:00Z', queued_at: '2026-12-05T10:00:00Z' },
    { id: 'd', status: 'failed', created_at: '2026-12-04T10:00:00Z' },
    { id: 'e', status: 'manual', created_at: '2026-11-30T10:00:00Z', resolved_at: '2026-12-07T09:00:00Z' },
  ]
  const { attention, recent } = splitClearanceAdds(rows)
  assert.deepEqual(attention.map((r) => r.id), ['d', 'b'])
  assert.deepEqual(recent.map((r) => r.id), ['e', 'a', 'c'])
  assert.equal(clearanceAt(rows[0]), '2026-12-06T10:00:00Z')
  assert.deepEqual(splitClearanceAdds(null), { attention: [], recent: [] })
})

test('an empty list: "Automatic adds are off." when the switch is off', () => {
  assert.equal(clearanceEmptyText([], false), 'Automatic adds are off.')
  assert.equal(clearanceEmptyText([], 'false'), 'Automatic adds are off.')
  assert.equal(clearanceEmptyText([], undefined), 'Automatic adds are off.')
  assert.equal(clearanceEmptyText([], true), 'No machined lots added in the last 7 days.')
  assert.equal(clearanceEmptyText([{ id: 1 }], false), null)
  assert.equal(settingOn('true'), true)
  assert.equal(settingOn(1), false)
})

test('the build card\'s work order line: number, due M/D read as written, customer', () => {
  assert.equal(workOrderLine({ wo_number: 'WO-2612-0001', wo_due_date: '2026-12-24', wo_customer: 'Acme Aero' }), 'WO-2612-0001 · due 12/24 · Acme Aero')
  assert.equal(workOrderLine({ wo_number: 'WO-2612-0001', wo_due_date: null, wo_customer: 'Acme Aero' }), 'WO-2612-0001 · Acme Aero')
  assert.equal(workOrderLine({ wo_number: 'WO-2612-0001' }), 'WO-2612-0001')
  assert.equal(workOrderLine({ wo_number: null, wo_due_date: '2026-12-24' }), null)
  assert.equal(monthDay('2026-01-01'), '1/1') // no shift to Dec 31 in Florida
  assert.equal(monthDay(null), null)
  assert.equal(monthDay('garbage'), null)
})
