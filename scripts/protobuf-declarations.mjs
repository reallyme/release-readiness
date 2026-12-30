// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { tokenize, MAX_DEPTH, hasUnreboundTomllib, checkJson, TYPE_KEYWORDS, nameKey, CONTRACT_SUFFIX } from "./protobuf-lex.mjs";
import { certificateView } from "./protobuf-cose.mjs";
import { distinctNativeState, matchingOwners, privateTransport } from "./rust-native-state.mjs";
import { localModuleNames, roleExport } from "./javascript-roles.mjs";
import { pythonOperationFinding, installedOneofApi } from "./protobuf-python-operations.mjs";
import { checkRecordShapes, runtimeEnum, pythonCodecSites, rpcBindingCandidate } from "./protobuf-ownership.mjs";
export { indexContracts } from "./protobuf-schema.mjs";
export { addSchema, ownershipEvidence, outputEvidence } from "./protobuf-ownership.mjs";
import { nextApplicationFile, nextStaticRoute, nextFrameworkExport, runtimeNamespace } from "./protobuf-framework.mjs";
import {
  kotlinJoseExceptions, kotlinBase64Calls, fuzzJsonUse, fixtureJson,
  hasRestrictedRustVisibility, isPrivateRustStructField, privateRuntimeState, tracingFormat,
  smokePath, launcher, joseActivity,
} from "./protobuf-runtime.mjs";
import { rustTestFixtureIndices, stagedCallback } from "./rust-fixtures.mjs";
import { authorizeCapabilityTokens } from "./architecture-capabilities.mjs";
import { privatePackageDeclaration, verificationTool } from "./protobuf-package-surface.mjs";
import { codecPrimitives, storageBindings } from "./protobuf-json.mjs";
import { bindFunctions, errorVariantSites, nativeDeclarations, rustRecordRole } from "./protobuf-rust.mjs";
import { privateCryptoHelperExport } from "./protobuf-typescript.mjs";

/** @typedef {import("./protobuf-lex.mjs").Token} Token
 * @typedef {readonly Token[]} Tokens
 * @typedef {import("./protobuf-ownership.mjs").Report} Reject
 * @typedef {ReadonlySet<number>} Indices
 * @typedef {ReadonlyMap<string, Indices>} FileIndices
 * @typedef {Readonly<{
 *   operations: ReadonlySet<string>, requests: ReadonlySet<string>, rpcPairs: ReadonlySet<string>,
 *   nextApplications: unknown, joseSdkCodes: ReadonlySet<string>, rustProjections: FileIndices,
 *   projectedApi?: ReturnType<typeof import("./mixed-projections.mjs").projectedApi>,
 *   nativeExercises?: FileIndices, goDecoders?: FileIndices,
 *   sdkBindings: FileIndices, verifiedCapabilities?: unknown, packagePrivate: ReadonlyMap<string, ReadonlySet<string>>,
 *   localState?: ReadonlySet<string>, generatorInputs?: ReadonlySet<string>, fuzzManifest?: string, schemaNative: ReadonlyMap<string, unknown>, native: unknown,
 *   checks: {sources: ReadonlyMap<string, unknown>, methods?: ReadonlyMap<string, unknown>},
 *   references: ReturnType<typeof import("./protobuf-bindings.mjs").generatedBindings>,
 *   typescript: ReturnType<typeof import("./protobuf-typescript.mjs").typescriptBindings>,
 *   cryptoHelpers?: ReadonlyMap<string, unknown>, reviewedRust: FileIndices,
 *   primitiveSites: FileIndices, scriptHelpers?: Readonly<{
 *     roles: ReadonlyMap<string, "test" | "tool">,
 *     assertions: (path: string, tokens: Tokens) => {sites: Indices, uncertain: Indices, independent?: Indices, host?: number | undefined, assertions?: Indices, compilerUnavailable?: boolean} | undefined
 *   }>, proofs?: ReadonlySet<string>,
 *   stringData: ReturnType<typeof import("./rust-string-data.mjs").rustStringData>,
 *   visibility: {internal: FileIndices, oracles?: FileIndices, native: import("./rust-native-evidence.mjs").NativeBindings,
 *     options: ReadonlyMap<string,string>, staged: ReadonlyMap<string, ReadonlySet<string>>,
 *     unknown: ReadonlyMap<string, import("./rust-visibility.mjs").UnknownVisibility>},
 *   recordUnknownVisibility: (path: string, token: Token) => void,
 *   python: import("./protobuf-package-surface.mjs").PythonAnalysis,
 *   rustProbes: ReadonlySet<string>, rustTests: ReadonlySet<string>,
 *   kotlinTests: ReturnType<typeof import("./protobuf-kotlin-tests.mjs").kotlinTestEvidence>,
 *   launcher: boolean, joseFixture: boolean
 * }> & import("./protobuf-ownership.mjs").Ownership} Contract
 * @typedef {Readonly<{path: string, tokens: Tokens, language: string, contract: Contract,
 *   rejectAt: Reject}>} Source
 * @typedef {{scopes: string[], parens: number, restricted: boolean, override: boolean, pending?: string}} Scope
 * @typedef {Readonly<{i: number, token: Token, value: string, before?: string, after?: string, authorized: boolean,
 *   rustImport: boolean}>} Site
 */
