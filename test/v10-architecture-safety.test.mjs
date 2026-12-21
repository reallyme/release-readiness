// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";

import { createReleaseReadinessContext, RELEASE_READINESS_VERSION } from "../core.mjs";

import {
  buildCargoDependencyGraph,
  detectDependencyCycles,
  measureForwardingLayer,
  verifyArchitectureGraph,
} from "../scripts/architecture-graph.mjs";
import { verifyCapabilityOwnership } from "../scripts/capability-ownership.mjs";
import { verifyNativePrimitiveMappings } from "../scripts/contract-primitives.mjs";
import {
  createDependencyResolutionSnapshot,
  resolveEnforcementStage,
  stageAllowsLiveRegistryLookup,
  verifyDependencyResolutionSnapshot,
} from "../scripts/dependency-stages.mjs";
import {
  buildEcosystemDifferentialReport,
  formatEcosystemDifferentialSummary,
} from "../scripts/ecosystem-regression.mjs";
import { verifyPublishedPackagePolicy } from "../scripts/package-verification.mjs";
import { verifyPanicSafetyPolicy } from "../scripts/panic-safety.mjs";
import { verifyResourceGuaranteesPolicy } from "../scripts/resource-guarantees.mjs";
import { verifySelfCompliance } from "../scripts/self-compliance.mjs";
import {
  checkSourceComplexityLimits,
  checkVerbBasedFilename,
  validateComplexityOptions,
  validateVerbNamingOptions,
} from "../scripts/source-complexity.mjs";
import { verifyVerificationEvidencePolicy } from "../scripts/verification-evidence.mjs";

test("architecture graph rejects layer violations, cycles, forbidden frameworks, fan-out, and forwarding layers", () => {
  const metadata = {
    workspace_members: ["proto-id", "domain-id", "adapter-id"],
    packages: [
      { id: "proto-id", name: "ssi-proto", dependencies: [{ name: "ssi-domain", kind: null }] },
      { id: "domain-id", name: "ssi-domain", dependencies: [{ name: "axum", kind: null }, { name: "ssi-proto", kind: null }] },
      { id: "adapter-id", name: "ssi-adapter", dependencies: [{ name: "ssi-domain", kind: null }] },
    ],
  };
  const graph = buildCargoDependencyGraph(metadata);
  assert.equal(detectDependencyCycles(graph.workspaceDeps).length, 1);

  const result = verifyArchitectureGraph({
    graph,
    componentLayers: {
      "ssi-proto": "proto",
      "ssi-domain": "domain",
      "ssi-adapter": "runtime-adapter",
    },
    forbiddenFrameworksByLayer: { domain: ["axum", "tokio"] },
    maxFanOut: 1,
    maxPublicSymbolsByComponent: 5,
    publicSymbolCounts: { "ssi-domain": 9 },
    forwardingChecks: [
      {
        file: "crates/adapter/src/forward.rs",
        sourceText: `
          pub fn a(x: u8) -> u8 { inner::a(x) }
          pub fn b(x: u8) -> u8 { inner::b(x) }
          pub fn c(x: u8) -> u8 { inner::c(x) }
          pub fn d(x: u8) -> u8 { inner::d(x) }
        `,
      },
    ],
  });
  assert.equal(result.ok, false);
  const rules = new Set(result.diagnostics.map((d) => d.rule));
  assert.ok(rules.has("ARCH-001"));
  assert.ok(rules.has("ARCH-002"));
  assert.ok(rules.has("ARCH-003"));
  assert.ok(rules.has("ARCH-004"));
  assert.ok(rules.has("ARCH-005"));
  assert.ok(rules.has("ARCH-006"));
  assert.equal(measureForwardingLayer("pub fn f() { inner::f() }").ratio, 1);
});

