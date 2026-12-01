# D-LABEL Batch 0 — Read-only Audit for the Label Printer Kiosk

**Date:** December 1, 2026 · **Prompt:** `2026-11-30_D-LABEL-B0_CC_Prompt.md` · **Plan:** `Label_Printing_Implementation_Plan.md` v1.1
**Audited:** working tree on `feature/s17-assembly` (cb6c0f9, same commit as `origin/test`), plus `main` (b665ce7) wherever the two differ. No code, migration, Edge Function or bridge file was changed.

**How this was audited**
- **Sources:** repository files and git history only. The TEST-only Supabase connector was not authorised in this session, so live database definitions were not checked. Every SQL statement below comes from `Docs/migrations/`.
- **Decisions.md** (919 KB) was not read end to end. I read the header and the sections this work touches, and searched the rest by ID:
  - Authentication;
  - D-MROLE;
  - FB1 (D-FB);
  - the Traveler Kiosk (D-TKIOSK);
  - S17 D-ASM-36 … 64.
- **Line numbers:** `main` and the S17 line are identical for every kiosk, role and Edge Function file cited here (`git diff main HEAD` touches only `AssemblyKiosk.jsx` and two new assembly components). Bridge line numbers are given for `main`, where 1.11.1 is cut, with the S17 line's number added where it differs.

---

## Findings that change the plan

1. **The bridge line under test is already at 1.13.0, not 1.12.**
   - `test`/S17 carries D1 (1.12) and D2a (1.13). `main` is at 1.11.0.
   - No separate branch for the Fishbowl 26.11 upgrade exists, locally or on origin. The 26.11 sandbox probes are on the S17 line.
   - 1.11.1 can still be cut from `main`. Its carry-forward lands on the S17 line as 1.13.x. (§1.5)
2. **`fb_upsert_products` stamps the nightly clock.**
   - Every call sets `fb_sync_state.last_products_at = now()`, and `nightlyDue()` reads that clock.
   - A 5-minute incremental read through the same RPC, unchanged, would mark the 02:10 full sync as already done, and the nightly would never run again.
   - The incremental read needs its own cursor. (§1.3)
3. **`fb_products.removed_at` is never set.** The RPC always writes `NULL`, and nothing else writes it. (§1.2)
4. **The kiosk and office sessions collide in the same Chrome profile.**
   - Kiosk sign-in calls `setSession` on the one shared Supabase client. That client stores its session in `localStorage` under the default key.
   - On a warehouse PC where someone is also signed in to SkyNet, the kiosk replaces their session, and the kiosk's idle sign-out signs them out. D-ASM-48 records this happening once already.
   - The Traveler Kiosk launcher already avoids it with its own `--user-data-dir`. The label kiosk shortcut must do the same. (§2.5)
5. **`kiosk-authenticate` has no surface for this kiosk yet.** It needs a `label` surface admitting `label_printer` or `admin`, and `App.jsx:301` must list `label_printer`, or Jody cannot create a kiosk PIN. (§2.5, §3.2)
6. **The SHIP step cannot run as written.**
   - `main` and `test` have diverged. D-FBCLOSE-01 and the RLS-guardrail allowlist were cherry-picked to each side under different SHAs.
   - One commit cannot fast-forward both. (Open question 1)
7. **`Docs/Supabase SQL Database.txt` no longer exists.** It was deleted on Oct 7 in 288dbf1 ("Docs: remove the Supabase schema dump"), so the prompt's warning about it is stale.

---

## 1. Bridge product sync (`tools/fishbowl-bridge`)

### 1.1 Where products are read

**Query** — `src/queries.mjs:324-326` on `main` (`:327-329` on S17; same text):
```js
  // Full product table (~11k rows) with its part number, nightly.
  products: `SELECT p.id, p.num, pt.num AS partNum, p.description, p.price, p.activeFlag
    FROM product p LEFT JOIN part pt ON pt.id = p.partId`,
```
- **Columns read:** `product.id`, `product.num`, `part.num`, `product.description`, `product.price`, `product.activeFlag`.
- **Not read today:** `customFields` and `dateLastModified`.

**Call** — `src/pricing.mjs:71-77` (identical on both lines):
```js
export async function syncProducts(fb, sky, { log, batch = 500 } = {}) {
  const rows = await fb.query(q.products)
  const mapped = rows.map(mapProduct).filter((r) => r.id !== null && r.num !== '')
  let upserted = 0
  for (const part of chunk(mapped, batch)) upserted += Number(await sky.upsertProducts(part)) || 0
```

**Cadence** — `src/index.mjs:187-196` on `main` (`:191-200` on S17), inside `pricingCycle()`:
```js
  if (force || nightlyDue(pricing.last_products_at, config.productsNightlyAt, now)) {
    await syncProducts(fb, sky, { log, batch: config.pricingBatch })
    ...
    pricing.last_products_at = new Date().toISOString()
    if (config.partCostsEnabled) await syncPartCosts(fb, sky, { log, batch: config.pricingBatch })
```
- **When:** `productsNightlyAt` defaults to `'02:10'` (`src/config.mjs:77` on main; `.env.example:27` `PRODUCTS_NIGHTLY_AT=02:10`).
- **The due rule:** `nightlyDue()` (`src/pricing.mjs:129-139`) means "today's HH:MM has passed and the last run was before it". It reads the `fb_sync_state` clock, so a restart never double-runs the job and a bridge that was down catches up when it returns.
- **Where it runs:** every 20-second cycle checks the rule, inside the cycle's single Fishbowl session (`cycle()` → `pricingCycleGuarded()`, `index.mjs:539` on main). That keeps to D-FB-37's one session.
- **Part costs** ride the same slot (`:196`).

### 1.2 How `fb_products` rows are written