const KOTLIN_DECLARATIONS = new Set(["fun", "val", "var", "class", "interface", "typealias", "object", "constructor"]);
const FUNCTION_KEYWORDS = new Set(["fn", "func", "fun", "function"]);
const IDENTIFIER = /^[A-Za-z_]\w*$/u;
const PUBLIC_API = "handwritten public API";
export { projectedApi } from "./mixed-projections.mjs";

/** @param {Source} source @param {Scope} state @param {number} i @param {string} name @param {boolean} hasRecord */
function contractMatch(source, state, i, name, hasRecord) {
  const { contract, tokens, language, path } = source, { names } = contract;
  const key = nameKey(name), base = key.replace(/(?:dto|model|wire|record|data)$/u, "");
  const owners = matchingOwners(names, key, base);
  if (owners && distinctNativeState(source, i, name, owners)) return;
  if (base !== key && names.has(base)) return "schema";
  if (names.has(key)) return language === "rs" && contract.visibility.native.separateHandle(path, i, tokens, names.get(key)) ? undefined : "schema";
  if (!CONTRACT_SUFFIX.test(name) || privateTransport(source, i, name)) return;
  if (contract.typescript.disposition(path, tokens, i, name)) return;
  if (runtimeEnum(language, tokens, i, names, () => contract.references.parentTokens(path))) return;
  if (language === "rs" && ["type", "struct"].includes(tokens[i]?.value ?? "")) return rustRecordRole(source, state, i, name, hasRecord);
  if (language === "py" && /(?:Policy|Contract)$/u.test(name) && contract.python.scopes.get(path)?.managed.has(tokens[i]?.line ?? 0)) return;
  if (!state.scopes.length && runtimeNamespace(language, tokens, i)) return;
  return "suffix";
}
/** @param {Source} source */
function rustEvidence({ path, tokens, contract, rejectAt }) {
  /** @param {string} code */
  const lex = code => tokenize(code, "rs", rejectAt);
  const primitives = codecPrimitives(path, tokens, contract, lex, rejectAt);
  // A linkage attribute on a private function may still expose an ABI symbol.
  const bindings = nativeDeclarations(tokens, rejectAt, MAX_DEPTH, contract.schemaNative.get(path) ?? contract.native,
    contract.rustProbes.has(path));
  for (const index of contract.visibility.native.bindings.get(path) ?? []) bindings.add(index);
  contract.references.constants(path, tokens, bindings);
  const emitted = contract.references.generatorOutput(path, tokens, bindings);
  bindFunctions(tokens, contract.checks.sources.get(path), bindings, contract.checks.methods?.get(path));
  storageBindings(path, tokens, contract, lex, bindings);
  const runtime = contract.references.runtimeScope(path, tokens);
  const errors = errorVariantSites(tokens);
  return {
    runtime, tracing: (/** @type {number} */ i) => tracingFormat(runtime, i) && contract.references.tracingSubscriber(path),
    verifiedOperation: (/** @type {number} */ i) => primitives.verified?.has(i) || contract.visibility.native.delegates?.get(path) === i,
    primitives, bindings, emitted, fixtures: rustTestFixtureIndices(tokens, contract.proofs?.has(path), contract.rustTests.has(path)),
    codec: (/** @type {number} */ i) => errors.has(i) || primitives.verified?.has(i) || emitted?.codecs.has(i),
    stringData: contract.stringData(path, tokens), fuzz: fuzzJsonUse(path, tokens, contract.fuzzManifest) };
}

