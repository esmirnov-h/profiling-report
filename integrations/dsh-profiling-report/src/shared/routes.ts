/** Host HTTP routes used by the browser half. */
export const HTML_ROUTE = 'api/dsh-profiling-report/html'
export const BYTES_ROUTE = 'api/dsh-profiling-report/bytes'
/**
 * POST body `{ name }` → vendored viewer/wasm/sudu bytes.
 * Cordis `connection.fetch` GET subpaths return 400 in practice; POST matches /bytes.
 */
export const ASSET_ROUTE = 'api/dsh-profiling-report/asset'
/** @deprecated Alias kept for older client strings; prefer ASSET_ROUTE. */
export const ASSETS_ROUTE = ASSET_ROUTE

/** Reject oversized archives (full buffer required by ProfilingReport). */
export const MAX_REPORT_BYTES = 512 * 1024 * 1024

/**
 * Cap for the base64 JSON envelope. The envelope holds the base64 text (4/3 of
 * the report) plus its JSON-serialized copy, so it must stay far below the
 * binary limit; larger reports must use the octet-stream transport.
 */
export const MAX_JSON_ENVELOPE_BYTES = 32 * 1024 * 1024

/** Error code when a report exceeds MAX_JSON_ENVELOPE_BYTES on `format: 'base64'`. */
export const BASE64_TOO_LARGE_CODE = 'dsh-profiling-report/base64-too-large'

/**
 * Report distribution for the right sidebar.
 *
 * `reports` lists what is ready; `report` returns one HTML body.
 */
export const PUBLISH_ROUTE = 'api/dsh-profiling-report/publish'
export const REPORTS_ROUTE = 'api/dsh-profiling-report/reports'
export const REPORT_ROUTE = 'api/dsh-profiling-report/report'
/**
 * Client heartbeat: the browser half reports whether it found the sidebar-right
 * services, written under the OS temp directory for diagnostics without a console.
 */
export const CLIENT_STATUS_ROUTE = 'api/dsh-profiling-report/client-status'
