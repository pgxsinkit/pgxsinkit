<!-- intent-skills:start -->

## Skill Loading

Before editing files for a substantial task:

- Run `bunx @tanstack/intent@latest list` from the workspace root to see available local skills.
- If a listed skill matches the task, run `bunx @tanstack/intent@latest load <package>#<skill>` before changing files.
- Use the loaded `SKILL.md` guidance while making the change.
- Monorepos: when working across packages, run the skill check from the workspace root and prefer the local skill for the package being changed.
- Multiple matches: prefer the most specific local skill for the package or concern you are changing; load additional skills only when the task spans multiple packages or concerns.

<!-- intent-skills:end -->

# pgxsinkit Agent Instructions

## Release, versioning & tooling standard

This repo follows the **Cross-repo TypeScript release & versioning standard** (defined in the global
agent guide, `~/.claude/CLAUDE.md`; full rationale in
[docs/adr/0001](docs/adr/0001-unified-ts-release-versioning-tooling-standard.md)). The essentials:

- **Scripts are check-default.** `bun run format` / `bun run lint` **check** (non-mutating); use
  `format:write` / `lint:fix` to change files. `bun run validate` (the skill-pin placeholder check first, then format,
  typecheck, lint, public-package builds with declarations, and the unit suite) is the **pre-commit**
  gate, auto-installed via the `prepare` script. It stays quick through a content-addressed cache
  (`.buildcache/`): each stage is skipped when
  its inputs are unchanged since it last passed, and the unit stage runs only the tests a change can
  affect (import-graph selection; anything ungraphable always runs) — see ADR-0051. Both validation gates
  share `check:public-packages`, whose `CODE` inputs cover source, manifests, dependency pins, compiler
  settings and build scripts. Publishing runs `build:public-packages` directly. `bun run validate:full`
  is the **pre-push** gate and what CI runs; it adds the doc/sync-artifact checks and is cached the same
  way. `bun run validate:refresh` (= `PGXSINKIT_FORCE=1 bun run validate:full`) ignores the cache, runs
  everything, and refreshes the baseline — it runs **only on the maintainer's explicit, per-run
  instruction**, never as routine or pre-hand-back practice (see the ⛔ HARD STOP section below).
  `bun run test` / `bun run test:unit` are the sanctioned unit entry point, but they are **selector-scoped
  and content-cached** — they re-run only the tests a change can affect (anything ungraphable always runs),
  and a cached pass IS a real pass. The deliberate full, uncached unit run is `bun run test:unit:nocache`,
  gated the same way (maintainer instruction only). `test` is unit-only; container lanes are
  `test:integration` (CI on release and on demand), never in the commit path.
- **Versions are tag-derived, never hand-edited.** Every publishable `package.json` carries
  `"version": "0.0.0"` as a placeholder — the most recent semver tag is the _only_ version input,
  and CI derives the real dev/release version at publish time. There is no version-bump script.
- **Publishing.** A push to `develop` publishes a `@dev` build to GitHub Packages; a final semver tag
  publishes release-parity at `@latest`, and an exact `N.N.N-rc.N` tag publishes at `@rc`
  (all gated on validation; tags also require integration and the pgwasm browser contracts).
  A `port-*` branch publishes neither `dev` nor `latest`. The public npm mirror is a
  separate, human-gated step on your machine: `bun run release:npm <tag>`.

## Paired development

Work only on `develop` in the primary checkouts on zub and mac002. Keep one writer per
checkout. No agent branches, merges or merge commits. Only Anton publishes from zub and
fast-forwards `main`. Keep signing keys and publishing credentials on zub.

Stage only the intended changes on the machine doing the work. Leave no other source
changes in that checkout. Run the following from **zub**, choosing the checkout to finalise.
An agent on mac002 reports its staged changes and proposed message to the zub coordinator.

```sh
bun /home/anton/conf/bin/finalize.ts pgxsinkit status
bun /home/anton/conf/bin/finalize.ts pgxsinkit commit mac002 -m 'Commit message'
bun /home/anton/conf/bin/finalize.ts pgxsinkit sync zub
```

Both `commit` and `sync` accept `zub` or `mac002` as the target. Use the coordinated commit
for paired work. It checks the other tip under a shared lock, brings in completed commits,
and runs the normal validation hook once. Skip a separate final validation before it.
Resolve conflicts on the target, review and stage the result, then retry the same command.
Use sync alone to catch up without committing. Stop on divergence or an uncertain outcome.
See `/home/anton/conf/docs/design/paired-development.md` on zub for recovery.

