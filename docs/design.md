---
name: nhtsa-vehicle-safety-mcp-server
status: researched
priority: high
difficulty: low
category: transportation
api_docs: https://www.nhtsa.gov/nhtsa-datasets-and-apis
---

# nhtsa-vehicle-safety-mcp-server

## Overview

The server combines NHTSA's public vehicle APIs with Office of Defects Investigation (ODI) archives. It uses JSON endpoints for vehicle recalls, complaints, NCAP ratings, VPIC vehicle identification, manufacturer communications and safety documents. Bulk files supply investigation associations, broad recall searches, quarterly and annual completion reports and Standing General Order crash reports. No API key is required.

NHTSA exposes two API layers: **vehicle-scoped endpoints** (`/recallsByVehicle`, `/complaintsByVehicle`) that return the complete result set for a make/model/year with no pagination, and **base collection endpoints** (`/recalls`, `/complaints`, `/investigations`) that are paginated and sortable but do not reliably filter by make/model. A newer **`/products/`** API provides valid make/model/year discovery for each issue type. Vehicle lookups use the vehicle endpoints. Investigation associations and broad recall filters use ODI files. The investigations API supplies the list of open IDs.

The server reads JSON with native fetch, buffers compressed ZIP archives before streaming through inflate and parses each crash-report CSV with `csv-parse`. Zod validates incoming records.

---

## General Workflow

1. **Identify** the vehicle -- by make/model/year, VIN, or campaign number
2. **Assess safety** with `nhtsa_get_vehicle_safety` for the combined picture (recalls, complaint trends, crash ratings, investigations) or drill into a specific domain
3. **Investigate** specific recalls via `nhtsa_search_recalls`, complaints via `nhtsa_search_complaints`, or decode a VIN with `nhtsa_decode_vin`
4. **Compare** vehicles using safety ratings or recall history

`nhtsa_get_vehicle_safety` is the primary entry point -- it combines data from multiple APIs into a single safety profile. The other tools are for focused queries or when the combined view is too broad.

---

## Tools

The framework resolves `year` to `modelYear` on all nine tools and `vins` to `vin` on `nhtsa_decode_vin` before validation. Using both spellings of one field returns a conflict hint before any fetch. Only canonical names appear in `tools/list`.

Vehicle requests normalize pasted Unicode dashes and nonbreaking spaces. Local comparisons also fold curly quotes. Preserve apostrophe spelling on VPIC requests because registered names can distinguish straight and curly forms. Whole makes in the recall and investigation files ignore spaces and hyphens. Models retain separators. A successful empty live vehicle lookup can trigger one alternate make spelling per source. That request has its own 10-second bound. If it fails, keep the empty answer and name the unchecked spelling in the notice, since most two-word makes have no second spelling on file. `dataset_models` reads both spellings of each live list and merges them because NHTSA can split one make's models between them. A miss after applying local filters does not justify a second request. The `makes` filter preserves literal substring searches and also compares whole names across separators.

Complaint, recall, bulletin, crash report and investigation queries require every term as a case-insensitive substring, in any order. Paired double quotes group phrases. A term must fit within a field, but different terms can match different fields. A blank query is unset and quotes alone match nothing. Exact investigation IDs and campaign numbers ignore spaces and dashes, including typographic dashes. Keep separators in free text.

### `nhtsa_get_vehicle_safety`

Get a comprehensive safety profile for a vehicle. Combines recalls, complaint summary, NCAP crash test ratings, and the defect investigations covering the vehicle into a single response. Use this as the default when a user asks about vehicle safety, reliability, or "should I buy this car?"

Internally calls the Safety Ratings, Recalls, and Complaints APIs, reads the investigation index `nhtsa_search_investigations` shares (`FLAT_INV.zip`, waiting at most 30 s for a cold load), and merges the results. For a vehicle NCAP never rated, `safetyRatings` comes back as an empty array beside the recalls and complaints.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `make` | string | Yes | Vehicle manufacturer (e.g., "Toyota", "Ford"). Case-insensitive. |
| `model` | string | Yes | Vehicle model (e.g., "Camry", "F-150"). Case-insensitive. |
| `modelYear` | integer | Yes | Model year (e.g., 2020). |
| `includeSummary` | boolean | No | Full recall text by default. False keeps consequences and advisories, drops summaries and remedies, and keeps notes only when there is no summary. Only rows that omit available text list those fields in `omittedText`. |

**Returns:** `safetyRatings` (overall, frontal, side, rollover stars, available rollover probabilities, ADAS features, safety concerns, test notes and recommended features), `recalls[]` (campaign number, manufacturer, component, report date, the do-not-drive, park-outside, and over-the-air-update advisories, and `summary`, `consequence`, `remedy`, and `notes`, each omitted when the record leaves it blank), `complaintSummary` (total count, every component by frequency, crash/fire/injury/death counts), `investigations[]` (`nhtsaId`, `investigationType`, `investigationTypeName`, `status`, `statusName`, `subject`, `openDate`, `closeDate`, `recallCampaigns`, and `matchedModels`, the model names on the matching associations; every match, newest opened first, unpaged, no summary. Read available summaries with `nhtsa_search_investigations` by `nhtsaId`), and `sectionStatus` plus warnings so an upstream outage is not read as a clean record. `sectionStatus.investigations` is `available` or `unavailable`: with no cached data, an investigation file that failed to load, or is still loading after 30 s, adds a warning and omits `investigations`; it never fails the call. Includes `vehicleId` for follow-up Safety Ratings queries. Enrichment carries `effectiveQuery` and a `notice` when every section matched nothing (investigations that failed or are still loading leave the other three to decide), or when recalls or complaints matched nothing while another section had records; it points at `nhtsa_lookup_vehicles` with `operation="dataset_models"` and names the tag each dataset's names carry (`recalls`, `products`, `ncap`), since NHTSA's datasets can file one vehicle under different model names, and when investigations are empty it adds that any listed name works for them. An expired index keeps investigations available with the last successful load time. Empty NCAP ratings or investigations alone raise no model-name notice, because NCAP rates only some vehicles and most vehicles have no investigation.

### `nhtsa_search_recalls`

Search recall campaigns by campaign number, by vehicle, or across every campaign. Use for questions about specific recalls, recall history for a vehicle, a known campaign number, or "which campaigns did this make issue since a date".

Three modes, chosen by which inputs are present:

