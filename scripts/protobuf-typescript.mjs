// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { posix } from "node:path";

const root = "packages/ts/";
const symbol = "serializeExactBinary";
export const writerPath = root + "src/" + symbol + ".ts";
const caller = root + "src/operationContract.ts";
const descriptor = root + "src/proto/generated/reallyme/codec/v1/codec_pb.ts";
const manifest = root + "package.json";

// A module export is internal only while npm has a closed set of public
// subpaths. Reject wildcard, alternate resolution and fallback targets.
const targets = new Map([
  [".", "./dist/index"],
  ["./proto", "./dist/proto"],
  ["./wasm/reallyme_codec_wasm.js", "./dist/wasm/reallyme_codec_wasm"],
  ["./wasm/reallyme_codec_wasm_bg.wasm", "./dist/wasm/reallyme_codec_wasm_bg.wasm"],
]);

function closedPackage(text) {
  let pkg;
  try {
    pkg = JSON.parse(text);
  } catch {
    return false;
  }
  if (pkg?.name !== "@reallyme/codec" || pkg.type !== "module" ||
      pkg.main !== "./dist/index.js" || pkg.types !== "./dist/index.d.ts" ||
      ["module", "browser", "typesVersions", "typings", "imports", "react-native"].some((key) => Object.hasOwn(pkg, key)) ||
      !pkg.exports || typeof pkg.exports !== "object" || !Object.hasOwn(pkg.exports, ".")) return false;
  return Object.entries(pkg.exports).every(([key, entry]) => {
    const base = targets.get(key);
    if (!base || !entry || typeof entry !== "object" || !Object.hasOwn(entry, "default")) return false;
    if (base.endsWith(".wasm")) return Object.keys(entry).length === 1 && entry.default === base;
    return entry.default === base + ".js" && entry.types === base + ".d.ts" && Object.keys(entry).length === 2;
  });
}

// Compare complete token sequences including literal values. Comments and
// formatting cannot grant permission or invalidate an otherwise identical match.
function occurrences(tokens, pattern) {
  const positions = [];
  for (let i = 0; i + pattern.length <= tokens.length; i++) {
    if (tokens[i].value !== pattern[0].value) continue;
    if (pattern.every(({ value, literal }, j) =>
      tokens[i + j].value === value && tokens[i + j].literal === literal)) positions.push(i);
  }
  return positions;
}

const writer = `export const serializeExactBinary = <Desc extends DescMessage>(
  schema: Desc, message: MessageShape<Desc>,
): Uint8Array => {
  const root = reflect(schema, message, false);
  const plan = new SizePlan();
  const output = new Uint8Array(plan.message(root));
  try {
    const writer = new ExactWriter(output, plan.sizes);
    writer.message(root);
    if (writer.offset !== output.length) { providerFailure(); }
  } catch (error: unknown) {
    output.fill(0);
    throw error;
  } finally {
    plan.sizes.clear();
  }
  return output;
};`;

function approvedCaller(tokens, lex) {
  const required = [
    'import { serializeExactBinary } from "./serializeExactBinary.js";',
    'import { CodecApiOperationRequestSchema, CodecApiOperationResponseSchema } from "./proto/generated/reallyme/codec/v1/codec_pb.js";',
    "requestBytes = serializeExactBinary(CodecApiOperationRequestSchema, request);",
    "return processOperationRequestBytes(requestBytes, expected);",
    "finally { requestBytes.fill(0); }",
  ];
  const positions = required.map((code) => occurrences(tokens, lex(code)));
  return tokens.filter(({ value }) => value === symbol).length === 2 &&
    tokens.filter(referencesWriter).length === 3 &&
    positions.every((matches) => matches.length === 1) &&
    positions[2][0] < positions[3][0] && positions[3][0] < positions[4][0];
}

// JS string escapes are evaluated before URL escapes. A single pass misses
// escaped percent signs, identity escapes and continued string literals.
function decodeReference(text) {
  return text.replace(/\\(?:x([\da-fA-F]{2})|u([\da-fA-F]{4})|u\{([\da-fA-F]{1,6})\}|(\r\n|[\r\n\u2028\u2029])|(.))/gu,
    (_, hex, unicode, point, continuation, identity) => {
      if (continuation) return "";
      if (identity) return identity;
      const code = Number.parseInt(hex ?? unicode ?? point, 16);
      return code <= 0x10ffff ? String.fromCodePoint(code) : "\uFFFD";
    })
    .replace(/%([\da-f]{2})/giu, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16)))
    .replaceAll("\\", "/").toLowerCase();
}

