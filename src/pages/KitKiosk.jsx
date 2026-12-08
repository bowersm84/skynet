import { useState, useEffect, useCallback, useRef } from 'react'
import { supabase } from '../lib/supabase'
import { kioskAuthLockedMessage, isKioskOnly, KIOSK_ONLY_MESSAGE, KIOSK_UNREACHABLE_MESSAGE } from '../lib/kioskAuth'
import { FEATURES } from '../config'
import PinPad from '../components/PinPad'
import KitSearch from '../components/kitregistry/KitSearch'
import StcTab from '../components/kitregistry/StcTab'
import PackingSlipTab from '../components/kitregistry/PackingSlipTab'
// Pure helpers live in the query layer so the Search tab and the Entry tab
// can't drift apart on formatting or filter escaping.
import { BOOK_ORDER, todayLocal, sanitizeTerm } from '../lib/kitRegistry'
import { slipPlan, savePackingSlipGroup, attachSlipDocumentToLots } from '../lib/packingSlip'
import { createStcRequest, validateStcAtEntryFields, STC_AT_ENTRY_REQUIRED } from '../lib/stcIntake'
import { useSlipExtraction } from '../components/kitregistry/hooks'
import KitEntrySlipSection from '../components/kitregistry/KitEntrySlipSection'
import {
  Loader2, LogOut, BookOpen, Search, FileCheck, CheckCircle,
  ClipboardList, Plus, PackageOpen,
} from 'lucide-react'

// Shared with the machine kiosk / rack kiosk — this is the same physical device.
const KIOSK_DEVICE_ID_KEY = 'skynet.kiosk.device_id'

// Books whose paper rows have no stud / receptacle lot columns.
const BOOKS_WITHOUT_STUD = ['RV']

const TYPEAHEAD_DEBOUNCE = 250
const SO_DEBOUNCE = 400

// Most kits one entry may log. Mirrors the guard inside kit_assign_and_log_many —
// the RPC refuses anything outside 1..MAX_KITS_PER_ENTRY (D-KSTC-35).
const MAX_KITS_PER_ENTRY = 25

// The Quantity field is text while it is being typed; this is the one parser
// every reader uses. Blank IS the default of 1 — the field starts empty behind a
// "1" placeholder, because a pre-filled digit is what turned 4 into 40
// (D-KIOSK-ZERO01). Non-digit input is NaN so validation can name the problem.
function parseQty(text) {
  const s = String(text ?? '').trim()
  if (s === '') return 1
  return /^\d+$/.test(s) ? parseInt(s, 10) : NaN
}

// The only intake fields Kit Entry asks for (D-KSTC-33). Everything else on the
// request — the date, the kit number, the kit part, the order — is derived from
// the entry being saved, so asking for it again would invite a contradiction.
const BLANK_STC_AT_ENTRY = {
  requesterName: '',
  requesterEmail: '',
  requesterCompany: '',
  claimedAircraftSerial: '',
  claimedRegistration: '',
  purchasedFrom: '',
  notes: '',
}

// The kit part number (SK203C172P-FW4) is what the bench searches by and what
// identifies the kit, so it leads; the Fishbowl description is the second line
// (D-KSTC-36, amends D-KSTC-11). The description cannot lead: it describes the
// hardware, not the kit, and is shared — "SK40S5S Phillips - Complete Kit" is
// seven different kits. A description that is missing or just repeats the part
// number has no second line worth showing — never render the same string twice.
function skuDisplay(sku) {
  const partNumber = (sku?.part_number || '').trim()
  const description = (sku?.description || '').trim()
  const hasName = !!description && description.toLowerCase() !== partNumber.toLowerCase()
  return {
    primary: partNumber,
    secondary: hasName ? description : null,
  }
}

function getKioskDeviceId() {
  try {
    let id = localStorage.getItem(KIOSK_DEVICE_ID_KEY)
    if (!id) {
      id = (crypto?.randomUUID?.() || `dev-${Date.now()}-${Math.random().toString(36).slice(2)}`)
      localStorage.setItem(KIOSK_DEVICE_ID_KEY, id)
    }
    return id
  } catch {
    // Storage blocked (private mode etc.). Per-tab id — re-PIN every refresh,
    // which is the SAFE failure mode.
    return `ephemeral-${Date.now()}-${Math.random().toString(36).slice(2)}`
  }
}