test("capability ownership catches competing direct and transitive Cargo and npm implementations", () => {
  const metadata = {
    workspace_members: ["ssi-id"],
    packages: [
      { id: "ssi-id", name: "reallyme-ssi", dependencies: [] },
      { id: "helper-id", name: "some-helper", dependencies: [] },
      { id: "ring-id", name: "ring", dependencies: [] },
      { id: "crypto-id", name: "reallyme-crypto", dependencies: [] },
      { id: "sha2-id", name: "sha2", dependencies: [] },
    ],
    resolve: {
      nodes: [
        { id: "ssi-id", deps: [{ pkg: "helper-id", dep_kinds: [] }, { pkg: "crypto-id", dep_kinds: [] }] },
        { id: "helper-id", deps: [{ pkg: "ring-id", dep_kinds: [] }] },
        { id: "crypto-id", deps: [{ pkg: "sha2-id", dep_kinds: [] }] },
        { id: "ring-id", deps: [] },
        { id: "sha2-id", deps: [] },
      ],
    },
  };
  // `sha2` enters ONLY through authoritative `reallyme-crypto` (allowed),
  // whereas `ring` enters through `some-helper` (forbidden competing crypto)!
  const result = verifyCapabilityOwnership({
    ownedCapabilities: ["identity-protocol"],
    cargoMetadata: metadata,
    npmPackageJson: { name: "@reallyme/ssi", dependencies: { jose: "^5.0.0" } },
  });
  assert.equal(result.ok, false);
  assert.equal(result.diagnostics.length, 2);
  assert.ok(result.diagnostics.some((d) => d.symbol === "ring"));
  assert.ok(result.diagnostics.some((d) => d.symbol === "jose"));
  assert.ok(!result.diagnostics.some((d) => d.symbol === "sha2"));

  // Scoped, non-expired approved boundary allows an explicit exception.
  const scoped = verifyCapabilityOwnership({
    ownedCapabilities: ["identity-protocol"],
    cargoMetadata: metadata,
    approvedBoundaries: [
      {
        capability: "cryptographic-primitives",
        dependency: "ring",
        ownerBoundary: "some-helper",
        justification: "Required solely by rustls TLS transport until crypto provider hook lands.",
        expires: "2099-01-01",
      },
    ],
    todayIso: "2026-12-20",
  });
  assert.equal(scoped.ok, true);
});

test("verb-based naming and structural complexity enforce action verbs and reject noun-bags", () => {
  assert.equal(checkVerbBasedFilename("crates/ssi/src/verify_credential.rs"), null);
  assert.equal(checkVerbBasedFilename("packages/ts/src/createPresentation.ts"), null);
  assert.equal(checkVerbBasedFilename("crates/ssi/src/lib.rs", { isFacade: true }), null);
  assert.equal(checkVerbBasedFilename("crates/ssi/src/error.rs"), null);
  assert.equal(checkVerbBasedFilename("crates/ssi/tests/helpers.rs", { isTest: true }), null);

  const nounBag = checkVerbBasedFilename("crates/ssi/src/utils.rs");
  assert.equal(nounBag?.rule, "SOURCE-002");
  const nounModule = checkVerbBasedFilename("crates/ssi/src/credential_bag.rs");
  assert.equal(nounModule?.rule, "SOURCE-002");

  const complexRust = `
    use a::A;
    use b::B;
    use c::C;
    pub fn evaluate(x: u8) -> u8 {
      if x == 1 {
        if x == 2 {
          if x == 3 {
            if x == 4 { return 1; }
          }
        }
      }
      if x == 5 || x == 6 && x == 7 { return 2; }
      0
    }
  `;
  const complexity = checkSourceComplexityLimits("crates/ssi/src/evaluate.rs", complexRust, "rust", {
    maxFunctionComplexity: 5,
    maxNestingDepth: 3,
    maxImports: 2,
  });
  assert.equal(complexity.diagnostics.length, 3);
  assert.deepEqual(
    complexity.diagnostics.map((d) => d.rule),
    ["SOURCE-003", "SOURCE-004", "SOURCE-005"],
  );
});

test("panic-safety verification enforces Clippy lints, overflow checks, indexing, FFI guards, and fuzz targets", () => {
  const badFiles = new Map([
    ["Cargo.toml", "[workspace.lints.clippy]\nunwrap_used = \"deny\"\n[profile.release]\nopt-level = 3\n"],
    [
      "crates/ffi/src/parse.rs",
      `#[no_mangle]
pub extern "C" fn ssi_parse(ptr: *const u8, len: usize) -> i32 {
  let slice = [0u8; 4];
  let first = slice[len];
  let buf: Vec<u8> = Vec::with_capacity(len);
  (first as i32) + (buf.len() as i32)
}`,
    ],
    ["fuzz/fuzz_targets/parse.rs", "fn main() {}\n"],
  ]);
  const bad = verifyPanicSafetyPolicy({
    trustBoundaryFiles: ["crates/ffi/src/parse.rs"],
    fuzzTargets: [{ path: "fuzz/fuzz_targets/parse.rs" }],
    trackedFiles: new Set(badFiles.keys()),
    readText: (p) => badFiles.get(p),
  });
  assert.equal(bad.ok, false);
  const rules = new Set(bad.diagnostics.map((d) => d.rule));
  assert.ok(rules.has("SAFETY-001"));
  assert.ok(rules.has("SAFETY-002"));
  assert.ok(rules.has("SAFETY-003"));
  assert.ok(rules.has("SAFETY-004"));
  assert.ok(rules.has("SAFETY-005"));
  assert.ok(rules.has("EVIDENCE-002"));

  const goodFiles = new Map([
    [
      "Cargo.toml",
      `[workspace.lints.clippy]
unwrap_used = "deny"
expect_used = "deny"
panic = "deny"
indexing_slicing = "deny"
[profile.release]
overflow-checks = true
`,
    ],
    [
      "crates/ffi/src/parse.rs",
      `#[no_mangle]
pub extern "C" fn ssi_parse(len: usize) -> i32 {
  std::panic::catch_unwind(|| {
    let slice = [0u8; 4];
    let _ = slice.get(len);
    let mut buf: Vec<u8> = Vec::with_capacity(64);
    buf.len() as i32
  }).unwrap_or(-1)
}`,
    ],
    ["fuzz/fuzz_targets/parse.rs", "fuzz_target!(|data: &[u8]| { let _ = data; });\n"],
  ]);
  const good = verifyPanicSafetyPolicy({
    trustBoundaryFiles: ["crates/ffi/src/parse.rs"],
    fuzzTargets: [{ path: "fuzz/fuzz_targets/parse.rs" }],
    trackedFiles: new Set(goodFiles.keys()),
    readText: (p) => goodFiles.get(p),
  });
  assert.equal(good.ok, true, JSON.stringify(good.diagnostics));
});

