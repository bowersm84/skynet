//
// Cert Repository — product-lot cert records (S15 Batch C, manual certs).
// See Decisions.md D-CERT-14..16 and D-CERTPKG-14..15.
//
// A product-lot cert record (cert_product_lots) is a product + lot with NO work
// order and NO job: an outsourced / purchased lot, or any lot SkyNet did not
// produce. It carries the same things a work order carries in the Cert Repository
// — component lines from the product's BOM, linked component lots, linked SkyNet
// jobs, documents — through its own link tables:
//   cert_product_lots(id, part_id, lot_number, customer, po_number,
//     sales_order_number, part_number_ordered, quantity, notes, created_by,
//     created_at, updated_by, updated_at, voided_at, voided_by, void_reason)
//   cert_product_lot_component_lots(id, cert_product_lot_id, component_lot_id, ...)
//   cert_product_lot_jobs(id, cert_product_lot_id, job_id, ...)
//   cert_product_lot_documents(id, cert_product_lot_id, part_id NULL = the product
//     itself, document_type, file_name, file_path, ...)
//
// Two halves:
//   • record CRUD + search (this file only)
//   • SCOPE dispatchers — the shared Cert Repository components link lots / jobs /
//     documents through these, passing a scope { kind: 'work_order' | 'product_lot',
//     id }. The work-order branch calls the original certRepository.js functions
//     unchanged; the product-lot branch writes the tables above.
//
// Conventions honoured (same as certRepository.js): only .eq()/.ilike()/.in()
// filters, no nested embeds, flat fetch + merge here. Records are never deleted —
// they are voided with a reason (the DB has no DELETE grant on cert_product_lots).
// The read path for one record is getProductLotTraceability in certRepository.js.
//
import { supabase } from './supabase'
import { uploadDocument, deleteDocument } from './s3'
import {
  linkLotToWorkOrder,
  unlinkLotFromWorkOrder,
  linkJobToWorkOrder,
  unlinkJobFromWorkOrder,
  uploadWorkOrderComponentDocument,
  deleteWorkOrderComponentDocument,
} from './certRepository'

const uniq = (arr) => [...new Set((arr || []).filter(Boolean))]

const RECORD_COLS = 'id, part_id, lot_number, customer, po_number, sales_order_number, part_number_ordered, quantity, notes, created_by, created_at, updated_at, voided_at, void_reason'

const blank = (v) => {
  const s = v == null ? '' : String(v).trim()
  return s === '' ? null : s
}

// '' / null → null; otherwise a whole number >= 0, or { error } when it is not one.
function parseQuantity(v) {
  const s = blank(v)
  if (s === null) return { value: null }
  const n = Number(String(s).replace(/,/g, ''))
  if (!Number.isInteger(n) || n < 0) return { error: new Error('Lot quantity must be a whole number.') }
  return { value: n }
}

export const isProductLotScope = (scope) => scope?.kind === 'product_lot'

// What a scope is called in confirm / help text.
export const scopeNoun = (scope) => (isProductLotScope(scope) ? 'product lot' : 'work order')

// ---------------------------------------------------------------------------
// Decoration: part + package status for a list of records
// ---------------------------------------------------------------------------

async function decorateRecords(records) {
  const rows = records || []
  if (rows.length === 0) return []
  const partIds = uniq(rows.map((r) => r.part_id))
  const ids = rows.map((r) => r.id)
  const [{ data: parts }, { data: pkgs }] = await Promise.all([
    supabase.from('parts').select('id, part_number, description, part_type').in('id', partIds),
    supabase.from('cert_packages').select('id, cert_product_lot_id, status').in('cert_product_lot_id', ids),
  ])
  const partById = {}
  ;(parts || []).forEach((p) => { partById[p.id] = p })
  const pkgCount = {}
  for (const p of pkgs || []) {
    const c = pkgCount[p.cert_product_lot_id] || (pkgCount[p.cert_product_lot_id] = { approved: 0, draft: 0 })
    if (p.status === 'approved') c.approved += 1
    else c.draft += 1
  }
  return rows.map((r) => ({
    ...r,
    part_number: partById[r.part_id]?.part_number || '—',
    part_description: partById[r.part_id]?.description || '',
    approvedPackages: pkgCount[r.id]?.approved || 0,
    draftPackages: pkgCount[r.id]?.draft || 0,
  }))
}

