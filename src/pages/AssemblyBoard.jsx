import { Fragment, useState, useEffect, useMemo, useCallback } from 'react'
import { RefreshCw, Loader2, X, Plus, Search, ChevronRight, ChevronDown } from 'lucide-react'
import { supabase } from '../lib/supabase'
import { hasRole } from '../lib/roles'
import {
  listOpenRequests, listBoard, listAssemblers, lastBuildQty, tagLotsForPart,
  searchAssemblyParts, createBuild, assignBuild, cancelBuild, reworkLot, linkBuildMo, retryBuildMo, listSentBack,
  listProductionQueue, listPipeline, componentStock, createBuildForWo,
  BUILD_STATUS_LABELS, BUILD_KIND_LABELS, POST_STATUS_LABELS, PRIORITIES, ACTIVE_BUILD_STATUSES,
} from '../lib/assembly'
import { getSettings } from '../lib/appSettings'
import { DEFAULT_AVATAR_COLOR } from '../lib/avatars'
import { Avatar } from '../components/AvatarPicker'
import { formatDateShort, formatDateTime } from '../lib/fishbowl'
import PostCards, { MoChip, LinkMoDialog } from '../components/assembly/PostCards'
import ReleaseReviewDialog from '../components/assembly/ReleaseReviewDialog'
import ClearanceAdds from '../components/assembly/ClearanceAdds'
import { releasedMessage } from '../lib/assemblyReviewMath'
import { workOrderLine } from '../lib/assemblyClearanceMath'
import { operatorLabel } from '../lib/assemblyKioskMath'
import {
  QUEUE_SOURCES, STOCK_STATUS_LABELS, PIPELINE_FIRST, queueRows, orderedNote, partialTitle, PARTIAL_LABEL, queuePartNumbers, stockByPart, componentNeed,
  canBuild, estText, componentEstimates, pipelineEstimates, scheduleText, clearedText, finishingNote,
} from '../lib/assemblyQueueMath'

// AssemblyBoard — S17 Batch B (D-ASM-04 / D-ASM-20 / D-ASM-31), revised in B2 (D-ASM-32). Jody's office board: Order
// Queue lines dispositioned Assembly arrive as requests grouped by part; a build is created from them (or from
// scratch for stock, special and rework), assigned to an assembler, run at the kiosk (Batch C), then released here.
// One column per assembler (v_assemblers) plus Unassigned, each with the assembler's avatar. The board only shows
// avatars — each assembler picks their own on the kiosk (Batch C, D-ASM-32). Every write is an assembly_* RPC
// (admin / assembly); the RPCs' messages are shown as they are. Labor rate and overhead moved to Armory → Costing
// rules (D-ASM-34). S17 D4b (D-ASM-68): the Requests section is the Assembly queue — Order Queue requests and
// production work orders whose components are cleared, coloured by source, each opening to its component stock —
// and "Coming from production" at the bottom lists work orders with components still in production.
const SKYBOLT_RED = '#B8222E'

const PRIORITY_STYLE = {
  critical: { className: 'text-white border-transparent', style: { backgroundColor: SKYBOLT_RED } },
  high: { className: 'bg-amber-900/50 text-amber-200 border-amber-700' },
  normal: { className: 'bg-gray-800 text-gray-400 border-gray-700' },
  low: { className: 'bg-gray-900 text-gray-500 border-gray-800' },
}

function Chip({ className = '', style, title, children }) {
  return <span title={title} style={style} className={`inline-flex items-center px-2 py-0.5 rounded text-xs border whitespace-nowrap ${className}`}>{children}</span>
}