// Quoting a path for a tool's stderr is diagnostic escaping. Keep the
// entire sink closed so a return value, wrapper or rebound logger cannot
// turn the same call into a transport codec.
/** @param {string} path @param {Tokens} tokens */
function pathDiagnostics(path, tokens) {
  const sites = new Set();
  if (!verificationTool(path)) return sites;
  for (const [i, token] of tokens.entries()) {
    if (["export", "exports", "module"].includes(token.value)) return new Set();
    if (token.value !== "console") continue;
    if (i && ![";", "{", "}", ")"].includes(tokens[i - 1].value)) return new Set();
    const output = tokens.slice(i, i + 7).map(part => part.value).join("");
    if (output === "console.log(<literal>);" || output === "console.error(<literal>);") continue;
    const call = tokens.slice(i, i + 11).map(part => part.value).join("");
    if (call !== "console.error(JSON.stringify(path))" || tokens[i + 11]?.value !== ";") return new Set();
    sites.add(i + 4);
  }
  return sites;
}
/** @param {Source} source @param {string} text */
function declarationEvidence(source, text) {
  const { path, tokens, language, contract, rejectAt } = source;
  const javascript = /^[cm]?[jt]sx?$/u.test(language);
  const nextFile = javascript ? nextApplicationFile(path, contract.nextApplications) : undefined;
  const projected = language === "kt" && path === "packages/kotlin/src/main/kotlin/me/really/jose/Errors.kt"
    ? kotlinJoseExceptions(tokens, contract.joseSdkCodes, rejectAt)
    : language === "rs" ? contract.rustProjections.get(path) : contract.sdkBindings.get(path);
  const rust = language === "rs" ? rustEvidence(source) : undefined;
  const capabilities = authorizeCapabilityTokens(path, tokens, language, contract.verifiedCapabilities);
  return {
    records: checkRecordShapes(tokens, contract, language, rejectAt, contract.proofs?.has(path), rust?.emitted?.records, (i, owners) =>
      contract.visibility.native.accessorView(path, i, owners) || certificateView(path, tokens, i, projected, owners)),
    writer: javascript ? contract.typescript.writer(path, tokens, (/** @type {string} */ text) => tokenize(text, "ts", rejectAt)) : undefined,
    locals: javascript && contract.scriptHelpers?.roles.has(path) ? localModuleNames(tokens) : undefined,
    assertions: javascript ? contract.scriptHelpers?.assertions(path, tokens) : undefined,
    verifiedCalls: javascript ? pathDiagnostics(path, tokens) :
      contract.goDecoders?.get(path),
    python: language === "py" ? pythonCodecSites(contract.python.scopes.get(path), tokens) : undefined,
    validators: javascript ? contract.typescript.validators(path, tokens, text) : undefined,
    javascript, nextFile, staticRoute: nextFile && nextStaticRoute(nextFile.file, tokens),
    swift: language === "swift" ? contract.references.swift(tokens) : undefined,
    kotlinTest: language === "kt" || language === "swift" ? contract.kotlinTests.get(path) : undefined,
    base64: language === "kt" ? kotlinBase64Calls(tokens) : undefined,
    kotlin: language === "kt" ? contract.references.kotlin(tokens) : undefined,
    unreboundTomllib: language === "py" && hasUnreboundTomllib(tokens),
    rust, projected, capabilities,
  };
}
/** @typedef {ReturnType<typeof declarationEvidence>} Evidence */
/** @param {Evidence} evidence @param {number} index */
function pendingGuard({ rust }, index) {
  if (rust?.primitives.pending?.has(index)) return { guardedCodec: rust.primitives.directory };
}
/** @param {Source} source @param {Evidence} evidence @param {Site} site */
function inspectSerialization({ path, contract, language, tokens, rejectAt }, evidence, site) {
  const { i, token, value, before, after, authorized } = site;
  const { rust, unreboundTomllib, assertions: script } = evidence;
  if (authorized || rust?.codec(i) || rust?.fixtures?.has(i)) return;
  if (evidence.kotlinTest?.fixtures.has(i) || rust?.stringData?.has(i) || evidence.base64?.has(i)) return;
  if (evidence.verifiedCalls?.has(i) || rust?.tracing(i)) return;
  if (token.offset !== undefined && (script?.sites.has(token.offset) ||
      evidence.validators?.has(token.offset) || evidence.python?.has(token.offset))) return;
  if (value === "serde_json" && rust?.fuzz?.(i)) return;
  if (contract.references.catalog?.literal(path, token)) return;
  if (contract.joseFixture && fixtureJson(path, tokens, i)) return;
  const dependency = token.offset !== undefined && script?.uncertain.has(token.offset)
    ? "generator-quote" : pendingGuard(evidence, i);
  /** @type {Reject} */
  const report = (line, reason, conflict) => {
    if (value === "JSON" && script?.compilerUnavailable) return rejectAt(line, reason, "tool-compiler", i);
    const assertion = conflict === "codec-fragment" && token.offset !== undefined && script?.assertions?.has(token.offset);
    rejectAt(line, reason, dependency ?? (assertion ? "codec-assertion" : conflict), i);
  };
  checkJson(token, before, after, language, report, { tokens, index: i, unreboundTomllib, rustImport: site.rustImport });
}
/** @param {Source} source @param {Scope} state @param {Site} site */
function advanceScope({ language, rejectAt }, state, { value, token, before }) {
  if (value === "(") state.parens++;
  if (value === ")") state.parens--;
  if (value === "{") {
    if (state.scopes.length >= MAX_DEPTH) rejectAt(token.line, "source nesting limit exceeded");
    state.scopes.push(state.pending ?? "block");
  } else if (value === "}") state.scopes.pop();
  if (["{", "}", ";", "="].includes(value)) {
    if (value !== "=" || state.pending !== "implementation") state.pending = undefined;
    state.restricted = false;
    state.override = false;
    return false;
  }
  if (["internal", "private", "fileprivate"].includes(value)) state.restricted = true;
  if (value === "override" || (language === "java" && value === "Override" && before === "@")) state.override = true;
  return true;
}
/** @param {Source} source @param {Scope} state @param {Site} site */
function rustScope({ tokens, contract, path }, state, { value, i, after }) {
  if (value === "type" && state.scopes.at(-1) === "implementation" && tokens[i + 2]?.value === "=") return false;
  // An abstract associated type names a slot. Concrete aliases remain governed.
  if (value === "type" && state.scopes.at(-1) === "trait" && tokens[i + 2]?.value === ";") return false;
  if (value === "impl" && tokens[i - 1]?.value !== ">" && !state.parens) state.pending = "implementation";
  if (!after || !IDENTIFIER.test(after) || !state.scopes.every(scope => scope === "mod")) return true;
  if (value === "mod") state.pending = "mod";
  if (value === "trait") state.pending = "trait";
  if (value === "struct" && state.parens === 0 &&
      (contract.visibility.internal.get(path)?.has(i - 1) ||
       hasRestrictedRustVisibility(tokens, i, { allowQualifiers: false, allowOpenBrace: state.scopes.length > 0 }))) {
    state.pending = "privateStruct";
  }
  return true;
}
/** @param {Source} source @param {Evidence} evidence @param {Scope} state @param {Site} site */
function inspectType(source, evidence, state, site) {
  const { tokens, language } = source;
  const { i, value, after, before, token } = site;
  if (site.authorized || !TYPE_KEYWORDS.has(value) || !after || before === "." || before === "import") return;
  if (value === "type" && evidence.javascript && !["=", "<"].includes(tokens[i + 2]?.value ?? "")) return;
  const match = contractMatch(source, state, i, after, evidence.records.has(i));
  const runtime = evidence.rust?.runtime ?? tokens;
  if (match === "service" && (evidence.rust?.fixtures?.has(i) || source.contract.references.serviceAdapter(source.path, runtime, i))) return;
  const record = evidence.records.get(i);
  if (match === "schema" && language === "rs" && state.pending === "privateStruct" &&
      privateRuntimeState(runtime, i, record, source.contract.proofs?.has(source.path))) return;
  if (match) reportContract(match, record, source, token, after, evidence.assertions?.host);
  if (language === "kt" || language === "swift") state.pending = state.restricted ? "private" : "type";
}
/** @param {NonNullable<ReturnType<typeof contractMatch>>} match
 * @param {import("./protobuf-ownership.mjs").RecordEvidence | undefined} record
 * @param {Source} source @param {Token} token @param {string} name @param {number | undefined} host */