- **Campaign:** `campaignNumber` returns the campaign with every vehicle it covers. A 6-character number (e.g., "00V419") returns every campaign it covers, grouped by full campaign number and sorted.
- **Vehicle:** a full make, model and model year without `component`, `advisory` or `query` return all Recalls API rows in NHTSA order by default. Either paging field requests a page after date filtering, sorted by received date descending then campaign number descending. These pages carry `pageScope: "vehicle"` and retain the text.
- **Broad:** one or more vehicle, date, component, advisory or text filters without a campaign number. A component, advisory or text filter selects the files even with a complete vehicle. One association must carry all vehicle filters. The whole make and model match case-insensitively. The recall names in `dataset_models` come from these files. Component and advisory filters apply to the campaign. Results page newest received first and omit narrative fields unless `includeSummary` is true.

Supports inclusive `dateRange` filtering in every mode. The NHTSA API does not natively support date-range queries, so the server filters normalized received dates locally. Bounds must be calendar-valid `YYYY-MM-DD`, with `after` on or before `before`; blank bounds are unset. Active bounds exclude records without a usable received date. An existing result filtered to zero carries date-bound recovery, distinct from a genuine upstream miss.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `campaignNumber` | string | No | NHTSA campaign number (e.g., "20V682000"). When provided, returns the campaign detail plus every vehicle it covers; a 6-character number returns every campaign it covers. Mutually exclusive with vehicle, component, advisory and text filters. |
| `make` | string | No | Whole vehicle make in either search mode. |
| `model` | string | No | Whole model name in either search mode. |
| `modelYear` | integer | No | Model year in either search mode. |
| `dateRange` | object | No | Inclusive received-date bounds in every mode: `{ after?: string, before?: string }`, calendar-valid `YYYY-MM-DD`. A bound alone is a broad search. Blank bounds are unset; inverted ranges are rejected before upstream work. |
| `includeSummary` | boolean | No | Include `summary`, `consequence`, `remedy`, and `notes` in broad-search rows. Default false; lookups always return the text and accept the flag without effect. A campaign's text can run past a thousand characters, so pair this with a small `limit`. |
| `component` | string | No | Broad only. Case-insensitive substring of any single campaign component. The API may show a different component in a lookup. |
| `advisory` | string | No | Broad only. Select campaigns issued with `do_not_drive` or `park_outside`. |
| `query` | string | No | Broad search across summary, consequence, remedy, notes and `manufacturerCampaignNumber`, including hidden text. |
| `includeDocuments` | boolean | No | With a campaign number, request linked documents. Otherwise true adds guidance. |
| `documentQuery` | string | No | Match terms and quoted phrases in a document title or file name. Requires `includeDocuments`; blank values are unset and emit no notice. |
| `documentLimit` | integer | No | Links per record. Default 100, maximum 5,000. |
| `documentOffset` | integer | No | Matching links to skip per record. Default 0 (zero without `includeDocuments` emits no notice). |
| `limit` | number | No | Broad or vehicle page size. Default 20, maximum 50. |
| `offset` | integer | No | Skip this many matches, default 0. |

**Returns** one row per campaign with `campaignNumber`, `manufacturer`, `component`, `reportReceivedDate`, advisories (`parkIt`, `parkOutSide`) and available narrative fields (`summary`, `consequence`, `remedy`, `notes`) when requested. Only API lookups can report `overTheAirUpdate`. Broad rows include a manufacturer campaign number when supplied, preserve leading zeros, omit placeholders and join components with ` | ` and point to the full text when omitted. Both broad and campaign rows may report `potentialUnitsAffected`. All modes return exact `totalCount`. Pages add `returned`, `offset` and `limit`.

Campaign lookups add `affectedVehicles` grouped by make and model with distinct ascending `modelYears` (empty for undated brands and parts), `investigationId` when linked, optional `documents` and the latest submitted `completion` report for each full number. Keep `unitsInvolved`, `unitsRemedied`, `unitsUnreachable` and `unitsRemoved` with their `reportingPeriod` and `submittedDate`. Reported zeroes are meaningful. No matching report leaves `completion` absent. These figures neither establish an individual vehicle's status nor supply an official completion rate.

**Errors and recovery.** Campaign numbers conflict with vehicle criteria, row paging, `component`, `advisory` and `query`. `NHTSA_VEHICLE_PAGING=false` restores `mode_conflict` for a vehicle lookup with either paging field. It defaults to true. Paged vehicle requests increment `nhtsa.recall.vehicle_pages` and log the applied page. No active criteria gives `missing_required_combo`. An unknown campaign raises `campaign_not_found`. Empty vehicle and broad searches succeed with guidance on relaxing filters or checking names tagged `recalls`. For a tagged name the vehicle endpoint misses, drop the year to search the files.

### `nhtsa_search_bulletins`

Search technical service bulletins, warranty extensions and other manufacturer communications by make, model and model year. `vehicles/byYmmt` nests communications under each variant. Probe `data=none` and `productDetail=all` first across full 50-row pages (with repeated- and omitted-`vehicleId` stall guards, since NHTSA can report a page-sized total without a next link). Return `[]` immediately when empty or all variant counts are zero. When variants fit one page and every count is known with a sum of at most 2,000, fetch once with `data=manufacturercommunications` and `max=50`; otherwise fetch nonzero and unknown-count variants via `max=1&offset=i` at concurrency 3, verifying each `vehicleId` against discovery and each list against its reported count, then keep the first occurrence of each `nhtsaId` in offset order. Even lists with the same count can contain different IDs. Coverage can lag or omit records, so every result carries that warning.

Combine `query` across summary and manufacturer bulletin number with a substring of a single `component` and inclusive `dateRange` on the communication date. Exclude and disclose otherwise matching records with missing dates when a bound applies. Filter before counting and paging in NHTSA order (`limit` defaults to 20, maximum 50, `offset` defaults to 0). In text, separate component names with semicolons because names can contain commas.

Send the numeric communication `nhtsaId` alone to `nhtsa_search_bulletins`. The service requests `safetyIssues/byNhtsaId` filtered to manufacturer communications and checks the returned ID. The detail adds `vehicles` grouped by make, model, type and manufacturer with distinct `years` as filed, including nonnumeric values and excluding `9999`, and `documents` for terms and repairs the summary may omit. Missing or incomplete lists are unavailable with a notice. An ID miss returns an empty page. A different record or unreadable response is a service failure. Mixed modes raise `mode_conflict` and an incomplete vehicle without an ID raises `missing_vehicle`.

### `nhtsa_search_complaints`

Search consumer safety complaints filed with NHTSA. Use for questions about common problems, failure patterns, or issues reported by owners for a specific vehicle.

