//
// Cert Repository — PRODUCT LOT view (S15 Batch C, manual certs).
// See Decisions.md D-CERT-14..16 and D-CERTPKG-14..15.
//
// A product-lot cert record is a product + lot with no work order and no job —
// an outsourced / purchased lot, or any lot SkyNet did not produce. This view
// finds a product, opens or creates the record for a lot, and then hands the
// record's traceability payload to the SAME report the Work Order view renders
// (passed in as `renderReport`, so both scopes go through one component).
//
// Exports:
//   default ProductLotView       — search / product panel / record
//   ProductLotHeader             — the report's header block for a product lot
//   ProductLotComponentLots      — the draft form's per-component lot entries
//
// Products themselves are created in Armory (Products tab; a new component under
// Parts); this view only opens cert records for products that already exist.
//
import { useState, useEffect, useCallback, useRef } from 'react'
import {
  Search, Loader2, ChevronRight, ArrowRight, Package, Plus, X, Save, Pencil,
  FilePlus, AlertTriangle, Trash2,
} from 'lucide-react'
import { getProductLotTraceability } from '../../lib/certRepository'
import {
  searchProducts,
  searchProductLots,
  listRecentProductLots,
  listProductLotsForPart,
  createProductLot,
  updateProductLot,
  voidProductLot,
} from '../../lib/certProductLots'

// D-CERT-19: a date-only value (YYYY-MM-DD) is shown as that calendar day.
const fmtDate = (d) => {
  if (!d) return '—'
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(d))
  return (m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : new Date(d)).toLocaleDateString()
}
const fmtQty = (n) => (n == null || n === '' ? '—' : Number(n).toLocaleString())

const inputCls = 'w-full px-2.5 py-2 bg-gray-800 border border-gray-700 rounded text-sm text-white focus:outline-none focus:border-skynet-accent'
const labelCls = 'text-[10px] uppercase tracking-wide text-gray-500'

const PART_TYPE_LABEL = {
  assembly: 'Assembly',
  finished_good: 'Finished good',
  manufactured: 'Manufactured',
  purchased: 'Purchased',
}