**Mapper** — `src/mapper.mjs:221-230` (`mapProduct`): `{ id, num, partNum, description, price, activeFlag }`.
**Client** — `src/skynet.mjs:87`: `upsertProducts(rows) { return this.rpc('fb_upsert_products', { p_rows: rows }) }`.

**Table** — `Docs/migrations/2026-09-04_pricing_schema.sql:171-181`:
```sql
CREATE TABLE IF NOT EXISTS public.fb_products (
  fb_product_id   integer PRIMARY KEY,
  product_num     text NOT NULL,
  product_key     text GENERATED ALWAYS AS (upper(regexp_replace(product_num, '\s', '', 'g'))) STORED,
  part_num        text,
  description     text,
  list_price      numeric(12,3),
  is_active       boolean NOT NULL DEFAULT true,
  synced_at       timestamptz NOT NULL DEFAULT now(),
  removed_at      timestamptz
```

**RPC** — same file, `:671-685`:
```sql
  PERFORM public._pricing_gate(ARRAY['integration','admin']);
  INSERT INTO public.fb_products (fb_product_id, product_num, part_num, description, list_price, is_active, synced_at, removed_at)
  SELECT (r->>'id')::int, r->>'num', r->>'partNum', r->>'description', round((r->>'price')::numeric, 3), COALESCE((r->>'activeFlag')::boolean, true), now(), NULL
  FROM jsonb_array_elements(p_rows) r
  ON CONFLICT (fb_product_id) DO UPDATE SET product_num = EXCLUDED.product_num, ..., synced_at = now(), removed_at = NULL;
  ...
  UPDATE public.fb_sync_state SET last_products_at = now(), updated_at = now() WHERE id = 1;
```
- **Upsert key:** `fb_product_id`, which is Fishbowl's `product.id`.
- **`removed_at`:** always written as `NULL`. Nothing in `Docs/migrations/` or `src/` ever sets it to a value. A product deleted in Fishbowl stays in `fb_products`. An inactivated product shows as `is_active = false`.
- **Side effects:** the RPC also links `price_items.fb_product_id` by `product_key`, and stamps `fb_sync_state.last_products_at`.
- **Grants:** `REVOKE … FROM PUBLIC, anon` and `GRANT … TO authenticated, service_role`, in `2026-11-05_S17_B2b_settings_rules_and_anon_revoke.sql:73,76`.

### 1.3 Adding `customFields`, `dateLastModified` and a 5-minute incremental read

**Where the fields go**
- **Query:** the `products` query (`queries.mjs:325` main) gains `p.dateLastModified` and the four ALT values.
- **How custom fields are read:** the bridge's `customFields` JSON is keyed by Fishbowl's numeric custom-field id. Two patterns already exist on `main`:
  - `queries.mjs:54`: `JSON_UNQUOTE(JSON_EXTRACT(i.customFields, '$."30".value')) AS remainingPartsShipDate` (soitem);
  - `queries.mjs:292`: `JSON_UNQUOTE(JSON_EXTRACT(p.customFields, '$."33".value'))` (part, valuation class).
- **Recommendation:** extract ALT1–ALT4 the same way, in SQL, so the payload stays four short strings per product.
- **The ids** come from Matt's Batch 0 Fishbowl query 1. The bridge does not resolve custom fields by name anywhere today.
- **Mapper:** `mapProduct` (`mapper.mjs:221`) gains `alt1…alt4` and `fbModifiedAt` (via `fbDateTime`, `:189`).

**Does a 5-minute incremental read fit the scheduler? Yes.** The customers poller is the model:
- an in-process interval clock (`lastCustomersRunAt`, `index.mjs:42` and `:177-184` on main);
- `syncCustomers(fb, sky, { since })`, which reads `dateLastModified > since − 1 h` (`pricing.mjs:44-67`; the query is at `queries.mjs:308-318`).

A `productsChanged(since)` query and a `PRODUCTS_POLL_SEC=300` clock slot into `pricingCycle()` the same way, inside the same Fishbowl session.

**Five things Batch A must handle**
1. **The nightly clock.** As written, `fb_upsert_products` stamps `last_products_at` (Finding 2), so the incremental path needs its own cursor:
   - a new `fb_sync_state` column, for example `products_cursor timestamptz`, advanced to the largest `dateLastModified` read, like `history_cursor`;
   - and an RPC mode that does not touch `last_products_at`.
   - Keeping the `(jsonb)` call valid matters: PROD runs bridge 1.11.0 and TEST runs 1.13.0, and both call `fb_upsert_products(p_rows)`.
   - One way: `DROP` the old signature and create `fb_upsert_products(p_rows jsonb, p_full boolean DEFAULT true, p_cursor timestamptz DEFAULT NULL)`. An old bridge's one-argument call then resolves to it unchanged. Re-grant per D-ASM-36 (§4.3).
2. **Part costs** must stay on the nightly path only (`index.mjs:196`).
3. **Shared stand-down.** `pricingCycleGuarded()` (`index.mjs:282`, `PRICING_RETRY_MS = 900000` at `:44`) stands all pricing pollers down for 15 minutes on any failure. A failing product read would pause customers and history too. That is acceptable, or the read can get its own guard.
4. **Custom-field edits.** It is unverified whether editing only a custom field bumps `product.dateLastModified`. If it doesn't, an ALT edit waits for the nightly run. The plan's Batch A check ("edited in Fishbowl, appears within 5 minutes") must edit an ALT field specifically.
5. **Testing on TEST.** The TEST bridge runs only from Matt's PC (D-FB-37, `SESSION_MODE=per_cycle`), so the 5-minute check on TEST needs that bridge running.

### 1.4 Version constant; how `fb_push_commands` is polled

**Version** — two places, both bumped per release:
- `src/config.mjs:39` on main: `version: '1.11.0',` (`:44`, `'1.13.0'`, on S17);
- `package.json:3`: `"version": "1.11.0",` (`"1.13.0"` on S17).

