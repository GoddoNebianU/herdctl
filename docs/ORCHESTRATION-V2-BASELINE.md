# Orchestration v2 — Regression Baseline (WP-0)

Recorded: 2026-12-14 (UTC)

This is the characterization baseline for the orchestration v2 rewrite
(`docs/ORCHESTRATION-V2-RFC.md`, Option B). Every later work package must keep
these checks at or above this result. The measurements below were taken on
commit `b812071` (`orchestration-v2-rfc`, "docs: add orchestration substrate v2
RFC"), before any WP-0 source change.

## Environment

| Field | Value |
|---|---|
| Repository | `GoddoNebianU/herdctl` |
| Branch | `orchestration-v2-rfc` at `b812071` |
| OS | Linux 7.3.7-zen1-1-zen (x86_64) |
| Bun | 1.4.5 (`a7733435c`) |
| TypeScript | latest via `bunx tsc` (devDependency) |
| tmux | 3.8 |
| omp | 19.6.0 |
| Working tree | clean |

## Checks

All commands were run from the repository root.

| # | Command | Result | Duration |
|---|---|---|---|
| 1 | `bun test` | **201 pass, 0 fail**, 777 `expect()` calls, 22 files | 2.12 s reported; 2.18 s wall |
| 2 | `bunx tsc --noEmit` | exit 0, no diagnostics | 0.28 s wall |
| 3 | `bun run build` | exit 0; 25 modules bundled; `dist/herdctl` 90,594,416 bytes | 0.33 s wall |
| 4 | `bun run src/cli.ts doctor` | exit 0; tmux/omp/bun available; 6 omp panes, 6 busy, 0 idle | 1.70 s wall |
| 5 | `bun run src/cli.ts doctor --json` | exit 0; valid JSON with `tmux`, `omp`, `bun`, `agents`, `busy`, `idle`, `idleSessions`, `reapHint`, `panes` | 1.7 s wall |

`bun run build` (`bun build src/cli.ts --compile --outfile dist/herdctl`) is
the same command CI runs.

## Notes

- `doctor` pane counts depend on the live tmux server at capture time
  (6 busy panes here). They are informational, not a pass criterion; the
  baseline gate is that the command exits 0 and reports the same fields.
- No pre-existing failures were observed. There is nothing to quarantine.
- `dist/` and `node_modules/` are gitignored; the build artifact is not part of
  the repository.

## Regression gate for later WPs

- `bun test`: at least 201 passing, 0 failing.
- `bunx tsc --noEmit`: exit 0.
- `bun run build`: exit 0.
- `bun run src/cli.ts doctor`: exit 0 with the same report fields.
- `bun run src/cli.ts doctor --compare`: exit 0 (WP-0 addition; it reports
  `v1` ready and `v2` experimental without touching state).
- Default behavior (`HERD_ENGINE` unset, or `v1`) is byte-for-byte the legacy
  runner behavior.

WP-11 note: the managed execution path (`herdctl run`, `task run`) now defaults
to v2; `HERD_ENGINE=v1` still reproduces the legacy runner and is exercised on
the same fixture. Read commands and the tmux adapters keep the v1 default. See
`ORCHESTRATION-V2-CUTOVER.md`.
