// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { escapeRegExpLiteral, scrubJavaScriptCommentsAndStrings, scrubCommentsForAssertion, scrubRustCommentsAndStrings } from "./core-scrub.mjs";

// Resource and performance guarantees: bounded parsing/collections,
// sensitive-memory ownership/copy discipline, and measured performance
// regression verification against tracked baselines.

function parseNumericConstant(expr) {
  const cleaned = expr.replaceAll("_", "").replace(/(?:usize|u128|u64|u32|u16|u8|isize|i64|i32)\b/gu, "").trim();
  const atom = (text) => {
    const t = text.trim();
    if (/^0x[0-9a-f]+$/iu.test(t)) return Number.parseInt(t.slice(2), 16);
    if (/^\d+$/u.test(t)) return Number(t);
    return null;
  };
  const direct = atom(cleaned);
  if (direct !== null) return direct;
  const mul = /^(.+)\*(.+)$/u.exec(cleaned);
  if (mul !== null) {
    const left = atom(mul[1]);
    const right = atom(mul[2]);
    return left !== null && right !== null ? left * right : null;
  }
  const shift = /^(.+)<<(.+)$/u.exec(cleaned);
  if (shift !== null) {
    const left = atom(shift[1]);
    const right = atom(shift[2]);
    return left !== null && right !== null && right >= 0 && right <= 48 ? left * (2 ** right) : null;
  }
  return null;
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Verify declared finite resource-limit constants exist in tracked source
// and are strictly positive finite values (never usize::MAX / u64::MAX / Infinity).
export function verifyResourceBounds({ bounds = [], trackedFiles, readText, collector = null }) {
  const diagnostics = [];
  const add = (entry) => {
    diagnostics.push(entry);
    collector?.add(entry);
  };

  for (const [index, bound] of bounds.entries()) {
    if (!isPlainObject(bound) || typeof bound.path !== "string" || typeof bound.constant !== "string") {
      add({
        rule: "SAFETY-005",
        message: `resourceBounds[${index}] requires path and constant name`,
      });
      continue;
    }
    if (!trackedFiles.has(bound.path)) {
      add({
        rule: "SAFETY-005",
        file: bound.path,
        message: `resource bound source ${bound.path} is not tracked`,
      });
      continue;
    }
    const source = bound.path.endsWith(".rs")
      ? scrubRustCommentsAndStrings(readText(bound.path))
      : scrubCommentsForAssertion(bound.path, readText(bound.path));
    const decl = new RegExp(
      `\\b(?:const|static|let)\\s+${escapeRegExpLiteral(bound.constant)}\\b[^=;]*=\\s*([^;\\n]+)`,
      "u",
    ).exec(source);
    if (decl === null) {
      add({
        rule: "SAFETY-005",
        file: bound.path,
        symbol: bound.constant,
        message: `${bound.path} does not define resource bound constant ${bound.constant}`,
      });
      continue;
    }
    const expr = decl[1].trim();
    if (/\b(?:usize::MAX|u64::MAX|u32::MAX|Number\.MAX_SAFE_INTEGER|Infinity)\b/u.test(expr)) {
      add({
        rule: "SAFETY-005",
        file: bound.path,
        symbol: bound.constant,
        message: `${bound.path} resource bound ${bound.constant} uses an unbounded maximum (${expr})`,
      });
      continue;
    }
    const parsed = parseNumericConstant(expr);
    const maximum = bound.maxAllowedValue ?? Number.MAX_SAFE_INTEGER;
    if (!Number.isSafeInteger(parsed) || parsed <= 0 || !Number.isSafeInteger(maximum) || parsed > maximum) {
      add({
        rule: "SAFETY-005",
        file: bound.path,
        symbol: bound.constant,
        message: `${bound.path} resource bound ${bound.constant} must be a positive constant within its configured ceiling`,
      });
    }
  }
  return { ok: diagnostics.length === 0, diagnostics };
}

// ZeroizeOnDrop is a marker trait. Accept an owning wrapper or a derive
// that actually emits cleanup, never an empty marker implementation alone.
function guardedField(field) {
  const storage = field.trim().replace(/^pub(?:\([^)]*\))?\s+/u, "")
    .replace(/^\w+\s*:(?!:)\s*/u, "").replace(/\s+/gu, "");
  return /^(?:(?:(?:zeroize::)?Zeroizing|(?:secrecy::)?Secret(?:Box|Vec)?)<[^,]+>|(?:secrecy::)?SecretString)$/u.test(storage);
}

