// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { scrubCommentsForAssertion, scrubRustCommentsAndStrings } from "./core-scrub.mjs";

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

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Verify Cargo.toml declares panic-safety Clippy lints and release overflow-checks.
export function verifyCargoPanicSafetyConfig({
  cargoTomlPath = "Cargo.toml",
  cargoTomlText,
  requireOverflowChecks = true,
  requiredClippyLints = REQUIRED_PANIC_SAFETY_CLIPPY_LINTS,
  requireArithmeticLint = false,
  collector = null,
}) {
  const diagnostics = [];
  const report = (rule, message) => {
    const entry = { rule, file: cargoTomlPath, message };
    diagnostics.push(entry);
    collector?.add(entry);
  };

  const scrubbedToml = scrubCommentsForAssertion(cargoTomlPath, cargoTomlText);
  const clippy = cargoSection(scrubbedToml, "workspace.lints.clippy");
  const lints = [...requiredClippyLints, ...(requireArithmeticLint ? RECOMMENDED_ARITHMETIC_LINTS : [])];
  for (const lint of lints) {
    const denied = new RegExp(
      `(?:^|\\n)[ \\t]*${lint}[ \\t]*=[ \\t]*(?:"(?:deny|forbid)"|\\{[^\\n}]*level[ \\t]*=[ \\t]*"(?:deny|forbid)"[^\\n}]*\\})`,
      "u",
    ).test(clippy);
    if (!denied) {
      const rule = lint === "indexing_slicing"
        ? "SAFETY-002"
        : lint === "arithmetic_side_effects"
          ? "SAFETY-003"
          : "SAFETY-001";
      report(rule, `${cargoTomlPath} must set workspace Clippy lint ${lint} = "deny"`);
    }
  }

  if (requireOverflowChecks) {
    const releaseSection = cargoSection(scrubbedToml, "profile.release");
    if (!/(?:^|\n)[ \t]*overflow-checks[ \t]*=[ \t]*true\b/u.test(releaseSection)) {
      report("SAFETY-003", `${cargoTomlPath} [profile.release] must set overflow-checks = true`);
    }
  }
  return { ok: diagnostics.length === 0, diagnostics };
}

const RUST_NON_INDEX_KEYWORDS = Object.freeze(new Set([
  "as", "async", "box", "break", "const", "continue", "dyn", "else", "enum",
  "extern", "fn", "for", "if", "impl", "in", "let", "loop", "match", "mod",
  "move", "mut", "pub", "ref", "return", "static", "struct", "trait", "type",
  "unsafe", "use", "where", "while", "yield",
]));

function cargoSection(text, section) {
  const result = [];
  let active = false;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("[")) active = line === "[" + section + "]";
    else if (active) result.push(line);
  }
  return result.join("\n");
}

function isRustNonIndexBracket(before, target) {
  if (RUST_NON_INDEX_KEYWORDS.has(target)) return true;
  // The type inside brackets cannot distinguish a slice type from an
  // index expression. Only skip a lifetime, attribute, or macro prefix.
  return before.endsWith("'") || /#\s*!?\s*$/u.test(before);
}

// Detect unchecked indexing/slicing (`data[i]`, `&buf[a..b]`) in scrubbed production Rust code
// while ignoring attributes `#[...]`, slice types (`&[T]`, `&'a [u8]`, `&mut [u8]`, `*const [u8]`),
// array types `[u8; 32]`, slice patterns, and array literals.
export function detectRustUncheckedIndexing(filePath, scrubbedSource) {
  const findings = [];
  const indexPattern = /(?:\b([A-Za-z_]\w*)|[)\]])\s*\[(?!\s*\])/gu;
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

// Verify FFI entrypoints (`extern "C"` / `#[no_mangle]` / `#[unsafe(no_mangle)]` / `export_name`)
// isolate panics via `catch_unwind` or explicit panic-free boundary wrappers.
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
    const hasGuard = /^\s*(?:return\s+|match\s+)?(?:\w+::)*(?:catch_unwind|ffi_boundary|ffi_guard|guard_ffi|with_ffi_guard|abort_on_panic)\s*\(\s*(?:(?:\w+::)*AssertUnwindSafe\s*\(\s*)?(?:move\s*)?\|\s*\|/u.test(body);
    if (!hasGuard) {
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

function hasPrecedingTryReserve(prefix, buffer, length) {
  if (!buffer || !/^[A-Za-z_]\w*(?:\.len\(\))?$/u.test(length)) return false;
  // Require propagation of the fallible reservation on the same local and
  // length. A different branch or intervening reassignment invalidates it.
  const reservation = /(?:^|[;{}])\s*([a-z_]\w*)\s*\.try_reserve(?:_exact)?\s*\(\s*(\w+(?:\.len\(\))?)\s*\)\s*(?:\.map_err\s*\([^;{}]*\)\s*)?\?\s*;\s*$/u.exec(prefix);
  return reservation?.[1] === buffer && reservation[2] === length;
}

function isBoundedExpr(expr) {
  return /^(?:\d[\d_]*|(?:MAX|LIMIT)_[A-Z0-9_]+)$/u.test(expr) ||
    /^\w+\.min\(\s*(?:\d[\d_]*|(?:MAX|LIMIT)_[A-Z0-9_]+)\s*\)$/u.test(expr);
}

export function detectUnboundedRustAllocations(filePath, scrubbedSource) {
  const findings = [];
  const allocations = [
    [/\b(?:Vec|String)::with_capacity\s*\(\s*(\w+\.min\([^)]*\)|[^);]+)\s*\)/gu, "with_capacity"],
    [/\bvec!\s*\[[^;\]]+;\s*([^\]]+)\]/gu, "vec!"],
    [/(?:\b([a-z_]\w*)\s*)?\.resize\s*\(\s*([^,;]+),/gu, "resize"],
  ];
  for (const [pattern, operation] of allocations) {
    for (const match of scrubbedSource.matchAll(pattern)) {
      const length = match.at(-1).trim();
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
  const diagnostics = [];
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
    if (!isPlainObject(target) || typeof target.path !== "string" || !trackedFiles.has(target.path)) {
      add({
        rule: "EVIDENCE-002",
        file: typeof target?.path === "string" ? target.path : null,
        classification: "insufficient-verification-evidence",
        message: `panic-safety fuzz target ${String(target?.path)} is missing or untracked`,
      });
      continue;
    }
    const source = scrubRustCommentsAndStrings(readText(target.path));
    if (!/\bfuzz_target!\s*\(/u.test(source)) {
      add({
        rule: "EVIDENCE-002",
        file: target.path,
        classification: "insufficient-verification-evidence",
        message: `panic-safety fuzz target ${target.path} does not define a fuzz_target! harness`,
      });
    }
  }

  return { ok: diagnostics.length === 0, diagnostics };
}