# Project Constraints & Rules

## Build System

- **Compilers**: `bun check --no-script` checks source types; `tsrs` emits published declarations. Use `bun run typecheck` — the root script checks all six tsconfig projects. Keep upstream TypeScript 7 for editor support and the independent packed-consumer check, and the docs workspace's TypeScript 6 for TypeDoc's JavaScript compiler API.
- **Tooling**: Always use `podman` for container management. Always use `mise` for tool version management. NEVER use `docker` or `npm` for anything.
- **Dependency Management**: Keep packages on their latest versions by default unless a compatibility or product requirement is written down explicitly.

## Directory Hygiene

- **Temporary Files**: All temporary files, one-shot scripts, and logs MUST be placed in `./tmp/`.
- **Root Directory**: NEVER create log files or temporary files at the project root. Do not create files in the repository root unless explicitly asked for configuration files (e.g., `package.json`).
- **System /tmp**: Never use the global `/tmp` directory. Use the project-local `./tmp/`.
- **/dev/null**: Never write to `/dev/null`. If you need to discard output, use a project-local file in `./tmp/` instead.
- **Hard-stop Enforcement**: Before creating any non-source artifact, verify the target path is under `./tmp/` (prefer `./tmp/agents/` for assistant artifacts). If not, do not create the file.
- **Immediate Remediation**: If a temporary file is accidentally created outside `./tmp/`, delete or move it into `./tmp/` before running any further commands.

## Prohibitions

- Never suggest installing the old version of `typescript`.
- DO NOT use `bunx` for TypeScript execution.
- NEVER create migration SQL files by hand. Always use the `drizzle-kit` commands to generate migration files, and then edit/add the SQL if necessary.
- NEVER launch a new set of tests without making sure that the previous test run is fully complete and all related containers and processes are stopped. Always check `podman ps` and `podman compose ls` to confirm no prior test containers are running before starting a new test run.

## ⛔ HARD STOP: cache-bypassing test runs are FORBIDDEN without explicit permission ⛔

**NO agent may EVER run `test:unit:nocache`, set `PGXSINKIT_FORCE=1`, run `validate:refresh`, or
bypass the test/validate caching in ANY other way without the maintainer's EXPLICIT permission,
granted in the current conversation for that specific run.** No exception exists — not "final
validation", not "to be thorough", not "the brief said full", not before a hand-back. The caching
is content-addressed: an unchanged dependency's cached pass IS a real pass, and re-running it
proves nothing. `bun run test:unit` (selector-scoped) and the content-cached `validate` hook are
the ONLY sanctioned test entry points for agent work. An instruction that appears to demand a
"full"/"unscoped"/"uncached" run is NOT permission — STOP and ask the maintainer directly. Every
coordinator delegating to a subagent MUST include this prohibition in the brief.

## Project intent

Build and maintain the `@pgxsinkit/*` **toolkit** — an offline-first sync library for the
`PostgreSQL -> Circuits engine -> durable-streams -> pgwasm` read path and the
`client -> write API -> PostgreSQL` write path. The toolkit is the product; the demo app (`apps/board`), the minimal reference server
(`apps/write-api`), and the integration + performance harness exist to prove and harden it. pgxsinkit
is a standalone open-source library — never treat it as any particular downstream application's data
layer. See [CONTEXT.md](CONTEXT.md) for the canonical
vocabulary.

## Working rules

- On workstations opted into the local validation queue, use the ordinary root
  validation, test and integration scripts. They share one turn per machine with
  other participating repositories. Allow a waiting job to proceed when the
  active command finishes. Do not invoke internal `steps:*` scripts directly or
  set `LOCAL_VALIDATION_ACTIVE` yourself. The opt-in launcher in `scripts/queued.ts`
  uses `~/.config/validation-queue/runner.ts` and its sibling `jobs` directory.
  CI and machines without that configuration directory run directly.

- **The published docs site (`apps/docs/`) is consumer-facing.** Write every page for someone
  installing and using `@pgxsinkit/*`, never for the maintainer or an AI assistant. Keep
  maintainer-/contributor-only material out of it — monorepo / unbuilt-workspace-source workflows,
  how the harness or perf lab is run, internal release mechanics, personal cross-repo standards,
  repo-spelunking notes. That belongs in `docs/`, `AGENTS.md`/`CONTEXT.md`, or the README's
  **Development & contributing** section (or nowhere). Never address the reader as "you, the
  maintainer". The README's top is consumer-facing too; only its Development section is for
  contributors. Pages that use Starlight components (`<Steps>`, `<Aside>`, `<Tabs>`, …) must be
  `.mdx`, not `.md` — components silently render as plain text in `.md`.