// ===========================================================================
// View
// ===========================================================================
export default function ProductLotView({ canWrite, profile, initialProductLotId, renderReport }) {
  const [term, setTerm] = useState('')
  const [results, setResults] = useState(null) // null = not searched yet; { term, lots, products }
  const [searching, setSearching] = useState(false)
  const [recent, setRecent] = useState(null)
  const [product, setProduct] = useState(null) // product whose records are listed
  const [selectedId, setSelectedId] = useState(initialProductLotId || null)
  const [trace, setTrace] = useState(null)
  const [loadError, setLoadError] = useState('')

  const loadRecent = useCallback(async () => {
    setRecent(await listRecentProductLots(20))
  }, [])

  useEffect(() => { loadRecent() }, [loadRecent])

  // The token guard means a late-resolving load can never overwrite a newer one.
  // A refresh of the open record keeps the report mounted (its open sections and
  // any open form survive); only a different record shows the spinner.
  const loadToken = useRef(0)
  const openRecord = useCallback(async (id) => {
    const token = ++loadToken.current
    setSelectedId(id)
    setLoadError('')
    setTrace((t) => (t && t.header.id === id ? t : null))
    const data = await getProductLotTraceability(id)
    if (token !== loadToken.current) return
    setTrace(data)
    if (!data) setLoadError('This cert record could not be loaded.')
  }, [])

  const refreshTrace = useCallback(() => {
    if (selectedId) openRecord(selectedId)
  }, [selectedId, openRecord])

  useEffect(() => {
    if (initialProductLotId) openRecord(initialProductLotId)
  }, [initialProductLotId, openRecord])

  const runSearch = async (e) => {
    e?.preventDefault()
    const q = term.trim()
    if (!q) return
    setSearching(true)
    try {
      const [lots, products] = await Promise.all([searchProductLots(q), searchProducts(q)])
      setResults({ term: q, lots, products })
      setProduct(null)
      setSelectedId(null)
      setTrace(null)
    } finally {
      setSearching(false)
    }
  }

  const closeRecord = () => {
    loadToken.current += 1
    setSelectedId(null)
    setTrace(null)
    setLoadError('')
    loadRecent()
  }

  return (
    <div className="space-y-5">
      <form onSubmit={runSearch} className="flex gap-2">
        <div className="relative flex-1">
          <Search size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-500" />
          <input
            value={term}
            onChange={(e) => setTerm(e.target.value)}
            placeholder="Search by part number, lot number, customer or PO…"
            className="w-full pl-9 pr-3 py-2.5 bg-gray-800 border border-gray-700 rounded-lg text-white text-sm focus:outline-none focus:border-skynet-accent"
          />
        </div>
        <button type="submit" disabled={searching || !term.trim()} className="px-5 py-2.5 bg-skynet-accent hover:bg-skynet-accent/80 disabled:opacity-50 text-white text-sm font-medium rounded-lg flex items-center gap-2">
          {searching ? <Loader2 size={16} className="animate-spin" /> : <Search size={16} />}
          Search
        </button>
      </form>

      {selectedId ? (
        <div>
          <button onClick={closeRecord} className="text-gray-400 hover:text-white text-sm mb-3 flex items-center gap-1">
            <ArrowRight size={14} className="rotate-180" /> Back to {product ? product.part_number : 'product lots'}
          </button>
          {loadError ? (
            <div className="text-sm text-red-300 bg-red-900/20 border border-red-800/50 rounded-lg p-4">{loadError}</div>
          ) : !trace ? (
            <div className="flex items-center justify-center py-20 text-gray-500"><Loader2 size={22} className="animate-spin mr-2" /> Loading traceability…</div>
          ) : (
            renderReport({
              trace,
              // A voided record stays readable but takes no further changes.
              canWrite: canWrite && !trace.header.voided_at,
              profile,
              onChanged: refreshTrace,
            })
          )}
        </div>
      ) : product ? (
        <ProductPanel
          product={product}
          canWrite={canWrite}
          profile={profile}
          onOpen={openRecord}
          onBack={() => setProduct(null)}
        />
      ) : results ? (
        <SearchResults results={results} onOpen={openRecord} onPickProduct={setProduct} />
      ) : (
        <RecentRecords recent={recent} onOpen={openRecord} canWrite={canWrite} />
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------
// Lists
// ---------------------------------------------------------------------------

// One cert record in a list.
function RecordRow({ r, showPart = true, onOpen }) {
  const voided = !!r.voided_at
  return (
    <button onClick={() => onOpen(r.id)} className="w-full flex items-center justify-between gap-3 px-4 py-3 hover:bg-gray-800/60 transition-colors text-left">
      <div className="min-w-0">
        <div className="flex items-center gap-2 flex-wrap">
          {showPart && <span className="text-white font-mono text-sm font-semibold">{r.part_number}</span>}
          <span className="px-1.5 py-0.5 rounded bg-skynet-accent/20 text-skynet-accent text-xs font-mono font-semibold">Lot {r.lot_number}</span>
          {voided && <span className="px-1.5 py-0.5 rounded bg-red-500/20 text-red-300 text-[10px] font-medium">Voided</span>}
          {r.approvedPackages > 0 && <span className="px-1.5 py-0.5 rounded bg-skynet-green/20 text-skynet-green text-[10px] font-medium">{r.approvedPackages} approved</span>}
          {r.draftPackages > 0 && <span className="px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-300 text-[10px] font-medium">{r.draftPackages} draft</span>}
        </div>
        <div className="mt-0.5 text-xs text-gray-500 flex flex-wrap gap-x-3">
          {showPart && r.part_description && <span>{r.part_description}</span>}
          {r.customer && <span>{r.customer}</span>}
          {r.po_number && <span>PO {r.po_number}</span>}
          {r.sales_order_number && <span>SO {r.sales_order_number}</span>}
          {r.quantity != null && <span>qty {fmtQty(r.quantity)}</span>}
          <span>opened {fmtDate(r.created_at)}</span>
        </div>
      </div>
      <ChevronRight size={16} className="text-gray-600 shrink-0" />
    </button>
  )
}

function RecentRecords({ recent, onOpen, canWrite }) {
  if (recent === null) {
    return <div className="flex items-center gap-2 text-gray-500 text-sm py-4"><Loader2 size={16} className="animate-spin" /> Loading product lots…</div>
  }
  return (
    <div className="space-y-3">
      <div className="text-sm text-gray-500 border border-gray-800 rounded-lg p-4">
        A product lot is a product and lot with no work order — an outsourced or purchased lot.
        {canWrite
          ? ' Search for the product to open its cert record or start a new one.'
          : ' Search for a product or lot number to open its cert record.'}
      </div>
      {recent.length > 0 && (
        <div>
          <h3 className="text-xs font-semibold uppercase tracking-wide text-gray-400 mb-2">Recent product lots</h3>
          <div className="border border-gray-800 rounded-lg divide-y divide-gray-800 overflow-hidden">
            {recent.map((r) => <RecordRow key={r.id} r={r} onOpen={onOpen} />)}
          </div>
        </div>
      )}
    </div>
  )
}

function SearchResults({ results, onOpen, onPickProduct }) {
  const { term, lots, products } = results
  return (
    <div className="space-y-5">
      {lots.length > 0 && (
        <div>
          <h3 className="text-xs font-semibold uppercase tracking-wide text-gray-400 mb-2">Product lots ({lots.length})</h3>
          <div className="border border-gray-800 rounded-lg divide-y divide-gray-800 overflow-hidden">
            {lots.map((r) => <RecordRow key={r.id} r={r} onOpen={onOpen} />)}
          </div>
        </div>
      )}

      <div>
        <h3 className="text-xs font-semibold uppercase tracking-wide text-gray-400 mb-2">Products ({products.length})</h3>
        {products.length === 0 ? (
          <div className="text-sm text-gray-500 border border-gray-800 rounded-lg p-4">
            No product in SkyNet matches "{term}". A product has to be in SkyNet before a cert record can be opened
            for it — add the product in Armory → Products and any new component in Armory → Parts, then search again.
          </div>
        ) : (
          <div className="border border-gray-800 rounded-lg divide-y divide-gray-800 overflow-hidden">
            {products.map((p) => (
              <button key={p.id} onClick={() => onPickProduct(p)} className="w-full flex items-center justify-between gap-3 px-4 py-3 hover:bg-gray-800/60 transition-colors text-left">
                <div className="min-w-0">
                  <span className="text-white font-mono text-sm font-semibold">{p.part_number}</span>
                  {p.description && <span className="ml-3 text-gray-400 text-sm">{p.description}</span>}
                  <span className="ml-3 text-gray-600 text-xs">{PART_TYPE_LABEL[p.part_type] || p.part_type}</span>
                  {p.is_active === false && <span className="ml-2 text-gray-600 text-xs italic">inactive</span>}
                </div>
                <div className="flex items-center gap-3 shrink-0">
                  <span className="text-xs text-gray-500">
                    {p.bomCount > 0 ? `${p.bomCount} component${p.bomCount === 1 ? '' : 's'}` : 'no BOM'}
                  </span>
                  <span className={`text-xs ${p.recordCount > 0 ? 'text-skynet-accent' : 'text-gray-600'}`}>
                    {p.recordCount} lot{p.recordCount === 1 ? '' : 's'} on file
                  </span>
                  <ChevronRight size={16} className="text-gray-600" />
                </div>
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Product panel — the product's cert records + "new product lot"
// ---------------------------------------------------------------------------
function ProductPanel({ product, canWrite, profile, onOpen, onBack }) {
  const [records, setRecords] = useState(null)
  const [showNew, setShowNew] = useState(false)

  useEffect(() => {
    let live = true
    ;(async () => {
      const rows = await listProductLotsForPart(product.id)
      if (live) setRecords(rows)
    })()
    return () => { live = false }
  }, [product.id])

  return (
    <div>
      <button onClick={onBack} className="text-gray-400 hover:text-white text-sm mb-3 flex items-center gap-1">
        <ArrowRight size={14} className="rotate-180" /> Back to results
      </button>

      <div className="bg-gray-900 border border-gray-800 rounded-xl p-5 space-y-4">
        <div className="flex items-start justify-between flex-wrap gap-3">
          <div>
            <div className="flex items-center gap-3 flex-wrap">
              <Package size={18} className="text-skynet-accent" />
              <span className="text-xl font-bold text-white font-mono">{product.part_number}</span>
              <span className="px-2 py-0.5 rounded bg-gray-700/60 text-gray-300 text-xs">{PART_TYPE_LABEL[product.part_type] || product.part_type}</span>
            </div>
            {product.description && <div className="mt-1 text-gray-300">{product.description}</div>}
            <div className="mt-1 text-xs text-gray-500 flex flex-wrap gap-x-4">
              {product.drawing_revision && <span>Drawing Rev: <span className="text-gray-300">{product.drawing_revision}</span></span>}
              <span>
                {product.bomCount > 0
                  ? `${product.bomCount} BOM component${product.bomCount === 1 ? '' : 's'}`
                  : 'No BOM in SkyNet — the product itself will be the one component line'}
              </span>
            </div>
          </div>
          {canWrite && !showNew && (
            <button onClick={() => setShowNew(true)} className="inline-flex items-center gap-1.5 px-3 py-2 bg-skynet-accent hover:bg-skynet-accent/80 rounded-lg text-sm font-medium text-white">
              <Plus size={15} /> New Product Lot
            </button>
          )}
        </div>

        {canWrite && showNew && (
          <NewProductLotForm
            product={product}
            profile={profile}
            onCancel={() => setShowNew(false)}
            onCreated={(id) => { setShowNew(false); onOpen(id) }}
            onOpenExisting={onOpen}
          />
        )}

        <div>
          <div className="text-xs uppercase tracking-wide text-gray-500 mb-2">Cert records for this product</div>
          {records === null ? (
            <div className="flex items-center gap-2 text-gray-500 text-sm py-2"><Loader2 size={16} className="animate-spin" /> Loading…</div>
          ) : records.length === 0 ? (
            <div className="text-sm text-gray-600 border border-gray-800 rounded-lg p-4">
              No product lots on file for {product.part_number} yet.
            </div>
          ) : (
            <div className="border border-gray-800 rounded-lg divide-y divide-gray-800 overflow-hidden">
              {records.map((r) => <RecordRow key={r.id} r={r} showPart={false} onOpen={onOpen} />)}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

// Shared header fields for the new / edit forms.
function HeaderFields({ form, set, product }) {
  return (
    <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
      <div>
        <label className={labelCls}>Lot Number *</label>
        <input value={form.lot_number} onChange={(e) => set('lot_number', e.target.value)} className={inputCls} autoFocus />
      </div>
      <div>
        <label className={labelCls}>Lot Quantity</label>
        <input value={form.quantity} onChange={(e) => set('quantity', e.target.value)} inputMode="numeric" className={inputCls} />
      </div>
      <div>
        <label className={labelCls}>Customer</label>
        <input value={form.customer} onChange={(e) => set('customer', e.target.value)} className={inputCls} />
      </div>
      <div>
        <label className={labelCls}>Customer PO #</label>
        <input value={form.po_number} onChange={(e) => set('po_number', e.target.value)} className={inputCls} />
      </div>
      <div>
        <label className={labelCls}>Sales Order #</label>
        <input value={form.sales_order_number} onChange={(e) => set('sales_order_number', e.target.value)} className={inputCls} />
      </div>
      <div>
        <label className={labelCls}>Part # Ordered</label>
        <input value={form.part_number_ordered} onChange={(e) => set('part_number_ordered', e.target.value)} placeholder={product?.part_number || ''} className={inputCls} />
      </div>
      <div className="col-span-2 sm:col-span-3">
        <label className={labelCls}>Notes</label>
        <input value={form.notes} onChange={(e) => set('notes', e.target.value)} className={inputCls} />
      </div>
    </div>
  )
}

const emptyForm = {
  lot_number: '', quantity: '', customer: '', po_number: '',
  sales_order_number: '', part_number_ordered: '', notes: '',
}

function NewProductLotForm({ product, profile, onCancel, onCreated, onOpenExisting }) {
  const [form, setForm] = useState(emptyForm)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [existing, setExisting] = useState(null)
  const set = (k, v) => setForm((f) => ({ ...f, [k]: v }))

  const submit = async (e) => {
    e?.preventDefault()
    setSaving(true); setError(''); setExisting(null)
    try {
      const res = await createProductLot({ ...form, part_id: product.id }, profile?.id)
      if (res.error) {
        setError(res.error.message || String(res.error))
        setExisting(res.existing || null)
        setSaving(false)
        return
      }
      onCreated(res.data.id)
    } catch (err) {
      setError('Create failed: ' + (err.message || err))
      setSaving(false)
    }
  }

  return (
    <form onSubmit={submit} className="bg-gray-800/40 border border-gray-800 rounded-lg p-3 space-y-2.5">
      <div className="flex items-center justify-between">
        <span className="text-sm font-medium text-white">New product lot — {product.part_number}</span>
        <button type="button" onClick={onCancel} disabled={saving} className="text-gray-500 hover:text-white disabled:opacity-50"><X size={16} /></button>
      </div>
      {error && (
        <div className="text-xs text-red-300 bg-red-900/20 border border-red-800/50 rounded p-2 flex items-center justify-between gap-2">
          <span>{error}</span>
          {existing && (
            <button type="button" onClick={() => onOpenExisting(existing.id)} className="shrink-0 px-2 py-1 bg-gray-800 rounded text-white hover:bg-gray-700">Open it</button>
          )}
        </div>
      )}
      <HeaderFields form={form} set={set} product={product} />
      <div className="text-xs text-gray-500">
        Customer, PO and quantity print on the certificate. They can be changed later; the lot number is frozen once a package is approved.
      </div>
      <div className="flex justify-end gap-2 pt-1">
        <button type="button" onClick={onCancel} disabled={saving} className="px-3 py-1.5 text-sm text-gray-400 hover:text-white">Cancel</button>
        <button type="submit" disabled={saving || !form.lot_number.trim()} className="inline-flex items-center gap-1.5 px-4 py-1.5 bg-skynet-accent hover:bg-skynet-accent/80 disabled:opacity-50 text-white text-sm rounded">
          {saving ? <Loader2 size={14} className="animate-spin" /> : <Plus size={14} />} Create &amp; Open
        </button>
      </div>
    </form>
  )
}

// ===========================================================================
// Report header for a product lot (rendered by TraceabilityReport)
// ===========================================================================
function Metric({ label, value }) {
  return (
    <div className="bg-gray-800 rounded-lg px-3 py-2 min-w-[64px]">
      <div className="text-lg font-bold text-white leading-none">{value}</div>
      <div className="text-[10px] uppercase tracking-wide text-gray-500 mt-1">{label}</div>
    </div>
  )
}

// `pill` is the cert-package readiness pill, built by the report. `onBuild`
// creates one draft package for this lot (there is no job to pick).
export function ProductLotHeader({ header, componentCount, canWrite, profile, pill, onBuild, building, buildError, onChanged }) {
  const [editing, setEditing] = useState(false)
  const voided = !!header.voided_at
  const part = header.part

  return (
    <div className="bg-gray-900 border border-gray-800 rounded-xl p-5">
      <div className="flex items-start justify-between flex-wrap gap-3">
        <div>
          <div className="flex items-center gap-3 flex-wrap">
            <span className="text-xl font-bold text-white font-mono">{part?.part_number || '—'}</span>
            <span className="px-2 py-0.5 rounded bg-skynet-accent/20 text-skynet-accent text-sm font-mono font-semibold">Lot {header.lot_number}</span>
            {voided && <span className="px-2 py-0.5 rounded text-xs font-medium bg-red-500/20 text-red-300">Voided</span>}
            {pill}
            {canWrite && !voided && (
              <button
                onClick={onBuild}
                disabled={building}
                className="inline-flex items-center gap-1.5 px-3 py-1 bg-skynet-accent hover:bg-skynet-accent/80 disabled:opacity-50 rounded text-xs font-medium text-white"
              >
                {building ? <Loader2 size={13} className="animate-spin" /> : <FilePlus size={13} />} Build Cert Package
              </button>
            )}
            {canWrite && !voided && !editing && (
              <button
                onClick={() => setEditing(true)}
                className="inline-flex items-center gap-1.5 px-3 py-1 bg-gray-800 hover:bg-gray-700 border border-gray-700 rounded text-xs text-gray-200"
              >
                <Pencil size={13} /> Edit
              </button>
            )}
          </div>
          {part?.description && <div className="mt-1 text-gray-300">{part.description}</div>}
          <div className="mt-1 text-xs text-gray-500 flex flex-wrap gap-x-4 gap-y-0.5">
            <span className="text-gray-600">Product lot — no work order</span>
            {part?.drawing_revision && <span>Drawing Rev: <span className="text-gray-300">{part.drawing_revision}</span></span>}
            {part?.specification && <span>Spec: <span className="text-gray-300">{part.specification}</span></span>}
            <span>Customer: <span className="text-gray-300">{header.customer || '—'}</span></span>
            {header.po_number && <span>PO: <span className="text-gray-300">{header.po_number}</span></span>}
            {header.sales_order_number && <span>SO: <span className="text-gray-300">{header.sales_order_number}</span></span>}
            {header.part_number_ordered && <span>Ordered as: <span className="text-gray-300">{header.part_number_ordered}</span></span>}
            <span>Opened {fmtDate(header.created_at)}{header.created_by_name ? ` · ${header.created_by_name}` : ''}</span>
          </div>
          {header.notes && <div className="mt-1 text-xs text-gray-400">{header.notes}</div>}
        </div>
        <div className="grid grid-cols-2 gap-3 text-center">
          <Metric label="Lot Qty" value={fmtQty(header.quantity)} />
          <Metric label="Components" value={componentCount} />
        </div>
      </div>

      {buildError && (
        <div className="mt-3 text-xs text-red-300 bg-red-900/20 border border-red-800/50 rounded p-2">{buildError}</div>
      )}

      {voided && (
        <div className="mt-3 flex items-start gap-2 text-xs text-red-300 bg-red-900/20 border border-red-800/40 rounded p-2">
          <AlertTriangle size={14} className="shrink-0 mt-0.5" />
          <span>Voided {fmtDate(header.voided_at)}{header.void_reason ? ` — ${header.void_reason}` : ''}. This record is read-only.</span>
        </div>
      )}

      {!header.has_bom && !voided && (
        <div className="mt-3 flex items-start gap-2 text-xs text-amber-300 bg-amber-900/20 border border-amber-800/40 rounded p-2">
          <AlertTriangle size={14} className="shrink-0 mt-0.5" />
          <span>
            {part?.part_number} has no BOM components in SkyNet, so the product itself is the one component line below.
            To certify it component by component, add its components to the product's BOM in Armory → Products.
          </span>
        </div>
      )}

      {editing && (
        <EditProductLotForm
          header={header}
          profile={profile}
          onClose={() => setEditing(false)}
          onSaved={() => { setEditing(false); onChanged() }}
        />
      )}
    </div>
  )
}

function EditProductLotForm({ header, profile, onClose, onSaved }) {
  const [form, setForm] = useState({
    lot_number: header.lot_number || '',
    quantity: header.quantity ?? '',
    customer: header.customer || '',
    po_number: header.po_number || '',
    sales_order_number: header.sales_order_number || '',
    part_number_ordered: header.part_number_ordered || '',
    notes: header.notes || '',
  })
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [voiding, setVoiding] = useState(false)
  const [voidReason, setVoidReason] = useState('')
  const set = (k, v) => setForm((f) => ({ ...f, [k]: v }))

  const save = async (e) => {
    e?.preventDefault()
    setSaving(true); setError('')
    try {
      const { error } = await updateProductLot(header.id, form, profile?.id)
      if (error) throw error
      onSaved()
    } catch (err) {
      setError(err.message || String(err))
      setSaving(false)
    }
  }

  const doVoid = async () => {
    setSaving(true); setError('')
    try {
      const { error } = await voidProductLot(header.id, voidReason, profile?.id)
      if (error) throw error
      onSaved()
    } catch (err) {
      setError(err.message || String(err))
      setSaving(false)
    }
  }

  return (
    <form onSubmit={save} className="mt-4 bg-gray-800/40 border border-gray-800 rounded-lg p-3 space-y-2.5">
      <div className="flex items-center justify-between">
        <span className="text-sm font-medium text-white">Edit product lot</span>
        <button type="button" onClick={onClose} disabled={saving} className="text-gray-500 hover:text-white disabled:opacity-50"><X size={16} /></button>
      </div>
      {error && <div className="text-xs text-red-300 bg-red-900/20 border border-red-800/50 rounded p-2">{error}</div>}
      <HeaderFields form={form} set={set} product={header.part} />
      <div className="flex items-center justify-between gap-2 pt-1 flex-wrap">
        {voiding ? (
          <div className="flex items-center gap-2 flex-1 min-w-[280px]">
            <input
              value={voidReason}
              onChange={(e) => setVoidReason(e.target.value)}
              placeholder="Reason for voiding this record (required)"
              className={inputCls + ' py-1.5'}
            />
            <button type="button" onClick={doVoid} disabled={saving || !voidReason.trim()} className="shrink-0 inline-flex items-center gap-1 px-3 py-1.5 bg-red-600 hover:bg-red-500 disabled:opacity-50 text-white text-sm rounded">
              {saving ? <Loader2 size={14} className="animate-spin" /> : <Trash2 size={14} />} Void
            </button>
            <button type="button" onClick={() => { setVoiding(false); setVoidReason('') }} disabled={saving} className="shrink-0 px-2 py-1.5 text-sm text-gray-400 hover:text-white">Keep</button>
          </div>
        ) : (
          <button type="button" onClick={() => setVoiding(true)} disabled={saving} className="text-xs text-gray-500 hover:text-red-400 inline-flex items-center gap-1">
            <Trash2 size={12} /> Void this record…
          </button>
        )}
        {!voiding && (
          <div className="flex items-center gap-2">
            <button type="button" onClick={onClose} disabled={saving} className="px-3 py-1.5 text-sm text-gray-400 hover:text-white">Cancel</button>
            <button type="submit" disabled={saving || !String(form.lot_number).trim()} className="inline-flex items-center gap-1.5 px-4 py-1.5 bg-skynet-accent hover:bg-skynet-accent/80 disabled:opacity-50 text-white text-sm rounded">
              {saving ? <Loader2 size={14} className="animate-spin" /> : <Save size={14} />} Save
            </button>
          </div>
        )}
      </div>
      <div className="text-xs text-gray-500">
        A voided record stays on file with its reason and frees the lot number for a new record. A record with an approved package cannot be voided, and its lot number cannot change.
      </div>
    </form>
  )
}

// ===========================================================================
// Draft form: per-component lot entries for a product-lot package
// ===========================================================================
// The three lot cells of the cover's component table. `onChange(key, partNumber,
// value)` writes form_data[key][partNumber]; keys are final_lot_overrides,
// production_lot_overrides and material_lot_overrides (D-CERTPKG-15).
export function ProductLotComponentLots({ components, form, onChange, inputClass, labelClass }) {
  const rows = components || []
  if (rows.length === 0) return null
  const cell = (key, c) => (
    <input
      value={form?.[key]?.[c.part_number] ?? ''}
      onChange={(e) => onChange(key, c.part_number, e.target.value)}
      className={inputClass + ' py-1'}
    />
  )
  return (
    <div>
      <div className={labelClass + ' mb-1'}>Component Lots</div>
      <p className="text-[11px] text-gray-500 mb-2">
        These three cells print in the cover's component table. Final Lot # starts as the last lot of what is linked
        (the plated lot, not its receipt). Production Lot(s) # starts as every lot it was made from — the receipt and
        any lot in between — then a linked SkyNet job's PLN and FLN. Both can be corrected here. Material / Heat
        Lot # is entered from the supplier's certificate.
      </p>
      <div className="overflow-x-auto">
        <table className="w-full text-xs min-w-[640px]">
          <thead>
            <tr className="text-gray-500">
              <th className="text-left px-1 py-1 font-medium w-40">Component</th>
              <th className="text-left px-1 py-1 font-medium">Final Lot #</th>
              <th className="text-left px-1 py-1 font-medium">Production Lot(s) #</th>
              <th className="text-left px-1 py-1 font-medium">Material / Heat Lot #</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((c) => (
              <tr key={c.part_id}>
                <td className="px-1 py-1 align-top">
                  <div className="text-gray-300 font-mono truncate" title={c.part_number}>{c.part_number}</div>
                  {c.description && <div className="text-[10px] text-gray-600 truncate" title={c.description}>{c.description}</div>}
                </td>
                <td className="px-1 py-1 align-top">{cell('final_lot_overrides', c)}</td>
                <td className="px-1 py-1 align-top">{cell('production_lot_overrides', c)}</td>
                <td className="px-1 py-1 align-top">{cell('material_lot_overrides', c)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}
