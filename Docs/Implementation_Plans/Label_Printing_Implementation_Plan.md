# SkyNet MES — Label Printing Implementation Plan

**Product labels from SkyNet — retire Label Connector and the old QuickBooks Desktop**

Implementation Plan v1.2 · December 1, 2026

**Owner:** Matt Bowers
**Status:** v1.2 — Batch 0 audit findings folded in (D-LABEL-15…19). Batch 0 is nearly done: the audit is filed, and the ALT words are moved to ALT3 in Fishbowl. The 26.11 sandbox query and the two trial prints are still open. Sprint number to assign (next free after S17).
**Decision family:** D-LABEL (no earlier use found).

---

## 1. Goal

Jody and Ashley print Skybolt's product labels from the **Label Printer Kiosk**, a narrow SkyNet window docked at the right edge of the screen with Fishbowl open beside it. They pick a product, a lot, a quantity and a printer, see the exact label that will print, and print it. SkyNet reads product data from Fishbowl through the bridge, so nobody keeps a separate item list by hand.

When the parallel run is clean, Skybolt cancels the Label Connector subscription (Accuware) and retires the old QuickBooks Desktop company file that exists only to feed it.

---

## 2. What Was Proven on Nov 30

- **Today's setup.** Label Connector's "Print Item Label" screen reads items from the old QuickBooks Desktop (a different database from QuickBooks Online). It prints the `Sales Label.xml` template through each printer's Windows driver. The QuickBooks item list is updated by hand for every new product.
- **The printers.** Two Zebras, both on USB at warehouse PCs, with no network cable:
  - **Zebra GC420t** on DESKTOP-KVRRP69, Windows printer "Zebra GC420t - EPL".
  - **Zebra ZD220** on WAREHOUSELEADER, Windows printer "ZDesigner ZD220-203dpi ZPL".

  Both are 203 dpi and accept ZPL and EPL. The GC420t's Ethernet jack is unused, and its old address 192.168.1.12 does not answer. Zebra discontinued the GC420t in 2020 and ended support in 2023. Sending ZPL keeps a replacement Zebra a settings change, not a rewrite.
- **The print path works.** A raw ZPL label sent through the Windows print queue (winspool, RAW or XPS_PASS depending on driver version) printed on both printers. Label Connector kept working.
- **The draft label works.** The trial label was the whole label as one 1-bit graphic with the real logo. It printed cleanly on both printers, and its barcode decodes as Code 128 from photos.
- **Alignment:**
  - GC420t: within about 4 dots of centre.
  - ZD220: about 15 dots left and 10 dots high. Label Connector's own ZD220 label is shifted left by the same amount, so the sideways shift is the printer. It is not shifted up, because the ZD220 driver adds a top offset to Label Connector's jobs.
  - A +15 / +10 trial file exists for the ZD220 (`2026-11-30_skynet_label_test_zd220.zpl`) and has not been printed yet.
- **Today the two printers already print different labels.** Label Connector's ZD220 label is stretched vertically, puts the address about 0.06 in from the bottom edge, and adds a grey speckle across the face. The GC420t's version differs. SkyNet will print one layout on both.

---

## 3. Decisions Locked

