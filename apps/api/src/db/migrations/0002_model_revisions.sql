-- ============================================================================
-- Spriter 3D Design Review — Model Revisions & Many-to-Many Annotation Links
-- Migration: 0002_model_revisions.sql
-- Idempotent: safe to re-run via PgSqlExecutor.runMigrations().
-- ============================================================================

CREATE TABLE IF NOT EXISTS model_revisions (
    id UUID PRIMARY KEY,
    model_id UUID NOT NULL REFERENCES models(id) ON DELETE CASCADE,
    source_model_id UUID REFERENCES models(id) ON DELETE SET NULL,
    revision_number INTEGER NOT NULL DEFAULT 1 CHECK (revision_number >= 1),
    scope VARCHAR(24) NOT NULL DEFAULT 'GLOBAL' CHECK (scope IN ('GLOBAL', 'ANNOTATIONS')),
    summary TEXT NOT NULL DEFAULT '',
    author_id UUID NOT NULL REFERENCES users(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_model_revisions_model_created
    ON model_revisions(model_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_model_revisions_source
    ON model_revisions(source_model_id);

CREATE TABLE IF NOT EXISTS model_revision_annotations (
    revision_id UUID NOT NULL REFERENCES model_revisions(id) ON DELETE CASCADE,
    annotation_id UUID NOT NULL REFERENCES annotations(id) ON DELETE CASCADE,
    source_annotation_id UUID REFERENCES annotations(id) ON DELETE SET NULL,
    PRIMARY KEY (revision_id, annotation_id)
);

CREATE INDEX IF NOT EXISTS idx_model_rev_ann_annotation
    ON model_revision_annotations(annotation_id);
