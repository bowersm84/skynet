// lib/assembly.js — S17 assembly builds (D-ASM-20): thin wrappers over the B1 RPCs and views for Jody's
// Assembly Board and Roger's checklist review. Every write is a SECURITY DEFINER RPC gated server-side
// (builds: admin / assembly; checklists: admin / compliance). An RPC's error message is written for people, so
// callers show it as is. Settings (labor rate, overhead, lot prefix) live in lib/appSettings.js since B2.
import { supabase } from './supabase'

const rpc = async (name, args = {}) => {
  const { data, error } = await supabase.rpc(name, args)
  if (error) throw error
  return data
}

// ── Labels ─────────────────────────────────────────────────────────────────
export const BUILD_STATUS_LABELS = {
  requested: 'Requested', assigned: 'Assigned', in_progress: 'In progress', paused: 'Paused', complete: 'Complete',
  ready_for_outsource: 'Ready for outsource', at_external_vendor: 'At vendor', pending_tco: 'Pending TCO',
  released: 'Released', cancelled: 'Cancelled',
}
export const BUILD_KIND_LABELS = { order: 'Order', stock: 'Stock', special: 'Special', rework: 'Rework', program: 'Program' }
export const POST_STATUS_LABELS = {
  not_posted: 'Not posted', ready_to_post: 'Ready to post', posting: 'Posting', post_failed: 'Post failed', posted: 'Posted', verified: 'Verified', mismatch: 'Mismatch',
  not_applicable: 'No Fishbowl post',
}
export const PRIORITIES = ['critical', 'high', 'normal', 'low']
export const STEP_TYPE_LABELS = {
  pull: 'Pull', pull_check: 'Pull check', assemble: 'Assemble', pressure_test: 'Pressure test', crimp_check: 'Crimp check',
  gauge_check: 'Gauge check', tensile_shear: 'Tensile-shear', inspect: 'Inspect', release: 'Release', instruction: 'Instruction',
}
// Builds that are still on the floor (not released, not cancelled).
export const ACTIVE_BUILD_STATUSES = ['requested', 'assigned', 'in_progress', 'paused', 'complete', 'ready_for_outsource', 'at_external_vendor', 'pending_tco']

// D-ASM-02: a rework build's lot is its source lot with R appended (assembly_lot_assign does the same).
export const reworkLot = (sourceLot) => (sourceLot ? `${String(sourceLot).trim()}R` : '')

// ── Builds ─────────────────────────────────────────────────────────────────
// args: { partNumber, quantity, buildKind, priority, requestIds, reworkSourceLot, programId, programFinalLotId,
//         workOrderAssemblyId, note } → the new build's id
export function createBuild(args) {
  return rpc('assembly_build_create', {
    p_part_number: args.partNumber,
    p_quantity: args.quantity,
    p_build_kind: args.buildKind,
    p_priority: args.priority || 'normal',
    p_request_ids: args.requestIds?.length ? args.requestIds : null,
    p_rework_source_lot: args.reworkSourceLot || null,
    p_program_id: args.programId || null,
    p_program_final_lot_id: args.programFinalLotId || null,
    p_work_order_assembly_id: args.workOrderAssemblyId || null,
    p_note: args.note || null,
  })
}

// D-ASM-32: builds go to assemblers, not benches — the bench argument stays NULL, which keeps whatever bench the
// build already had (benches stay in the table, unused, for the equipment-tracking wave).
export const assignBuild = (buildId, profileId) =>
  rpc('assembly_build_assign', { p_build_id: buildId, p_bench_id: null, p_profile_id: profileId })
// S17 D2b (D-ASM-63): the release review. getBuildReview returns everything the lead looks over; releaseBuildReviewed
// records the sample check (and a count correction, when good/bad are given) and releases; sendBuildBack returns the
// build to the tablet with a reason. The one-click assembly_build_release is no longer called by the app.
export const getBuildReview = (buildId) => rpc('assembly_build_review', { p_build_id: buildId })
export const releaseBuildReviewed = (buildId, { sampleQty, note = null, good = null, bad = null, countReason = null }) =>
  rpc('assembly_build_release_reviewed', {
    p_build_id: buildId, p_sample_qty: sampleQty, p_sample_result: 'pass', p_note: note,
    p_good: good, p_bad: bad, p_count_reason: countReason,
  })
export const sendBuildBack = (buildId, { reason, sampleQty = null, sampleResult = null, note = null }) =>
  rpc('assembly_build_send_back', {
    p_build_id: buildId, p_reason: reason, p_sample_qty: sampleQty, p_sample_result: sampleResult, p_note: note,
  })
