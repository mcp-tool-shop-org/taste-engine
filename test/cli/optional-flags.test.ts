import { afterEach, expect, it, vi } from "vitest";
import { Command } from "commander";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loadPolicy, savePolicy } from "../../src/gate/policy.js";

const handlers = vi.hoisted(() => ({
  status: vi.fn(), preview: vi.fn(), apply: vi.fn(), review: vi.fn(),
}));
vi.mock("../../src/cli/commands/status.js", () => ({ statusCommand: handlers.status }));
vi.mock("../../src/cli/commands/org.js", () => ({
  orgActionsPreviewCommand: handlers.preview,
  orgActionsApplyCommand: handlers.apply,
}));
vi.mock("../../src/cli/commands/review.js", () => ({ reviewRunCommand: handlers.review }));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

// Capture the CLI before it reads Vitest's argv. Parse with Commander itself,
// overriding exits on every subcommand so errors stay inside the test.
async function cli(dir?: string) {
  vi.stubEnv("TASTE_PORTFOLIO_DIR", dir);
  vi.resetModules();
  const parse = vi.spyOn(Command.prototype, "parseAsync").mockResolvedValueOnce(undefined as never);
  await import("../../src/cli/index.js");
  const root = parse.mock.instances[0] as Command;
  parse.mockRestore();
  function configure(cmd: Command) {
    cmd.exitOverride().configureOutput({ writeErr: () => {}, writeOut: () => {} });
    cmd.commands.forEach(configure);
  }
  configure(root);
  return root;
}

it("rejects missing --dir on every portfolio command before dispatch", async () => {
  const root = await cli();
  const invoked = vi.fn();
  const cases: string[][] = [];
  function collect(cmd: Command, path: string[]) {
    if (cmd.options.some(o => o.long === "--dir")) {
      cmd.action(invoked);
      const required = cmd.options.filter(o => o.mandatory)
        .flatMap(o => [o.long!, o.argChoices?.[0] ?? "example"]);
      cases.push([...path, ...required]);
    }
    for (const child of cmd.commands) collect(child, [...path, child.name()]);
  }
  collect(root, []);
  expect(cases).toHaveLength(25);
  for (const args of cases) {
    await expect(root.parseAsync(args, { from: "user" }), args.join(" ")).rejects.toThrow(/--dir required.*TASTE_PORTFOLIO_DIR/);
  }
  expect(invoked).not.toHaveBeenCalled();
});

it("honors the environment and an explicit override but rejects blank directories", async () => {
  const root = await cli("from-env");
  await root.parseAsync(["status"], { from: "user" });
  expect(handlers.status).toHaveBeenCalledWith({ dir: "from-env" });
  await root.parseAsync(["status", "--dir", "explicit"], { from: "user" });
  expect(handlers.status).toHaveBeenLastCalledWith({ dir: "explicit" });
  await expect(root.parseAsync(["status", "--dir", "  "], { from: "user" })).rejects.toThrow(/--dir required/);
  expect(handlers.status).toHaveBeenCalledTimes(2);
});

it.each(["preview", "apply"] as const)("validates %s before policy or receipt writes", async action => {
  const root = await cli("portfolio");
  const args = ["org", "actions", action, "--repo", "example"];
  if (action === "apply") args.push("--reason", "approved");
  const dispatch = (surface: string, to: string) =>
    root.parseAsync([...args, "--surface", surface, "--to", to], { from: "user" });
  await expect(dispatch("readme", "warn")).rejects.toThrow(/--surface/);
  await expect(dispatch("readme_section", "bad")).rejects.toThrow(/--to/);
  expect(handlers[action]).not.toHaveBeenCalled();
  await dispatch("readme_section", "warn");
  expect(handlers[action].mock.calls[0][0]).toMatchObject({
    dir: "portfolio", repo: "example", surface: "readme_section", to: "warn",
  });
});

it("parses the documented review command without manufacturing an empty canon version", async () => {
  const root = await cli();
  const line = readFileSync("README.md", "utf8").split(/\r?\n/).find(l => l.startsWith("taste review run "))!;
  const args = line.match(/"[^"]*"|\S+/g)!.slice(1).map(s => s.replaceAll('"', ''));
  await root.parseAsync(args, { from: "user" });
  const [opts] = handlers.review.mock.calls[0];
  expect(opts).toMatchObject({ type: "feature_brief", purpose: "Explain the feature" });
  expect(opts.canonVersion).toBeUndefined();
  await expect(root.parseAsync([...args, "--type", "unknown"], { from: "user" })).rejects.toThrow(/--type/);
});

it("loads the shipped gate sample using the production policy schema", () => {
  expect(loadPolicy("samples").surfaces).toEqual([
    { artifact_type: "readme_section", mode: "warn", globs: [] },
    { artifact_type: "release_note", mode: "advisory", globs: [] },
  ]);
});

it("does not overwrite a readable policy with an invalid surface or mode", () => {
  const dir = mkdtempSync(join(tmpdir(), "taste-policy-"));
  try {
    const policy = loadPolicy("samples");
    savePolicy(dir, policy);
    const path = join(dir, "gate-policy.json");
    const before = readFileSync(path);
    for (const invalid of [{ artifact_type: "readme" }, { mode: "unsupported" }]) {
      const broken = structuredClone(policy);
      Object.assign(broken.surfaces[0], invalid);
      expect(() => savePolicy(dir, broken)).toThrow();
      expect(readFileSync(path)).toEqual(before);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it.each(["README.md", "QUICKSTART.md", "RUNBOOK.md"])("parses the published commands in %s", async file => {
  const doc = readFileSync(file, "utf8").replace(/\\\r?\n\s*/g, " ");
  const root = await cli(doc.match(/^export TASTE_PORTFOLIO_DIR=(.+)$/m)?.[1]);
  const called = vi.fn();
  function replaceActions(command: Command) {
    if (command.commands.length === 0) command.action(called);
    else command.commands.forEach(replaceActions);
  }
  replaceActions(root);
  const examples = doc.split(/\r?\n/).filter(line => line.startsWith("taste "));
  expect(examples.length).toBeGreaterThan(0);
  for (const example of examples) {
    const args = example.match(/"[^"]*"|\S+/g)!.slice(1);
    const stop = args.findIndex(arg => arg === "#" || arg === ">");
    if (stop >= 0) args.splice(stop);
    await root.parseAsync(args.map(s => s.replaceAll('"', '')), { from: "user" });
  }
  expect(called).toHaveBeenCalledTimes(examples.length);
});
