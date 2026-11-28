/**
 * The validation record's names and bounds, shared by its store
 * (postgresValidationRecord.ts) and the start that reads and writes it
 * (server/tenant/tenantValidationRecord.ts).
 *
 * One row per App and source: the build and the catalog a production start
 * last validated against, so the next start of the same build on the same
 * catalog — a restart, a second instance, a scale-out — reads one row instead
 * of checking the App against the database again.
 */
export const VALIDATION_RECORD_VERSION = 1;
