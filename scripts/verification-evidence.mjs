// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { hasRequiredRunStep } from "./core-workflow-steps.mjs";
import { scrubRustCommentsAndStrings, scrubJavaScriptCommentsAndStrings, scrubCommentsForAssertion } from "./core-scrub.mjs";

// Risk-based correctness verification profiles.
// Enforces evidence of specific correctness and security properties
// (fuzzing, authoritative vectors, negative cases, real bridges, formal proofs,
// and mutation testing) rather than merely checking that a test command exists.

export const VERIFICATION_PROFILES = Object.freeze({
  "pure-data-contract": Object.freeze(["generation", "compatibility", "round-trip"]),
  "parser-decoder": Object.freeze(["fuzzing", "malformed-inputs", "canonicalization"]),
  "cryptographic-operation": Object.freeze(["authoritative-vectors", "negative-cases"]),
  "security-policy": Object.freeze(["decision-properties", "rejection-tests"]),
  "ffi-interface": Object.freeze(["real-bridge-tests", "ownership-verification"]),
  "cross-language-sdk": Object.freeze(["shared-success-conformance", "shared-failure-conformance"]),
  "critical-state-machine": Object.freeze(["invariant-verification", "transition-verification"]),
  "security-critical-invariant": Object.freeze(["formal-verification", "negative-cases"]),
});

