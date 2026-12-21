// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { constantInitializer, hasTypedBufferWipe } from "./typescript-api.mjs";
import {
  escapeRegExpLiteral, unconditionalRustItem, scrubJavaScriptCommentsAndStrings,
  scrubSlashCommentsAndStrings, scrubRustCommentsAndStrings,
} from "./core-scrub.mjs";

// Resource and performance guarantees: bounded parsing/collections,
// sensitive-memory ownership/copy discipline, and measured performance
// regression verification against tracked baselines.

/** @typedef {Readonly<Record<string, unknown>>} Metadata
 * @typedef {(entry: Metadata) => void} Add
 * @typedef {Readonly<{collector?: {add: Add} | null}>} Reporting
 * @typedef {Reporting & Readonly<{trackedFiles: ReadonlySet<string>, readText: (path: string) => string}>} Sources
 * @typedef {Readonly<{sensitiveTypes?: ReadonlyArray<unknown>, sourceFiles?: ReadonlyArray<string>}>} Storage
 * @typedef {Readonly<{baselineNs: number, maxRegressionPct: number, maxAllocations?: number}>} Threshold
 */

/** @param {string | undefined} text */
function integerLiteral(text) {
  const matched = /^(0x[\da-fA-F][\da-fA-F_]*|\d[\d_]*)(?:[ui](?:size|128|64|32|16|8))?$/u.exec(text?.trim() ?? "");
  if (!matched?.[1]) return null;
  const value = Number(matched[1].replaceAll("_", ""));
  return Number.isSafeInteger(value) ? value : null;
}

/** @param {string} expr @param {string} path */
function parseNumericConstant(expr, path) {
  const direct = integerLiteral(expr);
  if (direct !== null) return direct;
  const calculation = /^([^\s*<]+)\s*(\*|<<)\s*([^\s*<]+)$/u.exec(expr);
  if (!calculation) return null;
  const left = integerLiteral(calculation[1]);
  const right = integerLiteral(calculation[3]);
  if (left === null || right === null) return null;
  if (calculation[2] === "*") return left * right;
  if (right > 48) return null;
  const shifted = left * (2 ** right);
  // JavaScript shifts wrap at 32 bits and can flip the sign.
  if (/\.[cm]?[jt]sx?$/u.test(path) && (right > 30 || shifted > 0x7fff_ffff)) return null;
  return shifted;
}

/** @param {unknown} value @returns {value is Metadata} */
function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  return Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null;
}

/** @param {string} path @param {string} source */
function executableText(path, source) {
  if (path.endsWith(".rs")) return scrubRustCommentsAndStrings(source);
  if (/\.[cm]?[jt]sx?$/u.test(path)) return scrubJavaScriptCommentsAndStrings(source);
  return scrubSlashCommentsAndStrings(source);
}

// Collect the entire initializer. Stopping at a newline could discard an
// arithmetic operation, and a second declaration leaves ownership ambiguous.
/** @param {string} path @param {string} raw @param {string} name */
function boundExpression(path, raw, name) {
  if (!/^[a-zA-Z_]\w*$/u.test(name)) return undefined;
  if (/\.[cm]?[jt]sx?$/u.test(path)) return constantInitializer(path, raw, name);
  const source = executableText(path, raw);
  const kinds = path.endsWith(".rs") ? "const|static" : path.endsWith(".swift") ? "let" : "const(?:\\s+val)?";
  const pattern = new RegExp(`\\b(?:${kinds})\\s+${name}\\b\\s*(?::\\s*[\\w.:]+\\s*)?=`, "gu");
  const matches = [...source.matchAll(pattern)];
  const match = matches[0];
  if (matches.length !== 1 || !match) return undefined;
  const start = match.index + match[0].length;
  const end = source.indexOf(";", start);
  if (end < 0 && path.endsWith(".rs")) return undefined;
  const expression = source.slice(start, end < 0 ? undefined : end).trim();
  if (!/\.(?:swift|kts?)$/u.test(path)) return expression;
  const next = /\n\s*(?:(?:private|public|internal|static|final)\s+)*(?:\}|(?:let|var|const|val|func|fun)\b)/u.exec(expression);
  return next ? expression.slice(0, next.index).trim() : expression;
}