It is sent in every heartbeat (`sky.heartbeat({ … version: config.version … })`) and logged at start-up.

**Push polling** happens every cycle, after the pricing pollers: `cycle()` → `pushCycleGuarded()` → `runPushCommands()` (`src/push.mjs:61` on main):
```js
export async function runPushCommands(fb, sky, { cfg, log, max = 3 } = {}) {
  let ran = 0
  for (; ran < max; ran++) {
    const cmd = await sky.pushNext(cfg.host)
    if (!cmd) break
    const gate = canPushFor(cfg)
```
- **Claim:** `sky.pushNext` → `fb_push_next(p_host)` (`skynet.mjs:139`), defined in `2026-09-25_D-PRICE-53_fb_pricing_link_schema.sql:169-188`. It claims the oldest queued command, allows one `running` at a time, and fails one left running over 30 minutes.
- **Finish:** `fb_push_finish` records the result.
- **Re-mirror:** after a real push, `handler.remirror()` re-reads what the push touched.
- **Gate:** the claim is gated `_fb_gate(ARRAY['integration','admin'])`.

For a later "refresh this product now" command, note two things. Commands are dispatched by kind (`pushHandler(cmd.kind)`). And only one command of any kind may be `running` at a time, so a refresh would queue behind a long push. Reference only, as asked; not designed.

### 1.5 Branches touching the bridge

| Branch | Tip | Bridge version | Last 5 bridge commits (newest first) |
|---|---|---|---|
| `main`, `origin/main` | b665ce7 (Nov 23) | **1.11.0** | e6231f6 S17 A1 bridge 1.11 · c4bd14f 1.10 · 8f2ed5a 1.9.0 · 729a778 1.8.0 · 2f92220 1.7.1 |
| `feature/s17-assembly`, `origin/test` | cb6c0f9 (Nov 25) | **1.13.0** | cb6c0f9 D2a fix (D-ASM-64) · 66f7e2a D2a bridge 1.13 · 6b1555f D2 probe 2 (26.11 sandbox) · 7f66eee D2 probe (26.11 sandbox) · b9a6e07 D1 bridge 1.12 |
| `test` (local) | 7f66eee (Nov 24) | 1.12.0 | 7f66eee · b9a6e07 · e6231f6 · c4bd14f · 8f2ed5a. **4 commits behind `origin/test`.** |
| `origin/feature/s17-assembly` | a52f831 (Nov 23) | 1.12.0 | b9a6e07 is its only bridge commit not on main. 5 commits behind local. |
| `feature/location-main-view` | ffd5d70 (Oct 23) | 1.10 | ffd5d70 "documents changes/adds" (README only, 5 lines). Stale; not on main. |

All other branches match `main` in `tools/fishbowl-bridge`, or are older than it.

**Can 1.11.1 be carried forward cleanly?** Yes.
- **Identical** on `main` and the S17 line: `src/pricing.mjs` and `src/mapper.mjs`.
- **Moved only by S17 additions:** the products query in `queries.mjs` (same text, +3 lines) and `pricingCycle` in `index.mjs` (same logic, +4 lines).
- **Expected conflicts:** only the version lines (`config.mjs`, `package.json`) and probably `README.md` / `.env.example`.
- **Version on the S17 line:** the carried change becomes **1.13.1** (or whatever S17 is at by then), not 1.12.x.

---

## 2. Existing kiosk sign-in

### 2.1 Kiosk routes, and how they skip the Mainframe

Every kiosk is a top-level `<Route>` in `src/App.jsx:685-706`, declared ahead of the catch-all `<Route path="/*" element={<MainApp />} />` (`:735`). `MainApp` is what renders the toolbar, the user menu and the Mainframe, so a kiosk route never mounts any of them.

| Route | Page | `kiosk:` surface | Notes |
|---|---|---|---|
| `/kiosk/:machineCode` | `pages/Kiosk.jsx` | `'machine'` (`:1845`) | Tablet per machine; writes a `kiosk_sessions` row |
| `/material-kiosk` | `pages/MaterialKiosk.jsx` | `'material'` (`:159`) | Anchors on a commissioned machine (D-KSTC-09) |
| `/traveler-kiosk` | `pages/TravelerKiosk.jsx` | `'traveler'` (`:146`) | No `kiosk_sessions` row (D-TKIOSK-09) |
| `/finishing` | `pages/Finishing.jsx` | `'finishing'` (`:1087`) | Writes `kiosk_sessions` |
| `/kits` | `pages/KitKiosk.jsx` | `'kit'` (`:290`) | Dual mode: office session, or kiosk JWT plus a PIN per entry (`:236-262`) |
| `/assembly-kiosk` | `pages/AssemblyKiosk.jsx` | `'assembly'` (`:1045`) | Route exists only while `FEATURES.ASSEMBLY_KIOSK` (`:706`; TEST only) |

Office pages outside `MainApp` (`/pricing`, `/dashboards/*`, `/bridge`, `/print/traveler`) are wrapped in `OfficeRoute` (`src/components/KioskOnlyGate.jsx:46`). They are not kiosks.

### 2.2 PIN sign-in, end to end

1. **Anchor.** Before sign-in, the page reads one active, commissioned machine with the public key. `kiosk-authenticate` requires a machine id but binds nothing to it (D-KSTC-09). `TravelerKiosk.jsx:139-143`:
   ```js
   const { data: anchor } = await supabase
     .from('machines').select('id').eq('is_active', true).eq('is_commissioned', true)
     .order('display_order').limit(1)
   ```
