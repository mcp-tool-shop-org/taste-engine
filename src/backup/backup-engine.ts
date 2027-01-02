import { existsSync, lstatSync, mkdirSync, copyFileSync, readdirSync, realpathSync } from "node:fs";
import { join, basename, resolve, dirname, relative, sep, isAbsolute } from "node:path";
import { now } from "../util/timestamps.js";
import { readJson, writeJson } from "../util/json.js";
import { InvalidRepoSlugError, resolveRepoDir } from "../org/repo-path.js";

function isWithinRoot(root: string, target: string): boolean {
  const prefix = root.endsWith(sep) ? root : root + sep;
  return target === root || target.startsWith(prefix);
}

/**
 * Verify that no existing path component from rootDir down to candidate is a
 * symlink and that every existing component's realpath stays within rootDir.
 */
function hasUnsafeSymlinkOrEscape(rootDir: string, candidatePath: string): boolean {
  const resolvedRoot = resolve(rootDir);
  const resolvedCandidate = resolve(candidatePath);
  if (!isWithinRoot(resolvedRoot, resolvedCandidate)) return true;

  const rootReal = existsSync(resolvedRoot) ? realpathSync(resolvedRoot) : resolvedRoot;
  const rel = relative(resolvedRoot, resolvedCandidate);
  const segments = rel ? rel.split(/[\\/]+/).filter(Boolean) : [];
  let current = resolvedRoot;
  for (const seg of segments) {
    current = join(current, seg);
    let lst;
    try {
      lst = lstatSync(current);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") break;
      return true;
    }
    if (lst.isSymbolicLink()) return true;
    if (!isWithinRoot(rootReal, realpathSync(current))) return true;
  }
  return false;
}

function assertSafePath(rootDir: string, candidatePath: string, label: string): void {
  if (hasUnsafeSymlinkOrEscape(rootDir, candidatePath)) {
    throw new Error(`Refusing symlink or path escape in ${label}: ${candidatePath}`);
  }
}

