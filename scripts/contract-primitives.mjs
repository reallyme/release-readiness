// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import {
  escapeRegExpLiteral,
  scrubRustCommentsAndStrings,
} from "./core-scrub.mjs";
import { tokenize, MAX_DEPTH, MAX_SOURCE_BYTES } from "./protobuf-lex.mjs";
import { POLICY_ERROR_CODES, PolicyError } from "./diagnostics.mjs";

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

function invalidAnnotation() {
  throw new PolicyError(POLICY_ERROR_CODES.INVALID_DESCRIPTOR_SET, "malformed native primitive annotation");
}

function readFieldOptions(tokens) {
  const options = new Map();
  for (const part of tokens) {
    if (!part.length) continue;
    const key = part.slice(0, 5).map(t => t.value).join("");
    if (!["(reallyme.fixed_length)", "(reallyme.native_primitive)", "(reallyme.guarded)"].includes(key)) continue;
    if (options.has(key) || part[5]?.value !== "=" || !part[6]) invalidAnnotation();
    if (key === "(reallyme.native_primitive)") {
      if (part.length !== 7 || !part[6].literal) invalidAnnotation();
      options.set(key, part[6].literal);
    } else {
      const value = part.slice(6).map(t => t.value).join("");
      if (key === "(reallyme.guarded)") {
        if (!["true", "false"].includes(value)) invalidAnnotation();
        options.set(key, value === "true");
      } else {
        if (!/^[1-9]\d*$/u.test(value) || !Number.isSafeInteger(Number(value))) invalidAnnotation();
        options.set(key, Number(value));
      }
    }
  }
  return options;
}

function annotatedField(file, message, statement) {
  const open = statement.findIndex(t => t.value === "[");
  if (open < 0 || statement.at(-1)?.value !== "]") return null;
  const parts = [[]];
  for (const token of statement.slice(open + 1, -1)) {
    if (token.value === ",") parts.push([]);
    else parts.at(-1).push(token);
  }
  const options = readFieldOptions(parts);
  if (!options.size) return null;
  const offset = ["required", "optional", "repeated"].includes(statement[0].value) ? 1 : 0;
  if (!message || statement[offset + 2]?.value !== "=") invalidAnnotation();
  return {
    file, message, line: statement[0].line, field: statement[offset + 1].value,
    scalarKind: statement[offset].value,
    fixedLength: options.get("(reallyme.fixed_length)") ?? null,
    nativePrimitive: options.get("(reallyme.native_primitive)") ?? null,
    guarded: options.get("(reallyme.guarded)") ?? false,
  };
}

// Token boundaries keep punctuation in quoted options from altering the
// enclosing message or smuggling an annotation into a different field.
export function extractProtoPrimitiveAnnotations(protoPath, protoText) {
  if (Buffer.byteLength(protoText) > MAX_SOURCE_BYTES) invalidAnnotation();
  const tokens = tokenize(protoText, "proto", invalidAnnotation);
  const annotations = [];
  const scopes = [];
  let pkg = "";
  let statement = [];
  for (const token of tokens) {
    if (token.value === "{") {
      if (scopes.length >= MAX_DEPTH) invalidAnnotation();
      scopes.push(statement[0]?.value === "message" ? statement[1]?.value : null);
    } else if (token.value === "}") {
      if (!scopes.length) invalidAnnotation();
      scopes.pop();
    } else if (token.value === ";") {
      if (statement[0]?.value === "package") pkg = statement.slice(1).map(t => t.value).join("");
      const message = [pkg, ...scopes].filter(Boolean).join(".");
      const field = annotatedField(protoPath, message, statement);
      if (field) annotations.push(field);
    } else {
      statement.push(token);
      continue;
    }
    statement = [];
  }
  if (scopes.length || statement.length) invalidAnnotation();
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
  const declarations = [...scrubbed.matchAll(new RegExp(
    `\\bpub\\s+struct\\s+${typeName}\\s*(?:\\(([^{}]*?)\\)\\s*;|\\{([^{}]*)\\})`, "gu",
  ))];
  if (declarations.length !== 1) return ["expected exactly one public primitive declaration"];
  const [declaration] = declarations;
  const storage = (declaration[1] ?? declaration[2]).trim()
    .replace(/^pub(?:\([^)]*\))?\s+/u, "").replace(/^\w+\s*:(?!:)\s*/u, "")
    .replace(/,\s*$/u, "").replace(/\s+/gu, "");
  const guardedStorage = /^(?:zeroize::)?Zeroizing<(.+)>$/u.exec(storage);
  const fixed = INVARIANT_PATTERNS["fixed-length"].exec(mapping.invariant);
  if (fixed) {
    if ((guardedStorage?.[1] ?? storage) !== `[u8;${fixed[1]}]`) {
      issues.push(`primitive ${mapping.nativeType} weakens ${mapping.invariant} storage`);
    }
  } else if (mapping.invariant !== "guarded-secret") {
    issues.push("invariant has no supported implementation verifier");
  }
  if (mapping.invariant === "guarded-secret" || mapping.guarded === true) {
    const derives = /#\[derive\([^\]]*\bZeroizeOnDrop\b[^\]]*\)\]\s*$/u.test(scrubbed.slice(0, declaration.index));
    const implementsDrop = new RegExp(`\\bimpl\\s+(?:zeroize::)?ZeroizeOnDrop\\s+for\\s+${typeName}\\b`, "u");
    if (!guardedStorage && !derives && !implementsDrop.test(scrubbed)) {
      issues.push("guarded primitive requires type-specific zeroization");
    }
  }
  return issues;
}