function reportContract(match, record, { path, contract, language, rejectAt }, token, name, host) {
  if (match === "schema" && language === "ts" && token.value === "class" && !record &&
      host !== undefined && host === token.offset) return;
  if (!record && contract.references.catalog?.type(path, token, name, match)) return;
  const line = token.line;
  const uncertain = match === "service" || match === "options";
  // A field match has already been reported with its own ownership evidence.
  if (uncertain && record === "shape") return;
  const conflict = record === "shape" ? undefined : record;
  rejectAt(line, "duplicate or handwritten contract type", uncertain ? match : conflict);
}

/** @param {Source} source @param {Evidence} evidence @param {Scope} state @param {Site} site */
function rustApi({ path, tokens, contract }, { rust }, { scopes, parens }, { i, value, authorized, after }) {
  if (authorized || value !== "pub" || contract.visibility.internal.get(path)?.has(i)) return false;
  if (contract.visibility.oracles?.get(path)?.has(i) || contract.reviewedRust.get(path)?.has(i)) return false;
  if (rust?.bindings.has(i) || contract.primitiveSites.get(path)?.has(i) || contract.visibility.staged.has(path)) return false;
  if (after === "use") {
    // An unchanged re-export preserves the original declaration. Aliases
    // introduce a second interface and require their own schema authority.
    for (let j = i + 2; j < tokens.length; j++) {
      const part = tokens[j]?.value;
      if (part === ";") return false;
      if (part === "as" || part === "pub") return true;
    }
    return true;
  }
  return after !== "(" && after !== "mod" && !isPrivateRustStructField(tokens, i, scopes, parens);
}

