import { useState, useEffect, useCallback, useRef, useMemo } from 'react'
import {
  Search, FileText, Link2, Upload, Trash2, Check, ChevronRight, ChevronDown,
  Package, Cpu, Loader2, Plus, X, ArrowRight, GitBranch, ShieldCheck, ExternalLink,
  ClipboardList, FilePlus, FileSignature, Download, RefreshCw, AlertTriangle, Save, Pencil,
  ChevronUp, Lock, ListOrdered,
} from 'lucide-react'
import { hasRole } from '../lib/roles'
import { getDocumentUrl } from '../lib/s3'
import {
  searchWorkOrders,
  getWorkOrderTraceability,
  computeCertStatus,
  searchLot,
  getComponentLotsForPart,
  createComponentLot,
  uploadLotDocument,
  deleteLotDocument,
  findJobByLotNumber,
} from '../lib/certRepository'
import {
  buildPackageDataset,
  buildDatasetForPackage,
  buildProductLotPackageDataset,
  draftFormState,
  productLotDraftEntries,
  missingProductLotQuantities,
  createDraftPackage,
  createProductLotDraftPackage,
  regenerateProductLotPackage,
  updateDraftPackage,
  deleteDraftPackage,
  listPackages,
  approveAndGenerate,
  getMySignature,
  saveMySignature,
  savePartCertProfile,
  buildDocumentGroups,
  arrangementFromGroups,
  writeBackHeatNumbers,
  COVER_GROUP_ID,
  TRAVELER_GROUP_ID,
  PROFILE_BOOLEAN_FIELDS,
  PROFILE_TEXT_FIELDS,
} from '../lib/certPackage'
import {
  scopeNoun,
  linkLotToScope,
  unlinkLotFromScope,
  linkJobToScope,
  unlinkJobFromScope,
  uploadScopeDocument,
  deleteScopeDocument,
} from '../lib/certProductLots'
import ProductLotView, { ProductLotHeader, ProductLotComponentLots } from '../components/certrepo/ProductLotView'

// component_lot_documents.document_type CHECK values + labels
const DOC_TYPES = [
  { value: 'packing_slip', label: 'Packing Slip' },
  { value: 'coc', label: 'C of C' },
  { value: 'material_cert', label: 'Material Cert' },
  { value: 'test_report', label: 'Test Report' },
  { value: 'invoice', label: 'Invoice' },
  { value: 'other', label: 'Other' },
]
const docTypeLabel = (v) => DOC_TYPES.find((d) => d.value === v)?.label || v

// D-CERT-19: a date-only value (YYYY-MM-DD, e.g. a lot's received date) is shown as
// that calendar day. new Date('2026-07-23') is UTC midnight, the day before in US time.
const fmtDate = (d) => {
  if (!d) return '—'
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(d))
  return (m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : new Date(d)).toLocaleDateString()
}

// Open an S3-backed document via a signed URL (matches the app-wide pattern).
async function openDoc(filePath) {
  if (!filePath) return
  try {
    const url = await getDocumentUrl(filePath)
    if (url) window.open(url, '_blank')
  } catch (err) {
    console.error('Failed to open document:', err)
    alert('Could not open document.')
  }
}

export default function CertRepository({ profile }) {
  const canWrite = hasRole(profile, 'admin', 'compliance')
  const [view, setView] = useState('wo') // 'wo' | 'product' | 'lot'
  const [showSignature, setShowSignature] = useState(false)

  return (
    <div className="max-w-7xl mx-auto pb-24">
      <div className="flex items-center justify-between mb-6">
        <div>
          <h1 className="text-2xl font-bold text-white flex items-center gap-2">
            <ShieldCheck size={24} className="text-skynet-accent" />
            Cert Repository
          </h1>
          <p className="text-gray-500 text-sm mt-1">
            Traceability &amp; certification records — chain of custody by work order, by product lot and by lot.
            {!canWrite && <span className="ml-1 text-gray-600">(read-only)</span>}
          </p>
        </div>
        <div className="flex items-center gap-2">
          {canWrite && (
            <button
              onClick={() => setShowSignature(true)}
              className="inline-flex items-center gap-1.5 px-3 py-2 bg-gray-800 hover:bg-gray-700 border border-gray-700 rounded-lg text-sm text-gray-200"
              title="Upload or replace your certification signature"
            >
              <FileSignature size={16} /> My Signature
            </button>
          )}
          <div className="flex rounded-lg overflow-hidden border border-gray-700">
            <button
              onClick={() => setView('wo')}
              className={`px-4 py-2 text-sm font-medium transition-colors ${view === 'wo' ? 'bg-skynet-accent text-white' : 'bg-gray-800 text-gray-400 hover:text-white'}`}
            >
              Work Order
            </button>
            <button
              onClick={() => setView('product')}
              className={`px-4 py-2 text-sm font-medium transition-colors ${view === 'product' ? 'bg-skynet-accent text-white' : 'bg-gray-800 text-gray-400 hover:text-white'}`}
              title="A product and lot with no work order — an outsourced or purchased lot"
            >
              Product Lot
            </button>
            <button
              onClick={() => setView('lot')}
              className={`px-4 py-2 text-sm font-medium transition-colors ${view === 'lot' ? 'bg-skynet-accent text-white' : 'bg-gray-800 text-gray-400 hover:text-white'}`}
            >
              Lot Search
            </button>
          </div>
        </div>
      </div>

      {showSignature && <SignatureModal profile={profile} onClose={() => setShowSignature(false)} />}

      {view === 'wo' && <WorkOrderView canWrite={canWrite} profile={profile} />}
      {view === 'product' && <ProductLotView canWrite={canWrite} profile={profile} renderReport={renderProductLotReport} />}
      {view === 'lot' && <LotSearchView canWrite={canWrite} profile={profile} />}
    </div>
  )
}

// ===========================================================================
// WO VIEW
// ===========================================================================
function WorkOrderView({ canWrite, profile, initialWoId }) {
  const [term, setTerm] = useState('')
  const [results, setResults] = useState(null) // null = not searched yet
  const [searching, setSearching] = useState(false)
  const [selectedWoId, setSelectedWoId] = useState(initialWoId || null)
  const [trace, setTrace] = useState(null)
  const [loadingTrace, setLoadingTrace] = useState(false)

  const runSearch = async (e) => {
    e?.preventDefault()
    if (!term.trim()) return
    setSearching(true)
    try {
      const rows = await searchWorkOrders(term)
      setResults(rows)
      // auto-select a single exact-ish hit
      if (rows.length === 1) loadWO(rows[0].id)
    } finally {
      setSearching(false)
    }
  }

  const loadWO = useCallback(async (woId) => {
    setSelectedWoId(woId)
    setLoadingTrace(true)
    try {
      const data = await getWorkOrderTraceability(woId)
      setTrace(data)
    } finally {
      setLoadingTrace(false)
    }
  }, [])

  const refreshTrace = useCallback(() => {
    if (selectedWoId) loadWO(selectedWoId)
  }, [selectedWoId, loadWO])

  useEffect(() => {
    if (initialWoId) loadWO(initialWoId)
  }, [initialWoId, loadWO])

  return (
    <div className="space-y-5">
      <form onSubmit={runSearch} className="flex gap-2">
        <div className="relative flex-1">
          <Search size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-500" />
          <input
            value={term}
            onChange={(e) => setTerm(e.target.value)}
            placeholder="Search by WO number or part number (includes closed WOs)…"
            className="w-full pl-9 pr-3 py-2.5 bg-gray-800 border border-gray-700 rounded-lg text-white text-sm focus:outline-none focus:border-skynet-accent"
          />
        </div>
        <button type="submit" disabled={searching || !term.trim()} className="px-5 py-2.5 bg-skynet-accent hover:bg-skynet-accent/80 disabled:opacity-50 text-white text-sm font-medium rounded-lg flex items-center gap-2">
          {searching ? <Loader2 size={16} className="animate-spin" /> : <Search size={16} />}
          Search
        </button>
      </form>

      {results && !selectedWoId && (
        <div className="border border-gray-800 rounded-lg divide-y divide-gray-800 overflow-hidden">
          {results.length === 0 && (
            <div className="p-4 text-gray-500 text-sm">No work orders match "{term}".</div>
          )}
          {results.map((w) => (
            <button key={w.id} onClick={() => loadWO(w.id)} className="w-full flex items-center justify-between px-4 py-3 hover:bg-gray-800/60 transition-colors text-left">
              <div>
                <span className="text-white font-mono text-sm font-semibold">{w.wo_number}</span>
                {w.products?.length > 0 && <span className="ml-3 text-gray-400 text-sm">{w.products.join(', ')}</span>}
                <span className="ml-3 text-gray-600 text-xs">{w.customer}</span>
              </div>
              <div className="flex items-center gap-3">
                <StatusPill status={w.status} />
                <ChevronRight size={16} className="text-gray-600" />
              </div>
            </button>
          ))}
        </div>
      )}

      {selectedWoId && (
        <div>
          <button onClick={() => { setSelectedWoId(null); setTrace(null) }} className="text-gray-400 hover:text-white text-sm mb-3 flex items-center gap-1">
            <ArrowRight size={14} className="rotate-180" /> Back to results
          </button>
          {loadingTrace || !trace ? (
            <div className="flex items-center justify-center py-20 text-gray-500"><Loader2 size={22} className="animate-spin mr-2" /> Loading traceability…</div>
          ) : (
            <TraceabilityReport trace={trace} canWrite={canWrite} profile={profile} onChanged={refreshTrace} />
          )}
        </div>
      )}
    </div>
  )
}

function StatusPill({ status }) {
  const closed = ['complete', 'closed', 'cancelled', 'shipped'].includes(status)
  return (
    <span className={`px-2 py-0.5 rounded text-xs font-medium capitalize ${closed ? 'bg-gray-700 text-gray-300' : 'bg-skynet-green/20 text-skynet-green'}`}>
      {status?.replace(/_/g, ' ')}
    </span>
  )
}