export const cancelBuild = (buildId, reason) => rpc('assembly_build_cancel', { p_build_id: buildId, p_reason: reason })
export const assignLot = (buildId) => rpc('assembly_lot_assign', { p_build_id: buildId })
// lots: [{ part, lot }] → true when this component-lot set has never been built for the part (D-ASM-08 second PIN)
export const lotSetIsNew = (partNumber, lots) => rpc('assembly_lot_set_is_new', { p_part_number: partNumber, p_lots: lots })

export async function listOpenRequests() {
  const { data, error } = await supabase
    .from('v_assembly_requests_open')
    .select('*')
    .order('earliest_due', { ascending: true, nullsFirst: false })
    .order('part_number', { ascending: true })
  if (error) throw error
  return data || []
}

// ── The assembly queue and coming from production (S17 D4b, D-ASM-68) ──────
// Work orders whose machined components are all cleared and that have no build yet, with the quantity the cleared
// components can make (build_quantity), why a build cannot be made (blocked_reason) and a cancelled build's note.
export const listProductionQueue = async () => (await rpc('assembly_queue_production')) || []
// Open work orders with a component still in production: each component's stage, schedule and estimates.
export const listPipeline = async () => (await rpc('assembly_production_pipeline')) || []
// Fishbowl BOM components of these assemblies with on hand, committed, available, in production and reorder minimum.
export async function componentStock(partNumbers) {
  const parts = [...new Set((partNumbers || []).filter(Boolean))]
  if (!parts.length) return []
  return (await rpc('assembly_component_stock', { p_part_numbers: parts })) || []
}
// Create a production work order's build (admin / assembly; raises the reason when it cannot). quantity: how many to
// build now, 1 to what the cleared components can make (D-ASM-70); left out, the server builds all it can.
// → { id, build_number }; build_number is null if the read-back fails (the build is made either way).
export async function createBuildForWo(woaId, quantity = null) {
  const id = await rpc('assembly_build_create_for_wo', { p_woa_id: woaId, p_quantity: quantity })
  const { data } = await supabase.from('assembly_builds').select('build_number').eq('id', id).maybeSingle()
  return { id, build_number: data?.build_number || null }
}

// Every build still on the floor, plus released builds still waiting on Fishbowl (ready to post / mismatch) or
// released in the last releasedDays days, so a just-released card does not vanish from Jody's board.
export async function listBoard({ releasedDays = 7 } = {}) {
  const since = new Date(Date.now() - releasedDays * 86400000).toISOString()
  const { data, error } = await supabase
    .from('v_assembly_builds_board')
    .select('*')
    .or(`status.in.(${ACTIVE_BUILD_STATUSES.join(',')}),and(status.eq.released,fb_post_status.in.(ready_to_post,mismatch)),and(status.eq.released,released_at.gte.${since})`)
    .order('created_at', { ascending: true })
  if (error) throw error
  return data || []
}

// S17 D2b (D-ASM-63): the lead's latest send-back of each build, which v_assembly_builds_board does not carry.
// Read from assembly_builds by id and merged in by the caller. → { [id]: { sent_back_reason, sent_back_at } }
export async function listSentBack(buildIds) {
  const ids = [...new Set((buildIds || []).filter(Boolean))]
  if (!ids.length) return {}
  const { data, error } = await supabase.from('assembly_builds').select('id, sent_back_reason, sent_back_at').in('id', ids)
  if (error) throw error
  return Object.fromEntries((data || []).map((r) => [r.id, { sent_back_reason: r.sent_back_reason, sent_back_at: r.sent_back_at }]))
}

// Active profiles holding the assembly role (primary or in roles[]), with their avatars — the board's columns.
export async function listAssemblers() {
  const { data, error } = await supabase
    .from('v_assemblers')
    .select('id, full_name, username, avatar_icon, avatar_color')
    .order('full_name')
  if (error) throw error
  return data || []
}

// The last released build of a part — Jody's "how many did we make last time" hint. → { quantity, released_at } | null
export async function lastBuildQty(partNumber) {
  const { data, error } = await supabase
    .from('assembly_builds')
    .select('quantity, released_at')
    .eq('part_number', partNumber)
    .eq('status', 'released')
    .order('released_at', { ascending: false })
    .limit(1)
  if (error) throw error
  return (data || [])[0] || null
}

// On-hand Fishbowl lots of a part (the bridge's tag mirror), oldest first — the rework source-lot picker.
export async function tagLotsForPart(partNumber) {
  const { data, error } = await supabase
    .from('fb_tags')
    .select('fb_tag_id, tag_num, lot_number, qty, location, tag_created')
    .eq('part_num', partNumber)
    .is('removed_at', null)
    .gt('qty', 0)
    .order('tag_created', { ascending: true })
  if (error) throw error
  return data || []
}