2. **Call.** `supabase.functions.invoke('kiosk-authenticate', { body: { pin, machine_id, device_id, kiosk } })`.
3. **Edge Function** (`supabase/functions/kiosk-authenticate/index.ts`):
   - **PIN check:** `pin_authenticate(p_pin, p_throttle_key, p_scope_key)` through the service role (`:104-108`).
   - **Vault:** the PIN vault is `profile_pins` (`2026-11-10_S17_C2a_pin_vault.sql:39-45`), bcrypt-hashed and unreadable by any browser role. `_pin_lookup` (`:107-118`) returns a match only if exactly one active profile matches.
   - **Throttle:** 5 misses in 10 minutes per device, 30 per address, answered with 429 (D-ASM-44).
   - **Admission:** `admitted(surface, profile)` (`:45-52`), then a check that the anchor machine is active (`:128-138`).
   - **Token:** mints an 8-hour HS256 JWT (`SHIFT_SECONDS`, `:29`; claims `:160-185`). `sub` is the profile id. `role` is `authenticated`, or `kiosk_assembler` for kiosk-only accounts. `app_metadata` carries `{ kiosk: true, kiosk_machine_id, kiosk_device_id, kiosk_surface }`.
   - **Audit:** writes `audit_logs` `kiosk_authenticated` (`:193-202`).
   - **Returns:** an `operator` object (`:210-224`).
4. **Page** (`TravelerKiosk.jsx:151-162`):
   - refuses a kiosk-only operator;
   - calls `supabase.auth.setSession({ access_token, refresh_token })`;
   - calls `stopAutoRefresh()`, since the refresh token is a placeholder and the user re-PINs at expiry;
   - keeps `operator` in React state.

**Identity afterwards.** Every query and RPC runs as `authenticated` with `auth.uid()` set to the operator's profile id. Attribution is written server-side from `auth.uid()`, never from a client-supplied id. `2026-11-05_S17_C1_assembly_kiosk_rpcs.sql:17-21`:
```sql
-- Identity model: the kiosk JWT carries sub = profile id and role =
-- authenticated (audit §2.2), so auth.uid() is the signed-in assembler and
-- _fb_gate(ARRAY['admin','assembly']) gates every call. A second person never
-- signs in: their PIN is passed to the RPC and resolved server-side
```
A `requested_by` example is in `2026-11-11_S17_D1_fishbowl_mo_posting.sql:84-85`:
```sql
  INSERT INTO public.fb_push_commands (kind, status, dry_run, options, import_name, payload, requested_by, note, idempotency_key, build_id)
  VALUES (p_kind, 'queued', false, '{}'::jsonb, NULL, p_payload, auth.uid(), p_note, p_key, p_build_id)
```
That function also dedupes on an `idempotency_key`, which is useful against a double-tapped Print.

**Caveat for `label_queue_print`.** `_fb_gate` lets a caller with no user id through (§3.3). A call with no uid would therefore store `requested_by = NULL`. The RPC should refuse that up front, as the assembly RPCs do (`C1:48`: `IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Sign in first'`).

### 2.3 Idle sign-out

Each page owns its own constant, so the timeout is per kiosk by construction. There is no shared setting; `src/lib/appSettings.js` has none.

| Kiosk | Timeout | Where |
|---|---|---|
| Traveler | 2 min | `TravelerKiosk.jsx:48` `const INACTIVITY_TIMEOUT = 2 * 60 * 1000 // D-TKIOSK-09`. Checked every 15 s, never while printing (`:204-210`). |
| Assembly | 2 min | `AssemblyKiosk.jsx:34`. Never while a call is in flight, and also a minute before the 8-hour token ends (`:1106-1113`). |
| Material | 3 min | `MaterialKiosk.jsx:62` |
| Machine | 30 min | `Kiosk.jsx:99`, with a warning 2 minutes before (`:733-737`) |
| Finishing | No inactivity timer found | Signs out a minute before the token ends (`Finishing.jsx:998-1007`) |
| Kit | No inactivity timer found | Asks for a PIN per entry |

The activity listener is the same everywhere: `mousedown`, `keydown`, `touchstart` and `pointerdown` reset `lastActivity` (`TravelerKiosk.jsx:196-202`).

### 2.4 `kiosk_only` and role checks at sign-in

Server side, `kiosk-authenticate/index.ts:33-52`:
```ts
const KIOSK_SURFACES = ['machine', 'material', 'traveler', 'kit', 'finishing', 'assembly']
const SHOP_KIOSK_ROLES = ['machinist', 'admin', 'finishing', 'display']
const ASSEMBLY_KIOSK_ROLES = ['assembly', 'admin']
...
function admitted(surface: string, profile: { role: string; roles?: unknown; kiosk_only?: boolean }): boolean {
  if (surface === 'assembly') {
    const roles = [profile.role, ...(Array.isArray(profile.roles) ? profile.roles : [])]
    return roles.some((r) => ASSEMBLY_KIOSK_ROLES.includes(r))
  }
  if (profile.kiosk_only === true) return false
  return SHOP_KIOSK_ROLES.includes(profile.role)
}
```
- **Assembly kiosk:** the primary role or any `roles[]` entry (D-ASM-49).
- **Shop kiosks:** the primary role only, and kiosk-only accounts are refused.
- **Unknown or missing surface:** treated as `machine` (`:39-41`).
- **Not admitted:** answered with the same 401 as a wrong PIN.

Client side, each shop kiosk refuses a kiosk-only operator again before adopting the token (`src/lib/kioskAuth.js:10-11`, `isKioskOnly`). The assembly page also checks `isAssemblyOperator(op)` (`AssemblyKiosk.jsx:1049`).

### 2.5 Recommendation for `/label-kiosk`

**Edge Function** (`kiosk-authenticate/index.ts`):
- Add surface `'label'` and `LABEL_KIOSK_ROLES = ['label_printer', 'admin']`, matched against the primary role or `roles[]` (the assembly rule).
- Refuse kiosk-only accounts. Their token would run as `kiosk_assembler`, which can read nothing the label kiosk needs.
- **Deploy the function before the page.** An old function treats `'label'` as `'machine'` and would refuse `label_printer` users.

