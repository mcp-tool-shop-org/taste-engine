CREATE TABLE IF NOT EXISTS override_receipts (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id),
      artifact_path TEXT NOT NULL,
      artifact_type TEXT NOT NULL,
      original_verdict TEXT NOT NULL,
      original_gate_result TEXT NOT NULL,
      action TEXT NOT NULL CHECK(action IN ('bypass','defer_repair','accept_as_is')),
      reason TEXT NOT NULL CHECK(length(trim(reason)) > 0),
      follow_up_artifact_id TEXT,
      created_at TEXT NOT NULL
    );
CREATE INDEX IF NOT EXISTS idx_override_project ON override_receipts(project_id, created_at);
INSERT INTO _migrations (version, applied_at) VALUES (6, datetime('now'));