function matchesAnnotation(mapping, annotation) {
  if (!annotation || annotation.scalarKind !== "bytes") return false;
  if (annotation.fixedLength !== null && mapping.invariant !== "fixed-length:" + annotation.fixedLength) return false;
  if (annotation.guarded && !mapping.guarded && mapping.invariant !== "guarded-secret") return false;
  return !annotation.nativePrimitive || annotation.nativePrimitive === mapping.nativeType;
}

function generatedFieldMatches(mapping, outputs) {
  const message = escapeRegExpLiteral(mapping.protoMessage.split(".").at(-1));
  const field = escapeRegExpLiteral(mapping.protoField);
  const type = escapeRegExpLiteral(mapping.nativeType);
  const record = new RegExp(`\\bpub\\s+struct\\s+${message}\\s*\\{([^{}]*)\\}`, "gu");
  const member = new RegExp(`\\bpub\\s+(?:r#)?${field}\\s*:\\s*(?:::)?${type}\\s*(?:,|$)`, "u");
  const matches = outputs.flatMap(({ text }) => [...text.matchAll(record)]);
  return matches.length === 1 && member.test(matches[0][1]);
}

function validateSinglePrimitiveMapping(mapping, index, { ownerSet, mappedKeys, annotations, trackedFiles, readText, generatedScrubbed, report }) {
  if (!isPlainObject(mapping)) {
    report(`nativePrimitiveMappings[${index}] must be an object`);
    return null;
  }
  const { protoMessage, protoField, nativeType, ownerCrate, invariant, sourcePath = null, guarded = false } = mapping;
  if (![protoMessage, protoField, nativeType, ownerCrate].every(value => typeof value === "string" && value.length)) {
    report(`nativePrimitiveMappings[${index}] requires protoMessage, protoField, nativeType, and ownerCrate`);
    return null;
  }
  if (!ownerSet.has(ownerCrate)) {
    report(`native primitive ${nativeType} owner crate ${ownerCrate} is not an authoritative shared library`, {
      symbol: nativeType, file: sourcePath,
    });
    return null;
  }
  if (!nativeType.startsWith(ownerCrate.replaceAll("-", "_") + "::") ||
      !/^\w+(?:::\w+)+$/u.test(nativeType) || typeof guarded !== "boolean") {
    report("native type must belong to the authoritative owner crate");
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

  if (!matchesAnnotation(mapping, annotations.get(key))) {
    report(`mapping for ${key} must match exactly one schema annotation`, { symbol: nativeType });
  }
  if (!sourcePath || !trackedFiles.has(sourcePath)) {
    report("native primitive requires a tracked implementation", { symbol: nativeType });
  } else {
    for (const issue of verifyRustPrimitiveImplementation({ mapping, sourceText: readText(sourcePath) })) {
      report(issue, { file: sourcePath, symbol: nativeType });
    }
  }
  if (generatedScrubbed.length && !generatedFieldMatches(mapping, generatedScrubbed)) {
    report(`generated field ${key} must use ${nativeType}`, {
      symbol: nativeType, classification: "missing-generator-capability",
    });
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
  if (!Array.isArray(mappings) || !mappings.length) {
    report("nativePrimitiveMappings must be a non-empty array");
    return { ok: false, approvedSymbols, diagnostics };
  }
  const ownerSet = new Set(DEFAULT_PRIMITIVE_OWNER_CRATES.filter(owner => allowedOwnerCrates.includes(owner)));
  const schemaAnnotations = [];
  for (const protoPath of protoFiles) {
    if (!trackedFiles.has(protoPath)) report("untracked primitive schema");
    else {
      schemaAnnotations.push(...extractProtoPrimitiveAnnotations(protoPath, readText(protoPath)));
    }
  }
  const annotations = new Map();
  for (const annotation of schemaAnnotations) {
    const key = annotation.message + "." + annotation.field;
    if (annotations.has(key)) report("ambiguous schema field " + key);
    annotations.set(key, annotation);
  }
  const mappedKeys = new Set();
  const generatedScrubbed = generatedRustPaths
    .filter((path) => trackedFiles.has(path))
    .map((path) => ({ path, text: scrubRustCommentsAndStrings(readText(path)) }));

  if (generatedScrubbed.length !== generatedRustPaths.length) report("untracked generated Rust output");
  for (const [index, mapping] of mappings.entries()) {
    const approved = validateSinglePrimitiveMapping(mapping, index, {
      ownerSet, mappedKeys, annotations, trackedFiles, readText, generatedScrubbed, report,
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
  if (diagnostics.length) approvedSymbols.clear();
  return { ok: diagnostics.length === 0, approvedSymbols, diagnostics };
}
