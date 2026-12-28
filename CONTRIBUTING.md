# Contributing

Thanks for taking a look. This is a small package with an unusually sharp boundary: it drives the official Mistral Vibe
runtime over ACP and hands every decision about permissions and model choice back to OpenCode. Changes that respect
that boundary are easy to review.

[`docs/DEVELOPMENT.md`](docs/DEVELOPMENT.md) covers the repeating developer loops in detail: the scripted Vibe harness,
live runs against a real OpenCode, and hot reload.

## Setup

```sh
bun install --frozen-lockfile
```

Bun 1.3.14 is the runtime this plugin is written for (`packageManager`): it is what OpenCode loads plugins with, and
the Windows containment path uses `bun:ffi` directly. There is no build step - the package ships TypeScript sources and
OpenCode transpiles them.

You do **not** need a Vibe account, a Vibe subscription or a `vibe-acp` binary to develop or test. The suite drives a
scripted fake runtime over a real, contained child process. A live run does need the official runtime, 3.2.2 or newer,
installed and signed in:

```sh
uv tool install mistral-vibe     # or: uv tool upgrade mistral-vibe
```

## What a pull request must pass

```sh
bun run typecheck   # tsc --noEmit
bun run test        # the suite against test/fake
bun run lint        # Oxlint plus the vendored anti-slop rules
bun run dup         # no clone outside the committed jscpd baseline
bun run knip        # no unused files, dependencies, exports or types
bun run check       # lint, dup, knip, then typecheck and test - the whole gate
```

Run `bun run check` before you push. CI runs `bun run lint`, `bun run dup` and `bun run knip` on Ubuntu, then
`bun run verify` (`typecheck` then `test`) on Ubuntu and Windows (`.github/workflows/ci.yml`), so a POSIX-only change
is still checked on Windows and the reverse. The three checks before `verify` share the docs-only condition; if one
fails the other two still report and the job fails overall.

A pull request that touches only `*.md`, `docs/` or `LICENSE` skips the build and still reports both required
`Verify (...)` checks. The fast path keeps the same bar for anything that can reach it: source, tests, fixtures,
configuration, the lockfile and the workflows all run the full gate. There is no separate Markdown linter;
documentation is reviewed by reading.

`lint` has two classes of rule. Rules the code already satisfies are errors and fail the run; rules with a recorded
backlog are warnings that must not grow. `dup` compares against a committed baseline, so only new duplication fails.
`knip` reads its entries and exceptions from `knip.jsonc`; each exception states its reason there. Fix the code, or fix
the configuration with a stated reason. Do not downgrade a rule, add a baseline entry, or skip a check to get a change
through.

## Tests and the fake runtime

The suite is deterministic and makes no model call. It drives a scripted fake `vibe-acp` over a real contained child
process, so a test asserts the decision a change makes: the exact error, the exact JSON sent, the exact marker left on
disk. Write the failing test first. Do not mock modules; one test proves one contract, and table-driven cases beat
near-copies of the same assertion.

```sh
bun run test                          # the suite
bun run test test/sessions.test.ts    # one file
```

Test temp directories live under one root, `<os temp>/ova-tests/<pid>-<4 hex>`, which the `bunfig.toml` preload
(`test/lib/temp-root.ts`) creates and points `os.tmpdir()` and the temp variables at before any test module loads - so a
`mkdtempSync` in a test lands there with no per-test teardown, and so does a child spawned with the suite's own
environment (`env: { ...process.env }`; Bun passes its startup snapshot instead when `env` is omitted). A detached
janitor removes the root when the run ends, and the next run sweeps a root whose owning pid is gone or that is older
than 30 minutes, at most 20 per start, so the suite litters nothing even when it is interrupted. Run `bun run test` from
the repository root: the preload resolves from there.