/** @param {Source} source @param {number} index */
function directReExport({ path, tokens, contract }, index) {
  let j = index + 1;
  if (tokens[j]?.value === "type") j++;
  if (tokens[j]?.value === "{") {
    while (j < tokens.length && !["}", "as", "export", ";"].includes(tokens[j]?.value ?? "")) j++;
    if (tokens[j]?.value !== "}") return false;
  } else if (tokens[j]?.value !== "*") return false;
  return tokens[j + 1]?.value === "from" && contract.typescript.module(path, tokens[j + 2]?.literal, tokens[index]?.offset);
}

/** @param {Source} source @param {Evidence} evidence @param {Scope} state @param {number} i */
function approvedExport(source, { nextFile, staticRoute }, state, i) {
  const { path, tokens, contract } = source;
  if (state.scopes.length) return false;
  return (nextFile && nextFrameworkExport(nextFile, staticRoute, tokens, i)) ||
    privateCryptoHelperExport(tokens, i, contract.cryptoHelpers?.get(path), contract.operations) ||
    roleExport(tokens, i, contract.scriptHelpers?.roles.get(path), contract);
}

/** @param {Source} source @param {Evidence} evidence @param {Scope} state @param {number} i @param {Token} token */
function unverifiedExport(source, evidence, state, i, token) {
  const offset = source.tokens[i]?.offset;
  if (offset !== undefined && evidence.assertions?.independent?.has(offset) || approvedExport(source, evidence, state, i)) return false;
  const { path, contract, tokens } = source;
  const binding = directReExport(source, i) ||
    (!state.scopes.length && contract.typescript.helper(path, tokens, i, evidence.writer, contract.operations));
  if (binding === true) return false;
  if (!binding) return true;
  source.rejectAt(token.line, PUBLIC_API, binding);
  return false;
}
/** @param {Source} source @param {Evidence} evidence @param {Scope} state @param {Site} site */
function javascriptApi(source, evidence, state, { i, token, before, after, value, authorized }) {
  if (source.contract.typescript.fixture(source.path, source.tokens, i)) return false;
  if (value === "export" && before !== "." && !authorized) {
    if (after === "{" && source.tokens[i + 2]?.value === "}" && source.tokens[i + 3]?.value !== "from") return false;
    return unverifiedExport(source, evidence, state, i, token);
  }
  if (value === "declare") return ["global", "module", "function", "class", "namespace"].includes(after ?? "");
  if (evidence.locals?.has(i) || value === "exports" && token.offset !== undefined && evidence.assertions?.sites.has(token.offset)) return false;
  return value === "exports" || (before === "[" && token.literal === "exports") ||
    (value === "module" && after === "[") || (value === "public" && before !== "." && after !== ":");
}

