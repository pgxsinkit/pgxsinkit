# 0020 — `@pgxsinkit/pgwasm-c`'s published types import its TypeScript source

Status: resolved (2026-11-30)
Opened: 2026-09-29 · Area: `packages/pgwasm-c` (`artefacts/postgres.d.ts`, `artefacts/initdb.d.ts`,
the `files` list in `package.json`)
Reopen trigger: a published entry point again pulls implementation source into a consumer's
typecheck, or the packed consumer without browser libraries fails.

## Original finding

- The package publishes `artefacts/postgres.d.ts` and `artefacts/initdb.d.ts`, and both import their
  types from `../src/host/emscripten`. That is a `.ts` source file, which the package also ships
  (`src` is in `files`).
- A consumer's `tsc` follows the import and typechecks that source as part of the consumer's own
  program. `skipLibCheck` does not apply: it skips declaration files, not sources.
- The source uses `WebAssembly.Memory` and `WebAssembly.Instance`. TypeScript declares those only in
  its DOM and WebWorker libraries; `@types/node` does not declare them.
- So a consumer whose `lib` has neither cannot typecheck once it imports the package, with errors
  that point into `node_modules`.

## Who it affects

Browser applications that include DOM types, such as the board, already satisfy this dependency. It surfaced in
`pgxsinkit/circuits`, whose test harness is typed for Node alone and briefly used pgwasm as an
in-process oracle: the workaround there was to add `"DOM"` to `lib` for the whole workspace.

pgwasm does not support Node at run time either (its C build loads its files with `fetch` on
`file://` URLs, which Node's `fetch` does not read). That is documented and deliberate; this item is
only about the types.

## Initial fix direction

The artefacts' declarations should import from the package's built declarations (`dist`), not from
`src`, so that a consumer typechecks declarations only. Whether `src` needs to be published at all
is the second question.

## Resolution

The public declaration graph reached the glue declarations because `CBuildArtefactSet` described
its factories with `typeof createPostgresModule` and `typeof createInitdbModule`. Explicit
`ModuleFactory<PostgresModule>` and `ModuleFactory<InitdbModule>` annotations preserve their types
while emitting imports from `dist/host/emscripten.d.ts`. The published entry points no longer
reach the glue declarations or their source import. The artefact JS and adjacent declarations
have no public export-map entry. Keeping their source-time declarations independent of `dist`
also preserves typechecking and declaration generation on a clean checkout.

The package continues shipping source alongside its source maps. Consumer imports resolve through
the public export map and built declarations.

The regression packs and extracts the actual `pgwasm` and `pgwasm-c` tarballs, then typechecks all
three `pgwasm-c` entry points with TypeScript 7, ESNext libraries, no ambient type packages and
`skipLibCheck: true`. Before the repair it reports four missing `WebAssembly` errors from
`node_modules/@pgxsinkit/pgwasm-c/src/host/emscripten.ts`. It also rejects any implementation source
in the compiler's resolved package graph, so browser type availability cannot conceal a regression.

Validation passed through `bun run validate` (1,592 selected unit tests) and the cached
`bun run validate:full` (890 always-run tests, with the earlier affected tests retained in the
content-addressed cache). All six typecheck projects and the public-package build passed. Lint
reported 34 existing warnings and no errors.
