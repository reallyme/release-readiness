// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import {
  escapeRegExpLiteral,
  scrubRustCommentsAndStrings,
  scrubSlashCommentsPreservingStrings,
} from "./core-scrub.mjs";

// Four-category architectural ownership model for protobuf-first systems.
// Reconciles schema-generated public interfaces with strongly typed native
// invariant-enforcing primitives (e.g. `struct Digest([u8; 32])`).
export const ARCHITECTURAL_OWNERS = Object.freeze({
  "shared-contract": "protobuf",
  "generated-representation": "generator",
  "invariant-primitive": "authoritative-shared-library",
  "domain-implementation": "native-rust",
});

export const DEFAULT_PRIMITIVE_OWNER_CRATES = Object.freeze([
  "reallyme-crypto",
  "reallyme-codec",
  "reallyme-buffa",
  "reallyme-jose",
  "reallyme-cose",
]);

const INVARIANT_PATTERNS = Object.freeze({
  "fixed-length": /^fixed-length:([1-9]\d*)$/u,
  "bounded-length": /^bounded-length:(\d+)\.\.([1-9]\d*)$/u,
  "non-empty": /^non-empty$/u,
  "guarded-secret": /^guarded-secret$/u,
  "canonical-encoding": /^canonical-encoding:[a-z0-9_-]+$/u,
});

const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

function parseProtoOptionBlock(protoPath, line, messageName, scalarKind, fieldName, optionBlock) {
  const fixedLength = /\(reallyme\.fixed_length\)\s*=\s*([1-9]\d*)/u.exec(optionBlock);
  const nativePrimitive = /\(reallyme\.native_primitive\)\s*=\s*"([^"]+)"/u.exec(optionBlock);
  const guarded = /\(reallyme\.guarded\)\s*=\s*(true|false)/u.exec(optionBlock);
  if (fixedLength === null && nativePrimitive === null && guarded === null) return null;
  return {
    file: protoPath,
    line,
    message: messageName,
    field: fieldName,
    scalarKind,
    fixedLength: fixedLength ? Number(fixedLength[1]) : null,
    nativePrimitive: nativePrimitive ? nativePrimitive[1] : null,
    guarded: guarded ? guarded[1] === "true" : false,
  };
}

// Parse schema-declared native primitive annotations from comment-scrubbed .proto
// source (preserving option strings, handling block comments and multiline fields).
export function extractProtoPrimitiveAnnotations(protoPath, protoText) {
  const scrubbed = scrubSlashCommentsPreservingStrings(protoText);
  const annotations = [];
  const messageStack = [];
  let pendingMessage = null;
  let pendingStatement = "";
  let pendingStartLine = 1;

  for (const [index, rawLine] of scrubbed.split("\n").entries()) {
    const lineNum = index + 1;
    const line = rawLine.trim();
    if (!line) continue;
    const msgOpen = /^message\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{/u.exec(line);
    if (msgOpen !== null) {
      messageStack.push({ name: msgOpen[1], depth: 1 });
      pendingStatement = "";
      continue;
    }
    const msgHeader = /^message\s+([A-Za-z_][A-Za-z0-9_]*)$/u.exec(line);
    if (msgHeader !== null) {
      pendingMessage = msgHeader[1];
      continue;
    }
    if (pendingMessage !== null && line.startsWith("{")) {
      messageStack.push({ name: pendingMessage, depth: 1 });
      pendingMessage = null;
      continue;
    }
    const opens = (line.match(/\{/gu) ?? []).length;
    const closes = (line.match(/\}/gu) ?? []).length;
    if (messageStack.length > 0 && (opens > 0 || closes > 0)) {
      messageStack.at(-1).depth += opens - closes;
      while (messageStack.length > 0 && messageStack.at(-1).depth <= 0) messageStack.pop();
    }
    if (messageStack.length === 0) continue;

    if (pendingStatement.length === 0) pendingStartLine = lineNum;
    pendingStatement = pendingStatement.length === 0 ? line : `${pendingStatement} ${line}`;
    if (!pendingStatement.includes(";")) continue;

    const fieldMatch = /^(?:(?:optional|repeated)\s+)?(bytes|string|uint64|int64|sint64)\s+([a-z][a-z0-9_]*)\s*=\s*\d+\s*\[([^\]]+)\]\s*;/u.exec(pendingStatement);
    if (fieldMatch !== null) {
      const parsed = parseProtoOptionBlock(
        protoPath,
        pendingStartLine,
        messageStack.map((entry) => entry.name).join("."),
        fieldMatch[1],
        fieldMatch[2],
        fieldMatch[3],
      );
      if (parsed !== null) annotations.push(parsed);
    }
    pendingStatement = "";
  }
  return annotations;
}

