// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { posix } from "node:path";
import {
  escapeRegExpLiteral,
  scrubCommentsForAssertion,
  scrubJavaScriptCommentsAndStrings,
  scrubProtoCommentsAndStrings,
  scrubRustCommentsAndStrings,
  scrubSlashCommentsAndStrings,
} from "./core-scrub.mjs";

// General, repository-agnostic architectural capability verification engine.
// Every structural verification operates on comment/string-scrubbed executable
// source so comments or string literals can never spoof compliance.
export const ARCHITECTURE_CONTRACT_PATH = ".github/architecture-contract.json";
export const ARCHITECTURE_CONTRACT_SCHEMA = 1;

export const SUPPORTED_CAPABILITY_KINDS = Object.freeze([
  "guarded-storage",
  "canonical-serialization-boundary",
  "schema-derived-operation",
  "private-adapter-boundary",
  "semantic-role",
]);

const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const isSafePath = (value) =>
  typeof value === "string" && value.length > 0 &&
  !value.startsWith("/") && !value.includes("\0") && !value.split("/").includes("..");

function scrubExecutableSource(path, rawText) {
  if (path.endsWith(".rs")) return scrubRustCommentsAndStrings(rawText);
  if (/\.[cm]?[jt]sx?$/iu.test(path)) return scrubJavaScriptCommentsAndStrings(rawText);
  if (path.endsWith(".proto")) return scrubProtoCommentsAndStrings(rawText);
  return scrubSlashCommentsAndStrings(rawText);
}

