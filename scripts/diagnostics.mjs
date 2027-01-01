// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

export const POLICY_SCHEMA_VERSION = 2;

export const POLICY_ERROR_CODES = Object.freeze({
  INVALID_ARGUMENT: "INVALID_ARGUMENT",
  INVALID_POLICY_CONFIG: "INVALID_POLICY_CONFIG",
  UNKNOWN_DIAGNOSTIC_RULE: "UNKNOWN_DIAGNOSTIC_RULE",
  INVALID_DIAGNOSTIC_FIELD: "INVALID_DIAGNOSTIC_FIELD",
  INVALID_STAGE: "INVALID_STAGE",
  INVALID_DESCRIPTOR_SET: "INVALID_DESCRIPTOR_SET",
  INVALID_COMPILER_INVENTORY: "INVALID_COMPILER_INVENTORY",
  INVALID_GRAPH_INPUT: "INVALID_GRAPH_INPUT",
  ISOLATED_REGENERATION_UNSAFE: "ISOLATED_REGENERATION_UNSAFE",
});

// Domain-specific error class with closed typed error codes and no raw PII.
export class PolicyError extends Error {
  /** @param {keyof typeof POLICY_ERROR_CODES} code
   * @param {string} message
   * @param {Readonly<Record<string, unknown>> | null} details
   */
  constructor(code, message, details = null) {
    super(message);
    this.name = "PolicyError";
    this.code = Object.hasOwn(POLICY_ERROR_CODES, code) ? code : POLICY_ERROR_CODES.INVALID_ARGUMENT;
    this.details = details === null ? null : Object.freeze({ ...details });
  }
}

export const DIAGNOSTIC_CLASSIFICATIONS = Object.freeze([
  "policy-violation",
  "missing-generator-capability",
  "insufficient-verification-evidence",
]);

export const DIAGNOSTIC_SEVERITIES = Object.freeze(["error", "warning", "note"]);

/** @param {string} category
 * @param {string} severity
 * @param {string} rootCause
 * @param {string} remediation
 * @param {string} summary
 */
const rule = (category, severity, rootCause, remediation, summary) =>
  Object.freeze({ category, severity, rootCause, remediation, summary });

