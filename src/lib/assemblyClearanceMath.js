// lib/assemblyClearanceMath.js — S17 D3a (D-ASM-65): the words on the Assembly Board's "Machined lots to Fishbowl" list
// (v_fb_clearance_adds rows) and the work order line on a build card (v_assembly_builds_board). Pure (no I/O) so the
// wording is tested (assemblyClearanceMath.test.mjs).

export const CLEARANCE_STATUS_WORDS = { held: 'Held', queued: 'Queued', done: 'Added', failed: 'Failed', manual: 'Added by hand' }
export const clearanceStatusText = (row) => CLEARANCE_STATUS_WORDS[row?.status] ?? (row?.status || '—')

// One of held | failed | queued | done | manual — for the colour.
export const clearanceTone = (row) => (Object.hasOwn(CLEARANCE_STATUS_WORDS, row?.status ?? '') ? row.status : 'queued')

// Held or failed: a person has something to do.
export const needsAttention = (row) => (typeof row?.needs_attention === 'boolean' ? row.needs_attention : ['held', 'failed'].includes(row?.status))

// Why it is held or failed, in the server's words.
export function clearanceReason(row) {
  if (row?.status === 'failed') return row.error || 'The bridge could not add it.'
  if (row?.status === 'held') return row.hold_reason || 'Held for a person.'
  return null
}

// Retry is offered unless the server would refuse it outright (a job carrying more than one finishing lot).
export const canRetry = (row) => needsAttention(row) && row?.hold_code !== 'multi_lot'

// S17 D3a2 (D-ASM-66): the cost order is SkyNet's parts.unit_cost, else Fishbowl's standard cost, else the part's
// Fishbowl average, which the bridge reads at the add. A fishbowl_avg row has no figure until the bridge has sent it.
export const COST_SOURCE_WORDS = { skynet: 'SkyNet', fishbowl_std: 'Fishbowl std', fishbowl_avg: 'Fishbowl average' }
export const costSourceText = (source) => (source ? COST_SOURCE_WORDS[source] ?? source : null)

const hasCost = (v) => v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v))

export function fmtUnitCost(v) {
  if (!hasCost(v)) return '—'
  return `$${Number(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 4 })}`
}

// The cost on a row: "$1.25 (SkyNet)"; a queued fishbowl_avg row, before the bridge has read the average, the source
// alone ("Fishbowl average"); "—" with neither.
export function costText(row) {
  const source = costSourceText(row?.cost_source)
  if (!hasCost(row?.unit_cost)) return source || '—'
  return source ? `${fmtUnitCost(row.unit_cost)} (${source})` : fmtUnitCost(row.unit_cost)
}

// When the row last moved (for the recent list's order and its time stamp).
export const clearanceAt = (row) => row?.done_at || row?.resolved_at || row?.queued_at || row?.created_at || null

const time = (v) => { const t = Date.parse(v ?? ''); return Number.isFinite(t) ? t : 0 }

// { attention, recent }: rows needing attention first (newest first), then the rest by when they last moved, newest first.
export function splitClearanceAdds(rows) {
  const list = Array.isArray(rows) ? rows : []
  const attention = list.filter(needsAttention).sort((a, b) => time(b.created_at) - time(a.created_at))
  const recent = list.filter((r) => !needsAttention(r)).sort((a, b) => time(clearanceAt(b)) - time(clearanceAt(a)))
  return { attention, recent }
}

// app_settings values are jsonb: true or "true".
export const settingOn = (v) => v === true || v === 'true'

// The grey line under an empty list.
export function clearanceEmptyText(rows, enabled) {
  if (Array.isArray(rows) && rows.length) return null
  return settingOn(enabled) ? 'No machined lots added in the last 7 days.' : 'Automatic adds are off.'
}

// A date-only value (YYYY-MM-DD) as M/D, read as written (no time-zone shift); a timestamp in local time.
export function monthDay(v) {
  if (!v) return null
  const m = String(v).match(/^(\d{4})-(\d{2})-(\d{2})$/)
  if (m) return `${Number(m[2])}/${Number(m[3])}`
  const d = new Date(v)
  return Number.isNaN(d.getTime()) ? null : `${d.getMonth() + 1}/${d.getDate()}`
}

// "WO-2612-0001 · due 12/24 · Acme Aero" for a build made from a work order; null otherwise.
export function workOrderLine(build) {
  if (!build?.wo_number) return null
  const due = monthDay(build.wo_due_date)
  return [build.wo_number, due ? `due ${due}` : null, build.wo_customer || null].filter(Boolean).join(' · ')
}