Returns can be large (200+ complaints for a popular vehicle year). The server summarizes by component and returns the most recent complaints, with a count of total results.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `make` | string | Yes | Vehicle manufacturer. |
| `model` | string | Yes | Vehicle model. |
| `modelYear` | integer | Yes | Model year. |
| `component` | string | No | Filter to complaints naming a component. Values are uppercase from NHTSA's taxonomy. Common values: `AIR BAGS`, `BACK OVER PREVENTION`, `ELECTRICAL SYSTEM`, `ENGINE`, `ENGINE AND ENGINE COOLING`, `EQUIPMENT`, `FORWARD COLLISION AVOIDANCE`, `FUEL/PROPULSION SYSTEM`, `LANE DEPARTURE`, `LATCHES/LOCKS/LINKAGES`, `POWER TRAIN`, `SEATS`, `SEAT BELTS`, `SERVICE BRAKES`, `STEERING`, `STRUCTURE`, `VEHICLE SPEED CONTROL`, `VISIBILITY`, `VISIBILITY/WIPER`, `UNKNOWN OR OTHER`. A single complaint lists its components joined by a bare comma (e.g., "ELECTRICAL SYSTEM,ENGINE"), and a name can itself contain ", " (e.g., "SERVICE BRAKES, HYDRAULIC"). The filter matches case-insensitively within each individual name, so "BRAKES" matches "SERVICE BRAKES, HYDRAULIC". Omit to see all. |
| `query` | string | No | Match the complaint summary, e.g. `"rod bearing" stall`. |
| `severity` | array | No | Any selected outcome. `crash` and `fire` require a true flag, `injury` and `death` a positive count. An empty list is unfiltered. |
| `dateRange` | object | No | Inclusive filing dates (`after` and `before`, YYYY-MM-DD). Either can stand alone. Blank bounds are unset. Invalid or inverted dates fail before fetching. |
| `incidentDateRange` | object | No | Same bounds applied to incident dates after filing dates. The notice counts unknown or invalid incident dates separately from `unreliableIncidentDate` exclusions. |
| `limit` | number | No | Complaint narratives per page. Default 20, at most 50; a larger value is lowered to 50 with a `notice` (`limit_too_large` with `NHTSA_CLAMP_LIMITS=false`). |
| `offset` | integer | No | Pagination offset into the filing-date-descending complaint list. Default 0. |

**Returns** `complaints` newest filed first with ODI numbers, narratives, components, severity, VIN prefixes and available dates. A contradicted incident date becomes `unreliableIncidentDate`. Filing date bounds exclude and disclose otherwise matching records without usable filing dates. Notices distinguish an empty history, no filter matches and an offset past the end.

Apply all filters together before counting and paging. Every page, even beyond the end, carries `totalCount`, `crashCount`, `fireCount`, `injuryCount`, `deathCount` and `componentBreakdown` alongside `returned`, `offset` and `limit`. Crash and fire totals count reports, injury and death totals count people. Each matching report contributes once overall and to every component it names. Vehicle profiles use the same aggregation on unfiltered reports.

### `nhtsa_search_crash_reports`

Search current and archived Standing General Order 2021-01 reports. Select the highest numeric version per report across all six files before filtering. An update can move to a different file. Exclude submissions whose report type explicitly says there are no new or updated incidents. The archived ADAS file uses Windows-1252. The other five use UTF-8. Preserve quoted multiline fields and tolerate literal quotes in unquoted fields in the archived ADAS and ADS files. Read only the public projection, excluding officer contact columns.

Combine `reportId` (with or without a version suffix), `system`, `severity`, whole `make` and `model`, `modelYear`, a `reportingEntity` substring, `state`, narrative `query` and `dateRange`. `effectiveQuery` echoes `localText(...).trim()` for `make` and `model` while row matching uses `makeKey(...)` and `.toLowerCase()`. Use the reported system column because file names can disagree. NHTSA defines it as the highest-level system engaged at any time from 30 seconds before the crash through its end. Current files add an engagement status that can contradict it, so a system verified as not engaged or of unknown engagement belongs to `other`. Archived files have no status. Rows keep both values as filed in `filedSystem` and `engagementStatus`. Reject known filter mismatches first, then count unknown-value exclusions across surviving candidates: no published narrative under non-empty `query` (never partially redacted narratives with public text), unknown severity under a known `severity` (marking the count a minimum), and unknown incident months under `dateRange` (January 1900 is a placeholder), disclosing the unique excluded count when multiple exclusion counts overlap. `severity: "unknown"` emits neither an unknown-severity exclusion notice nor the unfiltered `"other severity counts are minimums"` notice. Order by newest incident month, undated last, then report ID. Page with `limit` (20 by default, maximum 50) and `offset`.

`reportCount` and `severityCounts` cover the filtered reports before paging. The severity groups combine hospitalization and no-injury variants across both form generations. Rows preserve the reported wording. `incidentCount` counts distinct known IDs. `reportsWithoutIncidentId` counts reports with no usable ID. Include available narrative on ID lookups or with `includeNarrative`. Identify withheld or partly redacted fields in `redactedFields`. Multiple reports may describe one incident. Reporting can be incomplete or unverified and lacks exposure data.

### `nhtsa_get_safety_ratings`

Get NCAP crash test ratings and ADAS feature availability for a vehicle. Use when the user specifically wants crash test stars, rollover risk, or wants to compare safety features across vehicles.

Resolve a vehicle to variant IDs (for example, FWD and AWD), then fetch each variant's ratings. Both ratings tools preserve literal slashes in model names like `MX-5/ MIATA` because NCAP rejects encoded slashes. Encode segments separately and reject `.` or `..` segments before requesting ratings.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `make` | string | Unless `vehicleId` | Vehicle manufacturer. |
| `model` | string | Unless `vehicleId` | Vehicle model. |
| `modelYear` | integer | Unless `vehicleId` | Model year. NCAP data available from 1990+, but coverage and detail increase significantly for 2011+. Pre-2011 vehicles may lack ADAS fields and have fewer test categories. |
| `vehicleId` | number | No | Specific NCAP vehicle ID (from prior results). Mutually exclusive with active make/model/modelYear criteria; optional blank strings are unset. |