**Route:** `<Route path="/label-kiosk" element={<LabelKiosk />} />` beside the other kiosks in `App.jsx:685-706`, gated by a new `FEATURES.LABEL_KIOSK`. That flag is on for TEST via `VITE_ENV_LABEL === 'test'`, as `ASSEMBLY_KIOSK` is (`src/config.js:56`). Not in `OfficeRoute`, and nothing in `MainApp` (D-LABEL-13).

**Sign-in:** copy `AssemblyKiosk.jsx:1027-1060`, the most complete version:
- drop any leftover session first;
- anchor lookup;
- invoke with `kiosk: 'label'` and `device_id: \`${station} · ${deviceId}\`` (the Assembly device-name pattern), so the station name lands in `audit_logs` and the throttle key;
- check `hasRole(op, 'label_printer', 'admin') && !op.kiosk_only` on the client;
- `setSession` and `stopAutoRefresh()`;
- keep `expires_at`.

**Idle:** `INACTIVITY_TIMEOUT = 15 * 60 * 1000`, checked every 15 s, skipped while a call is in flight. Also sign out a minute before the 8-hour token ends (the Assembly pattern). Signing out does not touch queued jobs; they live on the server.

**Switch user:** a button beside the signed-in name in the header. It runs the same `handleSignOut` (`signOut({ scope: 'local' })`, clear state) and returns to the PIN pad. The PIN pad's keyboard handler (`TravelerKiosk.jsx:173-184`) suits a desktop PC as-is.

**`?station=<PC>`:** read it once with `URLSearchParams` and keep it in state, not `localStorage`, so the shortcut stays the only source. Look up that station's printers through the read view. An unknown station means no default printer and a plain note.

**Session isolation:** the desktop shortcut must start Chrome with its own profile:
```
--user-data-dir="%LOCALAPPDATA%\SkyNetLabelKiosk"
```
This follows `tools/traveler-kiosk/Launch_TravelerKiosk.cmd:28`, which already does it. It also gives the kiosk its own `skynet.kiosk.device_id`. Without it, the kiosk shares `localStorage` with any office SkyNet tab on that PC (Finding 4). The alternative is a code fix: a page-local Supabase client with its own `storageKey` and `persistSession: false`. That would be the first second client in `src/`.

**`--kiosk-printing` is not needed:** the helper prints, not the browser.

---

## 3. Roles

### 3.1 How additional roles are defined and validated

- **`profiles.role` (primary):** a CHECK constraint, last rebuilt in `2026-08-25_fishbowl_bridge_a.sql:26-28`:
  ```sql
  ALTER TABLE public.profiles ADD CONSTRAINT profiles_role_check CHECK (role::text = ANY (ARRAY[
    'admin','compliance','machinist','assembly','display','scheduler','customer_service',
    'finishing','president','viewer','purchaser','integration']));
  ```
- **`profiles.roles text[]` (additional):** default `'{}'`. **No constraint and no enum, by design** (D-MROLE-02, Decisions.md:1426: "`roles[]` itself is intentionally left unconstrained").
- **Users tab** (`src/pages/UsersTab.jsx`):
  - `ROLE_OPTIONS` (`:5-16`) lists the primary roles;
  - `ADDON_ONLY_ROLE_OPTIONS` (`:20-22`) lists additional-only roles, today only `order_processor`;
  - `AdditionalRolesPicker` offers both lists minus the primary (`:31`).
- **`manage_users` Edge Function** (`supabase/functions/manage_users/index.ts`; the folder uses an underscore):
  - passes `payload.roles` through on every create path (`:106`, `:130`, `:201`, `:220`, `:264`), and `update_profile` allows the `roles` key (`:482-492`);
  - does not check role names;
  - `update_profile` writes `audit_logs` `profile_updated`.
- **Front end:** `src/lib/roles.js:21-28`, where `userRoles()` returns role ∪ roles[] and `hasRole(profile, …roles)` checks against it.

### 3.2 Every place that must change to add `label_printer`

| # | File | Change |
|---|---|---|
| 1 | `src/pages/UsersTab.jsx:20-22` | Add `{ value: 'label_printer', label: 'Label Printer (Label Printer Kiosk)' }` to `ADDON_ONLY_ROLE_OPTIONS` |
| 2 | `supabase/functions/kiosk-authenticate/index.ts:33-52` | `'label'` surface and its admission rule (§2.5) |
| 3 | `src/App.jsx:301` | Add `'label_printer'` to `hasKioskPin`, so a label printer sees **Create / Change Kiosk PIN** in the user menu |
| 4 | `src/lib/roles.js` | `LABEL_KIOSK_ROLES` and `canUseLabelKiosk(profile)`, the one source for the page |
| 5 | Migration B | Gate `label_queue_print` with `_fb_gate(ARRAY['label_printer','admin'])` plus a non-null `auth.uid()` check. Printer-settings RPCs are admin only. |
| 6 | Jody's and Ashley's profiles | Add `label_printer` in the Users tab rather than in Migration B's SQL, so the change goes through `manage_users` and is audit-logged |

**No change needed:**
- `profiles_role_check`: `label_printer` is never a primary role;
- `manage_users`: it does no validation;
- any enum: none exists.

**Who can already sign in.** Ashley is `assembly` + `order_processor` (D-FB-13, Decisions.md:3163), so she already sees the PIN menu. Jody's primary role and PIN status are not recorded in the repo; check them in the Users tab. The Users tab's **Set temporary PIN** button shows only for kiosk-only accounts (`UsersTab.jsx:331-334`). An office user sets their own PIN from the user menu, so item 3 matters.

### 3.3 How RPCs check roles today