function validateInvariantSpec(invariant) {
  if (typeof invariant !== "string" || invariant.length === 0) return false;
  for (const [kind, pattern] of Object.entries(INVARIANT_PATTERNS)) {
    const match = pattern.exec(invariant);
    if (match === null) continue;
    if (kind === "bounded-length" && Number(match[1]) > Number(match[2])) return false;
    return true;
  }
  return false;
}

// Verify that a Rust primitive definition enforces the declared invariant on
// comment/string-scrubbed executable source so comments cannot spoof compliance.
export function verifyRustPrimitiveImplementation({ mapping, sourceText }) {
  const scrubbed = scrubRustCommentsAndStrings(sourceText);
  const issues = [];
  const typeName = escapeRegExpLiteral(mapping.nativeType.split("::").at(-1));
  const declPattern = new RegExp(`\\bpub\\s+struct\\s+${typeName}\\b`, "u");
  if (!declPattern.test(scrubbed)) {
    return [`primitive ${mapping.nativeType} does not declare pub struct ${mapping.nativeType.split("::").at(-1)}`];
  }
  const fixedMatch = INVARIANT_PATTERNS["fixed-length"].exec(mapping.invariant);
  if (fixedMatch !== null) {
    const expectedLen = fixedMatch[1];
    const fixedArrayPattern = new RegExp(
      `\\bpub\\s+struct\\s+${typeName}\\s*(?:\\(\\s*(?:pub(?:\\([^)]*\\))?\\s+)?(?:(?:zeroize::)?Zeroizing\\s*<\\s*)?\\[u8\\s*;\\s*${expectedLen}\\s*\\](?:\\s*>)?\\s*\\)|\\{[\\s\\S]*?\\[u8\\s*;\\s*${expectedLen}\\s*\\][\\s\\S]*?\\})`,
      "u",
    );
    const weakenedVecPattern = new RegExp(
      `\\bpub\\s+struct\\s+${typeName}\\s*(?:\\([^{;]*Vec\\s*<\\s*u8\\s*>|\\{[\\s\\S]*?Vec\\s*<\\s*u8\\s*>[\\s\\S]*?\\})`,
      "u",
    );
    if (weakenedVecPattern.test(scrubbed)) {
      issues.push(`primitive ${mapping.nativeType} weakens fixed-length:${expectedLen} invariant to unrestricted Vec<u8>`);
    } else if (!fixedArrayPattern.test(scrubbed)) {
      issues.push(`primitive ${mapping.nativeType} must store a fixed-length [u8; ${expectedLen}] representation`);
    }
  }
  if (mapping.invariant === "guarded-secret" || mapping.guarded === true) {
    if (!/\bZeroizeOnDrop\b|\bZeroizing\b|\bzeroize_option\b|\bzeroize\s*\(/u.test(scrubbed)) {
      issues.push(`guarded primitive ${mapping.nativeType} must implement ZeroizeOnDrop or unconditional zeroization`);
    }
  }
  return issues;
}

function validateSinglePrimitiveMapping(mapping, index, { ownerSet, mappedKeys, trackedFiles, readText, generatedScrubbed, report }) {
  if (!isPlainObject(mapping)) {
    report(`nativePrimitiveMappings[${index}] must be an object`);
    return null;
  }
  const { protoMessage, protoField, nativeType, ownerCrate, invariant, sourcePath = null, guarded = false } = mapping;
  if (typeof protoMessage !== "string" || protoMessage.length === 0 ||
      typeof protoField !== "string" || protoField.length === 0 ||
      typeof nativeType !== "string" || nativeType.length === 0 ||
      typeof ownerCrate !== "string" || ownerCrate.length === 0) {
    report(`nativePrimitiveMappings[${index}] requires protoMessage, protoField, nativeType, and ownerCrate`);
    return null;
  }
  if (!ownerSet.has(ownerCrate)) {
    report(`native primitive ${nativeType} owner crate ${ownerCrate} is not an authoritative shared library`, {
      symbol: nativeType, file: sourcePath,
    });
    return null;
  }
  if (!validateInvariantSpec(invariant)) {
    report(`native primitive ${nativeType} has invalid invariant specification ${String(invariant)}`, {
      symbol: nativeType, file: sourcePath,
    });
    return null;
  }
  const key = `${protoMessage}.${protoField}`;
  if (mappedKeys.has(key)) {
    report(`duplicate native primitive mapping for ${key}`, { symbol: nativeType });
    return null;
  }
  mappedKeys.add(key);

  if (sourcePath !== null) {
    if (!trackedFiles.has(sourcePath)) {
      report(`native primitive source ${sourcePath} is not tracked`, { file: sourcePath, symbol: nativeType });
    } else {
      for (const issue of verifyRustPrimitiveImplementation({ mapping: { nativeType, invariant, guarded }, sourceText: readText(sourcePath) })) {
        report(issue, { file: sourcePath, symbol: nativeType });
      }
    }
  }
  if (generatedScrubbed.length > 0) {
    const shortName = nativeType.split("::").at(-1);
    const refPattern = new RegExp(`\\b${escapeRegExpLiteral(shortName)}\\b`, "u");
    if (!generatedScrubbed.some(({ text }) => text.includes(nativeType) || refPattern.test(text))) {
      report(`generated Rust output does not reference schema-mapped native primitive ${nativeType} for ${key}`, {
        symbol: nativeType, classification: "missing-generator-capability",
      });
    }
  }
  return nativeType.split("::").at(-1);
}

export function verifyNativePrimitiveMappings({
  mappings = [],
  protoFiles = [],
  generatedRustPaths = [],
  allowedOwnerCrates = DEFAULT_PRIMITIVE_OWNER_CRATES,
  trackedFiles,
  readText,
  collector = null,
}) {
  const diagnostics = [];
  const approvedSymbols = new Set();
  const report = (message, extra = {}) => {
    const entry = {
      rule: "CONTRACT-004",
      rootCause: "invalid-native-primitive-mapping",
      remediation: "bind-authoritative-invariant-primitive",
      message,
      ...extra,
    };
    diagnostics.push(entry);
    collector?.add(entry);
  };
  if (!Array.isArray(mappings)) {
    report("nativePrimitiveMappings must be an array");
    return { ok: false, approvedSymbols, diagnostics };
  }
  const ownerSet = new Set(allowedOwnerCrates);
  const schemaAnnotations = [];
  for (const protoPath of protoFiles) {
    if (trackedFiles.has(protoPath)) {
      schemaAnnotations.push(...extractProtoPrimitiveAnnotations(protoPath, readText(protoPath)));
    }
  }
  const mappedKeys = new Set();
  const generatedScrubbed = generatedRustPaths
    .filter((path) => trackedFiles.has(path))
    .map((path) => ({ path, text: scrubRustCommentsAndStrings(readText(path)) }));

  for (const [index, mapping] of mappings.entries()) {
    const approved = validateSinglePrimitiveMapping(mapping, index, {
      ownerSet, mappedKeys, trackedFiles, readText, generatedScrubbed, report,
    });
    if (approved !== null) approvedSymbols.add(approved);
  }
  for (const ann of schemaAnnotations) {
    const key = `${ann.message}.${ann.field}`;
    if (!mappedKeys.has(key)) {
      report(`schema annotation on ${key} (${ann.file}:${ann.line}) has no verified nativePrimitiveMappings entry`, {
        file: ann.file,
        line: ann.line,
        authoritativeSource: ann.file,
        classification: "missing-generator-capability",
      });
    }
  }
  return { ok: diagnostics.length === 0, approvedSymbols, diagnostics };
}