/** @param {Scope} state @param {Site} site @param {Evidence} evidence */
function kotlinApi(state, { i, value, after, authorized }, evidence) {
  const local = state.scopes.includes("block") || state.scopes.includes("private");
  if (value === "fun") state.pending = "block";
  return !local && !state.restricted && !state.override && state.parens === 0 &&
    !(value === "object" && after === ":") && !authorized && !evidence.kotlin?.has(i) && !evidence.kotlinTest?.api.has(i);
}

/** @param {Source} source @param {Scope} state @param {Site} site */
function managedApi({ path, tokens, contract }, state, { value, i }) {
  if (state.override || (value !== "public" && value !== "protected")) return false;
  if (state.scopes.length) return true;
  if (path === smokePath && contract.launcher && launcher(tokens, i, "codec")) return false;
  return !(path === joseActivity && contract.joseFixture && launcher(tokens, i, "jose"));
}

/** @param {Tokens} tokens @param {number} start */
function goExportedNames(tokens, start) {
  for (let j = start; j < tokens.length; j += 2) {
    if (/^\p{Lu}/u.test(tokens[j]?.value ?? "")) return true;
    if (tokens[j + 1]?.value !== ",") break;
  }
  return false;
}

// A group can contain several specs separated by explicit or implicit
// semicolons. Nested type members and initializer expressions are not specs.
/** @param {Tokens} tokens @param {number} start */
function goDeclarationGroup(tokens, start) {
  let depth = 0;
  let begins = true;
  for (let j = start; j < tokens.length; j++) {
    const token = tokens[j];
    if (!token) break;
    const { value, line } = token;
    if (depth === 0) {
      if (value === ")") return false;
      const last = tokens[j - 1];
      const newline = last && last.line < line && /(?:[\p{L}\p{N}_)\]}]|<literal>)$/u.test(last.value);
      if ((begins || newline) && goExportedNames(tokens, j)) return true;
      begins = value === ";";
    }
    if (["(", "[", "{"].includes(value)) depth++;
    if ([")", "]", "}"].includes(value)) depth--;
  }
  return false;
}