// Assembly parts for "create a build from scratch" (number or description match).
export async function searchAssemblyParts(term, limit = 25) {
  const t = String(term || '').trim().replace(/[%,()]/g, ' ')
  let q = supabase.from('parts').select('id, part_number, description, assembly_family').eq('part_type', 'assembly').eq('is_active', true)
  if (t) q = q.or(`part_number.ilike.%${t}%,description.ilike.%${t}%`)
  const { data, error } = await q.order('part_number').limit(limit)
  if (error) throw error
  return data || []
}

// ── Checklist families (D-ASM-07) ──────────────────────────────────────────
export async function listFamilies() {
  const { data, error } = await supabase.from('v_assembly_checklist_families').select('*')
  if (error) throw error
  return data || []
}

export async function listSteps(templateId) {
  const { data, error } = await supabase
    .from('assembly_checklist_steps')
    .select('*')
    .eq('template_id', templateId)
    .order('step_order')
  if (error) throw error
  return data || []
}

// Every part mapped to a family (the view only carries eight examples).
export async function listFamilyParts(familyKey) {
  const { data, error } = await supabase
    .from('parts')
    .select('id, part_number, description')
    .eq('assembly_family', familyKey)
    .order('part_number')
  if (error) throw error
  return data || []
}

// status: 'draft' | 'approved' | 'retired' | null (keep); name: null keeps the name.
export const setTemplate = (templateId, name = null, status = null) =>
  rpc('assembly_template_set', { p_template_id: templateId, p_name: name, p_status: status })

// fields: { label, pins, thresholdMin, sampleQty, instructionText } — anything left undefined is kept.
export const setStep = (stepId, fields = {}) => rpc('assembly_step_set', {
  p_step_id: stepId,
  p_label: fields.label ?? null,
  p_pins: fields.pins ?? null,
  p_threshold_min: fields.thresholdMin ?? null,
  p_sample_qty: fields.sampleQty ?? null,
  p_instruction_text: fields.instructionText ?? null,
})

// Moves parts into another family (Roger's merge). → parts updated
export const setPartFamily = (partNumbers, familyKey) =>
  rpc('assembly_part_set_family', { p_part_numbers: partNumbers, p_family_key: familyKey })

// ── Fishbowl MO and posting (S17 D1, D-ASM-52…55) ───────────────────────────
// Ashley's post cards: released builds waiting to post, posted, mismatched, or verified in the last 24 h.
export async function listPostCards() {
  const { data, error } = await supabase.from('v_assembly_post_cards').select('*').order('released_at', { ascending: true })
  if (error) throw error
  return data || []
}

// The Order Queue tab's count: cards that still need Ashley (not verified).
export async function countPostCards() {
  const { count, error } = await supabase.from('v_assembly_post_cards').select('id', { count: 'exact', head: true })
    .in('fb_post_status', ['ready_to_post', 'post_failed', 'posted', 'mismatch'])
  if (error) throw error
  return count || 0
}

// Re-check against the Fishbowl mirror now (admin / assembly / order processor). → builds whose status changed
export const verifyPosts = (buildIds = null) => rpc('assembly_verify_posts', { p_build_ids: buildIds })
// Link a hand-made Fishbowl MO by its number (D-ASM-55).
export const linkBuildMo = (buildId, moNumber) => rpc('assembly_build_link_mo', { p_build_id: buildId, p_mo_num: moNumber })
// Ask the bridge again after an MO error.
export const retryBuildMo = (buildId) => rpc('assembly_build_mo_retry', { p_build_id: buildId })
// S17 D2a (D-ASM-61): ask the bridge to post the build again after a failed automatic post.
export const retryBuildPost = (buildId) => rpc('assembly_build_post_retry', { p_build_id: buildId })
// ── Machined orders (S17 D3a, D-ASM-65) ─────────────────────────────────────
// Since D4b (D-ASM-68) a work order's build is created from the assembly queue: createBuildForWo, above.

// Machined lots to Fishbowl: every add needing attention (held / failed) or still with the bridge (queued), plus the
// last `days` days of the rest, newest first.
export async function listClearanceAdds({ days = 7 } = {}) {
  const since = new Date(Date.now() - days * 86400000).toISOString()
  const { data, error } = await supabase.from('v_fb_clearance_adds').select('*')
    .or(`needs_attention.eq.true,status.eq.queued,created_at.gte.${since},queued_at.gte.${since},done_at.gte.${since},resolved_at.gte.${since}`)
    .order('created_at', { ascending: false })
    .limit(500)
  if (error) throw error
  return data || []
}
// Ask again (admin / compliance / assembly). → { status, hold_reason }
export const retryClearanceAdd = (id) => rpc('fb_clearance_add_retry', { p_id: id })
// A person added the lot in Fishbowl by hand; the note says what (lot and quantity).
export const markClearanceAddManual = (id, note) => rpc('fb_clearance_add_mark_manual', { p_id: id, p_note: note })
