// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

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

// Resolve escaped module literals too. Static re-exports can spell a module
// with JavaScript string escapes or URL percent encoding.
function referencesWriter({ value, literal }) {
  if (value === symbol) return true;
  if (!literal) return false;
  const decoded = literal.replace(/\\(?:x([\da-f]{2})|u([\da-f]{4})|u\{([\da-f]{1,6})\})|%([\da-f]{2})/giu,
    (_, hex, unicode, point, percent) => String.fromCharCode(Number.parseInt(hex ?? unicode ?? point ?? percent, 16))).toLowerCase();
  return decoded.includes(symbol.toLowerCase());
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
    if (!/serializeExactBinary|\\[xu]|%[\da-f]{2}/iu.test(source)) continue;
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
export function privateHelpers({ trackedFiles, generated, readText, schemas, hasSchemaOrigin }) {
  const allowed = new Map();
  if (!trackedFiles.has(manifest) || !trackedFiles.has(root + "src/index.ts") ||
      !generated.has(descriptor) || !closedPackage(readText(manifest)) ||
      !/^export const CodecApiOperationRequestSchema: GenMessage<CodecApiOperationRequest> =/mu.test(readText(descriptor))) {
    return allowed;
  }
  const entries = new Set([root + "src/index.ts", root + "src/proto.ts"]);
  for (const path of generated) {
    if (path.startsWith(root) && /\.[cm]?[jt]sx?$/iu.test(path)) entries.add(path);
  }
  for (const [module, names] of internalHelpers) {
    const path = root + "src/" + module + ".ts";
    if (trackedFiles.has(path)) allowed.set(path, new Set(names));
  }
  const bindings = new Map();
  for (const path of entries) {
    if (!trackedFiles.has(path)) continue;
    const source = readText(path);
    if (source.length > 8 * 1024 * 1024) return new Map();
    // The generated ownership walker snapshots borrowed bytes before wiping
    // the source. A second reference to the module or an export still fails.
    let inspected = path === root + "src/proto/generated/resultOwners.ts" &&
      !/export[^;]*snapshotProviderBytes/u.test(source) ?
      source.replace('import { snapshotProviderBytes } from "../../readOutput.js";', "") : source;
    // Only direct named re-exports in the schema generator's operation list
    // establish a binding. A renamed export or package wildcard cannot do so.
    const api = root + "src/proto/generated/api.ts";
    const operations = root + "src/proto/generated/operations.ts";
    if ((path === api || path === operations) && generated.has(path) && hasSchemaOrigin(source, schemas) &&
        source.split("\n").every((line) => !line || line.startsWith("//") ||
          line === 'export * as ReallyMeCodec from "./operations.js";' ||
          /^export \{ [a-zA-Z]\w* \} from "\.\.\/\.\.\/\w+\.js";$/u.test(line)) &&
        /^\/\/ Generated by protoc-gen-codec-views from reallyme\/codec\/v1\/codec\.proto\. Do not edit\.\n\/\/ source: reallyme\/codec\/v1\/codec\.proto$/mu.test(source)) {
      inspected = inspected.replace(/^export \{ ([a-zA-Z]\w*) \} from "\.\.\/\.\.\/(\w+)\.js";$/gmu,
        (statement, name, module) => {
          if (path === api ? module !== "wasmProvider" || name !== "installReallyMeCodecWasmProvider" :
            !["baseEncoding", "jcs", "multiformat", "processCbor", "pem", "operationContract", "constructCbor"].includes(module)) return statement;
          const target = root + "src/" + module + ".ts";
          if (!bindings.has(target)) bindings.set(target, new Set());
          bindings.get(target).add(name);
          return "";
        });
    }
    const decoded = inspected.replace(/\\(?:x([\da-f]{2})|u([\da-f]{4})|u\{([\da-f]{1,6})\})|%([\da-f]{2})/giu,
      (_, hex, unicode, point, percent) => String.fromCharCode(Number.parseInt(hex ?? unicode ?? point ?? percent, 16))).toLowerCase();
    for (const module of internalHelpers.keys()) {
      if (decoded.includes("/" + module.toLowerCase())) allowed.delete(root + "src/" + module + ".ts");
    }
  }
  for (const [path, names] of bindings) allowed.set(path, new Set([...names, ...(allowed.get(path) ?? [])]));
  return allowed;
}

function constructors(tokens, start, name) {
  if (tokens[start]?.value !== "{") return false;
  const methods = name === "ReallyMeDeterministicCbor" ?
    ["null", "bool", "unsigned", "negative", "text", "bytes", "array", "mapInt", "mapText", "intKey", "textKey", "entry"] :
    ["null", "bool", "int", "unsigned", "negative", "text", "bytes", "array", "mapText"];
  let depth = 0;
  for (let j = start; j < tokens.length; j++) {
    const value = tokens[j].value;
    if (depth === 1 && (j === start + 1 || tokens[j - 1].value === ",") && value !== "}" &&
        (value !== methods.shift() || tokens[j + 1]?.value !== "(")) return false;
    if (["(", "{", "["].includes(value)) depth++;
    if ([")", "}", "]"].includes(value)) depth--;
    if (!depth) return !methods.length && tokens.slice(j + 1, j + 4).map((t) => t.value).join(" ") === "as const ;";
  }
  return false;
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
  if (["ReallyMeDeterministicCbor", "ReallyMeDagCbor"].includes(name)) return constructors(tokens, start, name);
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
