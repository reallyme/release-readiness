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
  const lints = [...requiredClippyLints, ...(requireArithmeticLint ? RECOMMENDED_ARITHMETIC_LINTS : [])];
  for (const lint of lints) {
    const denied = new RegExp(
      `(?:^|\\n)[ \\t]*${lint}[ \\t]*=[ \\t]*(?:"deny"|\\{[^\\n}]*level[ \\t]*=[ \\t]*"deny"[^\\n}]*\\})`,
      "u",
    ).test(scrubbedToml);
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
    const releaseSection = /\[profile\.release\]([\s\S]*?)(?=\n\[|\n*$)/u.exec(scrubbedToml)?.[1] ?? "";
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
  "unsafe", "use", "vec", "where", "while", "yield",
]));

const RUST_PRIMITIVE_SLICE_TYPES = Object.freeze(new Set([
  "bool", "char", "f32", "f64", "i8", "i16", "i32", "i64", "i128", "isize",
  "str", "u8", "u16", "u32", "u64", "u128", "usize",
]));

function isRustNonIndexBracket(before, target, expr) {
  if (RUST_NON_INDEX_KEYWORDS.has(target)) return true;
  // Lifetime-qualified slice types such as `&'a [u8]`, `&'static [T]`, `&'_ [u8]`.
  if (before.endsWith("'")) return true;
  const trimmedBefore = before.trimEnd();
  if (/#\s*!?$/u.test(trimmedBefore) || trimmedBefore.endsWith("!")) return true;
  // Array types `[T; N]`, repeat expressions `[0; N]`, and slice types `[u8]`, `[&str]`.
  if (expr.includes(";") || expr.startsWith("&") || expr.startsWith("*")) return true;
  if (RUST_PRIMITIVE_SLICE_TYPES.has(expr)) return true;
  return false;
}

// Detect unchecked indexing/slicing (`data[i]`, `&buf[a..b]`) in scrubbed production Rust code
// while ignoring attributes `#[...]`, slice types (`&[T]`, `&'a [u8]`, `&mut [u8]`, `*const [u8]`),
// array types `[u8; 32]`, slice patterns, and array literals.
export function detectRustUncheckedIndexing(filePath, scrubbedSource) {
  const findings = [];
  const lines = scrubbedSource.split("\n");
  const indexPattern = /(?:\b([a-z_][a-z0-9_]*)|(\)))\s*\[([^\]\n;]+)\]/gu;

  for (const [idx, line] of lines.entries()) {
    const trimmed = line.trim();
    if (trimmed.startsWith("#[") || trimmed.startsWith("#![")) continue;
    indexPattern.lastIndex = 0;
    let match = indexPattern.exec(line);
    while (match !== null) {
      const target = match[1] ?? "expr()";
      const expr = match[3].trim();
      const before = line.slice(0, match.index);
      if (!isRustNonIndexBracket(before, target, expr)) {
        findings.push({
          rule: "SAFETY-002",
          file: filePath,
          line: idx + 1,
          symbol: target,
          message: `${filePath}:${idx + 1} performs unchecked indexing/slicing on ${target}[${expr}]; use .get(...) with explicit error handling`,
        });
      }
      match = indexPattern.exec(line);
    }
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
    const hasGuard = /\b(?:catch_unwind\w*|ffi_boundary\w*|guard_ffi\w*|with_ffi_guard\w*|abort_on_panic|no_panic)\b/u.test(body);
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

function hasPrecedingTryReserve(lines, lineIdx, bufferName, lengthExpr) {
  const start = Math.max(0, lineIdx - 8);
  for (let k = start; k < lineIdx; k++) {
    const prev = lines[k];
    if (prev.includes("try_reserve") &&
        (bufferName === null || prev.includes(`${bufferName}.try_reserve`)) &&
        prev.includes(lengthExpr)) {
      return true;
    }
  }
  return false;
}

// Detect unbounded allocations on untrusted dynamic lengths (`Vec::with_capacity(n)`,
// dynamic `vec![...; n]`, or `.resize(n, ...)` without a preceding `try_reserve`/`try_reserve_exact`).
export function detectUnboundedRustAllocations(filePath, scrubbedSource) {
  const findings = [];
  const lines = scrubbedSource.split("\n");
  const isBoundedExpr = (arg) => /^[0-9_]+$/u.test(arg) || /\.min\s*\(|MAX_|LIMIT/u.test(arg);
  for (const [idx, line] of lines.entries()) {
    const capMatch = /\b(?:Vec|String)::with_capacity\s*\(\s*([^)]+)\)/u.exec(line);
    if (capMatch !== null && !isBoundedExpr(capMatch[1].trim())) {
      findings.push({
        rule: "SAFETY-005",
        file: filePath,
        line: idx + 1,
        message: `${filePath}:${idx + 1} calls with_capacity(${capMatch[1].trim()}) without a compile-time constant or explicit upper bound; prefer try_reserve_exact after bounds validation`,
      });
    }
    const vecMacro = /\bvec!\s*\[[^;\]]+;\s*([^\]]+)\]/u.exec(line);
    if (vecMacro !== null && !isBoundedExpr(vecMacro[1].trim())) {
      findings.push({
        rule: "SAFETY-005",
        file: filePath,
        line: idx + 1,
        message: `${filePath}:${idx + 1} uses dynamic vec![...; ${vecMacro[1].trim()}] allocation without a compile-time constant or upper bound`,
      });
    }
    const resizeMatch = /(?:\b([a-z_][a-z0-9_]*)\s*)?\.resize\s*\(\s*([^,)]+),/u.exec(line);
    if (resizeMatch !== null) {
      const bufferName = resizeMatch[1] ?? null;
      const lenArg = resizeMatch[2].trim();
      if (!isBoundedExpr(lenArg) && !hasPrecedingTryReserve(lines, idx, bufferName, lenArg)) {
        findings.push({
          rule: "SAFETY-005",
          file: filePath,
          line: idx + 1,
          message: `${filePath}:${idx + 1} calls .resize(${lenArg}, ...) without a constant or preceding try_reserve_exact`,
        });
      }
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
    const source = readText(target.path);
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