export default function KitKiosk() {
  const deviceIdRef = useRef(getKioskDeviceId())

  // --- Mode / auth ---------------------------------------------------------
  // 'office'  = a real signed-in user session. No PIN anywhere.
  // 'kiosk'   = no session. Device JWT via kiosk-authenticate, then a PIN
  //             confirm on every save (the initials-on-the-book-row gesture).
  const [booting, setBooting] = useState(true)
  const [mode, setMode] = useState(null)
  const [profile, setProfile] = useState(null)       // office mode only
  const [deviceReady, setDeviceReady] = useState(false) // kiosk mode only

  // Device bootstrap PIN screen
  const [bootPin, setBootPin] = useState('')
  const [bootError, setBootError] = useState(null)
  const [bootBusy, setBootBusy] = useState(false)

  // Per-save PIN confirm (kiosk mode)
  const [pinPromptOpen, setPinPromptOpen] = useState(false)
  const [savePin, setSavePin] = useState('')
  const [savePinError, setSavePinError] = useState(null)

  // --- Shell ---------------------------------------------------------------
  // A ?sku= deep link (D-PRICE-48 addendum 2) is a Search-tab thing, so land there rather than on
  // Entry. Lazy initialiser, so no effect and no first-render flash of the wrong tab.
  const [nav, setNav] = useState(() => (new URLSearchParams(window.location.search).get('sku') ? 'search' : 'entry'))

  // --- Reference data ------------------------------------------------------
  const [books, setBooks] = useState([])
  const [booksLoading, setBooksLoading] = useState(false)

  // --- Entry form ----------------------------------------------------------
  const [book, setBook] = useState(null)
  // Advisory only. The number that lands on the kit is whatever the RPC returns
  // under its book lock (D-KSTC-10) — this is just what the bench expects next.
  const [advisoryNumber, setAdvisoryNumber] = useState(null)
  const [logDate, setLogDate] = useState(todayLocal())

  const [kitPartText, setKitPartText] = useState('')
  const [kitSkuId, setKitSkuId] = useState(null)
  const [kitSkuDesc, setKitSkuDesc] = useState(null)
  const [skuSuggestions, setSkuSuggestions] = useState([])
  const [skuOpen, setSkuOpen] = useState(false)
  const skuSuppressRef = useRef(false)

  const [customerText, setCustomerText] = useState('')
  const [partyId, setPartyId] = useState(null)
  const [partySuggestions, setPartySuggestions] = useState([])
  const [partyOpen, setPartyOpen] = useState(false)
  const partySuppressRef = useRef(false)

  // Sales Order — the bench has an SO in hand long before an invoice exists.
  const [soText, setSoText] = useState('')
  const [soInfo, setSoInfo] = useState(null) // { found, saleId, so_number, partyId, partyName }
  const [soChecking, setSoChecking] = useState(false)
  const [saleLineId, setSaleLineId] = useState(null)

  const [studNumber, setStudNumber] = useState('')
  const [platemount, setPlatemount] = useState('')
  const [notes, setNotes] = useState('')
  // How many identical kits this entry logs (D-KSTC-35). Starts EMPTY and reads
  // as 1 — no pre-filled digit for the caret to land in front of
  // (D-KIOSK-ZERO01) — so a single kit needs nothing typed at all.
  const [qtyText, setQtyText] = useState('')
  // Chrome reports text a number field cannot parse ("3-", "e") as a BLANK
  // value with validity.badInput set. Blank means 1 here, so without this flag
  // garbage would quietly log one kit. Tracked beside the text, never inside it,
  // so React never writes a sentinel into a controlled number input.
  const [qtyBad, setQtyBad] = useState(false)
  // SO-line echo for the quantity: what the line ordered and how many active
  // kit lots already hang off it. Advisory only — never blocks (D-KSTC-07).
  const [lineQtyInfo, setLineQtyInfo] = useState(null) // { ordered, logged }

  // --- Packing slip (optional, rides this entry) ---------------------------
  // Same hook the Packing Slip tab composes, so both surfaces mean the same
  // thing by "the slip says" (D-KSTC-29).
  const slipState = useSlipExtraction()

  // --- Customer requested STC (OFFICE ONLY, D-KSTC-33) ---------------------
  // Never rendered at the bench: an intake is a compliance record that must
  // trace to a real authenticated user, and a device JWT is not one — the same
  // reason the Log STC tab itself is office-only (D-KSTC-06).
  const [stcWanted, setStcWanted] = useState(false)
  const [stcForm, setStcForm] = useState(BLANK_STC_AT_ENTRY)
  const [stcFieldErrors, setStcFieldErrors] = useState({})
  const stcRefs = useRef({})

  // --- Entry state ---------------------------------------------------------
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState(null)
  const [fieldErrors, setFieldErrors] = useState({})
  // { lotNumber, bookName, kitLabel, who, slip, stc } — set once, and while it
  // is set the form is GONE (D-KSTC-32).
  const [success, setSuccess] = useState(null)

  // Focus targets for the first invalid field, in visual order.
  const kitPartRef = useRef(null)
  const qtyRef = useRef(null)
  const logDateRef = useRef(null)
  const customerRef = useRef(null)
  const soRef = useRef(null)


  const showStudFields = !!book && !BOOKS_WITHOUT_STUD.includes(book.code)

  // Derived every render from the text the operator typed, so the Kit # range,
  // the validation, the PIN pad title and the save all read one number.
  const qty = qtyBad ? NaN : parseQty(qtyText)
  const qtyValid = Number.isInteger(qty) && qty >= 1 && qty <= MAX_KITS_PER_ENTRY
  const multi = qtyValid && qty > 1

  // Derived every render, which is what makes the agreement chips live: editing
  // the Sales Order # moves the verdict with it. The same object drives what the
  // operator SEES and what the save DOES, so the two cannot disagree.
  const plan = slipPlan(slipState.slip, slipState.lines, { soText, kitPartText })

  // A slip still being read holds the save — but only while one is attached, and
  // "Remove slip" releases it instantly. An extraction that never returns must
  // never be able to strand a kit that is ready to log.
  const slipBusy = slipState.hasFile && slipState.busy

  // Clears one field's error as soon as the operator starts fixing it.
  const clearFieldError = useCallback((key) => {
    setFieldErrors(prev => (prev[key] ? { ...prev, [key]: undefined } : prev))
  }, [])

  // Read by both the save chain and the render, so what the operator ticked and
  // what the save does cannot disagree. Kiosk mode can never reach it.
  // A request carries ONE aircraft serial and registration, so it can only ride
  // a single-kit entry; a block of kits gets its requests per kit from Log STC
  // (D-KSTC-35). The same rule drives the checkbox, so UI and save agree.
  const wantsStc = mode === 'office' && stcWanted && !multi

  const setStcField = useCallback((key, value) => {
    setStcForm(prev => ({ ...prev, [key]: value }))
    setStcFieldErrors(prev => (prev[key] ? { ...prev, [key]: undefined } : prev))
  }, [])

  useEffect(() => {
    document.title = 'Skybolt Kit Registry'
    return () => { document.title = 'SkyNet MES' }
  }, [])

  // ---------- Mode detection ------------------------------------------------
  useEffect(() => {
    let cancelled = false
    const init = async () => {
      try {
        const { data: { session } } = await supabase.auth.getSession()
        const user = session?.user
        const expired = session?.expires_at ? (session.expires_at * 1000 <= Date.now()) : false
        // A kiosk JWT minted by kiosk-authenticate carries app_metadata.kiosk.
        // Without this check a device that already bootstrapped would come back
        // as "office mode" on refresh and skip the PIN on every save.
        const isKioskJwt = !!user?.app_metadata?.kiosk

        if (cancelled) return

        if (user && !expired && !isKioskJwt) {
          const { data: prof } = await supabase
            .from('profiles').select('*').eq('id', user.id).maybeSingle()
          if (cancelled) return
          setProfile(prof || { id: user.id, full_name: user.email, role: null })
          setMode('office')
        } else if (user && !expired && isKioskJwt) {
          supabase.auth.stopAutoRefresh()
          setMode('kiosk')
          setDeviceReady(true)
        } else {
          setMode('kiosk')
          setDeviceReady(false)
        }
      } catch (err) {
        console.error('Kit registry auth init failed:', err)
        if (!cancelled) { setMode('kiosk'); setDeviceReady(false) }
      } finally {
        if (!cancelled) setBooting(false)
      }
    }
    init()
    return () => { cancelled = true }
  }, [])

  // ---------- Kiosk device bootstrap ---------------------------------------
  // Identical to the MaterialKiosk / Finishing bootstrap: kiosk-authenticate
  // mints an 8h JWT so every read/write runs as `authenticated`.
  const handleBootSubmit = async () => {
    if (bootPin.length < 4) { setBootError('PIN must be at least 4 digits'); return }
    setBootBusy(true)
    setBootError(null)
    try {
      // The function needs an active machine to mint the JWT but binds no
      // session to it, so any commissioned machine works as an anchor.
      // `machines` allows anon reads of active machines, so this works pre-login.
      const { data: anchor, error: anchorErr } = await supabase
        .from('machines').select('id')
        .eq('is_active', true).eq('is_commissioned', true)
        .order('display_order').limit(1)
      if (anchorErr) { setBootError(KIOSK_UNREACHABLE_MESSAGE); setBootPin(''); return } // D-ASM-71
      const anchorId = anchor?.[0]?.id
      if (!anchorId) { setBootError('No active machine available'); setBootPin(''); return }

      const { data, error } = await supabase.functions.invoke('kiosk-authenticate', {
        body: { pin: bootPin, machine_id: anchorId, device_id: deviceIdRef.current, kiosk: 'kit' }, // D-ASM-49
      })
      if (error || !data?.success) { setBootError((await kioskAuthLockedMessage(error)) || 'Invalid PIN'); setBootPin(''); return }
      if (isKioskOnly(data.operator)) { setBootError(KIOSK_ONLY_MESSAGE); setBootPin(''); return }

      const { error: sessionErr } = await supabase.auth.setSession({
        access_token: data.access_token,
        refresh_token: data.refresh_token,
      })
      if (sessionErr) {
        console.error('setSession failed:', sessionErr)
        setBootError('Authentication failed'); setBootPin(''); return
      }
      // Opaque/unused refresh_token — re-PIN at expiry. Stop auto-refresh so
      // the client never tries to use it.
      supabase.auth.stopAutoRefresh()
      setDeviceReady(true)
      setBootPin('')
    } catch (err) {
      console.error('Kiosk bootstrap error:', err)
      setBootError('Authentication failed'); setBootPin('')
    } finally {
      setBootBusy(false)
    }
  }

  useEffect(() => {
    if (mode !== 'kiosk' || deviceReady) return
    const onKey = (e) => {
      if (e.key >= '0' && e.key <= '9') { if (bootPin.length < 4) setBootPin(p => p + e.key) }
      else if (e.key === 'Backspace') setBootPin(p => p.slice(0, -1))
      else if (e.key === 'Enter') { if (bootPin.length >= 4) handleBootSubmit() }
      else if (e.key === 'Escape') setBootPin('')
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, deviceReady, bootPin])

  const handleDeviceLogout = async () => {
    await supabase.auth.signOut({ scope: 'local' })
    setDeviceReady(false)
    setBootPin('')
  }

  // ---------- Reference loads ----------------------------------------------
  const authReady = mode === 'office' ? !!profile : deviceReady

  // is_active gates ENTRY ONLY (D-KSTC-15). This is the single place in the app
  // that filters it — every history surface (search, lenses, drawers, registry
  // totals) reads all books so retired ones like BEECH stay fully visible.
  // Order follows BOOK_ORDER; retired books simply drop out of the list.
  const loadBooks = useCallback(async () => {
    setBooksLoading(true)
    try {
      const { data, error } = await supabase
        .from('kit_books')
        .select('id, code, name, category, first_lot, last_lot')
        .eq('is_active', true)
      if (error) throw error
      const ordered = [...(data || [])].sort((a, b) => {
        const ia = BOOK_ORDER.indexOf(a.code)
        const ib = BOOK_ORDER.indexOf(b.code)
        if (ia !== ib) return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib)
        return (a.code || '').localeCompare(b.code || '')
      })
      setBooks(ordered)
    } catch (err) {
      console.error('Error loading kit books:', err)
      setBooks([])
    } finally {
      setBooksLoading(false)
    }
  }, [])

  useEffect(() => { if (authReady) loadBooks() }, [authReady, loadBooks])

  // ---------- Book selection + number pre-fill ------------------------------
  // Mirrors the RPC's own math — GREATEST(max lot in book, book.last_lot) + 1 —
  // so the bench sees the number it is about to get. Advisory only: the RPC
  // recomputes it under a row lock at insert time, and its answer wins.
  const refreshAdvisory = useCallback(async (b) => {
    if (!b) { setAdvisoryNumber(null); return }
    try {
      const { data } = await supabase
        .from('kit_lots')
        .select('lot_number')
        .eq('book_id', b.id)
        .order('lot_number', { ascending: false })
        .limit(1)
      const dbMax = data?.[0]?.lot_number ?? null
      const max = Math.max(dbMax ?? 0, b.last_lot ?? 0)
      setAdvisoryNumber(max ? max + 1 : (b.first_lot ?? null))
    } catch (err) {
      console.error('Error resolving next lot number:', err)
      setAdvisoryNumber(null)
    }
  }, [])

  const selectBook = async (b) => {
    setBook(b)
    setSaveError(null)
    if (BOOKS_WITHOUT_STUD.includes(b.code)) { setStudNumber(''); setPlatemount('') }
    await refreshAdvisory(b)
  }

  // ---------- Kit name typeahead (kit_skus) --------------------------------
  useEffect(() => {
    if (skuSuppressRef.current) { skuSuppressRef.current = false; return }
    const term = sanitizeTerm(kitPartText)
    if (term.length < 2) { setSkuSuggestions([]); return }
    let cancelled = false
    const t = setTimeout(async () => {
      try {
        const { data } = await supabase
          .from('kit_skus')
          .select('id, part_number, description')
          .or(`part_number.ilike.%${term}%,description.ilike.%${term}%`)
          .eq('is_active', true)
          .order('part_number')
          .limit(8)
        if (!cancelled) { setSkuSuggestions(data || []); setSkuOpen(true) }
      } catch (err) {
        console.error('SKU typeahead failed:', err)
        if (!cancelled) setSkuSuggestions([])
      }
    }, TYPEAHEAD_DEBOUNCE)
    return () => { cancelled = true; clearTimeout(t) }
  }, [kitPartText])

  const pickSku = (sku) => {
    skuSuppressRef.current = true
    setKitPartText(sku.part_number)
    setKitSkuId(sku.id)
    // Same rule as the suggestion row: a description that only repeats the part
    // number would echo the field back at the user, so fall through to the
    // generic confirmation line instead.
    setKitSkuDesc(skuDisplay(sku).secondary ? sku.description : null)
    setSkuSuggestions([])
    setSkuOpen(false)
  }

  // ---------- Customer typeahead (kit_parties) ------------------------------
  useEffect(() => {
    if (partySuppressRef.current) { partySuppressRef.current = false; return }
    const term = sanitizeTerm(customerText)
    if (term.length < 2) { setPartySuggestions([]); return }
    let cancelled = false
    const t = setTimeout(async () => {
      try {
        const { data } = await supabase
          .from('kit_parties')
          .select('id, name, normalized_name')
          .or(`name.ilike.%${term}%,normalized_name.ilike.%${term}%`)
          .order('name')
          .limit(8)
        if (!cancelled) { setPartySuggestions(data || []); setPartyOpen(true) }
      } catch (err) {
        console.error('Party typeahead failed:', err)
        if (!cancelled) setPartySuggestions([])
      }
    }, TYPEAHEAD_DEBOUNCE)
    return () => { cancelled = true; clearTimeout(t) }
  }, [customerText])

  const pickParty = (party) => {
    partySuppressRef.current = true
    setCustomerText(party.name)
    setPartyId(party.id)
    setPartySuggestions([])
    setPartyOpen(false)
  }

  // ---------- Sales Order verification --------------------------------------
  // The kit_sales mirror is export-refreshed, so a brand-new SO legitimately
  // won't be there yet. A miss is informational and never blocks (D-KSTC-11).
  useEffect(() => {
    setSoInfo(null)
    const raw = soText.trim()
    if (!raw) { setSoChecking(false); return }
    let cancelled = false
    setSoChecking(true)
    const t = setTimeout(async () => {
      try {
        const { data: sale } = await supabase
          .from('kit_sales')
          .select('id, so_number, party_id')
          .eq('so_number', raw)
          .maybeSingle()
        if (cancelled) return
        if (!sale) { setSoInfo({ found: false }); return }
        // Party name is a separate small query — never a nested select.
        let partyName = null
        if (sale.party_id) {
          const { data: p } = await supabase
            .from('kit_parties').select('name').eq('id', sale.party_id).maybeSingle()
          partyName = p?.name || null
        }
        if (!cancelled) {
          setSoInfo({
            found: true, saleId: sale.id, so_number: sale.so_number,
            partyId: sale.party_id, partyName,
          })
        }
      } catch (err) {
        console.error('Sales order lookup failed:', err)
        if (!cancelled) setSoInfo(null)
      } finally {
        if (!cancelled) setSoChecking(false)
      }
    }, SO_DEBOUNCE)
    return () => { cancelled = true; clearTimeout(t) }
  }, [soText])

  // ---------- Customer prefill from the resolved SO -------------------------
  // Only fills an EMPTY customer field, and stays editable afterwards.
  useEffect(() => {
    if (!soInfo?.found || !soInfo.partyName) return
    if (customerText.trim()) return
    // Suppress the party typeahead so the prefill doesn't pop a suggestion list.
    partySuppressRef.current = true
    setCustomerText(soInfo.partyName)
    setPartyId(soInfo.partyId || null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [soInfo])

  // ---------- Sale-line staging --------------------------------------------
  // Bench-time version of the loader's SO link pass: when the SO resolves and
  // the kit name resolves to a SKU, and that SO has a line for that SKU, stage
  // the kit_sale_line_id onto the insert.
  useEffect(() => {
    setSaleLineId(null)
    setLineQtyInfo(null)
    const saleId = soInfo?.saleId
    if (!saleId || !kitSkuId) return
    let cancelled = false
    const run = async () => {
      try {
        const { data: lines } = await supabase
          .from('kit_sale_lines')
          .select('id, qty_ordered')
          .eq('kit_sale_id', saleId)
          .eq('kit_sku_id', kitSkuId)
          .limit(1)
        const line = lines?.[0]
        if (cancelled || !line) return
        setSaleLineId(line.id)
        // How many active kit lots already hang off this line — what the
        // Quantity field checks itself against (D-KSTC-35). A second small
        // query, never a nested select.
        const { count, error: countError } = await supabase
          .from('kit_lots')
          .select('id', { count: 'exact', head: true })
          .eq('kit_sale_line_id', line.id)
          .eq('record_status', 'active')
        // A failed count is UNKNOWN, never 0: a 0 would read as "nothing logged
        // yet" and silence the amber note (the `|| 0` class of bug).
        if (countError) console.error('Logged-lot count failed:', countError)
        if (!cancelled) {
          setLineQtyInfo({
            ordered: line.qty_ordered ?? null,
            logged: countError ? null : (count ?? 0),
          })
        }
      } catch (err) {
        console.error('Sale-line staging failed:', err)
      }
    }
    run()
    return () => { cancelled = true }
  }, [soInfo?.saleId, kitSkuId])

  // ---------- Save ----------------------------------------------------------
  const blockingReason = () => {
    if (!book) return 'Pick a kit type first.'
    return null
  }

  // Mirrors kit_assign_and_log's own checks. The RPC is the integrity boundary;
  // this exists so the operator learns about a blank field here rather than
  // after a round trip — and, in kiosk mode, before entering a PIN.
  // Stud is required only where the field is rendered (never on RV).
  const validateEntry = () => {
    const errors = {}
    if (!kitPartText.trim()) errors.kitPart = 'Required'
    if (!logDate) errors.logDate = 'Required'
    if (!customerText.trim()) errors.customer = 'Required'
    if (!soText.trim()) errors.so = 'Required'
    if (!qtyValid) errors.qty = `Enter a whole number from 1 to ${MAX_KITS_PER_ENTRY}`
    // Stud lot # is deliberately NOT required — it isn't always known at the
    // bench when the kit is logged (D-KSTC-17).
    return errors
  }

  const focusFirstInvalid = (errors) => {
    const sequence = [
      ['kitPart', kitPartRef], ['qty', qtyRef], ['logDate', logDateRef], ['customer', customerRef],
      ['so', soRef],
    ]
    for (const [key, ref] of sequence) {
      if (errors[key] && ref.current) {
        ref.current.focus({ preventScroll: true })
        ref.current.scrollIntoView({ behavior: 'smooth', block: 'center' })
        return
      }
    }
  }

  // STC_AT_ENTRY_REQUIRED is in screen order, so it doubles as the focus order —
  // the same rule the Log STC form follows.
  const focusFirstInvalidStc = (errors) => {
    for (const key of STC_AT_ENTRY_REQUIRED) {
      const el = stcRefs.current[key]
      if (errors[key] && el) {
        el.focus({ preventScroll: true })
        el.scrollIntoView({ behavior: 'smooth', block: 'center' })
        return
      }
    }
  }

  // kit_assign_and_log returns the new row's id; the lookup is a fallback for a
  // deployment still on an older signature, because without an id the slip half
  // has nothing to attach to.
  const resolveLotId = async (assigned) => {
    if (assigned?.lot_id) return assigned.lot_id
    const { data } = await supabase
      .from('kit_lots').select('id')
      .eq('book_id', book.id).eq('lot_number', assigned.lot_number)
      .maybeSingle()
    return data?.id || null
  }

  // The slip half, run only after the kit itself is safely logged. Returns a
  // verdict rather than throwing: the kit is already saved by this point and the
  // operator must be told exactly which half succeeded (D-KSTC-29).
  const recordSlip = async (lotIds, operatorId) => {
    // Every kit in the block ships with the same component lots — the rule the
    // backfill already applies when one SKU is logged twice on one SO
    // (D-KSTC-24). The RPC is idempotent, so a partial failure is repaired from
    // the Packing Slip tab without double-recording what already landed.
    let inserted = 0; let skipped = 0; let done = 0
    try {
      for (const lotId of lotIds) {
        const r = await savePackingSlipGroup({
          kitLotId: lotId,
          shipmentNumber: slipState.slip.order_number || null,
          shipDate: slipState.slip.ship_date || null,
          lines: plan.recordable,
          operatorId,
        })
        inserted += r.inserted; skipped += r.skipped; done += 1
      }
      let docError = null
      try {
        // One upload, one document row per kit (D-KSTC-35).
        await attachSlipDocumentToLots({ kitLotIds: lotIds, file: slipState.file, uploadedBy: operatorId })
      } catch (err) {
        console.error('Attaching the slip failed:', err)
        docError = err.message || 'the slip file did not attach'
      }
      return { ok: true, inserted, skipped, kits: lotIds.length, docError }
    } catch (err) {
      console.error('Recording component lots failed:', err)
      const where = lotIds.length > 1 ? ` (recorded on ${done} of ${lotIds.length} kits)` : ''
      return { ok: false, reason: (err.message || 'the component lots could not be recorded') + where }
    }
  }

  // The STC half, run after the kit is logged and independently of the slip
  // half: either can fail without touching the other, and neither may ever make
  // a saved kit look unsaved (D-KSTC-33). Returns a verdict, never throws.
  //
  // The three claim fields are taken from the entry itself — the same rule the
  // intake form applies to a linked lot (D-KSTC-34): the kit is the authority
  // on its own number, part and order, so nobody retypes them into a claim.
  const recordStcRequest = async (lotId, lotNumber) => {
    if (!lotId) return { ok: false, reason: 'the new kit lot could not be resolved' }
    try {
      const { intakeNumber } = await createStcRequest({
        ...stcForm,
        receivedDate: todayLocal(),
        channel: 'email',
        claimedKitNumber: String(lotNumber),
        claimedKitPart: kitPartText.trim(),
        claimedOrderNumber: soText.trim(),
        kitLotId: lotId,
      })
      return { ok: true, intakeNumber }
    } catch (err) {
      console.error('Creating the STC request failed after the kit was logged:', err)
      return { ok: false, reason: err.message || 'the request could not be created' }
    }
  }

  // The number is assigned server-side under a kit_books row lock, so two
  // benches saving at once can never collide and never leave a gap
  // (D-KSTC-10). Never insert into kit_lots directly from here.
  const doSave = async (createdById, createdByName) => {
    setSaving(true)
    setSaveError(null)
    try {
      // One RPC call for the whole block: kit_assign_and_log_many calls
      // kit_assign_and_log p_qty times inside one transaction under the
      // kit_books row lock, so the numbers are contiguous and the block is
      // all-or-nothing — never half a PO logged (D-KSTC-35). Quantity 1 is the
      // same call, so there is one save path.
      const { data, error } = await supabase.rpc('kit_assign_and_log_many', {
        p_book_id: book.id,
        p_log_date: logDate || null,
        p_kit_part_as_written: kitPartText.trim(),
        p_kit_sku_id: kitSkuId,
        p_customer_as_written: customerText.trim(),
        p_party_id: partyId,
        p_so_as_written: soText.trim(),
        p_kit_sale_line_id: saleLineId,
        p_stud_number: showStudFields ? studNumber.trim() : '',
        p_rec_platemount_number: showStudFields ? platemount.trim() : '',
        p_notes: notes.trim(),
        p_created_by: createdById,
        p_qty: qty,
      })
      if (error) throw error

      // One row per kit; the lowest number leads everywhere below.
      const rows = (Array.isArray(data) ? data : (data ? [data] : []))
        .filter(r => r?.lot_number)
        .sort((a, b) => a.lot_number - b.lot_number)
      const assigned = rows[0]
      if (!assigned?.lot_number) throw new Error('The registry did not return a kit number.')

      // The kit is logged. From here nothing may throw — a slip or STC problem
      // is reported beside the number, never instead of it, so the outer catch
      // (which says "could not save this entry") can never claim a saved kit
      // was lost. Order is kit → slip → STC, and each result line stands alone.
      //
      // Both optional halves hang off the new lot's id, so it is resolved once.
      const needsLot = slipState.hasFile || wantsStc
      // The ids come back with the numbers; the lookup fallback only matters
      // for a deployment still on the older single-row signature.
      let lotIds = rows.map(r => r.lot_id).filter(Boolean)
      if (needsLot && !lotIds.length) {
        try {
          const id = await resolveLotId(assigned)
          lotIds = id ? [id] : []
        } catch (err) {
          console.error('Resolving the new kit lot failed:', err)
          lotIds = []
        }
      }
      const lotId = lotIds[0] || null

      let slip = null
      if (slipState.hasFile) {
        try {
          if (!slipState.slip) {
            slip = { ok: false, reason: 'the slip could not be read' }
          } else if (plan.hold) {
            slip = { ok: false, reason: plan.hold }
          } else if (!plan.recordable.length) {
            slip = { ok: false, reason: 'no component lines were left to record' }
          } else {
            slip = lotIds.length
              ? await recordSlip(lotIds, createdById)
              : { ok: false, reason: 'the new kit lot could not be resolved' }
          }
        } catch (err) {
          console.error('Slip step failed after the kit was logged:', err)
          slip = { ok: false, reason: err.message || 'the slip step failed' }
        }
      }

      const stc = wantsStc ? await recordStcRequest(lotId, assigned.lot_number) : null

      // Whatever the RPC returned is the number on the kit. If it differs from
      // the advisory (someone else logged first) it is simply correct — shown
      // without comment.
      setSuccess({
        lotNumber: assigned.lot_number,
        // The whole block, lowest first — one chip per kit label (D-KSTC-35).
        lotNumbers: rows.map(r => r.lot_number),
        lastLotNumber: rows[rows.length - 1].lot_number,
        kits: rows.length,
        // The RPC returns the code; the friendly name is what the bench reads.
        // Both name the same book — the RPC assigned into the one we selected.
        bookName: book.name || assigned.book_code || book.code,
        bookCode: book.code || assigned.book_code || '',
        // The kit as the bench knows it: the part number typed / picked, with
        // the catalog description in brackets when there is one (D-KSTC-36).
        kitLabel: kitSkuDesc ? `${kitPartText.trim()} (${kitSkuDesc})` : kitPartText.trim(),
        who: createdByName || '',
        slip,
        stc,
      })
      return true
    } catch (err) {
      console.error('Error saving kit lot:', err)
      setSaveError(err.message || 'Could not save this entry.')
      return false
    } finally {
      setSaving(false)
    }
  }

  const handleSave = async () => {
    const reason = blockingReason()
    if (reason) { setSaveError(reason); return }

    // Validate FIRST — before the RPC in office mode, and before the PIN pad in
    // kiosk mode. An operator must never enter a PIN for a doomed save. The STC
    // block is checked in the same breath: a request that would be refused must
    // stop the save here, not after the kit already has a number.
    const errors = validateEntry()
    const stcErrors = wantsStc ? validateStcAtEntryFields(stcForm) : {}
    setFieldErrors(errors)
    setStcFieldErrors(stcErrors)
    if (Object.keys(errors).length > 0 || Object.keys(stcErrors).length > 0) {
      setSaveError(null)
      // The kit's own fields sit above the STC block, so they get the cursor first.
      if (Object.keys(errors).length > 0) focusFirstInvalid(errors)
      else focusFirstInvalidStc(stcErrors)
      return
    }

    setSaveError(null)
    if (mode === 'office') {
      await doSave(profile?.id || null, profile?.full_name || '')
    } else {
      setSavePin('')
      setSavePinError(null)
      setPinPromptOpen(true)
    }
  }

  // Kiosk-mode confirm. created_by is stamped with the PIN operator's profile
  // id — never auth.uid(), which is the device JWT's anchor operator
  // (D-RLS-DOWNTIME01 precedent).
  const handlePinConfirm = async () => {
    if (savePin.length < 4) { setSavePinError('PIN must be 4 digits'); return }
    setSaving(true)
    setSavePinError(null)
    try {
      // The PIN vault resolves the PIN on the server (D-ASM-43). A wrong or
      // locked PIN is a result ({ ok: false, message }), not an error.
      const { data, error } = await supabase.rpc('pin_resolve', { p_pin: savePin })
      if (error) throw error
      if (!data?.ok) { setSavePinError(data?.message || 'Invalid PIN'); setSavePin(''); return }
      setPinPromptOpen(false)
      setSavePin('')
      await doSave(data.profile_id, data.full_name || '')
    } catch (err) {
      console.error('PIN confirm failed:', err)
      setSavePinError('Could not verify PIN')
      setSavePin('')
    } finally {
      setSaving(false)
    }
  }

  // ---------- Reset ---------------------------------------------------------
  // ONE reset, and it is total (D-KSTC-32). The old "log another" carried the
  // kit name, book, customer and SO into the next entry beside a freshly
  // advanced number — which is exactly how the same kit gets logged twice, or a
  // second kit gets logged under the first one's customer. Nothing survives now:
  // every field, the SO echo, the slip, the STC block, and the advisory number,
  // which the next book selection refetches from the row we just wrote.
  const resetAll = () => {
    setBook(null)
    setAdvisoryNumber(null)
    setLogDate(todayLocal())
    // Only arm the suppress flag when the text actually changes — otherwise it
    // survives into the next real keystroke and swallows that search.
    if (kitPartText) skuSuppressRef.current = true
    setKitPartText(''); setKitSkuId(null); setKitSkuDesc(null); setSkuSuggestions([]); setSkuOpen(false)
    if (customerText) partySuppressRef.current = true
    setCustomerText(''); setPartyId(null); setPartySuggestions([]); setPartyOpen(false)
    setSoText(''); setSoInfo(null); setSoChecking(false); setSaleLineId(null)
    setStudNumber(''); setPlatemount(''); setNotes('')
    setQtyText(''); setQtyBad(false); setLineQtyInfo(null)
    slipState.reset()
    setStcWanted(false); setStcForm(BLANK_STC_AT_ENTRY); setStcFieldErrors({})
    stcRefs.current = {}
    setSaveError(null); setSuccess(null); setFieldErrors({})
  }

  // ---------- Feature gate --------------------------------------------------
  if (!FEATURES.KIT_STC_REGISTRY) {
    return (
      <div className="min-h-screen bg-gray-900 flex items-center justify-center p-6">
        <div className="text-center text-gray-400">
          <BookOpen size={48} className="mx-auto mb-4 text-gray-600" />
          <p className="text-lg">The Kit &amp; STC Registry is not enabled.</p>
        </div>
      </div>
    )
  }

  if (booting) {
    return (
      <div className="min-h-screen bg-gray-900 flex items-center justify-center">
        <div className="text-center">
          <Loader2 size={28} className="animate-spin text-skynet-accent mx-auto mb-3" />
          <p className="text-gray-500 font-mono text-sm">Opening the kit registry…</p>
        </div>
      </div>
    )
  }

  // ---------- Kiosk device bootstrap screen ---------------------------------
  if (mode === 'kiosk' && !deviceReady) {
    return (
      <div className="min-h-screen bg-gray-900 flex items-center justify-center p-6">
        <PinPad
          icon={<BookOpen size={40} className="mx-auto mb-3 text-skynet-accent" />}
          title="Skybolt Kit Registry"
          subtitle="Enter your PIN to open this station"
          pin={bootPin}
          error={bootError}
          busy={bootBusy}
          onDigit={(d) => { if (bootPin.length < 4) setBootPin(bootPin + d) }}
          onClear={() => setBootPin('')}
          onBackspace={() => setBootPin(bootPin.slice(0, -1))}
          onSubmit={handleBootSubmit}
        />
      </div>
    )
  }

  const NAV_ITEMS = [
    { key: 'entry', label: 'Kit Entry', icon: ClipboardList },
    // Both modes when on. Retired behind FEATURES.KIT_PACKING_SLIP (D-KSTC-38):
    // component lots now come from Fishbowl's shipment records (D-KSTC-37).
    ...(FEATURES.KIT_PACKING_SLIP ? [{ key: 'packing', label: 'Packing Slip', icon: PackageOpen }] : []),
    // Office-only: an issuance is an immutable compliance record and must
    // trace to a real authenticated user, not a shared bench device. It sits
    // between Entry and Search because logging is the office's daily work.
    ...(mode === 'office' ? [{ key: 'stc', label: 'Log STC', icon: FileCheck }] : []),
    { key: 'search', label: 'Search', icon: Search },
  ]

  return (
    <div className="min-h-screen bg-gray-900 text-white pb-24">
      <header className="sticky top-0 z-20 bg-gray-800 border-b border-gray-700">
        <div className="px-5 py-4 flex items-center justify-between gap-4">
          <div className="flex items-center gap-3 min-w-0">
            <BookOpen size={24} className="text-skynet-accent shrink-0" />
            <div className="min-w-0">
              <h1 className="font-semibold text-lg leading-tight truncate">Skybolt Kit Registry</h1>
              <p className="text-gray-400 text-xs truncate">
                {mode === 'office'
                  ? (profile?.full_name || profile?.username || 'Signed in')
                  : 'Bench station — PIN confirms each entry'}
              </p>
            </div>
          </div>
          {mode === 'kiosk' && (
            <button
              onClick={handleDeviceLogout}
              className="flex items-center gap-2 text-gray-400 hover:text-white text-sm shrink-0"
            >
              <LogOut size={16} /> Close station
            </button>
          )}
        </div>
        <nav className="px-3 pb-2 flex items-center gap-2 overflow-x-auto">
          {NAV_ITEMS.map(item => {
            const Icon = item.icon
            const active = nav === item.key
            return (
              <button
                key={item.key}
                onClick={() => setNav(item.key)}
                className={`flex items-center gap-2 px-5 py-3 rounded-lg text-sm font-medium transition-colors whitespace-nowrap ${
                  active
                    ? 'bg-skynet-accent text-white'
                    : 'text-gray-400 hover:text-white hover:bg-gray-700'
                }`}
              >
                <Icon size={18} /> {item.label}
              </button>
            )
          })}
        </nav>
      </header>

      {/* ---- Confirmation: TERMINAL (D-KSTC-32) ----
          A saved entry replaces the form outright. There is no way back to the
          fields that produced it and no second button offering one — the number
          is assigned, the record exists, and the only thing left to do is start
          a genuinely new entry. */}
      {nav === 'entry' && success && (
        <div className="p-5 max-w-3xl mx-auto">
          <div className="bg-green-900/30 border border-green-700 rounded-xl p-6">
            <div className="flex items-start gap-3">
              <CheckCircle size={22} className="text-green-400 shrink-0 mt-1" />
              <div className="min-w-0 flex-1">
                {/* The assigned number is the authoritative moment — rendered
                    bare and huge so it can be copied straight onto the kit
                    label. */}
                <p className="font-mono font-bold text-green-200 text-6xl leading-none tracking-tight">
                  {success.kits > 1 ? `${success.lotNumber} – ${success.lastLotNumber}` : success.lotNumber}
                </p>
                <p className="text-green-300/90 text-sm mt-3">
                  <span className="font-mono">
                    {success.bookCode ? `${success.bookCode} ` : ''}{success.lotNumber}
                    {success.kits > 1 ? ` – ${success.lastLotNumber}` : ''}
                  </span>
                  {success.kits > 1 ? ` · ${success.kits} kits` : ''}
                  {success.kitLabel ? ` — ${success.kitLabel}` : ''}
                  {success.who ? ` · logged by ${success.who}` : ''}
                </p>
                {/* One chip per kit, so the operator can tick each label off
                    against the screen (D-KSTC-35). */}
                {success.kits > 1 && (
                  <div className="mt-3 flex flex-wrap gap-2">
                    {success.lotNumbers.map(n => (
                      <span key={n} className="font-mono text-green-200 text-lg px-3 py-1 rounded-lg bg-green-900/50 border border-green-700">
                        {n}
                      </span>
                    ))}
                  </div>
                )}

                {/* The kit number is the headline whatever happened to the
                    paperwork riding with it. Each optional half reports its own
                    fate UNDER it, never in place of it — the operator must never
                    be left unsure the kit saved (D-KSTC-29 / D-KSTC-33). */}
                {success.slip?.ok && (
                  <p className="text-green-300/80 text-sm mt-1.5">
                    {success.slip.inserted} component lot{success.slip.inserted === 1 ? '' : 's'} recorded
                    {success.slip.kits > 1 ? ` across ${success.slip.kits} kits` : ''}
                    {success.slip.skipped ? ` (${success.slip.skipped} already on file)` : ''}
                    {success.slip.docError
                      ? ` — but ${success.slip.docError}; re-attach it from the Packing Slip tab`
                      : ''}
                  </p>
                )}
                {success.slip && !success.slip.ok && (
                  <p className="text-amber-300 text-sm mt-1.5">
                    Kit saved. Slip not recorded ({success.slip.reason}) — use the Packing Slip
                    tab to attach it.
                  </p>
                )}

                {success.stc?.ok && (
                  <p className="text-green-300/80 text-sm mt-1.5">
                    STC request #{success.stc.intakeNumber} opened · matched to this kit.
                  </p>
                )}
                {success.stc && !success.stc.ok && (
                  <p className="text-amber-300 text-sm mt-1.5">
                    Kit saved. STC request not created ({success.stc.reason}) — use Log STC.
                  </p>
                )}

                <button
                  onClick={resetAll}
                  className="mt-6 flex items-center gap-2 px-5 py-3 rounded-xl bg-green-700 hover:bg-green-600 text-white text-base font-semibold"
                >
                  <Plus size={18} /> Add new entry
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {nav === 'entry' && !success && (
        <div className="p-5 max-w-3xl mx-auto">
          {/* ---- Book ---- */}
          <Field label="Book">
            {booksLoading ? (
              <div className="flex items-center gap-2 text-gray-400 text-sm"><Loader2 size={16} className="animate-spin" /> Loading books…</div>
            ) : (
              <div className={`grid grid-cols-1 gap-3 ${books.length <= 3 ? 'sm:grid-cols-3' : 'sm:grid-cols-4'}`}>
                {/* Column count follows the number of active books rather than
                    assuming four — retiring one must not leave a hole. */}
                {books.map(b => (
                  <button
                    key={b.id}
                    onClick={() => selectBook(b)}
                    className={`min-h-[4.25rem] px-3 py-3 rounded-xl border text-left transition-colors ${
                      book?.id === b.id
                        ? 'bg-skynet-accent/20 border-skynet-accent'
                        : 'bg-gray-800 border-gray-700 hover:bg-gray-700 hover:border-gray-600'
                    }`}
                  >
                    {/* Friendly category name leads; the code stays visible so the
                        button connects to the "SK203 100075" lot convention. */}
                    <span className="block font-semibold text-base text-white leading-tight">{b.name}</span>
                    <span className="block text-gray-400 text-[11px] font-mono leading-tight mt-0.5">{b.code}</span>
                  </button>
                ))}
              </div>
            )}
          </Field>

          {book && (
            <>
              {/* ---- Kit name ---- */}
              <Field label="Kit Name" required error={fieldErrors.kitPart}>
                <div className="relative">
                  <input
                    ref={kitPartRef}
                    aria-required="true"
                    value={kitPartText}
                    onChange={e => {
                      setKitPartText(e.target.value)
                      setKitSkuId(null)
                      setKitSkuDesc(null)
                      clearFieldError('kitPart')
                    }}
                    onFocus={() => { if (skuSuggestions.length) setSkuOpen(true) }}
                    placeholder="What kit is this?"
                    className={`w-full px-4 py-3.5 bg-gray-800 border rounded-lg text-white text-base placeholder-gray-500 focus:border-skynet-accent focus:outline-none ${fieldErrors.kitPart ? INVALID_BORDER : VALID_BORDER}`}
                  />
                  {skuOpen && skuSuggestions.length > 0 && (
                    <Suggestions onDismiss={() => setSkuOpen(false)}>
                      {skuSuggestions.map(s => {
                        // Part number leads — it is what the bench types and
                        // the only unique line (D-KSTC-36); the description
                        // sits underneath, and is absent when it adds nothing.
                        const { primary, secondary } = skuDisplay(s)
                        return (
                          <button
                            key={s.id}
                            onClick={() => pickSku(s)}
                            className="w-full text-left px-4 py-3 hover:bg-gray-700 border-b border-gray-700 last:border-0"
                          >
                            <span className="block text-white font-mono font-semibold">{primary}</span>
                            {secondary && (
                              <span className="block text-gray-400 text-xs truncate">{secondary}</span>
                            )}
                          </button>
                        )
                      })}
                    </Suggestions>
                  )}
                </div>
                {kitSkuId
                  ? <p className="text-gray-400 text-sm mt-2">{kitSkuDesc || 'Matched to the SKU catalog.'}</p>
                  : kitPartText.trim()
                    ? <UnmatchedTag />
                    : null}
              </Field>

              {/* ---- Quantity — how many of THIS kit (D-KSTC-35) ----
                  A PO for ten of the same kit is one entry: SkyNet assigns a
                  contiguous block of numbers in one save. Everything else on
                  the form applies to every kit in the block. */}
              <Field label="Quantity" required error={fieldErrors.qty}>
                <input
                  ref={qtyRef}
                  aria-required="true"
                  type="number"
                  inputMode="numeric"
                  min={1}
                  max={MAX_KITS_PER_ENTRY}
                  step={1}
                  value={qtyText}
                  placeholder="1"
                  onFocus={e => e.target.select()}
                  // onInput as well as onChange: React skips onChange when the
                  // sanitized value stays blank, so "e" on a fresh field never
                  // reached the check. onInput fires on every keystroke.
                  onInput={e => setQtyBad(!!e.target.validity?.badInput)}
                  onChange={e => {
                    setQtyText(e.target.value)
                    setQtyBad(!!e.target.validity?.badInput)
                    clearFieldError('qty')
                  }}
                  className={`w-32 px-4 py-3.5 bg-gray-800 border rounded-lg text-white text-base placeholder-gray-500 focus:border-skynet-accent focus:outline-none ${fieldErrors.qty ? INVALID_BORDER : VALID_BORDER}`}
                />
                {multi && (
                  <p className="text-gray-400 text-sm mt-2">
                    {qty} kits of the same part — one entry, {qty} consecutive kit numbers, one save.
                  </p>
                )}
                {/* The SO line's own quantity, read back so a mis-key is caught
                    at the bench. Informational only — the mirror lags new SOs
                    and a stock build has no line, so this never blocks. */}
                {lineQtyInfo && (
                  qtyValid && lineQtyInfo.ordered != null && lineQtyInfo.logged != null
                    && qty + lineQtyInfo.logged > lineQtyInfo.ordered
                    ? (
                      <p className="text-amber-300 text-sm mt-2">
                        SO line ordered {lineQtyInfo.ordered} and {lineQtyInfo.logged} already logged —
                        this entry would make {qty + lineQtyInfo.logged}. Check the quantity before saving.
                      </p>
                    ) : (
                      <p className="text-gray-500 text-sm mt-2">
                        SO line: {lineQtyInfo.ordered ?? '—'} ordered · {lineQtyInfo.logged ?? '—'} already logged
                      </p>
                    )
                )}
              </Field>

              {/* ---- Kit # — display only; SkyNet assigns it (D-KSTC-10).
                  A block shows its range; the RPC's answer still wins. ---- */}
              <Field label={multi ? 'Kit #s' : 'Kit #'}>
                <p className="font-mono font-bold text-white text-5xl leading-none tracking-tight">
                  {advisoryNumber == null
                    ? '—'
                    : multi ? `${advisoryNumber} – ${advisoryNumber + qty - 1}` : advisoryNumber}
                </p>
              </Field>

              {/* ---- Log date ---- */}
              <Field label="Log date" required error={fieldErrors.logDate}>
                <input
                  ref={logDateRef}
                  aria-required="true"
                  type="date"
                  value={logDate}
                  onChange={e => { setLogDate(e.target.value); clearFieldError('logDate') }}
                  style={{ colorScheme: 'dark' }}
                  className={`w-full px-4 py-3.5 bg-gray-800 border rounded-lg text-white text-base focus:border-skynet-accent focus:outline-none ${fieldErrors.logDate ? INVALID_BORDER : VALID_BORDER}`}
                />
              </Field>

              {/* ---- Customer ---- */}
              <Field label="Customer" required error={fieldErrors.customer}>
                <div className="relative">
                  <input
                    ref={customerRef}
                    aria-required="true"
                    value={customerText}
                    onChange={e => { setCustomerText(e.target.value); setPartyId(null); clearFieldError('customer') }}
                    onFocus={() => { if (partySuggestions.length) setPartyOpen(true) }}
                    placeholder="Customer Name"
                    className={`w-full px-4 py-3.5 bg-gray-800 border rounded-lg text-white text-base placeholder-gray-500 focus:border-skynet-accent focus:outline-none ${fieldErrors.customer ? INVALID_BORDER : VALID_BORDER}`}
                  />
                  {partyOpen && partySuggestions.length > 0 && (
                    <Suggestions onDismiss={() => setPartyOpen(false)}>
                      {partySuggestions.map(p => (
                        <button
                          key={p.id}
                          onClick={() => pickParty(p)}
                          className="w-full text-left px-4 py-3 hover:bg-gray-700 border-b border-gray-700 last:border-0"
                        >
                          <span className="block text-white">{p.name}</span>
                        </button>
                      ))}
                    </Suggestions>
                  )}
                </div>
                {!partyId && customerText.trim() && <UnmatchedTag />}
              </Field>

              {/* ---- Sales order ---- */}
              <Field label="Sales Order #" required error={fieldErrors.so}>
                <input
                  ref={soRef}
                  aria-required="true"
                  value={soText}
                  onChange={e => { setSoText(e.target.value); clearFieldError('so') }}
                  placeholder="e.g. 11356"
                  className={`w-full px-4 py-3.5 bg-gray-800 border rounded-lg text-white text-base placeholder-gray-500 focus:border-skynet-accent focus:outline-none ${fieldErrors.so ? INVALID_BORDER : VALID_BORDER}`}
                />
                {soChecking && (
                  <p className="text-gray-500 text-sm mt-2 flex items-center gap-2">
                    <Loader2 size={14} className="animate-spin" /> Checking Fishbowl…
                  </p>
                )}
                {!soChecking && soInfo?.found && (
                  <p className="text-green-400 text-sm mt-2">
                    ✓ {soInfo.partyName || 'Unknown customer'} — SO {soInfo.so_number}
                  </p>
                )}
                {!soChecking && soInfo && !soInfo.found && (
                  <p className="text-gray-500 text-sm mt-2">
                    Not in the last Fishbowl sync — will auto-link on next refresh.
                  </p>
                )}
                {saleLineId && (
                  <p className="text-gray-400 text-xs mt-1">Sale line matched — it will be linked to this kit.</p>
                )}
              </Field>

              {/* ---- Stud / receptacle lot numbers ---- */}
              {showStudFields && (
                <div className="grid sm:grid-cols-2 gap-4">
                  {/* Rendered for SK203/TRIM only, but never required — the stud
                      lot isn't always known when the kit is logged (D-KSTC-17). */}
                  <Field label="Stud Lot #" optional>
                    <input
                      value={studNumber}
                      onChange={e => setStudNumber(e.target.value)}
                      className="w-full px-4 py-3.5 bg-gray-800 border border-gray-700 rounded-lg text-white text-base focus:border-skynet-accent focus:outline-none"
                    />
                  </Field>
                  <Field label="Receptacle / Platemount Lot #" optional>
                    <input
                      value={platemount}
                      onChange={e => setPlatemount(e.target.value)}
                      className="w-full px-4 py-3.5 bg-gray-800 border border-gray-700 rounded-lg text-white text-base focus:border-skynet-accent focus:outline-none"
                    />
                  </Field>
                </div>
              )}

              {/* ---- Notes ---- */}
              <Field label="Notes" optional>
                <textarea
                  value={notes}
                  onChange={e => setNotes(e.target.value)}
                  rows={2}
                  placeholder="Anything worth remembering about this kit"
                  className="w-full px-4 py-3 bg-gray-800 border border-gray-700 rounded-lg text-white text-base placeholder-gray-500 focus:border-skynet-accent focus:outline-none resize-none"
                />
              </Field>

              {/* ---- Packing slip (optional) -- retired, D-KSTC-38 ---- */}
              {FEATURES.KIT_PACKING_SLIP && (
                <Field label="Packing Slip" optional>
                  <KitEntrySlipSection
                    slipState={slipState}
                    plan={plan}
                    soText={soText}
                    kitPartText={kitPartText}
                  />
                </Field>
              )}

              {/* ---- Customer requested STC — OFFICE ONLY (D-KSTC-33) ----
                  Hidden entirely at the bench, not merely disabled: an intake is
                  a compliance record that must trace to a real authenticated
                  user, and a shared device's JWT cannot satisfy that. */}
              {mode === 'office' && (
                <div className="mb-5">
                  <label className="flex items-start gap-3 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={wantsStc}
                      disabled={multi}
                      onChange={e => {
                        const on = e.target.checked
                        setStcWanted(on)
                        if (on) {
                          // Pre-filled from the Customer field and editable from
                          // there — the requester is usually, but not always,
                          // the company the kit was sold to.
                          setStcForm(prev => (prev.requesterCompany.trim()
                            ? prev
                            : { ...prev, requesterCompany: customerText.trim() }))
                        } else {
                          setStcFieldErrors({})
                        }
                      }}
                      className="mt-0.5 h-5 w-5 shrink-0 rounded border-gray-600 bg-gray-800 text-skynet-accent focus:ring-skynet-accent"
                    />
                    <span className="min-w-0">
                      <span className="block text-gray-200 text-sm font-medium">
                        Customer requested STC with this kit
                      </span>
                      <span className="block text-gray-500 text-xs mt-0.5">
                        {multi
                          ? 'Single-kit entries only — a request names one aircraft. Log STC requests per kit from Log STC after saving.'
                          : 'Opens the STC request against this kit as it is logged — born matched, so it never joins the resolution backlog.'}
                      </span>
                    </span>
                  </label>

                  {wantsStc && (
                    <div className="mt-4 rounded-xl border border-gray-700 bg-gray-800/60 p-4">
                      {/* The same derive-don't-ask rule the intake form applies to
                          a linked lot (D-KSTC-34) — stated up front so nobody
                          hunts for fields that are answered already. */}
                      <p className="text-gray-400 text-xs mb-4">
                        Taken from this entry — not asked again: kit&nbsp;
                        <span className="font-mono text-gray-300">{advisoryNumber ?? '—'}</span>
                        {kitPartText.trim() ? <> · <span className="font-mono text-gray-300">{kitPartText.trim()}</span></> : null}
                        {soText.trim() ? <> · SO <span className="font-mono text-gray-300">{soText.trim()}</span></> : null}
                        {' '}· received today
                      </p>

                      <div className="grid sm:grid-cols-2 gap-4">
                        <Field label="Requester name" required error={stcFieldErrors.requesterName}>
                          <input
                            ref={el => { stcRefs.current.requesterName = el }}
                            aria-required="true"
                            value={stcForm.requesterName}
                            onChange={e => setStcField('requesterName', e.target.value)}
                            className={stcInputClass(stcFieldErrors.requesterName)}
                          />
                        </Field>
                        <Field label="Email" optional>
                          <input
                            value={stcForm.requesterEmail}
                            onChange={e => setStcField('requesterEmail', e.target.value)}
                            className={stcInputClass()}
                          />
                        </Field>
                      </div>

                      <Field label="Company" required error={stcFieldErrors.requesterCompany}>
                        <input
                          ref={el => { stcRefs.current.requesterCompany = el }}
                          aria-required="true"
                          value={stcForm.requesterCompany}
                          onChange={e => setStcField('requesterCompany', e.target.value)}
                          className={stcInputClass(stcFieldErrors.requesterCompany)}
                        />
                      </Field>

                      <div className="grid sm:grid-cols-2 gap-4">
                        <Field label="Aircraft serial" required error={stcFieldErrors.claimedAircraftSerial}>
                          <input
                            ref={el => { stcRefs.current.claimedAircraftSerial = el }}
                            aria-required="true"
                            value={stcForm.claimedAircraftSerial}
                            onChange={e => setStcField('claimedAircraftSerial', e.target.value)}
                            className={stcInputClass(stcFieldErrors.claimedAircraftSerial)}
                          />
                        </Field>
                        <Field label="Registration" required error={stcFieldErrors.claimedRegistration}>
                          <input
                            ref={el => { stcRefs.current.claimedRegistration = el }}
                            aria-required="true"
                            value={stcForm.claimedRegistration}
                            onChange={e => setStcField('claimedRegistration', e.target.value)}
                            className={stcInputClass(stcFieldErrors.claimedRegistration)}
                          />
                        </Field>
                      </div>

                      <Field label="Purchased from" optional>
                        <input
                          value={stcForm.purchasedFrom}
                          onChange={e => setStcField('purchasedFrom', e.target.value)}
                          className={stcInputClass()}
                        />
                      </Field>

                      <div className="mb-0">
                        <Field label="Request notes" optional>
                          <textarea
                            value={stcForm.notes}
                            onChange={e => setStcField('notes', e.target.value)}
                            rows={2}
                            placeholder="What the customer asked for, in their words"
                            className={`${stcInputClass()} resize-none`}
                          />
                        </Field>
                      </div>

                      <p className="text-gray-500 text-xs">
                        Saved exactly as the customer wrote it — serials and registrations are
                        claims, not facts, and are never reformatted or checked here.
                      </p>
                    </div>
                  )}
                </div>
              )}

              <p className="text-gray-500 text-xs mb-3">
                <span className="text-red-400">*</span> required
              </p>

              {/* Belt and suspenders: the RPC enforces the same rules, so if one
                  ever reaches here (stale tab, direct edit) show its own message
                  rather than a raw error dump. */}
              {saveError && (
                <p className="text-red-400 text-sm mb-3">{saveError}</p>
              )}

              <div className="flex flex-wrap gap-3 pt-1">
                <button
                  onClick={handleSave}
                  disabled={saving || !!blockingReason() || slipBusy}
                  className="flex-1 min-w-[14rem] h-14 rounded-xl bg-skynet-accent hover:bg-blue-600 disabled:bg-gray-700 disabled:text-gray-500 text-white text-base font-semibold flex items-center justify-center gap-2 transition-colors"
                >
                  {saving || slipBusy ? <Loader2 size={20} className="animate-spin" /> : <CheckCircle size={20} />}
                  {slipBusy
                    ? 'Reading slip…'
                    : (mode === 'kiosk' ? 'Save — confirm with PIN' : 'Save entry') + (multi ? ` (${qty} kits)` : '')}
                </button>
                <button
                  onClick={resetAll}
                  className="h-14 px-6 rounded-xl bg-gray-800 hover:bg-gray-700 border border-gray-700 text-gray-300 text-base font-medium"
                >
                  New entry
                </button>
              </div>
            </>
          )}
        </div>
      )}

      {/* Both modes. Writes go through kit_record_component_lots, which takes
          the operator id the same way kit_assign_and_log does — PIN at the
          bench, session user in the office. */}
      {nav === 'packing' && FEATURES.KIT_PACKING_SLIP && <PackingSlipTab mode={mode} profile={profile} />}

      {/* Read-only in both modes — RLS already gates writes, and the Search tab
          issues none. Kiosk mode gets the same view as the office. */}
      {nav === 'search' && <KitSearch />}

      {/* Office-only: the nav entry doesn't exist in kiosk mode, and this guard
          means a stale `nav` value can't render it either. */}
      {nav === 'stc' && mode === 'office' && <StcTab profile={profile} />}

      {/* ---- Kiosk PIN confirm ---- */}
      {pinPromptOpen && (
        <div className="fixed inset-0 bg-black/70 flex items-center justify-center p-6 z-50">
          <div className="w-full max-w-sm">
            <PinPad
              icon={<ClipboardList size={40} className="mx-auto mb-3 text-skynet-accent" />}
              title={multi ? `Log ${book?.code || ''} kits ×${qty}` : `Log ${book?.code || ''} kit`}
              subtitle="Enter your PIN to sign this entry"
              pin={savePin}
              error={savePinError}
              busy={saving}
              buttonLabel="Confirm & log"
              onDigit={(d) => { if (savePin.length < 4) setSavePin(savePin + d) }}
              onClear={() => setSavePin('')}
              onBackspace={() => setSavePin(savePin.slice(0, -1))}
              onSubmit={handlePinConfirm}
            />
            <button
              onClick={() => { setPinPromptOpen(false); setSavePin(''); setSavePinError(null) }}
              className="w-full mt-3 h-12 rounded-lg bg-gray-800 hover:bg-gray-700 text-gray-300 text-sm font-medium"
            >
              Cancel
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

// ---------- Small presentational helpers ------------------------------------

// One marking convention for the whole form: a red asterisk means the save will
// be refused without it (the RPC enforces the same rules), "(optional)" means it
// genuinely can be left blank. A required field never says "Optional" anywhere.
function Field({ label, required, optional, error, children }) {
  return (
    <div className="mb-5">
      <label className="block text-gray-400 text-sm font-medium mb-2">
        {label}
        {required && <span className="text-red-400 ml-1" aria-hidden="true">*</span>}
        {optional && <span className="text-gray-500 font-normal ml-1">(optional)</span>}
      </label>
      {children}
      {error && <p className="text-red-400 text-sm mt-1.5">{error}</p>}
    </div>
  )
}

// Border treatment for an input that failed validation.
const INVALID_BORDER = 'border-red-500'
const VALID_BORDER = 'border-gray-700'

// The STC block sits inside a card rather than on the page, so its inputs are
// the compact variant — matching StcRequestFields, which is what the operator
// sees for the same fields over on the Log STC tab.
function stcInputClass(error) {
  return `w-full px-3 py-2.5 bg-gray-900 border rounded-lg text-white text-sm placeholder-gray-500 focus:border-skynet-accent focus:outline-none ${
    error ? INVALID_BORDER : VALID_BORDER
  }`
}

function Suggestions({ children, onDismiss }) {
  return (
    <>
      {/* Click-away sits above the sticky header (z-20) so a tap anywhere
          dismisses; the list itself sits above the click-away. */}
      <div className="fixed inset-0 z-30" onClick={onDismiss} />
      <div className="absolute left-0 right-0 top-full mt-1 z-40 bg-gray-800 border border-gray-600 rounded-lg shadow-xl max-h-72 overflow-y-auto">
        {children}
      </div>
    </>
  )
}

function UnmatchedTag() {
  return (
    <span className="inline-block mt-2 text-[11px] px-2 py-0.5 rounded bg-gray-700 text-gray-300">
      unmatched — office will resolve
    </span>
  )
}