test("resource guarantees check finite bounds, sensitive clones, and benchmark regressions", () => {
  const files = new Map([
    ["crates/ssi/src/limits.rs", "pub const MAX_DOC_BYTES: usize = 65_536;\npub const BAD_LIMIT: usize = usize::MAX;\n"],
    ["crates/ssi/src/key.rs", "#[derive(Clone)]\npub struct SigningKey([u8; 32]);\n"],
    ["crates/ssi/src/sign.rs", "fn sign(signing_key: &SigningKey) { let _ = signing_key.clone(); }\n"],
    [
      "benchmarks/baseline.json",
      JSON.stringify({ schema: 1, operations: { verify_vc: { baselineNs: 1000, maxRegressionPct: 10, maxAllocations: 4 } } }),
    ],
  ]);
  const result = verifyResourceGuaranteesPolicy({
    bounds: [
      { path: "crates/ssi/src/limits.rs", constant: "MAX_DOC_BYTES", maxAllowedValue: 131_072 },
      { path: "crates/ssi/src/limits.rs", constant: "BAD_LIMIT" },
    ],
    sensitiveTypes: [{ name: "SigningKey", path: "crates/ssi/src/key.rs" }],
    sourceFiles: ["crates/ssi/src/sign.rs"],
    performanceBaselinePath: "benchmarks/baseline.json",
    measuredPerformance: { verify_vc: { measuredNs: 1300, allocations: 7 } },
    trackedFiles: new Set(files.keys()),
    readText: (p) => files.get(p),
  });
  assert.equal(result.ok, false);
  assert.ok(result.diagnostics.some((d) => d.rule === "SAFETY-005"));
  assert.ok(result.diagnostics.some((d) => d.rule === "SAFETY-006"));
  assert.ok(result.diagnostics.some((d) => d.rule === "PERF-001"));
});