// ---------------------------------------------------------------------------
// Search + lists
// ---------------------------------------------------------------------------

// Products (any part) by part number, each with its BOM component count and its
// number of live cert records. Exact part-number matches sort first.
export async function searchProducts(term) {
  const q = (term || '').trim()
  if (!q) return []
  const { data: parts } = await supabase
    .from('parts')
    .select('id, part_number, description, part_type, is_active, drawing_revision')
    .ilike('part_number', `%${q}%`)
    .order('part_number', { ascending: true })
    .limit(40)
  const rows = parts || []
  if (rows.length === 0) return []
  const ids = rows.map((p) => p.id)
  const [{ data: bom }, { data: recs }] = await Promise.all([
    supabase.from('assembly_bom').select('assembly_id').in('assembly_id', ids),
    supabase.from('cert_product_lots').select('id, part_id, voided_at').in('part_id', ids),
  ])
  const bomCount = {}
  ;(bom || []).forEach((b) => { bomCount[b.assembly_id] = (bomCount[b.assembly_id] || 0) + 1 })
  const recCount = {}
  ;(recs || []).forEach((r) => { if (!r.voided_at) recCount[r.part_id] = (recCount[r.part_id] || 0) + 1 })
  const lower = q.toLowerCase()
  return rows
    .map((p) => ({ ...p, bomCount: bomCount[p.id] || 0, recordCount: recCount[p.id] || 0 }))
    .sort((a, b) =>
      ((b.part_number || '').toLowerCase() === lower) - ((a.part_number || '').toLowerCase() === lower) ||
      (b.recordCount > 0) - (a.recordCount > 0) ||
      (a.part_number || '').localeCompare(b.part_number || ''))
}

// Live cert records matching a term on lot number, customer or PO, plus the
// records of any product whose part number matches. Newest first.
export async function searchProductLots(term) {
  const q = (term || '').trim()
  if (!q) return []
  const like = `%${q}%`
  const { data: parts } = await supabase.from('parts').select('id').ilike('part_number', like).limit(200)
  const partIds = (parts || []).map((p) => p.id)
  const queries = [
    supabase.from('cert_product_lots').select(RECORD_COLS).ilike('lot_number', like),
    supabase.from('cert_product_lots').select(RECORD_COLS).ilike('customer', like),
    supabase.from('cert_product_lots').select(RECORD_COLS).ilike('po_number', like),
  ]
  if (partIds.length) queries.push(supabase.from('cert_product_lots').select(RECORD_COLS).in('part_id', partIds))
  const results = await Promise.all(queries)
  const seen = new Set()
  const rows = []
  for (const res of results) {
    for (const r of res.data || []) {
      if (seen.has(r.id) || r.voided_at) continue
      seen.add(r.id)
      rows.push(r)
    }
  }
  rows.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
  return decorateRecords(rows)
}

// The most recently created live records — the view's landing list.
export async function listRecentProductLots(limit = 20) {
  const { data } = await supabase
    .from('cert_product_lots')
    .select(RECORD_COLS)
    .order('created_at', { ascending: false })
    .limit(limit * 2)
  return decorateRecords((data || []).filter((r) => !r.voided_at).slice(0, limit))
}

// Every record for one product, newest first. Voided records are included (and
// flagged) so the history of a lot number is visible on its product.
export async function listProductLotsForPart(partId) {
  if (!partId) return []
  const { data } = await supabase
    .from('cert_product_lots')
    .select(RECORD_COLS)
    .eq('part_id', partId)
    .order('created_at', { ascending: false })
  return decorateRecords(data || [])
}

// ---------------------------------------------------------------------------
// Record create / edit / void
// ---------------------------------------------------------------------------