/** @param {Tokens} tokens @param {Site} site */
function goApi(tokens, { i, value, after }) {
  if (!["func", "type", "var", "const"].includes(value)) return false;
  if (after !== "(") return goExportedNames(tokens, i + 1);
  if (value !== "func") return goDeclarationGroup(tokens, i + 2);
  // An exported method can be reached through an interface even when the
  // concrete receiver is private. Balance the receiver before reading its name.
  let depth = 0;
  for (let j = i + 1; j < tokens.length; j++) {
    const part = tokens[j]?.value;
    if (part === "(") depth++;
    if (part === ")" && --depth === 0) {
      return tokens[j + 2]?.value === "(" && /^\p{Lu}/u.test(tokens[j + 1]?.value ?? "");
    }
    if (part === "{" || part === ";") break;
  }
  return false;
}

/** @param {Source} source @param {Site} site */
function pythonApi({ path, contract }, { value, after, token }) {
  if ((value !== "def" && value !== "class") || !after || after.startsWith("_")) return false;
  // A verified signature never covers a class, alias or nested definition.
  if (value === "def" && installedOneofApi(contract.python, path, token.line, after)) return false;
  return !contract.python.scopes.get(path)?.implementation.has(token.line);
}

/** @param {Source} source @param {Evidence} evidence @param {Scope} state @param {Site} site */
function publicApi(source, evidence, state, site) {
  if (evidence.javascript) return javascriptApi(source, evidence, state, site);
  const { value, before, after } = site;
  switch (source.language) {
    case "rs": return rustApi(source, evidence, state, site);
    case "java": case "cs": return managedApi(source, state, site);
    case "kt": return KOTLIN_DECLARATIONS.has(value) && kotlinApi(state, site, evidence);
    case "swift":
      return !evidence.kotlinTest?.api.has(site.i) && !evidence.swift?.has(site.i) && !site.authorized &&
        (["public", "_cdecl", "_silgen_name"].includes(value) ||
          (["package", "open"].includes(value) && before !== "." && /^[a-zA-Z_]/u.test(after ?? "")));
    case "go": return !state.scopes.length && goApi(source.tokens, site);
    case "py": return !state.scopes.length && pythonApi(source, site);
    default: return false;
  }
}

/** @param {Source} source @param {Token} token @param {number} index @param {Indices|undefined} projections */
function reportPublicApi({ contract, language, path, rejectAt }, token, index, projections) {
  if (contract.visibility.unknown.has(path)) return contract.recordUnknownVisibility(path, token);
  if (language === "py" && contract.python.failure) {
    contract.python.failure.sites.push({ file: path, line: token.line, column: token.column ?? 1 });
    return;
  }
  if (projections?.has(index)) return;
  if (language === "ts") rejectAt(token.line, PUBLIC_API, undefined, index);
  else rejectAt(token.line, PUBLIC_API);
}

// A common verb alone cannot identify a Python RPC. Keep unresolved
// ownership blocking even for private or unannotated declarations.
/** @param {Source} source @param {string} operation @param {Token} token @param {string} name
 * @param {ReturnType<typeof operationConflict>} conflict */
function operationFinding({ path, language, contract }, operation, token, name, conflict) {
  if (!conflict && contract.references.catalog?.operation(path, token, name)) return;
  if (language === "py") return pythonOperationFinding(contract, path, token.line, operation, name);
  return "parallel protobuf operation";
}

