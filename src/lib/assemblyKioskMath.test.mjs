// Unit test for src/lib/assemblyKioskMath.js — S17 Batch C, D-ASM-40.
// Run: node --test src/lib/assemblyKioskMath.test.mjs

import test from 'node:test'
import assert from 'node:assert/strict'
import {
  sortBuilds, splitBoard, waveLabel, sortLots, togglePick, coverage, lotsPayload,
  pendingSignoffs, inspectorStep, isNewLotSet, newLotSetText, formatMinutes, isAssemblyOperator, appendKey,
  tvColumns, pulledLotsByComponent, signerRule, crewEntry, crewOnNow, othersOnNow, operatorLabel, noteSuggestions,
} from './assemblyKioskMath.js'

test('TV: every build in exactly one column; running wins over late; done only today', () => {
  const now = new Date(2026, 10, 10, 14, 0)
  const rows = [
    { build_number: 'R1', status: 'in_progress', open_sessions: 1, late: true, assigned_name: 'B' },
    { build_number: 'R2', status: 'in_progress', open_sessions: 2, late: false, assigned_name: 'A' },
    { build_number: 'P1', status: 'in_progress', open_sessions: 0, late: false, earliest_due: '2026-11-20' },
    { build_number: 'L1', status: 'paused', open_sessions: 0, late: true, earliest_due: '2026-11-05' },
    { build_number: 'L2', status: 'assigned', open_sessions: 0, late: true, earliest_due: '2026-11-01' },
    { build_number: 'W1', status: 'requested', open_sessions: 0, late: false, earliest_due: null },
    { build_number: 'W2', status: 'assigned', open_sessions: 0, late: false, earliest_due: '2026-11-12' },
    { build_number: 'D1', status: 'complete', completed_at: new Date(2026, 10, 10, 9, 0).toISOString() },
    { build_number: 'D2', status: 'released', completed_at: new Date(2026, 10, 9, 16, 0).toISOString() },
  ]
  const c = tvColumns(rows, now)
  assert.deepEqual(c.running.map((r) => r.build_number), ['R2', 'R1'])
  assert.deepEqual(c.late.map((r) => r.build_number), ['L2', 'L1'])
  assert.deepEqual(c.waiting.map((r) => r.build_number), ['W2', 'P1', 'W1'])
  assert.deepEqual(c.doneToday.map((r) => r.build_number), ['D1'])
})

test('board: most urgent first, mine vs open, nobody else\'s', () => {
  const builds = [
    { build_number: 'AB-3', priority: 'normal', earliest_due: '2026-12-31', assigned_to: 'me' },
    { build_number: 'AB-1', priority: 'normal', earliest_due: null, assigned_to: 'me' },
    { build_number: 'AB-2', priority: 'critical', earliest_due: null, assigned_to: null },
    { build_number: 'AB-4', priority: 'high', earliest_due: '2026-11-20', assigned_to: 'someone-else' },
    { build_number: 'AB-5', priority: 'normal', earliest_due: '2026-11-15', assigned_to: 'me' },
  ]
  assert.deepEqual(sortBuilds(builds).map((b) => b.build_number), ['AB-2', 'AB-4', 'AB-5', 'AB-3', 'AB-1'])
  const { mine, running, open } = splitBoard(builds, 'me')
  assert.deepEqual(mine.map((b) => b.build_number), ['AB-5', 'AB-3', 'AB-1'])
  assert.deepEqual(running, [])
  assert.deepEqual(open.map((b) => b.build_number), ['AB-2'])
})