// The live record for a product + lot, if one exists (case- and space-insensitive
// on the lot, matching the DB's unique index).
async function findLiveRecord(partId, lotNumber) {
  const lot = String(lotNumber || '').trim()
  if (!partId || !lot) return null
  const { data } = await supabase
    .from('cert_product_lots')
    .select('id, lot_number, voided_at')
    .eq('part_id', partId)
    .ilike('lot_number', lot.replace(/[%_\\]/g, '\\$&'))
  return (data || []).find((r) => !r.voided_at && String(r.lot_number).trim().toLowerCase() === lot.toLowerCase()) || null
}

const isDuplicate = (error) => !!error && (error.code === '23505' || /duplicate key|cpl_part_lot_uidx/i.test(error.message || ''))

function headerFields(payload) {
  return {
    customer: blank(payload.customer),
    po_number: blank(payload.po_number),
    sales_order_number: blank(payload.sales_order_number),
    part_number_ordered: blank(payload.part_number_ordered),
    notes: blank(payload.notes),
  }
}

// Create a record. `payload` = { part_id, lot_number, customer, po_number,
// sales_order_number, part_number_ordered, quantity, notes }. Returns
// { data, error, existing } — `existing` is the live record already holding that
// product + lot, when that is why the insert was refused.
export async function createProductLot(payload, profileId) {
  const lot = String(payload?.lot_number || '').trim()
  if (!payload?.part_id) return { data: null, error: new Error('Pick a product first.') }
  if (!lot) return { data: null, error: new Error('Lot number is required.') }
  const qty = parseQuantity(payload.quantity)
  if (qty.error) return { data: null, error: qty.error }

  const { data, error } = await supabase
    .from('cert_product_lots')
    .insert({
      part_id: payload.part_id,
      lot_number: lot,
      ...headerFields(payload),
      quantity: qty.value,
      created_by: profileId || null,
      updated_by: profileId || null,
    })
    .select(RECORD_COLS)
    .single()
  if (isDuplicate(error)) {
    const existing = await findLiveRecord(payload.part_id, lot)
    return { data: null, existing, error: new Error(`A cert record for this product and lot ${lot} already exists.`) }
  }
  return { data, error }
}

// Edit a record's header. The product never changes; the lot number is frozen by
// the DB once a package is approved for the record (its GUARD message is passed
// through). Returns { data, error }.
export async function updateProductLot(id, payload, profileId) {
  const lot = String(payload?.lot_number || '').trim()
  if (!id) return { data: null, error: new Error('No record to update.') }
  if (!lot) return { data: null, error: new Error('Lot number is required.') }
  const qty = parseQuantity(payload.quantity)
  if (qty.error) return { data: null, error: qty.error }

  const { data, error } = await supabase
    .from('cert_product_lots')
    .update({
      lot_number: lot,
      ...headerFields(payload),
      quantity: qty.value,
      updated_by: profileId || null,
    })
    .eq('id', id)
    .select(RECORD_COLS)
    .maybeSingle()
  if (isDuplicate(error)) return { data: null, error: new Error(`Another cert record for this product already uses lot ${lot}.`) }
  if (!error && !data) return { data: null, error: new Error('The record was not updated — you may not have permission.') }
  return { data, error }
}

// Void a record (soft delete — it stays on file with the reason). Refused by the
// DB when an approved package exists for it.
export async function voidProductLot(id, reason, profileId) {
  const why = String(reason || '').trim()
  if (!id) return { data: null, error: new Error('No record to void.') }
  if (!why) return { data: null, error: new Error('A reason is required to void a cert record.') }
  const { data, error } = await supabase
    .from('cert_product_lots')
    .update({
      voided_at: new Date().toISOString(),
      voided_by: profileId || null,
      void_reason: why,
      updated_by: profileId || null,
    })
    .eq('id', id)
    .select('id, voided_at')
    .maybeSingle()
  if (!error && !data) return { data: null, error: new Error('The record was not voided — you may not have permission.') }
  return { data, error }
}

