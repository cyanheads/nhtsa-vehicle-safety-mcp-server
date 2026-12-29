---
name: nhtsa-vehicle-safety-guide
description: Use the nhtsa_* tools to trace a VIN or model to recalls, repair counts, service bulletins, owner complaints, NCAP ratings, defect investigations and automated-driving or driver-assistance crash reports. Covers campaign number forms, document links, warranty evidence, merging results across model names, make versus manufacturer, model year versus filing date, and what missing data proves. Includes child seats, tires and equipment.
license: Apache-2.0
metadata:
  author: "cyanheads"
  version: "1.4"
---

## Scope

Use U.S. NHTSA records for model-year safety questions. Manufacturer communications include technical service bulletins and warranty extensions. A bulletin can describe a repair without a recall.

- A **recall** is a campaign with a remedy, keyed by campaign number. An **investigation** is NHTSA's own defect inquiry (Preliminary Evaluation, Engineering Analysis, and other types) and lists the recalls it led to. A **complaint** is one owner's report, keyed by its ODI number.
- Recall searches find child seats and tires by brand: run a broad recall search with the brand as the make (`Graco`, `Bridgestone`).
- Not here: whether one VIN is in a campaign or still unrepaired (no tool takes a VIN for recalls), nationwide crash-fatality statistics, IIHS or non-U.S. ratings, vehicle history.

## Identifiers

| Identifier | Looks like | Comes from | Feeds |
|:--|:--|:--|:--|
| Campaign number | `24V744000`; the letter after the first two digits is the type: `V` vehicle, `E` equipment, `T` tire, `C` child seat; a few campaigns carry `I` or `X` | recall results; an investigation's `recallCampaigns` | nhtsa_search_recalls, campaign lookup |
| Investigation ID | type prefix plus a number, `EA23003`; some older IDs hold a letter, `EA78N34` | investigation rows; the `investigationId` of a campaign lookup | nhtsa_search_investigations, ID lookup |
| NCAP `vehicleId` | a number per tested variant | nhtsa_get_vehicle_safety, nhtsa_get_safety_ratings | nhtsa_get_safety_ratings |
| ODI number | complaint `odiNumber` | complaint rows | the key for merging complaints |
| Communication ID | numeric `11037702` | nhtsa_search_bulletins vehicle results | nhtsa_search_bulletins by `nhtsaId` alone. The manufacturer's `A26-016` belongs in a vehicle search as text |
| Crash report ID | `13781-8739`, sometimes cited with a version suffix (`13781-8739-1`) | an investigation summary or crash report row | nhtsa_search_crash_reports by `reportId`. Both forms retrieve the latest version |
| Dataset model name | uppercase, tagged `products`, `ncap`, `vpic`, or `recalls`; `unavailableLists` names a list that did not load | nhtsa_lookup_vehicles `dataset_models` | complaint, rating, and recall searches |

Campaign numbers come in two forms:

- Investigations list each campaign in the 9-character form or a 6-character one (`24V744`). Pass either exactly as listed: a 6-character number returns every campaign it covers (`00V419` → `00V419001` and `00V419002`), each with its own detail. Never append `000` yourself: `00V419000` matches nothing.
- The leading digits are not the received date: `13V544000` was received 2015-10-30. Filter dates with the date range, never by prefix.
- Spaces and dashes in campaign and investigation IDs are optional. A manufacturer number such as Ford’s `25S77` belongs in the recall `query` field. Read `manufacturerCampaignNumber` and confirm the vehicle on the resulting campaign.

## Gates