**Base helper:** `user_has_role(p_uid uuid, VARIADIC p_roles text[]) RETURNS boolean`, SECURITY DEFINER: `role = ANY(p_roles) OR roles && p_roles`.
- Its source is `Docs/Implementation_Plans/Completed/MultiRole_Purchaser_Implementation_Plan.md:60-67`.
- It is **not found** in `Docs/migrations/`; it was applied before that folder existed. It is used in 33 places there.

**Gates built on it** (all `p_roles text[]`, all raising `42501`):
- `_fb_gate`: `2026-08-25_fishbowl_bridge_a.sql:212-228`, the one most S17 RPCs use;
- `_pricing_gate`: `2026-09-04_pricing_schema.sql:227`;
- `_program_gate`: last defined in `2026-11-05_S17_C1_assembly_kiosk_rpcs.sql:312`;
- `_job_merge_gate`.

`_fb_gate` lets a caller with no user id through (service role, SQL Editor):
```sql
  IF v_uid IS NULL THEN
    RETURN;
  END IF;
  IF NOT public.user_has_role(v_uid, VARIADIC p_roles) THEN
    RAISE EXCEPTION 'Not authorized: requires one of %', array_to_string(p_roles, ', ') USING ERRCODE = '42501';
```
**Usage examples:**
- gate call: `PERFORM public._fb_gate(ARRAY['admin','assembly']);` (`2026-11-11_S17_D1b_checklist_required_and_queue_cancel.sql:38`);
- inline: `IF v_uid IS NOT NULL AND NOT public.user_has_role(v_uid, 'admin', 'assembly') THEN` (`2026-08-20_stock_requests.sql:93`).

---

## 4. Patterns to copy

### 4.1 Self-authenticating Edge Function: `cp-gmail-ingest`

`supabase/functions/cp-gmail-ingest/index.ts:1-3` says "deploy with verify_jwt OFF — the function authenticates every call itself". There are two ways in (`:15-19`). The token path (`:204-213`):
```ts
    const ingestToken = req.headers.get('x-ingest-token')
    if (ingestToken) {
      const { data: ok, error } = await admin.rpc('cp_ingest_token_ok', { p_token: ingestToken })
      if (error || ok !== true) return jsonResponse({ error: 'Forbidden' }, 403)
    } else {
      const authHeader = req.headers.get('Authorization')
      if (!authHeader) return jsonResponse({ error: 'Missing Authorization header' }, 401)
```
The checker (`2026-10-28_customer_program_email.sql:124-130`) is executable by the service role only:
```sql
CREATE FUNCTION public.cp_ingest_token_ok(p_token text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT coalesce(btrim(p_token), '') <> ''
     AND EXISTS (SELECT 1 FROM vault.decrypted_secrets WHERE name = 'cp_ingest_token' AND decrypted_secret = p_token);
$$;
REVOKE ALL ON FUNCTION public.cp_ingest_token_ok(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cp_ingest_token_ok(text) TO service_role;
```
**How `label-station` should differ:**
- **Token:** per-station and stored hashed, not one Vault secret. The function SHA-256-hashes the `x-station-token` header and resolves the station through a service-role-only SECURITY DEFINER function (for example `label_station_by_token_hash`). Every claim, report and heartbeat is then scoped to that station's printers.
- **No browser path.** The helper is PowerShell, so the JWT fallback and CORS are not needed.

`kiosk-authenticate/index.ts:2` notes the functions are "Deployed via Supabase Dashboard — no local CLI pipeline".

### 4.2 The RLS guardrail allowlist and the workflow

**Allowlist format** — `Docs/migrations/rls_guardrail.sql:28-39`, a CTE of `'name',  -- reason` lines:
```sql
WITH service_role_only_tables AS (
  SELECT unnest(ARRAY[
    'import_bom_staging',
    ...
    'inventory_month_end_runs'   -- month-end inventory snapshot — written by cron via capture_inventory_month_end; no app access
  ]) AS table_name
),
```
The query returns a row for any public table with RLS off, or with zero policies and not on the list.

**The workflow** — `.github/workflows/rls-guardrail.yml`:
- **Runs on:** pull requests to `main` and `test`, pushes to `main`, and manual dispatch (`:3-8`).
- **What it does:** checks out the commit and runs `psql "$TEST_DB_URL" … -f Docs/migrations/rls_guardrail.sql` against **TEST** (`:32-36`). Any output fails the job.

**Why the ordering matters.** The workflow reads the allowlist from the branch under test but checks the shared TEST database. Once Migration B creates `label_stations` on TEST without a policy, every PR from a branch whose copy lacks the new line fails, the S17 line included.

**Alternative.** Give `label_stations` a deny-all policy, as the PIN vault does (`2026-11-10_S17_C2a_pin_vault.sql:65-66`). That passes the guardrail with no allowlist entry:
```sql
CREATE POLICY pin_attempts_no_client_access ON public.pin_attempts FOR ALL TO authenticated USING (false) WITH CHECK (false);
```

### 4.3 The D-ASM-36 grant pattern

`Docs/migrations/2026-11-05_S17_B2b_settings_rules_and_anon_revoke.sql:71-76`:
```sql
-- 3. Three older bridge upserts that carried EXECUTE through PUBLIC.
REVOKE ALL ON FUNCTION public.fb_upsert_customers(jsonb) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.fb_upsert_products(jsonb) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.fb_upsert_so_history(jsonb, timestamptz) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fb_upsert_customers(jsonb) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fb_upsert_products(jsonb) TO authenticated, service_role;
```
- **Same pattern, new functions:** the same file (`:43-70`) applies it to the sprint's new functions.
- **Service-role-only variant:** revoke from `PUBLIC, anon, authenticated` and grant to `service_role` only (`C2a:175-176`, `pin_authenticate`). Use that for the `label-station` helpers.
- **For Migration A:** `CREATE OR REPLACE` with the same `(jsonb)` arguments keeps the existing grants. A changed argument list makes a new function, so drop the old one and run the revoke/grant again.