function verifyGuardedStorageCapability(entry, { trackedFiles, readText }) {
  const issues = [];
  if (!isSafePath(entry.path) || !trackedFiles.has(entry.path)) {
    return [`guarded-storage path ${String(entry.path)} is not a tracked file`];
  }
  if (typeof entry.typeName !== "string" || !/^[A-Z][A-Za-z0-9_]*$/u.test(entry.typeName)) {
    return ["guarded-storage requires a valid PascalCase typeName"];
  }
  const source = scrubExecutableSource(entry.path, readText(entry.path));
  const escapedType = escapeRegExpLiteral(entry.typeName);
  if (!new RegExp(`\\b(?:struct|class|enum)\\s+${escapedType}\\b`, "u").test(source)) {
    issues.push(`${entry.path} does not declare guarded storage type ${entry.typeName}`);
  }
  if (!/\bZeroizeOnDrop\b|\bZeroizing\b|\bzeroize\s*\(|\bclearOwned\b|\.fill\(\s*0\s*\)/u.test(source)) {
    issues.push(`${entry.path} guarded storage ${entry.typeName} lacks unconditional zeroization`);
  }
  if (entry.forbidRawSerialize === true) {
    if (/#\[derive\([^)]*\bSerialize\b[^)]*\)\]/u.test(source)) {
      issues.push(`${entry.path} guarded storage ${entry.typeName} must not derive Serialize`);
    }
    const deniesSerialize =
      new RegExp(`\\bimpl(?:<[^>]+>)?\\s+(?:serde::)?Serialize\\s+for\\s+${escapedType}\\b`, "u").test(source) &&
      /\bErr\s*\(\s*(?:serde::ser::Error::custom|.*ACCESS_DENIED)/u.test(source);
    if (entry.requireDenySerializeImpl === true && !deniesSerialize) {
      issues.push(`${entry.path} guarded storage ${entry.typeName} must unconditionally deny serde::Serialize`);
    }
  }
  if (entry.requireRedactedDebug === true) {
    if (/#\[derive\([^)]*\bDebug\b[^)]*\)\]/u.test(source)) {
      issues.push(`${entry.path} guarded storage ${entry.typeName} must redact Debug instead of deriving it`);
    }
    if (!new RegExp(`\\bimpl(?:<[^>]+>)?\\s+(?:(?:core|std)::fmt::)?Debug\\s+for\\s+${escapedType}\\b`, "u").test(source)) {
      issues.push(`${entry.path} guarded storage ${entry.typeName} requires an explicit redacted Debug implementation`);
    }
  }
  return issues;
}

function verifyCanonicalSerializationCapability(entry, { trackedFiles, readText }) {
  const issues = [];
  if (!isSafePath(entry.path) || !trackedFiles.has(entry.path)) {
    return [`canonical-serialization-boundary path ${String(entry.path)} is not a tracked file`];
  }
  if (!isSafePath(entry.schemaPath) || !entry.schemaPath.endsWith(".proto") || !trackedFiles.has(entry.schemaPath)) {
    return ["canonical-serialization-boundary requires a tracked .proto schemaPath"];
  }
  const source = scrubExecutableSource(entry.path, readText(entry.path));
  const requireLimits = entry.requiredLimits ?? ["inputBytes", "nestingDepth", "duplicateKeys"];
  if (requireLimits.includes("inputBytes") &&
      !/\b(?:len\(\)\s*>|max_bytes|MAX_[A-Z0-9_]*BYTES|budget\.input|byteLength\s*>)/u.test(source)) {
    issues.push(`${entry.path} canonical serialization boundary lacks explicit input-size bound check`);
  }
  if (requireLimits.includes("nestingDepth") &&
      !/\b(?:depth|MAX_[A-Z0-9_]*DEPTH|recursion_limit|checked_add\(\s*1\s*\))/u.test(source)) {
    issues.push(`${entry.path} canonical serialization boundary lacks explicit nesting-depth check`);
  }
  if (requireLimits.includes("duplicateKeys") &&
      !/\b(?:duplicate|DUPLICATE|seen_keys|reject_duplicate)/iu.test(source)) {
    issues.push(`${entry.path} canonical serialization boundary lacks duplicate-key rejection`);
  }
  if (typeof entry.targetGeneratedMessage === "string" && entry.targetGeneratedMessage.length > 0) {
    const schema = scrubProtoCommentsAndStrings(readText(entry.schemaPath));
    const escapedMsg = escapeRegExpLiteral(entry.targetGeneratedMessage);
    if (!new RegExp(`\\bmessage\\s+${escapedMsg}\\s*\\{`, "u").test(schema)) {
      issues.push(`${entry.schemaPath} does not define targetGeneratedMessage ${entry.targetGeneratedMessage}`);
    }
    if (!new RegExp(`\\b${escapedMsg}\\b`, "u").test(source)) {
      issues.push(`${entry.path} does not delegate into generated message ${entry.targetGeneratedMessage}`);
    }
  }
  return issues;
}

function verifySchemaDerivedOperationCapability(entry, { trackedFiles, readText }) {
  const issues = [];
  if (!isSafePath(entry.path) || !trackedFiles.has(entry.path)) {
    return [`schema-derived-operation path ${String(entry.path)} is not a tracked file`];
  }
  if (!isSafePath(entry.schemaPath) || !entry.schemaPath.endsWith(".proto") || !trackedFiles.has(entry.schemaPath)) {
    return ["schema-derived-operation requires a tracked .proto schemaPath"];
  }
  if (typeof entry.requestMessage !== "string" || typeof entry.responseMessage !== "string" ||
      typeof entry.entrypoint !== "string") {
    return ["schema-derived-operation requires requestMessage, responseMessage, and entrypoint"];
  }
  const schema = scrubProtoCommentsAndStrings(readText(entry.schemaPath));
  const source = scrubExecutableSource(entry.path, readText(entry.path));
  for (const msg of [entry.requestMessage, entry.responseMessage]) {
    if (!new RegExp(`\\bmessage\\s+${escapeRegExpLiteral(msg)}\\s*\\{`, "u").test(schema)) {
      issues.push(`${entry.schemaPath} does not declare operation message ${msg}`);
    }
  }
  if (!new RegExp(`\\b(?:fn|function|func|fun|const)\\s+${escapeRegExpLiteral(entry.entrypoint)}\\b`, "u").test(source)) {
    issues.push(`${entry.path} does not define schema-derived entrypoint ${entry.entrypoint}`);
  }
  const bindsReq = new RegExp(`\\b${escapeRegExpLiteral(entry.requestMessage)}\\b`, "u").test(source);
  const bindsRes = new RegExp(`\\b${escapeRegExpLiteral(entry.responseMessage)}\\b`, "u").test(source);
  if (!bindsReq && !bindsRes) {
    issues.push(`${entry.path} entrypoint ${entry.entrypoint} does not bind to ${entry.requestMessage}/${entry.responseMessage}`);
  }
  return issues;
}

function verifyPrivateAdapterBoundaryCapability(entry, { trackedFiles, readText }) {
  const issues = [];
  if (!isSafePath(entry.path) || !trackedFiles.has(entry.path)) {
    return [`private-adapter-boundary path ${String(entry.path)} is not a tracked file`];
  }
  if (!Array.isArray(entry.exports) || entry.exports.length === 0 ||
      entry.exports.some((name) => typeof name !== "string" || name.length === 0)) {
    return ["private-adapter-boundary requires a non-empty exports list"];
  }
  const baseName = posix.basename(entry.path, posix.extname(entry.path));
  if (typeof entry.packageManifestPath === "string") {
    if (!isSafePath(entry.packageManifestPath) || !trackedFiles.has(entry.packageManifestPath)) {
      return [`private-adapter-boundary manifest ${entry.packageManifestPath} is not tracked`];
    }
    if (entry.packageManifestPath.endsWith("package.json")) {
      let pkg;
      try {
        pkg = JSON.parse(readText(entry.packageManifestPath));
      } catch {
        return [`${entry.packageManifestPath} is not valid JSON`];
      }
      if (!isPlainObject(pkg.exports) && pkg.private !== true) {
        issues.push(`${entry.packageManifestPath} must declare a closed exports map or private: true`);
      }
      const serializedExports = JSON.stringify(pkg.exports ?? {});
      if (serializedExports.includes(`/${baseName}`) || serializedExports.includes(`"./${baseName}"`)) {
        issues.push(`${entry.packageManifestPath} exposes private adapter ${entry.path} in package exports`);
      }
    }
  }
  const escapedBase = escapeRegExpLiteral(baseName);
  for (const publicFile of Array.isArray(entry.publicEntrypoints) ? entry.publicEntrypoints : []) {
    if (!isSafePath(publicFile) || !trackedFiles.has(publicFile)) {
      issues.push(`private-adapter-boundary publicEntrypoint ${publicFile} is not tracked`);
      continue;
    }
    const text = scrubCommentsForAssertion(publicFile, readText(publicFile));
    if (new RegExp(`\\bexport\\b[^;\\n]*${escapedBase}\\b`, "u").test(text) ||
        new RegExp(`\\bpub\\s+use\\b[^;\\n]*${escapedBase}\\b`, "u").test(text)) {
      issues.push(`public entrypoint ${publicFile} re-exports private adapter ${entry.path}`);
    }
  }
  return issues;
}

function verifySemanticRoleCapability(entry, { trackedFiles, readText }) {
  const issues = [];
  if (!isSafePath(entry.path) || !trackedFiles.has(entry.path)) {
    return [`semantic-role path ${String(entry.path)} is not a tracked file`];
  }
  const allowedRoles = new Set([
    "android-conformance-launcher",
    "error-projection",
    "wasm-bridge",
    "ffi-bridge",
    "jni-bridge",
  ]);
  if (!allowedRoles.has(entry.role)) return [`unsupported semantic-role: ${String(entry.role)}`];
  if (typeof entry.justification !== "string" || entry.justification.trim().length < 24) {
    issues.push(`semantic-role ${entry.role} on ${entry.path} requires a concrete architectural justification (>=24 chars)`);
  }
  if (!Array.isArray(entry.evidenceNeedles) || entry.evidenceNeedles.length === 0) {
    issues.push(`semantic-role ${entry.role} on ${entry.path} requires verifiable structural evidenceNeedles`);
  } else {
    const scrubbed = scrubCommentsForAssertion(entry.path, readText(entry.path));
    for (const needle of entry.evidenceNeedles) {
      if (typeof needle !== "string" || needle.length === 0 || !scrubbed.includes(needle)) {
        issues.push(`${entry.path} failed semantic-role ${entry.role} structural evidence check: missing ${JSON.stringify(needle)}`);
      }
    }
  }
  return issues;
}

const CAPABILITY_HANDLERS = Object.freeze({
  "guarded-storage": [verifyGuardedStorageCapability, "guardedStorage"],
  "canonical-serialization-boundary": [verifyCanonicalSerializationCapability, "canonicalSerialization"],
  "schema-derived-operation": [verifySchemaDerivedOperationCapability, "schemaDerivedOperations"],
  "private-adapter-boundary": [verifyPrivateAdapterBoundaryCapability, "privateAdapters"],
  "semantic-role": [verifySemanticRoleCapability, "semanticRoles"],
});

export function verifyArchitectureCapabilities({
  contract,
  trackedFiles,
  readText,
  collector = null,
}) {
  const diagnostics = [];
  const verifiedCapabilities = {
    guardedStorage: new Map(),
    canonicalSerialization: new Map(),
    schemaDerivedOperations: new Map(),
    privateAdapters: new Map(),
    semanticRoles: new Map(),
  };
  const report = (message, extra = {}) => {
    const entry = {
      rule: "CONTRACT-005",
      rootCause: "unverified-capability-contract",
      remediation: "declare-and-verify-general-capability",
      message,
      ...extra,
    };
    diagnostics.push(entry);
    collector?.add(entry);
  };

  if (!isPlainObject(contract) || contract.schema !== ARCHITECTURE_CONTRACT_SCHEMA) {
    report(`architecture contract must be an object with schema: ${ARCHITECTURE_CONTRACT_SCHEMA}`);
    return { ok: false, verifiedCapabilities, diagnostics };
  }
  if (!Array.isArray(contract.capabilities)) {
    report("architecture contract requires a capabilities array");
    return { ok: false, verifiedCapabilities, diagnostics };
  }
  for (const [index, entry] of contract.capabilities.entries()) {
    const handler = isPlainObject(entry) ? CAPABILITY_HANDLERS[entry.kind] : undefined;
    if (handler === undefined) {
      report(`capabilities[${index}] must declare a supported kind: ${SUPPORTED_CAPABILITY_KINDS.join(", ")}`);
      continue;
    }
    const [verifyFn, bucket] = handler;
    const issues = verifyFn(entry, { trackedFiles, readText });
    if (issues.length === 0) verifiedCapabilities[bucket].set(entry.path, entry);
    for (const issue of issues) {
      report(issue, { file: typeof entry.path === "string" ? entry.path : null });
    }
  }
  return { ok: diagnostics.length === 0, verifiedCapabilities, diagnostics };
}

function authorizeGuardedTokens(tokens, allowed) {
  for (let i = 0; i < tokens.length; i++) {
    if (["Serialize", "Serializer"].includes(tokens[i].value)) allowed.add(i);
  }
}

function authorizeFramingTokens(tokens, allowed) {
  for (let i = 0; i < tokens.length; i++) {
    if (["serde_json", "Deserializer", "DeserializeSeed", "Deserialize"].includes(tokens[i].value)) {
      allowed.add(i);
    }
  }
}

function authorizeOperationTokens(tokens, entrypoint, allowed) {
  const fnKeywords = new Set(["fn", "function", "func", "fun", "const"]);
  for (let i = 0; i < tokens.length; i++) {
    if (!fnKeywords.has(tokens[i].value) || tokens[i + 1]?.value !== entrypoint) continue;
    allowed.add(i);
    if (i > 0 && ["pub", "export", "public"].includes(tokens[i - 1].value)) allowed.add(i - 1);
  }
}

function authorizePrivateAdapterTokens(tokens, exportNames, allowed) {
  const allowedNames = new Set(exportNames);
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].value !== "export") continue;
    const declKind = tokens[i + 1]?.value;
    const declName = tokens[i + 2]?.value;
    if (["const", "function", "type", "interface"].includes(declKind) && allowedNames.has(declName)) {
      allowed.add(i);
    }
  }
}

// Authorize ONLY the exact token indices proven by a verified architectural
// capability contract — never a blanket file exemption.
export function authorizeCapabilityTokens(path, tokens, language, capabilities) {
  const allowed = new Set();
  if (!capabilities) return allowed;
  const guarded = capabilities.guardedStorage.get(path);
  if (guarded && language === "rs" && guarded.requireDenySerializeImpl === true) {
    authorizeGuardedTokens(tokens, allowed);
  }
  if (capabilities.canonicalSerialization.has(path) && language === "rs") {
    authorizeFramingTokens(tokens, allowed);
  }
  const derivedOp = capabilities.schemaDerivedOperations.get(path);
  if (derivedOp) authorizeOperationTokens(tokens, derivedOp.entrypoint, allowed);
  const privateAdapter = capabilities.privateAdapters.get(path);
  if (privateAdapter && /^[cm]?[jt]sx?$/u.test(language)) {
    authorizePrivateAdapterTokens(tokens, privateAdapter.exports, allowed);
  }
  return allowed;
}
