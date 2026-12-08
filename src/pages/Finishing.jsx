import { useState, useEffect, useCallback, useRef } from 'react'
import { supabase } from '../lib/supabase'
import { kioskAuthLockedMessage, isKioskOnly, KIOSK_ONLY_MESSAGE, KIOSK_UNREACHABLE_MESSAGE } from '../lib/kioskAuth'
import { uploadDocument, getDocumentUrl } from '../lib/s3'
import { buildTravelerHTML, fetchCOAllocationsForTraveler, fetchAssemblyChainForTraveler, fetchMergeInfoForTraveler } from '../lib/traveler'
import { summarizeWOAllocations, formatWODueDate } from '../lib/workOrderDisplay'
import { batchRequiresChemicals } from '../lib/routing'
import { evaluateJobShortfall } from '../lib/shortfall'
import { resolveCompletionStatus } from '../lib/finishingCompletion'
import CustomerDisplay from '../components/CustomerDisplay'
import {
  Lock,
  Loader2,
  LogOut,
  Play,
  CheckCircle,
  Clock,
  AlertTriangle,
  Package,
  Beaker,
  FileText,
  X,
  Timer,
  RefreshCw,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  History,
  Minimize2,
  Maximize2,
  ArrowRight,
  Droplets,
  Flame,
  Wind,
  List,
  Columns,
  Hash,
  RotateCw,
  Search,
  Paperclip,
  Upload,
  Eye,
  ExternalLink,
  Paintbrush,
  Thermometer
} from 'lucide-react'
import PinPad from '../components/PinPad'

// Same key as Kiosk.jsx — a shared tablet has ONE device identity across
// pages, so kiosk and finishing sessions on it are mutually recognizable.
const KIOSK_DEVICE_ID_KEY = 'skynet.kiosk.device_id'

function getKioskDeviceId() {
  try {
    let id = localStorage.getItem(KIOSK_DEVICE_ID_KEY)
    if (!id) {
      id = (crypto?.randomUUID?.() || `dev-${Date.now()}-${Math.random().toString(36).slice(2)}`)
      localStorage.setItem(KIOSK_DEVICE_ID_KEY, id)
    }
    return id
  } catch {
    // Storage blocked (private mode etc.). Fall back to a per-tab id —
    // the user will have to PIN in every refresh, which is the SAFE
    // failure mode.
    return `ephemeral-${Date.now()}-${Math.random().toString(36).slice(2)}`
  }
}

// Stage definitions — standard flow (Wash → Treatment → Dry)
const STAGES = [
  { key: 'wash', label: 'Wash', icon: Droplets },
  { key: 'treatment', label: 'Treatment', icon: Flame },
  { key: 'dry', label: 'Dry', icon: Wind }
]
// Dry-film flow (D-GIZA-02): one batch = one oven load, Paint → Bake. The FLN is
// assigned when Bake completes (D-GIZA-03), not at creation like the other types.
const DRY_FILM_STAGES = [
  { key: 'paint', label: 'Paint', icon: Paintbrush },
  { key: 'bake', label: 'Bake', icon: Thermometer }
]
const BAKE_MINUTES = 120          // 2 h cure (D-GIZA-12)
const DEFAULT_BAKE_TEMP_F = 300   // D-GIZA-31: Giza dry-film cure 300 °F for 2 h (was 350)
const isDryFilmBatch = (batch) => batch?.standalone_operation_type === 'dry_film'
const stagesFor = (batch) => (isDryFilmBatch(batch) ? DRY_FILM_STAGES : STAGES)