- **Date each source separately.** Complaints in searches and profiles can be cached for ten minutes. Broad recalls and the `recalls` model list share two archive dates (`recallFilesModifiedAt`). Profiles and investigation searches share `investigationsFileModifiedAt`. These are NHTSA modification times where known. They establish no reporting cutoff. A stale notice gives a separate local load time for the named index, including completion reports. Qualify that part of the answer and retry before calling it current.
- **Check the document count before ruling out a link.** Request `includeDocuments` on a campaign or investigation ID lookup. Each record has its own page. `documentTotal` counts all listed links, `documentCount` counts matches before paging. If the page is empty, check both counts and `documentOffset`. Search `documentQuery: "resume"` for investigation opening and closing records. Bulletin ID lookups include all available links automatically. A missing requested list with a notice means unknown. Keep separate links even if titles repeat. A posting date can differ from the communication, campaign or investigation date.
- **Run `dataset_models` whenever the answer must be complete, notice or not.** NHTSA files one vehicle under several names, and the notices that point to this lookup fire only when a search comes back empty. For a 2014 Chevrolet, `SILVERADO 1500` returns recalls, NCAP variants, and complaints with no notice, while a separate set of recalls sits only under the name `SILVERADO`, tagged `vpic` and `recalls`. Search recalls under the names tagged `recalls`, complaints under `products`, ratings under `ncap`. The model-name notice of nhtsa_get_vehicle_safety names all three tags; that of nhtsa_search_recalls names `recalls`. A list in `unavailableLists` is missing from the result, so its tag marks nothing: call again before treating the names as complete. A name tagged `recalls` can still return nothing on a vehicle lookup (2014 `CHEVEROLET SS`, which the lookup files under `SS`); search it by make and model without the year, then read each campaign's model years from a campaign lookup (`affectedVehicles[].modelYears`), since broad rows carry none.
- **Pin the series before searching under it.** `3GCUKRECXEG100001` decodes to Silverado, trim LT, series 1500. Match `series` and `series2` to the dataset names, then use `bodyCabType` and `gvwr` to narrow variants. Ask if several still fit. Copy an NCAP model whole, including the slash and space in `MX-5/ MIATA`. Keep model hyphens even though whole makes in bulk files match with or without them. A live lookup retries an empty make with alternate separators. Check `effectiveQuery` for which spelling worked before combining sources. A notice naming `complaints.make=…` or another source means that spelling went unchecked, so retry before reporting none.
- **Never add complaint totals across names.** Names can return the same complaints, as with 2016 Tesla `MODEL S 85D` and `MODEL S P90D`. Merge complaints by ODI number and recalls by campaign number.
- **A recall names a model year, not a VIN.** Campaigns cover "certain" vehicles by build date (`14V246000`: 2014 Silverados manufactured May 23, 2013, through March 25, 2014). Say the model year was recalled. Never say the user's vehicle is affected or still unrepaired; that takes a VIN-level recall check, which no tool here does.
- **Make is not manufacturer.** A broad recall search matches the vehicle's make. Toyota Motor Engineering & Manufacturing files Lexus campaigns that only make `Lexus` returns, and make `Toyota` also returns a BMW-filed Supra campaign (`26V056000`) and distributors' campaigns. For one manufacturer's recalls, search each of its makes and keep rows by `manufacturer`.
- **Distinguish model year from calendar dates.** The 2014-model-year trucks in campaign `13V488000` were recalled in 2013. Use `modelYear` to select vehicles and `dateRange` to select when NHTSA received the recall or when the owner filed the complaint. If “2020 recalls” could mean either year, ask.
- **Widen a decisive date bound by a day.** A broad search can date a campaign one day before the campaign and vehicle lookups do (`24V744000`: 2024-10-03 against 2024-10-04). When the bound decides whether a campaign counts, widen it a day and confirm the date with a campaign lookup.
- **Compare filings across a recall date.** Both bounds include the day you pass. For a March 31 recall, end the first complaint search on March 30 and start the second on March 31. Keep the same component filter. These counts measure when people filed reports, regardless of when the incidents happened. A notice identifies exclusions for unknown filing dates. To count failures that predate the recall but were filed afterward, combine `dateRange.after` on March 31 with `incidentDateRange.before` on March 30. Report the separate exclusions for missing and unreliable incident dates.
- **Separate a component from a symptom.** A component stem like `BRAKE` catches `PARKING BRAKE` where `BRAKES` misses it. For reports that mention brakes under other components, search narratives separately. In complaint, investigation, recall, crash report and bulletin searches, `"rod bearing" stall` requires the phrase and the substring `stall` in either order. Try alternate wording before concluding a symptom went unreported.
- **Count reports and people separately.** For fire or crash reports, select both outcomes together. A complaint reporting both counts once in `totalCount` and once in each outcome count. Injury and death totals count people. Use the totals from one page, even for a filtered search. Summing component rows or pages counts reports repeatedly.
- **Complaint counts are raw owner reports with no sales denominator.** Never rank vehicles by them.
- **Read each NCAP test independently.** “Not Rated” means no published score for that test. The 2007 Camry and 2010 Accord have unrated overall scores but published rollover scores. When `rollover.twoWheelDrive` is present, it holds the 4x2 result and `rollover.rating` is the 4x4 result. Read each `dynamicTipResult` with its own drivetrain: the 2004 Explorer tipped only as a 4x2. Missing probability leaves the risk estimate unknown. From 2011, one variant can be unrated where another has stars (2011 Accord, 2-door overall unrated and 4-door sedan 5 stars). Keep pre-2011 scores separate from later scores.
- **Match the NCAP variant.** Ratings come per tested variant: the 2014 `SILVERADO 1500` has six, by cab style and drive. Report the one matching the user's vehicle, or the spread. Read `safetyConcerns` and `testNotes` even for a five-star position. If the notice says the check failed, leave concerns unknown. A missing feature evaluation says nothing about whether it passed.
- **Treat a check-digit warning as a likely typo.** A mistyped VIN can return code `1` alongside a plausible make, model and year. Check `additionalErrorText` even for code `0`. Verify the VIN and any model-year warning before proceeding. `!` in `suggestedVin` marks an error position. Never silently substitute a character from `possibleValues`. VPIC refuses explicit years before 1981. An omitted year may yield partial information. Never use a refused year as a confirmed model year.