The fake's script steps (`text`, `usage`, `call`, `permission`, `gate`, and the rest), the harness entry points, and a
worked example are in [`docs/DEVELOPMENT.md`](docs/DEVELOPMENT.md#the-test-harness).

Please do not add tests that need a live Vibe session, real inference or network access. Live evidence is recorded in
commit messages and issue reports, not in the suite.

## Live runs

Live checks are opt-in and run against a real OpenCode server and a real `vibe-acp`:

```sh
node tools/acceptance/live-session.mjs \
  --plugin-root <checkout> --vibe-acp <path-to-vibe-acp> --opencode <path-to-opencode> \
  --model vibe-agent/<catalog-id>#<variant> \
  --prompt-file <prompt.md> --out <run-dir>
```

The rig copies the plugin, isolates its own `HOME`, XDG directories and temp directory, refuses any model outside its
`ALLOWED_MODELS` budget, and writes a transcript plus the plugin's diagnostics. [`tools/acceptance/README.md`](tools/acceptance/README.md)
lists the flags; [`docs/DEVELOPMENT.md`](docs/DEVELOPMENT.md#live-runs-in-a-real-opencode) covers a manual session,
reading the plugin log, checking which models ran, and the fork, revert and compaction paths.

Before a release, run `tools/acceptance/canned-live.mjs`. It drives the same two programs against a local model server with
canned replies, so it needs no account and no allowance.

## Privacy

The plugin's storage keeps the Vibe session id, delivered counts and a lineage hash over rendered message keys - never
message text. Contribution rules follow from that:

- Do not add a log line that prints a prompt, a file, a credential, or a person's name, email or account id. Existing
  lines carry session ids, tool names, outcomes and reasons; `sanitize` redacts key-shaped tokens and caps what a child
  can echo.
- Do not add a stored field that carries message text or a per-message hash of it. Short prompts are guessable from
  their hash; position and counts are what the design keeps instead.
- Keep real prompts out of tests, fixtures and issue text you commit. Synthesize the text.
- A live run directory can contain your own conversation and credential store. Delete it when the run ends, and keep
  it out of commits.

## Layout

| Path | What lives there |
| --- | --- |
| `src/plugin.ts` | the OpenCode plugin entry: provider registration, discovery, hooks, disposal |
| `src/acp/` | the ACP client, the per-session child and Vibe session, permission relay |
| `src/model/` | the `LanguageModelV3` adapter, stream conversion, prompt rendering, context limits |
| `src/runtime/` | locating `vibe-acp`, spawning and containing it, the generation router |
| `src/catalog.ts`, `src/config.ts` | model discovery and the shared identifiers |
| `test/fake/` | the scripted ACP agent, the harness and the child fixtures |
| `scripts/` | release tooling; nothing here runs at install time or in the published package |
| `tools/acceptance/` | opt-in live runs against a real OpenCode and Vibe |

## The design contract

[`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) is the contract the code is written against. Source and test comments
cite it as `ARCHITECTURE §x.y`; if you change a rule, change the section and keep its number.

Two rules carry most of the design and are not negotiable by refactoring:

- **Fail closed on the user's billing limit and on containment.** `allowPayg: false` refuses when there is no usage
  figure to apply it to, and a child that cannot be contained is never started. No account, plan or key is refused: Vibe
  answers for its own credential.
- **Nothing is presented as enforced that is not enforced.** Operations Vibe performs without asking never reach
  OpenCode's permission rules. Where a guarantee does not exist, the README says so.

## Conventions

- Match the surrounding style: two-space indent, no semicolons, `import type` for type-only imports, no dependencies
  added for something the standard library or an existing dependency already does.
- Comments explain what the code does and why the constraint exists. They do not narrate the change or the review.
- Keep the provider's surface small. There is no second permission engine, no agent harness, no dormant flags.
- Windows is a first-class platform here, not an afterthought: test changes to process handling on both platforms if
  you can, and let CI catch it if you cannot.
- Branches are human-facing (`docs/…`, `feat/…`, `fix/…`), commits are conventional and one concern each.
- A change users can notice gets a `CHANGELOG.md` entry under `[Unreleased]`. Start with what they will see and link the
  issue or pull request. Readers are technical, so give the cause, the affected platforms and versions, and the setting
  names when they help. Function names, test runs and design history go in the commit body, and rules in
  `docs/ARCHITECTURE.md`.

## Releasing

Releases are manual and staged, never automatic. While a release branch is open, pull requests target
`release/<version>`; a change that belongs in the release does not go to `main` first.

1. Cut `release/<version>` from `main` when the version's work starts. Fixes land on it through pull requests that
   pass the same gate as `main`.
2. Bump `version` in `package.json` and add the `CHANGELOG.md` section on the release branch.
3. Open the release pull request `release/<version>` → `main`. Merge it only with both `Verify (...)` checks green.
4. Tag the merge commit on `main` and push the tag:

   ```sh
   git switch main && git pull
   git tag -a v<version> -m "v<version>"
   git push origin v<version>
   ```

   The package version and the tag must agree exactly: `v<version>` is the only tag the workflow accepts.
5. Run the **Publish to npm** workflow (`.github/workflows/publish-npm.yml`) with `tag: v<version>` and
   `publish: false`. That rehearsal verifies the tag against the package version, runs `bun run verify`, packs the
   tarball **once**, reviews its contents, and smokes that exact artifact on Linux and Windows.
6. Attach that run's tarball to a GitHub release for the tag, together with `release-artifact.json`, which records the
   file name, size and SHA-256. You can also build the pair locally (below) and compare the digest.
7. Dispatch the same workflow again with `publish: true` once the rehearsal is clean. It needs the repository variable
   `NPM_PUBLISH_ENABLED` to be exactly `true`, and it only submits the verified tarball to npm Staged Packages. A
   plain version stages under the `latest` dist-tag; a prerelease such as `v0.5.0-rc.1` stages under `next`.
8. A maintainer reviews the staged package on npmjs.com and approves it with 2FA. That step is the only one that
   publishes anything publicly.

Never publish the tarball by hand, and never run `npm publish` for this package: staging plus a maintainer approval is
the supported path. No workflow creates or moves a tag, rewrites `package.json` or backfills a branch.

To check the artifact locally:

```sh
bun run pack:release-package      # writes package-artifacts/<name>-<version>.tgz and release-artifact.json
bun run verify:release-artifact   # proves the recorded tarball is unchanged
bun run verify:package-contents   # reviews the tarball's own file list
bun run smoke:packed-package      # installs the tarball in an empty directory and loads it
```

## License

Contributions are accepted under the MIT license in [LICENSE](LICENSE); [NOTICE](NOTICE) records the upstream
attribution that must be preserved.