| ID | Decision | Source |
|---|---|---|
| D-LABEL-01 | SkyNet becomes the source for product labels. Product data comes from Fishbowl through the bridge; QuickBooks Desktop and Label Connector are retired after the parallel run. | Matt, Nov 30 |
| D-LABEL-02 | The printers stay on USB at their warehouse PCs. A small print helper on each PC takes SkyNet's print jobs and hands them to the local Windows print queue. No network printing. | Matt, Nov 30 (no network cable) |
| D-LABEL-03 | The whole label is rendered once, as a 1-bit graphic at the printer's exact dots (812 × 305), and sent as one ZPL `^GF` graphic. The on-screen preview shows that same bitmap. What the user sees is what prints, dot for dot. | Proven on both printers, Nov 30 |
| D-LABEL-04 | Layout: the trial "draft v2" becomes template **product_4x1_5, version 1** (§6). Logo from the vector artwork (`Skybolt Logo_Black_top.ai`, black version). | Matt, Nov 30 |
| D-LABEL-05 | Second line = Fishbowl **ALT1 and ALT2 joined as `ALT1 / ALT2`**. If only one has a value, print that one. If neither, leave the line blank. | Matt, Nov 30 (Option 2) |
| D-LABEL-06 | The Details text on the Fishbowl product is not used. | Matt, Nov 30 |
| D-LABEL-07 | The user sees exactly what will print before printing: a live preview in the kiosk, including the second line. | Matt, Nov 30 |
| D-LABEL-08 | Barcode: Code 128 of the lot number, 2-dot bars, 100 dots tall, as today. If a lot's barcode cannot fit, printing is blocked with a plain message. | Matches today's label |
| D-LABEL-09 | Each printer gets its own nudge (X/Y dots) and darkness setting, set once from an alignment test print. | Nov 30 trials |
| D-LABEL-10 | Every print is logged: who, when, printer, product, second line, description, lot, quantity on label, copies, template version, and a hash of the exact bitmap. A reprint resends the stored label exactly. | AS9100 traceability |
| D-LABEL-11 | No AI anywhere in the label path. Labels are built from database fields through a fixed template. Template v1 needs Matt's sign-off before PROD printing. | Org rules |
| D-LABEL-12 | Users print from a **Label Printer Kiosk**: a narrow window (about 460 px wide) docked at the right edge of the screen, so Fishbowl and the kiosk sit side by side. Sign-in is by PIN, like SkyNet's other kiosks. | Matt, Nov 30 |
| D-LABEL-13 | Nothing is added to the SkyNet Mainframe. The kiosk holds printing, recent prints and reprints, and (admins only) printer settings. | Matt, Nov 30 |
| D-LABEL-14 | The print helper is a Windows PowerShell 5.1 service run by NSSM. It authenticates with a per-PC station token through the `label-station` Edge Function. Text prints in Arial. The bridge reads changed products every 5 minutes. The ALT fields ship in bridge 1.11.1, cut from `main`. | Matt, Nov 30 (defaults A, B, E, F, G) |
| D-LABEL-15 | Bridge line correction (amends D-LABEL-14): the ALT fields ship in 1.11.1 cut from `main`. The same change is carried onto the S17 branch as 1.13.x; that branch is at bridge 1.13.0 and carries the Fishbowl 26.11 work. | Batch 0 audit, Dec 1 |
| D-LABEL-16 | The 5-minute product read keeps its own cursor, separate from the one the 02:10 full sync uses to decide whether it has run. | Batch 0 audit: a shared clock would stop the nightly sync for good |
| D-LABEL-17 | The nightly full sync marks products no longer in Fishbowl as removed (`removed_at`), and clears the mark if one reappears. | Batch 0 audit: nothing marks deleted products today |
| D-LABEL-18 | The kiosk shortcut starts Chrome with its own profile (`--user-data-dir`), as the Traveler Kiosk launcher does. | Batch 0 audit: in a shared profile, kiosk sign-in replaces the office SkyNet session, and its idle sign-out logs the office user out |
| D-LABEL-19 | `label_stations` gets an explicit deny-all policy, as the PIN tables do, instead of an entry on the RLS guardrail allowlist. | Batch 0 audit: an allowlist entry would fail the security check on every branch that lacks it |

---

## 4. Defaults

Confirmed by Matt on Nov 30: A (PowerShell helper via NSSM), B (Edge Function and station token), E (Arial), F (5-minute product refresh), G (bridge 1.11.1 from `main`; bridge line corrected in D-LABEL-15); recorded as D-LABEL-14. C (a `label_printer` page role) and D (a Labels page under Armory) are replaced by the kiosk (D-LABEL-12, D-LABEL-13).

Still open. These hold unless Matt says otherwise:

| # | Question | Default | Why |
|---|---|---|---|
| H | How large are job payloads? | **Compress the label graphic.** The Batch 0 trial prints both ZPL compression forms, ACS and Z64, on both printers. Use one that both printers print; ACS is preferred, since every ZPL II printer reads it. If neither prints, send uncompressed (~60 KB) and clear payloads older than 90 days, keeping fields and hash. | Keeps the database small without losing the record. ACS takes the trial label from about 62 KB to 13 KB, Z64 to 5 KB. |
| I | What happens to lots not on hand in Fishbowl? | **Warn, allow printing** | Freshly finished lots may not be in Fishbowl yet. |
| J | Who can sign in to the kiosk? | Anyone with the new additional role **`label_printer`** (Jody Perine, Ashley Hall) or admin, using their existing kiosk PIN | Keeps the gate explicit while the kiosk stays quick. |
| K | When does the kiosk sign out? | **After 15 minutes idle**, plus a Switch user button. The signed-in name shows at the top. | It sits open all day beside Fishbowl. The Traveler Kiosk's 2 minutes would mean a PIN for nearly every label. Every print still records who printed it. |
| L | How does the kiosk window open? | **A desktop shortcut on each PC** opens Chrome in app mode (no tabs or address bar) at the right edge: `--app=…/label-kiosk?station=<PC>`, with `--window-size` and `--window-position` set for that monitor, and **its own Chrome profile** (`--user-data-dir`), as the Traveler Kiosk launcher does. | Same window, same place, every day. The `station` parameter makes the PC's own printer the default. The separate profile keeps the kiosk sign-in from ending an office SkyNet session on the same PC (D-LABEL-18). |
| M | How wide is the kiosk, and how big is the preview? | Laid out for **about 460 px wide** with no sideways scrolling. The preview is scaled to the kiosk width; tapping it shows the exact dots at full size. | Fits beside Fishbowl, with full size one tap away. |