// A matching request is independent evidence even in a staged module.
// A name alone cannot identify a target or prove a parallel operation.
/** @param {Source} source @param {string} operation @param {number} start */
function operationConflict({ language, contract, path, tokens }, operation, start) {
  if (language !== "rs") return;
  if (rpcBindingCandidate(tokens, start, operation, contract)) return "rpc-binding";
  if (!contract.visibility.unknown.get(path)?.detached) return;
  for (let i = start; i < tokens.length; i++) {
    const value = tokens[i]?.value;
    if (!value || value === "{" || value === ";") break;
    if (value === "fn") return;
    if (contract.requests.has(operation + ":" + value)) return;
  }
  return "operation";
}

/** @param {Source} source @param {Evidence} evidence @param {Scope} state @param {Site} site */
function inspectOperation(source, evidence, state, site) {
  const { tokens, rejectAt, language, contract } = source;
  const { value, i, after, authorized, token } = site;
  if (!(FUNCTION_KEYWORDS.has(value) || (language === "py" && value === "def")) || !after || authorized) return;
  if (!evidence.rust?.verifiedOperation(i) && !(token.offset !== undefined && evidence.python?.has(token.offset)) &&
      /^(?:to|from|parse|decode|encode|serialize|deserialize|build)_?json$/iu.test(after)) {
    rejectAt(token.line, "handwritten JSON codec", pendingGuard(evidence, i));
  }
  if (!evidence.rust?.bindings.has(i) && contract.operations.has(nameKey(after)) &&
      !state.override && !state.scopes.length && !state.restricted &&
      !(language === "rs" && hasRestrictedRustVisibility(tokens, i))) {
    const operation = nameKey(after);
    const conflict = operationConflict(source, operation, i + 2);
    if (conflict === "operation" && stagedCallback(tokens, i, contract.visibility.staged.get(source.path))) return;
    const reason = operationFinding(source, operation, token, after, conflict);
    if (reason) rejectAt(token.line, reason, conflict);
  }
}

/** @param {Source} source @param {Site} site */
function classLiteral({ language, tokens }, { value, i, before }) {
  return language === "kt" && value === "class" && before === ":" && tokens[i - 2]?.value === ":";
}

/** @param {string} path @param {Tokens} tokens @param {string} language @param {Contract} contract
 * @param {Reject} rejectAt @param {string} [text]
 */
export function checkSource(path, tokens, language, contract, rejectAt, text = "") {
  const source = { path, tokens, language, contract, rejectAt };
  const evidence = declarationEvidence(source, text);
  const projections = contract.projectedApi?.get(path)?.(text, tokens);
  /** @type {Scope} */
  const state = { scopes: [], parens: 0, restricted: false, override: false };
  let rustImport = false;
  for (const [i, token] of tokens.entries()) {
    const { value } = token;
    // Rust use trees can span several lines and nested groups. A precise
    // capture bound (use<T>) is part of a signature, never an import.
    if (language === "rs" && value === "use") rustImport = tokens[i + 1]?.value !== "<";
    if (rustImport && !/^(?:[\p{ID_Start}_][\p{ID_Continue}]*|[:,{}*])$/u.test(value)) rustImport = false;
    const authorized = evidence.projected?.has(i) || evidence.capabilities.has(i) ||
      (evidence.javascript && !state.scopes.length && value === "export" &&
        privatePackageDeclaration(tokens, i, contract.packagePrivate.get(path)));
    const site = { i, token, value, before: tokens[i - 1]?.value, after: tokens[i + 1]?.value, authorized, rustImport };
    inspectSerialization(source, evidence, site);
    if (!advanceScope(source, state, site)) continue;
    if (language === "rs" && !rustScope(source, state, site)) continue;
    if (classLiteral(source, site)) continue;
    if (!evidence.rust?.emitted?.records.has(i)) inspectType(source, evidence, state, site);
    if (publicApi(source, evidence, state, site) && !contract.nativeExercises?.get(path)?.has(i)) {
      reportPublicApi(source, token, i, projections);
    }
    inspectOperation(source, evidence, state, site);
    if (language === "kt" && KOTLIN_DECLARATIONS.has(value)) {
      state.restricted = false;
      state.override = false;
    }
  }
}
