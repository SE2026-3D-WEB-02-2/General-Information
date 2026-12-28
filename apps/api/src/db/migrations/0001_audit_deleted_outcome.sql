-- ============================================================================
-- Spriter 3D Design Review — Extend Operational Audit Outcome for DELETED
-- Migration: 0001_audit_deleted_outcome.sql
-- ============================================================================

ALTER TABLE operational_audit_logs
    DROP CONSTRAINT IF EXISTS operational_audit_logs_outcome_check;

ALTER TABLE operational_audit_logs
    ADD CONSTRAINT operational_audit_logs_outcome_check
    CHECK (outcome IN ('CREATED', 'UPDATED', 'DELETED', 'COMMENTED', 'CONCURRENCY_CONFLICT', 'INVARIANT_VIOLATION'));
