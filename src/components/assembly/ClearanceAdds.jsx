import { useState, useEffect, useCallback } from 'react'
import { Loader2, X, RotateCcw, Hand } from 'lucide-react'
import { listClearanceAdds, retryClearanceAdd, markClearanceAddManual } from '../../lib/assembly'
import {
  splitClearanceAdds, clearanceStatusText, clearanceTone, clearanceReason, canRetry, costSourceText, fmtUnitCost,
  clearanceEmptyText, clearanceAt,
} from '../../lib/assemblyClearanceMath'
import { hasRole, isReadOnlyRole } from '../../lib/roles'
import { formatDateTime } from '../../lib/fishbowl'

// ClearanceAdds — S17 D3a (D-ASM-65). The Assembly Board's "Machined lots to Fishbowl": when Roger clears a machined lot,
// SkyNet asks the bridge to add it to Fishbowl inventory (its finishing lot, his good count, Receiving). Rows that need a
// person come first — held (SkyNet could not send it) or failed (the bridge could not add it) — with the reason, Retry
// and "Added by hand"; then the last 7 days of queued, added and hand-added rows. Nothing retries by itself. Rows come
// from v_fb_clearance_adds and the list polls every 12 s like PostCards. Actions are server-gated to admin /
// compliance / assembly; read-only roles see the list.
const POLL_MS = 12000

const TONE = {
  held: 'bg-amber-900/40 text-amber-200 border-amber-700',
  failed: 'bg-red-900/40 text-red-300 border-red-800',
  queued: 'bg-indigo-900/40 text-indigo-200 border-indigo-800',
  done: 'bg-green-900/40 text-green-300 border-green-800',
  manual: 'bg-gray-800 text-gray-300 border-gray-600',
}
const fmtQty = (v) => (v === null || v === undefined ? '—' : Number(v).toLocaleString())
const btn = 'px-2.5 py-1 rounded text-xs border transition-colors disabled:opacity-50 inline-flex items-center gap-1'

function canActOnAdds(profile) {
  return hasRole(profile, 'admin', 'compliance', 'assembly') && !isReadOnlyRole(profile?.role) && profile?.kiosk_only !== true
}

function StatusChip({ row }) {
  return <span className={`inline-flex items-center px-2 py-0.5 rounded text-xs border whitespace-nowrap ${TONE[clearanceTone(row)]}`}>{clearanceStatusText(row)}</span>
}

// Job · WO · part · lot × quantity
function What({ row }) {
  return (
    <>
      <span className="font-mono text-white">{row.job_number || '—'}</span>
      {row.wo_number && <span className="font-mono text-gray-400">{row.wo_number}</span>}
      <span className="font-mono text-gray-200">{row.part_number}</span>
      <span className="font-mono text-cyan-300">{row.lot_number ? `lot ${row.lot_number}` : 'no lot'}</span>
      <span className="text-gray-500 text-xs">× {fmtQty(row.quantity)}</span>
    </>
  )
}

