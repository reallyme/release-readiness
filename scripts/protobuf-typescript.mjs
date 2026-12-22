// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import {
  writerPath,
  manifest,
  caller,
  root,
  descriptor,
  closedPackage,
  occurrences,
  writer,
  approvedCaller,
  decodeReference,
  symbol,
  referencesWriter,
} from "./typescript-entrypoints.mjs";
import { toolEvidence } from "./javascript-evidence.mjs";
import { javascriptRoles } from "./javascript-roles.mjs";
import { posix } from "node:path";
export { workflowCommands } from "./core-workflow-steps.mjs";
export { writerPath } from "./typescript-entrypoints.mjs";
export { privateCryptoHelpers, privateCryptoHelperExport } from "./typescript-private.mjs";

// Verification scripts compare source text and hash the writer file. A
// literal used as a module specifier, computed property, or executable
// template is still a reference, even in a repository check.
function verificationLiteral(tokens, index) {
  const { literal, quote } = tokens[index];
  if (!literal || quote === "`") return false;
  const before = tokens[index - 1]?.value;
  const after = tokens[index + 1]?.value;
  if (before === "(" && ["assertContains", "assertNotContains"].includes(tokens[index - 2]?.value) &&
      after === ",") return true;
  if (before === "," && after === ")") {
    return tokens[index - 3]?.value === "(" &&
      ["assertContains", "assertNotContains"].includes(tokens[index - 4]?.value);
  }
  if (["[", ","].includes(before) && [",", "]"].includes(after)) {
    let cursor = index;
    while (tokens[cursor - 1]?.value === "," && tokens[cursor - 2]?.literal !== undefined) cursor -= 2;
    return tokens[cursor - 1]?.value === "[" && tokens[cursor - 2]?.value === ":" &&
      ["requiredNeedles", "forbiddenNeedles"].includes(tokens[cursor - 3]?.value);
  }
  if (literal !== writerPath || before !== "=" || after !== ";" || tokens[index - 3]?.value !== "const") {
    return false;
  }
  // A path variable must not become a way to hide a dynamic import.
  const name = tokens[index - 2].value;
  if (!/^[A-Za-z_$][\w$]*$/u.test(name)) return false;
  let hashed = false;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.value === name && i !== index - 2 &&
        !(tokens[i - 2]?.value === "assertContains" && tokens[i - 1]?.value === "(" &&
          tokens[i + 1]?.value === ",")) return false;
    if (token.quote !== "`" || !token.literal.includes(name)) continue;
    if (token.literal !== "../${" + name + "}" ||
        tokens.slice(Math.max(0, i - 7), i).map(({ value }) => value).join(" ") !==
          "update ( readFileSync ( new URL (") return false;
    hashed = true;
  }
  return hashed;
}

