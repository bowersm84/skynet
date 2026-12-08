// lib/assemblyKiosk.js — data access for the assembly kiosk (S17 Batch C, D-ASM-40).
// Thin wrappers over the C1 / C2a functions and views. Every write is a SECURITY DEFINER function gated on the
// server (admin / assembly); the signed-in assembler is auth.uid() from the kiosk token, and a second person is
// identified by their PIN on the server — the client never sends anyone's id.
// Messages raised by these functions are written for people: show them as they are.
// PIN misses are results, not errors (D-ASM-44): resolvePin → { ok:false, message }, startBuild →
// { started:false, reason:'second_pin_rejected', message }, signStep → { result:'pin_rejected', which, message },
// closeoutBuild → { closed:false, reason:'inspector_pin_rejected', message }, changeOwnPin → { ok:false, message }.
import { supabase } from './supabase'

const rpc = async (name, args = {}) => {
  const { data, error } = await supabase.rpc(name, args)
  if (error) throw error
  return data
}

// The board's columns: no checklist (steps), which only the build being worked needs. S17 D4a (D-ASM-67): crew — the
// people on the build in operator order, each with on_now, task_note, minutes and qty_done.
const BOARD_COLUMNS = [
  'id', 'build_number', 'part_number', 'part_description', 'quantity', 'build_kind', 'status', 'priority',
  'wave_count', 'wave_current', 'assigned_to', 'assigned_name', 'assigned_avatar_icon', 'assigned_avatar_color',
  'earliest_due', 'lots_pulled', 'open_sessions', 'minutes_total', 'program_id', 'crew',
].join(', ')

// S17 D2b (D-ASM-63): the lead's send-back (sent_back_reason, sent_back_at) is not in v_assembly_kiosk_builds. It is
// read from assembly_builds (the tablet-only role may read it) and merged in by id. A failed read leaves the builds as
// they are: the notice is a hint, and the tablet must keep working.
async function withSentBack(rows) {
  const ids = rows.map((r) => r.id).filter(Boolean)
  if (!ids.length) return rows
  const { data, error } = await supabase.from('assembly_builds').select('id, sent_back_reason, sent_back_at').in('id', ids)
  if (error) { console.warn('send-back read failed:', error.message); return rows }
  const by = new Map((data || []).map((r) => [r.id, r]))
  return rows.map((r) => ({ ...r, sent_back_reason: by.get(r.id)?.sent_back_reason ?? null, sent_back_at: by.get(r.id)?.sent_back_at ?? null }))
}

// Open builds (requested / assigned / in_progress / paused) for the board.
export async function listKioskBuilds() {
  const { data, error } = await supabase.from('v_assembly_kiosk_builds').select(BOARD_COLUMNS)
  if (error) throw error
  return withSentBack(data || [])
}

// One open build with the current wave's checklist (steps), or null once it has left the open list.
export async function getKioskBuild(buildId) {
  const { data, error } = await supabase.from('v_assembly_kiosk_builds').select('*').eq('id', buildId).maybeSingle()
  if (error) throw error
  return data ? (await withSentBack([data]))[0] : null
}

// The caller's open session on a build, or null.
export async function myOpenSession(buildId, profileId) {
  const { data, error } = await supabase
    .from('assembly_sessions').select('id, clock_in')
    .eq('build_id', buildId).eq('profile_id', profileId).is('clock_out', null)
    .order('clock_in', { ascending: false }).limit(1)
  if (error) throw error
  return data?.[0] || null
}

// Components of the build's current wave, each with its on-hand lots from the Fishbowl tag mirror.
export async function listComponents(buildId, wave) {
  const rows = await rpc('assembly_kiosk_components', { p_build_id: buildId })
  return (rows || []).filter((r) => Number(r.wave) === Number(wave))
}