// Stable rule catalog mapping every architectural invariant to an immutable ID,
// category, severity, default root cause, and remediation guidance.
export const RULE_CATALOG = Object.freeze({
  "CONTRACT-001": rule("contract-ownership", "error", "parallel-public-representation", "eliminate-duplicate-contract", "Public symbol duplicates or shadows an authoritative protobuf contract."),
  "CONTRACT-002": rule("contract-ownership", "error", "undeclared-public-api", "generate-interface-from-proto", "Public API declaration has no authoritative protobuf contract or approved platform binding."),
  "CONTRACT-003": rule("contract-ownership", "error", "handwritten-wire-codec", "use-schema-generated-codec", "Handwritten JSON or wire serialization bypasses schema-generated codecs."),
  "CONTRACT-004": rule("contract-ownership", "error", "invalid-native-primitive-mapping", "bind-authoritative-invariant-primitive", "Native primitive mapping is unowned, weakened, or inconsistent with schema invariants."),
  "CONTRACT-005": rule("contract-ownership", "error", "unverified-capability-contract", "declare-and-verify-general-capability", "Architectural capability contract failed structural or security verification."),
  "CONTRACT-006": rule("contract-ownership", "warning", "deprecated-repository-specific-recognizer", "migrate-to-declarative-architecture-contract", "Repository relies on a legacy repository-specific recognizer instead of general capability contracts."),
  "PROVENANCE-001": rule("generated-provenance", "error", "invalid-provenance-manifest", "regenerate-provenance-manifest", "Generated-code provenance manifest is missing, malformed, or violates schema rules."),
  "PROVENANCE-002": rule("generated-provenance", "error", "schema-descriptor-digest-mismatch", "regenerate-from-authoritative-schema", "Provenance schema or descriptor digest does not match tracked protobuf schemas."),
  "PROVENANCE-003": rule("generated-provenance", "error", "generator-identity-or-config-mismatch", "align-generator-version-and-config", "Provenance generator version, executable digest, or configuration digest does not match."),
  "PROVENANCE-004": rule("generated-provenance", "error", "generated-artifact-drift", "regenerate-tracked-artifacts", "Tracked generated artifact digest or symbol inventory differs from verified provenance."),
  "PROVENANCE-005": rule("generated-provenance", "error", "non-reproducible-generation", "fix-isolated-clean-generation", "Independent clean regeneration is missing or failed to reproduce the tracked outputs."),
  "ARCH-001": rule("architecture-boundaries", "error", "forbidden-dependency-direction", "invert-or-remove-upward-dependency", "Component depends on a forbidden architectural layer."),
  "ARCH-002": rule("architecture-boundaries", "error", "dependency-cycle", "break-circular-dependency", "Circular dependency detected in crate, package, or module graph."),
  "ARCH-003": rule("architecture-boundaries", "error", "inappropriate-framework-dependency", "isolate-framework-in-adapter-layer", "Domain, protocol, or contract layer depends on a forbidden framework or runtime crate."),
  "ARCH-004": rule("architecture-complexity", "error", "excessive-dependency-fan-out", "decompose-high-coupling-component", "Component exceeds its allowed dependency fan-out limit."),
  "ARCH-005": rule("architecture-complexity", "error", "excessive-public-surface", "narrow-public-symbol-exports", "Component exceeds its allowed public symbol surface."),
  "ARCH-006": rule("architecture-complexity", "error", "redundant-forwarding-layer", "remove-unnecessary-abstraction-layer", "Module or crate consists primarily of trivial pass-through forwarding wrappers."),
  "ARCH-007": rule("capability-ownership", "error", "competing-capability-implementation", "delegate-to-authoritative-reallyme-owner", "Dependency graph introduces a competing implementation of a centrally owned capability."),
  "SOURCE-001": rule("source-structure", "error", "source-line-ceiling-exceeded", "split-along-cohesive-domain-boundaries", "Source file exceeds the hard 500-line production or 800-line test ceiling."),
  "SOURCE-002": rule("source-structure", "error", "non-verb-implementation-filename", "rename-to-action-verb-module", "Implementation file uses a vague noun-bag name or lacks a domain action verb."),
  "SOURCE-003": rule("source-complexity", "error", "excessive-function-complexity", "extract-focused-domain-operations", "Function exceeds maximum allowed cyclomatic branch complexity or length."),
  "SOURCE-004": rule("source-complexity", "error", "excessive-nesting-depth", "flatten-control-flow-with-early-returns", "Source file exceeds maximum allowed control-flow nesting depth."),
  "SOURCE-005": rule("source-complexity", "error", "excessive-module-fan-out", "reduce-module-imports", "Source file exceeds maximum allowed import fan-out."),
  "SOURCE-006": rule("source-complexity", "error", "excessive-file-responsibilities", "separate-distinct-domain-responsibilities", "Source file declares more distinct responsibilities or public symbols than allowed."),
  "SAFETY-001": rule("panic-safety", "error", "forbidden-panic-shortcut", "return-typed-error-instead-of-panicking", "Production code invokes a forbidden panicking shortcut or generic error throw."),
  "SAFETY-002": rule("panic-safety", "error", "unchecked-indexing-or-slicing", "use-checked-get-or-slice-access", "Production code performs unchecked indexing/slicing or omits indexing_slicing compiler lint."),
  "SAFETY-003": rule("panic-safety", "error", "unchecked-arithmetic-overflow", "enable-overflow-checks-and-checked-arithmetic", "Production arithmetic or release profile lacks overflow-safety guarantees."),
  "SAFETY-004": rule("panic-safety", "error", "unguarded-ffi-panic-boundary", "guard-ffi-entrypoint-against-unwinding", "FFI boundary function lacks panic/unwind isolation."),
  "SAFETY-005": rule("resource-safety", "error", "unbounded-allocation-or-input", "enforce-explicit-finite-resource-bounds", "Parsing, collection, or allocation path lacks bounded limits or fallible reservation."),
  "SAFETY-006": rule("memory-safety", "error", "uncontrolled-sensitive-data-copy", "borrow-or-wrap-with-zeroize-on-drop", "Sensitive data type is cloned or lacks verified zeroization guarantees."),
  "EVIDENCE-001": rule("verification-evidence", "error", "missing-risk-profile-evidence", "add-required-verification-evidence", "Component is missing required verification evidence for its declared risk profile."),
  "EVIDENCE-002": rule("verification-evidence", "error", "unwired-or-stub-verification-artifact", "implement-and-wire-verification-in-ci", "Declared verification artifact is missing, empty, or not unconditionally wired in CI."),
  "EVIDENCE-003": rule("verification-evidence", "error", "insufficient-mutation-testing-evidence", "configure-mutation-testing-gate", "Security-critical component lacks required mutation-testing configuration or kill-rate threshold."),
  "EVIDENCE-004": rule("verification-evidence", "error", "incomplete-source-verification", "provide-parseable-bounded-source", "The source could not be verified within the supported syntax and resource limits."),
  "DEPS-001": rule("dependency-reproducibility", "error", "non-reproducible-live-registry-lookup", "use-recorded-dependency-resolution-in-ci-and-release", "Reproducible CI or release stage attempted an unpinned live registry freshness lookup."),
  "DEPS-002": rule("dependency-reproducibility", "error", "dependency-resolution-snapshot-mismatch", "update-recorded-dependency-resolution-snapshot", "Tracked lockfile or resolved dependency graph diverges from the approved release snapshot."),
  "PACKAGE-001": rule("package-surface", "error", "published-api-contract-drift", "align-published-package-exports-with-contract", "Published package API inventory exposes undeclared symbols or omits contracted symbols."),
  "PACKAGE-002": rule("package-surface", "error", "internal-or-dev-artifact-leakage", "exclude-internal-and-dev-files-from-package", "Packaged release artifact leaks internal, test, or development-only files."),
  "PACKAGE-003": rule("package-surface", "error", "missing-clean-consumer-package-verification", "add-clean-consumer-smoke-test-against-artifact", "Published package lacks clean consumer build and test verification against packaged artifacts."),
  "PERF-001": rule("resource-performance", "error", "performance-baseline-regression", "investigate-and-resolve-performance-regression", "Measured operation exceeds allowed latency, memory, or allocation regression tolerance."),
});

