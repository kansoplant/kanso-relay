# ADR-0007: pnpm workspaces

- Status: Accepted (2026-12-07, M1)
- Deciders: Hanah (PM), within the approved stack (approval record:
  "pnpm Workspaces")

## Context

The repo holds several packages that must share types and constants:
a NestJS API, a React web app, a Bash hook/outbox client, and a shared
TypeScript package. They need one lockfile, one install, and consistent
dependency versions — without publishing anything to a registry.

## Decision

- **pnpm 9.15.4** as the package manager, with **pnpm workspaces**:
  `apps/api`, `apps/web`, `apps/hook`, `packages/shared`.
- One `pnpm-workspace.yaml` at the repo root; one `pnpm-lock.yaml`
  (committed). Scripts at the root delegate to workspace scripts
  (`pnpm --filter ...`).
- Exact dependency versions are pinned; upgrades are deliberate PRs,
  not automatic. Node 22 LTS is required (see `README.md`); use the
  version in `.nvmrc` / `package.json` `engines` where present.
- `apps/hook` is Bash, not Node; it lives in the workspace for
  co-location and versioning, not because pnpm builds it.

## Consequences

- Positive: single install (`pnpm install`), single lockfile, shared
  code via `packages/shared` without a registry, per-package scripts
  stay independent.
- Negative: contributors must use pnpm, not npm/yarn — mixing package
  managers creates a second lockfile. Enforced by documenting pnpm as
  the only supported manager and by CI running pnpm.
- Negative: pnpm's strict `node_modules` layout can surprise
  dependencies that assume hoisting; if a package breaks, fix the
  dependency declaration rather than working around it with hoisting.

## Alternatives considered

- **npm workspaces** — workable, but pnpm is the approved choice and
  is faster and stricter about phantom dependencies.
- **One package, no workspaces** — rejected: the API and web app have
  different runtimes, test runners (Jest vs Vitest) and dependency
  sets; a single package.json would blur them.
- **Turborepo / Nx** — unnecessary orchestration for 3–4 packages in
  MVP; revisit if build orchestration becomes a real bottleneck.
