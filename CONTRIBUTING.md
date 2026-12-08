# Contributing to taste-engine

Thank you for contributing to `@mcptoolshop/taste-engine`!

## Development Setup

1. Clone the repository and install dependencies from the committed lockfile (Node >= 20 required):

   ```bash
   npm ci
   ```

2. Run the verification suite (TypeScript strict typecheck/lint, unit tests, and `fast-check` property-based fuzz tests):

   ```bash
   npm run lint
   npm run verify
   npm run build
   ```

3. Verify dependencies and architecture boundaries:

   ```bash
   npm audit --audit-level=high
   npx --yes @dogfood-lab/atlas@1.28.0 check
   ```

## Pull Request Guidelines

- Keep changes focused and ensure `npm run verify` passes with zero errors or warnings.
- Add or update unit tests and `fast-check` property-based fuzz tests under `test/` for any new or modified behavior.
- If you add, remove, or reorganize modules across repository boundaries, update `atlas/boundaries.yaml` if needed and regenerate `atlas/` via `npx --yes @dogfood-lab/atlas@1.28.0 map`.
- Never commit secrets, tokens, credentials, local machine paths, or personal information.
- Do not open security vulnerability reports as public issues; see [SECURITY.md](SECURITY.md) for private reporting.