// Keep the policy domain independent of severity and evidence quality.
// In particular a structural error and a missing proof both block release.
/** @param {keyof typeof RULE_CATALOG} id */
function requirement(id) {
  if (id.startsWith("SOURCE-") || id.startsWith("ARCH-") && id !== "ARCH-007") return "maintainability";
  if (id.startsWith("EVIDENCE-")) return "verification";
  if (id.startsWith("PERF-")) return "performance";
  if (id.startsWith("PACKAGE-")) return "packaging";
  return "security";
}

/** @param {unknown} value
 * @returns {value is number}
 */
function positiveInteger(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/** @param {unknown} value
 * @returns {value is keyof typeof RULE_CATALOG}
 */
function knownRule(value) {
  return typeof value === "string" && Object.hasOwn(RULE_CATALOG, value);
}

/** @typedef {Readonly<{file: string, line: number, column: number}>} FindingLocation */

// Summaries can abbreviate their message. Machine-readable reports must
// retain each occurrence, including declarations on the same line.
/** @param {unknown} value @param {number} count @returns {readonly FindingLocation[] | undefined} */
function relatedLocations(value, count) {
  if (value === undefined) return;
  if (!Array.isArray(value) || value.length !== count) {
    throw new PolicyError(POLICY_ERROR_CODES.INVALID_DIAGNOSTIC_FIELD, "invalid diagnostic locations");
  }
  const result = [];
  for (const location of value) {
    if (!location || typeof location !== "object" || Array.isArray(location) ||
        !Object.hasOwn(location, "file") || !Object.hasOwn(location, "line") || !Object.hasOwn(location, "column")) {
      throw new PolicyError(POLICY_ERROR_CODES.INVALID_DIAGNOSTIC_FIELD, "invalid diagnostic location");
    }
    const { file, line, column } = location;
    if (typeof file !== "string" || !file.trim() || !positiveInteger(line) || !positiveInteger(column)) {
      throw new PolicyError(POLICY_ERROR_CODES.INVALID_DIAGNOSTIC_FIELD, "invalid diagnostic coordinates");
    }
    result.push(Object.freeze({ file, line, column }));
  }
  return Object.freeze(result);
}

/** @param {Readonly<Record<string, unknown>>} input */
export function createDiagnostic(input) {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw new PolicyError(POLICY_ERROR_CODES.INVALID_ARGUMENT, "diagnostic input must be an object");
  }
  if (!knownRule(input.rule)) {
    throw new PolicyError(
      POLICY_ERROR_CODES.UNKNOWN_DIAGNOSTIC_RULE,
      "unknown diagnostic rule",
    );
  }
  const spec = RULE_CATALOG[input.rule];
  const severity = input.severity ?? spec.severity;
  if (typeof severity !== "string" || !DIAGNOSTIC_SEVERITIES.includes(severity)) {
    throw new PolicyError(
      POLICY_ERROR_CODES.INVALID_DIAGNOSTIC_FIELD,
      "invalid diagnostic severity",
    );
  }
  const classification = input.classification ?? "policy-violation";
  if (typeof classification !== "string" || !DIAGNOSTIC_CLASSIFICATIONS.includes(classification)) {
    throw new PolicyError(
      POLICY_ERROR_CODES.INVALID_DIAGNOSTIC_FIELD,
      "invalid diagnostic classification",
    );
  }
  const line = positiveInteger(input.line) ? input.line : null;
  const relatedFindings = input.relatedFindings === undefined ? 1 : input.relatedFindings;
  if (!positiveInteger(relatedFindings)) {
    throw new PolicyError(POLICY_ERROR_CODES.INVALID_DIAGNOSTIC_FIELD, "invalid diagnostic count");
  }
  const locations = relatedLocations(input.relatedLocations, relatedFindings);
  return Object.freeze({
    rule: input.rule,
    category: spec.category,
    requirement: requirement(input.rule),
    severity,
    file: typeof input.file === "string" ? input.file : null,
    line,
    symbol: typeof input.symbol === "string" ? input.symbol : null,
    authoritativeSource: typeof input.authoritativeSource === "string" ? input.authoritativeSource : null,
    rootCause: typeof input.rootCause === "string" ? input.rootCause : spec.rootCause,
    classification,
    relatedFindings,
    ...(locations ? { relatedLocations: locations } : {}),
    remediation: typeof input.remediation === "string" ? input.remediation : spec.remediation,
    message: typeof input.message === "string" && input.message.length > 0 ? input.message : spec.summary,
  });
}