test('D-ASM-67 board: mine = assigned to me or in the crew; running = someone else\'s started build; open = not started, unassigned', () => {
  const crewMe = [{ profile_id: 'other', operator_no: 1, on_now: true }, { profile_id: 'me', operator_no: 2, on_now: false }]
  const builds = [
    { build_number: 'AB-10', assigned_to: 'other', lots_pulled: true, crew: crewMe },              // I was on it → mine
    { build_number: 'AB-11', assigned_to: 'other', lots_pulled: true, crew: [{ profile_id: 'other', on_now: true }] }, // running
    { build_number: 'AB-12', assigned_to: 'other', lots_pulled: true, crew: [{ profile_id: 'other', on_now: false }] }, // paused: running list too
    { build_number: 'AB-13', assigned_to: null, lots_pulled: false, crew: [] },                    // open
    { build_number: 'AB-14', assigned_to: 'other', lots_pulled: false, crew: [] },                 // someone else's, not started: hidden
    { build_number: 'AB-15', assigned_to: 'me', lots_pulled: false, crew: null },                  // assigned to me
  ]
  const { mine, running, open } = splitBoard(builds, 'me')
  assert.deepEqual(mine.map((b) => b.build_number), ['AB-10', 'AB-15'])
  assert.deepEqual(running.map((b) => b.build_number), ['AB-11', 'AB-12'])
  assert.deepEqual(open.map((b) => b.build_number), ['AB-13'])
})

test('D-ASM-67 crew: my entry, who is on now, the others on now, the operator label', () => {
  const crew = [
    { profile_id: 'a', operator_no: 1, name: 'Ashley', on_now: true, task_note: 'inserts' },
    { profile_id: 'me', operator_no: 2, name: 'Shannon', on_now: true, task_note: '  pressing pins ' },
    { profile_id: 'c', operator_no: 3, name: 'Carl', on_now: false, task_note: null },
  ]
  assert.equal(crewEntry(crew, 'me').operator_no, 2)
  assert.equal(crewEntry(crew, 'nobody'), null)
  assert.equal(crewEntry(null, 'me'), null)
  assert.deepEqual(crewOnNow(crew).map((c) => c.profile_id), ['a', 'me'])
  assert.deepEqual(othersOnNow(crew, 'me').map((c) => c.profile_id), ['a'])
  assert.deepEqual(othersOnNow(crew, 'a').map((c) => c.profile_id), ['me'])
  assert.deepEqual(othersOnNow([{ profile_id: 'me', on_now: true }], 'me'), [])
  assert.deepEqual(crewOnNow(undefined), [])
  assert.equal(operatorLabel(crew[1]), 'Operator 2 · Shannon — pressing pins')
  assert.equal(operatorLabel(crew[2]), 'Operator 3 · Carl')
  assert.equal(operatorLabel(null), '')
})

test('D-ASM-67 note suggestions: distinct, those on now first, then the latest joiner first, at most 6', () => {
  const crew = [
    { profile_id: 'a', operator_no: 1, on_now: false, task_note: 'Inserts' },
    { profile_id: 'b', operator_no: 2, on_now: true, task_note: 'cap and clip' },
    { profile_id: 'c', operator_no: 3, on_now: false, task_note: 'test' },
    { profile_id: 'd', operator_no: 4, on_now: true, task_note: 'inserts ' },
    { profile_id: 'e', operator_no: 5, on_now: false, task_note: '' },
  ]
  assert.deepEqual(noteSuggestions(crew), ['inserts', 'cap and clip', 'test'])
  const many = Array.from({ length: 9 }, (_, i) => ({ profile_id: `p${i}`, operator_no: i + 1, on_now: false, task_note: `step ${i + 1}` }))
  assert.deepEqual(noteSuggestions(many), ['step 9', 'step 8', 'step 7', 'step 6', 'step 5', 'step 4'])
  assert.deepEqual(noteSuggestions(null), [])
})

test('wave labels only for program builds', () => {
  assert.equal(waveLabel({ build_kind: 'program', wave_current: 1 }), 'Wave 1 of 2 — insert nylon')
  assert.equal(waveLabel({ build_kind: 'program', wave_current: 2 }), 'Wave 2 of 2 — final assembly')
  assert.equal(waveLabel({ build_kind: 'order', wave_current: 1 }), null)
})

test('lots: oldest received first, undated last', () => {
  const lots = [{ lot: 'C', received: null }, { lot: 'B', received: '2026-10-02' }, { lot: 'A', received: '2026-09-01' }]
  assert.deepEqual(sortLots(lots).map((l) => l.lot), ['A', 'B', 'C'])
})

