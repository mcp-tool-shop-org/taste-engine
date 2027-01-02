import { z } from "zod";
import {
  STATEMENT_TYPES,
  LIFECYCLE_STATES,
  HARDNESS_LEVELS,
  SCOPES,
  ARTIFACT_TYPES,
  SOURCE_ARTIFACT_TYPES,
  VERDICTS,
  DIMENSION_RATINGS,
  COLLISION_RATINGS,
  OBSERVATION_KINDS,
  REVISION_ACTIONS,
  LOCATOR_KINDS,
  EXTRACTION_METHODS,
} from "./enums.js";

// ── Shared ─────────────────────────────────────────────────────

const isoDatetime = z.iso.datetime({ offset: true });
const nonEmptyString = z.string().min(1);
const confidence = z.number().min(0).max(1).nullable();

// ── Project Canon ──────────────────────────────────────────────

export const ProjectCanonSchema = z.object({
  id: nonEmptyString,
  project_slug: nonEmptyString,
  name: nonEmptyString,
  summary: nonEmptyString,
  current_version: z.string().nullable(),
  created_at: isoDatetime,
  updated_at: isoDatetime,
});

// ── Canon Statement ────────────────────────────────────────────

export const CanonStatementSchema = z.object({
  id: nonEmptyString,
  project_id: nonEmptyString,
  canon_version: z.string().nullable(),

  text: nonEmptyString,
  statement_type: z.enum(STATEMENT_TYPES),

  lifecycle: z.enum(LIFECYCLE_STATES),
  hardness: z.enum(HARDNESS_LEVELS),

  scope: z.array(z.enum(SCOPES)).min(1),
  artifact_types: z.array(z.enum(ARTIFACT_TYPES)),

  tags: z.array(z.string()),
  rationale: z.string().nullable(),
  confidence: confidence,

  replacement_statement_id: z.string().nullable(),
  created_at: isoDatetime,
  updated_at: isoDatetime,
});

// ── Evidence ───────────────────────────────────────────────────

export const EvidenceLocatorSchema = z.object({
  kind: z.enum(LOCATOR_KINDS),
  value: nonEmptyString,
});

export const EvidenceRefSchema = z.object({
  id: nonEmptyString,
  statement_id: z.string().nullable(),
  source_artifact_id: nonEmptyString,

  locator: EvidenceLocatorSchema,

  note: z.string().nullable(),
  extraction_method: z.enum(EXTRACTION_METHODS),
  confidence: confidence,
});

// ── Source Artifact ─────────────────────────────────────────────

export const SourceArtifactSchema = z.object({
  id: nonEmptyString,
  project_id: nonEmptyString,

  title: nonEmptyString,
  artifact_type: z.enum(SOURCE_ARTIFACT_TYPES),

  path: z.string().nullable(),
  content_hash: nonEmptyString,
  body: nonEmptyString,

  created_at: isoDatetime,
  updated_at: isoDatetime,
});

// ── Candidate Artifact ──────────────────────────────────────────

export const CandidateArtifactSchema = z.object({
  id: nonEmptyString,
  project_id: nonEmptyString,

  title: nonEmptyString,
  artifact_type: z.enum(ARTIFACT_TYPES),

  intended_purpose: nonEmptyString,
  body: nonEmptyString,
  created_at: isoDatetime,
});

// ── Alignment Review ───────────────────────────────────────────

export const AlignmentReviewSchema = z.object({
  id: nonEmptyString,
  project_id: nonEmptyString,
  candidate_artifact_id: nonEmptyString,
  canon_version: nonEmptyString,

  verdict: z.enum(VERDICTS),

  thesis_preservation: z.enum(DIMENSION_RATINGS),
  pattern_fidelity: z.enum(DIMENSION_RATINGS),
  anti_pattern_collision: z.enum(COLLISION_RATINGS),
  voice_naming_fit: z.enum(DIMENSION_RATINGS),

  summary: nonEmptyString,
  created_at: isoDatetime,
});

// ── Review Observation ──────────────────────────────────────────

export const ReviewObservationSchema = z.object({
  id: nonEmptyString,
  review_id: nonEmptyString,
  kind: z.enum(OBSERVATION_KINDS),
  text: nonEmptyString,
});

// ── Revision Suggestion ─────────────────────────────────────────

export const RevisionSuggestionSchema = z.object({
  id: nonEmptyString,
  review_id: nonEmptyString,
  action: z.enum(REVISION_ACTIONS),
  target_excerpt: z.string().nullable(),
  guidance: nonEmptyString,
});

// ── Config ──────────────────────────────────────────────────────

const LOOPBACK_IPV4_RE = /^127(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;

export function isSafeRelativeRepoPath(value: string): boolean {
  if (!value || value.includes("\0")) return false;
  if (/^[A-Za-z]:/.test(value) || value.startsWith("/") || value.startsWith("\\")) {
    return false;
  }
  const segments = value.split(/[\\/]+/);
  return !segments.some((seg) => seg === "..");
}

export function isLocalOllamaUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    if (parsed.username || parsed.password) return false;
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    return host === "localhost" || host === "::1" || LOOPBACK_IPV4_RE.test(host);
  } catch {
    return false;
  }
}

export function assertLocalOllamaUrl(value: string): string {
  if (!isLocalOllamaUrl(value)) {
    throw new Error(
      "Ollama baseUrl must use http(s) on a loopback host (localhost, 127.0.0.0/8, or ::1)",
    );
  }
  return value.replace(/\/+$/, "");
}

export const TasteConfigSchema = z.object({
  projectSlug: nonEmptyString,
  dbPath: nonEmptyString.refine(
    isSafeRelativeRepoPath,
    "dbPath must be a relative path within the repository root",
  ),
  canonDir: nonEmptyString.refine(
    isSafeRelativeRepoPath,
    "canonDir must be a relative path within the repository root",
  ),
  provider: z.object({
    kind: z.literal("ollama"),
    baseUrl: z
      .url()
      .refine(
        isLocalOllamaUrl,
        "Ollama baseUrl must use http(s) on a loopback host (localhost, 127.0.0.0/8, or ::1)",
      ),
    model: nonEmptyString,
  }),
});

// ── Canon JSON file ─────────────────────────────────────────────

export const CanonFileSchema = z.object({
  project: z.object({
    slug: nonEmptyString,
    name: nonEmptyString,
    version: nonEmptyString,
  }),
  statements: z.array(CanonStatementSchema),
  evidence: z.array(EvidenceRefSchema),
  tensions: z.array(z.object({
    id: nonEmptyString, project_id: nonEmptyString, canon_version: nonEmptyString,
    title: z.string(), description: z.string(), resolution_note: z.string(),
    severity: z.enum(["low", "medium", "high"]), created_at: isoDatetime,
    related_statement_ids: z.array(z.string()), evidence_refs: z.array(z.string()),
  })).optional(),
  metadata: z.object({
    generated_at: isoDatetime,
    source_count: z.number().int().min(0),
  }),
});

export type CanonFile = z.infer<typeof CanonFileSchema>;