function safeCopyRegularFile(rootDir: string, src: string, dest: string, label: string): number | null {
  let lst;
  try {
    lst = lstatSync(src);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  assertSafePath(rootDir, src, label);
  if (!lst.isFile()) return null;
  copyFileSync(src, dest);
  return lst.size;
}

export type BackupManifest = {
  version: "1";
  created_at: string;
  source_dir: string;
  contents: BackupEntry[];
};

export type BackupEntry = {
  relative_path: string;
  kind: "database" | "config" | "policy" | "canon" | "actions" | "snapshots" | "overrides";
  size_bytes: number;
};

// Files to back up from a repo's .taste/ directory
const TASTE_FILES: Array<{ glob: string; kind: BackupEntry["kind"] }> = [
  { glob: "taste.json", kind: "config" },
  { glob: "taste.db", kind: "database" },
  { glob: "gate-policy.json", kind: "policy" },
];

// Files to back up from portfolio root
const PORTFOLIO_FILES: Array<{ glob: string; kind: BackupEntry["kind"] }> = [
  { glob: "org-actions.json", kind: "actions" },
  { glob: "watchtower-snapshots.json", kind: "snapshots" },
];

// ── Repo-level backup ────────────────────────────────────────

export function backupRepo(repoDir: string, outputDir: string): { manifest: BackupManifest; backupDir: string } {
  const tasteDir = join(repoDir, ".taste");
  if (!existsSync(tasteDir)) {
    throw new Error(`No .taste directory found in ${repoDir}`);
  }
  assertSafePath(repoDir, tasteDir, "backupRepo");

  const ts = now().replace(/[:.]/g, "-").slice(0, 19);
  const slug = basename(repoDir);
  const backupDir = join(outputDir, `${slug}-${ts}`);
  mkdirSync(backupDir, { recursive: true });

  const entries: BackupEntry[] = [];

  // Copy .taste/ files
  const tasteBkDir = join(backupDir, ".taste");
  mkdirSync(tasteBkDir, { recursive: true });
  for (const f of TASTE_FILES) {
    const src = join(tasteDir, f.glob);
    const size = safeCopyRegularFile(repoDir, src, join(tasteBkDir, f.glob), "backupRepo");
    if (size !== null) {
      entries.push({ relative_path: `.taste/${f.glob}`, kind: f.kind, size_bytes: size });
    }
  }

  // Copy canon/ directory
  const canonDir = join(repoDir, "canon");
  if (existsSync(canonDir)) {
    assertSafePath(repoDir, canonDir, "backupRepo");
    const canonBkDir = join(backupDir, "canon");
    mkdirSync(canonBkDir, { recursive: true });
    for (const file of readdirSync(canonDir)) {
      const src = join(canonDir, file);
      const size = safeCopyRegularFile(repoDir, src, join(canonBkDir, file), "backupRepo");
      if (size !== null) {
        entries.push({ relative_path: `canon/${file}`, kind: "canon", size_bytes: size });
      }
    }
  }

  const manifest: BackupManifest = { version: "1", created_at: now(), source_dir: repoDir, contents: entries };
  writeJson(join(backupDir, "backup-manifest.json"), manifest);

  return { manifest, backupDir };
}

// ── Portfolio-level backup ────────────────────────────────────

export function backupPortfolio(portfolioDir: string, outputDir: string): { manifest: BackupManifest; backupDir: string } {
  if (!existsSync(portfolioDir)) {
    throw new Error(`Portfolio directory not found: ${portfolioDir}`);
  }

  const ts = now().replace(/[:.]/g, "-").slice(0, 19);
  const backupDir = join(outputDir, `portfolio-${ts}`);
  mkdirSync(backupDir, { recursive: true });

  const entries: BackupEntry[] = [];

  // Copy portfolio-level files
  for (const f of PORTFOLIO_FILES) {
    const src = join(portfolioDir, f.glob);
    const size = safeCopyRegularFile(portfolioDir, src, join(backupDir, f.glob), "backupPortfolio");
    if (size !== null) {
      entries.push({ relative_path: f.glob, kind: f.kind, size_bytes: size });
    }
  }

  // Copy each repo's .taste/ and canon/
  for (const entry of readdirSync(portfolioDir)) {
    const repoDir = join(portfolioDir, entry);
    const repoLst = lstatSync(repoDir);
    if (repoLst.isSymbolicLink() || !repoLst.isDirectory()) continue;
    const tasteDir = join(repoDir, ".taste");
    if (!existsSync(tasteDir)) continue;
    assertSafePath(portfolioDir, tasteDir, "backupPortfolio");

    const repoBackupDir = join(backupDir, entry);
    mkdirSync(repoBackupDir, { recursive: true });
    const tasteBkDir = join(repoBackupDir, ".taste");
    mkdirSync(tasteBkDir, { recursive: true });

    for (const f of TASTE_FILES) {
      const src = join(tasteDir, f.glob);
      const size = safeCopyRegularFile(portfolioDir, src, join(tasteBkDir, f.glob), "backupPortfolio");
      if (size !== null) {
        entries.push({ relative_path: `${entry}/.taste/${f.glob}`, kind: f.kind, size_bytes: size });
      }
    }

    const canonDir = join(repoDir, "canon");
    if (existsSync(canonDir)) {
      assertSafePath(portfolioDir, canonDir, "backupPortfolio");
      const canonBkDir = join(repoBackupDir, "canon");
      mkdirSync(canonBkDir, { recursive: true });
      for (const file of readdirSync(canonDir)) {
        const src = join(canonDir, file);
        const size = safeCopyRegularFile(portfolioDir, src, join(canonBkDir, file), "backupPortfolio");
        if (size !== null) {
          entries.push({ relative_path: `${entry}/canon/${file}`, kind: "canon", size_bytes: size });
        }
      }
    }
  }

  const manifest: BackupManifest = { version: "1", created_at: now(), source_dir: portfolioDir, contents: entries };
  writeJson(join(backupDir, "backup-manifest.json"), manifest);

  return { manifest, backupDir };
}

// ── Restore ───────────────────────────────────────────────────

export function restoreBackup(backupDir: string, targetDir: string, opts?: { dryRun?: boolean }): { restored: string[]; skipped: string[] } {
  const manifestPath = join(backupDir, "backup-manifest.json");
  if (!existsSync(manifestPath)) {
    throw new Error(`No backup-manifest.json found in ${backupDir}`);
  }
  assertSafePath(backupDir, manifestPath, "restoreBackup");

  const manifest = readJson<BackupManifest>(manifestPath)!;
  const restored: string[] = [];
  const skipped: string[] = [];
  const resolvedBackupDir = resolve(backupDir);
  const resolvedTargetDir = resolve(targetDir);
  const backupPrefix = resolvedBackupDir.endsWith(sep) ? resolvedBackupDir : resolvedBackupDir + sep;
  const targetPrefix = resolvedTargetDir.endsWith(sep) ? resolvedTargetDir : resolvedTargetDir + sep;

  for (const entry of manifest.contents) {
    if (
      isAbsolute(entry.relative_path) ||
      entry.relative_path.includes("\\") ||
      entry.relative_path.includes("\0")
    ) {
      skipped.push(`${entry.relative_path} (unsafe path)`);
      continue;
    }

    const src = resolve(resolvedBackupDir, entry.relative_path);
    const dest = resolve(resolvedTargetDir, entry.relative_path);

    if (!src.startsWith(backupPrefix) || !dest.startsWith(targetPrefix)) {
      skipped.push(`${entry.relative_path} (unsafe path)`);
      continue;
    }

    if (
      hasUnsafeSymlinkOrEscape(resolvedBackupDir, src) ||
      hasUnsafeSymlinkOrEscape(resolvedTargetDir, dest)
    ) {
      skipped.push(`${entry.relative_path} (unsafe symlink)`);
      continue;
    }

    let srcLst;
    try {
      srcLst = lstatSync(src);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        skipped.push(`${entry.relative_path} (missing from backup)`);
        continue;
      }
      throw err;
    }
    if (!srcLst.isFile()) {
      skipped.push(`${entry.relative_path} (not a regular file)`);
      continue;
    }

    if (opts?.dryRun) {
      const exists = existsSync(dest);
      restored.push(`${entry.relative_path} (${exists ? "overwrite" : "create"})`);
      continue;
    }

    const destDir = dirname(dest);
    if (!existsSync(destDir)) mkdirSync(destDir, { recursive: true });
    if (hasUnsafeSymlinkOrEscape(resolvedTargetDir, dest)) {
      skipped.push(`${entry.relative_path} (unsafe symlink)`);
      continue;
    }
    copyFileSync(src, dest);
    restored.push(entry.relative_path);
  }

  return { restored, skipped };
}