// ---------------------------------------------------------------------------
// Scope dispatchers (work order | product lot) for the shared components
// ---------------------------------------------------------------------------

// Link an existing component lot. Idempotent via the UNIQUE pair — a duplicate
// returns a handled error the caller can ignore.
export async function linkLotToScope(scope, componentLotId, profileId, notes) {
  if (!isProductLotScope(scope)) return linkLotToWorkOrder(scope.id, componentLotId, profileId, notes)
  const { data, error } = await supabase
    .from('cert_product_lot_component_lots')
    .insert({
      cert_product_lot_id: scope.id,
      component_lot_id: componentLotId,
      linked_by: profileId || null,
      notes: notes || null,
    })
    .select('id')
    .single()
  return { data, error }
}

export async function unlinkLotFromScope(scope, componentLotId) {
  if (!isProductLotScope(scope)) return unlinkLotFromWorkOrder(scope.id, componentLotId)
  const { error } = await supabase
    .from('cert_product_lot_component_lots')
    .delete()
    .eq('cert_product_lot_id', scope.id)
    .eq('component_lot_id', componentLotId)
  return { error }
}

// Link a SkyNet job (any work order, or a standalone finishing job) as a source.
export async function linkJobToScope(scope, jobId, notes, profileId) {
  if (!isProductLotScope(scope)) return linkJobToWorkOrder(scope.id, jobId, notes, profileId)
  const { data, error } = await supabase
    .from('cert_product_lot_jobs')
    .insert({
      cert_product_lot_id: scope.id,
      job_id: jobId,
      linked_by: profileId || null,
      notes: notes || null,
    })
    .select('id')
    .single()
  return { data, error }
}

// Remove a job link by its link-row id (the traceability source's link_id).
export async function unlinkJobFromScope(scope, linkId) {
  if (!isProductLotScope(scope)) return unlinkJobFromWorkOrder(linkId)
  const { error } = await supabase
    .from('cert_product_lot_jobs')
    .delete()
    .eq('id', linkId)
    .eq('cert_product_lot_id', scope.id)
  return { error }
}

// Upload a document onto a component line (partId) or, on a product lot only,
// onto the product itself (partId null). S3 key:
//   cert-product-lots/<record>/<part id | 'product'>/<ts>_<name>
// If the row is refused (e.g. RLS) the just-uploaded object is removed.
export async function uploadScopeDocument(scope, partId, file, documentType, notes, profileId) {
  if (!isProductLotScope(scope)) {
    return uploadWorkOrderComponentDocument(scope.id, partId, file, documentType, notes, profileId)
  }
  const { fileName, filePath, fileSize, mimeType } = await uploadDocument(file, `cert-product-lots/${scope.id}/${partId || 'product'}`)
  const { data, error } = await supabase
    .from('cert_product_lot_documents')
    .insert({
      cert_product_lot_id: scope.id,
      part_id: partId || null,
      document_type: documentType || 'other',
      file_name: file.name || fileName,
      file_path: filePath,
      file_size: fileSize,
      mime_type: mimeType,
      notes: notes || null,
      uploaded_by: profileId || null,
    })
    .select('*')
    .single()
  if (error) {
    try { await deleteDocument(filePath) } catch (e) { console.error('Orphan S3 cleanup failed:', e) }
  }
  return { data, error }
}

// Delete a document. Row first, then the S3 object (best-effort) — a refused
// delete never leaves a row pointing at a missing file.
export async function deleteScopeDocument(scope, documentId, filePath) {
  if (!isProductLotScope(scope)) return deleteWorkOrderComponentDocument(documentId, filePath)
  const { error } = await supabase
    .from('cert_product_lot_documents')
    .delete()
    .eq('id', documentId)
    .eq('cert_product_lot_id', scope.id)
  if (error) return { error }
  if (filePath) {
    try { await deleteDocument(filePath) } catch (e) { console.error('Product-lot doc S3 delete failed (row removed):', e) }
  }
  return { error: null }
}