/** @typedef {ReturnType<typeof createDiagnostic>} Diagnostic
 * @typedef {Readonly<{file:string, line:number}>} SourceLine
 * @typedef {SourceLine & {declarations: SourceLine[]}} ReExport
 * @typedef {Map<Diagnostic, {file:string, link:ReExport}>} ExportOrigins */

// Only the exact export tokens reported by this scan can participate.
// A line shared by multiple findings is ambiguous after line deduplication.
/** @param {ReadonlyMap<string, readonly string[]>} links @param {ExportOrigins} origins @param {readonly Diagnostic[]} items */
function exportScan(links, origins, items) {
  const start = items.length;
  /** @type {Map<string, Diagnostic>} */
  const reports = new Map();
  const seen = new Set();
  const ambiguous = new Set();
  /** @param {Diagnostic} item @param {number | undefined} offset */
  function record(item, offset) {
    const line = item.file + ":" + item.line;
    if (seen.has(line)) ambiguous.add(line);
    seen.add(line);
    if (offset !== undefined && item.rule === "CONTRACT-002" && item.classification === "policy-violation" &&
        item.symbol === null && item.authoritativeSource === null && item.relatedFindings === 1 &&
        item.message === `${item.file}:${item.line} handwritten public API`) {
      reports.set(item.file + ":" + offset, item);
    }
  }
  /** @param {string} key */
  function reported(key) {
    const item = reports.get(key);
    if (item && !ambiguous.has(item.file + ":" + item.line)) return item;
  }
  function finish() {
    const current = new Set(items.slice(start));
    for (const [key, targets] of links) {
      const item = reported(key);
      const declarations = targets.map(reported);
      const first = declarations[0];
      if (!item?.file || !item.line || !first?.file || item.file === first.file || !current.has(item)) continue;
      // One diagnostic covers the whole list. Never move a partial
      // match or a list spread across multiple source files.
      const hosts = [];
      for (const d of declarations) {
        if (!d?.line || d.file !== first.file || !current.has(d) || d.severity !== item.severity ||
            d.rootCause !== item.rootCause || d.remediation !== item.remediation) break;
        hosts.push({ file: first.file, line: d.line });
      }
      if (hosts.length === targets.length) {
        origins.set(item, { file: first.file, link: { file: item.file, line: item.line, declarations: hosts } });
      }
    }
  }
  return { record, finish };
}