export default function Finishing() {
  // Per-device id — stable across reloads via localStorage. Binds the
  // kiosk_sessions row to this physical device so logging out here only
  // touches this device's session, not the operator's kiosk sessions.
  const deviceIdRef = useRef(getKioskDeviceId())
  // Finishing machine anchor for the current session, captured at login.
  const finishingMachineIdRef = useRef(null)
  // Expiry (epoch seconds) of the kiosk-authenticate token (D-ASM-41).
  const tokenExpiresAtRef = useRef(null)

  // Auth state
  const [pin, setPin] = useState('')
  const [operator, setOperator] = useState(null)
  const [authError, setAuthError] = useState(null)
  const [authenticating, setAuthenticating] = useState(false)

  // Queue state
  const [queue, setQueue] = useState([])
  const [activeBatches, setActiveBatches] = useState([])
  const [recentCompletions, setRecentCompletions] = useState([])
  // Active CO allocations grouped by work_order_id, used to derive Customer
  // and earliest Due Date on batch cards. Map<woId, allocation[]>.
  const [woAllocations, setWoAllocations] = useState(new Map())
  const [recentExpanded, setRecentExpanded] = useState(false)
  const [batchLabels, setBatchLabels] = useState({})
  const [loading, setLoading] = useState(true)
  const [actionLoading, setActionLoading] = useState(false)

  // Machine state
  const [finishingMachines, setFinishingMachines] = useState([])

  // Tank selection modal (shown when advancing Wash → Treatment)
  const [showTankModal, setShowTankModal] = useState(false)
  const [showOvenModal, setShowOvenModal] = useState(false)        // Paint → Bake oven pick (D-GIZA-12)
  const [ovenTempF, setOvenTempF] = useState(String(DEFAULT_BAKE_TEMP_F))
  const [pendingAdvanceBatch, setPendingAdvanceBatch] = useState(null)

  // Completion state
  const [completionNotes, setCompletionNotes] = useState({})
  const [verifiedCounts, setVerifiedCounts] = useState({}) // {batchId: count}

  // Start batch modal state
  const [showStartModal, setShowStartModal] = useState(false)
  const [startModalSend, setStartModalSend] = useState(null)
  const [startLotNumber, setStartLotNumber] = useState('')
  const [startChemicalLot, setStartChemicalLot] = useState('')
  const [startChemicalLot2, setStartChemicalLot2] = useState('')
  const [startIncomingCount, setStartIncomingCount] = useState('')
  const [generatingLot, setGeneratingLot] = useState(false)

  // Start New Job (standalone batch) modal state
  const [showNewJobModal, setShowNewJobModal] = useState(false)
  const [newJobParts, setNewJobParts] = useState([])
  const [newJobMachines, setNewJobMachines] = useState([])
  const [newJobLoadingRefs, setNewJobLoadingRefs] = useState(false)
  const [newJobPartSearch, setNewJobPartSearch] = useState('')
  const [newJobForm, setNewJobForm] = useState({
    part_id: '',
    program_id: '',              // D-GIZA: tracked program (Giza) the plated lot belongs to; '' = not tracked
    program_lot_id: '',          // D-GIZA-24: the Giza lot (branch) these plated nuts belong to; '' = typed / untracked
    plating_lot_number: '',      // lot receiving assigned when the nuts came back from Electrolab
    dry_film_lot_number: '',     // 5-digit lot from the dry-film can (D-GIZA-10)
    source_type: 'machine',
    source_machine_id: '',
    source_description: '',
    quantity: '',
    material_lot_number: '',
    production_lot_number: '',
    chemical_lot_number: '',
    chemical_lot_number_2: '',
    customer: '',
    operation_type: 'full_finishing',
    notes: '',
  })
  const [newJobSubmitting, setNewJobSubmitting] = useState(false)
  const [newJobPrograms, setNewJobPrograms] = useState([])         // active programs for the Dry Film picker
  const [newJobPlatingLots, setNewJobPlatingLots] = useState([])   // program_plating_lots() rows for the chosen program

  // Collapsed state per batch
  const [collapsedBatches, setCollapsedBatches] = useState({})

  // Bulk toggle helpers for the Active Batches Collapse All / Expand All buttons
  const collapseAllActiveBatches = () => {
    setCollapsedBatches(prev => {
      const next = { ...prev }
      for (const batch of activeBatches) {
        next[batch.id] = true
      }
      return next
    })
  }

  const expandAllActiveBatches = () => {
    setCollapsedBatches(prev => {
      const next = { ...prev }
      for (const batch of activeBatches) {
        next[batch.id] = false
      }
      return next
    })
    // Also kick off document loads for any newly-expanded batches
    for (const batch of activeBatches) {
      if (collapsedBatches[batch.id]) {
        const jobId = batch.job_id || batch.job?.id
        if (jobId) loadBatchDocuments(batch.id, jobId)
      }
    }
  }

  // Manual pickup queue (jobs scheduled to non-kiosk machines)
  const [pickupJobs, setPickupJobs] = useState([])
  const [pickupSearch, setPickupSearch] = useState('')
  const [pickupExpanded, setPickupExpanded] = useState(true)
  const [showPickupModal, setShowPickupModal] = useState(false)
  const [pickupModalJob, setPickupModalJob] = useState(null)
  const [pickupQty, setPickupQty] = useState('')
  const [pickupPLN, setPickupPLN] = useState('')
  const [pickupMaterialLot, setPickupMaterialLot] = useState('')
  const [pickupNotes, setPickupNotes] = useState('')
  const [pickupSubmitting, setPickupSubmitting] = useState(false)
  const [pickupCompleting, setPickupCompleting] = useState(null) // job id being completed

  // Late Parts (D-LATEBATCH-01/-02): jobs that finished manufacturing in the
  // last 14 days. Parts that turn up after Complete go through as a new batch here.
  const [lateJobs, setLateJobs] = useState([])
  const [lateExpanded, setLateExpanded] = useState(false)
  const [showLateModal, setShowLateModal] = useState(false)
  const [lateModalJob, setLateModalJob] = useState(null)
  const [lateQty, setLateQty] = useState('')
  const [latePLN, setLatePLN] = useState('')
  const [lateMaterialLot, setLateMaterialLot] = useState('')
  const [lateNotes, setLateNotes] = useState('')
  const [lateSubmitting, setLateSubmitting] = useState(false)

  // Queue search
  const [queueSearch, setQueueSearch] = useState('')
  const [queueExpanded, setQueueExpanded] = useState(false)

  // Document upload
  const [uploadingDoc, setUploadingDoc] = useState(null) // batch send ID
  const [batchDocuments, setBatchDocuments] = useState({}) // { sendId: [docs] }

  // Active batches view toggle
  const [activeView, setActiveView] = useState('job') // 'job' | 'station'

  // Auto-refresh
  const [lastUpdated, setLastUpdated] = useState(null)

  // Duration timer
  const [, setTick] = useState(0)
  const timerRef = useRef(null)

  const canStartNewJob = operator?.role === 'admin' || operator?.role === 'finishing'

  // Set browser tab title
  useEffect(() => {
    document.title = 'Finishing Station - SkyNet'
  }, [])

  // Duration timer - tick every 30s when active batch exists
  useEffect(() => {
    if (activeBatches.length > 0) {
      timerRef.current = setInterval(() => setTick(t => t + 1), 30000)
    } else {
      clearInterval(timerRef.current)
    }
    return () => clearInterval(timerRef.current)
  }, [activeBatches.length])

  // Load finishing machines
  const loadMachines = useCallback(async () => {
    try {
      const { data, error } = await supabase
        .from('machines')
        .select('id, name, code, status, status_reason, machine_type, finishing_role')
        .eq('machine_type', 'finishing')
        .eq('is_active', true)
        .eq('is_commissioned', true)

      if (error) throw error
      setFinishingMachines(data || [])
    } catch (err) {
      console.error('Error loading finishing machines:', err)
    }
  }, [])

  // D-GIZA-07: tanks and ovens share machine_type 'finishing'; finishing_role tells them apart.
  // A null role is treated as a tank so pre-migration rows keep working.
  const finishingTanks = finishingMachines.filter(m => m.finishing_role !== 'oven')
  const finishingOvens = finishingMachines.filter(m => m.finishing_role === 'oven')

  // Generate finishing lot number — global 6-digit sequence starting at 100000.
  // New format: FLN-NNNNNN (e.g. FLN-100000). Existing FLN-YYMMDD-XXXX values
  // in DB remain valid; this only affects newly generated lot numbers.
  const generateFinishingLotNumber = async () => {
    try {
      const { data, error } = await supabase.rpc('next_finishing_lot_number')
      if (error) throw error
      const seq = String(data).padStart(6, '0')
      return `FLN-${seq}`
    } catch (err) {
      // Fallback only if RPC fails — uses last 6 digits of epoch time so it
      // is still a parseable number, just not from the canonical sequence.
      console.error('Lot number generation failed, using fallback:', err)
      const fallback = `FLN-${Date.now().toString().slice(-6)}`
      return fallback
    }
  }

  // Get this job's existing FLN if one was assigned to a prior batch.
  // FLN scope is per-job: all batches of the same job share an FLN.
  // Different jobs get different FLNs.
  // Returns the EARLIEST assigned FLN for the job (the canonical one), or null
  // if the job has no prior batch with an FLN — caller mints a new one.
  const getCurrentFinishingLotForJob = async (jobId) => {
    if (!jobId) return null
    try {
      const { data } = await supabase
        .from('finishing_sends')
        .select('finishing_lot_number')
        .eq('job_id', jobId)
        .not('finishing_lot_number', 'is', null)
        .order('finishing_started_at', { ascending: true })
        .limit(1)

      if (data && data.length > 0 && data[0].finishing_lot_number) {
        return data[0].finishing_lot_number
      }
      return null
    } catch {
      return null
    }
  }

  // Get most recent chemical lot number (persistence rule)
  const getCurrentChemicalLot = async () => {
    try {
      const { data } = await supabase
        .from('finishing_sends')
        .select('chemical_lot_number')
        .not('chemical_lot_number', 'is', null)
        .order('finishing_started_at', { ascending: false })
        .limit(1)

      if (data && data.length > 0 && data[0].chemical_lot_number) {
        return data[0].chemical_lot_number
      }
      return null
    } catch {
      return null
    }
  }

  // Get most recent second chemical lot number (alkaline mix) — persistence rule
  const getCurrentChemicalLot2 = async () => {
    try {
      const { data } = await supabase
        .from('finishing_sends')
        .select('chemical_lot_number_2')
        .not('chemical_lot_number_2', 'is', null)
        .order('finishing_started_at', { ascending: false })
        .limit(1)

      if (data && data.length > 0 && data[0].chemical_lot_number_2) {
        return data[0].chemical_lot_number_2
      }
      return null
    } catch {
      return null
    }
  }

  // Get most recent dry-film lot number — same persistence rule as the chemical drums (D-GIZA-10)
  const getLastDryFilmLot = async () => {
    try {
      const { data } = await supabase
        .from('finishing_sends')
        .select('dry_film_lot_number')
        .not('dry_film_lot_number', 'is', null)
        .order('finishing_started_at', { ascending: false })
        .limit(1)
      if (data && data.length > 0 && data[0].dry_film_lot_number) {
        return data[0].dry_film_lot_number
      }
      return null
    } catch {
      return null
    }
  }

  // Plating lots back from Electrolab with quantity still to paint — program_plating_lots() (D-GIZA-09).
  const loadPlatingLotsForProgram = async (programId) => {
    if (!programId) { setNewJobPlatingLots([]); return }
    try {
      const { data, error } = await supabase.rpc('program_plating_lots', { p_program_id: programId })
      if (error) throw error
      setNewJobPlatingLots(data || [])
    } catch (err) {
      console.error('Failed to load plating lots:', err)
      setNewJobPlatingLots([])
    }
  }

  // D-GIZA-24: picking a Giza lot from the list sets the plating lot. A typed plating lot attaches the
  // batch to its Giza lot at start, or on a later call once that lot exists (D-GIZA-03a).
  // D-GIZA-02b: neither fills Quantity — the operator always types the count in front of him; the list
  // shows what is left on each lot and the warning below compares his count with it.
  const pickDryFilmLot = (lotId) => {
    const row = newJobPlatingLots.find(l => l.lot_id === lotId)
    setNewJobForm(f => (row
      ? { ...f, program_lot_id: row.lot_id, plating_lot_number: row.plating_lot_number }
      : { ...f, program_lot_id: '' }))
  }
  const setDryFilmPlatingLot = (value) => {
    const matches = newJobPlatingLots.filter(l => l.plating_lot_number === value.trim())
    const only = matches.length === 1 ? matches[0] : null
    setNewJobForm(f => ({
      ...f,
      plating_lot_number: value,
      program_lot_id: only ? only.lot_id : '',
    }))
  }

  // D-GIZA-09a: a tracked program's batches must be its own part, or the pipeline counts the wrong
  // parts. Fill the part from the program when none is chosen yet; a mismatch is refused at submit.
  const applyProgramPart = (program) => {
    if (!program?.primary_part_id || newJobForm.part_id) return
    const part = newJobParts.find(p => p.id === program.primary_part_id)
    if (!part || part.is_active === false) return   // the part picker refuses inactive parts too (D-GIZA-09b)
    setNewJobForm(f => ({ ...f, part_id: part.id, customer: part.customer || f.customer }))
    setNewJobPartSearch(`${part.part_number} — ${part.description || ''}`)
  }

  // Load parts and machines for the New Job modal — fired when modal opens.
  const loadNewJobReferences = async () => {
    setNewJobLoadingRefs(true)
    try {
      const [partsRes, machinesRes, currentChem, currentChem2, programsRes, lastDryFilm] = await Promise.all([
        supabase
          .from('parts')
          .select('id, part_number, description, customer, part_type, is_active')
          .order('part_number'),
        supabase
          .from('machines')
          .select('id, name, code')
          .eq('is_active', true)
          .eq('is_commissioned', true)
          .order('name'),
        getCurrentChemicalLot(),
        getCurrentChemicalLot2(),
        supabase
          .from('programs')
          .select('id, code, name, primary_part_id, oven_load_qty')
          .eq('is_active', true)
          .order('name'),
        getLastDryFilmLot(),
      ])
      if (partsRes.error) throw partsRes.error
      if (machinesRes.error) throw machinesRes.error
      setNewJobParts(partsRes.data || [])
      setNewJobMachines(machinesRes.data || [])
      setNewJobPrograms(programsRes.error ? [] : (programsRes.data || []))
      // Pre-fill chemical lots, but only if the user hasn't already typed something
      // (handles the race where the modal renders before this fetch returns).
      setNewJobForm(f => ({
        ...f,
        chemical_lot_number: f.chemical_lot_number || (currentChem || ''),
        chemical_lot_number_2: f.chemical_lot_number_2 || (currentChem2 || ''),
        dry_film_lot_number: f.dry_film_lot_number || (lastDryFilm || ''),
      }))
    } catch (err) {
      console.error('Failed to load New Job references:', err)
      alert('Failed to load parts/machines list: ' + err.message)
    } finally {
      setNewJobLoadingRefs(false)
    }
  }

  const handleOpenNewJob = () => {
    setNewJobPlatingLots([])
    setNewJobForm({
      part_id: '',
      program_id: '',
      program_lot_id: '',
      plating_lot_number: '',
      dry_film_lot_number: '',
      source_type: 'machine',
      source_machine_id: '',
      source_description: '',
      quantity: '',
      material_lot_number: '',
      production_lot_number: '',
      chemical_lot_number: '',
      chemical_lot_number_2: '',
      customer: '',
      operation_type: 'full_finishing',
      notes: '',
    })
    setNewJobPartSearch('')
    setShowNewJobModal(true)
    loadNewJobReferences()
  }

  const handleCloseNewJob = () => {
    if (newJobSubmitting) return
    setShowNewJobModal(false)
  }

  const handleSubmitNewJob = async () => {
    if (!newJobForm.part_id) {
      alert('Select a part number.')
      return
    }
    const isDryFilm = newJobForm.operation_type === 'dry_film'
    const platingLot = newJobForm.plating_lot_number.trim()
    const dryFilmLot = newJobForm.dry_film_lot_number.trim()
    if (isDryFilm && !platingLot) {
      alert('Pick or type the plating lot (the lot receiving assigned when the nuts came back from Electrolab).')
      return
    }
    if (isDryFilm && !dryFilmLot) {
      alert('Enter the dry-film lot number from the can.')
      return
    }
    if (isDryFilm && newJobForm.program_id) {
      const prog = newJobPrograms.find(p => p.id === newJobForm.program_id)
      if (prog?.primary_part_id && prog.primary_part_id !== newJobForm.part_id) {
        const progPart = newJobParts.find(p => p.id === prog.primary_part_id)
        alert(`${prog.name} tracks ${progPart?.part_number || 'a different part'} — pick that part, or set Program to "Not a tracked program".`)
        return
      }
    }
    if (!isDryFilm && newJobForm.source_type === 'machine' && !newJobForm.source_machine_id) {
      alert('Select a machine.')
      return
    }
    if (!isDryFilm && newJobForm.source_type === 'received' && !newJobForm.source_description.trim()) {
      alert('Enter a source description for received parts.')
      return
    }
    const qty = parseInt(newJobForm.quantity, 10)
    if (Number.isNaN(qty) || qty <= 0) {
      alert('Enter a valid quantity (must be > 0).')
      return
    }
    if (!['full_finishing', 'passivation_only', 'dry_film'].includes(newJobForm.operation_type)) {
      alert('Select an operation type.')
      return
    }
    // Dry film: the parts always arrive plated from Electrolab — the source is implied (D-GIZA-04).
    const selectedPartForSource = newJobParts.find(p => p.id === newJobForm.part_id)
    const sourceDescription = isDryFilm
      ? `Plated ${selectedPartForSource?.part_number || 'parts'} — plating lot ${platingLot}`
      : (newJobForm.source_type === 'received' ? newJobForm.source_description.trim() : null)

    setNewJobSubmitting(true)
    try {
      const now = new Date().toISOString()

      // Dry film: no FLN at insert; assign_dry_film_fln assigns it right after the insert (D-GIZA-03a).
      const fln = isDryFilm ? null : await generateFinishingLotNumber()

      // Generate the next J-FIN-XXXXXX number via DB function
      const { data: jobNumberRow, error: numberError } = await supabase
        .rpc('next_standalone_finishing_job_number')
      if (numberError) throw numberError
      const jobNumber = jobNumberRow

      // Customer override note — if James edited the customer field, capture in notes
      const customerOverride = newJobForm.customer.trim() || null
      let combinedNotes = newJobForm.notes.trim() || ''
      if (customerOverride) {
        const selectedPart = newJobParts.find(p => p.id === newJobForm.part_id)
        if (customerOverride !== (selectedPart?.customer || '')) {
          combinedNotes = combinedNotes
            ? `${combinedNotes}\n[Customer override: ${customerOverride}]`
            : `[Customer override: ${customerOverride}]`
        }
      }

      // Step 1 — create the J-FIN job
      const { data: createdJob, error: jobError } = await supabase
        .from('jobs')
        .insert({
          work_order_id: null,
          job_number: jobNumber,
          part_id: newJobForm.part_id,
          component_id: newJobForm.part_id,
          quantity: qty,
          good_pieces: qty,
          status: 'in_progress',
          is_standalone_finishing: true,
          notes: combinedNotes || null,
          production_lot_number: newJobForm.production_lot_number.trim() || null,
          assigned_machine_id: (!isDryFilm && newJobForm.source_type === 'machine') ? newJobForm.source_machine_id : null,
          source_description: sourceDescription,
          created_at: now,
          updated_at: now,
        })
        .select('id, job_number')
        .single()
      if (jobError) throw jobError

      // Determine starting stage
      const initialStage = isDryFilm
        ? 'paint'
        : (newJobForm.operation_type === 'passivation_only' ? 'treatment' : 'wash')

      // Step 2 — create the finishing_send linked to the new job
      // Chemical lots come from the form (pre-filled from persistence on modal open,
      // editable by James if either drum has changed).
      const { data: createdSend, error: sendError } = await supabase
        .from('finishing_sends')
        .insert({
          is_standalone: true,
          standalone_operation_type: newJobForm.operation_type,
          job_id: createdJob.id,
          machine_id: (!isDryFilm && newJobForm.source_type === 'machine') ? newJobForm.source_machine_id : null,
          program_id: isDryFilm ? (newJobForm.program_id || null) : null,
          plating_lot_number: isDryFilm ? platingLot : null,
          program_lot_id: isDryFilm ? (newJobForm.program_lot_id || null) : null,
          dry_film_lot_number: isDryFilm ? dryFilmLot : null,
          sent_by: operator.id,
          quantity: qty,
          material_lot_number: newJobForm.material_lot_number.trim() || null,
          notes: combinedNotes || null,
          status: 'in_finishing',
          finishing_stage: initialStage,
          stage_started_at: now,
          finishing_operator_id: operator.id,
          finishing_started_at: now,
          finishing_lot_number: fln,
          chemical_lot_number: isDryFilm ? null : (newJobForm.chemical_lot_number.trim() || null),
          chemical_lot_number_2: isDryFilm ? null : (newJobForm.chemical_lot_number_2.trim() || null),
          incoming_count: qty,
          sent_at: now,
          created_at: now,
          updated_at: now,
        })
        .select('id')
        .single()
      if (sendError) {
        // Roll back the job we just created if the send insert fails
        await supabase.from('jobs').delete().eq('id', createdJob.id)
        throw sendError
      }

      // D-GIZA-03a: a dry-film batch gets its FLN the moment it starts — same plating lot + same
      // dry-film lot = same FLN — and is attached to its Giza lot. If this fails the batch still
      // stands; completion calls the same function again and assigns it then.
      if (isDryFilm && createdSend?.id) {
        const { error: flnError } = await supabase
          .rpc('assign_dry_film_fln', { p_send_id: createdSend.id, p_operator_id: operator.id })
        if (flnError) {
          console.error('[Finishing] FLN not assigned at start:', flnError)
          alert('Batch started, but the finishing lot number could not be assigned yet: ' + flnError.message)
        }
      }

      setShowNewJobModal(false)
      await loadData()
    } catch (err) {
      console.error('Failed to create standalone batch:', err)
      alert('Failed to create batch: ' + err.message)
    } finally {
      setNewJobSubmitting(false)
    }
  }

  // Load queue and active batch
  const loadData = useCallback(async () => {
    try {
      // Fetch pending finishing sends
      const { data: pendingData, error: pendingError } = await supabase
        .from('finishing_sends')
        .select(`
          *,
          job:jobs(
            id, job_number, quantity, production_lot_number, status, work_order_assembly_id,
            is_standalone_finishing, source_description, has_open_shortfall,
            work_order:work_orders(id, wo_number, customer, priority, due_date, order_type, notes, has_open_shortfall),
            component:parts!component_id(id, part_number, description, customer, part_type),
            assigned_machine:machines!assigned_machine_id(name),
            routing_steps:job_routing_steps(step_name, status, step_order)
          ),
          sent_by_profile:profiles!sent_by(full_name)
        `)
        .eq('status', 'pending_finishing')
        .order('sent_at', { ascending: true })

      if (pendingError) throw pendingError
      setQueue(pendingData || [])

      // Fetch all active batches (in_finishing)
      const { data: activeData, error: activeError } = await supabase
        .from('finishing_sends')
        .select(`
          *,
          job:jobs(
            id, job_number, quantity, production_lot_number, status, work_order_assembly_id,
            is_standalone_finishing, source_description, has_open_shortfall,
            work_order:work_orders(id, wo_number, customer, priority, due_date, order_type, notes, has_open_shortfall),
            component:parts!component_id(id, part_number, description, customer, part_type),
            assigned_machine:machines!assigned_machine_id(name),
            routing_steps:job_routing_steps(step_name, status, step_order)
          ),
          sent_by_profile:profiles!sent_by(full_name),
          machine:machines!machine_id(id, name, code)
        `)
        .eq('status', 'in_finishing')
        .order('finishing_started_at', { ascending: true })

      if (activeError) throw activeError
      setActiveBatches(activeData || [])

      // Fetch recent completions (last 5 days)
      const fiveDaysAgo = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000).toISOString()
      const { data: recentData } = await supabase
        .from('finishing_sends')
        .select(`
          *,
          job:jobs(
            id, job_number, is_standalone_finishing, source_description,
            work_order:work_orders(id, wo_number, customer, due_date),
            component:parts!component_id(part_number, description, customer),
            assigned_machine:machines!assigned_machine_id(name)
          )
        `)
        .eq('status', 'finishing_complete')
        .gte('finishing_completed_at', fiveDaysAgo)
        .order('finishing_completed_at', { ascending: false })
        .limit(50)
      setRecentCompletions(recentData || [])

      // Hydrate active CO allocations per WO so batch cards can derive
      // Customer / earliest Due Date when the WO is multi-CO.
      const woIdsForAllocs = new Set()
      for (const list of [pendingData || [], activeData || [], recentData || []]) {
        for (const send of list) {
          const woId = send.job?.work_order?.id
          if (woId) woIdsForAllocs.add(woId)
        }
      }
      const nextAllocsMap = new Map()
      if (woIdsForAllocs.size > 0) {
        const { data: allocsData, error: allocsErr } = await supabase
          .from('customer_order_allocations')
          .select(`
            work_order_id,
            quantity_allocated,
            customer_order_lines (
              line_number, due_date,
              customer_orders ( co_number, customers ( id, name ) )
            )
          `)
          .eq('is_active', true)
          .in('work_order_id', Array.from(woIdsForAllocs))
        if (allocsErr) {
          console.error('Failed to load WO allocations for finishing cards:', allocsErr)
        } else {
          for (const a of allocsData || []) {
            const arr = nextAllocsMap.get(a.work_order_id) || []
            arr.push(a)
            nextAllocsMap.set(a.work_order_id, arr)
          }
        }
      }
      setWoAllocations(nextAllocsMap)

      // Fetch jobs scheduled to non-kiosk machines that still have qty to send
      // (manual pickup queue for phased rollout — Mazak 5 is the only kiosk)
      const { data: pickupData, error: pickupError } = await supabase
        .from('jobs')
        .select(`
          id, job_number, quantity, status, production_lot_number,
          actual_start, actual_end, is_standalone_finishing, has_open_shortfall,
          work_order:work_orders(id, wo_number, customer, priority, due_date, has_open_shortfall),
          component:parts!component_id(part_number, description, customer),
          assigned_machine:machines!assigned_machine_id(id, name, code, kiosk_enabled),
          finishing_sends(id, quantity, compliance_status)
        `)
        .eq('is_standalone_finishing', false)
        .eq('is_maintenance', false)
        .in('status', ['ready', 'assigned', 'in_setup', 'in_progress'])

      if (pickupError) {
        console.error('Error loading pickup jobs:', pickupError)
        setPickupJobs([])
      } else {
        const filtered = (pickupData || [])
          .filter(j => j.assigned_machine && j.assigned_machine.kiosk_enabled === false)
          .map(j => {
            const sentQty = (j.finishing_sends || [])
              .filter(s => s.compliance_status !== 'rejected')
              .reduce((sum, s) => sum + (s.quantity || 0), 0)
            const remaining = Math.max(0, (j.quantity || 0) - sentQty)
            return { ...j, _sentQty: sentQty, _remainingQty: remaining }
          })

        // Hydrate active CO allocations per WO so the customer/due display can derive from them.
        const woIds = Array.from(new Set(filtered.map(j => j.work_order?.id).filter(Boolean)))
        if (woIds.length > 0) {
          const { data: pickupAllocs } = await supabase
            .from('customer_order_allocations')
            .select(`
              work_order_id, quantity_allocated,
              customer_order_lines (
                id, due_date, part_id,
                customer_orders ( co_number, customers ( id, name ) )
              )
            `)
            .in('work_order_id', woIds)
            .eq('is_active', true)
          const byWo = {}
          for (const a of pickupAllocs || []) {
            if (!byWo[a.work_order_id]) byWo[a.work_order_id] = []
            byWo[a.work_order_id].push(a)
          }
          for (const j of filtered) {
            if (j.work_order) j.work_order.active_allocations = byWo[j.work_order.id] || []
          }
        }

        filtered.sort((a, b) => {
          // Oldest first by effective due_date (allocation-derived if any), fallback to wo.due_date
          const aSummary = summarizeWOAllocations(a.work_order?.active_allocations)
          const bSummary = summarizeWOAllocations(b.work_order?.active_allocations)
          const da = formatWODueDate(aSummary, a.work_order?.due_date) || '9999-12-31'
          const db = formatWODueDate(bSummary, b.work_order?.due_date) || '9999-12-31'
          if (da !== db) return da < db ? -1 : 1
          return (a.job_number || '').localeCompare(b.job_number || '')
        })

        setPickupJobs(filtered)
      }

      // Late Parts (D-LATEBATCH-01/-02): manufacturing finished within 14 days
      // and the job is at manufacturing_complete, pending_tco, ready_for_assembly,
      // ready_for_outsourcing, or at_external_vendor. The first three revert to
      // manufacturing_complete so compliance's approval can advance them again;
      // the outsourcing pair keep their status — the job is already downstream
      // at the right place, and the approved late batch surfaces on the
      // Outsourcing screen as its own send (D-LATEBATCH-02). Complete (TCO
      // closed) stays out: custody has transferred; makeup pieces ride a re-queue.
      const lateSince = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000).toISOString()
      const { data: lateData, error: lateError } = await supabase
        .from('jobs')
        .select(`
          id, job_number, quantity, status, good_pieces, actual_end,
          production_lot_number, blank_lot_number,
          work_order:work_orders(id, wo_number, customer),
          component:parts!component_id(part_number, description),
          assigned_machine:machines!assigned_machine_id(id, name, code),
          finishing_sends(id, quantity, compliance_status, material_lot_number, sent_at),
          job_materials(lot_number, created_at)
        `)
        .eq('is_standalone_finishing', false)
        .eq('is_maintenance', false)
        .in('status', ['manufacturing_complete', 'pending_tco', 'ready_for_assembly', 'ready_for_outsourcing', 'at_external_vendor'])
        .gte('actual_end', lateSince)
        .order('actual_end', { ascending: false })
      if (lateError) {
        console.error('Error loading late-parts jobs:', lateError)
        setLateJobs([])
      } else {
        setLateJobs((lateData || []).map(j => {
          const sends = j.finishing_sends || []
          const sentQty = sends
            .filter(s => s.compliance_status !== 'rejected')
            .reduce((sum, s) => sum + (s.quantity || 0), 0)
          return { ...j, _sentQty: sentQty, _batchCount: sends.length }
        }))
      }

      // Build batch labels (A, B, C...) for jobs with multiple sends
      const allSends = [...(pendingData || []), ...(activeData || []), ...(recentData || [])]
      const byJob = {}
      ;[...allSends].sort((a, b) => new Date(a.sent_at) - new Date(b.sent_at))
        .forEach(send => {
          const jid = send.job_id || send.job?.id
          if (!jid) return
          if (!byJob[jid]) byJob[jid] = []
          byJob[jid].push(send.id)
        })
      const labels = {}
      Object.entries(byJob).forEach(([jobId, ids]) => {
        ids.forEach((id, i) => {
          const send = allSends.find(s => s.id === id)
          const isPartial = send?.is_partial_send === true
          if (ids.length > 1 || isPartial) {
            labels[id] = String.fromCharCode(65 + i)
          }
        })
      })
      setBatchLabels(labels)

      setLastUpdated(new Date())
    } catch (err) {
      console.error('Error loading data:', err)
    } finally {
      setLoading(false)
    }
  }, [])

  // Initial load and real-time subscription
  useEffect(() => {
    if (operator) {
      loadData()
      loadMachines()

      // Subscribe to finishing_sends changes
      const subscription = supabase
        .channel('finishing-sends')
        .on('postgres_changes', { event: '*', schema: 'public', table: 'finishing_sends' }, loadData)
        .subscribe()

      // Refresh machines every 60 seconds
      const machineInterval = setInterval(loadMachines, 60000)
      // Refresh data every 30 seconds
      const dataInterval = setInterval(loadData, 30000)

      return () => {
        supabase.removeChannel(subscription)
        clearInterval(machineInterval)
        clearInterval(dataInterval)
      }
    }
  }, [operator, loadData, loadMachines])

  // Auto-load documents for initially-expanded batch cards
  useEffect(() => {
    activeBatches.forEach(batch => {
      const isCollapsed = !!collapsedBatches[batch.id]
      if (!isCollapsed) {
        const jobId = batch.job_id || batch.job?.id
        if (jobId) loadBatchDocuments(batch.id, jobId)
      }
    })
  }, [activeBatches])

  // Realtime: force-logout if session deactivated by another kiosk
  useEffect(() => {
    if (!operator) return

    // Get the finishing machine used for this session
    const getSessionMachineId = async () => {
      try {
        // D-GIZA-07a: ovens are finishing machines too; anchor on the first TANK by code so this
        // watcher and the sign-in below always pick the same row (unordered, they could differ).
        const { data } = await supabase
          .from('machines')
          .select('id')
          .eq('machine_type', 'finishing')
          .eq('finishing_role', 'tank')
          .eq('is_active', true)
          .eq('is_commissioned', true)
          .order('code', { ascending: true })
          .limit(1)
          .single()
        return data?.id
      } catch {
        return null
      }
    }

    let sessionSub
    getSessionMachineId().then(machineId => {
      if (!machineId) return

      sessionSub = supabase
        .channel(`finishing-session-${operator.id}`)
        .on('postgres_changes', {
          event: 'UPDATE',
          schema: 'public',
          table: 'kiosk_sessions',
          filter: `operator_id=eq.${operator.id}`
        }, (payload) => {
          if (payload.new.machine_id === machineId && payload.new.is_active === false) {
            // Delay + re-check to avoid race with own login sequence
            setTimeout(async () => {
              try {
                // Scope to this device and to active rows, newest first —
                // otherwise accumulated inactive rows (or another device's
                // session) force a wrongful logout.
                const { data: currentSession } = await supabase
                  .from('kiosk_sessions')
                  .select('is_active')
                  .eq('operator_id', operator.id)
                  .eq('machine_id', machineId)
                  .eq('device_id', deviceIdRef.current)
                  .eq('is_active', true)
                  .order('logged_in_at', { ascending: false })
                  .limit(1)
                  .maybeSingle()

                if (!currentSession || !currentSession.is_active) {
                  handleLogout('session_displaced')
                }
              } catch {
                // If query fails, don't force logout
              }
            }, 500)
          }
        })
        .subscribe()
    })

    return () => {
      if (sessionSub) supabase.removeChannel(sessionSub)
    }
  }, [operator])

  // D-ASM-41: the kiosk token lasts 8 h and is never refreshed. Sign out a
  // minute before it lapses (the machine Kiosk's 'jwt_expiry' reason) rather
  // than leave the station signed in with a dead token — empty queue, failed writes.
  useEffect(() => {
    if (!operator) return
    const interval = setInterval(() => {
      const exp = tokenExpiresAtRef.current
      if (exp && Date.now() >= exp * 1000 - 60 * 1000) handleLogout('jwt_expiry')
    }, 30000)
    return () => clearInterval(interval)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [operator])

  // Keyboard support for PIN entry
  useEffect(() => {
    if (operator) return

    const handleKeyDown = (e) => {
      if (/^[0-9]$/.test(e.key)) {
        e.preventDefault()
        handlePinInput(e.key)
      } else if (e.key === 'Backspace') {
        e.preventDefault()
        handlePinBackspace()
      } else if (e.key === 'Enter') {
        e.preventDefault()
        if (pin.length >= 4) handlePinSubmit()
      } else if (e.key === 'Escape') {
        e.preventDefault()
        handlePinClear()
      }
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [operator, pin])

  // PIN Authentication — numpad handlers (matches Kiosk pattern)
  const handlePinInput = (digit) => {
    if (pin.length < 4) {
      setPin(prev => prev + digit)
      setAuthError(null)
    }
  }

  const handlePinBackspace = () => {
    setPin(prev => prev.slice(0, -1))
    setAuthError(null)
  }

  const handlePinClear = () => {
    setPin('')
    setAuthError(null)
  }

  const handlePinSubmit = async () => {
    if (pin.length < 4) {
      setAuthError('PIN must be at least 4 digits')
      return
    }

    setAuthenticating(true)
    setAuthError(null)

    try {
      // D-ASM-41: the PIN is checked server-side by kiosk-authenticate — the
      // Traveler Kiosk call (TravelerKiosk.jsx:138-158) — so the browser never
      // reads profiles.pin_code. The anchor is the first finishing TANK by code
      // (the row the session watcher and the kiosk_sessions insert below use);
      // with no commissioned tank, the first active commissioned machine.
      const { data: tanks, error: tanksErr } = await supabase
        .from('machines')
        .select('id')
        .eq('machine_type', 'finishing')
        .eq('finishing_role', 'tank')
        .eq('is_active', true)
        .eq('is_commissioned', true)
        .order('code', { ascending: true })
        .limit(1)
      if (tanksErr) { setAuthError(KIOSK_UNREACHABLE_MESSAGE); setPin(''); return } // D-ASM-71
      let anchorId = tanks?.[0]?.id
      if (!anchorId) {
        const { data: anyMachine, error: anyErr } = await supabase
          .from('machines').select('id').eq('is_active', true).eq('is_commissioned', true)
          .order('display_order').limit(1)
        if (anyErr) { setAuthError(KIOSK_UNREACHABLE_MESSAGE); setPin(''); return } // D-ASM-71
        anchorId = anyMachine?.[0]?.id
      }
      if (!anchorId) { setAuthError('No active machine available'); setPin(''); return }

      const { data: auth, error: authErr } = await supabase.functions.invoke('kiosk-authenticate', {
        body: { pin, machine_id: anchorId, device_id: deviceIdRef.current, kiosk: 'finishing' }, // D-ASM-49
      })
      if (authErr || !auth?.success) { setAuthError((await kioskAuthLockedMessage(authErr)) || 'Invalid PIN'); setPin(''); return }
      if (isKioskOnly(auth.operator)) { setAuthError(KIOSK_ONLY_MESSAGE); setPin(''); return }

      const { error: sessionErr } = await supabase.auth.setSession({
        access_token: auth.access_token,
        refresh_token: auth.refresh_token,
      })
      if (sessionErr) {
        console.error('setSession failed:', sessionErr)
        setAuthError('Authentication failed'); setPin(''); return
      }
      // Placeholder refresh token — re-PIN at expiry, never auto-refresh.
      supabase.auth.stopAutoRefresh()
      tokenExpiresAtRef.current = auth.expires_at ?? null

      const data = auth.operator

      // Session enforcement — deactivate this operator's other FINISHING sessions,
      // then create this one. Admin users are exempt. D-KIOSK-04: machine-kiosk
      // sessions are left alone so a machinist covering finishing keeps their machine.
      try {
        if (data.role !== 'admin') {
          const { data: activeRows, error: selErr } = await supabase
            .from('kiosk_sessions')
            .select('id, machine:machines!machine_id(machine_type)')
            .eq('operator_id', data.id)
            .eq('is_active', true)
          if (selErr) {
            // Fall back to the pre-D-KIOSK-04 behaviour rather than skip enforcement.
            await supabase
              .from('kiosk_sessions')
              .update({ is_active: false })
              .eq('operator_id', data.id)
          } else {
            const ids = (activeRows || [])
              .filter(r => r.machine?.machine_type === 'finishing')
              .map(r => r.id)
            if (ids.length > 0) {
              await supabase
                .from('kiosk_sessions')
                .update({ is_active: false })
                .in('id', ids)
            }
          }
        }

        // Use the first finishing TANK by code as session anchor (D-GIZA-07a) — must match the
        // realtime watcher's query above, or a displaced session is never noticed.
        const { data: finMachine } = await supabase
          .from('machines')
          .select('id')
          .eq('machine_type', 'finishing')
          .eq('finishing_role', 'tank')
          .eq('is_active', true)
          .eq('is_commissioned', true)
          .order('code', { ascending: true })
          .limit(1)
          .single()

        if (finMachine) {
          finishingMachineIdRef.current = finMachine.id
          // INSERT, not upsert: there is no unique constraint on
          // (operator_id, machine_id), so an onConflict upsert throws
          // and the session row was never recorded.
          await supabase
            .from('kiosk_sessions')
            .insert({
              operator_id: data.id,
              machine_id: finMachine.id,
              device_id: deviceIdRef.current,
              logged_in_at: new Date().toISOString(),
              is_active: true
            })
        }
      } catch (err) {
        // Session management failure must never block access
        console.error('Session management error (non-blocking):', err)
      }

      setOperator(data)
      setPin('')
    } catch (err) {
      console.error('Auth error:', err)
      setAuthError('Authentication failed')
    } finally {
      setAuthenticating(false)
    }
  }

  const handleLogout = async (reason = 'manual') => {
    if (typeof reason !== 'string') reason = 'manual'  // guard: onClick passes an event object
    // Deactivate session on logout — scoped to (operator, machine, device).
    // Without the machine/device filters this killed the operator's kiosk
    // sessions on every other machine and device.
    if (operator) {
      try {
        let q = supabase
          .from('kiosk_sessions')
          .update({ is_active: false, logged_out_at: new Date().toISOString(), logout_reason: reason })
          .eq('operator_id', operator.id)
        // Null when the session predates this fix (no anchor captured) —
        // fall back to operator + device scoping only.
        if (finishingMachineIdRef.current) {
          q = q.eq('machine_id', finishingMachineIdRef.current)
        }
        await q
          .eq('device_id', deviceIdRef.current)
          .eq('is_active', true)
      } catch (err) {
        console.error('Session deactivation error (non-blocking):', err)
      }
      // D-ASM-41: drop the kiosk token after the row above is closed (that
      // write needs it), so the next PIN starts from no session.
      try {
        await supabase.auth.signOut({ scope: 'local' })
      } catch (err) {
        console.error('Sign-out error (non-blocking):', err)
      }
    }

    tokenExpiresAtRef.current = null
    finishingMachineIdRef.current = null
    setOperator(null)
    setActiveBatches([])
    setQueue([])
    setPin('')
    setCompletionNotes({})
    setVerifiedCounts({})
    setShowStartModal(false)
    setStartModalSend(null)
  }

  // Start batch - open start modal directly (lot # + incoming count + chemical lot)
  const handleStartBatch = async (send) => {
    setStartModalSend(send)
    setStartIncomingCount('')
    setGeneratingLot(true)
    setShowStartModal(true)

    const jobId = send?.job_id || send?.job?.id || null

    // Pre-fill lot numbers in parallel.
    // FLN: scoped per-job. Chemical lots: persist globally (drum-level traceability).
    const [currentJobLot, currentChemicalLot, currentChemicalLot2] = await Promise.all([
      getCurrentFinishingLotForJob(jobId),
      getCurrentChemicalLot(),
      getCurrentChemicalLot2()
    ])

    if (currentJobLot) {
      setStartLotNumber(currentJobLot)
    } else {
      const newLot = await generateFinishingLotNumber()
      setStartLotNumber(newLot)
    }
    setStartChemicalLot(currentChemicalLot || '')
    setStartChemicalLot2(currentChemicalLot2 || '')
    setGeneratingLot(false)
  }

  const handleGenerateNewLot = async () => {
    setGeneratingLot(true)
    try {
      const newLot = await generateFinishingLotNumber()
      setStartLotNumber(newLot)
    } catch (err) {
      console.error('Error generating lot:', err)
    } finally {
      setGeneratingLot(false)
    }
  }

  // Document upload handlers
  const handleDocumentUpload = async (sendId, jobId, file) => {
    setUploadingDoc(sendId)
    try {
      const s3Path = `jobs/${jobId}/finishing`
      const { filePath, fileSize, mimeType } = await uploadDocument(file, s3Path)

      const { error } = await supabase
        .from('job_documents')
        .insert({
          job_id: jobId,
          document_type_id: '644c26a8-7c13-4939-9e52-130dff278191',
          file_name: file.name,
          file_url: filePath,
          file_size: fileSize,
          mime_type: mimeType,
          status: 'approved',
          uploaded_by: operator.id,
        })

      if (error) throw error
      await loadBatchDocuments(sendId, jobId)
    } catch (err) {
      console.error('Upload error:', err)
      alert('Failed to upload: ' + err.message)
    } finally {
      setUploadingDoc(null)
    }
  }

  const loadBatchDocuments = async (sendId, jobId) => {
    const { data } = await supabase
      .from('job_documents')
      .select('*')
      .eq('job_id', jobId)
      .order('created_at', { ascending: false })
    setBatchDocuments(prev => ({ ...prev, [sendId]: data || [] }))
  }

  const handleViewDocument = async (filePath) => {
    try {
      const signedUrl = await getDocumentUrl(filePath)
      window.open(signedUrl, '_blank')
    } catch (err) {
      alert('Failed to open document')
    }
  }

  const handleViewTraveler = async (jobId) => {
    if (!jobId) return
    try {
      const { data: fullJob, error: jobError } = await supabase
        .from('jobs')
        .select(`
          id, job_number, quantity, status, merged_into_job_id,
          production_lot_number, good_pieces, actual_end,
          work_order:work_orders ( id, wo_number, customer, po_number, due_date, order_type, order_quantity, stock_quantity ),
          component:parts!component_id ( id, part_number, description, drawing_revision, requires_passivation, material_type:material_types ( name ) ),
          assigned_machine:machines!assigned_machine_id ( name ),
          assigned_user:profiles!assigned_user_id ( full_name )
        `)
        .eq('id', jobId)
        .single()
      if (jobError) throw jobError

      const { data: steps, error: stepsError } = await supabase
        .from('job_routing_steps')
        .select(`*, completed_by_profile:profiles!completed_by(full_name)`)
        .eq('job_id', jobId)
        .neq('status', 'removed')
        .order('step_order')
      if (stepsError) throw stepsError

      const { data: finishingBatches, error: fsError } = await supabase
        .from('finishing_sends')
        .select(`
          id, finishing_lot_number, chemical_lot_number, chemical_lot_number_2,
          material_lot_number, quantity, verified_count, compliance_good_qty, compliance_bad_qty,
          finishing_completed_at, compliance_approved_at,
          finishing_operator:profiles!finishing_operator_id(full_name)
        `)
        .eq('job_id', jobId)
        .not('finishing_completed_at', 'is', null)
        .neq('compliance_status', 'rejected')
        .order('finishing_completed_at', { ascending: false })
      if (fsError) throw fsError

      const { data: outboundSends, error: osError } = await supabase
        .from('outbound_sends')
        .select(`
          id, operation_type, vendor_name, vendor_lot_number,
          quantity, quantity_returned, sent_at, returned_at,
          job_routing_step_id, finishing_send_id,
          finishing_send:finishing_sends!finishing_send_id(id, compliance_approved_at)
        `)
        .eq('job_id', jobId)
        .is('cancelled_at', null)
        .order('sent_at', { ascending: true })
      if (osError) throw osError

      const woIdForAllocs = fullJob.work_order?.id || fullJob.work_order_id
      if (!woIdForAllocs) {
        console.warn('Traveler: no work_order id available for CO allocation lookup', { jobId: fullJob.id })
      }
      const coAllocations = woIdForAllocs ? await fetchCOAllocationsForTraveler(supabase, woIdForAllocs) : []
      const assemblyChain = await fetchAssemblyChainForTraveler(supabase, fullJob.id)
      // D-JOBMERGE-10: combined-run context — the piece these inline
      // assemblies were missing versus the canonical fetchTravelerData.
      const mergeInfo = await fetchMergeInfoForTraveler(supabase, fullJob)

      const html = buildTravelerHTML({
        job: fullJob,
        steps: steps || [],
        finishingBatches: finishingBatches || [],
        outboundSends: outboundSends || [],
        coAllocations,
        assemblyChain,
        mergeInfo,
      })
      const win = window.open('', '_blank')
      if (!win) {
        alert('Pop-up blocked. Allow pop-ups for this site to view the traveler.')
        return
      }
      win.document.open()
      win.document.write(html)
      win.document.close()
      // D-JOBMERGE-10: record the print — staleness clears by timestamp.
      supabase.auth.getUser().then(({ data: authData }) => {
        supabase
          .from('jobs')
          .update({
            traveler_printed_at: new Date().toISOString(),
            traveler_printed_by: authData?.user?.id || null,
          })
          .eq('id', jobId)
          .then(({ error: stampErr }) => {
            if (stampErr) console.error('traveler_printed stamp failed (non-blocking):', stampErr)
          })
      })
    } catch (err) {
      console.error('Failed to open traveler:', err)
      alert('Failed to open traveler: ' + err.message)
    }
  }

  const handleRemoveDocument = async (docId, sendId, jobId) => {
    if (!confirm('Remove this document?')) return
    try {
      const { error } = await supabase
        .from('job_documents')
        .delete()
        .eq('id', docId)
      if (error) throw error
      await loadBatchDocuments(sendId, jobId)
    } catch (err) {
      console.error('Remove error:', err)
      alert('Failed to remove document')
    }
  }

  // Tank selection for Wash → Treatment advance
  const handleTankSelect = async (machine) => {
    if (!pendingAdvanceBatch) return
    setShowTankModal(false)
    setActionLoading(true)

    try {
      const now = new Date().toISOString()
      const nextStage = 'treatment'
      const { error } = await supabase
        .from('finishing_sends')
        .update({
          finishing_stage: nextStage,
          stage_started_at: now,
          machine_id: machine.id,
          updated_at: now
        })
        .eq('id', pendingAdvanceBatch.id)

      if (error) throw error
      setPendingAdvanceBatch(null)
      await loadData()
    } catch (err) {
      console.error('Error advancing to treatment:', err)
      alert('Failed to advance to treatment: ' + err.message)
    } finally {
      setActionLoading(false)
    }
  }

  // D-GIZA-12: Paint → Bake. The oven becomes the batch's machine and stage_started_at
  // is the cure start; finishing_completed_at will be the cure end.
  const handleOvenSelect = async (machine) => {
    if (!pendingAdvanceBatch) return
    const temp = parseInt(ovenTempF, 10)
    if (Number.isNaN(temp) || temp <= 0) {
      alert('Enter the oven temperature in °F.')
      return
    }
    setShowOvenModal(false)
    setActionLoading(true)
    try {
      const now = new Date().toISOString()
      const { error } = await supabase
        .from('finishing_sends')
        .update({
          finishing_stage: 'bake',
          stage_started_at: now,
          machine_id: machine.id,
          bake_temp_f: temp,
          updated_at: now
        })
        .eq('id', pendingAdvanceBatch.id)
      if (error) throw error
      setPendingAdvanceBatch(null)
      await loadData()
    } catch (err) {
      console.error('Error advancing to bake:', err)
      alert('Failed to advance to bake: ' + err.message)
    } finally {
      setActionLoading(false)
    }
  }

  const handleConfirmStartBatch = async (needsChemicals = true) => {
    if (!startModalSend) return
    const incomingCount = parseInt(startIncomingCount) || 0
    if (incomingCount <= 0) {
      alert('Please enter a valid incoming count')
      return
    }

    setActionLoading(true)
    try {
      const now = new Date().toISOString()
      const { error } = await supabase
        .from('finishing_sends')
        .update({
          status: 'in_finishing',
          finishing_stage: 'wash',
          stage_started_at: now,
          finishing_operator_id: operator.id,
          finishing_started_at: now,
          finishing_lot_number: startLotNumber || null,
          chemical_lot_number: needsChemicals ? (startChemicalLot.trim() || null) : null,
          chemical_lot_number_2: needsChemicals ? (startChemicalLot2.trim() || null) : null,
          incoming_count: incomingCount,
          updated_at: now
        })
        .eq('id', startModalSend.id)

      if (error) throw error
      setShowStartModal(false)
      setStartModalSend(null)
      setStartLotNumber('')
      setStartChemicalLot('')
      setStartChemicalLot2('')
      setStartIncomingCount('')
      await loadData()
    } catch (err) {
      console.error('Error starting batch:', err)
      alert('Failed to start batch: ' + err.message)
    } finally {
      setActionLoading(false)
    }
  }

  // Advance stage or complete
  const handleAdvanceStage = async (batch) => {
    if (!batch) return

    const stages = stagesFor(batch)
    const currentStage = batch.finishing_stage
    const currentIndex = stages.findIndex(s => s.key === currentStage)
    const isLastStage = currentIndex === stages.length - 1

    // On last stage, require verified count (must be explicitly entered)
    if (isLastStage) {
      const rawValue = verifiedCounts[batch.id]
      const verifiedCount = parseInt(rawValue)
      if (rawValue == null || rawValue === '' || isNaN(verifiedCount) || verifiedCount < 0) {
        alert('Please enter a verified count before completing the batch')
        return
      }
    }

    setActionLoading(true)
    try {
      const now = new Date().toISOString()
      const batchNotes = completionNotes[batch.id] || ''

      if (isLastStage) {
        const verifiedCount = parseInt(verifiedCounts[batch.id]) || 0
        const incomingCount = batch.incoming_count || 0
        const discrepancy = verifiedCount - incomingCount

        // D-GIZA-03a: the FLN is normally assigned when the batch starts, so this call returns it
        // unchanged; it assigns it (and attaches the batch to its Giza lot) if that didn't happen.
        // Done BEFORE the completion write so a refused assignment leaves the batch in Bake.
        if (isDryFilmBatch(batch)) {
          const { data: dryFilmFln, error: flnError } = await supabase
            .rpc('assign_dry_film_fln', { p_send_id: batch.id, p_operator_id: operator.id })
          if (flnError) throw flnError
          // assign_dry_film_fln already wrote the FLN to the send and the job; dryFilmFln is for the log only.
          console.info('[Finishing] Dry-film FLN assigned:', dryFilmFln)
        }

        // Complete the batch with count verification
        const { error } = await supabase
          .from('finishing_sends')
          .update({
            status: 'finishing_complete',
            finishing_completed_at: now,
            verified_count: verifiedCount,
            count_discrepancy: discrepancy,
            verified_by: operator.id,
            verified_at: now,
            notes: batchNotes || batch.notes || null,
            updated_at: now
          })
          .eq('id', batch.id)

        if (error) throw error

        // Blanks Phase 2: deduct the blank lot by James's verified finishing count (the
        // trusted good count; machinist/kiosk counts are not used). Fires only for
        // bolt-master/blank jobs (jobs.blank_lot_number set). Idempotency is per
        // finishing send inside consume_blank_lot, so re-completing won't double-deduct.
        try {
          const blankJobId = batch.job_id || batch.job?.id
          if (blankJobId && verifiedCount > 0) {
            const { data: blankJobRow } = await supabase
              .from('jobs').select('blank_lot_number, blank_dash').eq('id', blankJobId).single()
            const blankLot = blankJobRow?.blank_lot_number
            const blankDashVal = blankJobRow?.blank_dash || null
            if (blankLot) {
              const { error: blankErr } = await supabase.rpc('consume_blank_lot', {
                p_finishing_send_id: batch.id,
                p_job_id: blankJobId,
                p_lot_number: blankLot,
                p_quantity: verifiedCount,
                p_used_by: operator.id,
                p_dash: blankDashVal
              })
              if (blankErr) {
                console.error('Blank consumption failed (non-blocking):', blankErr)
                supabase.from('audit_logs').insert({
                  event_type: 'inventory_warning',
                  job_id: blankJobId,
                  operator_id: operator.id,
                  details: { warning: 'Blank consumption failed at finishing', lot_number: blankLot, verified_count: verifiedCount, finishing_send_id: batch.id }
                }).then(() => {}, () => {})
              }
            }
          }
        } catch (blankCatch) {
          console.error('Blank consumption hook error (non-blocking):', blankCatch)
        }

        // Log significant discrepancies (>5%) to audit_logs
        if (discrepancy !== 0) {
          try {
            await supabase.from('audit_logs').insert({
              event_type: 'finishing_count_discrepancy',
              job_id: batch.job_id || batch.job?.id,
              operator_id: operator.id,
              details: {
                send_id: batch.id,
                incoming_count: incomingCount,
                verified_count: verifiedCount,
                discrepancy: discrepancy
              }
            })
          } catch (auditErr) {
            console.error('Audit log insert failed (non-blocking):', auditErr)
          }
        }

        setCompletionNotes(prev => {
          const next = { ...prev }
          delete next[batch.id]
          return next
        })
        setVerifiedCounts(prev => {
          const next = { ...prev }
          delete next[batch.id]
          return next
        })

        // Copy finishing lot number to parent job
        const jobId = batch.job_id || batch.job?.id
        if (jobId && batch.finishing_lot_number) {
          try {
            await supabase
              .from('jobs')
              .update({ finishing_lot_number: batch.finishing_lot_number, updated_at: now })
              .eq('id', jobId)
          } catch (lotErr) {
            console.error('Job lot number update failed (non-blocking):', lotErr)
          }
        }

        // Standalone J-FIN ("outsourced") batches skip Roger's review and go
        // straight to complete — there is no upstream Skybolt machining flow
        // for these jobs, so post-mfg compliance has nothing to gate.
        if (batch.is_standalone === true) {
          const verifiedQty = parseInt(verifiedCounts[batch.id]) || 0
          const { error: autoApproveError } = await supabase
            .from('finishing_sends')
            .update({
              compliance_status: 'approved',
              compliance_outcome: 'accepted',
              compliance_approved_by: operator.id,
              compliance_approved_at: now,
              compliance_good_qty: verifiedQty,
              compliance_notes: 'Auto-approved (standalone finishing — no compliance review required)',
              updated_at: now
            })
            .eq('id', batch.id)
          if (autoApproveError) {
            console.error('[Finishing] Auto-approve failed for standalone batch:', autoApproveError)
          }

          // Mark the parent J-FIN job complete.
          const jobId = batch.job_id || batch.job?.id
          if (jobId) {
            const { error: jobCompleteError } = await supabase
              .from('jobs')
              .update({
                status: 'complete',
                actual_end: now,
                good_pieces: verifiedQty,
                updated_at: now
              })
              .eq('id', jobId)
            if (jobCompleteError) {
              console.error('[Finishing] Job status to complete failed:', jobCompleteError)
            }
          }
        } else {
          // Standard flow: send to compliance review.
          const { error: complianceError } = await supabase
            .from('finishing_sends')
            .update({
              compliance_status: 'pending_compliance',
              updated_at: now
            })
            .eq('id', batch.id)
          if (complianceError) {
            console.error('[Finishing] Failed to set compliance status:', complianceError)
          }
          // Do NOT advance the parent job status here — job status is managed by compliance approval.
        }
      } else {
        // Advance to next stage
        const nextStage = stages[currentIndex + 1].key

        // Wash → Treatment requires tank selection
        if (currentStage === 'wash' && nextStage === 'treatment') {
          setPendingAdvanceBatch(batch)
          setShowTankModal(true)
          setActionLoading(false)
          return
        }

        // Paint → Bake requires an oven (D-GIZA-12)
        if (currentStage === 'paint' && nextStage === 'bake') {
          setPendingAdvanceBatch(batch)
          setOvenTempF(String(DEFAULT_BAKE_TEMP_F))
          setShowOvenModal(true)
          setActionLoading(false)
          return
        }

        const { error } = await supabase
          .from('finishing_sends')
          .update({
            finishing_stage: nextStage,
            stage_started_at: now,
            updated_at: now
          })
          .eq('id', batch.id)

        if (error) throw error
      }

      await loadData()
    } catch (err) {
      console.error('Error advancing stage:', err)
      alert('Failed to advance stage: ' + err.message)
    } finally {
      setActionLoading(false)
    }
  }

  // D-LATEBATCH-01: pre-fill the late-batch modal. Material lot: newest
  // job_materials lot → jobs.blank_lot_number (Bolt Master jobs write no
  // job_materials row, D-BLANK-07) → the last batch's lot. Editable if wrong.
  const openLateModal = (j) => {
    // job_materials.job_id carries a UNIQUE constraint, so PostgREST embeds it
    // one-to-one — a single object, not an array. Normalised here so the lookup
    // works either way (and still picks the newest if that ever becomes to-many).
    const mats = Array.isArray(j.job_materials)
      ? j.job_materials
      : (j.job_materials ? [j.job_materials] : [])
    const matLot = mats
      .filter(m => m.lot_number)
      .sort((a, b) => new Date(b.created_at) - new Date(a.created_at))[0]?.lot_number
    const lastSendLot = [...(j.finishing_sends || [])]
      .sort((a, b) => new Date(b.sent_at) - new Date(a.sent_at))[0]?.material_lot_number
    setLateModalJob(j)
    setLateQty('')
    setLatePLN(j.production_lot_number || '')
    setLateMaterialLot(matLot || j.blank_lot_number || lastSendLot || '')
    setLateNotes('')
    setShowLateModal(true)
  }

  // D-LATEBATCH-01: a normal finishing batch for parts that turned up after the
  // job completed manufacturing. Same write path as handleManualPickupSubmit,
  // then the job goes back to manufacturing_complete — the only status from
  // which the existing compliance approval advances it again (canAdvance).
  const handleLateBatchSubmit = async () => {
    if (!lateModalJob) return
    const qty = parseInt(lateQty)
    if (!qty || isNaN(qty) || qty <= 0) {
      alert('Enter a valid quantity (must be > 0).')
      return
    }
    const pln = latePLN.trim()
    if (!pln) {
      alert('Production Lot # is required.')
      return
    }
    const materialLot = lateMaterialLot.trim()
    if (!materialLot) {
      alert('Material Lot # is required.')
      return
    }

    setLateSubmitting(true)
    try {
      const now = new Date().toISOString()
      const priorStatus = lateModalJob.status
      const batchLabel = String.fromCharCode(65 + (lateModalJob.finishing_sends?.length || 0))

      const { error: sendError } = await supabase
        .from('finishing_sends')
        .insert({
          job_id: lateModalJob.id,
          machine_id: lateModalJob.assigned_machine?.id || null,
          sent_by: operator.id,
          quantity: qty,
          production_lot_number: pln,
          material_lot_number: materialLot,
          status: 'pending_finishing',
          notes: lateNotes.trim() || 'Late parts — found after job completion',
          is_partial_send: true,
          sent_at: now,
        })
      if (sendError) throw sendError

      // good_pieces is the pieces-off-the-machine count; the late parts came
      // off the machine, so it is re-derived to include them (D-DATA-02
      // precedent — those fixes set it to the new send total). The status
      // revert rides the same write. If compliance later rejects this batch
      // the count overstates by it, exactly as the D-DATA-02 fixes accepted.
      const goodBefore = lateModalJob.good_pieces || 0
      const jobUpdate = { good_pieces: goodBefore + qty, updated_at: now }
      // D-LATEBATCH-02: only pending_tco / ready_for_assembly drop back to
      // manufacturing_complete (ComplianceReview.handleApproveBatch advances only
      // from there). ready_for_outsourcing / at_external_vendor keep their status:
      // the job is already past the point approval would advance it to, and the
      // approved late batch appears on the Outsourcing screen as its own send.
      const revertsStatus = ['pending_tco', 'ready_for_assembly'].includes(priorStatus)
      if (revertsStatus) jobUpdate.status = 'manufacturing_complete'
      let statusProblem = null
      const { error: jobError } = await supabase
        .from('jobs')
        .update(jobUpdate)
        .eq('id', lateModalJob.id)
      if (jobError) statusProblem = jobError.message

      supabase.from('audit_logs').insert({
        event_type: 'late_finishing_batch_created',
        job_id: lateModalJob.id,
        machine_id: lateModalJob.assigned_machine?.id || null,
        operator_id: operator.id,
        details: {
          batch: batchLabel,
          quantity: qty,
          prior_status: priorStatus,
          production_lot_number: pln,
          material_lot_number: materialLot,
          status_reverted: !statusProblem && revertsStatus,
          good_pieces_before: goodBefore,
          good_pieces_after: statusProblem ? goodBefore : goodBefore + qty,
        },
      }).then(() => {}, (e) => console.error('audit_logs insert failed (non-blocking):', e))

      setShowLateModal(false)
      setLateModalJob(null)
      await loadData()

      if (statusProblem) {
        alert(`Batch ${batchLabel} was created (${qty} pcs) but the job record could not be updated (${revertsStatus ? 'status back to Manufacturing Complete, ' : ''}pieces count +${qty}): ${statusProblem}. Tell Matt before this job is TCO'd.`)
      } else if (revertsStatus) {
        alert(`Batch ${batchLabel} created — ${qty} pcs. It is in the Incoming Queue; the job returns to ${priorStatus === 'ready_for_assembly' ? 'Ready for Assembly' : 'Pending TCO'} once compliance approves it.`)
      } else {
        alert(`Batch ${batchLabel} created — ${qty} pcs. It is in the Incoming Queue; once compliance approves it, it appears on the Outsourcing screen to send to the vendor.`)
      }
    } catch (err) {
      console.error('Late batch failed:', err)
      alert('Failed to create the late batch: ' + err.message)
    } finally {
      setLateSubmitting(false)
    }
  }

  // Manual pickup: James creates a finishing_send for an existing scheduled job.
  // Mirrors the kiosk's handleFinishingSend flow but operated from the finishing screen.
  const handleManualPickupSubmit = async () => {
    if (!pickupModalJob) return
    const trimmedPLN = pickupPLN.trim()
    if (!trimmedPLN) {
      alert('Production Lot # is required.')
      return
    }
    const trimmedMaterialLot = pickupMaterialLot.trim()
    if (!trimmedMaterialLot) {
      alert('Material Lot # is required.')
      return
    }
    const qty = parseInt(pickupQty)
    if (!qty || isNaN(qty) || qty <= 0) {
      alert('Enter a valid quantity (must be > 0).')
      return
    }
    if (qty > pickupModalJob._remainingQty) {
      if (!confirm(`Quantity ${qty} exceeds remaining ${pickupModalJob._remainingQty}. Continue?`)) return
    }

    setPickupSubmitting(true)
    try {
      const now = new Date().toISOString()

      const materialLot = trimmedMaterialLot

      // Create the pending_finishing send. Existing batch label logic in loadData
      // will assign Batch A/B/C order from sent_at.
      const { error: sendError } = await supabase
        .from('finishing_sends')
        .insert({
          job_id: pickupModalJob.id,
          machine_id: pickupModalJob.assigned_machine?.id || null,
          sent_by: operator.id,
          quantity: qty,
          production_lot_number: trimmedPLN,
          material_lot_number: materialLot,
          status: 'pending_finishing',
          notes: pickupNotes.trim() || 'Manual pickup (non-kiosk machine)',
          is_partial_send: true,
          sent_at: now,
        })
      if (sendError) throw sendError

      // Persist material lot to job_materials so Batch B+ pre-fills correctly.
      // Check if an entry exists for this job with this lot — if not, insert.
      const { data: existingMat } = await supabase
        .from('job_materials')
        .select('id, lot_number')
        .eq('job_id', pickupModalJob.id)
        .eq('lot_number', trimmedMaterialLot)
        .limit(1)
      if (!existingMat || existingMat.length === 0) {
        const { error: matError } = await supabase
          .from('job_materials')
          .insert({
            job_id: pickupModalJob.id,
            lot_number: trimmedMaterialLot,
            loaded_by: operator.id,
            loaded_at: now,
            // Other job_materials fields (material_type, bar_size, bar_length,
            // bars_loaded) left null — those aren't captured at finishing pickup.
            // The kiosk path fills them on Mazak 5; for non-kiosk machines they
            // remain null. lot_number is what downstream traceability needs.
          })
        if (matError) console.error('job_materials insert failed (non-fatal):', matError)
      }

      // Promote job status as appropriate.
      const updates = { updated_at: now }
      // Persist PLN onto the job so subsequent batches auto-populate.
      // Only write if it changed (avoids a no-op DB write on Batch B+ when nothing changed).
      if (trimmedPLN !== (pickupModalJob.production_lot_number || '')) {
        updates.production_lot_number = trimmedPLN
      }
      // No auto-complete on reaching target qty — orders frequently overrun target.
      // James completes jobs manually via the Complete button in the pickup queue.
      if (['ready', 'assigned'].includes(pickupModalJob.status)) {
        updates.status = 'in_progress'
        if (!pickupModalJob.actual_start) updates.actual_start = now
      }
      if (Object.keys(updates).length > 1) {
        const { error: jobError } = await supabase
          .from('jobs')
          .update(updates)
          .eq('id', pickupModalJob.id)
        if (jobError) console.error('Job status update failed (non-blocking):', jobError)
      }

      setShowPickupModal(false)
      setPickupModalJob(null)
      setPickupQty('')
      setPickupPLN('')
      setPickupMaterialLot('')
      setPickupNotes('')
      await loadData()
    } catch (err) {
      console.error('Manual pickup error:', err)
      alert('Failed to send batch: ' + err.message)
    } finally {
      setPickupSubmitting(false)
    }
  }

  // Manual completion: James explicitly closes a pickup-queue job once all pieces
  // are sent. Status resolves via resolveCompletionStatus (mirrors kiosk Complete):
  // sits at manufacturing_complete while batches await compliance, else advances.
  const handlePickupComplete = async (job) => {
    const msg = job._remainingQty > 0
      ? `${job.job_number} has sent ${job._sentQty} of ${job.quantity} (target) — ${job._remainingQty} short. Complete anyway?`
      : `Complete ${job.job_number}? Sent ${job._sentQty} against target ${job.quantity}.`
    if (!confirm(msg)) return
    setPickupCompleting(job.id)
    try {
      const now = new Date().toISOString()
      const { data: allSends } = await supabase
        .from('finishing_sends')
        .select('quantity, compliance_status')
        .eq('job_id', job.id)
      const finishingTotal = (allSends || [])
        .filter(s => s.compliance_status !== 'rejected')
        .reduce((sum, s) => sum + (s.quantity || 0), 0)

      const nextStatus = await resolveCompletionStatus(job.id)

      const { error } = await supabase
        .from('jobs')
        .update({
          status: nextStatus,
          actual_end: now,
          good_pieces: finishingTotal,
          bad_pieces: 0,
          checked_out_at: now,
          updated_at: now
        })
        .eq('id', job.id)
      if (error) throw error

      // Fire-and-forget shortfall evaluation — idempotent, no-op when produced >= target.
      evaluateJobShortfall(job.id).catch(err => {
        console.error('evaluateJobShortfall failed (non-blocking):', err)
      })

      await loadData()
    } catch (err) {
      console.error('Pickup complete error:', err)
      alert('Failed to complete job: ' + err.message)
    } finally {
      setPickupCompleting(null)
    }
  }

  // Helpers
  const getPriorityColor = (priority) => {
    switch (priority) {
      case 'critical': return 'bg-red-500'
      case 'high': return 'bg-yellow-500'
      case 'normal': return 'bg-green-500'
      case 'low': return 'bg-gray-500'
      default: return 'bg-gray-500'
    }
  }

  const getPriorityBorder = (priority) => {
    switch (priority) {
      case 'critical': return 'border-red-600'
      case 'high': return 'border-yellow-600'
      case 'normal': return 'border-green-600'
      case 'low': return 'border-gray-600'
      default: return 'border-gray-600'
    }
  }

  const formatTime = (timestamp) => {
    if (!timestamp) return '-'
    return new Date(timestamp).toLocaleTimeString('en-US', {
      hour: '2-digit',
      minute: '2-digit'
    })
  }

  const formatDuration = (start) => {
    if (!start) return '-'
    const startTime = new Date(start)
    const now = new Date()
    const diff = Math.floor((now - startTime) / 1000 / 60)
    const hours = Math.floor(diff / 60)
    const mins = diff % 60
    return hours > 0 ? `${hours}h ${mins}m` : `${mins}m`
  }

  const formatRelativeTime = (timestamp) => {
    if (!timestamp) return ''
    const diff = Math.floor((new Date() - new Date(timestamp)) / 1000 / 60)
    if (diff < 1) return 'Just now'
    if (diff < 60) return `${diff}m ago`
    const hours = Math.floor(diff / 60)
    if (hours < 24) return `${hours}h ago`
    return `${Math.floor(hours / 24)}d ago`
  }

  const getMachineStatusDot = (status) => {
    if (['down', 'offline', 'maintenance'].includes(status)) {
      return 'bg-red-500'
    }
    return 'bg-green-500'
  }

  const isMachineDown = (status) => {
    return ['down', 'offline', 'maintenance'].includes(status)
  }

  // Filtered queue for search
  const filteredQueue = queueSearch.trim()
    ? queue.filter(send =>
        send.job?.component?.part_number?.toLowerCase().includes(queueSearch.toLowerCase()) ||
        send.job?.job_number?.toLowerCase().includes(queueSearch.toLowerCase()) ||
        send.job?.work_order?.wo_number?.toLowerCase().includes(queueSearch.toLowerCase())
      )
    : queue

  const filteredPickup = pickupSearch.trim()
    ? pickupJobs.filter(j =>
        j.component?.part_number?.toLowerCase().includes(pickupSearch.toLowerCase()) ||
        j.job_number?.toLowerCase().includes(pickupSearch.toLowerCase()) ||
        j.work_order?.wo_number?.toLowerCase().includes(pickupSearch.toLowerCase()) ||
        j.assigned_machine?.name?.toLowerCase().includes(pickupSearch.toLowerCase())
      )
    : pickupJobs

  // ==================== RENDER ====================

  // PIN Entry Screen — numpad layout matching Kiosk
  if (!operator) {
    return (
      <div className="min-h-screen bg-skynet-dark flex flex-col">
        <header className="bg-gray-900 border-b border-gray-800 px-6 py-4">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-3">
              <span className="text-2xl font-bold text-white">SkyNet</span>
              <div className="w-2 h-2 bg-skynet-green rounded-full animate-pulse"></div>
            </div>
            <div className="text-right">
              <p className="text-white font-semibold">Finishing Station</p>
            </div>
          </div>
        </header>

        <div className="flex-1 flex items-center justify-center p-4">
          <PinPad
            icon={<Lock className="w-10 h-10 text-skynet-accent mx-auto mb-3" />}
            title="Operator Login"
            subtitle="Enter your PIN to continue"
            pin={pin}
            error={authError}
            busy={authenticating}
            maxLength={4}
            buttonLabel="Login"
            onDigit={handlePinInput}
            onClear={handlePinClear}
            onBackspace={handlePinBackspace}
            onSubmit={handlePinSubmit}
          />
        </div>

        <footer className="bg-gray-900 border-t border-gray-800 px-6 py-3">
          <p className="text-gray-600 text-xs text-center font-mono">SkyNet MES - Finishing Station</p>
        </footer>
      </div>
    )
  }

  // Loading state
  if (loading) {
    return (
      <div className="min-h-screen bg-skynet-dark flex items-center justify-center">
        <div className="text-center">
          <Loader2 className="w-8 h-8 text-cyan-500 animate-spin mx-auto mb-4" />
          <p className="text-gray-500">Loading finishing queue...</p>
        </div>
      </div>
    )
  }

  return (
    <div className="min-h-screen bg-skynet-dark">
      {/* Header */}
      <header className="bg-gray-900 border-b border-gray-800 px-6 py-4">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-4">
            <div className="w-10 h-10 bg-cyan-600/20 rounded-lg flex items-center justify-center">
              <Beaker size={24} className="text-cyan-400" />
            </div>
            <div>
              <h1 className="text-xl font-bold text-white">Finishing Station</h1>
              <p className="text-gray-500 text-sm">Wash → Treatment → Dry</p>
            </div>
          </div>

          {/* Machine status strip */}
          <div className="flex items-center gap-3">
            {finishingMachines.map(m => (
              <div key={m.id} className="flex items-center gap-1.5 px-2 py-1 bg-gray-800 rounded text-xs">
                <div className={`w-2 h-2 rounded-full ${getMachineStatusDot(m.status)}`} />
                <span className={isMachineDown(m.status) ? 'text-red-400' : 'text-gray-300'}>
                  {m.name}
                </span>
                {isMachineDown(m.status) && (
                  <span className="text-red-500 font-semibold ml-1">DOWN</span>
                )}
                {isMachineDown(m.status) && m.status_reason && (
                  <span className="text-red-400/70 ml-1 max-w-[120px] truncate" title={m.status_reason}>
                    — {m.status_reason}
                  </span>
                )}
              </div>
            ))}
          </div>

          <div className="flex items-center gap-4">
            {canStartNewJob && (
              <button
                onClick={handleOpenNewJob}
                className="flex items-center gap-2 px-4 py-2 bg-cyan-600 hover:bg-cyan-500 text-white rounded font-medium text-sm transition-colors"
              >
                <Package size={16} />
                + Start New Job
              </button>
            )}
            {lastUpdated && (
              <span className="text-gray-500 text-xs flex items-center gap-1">
                <RefreshCw size={12} />
                Updated {lastUpdated.toLocaleTimeString()}
              </span>
            )}
            <div className="text-right">
              <p className="text-white text-sm">{operator.full_name}</p>
              <p className="text-gray-500 text-xs capitalize">{operator.role}</p>
            </div>
            <button
              onClick={() => handleLogout('manual')}
              className="flex items-center gap-2 px-3 py-2 bg-gray-800 hover:bg-gray-700 text-gray-400 rounded transition-colors"
            >
              <LogOut size={18} />
              <span className="hidden sm:inline">Logout</span>
            </button>
          </div>
        </div>
      </header>

      <main className="p-6">
        <div className={`grid gap-6 ${activeView === 'station' && !queueExpanded ? 'grid-cols-[1fr_auto]' : 'grid-cols-1 lg:grid-cols-2'}`}>

          {/* Left Panel — Active Batches */}
          <div className="lg:col-span-1">
            <div className="bg-gray-900 rounded-lg border border-gray-800 p-6">
              <div className="flex items-center justify-between mb-4">
                <h2 className="text-cyan-400 font-semibold flex items-center gap-2">
                  <Play size={18} />
                  Active Batches ({activeBatches.length})
                </h2>
                {activeBatches.length > 0 && (
                  <div className="flex items-center gap-2">
                    {/* Collapse All / Expand All — only meaningful in Job view (Station view is its own layout) */}
                    {activeView === 'job' && (
                      <div className="bg-gray-800 rounded-lg p-0.5 flex">
                        <button
                          onClick={collapseAllActiveBatches}
                          disabled={activeBatches.every(b => collapsedBatches[b.id])}
                          className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-md text-xs font-medium text-gray-400 hover:text-white disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
                          title="Collapse all active batches"
                        >
                          <Minimize2 size={12} />
                          Collapse All
                        </button>
                        <button
                          onClick={expandAllActiveBatches}
                          disabled={activeBatches.every(b => !collapsedBatches[b.id])}
                          className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-md text-xs font-medium text-gray-400 hover:text-white disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
                          title="Expand all active batches"
                        >
                          <Maximize2 size={12} />
                          Expand All
                        </button>
                      </div>
                    )}

                    {/* Existing Job/Station view toggle */}
                    <div className="bg-gray-800 rounded-lg p-0.5 flex">
                      <button
                        onClick={() => setActiveView('job')}
                        className={`flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium transition-colors ${
                          activeView === 'job' ? 'bg-skynet-accent text-white' : 'text-gray-400 hover:text-white'
                        }`}
                      >
                        <List size={12} />
                        Job
                      </button>
                      <button
                        onClick={() => { setActiveView('station'); setQueueExpanded(false) }}
                        className={`flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium transition-colors ${
                          activeView === 'station' ? 'bg-skynet-accent text-white' : 'text-gray-400 hover:text-white'
                        }`}
                      >
                        <Columns size={12} />
                        Station
                      </button>
                    </div>
                  </div>
                )}
              </div>

              {activeBatches.length > 0 ? (
                <>
                {/* Job View */}
                {activeView === 'job' && (
                <div className="space-y-4 max-h-[700px] overflow-y-auto">
                  {activeBatches.map(batch => {
                    const stages = stagesFor(batch)
                    const batchIsLastStage = batch.finishing_stage === stages[stages.length - 1].key
                    const isCollapsed = !!collapsedBatches[batch.id]
                    const currentStageDef = stages.find(s => s.key === batch.finishing_stage)

                    return (
                      <div key={batch.id} className="rounded-lg border border-gray-700 overflow-hidden">
                        {/* Collapsed header — always visible, clickable */}
                        <button
                          onClick={() => {
                            const wasCollapsed = !!collapsedBatches[batch.id]
                            setCollapsedBatches(prev => ({ ...prev, [batch.id]: !prev[batch.id] }))
                            if (wasCollapsed) {
                              const jobId = batch.job_id || batch.job?.id
                              if (jobId) loadBatchDocuments(batch.id, jobId)
                            }
                          }}
                          className={`w-full flex items-center gap-3 px-4 py-3 bg-gray-800 hover:bg-gray-750 transition-colors text-left border-l-4 ${getPriorityBorder(batch.job?.work_order?.priority)}`}
                        >
                          <ChevronDown size={16} className={`text-gray-500 flex-shrink-0 transition-transform ${isCollapsed ? '-rotate-90' : 'rotate-0'}`} />
                          <span className="text-white font-mono">{batch.job?.component?.part_number || batch.job?.job_number || 'No Job #'}</span>
                          {batch.is_standalone && (
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 bg-cyan-900/30 text-cyan-300 border border-cyan-700 rounded text-xs">
                              <Package size={10} />
                              Standalone
                            </span>
                          )}
                          {batchLabels[batch.id] && (
                            <span className="px-1.5 py-0.5 rounded text-xs font-medium bg-cyan-900/50 text-cyan-300">Batch {batchLabels[batch.id]}</span>
                          )}
                          <span className="text-skynet-accent font-mono text-sm">{batch.job?.job_number || 'No Job #'}</span>
                          <span className="text-gray-400 text-sm truncate">— {batch.job?.component?.description}</span>
                          <span className="ml-auto flex items-center gap-2 flex-shrink-0">
                            <span className="px-2 py-0.5 rounded text-xs font-medium bg-cyan-600 text-white flex items-center gap-1">
                              {currentStageDef && <currentStageDef.icon size={10} />}
                              {currentStageDef?.label}
                            </span>
                            {['treatment', 'bake'].includes(batch.finishing_stage) && batch.machine?.name && (
                              <span className="text-xs text-gray-500">{batch.machine.name}</span>
                            )}
                            <span className="text-gray-400 text-sm font-mono flex items-center gap-1">
                              <Timer size={12} className="text-cyan-400" />
                              {formatDuration(batch.finishing_started_at)}
                            </span>
                          </span>
                        </button>

                        {/* Expanded content */}
                        {!isCollapsed && (
                          <div className="space-y-3 p-4">
                            {/* Batch Details */}
                            <div className={`bg-gray-800 rounded-lg p-4 border-l-4 ${getPriorityBorder(batch.job?.work_order?.priority)}`}>
                              <div className="flex items-start justify-between mb-2">
                                <div>
                                  <p className="text-white font-mono text-lg flex items-center gap-2">
                                    {batch.job?.component?.part_number || batch.job?.job_number || 'No Job #'}
                                    {batch.is_standalone && (
                                      <span className="inline-flex items-center gap-1 px-2 py-0.5 bg-cyan-900/30 text-cyan-300 border border-cyan-700 rounded text-xs">
                                        <Package size={10} />
                                        Standalone
                                      </span>
                                    )}
                                    {batchLabels[batch.id] && (
                                      <span className="ml-2 px-2 py-0.5 rounded text-sm font-medium bg-cyan-900/50 text-cyan-300">Batch {batchLabels[batch.id]}</span>
                                    )}
                                  </p>
                                  <p className="text-gray-400 text-sm flex items-center gap-2 flex-wrap">
                                    <span className="text-skynet-accent font-mono">{batch.job?.job_number || 'No Job #'}</span>
                                    <span className="text-gray-600">·</span>
                                    <span>
                                      {batch.job?.work_order?.wo_number || (batch.is_standalone
                                        ? (() => {
                                            // D-GIZA-12a: the batch's machine becomes the tank (Treatment) or the oven
                                            // (Bake) once it moves, so it is not the source; the job keeps the source machine.
                                            const machine = batch.job?.assigned_machine?.name
                                            if (machine) return `Source: ${machine}`
                                            if (batch.job?.source_description) return `Source: Received (${batch.job.source_description})`
                                            return 'Source: Received'
                                          })()
                                        : '')}
                                    </span>
                                    {batch.job?.has_open_shortfall && (
                                      <span
                                        className="inline-flex items-center gap-1 text-xs px-1.5 py-0.5 rounded bg-red-950/60 text-red-300 border border-red-700"
                                        title="This job has an unresolved shortfall — Scheduler review needed"
                                      >
                                        <AlertTriangle size={10} /> Shortfall
                                      </span>
                                    )}
                                  </p>
                                </div>
                                <div className={`w-3 h-3 rounded-full ${getPriorityColor(batch.job?.work_order?.priority)}`}
                                     title={batch.job?.work_order?.priority} />
                              </div>

                              {(() => {
                                const woId = batch.job?.work_order?.id
                                const allocs = woId ? woAllocations.get(woId) : null
                                const summary = summarizeWOAllocations(allocs || [])
                                const fallbackCustomer = batch.job?.work_order?.customer || batch.job?.component?.customer || ''
                                return (
                                  <div className="grid grid-cols-2 gap-4 mt-4">
                                    <div>
                                      <p className="text-gray-500 text-xs">Part</p>
                                      <p className="text-white">{batch.job?.component?.part_number}</p>
                                      <p className="text-gray-400 text-sm">{batch.job?.component?.description}</p>
                                    </div>
                                    <div>
                                      <p className="text-gray-500 text-xs">Customer</p>
                                      <p className="text-white">
                                        <CustomerDisplay
                                          summary={summary}
                                          fallback={fallbackCustomer || <span className="text-gray-600">-</span>}
                                        />
                                      </p>
                                    </div>
                                  </div>
                                )
                              })()}

                              <div className="grid grid-cols-2 gap-4 mt-4">
                                <div>
                                  <p className="text-gray-500 text-xs">Production Lot #</p>
                                  <p className="text-white font-mono text-sm">{batch.production_lot_number || batch.job?.production_lot_number || '-'}</p>
                                </div>
                                <div>
                                  <p className="text-gray-500 text-xs">Finishing Lot #</p>
                                  <p className="text-cyan-400 font-mono text-sm">{batch.finishing_lot_number || <span className="text-gray-600">Not assigned</span>}</p>
                                </div>
                              </div>

                              {isDryFilmBatch(batch) ? (
                                <div className="grid grid-cols-2 gap-4 mt-4">
                                  <div>
                                    <p className="text-gray-500 text-xs">Plating Lot #</p>
                                    <p className="text-white font-mono text-sm">{batch.plating_lot_number || <span className="text-gray-600">&mdash;</span>}</p>
                                  </div>
                                  <div>
                                    <p className="text-gray-500 text-xs">Dry Film Lot #</p>
                                    <p className="text-white font-mono text-sm">{batch.dry_film_lot_number || <span className="text-gray-600">&mdash;</span>}</p>
                                  </div>
                                </div>
                              ) : (
                                <div className="grid grid-cols-2 gap-4 mt-4">
                                  <div>
                                    <p className="text-gray-500 text-xs">Citric Acid Lot #</p>
                                    <p className="text-white font-mono text-sm">{batch.chemical_lot_number || <span className="text-gray-600">&mdash;</span>}</p>
                                  </div>
                                  <div>
                                    <p className="text-gray-500 text-xs">Alkaline Mix Lot #</p>
                                    <p className="text-white font-mono text-sm">{batch.chemical_lot_number_2 || <span className="text-gray-600">&mdash;</span>}</p>
                                  </div>
                                </div>
                              )}

                              <div className="grid grid-cols-2 gap-4 mt-4">
                                <div>
                                  <p className="text-gray-500 text-xs">Material Lot #</p>
                                  <p className="text-white font-mono text-sm">{batch.material_lot_number || '-'}</p>
                                </div>
                                <div>
                                  <p className="text-gray-500 text-xs">Due Date</p>
                                  <p className="text-white">
                                    {(() => {
                                      const woId = batch.job?.work_order?.id
                                      const allocs = woId ? woAllocations.get(woId) : null
                                      const summary = summarizeWOAllocations(allocs || [])
                                      const due = formatWODueDate(summary, batch.job?.work_order?.due_date)
                                      if (!due) return <span className="text-gray-500">—</span>
                                      return (
                                        <>
                                          {new Date(due).toLocaleDateString()}
                                          {summary.hasMultipleDueDates && (
                                            <span className="text-gray-500 text-xs ml-1">(earliest)</span>
                                          )}
                                        </>
                                      )
                                    })()}
                                  </p>
                                </div>
                              </div>

                              <div className="grid grid-cols-2 gap-4 mt-4">
                                <div>
                                  <p className="text-gray-500 text-xs">Incoming Count</p>
                                  <p className="text-white text-sm">
                                    {batch.incoming_count != null ? batch.incoming_count : '-'}
                                    {batch.incoming_count != null && batch.incoming_count !== batch.quantity && (
                                      <span className="text-yellow-400 text-xs ml-1">(sent: {batch.quantity})</span>
                                    )}
                                  </p>
                                </div>
                              </div>

                              <div className="mt-4 pt-3 border-t border-gray-700">
                                <p className="text-gray-500 text-xs">
                                  Sent by <span className="text-gray-300">{batch.sent_by_profile?.full_name || 'Unknown'}</span>
                                  {batch.sent_at && (
                                    <span className="ml-2">
                                      {new Date(batch.sent_at).toLocaleString('en-US', {
                                        month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit'
                                      })}
                                    </span>
                                  )}
                                </p>
                              </div>
                            </div>

                            {/* Stage Progress Bar */}
                            <div className="bg-gray-800 rounded-lg p-4">
                              <p className="text-gray-500 text-xs mb-3">Stage Progress</p>
                              <div className="flex items-center gap-2">
                                {stages.map((stage, idx) => {
                                  const currentIdx = stages.findIndex(s => s.key === batch.finishing_stage)
                                  const isComplete = idx < currentIdx
                                  const isCurrent = idx === currentIdx
                                  const StageIcon = stage.icon

                                  return (
                                    <div key={stage.key} className="flex items-center flex-1">
                                      <div className={`flex items-center gap-1.5 px-3 py-2 rounded flex-1 justify-center text-sm font-medium transition-colors ${
                                        isCurrent
                                          ? 'bg-cyan-600 text-white'
                                          : isComplete
                                            ? 'bg-cyan-900/50 text-cyan-400'
                                            : 'bg-gray-700 text-gray-500'
                                      }`}>
                                        {isComplete ? (
                                          <CheckCircle size={14} />
                                        ) : (
                                          <StageIcon size={14} />
                                        )}
                                        {stage.label}
                                      </div>
                                      {idx < stages.length - 1 && (
                                        <ChevronRight size={16} className="text-gray-600 mx-1 flex-shrink-0" />
                                      )}
                                    </div>
                                  )
                                })}
                              </div>
                            </div>

                            {/* Time Tracking */}
                            <div className="grid grid-cols-2 gap-4">
                              <div className="bg-gray-800 rounded-lg p-4">
                                <p className="text-gray-500 text-xs mb-1">Started</p>
                                <p className="text-cyan-400 text-lg font-mono">
                                  {formatTime(batch.finishing_started_at)}
                                </p>
                              </div>
                              <div className="bg-gray-800 rounded-lg p-4">
                                <p className="text-gray-500 text-xs mb-1">Duration</p>
                                <p className="text-white text-lg font-mono flex items-center gap-2">
                                  <Timer size={16} className="text-cyan-400" />
                                  {formatDuration(batch.finishing_started_at)}
                                </p>
                              </div>
                            </div>

                            {/* Dry-film cure (D-GIZA-12): 2 h at the oven temperature from the move into Bake.
                                Re-renders on the 30 s tick, so the countdown moves on its own. */}
                            {isDryFilmBatch(batch) && batch.finishing_stage === 'bake' && (() => {
                              const started = batch.stage_started_at ? new Date(batch.stage_started_at).getTime() : null
                              const elapsedMin = started ? Math.floor((Date.now() - started) / 60000) : 0
                              const remaining = BAKE_MINUTES - elapsedMin
                              const done = !!started && remaining <= 0
                              return (
                                <div className={`rounded-lg p-4 border ${done ? 'bg-green-900/20 border-green-700' : 'bg-orange-900/20 border-orange-700'}`}>
                                  <p className="text-gray-400 text-xs mb-1 flex items-center gap-1">
                                    <Thermometer size={12} />
                                    Cure — {batch.machine?.name || 'oven'} @ {batch.bake_temp_f || DEFAULT_BAKE_TEMP_F} °F
                                  </p>
                                  <p className={`text-lg font-mono ${done ? 'text-green-400' : 'text-orange-300'}`}>
                                    {!started
                                      ? 'Cure start not recorded'
                                      : done
                                        ? `Cure complete — ${Math.abs(remaining)} min over`
                                        : `${remaining} min remaining of ${BAKE_MINUTES}`}
                                  </p>
                                </div>
                              )
                            })()}

                            {/* Job Traveler — live, generated on demand */}
                            <div className="bg-gray-800 rounded-lg p-4 mb-3">
                              <p className="text-gray-400 text-sm flex items-center gap-1.5 mb-2">
                                <FileText size={14} />
                                Job Traveler
                              </p>
                              <button
                                onClick={() => handleViewTraveler(batch.job_id || batch.job?.id)}
                                className="w-full flex items-center gap-3 px-3 py-2.5 bg-cyan-900/30 hover:bg-cyan-900/50 border border-cyan-700/50 rounded-lg transition-colors text-left group"
                              >
                                <div className="w-8 h-8 rounded bg-cyan-800/50 flex items-center justify-center flex-shrink-0">
                                  <FileText size={16} className="text-cyan-300" />
                                </div>
                                <div className="flex-1 min-w-0">
                                  <p className="text-white text-sm truncate group-hover:text-cyan-300 transition-colors">
                                    Job Traveler
                                  </p>
                                  <p className="text-gray-400 text-xs truncate">Live — reflects current routing & job data</p>
                                </div>
                                <ExternalLink size={14} className="text-gray-500 group-hover:text-cyan-300 transition-colors flex-shrink-0" />
                              </button>
                            </div>

                            {/* Documents Section */}
                            <div className="bg-gray-800 rounded-lg p-4">
                              <div className="flex items-center justify-between mb-2">
                                <p className="text-gray-400 text-sm flex items-center gap-1.5">
                                  <Paperclip size={14} />
                                  Job Documents {batchDocuments[batch.id]?.length > 0 && `(${batchDocuments[batch.id].length})`}
                                  <span className="text-gray-600 text-xs font-normal ml-1">shared across all batches for this job</span>
                                </p>
                                <label className="flex items-center gap-1 px-2 py-1 text-xs bg-cyan-600 hover:bg-cyan-500 text-white rounded cursor-pointer transition-colors">
                                  {uploadingDoc === batch.id ? (
                                    <Loader2 size={12} className="animate-spin" />
                                  ) : (
                                    <Upload size={12} />
                                  )}
                                  {uploadingDoc === batch.id ? 'Uploading...' : 'Upload'}
                                  <input
                                    type="file"
                                    className="hidden"
                                    accept=".pdf,.jpg,.jpeg,.png"
                                    onChange={(e) => {
                                      const file = e.target.files[0]
                                      if (file) {
                                        const jobId = batch.job_id || batch.job?.id
                                        if (jobId) handleDocumentUpload(batch.id, jobId, file)
                                      }
                                      e.target.value = ''
                                    }}
                                    disabled={uploadingDoc === batch.id}
                                  />
                                </label>
                              </div>
                              {batchDocuments[batch.id]?.length > 0 && (
                                <p className="text-gray-600 text-xs mb-1">Removing a document removes it for all batches of this job.</p>
                              )}
                              {(!batchDocuments[batch.id] || batchDocuments[batch.id].length === 0) ? (
                                <p className="text-gray-600 text-xs">No documents uploaded yet</p>
                              ) : (
                                <div className="space-y-1.5">
                                  {batchDocuments[batch.id].map(doc => (
                                    <div key={doc.id} className="flex items-center justify-between bg-gray-900 rounded px-3 py-2">
                                      <span className="text-gray-300 text-xs truncate mr-2">{doc.file_name}</span>
                                      <div className="flex items-center gap-1.5 flex-shrink-0">
                                        <button
                                          onClick={() => handleViewDocument(doc.file_url)}
                                          className="flex items-center gap-1 px-2 py-0.5 text-xs bg-gray-700 hover:bg-gray-600 text-white rounded"
                                        >
                                          <Eye size={10} />
                                          View
                                        </button>
                                        <button
                                          onClick={() => handleRemoveDocument(doc.id, batch.id, batch.job_id || batch.job?.id)}
                                          className="px-2 py-0.5 text-xs bg-red-900/40 hover:bg-red-900/70 text-red-400 rounded transition-colors"
                                        >
                                          Remove
                                        </button>
                                      </div>
                                    </div>
                                  ))}
                                </div>
                              )}
                            </div>

                            {/* Verified count + Completion notes - shown on last stage */}
                            {batchIsLastStage && (
                              <div className="space-y-3">
                                <div>
                                  <label className="block text-gray-400 text-sm mb-2">
                                    <Hash size={14} className="inline mr-1" />
                                    Verified Count <span className="text-red-400">*</span>
                                  </label>
                                  <p className="text-gray-600 text-xs mb-2">Count of good parts after finishing.</p>
                                  <input
                                    type="number"
                                    min="0"
                                    value={verifiedCounts[batch.id] ?? ''}
                                    onChange={(e) => setVerifiedCounts(prev => ({ ...prev, [batch.id]: e.target.value }))}
                                    className="w-full px-3 py-2 bg-gray-800 border border-gray-700 rounded text-white focus:border-cyan-500 focus:outline-none"
                                    placeholder="Enter verified count"
                                  />
                                  {(() => {
                                    const vc = parseInt(verifiedCounts[batch.id])
                                    const ic = batch.incoming_count || 0
                                    if (verifiedCounts[batch.id] != null && verifiedCounts[batch.id] !== '' && !isNaN(vc) && vc !== ic) {
                                      return (
                                        <div className="flex items-center gap-1.5 text-yellow-400 text-xs mt-2">
                                          <AlertTriangle size={12} />
                                          Count differs from incoming ({ic} pcs). Discrepancy of {Math.abs(vc - ic)} pcs will be logged.
                                        </div>
                                      )
                                    }
                                    return null
                                  })()}
                                </div>
                                <div>
                                  <label className="block text-gray-400 text-sm mb-2">
                                    <FileText size={14} className="inline mr-1" />
                                    Completion Notes (Optional)
                                  </label>
                                  <textarea
                                    value={completionNotes[batch.id] || ''}
                                    onChange={(e) => setCompletionNotes(prev => ({ ...prev, [batch.id]: e.target.value }))}
                                    placeholder="Any observations or issues during processing..."
                                    rows={2}
                                    className="w-full bg-gray-800 border border-gray-700 rounded px-3 py-2 text-white placeholder-gray-500 focus:border-cyan-500 focus:outline-none"
                                  />
                                </div>
                              </div>
                            )}

                            {/* Advance / Complete Button */}
                            <button
                              onClick={() => handleAdvanceStage(batch)}
                              disabled={actionLoading}
                              className="w-full py-3 bg-green-600 hover:bg-green-500 text-white rounded-lg font-semibold transition-colors flex items-center justify-center gap-2 disabled:opacity-50"
                            >
                              {actionLoading ? (
                                <Loader2 className="animate-spin" size={20} />
                              ) : batchIsLastStage ? (
                                <CheckCircle size={20} />
                              ) : (
                                <ArrowRight size={20} />
                              )}
                              {batchIsLastStage ? 'Complete Batch' : `Advance to ${stages[stages.findIndex(s => s.key === batch.finishing_stage) + 1]?.label}`}
                            </button>
                          </div>
                        )}
                      </div>
                    )
                  })}
                </div>
                )}

                {/* Station View */}
                {activeView === 'station' && (() => {
                  const washBatches = activeBatches.filter(b => b.finishing_stage === 'wash')
                  const treatmentBatches = activeBatches.filter(b => b.finishing_stage === 'treatment')
                  const dryBatches = activeBatches.filter(b => b.finishing_stage === 'dry')
                  const unassignedTreatment = treatmentBatches.filter(b => !b.machine_id)
                  const treatmentColumns = finishingTanks.map(m => ({
                    key: m.id,
                    label: `Treatment — ${m.name.replace('Finishing ', '')}`,
                    batches: treatmentBatches.filter(b => b.machine_id === m.id)
                  }))
                  if (unassignedTreatment.length > 0) {
                    treatmentColumns.push({ key: 'unassigned', label: 'Treatment — Unassigned', batches: unassignedTreatment })
                  }
                  // Dry-film row (D-GIZA-02): Paint, then one column per commissioned oven.
                  const paintBatches = activeBatches.filter(b => b.finishing_stage === 'paint')
                  const bakeBatches = activeBatches.filter(b => b.finishing_stage === 'bake')
                  const ovenColumns = finishingOvens.map(m => ({
                    key: m.id,
                    label: m.name,
                    batches: bakeBatches.filter(b => b.machine_id === m.id)
                  }))
                  const unassignedBake = bakeBatches.filter(b => !finishingOvens.some(m => m.id === b.machine_id))
                  if (unassignedBake.length > 0) {
                    ovenColumns.push({ key: 'bake-unassigned', label: 'Unassigned', batches: unassignedBake })
                  }
                  const showDryFilmRow = paintBatches.length + bakeBatches.length > 0
                  const dryFilmCols = 1 + ovenColumns.length
                  const dryFilmGridClass = dryFilmCols <= 3 ? 'grid-cols-3' : dryFilmCols === 4 ? 'grid-cols-4' : `grid-cols-${dryFilmCols}`
                  const totalCols = 2 + treatmentColumns.length // Wash + treatment cols + Dry
                  const gridClass = totalCols <= 3 ? 'grid-cols-3' : totalCols === 4 ? 'grid-cols-4' : `grid-cols-${totalCols}`

                  const renderBatchCard = (batch) => (
                    <div key={batch.id} className={`bg-gray-900 rounded p-3 border-l-2 ${getPriorityBorder(batch.job?.work_order?.priority)}`}>
                      <p className="text-white font-mono text-sm flex items-center gap-1 truncate">
                        {batch.job?.component?.part_number || batch.job?.job_number || 'No Job #'}
                        {batch.is_standalone && (
                          <span className="inline-flex items-center gap-0.5 px-1 py-0.5 bg-cyan-900/30 text-cyan-300 border border-cyan-700 rounded text-[10px]">
                            <Package size={8} />
                          </span>
                        )}
                        {batchLabels[batch.id] && (
                          <span className="ml-1 px-1 py-0.5 rounded text-xs font-medium bg-cyan-900/50 text-cyan-300">{batchLabels[batch.id]}</span>
                        )}
                      </p>
                      <p className="text-skynet-accent text-xs font-mono truncate">{batch.job?.job_number || 'No Job #'}</p>
                      <div className="flex items-center justify-between mt-2">
                        <span className="text-white text-sm">Qty: {batch.quantity}</span>
                        <span className="text-gray-400 text-xs font-mono flex items-center gap-1">
                          <Timer size={10} className="text-cyan-400" />
                          {formatDuration(batch.finishing_started_at)}
                        </span>
                      </div>
                    </div>
                  )

                  const renderColumn = (key, icon, label, batches, emptyLabel) => (
                    <div key={key} className="bg-gray-800 rounded-lg overflow-hidden">
                      <div className="px-3 py-2 border-b border-gray-700 flex items-center gap-2">
                        {icon}
                        <span className="text-white text-sm font-medium truncate">{label}</span>
                        <span className="ml-auto text-xs bg-gray-700 text-gray-400 px-1.5 py-0.5 rounded flex-shrink-0">{batches.length}</span>
                      </div>
                      <div className="p-2 space-y-2 min-h-[100px]">
                        {batches.length > 0 ? batches.map(renderBatchCard) : (
                          <div className="flex items-center justify-center h-full min-h-[80px]">
                            <p className="text-gray-600 text-xs">Nothing in {emptyLabel}</p>
                          </div>
                        )}
                      </div>
                    </div>
                  )

                  return (
                  <div>
                    <div className={`grid ${gridClass} gap-3`}>
                      {renderColumn('wash', <Droplets size={14} className="text-cyan-400" />, 'Wash', washBatches, 'Wash')}
                      {treatmentColumns.map(col =>
                        renderColumn(col.key, <Flame size={14} className="text-cyan-400" />, col.label, col.batches, col.label)
                      )}
                      {renderColumn('dry', <Wind size={14} className="text-cyan-400" />, 'Dry', dryBatches, 'Dry')}
                    </div>
                    {showDryFilmRow && (
                      <div className={`grid ${dryFilmGridClass} gap-3 mt-3`}>
                        {renderColumn('paint', <Paintbrush size={14} className="text-orange-400" />, 'Paint — Dry Film', paintBatches, 'Paint')}
                        {ovenColumns.map(col =>
                          renderColumn(col.key, <Thermometer size={14} className="text-orange-400" />, `Bake — ${col.label}`, col.batches, col.label)
                        )}
                      </div>
                    )}
                    <p className="text-gray-600 text-xs text-center mt-3">Switch to Job view to advance stages</p>
                  </div>
                  )
                })()}
                </>
              ) : (
                <div className="text-center py-12">
                  <div className="w-16 h-16 bg-gray-800 rounded-full flex items-center justify-center mx-auto mb-4">
                    <Beaker size={32} className="text-gray-600" />
                  </div>
                  <p className="text-gray-500">No active batches</p>
                  <p className="text-gray-600 text-sm mt-1">Select from queue to begin</p>
                </div>
              )}
            </div>
          </div>

          {/* Right Panel — Incoming Queue */}
          {activeView === 'station' && !queueExpanded ? (
            <div className="w-48 space-y-3">
              <div className="bg-gray-900 rounded-lg border border-gray-800 p-4 flex flex-col items-center gap-2">
                <Package size={18} className="text-gray-400" />
                <span className="text-white font-semibold text-sm">Queue</span>
                <span className="text-2xl font-bold text-cyan-400">{queue.length}</span>
                <span className="text-gray-500 text-xs">pending</span>
                <button
                  onClick={() => setQueueExpanded(true)}
                  className="text-gray-500 hover:text-white text-xs mt-2 flex items-center gap-1"
                >
                  View all <ChevronRight size={12} />
                </button>
              </div>
              <div className="bg-gray-900 rounded-lg border border-gray-800 p-4 flex flex-col items-center gap-2">
                <CheckCircle size={16} className="text-green-500" />
                <span className="text-gray-400 text-xs">Completed</span>
                <span className="text-lg font-bold text-green-400">{recentCompletions.length}</span>
                <span className="text-gray-600 text-xs">last 5 days</span>
              </div>
            </div>
          ) : (
          <div className="lg:col-span-1">
            {/* Awaiting Pickup — non-kiosk machine jobs */}
            {pickupJobs.length > 0 && (
              <div className="bg-gray-900 rounded-lg border border-amber-900/40 p-6 mb-6">
                <h2 className="text-white font-semibold mb-4 flex items-center gap-2">
                  <Hash size={18} className="text-amber-500" />
                  Awaiting Pickup
                  <span className="ml-auto text-gray-500 text-sm">
                    {pickupSearch.trim() ? `${filteredPickup.length} of ${pickupJobs.length}` : pickupJobs.length} jobs
                  </span>
                  <button
                    onClick={() => setPickupExpanded(v => !v)}
                    className="text-gray-500 hover:text-white"
                    title={pickupExpanded ? 'Collapse' : 'Expand'}
                  >
                    {pickupExpanded ? <ChevronDown size={18} /> : <ChevronRight size={18} />}
                  </button>
                </h2>
                <p className="text-gray-500 text-xs mb-4">
                  Jobs scheduled to machines without kiosk hand-off. Pull a batch when parts arrive at your station.
                </p>

                {pickupExpanded && (
                  <>
                    <div className="relative mb-4">
                      <Search size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-500" />
                      <input
                        type="text"
                        value={pickupSearch}
                        onChange={(e) => setPickupSearch(e.target.value)}
                        placeholder="Search by part #, job #, WO, or machine..."
                        className="w-full pl-9 pr-8 py-2 bg-gray-800 border border-gray-700 rounded text-white placeholder-gray-500 text-sm focus:border-cyan-500 focus:outline-none"
                      />
                      {pickupSearch && (
                        <button
                          onClick={() => setPickupSearch('')}
                          className="absolute right-2 top-1/2 -translate-y-1/2 text-gray-500 hover:text-white"
                        >
                          <X size={14} />
                        </button>
                      )}
                    </div>

                    <div className="space-y-2 max-h-96 overflow-y-auto">
                      {filteredPickup.map(j => {
                        const pickupSummary = summarizeWOAllocations(j.work_order?.active_allocations)
                        const fallbackCustomer = j.work_order?.customer || j.component?.customer || ''
                        return (
                        <div
                          key={j.id}
                          className="bg-gray-800 rounded border border-gray-700 p-3 flex items-center gap-3"
                        >
                          <div className="flex-1 min-w-0">
                            <div className="flex items-center gap-2 flex-wrap">
                              <span className="text-white font-mono text-sm">{j.component?.part_number || j.job_number}</span>
                              <span className="text-gray-600">·</span>
                              <span className="text-cyan-400 font-mono text-sm">{j.job_number}</span>
                              {j.work_order?.priority === 'urgent' && (
                                <span className="text-xs px-1.5 py-0.5 bg-red-900/40 text-red-300 rounded">URGENT</span>
                              )}
                            </div>
                            <div className="text-gray-500 text-xs mt-1 truncate">
                              {j.component?.description}
                              {(pickupSummary.hasAllocations || fallbackCustomer) && (
                                <>
                                  {' · '}
                                  <CustomerDisplay summary={pickupSummary} fallback={fallbackCustomer} className="text-gray-500" />
                                </>
                              )}
                            </div>
                            <div className="text-gray-600 text-xs mt-1 flex items-center gap-3 flex-wrap">
                              <span>{j.assigned_machine?.name || '—'}</span>
                              <span>WO {j.work_order?.wo_number || '—'}</span>
                              <span>
                                Sent <span className="text-gray-400">{j._sentQty}</span> / {j.quantity}
                                <span className="text-amber-400 ml-1">({j._remainingQty} left)</span>
                              </span>
                            </div>
                          </div>
                          <button
                            onClick={async () => {
                              setPickupModalJob(j)
                              setPickupQty(String(j._remainingQty))
                              setPickupPLN(j.production_lot_number || '')
                              setPickupNotes('')

                              // Sticky material lot — try job_materials first (canonical source).
                              // Fall back to most recent finishing_send for this job — covers any
                              // legacy manual-pickup batches whose job_materials insert silently
                              // failed pre-fix, and is also defensive against any future code path
                              // that writes finishing_sends.material_lot_number without job_materials.
                              let materialLot = ''
                              const { data: matData } = await supabase
                                .from('job_materials')
                                .select('lot_number')
                                .eq('job_id', j.id)
                                .not('lot_number', 'is', null)
                                .order('created_at', { ascending: false })
                                .limit(1)
                              if (matData?.[0]?.lot_number) {
                                materialLot = matData[0].lot_number
                              } else {
                                const { data: fsData } = await supabase
                                  .from('finishing_sends')
                                  .select('material_lot_number')
                                  .eq('job_id', j.id)
                                  .not('material_lot_number', 'is', null)
                                  .order('sent_at', { ascending: false })
                                  .limit(1)
                                materialLot = fsData?.[0]?.material_lot_number || ''
                              }

                              setPickupMaterialLot(materialLot)
                              setShowPickupModal(true)
                            }}
                            className="px-3 py-2 bg-cyan-600 hover:bg-cyan-500 text-white text-sm font-medium rounded flex items-center gap-2 whitespace-nowrap"
                          >
                            <ArrowRight size={14} />
                            Send Batch
                          </button>
                          <button
                            onClick={() => handlePickupComplete(j)}
                            disabled={pickupCompleting === j.id}
                            className="px-3 py-2 bg-green-700 hover:bg-green-600 disabled:opacity-50 text-white text-sm font-medium rounded flex items-center gap-2 whitespace-nowrap"
                            title="Mark job complete and leave the finishing phase"
                          >
                            {pickupCompleting === j.id ? <Loader2 size={14} className="animate-spin" /> : <CheckCircle size={14} />}
                            Complete
                          </button>
                        </div>
                        )
                      })}
                      {pickupSearch.trim() && filteredPickup.length === 0 && (
                        <div className="text-gray-600 text-sm text-center py-4">No jobs match your search.</div>
                      )}
                    </div>
                  </>
                )}
              </div>
            )}
            <div className="bg-gray-900 rounded-lg border border-gray-800 p-6">
              <h2 className="text-white font-semibold mb-4 flex items-center gap-2">
                <Package size={18} className="text-gray-400" />
                Incoming Queue
                <span className="ml-auto text-gray-500 text-sm">
                  {queueSearch.trim() ? `${filteredQueue.length} of ${queue.length}` : queue.length} batches
                </span>
                {activeView === 'station' && (
                  <button
                    onClick={() => setQueueExpanded(false)}
                    className="text-gray-500 hover:text-white ml-2"
                    title="Collapse queue"
                  >
                    <X size={16} />
                  </button>
                )}
              </h2>

              {/* Queue Search */}
              <div className="relative mb-4">
                <Search size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-500" />
                <input
                  type="text"
                  value={queueSearch}
                  onChange={(e) => setQueueSearch(e.target.value)}
                  placeholder="Search by part #, job #, or WO..."
                  className="w-full pl-9 pr-8 py-2 bg-gray-800 border border-gray-700 rounded text-white placeholder-gray-500 text-sm focus:border-cyan-500 focus:outline-none"
                />
                {queueSearch && (
                  <button
                    onClick={() => setQueueSearch('')}
                    className="absolute right-2 top-1/2 -translate-y-1/2 text-gray-500 hover:text-white"
                  >
                    <X size={14} />
                  </button>
                )}
              </div>

              {queue.length === 0 ? (
                <div className="text-center py-12">
                  <CheckCircle size={48} className="text-green-500/50 mx-auto mb-4" />
                  <p className="text-gray-500">All caught up</p>
                  <p className="text-gray-600 text-sm">No batches waiting for finishing</p>
                </div>
              ) : filteredQueue.length === 0 ? (
                <div className="text-center py-8">
                  <Search size={32} className="text-gray-600 mx-auto mb-3" />
                  <p className="text-gray-500">No batches matching '{queueSearch}'</p>
                  <button
                    onClick={() => setQueueSearch('')}
                    className="text-cyan-400 hover:text-cyan-300 text-sm mt-2"
                  >
                    Clear search
                  </button>
                </div>
              ) : (
                <div className="space-y-3 max-h-[600px] overflow-y-auto">
                  {filteredQueue.map(send => (
                    <div
                      key={send.id}
                      className={`bg-gray-800 rounded-lg p-4 border-l-4 ${getPriorityBorder(send.job?.work_order?.priority)} hover:bg-gray-750 transition-colors`}
                    >
                      <div className="flex items-start justify-between">
                        <div className="flex-1">
                          <div className="flex items-center gap-2 mb-1">
                            <p className="text-white font-mono">{send.job?.job_number}</p>
                            {batchLabels[send.id] && (
                              <span className="px-1.5 py-0.5 rounded text-xs font-medium bg-cyan-900/50 text-cyan-300">Batch {batchLabels[send.id]}</span>
                            )}
                            <div className={`w-2 h-2 rounded-full ${getPriorityColor(send.job?.work_order?.priority)}`} />
                            {send.job?.work_order?.priority === 'critical' && (
                              <span className="text-xs bg-red-900/50 text-red-300 border border-red-700 px-1.5 py-0.5 rounded">
                                Critical
                              </span>
                            )}
                            {send.job?.work_order?.priority === 'high' && (
                              <span className="text-xs bg-yellow-900/50 text-yellow-300 border border-yellow-700 px-1.5 py-0.5 rounded">
                                High
                              </span>
                            )}
                          </div>
                          <p className="text-cyan-400 text-sm">{send.job?.component?.part_number}</p>
                          <p className="text-gray-500 text-xs">
                            {send.job?.work_order?.wo_number} •{' '}
                            <CustomerDisplay
                              summary={summarizeWOAllocations(send.job?.work_order?.id ? (woAllocations.get(send.job.work_order.id) || []) : [])}
                              fallback={send.job?.work_order?.customer || '-'}
                              className="text-gray-500"
                            />
                          </p>
                          {send.job?.assigned_machine?.name && (
                            <p className="text-gray-300 text-xs mt-1 font-medium">{send.job.assigned_machine.name}</p>
                          )}
                          <div className="flex items-center gap-4 mt-2">
                            <span className="text-white text-sm">Qty: {send.quantity}</span>
                            {send.sent_at && (
                              <span className="text-gray-500 text-xs flex items-center gap-1">
                                <Clock size={10} />
                                Sent {formatRelativeTime(send.sent_at)}
                              </span>
                            )}
                          </div>
                        </div>

                        <button
                          onClick={() => handleStartBatch(send)}
                          disabled={actionLoading}
                          className="px-4 py-2 rounded font-medium transition-colors flex items-center gap-2 bg-cyan-600 hover:bg-cyan-500 text-white disabled:opacity-50"
                        >
                          {actionLoading ? (
                            <Loader2 className="animate-spin" size={16} />
                          ) : (
                            <Play size={16} />
                          )}
                          Start
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Late Parts (D-LATEBATCH-01/-02) — jobs that finished manufacturing in
                the last 14 days. A late batch re-enters the normal pipeline; a
                pending-TCO / ready-for-assembly job drops back to Manufacturing
                Complete until compliance approves it, an outsourcing-routed job
                keeps its status and the batch rides its own vendor send. */}
            {lateJobs.length > 0 && (
              <div className="bg-gray-900 rounded-lg border border-violet-900/40 p-6 mt-6 mb-6">
                <button
                  type="button"
                  onClick={() => setLateExpanded(v => !v)}
                  aria-expanded={lateExpanded}
                  className="w-full flex items-center gap-2 text-left"
                >
                  <History size={18} className="text-violet-400" />
                  <h2 className="text-white font-semibold">Late Parts</h2>
                  <span className="text-gray-500 text-sm">completed in the last 14 days</span>
                  <span className="ml-auto text-gray-500 text-sm">{lateJobs.length} job{lateJobs.length === 1 ? '' : 's'}</span>
                  {lateExpanded ? <ChevronUp size={16} className="text-gray-500" /> : <ChevronDown size={16} className="text-gray-500" />}
                </button>
                {lateExpanded && (
                  <div className="mt-4 space-y-2 max-h-96 overflow-y-auto">
                    {lateJobs.map(j => (
                      <div key={j.id} className="bg-gray-800 rounded border border-gray-700 p-3 flex items-center gap-3">
                        <div className="flex-1 min-w-0">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="text-white font-mono text-sm">{j.component?.part_number || j.job_number}</span>
                            <span className="text-gray-600">·</span>
                            <span className="text-cyan-400 font-mono text-sm">{j.job_number}</span>
                            <span className={`text-xs px-1.5 py-0.5 rounded ${
                              j.status === 'pending_tco'
                                ? 'bg-amber-900/40 text-amber-300'
                                : j.status === 'ready_for_assembly'
                                  ? 'bg-purple-900/40 text-purple-300'
                                  : 'bg-gray-700 text-gray-300'
                            }`}>
                              {j.status === 'pending_tco' ? 'Pending TCO' : j.status === 'ready_for_assembly' ? 'Ready for Assembly' : 'Mfg Complete'}
                            </span>
                          </div>
                          <div className="text-gray-500 text-xs mt-1 truncate">{j.component?.description}</div>
                          <div className="text-gray-600 text-xs mt-1 flex items-center gap-3 flex-wrap">
                            <span>{j.assigned_machine?.name || '—'}</span>
                            <span>WO {j.work_order?.wo_number || '—'}</span>
                            <span>{j._batchCount} batch{j._batchCount === 1 ? '' : 'es'} · <span className="text-gray-400">{j._sentQty}</span> sent</span>
                            <span>Counted at Complete <span className="text-gray-400">{j.good_pieces ?? '—'}</span></span>
                            <span>Completed {j.actual_end ? new Date(j.actual_end).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) : '—'}</span>
                          </div>
                        </div>
                        <button
                          onClick={() => openLateModal(j)}
                          className="px-3 py-1.5 bg-violet-700 hover:bg-violet-600 text-white text-xs font-medium rounded flex-shrink-0"
                        >
                          + Late Batch
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {/* Recent Completions */}
            <div className="bg-gray-900 rounded-lg border border-gray-800 mt-4">
              <div
                className="flex items-center justify-between p-4 cursor-pointer hover:bg-gray-800/50 transition-colors"
                onClick={() => setRecentExpanded(prev => !prev)}
              >
                <div className="flex items-center gap-2">
                  <CheckCircle size={16} className="text-green-500" />
                  <span className="text-white font-semibold text-sm">Recent Completions</span>
                  <span className="text-gray-500 text-xs">Last 5 days</span>
                </div>
                <div className="flex items-center gap-2">
                  <span className="text-gray-400 text-sm">{recentCompletions.length}</span>
                  {recentExpanded
                    ? <ChevronDown size={16} className="text-gray-400" />
                    : <ChevronRight size={16} className="text-gray-400" />
                  }
                </div>
              </div>

              {recentExpanded && (
                <div className="border-t border-gray-800 divide-y divide-gray-800 max-h-96 overflow-y-auto">
                  {recentCompletions.length === 0 ? (
                    <p className="text-gray-500 text-sm text-center py-6">No completions in the last 5 days</p>
                  ) : (
                    recentCompletions.map(send => (
                      <div key={send.id} className="px-4 py-3">
                        <div className="flex items-center justify-between">
                          <div>
                            <p className="text-white text-sm font-mono">
                              {send.job?.job_number}
                              {batchLabels[send.id] && (
                                <span className="ml-1.5 px-1 py-0.5 rounded text-xs font-medium bg-cyan-900/50 text-cyan-300">{batchLabels[send.id]}</span>
                              )}
                            </p>
                            <p className="text-cyan-400 text-xs">{send.job?.component?.part_number}</p>
                            <p className="text-gray-500 text-xs">
                              {send.job?.work_order?.wo_number} ·{' '}
                              <CustomerDisplay
                                summary={summarizeWOAllocations(send.job?.work_order?.id ? (woAllocations.get(send.job.work_order.id) || []) : [])}
                                fallback={send.job?.work_order?.customer || '—'}
                                className="text-gray-500"
                              />
                            </p>
                          </div>
                          <div className="text-right">
                            <p className="text-white text-sm">{send.verified_count ?? send.quantity} pcs</p>
                            <p className="text-gray-500 text-xs">
                              {new Date(send.finishing_completed_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}
                            </p>
                            {send.finishing_lot_number && (
                              <p className="text-gray-600 text-xs font-mono">{send.finishing_lot_number}</p>
                            )}
                          </div>
                        </div>
                      </div>
                    ))
                  )}
                </div>
              )}
            </div>
          </div>
          )}
        </div>
      </main>

      {/* Late Batch modal (D-LATEBATCH-01) */}
      {showLateModal && lateModalJob && (
        <div className="fixed inset-0 bg-black/70 z-50 flex items-center justify-center p-4">
          <div className="bg-gray-900 rounded-lg border border-violet-800 max-w-lg w-full">
            <div className="p-6 border-b border-gray-800 flex items-center justify-between">
              <div>
                <h3 className="text-white font-semibold">Late Batch — parts found after Complete</h3>
                <p className="text-gray-500 text-xs mt-1 font-mono">
                  {lateModalJob.job_number} · {lateModalJob.component?.part_number} · Batch {String.fromCharCode(65 + (lateModalJob.finishing_sends?.length || 0))}
                </p>
              </div>
              <button
                onClick={() => { setShowLateModal(false); setLateModalJob(null) }}
                className="text-gray-500 hover:text-white"
              >
                <X size={20} />
              </button>
            </div>
            <div className="p-6 space-y-4">
              <div className="bg-gray-800 rounded p-3 text-sm">
                <div className="flex justify-between">
                  <span className="text-gray-500">Counted at Complete</span>
                  <span className="text-white font-mono">
                    {lateModalJob.good_pieces ?? '—'}
                    {parseInt(lateQty) > 0 && (
                      <span className="text-violet-300"> → {(lateModalJob.good_pieces || 0) + parseInt(lateQty)}</span>
                    )}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="text-gray-500">Sent so far ({lateModalJob._batchCount} batch{lateModalJob._batchCount === 1 ? '' : 'es'})</span>
                  <span className="text-white font-mono">{lateModalJob._sentQty}</span>
                </div>
                <div className="flex justify-between border-t border-gray-700 mt-2 pt-2">
                  <span className="text-violet-300">Job status now</span>
                  <span className="text-violet-300 font-mono">{lateModalJob.status.replace(/_/g, ' ')}</span>
                </div>
              </div>
              <div>
                <label className="block text-gray-400 text-sm mb-1">
                  Production Lot # <span className="text-red-400">*</span>
                </label>
                <input
                  type="text"
                  value={latePLN}
                  onChange={(e) => setLatePLN(e.target.value)}
                  className="w-full px-3 py-2 bg-gray-800 border border-gray-700 rounded text-white font-mono focus:border-violet-500 focus:outline-none"
                />
                <p className="text-gray-600 text-xs mt-1">Auto-filled from the job — change only if the traveler shows a different PLN.</p>
              </div>
              <div>
                <label className="block text-gray-400 text-sm mb-1">
                  Material Lot # <span className="text-red-400">*</span>
                </label>
                <input
                  type="text"
                  value={lateMaterialLot}
                  onChange={(e) => setLateMaterialLot(e.target.value)}
                  placeholder="From the paper traveler"
                  className="w-full px-3 py-2 bg-gray-800 border border-gray-700 rounded text-white font-mono focus:border-violet-500 focus:outline-none"
                />
                <p className="text-gray-600 text-xs mt-1">
                  {lateMaterialLot ? 'Auto-filled from this job\'s material — change only if these parts came from a different lot.' : 'No lot on record for this job — enter the lot from the traveler.'}
                </p>
              </div>
              <div>
                <label className="block text-gray-400 text-sm mb-1">
                  Quantity in this batch <span className="text-red-400">*</span>
                </label>
                <input
                  type="number"
                  min="1"
                  value={lateQty}
                  onChange={(e) => setLateQty(e.target.value)}
                  className="w-full px-3 py-2 bg-gray-800 border border-gray-700 rounded text-white focus:border-violet-500 focus:outline-none"
                  autoFocus
                />
              </div>
              <div>
                <label className="block text-gray-400 text-sm mb-1">Notes</label>
                <input
                  type="text"
                  value={lateNotes}
                  onChange={(e) => setLateNotes(e.target.value)}
                  placeholder="Late parts — found after job completion"
                  className="w-full px-3 py-2 bg-gray-800 border border-gray-700 rounded text-white focus:border-violet-500 focus:outline-none"
                />
              </div>
              <p className="text-gray-500 text-xs">
                The batch goes into the Incoming Queue like any other. {['ready_for_outsourcing', 'at_external_vendor'].includes(lateModalJob.status)
                  ? 'The job keeps its current status; once compliance approves this batch it appears on the Outsourcing screen to send to the vendor.'
                  : `The job returns to Manufacturing Complete now and back to ${lateModalJob.status === 'ready_for_assembly' ? 'Ready for Assembly' : 'Pending TCO'} once compliance approves this batch.`}
              </p>
            </div>
            <div className="p-6 border-t border-gray-800 flex gap-3">
              <button
                onClick={() => { setShowLateModal(false); setLateModalJob(null) }}
                className="flex-1 py-2 bg-gray-800 hover:bg-gray-700 text-white rounded"
              >
                Cancel
              </button>
              <button
                onClick={handleLateBatchSubmit}
                disabled={lateSubmitting || !lateQty || !latePLN.trim() || !lateMaterialLot.trim()}
                className="flex-1 py-2 bg-violet-700 hover:bg-violet-600 disabled:bg-gray-700 disabled:text-gray-500 text-white font-medium rounded flex items-center justify-center gap-2"
              >
                {lateSubmitting ? <Loader2 size={16} className="animate-spin" /> : <History size={16} />}
                Create Batch
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Manual Pickup — Send Batch modal */}
      {showPickupModal && pickupModalJob && (
        <div className="fixed inset-0 bg-black/70 z-50 flex items-center justify-center p-4">
          <div className="bg-gray-900 rounded-lg border border-gray-700 max-w-lg w-full">
            <div className="p-6 border-b border-gray-800 flex items-center justify-between">
              <div>
                <h3 className="text-white font-semibold">Send Batch to Finishing</h3>
                <p className="text-gray-500 text-xs mt-1 font-mono">
                  {pickupModalJob.job_number} · {pickupModalJob.component?.part_number}
                </p>
              </div>
              <button
                onClick={() => { setShowPickupModal(false); setPickupModalJob(null); setPickupMaterialLot('') }}
                className="text-gray-500 hover:text-white"
              >
                <X size={20} />
              </button>
            </div>
            <div className="p-6 space-y-4">
              <div className="bg-gray-800 rounded p-3 text-sm">
                <div className="flex justify-between">
                  <span className="text-gray-500">Total qty</span>
                  <span className="text-white font-mono">{pickupModalJob.quantity}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-gray-500">Already sent</span>
                  <span className="text-white font-mono">{pickupModalJob._sentQty}</span>
                </div>
                <div className="flex justify-between border-t border-gray-700 mt-2 pt-2">
                  <span className="text-amber-400">Remaining</span>
                  <span className="text-amber-400 font-mono">{pickupModalJob._remainingQty}</span>
                </div>
              </div>
              <div>
                <label className="block text-gray-400 text-sm mb-1">
                  Production Lot # <span className="text-red-400">*</span>
                </label>
                <input
                  type="text"
                  value={pickupPLN}
                  onChange={(e) => setPickupPLN(e.target.value)}
                  placeholder="From the paper traveler"
                  className="w-full px-3 py-2 bg-gray-800 border border-gray-700 rounded text-white font-mono focus:border-cyan-500 focus:outline-none"
                  autoFocus={!pickupPLN}
                />
                <p className="text-gray-600 text-xs mt-1">
                  {pickupModalJob?.production_lot_number
                    ? 'Auto-filled from earlier batch on this job — change only if the traveler shows a different PLN.'
                    : 'Enter the PLN hand-written on the paper traveler. It will auto-fill for the next batch on this job.'}
                </p>
              </div>
              <div>
                <label className="block text-gray-400 text-sm mb-1">
                  Material Lot # <span className="text-red-400">*</span>
                </label>
                <input
                  type="text"
                  value={pickupMaterialLot}
                  onChange={(e) => setPickupMaterialLot(e.target.value)}
                  placeholder="From the paper traveler"
                  className="w-full px-3 py-2 bg-gray-800 border border-gray-700 rounded text-white font-mono focus:border-cyan-500 focus:outline-none"
                />
                <p className="text-gray-600 text-xs mt-1">
                  {pickupMaterialLot
                    ? 'Auto-filled from earlier batch on this job — change only if the traveler shows a different lot.'
                    : 'Enter the material lot # hand-written on the paper traveler. It will auto-fill for the next batch on this job.'}
                </p>
              </div>
              <div>
                <label className="block text-gray-400 text-sm mb-1">
                  Quantity in this batch <span className="text-red-400">*</span>
                </label>
                <input
                  type="number"
                  min="1"
                  value={pickupQty}
                  onChange={(e) => setPickupQty(e.target.value)}
                  className="w-full px-3 py-2 bg-gray-800 border border-gray-700 rounded text-white focus:border-cyan-500 focus:outline-none"
                  autoFocus={!!pickupPLN}
                />
                <p className="text-gray-600 text-xs mt-1">Count the parts in front of you. Multiple batches per job are fine.</p>
              </div>
              <div>
                <label className="block text-gray-400 text-sm mb-1">Notes (optional)</label>
                <textarea
                  value={pickupNotes}
                  onChange={(e) => setPickupNotes(e.target.value)}
                  rows={2}
                  className="w-full px-3 py-2 bg-gray-800 border border-gray-700 rounded text-white focus:border-cyan-500 focus:outline-none text-sm"
                />
              </div>
            </div>
            <div className="p-4 border-t border-gray-800 flex items-center justify-end gap-2">
              <button
                onClick={() => { setShowPickupModal(false); setPickupModalJob(null); setPickupMaterialLot('') }}
                className="px-4 py-2 text-gray-400 hover:text-white text-sm"
                disabled={pickupSubmitting}
              >
                Cancel
              </button>
              <button
                onClick={handleManualPickupSubmit}
                disabled={pickupSubmitting || !pickupQty || !pickupPLN.trim() || !pickupMaterialLot.trim()}
                className="px-4 py-2 bg-cyan-600 hover:bg-cyan-500 disabled:bg-gray-700 disabled:text-gray-500 text-white text-sm font-medium rounded flex items-center gap-2"
              >
                {pickupSubmitting ? <Loader2 size={14} className="animate-spin" /> : <ArrowRight size={14} />}
                Send to Queue
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Start Batch Modal */}
      {showStartModal && startModalSend && (() => {
        const needsChemicals = batchRequiresChemicals(startModalSend.job?.routing_steps)
        return (
        <div className="fixed inset-0 bg-black/70 flex items-center justify-center z-50 p-4">
          <div className="bg-gray-900 rounded-lg border border-gray-700 w-full max-w-md">
            <div className="flex items-center justify-between p-4 border-b border-gray-700">
              <h3 className="text-white font-semibold flex items-center gap-2">
                <Play size={20} className="text-cyan-400" />
                Start Batch
              </h3>
              <button
                onClick={() => { setShowStartModal(false); setStartModalSend(null) }}
                className="text-gray-400 hover:text-white"
              >
                <X size={20} />
              </button>
            </div>

            <div className="p-4 space-y-4">
              {/* Batch summary */}
              <div className="bg-gray-800 rounded-lg p-3">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <span className="text-white font-mono">{startModalSend.job?.job_number}</span>
                    {batchLabels[startModalSend.id] && (
                      <span className="text-xs px-1.5 py-0.5 bg-cyan-900/50 text-cyan-400
                                       border border-cyan-700 rounded font-mono">
                        Batch {batchLabels[startModalSend.id]}
                      </span>
                    )}
                  </div>
                  <span className="text-gray-400 text-sm">Qty: {startModalSend.quantity}</span>
                </div>
                <p className="text-cyan-400 text-sm">{startModalSend.job?.component?.part_number}</p>
                <p className="text-gray-500 text-xs">{startModalSend.job?.component?.description}</p>
              </div>

              {/* Finishing Lot # */}
              <div>
                <label className="block text-gray-400 text-sm mb-1">
                  <Hash size={14} className="inline mr-1" />
                  Finishing Lot #
                </label>
                <p className="text-gray-600 text-xs mb-2">Auto-filled from this job's lot. Click "New" to override (e.g., chemicals changed mid-job).</p>
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={startLotNumber}
                    onChange={(e) => setStartLotNumber(e.target.value)}
                    className="flex-1 px-3 py-2 bg-gray-800 border border-gray-700 rounded text-cyan-400 font-mono focus:border-cyan-500 focus:outline-none"
                    placeholder={generatingLot ? 'Generating...' : 'FLN-YYMMDD-XXXX'}
                    disabled={generatingLot}
                  />
                  <button
                    onClick={handleGenerateNewLot}
                    disabled={generatingLot}
                    className="px-3 py-2 bg-gray-800 hover:bg-gray-700 border border-gray-700 rounded text-gray-400 hover:text-white transition-colors flex items-center gap-1 text-sm disabled:opacity-50"
                    title="Generate new lot number"
                  >
                    <RotateCw size={14} className={generatingLot ? 'animate-spin' : ''} />
                    New
                  </button>
                </div>
              </div>

              {/* Chemical Lots — citric acid + alkaline mix.
                  Hidden when this job's routing does not include a passivation step.
                  See lib/routing.js (batchRequiresChemicals). */}
              {needsChemicals ? (
                <div className="space-y-3">
                  <div>
                    <label className="block text-gray-400 text-sm mb-1">
                      <Beaker size={14} className="inline mr-1" />
                      Citric Acid Lot #
                    </label>
                    <p className="text-gray-600 text-xs mb-2">Lot from citric acid container</p>
                    <input
                      type="text"
                      value={startChemicalLot}
                      onChange={(e) => setStartChemicalLot(e.target.value)}
                      className="w-full px-3 py-2 bg-gray-800 border border-gray-700 rounded text-white font-mono focus:border-cyan-500 focus:outline-none"
                      placeholder="Enter citric acid lot"
                    />
                    {!startChemicalLot.trim() && (
                      <p className="text-yellow-500/70 text-xs mt-1">Required for compliance records</p>
                    )}
                  </div>

                  <div>
                    <label className="block text-gray-400 text-sm mb-1">
                      <Beaker size={14} className="inline mr-1" />
                      Alkaline Mix Lot #
                    </label>
                    <p className="text-gray-600 text-xs mb-2">Lot from alkaline mix container</p>
                    <input
                      type="text"
                      value={startChemicalLot2}
                      onChange={(e) => setStartChemicalLot2(e.target.value)}
                      className="w-full px-3 py-2 bg-gray-800 border border-gray-700 rounded text-white font-mono focus:border-cyan-500 focus:outline-none"
                      placeholder="Enter alkaline mix lot"
                    />
                    {!startChemicalLot2.trim() && (
                      <p className="text-yellow-500/70 text-xs mt-1">Required for compliance records</p>
                    )}
                  </div>

                  <div className="text-xs text-gray-500 italic flex items-start gap-1.5 pt-1">
                    <AlertTriangle size={12} className="mt-0.5 flex-shrink-0 text-cyan-400" />
                    <span>If either chemical lot has changed since the last batch, click "New" above to generate a fresh Finishing Lot #.</span>
                  </div>
                </div>
              ) : (
                <p className="text-xs text-gray-500 italic">
                  Chemical lot tracking not required — this job's routing does not include passivation.
                </p>
              )}

              {/* Incoming Count */}
              <div>
                <label className="block text-gray-400 text-sm mb-1">
                  <Package size={14} className="inline mr-1" />
                  Incoming Count <span className="text-red-400">*</span>
                </label>
                <p className="text-gray-600 text-xs mb-2">Count the parts physically in front of you.</p>
                <input
                  type="number"
                  min="0"
                  value={startIncomingCount}
                  onChange={(e) => setStartIncomingCount(e.target.value)}
                  className="w-full px-3 py-2 bg-gray-800 border border-gray-700 rounded text-white focus:border-cyan-500 focus:outline-none"
                  placeholder="Enter count"
                />
                {(() => {
                  const ic = parseInt(startIncomingCount)
                  if (!isNaN(ic) && ic !== startModalSend.quantity) {
                    return (
                      <div className="flex items-center gap-1.5 text-yellow-400 text-xs mt-2">
                        <AlertTriangle size={12} />
                        Count differs from machinist's send quantity ({startModalSend.quantity} pcs). Discrepancy will be logged.
                      </div>
                    )
                  }
                  return null
                })()}
              </div>

              {/* Confirm button.
                  Chemical-lot fields are required only when the part's material category
                  requires passivation chemicals (stainless / pre-formed). */}
              <button
                onClick={() => handleConfirmStartBatch(needsChemicals)}
                disabled={
                  actionLoading ||
                  !startIncomingCount ||
                  parseInt(startIncomingCount) <= 0 ||
                  (needsChemicals && (!startChemicalLot.trim() || !startChemicalLot2.trim()))
                }
                className="w-full py-3 bg-cyan-600 hover:bg-cyan-500 disabled:bg-gray-700 disabled:text-gray-500 text-white rounded-lg font-semibold transition-colors flex items-center justify-center gap-2"
              >
                {actionLoading ? (
                  <Loader2 className="animate-spin" size={20} />
                ) : (
                  <Play size={20} />
                )}
                Start Batch
              </button>
            </div>
          </div>
        </div>
        )
      })()}

      {/* Start New Job (Standalone Batch) Modal */}
      {showNewJobModal && (
        <div
          className="fixed inset-0 bg-black/60 flex items-center justify-center z-[60] p-4"
        >
          <div
            className="bg-gray-900 rounded-lg border border-gray-700 p-6 max-w-2xl w-full max-h-[90vh] overflow-y-auto shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between mb-4">
              <div>
                <h3 className="text-xl font-bold text-white flex items-center gap-2">
                  <Package size={20} className="text-cyan-400" />
                  Start New Finishing Batch
                </h3>
                <p className="text-sm text-gray-400 mt-1">
                  Manually log a batch arriving at finishing without a SkyNet kiosk send (purchased parts from Betty, parts from non-Mazak-5 machines, etc.)
                </p>
              </div>
              <button
                onClick={handleCloseNewJob}
                disabled={newJobSubmitting}
                className="text-gray-500 hover:text-white disabled:opacity-50"
              >
                <X size={20} />
              </button>
            </div>

            {newJobLoadingRefs ? (
              <div className="flex items-center justify-center py-12 text-gray-400">
                <Loader2 size={20} className="animate-spin mr-2" />
                Loading parts and machines...
              </div>
            ) : (
              <div className="space-y-4">
                <div>
                  <label className="block text-gray-400 text-sm mb-1">
                    Part Number <span className="text-red-400">*</span>
                  </label>
                  <input
                    type="text"
                    value={newJobPartSearch}
                    onChange={(e) => setNewJobPartSearch(e.target.value)}
                    placeholder="Type to search parts..."
                    className="w-full px-3 py-2 bg-gray-800 border border-gray-700 rounded text-white focus:border-cyan-500 focus:outline-none"
                  />
                  {newJobPartSearch.trim().length > 0 && (
                    <div className="mt-1 max-h-48 overflow-y-auto bg-gray-800 border border-gray-700 rounded">
                      {newJobParts
                        .filter(p => {
                          const q = newJobPartSearch.toLowerCase()
                          return (
                            p.part_number.toLowerCase().includes(q) ||
                            (p.description || '').toLowerCase().includes(q) ||
                            (p.customer || '').toLowerCase().includes(q)
                          )
                        })
                        .slice(0, 50)
                        .map(p => (
                          <button
                            key={p.id}
                            type="button"
                            disabled={!p.is_active}
                            title={!p.is_active ? 'Pending master data — needs compliance to activate before scheduling' : undefined}
                            onClick={() => {
                              if (!p.is_active) return
                              // Auto-populate customer from the part record. James can still override if needed.
                              setNewJobForm(f => ({ ...f, part_id: p.id, customer: p.customer || f.customer }))
                              setNewJobPartSearch(`${p.part_number} — ${p.description || ''}`)
                            }}
                            className={`w-full text-left px-3 py-2 border-b border-gray-700 last:border-0 ${
                              !p.is_active
                                ? 'opacity-50 cursor-not-allowed bg-amber-900/10'
                                : `hover:bg-gray-700 ${newJobForm.part_id === p.id ? 'bg-cyan-900/40' : ''}`
                            }`}
                          >
                            <div className={`text-sm font-mono ${p.is_active ? 'text-white' : 'text-gray-400'}`}>
                              {p.part_number}
                              {!p.is_active && (
                                <span className="ml-2 text-xs px-1.5 py-0.5 bg-amber-900/50 text-amber-300 rounded">Pending Master Data</span>
                              )}
                            </div>
                            <div className="text-gray-500 text-xs">{p.description}{p.customer ? ` · ${p.customer}` : ''}</div>
                          </button>
                        ))}
                    </div>
                  )}
                  {newJobForm.part_id && (
                    <p className="text-xs text-cyan-400 mt-1">✓ Selected</p>
                  )}
                </div>

                {newJobForm.operation_type !== 'dry_film' && (
                <div>
                  <label className="block text-gray-400 text-sm mb-1">
                    Source <span className="text-red-400">*</span>
                  </label>
                  <select
                    value={newJobForm.source_type === 'received' ? '__received__' : newJobForm.source_machine_id}
                    onChange={(e) => {
                      const v = e.target.value
                      if (v === '__received__') {
                        setNewJobForm(f => ({ ...f, source_type: 'received', source_machine_id: '' }))
                      } else if (v === '') {
                        setNewJobForm(f => ({ ...f, source_type: 'machine', source_machine_id: '' }))
                      } else {
                        setNewJobForm(f => ({ ...f, source_type: 'machine', source_machine_id: v, source_description: '' }))
                      }
                    }}
                    className="w-full px-3 py-2 bg-gray-800 border border-gray-700 rounded text-white focus:border-cyan-500 focus:outline-none"
                  >
                    <option value="">— Select source —</option>
                    {newJobMachines.map(m => (
                      <option key={m.id} value={m.id}>{m.name}{m.code ? ` (${m.code})` : ''}</option>
                    ))}
                    <option disabled>──────────</option>
                    <option value="__received__">Received (no machine)</option>
                  </select>
                  {newJobForm.source_type === 'received' && (
                    <div className="mt-3">
                      <label className="block text-gray-400 text-sm mb-1">
                        Source Description <span className="text-red-400">*</span>
                      </label>
                      <input
                        type="text"
                        value={newJobForm.source_description}
                        onChange={(e) => setNewJobForm(f => ({ ...f, source_description: e.target.value }))}
                        placeholder='e.g. "Betty - SS springs lot 47", "Heat treat return from Braddock", "Customer supplied"'
                        className="w-full px-3 py-2 bg-gray-800 border border-gray-700 rounded text-white focus:border-cyan-500 focus:outline-none"
                      />
                      <p className="text-gray-600 text-xs mt-1">Where the parts came from. Helps with traceability when no SkyNet machine was involved.</p>
                    </div>
                  )}
                </div>
                )}

                <div>
                  <label className="block text-gray-400 text-sm mb-1">
                    Quantity <span className="text-red-400">*</span>
                  </label>
                  <input
                    type="number"
                    min="1"
                    value={newJobForm.quantity}
                    onChange={(e) => setNewJobForm(f => ({ ...f, quantity: e.target.value }))}
                    placeholder="Count the parts in front of you"
                    className="w-full px-3 py-2 bg-gray-800 border border-gray-700 rounded text-white focus:border-cyan-500 focus:outline-none"
                  />
                  {(() => {
                    // D-GIZA-02a: warn (never block) when the quantity differs from what is left on the picked plating lot.
                    if (newJobForm.operation_type !== 'dry_film') return null
                    const lotRow = newJobPlatingLots.find(l => l.lot_id === newJobForm.program_lot_id)
                    const q = parseInt(newJobForm.quantity, 10)
                    const left = Number(lotRow?.remaining)
                    if (!lotRow || Number.isNaN(q) || q === left) return null
                    return (
                      <p className="text-amber-400 text-xs mt-1 flex items-center gap-1">
                        <AlertTriangle size={12} />
                        {q < left
                          ? `${(left - q).toLocaleString()} fewer than the ${left.toLocaleString()} left on lot ${lotRow.lot_number} (plating ${lotRow.plating_lot_number}) — the rest stays waiting for paint.`
                          : `${(q - left).toLocaleString()} more than the ${left.toLocaleString()} lot ${lotRow.lot_number} has back from Electrolab — check the count.`}
                      </p>
                    )
                  })()}
                </div>

                <div>
                  <label className="block text-gray-400 text-sm mb-1">
                    Material Lot # <span className="text-gray-600 text-xs">(optional)</span>
                  </label>
                  <input
                    type="text"
                    value={newJobForm.material_lot_number}
                    onChange={(e) => setNewJobForm(f => ({ ...f, material_lot_number: e.target.value }))}
                    placeholder="If on the traveler or part bag"
                    className="w-full px-3 py-2 bg-gray-800 border border-gray-700 rounded text-white font-mono focus:border-cyan-500 focus:outline-none"
                  />
                </div>

                <div>
                  <label className="block text-gray-400 text-sm mb-1">
                    Production Lot # <span className="text-gray-600 text-xs">(optional)</span>
                  </label>
                  <input
                    type="text"
                    value={newJobForm.production_lot_number}
                    onChange={(e) => setNewJobForm(f => ({ ...f, production_lot_number: e.target.value }))}
                    placeholder="If hand-written on the traveler"
                    className="w-full px-3 py-2 bg-gray-800 border border-gray-700 rounded text-white font-mono focus:border-cyan-500 focus:outline-none"
                  />
                  <p className="text-gray-600 text-xs mt-1">For batches arriving from non-Mazak-5 machines where the machinist wrote a PLN on the paper traveler.</p>
                </div>

                {newJobForm.operation_type !== 'dry_film' && (
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-gray-400 text-sm mb-1">
                      Citric Acid Lot # <span className="text-gray-600 text-xs">(optional)</span>
                    </label>
                    <input
                      type="text"
                      value={newJobForm.chemical_lot_number}
                      onChange={(e) => setNewJobForm(f => ({ ...f, chemical_lot_number: e.target.value }))}
                      placeholder="Citric tank lot"
                      className="w-full px-3 py-2 bg-gray-800 border border-gray-700 rounded text-white font-mono focus:border-cyan-500 focus:outline-none"
                    />
                    <p className="text-gray-600 text-xs mt-1">Auto-filled from the most recent batch — change if the citric drum has changed.</p>
                  </div>
                  <div>
                    <label className="block text-gray-400 text-sm mb-1">
                      Alkaline Mix Lot # <span className="text-gray-600 text-xs">(optional)</span>
                    </label>
                    <input
                      type="text"
                      value={newJobForm.chemical_lot_number_2}
                      onChange={(e) => setNewJobForm(f => ({ ...f, chemical_lot_number_2: e.target.value }))}
                      placeholder="Alkaline tank lot"
                      className="w-full px-3 py-2 bg-gray-800 border border-gray-700 rounded text-white font-mono focus:border-cyan-500 focus:outline-none"
                    />
                    <p className="text-gray-600 text-xs mt-1">Auto-filled from the most recent batch — change if the alkaline drum has changed.</p>
                  </div>
                </div>
                )}

                <div>
                  <label className="block text-gray-400 text-sm mb-1">
                    Customer <span className="text-gray-600 text-xs">(optional)</span>
                  </label>
                  <input
                    type="text"
                    value={newJobForm.customer}
                    onChange={(e) => setNewJobForm(f => ({ ...f, customer: e.target.value }))}
                    placeholder="Auto-populated from the part record — editable"
                    className="w-full px-3 py-2 bg-gray-800 border border-gray-700 rounded text-white focus:border-cyan-500 focus:outline-none"
                  />
                </div>

                <div>
                  <label className="block text-gray-400 text-sm mb-2">
                    Operation Type <span className="text-red-400">*</span>
                  </label>
                  <div className="grid grid-cols-3 gap-2">
                    <button
                      type="button"
                      onClick={() => setNewJobForm(f => ({ ...f, operation_type: 'full_finishing', program_id: '', program_lot_id: '', plating_lot_number: '' }))}
                      className={`px-4 py-3 rounded border-2 text-sm font-medium transition-colors ${
                        newJobForm.operation_type === 'full_finishing'
                          ? 'bg-cyan-600 border-cyan-500 text-white'
                          : 'border-gray-700 text-gray-400 hover:border-cyan-600 hover:text-cyan-400'
                      }`}
                    >
                      Full Finishing
                      <div className="text-xs font-normal opacity-75 mt-0.5">Wash → Treatment → Dry</div>
                    </button>
                    <button
                      type="button"
                      onClick={() => setNewJobForm(f => ({ ...f, operation_type: 'passivation_only', program_id: '', program_lot_id: '', plating_lot_number: '' }))}
                      className={`px-4 py-3 rounded border-2 text-sm font-medium transition-colors ${
                        newJobForm.operation_type === 'passivation_only'
                          ? 'bg-cyan-600 border-cyan-500 text-white'
                          : 'border-gray-700 text-gray-400 hover:border-cyan-600 hover:text-cyan-400'
                      }`}
                    >
                      Passivation Only
                      <div className="text-xs font-normal opacity-75 mt-0.5">Treatment → Dry (skip Wash)</div>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        // D-GIZA-02: dry film is one oven load per batch; the parts arrive plated, so the
                        // source is implied. If exactly one tracked program is active, pre-select it.
                        const onlyProgram = newJobPrograms.length === 1 ? newJobPrograms[0] : null
                        setNewJobForm(f => ({
                          ...f,
                          operation_type: 'dry_film',
                          source_type: 'received',
                          source_machine_id: '',
                          program_id: f.program_id || (onlyProgram ? onlyProgram.id : ''),
                        }))
                        if (onlyProgram && !newJobForm.program_id) {
                          loadPlatingLotsForProgram(onlyProgram.id)
                          applyProgramPart(onlyProgram)
                        }
                      }}
                      className={`px-4 py-3 rounded border-2 text-sm font-medium transition-colors ${
                        newJobForm.operation_type === 'dry_film'
                          ? 'bg-orange-600 border-orange-500 text-white'
                          : 'border-gray-700 text-gray-400 hover:border-orange-600 hover:text-orange-400'
                      }`}
                    >
                      Dry Film
                      <div className="text-xs font-normal opacity-75 mt-0.5">Paint → Bake (one oven load)</div>
                    </button>
                  </div>
                </div>

                {newJobForm.operation_type === 'dry_film' && (
                  <div className="space-y-3 rounded-lg border border-orange-800/60 bg-orange-950/20 p-3">
                    <div>
                      <label className="block text-gray-400 text-sm mb-1">
                        Program <span className="text-gray-600 text-xs">(Giza tracker)</span>
                      </label>
                      <select
                        value={newJobForm.program_id}
                        onChange={(e) => {
                          const v = e.target.value
                          const prog = newJobPrograms.find(p => p.id === v)
                          setNewJobForm(f => ({
                            ...f,
                            program_id: v,
                            program_lot_id: '',
                            plating_lot_number: '',
                          }))
                          loadPlatingLotsForProgram(v)
                          applyProgramPart(prog)
                        }}
                        className="w-full px-3 py-2 bg-gray-800 border border-gray-700 rounded text-white focus:border-orange-500 focus:outline-none"
                      >
                        <option value="">Not a tracked program (type the plating lot below)</option>
                        {newJobPrograms.map(p => (
                          <option key={p.id} value={p.id}>{p.name}</option>
                        ))}
                      </select>
                      {(() => {
                        const prog = newJobPrograms.find(p => p.id === newJobForm.program_id)
                        if (!prog?.primary_part_id || !newJobForm.part_id || prog.primary_part_id === newJobForm.part_id) return null
                        const progPart = newJobParts.find(p => p.id === prog.primary_part_id)
                        return (
                          <p className="text-red-400 text-xs mt-1">
                            This program tracks {progPart?.part_number || 'a different part'} — change the part above, or choose "Not a tracked program".
                          </p>
                        )
                      })()}
                    </div>
                    <div>
                      <label className="block text-gray-400 text-sm mb-1">
                        Plating Lot # <span className="text-red-400">*</span>
                      </label>
                      {newJobForm.program_id && newJobPlatingLots.length > 0 && (
                        <select
                          value={newJobPlatingLots.some(l => l.lot_id === newJobForm.program_lot_id) ? newJobForm.program_lot_id : ''}
                          onChange={(e) => pickDryFilmLot(e.target.value)}
                          className="w-full px-3 py-2 mb-2 bg-gray-800 border border-gray-700 rounded text-white font-mono focus:border-orange-500 focus:outline-none"
                        >
                          <option value="">— Pick a Giza lot back from Electrolab —</option>
                          {newJobPlatingLots.map(l => (
                            <option key={l.lot_id} value={l.lot_id}>
                              {`Lot ${l.lot_number} · ${l.plating_lot_number} — ${l.remaining} left to paint (nut ${l.nut_lots || '?'}, back ${l.last_returned})`}
                            </option>
                          ))}
                        </select>
                      )}
                      {newJobForm.program_id && newJobPlatingLots.length === 0 && (
                        <p className="text-amber-400 text-xs mb-2">No lots are logged as back from Electrolab with quantity left to paint — ask Ashley to log the return, or type the lot below.</p>
                      )}
                      <input
                        type="text"
                        value={newJobForm.plating_lot_number}
                        onChange={(e) => setDryFilmPlatingLot(e.target.value)}
                        placeholder="Lot receiving assigned when the nuts came back from Electrolab"
                        className="w-full px-3 py-2 bg-gray-800 border border-gray-700 rounded text-white font-mono focus:border-orange-500 focus:outline-none"
                      />
                    </div>
                    <div>
                      <label className="block text-gray-400 text-sm mb-1">
                        Dry Film Lot # <span className="text-red-400">*</span>
                      </label>
                      <input
                        type="text"
                        value={newJobForm.dry_film_lot_number}
                        onChange={(e) => setNewJobForm(f => ({ ...f, dry_film_lot_number: e.target.value }))}
                        placeholder="5-digit lot from the can"
                        className="w-full px-3 py-2 bg-gray-800 border border-gray-700 rounded text-white font-mono focus:border-orange-500 focus:outline-none"
                      />
                      <p className="text-gray-600 text-xs mt-1">Auto-filled from the last dry-film batch — change it when the can changes. The finishing lot number is assigned when the bake completes: same plating lot + same dry-film lot = same FLN.</p>
                    </div>
                    <p className="text-gray-500 text-xs">Picking a plating lot sets Quantity above to what is left to paint on that lot. Change it if the pans hold a different count — you'll see a warning, and the batch still starts.</p>
                  </div>
                )}

                <div>
                  <label className="block text-gray-400 text-sm mb-1">
                    Notes <span className="text-gray-600 text-xs">(optional)</span>
                  </label>
                  <textarea
                    value={newJobForm.notes}
                    onChange={(e) => setNewJobForm(f => ({ ...f, notes: e.target.value }))}
                    rows={2}
                    className="w-full px-3 py-2 bg-gray-800 border border-gray-700 rounded text-white text-sm focus:border-cyan-500 focus:outline-none"
                  />
                </div>

                <div className="flex justify-end gap-2 pt-2">
                  <button
                    onClick={handleCloseNewJob}
                    disabled={newJobSubmitting}
                    className="px-4 py-2 text-gray-400 hover:text-white disabled:opacity-50"
                  >
                    Cancel
                  </button>
                  <button
                    onClick={handleSubmitNewJob}
                    disabled={
                      newJobSubmitting ||
                      !newJobForm.part_id ||
                      !newJobForm.quantity ||
                      (newJobForm.operation_type !== 'dry_film' && newJobForm.source_type === 'machine' && !newJobForm.source_machine_id) ||
                      (newJobForm.operation_type !== 'dry_film' && newJobForm.source_type === 'received' && !newJobForm.source_description.trim()) ||
                      (newJobForm.operation_type === 'dry_film' && (!newJobForm.plating_lot_number.trim() || !newJobForm.dry_film_lot_number.trim()))
                    }
                    className="flex items-center gap-2 px-4 py-2 bg-cyan-600 hover:bg-cyan-500 text-white rounded disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    {newJobSubmitting ? <Loader2 size={16} className="animate-spin" /> : <Play size={16} />}
                    {newJobSubmitting ? 'Creating...' : 'Start Batch'}
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Tank Selection Modal (Wash → Treatment) */}
      {showTankModal && (
        <div className="fixed inset-0 bg-black/70 flex items-center justify-center z-50 p-4">
          <div className="bg-gray-900 rounded-lg border border-gray-700 w-full max-w-md">
            <div className="flex items-center justify-between p-4 border-b border-gray-700">
              <h3 className="text-white font-semibold flex items-center gap-2">
                <Flame size={20} className="text-cyan-400" />
                Select Treatment Tank
              </h3>
              <button
                onClick={() => { setShowTankModal(false); setPendingAdvanceBatch(null) }}
                className="text-gray-400 hover:text-white"
              >
                <X size={20} />
              </button>
            </div>

            <div className="p-4 space-y-3">
              <p className="text-gray-400 text-sm mb-4">
                Select the tank for treatment processing.
              </p>
              {finishingTanks
                .filter(m => !['offline', 'down'].includes(m.status))
                .map(m => (
                  <button
                    key={m.id}
                    onClick={() => handleTankSelect(m)}
                    disabled={actionLoading}
                    className="w-full flex items-center gap-3 p-4 bg-gray-800 hover:bg-gray-700 rounded-lg transition-colors text-left disabled:opacity-50"
                  >
                    <div className={`w-3 h-3 rounded-full ${getMachineStatusDot(m.status)}`} />
                    <div>
                      <p className="text-white font-medium">{m.name}</p>
                      <p className="text-gray-500 text-xs">{m.code} • {m.status}</p>
                    </div>
                  </button>
                ))}
              {finishingTanks.filter(m => !['offline', 'down'].includes(m.status)).length === 0 && (
                <p className="text-gray-500 text-center py-4">No available finishing machines</p>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Oven Selection Modal (Paint → Bake, D-GIZA-12) */}
      {showOvenModal && (
        <div className="fixed inset-0 bg-black/70 flex items-center justify-center z-50 p-4">
          <div className="bg-gray-900 rounded-lg border border-gray-700 w-full max-w-md">
            <div className="flex items-center justify-between p-4 border-b border-gray-700">
              <h3 className="text-white font-semibold flex items-center gap-2">
                <Thermometer size={20} className="text-orange-400" />
                Select Oven
              </h3>
              <button
                onClick={() => { setShowOvenModal(false); setPendingAdvanceBatch(null) }}
                className="text-gray-400 hover:text-white"
              >
                <X size={20} />
              </button>
            </div>

            <div className="p-4 space-y-3">
              <p className="text-gray-400 text-sm">
                Pick the oven this load is going into. The {BAKE_MINUTES}-minute cure clock starts now.
              </p>
              <div>
                <label className="block text-gray-400 text-sm mb-1">Oven temperature (°F)</label>
                <input
                  type="number"
                  min="1"
                  value={ovenTempF}
                  onChange={(e) => setOvenTempF(e.target.value)}
                  className="w-full px-3 py-2 bg-gray-800 border border-gray-700 rounded text-white font-mono focus:border-orange-500 focus:outline-none"
                />
              </div>
              {finishingOvens
                .filter(m => !['offline', 'down'].includes(m.status))
                .map(m => (
                  <button
                    key={m.id}
                    onClick={() => handleOvenSelect(m)}
                    disabled={actionLoading}
                    className="w-full flex items-center gap-3 p-4 bg-gray-800 hover:bg-gray-700 rounded-lg transition-colors text-left disabled:opacity-50"
                  >
                    <div className={`w-3 h-3 rounded-full ${getMachineStatusDot(m.status)}`} />
                    <div>
                      <p className="text-white font-medium">{m.name}</p>
                      <p className="text-gray-500 text-xs">{m.code} • {m.status}</p>
                    </div>
                  </button>
                ))}
              {finishingOvens.filter(m => !['offline', 'down'].includes(m.status)).length === 0 && (
                <p className="text-gray-500 text-center py-4">No commissioned ovens are available</p>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Footer */}
      <footer className="fixed bottom-0 left-0 right-0 bg-gray-900 border-t border-gray-800 px-6 py-2">
        <p className="text-gray-600 text-xs text-center font-mono">
          SkyNet MES - Finishing Station
        </p>
      </footer>
    </div>
  )
}
