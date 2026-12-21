// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { parseCargoDocuments } from "./cargo-manifests.mjs";
import { scrubRustCommentsAndStrings } from "./core-scrub.mjs";

// Meaningful panic-safety verification across production trust boundaries:
// compiler lints, unchecked indexing/slicing, overflow checks, FFI unwind
// isolation, unbounded allocations, and fuzz/proof evidence linkage.

export const REQUIRED_PANIC_SAFETY_CLIPPY_LINTS = Object.freeze([
  "unwrap_used",
  "expect_used",
  "panic",
  "indexing_slicing",
]);

export const RECOMMENDED_ARITHMETIC_LINTS = Object.freeze([
  "arithmetic_side_effects",
]);

/** @typedef {Readonly<Record<string, unknown>>} Metadata
 * @typedef {Readonly<{add: (entry: Metadata) => unknown}>} Collector
 * @typedef {Readonly<{cargoTomlPath?: string, requireArithmeticLint?: boolean,
 * requireOverflowChecks?: boolean, collector?: Collector | null}>} Options
 */

/** @param {unknown} value @returns {value is Metadata} */
function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Verify Cargo.toml declares panic-safety Clippy lints and release overflow-checks.
/** @param {Options & {cargoTomlText: string, requiredClippyLints?: ReadonlyArray<string>}} input */
export function verifyCargoPanicSafetyConfig({
  cargoTomlPath = "Cargo.toml",
  cargoTomlText,
  requireOverflowChecks = true,
  requiredClippyLints = REQUIRED_PANIC_SAFETY_CLIPPY_LINTS,
  requireArithmeticLint = false,
  collector = null,
}) {
  /** @type {Metadata[]} */
  const diagnostics = [];
  /** @param {string} rule @param {string} message */
  const report = (rule, message) => {
    const entry = { rule, file: cargoTomlPath, message };
    diagnostics.push(entry);
    collector?.add(entry);
  };

  const manifest = parseCargoDocuments([cargoTomlText])?.[0];
  const clippy = cargoTable(manifest, "workspace", "lints", "clippy");
  const lints = [...requiredClippyLints, ...(requireArithmeticLint ? RECOMMENDED_ARITHMETIC_LINTS : [])];
  for (const lint of lints) {
    const setting = clippy?.[lint];
    const level = isPlainObject(setting) ? setting.level : setting;
    if (level !== "deny" && level !== "forbid") {
      const rule = lint === "indexing_slicing"
        ? "SAFETY-002"
        : lint === "arithmetic_side_effects"
          ? "SAFETY-003"
          : "SAFETY-001";
      report(rule, `${cargoTomlPath} must set workspace Clippy lint ${lint} = "deny"`);
    }
  }

  if (requireOverflowChecks && !overflowChecksEnabled(cargoTable(manifest, "profile", "release"))) {
    report("SAFETY-003", `${cargoTomlPath} must enable overflow checks throughout the release profile`);
  }
  return { ok: diagnostics.length === 0, diagnostics };
}

const RUST_NON_INDEX_KEYWORDS = Object.freeze(new Set([
  "as", "async", "box", "break", "const", "continue", "dyn", "else", "enum",
  "extern", "fn", "for", "if", "impl", "in", "let", "loop", "match", "mod",
  "move", "mut", "pub", "ref", "return", "static", "struct", "trait", "type",
  "unsafe", "use", "where", "while", "yield",
]));

/** @param {Metadata | undefined} root @param {string[]} keys */
function cargoTable(root, ...keys) {
  let table = root;
  for (const key of keys) {
    const child = table?.[key];
    if (!isPlainObject(child)) return undefined;
    table = child;
  }
  return table;
}

/** @param {Metadata | undefined} release */
function overflowChecksEnabled(release) {
  if (release?.["overflow-checks"] !== true) return false;
  const overrides = release.package;
  if (overrides === undefined) return true;
  return isPlainObject(overrides) && Object.values(overrides).every(config =>
    isPlainObject(config) && (!Object.hasOwn(config, "overflow-checks") || config["overflow-checks"] === true));
}

