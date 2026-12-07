// skynet.mjs — Supabase side of the bridge. Signs in as the `integration` profile with the anon key
// (no service-role key anywhere on the plant network) and calls the fb_* RPCs.
import { createClient } from '@supabase/supabase-js'
import { mkdirSync, appendFileSync } from 'node:fs'
import { resolve } from 'node:path'

export function makeLogger(logDir) {
  mkdirSync(logDir, { recursive: true })
  const line = (level, msg) => {
    const now = new Date()
    const text = `${now.toISOString()} ${level.padEnd(5)} ${msg}`
    process.stdout.write(text + '\n')
    try {
      appendFileSync(resolve(logDir, `bridge-${now.toISOString().slice(0, 10)}.log`), text + '\n')
    } catch { /* logging must never take the bridge down */ }
  }
  return {
    info: (m) => line('INFO', m),
    warn: (m) => line('WARN', m),
    error: (m) => line('ERROR', m),
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export class SkyNet {
  constructor(cfg, log) {
    this.cfg = cfg
    this.log = log
    this.client = createClient(cfg.url, cfg.anonKey, {
      auth: { persistSession: false, autoRefreshToken: true, detectSessionInUrl: false },
    })
    this.signedIn = false
  }

  async signIn() {
    const { error } = await this.client.auth.signInWithPassword({ email: this.cfg.email, password: this.cfg.password })
    if (error) throw new Error(`Supabase sign-in failed: ${error.message}`)
    this.signedIn = true
    this.log.info('supabase sign-in ok')
  }

  async ensureSignedIn() {
    if (!this.signedIn) await this.signIn()
  }

  // Calls an RPC with up to 3 attempts. A JWT/auth error forces a fresh sign-in before the retry.
  async rpc(name, args) {
    await this.ensureSignedIn()
    let lastErr
    for (let attempt = 1; attempt <= 3; attempt++) {
      const { data, error } = await this.client.rpc(name, args)
      if (!error) return data
      lastErr = error
      const msg = `${error.code || ''} ${error.message || ''}`
      if (/JWT|expired|401|PGRST301/i.test(msg)) {
        this.signedIn = false
        await this.signIn()
      } else if (/42501|Not authorized/i.test(msg)) {
        throw new Error(`rpc ${name} rejected: ${msg}`) // permission problems do not heal by retrying
      } else if (/PGRST202|Could not find the function/i.test(msg)) {
        throw new Error(`rpc ${name} missing: ${msg}`) // D-FB-53: a function SkyNet does not have yet is not a transient fault
      }
      this.log.warn(`rpc ${name} attempt ${attempt} failed: ${msg}`)
      await sleep(1000 * attempt)
    }
    throw new Error(`rpc ${name} failed after 3 attempts: ${lastErr?.message || lastErr}`)
  }

  ingest(payload) { return this.rpc('fb_ingest_delta', { p_payload: payload }) }

  heartbeat(state) { return this.rpc('fb_heartbeat', { p_state: state }) }

  setCursor(rev) { return this.rpc('fb_set_cursor', { p_rev: rev }) }

  getCursor() { return this.rpc('fb_get_cursor', {}) }

  linkExistingCOs() { return this.rpc('fb_link_existing_cos', {}) }

  upsertUsers(rows) { return this.rpc('fb_upsert_users', { p_rows: rows }) }

  upsertInventory(rows) { return this.rpc('fb_upsert_inventory', { p_rows: rows }) }

  // Bridge v1.3 pricing mirrors (D-PRICE-26). Each RPC stamps its own fb_sync_state.last_*_at.
  upsertCustomers(rows) { return this.rpc('fb_upsert_customers', { p_rows: rows }) }

  upsertProducts(rows) { return this.rpc('fb_upsert_products', { p_rows: rows }) }

  upsertSoHistory(rows, cursor = null) { return this.rpc('fb_upsert_so_history', { p_rows: rows, p_cursor: cursor }) }

  // D-PRICE-47. Unlike the three above, this RPC stamps no fb_sync_state clock — there is no
  // last_part_costs_at column — so the poller rides the products nightly slot instead (see index.mjs).
  upsertPartCosts(rows) { return this.rpc('fb_upsert_part_costs', { p_rows: rows }) }

  // D-FB-52 (bridge 1.8) nightly valuation mirror. fb_upsert_part_valuation stamps fb_sync_state.last_valuation_at;
  // fb_finish_part_valuation retires rows that were not in tonight's read, with a cutoff taken from the DB clock.
  upsertPartValuation(rows) { return this.rpc('fb_upsert_part_valuation', { p_rows: rows }) }

  finishPartValuation() { return this.rpc('fb_finish_part_valuation', {}) }

  // D-FB-54 (bridge 1.9) shipments poller. fb_upsert_shipment_lots upserts on (fb_shipitem_id, lot_number) and
  // stamps fb_sync_state.last_shipments_at; kit_attach_fb_shipment_lots attaches every Shipped kit-member lot to
  // the kit lots logged on that SO (D-KSTC-37) — dry run (self-rolling-back) unless p_dry_run is false.
  upsertShipmentLots(rows) { return this.rpc('fb_upsert_shipment_lots', { p_rows: rows }) }

  attachShipmentLots(dryRun = false) { return this.rpc('kit_attach_fb_shipment_lots', { p_dry_run: dryRun }) }
  // D-FB-55 (bridge 1.10) purchasing mirror. One call carries whole POs (header, every line, every received receipt
  // with its lot) so the RPC can mark lines and receipts that left Fishbowl; it stamps fb_sync_state.last_purchasing_at
  // and returns { orders, lines, receipts, removed_lines, removed_receipts }.
  upsertPurchasing(orders, lines, receipts) {
    return this.rpc('fb_upsert_purchasing', { p_orders: orders, p_lines: lines, p_receipts: receipts })
  }

  // D-FB-53. Month-end valuation snapshot (S13 Batch C). The RPC decides whether one is due and returns either
  // { skipped: true, reason } or { id, kind, period_end, product_value, raw_value }. Until Batch C is applied
  // PostgREST answers PGRST202, which rpc() turns into a single immediate throw for the caller to log.
  takeInventorySnapshot() { return this.rpc('inventory_snapshot_take', {}) }

  // D-PRICE-49. Pushes the book's kit prices to the public skybolt-kits site. This is what makes
  // Oct 1 work without anyone present: the book flips by date at midnight and the nightly cycle
  // publishes it. The bridge signs in as the integration profile, which the function accepts.
  async syncKitsSite(triggeredBy = 'nightly') {
    await this.ensureSignedIn()
    const { data, error } = await this.client.functions.invoke('sync-kits', {
      body: { dry_run: false, triggered_by: triggeredBy },
    })
    if (error) throw new Error(`sync-kits failed: ${error.message}`)
    if (data?.error) throw new Error(`sync-kits failed: ${data.error}`)
    return data
  }

  // D-PRICE-53 mirrors (full snapshots; each RPC stamps its own fb_sync_state clock).
  upsertPricingRules(rows) { return this.rpc('fb_upsert_pricing_rules', { p_rows: rows }) }

  upsertProductTree(nodes, members) { return this.rpc('fb_upsert_product_tree', { p_nodes: nodes, p_members: members }) }

  // D-PRICE-53 push queue. pushNext claims the oldest queued command (null when there is none or one is
  // already running); pushFinish records the outcome; pushAuto queues prices/rules when the book in effect changed.
  pushNext(host) { return this.rpc('fb_push_next', { p_host: host }) }

  pushFinish(id, ok, result = null, error = null) { return this.rpc('fb_push_finish', { p_id: id, p_ok: ok, p_result: result, p_error: error }) }

  pushAuto() { return this.rpc('fb_push_auto', { p_as_of: new Date().toISOString().slice(0, 10) }) }

  // Bridge 1.11 (D-ASM-23 / D-FB-58). Every family's upsert RPC stamps its own fb_sync_state clock and clears its
  // own family_errors key; the audit-tailed ones advance their cursor to p_rev_to with GREATEST, so a NULL rev_to
  // (every chunk but a window's last) never moves it.
  familyCursors() { return this.rpc('fb_get_family_cursors', {}) }

  familyError(family, message) { return this.rpc('fb_family_error', { p_family: family, p_message: message }) }

  // D-FB-61 (A1b migration): removes the family's family_errors entry; a no-op when there is none.
  familyOk(family) { return this.rpc('fb_family_ok', { p_family: family }) }

  upsertPickItems(rows, removedIds = null, revTo = null) {
    return this.rpc('fb_upsert_pick_items', { p_rows: rows, p_removed_ids: removedIds, p_rev_to: revTo })
  }

  upsertShipments(ships, cartons, items, revTo = null) {
    return this.rpc('fb_upsert_shipments', { p_ships: ships, p_cartons: cartons, p_items: items, p_rev_to: revTo })
  }

  // Bridge 1.12 (S17 D1c, D-ASM-57): an MO the bridge deleted (mo_cancel) is marked removed and loses its WO rows.
  markMosRemoved(moIds) { return this.rpc('fb_mark_mos_removed', { p_mo_ids: moIds }) }

  upsertManufactureOrders(mos, moItems, wos, woItems, consumed, revTo = null) {
    return this.rpc('fb_upsert_manufacture_orders', {
      p_mos: mos, p_mo_items: moItems, p_wos: wos, p_wo_items: woItems, p_consumed: consumed, p_rev_to: revTo,
    })
  }

  upsertBoms(boms, items, instructions, revTo = null, sweep = false) {
    return this.rpc('fb_upsert_boms', { p_boms: boms, p_items: items, p_instructions: instructions, p_rev_to: revTo, p_sweep: sweep })
  }

  upsertTags(rows, removedIds = null, sweep = false) {
    return this.rpc('fb_upsert_tags', { p_rows: rows, p_removed_ids: removedIds, p_sweep: sweep })
  }

  upsertPostings(postings, items) { return this.rpc('fb_upsert_postings', { p_postings: postings, p_items: items }) }

  // Paged read of one table, ordered on its primary key (PostgREST caps a request at 1000 rows; see openPartIds).
  async pagedRows(table, columns, orderBy, filter = (b) => b) {
    await this.ensureSignedIn()
    const out = []
    const page = 1000
    for (let from = 0; ; from += page) {
      const { data, error } = await filter(this.client.from(table).select(columns)).order(orderBy).range(from, from + page - 1)
      if (error) throw new Error(`${table} read failed: ${error.message}`)
      out.push(...(data || []))
      if (!data || data.length < page) break
    }
    return out
  }

  // The mirror's live pick items of a set of picks: what the fetch did not return is sent as removed.
  async openPickItemIds(pickIds) {
    if (!pickIds || pickIds.length === 0) return []
    const rows = await this.pagedRows('fb_pick_items', 'fb_pickitem_id', 'fb_pickitem_id',
      (b) => b.in('fb_pick_id', pickIds).is('removed_at', null))
    return rows.map((r) => Number(r.fb_pickitem_id))
  }

  // Every live mirrored tag with its part: the tag sweep marks the in-scope ones Fishbowl no longer has.
  openTags() {
    return this.pagedRows('fb_tags', 'fb_tag_id, fb_part_id', 'fb_tag_id', (b) => b.is('removed_at', null))
  }

  // Bridge 1.14 (S17 D3a, D-ASM-65): the part numbers SkyNet added (or meant to add) to Fishbowl at clearance in the
  // last `days` days — the tag mirror's scope takes them too. fb_clearance_adds is SELECT-able by authenticated.
  async clearanceAddPartNums(days = 90) {
    const since = new Date(Date.now() - days * 86400000).toISOString()
    const rows = await this.pagedRows('fb_clearance_adds', 'id, part_number', 'id', (b) => b.gte('created_at', since))
    return [...new Set(rows.map((r) => String(r.part_number ?? '').trim()).filter(Boolean))]
  }

  // The pricing pollers' own clocks, read once at start-up. fb_sync_state is SELECT-able by authenticated.
  async pricingState() {
    await this.ensureSignedIn()
    const { data, error } = await this.client
      .from('fb_sync_state')
      .select('last_customers_at, last_products_at, last_history_at, history_cursor, last_rules_at, last_tree_at, last_valuation_at')
      .eq('id', 1)
      .maybeSingle()
    if (error) throw new Error(`fb_sync_state read failed: ${error.message}`)
    return data || { last_customers_at: null, last_products_at: null, last_history_at: null, history_cursor: null, last_rules_at: null, last_tree_at: null, last_valuation_at: null }
  }

  // Distinct Fishbowl part ids on product lines of open SOs (paged: PostgREST caps a request at 1000 rows).
  // D-FB-40: ordered on fb_soitem_id, the table's primary key. Without a sort, .range() pages are not a
  // partition — rows can shift between requests, so a part could be skipped at a page boundary and
  // silently drop out of the inventory scope. Same fix as pagedDistinct below.
  async openPartIds() {
    await this.ensureSignedIn()
    const ids = new Set()
    const page = 1000
    for (let from = 0; ; from += page) {
      const { data, error } = await this.client
        .from('fb_sales_order_lines')
        .select('fb_part_id, fb_sales_orders!inner(status_id)')
        .is('removed_at', null)
        .not('fb_part_id', 'is', null)
        .in('type_id', [10, 12])
        .in('fb_sales_orders.status_id', [20, 25])
        .order('fb_soitem_id')
        .range(from, from + page - 1)
      if (error) throw new Error(`fb_sales_order_lines part read failed: ${error.message}`)
      for (const r of data || []) if (r.fb_part_id) ids.add(Number(r.fb_part_id))
      if (!data || data.length < page) break
    }
    return [...ids]
  }

  // D-FB-40. Distinct values of one text column, trimmed and upper-cased, paged the same way
  // openPartIds is (PostgREST caps a request at 1000 rows). Read-only; both tables are SELECT-able
  // by `authenticated`, which is what the bridge's integration profile is.
  async pagedDistinct(table, column) {
    const out = new Set()
    const page = 1000
    for (let from = 0; ; from += page) {
      // .order() is required with .range(): without a sort PostgREST pages are not a stable
      // partition, so a row can be skipped between pages as well as repeated.
      const { data, error } = await this.client.from(table).select(column).order(column).range(from, from + page - 1)
      if (error) throw new Error(`${table}.${column} read failed: ${error.message}`)
      for (const r of data || []) {
        const v = String(r[column] ?? '').trim().toUpperCase()
        if (v) out.add(v)
      }
      if (!data || data.length < page) break
    }
    return [...out]
  }

  // Every part SkyNet knows, and every part already mirrored — the two halves of the D-FB-40 scope
  // that the open-SO set (openPartIds, D-FB-33) misses. Mirrored numbers are included so a part that
  // has left every other set still gets a fresh row each cycle instead of freezing at its last values.
  async skynetPartNums() { await this.ensureSignedIn(); return this.pagedDistinct('parts', 'part_number') }
  async mirroredPartNums() { await this.ensureSignedIn(); return this.pagedDistinct('fb_part_inventory', 'part_num') }

  // D-FB-52. The two sets that widen the inventory scope: every part classed Product in last night's valuation
  // mirror, and every reorder-point part - so Stock Levels and the reorder rules always have a 5-minute row.
  // Product parts are filtered server-side; paged and ordered exactly like pagedDistinct.
  async productClassPartNums() {
    await this.ensureSignedIn()
    const out = new Set()
    const page = 1000
    for (let from = 0; ; from += page) {
      const { data, error } = await this.client
        .from('fb_part_valuation')
        .select('part_num')
        .eq('valuation_class', 'Product')
        .is('removed_at', null)
        .order('part_num')
        .range(from, from + page - 1)
      if (error) throw new Error(`fb_part_valuation read failed: ${error.message}`)
      for (const r of data || []) {
        const v = String(r.part_num ?? '').trim().toUpperCase()
        if (v) out.add(v)
      }
      if (!data || data.length < page) break
    }
    return [...out]
  }
  async reorderPartNums() { await this.ensureSignedIn(); return this.pagedDistinct('fb_reorder_points', 'part_num') }

  async openMirrorSos() {
    await this.ensureSignedIn()
    const { data, error } = await this.client
      .from('fb_sales_orders')
      .select('fb_so_id, status_id, fb_date_last_modified')
      .is('removed_at', null)
      .in('status_id', [20, 25])
    if (error) throw new Error(`fb_sales_orders read failed: ${error.message}`)
    return data || []
  }
}