### 4.4 An atomic "claim next row"

`fb_push_next` (`2026-09-25_D-PRICE-53_fb_pricing_link_schema.sql:182-184`):
```sql
  v_id := (SELECT id FROM public.fb_push_commands WHERE status = 'queued' ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED);
  IF v_id IS NULL THEN RETURN NULL; END IF;
  UPDATE public.fb_push_commands SET status = 'running', started_at = now(), bridge_host = p_host WHERE id = v_id;
```
Before claiming, the same function marks a command `running` for over 30 minutes as `failed` (`:179-181`). That is the model for the label job's 5-minute `claimed` → `unknown` rule (D-LABEL-10).

A loop form exists too: `FOR … FOR UPDATE SKIP LOCKED` in `2026-11-11_S17_D1_fishbowl_mo_posting.sql:271` and `2026-11-24_S17_D2a_auto_post.sql:404`.

**Difference to build in.** `fb_push_next` allows one running command in total. Label jobs should be claimed per station, filtering on that station's printers inside the locked subselect, so two PCs never wait on each other.

---

## 5. Front end

### 5.1 Unit tests

- **No vitest or jest.** `package.json` scripts are `dev`, `build`, `lint` and `preview` only.
- **Format:** tests are `src/lib/*.test.mjs` (15 files) using Node's built-in `node:test` and `node:assert/strict`. Each is run alone, with the command in its first lines:
  ```js
  // assemblyPostMath.test.mjs — the post card's words. Run: node --test src/lib/assemblyPostMath.test.mjs
  import test from 'node:test'
  import assert from 'node:assert/strict'
  ```
- **Elsewhere:** the bridge has an `npm test` listing its files (`tools/fishbowl-bridge/package.json:19`). Edge Functions keep `*.test.mjs` beside the code.
- **Limit 1 (Vite-only imports):** a module that imports `src/lib/supabase.js` (`import.meta.env`), or uses extensionless imports, cannot load under Node (`src/lib/pdfDocs.test.mjs:5-9`). `src/lib/labels/` must be plain ESM with explicit `.js` extensions and no Supabase import. Put data access in a separate module.
- **Limit 2 (no canvas in Node):** the Arial text rasteriser (`fillText`) cannot run under `node:test`. These parts can:
  - Code 128;
  - layout and fit maths given glyph widths;
  - bit packing;
  - `^GF` / ACS / Z64;
  - nudge and trim;
  - SHA-256 (`node:crypto`).

  The full label's rendering needs a browser check (open question 10).

### 5.2 Shared library code and static assets

- **Shared code:** `src/lib/*.js`, a flat folder. `src/lib/labels/` would be its first subfolder.
- **Static assets:** live in `public/` and are referenced by absolute URL: `App.jsx:388` `<img src="/skybolt-logo-white.png" …>` and `src/lib/pdfText.js:10` `const logoUrl = '/skybolt_logo.jpg'`. `src/assets/` holds only `react.svg`. No `import … from '*.png'` exists in `src/`; Vite asset imports are unused so far.
- **Recommendation:** ship the logo as a generated JS module of packed 1-bit rows (for example `src/lib/labels/logo452x93.js`). Generate it from `Docs/labels/label_logo_452x93.png` (confirmed 452 × 93, 1-bit greyscale), and add a test that decodes the PNG with `node:zlib` and compares. It then loads the same way under Vite and Node, needs no image decoding or colour management, and keeps payload hashes stable.

### 5.3 Fonts

`FontFace`, `document.fonts` and `@font-face` are **not found** anywhere in `src/` or `index.html`. No web font is loaded today, so an Arimo fallback would be the first.

Note for Batch C: `document.fonts.check()` reports system fonts as available whether or not they are installed. Detecting a missing Arial needs a width comparison with `measureText`.

### 5.4 Chrome-only assumptions

- **Traveler Kiosk:** relies on Chrome's `--kiosk-printing` for silent `window.print()` (`src/lib/travelPack.js:16-18`; launcher `tools/traveler-kiosk/Launch_TravelerKiosk.cmd:28`, which also sets `--user-data-dir`).
- **`src/lib/pdfjsLoader.js:5-6`:** records a Chrome restriction on its own PDF-viewer frames.
- **Browser checks:** no user-agent checks found.
- **Label kiosk:** needs Chrome only for `--app=` (Default L), not `--kiosk-printing`.

### 5.5 Barcode-reading library

**Not found.** No `@zxing/*`, `bwip-js`, `jsbarcode` or `quagga` in `package.json` or `node_modules`.

Adding a pinned `@zxing/library` devDependency would be the repo's first test-only package. Whether its decoder can be fed the 1-bit bitmap directly in Node, without a canvas, is to be confirmed in Batch C.

---

## Open questions (things that change the plan)

1. **SHIP topology.** `main` and `test` have diverged (each has the D-FBCLOSE-01 and guardrail commits under its own SHAs), so one docs commit cannot fast-forward both. Local `test` is also 4 commits behind `origin/test`. Choose one:
   - **(a) Main first (recommended):** branch `docs/d-label-b0` from `main`, re-apply this append to `main`'s Decisions.md, fast-forward `main`, then cherry-pick onto the S17 line and `test`. The cherry-pick will hit a trivial conflict at the end of Decisions.md.
   - **(b) S17 line only:** commit on top of the S17 line and fast-forward `test` only. `main` gets it at the next S17 merge.

   Fast-forwarding `main` to a commit built on the S17 line would bring bridge 1.12/1.13 and all S17 D work onto `main`.