/** @param {string} before @param {string} target */
function isRustNonIndexBracket(before, target) {
  if (RUST_NON_INDEX_KEYWORDS.has(target)) return true;
  // The type inside brackets cannot distinguish a slice type from an
  // index expression. Only skip a lifetime, attribute, or macro prefix.
  return before.endsWith("'") || /#\s*!?\s*$/u.test(before);
}

// Detect unchecked indexing/slicing (`data[i]`, `&buf[a..b]`) in scrubbed production Rust code
// while ignoring attributes `#[...]`, slice types (`&[T]`, `&'a [u8]`, `&mut [u8]`, `*const [u8]`),
// array types `[u8; 32]`, slice patterns, and array literals.
/** @param {string} filePath @param {string} scrubbedSource */
export function detectRustUncheckedIndexing(filePath, scrubbedSource) {
  const findings = [];
  const indexPattern = /(?:\b([A-Za-z_]\w*)|[)\]?])\s*\[(?!\s*\])/gu;
  let cursor = 0;
  let line = 1;
  for (const match of scrubbedSource.matchAll(indexPattern)) {
    const target = match[1] ?? "expression";
    const before = scrubbedSource.slice(Math.max(0, match.index - 32), match.index);
    if (isRustNonIndexBracket(before, target)) continue;
    line += scrubbedSource.slice(cursor, match.index).split("\n").length - 1;
    cursor = match.index;
    findings.push({
      rule: "SAFETY-002",
      file: filePath,
      line,
      symbol: target,
      message: `${filePath}:${line} performs unchecked indexing/slicing on ${target}; use .get(...) with explicit error handling`,
    });
  }
  return findings;
}

// Only the closure is protected. A call following its closing parenthesis,
// a second argument, or a fallible post-conversion runs outside the guard.
/** @param {string} body @param {number} open */
function guardEnd(body, open) {
  const stack = [")"];
  const pairs = new Map([["(", ")"], ["{", "}"], ["[", "]"]]);
  for (let i = open + 1; i < body.length; i++) {
    const ch = body.charAt(i);
    const expected = pairs.get(ch);
    if (expected) stack.push(expected);
    else if (ch === ")" || ch === "]" || ch === "}") {
      if (ch !== stack.pop()) return null;
      if (!stack.length) return i + 1;
    } else if (ch === "," && stack.length === 1 && !/^\s*\)/u.test(body.slice(i + 1))) {
      return null;
    }
  }
  return null;
}

const SAFE_FFI_FALLBACK = "(?:-?\\d+|false|true|(?:(?:std|core)::ptr::)?null(?:_mut)?\\s*\\(\\s*\\)|(?:\\w+::)*[A-Z_][A-Z_0-9]*)";
const SAFE_MATCH_TAIL = new RegExp(
  `^\\{\\s*Ok\\(\\s*(\\w+)\\s*\\)\\s*=>\\s*\\1\\s*,\\s*Err\\(\\s*_\\s*\\)\\s*=>\\s*${SAFE_FFI_FALLBACK}\\s*,?\\s*\\}\\s*;?$`,
  "u",
);
const SAFE_CALL_TAIL = new RegExp(
  `^(?:\\.\\s*(?:(?:code|ok|unwrap_or_default)\\s*\\(\\s*\\)|unwrap_or\\s*\\(\\s*${SAFE_FFI_FALLBACK}\\s*\\))\\s*)?;?$`,
  "u",
);

