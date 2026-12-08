# S17 D4 probe — picking a lot from wherever it is (Fishbowl 26.11 sandbox)

**Run:** December 8, 2026, by Claude Code, for Matt Bowers. **Draft until Matt approves it.**
**Target:** the Fishbowl 26.11 sandbox (`http://192.168.1.59:2456`), a copy of the live database. Checked before anything else on every run: version 26.11, company `SANDBOX 26.11 - NOT LIVE`. The live Fishbowl and SkyNet (TEST and PROD) were not touched.
**Script:** `tools/fishbowl-bridge/scripts/probe-sandbox-fulfill.mjs wrong-location <phase>` (phases `read`, `setup`, `route1`, `route2`, `fulfill`; `route2` was not run). Run log: `tools/fishbowl-bridge/logs/probe-sandbox-location.jsonl`; the route 1 request and answer: `logs/probe-location-route1-1796755694088.json` (both git-ignored, redacted).
**Why:** on TEST on December 7, 2026 (AB-00032) the automatic post refused because the machined lots had been added to Receiving, where Skybolt keeps stock, while Fishbowl's pick start had sourced the work order's lines from Stock (D-ASM-62). Matt moved the lots by hand.

## Verdict

| Question | Answer | Evidence |
|---|---|---|
| What decides the source location of a started work-order pick line? | **The REST pick start assigns it.** No default location is set for any of the parts looked at; with none, the start chose Stock for all four SKYTEST components. Whether Stock won because it holds the stock or because it sorts first in the group, the probe cannot tell. | §1 |
| Did the situation reproduce? | **Yes.** STUD lot `SBX-LOC-0001` was only in Receiving; the start sourced the STUD line from Stock. | §3, setup |
| Route 1: can the pick save re-point the line to where the lot is? | **Yes, cleanly.** SavePickRs 1000; the line Finished from the Receiving tag; the inventory log shows the STUD leaving Receiving. | §3, route 1 |
| Route 2: move the lot first? | **Not run** — route 1 worked. The move call exists (§2) and was not called. | — |
| Does the fulfill then consume the recorded lot? | **Yes.** The work order consumed `SBX-LOC-0001` and received `SBX-LOC-F1` into Receiving. | §3, fulfill |

**Route proven: re-pointing the line in the pick save** — the line's `Location` and its `Tag.Location` set to the lot's location. Bridge 1.15 uses it (D-ASM-69).

## 1. How Fishbowl chooses the source (read-only)

- **Location group 1 "Main"**, in sort order: Stock (location 1, sort 10000, type 10, its type's default), Shipping (2, 10001), Receiving (3, 10002, type 30, its type's default), plus Production (3315, type 80) and Assembly (3316). All pickable.
- **System properties:** "Pick Tag Selection" = 2, "Pick Multi Location Groups" = false, "Default Pick Orders" = 5. Their exact meaning is not documented in what was read.
- **Default locations** (`defaultlocation`: id, locationGroupId, locationId, partId): **no row** for the four SKYTEST components, nor for the three real machined components compared (SK4PB6, SK26PB3, SK4PB7-4037SP). In group 1, 101 parts default to Receiving and 62 to Stock.
- **On hand:** SKYTEST CUP / PIN / SPRING / STUD in Stock 971 / 821 / 821 / 971; STUD also 2 in Receiving. Real parts: SK26PB3 18,677 in Stock only (its pick lines source Stock); SK4PB6 532 in Stock and 49,850 in Receiving (its lines source Receiving); SK4PB7-4037SP 8,179 in Receiving (its lines source Receiving).
- **Recent work-order pick lines, all parts:** sourced Receiving 3,588, Stock 311, none 79.
- **The audit (`pickitem_aud`) shows two paths:**
  - Lines finished by a person go Entered (10) → Finished (40) directly; their source is set at the finish to where the person picked the tag.
  - SKYTEST lines started over REST go Entered → Started (20) with `srcLocationId` 1 (Stock) → Finished. Examples: AB-00032's STUD line 131646, AB-00033's line 131739.
- **So the REST start (`POST /api/picks/:id/start`) assigns the source.** The API docs only say "Each pickable item is assigned a source location". With no default location for the part, it chose Stock, which both holds the SKYTEST stock and sorts first. The real parts' sources say where people picked, not what the start would choose.

## 2. What GetPickRq says about locations, and the move call (read-only)

**Location fields on a started line** (from GetPickRq):

