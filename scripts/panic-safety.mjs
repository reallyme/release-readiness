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

// Detect unchecked indexing/slicing (`data[i]`, `&buf[a..b]`) in scrubbed production Rust code
// while ignoring attributes `#[...]`, slice types `&[T]`, array types `[u8; 32]`, and array literals.
export function detectRustUncheckedIndexing(filePath, scrubbedSource) {
  const findings = [];
  const lines = scrubbedSource.split("\n");
  const indexPattern = /(?:\b([a-z_][a-z0-9_]*)|(\)))\s*\[([^\]\n;]+)\]/gu;
  const keywordOrMacro = new Set(["vec", "if", "while", "match", "return", "let", "const", "static", "pub", "fn", "in", "as", "type"]);

  for (const [idx, line] of lines.entries()) {
    const trimmed = line.trim();
    if (trimmed.startsWith("#[") || trimmed.startsWith("#![")) continue;
    indexPattern.lastIndex = 0;
    let match = indexPattern.exec(line);
    while (match !== null) {
      const target = match[1] ?? "expr()";
      const expr = match[3].trim();
      const before = line.slice(0, match.index);
      const isAttribute = /#\s*!?$/u.test(before.trimEnd());
      const isArrayTypeOrRepeat = expr.includes(";");
      const isMacroCall = before.trimEnd().endsWith("!");
      if (!isAttribute && !isArrayTypeOrRepeat && !isMacroCall && !keywordOrMacro.has(target)) {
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

// Verify FFI entrypoints (`extern "C"` / `#[no_mangle]` / `#[export_name]`) isolate panics
// via `catch_unwind` or explicit panic-free boundary wrappers so unwinding never crosses FFI.
export function detectUnguardedFfiBoundaries(filePath, scrubbedSource) {
  const findings = [];
  // scrubRustCommentsAndStrings blanks out the ABI string literal (e.g. `"C"` -> `   `),
  // so match `extern` with an optional scrubbed/literal ABI token before `fn`.
  const ffiFnPattern =
    /(?:#\[(?:no_mangle|export_name\s*=\s*[^\]]+)\]\s*)*(?:pub(?:\([^)]*\))?\s+)?(?:unsafe\s+)?extern\s+(?:"[^"]*"\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)[^{;]*\{/gu;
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
    const hasGuard = /\bcatch_unwind\b|\bffi_boundary\b|\babort_on_panic\b|\bno_panic\b/u.test(body);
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

// Detect unbounded allocations on untrusted dynamic lengths (`Vec::with_capacity(n)` without
// `try_reserve` or explicit upper-bound comparison in the same scope).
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
    const resizeMatch = /\.resize\s*\(\s*([^,)]+),/u.exec(line);
    if (resizeMatch !== null && !isBoundedExpr(resizeMatch[1].trim())) {
      findings.push({
        rule: "SAFETY-005",
        file: filePath,
        line: idx + 1,
        message: `${filePath}:${idx + 1} calls .resize(${resizeMatch[1].trim()}, ...) without a constant or explicit bound; validate bounds and use try_reserve_exact first`,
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
