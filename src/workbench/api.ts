import express from "express";
import { buildOrgStatus, buildRepoStatus, buildPromotionQueue, buildDemotionQueue, generateOrgRecommendations } from "../org/org-engine.js";
import { generateOrgAlerts } from "../org/org-alerts.js";
import { createAction, previewAction, applyAction, rollbackAction, getActions, getActionHistory } from "../org/org-actions.js";
import { discoverRepos, buildPortfolioMatrix, detectDriftFamilies, generatePortfolioFindings } from "../portfolio/portfolio-engine.js";
import { InvalidRepoSlugError, resolveRepoDir } from "../org/repo-path.js";
import { ARTIFACT_TYPES } from "../core/enums.js";
import { ENFORCEMENT_MODES, type EnforcementMode } from "../gate/gate-types.js";

const VALID_SURFACES = new Set<string>(ARTIFACT_TYPES);
const VALID_MODES = new Set<string>(ENFORCEMENT_MODES);

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function createApi(portfolioDir: string, port: number = 3200) {
  const app = express();
  app.use((req, res, next) => {
    const host = req.get("host");
    const origin = req.get("origin");
    const local = ["localhost", "127.0.0.1"].some(name =>
      host === `${name}:${req.socket.localPort}` || (req.socket.localPort === 80 && host === name));
    const write = !["GET", "HEAD"].includes(req.method);
    if (!local || (origin && origin !== `http://${host}`) ||
        (write && (!req.is("application/json") || (req.get("sec-fetch-site") && !origin)))) {
      res.status(403).json({ error: "Local same-origin JSON requests only" });
      return;
    }
    res.set("Cross-Origin-Resource-Policy", "same-origin");
    res.set("X-Frame-Options", "DENY");
    next();
  });
  app.use(express.json());

  // Reject a request-supplied repo slug that would leave portfolioDir before it reaches org-actions.
  const checkRepoSlug = (repo: unknown): string | null => {
    try {
      resolveRepoDir(portfolioDir, repo);
      return null;
    } catch (err) {
      if (err instanceof InvalidRepoSlugError) return err.message;
      throw err;
    }
  };

  const validateActionInput = (
    body: Record<string, unknown> | undefined,
    requireReason: boolean,
  ): { error: string } | { repo: string; surface: string; to: EnforcementMode; reason: string } => {
    const repo = body?.repo;
    const surface = body?.surface;
    const to = body?.to;
    const reason = body?.reason;
    if (!isNonEmptyString(repo) || !isNonEmptyString(surface) || !isNonEmptyString(to)) {
      return { error: requireReason ? "repo, surface, to, reason required" : "repo, surface, to required" };
    }
    if (requireReason && !isNonEmptyString(reason)) {
      return { error: "repo, surface, to, reason required" };
    }
    const slugError = checkRepoSlug(repo);
    if (slugError) return { error: slugError };
    if (!VALID_SURFACES.has(surface)) {
      return { error: `Invalid surface: must be one of ${ARTIFACT_TYPES.join(", ")}` };
    }
    if (!VALID_MODES.has(to)) {
      return { error: `Invalid mode: must be one of ${ENFORCEMENT_MODES.join(", ")}` };
    }
    return {
      repo,
      surface,
      to: to as EnforcementMode,
      reason: typeof reason === "string" ? reason.trim() : "",
    };
  };

  // ── Org Matrix ─────────────────────────────────────────────
  app.get("/api/org/matrix", (_req, res) => {
    const statuses = buildOrgStatus(portfolioDir);
    const alerts = generateOrgAlerts(statuses, portfolioDir);
    res.json({
      statuses,
      summary: {
        total: statuses.length,
        gate_ready: statuses.filter((s) => s.gate_ready).length,
        total_statements: statuses.reduce((s, r) => s + r.statement_count, 0),
      },
      alert_counts: {
        critical: alerts.filter((a) => a.severity === "critical").length,
        warning: alerts.filter((a) => a.severity === "warning").length,
        info: alerts.filter((a) => a.severity === "info").length,
      },
    });
  });

  // ── Alerts ─────────────────────────────────────────────────
  app.get("/api/org/alerts", (_req, res) => {
    const statuses = buildOrgStatus(portfolioDir);
    const alerts = generateOrgAlerts(statuses, portfolioDir);
    res.json({ alerts, counts: { critical: alerts.filter((a) => a.severity === "critical").length, warning: alerts.filter((a) => a.severity === "warning").length, info: alerts.filter((a) => a.severity === "info").length } });
  });

  // ── Queue ──────────────────────────────────────────────────
  app.get("/api/org/queue", (_req, res) => {
    const statuses = buildOrgStatus(portfolioDir);
    const promotions = buildPromotionQueue(statuses);
    const demotions = buildDemotionQueue(statuses);
    const recommendations = generateOrgRecommendations(statuses, promotions, demotions);
    res.json({ promotions, demotions, recommendations });
  });

  // ── Repo Detail ────────────────────────────────────────────
  app.get("/api/org/repo/:slug", (req, res) => {
    const slugError = checkRepoSlug(req.params.slug);
    if (slugError) return res.status(400).json({ error: slugError });
    const repo = buildRepoStatus(portfolioDir, req.params.slug);
    if (!repo) return res.status(404).json({ error: "Repo not found" });

    const alerts = generateOrgAlerts([repo], portfolioDir).filter((a) => a.repo_slug === req.params.slug);
    const actions = getActions(portfolioDir, { repo: req.params.slug });
    res.json({ repo, alerts, actions });
  });

  // ── Action Preview ─────────────────────────────────────────
  app.post("/api/org/actions/preview", (req, res) => {
    const parsed = validateActionInput(req.body, false);
    if ("error" in parsed) return res.status(400).json({ error: parsed.error });
    const preview = previewAction(portfolioDir, parsed.repo, parsed.surface, parsed.to);
    res.json(preview);
  });

  // ── Action Apply ───────────────────────────────────────────
  app.post("/api/org/actions/apply", (req, res) => {
    const parsed = validateActionInput(req.body, true);
    if ("error" in parsed) return res.status(400).json({ error: parsed.error });

    const preview = previewAction(portfolioDir, parsed.repo, parsed.surface, parsed.to);
    const action = createAction(portfolioDir, {
      kind: parsed.to === "advisory" ? "demote" : "promote",
      repo_slug: parsed.repo,
      surface: parsed.surface,
      from_mode: preview.current_policy_mode,
      to_mode: parsed.to,
      reason: parsed.reason,
      evidence: "Workbench action",
    });

    const result = applyAction(portfolioDir, action.id);
    if (!result.success) return res.status(400).json({ error: result.error });
    res.json({ action, receipt: result.receipt });
  });

  // ── Action Rollback ────────────────────────────────────────
  app.post("/api/org/actions/rollback", (req, res) => {
    const { id, reason } = req.body ?? {};
    if (!isNonEmptyString(id) || !isNonEmptyString(reason)) {
      return res.status(400).json({ error: "id, reason required" });
    }
    const result = rollbackAction(portfolioDir, id.trim(), reason.trim());
    if (!result.success) return res.status(400).json({ error: result.error });
    res.json({ success: true });
  });

  // ── Action History ─────────────────────────────────────────
  app.get("/api/org/actions/history", (_req, res) => {
    res.json({ actions: getActionHistory(portfolioDir) });
  });

  // ── Portfolio Findings ─────────────────────────────────────
  app.get("/api/portfolio/findings", (_req, res) => {
    const repos = discoverRepos(portfolioDir);
    const matrix = buildPortfolioMatrix(repos);
    const families = detectDriftFamilies(repos);
    const findings = generatePortfolioFindings(matrix, families);
    res.json({ drift_families: families, findings });
  });

  // ── Watchtower ──────────────────────────────────────────────
  app.post("/api/watchtower/scan", async (_req, res) => {
    const { runScan } = await import("../watchtower/watchtower-engine.js");
    const snapshot = runScan(portfolioDir);
    res.json(snapshot);
  });

  app.get("/api/watchtower/delta", async (_req, res) => {
    const { getLatestDelta } = await import("../watchtower/watchtower-engine.js");
    const delta = getLatestDelta(portfolioDir);
    res.json({ delta });
  });

  app.get("/api/watchtower/digest", async (_req, res) => {
    const { generateDigest } = await import("../watchtower/watchtower-engine.js");
    const digest = generateDigest(portfolioDir);
    res.json(digest);
  });

  app.get("/api/watchtower/history", async (_req, res) => {
    const { getSnapshotHistory } = await import("../watchtower/watchtower-engine.js");
    const history = getSnapshotHistory(portfolioDir);
    res.json({ snapshots: history.slice(-20) });
  });

  return { app };
}