test('D-ASM-65: lots from this build\'s own work order come first, then oldest received first', () => {
  const lots = [
    { lot: 'OLD', received: '2026-09-01', this_order: false },
    { lot: 'FLN-2', received: '2026-12-07', this_order: true },
    { lot: 'NODATE', received: null },
    { lot: 'FLN-1', received: '2026-12-06', this_order: true },
    { lot: 'MID', received: '2026-10-02' },
  ]
  assert.deepEqual(sortLots(lots).map((l) => l.lot), ['FLN-1', 'FLN-2', 'OLD', 'MID', 'NODATE'])
  assert.deepEqual(sortLots(null), [])
})

test('a tap takes the smaller of what is still needed and what the tile holds; a second tap puts it back', () => {
  const comp = { component_part_number: 'SPRING', qty_needed: 450 }
  let picks = {}
  picks = togglePick(picks, 'SPRING', { tag_id: 1, lot: 'L1', qty: 349 }, 450)
  assert.deepEqual(coverage(picks, comp), { picked: 349, needed: 450, short: 101 })
  picks = togglePick(picks, 'SPRING', { tag_id: 2, lot: 'L2', qty: 500 }, 450)
  assert.deepEqual(picks.SPRING.map((p) => p.qty), [349, 101])
  assert.equal(coverage(picks, comp).short, 0)
  // untap the first: it goes back, the second keeps its 101
  picks = togglePick(picks, 'SPRING', { tag_id: 1, lot: 'L1', qty: 349 }, 450)
  assert.deepEqual(picks.SPRING, [{ tag_id: 2, lot: 'L2', qty: 101 }])
})

test('lot taps (D-ASM-68): another lot on a covered component moves the pick; untap; short adds', () => {
  const comp = { component_part_number: 'SPRING', qty_needed: 450 }
  const other = { BODY: [{ tag_id: 9, lot: 'B5', qty: 450 }] }
  // covered by one lot; tapping another replaces it (the other component is left alone)
  let picks = togglePick(other, 'SPRING', { tag_id: 1, lot: 'L1', qty: 500 }, 450)
  assert.deepEqual(picks.SPRING, [{ tag_id: 1, lot: 'L1', qty: 450 }])
  picks = togglePick(picks, 'SPRING', { tag_id: 2, lot: 'L2', qty: 600 }, 450)
  assert.deepEqual(picks.SPRING, [{ tag_id: 2, lot: 'L2', qty: 450 }])
  assert.deepEqual(picks.BODY, other.BODY)
  assert.equal(coverage(picks, comp).short, 0)
  // tapping the picked lot again un-picks it
  picks = togglePick(picks, 'SPRING', { tag_id: 2, lot: 'L2', qty: 600 }, 450)
  assert.deepEqual(picks.SPRING, [])
  assert.deepEqual(coverage(picks, comp), { picked: 0, needed: 450, short: 450 })
  // short: a tap adds, and a second lot adds the rest
  picks = togglePick(picks, 'SPRING', { tag_id: 3, lot: 'L3', qty: 300 }, 450)
  picks = togglePick(picks, 'SPRING', { tag_id: 4, lot: 'L4', qty: 300 }, 450)
  assert.deepEqual(picks.SPRING.map((p) => [p.lot, p.qty]), [['L3', 300], ['L4', 150]])
  // covered by two lots; a lot too small replaces both and the component is short again
  picks = togglePick(picks, 'SPRING', { tag_id: 5, lot: 'L5', qty: 50 }, 450)
  assert.deepEqual(picks.SPRING, [{ tag_id: 5, lot: 'L5', qty: 50 }])
  assert.deepEqual(coverage(picks, comp), { picked: 50, needed: 450, short: 400 })
  // a lot with nothing on it changes nothing
  const same = togglePick(picks, 'SPRING', { tag_id: 6, lot: 'L6', qty: 0 }, 450)
  assert.equal(same, picks)
})

test('start payload: one entry per part and lot, tags of the same lot summed', () => {
  const picks = {
    SPRING: [{ tag_id: 7, lot: 'L1', qty: 200 }, { tag_id: 8, lot: 'L1', qty: 100 }],
    BODY: [{ tag_id: 9, lot: 'B5', qty: 300 }],
  }
  assert.deepEqual(lotsPayload(picks), [
    { part: 'SPRING', lot: 'L1', tag_id: 7, qty: 300 },
    { part: 'BODY', lot: 'B5', tag_id: 9, qty: 300 },
  ])
})