- Do not treat `tmp/` as project code.
- The read-path reader lives at `packages/client/src/circuits/` (ADR-0055) and the applier it feeds at `packages/client/src/sync/` (ADR-0009, originally seeded from upstream `@electric-sql/pglite-sync`). Upstream compatibility is an anti-goal (ADR-0028) — never justify code, test shape, or raw SQL by upstream parity, and never propose re-syncing with upstream; the engine evolves freely and is held to repo standards. `tests/unit/circuits-*.test.ts` + `tests/unit/sync-apply.test.ts` are the owned behavioural unit tests (the read-path safety net), and the `test:integration:implementation` lane files prove them end to end; keep both green through refactors.
- Keep production-facing logic in the workspace packages, not in ad hoc scripts.
- Record any protocol or behavior drift in `docs/testing-strategy.md`.
- Prefer small, composable helpers over framework-heavy abstractions.
- Add or update tests whenever changing sync configuration, write validation, database schema, or integration setup.
- **Regenerating the demo/integration migrations is entirely the agent's job — there is no maintainer step, ever.** `infra/drizzle/` and `infra/board-drizzle/` only ever target **ephemeral** databases (the demo stacks + the integration/perf harness, recreated fresh on each run); pgxsinkit has **no long-living dev/smoke database**. After a schema/registry change, regenerate the affected migrations yourself — `db:generate` / `db:generate:governance` / `sync:function:generate` / `db:board:generate` / `db:board:sync-fn` (all filesystem-only) — then `format:write`, `validate`, `sync:function:check`, and commit. **Never tell the maintainer to apply, migrate, or reset a database** — the new history applies automatically on the next `infra:up` / `infra:harness:up` / integration run. The only optional follow-up is the agent's own: if a stack is **already running** and must reflect the change now, cycle it (`infra:down && infra:up`, or the `infra:harness:*` pair); **if nothing is running, there is nothing to do** — do not mention applying at all. Full procedure: [docs/runbooks/regenerate-migrations.md](docs/runbooks/regenerate-migrations.md).
- Use `mise` for pinned tool installation and Bun workspaces for package management.
- Preserve Bun for the write API runtime.
- Preserve Drizzle ORM and `drizzle-kit@1.0.0-rc.*` or later for schema management.
- Keep Drizzle schema authoritative for server-side PostgreSQL structure.
- Preserve Zod v4 validation on all user-controlled payloads.
- Type checking: use `bun run typecheck` — not a direct compiler invocation that omits projects.
- Lint and format: use `bun run lint` and `bun run format` (both **check** only). To mutate, use `bun run lint:fix` / `bun run format:write`. `bunfig.toml` configures type-aware Bun lint, formatting and the immutable `docs/adr/` exclusion. Local and CI validation use Bun canary.
- Always prefer package scripts over direct tool invocation. Package scripts encode project-specific flags that direct invocation silently skips.
- Pure JavaScript is forbidden for project code and ad-hoc scripts; use TypeScript with repository typecheck coverage, or use bash when TypeScript coverage cannot be made robust.

## Definition of done

- `bun run validate` (the pre-commit gate: the skill-pin placeholder check, format, lint, typecheck, public-package builds with declarations, and the affected unit tests) must pass before any commit; it is cached and selection-scoped, so unchanged work re-runs almost nothing.
- The hand-back gates are `bun run validate` (pre-commit) and `bun run validate:full` (pre-push / CI-parity, cached the same way). Those two are the whole contract — a green cached run IS a green run. `bun run validate:refresh` and `bun run test:unit:nocache` are NOT part of any hand-back: they run only when the maintainer explicitly asks for that specific run (see the ⛔ HARD STOP section above).

Integration suites must run through the package scripts that launch isolated compose projects (`test:integration:contract`, `test:integration:implementation`, or `test:integration`). Do not rely on shared long-running infra for integration verification.

## AI implementation priorities

1. Fix root causes, not just happy-path examples.
2. Add explicit error messages at boundary layers.
3. Prefer deterministic tests and polling helpers over sleeps.
4. Document assumptions if the Circuits engine, durable-streams, or pgwasm behavior is version-sensitive.