function explicitDrop(text, type, fields) {
  const drop = new RegExp(
    `\\bimpl\\s+(?:core::ops::|std::ops::)?Drop\\s+for\\s+${type}\\s*\\{\\s*fn\\s+drop\\s*\\(\\s*&mut\\s+self\\s*\\)\\s*\\{([^{}]*)\\}\\s*\\}`, "u",
  ).exec(text);
  if (!drop) return false;
  let body = drop[1].trim();
  if (/^self\s*\.\s*zeroize\s*\(\s*\)\s*;?$/u.test(body)) {
    const zeroize = new RegExp(
      `\\bimpl\\s+(?:zeroize::)?Zeroize\\s+for\\s+${type}\\s*\\{\\s*fn\\s+zeroize\\s*\\(\\s*&mut\\s+self\\s*\\)\\s*\\{([^{}]*)\\}\\s*\\}`, "u",
    ).exec(text);
    if (!zeroize) return false;
    body = zeroize[1].trim();
  }
  const calls = body.replace(/\s+/gu, "").replace(/;$/u, "").split(";");
  if (!calls.every(call => /^self\.\w+\.zeroize\(\)$/u.test(call))) return false;
  return fields.every((field, index) => {
    const name = /(?:^|\s)(\w+)\s*:(?!:)/u.exec(field)?.[1] ?? index;
    return guardedField(field) || calls.includes(`self.${name}.zeroize()`);
  });
}

function optionCleanup(text, type, fields) {
  const cleanup = new RegExp(`\\bfn\\s+\\w+\\s*\\(\\s*(\\w+)\\s*:\\s*&mut\\s+${type}\\s*\\)\\s*\\{([^{}]*)\\}`, "gu");
  for (const [, receiver, body] of text.matchAll(cleanup)) {
    const calls = body.replace(/\s+/gu, "").replace(/;$/u, "").split(";");
    if (fields.every(field => {
      const name = /\b(\w+)\s*:\s*Option\s*</u.exec(field)?.[1];
      return name && calls.includes(`zeroize_option(&mut${receiver}.${name})`);
    }) && calls.length === fields.length) return true;
  }
  return false;
}

