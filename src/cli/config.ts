import { existsSync, lstatSync, mkdirSync, realpathSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import type { TasteConfig } from "../core/types.js";
import { TasteConfigSchema, isSafeRelativeRepoPath } from "../core/validate.js";
import { readJson, writeJson } from "../util/json.js";

const CONFIG_DIR = ".taste";
const CONFIG_FILE = "taste.json";

/**
 * Resolve a config-supplied relative path under root, rejecting traversal
 * segments, absolute paths, and symlink escapes outside the repository root.
 */
export function resolveContainedRepoPath(
  root: string,
  relativePath: string,
  label: string = "path",
): string {
  if (!isSafeRelativeRepoPath(relativePath)) {
    throw new Error(`Invalid ${label}: must stay within the repository root`);
  }
  const resolvedRoot = resolve(root);
  const rootPrefix = resolvedRoot.endsWith(sep) ? resolvedRoot : resolvedRoot + sep;
  const candidate = resolve(resolvedRoot, relativePath);
  if (candidate !== resolvedRoot && !candidate.startsWith(rootPrefix)) {
    throw new Error(`Invalid ${label}: resolves outside the repository root`);
  }

  const rootReal = existsSync(resolvedRoot) ? realpathSync(resolvedRoot) : resolvedRoot;
  const realPrefix = rootReal.endsWith(sep) ? rootReal : rootReal + sep;
  const segments = relativePath.split(/[\\/]+/).filter((s) => s.length > 0 && s !== ".");
  let current = resolvedRoot;
  for (const seg of segments) {
    current = join(current, seg);
    if (!existsSync(current)) {
      try {
        if (lstatSync(current).isSymbolicLink()) {
          throw new Error(`Invalid ${label}: symlinks are not allowed`);
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
      break;
    }
    if (lstatSync(current).isSymbolicLink()) {
      throw new Error(`Invalid ${label}: symlinks are not allowed`);
    }
    const realCurrent = realpathSync(current);
    if (realCurrent !== rootReal && !realCurrent.startsWith(realPrefix)) {
      throw new Error(`Invalid ${label}: escapes the repository root`);
    }
  }
  return candidate;
}

/** Resolve the .taste directory path for a given root. */
export function tasteDir(root: string = process.cwd()): string {
  return join(resolve(root), CONFIG_DIR);
}

/** Resolve the config file path. */
export function configPath(root: string = process.cwd()): string {
  return join(tasteDir(root), CONFIG_FILE);
}

/** Resolve the database file path from config. */
export function dbPath(root: string = process.cwd()): string {
  const config = loadConfig(root);
  if (!config) return join(tasteDir(root), "taste.db");
  return resolveContainedRepoPath(root, config.dbPath, "dbPath");
}

/** Load and validate config. Returns null if not found. */
export function loadConfig(root: string = process.cwd()): TasteConfig | null {
  const path = configPath(root);
  const raw = readJson<unknown>(path);
  if (raw === null) return null;
  const config = TasteConfigSchema.parse(raw);
  resolveContainedRepoPath(root, config.dbPath, "dbPath");
  resolveContainedRepoPath(root, config.canonDir, "canonDir");
  return config;
}

/** Write config to disk. */
export function saveConfig(root: string, config: TasteConfig): void {
  const dir = tasteDir(root);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  writeJson(configPath(root), config);
}

/** Check if taste is initialized in a directory. */
export function isInitialized(root: string = process.cwd()): boolean {
  return existsSync(configPath(root));
}

/** Build a default config. */
export function defaultConfig(projectSlug: string): TasteConfig {
  return {
    projectSlug,
    dbPath: ".taste/taste.db",
    canonDir: "canon",
    provider: {
      kind: "ollama",
      baseUrl: "http://127.0.0.1:11434",
      model: "qwen2.5:14b",
    },
  };
}