// D-ASM-58: the lots pulled for a build's wave — what the Component check approves — as [{ part, lot, qty }].
// The tablet-only role may read assembly_component_lots (C4).
export async function listPulledLots(buildId, wave) {
  const { data, error } = await supabase.from('assembly_component_lots')
    .select('component_part_number, lot_number, qty').eq('build_id', buildId).eq('wave', wave)
  if (error) throw error
  return (data || []).map((r) => ({ part: r.component_part_number, lot: r.lot_number, qty: r.qty }))
}

// D-ASM-67: the caller's build to go back to after leaving or closing out another — the latest build they were moved off
// by joining another one ("switched build"), still open on the tablet, that they have not been back to since and are
// not clocked into now. → { id, build_number, part_number } or null. excludeBuildId: the build just left.
export async function myReturnBuild(profileId, excludeBuildId = null) {
  const { data, error } = await supabase
    .from('assembly_sessions').select('build_id, pause_reason, clock_out')
    .eq('profile_id', profileId).not('clock_out', 'is', null)
    .order('clock_out', { ascending: false }).limit(20)
  if (error) throw error
  const latest = new Map() // build_id → that build's latest closed session of mine
  for (const s of data || []) if (!latest.has(s.build_id)) latest.set(s.build_id, s)
  const candidates = [...latest.values()].filter((s) => s.pause_reason === 'switched build' && s.build_id !== excludeBuildId)
  for (const s of candidates) {
    const { data: b, error: bErr } = await supabase.from('v_assembly_kiosk_builds')
      .select('id, build_number, part_number').eq('id', s.build_id).maybeSingle()
    if (bErr) throw bErr
    if (!b) continue
    if (await myOpenSession(b.id, profileId)) continue
    return b
  }
  return null
}

// D-ASM-67: task_note is what the person says they are doing on the build (free text, at most 200 characters on the
// server); required there once app_settings.assembly_task_note_required is on.
export const startBuild = (buildId, lots, secondPin = null, taskNote = null) =>
  rpc('assembly_build_start', { p_build_id: buildId, p_lots: lots, p_second_pin: secondPin, p_task_note: taskNote })

export const clockIn = (buildId, taskNote = null) => rpc('assembly_session_clock_in', { p_build_id: buildId, p_task_note: taskNote })

// D-ASM-67: change what I am doing while clocked in.
export const setTaskNote = (buildId, taskNote) => rpc('assembly_session_set_note', { p_build_id: buildId, p_task_note: taskNote })

export const clockOut = (buildId, qtyDone, reason) =>
  rpc('assembly_session_clock_out', { p_build_id: buildId, p_qty_done: qtyDone, p_reason: reason || null })

export const signStep = (buildId, stepId, pins, readings) =>
  rpc('assembly_step_signoff', {
    p_build_id: buildId,
    p_step_id: stepId,
    p_pins: pins,
    p_readings: readings && readings.length ? readings : null,
    p_note: null,
  })

// D-ASM-67: an inspect step is signed by two inspectors, two different people.
export const closeoutBuild = (buildId, good, bad, inspectorPin = null, inspectorPin2 = null) =>
  rpc('assembly_build_closeout', { p_build_id: buildId, p_good: good, p_bad: bad, p_inspector_pin: inspectorPin, p_inspector_pin_2: inspectorPin2 })

// { ok:true, profile_id, full_name } | { ok:false, reason, message, retry_after_seconds? }
export const resolvePin = (pin) => rpc('assembly_pin_resolve', { p_pin: pin })

// The signed-in person's own PIN. A PIN on file (a temporary one too) must be passed as currentPin.
export const changeOwnPin = (newPin, currentPin) =>
  rpc('profile_pin_set', { p_new_pin: newPin, p_current_pin: currentPin ?? null })

// The display prefix for assembly lots ("ALN-"); the stored lot is the bare number (D-ASM-02).
export async function lotPrefixDisplay() {
  const { data } = await supabase.from('app_settings').select('value').eq('key', 'assembly_lot_prefix_display').maybeSingle()
  return typeof data?.value === 'string' ? data.value : ''
}
