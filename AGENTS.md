# Agent guide

The MCP server is TypeScript under `typescript/`.
Run npm commands from `typescript/`, or use the root `Makefile` targets.

## Toolchain

- `typescript/package.json` sets the minimum Node.js version in `engines.node`, and `.github/actions/ts-checks/action.yml`, `.github/workflows/ts-ci.yml`, and `.github/workflows/cross-platform.yml` pin the CI Node.js and npm versions.
- Install with `npm ci` (`make install`), which runs `node scripts/fix-node-pty.cjs` to keep `node-pty` `spawn-helper` executable.
- `typescript/.npmrc` sets `strict-allow-scripts=true` (see that file for the npm install-script policy), and `typescript/package.json` pins approved scripts in `allowScripts`.

## Checks and build

```bash
npm run audit        # npm audit --audit-level=high
npm run typecheck    # tsc --noEmit && tsc -p tsconfig.test.json
npm run lint         # oxlint (config: typescript/.oxlintrc.json)
npm run build        # tsc -> dist/ (smoke test: node dist/main.js --help)
```

## Tests

```bash
npx vitest run __tests__/constants.test.ts  # single unit test file (or: npm run test -- <file>)
npm run test                                # full unit suite (make test)
npm run test:coverage                       # unit suite with CI coverage floors
npm run test:integration                    # PTY suite (OpenROAD REPL tests self-skip without openroad on PATH)
npm run test:performance                    # nightly benchmark suite
npm run test:all                            # unit, integration, and performance
```

## Gotchas

- Run `npm run generate:golden` (`make golden`) after any tool schema or model change, because CI checks `git diff --exit-code -- __tests__/golden/fixtures/`.
- Active CI gates are `.github/workflows/ts-ci.yml` and `.github/workflows/cross-platform.yml`, while `.github/workflows/ci.yaml` is a deprecated no-op.
- `tsconfig.json` enables `exactOptionalPropertyTypes` and `noUncheckedIndexedAccess`, and `oxlint` errors on `any`.
- `.pre-commit-config.yaml` checks trailing whitespace, final newlines, and YAML syntax.
- Follow `CONTRIBUTING.md` for Conventional Commits and Tcl whitelist rules, and `.claude/skills/release/SKILL.md` for releases.