test('sign-offs: release is Jody\'s; the inspectors\' PINs at closeout for an inspect step taking PINs, not yet passed', () => {
  const steps = [
    { step_id: 'a', type: 'pull', pins: 0 },
    { step_id: 'b', type: 'pull_check', pins: 2, signed: true, result: 'pass' },
    { step_id: 'c', type: 'pressure_test', pins: 2, signed: true, result: 'fail' },
    { step_id: 'd', type: 'inspect', pins: 2, signed: false },
    { step_id: 'e', type: 'release', pins: 1, signed: false },
  ]
  assert.deepEqual(pendingSignoffs(steps).map((s) => s.step_id), ['c', 'd'])
  assert.equal(inspectorStep(steps).step_id, 'd')
  assert.equal(inspectorStep([{ type: 'inspect', pins: 1, signed: false }]).type, 'inspect') // a 1 left over still asks
  assert.equal(inspectorStep([{ type: 'inspect', pins: 0, signed: false }]), null)
  assert.equal(inspectorStep([{ type: 'inspect', pins: 2, signed: true, result: 'pass' }]), null)
  assert.equal(inspectorStep([{ type: 'inspect', pins: 2, signed: true, result: 'fail' }]).type, 'inspect')
})

test('NEW_LOT_SET is recognised and its sentence kept', () => {
  const msg = 'NEW_LOT_SET: this combination of lots is new for SK2003-42A — a second person must check the pull'
  assert.equal(isNewLotSet(msg), true)
  assert.equal(newLotSetText(msg), 'this combination of lots is new for SK2003-42A — a second person must check the pull')
  assert.equal(isNewLotSet('Lot 123 of X has 5 on hand, 10 pulled'), false)
})

test('minutes, operator gate, number pad', () => {
  assert.equal(formatMinutes(0), '0 min')
  assert.equal(formatMinutes(75.4), '1 h 15 min')
  assert.equal(formatMinutes(120), '2 h')
  assert.equal(isAssemblyOperator({ role: 'machinist', roles: ['assembly'] }), true)
  assert.equal(isAssemblyOperator({ role: 'admin', roles: [] }), true)
  assert.equal(isAssemblyOperator({ role: 'finishing', roles: [] }), false)
  assert.equal(appendKey('', '0'), '0')
  assert.equal(appendKey('0', '5'), '5')
  assert.equal(appendKey('12', '.', { decimal: true }), '12.')
  assert.equal(appendKey('12.', '.', { decimal: true }), '12.')
  assert.equal(appendKey('12', '.'), '12')
  assert.equal(appendKey('', '.', { decimal: true }), '0.')
  assert.equal(appendKey('1234567', '8'), '1234567')
})

test('D-ASM-58: pulled lots grouped by component in BOM order, lots merged and sorted', () => {
  const components = [
    { component_part_number: 'SKYTEST-STUD', part_description: 'Stud' },
    { component_part_number: 'SKYTEST-SPRING', part_description: 'Spring' },
    { component_part_number: 'SKYTEST-CUP', part_description: 'Cup' },
  ]
  const rows = [
    { part: 'SKYTEST-CUP', lot: '100583', qty: 4 },
    { part: 'SKYTEST-STUD', lot: '100452', qty: 4 },
    { part: 'SKYTEST-STUD', lot: '100236', qty: 5 },
    { part: 'SKYTEST-STUD', lot: '100236', qty: 1 },
    { part: 'OFF-BOM', lot: '1', qty: 2 },
  ]
  assert.deepEqual(pulledLotsByComponent(rows, components), [
    { part: 'SKYTEST-STUD', description: 'Stud', lots: [{ lot: '100236', qty: 6 }, { lot: '100452', qty: 4 }], total: 10 },
    { part: 'SKYTEST-CUP', description: 'Cup', lots: [{ lot: '100583', qty: 4 }], total: 4 },
    { part: 'OFF-BOM', description: '', lots: [{ lot: '1', qty: 2 }], total: 2 },
  ])
  assert.deepEqual(pulledLotsByComponent(null, components), [])
})

test('D-ASM-67: every check is signed by two different people; no not-the-assembler wording', () => {
  assert.equal(signerRule(), 'Two different people')
  assert.equal(signerRule(1, 'puller'), 'Two different people')
})