**Returns:** Per variant: `vehicleDescription`, `vehicleId`, `overallRating` (1-5 stars), `frontalCrash` (overall, driver, passenger), `sideCrash` (overall, driver, passenger, barrier, pole), `rollover` (`drivetrain` `"4x2"` or `"4x4"` when split, rating, probability as a 0-1 fraction, tip test result, and the same three for 4x2 in `twoWheelDrive`), `adasFeatures` (ESC, forward collision warning, lane departure -- each "Standard", "Optional", or "No"), `complaintsCount`, `recallsCount`, `investigationCount`.

When NCAP supplies two rollover scores, keep the 4x4 score in `rollover.rating` with `drivetrain: "4x4"` and the 4x2 score in `rollover.twoWheelDrive`. When only `RolloverRating2` is rated, keep it in `rollover.rating` with `drivetrain: "4x2"`, read its tip test from `byYmmt`'s `rollover2` node, and list `4x2 tip test` as unchecked when `byYmmt` fails. When `byYmmt` nests a rated `position: "rollover"` child without `twoWheelDrive` (pre-2011 4x4-only records), set `drivetrain: "4x4"`. Leave unsplit 2011+ (`rolloverOverall`-only) and unrated records without `drivetrain`. Omit zero probability placeholders. An unrated overall test can still have rated positions.

For both tools, join `vehicles/byYmmt` crash tests and recommended features by `ncapId` to `vehicleId`. Row order and the other endpoint's vehicle ID can differ. Read nested `safetyConcerns` and `testNotes` with their test and position, and `recommendedFeatures` with available evaluations. Keep primary results when details fail or take longer than 10 seconds. Report unchecked variants and distinguish them from a complete check that found nothing.

### `nhtsa_decode_vin`

Decode a Vehicle Identification Number to extract make, model, year, body type, engine, safety equipment, and manufacturing details. Use when the user has a VIN and needs to identify the vehicle or look up its specifications. Supports partial VINs (use `*` for unknown characters).

Accepts one VIN or several, as an array or joined in one string. Each entry is NFKC-normalized and trimmed, then split on whitespace and `;`, and each piece on `,` -- except a `VIN,YYYY` piece, which is one VIN with its own model year. A VIN is 1-17 letters, digits, or `*`. A string naming several VINs takes only full 17-character VINs, since a separator inside a single VIN would otherwise split it into partials that each decode as something else; send a partial VIN as its own entry. A call takes at most 500 VINs after splitting and decodes the first 50; the rest come back in `deferredVins`, each carrying its year as `VIN,YYYY`, to pass back as `vin`.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `vin` | string \| string[] | Yes | One VIN (e.g., "1HGCM82633A004352"), or several separated by spaces, semicolons, or commas, or listed in an array of at most 500 entries. Partial VINs accepted -- use `*` for unknown positions. `,YYYY` after a VIN gives it its own model year. |
| `modelYear` | integer | No | Year for every VIN without its own `,YYYY`. VPIC accepts 1981 onward. Omit or pass zero for a decode without a year. |

**API endpoints:** Single: `GET /vehicles/DecodeVinValues/{vin}?format=json`. Batch: `POST /vehicles/DecodeVINValuesBatch/` (form-encoded body: semicolon-delimited `vin,year` pairs).

**Returns:** `vehicles[]`, per VIN: `make`, `model`, `modelYear`, `bodyClass`, `vehicleType`, `driveType`, `engineCylinders`, `engineDisplacementL`, `engineHP`, `fuelType`, `trim`, `manufacturer`, `plantCity`, `plantState`, `plantCountry`, safety equipment (airbag locations including seat cushion, ESC, ABS, traction control, TPMS type), 14 driver-assistance features named for VPIC's variables (crash imminent braking, dynamic brake support, pedestrian automatic emergency braking, forward collision warning, lane departure warning, lane keeping and centering assistance, blind spot warning and intervention, rear cross traffic alert, backup camera, rear automatic emergency braking, parking assist, adaptive cruise control) each "Standard", "Optional", or "Not Available" and omitted when VPIC leaves it blank, `errorCode`, `errorText`. "Optional" means the VIN's configuration offers the feature; the VIN does not record whether this vehicle has it. `deferredVins` is present when the call named more than 50.

When supplied, `series`, `series2`, `bodyCabType` and `gvwr` help identify the variant. Check `additionalErrorText` even with `errorCode` zero. `suggestedVin` marks error positions with `!` and `possibleValues` lists candidates. Never substitute a suggestion automatically. The notice counts each VIN with warnings once, alongside any deferral. For a pre-1981 refusal, read the envelope `Message` on a single lookup or the row’s `ErrorCode` in a batch. Return the requested year, VIN and rejection in `errorText`, without assigning a numeric code.

**Error modes:** `empty_vin_list` for an empty list or an entry that is blank or only separators, `invalid_vin` for invalid characters, overlength or a partial VIN inside a multi-VIN string, `batch_too_large` over 500 VINs or over 50 with `NHTSA_CLAMP_LIMITS=false`.

### `nhtsa_search_investigations`

Search NHTSA defect investigations (Preliminary Evaluations, Engineering Analyses, Defect Petitions, Recall Queries, Audit Queries, and the other ODI action codes). Use for questions about ongoing or past NHTSA investigations into vehicle defects.