/** @param {readonly Diagnostic[]} diagnostics @param {ExportOrigins} [origins] */
export function groupDiagnosticsByRootCause(diagnostics, origins) {
  /** @type {Map<string, {
   * rule: string, category: string, requirement: string, severity: string, symbol: string | null, authoritativeSource: string | null,
   * rootCause: string, classification: string, remediation: string, relatedFindings: number,
   * locations: Array<{file: string, line: number | null, column?: number}>, reexports?: ReExport[], message: string
   * }>} */
  const groups = new Map();
  // Put host messages and locations first regardless of scan order.
  // Raw diagnostics, failure counts and SARIF never use these links.
  const ordered = origins?.size ? [...diagnostics.filter(item => !origins.has(item)),
    ...diagnostics.filter(item => origins.has(item))] : diagnostics;
  for (const item of ordered) {
    const key = JSON.stringify([
      item.rule,
      item.rootCause,
      item.authoritativeSource,
      item.symbol,
      // A short name can belong to unrelated modules. Only a verified
      // source can connect occurrences in different files.
      item.authoritativeSource?.trim() ? null : origins?.get(item)?.file ?? item.file,
      item.severity,
      item.classification,
      item.remediation,
    ]);
    let group = groups.get(key);
    if (!group) {
      group = {
        rule: item.rule,
        category: item.category,
        requirement: item.requirement,
        severity: item.severity,
        symbol: item.symbol,
        authoritativeSource: item.authoritativeSource,
        rootCause: item.rootCause,
        classification: item.classification,
        remediation: item.remediation,
        relatedFindings: 0,
        locations: [],
        message: item.message,
      };
      groups.set(key, group);
    }
    const origin = origins?.get(item);
    if (origin) (group.reexports ??= []).push(origin.link);
    const total = group.relatedFindings + item.relatedFindings;
    if (!positiveInteger(total)) {
      throw new PolicyError(POLICY_ERROR_CODES.INVALID_DIAGNOSTIC_FIELD, "diagnostic count overflow");
    }
    group.relatedFindings = total;
    if (item.relatedLocations) {
      for (const location of item.relatedLocations) group.locations.push(location);
    } else if (item.file !== null) group.locations.push({ file: item.file, line: item.line });
  }
  return [...groups.values()].sort((a, b) =>
    b.relatedFindings - a.relatedFindings || a.rule.localeCompare(b.rule),
  );
}

