# Dependency maintenance before release

Package preflight runs the dependency maintenance gate after verifying Required
CI for the candidate commit. Publishing reuses that successful preflight and
its prepared artifacts. Preflight also checks the dependency requirements
carried by the release payload. The checks leave manifests, lockfiles and
integrity metadata intact.

Run the same check locally before preparing a release:

```sh
node .release-readiness/scripts/run-consumer-check.mjs --check-dependencies
```

For this repository, use `npm run check:dependencies`. Ordinary policy checks,
PR checks and CI rendering do not contact registries. The online release check
fails when a registry or required tool is unavailable.

Public repositories must track `.github/dependabot.yml`. Generate it from the
tracked package manifests and workspace lockfiles, then run the existing checks:

```sh
node .release-readiness/scripts/run-consumer-check.mjs --render-dependency-updates > .github/dependabot.yml
node .release-readiness/scripts/run-consumer-check.mjs --check-dependency-updates
```

The configuration covers Cargo, GitHub Actions, npm (including pnpm and Yarn),
Swift (including Xcode projects with tracked pins), Gradle, Maven and Bun.
Weekly patch/minor updates are grouped. npm updates refresh the lockfile
without increasing a declared minimum when the new version already fits.
Major updates
remain enabled as separate PRs. Security updates use their own group without
a version-level restriction. Enable Dependabot alerts and security updates in
GitHub settings; a configuration file alone does not enable security updates.
The checker verifies file coverage, not those remote settings. Updates run through
the existing CI and require review; no automatic merge or API migration is implied.
Automatic rebasing is disabled to avoid rerunning every open update on each
push. Refresh a stale update branch before merging. See [GitHub's options](https://docs.github.com/en/code-security/reference/supply-chain-security/dependabot-options-reference).

## Dependency checks outside Cargo

The gate compares every resolved direct and transitive package (both ReallyMe
and third-party) with stable releases in its own channel. It uses the npm
registry for npm packages, Maven Central for Gradle/Maven coordinates, and
public Git tags for Swift packages. The newest compatible release in one channel
can differ from the newest in another. The check compares Swift lock revisions
with the published tags and leaves the declared minimum and the committed
lockfile available for reproducible builds.
Package preflight blocks on stale compatible versions in the target channel
and reports other channels' routine updates for review. The standalone
maintenance command checks freshness across all channels. Both report the
latest stable patch in the next available pre-1.0 minor line and the latest
stable major release for migration review. For example, a lock on `0.5.x` can
require a patch update and report both a `0.6.x` and a `1.0.0` upgrade in the
same run. Advisory findings still block preflight across the repository.

Preflight audits tracked npm lockfiles with npm and checks Gradle locks and
Swift pins through OSV. Gradle queries use the locked Maven coordinates. Swift
queries use the locked Git revision and, for versioned GitHub packages, the
Swift package URL. For standalone Maven, pnpm, Yarn and Bun text lockfiles,
install a reviewed [OSV-Scanner v2](https://google.github.io/osv-scanner/installation/)
binary in the verification job. The gate requires a scan for each tracked
input and blocks on advisory findings or incomplete results. Maven's scanner
resolves from the POM. Inspect profile-specific graphs separately if a build
selects different dependencies by platform or profile. Gradle and Swift
checks cover the configurations and pins recorded in the committed locks.
The release runner sends Maven coordinates, Swift revisions and public package
identifiers to the advisory and registry services used for these checks.

Batch routine lockfile refreshes through the repository's update bot. Enable
Dependabot security alerts and security updates so those PRs can arrive
independently of the routine batch. Dependabot may alert on a Gradle transitive
dependency without being able to generate the update. For Gradle projects
where automated PRs cannot refresh the locks, configure
[Renovate Gradle lockfile maintenance](https://docs.renovatebot.com/modules/manager/gradle/#lock-file-maintenance)
on the trusted build runner. Keep strict dependency verification and review
new artifact checksums or signatures before merging. Resolve Swift pins with
SwiftPM if an updater cannot process the package manifest.

## Rust coverage

The gate discovers every tracked `Cargo.toml` and `Cargo.lock`, including
private crates and separate tooling and fuzz workspaces. It resolves each
workspace with `cargo metadata --locked --all-features`, checks registry
dependencies throughout the resolved graph, and checks direct requirements
for every workspace member. Renamed dependencies use their registry names.
Build, development, optional and target dependencies are included in Cargo's
metadata. Every tracked lockfile must belong to a reviewed workspace.
Python 3.11 or newer parses manifest and lockfile TOML, including entries absent
from Cargo's resolved graph. Active, test-only, target-specific, inactive and
lockfile-only entries retain separate classifications and parent requirements.

The shared runner requires explicit stable caret requirements such as
`^0.8.2` for published crates' normal and build dependencies, including target
tables and third-party crates. ReallyMe dependencies in private and development
tables still use the existing caret rule. The check follows aliases and
workspace inheritance to the owning declaration. Cargo lockfiles keep exact
resolved versions, including the Buffa version used by the protobuf generator.

Declare an exception in `cargoCaretExceptions` in the existing
`.github/dependency-maintenance.json` policy. Specify the exact `path`, `table`
as a list of TOML keys, `dependency` as declared, resolved `package`, and
current `requirement`. Use `null` for an absent version. Include a `reason` and
an `expires` date in `YYYY-MM-DD` form. Changing the declaration invalidates
the exception. Remove it once the dependency uses a caret.

For every workspace it runs `cargo update --dry-run`, `cargo outdated
--workspace --format json`, and `cargo audit --json --file <lockfile>`.
Install cargo-outdated and cargo-audit beforehand, using reviewed exact
versions. Current stable releases are cargo-audit 0.23.0 and cargo-outdated
0.20.0. For example, install them once in the preflight verification job:

```yaml
- name: Install dependency maintenance tools
  uses: taiki-e/install-action@75a7c0f87bd666af3cdb75c5b9e9d03ab6044e6f
  with:
    tool: cargo-audit@0.23.0,cargo-outdated@0.20.0
    fallback: none
```

A missing tool, audit failure, advisory ignore, or changed lockfile
blocks preflight. Version holds cannot waive security findings or yanked
versions. Severity and target filters that hide audit results are rejected.
Unsoundness findings block release; informational maintenance notices are
reported with their advisory IDs for review. GitHub Git dependencies are compared with their repository's highest
stable tag; a deliberately newer or fork-specific commit needs a scoped hold.
Other Git hosts and non-crates.io registries currently block the gate because
their stable-release authority is not implemented.

Cargo's `update --dry-run --verbose` result identifies feasible lockfile
upgrades. If no update is selected but a newer stable release exists on the
locked version's compatible line, the gate reports the blocked update and the
parent requirements that exclude it. A release on a different API line is
reported for review without requiring a migration. A compatible lockfile
update or blocker can use a scoped hold for the reported candidate version.
Keep the tested minimum in the manifest. Repositories that previously enabled
`reallyMeLatestStableDependencies` in their checker can remove that setting
to let the shared gate check the resolved graph without requiring a new floor
for every release.
Inactive and lockfile-only entries remain visible and still undergo audit and
yanked-release checks. Prereleases always require explicit review.
When Cargo reports unpaired additions/removals across parallel API lines, the
gate requires a lockfile refresh rather than guessing version replacements.
A deliberate `cargo-resolution` hold uses the reported lockfile and plan hashes
as `current` and `latest`, with `name: "workspace"`; changing either invalidates
the hold. Audit and yanked-release failures remain blocking.

After changing dependencies, validate every workspace locally with:

```sh
node .release-readiness/scripts/run-consumer-check.mjs --check-dependencies --validate
```

That mode adds `cargo fmt --all --check`, workspace Clippy with all targets and
features and `-D warnings`, and workspace tests with all features for Rust
workspaces, plus native validation for tracked npm (`npm run check` or
`format:check`/`lint`/`typecheck`/`test`), Swift (`swift test`), Gradle
(`./gradlew check`), and Maven (`mvn -B test`) projects. Clippy and tests use
`--locked`. Fix API incompatibilities before submitting the changes; preserve
public APIs and supported language/toolchain versions. Preflight reuses the
existing Required CI result instead of repeating those builds for every
ecosystem. Keep repository-native formatting, linting, testing, conformance and
MSRV checks in CI; the freshness gate does not replace them.

## Release package requirements

Use `^0.5.3` in npm dependencies, optional dependencies and peer dependencies,
and for every `@reallyme/*` dependency even in private packages and
`devDependencies`. ReallyMe dependencies in `Package.swift`, `build.gradle(.kts)`,
and `pom.xml` must likewise use caret-equivalent compatible ranges (`"0.5.3"..<"0.6.0"`
or `from: "1.x.y"` for Swift, `[0.5.3,0.6.0)` for Gradle/Maven) to avoid
cascading updates. Keep third-party development tool pins and application
lockfiles for reproducible builds. The npm advisory check includes development,
optional and peer dependencies.

Pass the staged publication to the shared runner using the release ecosystem:

```sh
node .release-readiness/scripts/run-consumer-check.mjs --check-package-dependencies npm "$PUBLICATION_PATH"
```

Use `crates` for crate archives, `npm` for tarballs, and `maven` for a staged
repository with POMs and its Gradle module metadata. Use `swift Package.swift`
in the publishing checkout after preparing the remote binary manifest, if
applicable. Archive checks compare downstream requirements with the tracked
source declarations. The npm check rejects shrinkwrap and bundled
`node_modules` in library tarballs because they ship a separate dependency
graph. The Swift check evaluates the manifest with SwiftPM and checks that
remote binary targets carry checksums. Version-specific Swift manifests need
separate toolchain verification and are currently rejected by this gate.

Swift and Maven/Gradle ranges must use the same compatibility boundary as a
caret. For stable versions, `"0.5.3"..<"0.6.0"`, `[0.5.3,0.6.0)`, and
`^0.5.3` describe the same interval. Maven can admit prereleases below a
numeric upper bound. Keep prereleases out of the stable consumer's resolution
sources or verify the resolved graph when those sources include prereleases.
For `0.0.3`, the exclusive upper bound is `0.0.4`. For
stable `1.2.3`, it is `2.0.0`. Use a Gradle `strictly` constraint so
conflict resolution cannot cross the upper bound. Validate both the POM and
the module metadata, and avoid Gradle publication mapping that substitutes
locked versions for the declared ranges.

Engine and toolchain ranges, development pins, checksums, verification
metadata and lockfile resolutions serve separate purposes. For a justified
published pin or local resolver override, use `rangeExceptions` in the
dependency policy. Copy `ecosystem`, `manifest`, `section`, `dependency`, and
`requirement` from the finding, then add a concrete `reason` and `expires`
date. Maven uses the publication's `group:artifact` as the manifest
identifier. Opaque requirements and overrides use hashes so the exception
binds the reviewed setting without exposing private configuration. Exceptions
expire and must be removed when the constraint is lifted.

Run minimum-version and refreshed compatible-version consumer tests with the
repository's supported toolchains and build matrix. A source-resolved consumer
can refresh its lockfile through unchanged intermediate releases. Wasm,
XCFrameworks, JNI libraries, native resources and JavaScript bundles embed
their dependency code at build time. Use automated lockfile update PRs to run
their required build and test lanes, then run package preflight and publish a
new version through the existing release workflow. Continue checking artifact
digests, signatures and provenance during promotion.

## CI actions and installed tools

Actions remain pinned to full commit SHAs. The gate compares each action's
repository with its highest stable version tag, including major/minor action
tags, peeled annotated tags and projects without GitHub release records.
At the same version, a full version tag takes precedence over a moving alias. It also
checks exact crates.io versions installed with `cargo install` or the
`cargo-*` tools passed to `taiki-e/install-action`, the standard Cargo tool
version environment variables, `BUFFA_VERSION`, and `BUF_VERSION`.
Versioned tools such as Buf and Cargo Git dependencies use full stable version
tags; major/minor aliases apply only to actions.
Named and unnamed steps are included. Workflows must use explicit block step
mappings; unsupported syntax fails rather than omitting dependency installs.

Cargo Deny installations must select an exact stable version with checksums
and no source fallback, or use an exact locked source installation. The core
does not require one aging cargo-deny version: the release maintenance gate
requires the current registry release, subject to a scoped version hold.
For example, use `cargo-deny@0.21.0` and the current reviewed installer SHA in
the [Rust release guide](rust-release.md).

Newer stable releases still need review: this gate reports changes; it never
substitutes mutable `latest` references into workflows. An action's newest
tag does not establish that its bundled dependencies have no advisories.
Audit those dependencies separately during maintenance and document any
upstream fixes that are not yet available in a stable action release.

## Deliberate version holds

Track `.github/dependency-maintenance.json` alongside the repository-owned
checker. Only individual freshness findings can be overridden:

```json
{
  "schema": 1,
  "exceptions": [
    {
      "kind": "crate",
      "path": "Cargo.lock",
      "name": "example-dependency",
      "current": "1.4.0",
      "latest": "2.0.0",
      "reason": "The public adapter requires a reviewed API migration before this update.",
      "expires": "2026-12-19"
    }
  ]
}
```

Kinds are `crate` for a resolved version or installed Cargo tool, `requirement`
for a member manifest's direct requirement, `action` for an action SHA, and
`action-version` for a versioned tool such as Buf, and `git` for a GitHub source
dependency or tool pinned to a full commit. Use `npm`, `maven` or `swift` for
an individual compatible update in the corresponding channel. Use the owning manifest,
lockfile, or workflow as `path`. A requirement's `current` is Cargo's normalized
requirement, such as `^1.4.0`; an action's `current` is its full pinned SHA.
For `git`, `name` is `owner/repository` and `current` is the full commit.
`latest` names the stable upstream version being deliberately held. For an
Action with only a major/minor release tag, use its advertised full commit SHA
instead; the hold then covers that exact target rather than future alias updates.

Every hold needs a concrete reason and expiry. Expired, duplicate, unused,
untracked-path and malformed holds fail. A newly published upstream version
requires reviewing and renewing the exact hold. There is no blanket skip,
security-advisory suppression, or success fallback for network failures.

Prerelease crates require a hold for each resolved lockfile version and an
exact `=VERSION` requirement with its own hold in each member manifest.
These holds name the latest stable release and cannot waive audits or yanks.