---

## 5. Scope

### 5.1 In scope

- Bridge: read Fishbowl product custom fields ALT1–ALT4 into SkyNet, and refresh changed products every 5 minutes.
- Schema: printers, stations, print jobs, template approvals, the `label_printer` role, RLS, RPCs, and the `label-station` Edge Function.
- Front end: the label renderer (layout, logo, Code 128, ZPL builder, fit rules), and the Label Printer Kiosk with live preview, print, status, recent prints with exact reprint, and admin-only printer settings (register station, nudge, darkness, alignment test). Nothing on the Mainframe.
- Print helper and kiosk shortcut for both warehouse PCs, with an install checklist.
- Trials on TEST, template sign-off, PROD rollout, a two-week parallel run, and retiring Label Connector and QuickBooks Desktop.

### 5.2 Out of scope (later phases on the same foundation)

- Printing from an order's pick lines (Order Queue), with quantities from the order.
- Component labels Roger prints when parts come back to Jody and Ashley.
- Giza bag-lot labels, kit-lot labels, and Material Master receiving barcodes.
- Any label size other than 4.00 × 1.50 in.

---

## 6. The Label — Template product_4x1_5 v1

4.00 × 1.50 in at 203 dpi = **812 × 305 dots**. All positions are in dots from the label's top-left corner. Font sizes are em size in dots. Reference renders are in `Docs/labels/` (see §6.4).

### 6.1 Layout

| Element | Position | Font / size | Fit rule |
|---|---|---|---|
| Logo | x 40, y 20, 452 × 93 | 1-bit asset `label_logo_452x93.png` | Fixed |
| Part number (Fishbowl product number) | left 39, baseline 166 | Arial Bold 29 | Shrink 1 dot at a time to fit 470 wide, minimum 18 |
| Second line (`ALT1 / ALT2`) | left 39, baseline 196 | Arial Bold 25 | Shrink to fit 470 wide, minimum 16. Blank if no ALT1/ALT2. |
| Description (Fishbowl product description) | left 39, baseline 224, line pitch 23 | Arial 21 | Wraps at 732 wide (x 39–771), at most 2 lines |
| Footer: `9000 Airport Blvd. Leesburg FL 34788` · `skybolt.com` · `352-326-0001` | centred, baseline 276, gaps 31 and 25 | Arial 21 | Fixed |
| `LOT:` | x 524, baseline 44 | Arial 25 | Fixed |
| Lot value | x 604, baseline 44 | Arial 25 | Shrink to fit 24 dots inside the right edge, minimum 14 |
| Barcode (Code 128 of the lot) | x 524, y 58, height 100 | 2 dots per module | Maximum 268 wide (x 524–792). Leaves 32 dots of quiet zone on the left and 20 on the right. |
| `QTY:` | x 524, baseline 198 | Arial 28 | Fixed |
| Quantity on label | x 612, baseline 198 | Arial 28 | Fixed |
| TEST marks (TEST environment, and the alignment test) | Corner marks 14 dots inside each edge, 22 long, 3 thick. `TEST` in Arial Bold 22, right-aligned at x 768, baseline 43. | — | Always on when printing from TEST; never on PROD labels |

The second line at its normal size takes about 236 dots for `40S5-3S / 1142012-3`, well inside its 470.

### 6.2 What the preview warns about, and what blocks printing