- `Location` — the source. It has every field: `LocationID`, `TypeID`, `Name`, `Description`, `CountedAsAvailable`, `Default`, `Active`, `Pickable`, `Receivable`, `LocationGroupID`, `LocationGroupName`, `SortOrder`, and `TagID` / `TagNumber` (the location's own tag: Stock tag 1, Receiving tag 3).
  - `Default` appears only on a location that is its type's default. Stock and Receiving carry it; Production (defaultFlag false) comes back without it.
- `Tag` — a placeholder (`TagID` −1) before the finish.
- `DestinationTag.Tag.Location` — Production (3315), tag 102040.
- `SlotNumber` — "1".
- `AvailablePickLocations.LocationID` — 3315.
- `LocationGroupID` 1 at the pick level.

**Location tags** are `tag.typeId = 10`: Stock tag 1, Receiving tag 3, Production tag 102040.

**The move call exists.** Read from the API documentation inside the web app bundle (`/assets/index-DdtuTQlM.js`, saved under `logs/probe-sandbox-apidocs/`):

```
POST /api/parts/:id/inventory/move
{ sourceLocation: { id }, location: { id }, quantity, uom: { id }, note, customer, class, date,
  trackingItems: [ { partTracking: { id }, value } ] }
```

The documented answer is `{}`. It was not called.

## 3. Writes (each listed before it was sent; one piece; `SBX-` lots; `SKYTEST-` parts)

| # | Call | Answer | Result |
|---|---|---|---|
| 1 | `POST /api/parts/11809/inventory/add` — 1 `SKYTEST-STUD`, lot `SBX-LOC-0001`, location 3 (Receiving), `unitCost` "0.153913889" (its Fishbowl average, the D3a2 add) | 200 | Tag 105384 (#141776) in Receiving; inventory log 253707 `adj:inc` at location 3 (the log stood at 253706 before the probe). |
| 2 | `POST /api/manufacture-orders` (`SBX-LOC-01`, group 1, BOM 2407, quantity 1), then `POST …/5806/issue` | 200, 200 Issued | MO 5806; work order 9318 `SBX-LOC-01:001`; pick 21612 `WSBX-LOC-01:001`. |
| 3 | `POST /api/picks/21612/start` | 200 | All four lines Started (20), **source Stock (1)**, including STUD. Situation reproduced. |
| 4 | `POST /api/legacy/external/GetPickRq`, then `…/SavePickRq` — **route 1** | SavePickRs 1000 / 1000 | Pick Finished (below). |
| 5 | `GET /api/work-orders/9318` (read), then `POST /api/work-orders/9318/fulfill` — 1 produced, 0 scrapped, lot `SBX-LOC-F1`, destination 3, no `rawGoods` | 200 Fulfilled | Below. |

### Route 1 — what was sent

The pick as GetPickRq returned it, with each line finished the way the handler already did it (probe 1's body). The one difference is the STUD line 131743:

- its `Location` **and** its `Tag.Location` were set to Receiving, with every field as GetPickRq gives a location:
  ```
  { LocationID: 3, TypeID: 30, Name: "Receiving", Description: "The staging area for receiving.", CountedAsAvailable: true,
    Default: true, Active: true, Pickable: true, Receivable: true, LocationGroupID: 1, LocationGroupName: "Main",
    SortOrder: 10002, TagID: 3, TagNumber: "3" }
  ```
- it was finished (`Status` 40) on tag 105384 with tracking `SBX-LOC-0001`.

The other three lines stayed on Stock tags:

| Part | Lot | Tag |
|---|---|---|
| CUP | 100147 | 104629 |
| PIN | 54285 | 104631 |
| SPRING | 100512 | 104627 |

### Route 1 — what changed

- **SavePickRs** returned the STUD line with `Location` 3 Receiving.
- **The pick line, read back by SQL.** STUD line 131743:
  - status 40;
  - `srcLocationId` **3**, `srcTagId` **105384**, tracking `SBX-LOC-0001`;
  - staging tag 105388 in Production (3315), qty 1, committed 1.

  The emptied Receiving tag 105384 was deleted. The other lines: `srcLocationId` 1, on their Stock tags, staging tags 105385–105387.
- **The inventory log, `yld` rows** (pick items, `tableId` −1515431424):

  | Row | Part | From | To |
  |---|---|---|---|
  | 253708 | CUP | Stock (1) | Production (3315) |
  | 253709 | PIN | Stock (1) | Production (3315) |
  | 253710 | SPRING | Stock (1) | Production (3315) |
  | 253711 | STUD | **Receiving (3), tag #141776** | Production (3315), tag #141780 |

### The fulfill — what changed

- MO 5806 Fulfilled.
- Every work-order item used 1; the finished good used 1 and scrapped 0.
- **Work-order tracking** (the woitem rows' lots, `tableId` −355941248):

  | Part | Lot |
  |---|---|
  | STUD | **SBX-LOC-0001** |
  | CUP | 100147 |
  | PIN | 54285 |
  | SPRING | 100512 |
  | Finished good | `SBX-LOC-F1` |

- **Inventory log:**
  - `csm` rows 253712–253715: −1 each, from the Production staging tags;
  - `rcv` row 253716: `SBX-LOC-F1` into Receiving, tag 105389.
- `SBX-LOC-0001` has nothing left on hand.

## 4. Things to know

- **Tag numbers are reused.** The finished lot's new tag 105389 took number #141776, the number of the STUD tag the pick emptied. The bridge compares tag **ids** and location ids, never tag numbers.
- **Default is left out for a non-default location.** The handler copies GetPickRq's shape: when it re-points a line to a location that is not its type's default, it leaves `Default` out, as GetPickRq does. Only Receiving, a default location, was tried on the sandbox.
- **Not settled by this probe:**
  - why the start chose Stock;
  - whether setting a default location (`defaultlocation`) per part would make the start choose Receiving.

  Bridge 1.15 does not depend on either.

## 5. Left in the sandbox

- MO `SBX-LOC-01` (5806), Fulfilled; work order 9318; pick 21612 Finished.
- Finished lot `SBX-LOC-F1`: 1 in Receiving (tag 105389).
- CUP 100147, PIN 54285 and SPRING 100512: each 1 less in Stock.
- STUD lot `SBX-LOC-0001`: added and consumed, 0 on hand.

Nothing was retried. No write failed.