// Structural markers that prove an evidence artifact is substantive, not an empty stub.
const EVIDENCE_MARKERS = Object.freeze({
  generation: /(?:buf\s+generate|protoc|provenance|snapshot)/iu,
  compatibility: /\bbuf\s+breaking\b/u,
  "round-trip": /(?:round[_-]?trip|encode.*decode|decode.*encode|assert_eq|assert\.deepEqual)/iu,
  fuzzing: /\bfuzz_target!\s*\(/u,
  "malformed-inputs": /(?:malformed|invalid|reject|Err\(|assert\.throws|should_panic|expect_err)/iu,
  canonicalization: /(?:canonical|deterministic|duplicate|jcs|rfc[_-]?8785|rfc[_-]?8949)/iu,
  "authoritative-vectors": /(?:vector|wycheproof|rfc|nist|cavp|fixture|expected)/iu,
  "negative-cases": /(?:invalid|reject|tamper|corrupt|forged|expired|Err\(|throws|assert\.rejects)/iu,
  "decision-properties": /(?:allow|deny|decision|policy|proptest|quickcheck|forall)/iu,
  "rejection-tests": /(?:reject|deny|forbid|Err\(|throws)/iu,
  "real-bridge-tests": /(?:ffi|jni|wasm|xcframework|dylib|cdylib|bridge|symbol)/iu,
  "ownership-verification": /(?:zeroize|drop|wipe|free|deallocate|ownership|leak|valgrind|miri|asan)/iu,
  "shared-success-conformance": /(?:conformance|vector|fixture|success)/iu,
  "shared-failure-conformance": /(?:error|failure|reason|branch|reject)/iu,
  "invariant-verification": /(?:invariant|proptest|kani::|assert|property)/iu,
  "transition-verification": /(?:transition|state|step|next_state|machine)/iu,
  "formal-verification": /(?:#\[kani::proof\]|theorem\s+|lemma\s+|INVARIANT|SPECIFICATION)/u,
});

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function evidenceSource(path, text) {
  if (path.endsWith(".rs")) return scrubRustCommentsAndStrings(text);
  if (/\.[cm]?[jt]sx?$/u.test(path)) return scrubJavaScriptCommentsAndStrings(text);
  return scrubCommentsForAssertion(path, text);
}

function verifyEvidenceArtifact(componentName, evidence, { trackedFiles, readText, add }) {
  const { kind, paths = [], workflow = null, step = null, run = null } = evidence;
  if (!Array.isArray(paths) || paths.length === 0) {
    add({
      rule: "EVIDENCE-002",
      symbol: componentName,
      classification: "insufficient-verification-evidence",
      message: `component ${componentName} evidence "${kind}" must reference at least one tracked artifact path`,
    });
    return;
  }
  const marker = EVIDENCE_MARKERS[kind];
  let matchedSubstantive = false;
  for (const artifactPath of paths) {
    if (typeof artifactPath !== "string" || !trackedFiles.has(artifactPath)) {
      add({
        rule: "EVIDENCE-002",
        file: typeof artifactPath === "string" ? artifactPath : null,
        symbol: componentName,
        classification: "insufficient-verification-evidence",
        message: `component ${componentName} evidence "${kind}" path ${String(artifactPath)} is not tracked`,
      });
      continue;
    }
    const content = readText(artifactPath);
    const executable = evidenceSource(artifactPath, content);
    if (executable.trim().length === 0) {
      add({
        rule: "EVIDENCE-002",
        file: artifactPath,
        symbol: componentName,
        classification: "insufficient-verification-evidence",
        message: `component ${componentName} evidence "${kind}" artifact ${artifactPath} is empty`,
      });
      continue;
    }
    if (marker?.test(executable) && !(kind === "fuzzing" && /fuzz_target!\s*\(\s*\|[^|]*\|\s*\{\s*\}/u.test(executable))) {
      matchedSubstantive = true;
    }
  }
  if (!matchedSubstantive) {
    add({
      rule: "EVIDENCE-002",
      file: paths[0],
      symbol: componentName,
      classification: "insufficient-verification-evidence",
      message: `component ${componentName} evidence "${kind}" artifacts lack substantive ${kind} verification markers`,
    });
  }
  if (workflow !== null && (!trackedFiles.has(workflow) || !step ||
      !hasRequiredRunStep(workflow, readText(workflow), step, run))) {
    add({
      rule: "EVIDENCE-002", file: workflow, symbol: componentName,
      classification: "insufficient-verification-evidence",
      message: "evidence requires an unconditional workflow step executing the declared command",
    });
  }
}

function mutationInvocation(tool, command) {
  if (typeof command !== "string") return false;
  return tool === "cargo-mutants" ? /^cargo mutants(?: |$)/u.test(command) :
    /^(?:npx )?stryker run(?: |$)/u.test(command);
}

function verifyMutationTesting(componentName, mutationTesting, { trackedFiles, readText, add }) {
  if (!isPlainObject(mutationTesting)) {
    add({
      rule: "EVIDENCE-003",
      symbol: componentName,
      classification: "insufficient-verification-evidence",
      message: `component ${componentName} mutationTesting configuration must be an object`,
    });
    return;
  }
  const { tool, workflow, command, minimumKillRate = 80, targetPaths = [] } = mutationTesting;
  if (!["cargo-mutants", "stryker"].includes(tool)) {
    add({
      rule: "EVIDENCE-003",
      symbol: componentName,
      classification: "insufficient-verification-evidence",
      message: `component ${componentName} mutationTesting tool must be cargo-mutants or stryker`,
    });
  }
  if (!Number.isFinite(minimumKillRate) || minimumKillRate < 50 || minimumKillRate > 100) {
    add({
      rule: "EVIDENCE-003",
      symbol: componentName,
      classification: "insufficient-verification-evidence",
      message: `component ${componentName} mutationTesting minimumKillRate must be between 50 and 100`,
    });
  }
  if (!Array.isArray(targetPaths) || targetPaths.length === 0 ||
      targetPaths.some((p) => typeof p !== "string" || !trackedFiles.has(p))) {
    add({
      rule: "EVIDENCE-003",
      symbol: componentName,
      classification: "insufficient-verification-evidence",
      message: `component ${componentName} mutationTesting requires tracked targetPaths`,
    });
  }
  if (typeof workflow !== "string" || !trackedFiles.has(workflow)) {
    add({
      rule: "EVIDENCE-003",
      file: typeof workflow === "string" ? workflow : null,
      symbol: componentName,
      classification: "insufficient-verification-evidence",
      message: `component ${componentName} mutationTesting workflow ${String(workflow)} is not tracked`,
    });
  } else if (!mutationInvocation(tool, command) || !hasRequiredRunStep(workflow, readText(workflow), null, command, true)) {
    add({
      rule: "EVIDENCE-003",
      file: workflow,
      symbol: componentName,
      classification: "insufficient-verification-evidence",
      message: `mutationTesting workflow ${workflow} does not invoke "${command}"`,
    });
  }
}

// Verify that every declared component satisfies all correctness evidence required
// by its risk profile (and optional mutation testing gate).
export function verifyVerificationEvidencePolicy({
  components = [],
  trackedFiles,
  readText,
  collector = null,
}) {
  const diagnostics = [];
  const add = (entry) => {
    diagnostics.push(entry);
    collector?.add(entry);
  };

  if (!Array.isArray(components) || components.length === 0) {
    add({
      rule: "EVIDENCE-001",
      classification: "insufficient-verification-evidence",
      message: "verification evidence policy requires at least one declared component",
    });
    return { ok: false, diagnostics };
  }

  const seenNames = new Set();
  for (const [index, component] of components.entries()) {
    if (!isPlainObject(component) || typeof component.name !== "string" || component.name.length === 0) {
      add({
        rule: "EVIDENCE-001",
        classification: "insufficient-verification-evidence",
        message: `components[${index}] requires a non-empty name`,
      });
      continue;
    }
    if (seenNames.has(component.name)) {
      add({
        rule: "EVIDENCE-001",
        symbol: component.name,
        message: `duplicate verification component declaration: ${component.name}`,
      });
      continue;
    }
    seenNames.add(component.name);
    const requiredKinds = VERIFICATION_PROFILES[component.profile];
    if (!Object.hasOwn(VERIFICATION_PROFILES, component.profile)) {
      add({
        rule: "EVIDENCE-001",
        symbol: component.name,
        message: `component ${component.name} has unknown risk profile "${String(component.profile)}"`,
      });
      continue;
    }
    const provided = Array.isArray(component.evidence) ? component.evidence : [];
    const byKind = new Map();
    for (const item of provided) {
      if (isPlainObject(item) && typeof item.kind === "string") {
        byKind.set(item.kind, item);
      }
    }
    for (const required of requiredKinds) {
      if (!byKind.has(required)) {
        add({
          rule: "EVIDENCE-001",
          symbol: component.name,
          classification: "insufficient-verification-evidence",
          message: `component ${component.name} (${component.profile}) is missing required "${required}" verification evidence`,
        });
      } else {
        verifyEvidenceArtifact(component.name, byKind.get(required), { trackedFiles, readText, add });
      }
    }
    if (component.mutationTesting !== undefined) {
      verifyMutationTesting(component.name, component.mutationTesting, { trackedFiles, readText, add });
    }
  }
  return { ok: diagnostics.length === 0, diagnostics };
}
