// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { hasRustWipe } from "./resource-guarantees.mjs";
import { posix } from "node:path";
import { extractTypeScriptPublishedApi } from "./typescript-api.mjs";
import {
  escapeRegExpLiteral,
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
  if (entry.path.endsWith(".rs")) {
    if (!hasRustWipe(source, escapedType)) {
      issues.push(`${entry.path} guarded storage ${entry.typeName} lacks type-specific zeroization`);
    }
    verifyGuardedTraits(entry, escapedType, source, issues);
  } else if (entry.requireDenySerializeImpl || entry.requireRedactedDebug || entry.forbidRawSerialize ||
      !/\bclearOwned\s*\(|\.fill\(\s*0\s*\)/u.test(source)) {
    issues.push("unsupported or missing guarded storage evidence");
  }
  return issues;
}

// Accept only the small denial and redaction bodies whose behavior can be
// established locally. Unrelated calls and conditional fallbacks prove nothing.
function traitMethods(source, type, trait, method) {
  const pattern = new RegExp(
    `\\bimpl(?:<[^>]+>)?\\s+(?:\\w+::)*${trait}\\s+for\\s+${type}\\s*\\{\\s*fn\\s+${method}\\b[^{}]*\\{([^{}]*)\\}\\s*\\}`,
    "gu",
  );
  return [...source.matchAll(pattern)].map(match => match[1].trim());
}

function verifyGuardedTraits(entry, type, source, issues) {
  const derived = trait => new RegExp(
    `#\\[derive\\([^)]*\\b${trait}\\b[^)]*\\)\\]\\s*(?:#\\[[^\\]]+\\]\\s*)*(?:pub\\s+)?(?:struct|enum)\\s+${type}\\b`, "u",
  ).test(source);
  if (entry.forbidRawSerialize || entry.requireDenySerializeImpl) {
    const hasImpl = new RegExp(`\\bimpl(?:<[^>]+>)?\\s+(?:\\w+::)*Serialize\\s+for\\s+${type}\\b`, "u").test(source);
    const bodies = traitMethods(source, type, "Serialize", "serialize");
    const denies = bodies.length === 1 &&
      /^Err\s*\(\s*(?:serde::ser::)?Error::custom\(\s*(?:\w+::)*[A-Z_]*ACCESS_DENIED\s*\)\s*\)$/u.test(bodies[0]);
    if (derived("Serialize") || ((hasImpl || entry.requireDenySerializeImpl) && !denies)) {
      issues.push("guarded storage must deny raw serialization for the declared type");
    }
  }
  if (entry.requireRedactedDebug) {
    const bodies = traitMethods(source, type, "Debug", "fmt");
    // The Rust scrubber blanks strings. No data expression may reach the formatter.
    if (derived("Debug") || bodies.length !== 1 || !/^\w+\.write_str\(\s*\)$/u.test(bodies[0])) {
      issues.push("guarded storage must provide a redacted Debug implementation");
    }
  }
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
  if (!Array.isArray(requireLimits) || !["inputBytes", "nestingDepth", "duplicateKeys"].every(limit => requireLimits.includes(limit))) {
    return ["canonical serialization requires input, nesting, and duplicate-key checks"];
  }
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
  const signature = new RegExp(
    "\\b(?:fn|func|fun|function)\\s+" + escapeRegExpLiteral(entry.entrypoint) +
    "\\s*\\(([^(){};]*)\\)\\s*(?:->|:)\\s*([^{};]+)\\{", "u",
  ).exec(source);
  const bindsReq = new RegExp("\\b" + escapeRegExpLiteral(entry.requestMessage) + "\\b", "u").test(signature?.[1] ?? "");
  const bindsRes = new RegExp(`\\b${escapeRegExpLiteral(entry.responseMessage)}\\b`, "u").test(signature?.[2] ?? "");
  if (!bindsReq || !bindsRes) {
    issues.push(`${entry.path} entrypoint ${entry.entrypoint} does not bind to ${entry.requestMessage}/${entry.responseMessage}`);
  }
  return issues;
}

function verifyPrivateAdapterBoundaryCapability(entry, { trackedFiles, readText }) {
  const issues = [];
  if (!isSafePath(entry.path) || !trackedFiles.has(entry.path)) {
    return [`private-adapter-boundary path ${String(entry.path)} is not a tracked file`];
  }
  if (typeof entry.packageManifestPath !== "string" ||
      posix.basename(entry.packageManifestPath) !== "package.json" ||
      !Array.isArray(entry.publicEntrypoints) || entry.publicEntrypoints.length === 0) {
    return ["private-adapter-boundary requires a package manifest and public entrypoints"];
  }
  if (!Array.isArray(entry.exports) || entry.exports.length === 0 ||
      entry.exports.some((name) => typeof name !== "string" || name.length === 0)) {
    return ["private-adapter-boundary requires a non-empty exports list"];
  }
  const manifest = entry.packageManifestPath;
  if (!trackedFiles.has(manifest) || !isSafePath(manifest)) return ["missing private adapter manifest"];
  const dir = posix.dirname(manifest);
  const local = posix.relative(dir, entry.path);
  if (local.startsWith("../") || !local.startsWith("src/")) return ["adapter must belong to the declared package"];
  try {
    const pkg = JSON.parse(readText(manifest));
    const roots = publicAdapterRoots(pkg, dir);
    if (!roots || roots.has(entry.path) || roots.size !== entry.publicEntrypoints.length ||
        entry.publicEntrypoints.some(path => !roots.has(path) || !trackedFiles.has(path))) {
      return ["private adapter requires complete, closed public entrypoints"];
    }
    const api = extractTypeScriptPublishedApi({
      packageDir: dir, trackedFiles, readText,
      packageJson: { exports: [...roots].map(path => "./" + posix.relative(dir, path)) },
    });
    if (api.symbols.some(sym => sym.file === entry.path || entry.exports.includes(sym.name))) {
      issues.push("published entrypoint exposes private adapter");
    }
  } catch {
    issues.push("could not resolve private adapter package exports");
  }
  return issues;
}

// Only the closed src/*.ts -> dist/* layout is unambiguous without a
// build manifest. Wildcards, alternate roots and subpath aliases need
// independent evidence of the emitted package surface.
function publicAdapterRoots(pkg, dir) {
  if (!isPlainObject(pkg?.exports) || !Object.hasOwn(pkg.exports, ".")) return null;
  const alternative = ["main", "module", "browser", "bin", "types", "typings", "typesVersions", "publishConfig"];
  if (alternative.some(key => Object.hasOwn(pkg, key))) return null;
  const roots = new Set();
  for (const [key, conditions] of Object.entries(pkg.exports)) {
    if (key.includes("*") || !isPlainObject(conditions) || !Object.keys(conditions).length) return null;
    for (const target of Object.values(conditions)) {
      const match = typeof target === "string" && /^\.\/dist\/([\w-]+(?:\/[\w-]+)*)\.(?:d\.ts|js)$/u.exec(target);
      if (!match) return null;
      roots.add(posix.join(dir, "src", match[1] + ".ts"));
    }
  }
  return roots;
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
    const scrubbed = scrubExecutableSource(entry.path, readText(entry.path));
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
  if (!Array.isArray(contract.capabilities) || contract.capabilities.length === 0) {
    report("architecture contract requires a capabilities array");
    return { ok: false, verifiedCapabilities, diagnostics };
  }
  for (const [index, entry] of contract.capabilities.entries()) {
    const handler = isPlainObject(entry) && typeof entry.kind === "string" && Object.hasOwn(CAPABILITY_HANDLERS, entry.kind) ? CAPABILITY_HANDLERS[entry.kind] : undefined;
    if (handler === undefined) {
      report(`capabilities[${index}] must declare a supported kind: ${SUPPORTED_CAPABILITY_KINDS.join(", ")}`);
      continue;
    }
    const [verifyFn, bucket] = handler;
    const issues = verifyFn(entry, { trackedFiles, readText });
    if (verifiedCapabilities[bucket].has(entry.path)) issues.push("duplicate capability declaration for path");
    if (issues.length === 0) verifiedCapabilities[bucket].set(entry.path, entry);
    for (const issue of issues) {
      report(issue, { file: typeof entry.path === "string" ? entry.path : null });
    }
  }
  if (diagnostics.length) for (const bucket of Object.values(verifiedCapabilities)) bucket.clear();
  return { ok: diagnostics.length === 0, verifiedCapabilities, diagnostics };
}

function authorizePrivateAdapterTokens(tokens, exportNames, allowed) {
  const allowedNames = new Set(exportNames);
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].value !== "export") continue;
    const declKind = tokens[i + 1]?.value;
    const declName = tokens[i + 2]?.value;
    if (["const", "function"].includes(declKind) && allowedNames.has(declName)) {
      allowed.add(i);
    }
  }
}

// Authorize ONLY the exact token indices proven by a verified architectural
// capability contract — never a blanket file exemption.
export function authorizeCapabilityTokens(path, tokens, language, capabilities) {
  const allowed = new Set();
  if (!capabilities) return allowed;
  // Storage, framing, and operation checks are additional obligations. A
  // matching name or call cannot establish the origin of a public API or
  // authorize serialization elsewhere in the module.
  const privateAdapter = capabilities.privateAdapters.get(path);
  if (privateAdapter && /^[cm]?[jt]sx?$/u.test(language)) {
    authorizePrivateAdapterTokens(tokens, privateAdapter.exports, allowed);
  }
  return allowed;
}