2. **Bridge line naming.** D-LABEL-14 (appended verbatim) says "carried into the 1.12 line". That line is now at 1.13.0, and the 26.11 work lives on it, not on a separate branch. The carry-forward becomes 1.13.x. Suggest a one-line note in Batch A's decisions.
3. **Incremental product clock.** Choose the shape: defaulted parameters on `fb_upsert_products` (keeps 1.11.0 and 1.13.0 working unchanged) or a new RPC. Either way it needs a new `fb_sync_state` cursor column, and the incremental path must not stamp `last_products_at`.
4. **ALT1–ALT4 custom-field ids:** from Fishbowl query 1. Do the ids match on the 26.11 sandbox?
5. **Custom-field edits and `dateLastModified`.** Does editing only a custom field bump `product.dateLastModified`? If not, ALT edits wait for the nightly run, or the bridge needs another change signal (Fishbowl's audit tables were not checked for products).
6. **Session isolation:** a separate Chrome profile in the shortcut (recommended; precedent exists) or a page-local Supabase client.
7. **`label_stations` and the guardrail:** the allowlist (as planned, which breaks CI on branches without the entry once Migration B is on TEST) or a deny-all policy like the PIN vault (no allowlist entry needed).
8. **Granting the role.** Grant `label_printer` in the Users tab (audit-logged), not in Migration B. Check Jody Perine's primary role and whether she has a kiosk PIN.
9. **`fb_products.removed_at` is never set.** Label search should filter `is_active`. Should a product deleted in Fishbowl ever disappear from SkyNet?
10. **Testing the full render.** Canvas text cannot be unit-tested under Node. How should Batch C check the whole label: a browser comparison against `label_product_v1_reference.png` in a dev-only page, or by hand?
11. **Stale prompt note:** `Docs/Supabase SQL Database.txt` was deleted on Oct 7 (288dbf1). There is nothing to protect.
12. **Untracked S17 files:** `Docs/Implementation_Plans/S17_Implementation_Plan.md` and `.pdf` are untracked in this working tree. They are not part of this batch and stay unstaged.

---

## Proposed change points (Batches A–D)

**Batch A — bridge 1.11.1 and fresh products**

| File | Why |
|---|---|
| `Docs/migrations/<date>_D-LABEL-A_fb_products_alt.sql` (new) | `fb_products.alt1…alt4` and `fb_modified_at`; a products cursor in `fb_sync_state`; `fb_upsert_products` writes the new columns without stamping the nightly clock on incremental reads; D-ASM-36 grants |
| `tools/fishbowl-bridge/src/queries.mjs` | `products` gains `dateLastModified` and the ALT extraction; new `productsChanged(since)` |
| `tools/fishbowl-bridge/src/mapper.mjs` | `mapProduct` gains `alt1…alt4` and `fbModifiedAt` |
| `tools/fishbowl-bridge/src/pricing.mjs` | `syncProductsChanged()` beside `syncProducts()` |
| `tools/fishbowl-bridge/src/skynet.mjs` | `upsertProducts` passes the mode and cursor |
| `tools/fishbowl-bridge/src/index.mjs` | `pricingCycle()`: a 5-minute clock (the customers pattern); the nightly run and part costs unchanged |
| `tools/fishbowl-bridge/src/config.mjs`, `package.json` | `1.11.1`; `PRODUCTS_POLL_SEC` |
| `tools/fishbowl-bridge/.env.example`, `README.md` | The new setting; the products row in the pricing-mirrors table |
| `tools/fishbowl-bridge/src/products.test.mjs` (new) and the `package.json` test list | Mapper and cursor tests |
| The same files on the S17 line | Carry-forward as 1.13.x |

**Batch B — schema, RPCs and the station function**

| File | Why |
|---|---|
| `Docs/migrations/<date>_D-LABEL-B_label_printing.sql` (new) | Stations, printers, jobs, template approvals, read view, RLS, `label_queue_print`, service-role claim / report / heartbeat functions, grants |
| `Docs/migrations/rls_guardrail.sql` | `label_stations` on the allowlist (only if open question 7 keeps the allowlist) |
| `supabase/functions/label-station/index.ts` (new) | Claim, report, heartbeat; station-token auth; `verify_jwt` off |
| `supabase/functions/kiosk-authenticate/index.ts` | `label` surface admitting `label_printer` or admin; deploy before the page |

**Batch C — renderer and the Label Printer Kiosk**

| File | Why |
|---|---|
| `src/lib/labels/code128.js`, `product_4x1_5.js`, `zpl.js`, `logo452x93.js` (new) | Pure renderer pieces that load under Node |
| `src/lib/labels/render.js` (new) | The canvas text pass; browser only |
| `src/lib/labels/*.test.mjs` (new) | The §6.3 vectors with decoding, byte-exact ZPL, nudge/trim, block/warn cases |
| `src/lib/labelKiosk.js` (new) | Data access: products, lots, printers, queue, job status |
| `src/pages/LabelKiosk.jsx` (new) | The kiosk page |
| `src/App.jsx` | `/label-kiosk` route; `label_printer` in `hasKioskPin` (`:301`) |
| `src/config.js` | `FEATURES.LABEL_KIOSK` |
| `src/lib/roles.js` | `LABEL_KIOSK_ROLES`, `canUseLabelKiosk()` |
| `src/pages/UsersTab.jsx` | `label_printer` in `ADDON_ONLY_ROLE_OPTIONS` |
| `package.json` | `@zxing/library` devDependency (if chosen) |
| Arimo font file (if the fallback is bundled) | Loaded with `FontFace`, a first in this codebase |

**Batch D — print helper and shortcut**

| File | Why |
|---|---|
| `tools/label-helper/` (new): helper `.ps1`, `config.example.json`, README with install checklist | The PowerShell 5.1 / NSSM helper (D-LABEL-14) |
| `tools/label-helper/Launch_LabelKiosk.cmd` (new) | Chrome `--app=…/label-kiosk?station=<PC>` with window size and position, and its own `--user-data-dir`, on the `Launch_TravelerKiosk.cmd` pattern |
| `Docs/labels/` | Install checklist copy, per the plan §14 |