| Condition | Result |
|---|---|
| Description needs more than 2 lines | **Block:** "Description too long for the label — shorten it in Fishbowl." |
| Lot barcode wider than 268 dots | **Block:** "This lot number is too long for a scannable barcode." Of the 2,556 on-hand lot numbers on Nov 30, three are blocked: `51493 - Not plated`, `303PASSIVATED`, `----------`. |
| Lot contains characters outside printable ASCII | **Block** (Code 128 sets B/C) |
| Part number or second line shrunk | Warn, shown under the preview |
| Lot not on hand in Fishbowl for this part | Warn, allow (Default I) |
| Device has no Arial | Warn, allow; job records "Arimo" |
| Printer offline (no heartbeat in 2 minutes) | Print button disabled, with the reason |

### 6.3 Code 128 rules and test vectors

Use subset C for digit runs where it is shorter, otherwise subset B. Checksum is mod 103; the stop pattern is 13 modules. The counts below cover the whole symbol (start, data, check, stop) and were checked against an independent barcode decoder. The renderer's unit tests must reproduce them.

| Lot | Modules | Width at 2 dots | Result |
|---|---|---|---|
| `12345` | 79 | 158 | fits |
| `1234` | 57 | 114 | fits |
| `123456` | 68 | 136 | fits |
| `141102288` | 101 | 202 | fits |
| `1190-112514` | 123 | 246 | fits |
| `2461-02524` | 123 | 246 | fits |
| `303279 M-3` | 123 | 246 | fits |
| `50346-012325` | 134 | 268 | fits (at the limit) |
| `FLN-1000009` | 134 | 268 | fits (at the limit) |
| `----------` | 145 | 290 | blocked |
| `303PASSIVATED` | 178 | 356 | blocked |
| `51493 - Not plated` | 222 | 444 | blocked |

Barcodes are drawn as whole-dot bars, never scaled. The renderer's tests check the exact symbols in Appendix A, not only the module counts.

### 6.4 Assets delivered with this plan (`Docs/labels/`)

- `label_logo_452x93.png`: the logo as printed, 1-bit, black = ink. Made from the vector artwork at 800 dpi, averaged down to dots, ink threshold 42%.
- `label_product_v1_reference.png` and `label_product_v1_reference_TEST.png`: reference renders at exact dots, for layout only. They were drawn with Liberation Sans, which has Arial's letter widths, so production glyphs will differ slightly.

---

## 7. Data

| Field | Source | Notes |
|---|---|---|
| Product number | `fb_products.product_num` (active, not removed) | Search also matches ALT1 and ALT2, so a user can find a part by its cross-reference number, as in Label Connector. |
| Second line | `fb_products.alt1`, `alt2` (new, Batch A) | Joined per D-LABEL-05. Printed exactly as Fishbowl holds it. Notes typed into ALT fields will print, and the preview shows them before printing. |
| Description | `fb_products.description` | Labels now print Fishbowl's wording, not QuickBooks'. See cutover gate 3 (§12). |
| Lot | Pick list from `fb_tags` with qty > 0 for the product's part (shows location and qty), or typed | Typed lots are allowed (Default I). |
| Quantity on label | Typed | Whole number ≥ 1 |
| Copies | Typed, default 1 | Sent as `^PQ` in one job |

ALT3 and ALT4 are read and stored, but nothing prints them. ALT4 holds the Cessna numbers.

---

## 8. Architecture and Print Path

1. **Render (browser).** The kiosk renders the label to an 812 × 305 1-bit bitmap with the renderer library. The preview is that bitmap drawn at 2×.
2. **Queue.** Print calls RPC `label_queue_print(...)`. It checks the role and the printer, then stores the job with fields, the ZPL payload and its SHA-256, at status `queued`.
3. **Build the payload.**
   - The format is `^XA`, then `^MD{darkness}` if the printer's darkness is not 0, then `^FO{x},{y}^GFA,...^FS`, then `^PQ{copies}`, then `^XZ`.
   - The printer's nudge moves the graphic's `^FO`. Blank edge columns and rows are trimmed so a nudged label never runs off the media. If a nudge would cut ink, block and say so.
   - Text never travels as ZPL fields; it is inside the graphic. So characters like `^`, `~`, `®` and `″` in a description cannot break the format.
