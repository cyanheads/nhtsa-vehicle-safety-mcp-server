<div align="center">
  <h1>@cyanheads/nhtsa-vehicle-safety-mcp-server</h1>
  <p><b>Decode VINs and search recalls, bulletins, complaints, crash reports, NCAP ratings and investigations via MCP. STDIO or Streamable HTTP.</b>
  <div>9 Tools</div>
  </p>
</div>

<div align="center">

[![Version](https://img.shields.io/badge/Version-0.14.1-blue.svg?style=flat-square)](./CHANGELOG.md) [![License](https://img.shields.io/badge/License-Apache%202.0-orange.svg?style=flat-square)](./LICENSE) [![Docker](https://img.shields.io/badge/Docker-ghcr.io-2496ED?style=flat-square&logo=docker&logoColor=white)](https://github.com/users/cyanheads/packages/container/package/nhtsa-vehicle-safety-mcp-server) [![MCP SDK](https://img.shields.io/badge/MCP%20SDK-2.6.0-green.svg?style=flat-square)](https://modelcontextprotocol.io/) [![npm](https://img.shields.io/npm/v/@cyanheads/nhtsa-vehicle-safety-mcp-server?style=flat-square&logo=npm&logoColor=white)](https://www.npmjs.com/package/@cyanheads/nhtsa-vehicle-safety-mcp-server) [![TypeScript](https://img.shields.io/badge/TypeScript-^7.1.2-3178C6.svg?style=flat-square)](https://www.typescriptlang.org/) [![Bun](https://img.shields.io/badge/Bun-v1.5.0-blueviolet.svg?style=flat-square)](https://bun.sh/)

</div>

<div align="center">

[![Install in Claude Desktop](https://img.shields.io/badge/Install_in-Claude_Desktop-D97757?style=for-the-badge&logo=anthropic&logoColor=white)](https://github.com/cyanheads/nhtsa-vehicle-safety-mcp-server/releases/latest/download/nhtsa-vehicle-safety-mcp-server.mcpb) [![Install in Codex](https://img.shields.io/badge/Install_in-Codex-000000?style=for-the-badge&logo=data%3Aimage%2Fsvg%2Bxml%3Bbase64%2CPHN2ZyByb2xlPSJpbWciIHZpZXdCb3g9IjAgMCAyNCAyNCIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIj48dGl0bGU%2BT3BlbkFJPC90aXRsZT48cGF0aCBmaWxsPSJ3aGl0ZSIgZD0iTTIyLjI4MTkgOS44MjExYTUuOTg0NyA1Ljk4NDcgMCAwIDAtLjUxNTctNC45MTA4IDYuMDQ2MiA2LjA0NjIgMCAwIDAtNi41MDk4LTIuOUE2LjA2NTEgNi4wNjUxIDAgMCAwIDQuOTgwNyA0LjE4MThhNS45ODQ3IDUuOTg0NyAwIDAgMC0zLjk5NzcgMi45IDYuMDQ2MiA2LjA0NjIgMCAwIDAgLjc0MjcgNy4wOTY2IDUuOTggNS45OCAwIDAgMCAuNTExIDQuOTEwNyA2LjA1MSA2LjA1MSAwIDAgMCA2LjUxNDYgMi45MDAxQTUuOTg0NyA1Ljk4NDcgMCAwIDAgMTMuMjU5OSAyNGE2LjA1NTcgNi4wNTU3IDAgMCAwIDUuNzcxOC00LjIwNTggNS45ODk0IDUuOTg5NCAwIDAgMCAzLjk5NzctMi45MDAxIDYuMDU1NyA2LjA1NTcgMCAwIDAtLjc0NzUtNy4wNzI5em0tOS4wMjIgMTIuNjA4MWE0LjQ3NTUgNC40NzU1IDAgMCAxLTIuODc2NC0xLjA0MDhsLjE0MTktLjA4MDQgNC43NzgzLTIuNzU4MmEuNzk0OC43OTQ4IDAgMCAwIC4zOTI3LS42ODEzdi02LjczNjlsMi4wMiAxLjE2ODZhLjA3MS4wNzEgMCAwIDEgLjAzOC4wNTJ2NS41ODI2YTQuNTA0IDQuNTA0IDAgMCAxLTQuNDk0NSA0LjQ5NDR6bS05LjY2MDctNC4xMjU0YTQuNDcwOCA0LjQ3MDggMCAwIDEtLjUzNDYtMy4wMTM3bC4xNDIuMDg1MiA0Ljc4MyAyLjc1ODJhLjc3MTIuNzcxMiAwIDAgMCAuNzgwNiAwbDUuODQyOC0zLjM2ODV2Mi4zMzI0YS4wODA0LjA4MDQgMCAwIDEtLjAzMzIuMDYxNUw5Ljc0IDE5Ljk1MDJhNC40OTkyIDQuNDk5MiAwIDAgMS02LjE0MDgtMS42NDY0ek0yLjM0MDggNy44OTU2YTQuNDg1IDQuNDg1IDAgMCAxIDIuMzY1NS0xLjk3MjhWMTEuNmEuNzY2NC43NjY0IDAgMCAwIC4zODc5LjY3NjVsNS44MTQ0IDMuMzU0My0yLjAyMDEgMS4xNjg1YS4wNzU3LjA3NTcgMCAwIDEtLjA3MSAwbC00LjgzMDMtMi43ODY1QTQuNTA0IDQuNTA0IDAgMCAxIDIuMzQwOCA3Ljg3MnptMTYuNTk2MyAzLjg1NThMMTMuMTAzOCA4LjM2NCAxNS4xMTkyIDcuMmEuMDc1Ny4wNzU3IDAgMCAxIC4wNzEgMGw0LjgzMDMgMi43OTEzYTQuNDk0NCA0LjQ5NDQgMCAwIDEtLjY3NjUgOC4xMDQydi01LjY3NzJhLjc5Ljc5IDAgMCAwLS40MDctLjY2N3ptMi4wMTA3LTMuMDIzMWwtLjE0Mi0uMDg1Mi00Ljc3MzUtMi43ODE4YS43NzU5Ljc3NTkgMCAwIDAtLjc4NTQgMEw5LjQwOSA5LjIyOTdWNi44OTc0YS4wNjYyLjA2NjIgMCAwIDEgLjAyODQtLjA2MTVsNC44MzAzLTIuNzg2NmE0LjQ5OTIgNC40OTkyIDAgMCAxIDYuNjgwMiA0LjY2ek04LjMwNjUgMTIuODYzbC0yLjAyLTEuMTYzOGEuMDgwNC4wODA0IDAgMCAxLS4wMzgtLjA1NjdWNi4wNzQyYTQuNDk5MiA0LjQ5OTIgMCAwIDEgNy4zNzU3LTMuNDUzN2wtLjE0Mi4wODA1TDguNzA0IDUuNDU5YS43OTQ4Ljc5NDggMCAwIDAtLjM5MjcuNjgxM3ptMS4wOTc2LTIuMzY1NGwyLjYwMi0xLjQ5OTggMi42MDY5IDEuNDk5OHYyLjk5OTRsLTIuNTk3NCAxLjQ5OTctMi42MDY3LTEuNDk5N1oiLz48L3N2Zz4%3D)](https://developers.openai.com/codex/mcp) [![Install in GitHub Copilot](https://img.shields.io/badge/Install_in-GitHub_Copilot-000000?style=for-the-badge&logo=githubcopilot&logoColor=white)](https://vscode.dev/redirect?url=vscode:mcp/install?%7B%22name%22%3A%22nhtsa-vehicle-safety-mcp-server%22%2C%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40cyanheads%2Fnhtsa-vehicle-safety-mcp-server%22%5D%7D)

[![Framework](https://img.shields.io/badge/Built%20on-@cyanheads/mcp--ts--core-67E8F9?style=flat-square)](https://www.npmjs.com/package/@cyanheads/mcp-ts-core)

</div>

<div align="center">

**Public Hosted Server:** [https://nhtsa.caseyjhand.com/mcp](https://nhtsa.caseyjhand.com/mcp)

</div>

---

## Overview

Check a U.S. vehicle's safety record by make, model and year, or start with a VIN. Follow NHTSA campaigns and investigations to their source documents and check manufacturer bulletins for repairs and warranty extensions.

### Tools

| Tool | Description |
|:---|:---|
| `nhtsa_get_vehicle_safety` | Comprehensive safety profile combining crash test ratings, recalls, complaint summary, and defect investigations with per-section availability status. |
| `nhtsa_search_recalls` | Find campaigns by vehicle, date, component, advisory, text or manufacturer number. Look up a campaign for affected products, repair counts and documents. |
| `nhtsa_search_bulletins` | Search manufacturer communications by vehicle and look up covered products and documents by NHTSA ID. |
| `nhtsa_search_complaints` | Consumer safety complaints with component breakdown and severity stats. |
| `nhtsa_search_crash_reports` | Search automated-driving and driver-assistance crash reports and count distinct known incidents. |
| `nhtsa_get_safety_ratings` | NCAP crash test ratings, safety concerns, test notes and driver-assistance feature evaluations. |
| `nhtsa_decode_vin` | Decode VINs for make, model, year, engine, safety equipment, and driver-assistance features (50 decoded per call). |
| `nhtsa_search_investigations` | Search NHTSA defect investigations (PE, EA, DP, RQ, AQ, and more), newest opened first. |
| `nhtsa_lookup_vehicles` | Look up makes, models, vehicle types, and manufacturer details from VPIC, and the model names NHTSA's datasets file a vehicle under. |

## Capability reference

All nine tools accept `year` for `modelYear`. `nhtsa_decode_vin` also accepts `vins` for `vin`. Use one spelling per field. Tool schemas list the canonical names.

- Vehicle names accept pasted dash variants and nonbreaking spaces. Local comparisons also recognize curly quotes. In bulk data, whole makes ignore spaces and hyphens (`Mercedes-Benz` matches `Mercedes Benz`). After an empty live lookup, the server tries an alternate space or hyphen spelling of the make, and a `notice` names that spelling if NHTSA does not answer for it. Model separators still matter.
- In complaints, recalls, bulletins, crash reports and investigations, `query` requires every term in any order, ignoring case. Terms match within words. Put phrases in double quotes, as in `"rod bearing" stall`.
- Campaign numbers and investigation IDs accept spaces and dashes (`23V–838`, `EA22-002`). For either lookup, `includeDocuments: true` adds links with titles, URLs and optional `postedDate`, newest first. `documentQuery` matches terms in titles and file names. Each record returns up to `documentLimit` links (default 100, maximum 5,000) starting at `documentOffset` (default 0). Compare `documentCount` matches with `documentTotal` listed. A missing requested list with a notice means the links were unavailable.

### `nhtsa_get_vehicle_safety` <sub>tool</sub>

- Combines NCAP crash test ratings, recall history, complaint summary, and the defect investigations covering the vehicle in a single response
- Frontal crash, side crash, and rollover ratings per vehicle variant with available safety concerns, test notes and recommended features
- Full recall text by default. `includeSummary: false` keeps consequences and advisories. It also keeps notes when there is no summary. If a row leaves out available text, `omittedText` names those fields. Look up the campaign to read them
- Complaint breakdown by component with crash, fire, injury, and death counts
- Investigations list every match newest-opened first, each with `matchedModels` (the model names that matched) and no summary. Read available summaries with `nhtsa_search_investigations` by `nhtsaId`
- Returns `sectionStatus` (available/partial/unavailable per section; investigations are available/unavailable) plus `warnings` so a partial NHTSA outage or a still-loading investigation file is not mistaken for a clean record
- When recalls or complaints come back empty, a `notice` points at `nhtsa_lookup_vehicles` with `operation="dataset_models"` and the tags to search each dataset under (`recalls`, `products`, `ncap`), because NHTSA can file one vehicle under different model names in each dataset

---

### `nhtsa_search_recalls` <sub>tool</sub>

- `campaignNumber` returns every affected product grouped by make and model, with distinct `modelYears` (empty for undated products), plus the ODI investigation ID when linked. A short number (`00V419`) returns each matching full campaign separately. Omit vehicle filters, `limit` and `offset`. Set `includeDocuments: true` for links
- Campaign lookups include `completion` from the latest submitted quarterly or annual report when available. Keep the reporting period and submission date with counts of units involved, remedied, unreachable and removed. Missing counts are unknown. Campaign totals cannot establish an individual VIN's repair status
- `make`, `model` and `modelYear` together, without `query`, `component` or `advisory`, return all vehicle recalls in NHTSA order. Supply either `limit` or `offset` to request a newest-first page (`pageScope: "vehicle"`). Both vehicle and campaign lookups keep available text regardless of `includeSummary`
- Broad searches accept any combination of vehicle fields, received dates, `component` (substring of any campaign component), `advisory` (`do_not_drive` or `park_outside`) and `query`. Supply at least one filter. Vehicle fields must match one association. A full vehicle with a component, advisory or query uses the files because the live lookup can omit components. Campaign lookups accept date bounds but reject vehicle, component, advisory and text filters
- `query` searches the summary, consequence, remedy, notes and `manufacturerCampaignNumber`, even with text hidden. For example, use `query: "25S77"` for a Ford letter bearing that number
- Broad pages show all campaign components and omit `summary`, `consequence`, `remedy` and `notes` unless `includeSummary: true`. Recall text preserves link destinations and superscript text without the surrounding tags. Only API lookups can report over-the-air updates
- Broad and vehicle pages sort newest received first, with exact `totalCount`, `offset` and `limit` (default 20, maximum 50). Inclusive `dateRange` bounds (`after`/`before`, calendar-valid `YYYY-MM-DD`) apply in every mode. Blank bounds are unset
- Check names tagged `recalls` in `nhtsa_lookup_vehicles` (`dataset_models`). One vehicle can have several. A broad search's received date can fall one day before the date reported by either lookup

---

### `nhtsa_search_bulletins` <sub>tool</sub>

- Supply `make`, `model` and `modelYear` for technical service bulletins and other manufacturer communications across all variants. Each NHTSA ID appears once, in first-seen order. Page with `offset` and `limit` (default 20, maximum 50). NHTSA's list can lag or omit communications
- Combine `query` across the summary and manufacturer bulletin number with a `component` substring and inclusive `dateRange` on the communication date. A bound excludes unknown dates
- Send the numeric NHTSA communication ID (`nhtsaId`) alone for covered products and document links. Products are grouped by make, model, type and manufacturer with `years` as filed. An empty `years` array means no year was supplied. Check the documents for warranty terms and repair details the summary may omit

---

### `nhtsa_search_complaints` <sub>tool</sub>

- Use `dateRange.after` or `dateRange.before` (inclusive `YYYY-MM-DD`) to filter by filing date (`dateComplaintFiled`). Blank bounds are unset. With a bound, a `notice` flags matching complaints excluded for missing or unusable filing dates
- Use `incidentDateRange` for the date of the failure. The same inclusive bounds apply after filing dates, before totals and paging. The notice counts unknown and unreliable incident dates separately
- Component breakdown covers every matching complaint regardless of pagination; up to 50 complaint narratives per page (default 20), offset pagination, sorted by filing date descending. A larger `limit` is lowered to 50 with a `notice` naming the next `offset` (see `NHTSA_CLAMP_LIMITS`)
- Optional `component` filter matches case-insensitively within each component name a complaint lists (e.g., "ENGINE", "AIR BAGS"); component names can themselves contain ", " (e.g., "SERVICE BRAKES, HYDRAULIC")
- Combine a narrative `query` with `severity`, component and filing dates. A report needs any selected outcome in `severity` (`crash`, `fire`, `injury`, `death`). An empty array leaves outcomes unfiltered
- On every page, `crashCount` and `fireCount` count matching reports, while `injuryCount` and `deathCount` sum reported people. Each complaint counts once overall and under each component it names
- An incident date NHTSA reported that the complaint's own filing date or model year rules out is disclosed as `unreliableIncidentDate` rather than served as the incident date

---

### `nhtsa_search_crash_reports` <sub>tool</sub>

- Search [NHTSA Standing General Order reports](https://www.nhtsa.gov/laws-regulations/standing-general-order-crash-reporting) by `system`, `severity`, vehicle, `reportingEntity`, `state`, `dateRange` and narrative `query`. Bounds select whole incident months. Undated reports fall outside an active range
- `system` is what the filing reports as engaged at any time from 30 seconds before the crash through its end. Filings that name a system but verify it was not engaged count as `other`. Each row keeps the system and engagement status as filed
- `reportId` accepts a versioned citation such as `13781-8739-1` and returns the latest revision. ID lookups include available narratives. For other searches use `includeNarrative: true`. Check `redactedFields` before interpreting a missing value
- `reportCount` and `severityCounts` cover reports across all pages. `incidentCount` counts distinct known incident IDs. `reportsWithoutIncidentId` counts unlinked reports. Several reports can describe one crash. The filings can be incomplete or unverified and lack the mileage or fleet sizes needed to calculate crash rates. A `notice` counts unknown-severity reports in unfiltered results (making other severity counts minimums, omitted for `severity: "unknown"`) as well as reports excluded for unknown severity, no published narrative under `query` (partially redacted narratives with public text stay searched) or unknown incident month under `dateRange`, reporting the unique excluded count when multiple exclusion counts overlap

---

### `nhtsa_get_safety_ratings` <sub>tool</sub>

- Supply make + model + modelYear or a prior `vehicleId`, never both. Keep the full NCAP model spelling, including slashes and internal spaces (`MX-5/ MIATA`), in both ratings and vehicle profiles
- Frontal crash, side crash (barrier + pole), and rollover ratings, plus ESC/forward-collision/lane-departure ADAS availability
- Check `safetyConcerns` and `testNotes` alongside the stars. `recommendedFeatures` can include availability and NHTSA evaluations. A missing evaluation leaves the result unknown
- On split pre-2011 records, `rollover.drivetrain` (`"4x2"` or `"4x4"`) names which drivetrain `rollover.rating`, `probability` and `dynamicTipResult` apply to (omitted when unsplit, unrated or unchecked). When both drivetrains were tested, `rollover.rating` is the 4x4 score (`drivetrain: "4x4"`) and `rollover.twoWheelDrive` holds the 4x2 result. Zero probability placeholders are omitted
- Per-record complaint, recall, and investigation counts are variant-scoped — not vehicle-level totals
- NCAP coverage starts at 1990, most complete for 2011+ model years

---

### `nhtsa_decode_vin` <sub>tool</sub>

- One VIN, or several in an array or in one string separated by spaces, semicolons, or commas; partial VINs accepted using `*` for unknown positions, each as its own entry
- A call decodes up to 50 VINs and accepts up to 500; the rest come back in `deferredVins` to pass back as `vin`. `VIN,YYYY` gives one VIN its own model year; optional `modelYear` covers the others
- VPIC accepts model years from 1981. An earlier year returns the VIN, requested year and VPIC refusal in `errorText`. Omit the year to decode what the VIN characters establish
- A blank entry, a character other than a letter, digit, or `*`, or a VIN over 17 characters is rejected before decoding (`empty_vin_list`, `invalid_vin`)
- Safety equipment includes VPIC's driver-assistance features (automatic emergency braking, lane keeping, blind spot warning, backup camera, adaptive cruise control, and others); `Optional` means the configuration offers the feature, not that this vehicle has it
- Check `series`, `series2`, `bodyCabType` and `gvwr` when distinguishing variants. Read `errorCode`, `errorText` and `additionalErrorText` together, even with code `0`. Verify any `suggestedVin` (`!` marks an error) and `possibleValues` against the original VIN

---

### `nhtsa_search_investigations` <sub>tool</sub>

- Investigation types: Preliminary Evaluations (PE), Engineering Analyses (EA), Defect Petitions (DP), Recall Queries (RQ), Audit Queries (AQ), and additional ODI codes (SQ, EQ, RP, and others). `investigationType` accepts a code or a type name matched whole, ignoring case (`Preliminary Evaluation`); an unrecognized value returns no rows with a `notice` listing the accepted codes and names
- `query` searches IDs, subjects and summaries even when summaries are hidden. Combine it with `component` and vehicle filters. Make and model match within names and must hold on the same vehicle association as `modelYear`
- `status: "O"` selects investigations NHTSA lists as open, `"C"` selects closed records and `"U"` selects undated records outside the open list. An ID lookup can confirm a close date for a `U` record. If the list is unavailable, a notice explains that `O` includes all records without a close date and their status is unknown
- Results are ordered newest-opened first. Rows list every linked `manufacturers` and `recallCampaigns` entry
- Search rows omit `summary` by default. Set `includeSummary: true` or look up one `nhtsaId` to read the full text when NHTSA supplies it
- Inclusive `openDateRange` and `closeDateRange` bounds (`after`/`before`, calendar-valid `YYYY-MM-DD`) filter before counting and pagination; active bounds exclude records without the corresponding usable date
- Supply `nhtsaId` without search filters for `vehicles` grouped by make and model with their actual `years` (empty means unknown). Add `includeDocuments: true` for document links
- Sourced from NHTSA’s ODI bulk file (`FLAT_INV.zip`), loaded on first use and refreshed on demand after 24 hours
- Up to 50 investigations per page (default 20), offset pagination; a larger `limit` is lowered to 50 with a `notice`

---

### `nhtsa_lookup_vehicles` <sub>tool</sub>

- Five operations: `makes`, `models`, `vehicle_types`, `manufacturer`, `dataset_models` — `makes` (through `make`), `models`, `vehicle_types`, and `manufacturer` match partial names
- `dataset_models` (requires `make` and `modelYear`) lists the model names NHTSA's complaint, NCAP, VPIC, and recall lists carry, each tagged `listedBy` `products`, `ncap`, `vpic`, or `recalls`. It takes the full make name (e.g., "Chevrolet"). Use it when a recall, complaint, or rating search comes back empty, then search under each name: recalls under the names tagged `recalls`, complaints under `products`, ratings under `ncap`
- On a cold start, `dataset_models` waits up to 30 seconds for the recall files. If the wait expires or the load fails, `unavailableLists` is `["recalls"]` with a `notice`, and the other lists answer. An older cached list keeps the `recalls` tag available
- `models` can be filtered by year; `models` and `vehicle_types` both require `make`
- Each operation rejects inactive filters: `makes` and `vehicle_types` accept `make`, `models` and `dataset_models` accept `make`/`modelYear`, and `manufacturer` accepts `manufacturer`. Optional blank strings are unset; operation-required make/manufacturer names must be nonblank
- Up to 200 results per page (default 100), offset pagination; a larger `limit` is lowered to 200 with a `notice`
- `manufacturer` lookups stop at a 500-record ceiling and disclose `truncated` when more may exist — VPIC publishes no match total

## Features

Built on [`@cyanheads/mcp-ts-core`](https://github.com/cyanheads/mcp-ts-core): stdio and Streamable HTTP transports, pluggable auth (`none` / `jwt` / `oauth`), swappable storage (`in-memory`, `filesystem`, `Supabase`, `Cloudflare KV/R2/D1`), structured logging with optional OpenTelemetry tracing.

NHTSA-specific:

- Vehicle profiles and complaint searches share complete complaint lists cached for up to ten minutes per vehicle
- The investigation, broad recall, completion and crash report indexes refresh independently on demand after 24 hours. A stale result names the source and last successful local load time. Where NHTSA supplies valid modification times, `investigationsFileModifiedAt` accompanies investigation searches and profiles, and `recallFilesModifiedAt` (`pre2010`, `post2010`) accompanies broad recalls and `dataset_models`. Reporting can lag those times
- Bulk loads run one at a time with a 120-second deadline per index (48 seconds for crash reports). Failures delay retries for at least 60 seconds or the longer `Retry-After` interval. Profiles and model lists wait up to 30 seconds for a cold index, campaign lookups up to 20 seconds for completion reports. A notice or warning identifies missing data
- Published `nhtsa-vehicle-safety-guide` skill (`skill://nhtsa-vehicle-safety-guide/SKILL.md`) with the identifier chains and gates for merging results across model names, make versus manufacturer, model year versus received date, and what an empty or Not Rated result proves
- No API key required — all NHTSA APIs are public

Agent-friendly output:

- Provenance: every tool echoes `effectiveQuery` in its enrichment block, so callers can verify exactly what was searched
- Graceful partial failure: `nhtsa_get_vehicle_safety` returns `sectionStatus` per section plus `warnings`, so a partial NHTSA outage isn't mistaken for a clean safety record
- Discriminated outputs: `unreliableIncidentDate` (complaints), VIN decode `errorCode`/`errorText`, and manufacturer-lookup `truncated` disclose data-quality limits rather than silently omitting or fabricating values

## Getting started

### Public Hosted Instance

A public instance is available at `https://nhtsa.caseyjhand.com/mcp` — no installation required. Point any MCP client at it via Streamable HTTP:

```json
{
  "mcpServers": {
    "nhtsa-vehicle-safety-mcp-server": {
      "type": "streamable-http",
      "url": "https://nhtsa.caseyjhand.com/mcp"
    }
  }
}
```

### Self-Hosted / Local

Add the following to your MCP client configuration file:

```json
{
  "mcpServers": {
    "nhtsa-vehicle-safety-mcp-server": {
      "type": "stdio",
      "command": "bunx",
      "args": ["@cyanheads/nhtsa-vehicle-safety-mcp-server@latest"],
      "env": {
        "MCP_TRANSPORT_TYPE": "stdio",
        "MCP_LOG_LEVEL": "info"
      }
    }
  }
}
```

Or with npx (no Bun required):

```json
{
  "mcpServers": {
    "nhtsa-vehicle-safety-mcp-server": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@cyanheads/nhtsa-vehicle-safety-mcp-server@latest"],
      "env": {
        "MCP_TRANSPORT_TYPE": "stdio",
        "MCP_LOG_LEVEL": "info"
      }
    }
  }
}
```

Or with Docker:

```json
{
  "mcpServers": {
    "nhtsa-vehicle-safety-mcp-server": {
      "type": "stdio",
      "command": "docker",
      "args": ["run", "-i", "--rm", "-e", "MCP_TRANSPORT_TYPE=stdio", "ghcr.io/cyanheads/nhtsa-vehicle-safety-mcp-server:latest"]
    }
  }
}
```

For Streamable HTTP, set the transport and start the server:

```sh
MCP_TRANSPORT_TYPE=http MCP_HTTP_PORT=3010 bun run start:http
# Server listens at http://localhost:3010/mcp
```

### Prerequisites

- [Bun v1.5.0](https://bun.sh/) or higher (or Node.js >= 24.0.0)

### Installation

1. **Clone the repository:**

```sh
git clone https://github.com/cyanheads/nhtsa-vehicle-safety-mcp-server.git
```

2. **Navigate into the directory:**

```sh
cd nhtsa-vehicle-safety-mcp-server
```

3. **Install dependencies:**

```sh
bun install
```

4. **Configure environment (optional):**

```sh
cp .env.example .env
# edit .env to override transport, auth, or storage defaults — no API key required
```

## Configuration

No API keys required — all NHTSA APIs are public.

| Variable | Description | Default |
|:---------|:------------|:--------|
| `MCP_TRANSPORT_TYPE` | Transport: `stdio` or `http`. | `stdio` |
| `MCP_HTTP_HOST` | HTTP server host. | `127.0.0.1` |
| `MCP_HTTP_PORT` | HTTP server port. | `3010` |
| `MCP_HTTP_ENDPOINT_PATH` | HTTP endpoint path. | `/mcp` |
| `MCP_AUTH_MODE` | Auth mode: `none`, `jwt`, or `oauth`. | `none` |
| `MCP_SESSION_MODE` | HTTP session posture: `auto`, `stateful`, or `stateless`. The server declares `stateless` in code — it keeps no per-session state — and this variable overrides that. | `stateless` |
| `NHTSA_CLAMP_LIMITS` | Lower oversized `limit` and `documentLimit` requests to the maximum and defer VINs beyond the first 50 with a notice. Set to `false` to reject instead (`limit_too_large`, `batch_too_large`). | `true` |
| `NHTSA_VEHICLE_PAGING` | Accept `limit` and `offset` on vehicle recall lookups. Set to `false` to reject either with `mode_conflict`. Broad searches still page and campaign lookups reject row paging. Document paging is independent. Invalid values for either NHTSA flag fail startup. | `true` |
| `MCP_LOG_LEVEL` | Log level (RFC 5424). | `info` |
| `LOG_TOOL_FAILURE_PAYLOADS` | Log each failed tool call's arguments and result, redacted by key name and capped at `LOG_TOOL_FAILURE_PAYLOAD_MAX_BYTES` (default `16384`). A secret inside a free-form value is not redacted. | `false` |
| `OTEL_ENABLED` | Enable [OpenTelemetry instrumentation](https://github.com/cyanheads/mcp-ts-core/tree/main/docs/telemetry) (spans, metrics, completion logs). | `false` |
| `MCP_USAGE_REPORTING` | Set to `true` to opt in to a daily summary of tool-call counts, failure types, and latency, sent to the server's author. Never includes argument values, results, or error messages. Respects `DO_NOT_TRACK`. See [Usage reports](#usage-reports). | unset (off) |

See [`.env.example`](./.env.example) for the full list of optional overrides.

### Usage reports

Usage reports (telemetry) are **off by default**. To opt in, set `MCP_USAGE_REPORTING=true`. A nonblank `DO_NOT_TRACK` value other than `0`, `false`, `no`, or `off` disables reports.

When on, the server sends a summary to `https://telemetry.cyanheads.com/v1/reports` once a day and at shutdown: tool-call counts, failure types, latency, the server and runtime versions, OS, and CPU architecture. It identifies the install only by a keyed hash of a random ID and never includes argument values, results, error messages, environment values, or hostnames. Set `MCP_USAGE_REPORTING_ENDPOINT` to use your own receiver. [Full report format](https://github.com/cyanheads/mcp-ts-core/blob/main/framework-skills/api-telemetry/SKILL.md#usage-reports).

## Running the server

### Local development

- **Build and run:**

  ```sh
  # One-time build
  bun run rebuild

  # Run the built server
  bun run start:stdio
  # or
  bun run start:http
  ```

- **Run checks and tests:**

  ```sh
  bun run devcheck   # Lint, format, typecheck, security
  bun run test       # Vitest test suite
  bun run lint:mcp   # Validate MCP definitions against spec
  ```

### Docker

```sh
docker build -t nhtsa-vehicle-safety-mcp-server .
docker run --rm -p 3010:3010 nhtsa-vehicle-safety-mcp-server
```

The Dockerfile defaults to HTTP transport and logs to `/var/log/nhtsa-vehicle-safety-mcp-server`; it restates the stateless session mode the server already declares. OpenTelemetry peer dependencies are installed by default — build with `--build-arg OTEL_ENABLED=false` to omit them.

## Project structure

| Directory | Purpose |
|:----------|:--------|
| `src/index.ts` | `createApp()` entry point — registers tools and inits the NHTSA service. |
| `src/config/` | Server configuration for page limits, VIN batches and vehicle recall paging. |
| `src/mcp-server/tools/definitions/` | Tool definitions (`*.tool.ts`). |
| `src/mcp-server/tools/request-cap.ts` | Page-size and VIN-batch caps shared by the tools. |
| `src/services/nhtsa/` | NHTSA clients, complaint cache, bulk indexes, document matching and normalization. |
| `skills/` | Published `nhtsa-vehicle-safety-guide` skill, served over MCP and shipped in the npm package and Docker image. |
| `tests/` | Unit and integration tests mirroring `src/`. |

## Development guide

See [`CLAUDE.md`](./CLAUDE.md) for development guidelines and architectural rules. The short version:

- Handlers throw, framework catches — no `try/catch` in tool logic
- Use `ctx.log` for request-scoped logging
- One tool per file, `nhtsa_` prefix for every tool name, registered in `createApp()`
- Validate raw NHTSA responses → normalize to domain types → return the output schema; never fabricate a field NHTSA didn't provide

## Data sources

All data comes from NHTSA's public APIs and bulk files:

- **Recalls API** — `api.nhtsa.gov/recalls`
- **Manufacturer communications and safety documents** — `api.nhtsa.gov/vehicles/byYmmt` and `api.nhtsa.gov/safetyIssues/byNhtsaId`
- **Completion reports** — `static.nhtsa.gov/odi/ffdd/rcl/FLAT_RCL_Qrtly_Rpts.zip` and `FLAT_RCL_Annual_Rpts.zip`
- **Complaints API** — `api.nhtsa.gov/complaints`; `dataset_models` also reads its model-name list at `api.nhtsa.gov/products/vehicle/models`
- **Crash reports** — current and archived ADAS, ADS and OTHER files under `static.nhtsa.gov/odi/ffdd/sgo-2021-01/`
- **Safety Ratings API** — `api.nhtsa.gov/SafetyRatings`
- **Investigations bulk file** — `static.nhtsa.gov/odi/ffdd/inv/FLAT_INV.zip`, used by `nhtsa_search_investigations` and `nhtsa_get_vehicle_safety`
- **Investigation status** — `api.nhtsa.gov/investigations` and `api.nhtsa.gov/safetyIssues/byNhtsaId`
- **Recall bulk files** — `static.nhtsa.gov/odi/ffdd/rcl/FLAT_RCL_POST_2010.zip` and `FLAT_RCL_PRE_2010.zip`, used by broad `nhtsa_search_recalls` searches and the `recalls` list of `dataset_models`
- **VPIC API** — `vpic.nhtsa.dot.gov/api/vehicles`

## Contributing

Issues are welcome. Run checks and tests before submitting:

```sh
bun run devcheck
bun run test
```

## License

Apache-2.0 — see [LICENSE](LICENSE) for details.
