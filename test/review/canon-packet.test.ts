import { describe, it, expect, beforeEach, afterEach } from "vitest";
import Database from "better-sqlite3";
import { join } from "node:path";
import { migrate } from "../../src/db/migrate.js";
import { createProject, insertStatement, updateStatementLifecycle } from "../../src/canon/canon-store.js";
import { createCanonVersion } from "../../src/canon/canon-version.js";
import { createAcceptedTension, freezeCanon } from "../../src/curation/curation-store.js";
import { buildCanonPacket, formatPacketForPrompt } from "../../src/review/canon-packet.js";

const MIGRATIONS_DIR = join(__dirname, "..", "..", "migrations");

function insertAcceptedStatement(db: Database.Database, projectId: string, overrides: Partial<{
  text: string; statement_type: string; hardness: string; scope: string[];
  artifact_types: string[]; tags: string[]; canon_version: string | null;
}> = {}) {
  return insertStatement(db, {
    project_id: projectId,
    canon_version: overrides.canon_version !== undefined ? overrides.canon_version : "canon-v1",
    text: overrides.text ?? "Test statement",
    statement_type: (overrides.statement_type as any) ?? "thesis",
    lifecycle: "accepted",
    hardness: (overrides.hardness as any) ?? "hard",
    scope: (overrides.scope as any) ?? ["product"],
    artifact_types: (overrides.artifact_types as any) ?? [],
    tags: overrides.tags ?? [],
    rationale: "test",
    confidence: 0.9,
    replacement_statement_id: null,
  });
}

