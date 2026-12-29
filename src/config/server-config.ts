/**
 * @fileoverview Server-specific configuration, parsed from the environment on first read.
 * @module config/server-config
 */

import { z } from '@cyanheads/mcp-ts-core';
import { parseEnvConfig } from '@cyanheads/mcp-ts-core/config';

const ServerConfigSchema = z.object({
  vehiclePaging: z
    .stringbool()
    .default(true)
    .describe(
      'Accept limit and offset on vehicle recall lookups. Disable to restore the paging conflict.',
    ),
  clampLimits: z
    .stringbool()
    .default(true)
    .describe(
      'Clamp limit, documentLimit and VIN batches with a notice. Set false to reject oversized requests instead.',
    ),
});

export type ServerConfig = z.infer<typeof ServerConfigSchema>;

let _config: ServerConfig | undefined;

/**
 * The parsed server configuration, cached after the first read.
 * @throws {McpError} `ConfigurationError` naming the variable when a value fails to parse.
 */
export function getServerConfig(): ServerConfig {
  _config ??= parseEnvConfig(ServerConfigSchema, {
    clampLimits: 'NHTSA_CLAMP_LIMITS',
    vehiclePaging: 'NHTSA_VEHICLE_PAGING',
  });
  return _config;
}