## Core chain

"Is my 2014 Silverado safe?"

1. nhtsa_get_vehicle_safety with the user's make, model, and model year.
2. nhtsa_lookup_vehicles `dataset_models` for the make and model year. Pick the series that matches the user's vehicle; ask when several fit.
3. Cover every name, skipping whichever step 1 already searched: nhtsa_get_vehicle_safety under the series name (tagged `products` and `ncap`), and nhtsa_search_recalls for the vehicle under each name tagged `recalls`. Merge the recall lists by campaign number.
4. Report the matching NCAP variant, the merged recalls as model-year recalls, the investigations step 1 lists, and complaint patterns by component.

## Workflows

**VINs to recalls.** Decode the VINs and set aside any with a check-digit warning. Call `dataset_models` once per make and model year, then run each recall lookup once per model name, not once per VIN. Every answer stays at model-year level.

**A manufacturer's recalls since a date.** Run a broad recall search per make with the date range, page with offset until `totalCount` is reached, keep the rows whose `manufacturer` matches, and apply the date-bound gate.

**Investigations of a vehicle.** Check `sectionStatus.investigations` first. Retry an unavailable section. Inspect `matchedModels` since a search for Cherokee can include Grand Cherokee. If a year search misses, drop the year and inspect each candidate with nhtsa_search_investigations by `nhtsaId`. Use its `vehicles` groups to pair models and years. An empty years list means no year supplied. Never combine the separate model and year lists. EA22002 lists model years 2012–2023 across all vehicles. Its MODEL Y entries start in 2020.

**Reading investigation status.** Read `statusName` and the notice with the code. `O` normally means listed open. If the status list was unavailable, `O` means no close date was reported and the status is unknown. For `U`, check the exact ID before reporting the status. A detail record can supply a close date missing from the file. `C` means closed.

**From an investigation to reported crashes.** Pass a cited report ID to nhtsa_search_crash_reports and compare the returned `reportVersion` with the citation. For a count of reported fatal incidents, filter by `severity: "fatality"` and the reported `system`. Use `incidentCount` once across all pages and report `reportsWithoutIncidentId` separately. `severityCounts` counts reports, and multiple reports can describe one crash. Reports with unknown severity never match that filter. Repeat the search without `severity` to see how many there are, and call a fatal count a minimum. `system` covers engagement at any time from 30 seconds before the crash through its end, not at impact. `other` includes unknown engagement and systems verified as not engaged. Check `filedSystem` and `engagementStatus` before calling a system involved. Missing or withheld narratives cannot establish that a symptom was absent. Reports can be unverified, and raw counts cannot establish crash rates.

**Investigation to recall and back.** A vehicle recall list carries no `investigationId`. Look the campaign up by number to get the ID when linked, then fetch the investigation by ID. Its `recallCampaigns` go back to campaign lookups as listed.

**Advisory to repair counts.** Search broadly for `do_not_drive` or `park_outside` and a component like `TRACTION BATTERY`. Include make, model and year to narrow the same search to one vehicle. Keep the broad row as evidence of the matching component, since the vehicle or campaign API may display another. Check each full campaign's `affectedVehicles` and linked reports. Quote `completion` counts with the reporting period and submission date. The latest submission may describe an old period. Preserve reported zeros, treat absent counts as unknown and retry a pending load. Keep `potentialUnitsAffected` separate from reported units involved. Don't infer an official completion rate or a particular VIN's repair status.

**Owner complaint to warranty terms.** For a 2019 Honda CR-V with a head gasket complaint, check nhtsa_search_bulletins even if no recall describes the repair. Search the vehicle for the symptom or a known bulletin number such as A26-016. The vehicle search combines variants. Follow the numeric ID to the covered products, match the make, model, manufacturer and `years`, and open the linked bulletin before quoting mileage, time or eligibility conditions. Summaries can omit the warranty. A missing product list leaves applicability unknown, and the live search can miss communications.

**Review many campaigns.** Set `includeSummary: false` on the vehicle profile to keep advisories and consequences. `omittedText` names fields available through a campaign lookup. Read notes when a summary is absent, especially on older vehicles. For newest first, request a page of vehicle recalls. If paging is disabled, drop both paging fields and check the received dates yourself. The complete vehicle list follows NHTSA order.