describe("canon packet builder", () => {
  let db: Database.Database;
  let projectId: string;

  beforeEach(() => {
    db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    migrate(db, MIGRATIONS_DIR);
    projectId = createProject(db, "test", "Test", "Test project").id;
    createCanonVersion(db, projectId, "canon-v1");
  });

  afterEach(() => { db.close(); });

  it("always includes hard thesis statements", () => {
    const thesis = insertAcceptedStatement(db, projectId, {
      text: "This is the core thesis",
      statement_type: "thesis",
      hardness: "hard",
    });

    const packet = buildCanonPacket(db, projectId, "canon-v1", "readme_section", ["product"]);
    expect(packet.statements.length).toBe(1);
    expect(packet.statements[0].id).toBe(thesis.id);
    expect(packet.statements[0].selection_reason).toBe("hard_thesis");
  });

  it("includes artifact-type matching statements", () => {
    insertAcceptedStatement(db, projectId, {
      text: "README rules",
      artifact_types: ["readme_section"],
    });
    insertAcceptedStatement(db, projectId, {
      text: "CLI rules",
      artifact_types: ["cli_help"],
    });

    const packet = buildCanonPacket(db, projectId, "canon-v1", "readme_section", ["product"]);
    const texts = packet.statements.map((s) => s.text);
    expect(texts).toContain("README rules");
  });

  it("includes scope-matching statements", () => {
    insertAcceptedStatement(db, projectId, {
      text: "Architecture truth",
      statement_type: "pattern",
      hardness: "strong",
      scope: ["architecture"],
    });

    const packet = buildCanonPacket(db, projectId, null, "feature_brief", ["architecture"]);
    const texts = packet.statements.map((s) => s.text);
    expect(texts).toContain("Architecture truth");
  });

  it("includes hard/strong anti-patterns", () => {
    insertAcceptedStatement(db, projectId, {
      text: "Never frame as helper tool",
      statement_type: "anti_pattern",
      hardness: "hard",
    });
    insertAcceptedStatement(db, projectId, {
      text: "Soft anti-pattern",
      statement_type: "anti_pattern",
      hardness: "soft",
    });

    const packet = buildCanonPacket(db, projectId, "canon-v1", "readme_section", ["product"]);
    const antiPatterns = packet.statements.filter((s) => s.statement_type === "anti_pattern");
    expect(antiPatterns.some((s) => s.text === "Never frame as helper tool")).toBe(true);
  });

  it("includes voice/naming laws", () => {
    insertAcceptedStatement(db, projectId, {
      text: "Use operational language: spine, doctor, route",
      statement_type: "voice",
      hardness: "strong",
    });

    const packet = buildCanonPacket(db, projectId, "canon-v1", "package_blurb", ["product"]);
    expect(packet.statements.some((s) => s.statement_type === "voice")).toBe(true);
  });

  it("excludes retired/superseded statements", () => {
    const s1 = insertAcceptedStatement(db, projectId, { text: "Old thesis" });
    updateStatementLifecycle(db, s1.id, "superseded");

    insertAcceptedStatement(db, projectId, { text: "New thesis" });

    const packet = buildCanonPacket(db, projectId, "canon-v1", "readme_section", ["product"]);
    expect(packet.statements.every((s) => s.text !== "Old thesis")).toBe(true);
  });

  it("includes accepted tensions", () => {
    insertAcceptedStatement(db, projectId, { text: "Thesis" });

    createAcceptedTension(db, {
      project_id: projectId,
      canon_version: "canon-v1",
      title: "Framing tension",
      description: "OS vs accessible",
      related_statement_ids: [],
      evidence_refs: [],
      resolution_note: "Both valid",
      severity: "medium",
    });

    const packet = buildCanonPacket(db, projectId, "canon-v1", "readme_section", ["product"]);
    expect(packet.tensions.length).toBe(1);
    expect(packet.items.some((i) => i.source_kind === "tension")).toBe(true);
  });

  it("enriches with tag overlap from candidate text", () => {
    insertAcceptedStatement(db, projectId, {
      text: "Routing is canonical",
      statement_type: "pattern",
      hardness: "strong",
      tags: ["routing"],
    });

    const packet = buildCanonPacket(
      db, projectId, "canon-v1", "feature_brief", ["product"],
      "This feature adds new routing capabilities",
    );

    expect(packet.statements.some((s) => s.tags.includes("routing"))).toBe(true);
  });

  it("caps packet size", () => {
    // Insert 30 statements
    for (let i = 0; i < 30; i++) {
      insertAcceptedStatement(db, projectId, {
        text: `Statement ${i}`,
        statement_type: "pattern",
        hardness: "soft",
        scope: ["product"],
      });
    }

    const packet = buildCanonPacket(db, projectId, "canon-v1", "readme_section", ["product"]);
    expect(packet.statements.length).toBeLessThanOrEqual(20);
  });

  it("builds valid prompt text", () => {
    insertAcceptedStatement(db, projectId, {
      text: "Core thesis",
      statement_type: "thesis",
    });

    const packet = buildCanonPacket(db, projectId, "canon-v1", "readme_section", ["product"]);
    const text = formatPacketForPrompt(packet);

    expect(text).toContain("CANON STATEMENTS");
    expect(text).toContain("Core thesis");
    expect(text).toContain("[thesis]");
  });

  it("produces auditable packet items", () => {
    insertAcceptedStatement(db, projectId, { text: "Thesis", hardness: "hard" });
    insertAcceptedStatement(db, projectId, {
      text: "Anti-pattern",
      statement_type: "anti_pattern",
      hardness: "hard",
    });

    const packet = buildCanonPacket(db, projectId, "canon-v1", "readme_section", ["product"]);
    expect(packet.items.length).toBeGreaterThanOrEqual(2);
    expect(packet.items.every((i) => i.rank > 0)).toBe(true);
    expect(packet.items.every((i) => i.reason_selected !== "")).toBe(true);
  });

  it("never leaks unfrozen draft statements into a pinned version without a snapshot", () => {
    insertAcceptedStatement(db, projectId, {
      text: "Pinned v1 thesis",
      canon_version: "canon-v1",
    });
    insertAcceptedStatement(db, projectId, {
      text: "Unfrozen draft thesis",
      canon_version: null,
    });

    const packet = buildCanonPacket(db, projectId, "canon-v1", "readme_section", ["product"]);
    const texts = packet.statements.map((s) => s.text);
    expect(texts).toContain("Pinned v1 thesis");
    expect(texts).not.toContain("Unfrozen draft thesis");
  });

  it("preserves prior rules and tensions across v1 -> v2 freeze without leaking drafts", () => {
    const freezeProjectId = createProject(db, "multi-freeze", "Multi Freeze", "Freeze test").id;

    // 1. Author v1 statements and tension, then freeze v1
    insertAcceptedStatement(db, freezeProjectId, {
      text: "V1 core thesis",
      statement_type: "thesis",
      hardness: "hard",
      canon_version: null,
    });
    insertAcceptedStatement(db, freezeProjectId, {
      text: "V1 hard anti-pattern",
      statement_type: "anti_pattern",
      hardness: "hard",
      canon_version: null,
    });
    createAcceptedTension(db, {
      project_id: freezeProjectId,
      canon_version: "pending",
      title: "V1 tension",
      description: "Tension accepted in v1",
      related_statement_ids: [],
      evidence_refs: [],
      resolution_note: "Keep both",
      severity: "high",
    });

    const v1Freeze = freezeCanon(db, freezeProjectId, "v1");
    expect(v1Freeze.statementCount).toBe(2);
    expect(v1Freeze.tensionCount).toBe(1);

    // 2. Add unfrozen drafts after v1
    insertAcceptedStatement(db, freezeProjectId, {
      text: "V2 draft thesis",
      statement_type: "thesis",
      hardness: "hard",
      canon_version: null,
    });
    createAcceptedTension(db, {
      project_id: freezeProjectId,
      canon_version: "pending",
      title: "V2 draft tension",
      description: "Pending tension before v2 freeze",
      related_statement_ids: [],
      evidence_refs: [],
      resolution_note: "Draft resolution",
      severity: "medium",
    });

    // Review against pinned v1 BEFORE v2 freeze: must NOT leak drafts
    const v1BeforeV2 = buildCanonPacket(db, freezeProjectId, "v1", "readme_section", ["product"]);
    expect(v1BeforeV2.statements.map((s) => s.text).sort()).toEqual([
      "V1 core thesis",
      "V1 hard anti-pattern",
    ]);
    expect(v1BeforeV2.tensions.map((t) => t.title)).toEqual(["V1 tension"]);

    // 3. Freeze v2
    const v2Freeze = freezeCanon(db, freezeProjectId, "v2");
    expect(v2Freeze.statementCount).toBe(3);
    expect(v2Freeze.tensionCount).toBe(2);

    // 4. Add post-v2 unfrozen drafts
    insertAcceptedStatement(db, freezeProjectId, {
      text: "Post-v2 unfrozen draft",
      statement_type: "thesis",
      hardness: "hard",
      canon_version: null,
    });
    createAcceptedTension(db, {
      project_id: freezeProjectId,
      canon_version: "pending",
      title: "Post-v2 draft tension",
      description: "Should not leak into v1 or v2",
      related_statement_ids: [],
      evidence_refs: [],
      resolution_note: "Pending",
      severity: "low",
    });

    // Review against pinned v1 AFTER v2 freeze: only v1 rules & tensions
    const v1AfterV2 = buildCanonPacket(db, freezeProjectId, "v1", "readme_section", ["product"]);
    expect(v1AfterV2.statements.map((s) => s.text).sort()).toEqual([
      "V1 core thesis",
      "V1 hard anti-pattern",
    ]);
    expect(v1AfterV2.tensions.map((t) => t.title)).toEqual(["V1 tension"]);

    // Review against v2: preserves ALL v1 + v2 rules & tensions, excludes post-v2 drafts
    const v2Packet = buildCanonPacket(db, freezeProjectId, "v2", "readme_section", ["product"]);
    expect(v2Packet.statements.map((s) => s.text).sort()).toEqual([
      "V1 core thesis",
      "V1 hard anti-pattern",
      "V2 draft thesis",
    ]);
    expect(v2Packet.tensions.map((t) => t.title).sort()).toEqual([
      "V1 tension",
      "V2 draft tension",
    ]);
  });

  it("keeps v1 snapshot immutable when a v1 rule is superseded before v2", () => {
    const freezeProjectId = createProject(db, "supersede-freeze", "Supersede Freeze", "Test").id;

    const kept = insertAcceptedStatement(db, freezeProjectId, {
      text: "Kept v1 rule",
      statement_type: "thesis",
      hardness: "hard",
      canon_version: null,
    });
    const replaced = insertAcceptedStatement(db, freezeProjectId, {
      text: "Old v1 rule",
      statement_type: "anti_pattern",
      hardness: "hard",
      canon_version: null,
    });
    freezeCanon(db, freezeProjectId, "v1");

    const replacement = insertAcceptedStatement(db, freezeProjectId, {
      text: "New v2 rule",
      statement_type: "anti_pattern",
      hardness: "hard",
      canon_version: null,
    });
    updateStatementLifecycle(db, replaced.id, "superseded", replacement.id);

    freezeCanon(db, freezeProjectId, "v2");

    const v1Packet = buildCanonPacket(db, freezeProjectId, "v1", "readme_section", ["product"]);
    expect(v1Packet.statements.map((s) => s.id).sort()).toEqual([kept.id, replaced.id].sort());

    const v2Packet = buildCanonPacket(db, freezeProjectId, "v2", "readme_section", ["product"]);
    expect(v2Packet.statements.map((s) => s.id).sort()).toEqual([kept.id, replacement.id].sort());
  });
});