Read vehicle associations from `FLAT_INV.zip`. The API ignores make and model filters. The bulk file carries the whole corpus in one TAB-delimited download, including the make/model/year/component associations the API omits. The server buffers the compressed ZIP archive (~4–15 MB across bulk files) before streaming it through inflate and line parsing chunk by chunk, so slow parsing never stalls Node.js HTTP/2 downloads and the ~371 MB decompressed file is never held whole in memory, and groups the association rows by NHTSA action number into ~5,300 deduplicated records, keeping only the fields the tool serves. Each service instance shares one pending load, independent of caller cancellation, with a two-minute deadline that covers the wait for the load slot, the download, and the parse. An unreadable or empty archive or a dropped connection cannot replace the index. Without a cached result the search reports the failure. See Design Decisions for refresh and retry timing.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `nhtsaId` | string | No | Exact NHTSA investigation ID (e.g. "EA23003"), case-insensitive. Mutually exclusive with every other filter. |
| `query` | string | No | Match terms across investigation IDs, subjects and summaries even when summaries are hidden. |
| `includeDocuments` | boolean | No | Request document links by `nhtsaId`. Search mode returns guidance instead. |
| `documentQuery` | string | No | Match terms and quoted phrases in a document title or file name. Requires `includeDocuments`; blank values are unset and emit no notice. |
| `documentLimit` | integer | No | Links per record. Default 100, maximum 5,000. |
| `documentOffset` | integer | No | Matching links to skip per record. Default 0 (zero without `includeDocuments` emits no notice). |
| `make` | string | No | Vehicle make on one of the investigation's vehicle associations, matched case-insensitively within the name. |
| `model` | string | No | Vehicle model on one of the investigation's vehicle associations, matched case-insensitively within the name. |
| `modelYear` | integer | No | Model year. Matches when one vehicle association carries this year together with every supplied `make` and `model`; an investigation with no model year on any association never matches. |
| `component` | string | No | Structured filter against the affected components (e.g., "STEERING"). |
| `investigationType` | string | No | Filter by ODI action code or type name, ignoring case. Codes: "PE" (Preliminary Evaluation), "EA" (Engineering Analysis), "DP" (Defect Petition), "RQ" (Recall Query), "AQ" (Audit Query), and other ID prefixes present in the dataset (SQ, EQ, RP, ID, TA, C). A name matches whole (`Preliminary Evaluation` selects `PE`; `Preliminary` is not a name). A value that is neither returns no rows, with a notice listing the accepted codes and names. |
| `status` | string | No | `O` selects listed open investigations, `C` closed and `U` undated records outside the open list. On list failure `O` retains all undated cases with an explicit unknown label and notice. |
| `openDateRange` | object | No | Inclusive opened-date bounds: `{ after?: string, before?: string }`, calendar-valid `YYYY-MM-DD`. |
| `closeDateRange` | object | No | Inclusive closed-date bounds with the same contract; active bounds exclude records without a usable close date, including all records with status `O` or `U`. |
| `includeSummary` | boolean | No | Include available summaries in search rows. Default false. An `nhtsaId` lookup includes the summary whenever NHTSA supplies one. A summary can run several thousand characters, so pair this with a small `limit`. |
| `limit` | number | No | Investigations per page. Default 20, at most 50; a larger value is lowered to 50 with a `notice` (`limit_too_large` with `NHTSA_CLAMP_LIMITS=false`). |
| `offset` | integer | No | Pagination offset into the matching investigations, ordered newest-opened first: open date descending, then ID descending, undated last. Default 0. |

All filters are ANDed before counting and pagination. `make`, `model`, and `modelYear` must all match on the same vehicle association, so `make` "Toyota" with `model` "Camry" does not match an investigation that lists Toyota on one association and Camry under another make. Blank date bounds are unset; inverted ranges fail before loading. Active date ranges conflict with exact `nhtsaId`, but empty or blank ranges do not. One shared date contract keeps recall, complaint and investigation boundaries identical.

**Returns:** `totalCount`, `returned`, `offset`, `limit`, and `investigations[]` each with: `nhtsaId`, `investigationType`, `investigationTypeName`, `status`, `statusName`, `makes[]`, `models[]`, `years[]` (ascending, across every make and model the investigation covers), `components[]`, `manufacturers[]` (every manufacturer named on the vehicle associations), `subject`, `summary` (plain text when supplied in the flat file, returned on `nhtsaId` lookups or in search rows with `includeSummary`), `openDate`, `closeDate`, `recallCampaigns[]` (every linked campaign number, usable with `nhtsa_search_recalls`). A search page whose rows dropped their summaries carries a `notice` naming `nhtsaId` and `includeSummary`; an unrecognized `investigationType` returns an empty success whose `notice` lists the accepted codes and names, and `effectiveQuery` shows the type code applied, also when the caller gave a name. An `nhtsaId` filter fetches a single investigation by its exact ID -- the reverse of that link, and the consumer of the `investigationId` `nhtsa_search_recalls` returns for a campaign. It is mutually exclusive with the other filters, matching the `campaignNumber` precedent in `nhtsa_search_recalls`.

Only exact ID lookups add `vehicles` grouped by make then model with distinct ascending `years`. Preserve missing names and empty year lists. Search results omit the groups even with summaries enabled. The separate makes, models and years lists cannot establish which model years belong together.

At index refresh, read `investigations?sort=status&order=desc` in pages of 100 through the open prefix. A bulk close date takes precedence. Treat an incomplete list as unavailable. On a `U` ID lookup, the matching `safetyIssues/byNhtsaId` detail can establish a close date in US Eastern time. Share this request with documents. The detail applies to that response alone.

### `nhtsa_lookup_vehicles`

Look up valid makes, models, and vehicle types in NHTSA's database. Use to resolve ambiguous vehicle names, find the correct make/model spelling, or discover what models a manufacturer produces. Consolidates several VPIC reference endpoints.

VPIC names often differ from the names the complaint, NCAP, and recall datasets use (Silverado vs SILVERADO 1500), and a vehicle's recalls can be filed under several names. The `dataset_models` operation lists the names the complaint, NCAP, VPIC, and recall lists carry for a make and model year, each tagged with the lists carrying it, so a search that comes back empty or partial can be repeated under each: recalls under the names tagged `recalls`, complaints under `products`, ratings under `ncap`.

Identifiers are trimmed. Optional blank strings are unset; required make/model names in complaints and composite vehicle safety must be nonblank. Lookup operations reject arguments unused by the selected operation: `makes` and `vehicle_types` accept `make`, `models` and `dataset_models` accept `make`/`modelYear`, and `manufacturer` accepts `manufacturer`. Limit and offset work for every operation; `limit` defaults to 100 and is at most 200, and a larger value is lowered to 200 with a `notice` (`limit_too_large` with `NHTSA_CLAMP_LIMITS=false`).