// ── Export state as JSON bundle ────────────────────────────────

export type StateExport = {
  version: "1";
  exported_at: string;
  source_dir: string;
  policies: Array<{ repo_slug: string; policy: unknown }>;
  actions: unknown[];
  snapshots: unknown[];
};

export function exportState(portfolioDir: string): StateExport {
  const policies: Array<{ repo_slug: string; policy: unknown }> = [];
  const actionsPath = join(portfolioDir, "org-actions.json");
  const snapshotsPath = join(portfolioDir, "watchtower-snapshots.json");
  assertSafePath(portfolioDir, actionsPath, "exportState");
  assertSafePath(portfolioDir, snapshotsPath, "exportState");
  const actions = readJson<unknown[]>(actionsPath) ?? [];
  const snapshots = readJson<unknown[]>(snapshotsPath) ?? [];

  for (const entry of readdirSync(portfolioDir)) {
    const repoDir = join(portfolioDir, entry);
    const repoLst = lstatSync(repoDir);
    if (repoLst.isSymbolicLink() || !repoLst.isDirectory()) continue;
    const policyPath = join(repoDir, ".taste", "gate-policy.json");
    if (existsSync(policyPath)) {
      assertSafePath(portfolioDir, policyPath, "exportState");
      policies.push({ repo_slug: entry, policy: readJson(policyPath) });
    }
  }

  return { version: "1", exported_at: now(), source_dir: portfolioDir, policies, actions, snapshots };
}

// ── Import state from JSON bundle ──────────────────────────────

export function importState(portfolioDir: string, state: StateExport, opts?: { dryRun?: boolean }): { applied: string[]; skipped: string[] } {
  const applied: string[] = [];
  const skipped: string[] = [];

  // Restore policies
  for (const { repo_slug, policy } of state.policies) {
    let tasteDir: string;
    try {
      tasteDir = join(resolveRepoDir(portfolioDir, repo_slug), ".taste");
    } catch (err) {
      if (!(err instanceof InvalidRepoSlugError)) throw err;
      skipped.push(`${String(repo_slug)}: invalid repo slug`);
      continue;
    }
    if (!existsSync(tasteDir)) {
      skipped.push(`${repo_slug}: .taste directory not found`);
      continue;
    }
    const policyDest = join(tasteDir, "gate-policy.json");
    if (hasUnsafeSymlinkOrEscape(portfolioDir, policyDest)) {
      skipped.push(`${repo_slug}: unsafe symlink`);
      continue;
    }
    if (!opts?.dryRun) {
      writeJson(policyDest, policy);
    }
    applied.push(`${repo_slug}: policy restored`);
  }

  // Restore actions
  if (state.actions.length > 0) {
    const actionsDest = join(portfolioDir, "org-actions.json");
    assertSafePath(portfolioDir, actionsDest, "importState");
    if (!opts?.dryRun) {
      writeJson(actionsDest, state.actions);
    }
    applied.push(`org-actions.json: ${state.actions.length} actions`);
  }

  // Restore snapshots
  if (state.snapshots.length > 0) {
    const snapshotsDest = join(portfolioDir, "watchtower-snapshots.json");
    assertSafePath(portfolioDir, snapshotsDest, "importState");
    if (!opts?.dryRun) {
      writeJson(snapshotsDest, state.snapshots);
    }
    applied.push(`watchtower-snapshots.json: ${state.snapshots.length} snapshots`);
  }

  return { applied, skipped };
}