/** @param {string} body */
function guardCoversBody(body) {
  const prefix = /^\s*(?:(?:return|let\s+_\s*=)\s+)?(?:(match)\s+)?(?:\w+::)*(?:catch_unwind|ffi_boundary|ffi_guard|guard_ffi|with_ffi_guard|abort_on_panic)\s*\(/u.exec(body);
  if (!prefix) return false;
  const start = prefix[0].length;
  const closure = /^\s*(?:((?:\w+::)*AssertUnwindSafe\s*\()\s*)?(?:move\s*)?\|\s*\|/u.exec(body.slice(start));
  if (!closure) return false;
  const end = guardEnd(body, start - 1);
  if (end === null) return false;
  if (closure[1]) {
    const inner = guardEnd(body, body.indexOf("(", start));
    if (inner === null || !/^\s*,?\s*$/u.test(body.slice(inner, end - 1))) return false;
  }
  const tail = body.slice(end).trim();
  if (prefix[1]) return SAFE_MATCH_TAIL.test(tail);
  return SAFE_CALL_TAIL.test(tail);
}

// Verify FFI entrypoints (`extern "C"` / `#[no_mangle]` / `#[unsafe(no_mangle)]` / `export_name`)
// isolate panics via `catch_unwind` or explicit panic-free boundary wrappers.
/** @param {string} filePath @param {string} scrubbedSource */
export function detectUnguardedFfiBoundaries(filePath, scrubbedSource) {
  const findings = [];
  // scrubRustCommentsAndStrings blanks out the ABI string literal (e.g. `"C"` -> `   `),
  // so match `extern` with an optional scrubbed/literal ABI token before `fn`.
  const ffiFnPattern =
    /(?:#\[(?:unsafe\s*\(\s*)?(?:no_mangle|export_name\s*=\s*[^\]]+)\)?\]\s*)*(?:pub(?:\([^)]*\))?\s+)?(?:unsafe\s+)?extern\s+(?:"[^"]*"\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)[^{;]*\{/gu;
  for (const match of scrubbedSource.matchAll(ffiFnPattern)) {
    const fnName = match[1];
    const bodyStart = match.index + match[0].length;
    let depth = 1;
    let cursor = bodyStart;
    while (cursor < scrubbedSource.length && depth > 0) {
      if (scrubbedSource[cursor] === "{") depth += 1;
      else if (scrubbedSource[cursor] === "}") depth -= 1;
      cursor += 1;
    }
    const body = scrubbedSource.slice(bodyStart, Math.max(bodyStart, cursor - 1));
    if (depth !== 0 || !guardCoversBody(body)) {
      const line = scrubbedSource.slice(0, match.index).split("\n").length;
      findings.push({
        rule: "SAFETY-004",
        file: filePath,
        line,
        symbol: fnName,
        message: `${filePath}:${line} FFI boundary function ${fnName} lacks panic/unwind isolation (e.g. catch_unwind)`,
      });
    }
  }
  return findings;
}

/** @param {string} prefix @param {string | undefined} buffer @param {string} length */
function hasPrecedingTryReserve(prefix, buffer, length) {
  if (!buffer || !/^[A-Za-z_]\w*(?:\.len\(\))?$/u.test(length)) return false;
  // Require propagation of the fallible reservation on the same local and
  // length. A different branch or intervening reassignment invalidates it.
  const reservation = /(?:^|[;{}])\s*([a-z_]\w*)\s*\.try_reserve(?:_exact)?\s*\(\s*(\w+(?:\.len\(\))?)\s*\)\s*(?:\.map_err\s*\([^;{}]*\)\s*)?\?\s*;\s*$/u.exec(prefix);
  return reservation !== null && reservation[1] === buffer && reservation[2] === length;
}

/** @param {string} expr */
function isBoundedExpr(expr) {
  return /^(?:\d[\d_]*|(?:MAX|LIMIT)_[A-Z0-9_]+)$/u.test(expr) ||
    /^\w+\.min\(\s*(?:\d[\d_]*|(?:MAX|LIMIT)_[A-Z0-9_]+)\s*\)$/u.test(expr);
}

/** @param {string} filePath @param {string} scrubbedSource */
export function detectUnboundedRustAllocations(filePath, scrubbedSource) {
  const findings = [];
  /** @type {ReadonlyArray<readonly [RegExp, string]>} */
  const allocations = [
    [/\b(?:Vec|String)::with_capacity\s*\(\s*(\w+\.min\([^)]*\)|[^);]+)\s*\)/gu, "with_capacity"],
    [/\bvec!\s*\[[^;\]]+;\s*([^\]]+)\]/gu, "vec!"],
    [/(?:\b([a-z_]\w*)\s*)?\.resize\s*\(\s*([^,;]+),/gu, "resize"],
  ];
  for (const [pattern, operation] of allocations) {
    for (const match of scrubbedSource.matchAll(pattern)) {
      const length = match.at(-1)?.trim() ?? "";
      if (isBoundedExpr(length)) continue;
      if (operation === "resize" &&
          hasPrecedingTryReserve(scrubbedSource.slice(Math.max(0, match.index - 2048), match.index), match[1], length)) continue;
      const line = scrubbedSource.slice(0, match.index).split("\n").length;
      findings.push({
        rule: "SAFETY-005",
        file: filePath,
        line,
        message: `${filePath}:${line} uses ${operation} without an explicit bound or matching fallible reservation`,
      });
    }
  }
  return findings;
}