test("verification evidence profiles require substantive artifacts and mutation testing", () => {
  const files = new Map([
    ["fuzz/fuzz_targets/decode.rs", "fuzz_target!(|data: &[u8]| { let _ = decode(data); });\n"],
    ["tests/malformed.rs", "fn rejects_malformed_input() { assert!(decode(b\"bad\").is_err()); }\n"],
    ["tests/canonical.rs", "fn enforces_canonical_rfc8785() { assert_eq!(canonicalize(INPUT), EXPECTED); }\n"],
    [".github/workflows/ci.yml", "jobs:\n  mutation:\n    steps:\n      - name: Run mutants\n        run: cargo mutants --minimum-test-timeout 30\n"],
    ["crates/ssi/src/verify.rs", "pub fn verify() {}\n"],
  ]);
  const ok = verifyVerificationEvidencePolicy({
    components: [
      {
        name: "ssi-decoder",
        profile: "parser-decoder",
        evidence: [
          { kind: "fuzzing", paths: ["fuzz/fuzz_targets/decode.rs"] },
          { kind: "malformed-inputs", paths: ["tests/malformed.rs"] },
          { kind: "canonicalization", paths: ["tests/canonical.rs"] },
        ],
        mutationTesting: {
          tool: "cargo-mutants",
          workflow: ".github/workflows/ci.yml",
          command: "cargo mutants",
          minimumKillRate: 85,
          targetPaths: ["crates/ssi/src/verify.rs"],
        },
      },
    ],
    trackedFiles: new Set(files.keys()),
    readText: (p) => files.get(p),
  });
  assert.equal(ok.ok, true, JSON.stringify(ok.diagnostics));

  const missing = verifyVerificationEvidencePolicy({
    components: [{ name: "ssi-decoder", profile: "parser-decoder", evidence: [] }],
    trackedFiles: new Set(files.keys()),
    readText: (p) => files.get(p),
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.diagnostics.length, 3);
});

test("dependency stages block live lookups in CI/release and verify recorded resolution snapshots", () => {
  assert.equal(resolveEnforcementStage("release"), "release");
  assert.equal(stageAllowsLiveRegistryLookup("ci"), false);
  assert.equal(stageAllowsLiveRegistryLookup("release"), false);
  assert.equal(stageAllowsLiveRegistryLookup("scheduled-freshness"), true);

  const files = new Map([["Cargo.lock", "version = 4\nname = \"reallyme-crypto\"\n"]]);
  const snapshot = createDependencyResolutionSnapshot({
    lockfiles: ["Cargo.lock"],
    approvedVersions: { "reallyme-crypto": "0.4.2" },
    readText: (p) => files.get(p),
  });
  files.set(".github/dependency-resolution.json", JSON.stringify(snapshot));

  const verified = verifyDependencyResolutionSnapshot({
    stage: "release",
    observedVersions: { "reallyme-crypto": "0.4.2" },
    trackedFiles: new Set(files.keys()),
    readText: (p) => files.get(p),
  });
  assert.equal(verified.ok, true);

  const drifted = verifyDependencyResolutionSnapshot({
    stage: "release",
    observedVersions: { "reallyme-crypto": "0.4.3" },
    trackedFiles: new Set(files.keys()),
    readText: (p) => files.get(p),
  });
  assert.equal(drifted.ok, false);
  assert.equal(drifted.diagnostics[0].rule, "DEPS-002");
});

test("published package verification checks API inventory, artifact leakage, and clean consumer tests", () => {
  const files = new Map([
    [".github/workflows/release.yml", "- name: Clean consumer smoke\n  run: npm run test:consumer-pack\n"],
    ["smoke/package.json", "{}\n"],
  ]);
  const bad = verifyPublishedPackagePolicy({
    packages: [
      {
        name: "@reallyme/ssi",
        publishedSymbols: ["VerifyRequest", "__internalSecretHelper"],
        generatedContractSymbols: ["VerifyRequest", "VerifyResponse"],
        requiredContractSymbols: ["VerifyRequest", "VerifyResponse"],
        packagedFiles: ["package.json", "dist/index.js", ".github/workflows/ci.yml", "AGENTS.md"],
        requiredFiles: ["package.json", "LICENSE-MIT"],
        cleanConsumer: {
          workflow: ".github/workflows/release.yml",
          step: "Clean consumer smoke",
          command: "npm run test:consumer-pack",
          consumerProjectPath: "smoke/package.json",
        },
      },
    ],
    trackedFiles: new Set(files.keys()),
    readText: (p) => files.get(p),
  });
  assert.equal(bad.ok, false);
  assert.ok(bad.diagnostics.some((d) => d.rule === "PACKAGE-001"));
  assert.ok(bad.diagnostics.some((d) => d.rule === "PACKAGE-002"));
});

test("ecosystem differential regression classifies new rules, false-positive fixes, and corpus coverage", () => {
  const report = buildEcosystemDifferentialReport({
    baselineVersion: "0.9.24",
    candidateVersion: "0.10.0",
    baselineRuleCatalog: ["CONTRACT-001", "SOURCE-001"],
    ruleMetadata: { "CONTRACT-001": { removedClassification: "corrected-false-positive" } },
    repositories: [
      {
        name: "ssi",
        baselineDiagnostics: [
          { rule: "CONTRACT-001", file: "crates/ssi/src/retry.rs", line: 3, symbol: "RetryPolicy", rootCause: "parallel-public-representation" },
        ],
        candidateDiagnostics: [
          { rule: "PROVENANCE-001", file: "gen/provenance.json", line: 1, category: "generated-provenance", rootCause: "invalid-provenance-manifest" },
          { rule: "ARCH-007", file: "Cargo.toml", line: 1, symbol: "ring", rootCause: "competing-capability-implementation" },
        ],
      },
    ],
  });
  assert.equal(report.corpusComplete, false);
  assert.equal(report.totals.addedTotal, 2);
  assert.equal(report.totals.removedTotal, 1);
  assert.equal(report.totals.byClassification["corrected-false-positive"], 1);
  assert.equal(report.totals.byClassification["changed-evidence-requirement"], 1);
  assert.equal(report.totals.byClassification["new-rule"], 1);
  assert.match(formatEcosystemDifferentialSummary(report), /0\.9\.24 -> 0\.10\.0/u);
});

test("self-compliance checks JavaScript declarations and throw expressions in their syntax context", () => {
  const inspect = (text, complexity) => verifySelfCompliance({
    trackedFiles: new Set(["scripts/example.mjs"]), readText: () => text, complexity,
  }).diagnostics;
  assert.deepEqual(inspect('const literal = `throw Error("bad"); export * from "./module.mjs"`;'), []);
  assert.deepEqual(inspect('function run() { throw new PolicyError("CODE"); }'), []);
  for (const value of ['("message")', 'new (TypeError)("bad")', 'Error("bad")', 'new globalThis["Error"]()', '`bad ${value}`']) {
    assert.deepEqual(inspect("function run() { throw " + value + "; }").map(d => d.rule), ["SAFETY-001"]);
  }
  assert.deepEqual(inspect('const x = 1; export /* comment */ * from "./other.mjs";').map(d => d.rule), ["ARCH-005"]);
  const declarations = "export class One {}\nclass Two {}\nexport function read() {\n  return 1;\n}";
  assert.deepEqual(inspect(declarations, { maxFunctionLines: 3, maxPublicSymbols: 2, maxResponsibilities: 2 }), []);
  assert.deepEqual(inspect(declarations, { maxFunctionLines: 2, maxPublicSymbols: 1, maxResponsibilities: 1 })
    .map(d => d.rule).sort(), ["SOURCE-003", "SOURCE-006", "SOURCE-006"]);
});

test("source complexity checks long conditions and validates policy options without inherited settings", () => {
  const source = "fn read() { if " + " ".repeat(500) + "valid { if nested { run(); } } }";
  const result = checkSourceComplexityLimits("src/read.rs", source, "rust", { maxNestingDepth: 1 });
  assert.deepEqual(result.diagnostics.map(d => d.rule), ["SOURCE-004"]);
  for (const invalid of [Object.create({ maxImports: 4 }), { maxImports: "1" }, { maxImports: 1.5 }]) {
    assert.throws(() => validateComplexityOptions(invalid, "Rust"), { code: "INVALID_POLICY_CONFIG" });
  }
  for (const invalid of [Object.create({ exemptStems: ["misc"] }), { extraVerbs: [" "] }, { exemptStems: Array(2) }]) {
    assert.throws(() => validateVerbNamingOptions(invalid, "Rust"), { code: "INVALID_POLICY_CONFIG" });
  }
  const policy = { extraVerbs: ["render"] };
  const checked = validateVerbNamingOptions(policy, "Rust");
  policy.extraVerbs.push("anything");
  assert.deepEqual(checked.extraVerbs, ["render"]);
});

test("self-compliance enforces 500/800 limits, rejects circular imports, and protects foundation layers", () => {
  const files = new Map([
    ["scripts/diagnostics.mjs", 'import { x } from "./a.mjs";\nexport const d = x;\n'],
    ["scripts/a.mjs", 'import { b } from "./b.mjs";\nexport const a = b;\n'],
    ["scripts/b.mjs", 'import { a } from "./a.mjs";\nexport const b = a;\n'],
    ["scripts/huge.mjs", "export const x = 1;\n".repeat(505)],
  ]);
  const result = verifySelfCompliance({
    trackedFiles: new Set(files.keys()),
    readText: (p) => files.get(p),
  });
  assert.equal(result.ok, false);
  const rules = new Set(result.diagnostics.map((d) => d.rule));
  assert.ok(rules.has("SOURCE-001"));
  assert.ok(rules.has("ARCH-001"));
  assert.ok(rules.has("ARCH-002"));
});

test("self-compliance counts every supported source language and mixed line endings", () => {
  const files = new Map([
    ["scripts/storage.rs", "a\r".repeat(501)],
    ["scripts/view.tsx", "//\r\n".repeat(501)],
    ["tools/verify.py", "#\n".repeat(501)],
    ["test/helper.mjs", "//\n".repeat(501)],
    ["test/renamed.test.mjs", "//\n".repeat(500) + "export function run() {}\n"],
    ["test/pretend.test.mjs", "//\n".repeat(500) + "test('name', () => {});\n"],
    ["test/large.test.mjs", "//\n".repeat(800) + 'import test from "node:test"; test("case", () => {});\n'],
    ["test/within.test.mjs", "//\n".repeat(799) + 'import { test } from "node:test"; test("case", () => {});\n'],
  ]);
  const result = verifySelfCompliance({ trackedFiles: new Set(files.keys()), readText: p => files.get(p) });
  assert.deepEqual(new Set(result.diagnostics.filter(d => d.rule === "SOURCE-001").map(d => d.file)),
    new Set([...files.keys()].filter(path => path !== "test/within.test.mjs")));
});

test("core context enforces v0.10.0 version, offline CI/release stage separation, and verb-based naming", (t) => {
  assert.equal(RELEASE_READINESS_VERSION, "0.10.0");
  const root = mkdtempSync(join(tmpdir(), "reallyme-v10-core-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "scripts"), { recursive: true });
  mkdirSync(join(root, "crates/demo/src"), { recursive: true });
  writeFileSync(join(root, "crates/demo/src/lib.rs"), "pub mod utils;\n");
  writeFileSync(join(root, "crates/demo/src/utils.rs"), "pub fn run() {}\n");

  const runCheck = (scriptBody) =>
    spawnSync(process.execPath, ["--input-type=module", "-e", scriptBody], {
      cwd: root,
      encoding: "utf8",
    });

  const coreUrl = pathToFileURL(new URL("../core.mjs", import.meta.url).pathname).href;
  const scriptUrl = pathToFileURL(join(root, "scripts/check.mjs")).href;

  // 1. Reproducible release stage rejects live cargo search lookup without recorded latestStableVersions.
  const liveLookupBlocked = runCheck(`
    import { createReleaseReadinessContext } from ${JSON.stringify(coreUrl)};
    const ctx = createReleaseReadinessContext({ scriptUrl: ${JSON.stringify(scriptUrl)} });
    ctx.assertCargoMetadataDocument(
      { packages: [{ name: "demo", version: "0.1.0", publish: false, dependencies: [{ name: "reallyme-crypto", req: "^0.4.0", source: "registry+https://github.com/rust-lang/crates.io-index" }] }] },
      { stage: "release", reallyMeLatestStableDependencies: true }
    );
  `);
  assert.equal(liveLookupBlocked.status, 1);
  assert.match(liveLookupBlocked.stderr, /DEPS-001/u);

  // 2. Recorded latestStableVersions passes deterministically in release stage.
  const recordedAllowed = runCheck(`
    import { createReleaseReadinessContext } from ${JSON.stringify(coreUrl)};
    const ctx = createReleaseReadinessContext({ scriptUrl: ${JSON.stringify(scriptUrl)} });
    ctx.assertCargoMetadataDocument(
      { packages: [{ name: "demo", version: "0.1.0", publish: false, dependencies: [{ name: "reallyme-crypto", req: "^0.4.2", source: "registry+https://github.com/rust-lang/crates.io-index" }] }] },
      { stage: "release", reallyMeLatestStableDependencies: true, latestStableVersions: { "reallyme-crypto": "0.4.2" } }
    );
  `);
  assert.equal(recordedAllowed.status, 0, recordedAllowed.stderr);

  // 3. Context exposes all v0.10.0 policy methods and diagnosticCollector.
  const ctx = createReleaseReadinessContext({ scriptUrl });
  for (const method of [
    "diagnosticCollector",
    "assertGeneratedProvenancePolicy",
    "assertSemanticContractPolicy",
    "assertNativePrimitiveMappingsPolicy",
    "assertArchitectureCapabilitiesPolicy",
    "assertArchitectureGraphPolicy",
    "assertCapabilityOwnershipPolicy",
    "assertPanicSafetyPolicy",
    "assertResourceGuaranteesPolicy",
    "assertVerificationEvidencePolicy",
    "assertDependencyResolutionPolicy",
    "assertPublishedPackagePolicy",
    "assertSelfCompliancePolicy",
    "buildEcosystemDifferentialReport",
  ]) {
    assert.ok(ctx[method] !== undefined, `missing v0.10.0 context export: ${method}`);
  }

  // 4. Unknown keys in v0.10.0 policy configs fail closed (no silent typos).
  const unknownKey = runCheck(`
    import { createReleaseReadinessContext } from ${JSON.stringify(coreUrl)};
    const ctx = createReleaseReadinessContext({ scriptUrl: ${JSON.stringify(scriptUrl)} });
    ctx.assertPanicSafetyPolicy({ unknownTypoKey: true });
  `);
  assert.equal(unknownKey.status, 1);
  assert.match(unknownKey.stderr, /unknown key "unknownTypoKey"/u);
});

test("adversarial checks reject TOML/YAML/source comment spoofing, dynamic vec!/resize, and generic Error throws in self-compliance", () => {
  // Commented-out Clippy lints and dynamic vec!/resize allocations must fail panic-safety.
  const files = new Map([
    [
      "Cargo.toml",
      `[workspace.lints.clippy]
# unwrap_used = "deny"
# expect_used = "deny"
# panic = "deny"
# indexing_slicing = "deny"
[profile.release]
# overflow-checks = true
`,
    ],
    [
      "crates/ffi/src/alloc.rs",
      `fn parse(n: usize, data: &[u8]) {
  let _ = vec![0u8; n];
  let mut v = Vec::new();
  v.resize(n, 0);
  let _ = data.as_ref()[0];
}`,
    ],
  ]);
  const panicRes = verifyPanicSafetyPolicy({
    trustBoundaryFiles: ["crates/ffi/src/alloc.rs"],
    trackedFiles: new Set(files.keys()),
    readText: (p) => files.get(p),
  });
  assert.equal(panicRes.ok, false);
  assert.ok(panicRes.diagnostics.some((d) => d.rule === "SAFETY-002"));
  assert.ok(panicRes.diagnostics.some((d) => d.rule === "SAFETY-003"));
  assert.ok(panicRes.diagnostics.filter((d) => d.rule === "SAFETY-005").length >= 2);

  // Commented-out workflow steps and `if: false` bypasses must fail verification-evidence & package checks.
  const wfFiles = new Map([
    [".github/workflows/ci.yml", "jobs:\n  test:\n    if: false\n    steps:\n      # run: npm run test:consumer-pack\n      - name: Clean consumer smoke\n        run: npm run test:consumer-pack\n"],
  ]);
  const pkgRes = verifyPublishedPackagePolicy({
    packages: [{
      name: "@reallyme/ssi",
      cleanConsumer: {
        workflow: ".github/workflows/ci.yml",
        step: "Clean consumer smoke",
        command: "npm run test:consumer-pack",
      },
    }],
    trackedFiles: new Set(wfFiles.keys()),
    readText: (p) => wfFiles.get(p),
  });
  assert.equal(pkgRes.ok, false);
  assert.match(pkgRes.diagnostics[0].message, /if: false/u);

  // Self-compliance rejects generic `throw new Error(...)` in new v0.10.0 modules.
  const selfRes = verifySelfCompliance({
    trackedFiles: new Set(["scripts/new-module.mjs"]),
    readText: () => 'export function failBad() { throw new Error("generic"); }\n',
  });
  assert.equal(selfRes.ok, false);
  assert.equal(selfRes.diagnostics[0].rule, "SAFETY-001");
});

test("panic-safety indexing detector ignores Rust slice types like &'a [u8] and &mut [u8] while still catching real indexing", () => {
  const safeSliceTypes = new Map([
    [
      "Cargo.toml",
      `[workspace.lints.clippy]
unwrap_used = "deny"
expect_used = "deny"
panic = "deny"
indexing_slicing = "deny"
[profile.release]
overflow-checks = true
`,
    ],
    [
      "crates/ssi/src/verify.rs",
      `pub fn verify<'a, T>(
  input: &'a [u8],
  mutable: &mut [u8],
  lifetime_mut: &'a mut [u8],
  static_slice: &'static [u8],
  anon_slice: &'_ [u8],
  generic_slice: &'a [T],
  raw_const: *const [u8],
  raw_mut: *mut [u8],
  nested: &'a [&'a str],
) -> Option<&'a [u8]> {
  let [first, _rest @ ..] = [0u8, 1u8];
  let _ = (mutable, lifetime_mut, static_slice, anon_slice, generic_slice, raw_const, raw_mut, nested, first);
  input.get(0..4)
}
`,
    ],
  ]);
  const safeResult = verifyPanicSafetyPolicy({
    trustBoundaryFiles: ["crates/ssi/src/verify.rs"],
    trackedFiles: new Set(safeSliceTypes.keys()),
    readText: (p) => safeSliceTypes.get(p),
  });
  assert.equal(safeResult.ok, true, JSON.stringify(safeResult.diagnostics));

  const unsafeIndexing = new Map(safeSliceTypes);
  unsafeIndexing.set(
    "crates/ssi/src/verify.rs",
    `pub fn slice_bad<'a>(input: &'a [u8], mutable: &mut [u8], n: usize) -> u8 {
  let _ = &input[..n];
  mutable[0]
}
`,
  );
  const unsafeResult = verifyPanicSafetyPolicy({
    trustBoundaryFiles: ["crates/ssi/src/verify.rs"],
    trackedFiles: new Set(unsafeIndexing.keys()),
    readText: (p) => unsafeIndexing.get(p),
  });
  assert.equal(unsafeResult.ok, false);
  const safety002 = unsafeResult.diagnostics.filter((d) => d.rule === "SAFETY-002");
  assert.equal(safety002.length, 2);
  assert.equal(safety002[0].symbol, "input");
  assert.equal(safety002[1].symbol, "mutable");
});

test("v0.10.0 policies preserve legitimate COSE, Codec, Crypto, and JOSE idioms from v0.9.18..v0.9.24", () => {
  // 1. JOSE safe try_reserve_exact + resize idiom and Rust 2024 #[unsafe(no_mangle)] FFI guard pass panic-safety.
  const joseFiles = new Map([
    [
      "Cargo.toml",
      '[workspace.lints.clippy]\nunwrap_used = "deny"\nexpect_used = "deny"\npanic = "deny"\nindexing_slicing = "deny"\n[profile.release]\noverflow-checks = true\n',
    ],
    [
      "crates/jose/src/encode_measured.rs",
      `fn encode_measured(measured: usize) -> Result<Vec<u8>, ()> {
  let mut bytes = Vec::new();
  bytes.try_reserve_exact(measured).map_err(|_| ())?;
  bytes.resize(measured, 0);
  Ok(bytes)
}
#[unsafe(no_mangle)]
pub extern "C" fn jose_ffi_exec() -> i32 {
  with_ffi_guard(|| 0)
}`,
    ],
  ]);
  const panicOk = verifyPanicSafetyPolicy({
    trustBoundaryFiles: ["crates/jose/src/encode_measured.rs"],
    trackedFiles: new Set(joseFiles.keys()),
    readText: (p) => joseFiles.get(p),
  });
  assert.equal(panicOk.ok, true, JSON.stringify(panicOk.diagnostics));

  // 2. Resource guarantees evaluate `64 * 1024`, accept Buffa zeroize_option & TS fill(0), and reject Swift COW inout property wipe.
  const resFiles = new Map([
    ["crates/cose/src/limits.rs", "pub const MAX_COSE_BYTES: usize = 64 * 1024;\n"],
    ["crates/proto/src/opt.rs", "pub struct OptHandle { pub h: Option<u64> }\nfn clear(v: &mut OptHandle) { zeroize_option(&mut v.h); }\n"],
    ["packages/swift/Sources/Wipe.swift", "struct SecretHolder { var data: Data }\nfunc wipe(h: inout SecretHolder) { clearOwned(&h.data) }\n"],
  ]);
  const resCheck = verifyResourceGuaranteesPolicy({
    bounds: [{ path: "crates/cose/src/limits.rs", constant: "MAX_COSE_BYTES", maxAllowedValue: 32_768 }],
    sensitiveTypes: [
      { name: "OptHandle", path: "crates/proto/src/opt.rs" },
      { name: "SecretHolder", path: "packages/swift/Sources/Wipe.swift" },
    ],
    trackedFiles: new Set(resFiles.keys()),
    readText: (p) => resFiles.get(p),
  });
  assert.equal(resCheck.ok, false);
  assert.ok(resCheck.diagnostics.some((d) => d.rule === "SAFETY-005" && d.symbol === "MAX_COSE_BYTES"));
  assert.ok(resCheck.diagnostics.some((d) => d.rule === "SAFETY-006" && d.symbol === "SecretHolder"));
  assert.ok(!resCheck.diagnostics.some((d) => d.symbol === "OptHandle"));

  // 3. Guarded Zeroizing<[u8; 32]> primitive satisfies fixed-length:32 + guarded-secret.
  const primFiles = new Map([
    ["proto/key.proto", 'syntax = "proto3";\nmessage Key { bytes k = 1 [(reallyme.fixed_length) = 32]; }\n'],
    ["crates/crypto/src/secret_key.rs", "pub struct SecretKey32(Zeroizing<[u8; 32]>);\n"],
  ]);
  const primOk = verifyNativePrimitiveMappings({
    mappings: [{
      protoMessage: "Key",
      protoField: "k",
      nativeType: "reallyme_crypto::SecretKey32",
      ownerCrate: "reallyme-crypto",
      invariant: "fixed-length:32",
      guarded: true,
      sourcePath: "crates/crypto/src/secret_key.rs",
    }],
    protoFiles: ["proto/key.proto"],
    trackedFiles: new Set(primFiles.keys()),
    readText: (p) => primFiles.get(p),
  });
  assert.equal(primOk.ok, true, JSON.stringify(primOk.diagnostics));

  // 4. Capability ownership allows base64 transitively through reallyme-buffa while rejecting upstream buffa-codegen.
  const capMeta = {
    workspace_members: ["ssi-id"],
    packages: [
      { id: "ssi-id", name: "reallyme-ssi", dependencies: [] },
      { id: "buffa-id", name: "reallyme-buffa", dependencies: [] },
      { id: "b64-id", name: "base64", dependencies: [] },
      { id: "up-id", name: "buffa-codegen", dependencies: [] },
    ],
    resolve: {
      nodes: [
        { id: "ssi-id", deps: [{ pkg: "buffa-id", dep_kinds: [] }, { pkg: "up-id", dep_kinds: [] }] },
        { id: "buffa-id", deps: [{ pkg: "b64-id", dep_kinds: [] }] },
        { id: "b64-id", deps: [] },
        { id: "up-id", deps: [] },
      ],
    },
  };
  const capRes = verifyCapabilityOwnership({ ownedCapabilities: ["identity-protocol"], cargoMetadata: capMeta });
  assert.equal(capRes.ok, false);
  assert.equal(capRes.diagnostics.length, 1);
  assert.equal(capRes.diagnostics[0].symbol, "buffa-codegen");
});
