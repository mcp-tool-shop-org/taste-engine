import type Database from "better-sqlite3";
import type {
  ReviewFeedback,
  DimensionFeedback,
  PacketFeedback,
  OverallRating,
  VerdictAgreement,
  DimensionAssessment,
  ProjectMetrics,
  StatementUtility,
  ArtifactTypeMetrics,
} from "./calibration-types.js";
import type { Dimension } from "../review/review-run-types.js";
import { newId } from "../core/ids.js";
import { now } from "../util/timestamps.js";

// ── Review Feedback ────────────────────────────────────────────

export function insertReviewFeedback(
  db: Database.Database,
  fb: Omit<ReviewFeedback, "id" | "created_at">,
): ReviewFeedback {
  const id = newId();
  const ts = now();
  db.prepare(
    `INSERT INTO review_feedback (id, project_id, review_id, review_run_id,
     overall, verdict_agreement, false_rigidity, missed_drift, wrong_packet,
     weak_evidence, weak_revision_guidance, good_revision_guidance,
     uncertainty_was_helpful, notes, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id, fb.project_id, fb.review_id, fb.review_run_id,
    fb.overall, fb.verdict_agreement,
    fb.false_rigidity ? 1 : 0, fb.missed_drift ? 1 : 0,
    fb.wrong_packet ? 1 : 0, fb.weak_evidence ? 1 : 0,
    fb.weak_revision_guidance ? 1 : 0, fb.good_revision_guidance ? 1 : 0,
    fb.uncertainty_was_helpful ? 1 : 0, fb.notes, ts,
  );
  return { ...fb, id, created_at: ts };
}

export function getReviewFeedback(db: Database.Database, reviewId: string): ReviewFeedback | null {
  const row = db.prepare("SELECT * FROM review_feedback WHERE review_id = ?").get(reviewId) as any;
  if (!row) return null;
  return {
    ...row,
    false_rigidity: !!row.false_rigidity,
    missed_drift: !!row.missed_drift,
    wrong_packet: !!row.wrong_packet,
    weak_evidence: !!row.weak_evidence,
    weak_revision_guidance: !!row.weak_revision_guidance,
    good_revision_guidance: !!row.good_revision_guidance,
    uncertainty_was_helpful: !!row.uncertainty_was_helpful,
  };
}

export function getAllFeedback(db: Database.Database, projectId: string): ReviewFeedback[] {
  const rows = db.prepare("SELECT * FROM review_feedback WHERE project_id = ? ORDER BY created_at DESC").all(projectId) as any[];
  return rows.map((r) => ({
    ...r,
    false_rigidity: !!r.false_rigidity,
    missed_drift: !!r.missed_drift,
    wrong_packet: !!r.wrong_packet,
    weak_evidence: !!r.weak_evidence,
    weak_revision_guidance: !!r.weak_revision_guidance,
    good_revision_guidance: !!r.good_revision_guidance,
    uncertainty_was_helpful: !!r.uncertainty_was_helpful,
  }));
}

// ── Dimension Feedback ─────────────────────────────────────────

export function insertDimensionFeedback(
  db: Database.Database,
  feedbackId: string,
  dimension: Dimension,
  assessment: DimensionAssessment,
  notes?: string,
): DimensionFeedback {
  const id = newId();
  db.prepare(
    `INSERT INTO dimension_feedback (id, review_feedback_id, dimension, assessment, notes)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(id, feedbackId, dimension, assessment, notes ?? null);
  return { id, review_feedback_id: feedbackId, dimension, assessment, notes: notes ?? null };
}

export function getDimensionFeedback(db: Database.Database, feedbackId: string): DimensionFeedback[] {
  return db.prepare("SELECT * FROM dimension_feedback WHERE review_feedback_id = ?").all(feedbackId) as DimensionFeedback[];
}

// ── Packet Feedback ────────────────────────────────────────────

export function insertPacketFeedback(
  db: Database.Database,
  feedbackId: string,
  pf: Omit<PacketFeedback, "id" | "review_feedback_id">,
): PacketFeedback {
  const id = newId();
  db.prepare(
    `INSERT INTO packet_feedback (id, review_feedback_id, should_have_included_ids, should_not_have_included_ids, noisy_statement_ids, notes)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(id, feedbackId,
    JSON.stringify(pf.should_have_included_ids),
    JSON.stringify(pf.should_not_have_included_ids),
    JSON.stringify(pf.noisy_statement_ids),
    pf.notes,
  );
  return { id, review_feedback_id: feedbackId, ...pf };
}

export function getPacketFeedback(db: Database.Database, feedbackId: string): PacketFeedback | null {
  const row = db.prepare("SELECT * FROM packet_feedback WHERE review_feedback_id = ?").get(feedbackId) as any;
  if (!row) return null;
  return {
    ...row,
    should_have_included_ids: JSON.parse(row.should_have_included_ids),
    should_not_have_included_ids: JSON.parse(row.should_not_have_included_ids),
    noisy_statement_ids: JSON.parse(row.noisy_statement_ids),
  };
}

// ── Project Metrics ────────────────────────────────────────────

export function computeProjectMetrics(db: Database.Database, projectId: string): ProjectMetrics {
  const reviewCount = (db.prepare(
    "SELECT COUNT(*) as c FROM alignment_reviews WHERE project_id = ?",
  ).get(projectId) as { c: number }).c;

  const allFb = getAllFeedback(db, projectId);
  const n = allFb.length;

  if (n === 0) {
    return {
      review_count: reviewCount, feedback_count: 0,
      agreement_rate: 0, false_rigidity_rate: 0, missed_drift_rate: 0,
      wrong_packet_rate: 0, good_revision_rate: 0, weak_revision_rate: 0,
    };
  }

  const agreeing = allFb.filter((f) => f.overall === "correct" || f.overall === "mostly_correct").length;
  const rigidity = allFb.filter((f) => f.false_rigidity).length;
  const missed = allFb.filter((f) => f.missed_drift).length;
  const wrongPkt = allFb.filter((f) => f.wrong_packet).length;
  const goodRev = allFb.filter((f) => f.good_revision_guidance).length;
  const weakRev = allFb.filter((f) => f.weak_revision_guidance).length;

  return {
    review_count: reviewCount,
    feedback_count: n,
    agreement_rate: agreeing / n,
    false_rigidity_rate: rigidity / n,
    missed_drift_rate: missed / n,
    wrong_packet_rate: wrongPkt / n,
    good_revision_rate: goodRev / n,
    weak_revision_rate: weakRev / n,
  };
}

// ── Statement Utility ──────────────────────────────────────────

const UUID = /[0-9a-fA-F]{8}-(?:[0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}/;
const REFERENCE_ROWS = `
  SELECT evidence_statement_ids AS ids, 'cited_count' AS metric FROM dimension_evaluations
  UNION ALL
  SELECT noisy_statement_ids, 'noise_count' FROM packet_feedback`;

type ReferenceMetric = "cited_count" | "noise_count";

function countReferences(db: Database.Database, utilities: Map<string, StatementUtility>, foldCase: boolean) {
  // The old LIKE '%id%' counted rows, including substrings in non-JSON text.
  // Index generated IDs once. Multiple accepted IDs can differ only in case.
  const byUuid = new Map<string, StatementUtility[]>();
  const legacy: string[] = [];
  const key = (id: string) => foldCase ? id.toLowerCase() : id;
  for (const [id, utility] of utilities) {
    if (id.length !== 36 || !UUID.test(id)) {
      legacy.push(id);
      continue;
    }
    const bucket = byUuid.get(key(id)) ?? [];
    bucket.push(utility);
    byUuid.set(key(id), bucket);
  }

  if (byUuid.size) {
    // Lookahead also finds overlapping substrings. LIKE stops at the first NUL.
    const pattern = new RegExp(`(?=(${UUID.source}))`, "g");
    const rows = db.prepare<[], { ids: string; metric: ReferenceMetric }>(REFERENCE_ROWS);
    for (const { ids, metric } of rows.iterate()) {
      const seen = new Set<string>();
      for (const match of ids.split("\0", 1)[0].matchAll(pattern)) {
        const uuid = key(match[1]);
        if (seen.has(uuid)) continue;
        seen.add(uuid);
        for (const utility of byUuid.get(uuid) ?? []) utility[metric]++;
      }
    }
  }

  // Preserve SQLite's wildcard and character semantics for imported IDs.
  // Keep history on the outside of the join, independent of the number of IDs.
  if (legacy.length) {
    const counts = db.prepare<[string], { id: string; metric: ReferenceMetric; n: number }>(`
      WITH legacy AS MATERIALIZED (SELECT value FROM json_each(?))
      SELECT legacy.value AS id, metric, COUNT(*) AS n
      FROM (${REFERENCE_ROWS}) AS history CROSS JOIN legacy
      WHERE history.ids LIKE '%' || legacy.value || '%'
      GROUP BY legacy.value, metric`);
    for (const { id, metric, n } of counts.iterate(JSON.stringify(legacy))) {
      utilities.get(id)![metric] = n;
    }
  }
}

export function computeStatementUtility(db: Database.Database, projectId: string): StatementUtility[] {
  const statements = db.prepare(`
    SELECT id, text, statement_type, 'a' LIKE 'A' AS fold_case
    FROM canon_statements WHERE project_id = ? AND lifecycle = 'accepted'`,
  ).all(projectId) as { id: string; text: string; statement_type: string; fold_case: number }[];
  if (!statements.length) return [];

  const utilities = new Map<string, StatementUtility>();
  for (const stmt of statements) {
    utilities.set(stmt.id, {
      statement_id: stmt.id,
      statement_text: stmt.text,
      statement_type: stmt.statement_type,
      selected_count: 0,
      cited_count: 0,
      citation_rate: 0,
      noise_count: 0,
      noise_rate: 0,
      false_rigidity_association: 0,
    });
  }

  // Collapse repeats before joining. Each feedback ID belongs to a single run,
  // so its contribution is independent of how often a statement was selected.
  const packets = db.prepare<[], { source_id: string; selected: number; rigidity: number }>(`
    WITH selections AS (
      SELECT source_id, review_run_id, COUNT(*) AS n
      FROM canon_packet_items WHERE source_kind = 'statement'
      GROUP BY source_id, review_run_id
    ), flagged AS (
      SELECT review_run_id, COUNT(id) AS n
      FROM review_feedback WHERE false_rigidity = 1
      GROUP BY review_run_id
    )
    SELECT source_id, SUM(s.n) AS selected, COALESCE(SUM(f.n), 0) AS rigidity
    FROM selections s LEFT JOIN flagged f USING (review_run_id)
    GROUP BY source_id`);
  for (const row of packets.iterate()) {
    const utility = utilities.get(row.source_id);
    if (!utility) continue;
    utility.selected_count = row.selected;
    utility.false_rigidity_association = row.rigidity;
  }

  countReferences(db, utilities, Boolean(statements[0].fold_case));
  const results = [...utilities.values()];
  for (const u of results) {
    if (u.selected_count > 0) {
      u.citation_rate = u.cited_count / u.selected_count;
      u.noise_rate = u.noise_count / u.selected_count;
    }
  }
  return results.sort((a, b) => b.selected_count - a.selected_count);
}

// ── Artifact Type Metrics ──────────────────────────────────────

export function computeArtifactTypeMetrics(db: Database.Database, projectId: string): ArtifactTypeMetrics[] {
  // Get artifact types with reviews
  const types = db.prepare(
    `SELECT DISTINCT ca.artifact_type FROM alignment_reviews ar
     JOIN candidate_artifacts ca ON ca.id = ar.candidate_artifact_id
     WHERE ar.project_id = ?`,
  ).all(projectId) as { artifact_type: string }[];

  const results: ArtifactTypeMetrics[] = [];

  for (const { artifact_type } of types) {
    // Get reviews for this type
    const reviews = db.prepare(
      `SELECT ar.id FROM alignment_reviews ar
       JOIN candidate_artifacts ca ON ca.id = ar.candidate_artifact_id
       WHERE ar.project_id = ? AND ca.artifact_type = ?`,
    ).all(projectId, artifact_type) as { id: string }[];

    const reviewIds = reviews.map((r) => r.id);
    if (reviewIds.length === 0) continue;

    // Get feedback for these reviews
    const placeholders = reviewIds.map(() => "?").join(",");
    const feedback = db.prepare(
      `SELECT * FROM review_feedback WHERE review_id IN (${placeholders})`,
    ).all(...reviewIds) as any[];

    const n = feedback.length;
    if (n === 0) {
      results.push({ artifact_type, review_count: reviewIds.length, agreement_rate: 0, rigidity_rate: 0, missed_drift_rate: 0, wrong_packet_rate: 0 });
      continue;
    }

    results.push({
      artifact_type,
      review_count: reviewIds.length,
      agreement_rate: feedback.filter((f: any) => f.overall === "correct" || f.overall === "mostly_correct").length / n,
      rigidity_rate: feedback.filter((f: any) => f.false_rigidity).length / n,
      missed_drift_rate: feedback.filter((f: any) => f.missed_drift).length / n,
      wrong_packet_rate: feedback.filter((f: any) => f.wrong_packet).length / n,
    });
  }

  return results;
}