function Modal({ title, onClose, children, wide = false }) {
  return (
    <div className="fixed inset-0 bg-black/60 z-50 flex items-center justify-center p-4" onMouseDown={onClose}>
      <div className={`bg-gray-900 border border-gray-700 rounded-lg shadow-xl w-full ${wide ? 'max-w-2xl' : 'max-w-md'} max-h-[90vh] overflow-y-auto`} onMouseDown={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between px-4 py-3 border-b border-gray-800">
          <h3 className="text-white font-semibold">{title}</h3>
          <button onClick={onClose} className="text-gray-500 hover:text-white"><X size={16} /></button>
        </div>
        <div className="p-4 space-y-3">{children}</div>
      </div>
    </div>
  )
}

const field = 'w-full px-3 py-2 bg-gray-800 border border-gray-700 rounded text-white text-sm focus:outline-none focus:border-skynet-accent'
const btn = 'px-3 py-1.5 rounded text-xs border transition-colors disabled:opacity-50'
const btnPrimary = 'px-3 py-1.5 rounded text-xs bg-purple-600 hover:bg-purple-500 text-white disabled:opacity-50 inline-flex items-center gap-1'
const fmtQty = (v) => (v === null || v === undefined ? '—' : Number(v).toLocaleString())

export default function AssemblyBoard({ profile }) {
  const canAct = hasRole(profile, 'admin', 'assembly')

  const [loading, setLoading] = useState(true)
  const [status, setStatus] = useState(null) // { type, message }
  const [requests, setRequests] = useState([])
  const [partInfo, setPartInfo] = useState({}) // { [part_id]: description }
  const [builds, setBuilds] = useState([])
  const [assemblers, setAssemblers] = useState([])
  const [settings, setSettings] = useState({})
  const [busy, setBusy] = useState(false)
  const [createFor, setCreateFor] = useState(null)   // a v_assembly_requests_open row → Create build dialog
  const [assignFor, setAssignFor] = useState(null)   // a build → Assign dialog
  const [cancelFor, setCancelFor] = useState(null)   // a build → Cancel dialog
  const [reviewFor, setReviewFor] = useState(null)   // S17 D2b (D-ASM-63): a complete build → Release review dialog
  const [scratchOpen, setScratchOpen] = useState(false)
  const [postCount, setPostCount] = useState(null)   // S17 D1: cards still waiting for Ashley
  const [linkFor, setLinkFor] = useState(null)       // S17 D1: a build → Link MO dialog
  const [createError, setCreateError] = useState(null) // D-ASM-56: the server's sentence, shown in the New build dialog
  // S17 D4b (D-ASM-68): the queue's production rows, component stock by part, coming from production. Each is read in
  // its own try, so the board still loads when one fails; that section is then empty and shows why.
  const [production, setProduction] = useState([])
  const [prodError, setProdError] = useState(null)
  const [stock, setStock] = useState(null)           // { [part]: components } once read
  const [stockError, setStockError] = useState(null)
  const [pipeline, setPipeline] = useState([])
  const [pipeError, setPipeError] = useState(null)
  const [woFor, setWoFor] = useState(null)           // a production queue row → Create build dialog (D-ASM-70)

  const load = useCallback(async () => {
    try {
      const [rq, bd, as, st] = await Promise.all([listOpenRequests(), listBoard(), listAssemblers(), getSettings()])
      setRequests(rq)
      // D-ASM-63: the lead's latest send-back is not in v_assembly_builds_board; read it for the open builds and merge it in.
      // The board still loads if this read fails: the send-back line is a hint, not the record.
      const open = bd.filter((b) => !['released', 'cancelled'].includes(b.status)).map((b) => b.id)
      let sentBack = {}
      try { sentBack = await listSentBack(open) } catch (e) { console.warn('send-back read failed:', e?.message || e) }
      setBuilds(bd.map((b) => (sentBack[b.id] ? { ...b, ...sentBack[b.id] } : b)))
      // D-ASM-68: production work orders in the queue and coming from production, then one stock read for every part in
      // the queue. Each in its own try, like the send-back read.
      const why = (e) => e?.message || String(e)
      const [pq, pl] = await Promise.allSettled([listProductionQueue(), listPipeline()])
      const prod = pq.status === 'fulfilled' ? pq.value : []
      setProduction(prod)
      setProdError(pq.status === 'rejected' ? why(pq.reason) : null)
      setPipeline(pl.status === 'fulfilled' ? pl.value : [])
      setPipeError(pl.status === 'rejected' ? why(pl.reason) : null)
      try {
        setStock(stockByPart(await componentStock(queuePartNumbers(queueRows(rq, prod)))))
        setStockError(null)
      } catch (e) {
        setStock(null)
        setStockError(why(e))
      }
      setAssemblers(as)
      setSettings(st)
      const ids = [...new Set(rq.map((r) => r.part_id).filter(Boolean))]
      if (ids.length) {
        const { data } = await supabase.from('parts').select('id, description').in('id', ids)
        setPartInfo(Object.fromEntries((data || []).map((p) => [p.id, p.description])))
      }
    } catch (e) {
      setStatus({ type: 'error', message: `Could not load the board: ${e?.message || e}` })
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    load()
    const t = setInterval(load, 60000)
    return () => clearInterval(t)
  }, [load])

  // Creating a build: the server's refusal (no checklist, not approved, unknown part — D-ASM-56) is shown in the
  // dialog itself, where the person is looking, not on the page behind it.
  const create = async (args, okMessage, close) => {
    setBusy(true)
    setCreateError(null)
    try {
      await createBuild(args)
      setStatus({ type: 'success', message: okMessage })
      close()
      await load()
    } catch (e) {
      setCreateError(e?.message || String(e))
    } finally {
      setBusy(false)
    }
  }

  // D-ASM-68 / D-ASM-70: create a production work order's build from its queue row, for the quantity chosen in the
  // dialog. The server's sentence on failure is shown in the dialog, where Jody is looking.
  const createForWo = async (q, quantity) => {
    setBusy(true)
    setCreateError(null)
    try {
      const made = await createBuildForWo(q.row.work_order_assembly_id, quantity)
      setStatus({ type: 'success', message: `Build ${made.build_number ? `${made.build_number} ` : ''}created for ${q.row.wo_number}.` })
      setWoFor(null)
      await load()
    } catch (e) {
      setCreateError(e?.message || String(e))
    } finally {
      setBusy(false)
    }
  }

  // Runs an RPC, shows its own message on failure, reloads on success.
  const act = async (fn, okMessage) => {
    setBusy(true)
    try {
      await fn()
      setStatus({ type: 'success', message: okMessage })
      await load()
      return true
    } catch (e) {
      setStatus({ type: 'error', message: e?.message || String(e) })
      return false
    } finally {
      setBusy(false)
    }
  }

  const lotPrefix = typeof settings.assembly_lot_prefix_display === 'string' ? settings.assembly_lot_prefix_display : ''
  const floor = useMemo(() => builds.filter((b) => ACTIVE_BUILD_STATUSES.includes(b.status) || b.status === 'released'), [builds])
  // Unassigned, then one column per assembler. A build assigned to someone who is no longer an active assembler
  // keeps a column of its own, so it never drops off the board.
  const columns = useMemo(() => {
    const ids = new Set(assemblers.map((a) => a.id))
    const former = new Map()
    for (const b of floor) {
      if (b.assigned_to && !ids.has(b.assigned_to) && !former.has(b.assigned_to)) {
        former.set(b.assigned_to, { id: b.assigned_to, full_name: b.assigned_name || 'Former assembler', avatar_icon: b.assigned_avatar_icon, avatar_color: b.assigned_avatar_color, former: true })
      }
    }
    return [
      { id: null, person: null, builds: floor.filter((b) => !b.assigned_to) },
      ...[...assemblers, ...former.values()].map((p) => ({ id: p.id, person: p, builds: floor.filter((b) => b.assigned_to === p.id) })),
    ]
  }, [floor, assemblers])
  const awaitingRelease = builds.filter((b) => b.status === 'complete')
  const queue = useMemo(() => queueRows(requests, production), [requests, production])

  // D-ASM-72: the board is a Mainframe view. Admin and assembly run it; everyone else sees it with no buttons (the
  // RPCs refuse other roles anyway). Post cards and clearance adds keep their own role checks.
  return (
    <div className="space-y-6">
      <div className="flex justify-between items-center">
        <div>
          <h2 className="text-2xl font-bold text-white flex items-center gap-2">
            Assembly Board
            {!canAct && <Chip className="bg-gray-800 text-gray-400 border-gray-700">View only</Chip>}
          </h2>
          <p className="text-gray-500 text-sm mt-1">The assembly queue, builds by assembler, release — the kiosk runs the builds (S17)</p>
        </div>
        <div className="flex items-center gap-2">
          {canAct && <button onClick={() => setScratchOpen(true)} className={btnPrimary}><Plus size={12} /> Build from scratch</button>}
          <button onClick={() => { setLoading(true); load() }} disabled={loading}
            className="flex items-center gap-2 px-3 py-2 rounded text-sm text-gray-400 hover:text-white hover:bg-gray-800 disabled:opacity-50">
            <RefreshCw size={14} className={loading ? 'animate-spin' : ''} /> Refresh
          </button>
        </div>
      </div>

      {status && (
        <div className={`p-3 rounded text-sm flex justify-between items-center ${status.type === 'success' ? 'bg-green-900/40 text-green-300 border border-green-800' : 'bg-red-900/40 text-red-300 border border-red-800'}`}>
          <span>{status.message}</span>
          <button onClick={() => setStatus(null)}><X size={14} /></button>
        </div>
      )}

      {loading && builds.length === 0 && queue.length === 0 ? (
        <div className="text-center py-16 bg-gray-900 rounded-lg border border-gray-800 text-gray-400 flex items-center justify-center gap-2">
          <Loader2 size={16} className="animate-spin" /> Loading the board...
        </div>
      ) : (
        <>
          {/* 1. Assembly queue (S17 D4b, D-ASM-68): Order Queue requests and production work orders, by due date */}
          <AssemblyQueue rows={queue} partInfo={partInfo} stock={stock} stockError={stockError} prodError={prodError}
            busy={busy} canAct={canAct} onCreateOrder={(r) => setCreateFor(r)} onCreateWo={(q) => { setCreateError(null); setWoFor(q) }} />

          {/* 2. Builds by assembler */}
          <section>
            <div className="flex items-center gap-2 mb-2">
              <h3 className="text-white font-semibold">Builds by assembler</h3>
              <span className="text-xs text-gray-500">{floor.length} build{floor.length === 1 ? '' : 's'}</span>
              {assemblers.length === 0 && <span className="text-xs text-amber-300">No active profile has the assembly role yet — give it in Armory → Users.</span>}
            </div>
            <div className="grid gap-3" style={{ gridTemplateColumns: `repeat(${Math.max(columns.length, 1)}, minmax(220px, 1fr))`, overflowX: 'auto' }}>
              {columns.map((col) => (
                <div key={col.id || 'unassigned'} className="bg-gray-900 rounded-lg border border-gray-800 min-h-[160px]">
                  <div className="px-3 py-2 border-b border-gray-800 text-sm text-gray-300 flex items-center gap-2">
                    {col.person ? (
                      <>
                        <Avatar icon={col.person.avatar_icon} color={col.person.avatar_color} name={col.person.full_name} size={28} />
                        <span className="font-medium truncate">{col.person.full_name}</span>
                        {col.person.former && <span className="text-xs text-gray-600">not an assembler now</span>}
                      </>
                    ) : (
                      <span className="font-medium">Unassigned</span>
                    )}
                    <span className="ml-auto text-xs text-gray-600">{col.builds.length}</span>
                  </div>
                  <div className="p-2 space-y-2">
                    {col.builds.map((b) => (
                      <BuildCard key={b.id} build={b} lotPrefix={lotPrefix} busy={busy} canAct={canAct}
                        onAssign={() => setAssignFor(b)}
                        onCancel={() => setCancelFor(b)}
                        onRelease={() => setReviewFor(b)}
                        onLinkMo={() => setLinkFor(b)}
                        onRetryMo={() => act(() => retryBuildMo(b.id), `${b.build_number}: the MO is queued for the bridge again.`)} />
                    ))}
                  </div>
                </div>
              ))}
            </div>
          </section>

          {/* 4. Awaiting release / Ready to post */}
          <section className="grid md:grid-cols-2 gap-3">
            <ShortList title="Awaiting release" empty="Nothing complete and waiting." rows={awaitingRelease}
              render={(b) => (canAct
                ? <button disabled={busy} onClick={() => setReviewFor(b)} className={btnPrimary}>Review and release</button>
                : <span className="text-xs text-gray-500">Waiting for release</span>
              )} />
            {/* S17 D1 (D-ASM-54): the same post cards as the Order Queue's Ready to post tab, compact. */}
            <div className="bg-gray-900 rounded-lg border border-gray-800">
              <div className="px-4 py-3 border-b border-gray-800 flex items-center gap-2">
                <h3 className="text-white font-semibold">Ready to post</h3>
                <span className="text-xs text-gray-600">{postCount ?? '…'}</span>
                <span className="text-xs text-gray-500 ml-auto">Ashley posts these in Fishbowl — Order Queue › Ready to post</span>
              </div>
              <PostCards profile={profile} compact onCount={setPostCount} />
            </div>
          </section>

          {/* S17 D3a (D-ASM-65): machined lots added to Fishbowl when Roger clears them */}
          <ClearanceAdds profile={profile} enabled={settings.fb_clearance_add_enabled} />

          {/* 5. Coming from production (S17 D4b, D-ASM-68): work orders with components still in production */}
          <ComingFromProduction rows={pipeline} error={pipeError} finishingHours={settings.assembly_pipeline_finishing_hours} />
        </>
      )}

      {createFor && (
        <CreateFromRequestDialog request={createFor} description={partInfo[createFor.part_id]} busy={busy} error={createError}
          onClose={() => { setCreateFor(null); setCreateError(null) }}
          onCreate={(args) => create(args, `Build created for ${args.partNumber}.`, () => setCreateFor(null))} />
      )}
      {woFor && (
        <CreateFromWoDialog q={woFor} description={woFor.row.part_description} busy={busy} error={createError}
          onClose={() => { setWoFor(null); setCreateError(null) }}
          onCreate={(quantity) => createForWo(woFor, quantity)} />
      )}
      {scratchOpen && (
        <CreateFromScratchDialog busy={busy} error={createError} onClose={() => { setScratchOpen(false); setCreateError(null) }}
          onCreate={(args) => create(args, `${BUILD_KIND_LABELS[args.buildKind]} build created for ${args.partNumber}.`, () => setScratchOpen(false))} />
      )}
      {assignFor && (
        <AssignDialog build={assignFor} assemblers={assemblers} busy={busy} onClose={() => setAssignFor(null)}
          onAssign={async (person) => { if (await act(() => assignBuild(assignFor.id, person.id), `${assignFor.build_number} assigned to ${person.full_name}.`)) setAssignFor(null) }} />
      )}
      {linkFor && (
        <LinkMoDialog card={linkFor} busy={busy} onClose={() => setLinkFor(null)}
          onLink={async (n) => { if (await act(() => linkBuildMo(linkFor.id, n), `${linkFor.build_number} linked to Fishbowl MO ${n}.`)) setLinkFor(null) }} />
      )}
      {cancelFor && (
        <CancelDialog build={cancelFor} busy={busy} onClose={() => setCancelFor(null)}
          onCancel={async (reason) => { if (await act(() => cancelBuild(cancelFor.id, reason), `${cancelFor.build_number} cancelled.`)) setCancelFor(null) }} />
      )}
      {/* S17 D2b (D-ASM-63): every release goes through the review (assembly_build_release_reviewed). */}
      {reviewFor && (
        <ReleaseReviewDialog build={reviewFor} lotPrefix={lotPrefix} canAct={canAct} onClose={() => setReviewFor(null)}
          onReleased={async (result) => { setReviewFor(null); setStatus({ type: 'success', message: releasedMessage(result) }); await load() }}
          onSentBack={async (num) => { setReviewFor(null); setStatus({ type: 'success', message: `${num} sent back to the tablet.` }); await load() }} />
      )}
    </div>
  )
}

function BuildCard({ build: b, lotPrefix, busy, canAct, onAssign, onCancel, onRelease, onLinkMo, onRetryMo }) {
  const p = PRIORITY_STYLE[b.priority] || PRIORITY_STYLE.normal
  const released = b.status === 'released'
  return (
    <div className={`rounded border p-2 text-xs space-y-1 ${released ? 'border-gray-800 bg-gray-950/60 text-gray-500' : 'border-gray-700 bg-gray-800/40 text-gray-300'}`}
      style={!released && b.priority === 'critical' ? { boxShadow: `inset 3px 0 0 ${SKYBOLT_RED}` } : undefined}>
      <div className="flex items-center gap-1 flex-wrap">
        <span className="font-mono text-white">{b.build_number}</span>
        {b.build_kind !== 'order' && <Chip className="bg-gray-900 text-purple-300 border-purple-900">{BUILD_KIND_LABELS[b.build_kind]}</Chip>}
        {b.priority !== 'normal' && <Chip className={p.className} style={p.style}>{b.priority}</Chip>}
      </div>
      <div className="font-mono text-gray-200">{b.part_number} <span className="text-gray-500">× {fmtQty(b.quantity)}</span></div>
      {b.wo_number && <div className="text-gray-400 truncate" title={workOrderLine(b)}>{workOrderLine(b)}</div>}
      <div className="flex items-center gap-2 flex-wrap text-gray-400">
        <span>{BUILD_STATUS_LABELS[b.status] || b.status}</span>
        {Number(b.minutes_total) > 0 && <span>· {Math.round(Number(b.minutes_total))} min</span>}
      </div>
      {/* S17 D4a (D-ASM-67): the crew in operator order — on now in full colour, the rest dimmed; else the assignee */}
      {Array.isArray(b.crew) && b.crew.length > 0 ? (
        <div className="flex items-center gap-2 flex-wrap pt-0.5">
          {b.crew.map((c) => (
            <span key={c.profile_id} title={operatorLabel(c)} className={`relative inline-flex ${c.on_now ? '' : 'opacity-40 grayscale'}`}>
              <Avatar icon={c.avatar_icon} color={c.avatar_color} name={c.name} size={20} />
              <span className="absolute -bottom-1 -right-1.5 min-w-[0.9rem] h-[0.9rem] px-0.5 rounded-full bg-gray-900 border border-gray-600 text-white text-[9px] leading-none font-bold flex items-center justify-center">{c.operator_no ?? '?'}</span>
            </span>
          ))}
          {b.crew.some((c) => c.on_now) && <span className="text-green-400">{b.crew.filter((c) => c.on_now).length} on</span>}
        </div>
      ) : b.assigned_to && (
        <span className="inline-flex items-center gap-1.5 pl-0.5 pr-2 py-0.5 rounded-full text-gray-100 border"
          style={{ borderColor: b.assigned_avatar_color || DEFAULT_AVATAR_COLOR, backgroundColor: `${b.assigned_avatar_color || DEFAULT_AVATAR_COLOR}33` }}>
          <Avatar icon={b.assigned_avatar_icon} color={b.assigned_avatar_color} name={b.assigned_name} size={18} />
          {b.assigned_name}
        </span>
      )}
      {b.assembly_lot_number && <div className="font-mono text-cyan-300">Lot {lotPrefix}{b.assembly_lot_number}</div>}
      {b.build_kind === 'rework' && !b.assembly_lot_number && <div className="font-mono text-gray-500">Rework of {b.rework_source_lot} → {reworkLot(b.rework_source_lot)}</div>}
      {/* S17 D1 (D-ASM-52/55): the build's Fishbowl MO, Retry after an error, Link MO… for a hand-made one. */}
      {(b.fb_mo_num || (b.fb_mo_state && b.fb_mo_state !== 'none')) && <div><MoChip number={b.fb_mo_num} state={b.fb_mo_state} error={b.fb_mo_error} /></div>}
      {b.fb_mo_state === 'error' && (
        <div className="text-red-300 bg-red-950/40 border border-red-900 rounded px-2 py-1 space-y-1">
          <div>{b.fb_mo_error || 'The bridge could not create the MO.'}</div>
          {canAct && b.status !== 'cancelled' && <button disabled={busy} onClick={onRetryMo} className={`${btn} bg-gray-800 border-gray-700 text-gray-200 hover:text-white`}>Retry</button>}
        </div>
      )}
      {/* S17 D2b (D-ASM-63): the lead sent this build back from the release review */}
      {b.sent_back_at && ['paused', 'in_progress', 'complete'].includes(b.status) && (
        <div className="text-amber-200 bg-amber-950/40 border border-amber-800 rounded px-2 py-1" title={`Sent back ${formatDateTime(b.sent_back_at)}`}>Sent back: {b.sent_back_reason || '—'}</div>
      )}
      {!b.checklist_template_id && !released && (
        <div className="text-amber-200 bg-amber-950/40 border border-amber-800 rounded px-2 py-1" title="No checklist family was found for this part when the build was made">No checklist — the kiosk has no steps for this build</div>
      )}
      {released ? (
        <Chip className="bg-blue-900/40 text-blue-300 border-blue-800" title={b.released_at ? `Released ${formatDateTime(b.released_at)}` : ''}>{POST_STATUS_LABELS[b.fb_post_status] || b.fb_post_status}</Chip>
      ) : canAct && (
        <div className="flex gap-1 pt-1">
          {['requested', 'assigned'].includes(b.status) && (
            <>
              <button disabled={busy} onClick={onAssign} className={`${btn} bg-gray-800 border-gray-700 text-gray-200 hover:text-white`}>Assign</button>
              <button disabled={busy} onClick={onCancel} className={`${btn} bg-gray-900 border-gray-800 text-gray-400 hover:text-red-300`}>Cancel</button>
            </>
          )}
          {b.status === 'paused' && (
            <button disabled={busy} onClick={onCancel} className={`${btn} bg-gray-900 border-gray-800 text-gray-400 hover:text-red-300`}>Cancel</button>
          )}
          {b.status === 'complete' && <button disabled={busy} onClick={onRelease} className={btnPrimary}>Review and release</button>}
          <button disabled={busy} onClick={onLinkMo} title="Link a Fishbowl MO made by hand" className={`${btn} bg-gray-900 border-gray-800 text-gray-400 hover:text-white ml-auto`}>Link MO…</button>
        </div>
      )}
    </div>
  )
}

function ShortList({ title, rows, empty, note, render }) {
  return (
    <div className="bg-gray-900 rounded-lg border border-gray-800">
      <div className="px-4 py-3 border-b border-gray-800 flex items-center gap-2">
        <h3 className="text-white font-semibold">{title}</h3>
        <span className="text-xs text-gray-600">{rows.length}</span>
        {note && <span className="text-xs text-gray-500 ml-auto">{note}</span>}
      </div>
      {rows.length === 0 ? <div className="px-4 py-4 text-sm text-gray-500">{empty}</div> : (
        <div className="divide-y divide-gray-800">
          {rows.map((b) => (
            <div key={b.id} className="px-4 py-2 flex items-center gap-3 text-sm">
              <span className="font-mono text-white">{b.build_number}</span>
              <span className="font-mono text-gray-300">{b.part_number}</span>
              <span className="text-gray-500 text-xs">× {fmtQty(b.good_quantity ?? b.quantity)}</span>
              {b.assembly_lot_number && <span className="font-mono text-xs text-cyan-300">lot {b.assembly_lot_number}</span>}
              {b.sent_back_at && <span className="text-xs text-amber-300" title={b.sent_back_reason || ''}>Reviewed before</span>}
              <span className="ml-auto">{render(b)}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

// ── Assembly queue (S17 D4b, D-ASM-68) ─────────────────────────────────────
const SOURCE_CHIP = {
  order: 'bg-sky-950/60 text-sky-300 border-sky-800',
  production: 'bg-violet-950/60 text-violet-300 border-violet-800',
}
const STOCK_CHIP = {
  short: 'bg-red-900/40 text-red-300 border-red-800',
  low: 'bg-amber-900/40 text-amber-200 border-amber-700',
  ok: 'bg-green-900/40 text-green-300 border-green-800',
}
const bar = (kind) => ({ boxShadow: `inset 4px 0 0 ${QUEUE_SOURCES[kind].color}` })

// One table, two kinds of row: Order Queue requests (sky blue — Ashley picked the line to the Assembly location, the
// components are on hand) and production work orders (violet — components machined and cleared). Each row opens to
// the stock of its components (one assembly_component_stock read per load, for every part in the queue).
function AssemblyQueue({ rows, partInfo, stock, stockError, prodError, busy, canAct, onCreateOrder, onCreateWo }) {
  const [open, setOpen] = useState(() => new Set())
  const toggle = (key) => setOpen((s) => {
    const n = new Set(s)
    if (n.has(key)) n.delete(key)
    else n.add(key)
    return n
  })
  return (
    <section className="bg-gray-900 rounded-lg border border-gray-800">
      <div className="px-4 py-3 border-b border-gray-800 flex items-center gap-2 flex-wrap">
        <h3 className="text-white font-semibold">Assembly queue</h3>
        <span className="text-xs text-gray-600">{rows.length}</span>
        <span className="text-xs text-gray-500">What is ready to build — from Ashley's Assembly picks and from production</span>
      </div>
      <div className="px-4 py-2 border-b border-gray-800 flex items-center gap-x-5 gap-y-1 flex-wrap text-xs text-gray-400">
        {Object.entries(QUEUE_SOURCES).map(([kind, s]) => (
          <span key={kind} className="inline-flex items-center gap-1.5">
            <span className="inline-block w-3 h-3 rounded-sm" style={{ backgroundColor: s.color }} />{s.legend}
          </span>
        ))}
      </div>
      {prodError && <div className="px-4 py-2 border-b border-gray-800 text-xs text-amber-300">Could not read the work orders from production: {prodError}</div>}
      {stockError && <div className="px-4 py-2 border-b border-gray-800 text-xs text-amber-300">Could not read component stock: {stockError}</div>}
      {rows.length === 0 ? (
        <div className="px-4 py-6 text-sm text-gray-500">Nothing in the queue.</div>
      ) : (
        <table className="w-full text-sm">
          <thead className="bg-gray-800/60 text-gray-400 text-xs uppercase">
            <tr>
              <th className="px-3 py-2 text-left">Stock</th>
              <th className="px-3 py-2 text-left">Source</th>
              <th className="px-3 py-2 text-left">Part</th>
              <th className="px-3 py-2 text-left hidden lg:table-cell">Description</th>
              <th className="px-3 py-2 text-right">Qty</th>
              <th className="px-3 py-2 text-left">Requests / WO</th>
              <th className="px-3 py-2 text-left">Due</th>
              <th className="px-3 py-2 text-left">SO lines / Customer</th>
              <th className="px-3 py-2" />
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-800">
            {rows.map((q) => (
              <QueueRow key={q.key} q={q} description={q.kind === 'order' ? partInfo[q.row.part_id] : q.row.part_description}
                components={stock ? stock[q.part_number] || [] : null} stockError={stockError} open={open.has(q.key)}
                onToggle={() => toggle(q.key)} busy={busy} canAct={canAct}
                onCreate={() => (q.kind === 'order' ? onCreateOrder(q.row) : onCreateWo(q))} />
            ))}
          </tbody>
        </table>
      )}
    </section>
  )
}

const QUEUE_COLS = 9

function QueueRow({ q, description, components, stockError, open, onToggle, busy, canAct, onCreate }) {
  const r = q.row
  const wo = q.kind === 'production'
  const blocked = wo && r.blocked_reason
  const can = components ? canBuild(components) : null
  const ordered = wo ? orderedNote(r) : null
  return (
    <Fragment>
      <tr>
        <td className="pr-2 py-2 whitespace-nowrap" style={bar(q.kind)}>
          <button onClick={onToggle} title="Component stock" className="pl-3 inline-flex items-center gap-1 text-xs text-gray-400 hover:text-white">
            {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
            {components === null ? <span className="text-gray-600">{stockError ? 'stock ?' : '…'}</span>
              : can === null ? <span className="text-gray-500">No BOM</span>
                : <span className={can < q.qty ? 'text-red-300' : 'text-gray-300'}>Can build {can.toLocaleString()}</span>}
          </button>
        </td>
        <td className="px-3 py-2"><Chip className={SOURCE_CHIP[q.kind]}>{QUEUE_SOURCES[q.kind].label}</Chip></td>
        <td className="px-3 py-2 font-mono text-gray-200">{q.part_number || '—'}</td>
        <td className="px-3 py-2 text-gray-500 text-xs hidden lg:table-cell max-w-[320px] truncate" title={description || ''}>{description || ''}</td>
        <td className="px-3 py-2 text-right font-mono whitespace-nowrap">
          {fmtQty(wo ? q.qty : r.qty_total)}
          {ordered && <div className="text-xs text-gray-500 font-sans">{ordered}</div>}
        </td>
        <td className="px-3 py-2 font-mono text-xs text-gray-400">
          {wo ? <span className="text-gray-200">{r.wo_number}</span> : r.request_count}
          {wo && r.partial && <div className="font-sans text-amber-300 whitespace-nowrap cursor-help" title={partialTitle(r)}>{PARTIAL_LABEL}</div>}
        </td>
        <td className="px-3 py-2 font-mono text-xs">{formatDateShort(q.due)}</td>
        <td className="px-3 py-2 text-xs text-gray-400">{wo ? r.customer || '—' : <span className="font-mono">{r.lines}</span>}</td>
        <td className="px-3 py-2 text-right">
          {canAct && <button disabled={busy || !!blocked} title={blocked || ''} onClick={onCreate} className={btnPrimary}>Create build</button>}
        </td>
      </tr>
      {(blocked || (wo && r.note)) && (
        <tr>
          <td colSpan={QUEUE_COLS} className="px-3 pb-2 pt-0 space-y-1" style={bar(q.kind)}>
            {blocked && <div className="pl-3 text-xs text-amber-300">{r.blocked_reason}</div>}
            {wo && r.note && <div className="pl-3 text-xs text-gray-500">{r.note}</div>}
          </td>
        </tr>
      )}
      {open && (
        <tr>
          <td colSpan={QUEUE_COLS} className="px-3 pb-3 pt-1 bg-gray-950/40" style={bar(q.kind)}>
            <div className="pl-3">
              <StockTable components={components} qty={q.qty} error={stockError} />
            </div>
          </td>
        </tr>
      )}
    </Fragment>
  )
}

// The stock of every component of one queue row: needed = per assembly × the row's quantity; Short / Low / OK.
function StockTable({ components, qty, error }) {
  if (components === null) {
    return <div className="text-xs text-gray-500 py-1">{error ? 'Component stock could not be read — see above.' : 'Reading component stock…'}</div>
  }
  if (components.length === 0) return <div className="text-xs text-gray-500 py-1">No Fishbowl BOM for this part</div>
  const num = 'px-2 py-1 text-right font-mono'
  return (
    <table className="w-full text-xs">
      <thead className="text-gray-500">
        <tr>
          <th className="px-2 py-1 text-left font-normal">Component</th>
          <th className="px-2 py-1 text-left font-normal hidden lg:table-cell">Description</th>
          <th className="px-2 py-1 text-right font-normal">Per assembly</th>
          <th className="px-2 py-1 text-right font-normal">Needed</th>
          <th className="px-2 py-1 text-right font-normal">On hand</th>
          <th className="px-2 py-1 text-right font-normal">Committed</th>
          <th className="px-2 py-1 text-right font-normal">Available</th>
          <th className="px-2 py-1 text-right font-normal">In production</th>
          <th className="px-2 py-1 text-right font-normal">Reorder min</th>
          <th className="px-2 py-1 text-left font-normal" />
        </tr>
      </thead>
      <tbody className="divide-y divide-gray-800/60 text-gray-300">
        {components.map((c) => {
          const { needed, status } = componentNeed(c, qty)
          return (
            <tr key={`${c.sort_id}|${c.component_part_number}`}>
              <td className="px-2 py-1 font-mono text-gray-200">{c.component_part_number}</td>
              <td className="px-2 py-1 text-gray-500 hidden lg:table-cell max-w-[280px] truncate" title={c.component_description || ''}>{c.component_description || ''}</td>
              <td className={num}>{fmtQty(c.qty_per)}</td>
              <td className={`${num} text-white`}>{fmtQty(needed)}</td>
              <td className={num}>{fmtQty(c.on_hand)}</td>
              <td className={num}>{fmtQty(c.committed)}</td>
              <td className={`${num} text-white`}>{fmtQty(c.available)}</td>
              <td className={num}>{fmtQty(c.in_production)}</td>
              <td className={num}>{fmtQty(c.reorder_min)}</td>
              <td className="px-2 py-1"><Chip className={STOCK_CHIP[status]}>{STOCK_STATUS_LABELS[status]}</Chip></td>
            </tr>
          )
        })}
      </tbody>
    </table>
  )
}

// ── Coming from production (S17 D4b, D-ASM-68) ─────────────────────────────
// One card per open work order with a component still in production, soonest first as the function returns them.
function ComingFromProduction({ rows, error, finishingHours }) {
  const [showAll, setShowAll] = useState(false)
  const [open, setOpen] = useState(() => new Set())
  const toggle = (id) => setOpen((s) => {
    const n = new Set(s)
    if (n.has(id)) n.delete(id)
    else n.add(id)
    return n
  })
  const shown = showAll ? rows : rows.slice(0, PIPELINE_FIRST)
  return (
    <section className="bg-gray-900 rounded-lg border border-gray-800">
      <div className="px-4 py-3 border-b border-gray-800 space-y-0.5">
        <div className="flex items-center gap-2 flex-wrap">
          <h3 className="text-white font-semibold">Coming from production</h3>
          <span className="text-xs text-gray-600">{rows.length}</span>
          <span className="text-xs text-gray-500">Work orders with components still in production</span>
        </div>
        <div className="text-xs text-gray-500">{finishingNote(finishingHours)}</div>
      </div>
      {error && <div className="px-4 py-2 border-b border-gray-800 text-xs text-amber-300">Could not read the work orders in production: {error}</div>}
      {rows.length === 0 ? (
        <div className="px-4 py-6 text-sm text-gray-500">No work orders with components in production.</div>
      ) : (
        <div className="p-2 space-y-2">
          {shown.map((r) => (
            <PipelineCard key={r.work_order_assembly_id} row={r} open={open.has(r.work_order_assembly_id)}
              onToggle={() => toggle(r.work_order_assembly_id)} />
          ))}
          {rows.length > PIPELINE_FIRST && (
            <button onClick={() => setShowAll((v) => !v)} className="px-2 py-1 text-xs text-gray-400 hover:text-white">
              {showAll ? `Show the first ${PIPELINE_FIRST}` : `Show all (${rows.length})`}
            </button>
          )}
        </div>
      )}
    </section>
  )
}

const estLabel = (label, v) => (v ? `${label} ~ ${estText(v)}` : `${label}: ${estText(v)}`)

function PipelineCard({ row: r, open, onToggle }) {
  const est = pipelineEstimates(r)
  const comps = Array.isArray(r.components) ? r.components : []
  return (
    <div className="rounded border border-gray-800 bg-gray-800/30 text-sm">
      <button onClick={onToggle} className="w-full text-left px-3 py-2 flex items-center gap-3 flex-wrap hover:bg-gray-800/60">
        {open ? <ChevronDown size={14} className="text-gray-400" /> : <ChevronRight size={14} className="text-gray-400" />}
        <span className="font-mono text-white">{r.wo_number}</span>
        <span className="font-mono text-gray-200">{r.part_number || '—'} <span className="text-gray-500">× {fmtQty(r.quantity)}</span></span>
        {r.customer && <span className="text-gray-300">{r.customer}</span>}
        <span className="font-mono text-xs text-gray-400">{r.due_date ? `due ${formatDateShort(r.due_date)}` : 'no due date'}</span>
        <span className="text-xs text-gray-400">{clearedText(r)}</span>
        {r.behind_schedule && <Chip className="bg-red-900/40 text-red-300 border-red-800">Behind schedule</Chip>}
        {r.nested && <Chip className="bg-gray-800 text-gray-400 border-gray-700">Nested</Chip>}
        <span className="ml-auto text-xs text-gray-300">{estLabel('Assembly could start', est.start)} · {estLabel('All components', est.ready)}</span>
      </button>
      {open && (
        <div className="border-t border-gray-800 divide-y divide-gray-800/60">
          {comps.map((c) => <PipelineComponent key={c.job_number} c={c} />)}
        </div>
      )}
    </div>
  )
}

function PipelineComponent({ c }) {
  const cleared = c.stage === 'cleared'
  const e = componentEstimates(c)
  const sched = scheduleText(c)
  return (
    <div className="pl-9 pr-3 py-1.5 flex items-center gap-3 flex-wrap text-xs">
      <span className="font-mono text-gray-200">{c.component || '—'}</span>
      <span className="text-gray-500">× {fmtQty(c.quantity)}</span>
      <span className={cleared ? 'text-green-300' : 'text-gray-300'}>{c.stage_label}</span>
      {sched && <span className="text-gray-500">schedule {sched}</span>}
      {!cleared && <span className="text-gray-400">first parts ~ {estText(e.first)} · all ~ {estText(e.ready)}</span>}
      {c.outsourcing_ahead && <span className="text-amber-300">then outsourcing — not in the estimate</span>}
      {cleared && c.cleared_qty !== null && c.cleared_qty !== undefined && <span className="text-green-300">{fmtQty(c.cleared_qty)} cleared</span>}
      {c.behind_schedule && <span className="text-red-300">behind schedule</span>}
      <span className="ml-auto font-mono text-gray-600">{c.job_number}</span>
    </div>
  )
}

// D-ASM-56: why the server would not create the build, in its own words.
function CreateError({ message }) {
  return <div role="alert" className="text-sm text-red-300 bg-red-950/40 border border-red-900 rounded px-3 py-2">{message}</div>
}

function PrioritySelect({ value, onChange }) {
  return (
    <select value={value} onChange={(e) => onChange(e.target.value)} className={field}>
      {PRIORITIES.map((p) => <option key={p} value={p}>{p[0].toUpperCase() + p.slice(1)}</option>)}
    </select>
  )
}

// Create build from a part's open requests. Quantity starts at the larger of the requests' total and the last
// released build of the part; both are shown so Jody can see where the number came from.
function CreateFromRequestDialog({ request, description, busy, error, onClose, onCreate }) {
  const [last, setLast] = useState(undefined)
  const [qty, setQty] = useState(String(Math.ceil(Number(request.qty_total || 0))))
  const [priority, setPriority] = useState('normal')
  const [note, setNote] = useState('')
  useEffect(() => {
    let alive = true
    lastBuildQty(request.part_number).then((r) => {
      if (!alive) return
      setLast(r)
      setQty(String(Math.max(Math.ceil(Number(request.qty_total || 0)), Number(r?.quantity || 0))))
    }).catch(() => { if (alive) setLast(null) })
    return () => { alive = false }
  }, [request.part_number, request.qty_total])
  const n = Number(qty)
  return (
    <Modal title={`Create build — ${request.part_number}`} onClose={onClose}>
      {description && <p className="text-xs text-gray-500">{description}</p>}
      <label className="block text-xs text-gray-400">Quantity
        <input value={qty} onChange={(e) => setQty(e.target.value)} inputMode="numeric" className={`${field} mt-1`} />
      </label>
      <p className="text-xs text-gray-500">
        Requests total {fmtQty(request.qty_total)} ({request.request_count} line{request.request_count === 1 ? '' : 's'}: {request.lines})
        {' · '}{last === undefined ? 'last build …' : last ? `last build ${fmtQty(last.quantity)} on ${formatDateTime(last.released_at)}` : 'no earlier build of this part'}
      </p>
      <label className="block text-xs text-gray-400">Priority<div className="mt-1"><PrioritySelect value={priority} onChange={setPriority} /></div></label>
      <label className="block text-xs text-gray-400">Note
        <textarea value={note} onChange={(e) => setNote(e.target.value)} rows={2} className={`${field} mt-1`} />
      </label>
      {error && <CreateError message={error} />}
      <div className="flex justify-end gap-2 pt-1">
        <button onClick={onClose} className="px-3 py-1.5 text-xs text-gray-400 hover:text-white">Close</button>
        <button disabled={busy || !(Number.isInteger(n) && n > 0)} className={btnPrimary}
          onClick={() => onCreate({ partNumber: request.part_number, quantity: n, buildKind: 'order', priority, note, requestIds: request.request_ids })}>
          {busy && <Loader2 size={12} className="animate-spin" />} Create build
        </button>
      </div>
    </Modal>
  )
}

// D-ASM-70: a production work order's build. Quantity starts at what the cleared components can make now — the most
// the server allows — and Jody can build fewer. The server checks the number again and says why when it refuses.
function CreateFromWoDialog({ q, description, busy, error, onClose, onCreate }) {
  const r = q.row
  const max = Number(q.qty || 0)
  const [qty, setQty] = useState(String(max))
  const n = Number(qty)
  const ok = Number.isInteger(n) && n > 0 && n <= max
  const ordered = orderedNote(r)
  return (
    <Modal title={`Create build — ${r.wo_number} · ${r.part_number}`} onClose={onClose}>
      {description && <p className="text-xs text-gray-500">{description}</p>}
      <label className="block text-xs text-gray-400">Quantity
        <input value={qty} onChange={(e) => setQty(e.target.value)} inputMode="numeric" className={`${field} mt-1`} />
      </label>
      <p className="text-xs text-gray-500">
        Up to {fmtQty(max)} now: what the cleared components can make{ordered ? ` (${ordered})` : ''}.
        {r.partial ? ' The rest comes back to the queue as more batches are approved.' : ''}
      </p>
      {error && <CreateError message={error} />}
      <div className="flex justify-end gap-2 pt-1">
        <button onClick={onClose} className="px-3 py-1.5 text-xs text-gray-400 hover:text-white">Close</button>
        <button disabled={busy || !ok} className={btnPrimary} onClick={() => onCreate(n)}>
          {busy && <Loader2 size={12} className="animate-spin" />} Create build
        </button>
      </div>
    </Modal>
  )
}

// Stock, special and rework builds have no request. A rework build names the lot it reworks; its own lot is that
// lot with R appended (D-ASM-02). Program builds start from the Giza dashboard (Batch C), not here.
function CreateFromScratchDialog({ busy, error, onClose, onCreate }) {
  const [term, setTerm] = useState('')
  const [results, setResults] = useState([])
  const [part, setPart] = useState(null)
  const [qty, setQty] = useState('')
  const [kind, setKind] = useState('stock')
  const [priority, setPriority] = useState('normal')
  const [note, setNote] = useState('')
  const [lots, setLots] = useState(null)
  const [sourceLot, setSourceLot] = useState('')
  useEffect(() => {
    if (part) return undefined
    let alive = true
    const t = setTimeout(() => {
      searchAssemblyParts(term).then((r) => { if (alive) setResults(r) }).catch(() => { if (alive) setResults([]) })
    }, 250)
    return () => { alive = false; clearTimeout(t) }
  }, [term, part])
  // lots is reset to null (reading) wherever the part or kind changes, below.
  useEffect(() => {
    if (!part || kind !== 'rework') return undefined
    let alive = true
    tagLotsForPart(part.part_number).then((r) => { if (alive) setLots(r) }).catch(() => { if (alive) setLots([]) })
    return () => { alive = false }
  }, [part, kind])
  const n = Number(qty)
  const ok = part && Number.isInteger(n) && n > 0 && (kind !== 'rework' || sourceLot)
  return (
    <Modal title="Build from scratch" onClose={onClose} wide>
      {!part ? (
        <>
          <div className="relative">
            <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-500" />
            <input autoFocus value={term} onChange={(e) => setTerm(e.target.value)} placeholder="Assembly part number or description" className={`${field} pl-9`} />
          </div>
          <div className="max-h-72 overflow-y-auto divide-y divide-gray-800 border border-gray-800 rounded">
            {results.length === 0 ? <div className="px-3 py-3 text-xs text-gray-500">No assembly parts match.</div> : results.map((p) => (
              <button key={p.id} onClick={() => { setLots(null); setPart(p) }} className="w-full text-left px-3 py-2 hover:bg-gray-800 text-sm">
                <span className="font-mono text-gray-200">{p.part_number}</span>
                <span className="text-xs text-gray-500 ml-2">{p.description}</span>
              </button>
            ))}
          </div>
        </>
      ) : (
        <>
          <div className="flex items-center gap-2 text-sm">
            <span className="font-mono text-white">{part.part_number}</span>
            <span className="text-xs text-gray-500 truncate">{part.description}</span>
            <button onClick={() => { setPart(null); setSourceLot('') }} className="ml-auto text-xs text-gray-400 hover:text-white">Change part</button>
          </div>
          <div className="grid grid-cols-3 gap-2">
            <label className="block text-xs text-gray-400">Kind
              <select value={kind} onChange={(e) => { setLots(null); setKind(e.target.value); setSourceLot('') }} className={`${field} mt-1`}>
                <option value="stock">Stock</option>
                <option value="special">Special</option>
                <option value="rework">Rework</option>
              </select>
            </label>
            <label className="block text-xs text-gray-400">Quantity
              <input value={qty} onChange={(e) => setQty(e.target.value)} inputMode="numeric" className={`${field} mt-1`} />
            </label>
            <label className="block text-xs text-gray-400">Priority<div className="mt-1"><PrioritySelect value={priority} onChange={setPriority} /></div></label>
          </div>
          {kind === 'rework' && (
            <div className="space-y-1">
              <div className="text-xs text-gray-400">Source lot (Fishbowl on hand)</div>
              {lots === null ? <div className="text-xs text-gray-500 flex items-center gap-1"><Loader2 size={12} className="animate-spin" /> Reading lots…</div>
                : lots.length === 0 ? <div className="text-xs text-amber-300">No lot of {part.part_number} is on hand in Fishbowl.</div> : (
                  <div className="max-h-48 overflow-y-auto border border-gray-800 rounded divide-y divide-gray-800">
                    {lots.map((t) => (
                      <label key={t.fb_tag_id} className="flex items-center gap-3 px-3 py-1.5 text-xs cursor-pointer hover:bg-gray-800">
                        <input type="radio" name="sourceLot" checked={sourceLot === t.lot_number} onChange={() => setSourceLot(t.lot_number)} disabled={!t.lot_number} className="accent-purple-500" />
                        <span className="font-mono text-gray-200 w-24">{t.lot_number || '(no lot)'}</span>
                        <span className="font-mono text-gray-400 w-20 text-right">{fmtQty(t.qty)}</span>
                        <span className="text-gray-500">{t.location}</span>
                        <span className="text-gray-600 ml-auto">tag {t.tag_num}</span>
                      </label>
                    ))}
                  </div>
                )}
              {sourceLot && <div className="text-xs text-gray-400">This build's lot will be <span className="font-mono text-cyan-300">{reworkLot(sourceLot)}</span></div>}
            </div>
          )}
          <label className="block text-xs text-gray-400">Note
            <textarea value={note} onChange={(e) => setNote(e.target.value)} rows={2} className={`${field} mt-1`} />
          </label>
          {error && <CreateError message={error} />}
          <div className="flex justify-end gap-2 pt-1">
            <button onClick={onClose} className="px-3 py-1.5 text-xs text-gray-400 hover:text-white">Close</button>
            <button disabled={busy || !ok} className={btnPrimary}
              onClick={() => onCreate({ partNumber: part.part_number, quantity: n, buildKind: kind, priority, note, reworkSourceLot: kind === 'rework' ? sourceLot : null })}>
              {busy && <Loader2 size={12} className="animate-spin" />} Create build
            </button>
          </div>
        </>
      )}
    </Modal>
  )
}

// D-ASM-32: a build goes to an assembler; benches are not on the board.
function AssignDialog({ build, assemblers, busy, onClose, onAssign }) {
  const [profileId, setProfileId] = useState(build.assigned_to || '')
  const person = assemblers.find((p) => p.id === profileId)
  return (
    <Modal title={`Assign ${build.build_number} — ${build.part_number}`} onClose={onClose}>
      {assemblers.length === 0 ? (
        <p className="text-xs text-amber-300">No active profile has the assembly role yet — give it in Armory → Users, then assign.</p>
      ) : (
        <div className="space-y-1">
          <div className="text-xs text-gray-400">Assembler</div>
          {assemblers.map((p) => (
            <label key={p.id} className={`flex items-center gap-3 px-3 py-2 rounded border cursor-pointer text-sm ${profileId === p.id ? 'border-purple-500 bg-purple-900/20 text-white' : 'border-gray-800 text-gray-300 hover:bg-gray-800'}`}>
              <input type="radio" name="assembler" checked={profileId === p.id} onChange={() => setProfileId(p.id)} className="accent-purple-500" />
              <Avatar icon={p.avatar_icon} color={p.avatar_color} name={p.full_name} size={24} />
              {p.full_name}
            </label>
          ))}
        </div>
      )}
      <div className="flex justify-end gap-2 pt-1">
        <button onClick={onClose} className="px-3 py-1.5 text-xs text-gray-400 hover:text-white">Close</button>
        <button disabled={busy || !person || profileId === build.assigned_to} onClick={() => onAssign(person)} className={btnPrimary}>
          {busy && <Loader2 size={12} className="animate-spin" />} Assign
        </button>
      </div>
    </Modal>
  )
}

function CancelDialog({ build, busy, onClose, onCancel }) {
  const [reason, setReason] = useState('')
  return (
    <Modal title={`Cancel ${build.build_number} — ${build.part_number}`} onClose={onClose}>
      <p className="text-xs text-gray-400">Its requests or its work order go back to the Assembly queue.</p>
      <label className="block text-xs text-gray-400">Reason (required)
        <textarea autoFocus value={reason} onChange={(e) => setReason(e.target.value)} rows={2} className={`${field} mt-1`} />
      </label>
      <div className="flex justify-end gap-2 pt-1">
        <button onClick={onClose} className="px-3 py-1.5 text-xs text-gray-400 hover:text-white">Keep the build</button>
        <button disabled={busy || !reason.trim()} onClick={() => onCancel(reason.trim())}
          className="px-3 py-1.5 rounded text-xs text-white disabled:opacity-50 inline-flex items-center gap-1" style={{ backgroundColor: SKYBOLT_RED }}>
          {busy && <Loader2 size={12} className="animate-spin" />} Cancel build
        </button>
      </div>
    </Modal>
  )
}