function referencesWriter({ value, literal }) {
  return value === symbol || Boolean(literal && decodeReference(literal).includes(symbol.toLowerCase()));
}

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

const forbiddenPrivateScriptFields = [
  "main", "types", "typings", "typesVersions", "module", "browser", "bin", "publishConfig",
];

function closedPrivateScriptPackage(text) {
  let pkg;
  try {
    pkg = JSON.parse(text);
  } catch {
    return false;
  }
  return pkg !== null && typeof pkg === "object" && !Array.isArray(pkg) &&
    pkg.private === true &&
    pkg.exports !== null && typeof pkg.exports === "object" && !Array.isArray(pkg.exports) &&
    Object.keys(pkg.exports).length === 0 &&
    !forbiddenPrivateScriptFields.some((key) => Object.hasOwn(pkg, key));
}

function owningPackageJson(path, trackedFiles) {
  let dir = posix.dirname(path);
  while (true) {
    const candidate = dir === "." ? "package.json" : `${dir}/package.json`;
    if (trackedFiles.has(candidate)) return candidate;
    if (dir === ".") return undefined;
    dir = posix.dirname(dir);
  }
}

// Recognize build/contract script helpers inside a closed private package
// (`private: true`, `exports: {}`, no alternate entrypoints) that are never
// imported or referenced by non-verification code. Only the top-level export
// keyword is authorized; the file body remains subject to JSON and contract checks.
export function privateScriptHelpers({ trackedFiles, generated, readText, isVerificationSource }) {
  const candidates = new Map();
  for (const path of trackedFiles) {
    if (!/(?:^|\/)scripts\/[^/]+\.[cm]?[jt]s$/u.test(path)) continue;
    if (isVerificationSource(path) || generated.has(path)) continue;
    const pkgPath = owningPackageJson(path, trackedFiles);
    if (!pkgPath || !closedPrivateScriptPackage(readText(pkgPath))) continue;
    const stem = posix.basename(path).replace(/\.[cm]?[jt]s$/iu, "").toLowerCase();
    const noExt = path.replace(/\.[cm]?[jt]s$/iu, "").toLowerCase();
    candidates.set(path, { stem, noExt });
  }
  if (candidates.size === 0) return new Set();

  for (const other of trackedFiles) {
    if (!/\.[cm]?[jt]sx?$/iu.test(other) || isVerificationSource(other)) continue;
    const source = readText(other);
    if (source.length > 8 * 1024 * 1024) return new Set();
    const decoded = decodeReference(source);
    const otherDir = posix.dirname(other);
    for (const [candidate, { stem, noExt }] of [...candidates]) {
      if (other === candidate) continue;
      if (!decoded.includes(stem)) continue;
      // Reject any direct or relative reference from non-verification code.
      for (const [, specifier] of decoded.matchAll(/["'`](\.{1,2}\/[^"'`\r\n]+)["'`]/gu)) {
        const resolved = posix.join(otherDir, specifier).replace(/[?#].*$/u, "").replace(/\.[cm]?[jt]s$/iu, "").toLowerCase();
        if (resolved === noExt) {
          candidates.delete(candidate);
          break;
        }
      }
      if (candidates.has(candidate) && decoded.includes(noExt)) {
        candidates.delete(candidate);
      }
    }
  }
  return new Set(candidates.keys());
}

export function privateScriptHelperExport(tokens, i) {
  const next = tokens[i + 1]?.value;
  if (next === "const" || next === "function") return true;
  if (next === "async" && tokens[i + 2]?.value === "function") return true;
  if (next === "{") {
    for (let j = i + 2; j < tokens.length; j++) {
      if (tokens[j].value === "}") return tokens[j + 1]?.value === ";";
      if (tokens[j].value === ";" || tokens[j].value === "from") return false;
    }
  }
  return false;
}