4. **Claim.** The helper on the printer's PC polls `label-station` every 2 seconds with its station token. The function atomically claims the next queued job for that station's printers (`UPDATE … WHERE status='queued' … RETURNING`) and returns the payload.
5. **Send.** The helper writes the payload to the Windows printer through winspool, using data type RAW for v3 drivers and XPS_PASS for v4 drivers (the code from the Nov 30 trial). It waits for the spooler to clear the job.
6. **Report.** The helper reports `printed` or `failed` (with the spooler's status text). The kiosk polls the job and shows queued, printing, then printed or failed.
7. **Heartbeat.** Every 30 seconds the helper reports itself and each mapped printer as alive, along with its helper version. The page shows a printer as offline after 2 minutes without a heartbeat.
8. **Never reprint automatically.** A job claimed but not reported within 5 minutes becomes `unknown`: "Check the printer; reprint from History if needed." A person decides.

Each helper serves one environment, set in its config file. Trials point it at TEST; cutover repoints it at PROD.

---

## 9. Schema (Sketch)

The exact SQL is written after Batch 0. Claude applies it on TEST and verifies it; the PROD copy is delivered as a file for Matt to run.

- **`fb_products`:** add `alt1`, `alt2`, `alt3`, `alt4` (text) and `fb_modified_at` (timestamptz).
- **`label_stations`:** `id`, `name` (PC name), `token_hash`, `is_active`, `last_seen_at`, `helper_version`, `created_by`, `created_at`, `notes`. **Service-role only**, through an explicit deny-all policy (as the PIN tables use), so no guardrail allowlist change is needed (D-LABEL-19). A read view without `token_hash` serves the UI.
- **`label_printers`:** `id`, `station_id`, `display_name`, `windows_printer_name`, `model`, `dpi` (203), `offset_x`, `offset_y`, `darkness_adj` (−30…30), `is_active`, `last_seen_at`, timestamps.
- **`label_template_approvals`:** `template_code`, `version`, `approved_by`, `approved_at`, `notes`. On PROD, the RPC refuses a template version that has no approval row.
- **`label_print_jobs`:** `id`, `printer_id`, `station_id` (at claim), `environment`, `template_code`, `template_version`, `font_used`, `fb_product_id`, `product_num`, `alt_line`, `description`, `lot_number`, `lot_on_hand`, `qty_on_label`, `copies`, `payload`, `payload_sha256`, `warnings` (jsonb), `status` (`queued` / `claimed` / `printed` / `failed` / `unknown` / `cancelled`), `requested_by`, `requested_at`, `claimed_at`, `finished_at`, `error`, `reprint_of`. Soft delete only.
- **RLS:** SELECT on printers and jobs for authenticated office users. Inserts only through `label_queue_print` (role `label_printer` or admin). Status changes only through the Edge Function (service role). Every new function revokes EXECUTE from PUBLIC **and** anon, then grants to authenticated and service_role (D-ASM-36 rule).
- **Role:** add `label_printer` to the additional-roles list, and grant it to Jody Perine and Ashley Hall. It gates kiosk sign-in (Default J), which reuses SkyNet's existing kiosk PIN sign-in (confirmed in Batch 0).

---

## 10. Batches

Batch 0 is read-only: no writes anywhere.

### Batch 0 — Audits (Claude, Matt and CC)

1. **Fishbowl ALT fields** — done Nov 30, on the live server.
   - Custom fields sit in `product.customFields`: one JSON object keyed by field number, each entry holding a name, a type and a value. Live numbering is ALT1 5, ALT2 6, ALT3 7, ALT4 8, Original Price 16. An empty field has no `value` key.
   - Still open: query 1 on the 26.11 sandbox (SKYFB-TEST), to confirm the same shape there.
2. **ALT words moved to ALT3** — done Dec 1.
   - 68 products' notes moved from ALT1/ALT2 to ALT3 through the Fishbowl Product import, after a one-product test.
   - A re-export confirmed that only those 68 products changed, and only in ALT1–ALT3.
   - Six were left by agreement: four SK21R17 parts whose ALT3 was in use, and the two SK40S41 range products.
   - Active products printing a second line: 1,282 (ALT1 on 1,251, ALT2 on 785).
3. **CC read-only audit** — done Dec 1: `Docs/Implementation_Plans/Label_Printing_Batch0_Audit.md`. Its findings are D-LABEL-15…19 and the Batch A–D changes below.
4. **Compression trial** — open. `2026-11-30_skynet_label_test_compression.zpl` on both printers (Default H).
5. **ZD220 alignment** — open. `2026-11-30_skynet_label_test_zd220.zpl` on WAREHOUSELEADER.

### Batch A — Bridge: ALT fields and fresh products

- Migration A on TEST: the `fb_products` columns.
- Bridge 1.11.1, cut from `main` (Default G, D-LABEL-15):
  - Read ALT1–ALT4 from `product.customFields` **by field name**, not number, plus `dateLastModified`, into `fb_products`. A field without a `value` key is blank.
  - Run an incremental product read every 5 minutes on **its own cursor** (D-LABEL-16). The 02:10 full sync's cursor is never touched by it.
  - Keep the nightly full sync. It now marks products missing from Fishbowl as removed, and clears the mark if one reappears (D-LABEL-17).
- Install checklist for skyserver, with step-by-step PowerShell for the `D:\SkyNetBridge` zip and an NSSM restart.
- **Bridge line coordination.** `test` and the S17 branch carry bridge 1.13.0, including the Fishbowl 26.11 work. 1.11.1 is cut from `main`, and the same change is carried onto the S17 branch as 1.13.x. Verify the ALT read against the 26.11 sandbox before the live Fishbowl upgrade.
- Verify:
  - ALT values for SK40S5-3S match Fishbowl: `40S5-3S`, `1142012-3`, and ALT4 `S2319C3. S3413-103`, exactly as stored.
  - Counts on active products match Fishbowl: ALT1 1,251, ALT2 785, a second line on 1,282.
  - A product edited in Fishbowl appears in SkyNet within 5 minutes.
  - After a day of 5-minute reads, the 02:10 full sync still runs.
  - A product deleted in Fishbowl gets `removed_at` at the next full sync.

### Batch B — Schema, RPCs and the station function

- Migration B on TEST: tables, view, RLS (an explicit deny-all policy on `label_stations`, D-LABEL-19; no guardrail allowlist change), `label_queue_print`, the role.
- Kiosk sign-in:
  - Add a `label` kiosk type to `kiosk-authenticate` that admits `label_printer` and admins.
  - Add `label_printer` at `App.jsx:301`, so a label printer can set a kiosk PIN.
- Edge Function `label-station` with actions claim, report, heartbeat. It authenticates itself, so it deploys with `--no-verify-jwt` and checks the station token against `token_hash`.
- Verify:
  - The token is never readable by authenticated users.
  - A station only receives jobs for its own printers.
  - The claim is atomic: two helpers polling at once never both get the same job.
  - anon cannot execute any new function.

### Batch C — Renderer and the Label Printer Kiosk

- **`src/lib/labels/`:**
  - The renderer for `product_4x1_5` v1 (§6.1), including the fit rules and warnings.
  - The Code 128 encoder.
  - The logo asset.
  - The ZPL builder (nudge, trim, darkness, copies, compression per Default H).
- **Unit tests** (Node's built-in `node:test`, as the repo uses; no new test or barcode library):
  - The Code 128 encoder against the exact symbol values and bar/space patterns in Appendix A. Each was decoded by an independent reader when it was made.
  - A byte-exact ZPL check for a known bitmap.
  - The nudge-trim rule, including "would cut ink → block".
  - The §6.2 fit, block and warn rules, as pure functions with measured text widths passed in.
- **Text drawing** runs only in the browser, so the kiosk gets an admin-only **proof sheet**, on TEST only. It renders the §6.3 lots and the longest description and second line at exact dots, for a visual check. The barcodes are scanned in Batch E.
- **Label Printer Kiosk**, on its own route (per the Batch 0 audit, for example `/label-kiosk`), laid out for about 460 px wide (Default M):
  - **Sign-in:** PIN sign-in for `label_printer` and admins. The signed-in name shows at the top, with a 15-minute idle sign-out and a Switch user button (Defaults J, K).
  - **Print:**
    - Product search (number, ALT1, ALT2).
    - The lot pick list or a typed lot.
    - Quantity on label and copies.
    - Printer, defaulting to this PC's printer from `?station=`.
    - A **live preview** scaled to the kiosk width, with warnings under it. Tapping it shows the exact dots at full size.
    - The Print button, with live job status.
  - **Recent:** this station's last 25 prints, filterable by product or lot. **Reprint** resends the stored payload exactly, after showing it in the preview.
  - **Printers (admin only):**
    - Register a station, showing its token once.
    - Map Windows printer names; set nudge and darkness.
    - **Print alignment test**: the corner-mark label at the current nudge.
    - Online / offline status and helper version.
- Nothing is added to the Mainframe or the toolbar (D-LABEL-13).
- TEST environment: the TEST marks are forced on every label.

### Batch D — Print helper

- `C:\SkyNetLabels\`: the helper script, `config.json` (environment URL, station token, printer map), `nssm.exe`, and a rolling log.
- The helper uses Windows PowerShell 5.1 and forces TLS 1.2. It uses the winspool sender from the Nov 30 trial (RAW or XPS_PASS by driver version) and the claim, report and heartbeat loop from §8.
- Install checklist, step by step, for DESKTOP-KVRRP69 and WAREHOUSELEADER:
  - Copy the folder and paste the station token.
  - Install the service with NSSM.
  - Confirm the heartbeat in the kiosk's Printers tab.
  - Create the kiosk shortcut (Default L), with its own Chrome profile. Check that the window opens at the right edge beside Fishbowl, and that signing in to the kiosk doesn't sign anyone out of an office SkyNet tab.
- Verify on one PC first that the service account can print to the USB printer. If LocalSystem cannot, fall back to a scheduled task at logon under the warehouse user.

### Batch E — Trials, sign-off and cutover

1. On TEST:
   - Alignment test on both printers; set the nudges.
   - Compare darkness with a Label Connector label side by side and set `darkness_adj`.
   - Scan the barcodes with a warehouse scanner.
2. Jody and Ashley print a day's worth of real labels from TEST. They carry the TEST mark and are not used on product.
3. **Template v1 sign-off by Matt**: the row in `label_template_approvals`.
4. PROD:
   - Matt runs migrations A and B, and deploys `label-station` in the dashboard.
   - Push to `main` (Amplify).
   - Repoint both helpers' config to PROD.
5. Parallel run (§12), then retire.
6. Test script delivered as `.docx` in the S3 Batch D style.

---

## 11. Test Checklist (Summary)

- [ ] Preview equals print: the hash of the previewed bitmap equals `payload_sha256` for the printed job.
- [ ] SK40S5-3S prints `40S5-3S / 1142012-3` on the second line; a product with only ALT1 prints ALT1 alone; a product with neither prints a blank line.
- [ ] Search by `1142012-3` finds SK40S5-3S.
- [ ] Longest description in the price book (SKN4-4S SET, 115 characters) fits in two lines.
- [ ] Blocked cases block with the stated messages (§6.2).
- [ ] Lot pick list shows only on-hand lots for the product's part; a typed lot not on hand warns.
- [ ] Copies = 5 prints five labels from one job.
- [ ] Both printers: corner marks even after nudges; barcode scans with a warehouse scanner.
- [ ] Helper stopped: printer shows offline within 2 minutes; Print is disabled.
- [ ] Helper killed mid-job: job goes to `unknown` after 5 minutes and is never reprinted automatically.
- [ ] Reprint from History matches the original byte for byte.
- [ ] Label Connector still prints on both PCs while the helper runs (parallel run).
- [ ] Kiosk at about 460 px wide: no sideways scrolling; preview readable; tapping it shows the exact dots.
- [ ] A user without `label_printer` cannot sign in to the kiosk; idle sign-out after 15 minutes; every job records who printed it.
- [ ] The ACS (or Z64) compressed payload prints identically to the uncompressed trial on both printers.
- [ ] Nothing new appears on the Mainframe or the toolbar.
- [ ] Kiosk sign-in and idle sign-out never end an office SkyNet session on the same PC.
- [ ] After a day of 5-minute product reads, the 02:10 full sync still runs; a product deleted in Fishbowl is marked removed.
- [ ] TEST labels always carry the TEST mark; PROD labels never do.

---

## 12. Cutover Gates

1. Both printers print the signed-off template v1 from PROD with correct alignment and darkness.
2. Template v1 approved (D-LABEL-11).
3. **Description content.** Labels now print Fishbowl's description. Wording that lives only in QuickBooks Desktop item descriptions (for example the NASM references) has been carried into Fishbowl through the description-alignment work. Export the QuickBooks item list first as the input.
4. **Two weeks of parallel run:** Jody and Ashley print from SkyNet, with Label Connector kept as the fallback. Any label they reprint in Label Connector is a defect to look at.
5. **Retire:**
   - Export a final copy of the QuickBooks Desktop item list for the record.
   - Uninstall Label Connector on both PCs.
   - Cancel the Accuware subscription.
   - Retire the QuickBooks Desktop company file.

---

## 13. Risks and Open Items

| Risk | Handling |
|---|---|
| ZD220 offset not yet confirmed | Batch 0 step 4; the nudge is a per-printer setting, not a code change |
| Fishbowl ALT fields contained notes, not part numbers | Done Dec 1: 68 products' notes moved to ALT3, and a re-export showed nothing else changed. Six were left by agreement. The preview shows anything new. |
| Description wording changes from QuickBooks' to Fishbowl's | Cutover gate 3 |
| Shop PC service account cannot reach the USB printer | Batch D fallback to a scheduled task at logon |
| Payload storage growth | Default H (compression or 90-day payload clearing) |
| Driver updates change v3/v4 behaviour | The helper reads the driver version on every job, as the trial script did |
| Three on-hand lot numbers cannot make a scannable barcode | Blocked with a message; fix the lot in Fishbowl if those parts need labels |
| The Fishbowl 26.11 upgrade changes how custom fields are stored | Batch 0 query 1 runs on the 26.11 sandbox; re-verify the bridge's ALT read there before the live upgrade |
| Two bridge lines in flight (1.11.1 from `main`; 1.13.x on the S17 branch with the Fishbowl 26.11 work) | The change is carried onto the S17 branch; Batch A verifies both |

---

## 14. Spec and Documentation

- Spec: new section "Label Printing" (data, template, print path, helper, roles), plus Decisions table rows D-LABEL-01…19 and any added in batches.
- `Docs/Decisions.md`: each batch's CC prompt appends its D-LABEL entries as its final step.
- `Docs/labels/`: the assets in §6.4 and the helper install checklist.

---

## 15. Definition of Done

- Jody and Ashley print product labels from the Label Printer Kiosk on both printers, with the live preview, for two weeks without falling back to Label Connector.
- Every label printed is in `label_print_jobs` with its fields and bitmap hash.
- Label Connector is uninstalled, the Accuware subscription is cancelled, and the QuickBooks Desktop company file is retired, with a final item-list export kept.
- Spec and Decisions.md are updated, and this plan is renamed `Label_Printing_Implementation_Plan_CLOSED.md` with a closeout section.

---

## Appendix A — Code 128 Test Vectors

**Encoding rule.** The tests depend on this; other valid encodings would produce different bars.

- **All digits** (2 or more): start in subset C and encode pairs from the front. If the count is odd, switch to B (`100`) for the last digit.
- **Otherwise**, scan left to right. A run of digits goes into C when it is 4 or more at the start or end of the lot, or 6 or more in the middle. When such a run is odd and does not start the lot, its first digit stays in B before switching (`99`). When it is odd at the start, pairs come from the front and the last digit goes in B. Everything else is subset B.
- Start B = 104, start C = 105. Code C = 99, code B = 100.
- Check value = (start + Σ position × value) mod 103.
- Stop pattern `2331112`.

Values below include the start and check values. Widths are bar/space module widths, starting with a bar, from start through stop.

| Lot | Symbol values | Bar/space widths |
|---|---|---|
| `12345` | 105 12 34 100 21 54 | `2112321122321311231141312132123111232331112` |
| `1234` | 105 12 34 82 | `2112321122321311231212412331112` |
| `123456` | 105 12 34 56 44 | `2112321122321311233311211321312331112` |
| `141102288` | 105 14 11 2 28 100 24 79 | `2112321222312312122222213221121141313112221341112331112` |
| `1190-112514` | 105 11 90 100 13 99 11 25 14 54 | `2112322312122141211141311221321131412312123211221222313111232331112` |
| `2461-02524` | 105 24 61 100 13 16 99 25 24 99 | `2112323112222214111141311221321231221131413211223112221131412331112` |
| `303279 M-3` | 105 30 32 79 100 0 45 13 19 10 | `2112322121232321211341111141312122221131231221322211322213122331112` |
| `50346-012325` | 105 50 34 100 22 13 99 1 23 25 38 | `2112322311311311231141312231121221321131412221223121313211221323112331112` |
| `FLN-1000009` | 104 38 44 46 13 17 99 0 0 9 47 | `2112141323111321311133211221321232211131412122222122222212131331212331112` |
| `----------` | 104 13 13 13 13 13 13 13 13 13 13 98 | `2112141221321221321221321221321221321221321221321221321221321221324113112331112` |
| `303PASSIVATED` | 104 19 16 19 48 33 51 51 41 54 33 52 37 36 49 | `2112142211321231222211323131211113232131132131132313113111231113232133111321131123132113312331112` |
| `51493 - Not plated` | 105 51 49 100 19 0 13 0 46 79 84 0 80 76 65 84 69 68 44 | `2112322131132113311141312211322122221221322122221133211341111241122122221112422211141211241241121122141412211321312331112` |
