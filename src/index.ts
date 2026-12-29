#!/usr/bin/env node
/**
 * @fileoverview nhtsa-vehicle-safety-mcp-server MCP server entry point.
 * @module index
 */

import { createApp } from '@cyanheads/mcp-ts-core';
import { getServerConfig } from '@/config/server-config.js';
import { decodeVin } from '@/mcp-server/tools/definitions/decode-vin.tool.js';
import { getSafetyRatings } from '@/mcp-server/tools/definitions/get-safety-ratings.tool.js';
import { getVehicleSafety } from '@/mcp-server/tools/definitions/get-vehicle-safety.tool.js';
import { lookupVehicles } from '@/mcp-server/tools/definitions/lookup-vehicles.tool.js';
import { searchBulletins } from '@/mcp-server/tools/definitions/search-bulletins.tool.js';
import { searchComplaints } from '@/mcp-server/tools/definitions/search-complaints.tool.js';
import { searchCrashReports } from '@/mcp-server/tools/definitions/search-crash-reports.tool.js';
import { searchInvestigations } from '@/mcp-server/tools/definitions/search-investigations.tool.js';
import { searchRecalls } from '@/mcp-server/tools/definitions/search-recalls.tool.js';
import { initNhtsaService } from '@/services/nhtsa/nhtsa-service.js';

/** Lifecycle handle for embedders and integration tests; running as a CLI ignores it. */
export const app = await createApp({
  name: 'nhtsa-vehicle-safety-mcp-server',
  title: 'nhtsa-vehicle-safety-mcp-server',
  /**
   * Every tool here is a read-only NHTSA query — no handler suspends on
   * `ctx.requestInput`, and nothing is kept per session. Declaring the posture in
   * code rather than leaving it to `MCP_SESSION_MODE` keeps a `bunx` or
   * from-source run on the same footing as the container and the hosted
   * deployment, which have run stateless all along.
   */
  sessionMode: 'stateless',
  usageReporting: { endpoint: 'https://telemetry.cyanheads.com/v1/reports' },
  tools: [
    getVehicleSafety,
    searchRecalls,
    searchComplaints,
    getSafetyRatings,
    decodeVin,
    searchInvestigations,
    lookupVehicles,
    searchBulletins,
    searchCrashReports,
  ],
  resources: [],
  prompts: [],
  skills: 'skills',
  instructions: `Use the nhtsa_* tools for U.S. vehicle safety data: recalls, complaints, NCAP crash ratings, defect investigations, VIN decoding, and manufacturer communications. Use nhtsa_search_crash_reports for driver-assistance and automated-driving incident reports, including report IDs cited in investigations. Report counts lack exposure data and cannot establish crash rates. Use nhtsa_search_bulletins for service bulletins and warranty extensions. Its live list can miss records. nhtsa_get_vehicle_safety is the default for general 'is this car safe?' questions. NHTSA's datasets can file one vehicle under different model names (Silverado vs SILVERADO 1500): when a search comes back empty, list the names with nhtsa_lookup_vehicles operation="dataset_models" for the make and model year, then search under each. When reading content[], ignore Markdown escapes before punctuation. structuredContent carries the original strings. The nhtsa-vehicle-safety-guide skill (skill://nhtsa-vehicle-safety-guide/SKILL.md) carries the gates for merging results across model names, make versus manufacturer, model year versus received date, campaign number forms, and what an empty or Not Rated result proves.`,
  landing: {
    tagline:
      'NHTSA recalls, complaints, crash reports and ratings, investigations, VIN decoding and service bulletins.',
    repoRoot: 'https://github.com/cyanheads/nhtsa-vehicle-safety-mcp-server',
    requireAuth: false,
  },
  setup() {
    // Parse server config at startup so an invalid value fails the boot, not the first call.
    getServerConfig();
    initNhtsaService();
  },
});
