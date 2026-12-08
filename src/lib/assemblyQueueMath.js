// lib/assemblyQueueMath.js — S17 D4b (D-ASM-68): the Assembly Board's queue (Order Queue requests and production work
// orders in one list), each queue row's component stock, and the "Coming from production" estimates. Pure (no I/O) so
// it is tested (assemblyQueueMath.test.mjs).

// Where a queue row came from: the colour bar, the chip and the legend.
export const QUEUE_SOURCES = {
  order: {
    label: 'Order Queue', color: '#38bdf8',
    legend: 'From the Order Queue — Ashley picked the line to the Assembly location (components on hand)',
  },
  production: {
    label: 'Production', color: '#a78bfa',
    legend: 'From production — a SkyNet work order whose machined components are cleared',
  },
}

export const STOCK_STATUS_LABELS = { short: 'Short', low: 'Low', ok: 'OK' }
export const PIPELINE_FIRST = 15

const num = (v) => (v === null || v === undefined || v === '' ? null : Number(v))
const day = (v) => (v ? String(v).slice(0, 10) : null)

// One list from v_assembly_requests_open rows (one per part) and assembly_queue_production() rows (one per work
// order): by due date, none last; on the same day Order Queue rows first, then by part / work order number.
// → [{ kind: 'order' | 'production', key, part_number, due, qty, row }]; qty is what the row would build.
export function queueRows(requests = [], production = []) {
  const rows = [
    ...(requests || []).map((r) => ({
      kind: 'order', key: `rq:${r.part_number}`, part_number: r.part_number, due: day(r.earliest_due),
      qty: Math.ceil(Number(r.qty_total || 0)), row: r,
    })),
    ...(production || []).map((w) => ({
      kind: 'production', key: `wo:${w.work_order_assembly_id}`, part_number: w.part_number, due: day(w.due_date),
      qty: num(w.build_quantity) ?? num(w.wo_quantity) ?? 0, row: w,
    })),
  ]
  const tie = (r) => (r.kind === 'order' ? `0 ${r.part_number || ''}` : `1 ${r.row.wo_number || ''}`)
  return rows.sort((a, b) => {
    if (a.due !== b.due) {
      if (!a.due) return 1
      if (!b.due) return -1
      return a.due < b.due ? -1 : 1
    }
    return tie(a).localeCompare(tie(b))
  })
}

// "of 600 ordered" when the cleared components make fewer than the work order asks for, and "100 built" once earlier
// builds of the work order have made some (D-ASM-70: a work order can have several builds).
export function orderedNote(w) {
  const build = num(w?.build_quantity)
  const ordered = num(w?.wo_quantity)
  const built = num(w?.already_built) || 0
  const parts = []
  if (build !== null && ordered !== null && build < ordered) parts.push(`of ${ordered.toLocaleString()} ordered`)
  if (built > 0) parts.push(`${built.toLocaleString()} built`)
  return parts.length ? parts.join(' · ') : null
}

// D-ASM-70: a work order whose components are still in production is offered in part — what the cleared batches make
// now. The row says so; its tooltip lists what each component has cleared so far.
export const PARTIAL_LABEL = 'Partial — components still in production'
export function partialTitle(w) {
  const comps = (w?.components_cleared || []).map((c) =>
    `${c.component}: ${Number(c.cleared || 0).toLocaleString()} cleared${c.still_in_production ? ', still in production' : ''}`)
  return ['Build what is cleared now. The rest comes back to the queue as more batches are approved.', ...comps].join('\n')
}

// The queue's part numbers, once each — the one componentStock() call per load.
export function queuePartNumbers(rows = []) {
  return [...new Set((rows || []).map((r) => r.part_number).filter(Boolean))].sort()
}

// assembly_component_stock rows → { [assembly part number]: [components in BOM order] }
export function stockByPart(rows = []) {
  const out = {}
  for (const r of rows || []) (out[r.part_number] ||= []).push(r)
  return out
}

// One component of a queue row. needed = per assembly × the row's quantity. Short when available is below it; Low when
// what is left after it is below the reorder minimum (when one is set); else OK.
export function componentNeed(c, qty) {
  const needed = Number(c?.qty_per || 0) * Number(qty || 0)
  const available = Number(c?.available || 0)
  const min = num(c?.reorder_min)
  const status = available < needed ? 'short' : min !== null && available - needed < min ? 'low' : 'ok'
  return { needed, status }
}

// How many assemblies the available stock can make: the smallest floor(available / per) across the components.
// null when the part has no BOM components.
export function canBuild(components = []) {
  const counts = (components || []).filter((c) => Number(c.qty_per) > 0)
    .map((c) => Math.floor(Number(c.available || 0) / Number(c.qty_per) + 1e-9))
  return counts.length ? Math.max(0, Math.min(...counts)) : null
}

// ── Coming from production ──────────────────────────────────────────────────
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

function toDate(v) {
  if (!v) return null
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(v))
  const d = m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : new Date(v)
  return Number.isNaN(d.getTime()) ? null : d
}

// "Thu Dec 10", local time. A date with no time ("2026-12-10") is that calendar day. null when there is none.
export function estDay(v) {
  const d = toDate(v)
  return d ? `${DAYS[d.getDay()]} ${MONTHS[d.getMonth()]} ${d.getDate()}` : null
}
export const estText = (v) => estDay(v) || 'no estimate yet'

// A component's two estimates (first parts, all parts). Outsourcing is the vendor's return date as it is:
// assembly_production_pipeline() turns that date into midnight in the database's time zone, which shows a day early
// in Florida. Cleared components have none.
export function componentEstimates(c) {
  if (!c || c.stage === 'cleared') return { first: null, ready: null }
  if (c.stage === 'outsourcing') return { first: c.vendor_due || null, ready: c.vendor_due || null }
  return { first: c.est_first || null, ready: c.est_ready || null }
}

// The work order's "assembly could start" (the latest first-parts estimate) and "all components" (the latest all-parts
// estimate), worked out like assembly_production_pipeline() does: none while a component still in production has
// no estimate. Without components, the function's own est_start / est_ready.
export function pipelineEstimates(row) {
  const comps = Array.isArray(row?.components) ? row.components : null
  if (!comps) return { start: row?.est_start || null, ready: row?.est_ready || null }
  const open = comps.filter((c) => c.stage !== 'cleared').map(componentEstimates)
  const latest = (key) => {
    if (!open.length || open.some((e) => !toDate(e[key]))) return null
    return open.map((e) => e[key]).reduce((a, b) => (toDate(b) > toDate(a) ? b : a))
  }
  return { start: latest('first'), ready: latest('ready') }
}

// A component's machine schedule: "Wed Dec 9 – Thu Dec 10", one day when start and end fall on the same day.
export function scheduleText(c) {
  const s = estDay(c?.scheduled_start)
  const e = estDay(c?.scheduled_end)
  if (!s && !e) return null
  if (!s || !e || s === e) return s || e
  return `${s} – ${e}`
}

export const clearedText = (row) => `${Number(row?.components_cleared || 0)}/${Number(row?.components_total || 0)} cleared`

// The note under the heading, from app_settings.assembly_pipeline_finishing_hours (24 when not set, whole hours as the
// function uses it).
export function finishingNote(hours) {
  const n = hours === null || hours === undefined || hours === '' ? NaN : Math.round(Number(hours))
  const h = Number.isFinite(n) ? n : 24
  return `Estimates add ${h} h after machining for finishing and Roger's review`
}