// ---------------------------------------------------------------------------
// Traceability report: header block (+ cert-package pill) + component-rollup
// table + per-component document sections
// ---------------------------------------------------------------------------
function TraceabilityReport({ trace, canWrite, profile, onChanged }) {
  const { header, components } = trace
  const certStatus = computeCertStatus(trace)
  const statusByPart = {}
  certStatus.components.forEach((r) => { statusByPart[r.part_id] = r.status })

  const [showBuild, setShowBuild] = useState(false)
  const [draftPkg, setDraftPkg] = useState(null) // package row being edited/created
  const [pkgRefresh, setPkgRefresh] = useState(0)
  const bumpPkgs = () => setPkgRefresh((n) => n + 1)

  // D-CERT-14: the scope this report belongs to — a work order, or a product-lot cert
  // record (a product + lot with no work order and no job). Every link, upload and
  // package call below takes it.
  const scope = useMemo(() => header.scope || { kind: 'work_order', id: header.id }, [header])
  const isProductLot = scope.kind === 'product_lot'
  const [building, setBuilding] = useState(false)
  const [buildError, setBuildError] = useState('')

  // A product lot has no job to pick, so Build goes straight to one draft (D-CERTPKG-14).
  const buildProductLotDraft = async () => {
    setBuilding(true); setBuildError('')
    try {
      const ds = await buildProductLotPackageDataset(scope.id)
      if (!ds) throw new Error('Could not assemble package data for this product lot.')
      const { data, error } = await createProductLotDraftPackage({
        productLotId: scope.id,
        partId: ds.partId,
        partNumber: ds.partNumber,
        lotNumber: ds.lotNumber,
        // D-CERTPKG-16: the two quantities are stored blank, so they follow the record.
        formData: productLotDraftEntries(ds.entryDefaults, ds.autoFields.good_qty),
      }, profile?.id)
      if (error) throw error
      bumpPkgs()
      setDraftPkg(data)
    } catch (err) {
      setBuildError('Build failed: ' + (err.message || err))
    } finally {
      setBuilding(false)
    }
  }

  return (
    <div className="space-y-6">
      {/* Header block */}
      {isProductLot ? (
        <ProductLotHeader
          header={header}
          componentCount={components.length}
          canWrite={canWrite}
          profile={profile}
          pill={<CertPackagePill certStatus={certStatus} />}
          onBuild={buildProductLotDraft}
          building={building}
          buildError={buildError}
          onChanged={onChanged}
        />
      ) : (
      <div className="bg-gray-900 border border-gray-800 rounded-xl p-5">
        <div className="flex items-start justify-between flex-wrap gap-3">
          <div>
            <div className="flex items-center gap-3 flex-wrap">
              <span className="text-xl font-bold text-white font-mono">{header.wo_number}</span>
              <StatusPill status={header.status} />
              <CertPackagePill certStatus={certStatus} />
              {canWrite && (
                <button
                  onClick={() => setShowBuild(true)}
                  className="inline-flex items-center gap-1.5 px-3 py-1 bg-skynet-accent hover:bg-skynet-accent/80 rounded text-xs font-medium text-white"
                >
                  <FilePlus size={13} /> Build Cert Package
                </button>
              )}
            </div>
            {header.part && (
              <div className="mt-1 text-gray-300">
                <span className="font-semibold">{header.part.part_number}</span>
                {header.part.description && <span className="text-gray-500"> — {header.part.description}</span>}
              </div>
            )}
            <div className="mt-1 text-xs text-gray-500 flex flex-wrap gap-x-4 gap-y-0.5">
              {header.part?.drawing_revision && <span>Drawing Rev: <span className="text-gray-300">{header.part.drawing_revision}</span></span>}
              {header.part?.specification && <span>Spec: <span className="text-gray-300">{header.part.specification}</span></span>}
              <span>Customer: <span className="text-gray-300">{header.customer || '—'}</span></span>
              {header.po_number && <span>PO: <span className="text-gray-300">{header.po_number}</span></span>}
            </div>
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-center">
            <Metric label="Order" value={header.order_quantity ?? '—'} />
            <Metric label="Stock" value={header.stock_quantity ?? '—'} />
            <Metric label="Good" value={header.good_qty ?? '—'} />
            <Metric label="Bad" value={header.bad_qty ?? '—'} />
          </div>
        </div>

        {header.assemblies?.length > 0 && (
          <div className="mt-4 pt-4 border-t border-gray-800">
            <div className="text-xs uppercase tracking-wide text-gray-500 mb-2">Assembly Lots</div>
            <div className="flex flex-wrap gap-2">
              {header.assemblies.map((a) => (
                <div key={a.id} className="bg-gray-800 rounded-lg px-3 py-2 text-sm">
                  <span className="text-gray-300 font-medium">{a.part_number}</span>
                  {a.assembly_lot_number
                    ? <span className="ml-2 text-skynet-accent font-mono">{a.assembly_lot_number}</span>
                    : <span className="ml-2 text-gray-600">no lot</span>}
                  {a.assembly_completed_at && (
                    <span className="ml-2 text-xs text-gray-500">✓ {fmtDate(a.assembly_completed_at)}{a.assembly_completed_by_name ? ` · ${a.assembly_completed_by_name}` : ''}</span>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
      )}

      {/* Traceability table — one row per BOM component, expandable per source */}
      <div>
        <h2 className="text-sm font-semibold text-gray-300 uppercase tracking-wide mb-2">Traceability</h2>
        <div className="overflow-x-auto border border-gray-800 rounded-xl">
          <table className="w-full text-sm min-w-[960px]">
            <thead>
              <tr className="bg-gray-800/60 text-gray-400 text-xs uppercase tracking-wide">
                <th className="text-left px-3 py-2 font-medium">Part Number</th>
                <th className="text-left px-3 py-2 font-medium">Description</th>
                <th className="text-left px-3 py-2 font-medium">Source</th>
                <th className="text-left px-3 py-2 font-medium">Material + Heat/Lot #</th>
                <th className="text-left px-3 py-2 font-medium">PLN</th>
                <th className="text-left px-3 py-2 font-medium">FLN</th>
                <th className="text-left px-3 py-2 font-medium">Vendor Process Lots</th>
                <th className="text-center px-3 py-2 font-medium">Docs</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-800">
              {components.length === 0 && (
                <tr><td colSpan={8} className="px-3 py-6 text-center text-gray-500">No components on this {scopeNoun(scope)}.</td></tr>
              )}
              {components.map((c) => (
                <ComponentRow
                  key={c.key}
                  c={c}
                  status={statusByPart[c.part_id]}
                  chain={isProductLot ? lotChain(c.sources) : null}
                />
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* Documents — one collapsible section per BOM component, sources grouped inside */}
      <div>
        <h2 className="text-sm font-semibold text-gray-300 uppercase tracking-wide mb-2">Documents</h2>
        <div className="space-y-3">
          {isProductLot && (
            <ProductDocsPanel header={header} scope={scope} canWrite={canWrite} profile={profile} onChanged={onChanged} />
          )}
          {components.map((c) => (
            <ComponentDocGroup
              key={c.key}
              c={c}
              status={statusByPart[c.part_id]}
              canWrite={canWrite}
              profile={profile}
              scope={scope}
              onChanged={onChanged}
            />
          ))}
        </div>
      </div>

      {/* Cert Packages — permanent per-job package log */}
      <CertPackagesSection
        scope={scope}
        canWrite={canWrite}
        profile={profile}
        refreshKey={pkgRefresh}
        onEditDraft={setDraftPkg}
        onRegenerate={setDraftPkg}
      />

      {showBuild && (
        <BuildPackageModal
          trace={trace}
          statusByPart={statusByPart}
          profile={profile}
          onClose={() => setShowBuild(false)}
          onBuilt={(pkg) => { setShowBuild(false); bumpPkgs(); if (pkg) setDraftPkg(pkg) }}
        />
      )}
      {draftPkg && (
        <DraftFormModal
          pkg={draftPkg}
          profile={profile}
          onClose={() => setDraftPkg(null)}
          onSaved={() => { bumpPkgs() }}
          onApproved={() => { setDraftPkg(null); bumpPkgs() }}
        />
      )}
    </div>
  )
}

// D-CERT-14: the Product Lot view lives in its own file and is handed the shared
// report, so a product lot and a work order render through the same component.
function renderProductLotReport({ trace, canWrite, profile, onChanged }) {
  return <TraceabilityReport trace={trace} canWrite={canWrite} profile={profile} onChanged={onChanged} />
}

// D-CERT-15: documents that belong to the product itself on a product-lot record —
// the drawing set, the lot test record, a process cert with no component line.
// Stored with no part_id; they lead the package's document list.
function ProductDocsPanel({ header, scope, canWrite, profile, onChanged }) {
  const [open, setOpen] = useState(true)
  const [adding, setAdding] = useState(false)
  const docs = header.productDocs || []
  // AdditionalDocsList / AdditionalDocForm work on a component line; the product is
  // handed to them as a line with no part_id.
  const line = { part_id: null, part_number: header.part?.part_number || 'the product', additionalDocs: docs }

  return (
    <div className="border border-gray-800 rounded-lg overflow-hidden">
      <button onClick={() => setOpen((o) => !o)} className="w-full flex items-center justify-between px-4 py-3 bg-gray-900 hover:bg-gray-800/60 transition-colors">
        <div className="flex items-center gap-2 text-left">
          {open ? <ChevronDown size={16} className="text-gray-500" /> : <ChevronRight size={16} className="text-gray-500" />}
          <FileText size={15} className="text-skynet-accent" />
          <span className="text-white font-medium">{header.part?.part_number}</span>
          <span className="text-gray-500 text-sm">Product documents — drawing, test records, process certs</span>
        </div>
        <span className="text-xs text-gray-500">{docs.length} doc{docs.length === 1 ? '' : 's'}</span>
      </button>

      {open && (
        <div className="px-4 py-3 border-t border-gray-800 space-y-3">
          {docs.length === 0 && (
            <div className="text-sm text-gray-600">No product documents yet.</div>
          )}
          <AdditionalDocsList c={line} scope={scope} canWrite={canWrite} onChanged={onChanged} title="Product Documents" />
          {canWrite && !adding && (
            <button onClick={() => setAdding(true)} className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-gray-800 hover:bg-gray-700 border border-gray-700 rounded-lg text-sm text-gray-200">
              <FilePlus size={14} /> Add Product Documents
            </button>
          )}
          {canWrite && adding && (
            <AdditionalDocForm
              c={line}
              scope={scope}
              profile={profile}
              onClose={() => setAdding(false)}
              onUploaded={() => { setAdding(false); onChanged() }}
            />
          )}
        </div>
      )}
    </div>
  )
}

function Metric({ label, value }) {
  return (
    <div className="bg-gray-800 rounded-lg px-3 py-2 min-w-[64px]">
      <div className="text-lg font-bold text-white leading-none">{value}</div>
      <div className="text-[10px] uppercase tracking-wide text-gray-500 mt-1">{label}</div>
    </div>
  )
}

// Green/amber/red readiness dot for a component.
function StatusDot({ status }) {
  const color = status === 'ready' ? 'bg-skynet-green' : status === 'partial' ? 'bg-amber-400' : 'bg-red-500'
  const title = status === 'ready' ? 'All sources documented' : status === 'partial' ? 'Documentation gap' : 'No source linked'
  return <span title={title} className={`inline-block w-2 h-2 rounded-full shrink-0 ${color}`} />
}

// Cert-package status pill + click-to-open gap popover.
function CertPackagePill({ certStatus }) {
  const [open, setOpen] = useState(false)
  const ref = useRef(null)
  const ready = certStatus.overall === 'complete' && certStatus.totalCount > 0
  const nonReady = certStatus.components.filter((c) => c.status !== 'ready')

  useEffect(() => {
    const onDown = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false) }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [])

  return (
    <div className="relative" ref={ref}>
      <button
        onClick={() => setOpen((o) => !o)}
        className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded text-xs font-medium ${ready ? 'bg-skynet-green/20 text-skynet-green' : 'bg-amber-500/20 text-amber-300'}`}
      >
        {ready ? <ShieldCheck size={13} /> : <ClipboardList size={13} />}
        {ready
          ? 'Cert Package Ready'
          : `Cert Package Incomplete — ${certStatus.readyCount} of ${certStatus.totalCount} components ready`}
        <ChevronDown size={12} className={`transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>
      {open && (
        <div className="absolute left-0 top-full mt-1 w-80 max-h-96 overflow-y-auto bg-gray-800 border border-gray-700 rounded-lg shadow-xl z-50 p-3">
          {nonReady.length === 0 ? (
            <div className="text-sm text-skynet-green flex items-center gap-2"><Check size={14} /> Every component has a documented source.</div>
          ) : (
            <div className="space-y-2.5">
              <div className="text-xs uppercase tracking-wide text-gray-500">Components not ready ({nonReady.length})</div>
              {nonReady.map((c) => (
                <div key={c.part_id} className="text-sm">
                  <div className="flex items-center gap-2">
                    <StatusDot status={c.status} />
                    <span className="text-white font-medium">{c.part_number}</span>
                  </div>
                  <ul className="mt-0.5 ml-4 list-disc text-xs text-gray-400 space-y-0.5">
                    {c.gaps.map((g, i) => <li key={i}>{g}</li>)}
                  </ul>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

// Source-cell content (icon + label) for a single source.
function SourceLabel({ s }) {
  if (s.kind === 'lot') {
    return (
      <span className="inline-flex items-center gap-1 text-amber-300">
        <Package size={13} /> {s.vendor ? `Purchased — ${s.vendor}` : 'Manual lot'}
      </span>
    )
  }
  return (
    <span className="inline-flex items-center gap-1 flex-wrap">
      <span className="inline-flex items-center gap-1 text-sky-300"><Cpu size={13} /> Machined{s.machine_code ? ` — ${s.machine_code}` : ''}</span>
      {!s.native && s.linked_from_wo && (
        <span className="px-1.5 py-0.5 rounded bg-indigo-500/20 text-indigo-300 text-[10px] font-medium">from {s.linked_from_wo}</span>
      )}
    </span>
  )
}

// The six detail <td>s shared by inline single-source rows and expanded sub-rows.
function SourceDetailCells({ s }) {
  const dash = <span className="text-gray-600">—</span>
  return (
    <>
      <td className="px-3 py-2">
        {s.kind === 'lot'
          ? <span className="font-mono text-gray-200">{s.lot_number}</span>
          : (
            <span>
              {s.material_type && <span className="text-gray-400">{s.material_type}{s.bar_size ? ` ${s.bar_size}` : ''} </span>}
              {s.materialLots?.length ? <span className="font-mono text-gray-200">{s.materialLots.join(', ')}</span> : dash}
            </span>
          )}
      </td>
      <td className="px-3 py-2 font-mono text-xs">{s.kind === 'job' && s.pln?.length ? s.pln.join(', ') : dash}</td>
      <td className="px-3 py-2 font-mono text-xs">{s.kind === 'job' && s.fln?.length ? s.fln.join(', ') : dash}</td>
      <td className="px-3 py-2 text-xs">
        {s.kind === 'job' && s.vendorProcessLots?.length
          ? s.vendorProcessLots.map((v, i) => (
              <div key={i} className="whitespace-nowrap">
                <span className="text-gray-400 capitalize">{v.operation_type?.replace(/_/g, ' ')}</span>
                {v.vendor_name && <span className="text-gray-500"> · {v.vendor_name}</span>}
                {v.vendor_lot_number && <span className="text-gray-200 font-mono"> · {v.vendor_lot_number}</span>}
              </div>
            ))
          : dash}
      </td>
      <td className="px-3 py-2 text-center whitespace-nowrap">
        <span className={`inline-flex items-center gap-1 ${s.hasDocs ? 'text-skynet-green' : 'text-gray-500'}`}>
          {s.hasDocs && <Check size={13} />}{s.docCount}
        </span>
      </td>
    </>
  )
}

// D-CERT-17: on a product lot, a component's linked lots that form one chain — a
// receipt lot and the lot processed from it (plated, passivated…), each lot's parent
// being the one before — are the same pieces at two steps. Returns them receipt
// first, or null when the sources are anything else: one source, a job among them,
// or lots that are not one unbroken chain.
function lotChain(sources) {
  const lots = sources || []
  if (lots.length < 2 || lots.some((s) => s.kind !== 'lot')) return null
  const numbers = new Set(lots.map((s) => s.lot_number))
  if (numbers.size !== lots.length) return null
  const roots = lots.filter((s) => !s.parent_lot_number || !numbers.has(s.parent_lot_number))
  if (roots.length !== 1) return null
  const chain = [roots[0]]
  while (chain.length < lots.length) {
    const prev = chain[chain.length - 1]
    const next = lots.filter((s) => s.parent_lot_number === prev.lot_number)
    if (next.length !== 1) return null
    chain.push(next[0])
  }
  return chain
}

// D-CERT-17: the detail cells of a chain, shown as one line the way a machined job
// shows its material lot and vendor process lots: the receipt lot under Material +
// Heat/Lot #, each later lot under Vendor Process Lots with its process and vendor.
function ChainDetailCells({ chain, c }) {
  const dash = <span className="text-gray-600">—</span>
  return (
    <>
      <td className="px-3 py-2"><span className="font-mono text-gray-200">{chain[0].lot_number}</span></td>
      <td className="px-3 py-2 font-mono text-xs">{dash}</td>
      <td className="px-3 py-2 font-mono text-xs">{dash}</td>
      <td className="px-3 py-2 text-xs">
        {chain.slice(1).map((s) => (
          <div key={s.key} className="whitespace-nowrap">
            <span className="text-gray-400">{s.process_description || 'Processed'}</span>
            {s.vendor && <span className="text-gray-500"> · {s.vendor}</span>}
            <span className="text-gray-200 font-mono"> · {s.lot_number}</span>
          </div>
        ))}
      </td>
      <td className="px-3 py-2 text-center whitespace-nowrap">
        <span className={`inline-flex items-center gap-1 ${c.docsComplete ? 'text-skynet-green' : 'text-gray-400'}`}>
          {c.docsComplete && <Check size={13} />}{c.documentedSourceCount}/{c.sourceCount}
        </span>
      </td>
    </>
  )
}

// One BOM component = a main row (aggregate when multi-source, inline when
// single, or one line for a product lot's lot chain — D-CERT-17) + expandable
// per-source sub-rows.
function ComponentRow({ c, status, chain = null }) {
  const [open, setOpen] = useState(false)
  const multi = c.sourceCount > 1
  const sole = c.sourceCount === 1 ? c.sources[0] : null

  return (
    <>
      <tr className="text-gray-300 hover:bg-gray-800/30">
        <td className="px-3 py-2 font-medium text-white whitespace-nowrap">
          <div className="flex items-center gap-2">
            <StatusDot status={status} />
            {multi ? (
              <button onClick={() => setOpen((o) => !o)} className="text-gray-500 hover:text-white">
                {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
              </button>
            ) : (
              <span className="inline-block w-[14px]" />
            )}
            {c.part_number}
          </div>
        </td>
        <td className="px-3 py-2 text-gray-400 max-w-[220px] truncate" title={c.description}>{c.description || '—'}</td>
        {chain ? (
          <>
            <td className="px-3 py-2 whitespace-nowrap">
              <span className="flex items-center gap-2"><SourceLabel s={chain[0]} /><SourceChip c={c} /></span>
            </td>
            <ChainDetailCells chain={chain} c={c} />
          </>
        ) : sole ? (
          <>
            <td className="px-3 py-2 whitespace-nowrap">
              <span className="flex items-center gap-2"><SourceLabel s={sole} /><SourceChip c={c} /></span>
            </td>
            <SourceDetailCells s={sole} />
          </>
        ) : (
          <>
            <td className="px-3 py-2 whitespace-nowrap">
              <button onClick={() => setOpen((o) => !o)} className="hover:opacity-80"><SourceChip c={c} /></button>
            </td>
            <td className="px-3 py-2"><span className="text-gray-600">—</span></td>
            <td className="px-3 py-2"><span className="text-gray-600">—</span></td>
            <td className="px-3 py-2"><span className="text-gray-600">—</span></td>
            <td className="px-3 py-2"><span className="text-gray-600">—</span></td>
            <td className="px-3 py-2 text-center whitespace-nowrap">
              {c.sourceCount === 0
                ? <span className="text-gray-600">—</span>
                : (
                  <span className={`inline-flex items-center gap-1 ${c.docsComplete ? 'text-skynet-green' : 'text-gray-400'}`}>
                    {c.docsComplete && <Check size={13} />}{c.documentedSourceCount}/{c.sourceCount}
                  </span>
                )}
            </td>
          </>
        )}
      </tr>
      {multi && open && c.sources.map((s) => (
        <tr key={s.key} className="bg-gray-900/40 text-gray-300">
          <td className="px-3 py-2 pl-10 whitespace-nowrap text-xs">
            {s.kind === 'lot'
              ? <span className="font-mono text-skynet-accent">Lot {s.lot_number}</span>
              : <span className="font-mono text-gray-400">{s.job_number}</span>}
          </td>
          <td></td>
          <td className="px-3 py-2 whitespace-nowrap"><SourceLabel s={s} /></td>
          <SourceDetailCells s={s} />
        </tr>
      ))}
    </>
  )
}

function SourceChip({ c }) {
  return (
    <span className="px-2 py-0.5 rounded bg-gray-700/60 text-gray-300 text-xs whitespace-nowrap">{c.sourceSummary}</span>
  )
}

function DocLink({ label, sublabel, filePath, onDelete }) {
  return (
    <div className="flex items-center justify-between gap-2 bg-gray-800/60 rounded px-3 py-2">
      <button onClick={() => openDoc(filePath)} className="flex items-center gap-2 text-left text-sky-300 hover:text-sky-200 min-w-0">
        <FileText size={14} className="shrink-0" />
        <span className="truncate text-sm">{label}</span>
        <ExternalLink size={12} className="shrink-0 opacity-60" />
      </button>
      <div className="flex items-center gap-2 shrink-0">
        {sublabel && <span className="text-xs text-gray-500">{sublabel}</span>}
        {onDelete && (
          <button onClick={onDelete} className="text-gray-500 hover:text-red-400"><Trash2 size={13} /></button>
        )}
      </div>
    </div>
  )
}

function DocSection({ title, count, children }) {
  if (!count) return null
  return (
    <div>
      <div className="text-xs uppercase tracking-wide text-gray-500 mb-1.5">{title} ({count})</div>
      <div className="space-y-1.5">{children}</div>
    </div>
  )
}

// The document chain for one job source (read-only — these docs live on the job).
function JobDocs({ docs }) {
  const { jobDocs, materialCertDocs, outboundCerts } = docs
  const nothing = jobDocs.length + materialCertDocs.length + outboundCerts.length === 0
  return (
    <div className="space-y-3">
      {nothing && <div className="text-sm text-gray-600">No documents recorded on this job.</div>}
      <DocSection title="Job Documents" count={jobDocs.length}>
        {jobDocs.map((d) => <DocLink key={d.id} label={d.file_name || 'Document'} sublabel={d.status} filePath={d.file_path} />)}
      </DocSection>
      <DocSection title="Material Cert Documents" count={materialCertDocs.length}>
        {materialCertDocs.map((d) => <DocLink key={d.id} label={d.file_name || 'Material Cert'} sublabel={d.lot_number ? `Lot ${d.lot_number}` : docTypeLabel(d.document_type)} filePath={d.file_path} />)}
      </DocSection>
      <DocSection title="Outbound Vendor Certs" count={outboundCerts.length}>
        {outboundCerts.map((d, i) => <DocLink key={i} label={d.file_name} sublabel={d.operation_type?.replace(/_/g, ' ')} filePath={d.file_path} />)}
      </DocSection>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Per-component document section (collapsible) — sources grouped inside
// ---------------------------------------------------------------------------
function ComponentDocGroup({ c, status, canWrite, profile, scope, onChanged }) {
  const [open, setOpen] = useState(false)
  const [addingDoc, setAddingDoc] = useState(false)
  const isPurchased = c.part_type === 'purchased'
  // D-CERT-13: supplementary documents count toward the header total but are not a
  // source, so they never change documentedSourceCount / docsComplete.
  const additionalCount = (c.additionalDocs || []).length
  const totalDocs = c.sources.reduce((n, s) => n + (s.docCount || 0), 0) + additionalCount

  const addDocButton = (
    <button onClick={() => setAddingDoc(true)} disabled={addingDoc} className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-gray-800 hover:bg-gray-700 border border-gray-700 rounded-lg text-sm text-gray-200 disabled:opacity-50">
      <FilePlus size={14} /> Add Additional Documents
    </button>
  )

  return (
    <div className="border border-gray-800 rounded-lg overflow-hidden">
      <button onClick={() => setOpen((o) => !o)} className="w-full flex items-center justify-between px-4 py-3 bg-gray-900 hover:bg-gray-800/60 transition-colors">
        <div className="flex items-center gap-2 text-left">
          {open ? <ChevronDown size={16} className="text-gray-500" /> : <ChevronRight size={16} className="text-gray-500" />}
          <StatusDot status={status} />
          {isPurchased ? <Package size={15} className="text-amber-300" /> : <Cpu size={15} className="text-sky-300" />}
          <span className="text-white font-medium">{c.part_number}</span>
          <span className="text-gray-500 text-sm">{c.description}</span>
        </div>
        <div className="flex items-center gap-2">
          <SourceChip c={c} />
          <span className={`text-xs ${c.docsComplete ? 'text-skynet-green' : 'text-gray-500'}`}>
            {c.docsComplete && <Check size={12} className="inline mr-0.5" />}{c.documentedSourceCount}/{c.sourceCount} documented
          </span>
          <span className="text-xs text-gray-500">{totalDocs} doc{totalDocs === 1 ? '' : 's'}</span>
        </div>
      </button>

      {open && (
        <div className="px-4 py-3 border-t border-gray-800 space-y-3">
          {c.sources.length === 0 && (
            <div className="text-sm text-gray-600">No sources linked to this component yet.</div>
          )}
          {c.sources.map((s) => (
            s.kind === 'job'
              ? <JobSourceBlock key={s.key} s={s} scope={scope} canWrite={canWrite} onChanged={onChanged} />
              : <LotCard key={s.key} lot={s} canWrite={canWrite} profile={profile} scope={scope} onChanged={onChanged} />
          ))}

          <AdditionalDocsList c={c} scope={scope} canWrite={canWrite} onChanged={onChanged} />

          {canWrite && (
            <ComponentLinkArea c={c} profile={profile} scope={scope} onChanged={onChanged} extra={addDocButton} />
          )}
          {canWrite && addingDoc && (
            <AdditionalDocForm
              c={c}
              scope={scope}
              profile={profile}
              onClose={() => setAddingDoc(false)}
              onUploaded={() => { setAddingDoc(false); onChanged() }}
            />
          )}
        </div>
      )}
    </div>
  )
}

// D-CERT-13: supplementary documents on one component line of this work order —
// not tied to a job or a lot. Deletable by compliance/admin.
function AdditionalDocsList({ c, scope, canWrite, onChanged, title = 'Additional Documents' }) {
  const docs = c.additionalDocs || []
  const handleDelete = async (d) => {
    if (!confirm(`Remove "${d.file_name}" from ${c.part_number} on this ${scopeNoun(scope)}?`)) return
    const { error } = await deleteScopeDocument(scope, d.id, d.file_path)
    if (error) { alert('Delete failed: ' + error.message); return }
    onChanged()
  }
  return (
    <DocSection title={title} count={docs.length}>
      {docs.map((d) => (
        <DocLink
          key={d.id}
          label={d.file_name}
          sublabel={[docTypeLabel(d.document_type), d.notes].filter(Boolean).join(' · ')}
          filePath={d.file_path}
          onDelete={canWrite ? () => handleDelete(d) : null}
        />
      ))}
    </DocSection>
  )
}

// D-CERT-13: upload one or more supplementary documents onto a component line.
// One type + optional note applies to every file in the batch.
function AdditionalDocForm({ c, scope, profile, onClose, onUploaded }) {
  const [files, setFiles] = useState([])
  const [docType, setDocType] = useState('other')
  const [notes, setNotes] = useState('')
  const [uploading, setUploading] = useState(false)

  const handleUpload = async () => {
    if (files.length === 0) return
    setUploading(true)
    const failed = []
    for (const f of files) {
      try {
        const { error } = await uploadScopeDocument(scope, c.part_id, f, docType, notes.trim() || null, profile?.id)
        if (error) throw error
      } catch (err) {
        failed.push(`${f.name}: ${err.message || err}`)
      }
    }
    setUploading(false)
    if (failed.length) alert('Some documents did not upload:\n' + failed.join('\n'))
    if (failed.length < files.length) onUploaded()
  }

  return (
    <div className="bg-gray-800/40 border border-gray-800 rounded-lg p-3 space-y-2">
      <div className="flex items-center justify-between gap-2">
        <div className="text-sm text-gray-200 inline-flex items-center gap-1.5">
          <FilePlus size={14} className="text-sky-300" /> Add documents to {c.part_number} on this {scopeNoun(scope)}
        </div>
        <button onClick={onClose} disabled={uploading} className="text-gray-500 hover:text-white disabled:opacity-50"><X size={14} /></button>
      </div>
      <div className="flex items-center gap-2 flex-wrap">
        <select value={docType} onChange={(e) => setDocType(e.target.value)} className="px-2 py-1.5 bg-gray-800 border border-gray-700 rounded text-xs text-white focus:outline-none focus:border-skynet-accent">
          {DOC_TYPES.map((d) => <option key={d.value} value={d.value}>{d.label}</option>)}
        </select>
        <input
          type="text"
          value={notes}
          onChange={(e) => setNotes(e.target.value)}
          placeholder="Note (optional)"
          className="px-2 py-1.5 bg-gray-800 border border-gray-700 rounded text-xs text-white w-48 focus:outline-none focus:border-skynet-accent"
        />
        <input
          type="file"
          multiple
          onChange={(e) => setFiles(Array.from(e.target.files || []))}
          className="text-xs text-gray-400 file:mr-2 file:px-2 file:py-1 file:bg-gray-700 file:text-white file:border-0 file:rounded file:cursor-pointer"
        />
        <button onClick={handleUpload} disabled={files.length === 0 || uploading} className="inline-flex items-center gap-1 px-3 py-1.5 bg-skynet-accent hover:bg-skynet-accent/80 disabled:opacity-50 text-white text-xs rounded">
          {uploading ? <Loader2 size={12} className="animate-spin" /> : <Upload size={12} />} Upload{files.length > 1 ? ` ${files.length}` : ''}
        </button>
      </div>
      <div className="text-xs text-gray-500">
        Applies to this {scopeNoun(scope)} only. Included in cert packages built for it; does not change the component's documented status.
      </div>
    </div>
  )
}

// An unlabeled lot list (PLN/FLN) for a job source header. Values are comma-joined
// and already deduplicated upstream. No text label — color alone identifies the
// lot type (cyan = production, emerald = finishing). Renders nothing when absent.
function JobLotPiece({ values, colorClass }) {
  if (!values?.length) return null
  return <span className={`text-xs font-medium ${colorClass}`}>{values.join(', ')}</span>
}

// A job source's read-only doc chain, with a header (+ linked/unlink controls).
function JobSourceBlock({ s, scope, canWrite, onChanged }) {
  const handleUnlink = async () => {
    const from = s.linked_from_wo || (scope?.kind === 'product_lot' ? 'a standalone job' : 'another WO')
    if (!confirm(`Unlink job ${s.job_number} (from ${from}) from this cert package?`)) return
    const { error } = await unlinkJobFromScope(scope, s.link_id)
    if (error) { alert('Unlink failed: ' + error.message); return }
    onChanged()
  }
  return (
    <div className="bg-gray-800/40 border border-gray-800 rounded-lg p-3">
      <div className="flex items-center justify-between flex-wrap gap-2 mb-2">
        <div className="flex items-center gap-2 text-sm">
          <Cpu size={14} className="text-sky-300" />
          <span className="font-mono text-gray-200">{s.job_number}</span>
          {s.machine_code && <span className="text-gray-500 text-xs">{s.machine_code}</span>}
          {!s.native && s.linked_from_wo && (
            <span className="px-1.5 py-0.5 rounded bg-indigo-500/20 text-indigo-300 text-[10px] font-medium">from {s.linked_from_wo}</span>
          )}
          <span className="text-gray-600 text-xs">qty {s.qty ?? '—'}</span>
          <JobLotPiece values={s.pln} colorClass="text-cyan-300" />
          <JobLotPiece values={s.fln} colorClass="text-emerald-300" />
        </div>
        {canWrite && !s.native && s.link_id && (
          <button onClick={handleUnlink} className="text-xs text-gray-500 hover:text-red-400 inline-flex items-center gap-1">
            <X size={12} /> Unlink job
          </button>
        )}
      </div>
      <JobDocs docs={s.docs} />
    </div>
  )
}

// Link controls that appear on every component. Purchased → lot linking only.
// Manufactured → "Link SkyNet Job" (cross-WO) + "Manual Lot Record" (legacy).
function ComponentLinkArea({ c, profile, scope, onChanged, extra = null }) {
  const linkedLotIds = c.sources.filter((s) => s.kind === 'lot').map((s) => s.lot_id)

  if (c.part_type === 'purchased') {
    return (
      <LotLinkerToggle
        partId={c.part_id}
        partNumber={c.part_number}
        scope={scope}
        profile={profile}
        linkedLotIds={linkedLotIds}
        onChanged={onChanged}
        extra={extra}
      />
    )
  }
  return (
    <ManufacturedLinkPanel
      c={c}
      profile={profile}
      scope={scope}
      linkedLotIds={linkedLotIds}
      onChanged={onChanged}
      extra={extra}
    />
  )
}

function LotLinkerToggle({ partId, partNumber, scope, profile, linkedLotIds, onChanged, label = 'Link Lot', legacy = false, extra = null }) {
  const [show, setShow] = useState(false)
  if (show) {
    return (
      <LotLinker
        partId={partId}
        partNumber={partNumber}
        scope={scope}
        profile={profile}
        linkedLotIds={linkedLotIds}
        legacy={legacy}
        onClose={() => setShow(false)}
        onLinked={() => { setShow(false); onChanged() }}
      />
    )
  }
  return (
    <div className="flex items-center gap-2 flex-wrap">
      <button onClick={() => setShow(true)} className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-gray-800 hover:bg-gray-700 border border-gray-700 rounded-lg text-sm text-gray-200">
        <Link2 size={14} /> {label}
      </button>
      {extra}
    </div>
  )
}

// Manufactured component: two sourcing paths.
function ManufacturedLinkPanel({ c, profile, scope, linkedLotIds, onChanged, extra = null }) {
  const [mode, setMode] = useState(null) // null | 'job' | 'lot'
  // On a product lot a part typed "manufactured" may simply have been bought this
  // time, so its lot path is the ordinary receive / link flow, not the legacy record.
  const purchasedLotFlow = scope?.kind === 'product_lot'

  if (mode === 'job') {
    return (
      <JobLinker
        component={c}
        scope={scope}
        profile={profile}
        onClose={() => setMode(null)}
        onLinked={() => { setMode(null); onChanged() }}
      />
    )
  }
  if (mode === 'lot') {
    return (
      <LotLinker
        partId={c.part_id}
        partNumber={c.part_number}
        scope={scope}
        profile={profile}
        linkedLotIds={linkedLotIds}
        legacy={!purchasedLotFlow}
        onClose={() => setMode(null)}
        onLinked={() => { setMode(null); onChanged() }}
      />
    )
  }
  return (
    <div className="flex items-center gap-2 flex-wrap">
      <button onClick={() => setMode('job')} className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-gray-800 hover:bg-gray-700 border border-gray-700 rounded-lg text-sm text-gray-200">
        <Link2 size={14} /> Link SkyNet Job
      </button>
      <button onClick={() => setMode('lot')} className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-gray-800 hover:bg-gray-700 border border-gray-700 rounded-lg text-sm text-gray-200">
        <ClipboardList size={14} /> {purchasedLotFlow ? 'Link Lot' : 'Manual Lot Record'}
      </button>
      {extra}
    </div>
  )
}

// Search a job by lot number, confirm, and link it into this WO's cert package.
function JobLinker({ component, scope, profile, onClose, onLinked }) {
  const [term, setTerm] = useState('')
  const [results, setResults] = useState(null)
  const [searching, setSearching] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const runSearch = async (e) => {
    e?.preventDefault()
    if (!term.trim()) return
    setSearching(true); setError('')
    try {
      setResults(await findJobByLotNumber(term))
    } finally {
      setSearching(false)
    }
  }

  const doLink = async (jobId) => {
    setBusy(true); setError('')
    try {
      const { error } = await linkJobToScope(scope, jobId, null, profile?.id)
      if (error && !String(error.message).includes('duplicate')) throw error
      onLinked()
    } catch (err) {
      setError('Link failed: ' + (err.message || err))
    } finally {
      setBusy(false)
    }
  }

  // Only jobs that actually produced THIS component can be linked here.
  const matching = (results || []).filter((r) => r.component_id === component.part_id)
  const otherPartCount = (results || []).length - matching.length

  return (
    <div className="bg-gray-900 border border-gray-700 rounded-lg p-3 space-y-3">
      <div className="flex items-center justify-between">
        <span className="text-sm font-medium text-white">Link a SkyNet job — {component.part_number}</span>
        <button onClick={onClose} className="text-gray-500 hover:text-white"><X size={16} /></button>
      </div>

      {error && <div className="text-xs text-red-300 bg-red-900/20 border border-red-800/50 rounded p-2">{error}</div>}

      <form onSubmit={runSearch} className="flex gap-2">
        <div className="relative flex-1">
          <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-500" />
          <input value={term} onChange={(e) => setTerm(e.target.value)} placeholder="Search by production, finishing, or material lot #…" className="w-full pl-8 pr-3 py-2 bg-gray-800 border border-gray-700 rounded text-sm text-white focus:outline-none focus:border-skynet-accent" />
        </div>
        <button type="submit" disabled={searching || !term.trim()} className="px-3 py-2 bg-skynet-accent hover:bg-skynet-accent/80 disabled:opacity-50 text-white text-xs rounded inline-flex items-center gap-1">
          {searching ? <Loader2 size={14} className="animate-spin" /> : <Search size={14} />} Search
        </button>
      </form>

      {results !== null && (
        <div className="space-y-2">
          {matching.length === 0 && (
            <div className="text-sm text-gray-600">
              No jobs producing {component.part_number} matched "{term}".
              {otherPartCount > 0 && <span className="text-gray-500"> ({otherPartCount} job{otherPartCount === 1 ? '' : 's'} matched other parts.)</span>}
            </div>
          )}
          {matching.map((r) => (
            <div key={r.job_id} className="border border-gray-800 rounded-lg p-3 bg-gray-800/40">
              <div className="flex items-center justify-between flex-wrap gap-2">
                <div className="text-sm">
                  <span className="font-mono text-gray-200 font-semibold">{r.job_number}</span>
                  {r.wo_number && <span className="ml-2 text-sky-300">{r.wo_number}</span>}
                  <span className="ml-2 text-gray-400">{r.part_number}</span>
                </div>
                <button disabled={busy} onClick={() => doLink(r.job_id)} className="px-2.5 py-1 bg-skynet-accent hover:bg-skynet-accent/80 disabled:opacity-50 text-white text-xs rounded inline-flex items-center gap-1">
                  <Link2 size={12} /> Link
                </button>
              </div>
              <div className="mt-1 text-xs text-gray-500 flex flex-wrap gap-x-3 gap-y-0.5">
                {r.production_lot_number && <span>PLN {r.production_lot_number}</span>}
                {r.finishing_lot_number && <span>FLN {r.finishing_lot_number}</span>}
                {r.materialLots?.length > 0 && <span>Material {r.materialLots.join(', ')}</span>}
                {r.matched_lot && <span className="text-gray-600">matched {r.matched_on}: {r.matched_lot}</span>}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

function LotCard({ lot, canWrite, profile, scope, onChanged }) {
  const [uploading, setUploading] = useState(false)
  const [file, setFile] = useState(null)
  const [docType, setDocType] = useState('coc')

  const handleUnlink = async () => {
    if (!confirm(`Unlink lot ${lot.lot_number} from this ${scopeNoun(scope)}? (The lot and its documents are kept.)`)) return
    const { error } = await unlinkLotFromScope(scope, lot.lot_id)
    if (error) { alert('Unlink failed: ' + error.message); return }
    onChanged()
  }

  const handleUpload = async () => {
    if (!file) return
    setUploading(true)
    try {
      const { error } = await uploadLotDocument(lot.lot_id, file, docType, profile?.id)
      if (error) throw error
      setFile(null)
      onChanged()
    } catch (err) {
      alert('Upload failed: ' + (err.message || err))
    } finally {
      setUploading(false)
    }
  }

  const handleDeleteDoc = async (doc) => {
    if (!confirm(`Remove "${doc.file_name}"?`)) return
    const { error } = await deleteLotDocument(doc.id, doc.file_path)
    if (error) { alert('Delete failed: ' + error.message); return }
    onChanged()
  }

  return (
    <div className="bg-gray-800/40 border border-gray-800 rounded-lg p-3">
      <div className="flex items-center justify-between flex-wrap gap-2">
        <div className="text-sm">
          <Package size={13} className="inline text-amber-300 mr-1" />
          <span className="font-mono text-skynet-accent font-semibold">{lot.lot_number}</span>
          {lot.vendor ? <span className="ml-2 text-gray-400">{lot.vendor}</span> : <span className="ml-2 text-gray-600 text-xs italic">manual/legacy lot</span>}
          {lot.po_number && <span className="ml-2 text-gray-600 text-xs">PO {lot.po_number}</span>}
          {lot.quantity != null && <span className="ml-2 text-gray-600 text-xs">qty {lot.quantity}</span>}
          {lot.received_at && <span className="ml-2 text-gray-600 text-xs">rcvd {fmtDate(lot.received_at)}</span>}
        </div>
        <div className="flex items-center gap-3">
          {(lot.documents || []).length === 0 && <span className="text-xs text-amber-400">no documents</span>}
          {canWrite && (
            <button onClick={handleUnlink} className="text-xs text-gray-500 hover:text-red-400 inline-flex items-center gap-1">
              <X size={12} /> Unlink
            </button>
          )}
        </div>
      </div>

      {lot.parent_lot_id && lot.process_description && (
        <div className="mt-1 text-xs text-gray-500 flex items-center gap-1"><GitBranch size={11} /> {lot.process_description}</div>
      )}

      <div className="mt-2 space-y-1.5">
        {(lot.documents || []).map((d) => (
          <DocLink
            key={d.id}
            label={d.file_name}
            sublabel={docTypeLabel(d.document_type)}
            filePath={d.file_path}
            onDelete={canWrite ? () => handleDeleteDoc(d) : null}
          />
        ))}
      </div>

      {canWrite && (
        <div className="mt-2 flex items-center gap-2 flex-wrap">
          <select value={docType} onChange={(e) => setDocType(e.target.value)} className="px-2 py-1.5 bg-gray-800 border border-gray-700 rounded text-xs text-white focus:outline-none focus:border-skynet-accent">
            {DOC_TYPES.map((d) => <option key={d.value} value={d.value}>{d.label}</option>)}
          </select>
          <input type="file" onChange={(e) => setFile(e.target.files?.[0] || null)} className="text-xs text-gray-400 file:mr-2 file:px-2 file:py-1 file:bg-gray-700 file:text-white file:border-0 file:rounded file:cursor-pointer" />
          <button onClick={handleUpload} disabled={!file || uploading} className="inline-flex items-center gap-1 px-3 py-1.5 bg-skynet-accent hover:bg-skynet-accent/80 disabled:opacity-50 text-white text-xs rounded">
            {uploading ? <Loader2 size={12} className="animate-spin" /> : <Upload size={12} />} Upload
          </button>
        </div>
      )}
    </div>
  )
}

// Link an existing lot OR receive a new one, then link it to the WO.
function LotLinker({ partId, partNumber, scope, profile, linkedLotIds, legacy = false, onClose, onLinked }) {
  const [lots, setLots] = useState(null)
  const [search, setSearch] = useState('')
  const [busy, setBusy] = useState(false)
  const [showReceive, setShowReceive] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    ;(async () => setLots(await getComponentLotsForPart(partId)))()
  }, [partId])

  const linkedSet = new Set(linkedLotIds)
  const filtered = (lots || []).filter((l) =>
    !search.trim() || l.lot_number?.toLowerCase().includes(search.trim().toLowerCase())
  )

  const doLink = async (lotId) => {
    setBusy(true); setError('')
    try {
      const { error } = await linkLotToScope(scope, lotId, profile?.id)
      if (error && !String(error.message).includes('duplicate')) throw error
      onLinked()
    } catch (err) {
      setError('Link failed: ' + (err.message || err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="bg-gray-900 border border-gray-700 rounded-lg p-3 space-y-3">
      <div className="flex items-center justify-between">
        <span className="text-sm font-medium text-white">{legacy ? 'Manual / legacy lot record' : 'Link a lot'} — {partNumber}</span>
        <button onClick={onClose} className="text-gray-500 hover:text-white"><X size={16} /></button>
      </div>
      {legacy && !showReceive && (
        <div className="text-xs text-gray-500">Pre-SkyNet or legacy production: link an existing manual lot record or create a new one.</div>
      )}

      {error && <div className="text-xs text-red-300 bg-red-900/20 border border-red-800/50 rounded p-2">{error}</div>}

      {!showReceive && (
        <>
          <div className="relative">
            <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-500" />
            <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Filter existing lots…" className="w-full pl-8 pr-3 py-2 bg-gray-800 border border-gray-700 rounded text-sm text-white focus:outline-none focus:border-skynet-accent" />
          </div>
          <div className="max-h-52 overflow-y-auto divide-y divide-gray-800 border border-gray-800 rounded">
            {lots === null && <div className="p-3 text-gray-500 text-sm flex items-center gap-2"><Loader2 size={14} className="animate-spin" /> Loading lots…</div>}
            {lots !== null && filtered.length === 0 && <div className="p-3 text-gray-600 text-sm">No lots for this part yet — {legacy ? 'create a manual record' : 'receive a new one'} below.</div>}
            {filtered.map((l) => {
              const already = linkedSet.has(l.id)
              return (
                <div key={l.id} className="flex items-center justify-between px-3 py-2">
                  <div className="text-sm">
                    <span className="font-mono text-gray-200">{l.lot_number}</span>
                    {l.vendor && <span className="ml-2 text-gray-500 text-xs">{l.vendor}</span>}
                    {l.parent_lot_number && <span className="ml-2 text-gray-600 text-xs">← {l.parent_lot_number}</span>}
                    <span className="ml-2 text-gray-600 text-xs">{l.documentCount} doc{l.documentCount === 1 ? '' : 's'}</span>
                  </div>
                  {already
                    ? <span className="text-xs text-gray-600">linked</span>
                    : <button disabled={busy} onClick={() => doLink(l.id)} className="px-2.5 py-1 bg-skynet-accent hover:bg-skynet-accent/80 disabled:opacity-50 text-white text-xs rounded inline-flex items-center gap-1"><Link2 size={12} /> Link</button>}
                </div>
              )
            })}
          </div>
          <button onClick={() => setShowReceive(true)} className="inline-flex items-center gap-1.5 text-sm text-skynet-accent hover:text-skynet-accent/80">
            <Plus size={14} /> {legacy ? 'New Manual Lot Record' : 'Receive New Lot'}
          </button>
        </>
      )}

      {showReceive && (
        <ReceiveLotForm
          partId={partId}
          profile={profile}
          existingLots={lots || []}
          legacy={legacy}
          onCancel={() => setShowReceive(false)}
          onCreated={async (newLotId) => { await doLink(newLotId) }}
        />
      )}
    </div>
  )
}

function ReceiveLotForm({ partId, profile, existingLots, legacy = false, onCancel, onCreated }) {
  const [form, setForm] = useState({
    lot_number: '', vendor: '', po_number: '', quantity: '', received_at: '',
    parent_lot_id: '', process_description: '', notes: '',
  })
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const set = (k, v) => setForm((f) => ({ ...f, [k]: v }))

  const submit = async () => {
    if (!form.lot_number.trim()) { setError('Lot number is required.'); return }
    setSaving(true); setError('')
    try {
      const { data, error } = await createComponentLot({ ...form, part_id: partId }, profile?.id)
      if (error) throw error
      await onCreated(data.id)
    } catch (err) {
      setError('Create failed: ' + (err.message || err))
      setSaving(false)
    }
  }

  const input = 'w-full px-2.5 py-2 bg-gray-800 border border-gray-700 rounded text-sm text-white focus:outline-none focus:border-skynet-accent'

  return (
    <div className="space-y-2.5">
      {legacy && <div className="text-xs text-gray-500">Recording a manual lot for pre-SkyNet / legacy production. Attach its documents after saving.</div>}
      {error && <div className="text-xs text-red-300 bg-red-900/20 border border-red-800/50 rounded p-2">{error}</div>}
      <div className="grid grid-cols-2 gap-2.5">
        <div>
          <label className="text-[10px] uppercase tracking-wide text-gray-500">Lot Number *</label>
          <input value={form.lot_number} onChange={(e) => set('lot_number', e.target.value)} className={input} />
        </div>
        <div>
          <label className="text-[10px] uppercase tracking-wide text-gray-500">Vendor</label>
          <input value={form.vendor} onChange={(e) => set('vendor', e.target.value)} className={input} />
        </div>
        <div>
          <label className="text-[10px] uppercase tracking-wide text-gray-500">PO Number</label>
          <input value={form.po_number} onChange={(e) => set('po_number', e.target.value)} className={input} />
        </div>
        <div>
          <label className="text-[10px] uppercase tracking-wide text-gray-500">Quantity</label>
          <input type="number" value={form.quantity} onChange={(e) => set('quantity', e.target.value)} className={input} />
        </div>
        <div>
          <label className="text-[10px] uppercase tracking-wide text-gray-500">{legacy ? 'Production Date' : 'Received Date'}</label>
          <input type="date" value={form.received_at} onChange={(e) => set('received_at', e.target.value)} className={input} />
        </div>
        <div>
          <label className="text-[10px] uppercase tracking-wide text-gray-500">Parent Lot (optional)</label>
          <select value={form.parent_lot_id} onChange={(e) => set('parent_lot_id', e.target.value)} className={input}>
            <option value="">— none —</option>
            {existingLots.map((l) => <option key={l.id} value={l.id}>{l.lot_number}</option>)}
          </select>
        </div>
      </div>
      {form.parent_lot_id && (
        <div>
          <label className="text-[10px] uppercase tracking-wide text-gray-500">Process (parent → this lot)</label>
          <input value={form.process_description} onChange={(e) => set('process_description', e.target.value)} placeholder="e.g. cad plating, passivation…" className={input} />
        </div>
      )}
      <div>
        <label className="text-[10px] uppercase tracking-wide text-gray-500">Notes</label>
        <input value={form.notes} onChange={(e) => set('notes', e.target.value)} className={input} />
      </div>
      <div className="flex justify-end gap-2 pt-1">
        <button onClick={onCancel} disabled={saving} className="px-3 py-1.5 text-sm text-gray-400 hover:text-white">Cancel</button>
        <button onClick={submit} disabled={saving} className="inline-flex items-center gap-1.5 px-4 py-1.5 bg-skynet-accent hover:bg-skynet-accent/80 disabled:opacity-50 text-white text-sm rounded">
          {saving ? <Loader2 size={14} className="animate-spin" /> : <Plus size={14} />} {legacy ? 'Save & Link' : 'Receive & Link'}
        </button>
      </div>
    </div>
  )
}

// ===========================================================================
// LOT SEARCH VIEW
// ===========================================================================
function LotSearchView({ canWrite, profile }) {
  const [term, setTerm] = useState('')
  const [result, setResult] = useState(null)
  const [searching, setSearching] = useState(false)
  const [jumpWoId, setJumpWoId] = useState(null)
  const [jumpProductLotId, setJumpProductLotId] = useState(null)

  const run = async (e) => {
    e?.preventDefault()
    if (!term.trim()) return
    setSearching(true)
    try {
      setResult(await searchLot(term))
    } finally {
      setSearching(false)
    }
  }

  // Jumping to a WO swaps this view into an embedded WO report.
  if (jumpWoId) {
    return (
      <div>
        <button onClick={() => setJumpWoId(null)} className="text-gray-400 hover:text-white text-sm mb-3 flex items-center gap-1">
          <ArrowRight size={14} className="rotate-180" /> Back to lot search
        </button>
        <WorkOrderView canWrite={canWrite} profile={profile} initialWoId={jumpWoId} />
      </div>
    )
  }

  // D-CERT-16: a product-lot hit opens that cert record the same way.
  if (jumpProductLotId) {
    return (
      <div>
        <button onClick={() => setJumpProductLotId(null)} className="text-gray-400 hover:text-white text-sm mb-3 flex items-center gap-1">
          <ArrowRight size={14} className="rotate-180" /> Back to lot search
        </button>
        <ProductLotView canWrite={canWrite} profile={profile} initialProductLotId={jumpProductLotId} renderReport={renderProductLotReport} />
      </div>
    )
  }

  const grouped = groupHits(result?.hits || [])

  return (
    <div className="space-y-5">
      <form onSubmit={run} className="flex gap-2">
        <div className="relative flex-1">
          <Search size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-500" />
          <input
            value={term}
            onChange={(e) => setTerm(e.target.value)}
            placeholder="Enter a lot number (component, material, production, finishing, vendor, assembly)…"
            className="w-full pl-9 pr-3 py-2.5 bg-gray-800 border border-gray-700 rounded-lg text-white text-sm focus:outline-none focus:border-skynet-accent"
          />
        </div>
        <button type="submit" disabled={searching || !term.trim()} className="px-5 py-2.5 bg-skynet-accent hover:bg-skynet-accent/80 disabled:opacity-50 text-white text-sm font-medium rounded-lg flex items-center gap-2">
          {searching ? <Loader2 size={16} className="animate-spin" /> : <Search size={16} />} Search
        </button>
      </form>

      {result && (
        <div className="space-y-5">
          <div className="text-sm text-gray-500">{result.hits.length} hit{result.hits.length === 1 ? '' : 's'} for "{result.query}"</div>
          {result.hits.length === 0 && (
            <div className="text-gray-500 text-sm py-8 text-center border border-gray-800 rounded-lg">No lots found matching "{result.query}".</div>
          )}
          {grouped.map(([typeLabel, hits]) => (
            <div key={typeLabel}>
              <h3 className="text-xs font-semibold uppercase tracking-wide text-gray-400 mb-2">{typeLabel} ({hits.length})</h3>
              <div className="space-y-2">
                {hits.map((h, i) => <LotHitCard key={i} hit={h} onJumpWO={setJumpWoId} onJumpProductLot={setJumpProductLotId} />)}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

function groupHits(hits) {
  const map = new Map()
  for (const h of hits) {
    const key = h.typeLabel
    if (!map.has(key)) map.set(key, [])
    map.get(key).push(h)
  }
  return [...map.entries()]
}

function LotHitCard({ hit, onJumpWO, onJumpProductLot }) {
  const isComponentLot = hit.type === 'component_lot'
  return (
    <div className="border border-gray-800 rounded-lg p-3 bg-gray-900">
      <div className="flex items-center justify-between flex-wrap gap-2">
        <div className="flex items-center gap-2">
          <span className="font-mono text-skynet-accent font-semibold">{hit.lot_number}</span>
          {hit.exact && <span className="text-[10px] px-1.5 py-0.5 rounded bg-skynet-green/20 text-skynet-green">exact</span>}
          {hit.part_number && <span className="text-gray-300 text-sm">{hit.part_number}</span>}
        </div>
        {hit.wo_number && (
          <button onClick={() => hit.work_order_id && onJumpWO(hit.work_order_id)} className="inline-flex items-center gap-1 text-sky-300 hover:text-sky-200 text-sm">
            {hit.wo_number} <ArrowRight size={13} />
          </button>
        )}
        {hit.product_lot_id && (
          <button onClick={() => onJumpProductLot?.(hit.product_lot_id)} className="inline-flex items-center gap-1 text-sky-300 hover:text-sky-200 text-sm">
            Open product lot <ArrowRight size={13} />
          </button>
        )}
      </div>

      <div className="mt-1 text-xs text-gray-500 flex flex-wrap gap-x-3 gap-y-0.5">
        {hit.job_number && <span>Job {hit.job_number}</span>}
        {hit.customer && <span>{hit.customer}</span>}
        {hit.vendor && <span>Vendor: {hit.vendor}</span>}
        {hit.po_number && <span>PO {hit.po_number}</span>}
        {hit.material_type && <span>{hit.material_type}{hit.bar_size ? ` ${hit.bar_size}` : ''}</span>}
        {hit.received_at && <span>rcvd {fmtDate(hit.received_at)}</span>}
      </div>

      {/* Component-lot lineage strip + WO links */}
      {isComponentLot && hit.lineage?.length > 0 && (
        <div className="mt-2">
          <div className="flex items-center flex-wrap gap-1.5">
            {[...hit.lineage]
              .sort((a, b) => (a.parent_lot_id ? 1 : 0) - (b.parent_lot_id ? 1 : 0))
              .map((l, idx, arr) => (
                <span key={l.id} className="flex items-center gap-1.5">
                  <span className={`px-2 py-1 rounded text-xs font-mono ${l.id === hit.lot_id ? 'bg-skynet-accent/20 text-skynet-accent border border-skynet-accent/40' : 'bg-gray-800 text-gray-300'}`}>
                    {l.lot_number}
                    {l.documentCount > 0 && <span className="ml-1 text-gray-500">({l.documentCount})</span>}
                  </span>
                  {idx < arr.length - 1 && <ArrowRight size={12} className="text-gray-600" />}
                </span>
              ))}
          </div>
          {hit.workOrders?.length > 0 && (
            <div className="mt-2 flex flex-wrap gap-1.5">
              {hit.workOrders.map((w) => (
                <button key={w.id} onClick={() => onJumpWO(w.id)} className="inline-flex items-center gap-1 px-2 py-1 bg-gray-800 hover:bg-gray-700 rounded text-xs text-sky-300">
                  {w.wo_number} <ArrowRight size={11} />
                </button>
              ))}
            </div>
          )}
          {hit.productLots?.length > 0 && (
            <div className="mt-2 flex flex-wrap gap-1.5">
              {hit.productLots.map((p) => (
                <button key={p.id} onClick={() => onJumpProductLot?.(p.id)} className="inline-flex items-center gap-1 px-2 py-1 bg-gray-800 hover:bg-gray-700 rounded text-xs text-sky-300">
                  {p.part_number} · lot {p.lot_number} <ArrowRight size={11} />
                </button>
              ))}
            </div>
          )}
          {hit.documents?.length > 0 && (
            <div className="mt-2 space-y-1.5">
              {hit.documents.map((d) => (
                <DocLink key={d.id} label={d.file_name} sublabel={docTypeLabel(d.document_type)} filePath={d.file_path} />
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

// ===========================================================================
// CERT PACKAGE — Phase 2 (build / sign / log)
// ===========================================================================

// Collect the distinct jobs (native + linked) across the traceability payload,
// each tagged with its component's docs-ready status.
function jobsFromTrace(trace, statusByPart) {
  const seen = new Set()
  const jobs = []
  for (const c of trace.components || []) {
    for (const s of c.sources || []) {
      if (s.kind !== 'job' || seen.has(s.job_id)) continue
      seen.add(s.job_id)
      jobs.push({
        job_id: s.job_id,
        job_number: s.job_number,
        fln: (s.fln || []).join(', '),
        pln: (s.pln || []).join(', '),
        machine_code: s.machine_code,
        qty: s.qty,
        native: s.native,
        linked_from_wo: s.linked_from_wo,
        component_part_number: c.part_number,
        status: statusByPart[c.part_id],
      })
    }
  }
  return jobs
}

// Modal backdrops never close the modal — an accidental click outside must not
// discard in-progress entry. Every modal closes via its X / Cancel / Close
// control only.
const modalShell = 'fixed inset-0 bg-black/70 flex items-center justify-center z-50 p-4'
const modalCard = 'bg-gray-900 rounded-xl border border-gray-700 w-full max-w-3xl max-h-[88vh] overflow-hidden flex flex-col'

// ---------------------------------------------------------------------------
// My Signature settings
// ---------------------------------------------------------------------------
function SignatureModal({ profile, onClose }) {
  const [sig, setSig] = useState(null)
  const [loading, setLoading] = useState(true)
  const [title, setTitle] = useState('')
  const [sigFile, setSigFile] = useState(null)
  const [sigPreview, setSigPreview] = useState(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    (async () => {
      const s = await getMySignature(profile?.id)
      setSig(s)
      setTitle(s?.title || '')
      if (s?.signature_image_path) setSigPreview(await getDocumentUrl(s.signature_image_path))
      setLoading(false)
    })()
  }, [profile?.id])

  const save = async () => {
    setSaving(true); setError('')
    try {
      const { error } = await saveMySignature(profile?.id, { signatureFile: sigFile, title })
      if (error) throw error
      onClose()
    } catch (err) {
      setError('Save failed: ' + (err.message || err))
      setSaving(false)
    }
  }

  const input = 'w-full px-2.5 py-2 bg-gray-800 border border-gray-700 rounded text-sm text-white focus:outline-none focus:border-skynet-accent'

  return (
    <div className={modalShell}>
      <div className={modalCard + ' max-w-lg'}>
        <div className="flex items-center justify-between px-5 py-4 border-b border-gray-700">
          <h2 className="text-lg font-semibold text-white flex items-center gap-2"><FileSignature size={18} /> My Signature</h2>
          <button onClick={onClose} className="text-gray-400 hover:text-white"><X size={20} /></button>
        </div>
        <div className="p-5 overflow-y-auto space-y-4">
          {loading ? (
            <div className="flex items-center justify-center py-8 text-gray-500"><Loader2 size={20} className="animate-spin" /></div>
          ) : (
            <>
              <p className="text-xs text-gray-500">Your signature is applied to cert packages you approve under your own login. Only you can edit your signature.</p>
              {error && <div className="text-xs text-red-300 bg-red-900/20 border border-red-800/50 rounded p-2">{error}</div>}
              <div>
                <label className="text-[10px] uppercase tracking-wide text-gray-500">Title (rendered under signature)</label>
                <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="e.g. Quality Manager" className={input} />
              </div>
              <div>
                <label className="text-[10px] uppercase tracking-wide text-gray-500">Signature PNG</label>
                {sigPreview && <img src={sigPreview} alt="signature" className="mt-1 mb-1 h-12 bg-white rounded p-1 object-contain" />}
                <input type="file" accept="image/png,image/jpeg" onChange={(e) => setSigFile(e.target.files?.[0] || null)} className="text-xs text-gray-400 file:mr-2 file:px-2 file:py-1 file:bg-gray-700 file:text-white file:border-0 file:rounded file:cursor-pointer" />
              </div>
            </>
          )}
        </div>
        <div className="flex items-center justify-end gap-2 px-5 py-4 border-t border-gray-700">
          <button onClick={onClose} className="px-4 py-2 text-sm text-gray-400 hover:text-white">Cancel</button>
          <button onClick={save} disabled={saving || loading} className="inline-flex items-center gap-1.5 px-4 py-2 bg-skynet-accent hover:bg-skynet-accent/80 disabled:opacity-50 text-white text-sm rounded">
            {saving ? <Loader2 size={14} className="animate-spin" /> : <Save size={14} />} Save
          </button>
        </div>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Build Cert Package — job picker → draft(s)
// ---------------------------------------------------------------------------
function BuildPackageModal({ trace, statusByPart, profile, onClose, onBuilt }) {
  const jobs = jobsFromTrace(trace, statusByPart)
  const [sel, setSel] = useState(jobs[0]?.job_id || 'all')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const workOrderId = trace.header.id
  const selectedJob = jobs.find((j) => j.job_id === sel)
  const notReady = selectedJob && selectedJob.status !== 'ready'

  const createOne = async (jobId) => {
    const ds = await buildPackageDataset(workOrderId, jobId)
    if (!ds) throw new Error('Could not assemble package data for a job.')
    const { data, error } = await createDraftPackage({
      workOrderId,
      jobId,
      partId: ds.partId,
      finishingLotNumber: ds.finishingLotNumber,
      formData: ds.entryDefaults,
    }, profile?.id)
    if (error) throw error
    return data
  }

  const build = async () => {
    setBusy(true); setError('')
    try {
      if (sel === 'all') {
        for (const j of jobs) await createOne(j.job_id)
        onBuilt(null)
      } else {
        const pkg = await createOne(sel)
        onBuilt(pkg)
      }
    } catch (err) {
      setError('Build failed: ' + (err.message || err))
      setBusy(false)
    }
  }

  return (
    <div className={modalShell}>
      <div className={modalCard}>
        <div className="flex items-center justify-between px-5 py-4 border-b border-gray-700">
          <h2 className="text-lg font-semibold text-white flex items-center gap-2"><FilePlus size={18} /> Build Cert Package — {trace.header.wo_number}</h2>
          <button onClick={onClose} className="text-gray-400 hover:text-white"><X size={20} /></button>
        </div>
        <div className="p-5 overflow-y-auto space-y-3">
          {error && <div className="text-xs text-red-300 bg-red-900/20 border border-red-800/50 rounded p-2">{error}</div>}
          {jobs.length === 0 ? (
            <div className="text-sm text-gray-500">No jobs found on this work order.</div>
          ) : (
            <>
              <p className="text-xs text-gray-500">Cert packages are built per job (one FLN per job). Pick a job, or build one package for every job on this WO.</p>
              <label className={`flex items-center gap-3 p-3 rounded-lg border cursor-pointer ${sel === 'all' ? 'border-skynet-accent bg-skynet-accent/10' : 'border-gray-700 bg-gray-800/40 hover:border-gray-600'}`}>
                <input type="radio" name="jobsel" checked={sel === 'all'} onChange={() => setSel('all')} />
                <span className="text-white text-sm font-medium">All Jobs</span>
                <span className="text-gray-500 text-xs">creates one draft per job ({jobs.length})</span>
              </label>
              {jobs.map((j) => (
                <label key={j.job_id} className={`flex items-center justify-between gap-3 p-3 rounded-lg border cursor-pointer ${sel === j.job_id ? 'border-skynet-accent bg-skynet-accent/10' : 'border-gray-700 bg-gray-800/40 hover:border-gray-600'}`}>
                  <div className="flex items-center gap-3">
                    <input type="radio" name="jobsel" checked={sel === j.job_id} onChange={() => setSel(j.job_id)} />
                    <div>
                      <div className="text-sm text-white font-mono flex items-center gap-2">
                        {j.job_number}
                        {!j.native && j.linked_from_wo && <span className="px-1.5 py-0.5 rounded bg-indigo-500/20 text-indigo-300 text-[10px]">from {j.linked_from_wo}</span>}
                      </div>
                      <div className="text-xs text-gray-500 flex flex-wrap gap-x-3">
                        <span>{j.component_part_number}</span>
                        {j.fln && <span className="text-emerald-300">FLN {j.fln}</span>}
                        {j.pln && <span className="text-cyan-300">PLN {j.pln}</span>}
                        {j.machine_code && <span>{j.machine_code}</span>}
                        <span>good {j.qty ?? '—'}</span>
                      </div>
                    </div>
                  </div>
                  <StatusDot status={j.status} />
                </label>
              ))}
              {notReady && (
                <div className="flex items-start gap-2 text-xs text-amber-300 bg-amber-900/20 border border-amber-800/40 rounded p-2">
                  <AlertTriangle size={14} className="shrink-0 mt-0.5" />
                  This job's component isn't fully documented yet. You can still build the package, but review the traceability gaps first.
                </div>
              )}
            </>
          )}
        </div>
        <div className="flex items-center justify-end gap-2 px-5 py-4 border-t border-gray-700">
          <button onClick={onClose} className="px-4 py-2 text-sm text-gray-400 hover:text-white">Cancel</button>
          <button onClick={build} disabled={busy || jobs.length === 0} className="inline-flex items-center gap-1.5 px-4 py-2 bg-skynet-accent hover:bg-skynet-accent/80 disabled:opacity-50 text-white text-sm rounded">
            {busy ? <Loader2 size={14} className="animate-spin" /> : <FilePlus size={14} />} {sel === 'all' ? 'Create Drafts' : 'Create Draft'}
          </button>
        </div>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Draft form — three groups (From SkyNet / Part Profile / This Package)
// ---------------------------------------------------------------------------
const PROFILE_LABELS = {
  tso_c148: 'TSO-C148',
  conflict_minerals: 'Conflict Minerals',
  rohs_compliant: 'RoHS Compliant',
  dfars_compliant: 'DFARS Compliant',
  camloc_equivalent: 'Camloc Equivalent',
  monadnock_equivalent: 'Monadnock Equivalent',
  nadcap_plating: 'NADCAP Plating',
  nadcap_heat_treat: 'NADCAP Heat Treat',
  assy_country_of_origin: 'Assy Country of Origin',
  notes: 'Notes',
}

function DraftFormModal({ pkg, profile, onClose, onSaved, onApproved }) {
  const [ds, setDs] = useState(null)
  const [loading, setLoading] = useState(true)
  const [form, setForm] = useState({})
  const [prof, setProf] = useState({})
  const [origins, setOrigins] = useState({})
  const [savingDraft, setSavingDraft] = useState(false)
  const [savingProfile, setSavingProfile] = useState(false)
  const [approving, setApproving] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [showSig, setShowSig] = useState(false)
  const errorRef = useRef(null)

  // Every error on this form renders in one block directly below the action
  // buttons — bring it into view whenever it changes.
  useEffect(() => {
    if (error && errorRef.current) errorRef.current.scrollIntoView({ block: 'nearest' })
  }, [error])

  // Opening a draft always reads the part profile fresh (buildPackageDataset →
  // getOrCreatePartCertProfile) and rehydrates prof/origins only after that
  // resolves. The token guard means a late-resolving load can never clobber
  // state a newer load — or the user — has already written.
  const loadToken = useRef(0)
  const load = useCallback(async () => {
    const token = ++loadToken.current
    setLoading(true)
    const dataset = await buildDatasetForPackage(pkg)
    if (token !== loadToken.current) return
    setDs(dataset)
    setForm(draftFormState(dataset, pkg.form_data))
    const p = dataset?.profileFields || {}
    setProf(p)
    setOrigins(p.component_origins || {})
    setLoading(false)
  }, [pkg])

  useEffect(() => { load() }, [load])

  const setF = (k, v) => setForm((f) => ({ ...f, [k]: v }))
  const setP = (k, v) => setProf((p) => ({ ...p, [k]: v }))
  const setMatOverride = (partNo, v) => setForm((f) => ({ ...f, material_lot_overrides: { ...(f.material_lot_overrides || {}), [partNo]: v } }))
  const setHeatOverride = (partNo, v) => setForm((f) => ({ ...f, heat_number_overrides: { ...(f.heat_number_overrides || {}), [partNo]: v } }))
  // D-CERTPKG-15: a product-lot package enters the cover's lot cells per component.
  const isProductLot = ds?.scope?.kind === 'product_lot'
  const setLotOverride = (key, partNo, v) => setForm((f) => ({ ...f, [key]: { ...(f[key] || {}), [partNo]: v } }))

  // --- Arrange Documents ------------------------------------------------
  // Groups are derived from the live merge list + the saved arrangement, so a
  // document uploaded since the draft was saved shows up automatically. Every
  // move / toggle writes the arrangement straight back into form_data.
  const groups = ds ? buildDocumentGroups(ds, form) : []
  const cloneGroups = () => groups.map((g) => ({ ...g, items: g.items.map((i) => ({ ...i })) }))
  const applyGroups = (next) => setF('doc_arrangement', arrangementFromGroups(next))

  const moveGroup = (idx, dir) => {
    const j = idx + dir
    // index 0 is the cover page — fixed first, and nothing may move above it.
    if (idx < 1 || j < 1 || j >= groups.length) return
    const next = cloneGroups()
    ;[next[idx], next[j]] = [next[j], next[idx]]
    applyGroups(next)
  }

  const moveItem = (gIdx, iIdx, dir) => {
    const j = iIdx + dir
    const next = cloneGroups()
    const items = next[gIdx].items
    if (j < 0 || j >= items.length) return
    ;[items[iIdx], items[j]] = [items[j], items[iIdx]]
    applyGroups(next)
  }

  const toggleItem = (gIdx, iIdx) => {
    const next = cloneGroups()
    const item = next[gIdx].items[iIdx]
    item.included = !item.included
    applyGroups(next)
  }

  // The single write path for the Part Profile group. Save Profile, Save Draft
  // and Approve & Sign all go through it, so profile edits can never be
  // discarded by saving through one of the other two. Always returns the error
  // rather than swallowing it — every caller surfaces it in the error block.
  const persistProfile = async () => {
    if (!ds?.partId) {
      return { error: new Error('This package has no part associated with it, so the Part Profile cannot be saved.') }
    }
    const { data, error } = await savePartCertProfile(ds.partId, { ...prof, component_origins: origins }, profile?.id)
    // Keep the dataset's copy in step with what was just written.
    if (!error && data) setDs((d) => (d ? { ...d, profileFields: data } : d))
    return { error }
  }

  const saveProfileNow = async () => {
    setSavingProfile(true); setError(''); setNotice('')
    const { error } = await persistProfile()
    setSavingProfile(false)
    if (error) { setError('Profile save failed: ' + error.message); return }
    setNotice('Part profile saved — applies to all future packages for this part.')
  }

  // Save Draft is one action that persists everything on the form: the
  // per-package entries into cert_packages.form_data AND the Part Profile group
  // into part_cert_profiles. (The separate Save Profile button remains, for
  // saving the profile without touching the draft.)
  const saveDraftNow = async (silent = false) => {
    if (!silent) setSavingDraft(true)
    setError('')
    // D-CERTPKG-16: on a product-lot package a quantity that equals the record's Lot
    // Quantity is stored blank, so it keeps following the record; approval freezes it.
    const entries = isProductLot ? productLotDraftEntries(form, ds?.autoFields?.good_qty) : form
    const { error: draftError } = await updateDraftPackage(pkg.id, entries)
    const { error: profileError } = await persistProfile()
    // Heat numbers typed here fill material_receiving.heat_number where it is
    // still NULL. Never blocks the save — see writeBackHeatNumbers.
    if (!draftError && ds) { try { await writeBackHeatNumbers(ds, form) } catch { /* non-blocking */ } }
    if (!silent) setSavingDraft(false)
    if (draftError) { setError('Draft save failed: ' + draftError.message); return false }
    // The draft itself is saved at this point — say so, so the user knows what
    // did and did not land.
    if (profileError) { setError('Draft saved, but the Part Profile did not: ' + profileError.message); return false }
    if (!silent) { setNotice('Draft and part profile saved.'); onSaved?.() }
    return true
  }

  const approve = async () => {
    // D-CERTPKG-16: what is signed is what is on screen, so a product-lot package is
    // not approved with a quantity box blank. approveAndGenerate applies the same rule
    // to what it freezes.
    const quantityGap = isProductLot ? missingProductLotQuantities(form) : ''
    if (quantityGap) { setNotice(''); setError(quantityGap); return }
    setApproving(true); setError(''); setNotice('')
    try {
      // Persist the form AND the profile before freezing. approveAndGenerate
      // re-reads part_cert_profiles when it builds the snapshot, so the cover
      // can only render what is on screen if this write landed first — a
      // failure here aborts the approval instead of certifying stale data.
      const ok = await saveDraftNow(true)
      if (!ok) { setApproving(false); return }
      const { data, error } = await approveAndGenerate(pkg.id, profile)
      if (error) throw error
      onApproved?.(data)
    } catch (err) {
      setError(err.message || String(err))
      setApproving(false)
    }
  }

  const a = ds?.autoFields || {}
  const input = 'w-full px-2.5 py-2 bg-gray-800 border border-gray-700 rounded text-sm text-white focus:outline-none focus:border-skynet-accent'
  const roLabel = 'text-[10px] uppercase tracking-wide text-gray-500'
  const RO = ({ label, value }) => (
    <div><div className={roLabel}>{label}</div><div className="text-sm text-gray-200">{value ?? '—'}</div></div>
  )

  const missingSig = error && /signature/i.test(error)

  return (
    <div className={modalShell}>
      <div className={modalCard + ' max-w-4xl'}>
        <div className="flex items-center justify-between px-5 py-4 border-b border-gray-700">
          <h2 className="text-lg font-semibold text-white flex items-center gap-2">
            <FileText size={18} /> Cert Package Draft
            <span className="text-skynet-accent font-mono text-sm">{pkg.package_number}</span>
          </h2>
          <button onClick={onClose} className="text-gray-400 hover:text-white"><X size={20} /></button>
        </div>

        <div className="p-5 overflow-y-auto space-y-5">
          {loading ? (
            <div className="flex items-center justify-center py-10 text-gray-500"><Loader2 size={22} className="animate-spin" /></div>
          ) : (
            <>
              {notice && <div className="text-xs text-skynet-green bg-skynet-green/10 border border-skynet-green/30 rounded p-2">{notice}</div>}

              {/* GROUP 1 — From SkyNet (read-only) */}
              <section className="border border-gray-800 rounded-lg">
                <div className="px-4 py-2 bg-gray-800/60 text-xs uppercase tracking-wide text-gray-400 font-semibold">From SkyNet (read-only)</div>
                <div className="p-4 grid grid-cols-2 sm:grid-cols-4 gap-3">
                  <RO label="Customer" value={a.customer} />
                  <RO label="PO Number" value={a.po_number} />
                  <RO label="Part #" value={a.part_number} />
                  {isProductLot ? (
                    <>
                      <RO label="Product" value={a.assy_part_number} />
                      <RO label="Sales Order" value={a.sales_order_number} />
                      <RO label="Lot" value={a.lot_number} />
                      <RO label="Lot Qty" value={a.good_qty} />
                    </>
                  ) : (
                    <>
                      <RO label="Job #" value={a.job_number} />
                      <RO label="Machine" value={a.machine_code} />
                      <RO label="FLN" value={a.finishing_lot_number} />
                      <RO label="PLN" value={a.production_lot_number} />
                      <RO label="Good Qty" value={a.good_qty} />
                    </>
                  )}
                </div>
                {a.components?.length > 0 && (
                  <div className="px-4 pb-4">
                    <div className={roLabel + ' mb-1'}>Components</div>
                    <div className="overflow-x-auto border border-gray-800 rounded">
                      <table className="w-full text-xs min-w-[560px]">
                        <thead><tr className="bg-gray-800/60 text-gray-400">
                          <th className="text-left px-2 py-1">Part</th>
                          <th className="text-left px-2 py-1">Final Lot</th>
                          <th className="text-left px-2 py-1">Prod Lot(s)</th>
                          <th className="text-left px-2 py-1">Material Lot</th>
                        </tr></thead>
                        <tbody className="divide-y divide-gray-800">
                          {a.components.map((c) => (
                            <tr key={c.part_id} className="text-gray-300">
                              <td className="px-2 py-1 font-mono">{c.part_number}</td>
                              <td className="px-2 py-1">{(c.final_lots || []).join(', ') || '—'}</td>
                              <td className="px-2 py-1">{(c.production_lots || []).join(', ') || '—'}</td>
                              <td className="px-2 py-1">{(c.material_lots || []).join(', ') || '—'}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}
              </section>

              {/* GROUP 2 — Part Profile (editable, reused) */}
              <section className="border border-sky-900/50 rounded-lg">
                <div className="px-4 py-2 bg-sky-900/20 text-xs uppercase tracking-wide text-sky-300 font-semibold flex items-center justify-between">
                  <span>Part Profile — applies to all future packages for this part</span>
                  <button onClick={saveProfileNow} disabled={savingProfile} className="inline-flex items-center gap-1 px-2 py-1 bg-sky-800/50 hover:bg-sky-700/50 rounded text-sky-100 normal-case">
                    {savingProfile ? <Loader2 size={12} className="animate-spin" /> : <Save size={12} />} Save Profile
                  </button>
                </div>
                <div className="p-4 space-y-3">
                  <div className="flex flex-wrap gap-4">
                    {PROFILE_BOOLEAN_FIELDS.map((f) => (
                      <label key={f} className="flex items-center gap-2 text-sm text-gray-200">
                        <input type="checkbox" checked={!!prof[f]} onChange={(e) => setP(f, e.target.checked)} />
                        {PROFILE_LABELS[f]}
                      </label>
                    ))}
                  </div>
                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
                    {PROFILE_TEXT_FIELDS.filter((f) => f !== 'notes').map((f) => (
                      <div key={f}>
                        <label className={roLabel}>{PROFILE_LABELS[f]}</label>
                        <input value={prof[f] || ''} onChange={(e) => setP(f, e.target.value)} className={input} />
                      </div>
                    ))}
                  </div>
                  <div>
                    <label className={roLabel}>Notes</label>
                    <input value={prof.notes || ''} onChange={(e) => setP('notes', e.target.value)} className={input} />
                  </div>
                  {a.components?.length > 0 && (
                    <div>
                      <label className={roLabel + ' block mb-1'}>Component Country of Origin</label>
                      <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                        {a.components.map((c) => (
                          <div key={c.part_id} className="flex items-center gap-2">
                            <span className="text-xs text-gray-400 font-mono w-24 truncate" title={c.part_number}>{c.part_number}</span>
                            <input value={origins[c.part_number] || ''} onChange={(e) => setOrigins((o) => ({ ...o, [c.part_number]: e.target.value }))} placeholder="country" className={input + ' py-1'} />
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              </section>

              {/* GROUP 3 — This Package (editable, per package) */}
              <section className="border border-amber-900/40 rounded-lg">
                <div className="px-4 py-2 bg-amber-900/20 text-xs uppercase tracking-wide text-amber-300 font-semibold">This Package</div>
                <div className="p-4 space-y-4">
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                    <div><label className={roLabel}>Qty Shipped</label><input value={form.quantity_shipped ?? ''} onChange={(e) => setF('quantity_shipped', e.target.value)} className={input} /></div>
                    {/* D-CERTPKG-19: a product lot has one lot, an assembly lot. It is entered once,
                        as Assembly Lot Number, and prints once on the cover. Work orders keep
                        Lot Number (the FLN) and a separate Assembly Lot Number box. */}
                    <div><label className={roLabel}>{isProductLot ? 'Assembly Lot Number' : 'Lot Number'}</label><input value={form.lot_number ?? ''} onChange={(e) => setF('lot_number', e.target.value)} className={input} /></div>
                    {!isProductLot && (
                      <div>
                        {/* Prefilled from work_order_assemblies.assembly_lot_number when the
                            assembly module has stamped one for this WO; manual entry until
                            then. No code change is needed when the module comes online — the
                            prefill starts populating on its own. */}
                        <label className={roLabel}>Assembly Lot Number</label>
                        <input value={form.assembly_lot_number ?? ''} onChange={(e) => setF('assembly_lot_number', e.target.value)} className={input} />
                      </div>
                    )}
                    {/* D-CERTPKG-18: prefilled from the part's drawing revision; prints on the cover. */}
                    <div><label className={roLabel}>Drawing Rev</label><input value={form.drawing_revision ?? ''} onChange={(e) => setF('drawing_revision', e.target.value)} className={input} /></div>
                    <div><label className={roLabel}>Cert Package Emailed To</label><input value={form.emailed_to ?? ''} onChange={(e) => setF('emailed_to', e.target.value)} className={input} /></div>
                  </div>
                  {isProductLot && (
                    <p className="text-[11px] text-gray-500">
                      Qty Shipped and the Quality Control Release Quantity follow the record's Lot Quantity until a different
                      number is typed here. Enter or change the Lot Quantity with Edit in the record's header.
                    </p>
                  )}
                  <div>
                    <div className={roLabel + ' mb-1'}>Lot Assembly Test</div>
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                      <div><label className={roLabel}>Date</label><input type="date" value={form.test_date ?? ''} onChange={(e) => setF('test_date', e.target.value)} className={input} /></div>
                      <div><label className={roLabel}>Performance</label><input value={form.test_performance ?? ''} onChange={(e) => setF('test_performance', e.target.value)} className={input} /></div>
                      <div><label className={roLabel}>Inspector</label><input value={form.test_inspector ?? ''} onChange={(e) => setF('test_inspector', e.target.value)} className={input} /></div>
                      <div><label className={roLabel}>Calibration Due</label><input type="date" value={form.test_calibration_due ?? ''} onChange={(e) => setF('test_calibration_due', e.target.value)} className={input} /></div>
                    </div>
                  </div>
                  <div>
                    <div className={roLabel + ' mb-1'}>Quality Control Release</div>
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                      <div><label className={roLabel}>Date</label><input type="date" value={form.qc_date ?? ''} onChange={(e) => setF('qc_date', e.target.value)} className={input} /></div>
                      <div><label className={roLabel}>Quantity</label><input value={form.qc_quantity ?? ''} onChange={(e) => setF('qc_quantity', e.target.value)} className={input} /></div>
                      <div><label className={roLabel}>Inspector</label><input value={form.qc_inspector ?? ''} onChange={(e) => setF('qc_inspector', e.target.value)} className={input} /></div>
                    </div>
                  </div>
                  {isProductLot && (
                    <ProductLotComponentLots
                      components={a.components}
                      form={form}
                      onChange={setLotOverride}
                      inputClass={input}
                      labelClass={roLabel}
                    />
                  )}
                  {!isProductLot && a.components?.length > 0 && (
                    <div>
                      <div className={roLabel + ' mb-1'}>Material Lot Overrides</div>
                      <p className="text-[11px] text-gray-500 mb-2">
                        Heat # is prefilled from the material receipt when it is already recorded.
                        A heat number entered here is written back to the receiving record only when
                        that record has none — an existing heat number is never overwritten.
                      </p>
                      <div className="space-y-2">
                        {a.components.map((c) => {
                          const purchased = c.part_type === 'purchased'
                          return (
                            <div key={c.part_id} className="flex items-start gap-2">
                              <span className="text-xs text-gray-400 font-mono w-28 shrink-0 truncate pt-2" title={c.part_number}>{c.part_number}</span>
                              <div className={`flex-1 grid gap-2 ${purchased ? 'grid-cols-1' : 'grid-cols-2'}`}>
                                <div>
                                  <label className={roLabel}>Lot #</label>
                                  <input
                                    value={form.material_lot_overrides?.[c.part_number] ?? ''}
                                    onChange={(e) => setMatOverride(c.part_number, e.target.value)}
                                    className={input + ' py-1'}
                                  />
                                </div>
                                {/* Purchased components have no raw-material receipt to carry a
                                    heat number — they keep the single lot field. */}
                                {!purchased && (
                                  <div>
                                    <label className={roLabel}>Heat #</label>
                                    <input
                                      value={form.heat_number_overrides?.[c.part_number] ?? ''}
                                      onChange={(e) => setHeatOverride(c.part_number, e.target.value)}
                                      className={input + ' py-1'}
                                    />
                                  </div>
                                )}
                              </div>
                            </div>
                          )
                        })}
                      </div>
                    </div>
                  )}
                </div>
              </section>

              {/* GROUP 4 — Arrange Documents (order + inclusion, per package) */}
              <ArrangeDocumentsSection
                groups={groups}
                onMoveGroup={moveGroup}
                onMoveItem={moveItem}
                onToggleItem={toggleItem}
              />
            </>
          )}
        </div>

        {/* Errors (validation, missing signature, S3, DB trigger) render here —
            directly below the action buttons, where the user is looking when the
            action fails. There is deliberately no banner at the top of the form. */}
        <div className="px-5 py-4 border-t border-gray-700 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs text-gray-500">Approve &amp; Sign applies your stored signature and locks this package.</span>
            <div className="flex items-center gap-2">
              <button onClick={onClose} className="px-4 py-2 text-sm text-gray-400 hover:text-white">Close</button>
              <button onClick={() => saveDraftNow(false)} disabled={savingDraft || loading} className="inline-flex items-center gap-1.5 px-4 py-2 bg-gray-800 hover:bg-gray-700 border border-gray-700 text-white text-sm rounded">
                {savingDraft ? <Loader2 size={14} className="animate-spin" /> : <Save size={14} />} Save Draft
              </button>
              <button onClick={approve} disabled={approving || loading} className="inline-flex items-center gap-1.5 px-4 py-2 bg-skynet-green hover:bg-skynet-green/80 disabled:opacity-50 text-white text-sm rounded">
                {approving ? <Loader2 size={14} className="animate-spin" /> : <ShieldCheck size={14} />} Approve &amp; Sign
              </button>
            </div>
          </div>
          {error && (
            <div ref={errorRef} className="text-xs text-red-300 bg-red-900/20 border border-red-800/50 rounded p-2 flex items-center justify-between gap-2">
              <span>{error}</span>
              {missingSig && <button onClick={() => setShowSig(true)} className="shrink-0 px-2 py-1 bg-gray-800 rounded text-white hover:bg-gray-700">Set up signature</button>}
            </div>
          )}
        </div>
      </div>
      {showSig && <SignatureModal profile={profile} onClose={() => setShowSig(false)} />}
    </div>
  )
}

// ---------------------------------------------------------------------------
// Arrange Documents — group + document order and inclusion for THIS package
// ---------------------------------------------------------------------------
// The cover page is fixed first and cannot be moved or excluded. The generated
// Job Traveler is always included but its position is movable (defaults to 2nd).
// Everything else is grouped by component in BOM order. Order and inclusion are
// persisted in form_data and the merged PDF follows them exactly.
function ArrangeDocumentsSection({ groups, onMoveGroup, onMoveItem, onToggleItem }) {
  const moveBtn = 'p-1 rounded text-gray-500 hover:text-white hover:bg-gray-700 disabled:opacity-30 disabled:hover:bg-transparent disabled:hover:text-gray-500'
  const includedCount = groups.reduce((n, g) => n + g.items.filter((i) => i.included).length, 0)
  const totalCount = groups.reduce((n, g) => n + g.items.length, 0)

  return (
    <section className="border border-indigo-900/50 rounded-lg">
      <div className="px-4 py-2 bg-indigo-900/20 text-xs uppercase tracking-wide text-indigo-300 font-semibold flex items-center justify-between">
        <span className="flex items-center gap-1.5"><ListOrdered size={13} /> Arrange Documents</span>
        <span className="normal-case text-indigo-200/70">{includedCount} of {totalCount} documents included</span>
      </div>
      <div className="p-4 space-y-2">
        <p className="text-[11px] text-gray-500">
          The package is assembled in this order. Move groups and documents with the arrows;
          uncheck anything that should not ship. Blank production logs are unchecked by default —
          re-check one to include it in this package.
        </p>
        {groups.map((g, gIdx) => {
          const pinned = g.id === COVER_GROUP_ID
          const isTraveler = g.id === TRAVELER_GROUP_ID
          return (
            <div key={g.id} className="border border-gray-800 rounded-lg overflow-hidden">
              <div className="flex items-center justify-between gap-2 px-3 py-2 bg-gray-800/50">
                <div className="flex items-center gap-2 min-w-0">
                  <span className="text-[10px] text-gray-500 font-mono w-5 shrink-0">{gIdx + 1}</span>
                  <span className="text-sm text-white font-medium truncate">{g.label}</span>
                  {(pinned || isTraveler) && (
                    <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-gray-700/70 text-[10px] text-gray-300 shrink-0">
                      <Lock size={9} /> always included
                    </span>
                  )}
                  {g.note && <span className="text-[11px] text-gray-500 truncate hidden sm:inline">— {g.note}</span>}
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  {pinned
                    ? <span className="text-[10px] text-gray-500 pr-1">fixed first</span>
                    : (
                      <>
                        <button type="button" onClick={() => onMoveGroup(gIdx, -1)} disabled={gIdx <= 1} className={moveBtn} title="Move group up"><ChevronUp size={14} /></button>
                        <button type="button" onClick={() => onMoveGroup(gIdx, 1)} disabled={gIdx >= groups.length - 1} className={moveBtn} title="Move group down"><ChevronDown size={14} /></button>
                      </>
                    )}
                </div>
              </div>
              {g.items.length > 0 && (
                <div className="divide-y divide-gray-800">
                  {g.items.map((item, iIdx) => (
                    <div key={item.id} className="flex items-center justify-between gap-2 px-3 py-1.5">
                      <label className="flex items-center gap-2 min-w-0 cursor-pointer">
                        <input type="checkbox" checked={!!item.included} onChange={() => onToggleItem(gIdx, iIdx)} />
                        <FileText size={12} className="text-gray-500 shrink-0" />
                        <span className={`text-xs truncate ${item.included ? 'text-gray-200' : 'text-gray-600 line-through'}`} title={item.file_name}>
                          {item.file_name || 'Document'}
                        </span>
                        <span className="text-[10px] text-gray-500 shrink-0">{item.group}</span>
                        {item.default_excluded && (
                          <span className="text-[10px] text-amber-400/80 shrink-0">excluded by default</span>
                        )}
                      </label>
                      <div className="flex items-center gap-1 shrink-0">
                        <button type="button" onClick={() => onMoveItem(gIdx, iIdx, -1)} disabled={iIdx === 0} className={moveBtn} title="Move document up"><ChevronUp size={13} /></button>
                        <button type="button" onClick={() => onMoveItem(gIdx, iIdx, 1)} disabled={iIdx === g.items.length - 1} className={moveBtn} title="Move document down"><ChevronDown size={13} /></button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )
        })}
      </div>
    </section>
  )
}

// ---------------------------------------------------------------------------
// Cert Packages log (below Documents)
// ---------------------------------------------------------------------------
function CertPackagesSection({ scope, canWrite, profile, refreshKey, onEditDraft, onRegenerate }) {
  const [pkgs, setPkgs] = useState(null)
  const [busyId, setBusyId] = useState(null)

  const load = useCallback(async () => {
    setPkgs(await listPackages(scope))
  }, [scope])

  useEffect(() => { load() }, [load, refreshKey])

  const download = async (pkg) => {
    if (!pkg.file_path) { alert('No file on this package.'); return }
    await openDoc(pkg.file_path)
  }

  const remove = async (pkg) => {
    if (!confirm(`Delete draft ${pkg.package_number}?`)) return
    setBusyId(pkg.id)
    const { error } = await deleteDraftPackage(pkg.id)
    setBusyId(null)
    if (error) { alert('Delete failed: ' + error.message); return }
    load()
  }

  const regenerate = async (pkg) => {
    setBusyId(pkg.id)
    try {
      const formData = pkg.snapshot?.formData || pkg.form_data || {}
      const { data, error } = pkg.cert_product_lot_id
        ? await regenerateProductLotPackage(pkg, formData, profile?.id)
        : await createDraftPackage({
          workOrderId: pkg.work_order_id,
          jobId: pkg.job_id,
          partId: pkg.part_id,
          finishingLotNumber: pkg.finishing_lot_number,
          formData,
        }, profile?.id)
      if (error) throw error
      onRegenerate(data)
    } catch (err) {
      alert('Regenerate failed: ' + (err.message || err))
    } finally {
      setBusyId(null)
      load()
    }
  }

  return (
    <div>
      <h2 className="text-sm font-semibold text-gray-300 uppercase tracking-wide mb-2">Cert Packages</h2>
      {pkgs === null ? (
        <div className="flex items-center gap-2 text-gray-500 text-sm py-4"><Loader2 size={16} className="animate-spin" /> Loading packages…</div>
      ) : pkgs.length === 0 ? (
        <div className="text-sm text-gray-600 border border-gray-800 rounded-lg p-4">No cert packages built for this {scopeNoun(scope)} yet.</div>
      ) : (
        <div className="border border-gray-800 rounded-lg divide-y divide-gray-800 overflow-hidden">
          {pkgs.map((pkg) => {
            const approved = pkg.status === 'approved'
            return (
              <div key={pkg.id} className="flex items-center justify-between gap-3 px-4 py-3">
                <div className="min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="font-mono text-white text-sm font-semibold">{pkg.package_number}</span>
                    <span className={`px-2 py-0.5 rounded text-xs font-medium ${approved ? 'bg-skynet-green/20 text-skynet-green' : 'bg-amber-500/20 text-amber-300'}`}>{approved ? 'Approved' : 'Draft'}</span>
                    {pkg.finishing_lot_number && <span className="text-xs text-emerald-300">FLN {pkg.finishing_lot_number}</span>}
                  </div>
                  <div className="text-xs text-gray-500 mt-0.5 flex flex-wrap gap-x-3">
                    <span>Created {fmtDate(pkg.created_at)}{pkg.created_by_name ? ` · ${pkg.created_by_name}` : ''}</span>
                    {approved && <span>Approved {fmtDate(pkg.approved_at)}{pkg.approved_by_name ? ` · ${pkg.approved_by_name}` : ''}</span>}
                  </div>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  {approved ? (
                    <>
                      <button onClick={() => download(pkg)} className="inline-flex items-center gap-1 px-2.5 py-1.5 bg-gray-800 hover:bg-gray-700 border border-gray-700 rounded text-xs text-gray-200">
                        <Download size={13} /> Download
                      </button>
                      {canWrite && (
                        <button onClick={() => regenerate(pkg)} disabled={busyId === pkg.id} className="inline-flex items-center gap-1 px-2.5 py-1.5 bg-gray-800 hover:bg-gray-700 border border-gray-700 rounded text-xs text-gray-200">
                          {busyId === pkg.id ? <Loader2 size={13} className="animate-spin" /> : <RefreshCw size={13} />} Regenerate
                        </button>
                      )}
                    </>
                  ) : (
                    canWrite && (
                      <>
                        <button onClick={() => onEditDraft(pkg)} className="inline-flex items-center gap-1 px-2.5 py-1.5 bg-gray-800 hover:bg-gray-700 border border-gray-700 rounded text-xs text-gray-200">
                          <Pencil size={13} /> Edit
                        </button>
                        <button onClick={() => remove(pkg)} disabled={busyId === pkg.id} className="inline-flex items-center gap-1 px-2.5 py-1.5 bg-gray-800 hover:bg-gray-700 border border-gray-700 rounded text-xs text-gray-400 hover:text-red-400">
                          {busyId === pkg.id ? <Loader2 size={13} className="animate-spin" /> : <Trash2 size={13} />} Delete
                        </button>
                      </>
                    )
                  )}
                </div>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
