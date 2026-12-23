-- ============================================================================
-- Spriter 3D Design Review — Extend Operational Audit Outcome for DELETED
-- Migration: 0001_audit_deleted_outcome.sql
-- Ensures delete operations are audited with outcome = 'DELETED' instead of
-- 'UPDATED', keeping ADR-001 patch conflict_rate telemetry accurate.
-- Idempotent: safe to re-run via PgSqlExecutor.runMigrations().
-- ============================================================================

ALTER TABLE operational_audit_logs
    DROP CONSTRAINT IF EXISTS operational_audit_logs_outcome_check;

ALTER TABLE operational_audit_logs
    ADD CONSTRAINT operational_audit_logs_outcome_check
    CHECK (outcome IN ('CREATED', 'UPDATED', 'DELETED', 'COMMENTED', 'CONCURRENCY_CONFLICT', 'INVARIANT_VIOLATION'));

CREATE INDEX IF NOT EXISTS idx_operational_audit_logs_expires_outcome
    ON operational_audit_logs(expires_at, outcome);