export function createDiagnosticCollector({ version = "0.10.1" } = {}) {
  /** @type {Array<ReturnType<typeof createDiagnostic>>} */
  const items = [];
  /** @type {ExportOrigins} */
  const origins = new Map();
  const dedupe = new Set();
  /** @param {Readonly<Record<string, unknown>>} input */
  const add = (input) => {
    const diagnostic = createDiagnostic(input);
    // createDiagnostic fixes the field order, including nested locations.
    // A warning at the same location must never absorb a later error.
    const fingerprint = JSON.stringify(diagnostic);
    if (dedupe.has(fingerprint)) return diagnostic;
    dedupe.add(fingerprint);
    items.push(diagnostic);
    return diagnostic;
  };
  const toJsonReport = () => {
    const rootCauses = groupDiagnosticsByRootCause(items, origins);
    return {
      schema: POLICY_SCHEMA_VERSION,
      tool: "@reallyme/release-readiness",
      version,
      summary: {
        total: items.length,
        errors: items.filter((entry) => entry.severity === "error").length,
        warnings: items.filter((entry) => entry.severity === "warning").length,
        notes: items.filter((entry) => entry.severity === "note").length,
        rootCauses: rootCauses.length,
      },
      rootCauses,
      diagnostics: [...items],
    };
  };
  return {
    add,
    all: () => [...items],
    hasErrors: () => items.some((entry) => entry.severity === "error"),
    /** @param {ReadonlyMap<string, readonly string[]>} links */
    exportScan: links => exportScan(links, origins, items),
    grouped: () => groupDiagnosticsByRootCause(items, origins),
    toJsonReport,
    toSarifReport: () => toSarifReport(items, version),
    formatHuman: () => formatHumanDiagnostics(items, origins),
  };
}

/** @param {ReturnType<typeof createDiagnostic>} item */
function buildSarifResult(item) {
  const level = item.severity === "error" ? "error" : item.severity === "warning" ? "warning" : "note";
  const related = item.relatedLocations?.map(({ file, line, column }, index) => ({
    id: index + 1,
    physicalLocation: { artifactLocation: { uri: file }, region: { startLine: line, startColumn: column } },
  }));
  const result = {
    ruleId: item.rule,
    level,
    ...(related ? { relatedLocations: related } : {}),
    message: { text: item.message },
    properties: {
      category: item.category,
      requirement: item.requirement,
      symbol: item.symbol,
      authoritativeSource: item.authoritativeSource,
      rootCause: item.rootCause,
      classification: item.classification,
      relatedFindings: item.relatedFindings,
      remediation: item.remediation,
    },
  };
  if (item.file !== null) {
    const region = item.line !== null ? { region: { startLine: item.line } } : {};
    return { ...result, locations: [{ physicalLocation: { artifactLocation: { uri: item.file }, ...region } }] };
  }
  return result;
}

/** @param {ReadonlyArray<ReturnType<typeof createDiagnostic>>} diagnostics */
export function toSarifReport(diagnostics, version = "0.10.1") {
  const usedRules = [...new Set(diagnostics.map((item) => item.rule))].sort();
  const rules = usedRules.map((id) => ({
    id,
    shortDescription: { text: RULE_CATALOG[id].summary },
    properties: {
      category: RULE_CATALOG[id].category,
      requirement: requirement(id),
      defaultRootCause: RULE_CATALOG[id].rootCause,
      remediation: RULE_CATALOG[id].remediation,
    },
  }));
  return {
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    version: "2.1.0",
    runs: [{ tool: { driver: { name: "@reallyme/release-readiness", version, rules } }, results: diagnostics.map(buildSarifResult) }],
  };
}

/** @param {readonly Diagnostic[]} diagnostics @param {ExportOrigins} [origins] */
export function formatHumanDiagnostics(diagnostics, origins) {
  if (diagnostics.length === 0) return "No architectural diagnostics reported.";
  const lines = [];
  for (const group of groupDiagnosticsByRootCause(diagnostics, origins)) {
    lines.push(`[${group.rule}] (${group.severity}/${group.category}) requirement=${group.requirement} rootCause=${group.rootCause} findings=${group.relatedFindings}`);
    lines.push(`  message: ${group.message}`);
    if (group.symbol !== null) lines.push(`  symbol: ${group.symbol}`);
    if (group.authoritativeSource !== null) lines.push(`  authoritativeSource: ${group.authoritativeSource}`);
    lines.push(`  classification: ${group.classification} | remediation: ${group.remediation}`);
    for (const loc of group.locations.slice(0, 5)) {
      const position = loc.line === null ? "" : ":" + loc.line + (loc.column ? ":" + loc.column : "");
      lines.push(`  at ${loc.file}${position}`);
    }
    if (group.reexports) lines.push(`  Includes ${group.reexports.length} direct re-export(s). Review the original declarations once.`);
    if (group.locations.length > 5) {
      lines.push(`  ... and ${group.locations.length - 5} more location(s)`);
    }
  }
  return lines.join("\n");
}