export function privateWriterExport({ tokens, trackedFiles, generated, readText, isVerificationSource, lex }) {
  if (![manifest, caller, root + "src/index.ts"].every((path) => trackedFiles.has(path)) ||
      !generated.has(descriptor) || !closedPackage(readText(manifest)) ||
      !/^export const CodecApiOperationRequestSchema: GenMessage<CodecApiOperationRequest> =/mu.test(readText(descriptor))) {
    return undefined;
  }
  const matches = occurrences(tokens, lex(writer));
  if (matches.length !== 1 || tokens.filter(({ value }) => value === "export").length !== 1 ||
      occurrences(tokens, lex("new Uint8Array(")).length !== 1 ||
      occurrences(tokens, lex("for (const field of message.sortedFields)")).length !== 2 ||
      !occurrences(tokens, lex("field.number")).length ||
      !occurrences(tokens, lex('import { isReflectList, isReflectMessage, reflect } from "@bufbuild/protobuf/reflect";')).length ||
      !approvedCaller(lex(readText(caller)), lex)) return undefined;

  // Include generated barrels and direct subpath references. A second
  // consumer or a re-export requires another review of the package boundary.
  for (const path of trackedFiles) {
    if (path === writerPath || path === caller || !/\.[cm]?[jt]sx?$/iu.test(path)) continue;
    if (isVerificationSource(path) && /^packages\/ts\/tests?\//u.test(path)) continue;
    const source = readText(path);
    // Avoid lexing unrelated tooling (including JS regex literals) as TS.
    if (!/serializeExactBinary/iu.test(source) &&
        (!/[\\%]/u.test(source) || !decodeReference(source).includes(symbol.toLowerCase()))) continue;
    const verification = isVerificationSource(path);
    const other = lex(source);
    if (other.some((token, i) => referencesWriter(token) &&
        !(verification && verificationLiteral(other, i)))) return undefined;
  }
  return matches[0];
}

// These helpers move or validate already-typed values across implementation
// modules. No provider, DTO, serializer, operation or package entry point belongs
// here. Authorize the export token only, never the declaration or its body.
const internalHelpers = new Map([
  ["boundedOperationResponse", ["resourceLimitOperationResponse"]],
  ["classifyOperationError", ["errorForCodecErrorMessage", "errorCodeForCodecErrorMessage"]],
  ["convertDagCbor", ["dagCborValueToProto", "dagCborValueFromDeterministic"]],
  ["operationContract", ["processGeneratedOperationRequest"]],
  ["wasmProvider", ["requireReallyMeCodecWasmProvider"]],
  ["readDeterministicCborProto", ["providerFailure", "requireNoProviderUnknownFields", "deterministicCborValueFromProto"]],
  ["writeDeterministicCborProto", ["deterministicCborValueToProto"]],
  ["readOutput", [
    "ensureBytesInput", "snapshotBoundedBytesInput", "snapshotProviderBytes", "withSnapshotBytesInput",
    "ensureStringInput", "ensureStringValue", "readBooleanOutput", "readBytesOutput",
    "readIndependentBoundedBytesOutput", "readNumberOutput", "readObjectOutput", "readStringOutput",
    "readStringProperty", "readStringValueProperty", "readBooleanProperty", "readBytesProperty",
    "readOptionalLengthProperty",
  ]],
  ["boundary", ["requireBoundaryAggregate", "utf8ByteLength", "writeUtf8", "strictUtf8ByteLength", "requireBoundaryUtf8String"]],
  ["clearCbor", ["wipeDeterministicCborValueBytes", "wipeProtoDeterministicCborValueBytes"]],
  ["snapshotDeterministicCbor", [
    "deterministicCborMapKeySet", "recordDeterministicCborMapKey", "deterministicCborValidationState",
    "wipeOwnedByteSnapshots", "consumeDeterministicCborBudget", "consumeDeterministicCborText",
    "requireDeterministicCborObject", "readDeterministicCborDataProperty", "snapshotDeterministicCborArray",
    "snapshotDeterministicCborBytes", "requireDeterministicCborDepth",
  ]],
  ["validateGeneratedCbor", [
    "requireNoGeneratedUnknownFields", "hasUnknownFields", "requireProtoBytes", "protoUtf8Length",
    "validateGeneratedDeterministicCborValue", "validateGeneratedDagCborValue",
  ]],
  ["validateGeneratedOperation", ["validateGeneratedOperationRequest"]],
  ["validateDagCbor", ["invalidCborInput", "isRecord", "wipeDagCborValueBytes", "validateCborInteger", "validateCborValue"]],
  ["validateDeterministicCbor", ["normalizeDeterministicCborValue"]],
]);

// A generated barrel can expose an otherwise private module. Treat a reference
// from any package entry or generated file as loss of evidence for that helper.
export function privateHelpers({ trackedFiles, generated, readText }) {
  const allowed = new Map();
  if (!trackedFiles.has(manifest) || !trackedFiles.has(root + "src/index.ts") ||
      !generated.has(descriptor) || !closedPackage(readText(manifest)) ||
      !/^export const CodecApiOperationRequestSchema: GenMessage<CodecApiOperationRequest> =/mu.test(readText(descriptor))) {
    return allowed;
  }
  const helperPaths = new Map();
  const entries = new Set([root + "src/index.ts", root + "src/proto.ts"]);
  for (const path of generated) {
    if (/\.[cm]?[jt]sx?$/iu.test(path)) entries.add(path);
  }
  for (const [module, names] of internalHelpers) {
    const path = root + "src/" + module + ".ts";
    if (trackedFiles.has(path)) {
      allowed.set(path, new Set(names));
      helperPaths.set(path.slice(0, -3).toLowerCase(), path);
    }
  }
  for (const path of entries) {
    if (!trackedFiles.has(path)) continue;
    const source = readText(path);
    if (source.length > 8 * 1024 * 1024) return new Map();
    // Only the generated ownership walker's direct field snapshots may
    // cross this boundary. A reference assigned to an alias can escape via
    // a later export, even if the export never mentions the original name.
    const walker = path === root + "src/proto/generated/resultOwners.ts";
    const inspected = walker ? source
      .replace(/^import \{ snapshotProviderBytes \} from "\.\.\/\.\.\/readOutput\.js";$/mu, "")
      .replace(/^[ \t]*message\.(\w+) = snapshotProviderBytes\(message\.\1\);$/gmu, "") : source;
    const decoded = decodeReference(inspected);
    // An entry point may re-export generated code outside the package.
    // Resolve its paths so an unrelated module with the same basename
    // in a different package does not invalidate a private helper.
    if (!path.startsWith(root)) {
      for (const [, specifier] of decoded.matchAll(/["'`](\.{1,2}\/[^"'`\r\n]+)["'`]/gu)) {
        const target = posix.join(posix.dirname(path), specifier).toLowerCase();
        const module = target.replace(/[?#].*$/u, "").replace(/\.[cm]?[jt]sx?$/u, "");
        allowed.delete(helperPaths.get(module));
      }
      continue;
    }
    if (walker && decoded.includes("snapshotproviderbytes")) allowed.delete(root + "src/readOutput.ts");
    for (const module of internalHelpers.keys()) {
      if (decoded.includes("/" + module.toLowerCase())) allowed.delete(root + "src/" + module + ".ts");
    }
  }
  return allowed;
}

export function privateHelperExport(tokens, i, names, operations) {
  if (names?.has("consumeDeterministicCborBudget") && tokens[i + 1]?.value === "type") {
    const state = "type DeterministicCborValidationState = { nodes : number ; textBytes : number ; byteStringBytes : number ; ownedBytes : Uint8Array [ ] ; } ;";
    return state.split(" ").every((word, offset) => tokens[i + 1 + offset]?.value === word);
  }
  if (!names || tokens[i + 1]?.value !== "const" || tokens[i + 3]?.value !== "=") return false;
  const name = tokens[i + 2].value;
  if (!names.has(name) || operations.has(name.replaceAll("_", "").toLowerCase())) return false;
  let start = i + 4;
  if (name === "withSnapshotBytesInput" && tokens[start]?.value === "<" &&
      tokens[start + 1]?.value === "T" && tokens[start + 2]?.value === ">") start += 3;
  if (tokens[start]?.value !== "(") return false;
  // A comma declaration would export subsequent names under the first one's permission.
  let depth = 0;
  let arrow = false;
  for (let j = start; j < tokens.length; j++) {
    const value = tokens[j].value;
    if (["(", "[", "{"].includes(value)) depth++;
    if ([")", "]", "}"].includes(value)) depth--;
    if (depth < 0) return false;
    if (depth !== 0) continue;
    if (value === "," || value === "export") return false;
    if (value === "=" && tokens[j + 1]?.value === ">") arrow = true;
    if (value === ";") return arrow;
  }
  return false;
}

// Keep verified grants distinct from candidate matches. Only the former
// can authorize a declaration. The latter identify the missing prerequisite.
export function typescriptBindings(sources) {
  const { generated, pending } = sources;
  const waiting = !generated.has(descriptor) && pending.has(descriptor);
  const inventory = waiting ? { ...sources, generated: new Set([...generated, ...pending]) } : sources;
  const helpers = privateHelpers(inventory);
  return {
    writer(path, tokens, lex) {
      if (path !== writerPath) return;
      return privateWriterExport({ ...inventory, tokens, lex });
    },
    helper(path, tokens, i, writer, operations) {
      if (writer !== i && !privateHelperExport(tokens, i, helpers.get(path), operations)) return;
      return waiting ? { dependency: descriptor } : true;
    },
    module(path, specifier) {
      if (!specifier?.startsWith(".")) return;
      const target = posix.join(posix.dirname(path), specifier);
      for (const file of new Set([target, target.replace(/\.js$/u, ".ts")])) {
        if (generated.has(file)) return true;
        if (pending.has(file)) return { dependency: file };
        if (sources.trackedFiles.has(file)) return;
      }
    },
  };
}

export function privateScriptHelpers(sources) {
  const graph = javascriptRoles({ ...sources, decode: decodeReference });
  const roles = graph?.roles ?? new Map();
  const evidence = toolEvidence(sources, roles, graph?.edges);
  return {
    roles,
    assertions(path, tokens) {
      const role = roles.get(path);
      // A generator imported by its own unit tests can have both roles.
      if (role !== "tool" && !(role === "test" && sources.generatorInputs?.has(path))) return;
      const sites = role === "tool" ? sourceAssertions(tokens, sources) : new Set();
      const positions = evidence(path, tokens);
      if (positions?.size) {
        for (const [index, token] of tokens.entries()) {
          if (token.offset !== undefined && positions.has(token.offset)) sites.add(index);
        }
      }
      return sites;
    },
  };
}

// A source assertion is evidence only when it uses the shared runner's
// binding. Follow plain top-level constants, never aliases supplied by an
// object, a wrapper or a user-defined function of the same name.
function assertionBinding(tokens) {
  const urls = new Set(["process.env.RELEASE_READINESS_CORE_URL"]);
  const contexts = new Set();
  let depth = 0;
  let imported = false;
  let binding;
  for (const [i, { value }] of tokens.entries()) {
    if (["{", "(", "["].includes(value)) depth++;
    if (["}", ")", "]"].includes(value)) depth--;
    if (depth || value !== "const") continue;
    const target = tokens[i + 1]?.value;
    if (tokens[i + 2]?.value === "=") {
      const expression = tokens.slice(i + 3, i + 9).map(t => t.value).join("");
      if (expression === "process.env.RELEASE_READINESS_CORE_URL;") urls.add(target);
      if (imported && contextCreation(tokens, i + 3)) contexts.add(target);
    } else if (target === "{") {
      const end = namedBindings(tokens, i + 2);
      if (!end) continue;
      const start = end + 2;
      const names = tokens.slice(i + 2, end).map(t => t.value);
      if (names.includes("createReleaseReadinessContext") && runnerImport(tokens, start, urls)) imported = true;
      if (names.includes("assertContains") && imported &&
          (contextCreation(tokens, start) || contexts.has(tokens[start]?.value) && tokens[start + 1]?.value === ";")) {
        binding = i + 2 + names.indexOf("assertContains");
      }
    }
  }
  return binding;
}

function namedBindings(tokens, start) {
  for (let i = start; i < start + 256; i += 2) {
    if (tokens[i]?.value === "}") return tokens[i + 1]?.value === "=" ? i : undefined;
    if (!/^[\w$]+$/u.test(tokens[i]?.value ?? "")) return;
    if (tokens[i + 1]?.value === "}") return tokens[i + 2]?.value === "=" ? i + 1 : undefined;
    if (tokens[i + 1]?.value !== ",") return;
  }
}

function runnerImport(tokens, start, urls) {
  if (tokens.slice(start, start + 3).map(t => t.value).join(" ") !== "await import (") return false;
  return [1, 5].some(length => {
    const end = start + 3 + length;
    return tokens[end]?.value === ")" && tokens[end + 1]?.value === ";" &&
      urls.has(tokens.slice(start + 3, end).map(t => t.value).join(""));
  });
}

function contextCreation(tokens, start) {
  const code = tokens.slice(start, start + 18).map(t => t.value).join("");
  return /^createReleaseReadinessContext\(\{scriptUrl:import\.meta\.url,requireTrackedFiles:true,?\}\);/u.test(code);
}

function staticNeedle(tokens, i, { trackedFiles, readText }) {
  const file = tokens[i + 2];
  const needle = tokens[i + 4];
  if (tokens[i + 3]?.value !== "," || tokens[i + 5]?.value !== ")" || tokens[i + 6]?.value !== ";") return false;
  if (!file?.literal || !needle?.literal || file.quote === "`" || needle.quote === "`") return false;
  if (!trackedFiles.has(file.literal) || !/^\s*(?:"|\[")/u.test(needle.literal)) return false;
  const text = needle.literal.replace(/\\([\\'"])/gu, "$1");
  return readText(file.literal).includes(text);
}

function sourceAssertions(tokens, sources) {
  const sites = new Set();
  if (!tokens.some(t => t.value === "assertContains")) return sites;
  const binding = assertionBinding(tokens);
  if (binding === undefined) return sites;
  for (const [i, { value }] of tokens.entries()) {
    if (value === "process" && tokens[i + 1]?.value !== ".") return new Set();
    if (["env", "RELEASE_READINESS_CORE_URL"].includes(value) && tokens[i + 1]?.value === "=" &&
        tokens[i + 2]?.value !== "=") return new Set();
    if (value !== "assertContains" || i === binding) continue;
    if (tokens[i + 1]?.value !== "(" || [".", "function", "new"].includes(tokens[i - 1]?.value)) return new Set();
    if ([";", "{", "}"].includes(tokens[i - 1]?.value) && staticNeedle(tokens, i, sources)) sites.add(i + 4);
  }
  return sites;
}