// Verify declared finite resource-limit constants exist in tracked source
// and are strictly positive finite values (never usize::MAX / u64::MAX / Infinity).
/** @param {Sources & {bounds?: ReadonlyArray<unknown>}} input */
export function verifyResourceBounds({ bounds = [], trackedFiles, readText, collector = null }) {
  /** @type {Metadata[]} */
  const diagnostics = [];
  /** @type {Add} */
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
    const expr = boundExpression(bound.path, readText(bound.path), bound.constant);
    if (expr === undefined) {
      add({
        rule: "SAFETY-005",
        file: bound.path,
        symbol: bound.constant,
        message: `${bound.path} does not uniquely define resource bound constant ${bound.constant}`,
      });
      continue;
    }
    if (/\b(?:usize::MAX|u64::MAX|u32::MAX|Number\.MAX_SAFE_INTEGER|Infinity)\b/u.test(expr)) {
      add({
        rule: "SAFETY-005",
        file: bound.path,
        symbol: bound.constant,
        message: `${bound.path} resource bound ${bound.constant} uses an unbounded maximum`,
      });
      continue;
    }
    const parsed = parseNumericConstant(expr, bound.path);
    const maximum = bound.maxAllowedValue === undefined ? Number.MAX_SAFE_INTEGER : bound.maxAllowedValue;
    if (parsed === null || !Number.isSafeInteger(parsed) || parsed <= 0 ||
        typeof maximum !== "number" || !Number.isSafeInteger(maximum) || parsed > maximum) {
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
/** @param {string} field */
function guardedField(field) {
  const storage = field.trim().replace(/^pub(?:\([^)]*\))?\s+/u, "")
    .replace(/^\w+\s*:(?!:)\s*/u, "").replace(/\s+/gu, "");
  return /^(?:(?:(?:zeroize::)?Zeroizing|(?:secrecy::)?Secret(?:Box|Vec)?)<[^,]+>|(?:secrecy::)?SecretString)$/u.test(storage);
}

/** @param {string} text @param {string} type @param {ReadonlyArray<string>} fields */
function explicitDrop(text, type, fields) {
  const drop = new RegExp(
    `\\bimpl\\s+(?:core::ops::|std::ops::)?Drop\\s+for\\s+${type}\\s*\\{\\s*fn\\s+drop\\s*\\(\\s*&mut\\s+self\\s*\\)\\s*\\{([^{}]*)\\}\\s*\\}`, "u",
  ).exec(text);
  if (!drop?.[1] || !unconditionalRustItem(text, drop.index)) return false;
  let body = drop[1].trim();
  if (/^self\s*\.\s*zeroize\s*\(\s*\)\s*;?$/u.test(body)) {
    const zeroize = new RegExp(
      `\\bimpl\\s+(?:zeroize::)?Zeroize\\s+for\\s+${type}\\s*\\{\\s*fn\\s+zeroize\\s*\\(\\s*&mut\\s+self\\s*\\)\\s*\\{([^{}]*)\\}\\s*\\}`, "u",
    ).exec(text);
    if (!zeroize?.[1] || !unconditionalRustItem(text, zeroize.index)) return false;
    body = zeroize[1].trim();
  }
  const calls = body.replace(/\s+/gu, "").replace(/;$/u, "").split(";");
  if (!calls.every(call => /^self\.\w+\.zeroize\(\)$/u.test(call))) return false;
  return fields.every((field, index) => {
    const name = /(?:^|\s)(\w+)\s*:(?!:)/u.exec(field)?.[1] ?? index;
    return guardedField(field) || calls.includes(`self.${name}.zeroize()`);
  });
}

/** @param {string} text @param {string} type @param {ReadonlyArray<string>} fields */
function optionCleanup(text, type, fields) {
  const cleanup = new RegExp(`\\bfn\\s+\\w+\\s*\\(\\s*(\\w+)\\s*:\\s*&mut\\s+${type}\\s*\\)\\s*\\{([^{}]*)\\}`, "gu");
  for (const match of text.matchAll(cleanup)) {
    const [, receiver, body] = match;
    if (!body || !receiver) continue;
    const calls = body.replace(/\s+/gu, "").replace(/;$/u, "").split(";");
    if (fields.every(field => {
      const name = /\b(\w+)\s*:\s*Option\s*</u.exec(field)?.[1];
      return name && calls.includes(`zeroize_option(&mut${receiver}.${name})`);
    }) && calls.length === fields.length && unconditionalRustItem(text, match.index)) return true;
  }
  return false;
}

/** @param {string} text @param {string} type @param {{requireDrop?: boolean}} [options] */
export function hasRustWipe(text, type, { requireDrop = false } = {}) {
  const record = new RegExp(`\\b(?:struct|enum)\\s+${type}\\s*(?:\\(([^{}]*?)\\)\\s*;|\\{([^{}]*)\\})`, "gu");
  const declarations = [...text.matchAll(record)];
  const [declaration] = declarations;
  if (declarations.length !== 1 || !declaration || !unconditionalRustItem(text, declaration.index)) return false;
  if (/#\s*\[\s*zeroize\s*\(\s*skip\b/u.test(declaration[0])) return false;
  if (/#\[derive\([^\]]*\bZeroizeOnDrop\b[^\]]*\)\]\s*(?:#\[[^\]]+\]\s*)*(?:pub(?:\([^)]*\))?\s+)?$/u.test(text.slice(0, declaration.index))) return true;
  const fields = (declaration[1] ?? declaration[2] ?? "").trim().replace(/,$/u, "").split(",");
  if (fields.every(guardedField) || explicitDrop(text, type, fields)) return true;
  // A generated cleanup function is useful evidence for an explicit wipe
  // contract. It cannot prove that a native primitive is wiped on drop.
  return !requireDrop && optionCleanup(text, type, fields);
}

/** @param {string} path @param {string} text @param {string} type */
function wipeEvidence(path, text, type) {
  if (path.endsWith(".rs")) return hasRustWipe(text, type);
  const swift = path.endsWith(".swift");
  if (!swift && !/\.kts?$/u.test(path)) return false;
  const owner = new RegExp(`\\b(?:class|struct|actor|extension|object)\\s+${type}\\b[^{};]*\\{`, "gu");
  for (const declaration of text.matchAll(owner)) {
    const start = declaration.index + declaration[0].length;
    let depth = 1;
    let end = start;
    while (depth && end < text.length) {
      if (text[end] === "{") depth++;
      if (text[end] === "}") depth--;
      end++;
    }
    if (depth) return false;
    if (hasOwnerCleanup(text.slice(start, end - 1), swift)) return true;
  }
  return false;
}

/** @param {string} body @param {boolean} swift */
function hasOwnerCleanup(body, swift) {
  const method = swift ? /\b(?:deinit|func\s+\w+\s*\(\s*\))\s*\{([^{}]*)\}/gu
    : /\bfun\s+\w+\s*\(\s*\)\s*\{([^{}]*)\}/gu;
  const wipe = swift
    ? /^(?:self\.)?(?:clearOwned|clearSensitiveFields|clearBytes|wipeBytes|zeroize)\s*\(\s*(?:(?:[A-Za-z_]\w*\s*:\s*)?&(?:self\.)?\w+)?\s*\)$/u
    : /^(?:this\.)?\w+\.fill\s*\(\s*0\s*\)$/u;
  for (const match of body.matchAll(method)) {
    const calls = match[1]?.split(/[;\n]/u).map(call => call.trim()).filter(Boolean);
    if (calls?.length && calls.every(call => wipe.test(call))) return true;
  }
  return false;
}

// Detect unnecessary cloning of sensitive types (which undermines wiping guarantees)
// and verify that declared sensitive types implement ZeroizeOnDrop or explicit wiping.
/** @param {Sources & Storage} input */
export function verifySensitiveMemoryHandling({
  sensitiveTypes = [],
  sourceFiles = [],
  trackedFiles,
  readText,
  collector = null,
}) {
  /** @type {Metadata[]} */
  const diagnostics = [];
  /** @type {Add} */
  const add = (entry) => {
    diagnostics.push(entry);
    collector?.add(entry);
  };

  for (const typeSpec of sensitiveTypes) {
    if (!isPlainObject(typeSpec) || typeof typeSpec.name !== "string" || !typeSpec.name.trim() || typeof typeSpec.path !== "string") {
      add({ rule: "SAFETY-006", message: "sensitiveTypes entries require name and path" });
      continue;
    }
    if (!trackedFiles.has(typeSpec.path)) {
      add({ rule: "SAFETY-006", file: typeSpec.path, message: `sensitive type file ${typeSpec.path} is not tracked` });
      continue;
    }
    const raw = readText(typeSpec.path);
    const text = executableText(typeSpec.path, raw);
    const escapedType = escapeRegExpLiteral(typeSpec.name);
    const derivesClone = new RegExp(
      `#\\[derive\\([^\\]]*\\bClone\\b[^\\]]*\\)\\]\\s*(?:#\\[[^\\]]+\\]\\s*)*(?:pub(?:\\([^)]*\\))?\\s+)?(?:struct|enum)\\s+${escapedType}\\b`,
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
    const hasWipe = /\.[cm]?[jt]sx?$/u.test(typeSpec.path)
      ? hasTypedBufferWipe(typeSpec.path, raw, typeSpec.name) : wipeEvidence(typeSpec.path, text, escapedType);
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

/** @param {number} limit @param {unknown} actual */
function withinAllocationBudget(limit, actual) {
  return Number.isSafeInteger(limit) && typeof actual === "number" && Number.isSafeInteger(actual) && actual >= 0 && actual <= limit;
}

/** @param {unknown} spec @returns {spec is Threshold} */
function validThreshold(spec) {
  return isPlainObject(spec) && typeof spec.baselineNs === "number" && typeof spec.maxRegressionPct === "number" &&
    (spec.maxAllocations === undefined || (typeof spec.maxAllocations === "number" &&
      Number.isSafeInteger(spec.maxAllocations) && spec.maxAllocations >= 0)) &&
    Number.isFinite(spec.baselineNs) && spec.baselineNs > 0 &&
    Number.isFinite(spec.maxRegressionPct) && spec.maxRegressionPct >= 0 && spec.maxRegressionPct <= 100 &&
    Number.isFinite(spec.baselineNs * (1 + spec.maxRegressionPct / 100));
}

/** @param {string} opName @param {Threshold} spec @param {unknown} measured
 * @param {string} baselinePath @param {Add} add
 */
function verifyOperationMeasurement(opName, spec, measured, baselinePath, add) {
  const actual = isPlainObject(measured) && Object.hasOwn(measured, opName) ? measured[opName] : null;
  if (!isPlainObject(actual) || typeof actual.measuredNs !== "number" || !Number.isFinite(actual.measuredNs) || actual.measuredNs <= 0) {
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
/** @param {Reporting & {baseline: unknown, measured?: unknown, baselinePath?: string}} input */
export function verifyPerformanceBaseline({
  baseline,
  measured = null,
  baselinePath = "benchmarks/baseline.json",
  collector = null,
}) {
  /** @type {Metadata[]} */
  const diagnostics = [];
  /** @type {Add} */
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

/** @param {Sources & Storage & Readonly<{bounds?: ReadonlyArray<unknown>, performanceBaselinePath?: string | null,
 * measuredPerformance?: unknown}>} input
 */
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
  /** @type {Metadata[]} */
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
      /** @type {unknown} */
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