| Parameter | Type | Required | Description |
|---|---|---|---|
| `operation` | string | Yes | "makes" (VPIC makes -- **without `make`, all 12,427 makes in a 615,080-byte VPIC response (2026-11-15)**; pass part of a name as `make` to find a make's spelling), "models" (VPIC models for a make), "vehicle_types" (types for a make), "manufacturer" (manufacturer details), "dataset_models" (model names the complaint, NCAP, VPIC, and recall lists carry for a make and model year). |
| `make` | string | No | Make name (required for "models", "vehicle_types", and "dataset_models"). "makes" filters by it: a make whose name contains it, ignoring case, in VPIC's order (`mercedes` finds `MERCEDES-BENZ`). VPIC matches partial names in "models" and "vehicle_types"; "dataset_models" takes the full make name (e.g., "Chevrolet"). |
| `modelYear` | integer | No | Filters "models" to a year; required for "dataset_models". Not accepted by other operations. |
| `manufacturer` | string | No | Manufacturer name or ID (for "manufacturer" operation). Partial match supported; broad matches are capped -- see below. |

**Returns:** Varies by operation. `makes`: array of `{makeId, makeName}`, filtered by `make` when given -- VPIC has no make search, so the server filters its full `GetAllMakes` list (12,427 makes, 2026-11-15). For a scoped list, the `/products/vehicle/makes?modelYear={year}&issueType=r` endpoint returns, for example, 237 makes with 2024 recalls. `models`: array of `{modelId, modelName, makeId, makeName}`. `vehicle_types`: array of `{vehicleTypeId, vehicleTypeName}`. `manufacturer`: array of `{manufacturerId, manufacturerName, country, vehicleTypes[]}` -- VPIC paginates this endpoint and publishes no match total, so the lookup walks pages up to a fixed record cap and discloses the cap through the `truncated`/`shown`/`cap` enrichment fields when it is reached. `dataset_models`: array of `{modelName, listedBy[]}`, one entry per uppercase name sorted by name, where `listedBy` holds `products` (the names complaint searches match), `ncap` (the names NCAP rating searches match), `vpic` (VPIC catalog names, as a decoded VIN reports them), and `recalls` (the names on NHTSA's recall records, which recall searches match). If the products, NCAP, or VPIC list fails to load, the call fails rather than return a name set with a missing tag that would read as "not listed". The recall list is best-effort: when a cold load failed or exceeded its wait, `unavailableLists` is `["recalls"]` and a `notice` says the tag is missing. An expired list retains the tag with a stale-data notice.

---

## Implementation Notes

### API Quirks

- **Two API layers.** Vehicle-scoped endpoints (`/recalls/recallsByVehicle`, `/complaints/complaintsByVehicle`) return the complete result set for a make/model/year -- no pagination, no date filtering. Base collection endpoints (`/recalls`, `/complaints`, `/investigations`) are paginated (`offset`/`max` params, default 10 per page) and sortable but **do not filter by make/model** (params are accepted but ignored). A newer `/products/` API (`/products/vehicle/makes?modelYear={year}&issueType=r|c|i`) returns valid makes/models/years scoped to an issue type.
- **No date-range query params on any endpoint.** The base `/recalls` endpoint supports `sort=recall573ReceivedDate&order=desc` for chronological browsing, but there are no `after`/`before` filter params. Date filtering must be implemented locally.
- **Investigations ignore make/model filters, so the server uses the bulk file instead.** Confirmed: the `api.nhtsa.gov/investigations` endpoint returns all investigations regardless of make/model query params, and its records omit vehicle associations. `FLAT_INV.zip` carries the full corpus with one row per make/model/year/component association, which the server groups by NHTSA action number and caches for 24 hours.
- **No pagination on vehicle-scoped endpoints.** `/recallsByVehicle` and `/complaintsByVehicle` return the complete set in one response. Complaints for popular vehicles can be 200KB+ (255 complaints for 2020 Camry). Summarize server-side.
- **Inconsistent field naming everywhere.** The base `/recalls` endpoint uses camelCase with richer fields (`campaignId`, `recall573ReceivedDate`, `potaff`, `createDate`). The vehicle-scoped `/recallsByVehicle` uses PascalCase (`NHTSACampaignNumber`, `ReportReceivedDate`, `Component`) with camelCase booleans (`parkIt`, `overTheAirUpdate`). The base `/complaints` uses `odiId`, `incidentDate`, `receivedDate`; the vehicle-scoped `/complaintsByVehicle` uses `odiNumber`, `dateOfIncident`, `dateComplaintFiled`. Safety Ratings uses PascalCase (`OverallRating`, `VehicleId`) with mixed-case anomalies (`combinedSideBarrierAndPoleRating-Front`, `dynamicTipResult`). VPIC uses PascalCase with a `Results` wrapper. Normalize everything to consistent camelCase in the service layer.
- **Safety Ratings two-step.** `/SafetyRatings/modelyear/{year}/make/{make}/model/{model}` returns variant IDs, then `/SafetyRatings/VehicleId/{id}` returns the actual ratings. A single make/model/year may have multiple variants (FWD vs AWD, different body styles).
- **Campaign number responses include all affected vehicles.** Looking up a campaign returns one record per affected make/model/year (65 for 20V682000, 28 for 24V744000), all sharing the same summary/remedy text, in a single response -- there is no second page to fetch. The service collapses the row set into one campaign record and lifts the distinct vehicles into `affectedVehicles[]`.
- **Yearless products.** `9999` means no applicable year. Retain the named part without that year. A campaign can mix dated vehicles with undated parts, even for equipment (07E088000). Campaign 25V200000 includes two Great Dane trailer years and a Bridgestone tire.
- **Opposite slash-date conventions between recalls and complaints.** `/recallsByVehicle` and `/recalls/campaignNumber` emit `DD/MM/YYYY`; `/complaintsByVehicle` emits `MM/DD/YYYY`. Neither is self-describing, so each path needs its own parser. Both normalize to ISO `YYYY-MM-DD` before leaving the service layer -- every date the server emits uses one format.
- **VPIC paginates `GetManufacturerDetails` at 100 per page, and its `Count` is that page's size, not a match total.** A partial name like `hon` spans three pages (100/100/55) and nothing in the response reports 255; the only way to learn a total is to page until a short page arrives, and a one-letter query already fills page 1. The service walks pages up to a fixed record cap and the tool discloses when the cap was hit, rather than presenting page 1 as the complete set.
- **VPIC has 12,427 makes.** The `GetAllMakes` endpoint returns 615,080 bytes of JSON (2026-11-15) and takes no name filter, so the `makes` operation filters the list itself. For model or type lookups, prefer the filtered endpoints (`GetModelsForMakeYear`, `GetMakesForVehicleType`) or the `/products/` API (237 makes for 2024 recalls) over fetching everything.
- **VPIC batch VIN decode** is a POST with a form-encoded body whose data is a string of `vin,year;vin,year;...` -- not JSON. The server decodes 50 VINs per call.
- **Complaint components are comma-separated, and names can contain commas.** A single complaint lists its components joined by a bare comma (e.g., `"ELECTRICAL SYSTEM,ENGINE,FUEL/PROPULSION SYSTEM"`), while a name can itself hold ", " (`"SERVICE BRAKES, HYDRAULIC"`). The server splits on a comma not followed by a space, so each name stays whole; the component breakdown and the `component` filter share that split, and the filter matches within each name rather than the joined string.
- **The four model-name lists use different names for one vehicle.** The products list (`/products/vehicle/models`, which the complaint search matches) and the NCAP list (`/SafetyRatings/modelyear/{year}/make/{make}`) spell models as NHTSA files them (`SILVERADO 1500`), while VPIC carries base names (`Silverado`); the recall flat files carry the names recall records use, tagged `recalls`. The products route returns the same rows for every `issueType`, needs a large `max` because its own `offset` paging skips and repeats rows, reports a `count` equal to the rows returned, returns nothing without a `modelYear`, and matches only a full make name, where VPIC matches partial names.
- **Recall flat files differ from the Recalls API.** `FLAT_RCL_POST_2010.zip` and `FLAT_RCL_PRE_2010.zip` carry one row per campaign, vehicle, and component (about 30,000 campaigns together), and the received date a campaign reports there can fall one day before the date the Recalls API reports for it. Campaigns with a blank description in the files have no `summary`. The files' notes column is read from each campaign's first row, and their model names feed the `recalls` list of `dataset_models`. Some rows prefix the model with `redundant` (129 campaigns on 2026-12-29). NHTSA's lookups file those under the plain name, so the index drops the prefix.
- **The recall files spell one model wrong.** They list Chevrolet's `CHEVEROLET SS` for model years 2014 through 2017 (the recall files of 2026-11-15), including the 9 campaigns the vehicle recall lookup returns for the 2014 `SS`, and the lookup returns nothing for `CHEVEROLET SS`. Otherwise the files' names match the lookup. The empty vehicle-lookup notice routes a name tagged `recalls` that still finds nothing to a broad search by make and model, which matches the files' spelling.
- **Older campaigns carry null recall text.** The Recalls API returns `Summary`, `Consequence`, and `Remedy` as null for some 1960s campaigns (66V008001, a 1967 Dodge Dart), with the description in `Notes`; the server omits the three fields rather than filling placeholders. It returns `Notes` as `notes`, trimmed, omitting a null or blank note and never copying it into `summary`. Older campaigns carry their defect description there; most campaigns since 2010 carry NHTSA's hotline sentence; some recent ones send `Notes: null` (25V824000). The flat files' notes column carries the same text with different spacing. Complaints from the same era can have a null `dateOfIncident`.
- **`dateOfIncident` carries both missing-value placeholders and raw typos.** Measured over the 2,230,037-row ODI complaint file (`FLAT_CMPL.zip`, 2026-07-30): 110,144 rows blank, 5,659 in 1901 spread across 8 distinct days, 684 at `12/31/1969`, none at `01/01/1970`. Those are what the endpoint writes where the complainant gave no date, and they are the only values safe to match on — the earliest incident date the corpus corroborates is 1965-12-01 (ODI 565559, a 1965 Beetle), so any date floor set to catch placeholders destroys real records. A separate 169 rows carry transcription errors (`1016` for `2016`, a 1900–1947 cluster, `0201`, `1527`, `2203`). Those are not identifiable by value at all; they are identifiable only against the record's own fields — an incident cannot postdate the complaint filed about it (582 rows), and cannot predate the vehicle it describes (1,954 rows, using `modelYear - 1` since a model year opens in the preceding calendar year). Together those bounds reach 159 of the 169. The remaining 10 carry the `9999` no-model-year placeholder, which leaves no vehicle to date against — and `complaintsByVehicle` does not serve them either, since it takes a model year and returns nothing for `9999`. A value the bounds reject is reported as `unreliableIncidentDate` rather than dropped, so a caller can tell "NHTSA holds no incident date" from "NHTSA holds one its own record contradicts."

### Design Decisions

- **Bound live lookups and reject incomplete envelopes.** Every live NHTSA and VPIC tool lookup enforces a 45-second total deadline across retries, multi-page `manufacturer` walks, and campaign lookups plus enrichment while honoring immediate caller cancellation. Every JSON lookup validates its response envelope through `makeRows` (and checks `VehicleId` on non-empty safety-rating rows) so missing or empty-with-nonzero-count payloads fail retryably as `ServiceUnavailable` instead of returning false not-found results or throwing `TypeError`.
- **Bulk files load one at a time through a process-wide slot.** The investigation and recall files inflate to hundreds of megabytes, and loading them together multiplies peak memory; taking turns bounds it at one file's working set, and each load's deadline covers the wait for the slot.
- **Refresh each index independently.** One load covers the investigation file, both recall files or both completion report files. Each has a 120-second deadline. The crash report index loads all six CSV files under one 48-second deadline. All four indexes have a 24-hour lifetime from completion. The next read returns the previous result while one shared refresh runs. A stale notice reports the last successful local load, even for empty matches. Investigations loaded without the open list expire after 10 minutes, since their statuses are unknown. Failures delay another attempt for the longer of 60 seconds and the framework's numeric `retryAfter` in seconds.
- **Keep source dates with their index.** Valid HTTP `Last-Modified` headers yield UTC `investigationsFileModifiedAt` on investigation searches, ID lookups and profiles, and independent `recallFilesModifiedAt.pre2010` and `.post2010` values on broad recalls and `dataset_models`. Missing or invalid headers and unavailable sections supply no timestamps. Cached dates survive refresh failures. Reporting may lag these dates.
- **Bound partial answers.** Profiles and model lists wait up to 30 seconds for a cold index. Campaigns wait up to 20 seconds for completion data within the remaining 45-second enrichment budget. After a bounded wait expires, later bounded reads report that pending load immediately. Caller cancellation leaves it running. Direct bulk searches wait for the shared result or error.
- **Select reports by submission.** Load `FLAT_RCL_Qrtly_Rpts.zip` then `FLAT_RCL_Annual_Rpts.zip` together. For each full campaign prefer the latest submission date, then latest valid end quarter, then annual on a tie. A failed or pending load adds guidance without dropping campaigns. Skip these reads if no campaign survives date filtering.
- **Match documents by exact ID.** `safetyIssues/byNhtsaId` may return multiple records for a short campaign number. Attach links only to the matching full number or investigation ID. Preserve repeated titles and sort newest posted first, undated last. Validate completeness before filtering and paging per record. `documentTotal` counts listed documents and `documentCount` counts matches. An empty page can also mean no matches or an offset past the end. A missing, incomplete or unreadable list, timeout or failed lookup leaves the base campaign or investigation intact with a notice. Bulletin details use the same list validation.
- **Cache unfiltered complaints.** Profiles and searches share successful, validated vehicle lists for ten minutes, keyed by case-insensitive make, model and year. A count mismatch fails validation. Each shared download has 45 seconds across retries, with 30 seconds per attempt. Callers can cancel independently. The cache expires ten minutes after the download finishes. Keep at most 512 vehicles and 50,000 reports, evicting least recently used entries. Larger responses bypass storage. At 32 pending downloads only existing keys can join.
- **Normalize recall text consistently.** Both APIs and bulk rows turn recognized HTTP(S) anchors into addresses, keeping distinct labels, and unwrap paired superscripts. Preserve unrelated markup, entities and comparison signs.
- **Investigations and broad recall searches match on one vehicle association.** Make, model, and model year must all hold on the same association row. Matching each filter against the pooled makes, models, and years of an investigation or campaign returns vehicles it never covered. `nhtsa_search_investigations` and `nhtsa_get_vehicle_safety` call one matcher, `matchedModels` in `src/services/nhtsa/investigation-match.ts`, which also returns the matched associations' model names, so a series query (`Cherokee`) reaches sibling models (`GRAND CHEROKEE`) the same way in both tools.
- **Investigation summaries are opt-in.** A summary can run several thousand characters, enough to make a 50-row page hundreds of kilobytes. Search rows carry the subject, dates, and vehicle associations; `includeSummary` and `nhtsaId` return the text when NHTSA supplies it.
- **Recall campaign text in broad rows is opt-in.** `summary`, `consequence`, `remedy`, and `notes` are most of a broad row's bytes: a 50-row page measured 92-108 KB with them and 22-24 KB without (recall files of 2026-11-15). Broad rows keep the campaign number, manufacturer, component, received date, units affected, and advisories; `includeSummary` or a `campaignNumber` lookup returns the text.
- **`content[]` carries what `structuredContent` carries.** Every upstream string reaches `content[]` through `escapeMarkdownInline`, so a CommonMark reader sees exactly the value `structuredContent` holds. A list joined for display is joined first and escaped once: escaping each element before a `; ` join lets an element ending in `&amp` take the separator's `;` and read back as `&`. Headings hold one-line values only: IDs and codes stay in headings, and free-text names (an NCAP vehicle description, a VPIC manufacturer name) sit on a labeled line under a heading built from the ID (`## Vehicle {vehicleId}`, `### Vehicle {vehicleId}`, `### Manufacturer {id}`). Notices quote caller text, so they render as a block quote of the escaped notice while `structuredContent.notice` stays raw.
- **Over-cap requests are clamped by default, with a strict switch.** A `limit` or `documentLimit` over its maximum is lowered to the cap and disclosed in a `notice` with the next `offset` or `documentOffset`, and a VIN batch over 50 decodes the first 50 and returns the rest in `deferredVins`, so an agent that asks for too much still gets a usable answer. `NHTSA_CLAMP_LIMITS=false` rejects instead (`limit_too_large`, `batch_too_large`) for deployments that prefer an explicit failure. The advertised `limit` and `documentLimit` schemas carry no maximum and the `vin` array keeps its 500-entry ceiling in both modes, so `tools/list` is identical in both.
- **`dataset_models` merges four lists.** The products, NCAP, VPIC, and recall lists each hold some of the names NHTSA files a vehicle under, and no one of them is complete. One merged, tagged list lets an agent search each dataset under the names that dataset uses. A products, NCAP, or VPIC list that fails under the typed make fails the call, and aborts the recall wait, so a missing tag never reads as "not listed". A failed alternate make spelling is named in the notice. The recall list is best-effort within a 30 s bounded wait on a cold recall-file load. Pending or failed, it leaves `unavailableLists: ["recalls"]` and a notice. Failing on a recall-file failure would fail calls the other three lists can answer, and the load's 120 s deadline outlasts an MCP client's 60 s default request timeout.

### Rate Limits

NHTSA uses "automated traffic rate control" but does not publish specific limits. The APIs are public and free. Be respectful -- no need for aggressive retry, but implement basic backoff on 429/5xx.

---

## Use Cases

- **Pre-purchase vehicle research** -- "Is the 2020 Camry safe? Any recalls I should know about?"
- **VIN lookup** -- "Decode this VIN and tell me what vehicle it is, then check for recalls"
- **Recall monitoring** -- "What recalls have been issued for the 2020 Camry in the last year?" (uses `dateRange` param with local filtering) or "which Toyota campaigns were received since January?" (broad search by make and `dateRange`)
- **Complaint analysis** -- "What are the most common complaints about the 2019 Honda CR-V? Any crash-related issues?"
- **Fleet safety audit** -- batch-decode VINs, cross-reference against active recalls
- **Comparative safety** -- "Compare crash test ratings for the 2024 RAV4 vs CR-V vs Tucson"

---

## References

- [NHTSA Datasets and APIs](https://www.nhtsa.gov/nhtsa-datasets-and-apis)
- [VPIC API Documentation](https://vpic.nhtsa.dot.gov/api/)
- [Recalls API](https://api.nhtsa.gov/recalls/) -- vehicle-scoped: `/recallsByVehicle?make=X&model=Y&modelYear=Z`; base: `/recalls?offset=0&max=10&sort=recall573ReceivedDate&order=desc`
- [Complaints API](https://api.nhtsa.gov/complaints/) -- vehicle-scoped: `/complaintsByVehicle?make=X&model=Y&modelYear=Z`; base: `/complaints?offset=0&max=10`
- [Investigations bulk file](https://static.nhtsa.gov/odi/ffdd/inv/FLAT_INV.zip) -- TAB-delimited ODI flat file, refreshed daily; the source this server uses
- [Recall bulk files](https://static.nhtsa.gov/odi/ffdd/rcl/FLAT_RCL_POST_2010.zip) -- `FLAT_RCL_POST_2010.zip` and `FLAT_RCL_PRE_2010.zip`, TAB-delimited ODI flat files (layout `RCL.txt`), refreshed daily; the source for broad recall searches and the `recalls` list of `nhtsa_lookup_vehicles` `dataset_models`
- [Investigations API](https://api.nhtsa.gov/investigations) — status sorting for the open list. Vehicle associations come from the bulk file.
- [Standing General Order crash reporting](https://www.nhtsa.gov/laws-regulations/standing-general-order-crash-reporting) — current and archived ADAS, ADS and OTHER incident reports.
- [Products API](https://api.nhtsa.gov/products/vehicle/modelYears?issueType=r) -- discovery endpoint for valid makes/models/years by issue type (`r`=recalls, `c`=complaints, `i`=investigations)
- [Safety Ratings (NCAP) API](https://api.nhtsa.gov/SafetyRatings/)
- [@cyanheads/mcp-ts-core](https://www.npmjs.com/package/@cyanheads/mcp-ts-core)
