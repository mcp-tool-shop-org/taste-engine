-- Taste Engine: explicit canon snapshot membership

CREATE TABLE IF NOT EXISTS canon_snapshot_statements (
  snapshot_id TEXT NOT NULL REFERENCES canon_version_snapshots(id) ON DELETE CASCADE,
  statement_id TEXT NOT NULL REFERENCES canon_statements(id) ON DELETE CASCADE,
  PRIMARY KEY (snapshot_id, statement_id)
);

CREATE TABLE IF NOT EXISTS canon_snapshot_tensions (
  snapshot_id TEXT NOT NULL REFERENCES canon_version_snapshots(id) ON DELETE CASCADE,
  tension_id TEXT NOT NULL REFERENCES accepted_tensions(id) ON DELETE CASCADE,
  PRIMARY KEY (snapshot_id, tension_id)
);

CREATE INDEX IF NOT EXISTS idx_snapshot_statements_snapshot ON canon_snapshot_statements(snapshot_id);
CREATE INDEX IF NOT EXISTS idx_snapshot_tensions_snapshot ON canon_snapshot_tensions(snapshot_id);

-- Backfill membership for any snapshots created prior to migration 007.
INSERT OR IGNORE INTO canon_snapshot_statements (snapshot_id, statement_id)
SELECT snap.id, cs.id
FROM canon_version_snapshots snap
JOIN canon_statements cs
  ON cs.project_id = snap.project_id
 AND cs.lifecycle = 'accepted'
 AND cs.canon_version IS NOT NULL
JOIN canon_version_snapshots origin
  ON origin.project_id = snap.project_id
 AND origin.label = cs.canon_version
 AND origin.created_at <= snap.created_at;

INSERT OR IGNORE INTO canon_snapshot_tensions (snapshot_id, tension_id)
SELECT snap.id, at.id
FROM canon_version_snapshots snap
JOIN accepted_tensions at
  ON at.project_id = snap.project_id
 AND at.canon_version != 'pending'
JOIN canon_version_snapshots origin
  ON origin.project_id = snap.project_id
 AND origin.label = at.canon_version
 AND origin.created_at <= snap.created_at;

INSERT INTO _migrations (version, applied_at) VALUES (7, datetime('now'));