export function hasRustWipe(text, type, { requireDrop = false } = {}) {
  const record = new RegExp(`\\b(?:struct|enum)\\s+${type}\\s*(?:\\(([^{}]*?)\\)\\s*;|\\{([^{}]*)\\})`, "gu");
  const declarations = [...text.matchAll(record)];
  if (declarations.length !== 1) return false;
  const [declaration] = declarations;
  if (/#\s*\[\s*zeroize\s*\(\s*skip\b/u.test(declaration[0])) return false;
  if (/#\[derive\([^\]]*\bZeroizeOnDrop\b[^\]]*\)\]\s*(?:#\[[^\]]+\]\s*)*(?:pub(?:\([^)]*\))?\s+)?$/u.test(text.slice(0, declaration.index))) return true;
  const fields = (declaration[1] ?? declaration[2]).trim().replace(/,$/u, "").split(",");
  if (fields.every(guardedField) || explicitDrop(text, type, fields)) return true;
  // A generated cleanup function is useful evidence for an explicit wipe
  // contract. It cannot prove that a native primitive is wiped on drop.
  return !requireDrop && optionCleanup(text, type, fields);
}

function wipeEvidence(path, text, type) {
  if (path.endsWith(".rs")) return hasRustWipe(text, type);
  if (!new RegExp(`\\b${type}\\b`, "u").test(text)) return false;
  if (path.endsWith(".swift")) return /\b(?:clearOwned|clearSensitiveFields|clearBytes|wipeBytes|zeroize)\s*\(/u.test(text);
  return /\.fill\(\s*0\s*\)/u.test(scrubJavaScriptCommentsAndStrings(text));
}

// Detect unnecessary cloning of sensitive types (which undermines wiping guarantees)
// and verify that declared sensitive types implement ZeroizeOnDrop or explicit wiping.
export function verifySensitiveMemoryHandling({
  sensitiveTypes = [],
  sourceFiles = [],
  trackedFiles,
  readText,
  collector = null,
}) {
  const diagnostics = [];
  const add = (entry) => {
    diagnostics.push(entry);
    collector?.add(entry);
  };

  for (const typeSpec of sensitiveTypes) {
    if (!isPlainObject(typeSpec) || typeof typeSpec.name !== "string" || typeof typeSpec.path !== "string") {
      add({ rule: "SAFETY-006", message: "sensitiveTypes entries require name and path" });
      continue;
    }
    if (!trackedFiles.has(typeSpec.path)) {
      add({ rule: "SAFETY-006", file: typeSpec.path, message: `sensitive type file ${typeSpec.path} is not tracked` });
      continue;
    }
    const text = typeSpec.path.endsWith(".rs")
      ? scrubRustCommentsAndStrings(readText(typeSpec.path))
      : scrubCommentsForAssertion(typeSpec.path, readText(typeSpec.path));
    const escapedType = escapeRegExpLiteral(typeSpec.name);
    const derivesClone = new RegExp(
      `#\\[derive\\([^\\]]*\\bClone\\b[^\\]]*\\)\\][\\s\\S]{0,160}\\b(?:struct|enum)\\s+${escapedType}\\b`,
      "u",
    ).test(text);
    if (derivesClone && typeSpec.allowClone !== true) {
      add({
        rule: "SAFETY-006",
        file: typeSpec.path,
        symbol: typeSpec.name,
        message: `sensitive type ${typeSpec.name} derives Clone, risking unwiped memory copies`,
      });
    }
    const isSwift = typeSpec.path.endsWith(".swift");
    const hasWipe = wipeEvidence(typeSpec.path, text, escapedType);
    if (!hasWipe) {
      add({
        rule: "SAFETY-006",
        file: typeSpec.path,
        symbol: typeSpec.name,
        message: `sensitive type ${typeSpec.name} lacks verified zeroization or unconditional wiping`,
      });
    }
    if (isSwift &&
        /\b(?:clearOwned|clearSensitiveFields|clearBytes|wipeBytes|zeroize)[ \t]*\([ \t]*(?:[A-Za-z_][A-Za-z0-9_]*[ \t]*:[ \t]*)?&[ \t]*(?!self\.)[A-Za-z_][A-Za-z0-9_]*\.[A-Za-z_][A-Za-z0-9_]*/u.test(text)) {
      add({
        rule: "SAFETY-006",
        file: typeSpec.path,
        symbol: typeSpec.name,
        message: `sensitive Swift type ${typeSpec.name} passes a property as inout to a wiping helper (COW copy risk)`,
      });
    }
  }

  for (const filePath of sourceFiles) {
    if (!trackedFiles.has(filePath)) {
      add({ rule: "SAFETY-006", file: filePath, message: "untracked sensitive memory source" });
      continue;
    }
    if (!filePath.endsWith(".rs")) continue;
    const scrubbed = scrubRustCommentsAndStrings(readText(filePath));
    for (const [idx, line] of scrubbed.split("\n").entries()) {
      if (/\b(?:secret|private_key|seed|cek|signing_key|master_key)[a-z0-9_]*\.clone\s*\(\s*\)/iu.test(line)) {
        add({
          rule: "SAFETY-006",
          file: filePath,
          line: idx + 1,
          message: `${filePath}:${idx + 1} clones a sensitive key/secret value; borrow or move ownership instead`,
        });
      }
    }
  }
  return { ok: diagnostics.length === 0, diagnostics };
}

function withinAllocationBudget(limit, actual) {
  return Number.isSafeInteger(limit) && Number.isSafeInteger(actual) && actual >= 0 && actual <= limit;
}

function validThreshold(spec) {
  return isPlainObject(spec) && Number.isFinite(spec.baselineNs) && spec.baselineNs > 0 &&
    Number.isFinite(spec.maxRegressionPct) && spec.maxRegressionPct >= 0 && spec.maxRegressionPct <= 100 &&
    Number.isFinite(spec.baselineNs * (1 + spec.maxRegressionPct / 100));
}

function verifyOperationMeasurement(opName, spec, measured, baselinePath, add) {
  const actual = isPlainObject(measured) && Object.hasOwn(measured, opName) ? measured[opName] : null;
  if (!isPlainObject(actual) || !Number.isFinite(actual.measuredNs) || actual.measuredNs <= 0) {
    add({
      rule: "PERF-001",
      file: baselinePath,
      symbol: opName,
      classification: "insufficient-verification-evidence",
      message: `missing measured performance result for baseline operation ${opName}`,
    });
    return;
  }
  const maxAllowedNs = spec.baselineNs * (1 + spec.maxRegressionPct / 100);
  if (actual.measuredNs > maxAllowedNs) {
    const pct = (((actual.measuredNs - spec.baselineNs) / spec.baselineNs) * 100).toFixed(1);
    add({
      rule: "PERF-001",
      file: baselinePath,
      symbol: opName,
      message: `operation ${opName} regressed by ${pct}% (${actual.measuredNs}ns vs baseline ${spec.baselineNs}ns, max +${spec.maxRegressionPct}%)`,
    });
  }
  if (spec.maxAllocations !== undefined && !withinAllocationBudget(spec.maxAllocations, actual.allocations)) {
    add({
      rule: "PERF-001",
      file: baselinePath,
      symbol: opName,
      message: `operation ${opName} must report an allocation count within its declared budget`,
    });
  }
}

// Compare measured benchmark metrics against a tracked performance baseline.
// Flags regressions exceeding per-operation tolerance without imposing arbitrary universal targets.
export function verifyPerformanceBaseline({
  baseline,
  measured = null,
  baselinePath = "benchmarks/baseline.json",
  collector = null,
}) {
  const diagnostics = [];
  const add = (entry) => {
    diagnostics.push(entry);
    collector?.add(entry);
  };

  if (!isPlainObject(baseline) || baseline.schema !== 1 || !isPlainObject(baseline.operations) ||
      !Object.keys(baseline.operations).length) {
    add({
      rule: "PERF-001",
      file: baselinePath,
      message: `${baselinePath} must be an object with schema: 1 and an operations map`,
    });
    return { ok: false, diagnostics };
  }

  for (const [opName, spec] of Object.entries(baseline.operations)) {
    if (!validThreshold(spec)) {
      add({
        rule: "PERF-001",
        file: baselinePath,
        symbol: opName,
        message: `baseline operation ${opName} requires positive baselineNs and maxRegressionPct (0..100)`,
      });
      continue;
    }
    verifyOperationMeasurement(opName, spec, measured, baselinePath, add);
  }
  return { ok: diagnostics.length === 0, diagnostics };
}

export function verifyResourceGuaranteesPolicy({
  bounds = [],
  sensitiveTypes = [],
  sourceFiles = [],
  performanceBaselinePath = null,
  measuredPerformance = null,
  trackedFiles,
  readText,
  collector = null,
}) {
  const diagnostics = [];
  diagnostics.push(...verifyResourceBounds({ bounds, trackedFiles, readText, collector }).diagnostics);
  diagnostics.push(...verifySensitiveMemoryHandling({ sensitiveTypes, sourceFiles, trackedFiles, readText, collector }).diagnostics);

  if (performanceBaselinePath !== null) {
    if (!trackedFiles.has(performanceBaselinePath)) {
      const entry = {
        rule: "PERF-001",
        file: performanceBaselinePath,
        classification: "insufficient-verification-evidence",
        message: `performance baseline ${performanceBaselinePath} is not tracked`,
      };
      diagnostics.push(entry);
      collector?.add(entry);
    } else {
      let baseline;
      try {
        baseline = JSON.parse(readText(performanceBaselinePath));
      } catch {
        const entry = {
          rule: "PERF-001",
          file: performanceBaselinePath,
          message: `performance baseline ${performanceBaselinePath} is not valid JSON`,
        };
        diagnostics.push(entry);
        collector?.add(entry);
        return { ok: false, diagnostics };
      }
      diagnostics.push(
        ...verifyPerformanceBaseline({
          baseline,
          measured: measuredPerformance,
          baselinePath: performanceBaselinePath,
          collector,
        }).diagnostics,
      );
    }
  }
  return { ok: diagnostics.length === 0, diagnostics };
}