function ManualDialog({ row, busy, onClose, onSave }) {
  const [note, setNote] = useState('')
  return (
    <div className="fixed inset-0 bg-black/60 z-50 flex items-center justify-center p-4" onMouseDown={onClose}>
      <div className="bg-gray-900 border border-gray-700 rounded-lg shadow-xl w-full max-w-md" onMouseDown={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between px-4 py-3 border-b border-gray-800">
          <h3 className="text-white font-semibold">Added by hand — {row.part_number}{row.lot_number ? ` lot ${row.lot_number}` : ''}</h3>
          <button onClick={onClose} className="text-gray-500 hover:text-white"><X size={16} /></button>
        </div>
        <div className="p-4 space-y-3">
          <p className="text-xs text-gray-400">Use this when the lot was added in Fishbowl by hand. SkyNet stops asking the bridge for it.</p>
          <label className="block text-xs text-gray-400">Note (required)
            <textarea autoFocus value={note} onChange={(e) => setNote(e.target.value)} rows={2}
              placeholder="what was added in Fishbowl — lot and quantity"
              className="w-full mt-1 px-3 py-2 bg-gray-800 border border-gray-700 rounded text-white text-sm focus:outline-none focus:border-skynet-accent" />
          </label>
          <div className="flex justify-end gap-2 pt-1">
            <button onClick={onClose} className="px-3 py-1.5 text-xs text-gray-400 hover:text-white">Close</button>
            <button disabled={busy || !note.trim()} onClick={() => onSave(note.trim())}
              className="px-3 py-1.5 rounded text-xs bg-purple-600 hover:bg-purple-500 text-white disabled:opacity-50 inline-flex items-center gap-1">
              {busy && <Loader2 size={12} className="animate-spin" />} Mark added by hand
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}

export default function ClearanceAdds({ profile, enabled }) {
  const canAct = canActOnAdds(profile)
  const [rows, setRows] = useState(null)
  const [error, setError] = useState(null)
  const [status, setStatus] = useState(null)
  const [busyId, setBusyId] = useState(null)
  const [manualFor, setManualFor] = useState(null)

  const load = useCallback(async () => {
    try {
      setRows(await listClearanceAdds({ days: 7 }))
      setError(null)
    } catch (e) {
      setError(e?.message || String(e))
    }
  }, [])

  useEffect(() => {
    load()
    const t = setInterval(() => { if (!document.hidden) load() }, POLL_MS)
    return () => clearInterval(t)
  }, [load])

  const label = (r) => `${r.part_number}${r.lot_number ? ` lot ${r.lot_number}` : ''}`
  const retry = async (r) => {
    setBusyId(r.id)
    try {
      const res = await retryClearanceAdd(r.id)
      setStatus(res?.status === 'held'
        ? { type: 'warn', message: `${label(r)} is still held: ${res.hold_reason || 'no reason given'}` }
        : { type: 'success', message: `${label(r)}: queued for the bridge again.` })
      await load()
    } catch (e) {
      setStatus({ type: 'error', message: e?.message || String(e) })
    } finally {
      setBusyId(null)
    }
  }
  const markManual = async (r, note) => {
    setBusyId(r.id)
    try {
      await markClearanceAddManual(r.id, note)
      setStatus({ type: 'success', message: `${label(r)} marked added by hand.` })
      setManualFor(null)
      await load()
    } catch (e) {
      setStatus({ type: 'error', message: e?.message || String(e) })
    } finally {
      setBusyId(null)
    }
  }

  const { attention, recent } = splitClearanceAdds(rows)
  const empty = rows === null ? null : clearanceEmptyText(rows, enabled)
  const bannerStyle = {
    success: 'bg-green-900/40 text-green-300 border border-green-800',
    warn: 'bg-amber-900/40 text-amber-200 border border-amber-700',
    error: 'bg-red-900/40 text-red-300 border border-red-800',
  }

  return (
    <section className="bg-gray-900 rounded-lg border border-gray-800">
      <div className="px-4 py-3 border-b border-gray-800 flex items-center gap-2">
        <h3 className="text-white font-semibold">Machined lots to Fishbowl</h3>
        {attention.length > 0 && <span className="text-xs text-amber-300">{attention.length} need{attention.length === 1 ? 's' : ''} a person</span>}
        <span className="text-xs text-gray-500 ml-auto">Added to Fishbowl when Roger clears them — finishing lot, good count, Receiving</span>
      </div>
      {status && (
        <div className="p-2">
          <div className={`p-3 rounded text-sm flex justify-between items-center ${bannerStyle[status.type]}`}>
            <span>{status.message}</span>
            <button onClick={() => setStatus(null)}><X size={14} /></button>
          </div>
        </div>
      )}
      {rows === null ? (
        error
          ? <div className="px-4 py-4 text-sm text-red-300">Could not load the Fishbowl adds: {error}</div>
          : <div className="px-4 py-4 text-sm text-gray-400 flex items-center gap-2"><Loader2 size={14} className="animate-spin" /> Loading…</div>
      ) : (
        <>
          {error && <div className="px-4 pt-2 text-xs text-amber-300">Last refresh failed: {error}</div>}
          {empty && <div className="px-4 py-4 text-sm text-gray-500">{empty}</div>}
          {attention.length > 0 && (
            <div className="divide-y divide-gray-800">
              {attention.map((r) => (
                <div key={r.id} className="px-4 py-2 text-sm space-y-1">
                  <div className="flex items-center gap-3 flex-wrap">
                    <StatusChip row={r} />
                    <What row={r} />
                    {canAct && (
                      <span className="ml-auto flex gap-1">
                        {canRetry(r) && (
                          <button disabled={busyId === r.id} onClick={() => retry(r)} className={`${btn} bg-gray-800 border-gray-700 text-gray-200 hover:text-white`}>
                            {busyId === r.id ? <Loader2 size={12} className="animate-spin" /> : <RotateCcw size={12} />} Retry
                          </button>
                        )}
                        <button disabled={busyId === r.id} onClick={() => setManualFor(r)} className={`${btn} bg-gray-900 border-gray-800 text-gray-300 hover:text-white`}>
                          <Hand size={12} /> Added by hand
                        </button>
                      </span>
                    )}
                  </div>
                  <div className={`text-xs ${r.status === 'failed' ? 'text-red-300' : 'text-amber-200'}`}>{clearanceReason(r)}</div>
                </div>
              ))}
            </div>
          )}
          {recent.length > 0 && (
            <div className={`divide-y divide-gray-800 ${attention.length ? 'border-t border-gray-800' : ''}`}>
              {recent.map((r) => (
                <div key={r.id} className="px-4 py-1.5 flex items-center gap-3 flex-wrap text-xs">
                  <StatusChip row={r} />
                  <What row={r} />
                  <span className="text-gray-400">{fmtUnitCost(r.unit_cost)}{costSourceText(r.cost_source) ? ` (${costSourceText(r.cost_source)})` : ''}</span>
                  {r.in_fishbowl && <span className="text-green-400">in Fishbowl</span>}
                  {r.status === 'manual' && r.resolved_note && <span className="text-gray-500 truncate max-w-[280px]" title={r.resolved_note}>{r.resolved_note}</span>}
                  <span className="ml-auto text-gray-600">{clearanceAt(r) ? formatDateTime(clearanceAt(r)) : ''}</span>
                </div>
              ))}
            </div>
          )}
        </>
      )}
      {manualFor && <ManualDialog row={manualFor} busy={busyId === manualFor.id} onClose={() => setManualFor(null)} onSave={(note) => markManual(manualFor, note)} />}
    </section>
  )
}