// Run full panic-safety verification over Rust trust boundaries, Cargo lint config,
// and declared fuzz/formal verification evidence.
/** @param {Options & Readonly<{trustBoundaryFiles?: ReadonlyArray<string>,
 * fuzzTargets?: ReadonlyArray<unknown>, forbidUncheckedIndexing?: boolean, requireFfiPanicGuards?: boolean,
 * forbidUnboundedAllocations?: boolean, trackedFiles: ReadonlySet<string>, readText: (path: string) => string}>} input
 */
export function verifyPanicSafetyPolicy({
  cargoTomlPath = "Cargo.toml",
  trustBoundaryFiles = [],
  fuzzTargets = [],
  requireOverflowChecks = true,
  requireArithmeticLint = false,
  forbidUncheckedIndexing = true,
  requireFfiPanicGuards = true,
  forbidUnboundedAllocations = true,
  trackedFiles,
  readText,
  collector = null,
}) {
  /** @type {Metadata[]} */
  const diagnostics = [];
  /** @param {Metadata} entry */
  const add = (entry) => {
    diagnostics.push(entry);
    collector?.add(entry);
  };

  if (trackedFiles.has(cargoTomlPath)) {
    const configResult = verifyCargoPanicSafetyConfig({
      cargoTomlPath,
      cargoTomlText: readText(cargoTomlPath),
      requireOverflowChecks,
      requireArithmeticLint,
    });
    for (const entry of configResult.diagnostics) add(entry);
  } else {
    add({ rule: "SAFETY-001", file: cargoTomlPath, message: "missing tracked panic-safety configuration" });
  }

  for (const filePath of trustBoundaryFiles) {
    if (!trackedFiles.has(filePath)) {
      add({
        rule: "SAFETY-001",
        file: filePath,
        message: `declared panic-safety trust boundary file ${filePath} is not tracked`,
      });
      continue;
    }
    const scrubbed = scrubRustCommentsAndStrings(readText(filePath));
    if (forbidUncheckedIndexing) {
      for (const entry of detectRustUncheckedIndexing(filePath, scrubbed)) add(entry);
    }
    if (requireFfiPanicGuards) {
      for (const entry of detectUnguardedFfiBoundaries(filePath, scrubbed)) add(entry);
    }
    if (forbidUnboundedAllocations) {
      for (const entry of detectUnboundedRustAllocations(filePath, scrubbed)) add(entry);
    }
  }

  for (const target of fuzzTargets) {
    const path = isPlainObject(target) && typeof target.path === "string" ? target.path : null;
    if (!path || !trackedFiles.has(path)) {
      add({
        rule: "EVIDENCE-002",
        file: path,
        classification: "insufficient-verification-evidence",
        message: "panic-safety fuzz target is missing or untracked",
      });
      continue;
    }
    const source = scrubRustCommentsAndStrings(readText(path));
    if (!/\bfuzz_target!\s*\(/u.test(source)) {
      add({
        rule: "EVIDENCE-002",
        file: path,
        classification: "insufficient-verification-evidence",
        message: `panic-safety fuzz target ${path} does not define a fuzz_target! harness`,
      });
    }
  }

  return { ok: diagnostics.length === 0, diagnostics };
}
