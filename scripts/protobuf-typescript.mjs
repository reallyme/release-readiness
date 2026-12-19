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

const cryptoTargets = new Map([
  [".", { types: "./dist/index.d.ts", default: "./dist/index.js" }],
  ["./proto", { types: "./dist/proto.d.ts", default: "./dist/proto.js" }],
  ["./wasm/reallyme_crypto_wasm.js", { types: "./dist/gen/wasmModuleTypes.d.ts", default: "./dist/wasm/reallyme_crypto_wasm.js" }],
  ["./wasm/reallyme_crypto_wasm_bg.wasm", { default: "./dist/wasm/reallyme_crypto_wasm_bg.wasm" }],
]);

const cryptoForbiddenPackageFields = [
  "module", "browser", "typesVersions", "typings", "imports", "react-native",
];

const joseTargets = new Map([
  [".", { types: "./dist/index.d.ts", default: "./dist/index.js" }],
  ["./proto", { types: "./dist/proto.d.ts", default: "./dist/proto.js" }],
  ["./wasm/reallyme_jose_wasm.js", { types: "./dist/wasmModuleTypes.d.ts", default: "./dist/wasm/reallyme_jose_wasm.js" }],
  ["./wasm/reallyme_jose_wasm_bg.wasm", { default: "./dist/wasm/reallyme_jose_wasm_bg.wasm" }],
]);

function closedSdkPackage(text, name, expectedTargets) {
  let pkg;
  try {
    pkg = JSON.parse(text);
  } catch {
    return false;
  }
  if (pkg?.name !== name || pkg.type !== "module" ||
      pkg.main !== "./dist/index.js" || pkg.types !== "./dist/index.d.ts" ||
      cryptoForbiddenPackageFields.some((key) => Object.hasOwn(pkg, key)) ||
      !pkg.exports || typeof pkg.exports !== "object" || Array.isArray(pkg.exports) ||
      !Object.hasOwn(pkg.exports, ".")) return false;
  const entries = Object.entries(pkg.exports);
  if (entries.length !== expectedTargets.size) return false;
  return entries.every(([key, entry]) => {
    const expected = expectedTargets.get(key);
    if (!expected || !entry || typeof entry !== "object" || Array.isArray(entry)) return false;
    const expectedKeys = Object.keys(expected);
    return Object.keys(entry).length === expectedKeys.length &&
      expectedKeys.every((field) => entry[field] === expected[field]);
  });
}

function hasTrackedSchemaOrigin(source, schemas) {
  let matched = false;
  for (const line of source.slice(0, 1024).split(/\r?\n/u)) {
    if (line.trim() && !line.startsWith("//")) break;
    const origin = /^\/\/[ \t]*source:[ \t]*([\w./-]+\.proto)[ \t]*$/iu.exec(line)?.[1];
    if (origin) {
      if (matched || schemas.filter((schema) => schema === origin || schema.endsWith("/" + origin)).length !== 1) return false;
      matched = true;
    }
  }
  return matched;
}

const cryptoPrimeAgreementType = `type PrimeAgreement = Readonly<{
  generateKeyPair: () => ReallyMeKeyAgreementKeyPair;
  deriveKeyPair: (secretKey: Uint8Array) => ReallyMeKeyAgreementKeyPair;
  derivePublicKey: (secretKey: Uint8Array) => Uint8Array;
  deriveSharedSecret: (publicKey: Uint8Array, secretKey: Uint8Array) => Uint8Array;
}>;`;

const cryptoPrimeSignatureType = `type PrimeSignature = Readonly<{
  generateKeyPair: () => ReallyMeSignatureKeyPair;
  deriveKeyPair: (secretKey: Uint8Array) => ReallyMeSignatureKeyPair;
  derivePublicKey: (secretKey: Uint8Array) => Uint8Array;
  sign: (message: Uint8Array, secretKey: Uint8Array) => Uint8Array;
  verify: (signature: Uint8Array, message: Uint8Array, publicKey: Uint8Array) => void;
}>;`;

const cryptoP256NormalizationType = `type P256Normalization = Readonly<{
  normalizeDerSignatureLowS: (signature: Uint8Array) => Uint8Array;
  normalizeJoseSignatureLowS: (signature: Uint8Array) => Uint8Array;
}>;`;

function verifyCryptoGeneratedAgreement(tokens, lex) {
  const curves = [
    ["p256", "P256"],
    ["p384", "P384"],
    ["p521", "P521"],
  ];
  const required = [
    'import { bindPrimeAgreement } from "../primeAgreement.js";',
    cryptoPrimeAgreementType,
    ...curves.flatMap(([lower, upper]) => [
      `const ${lower}Agreement = bindPrimeAgreement(${lower}, {
        secret: ${upper}_ECDH_SECRET_KEY_LENGTH,
        compressed: ${upper}_ECDH_COMPRESSED_PUBLIC_KEY_LENGTH,
        shared: ${upper}_ECDH_SHARED_SECRET_LENGTH,
      });`,
      `export const ReallyMe${upper}Ecdh: PrimeAgreement = {
        generateKeyPair: ${lower}Agreement.generateKeyPair,
        deriveKeyPair: ${lower}Agreement.deriveKeyPair,
        derivePublicKey: ${lower}Agreement.derivePublicKey,
        deriveSharedSecret: ${lower}Agreement.deriveSharedSecret,
      };`,
    ]),
  ];
  if (!required.every((snippet) => occurrences(tokens, lex(snippet)).length === 1)) return false;
  if (tokens.filter(({ value }) => value === "export").length !== 3) return false;
  if (tokens.filter(({ value }) => value === "bindPrimeAgreement").length !== 4) return false;
  if (tokens.filter(({ literal }) => literal && decodeReference(literal).includes("primeagreement")).length !== 1) return false;
  return curves.every(([lower]) => tokens.filter(({ value }) => value === `${lower}Agreement`).length === 5);
}

function verifyCryptoGeneratedSignature(tokens, lex) {
  const curves = [
    ["p256", "P256", "sha256", true],
    ["p384", "P384", "sha384", false],
    ["p521", "P521", "sha512", false],
  ];
  const required = [
    'import { bindPrimeSignature } from "../primeSignature.js";',
    'import { p256Normalization } from "../p256Normalization.js";',
    cryptoPrimeSignatureType,
    cryptoP256NormalizationType,
    ...curves.flatMap(([lower, upper, hash, hasNorm]) => [
      `const ${lower}Signature = bindPrimeSignature(${lower}, ${hash}, {
        secret: ${upper}_ECDSA_SECRET_KEY_LENGTH,
        compressed: ${upper}_ECDSA_COMPRESSED_PUBLIC_KEY_LENGTH,
        uncompressed: ${upper}_ECDSA_UNCOMPRESSED_PUBLIC_KEY_LENGTH,
        derMax: ${upper}_ECDSA_DER_SIGNATURE_MAX_LENGTH,
      });`,
      hasNorm
        ? `export const ReallyMe${upper}Ecdsa: PrimeSignature & P256Normalization = {
            generateKeyPair: ${lower}Signature.generateKeyPair,
            deriveKeyPair: ${lower}Signature.deriveKeyPair,
            derivePublicKey: ${lower}Signature.derivePublicKey,
            sign: ${lower}Signature.sign,
            verify: ${lower}Signature.verify,
            normalizeDerSignatureLowS: p256Normalization.normalizeDerSignatureLowS,
            normalizeJoseSignatureLowS: p256Normalization.normalizeJoseSignatureLowS,
          };`
        : `export const ReallyMe${upper}Ecdsa: PrimeSignature = {
            generateKeyPair: ${lower}Signature.generateKeyPair,
            deriveKeyPair: ${lower}Signature.deriveKeyPair,
            derivePublicKey: ${lower}Signature.derivePublicKey,
            sign: ${lower}Signature.sign,
            verify: ${lower}Signature.verify,
          };`,
    ]),
  ];
  if (!required.every((snippet) => occurrences(tokens, lex(snippet)).length === 1)) return false;
  if (tokens.filter(({ value }) => value === "export").length !== 3) return false;
  if (tokens.filter(({ value }) => value === "bindPrimeSignature").length !== 4) return false;
  if (tokens.filter(({ value }) => value === "p256Normalization").length !== 3) return false;
  if (tokens.filter(({ literal }) => literal && decodeReference(literal).includes("primesignature")).length !== 1) return false;
  if (tokens.filter(({ literal }) => literal && decodeReference(literal).includes("p256normalization")).length !== 1) return false;
  return curves.every(([lower]) => tokens.filter(({ value }) => value === `${lower}Signature`).length === 6);
}

function verifyCryptoPrimeKeysConsumer(tokens, lex) {
  const required = [
    'import { bindPrimeKeys } from "./primeKeys.js";',
    "...bindPrimeKeys(curve, widths),",
  ];
  return required.every((snippet) => occurrences(tokens, lex(snippet)).length === 1) &&
    tokens.filter(({ value }) => value === "bindPrimeKeys").length === 2 &&
    tokens.filter(({ literal }) => literal && decodeReference(literal).includes("primekeys")).length === 1;
}

function referencesCryptoHelper(otherPath, otherTokens, { name, noExt, stem }) {
  const otherDir = posix.dirname(otherPath);
  for (const token of otherTokens) {
    if (token.value === name) return true;
    if (!token.literal) continue;
    const decoded = decodeReference(token.literal);
    if (decoded.includes(name.toLowerCase())) return true;
    if (!decoded.includes(stem)) continue;
    const normalized = decoded.replace(/[?#].*$/u, "").replace(/\.[cm]?[jt]s$/iu, "");
    if (normalized.startsWith(".")) {
      const resolved = posix.join(otherDir, normalized);
      if (resolved === noExt) return true;
    } else if (!normalized.endsWith("/gen/" + stem) &&
        (normalized === noExt || normalized.endsWith("/" + noExt) ||
          (normalized.startsWith("@reallyme/crypto/") && normalized.endsWith("/" + stem)))) {
      return true;
    }
  }
  return false;
}

function verifyCryptoGeneratedLatticeApi(tokens, lex) {
  const sigImport = 'import { signatureOperations } from "../signatureOperations.js";';
  const kemImport = 'import { kemOperations } from "../kemOperations.js";';
  const required = [
    [sigImport, 1],
    [kemImport, 1],
    ["export const ReallyMeMlDsa = Object.freeze({", 1],
    ["export const ReallyMeSlhDsa = Object.freeze({", 1],
    ["export const ReallyMeMlKem = Object.freeze({", 1],
    ["export const ReallyMeXWing = Object.freeze({", 1],
    ["generateKeyPair(algorithm: ReallyMeSignatureAlgorithm,): ReallyMeSignatureKeyPair {", 2],
    ["deriveKeyPair(algorithm: ReallyMeSignatureAlgorithm, secretKey: Uint8Array,): ReallyMeSignatureKeyPair {", 1],
    ["deriveKeyPair(algorithm: ReallyMeSignatureAlgorithm, skSeed: Uint8Array, skPrf: Uint8Array, pkSeed: Uint8Array,): ReallyMeSignatureKeyPair {", 1],
    ["sign(algorithm: ReallyMeSignatureAlgorithm, message: Uint8Array, secretKey: Uint8Array,): Uint8Array {", 2],
    ["verify(algorithm: ReallyMeSignatureAlgorithm, signature: Uint8Array, message: Uint8Array, publicKey: Uint8Array,): void {", 2],
    ["generateKeyPair(algorithm: ReallyMeKemAlgorithm,): ReallyMeKemKeyPair {", 2],
    ["deriveKeyPair(algorithm: ReallyMeKemAlgorithm, secretKey: Uint8Array,): ReallyMeKemKeyPair {", 2],
    ["encapsulate(algorithm: ReallyMeKemAlgorithm, publicKey: Uint8Array,): ReallyMeKemEncapsulation {", 2],
    ["decapsulate(algorithm: ReallyMeKemAlgorithm, ciphertext: Uint8Array, secretKey: Uint8Array,): Uint8Array {", 2],
  ];
  if (!required.every(([snippet, count]) => occurrences(tokens, lex(snippet)).length === count)) return false;
  if (tokens.filter(({ literal }) => literal && decodeReference(literal).includes("signatureoperations")).length !== 1) return false;
  if (tokens.filter(({ literal }) => literal && decodeReference(literal).includes("kemoperations")).length !== 1) return false;

  const sigMethods = new Set(["generateKeyPair", "deriveKeyPair", "deriveSlhKeyPair", "sign", "verify"]);
  const kemMethods = new Set(["generateKeyPair", "deriveKeyPair", "encapsulate", "decapsulate"]);
  const checkDirectCalls = (name, methods, expectedCalls) => {
    let calls = 0;
    let imports = 0;
    for (let i = 0; i < tokens.length; i++) {
      if (tokens[i].value !== name) continue;
      if (tokens[i - 2]?.value === "import" && tokens[i - 1]?.value === "{" && tokens[i + 1]?.value === "}") {
        imports++;
        continue;
      }
      if (tokens[i - 1]?.value !== "return" || tokens[i + 1]?.value !== "." ||
          !methods.has(tokens[i + 2]?.value) || tokens[i + 3]?.value !== "(") {
        return false;
      }
      calls++;
    }
    return imports === 1 && calls === expectedCalls;
  };
  return checkDirectCalls("signatureOperations", sigMethods, 16) &&
    checkDirectCalls("kemOperations", kemMethods, 16);
}

const cryptoHelperSpecs = [
  {
    path: root + "src/primeKeys.ts",
    name: "bindPrimeKeys",
    kind: "function",
    consumers: new Set([
      root + "src/primeAgreement.ts",
      root + "src/primeSignature.ts",
      root + "src/gen/identityProviders.ts",
      root + "src/gen/bip340Schnorr.ts",
    ]),
  },
  {
    path: root + "src/primeAgreement.ts",
    name: "bindPrimeAgreement",
    kind: "function",
    consumers: new Set([root + "src/gen/primeAgreement.ts"]),
  },
  {
    path: root + "src/primeSignature.ts",
    name: "bindPrimeSignature",
    kind: "function",
    consumers: new Set([root + "src/gen/primeSignature.ts"]),
  },
  {
    path: root + "src/p256Normalization.ts",
    name: "p256Normalization",
    kind: "constObject",
    consumers: new Set([root + "src/gen/primeSignature.ts"]),
  },
  {
    path: root + "src/kemOperations.ts",
    name: "kemOperations",
    kind: "frozenObject",
    consumers: new Set([root + "src/gen/latticeApi.ts"]),
  },
  {
    path: root + "src/signatureOperations.ts",
    name: "signatureOperations",
    kind: "frozenObject",
    consumers: new Set([root + "src/gen/latticeApi.ts"]),
  },
];

function matchesCryptoModuleSpecifier(otherDir, literal, { noExt, stem }) {
  const decoded = decodeReference(literal);
  const normalized = decoded.replace(/[?#].*$/u, "").replace(/\.[cm]?[jt]s$/iu, "");
  if (normalized.startsWith(".")) return posix.join(otherDir, normalized) === noExt;
  return !normalized.endsWith("/gen/" + stem) &&
    (normalized === noExt || normalized.endsWith("/" + noExt) ||
      (normalized.startsWith("@reallyme/crypto/") && normalized.endsWith("/" + stem)));
}

function reExportsCryptoModule(otherPath, otherTokens, info) {
  const otherDir = posix.dirname(otherPath);
  const importedNames = new Set();
  for (let i = 0; i < otherTokens.length; i++) {
    if (otherTokens[i].value === "import") {
      let j = i + 1;
      if (otherTokens[j]?.value === "type") j++;
      const locals = [];
      let inBraces = false;
      let specifier;
      while (j < otherTokens.length && otherTokens[j].value !== ";") {
        const value = otherTokens[j].value;
        if (value === "from" && otherTokens[j + 1]?.literal) {
          specifier = otherTokens[j + 1].literal;
          break;
        }
        if (value === "{") inBraces = true;
        else if (value === "}") inBraces = false;
        else if (value === "as" && /^[A-Za-z_$][\w$]*$/u.test(otherTokens[j + 1]?.value ?? "")) {
          if (locals.length > 0) locals.pop();
          locals.push(otherTokens[j + 1].value);
          j++;
        } else if (value !== "*" && value !== "," && value !== "type" &&
            /^[A-Za-z_$][\w$]*$/u.test(value)) {
          locals.push(value);
        }
        j++;
      }
      if (specifier && matchesCryptoModuleSpecifier(otherDir, specifier, info)) {
        for (const name of locals) importedNames.add(name);
      }
    }
    if (otherTokens[i].value !== "export") continue;
    let j = i + 1;
    let depth = 0;
    while (j < otherTokens.length) {
      const value = otherTokens[j].value;
      if (["(", "[", "{"].includes(value)) depth++;
      else if ([")", "]", "}"].includes(value)) depth--;
      else if (depth === 0 && value === ";") break;
      if (depth === 0 && value === "from" && otherTokens[j + 1]?.literal) {
        if (matchesCryptoModuleSpecifier(otherDir, otherTokens[j + 1].literal, info)) return true;
      }
      j++;
    }
  }
  if (importedNames.size === 0) return false;
  // Detect indirect re-exports of imported helper bindings (`export { foo }`,
  // `export default foo`, `export const x = foo;`, or `const alias = foo; export { alias }`).
  const aliases = new Set(importedNames);
  let changed = true;
  while (changed) {
    changed = false;
    for (let i = 0; i < otherTokens.length; i++) {
      if (["const", "let", "var"].includes(otherTokens[i].value) &&
          /^[A-Za-z_$][\w$]*$/u.test(otherTokens[i + 1]?.value ?? "") &&
          otherTokens[i + 2]?.value === "=" &&
          aliases.has(otherTokens[i + 3]?.value) &&
          otherTokens[i + 4]?.value === ";") {
        if (!aliases.has(otherTokens[i + 1].value)) {
          aliases.add(otherTokens[i + 1].value);
          changed = true;
        }
      }
    }
  }
  for (let i = 0; i < otherTokens.length; i++) {
    if (otherTokens[i].value !== "export") continue;
    const next = otherTokens[i + 1]?.value;
    if (next === "default" && aliases.has(otherTokens[i + 2]?.value)) return true;
    if (next === "{") {
      for (let j = i + 2; j < otherTokens.length && otherTokens[j].value !== "}"; j++) {
        if (aliases.has(otherTokens[j].value)) return true;
      }
    }
    if (next === "const" && otherTokens[i + 3]?.value === "=" &&
        aliases.has(otherTokens[i + 4]?.value) &&
        [";", "as"].includes(otherTokens[i + 5]?.value)) {
      return true;
    }
  }
  return false;
}

function countCallArgs(tokens, openParen) {
  if (tokens[openParen]?.value !== "(") return undefined;
  if (tokens[openParen + 1]?.value === ")") return 0;
  let depth = 0;
  let count = 1;
  for (let i = openParen + 1; i < tokens.length; i++) {
    const value = tokens[i].value;
    if (["(", "[", "{"].includes(value)) depth++;
    else if ([")", "]", "}"].includes(value)) {
      if (depth === 0) {
        // Ignore trailing comma before `)`.
        if (tokens[i - 1]?.value === ",") count--;
        return count;
      }
      depth--;
    } else if (depth === 0 && value === ",") {
      count++;
    }
  }
  return undefined;
}

function collectCryptoPackageUsage(trackedFiles, readText, isVerificationSource, lex, packagePrivate) {
  const usage = new Map();
  for (const path of packagePrivate.keys()) {
    usage.set(path, { imported: new Set(), arities: new Map(), members: new Map() });
  }
  const entrypoints = new Set([root + "src/index.ts", root + "src/proto.ts"]);
  for (const other of trackedFiles) {
    if (!other.startsWith(root + "src/") || !/\.[cm]?[jt]sx?$/iu.test(other) ||
        entrypoints.has(other) || isVerificationSource(other)) continue;
    const source = readText(other);
    if (source.length > 8 * 1024 * 1024) continue;
    const otherDir = posix.dirname(other);
    const decoded = decodeReference(source);
    const relevant = [...packagePrivate.entries()].filter(([p, info]) => p !== other && decoded.includes(info.stem));
    if (relevant.length === 0) continue;
    const otherTokens = lex(source);
    const localBindings = new Map();
    for (let i = 0; i < otherTokens.length; i++) {
      if (otherTokens[i].value !== "import") continue;
      let j = i + 1;
      if (otherTokens[j]?.value === "type") continue;
      const pairs = [];
      let specifier;
      while (j < otherTokens.length && otherTokens[j].value !== ";") {
        const value = otherTokens[j].value;
        if (value === "from" && otherTokens[j + 1]?.literal) {
          specifier = otherTokens[j + 1].literal;
          break;
        }
        if (value === "type") {
          // Skip inline `type Foo` inside `import { type Foo, bar }`.
          j += 2;
          continue;
        }
        if (/^[A-Za-z_$][\w$]*$/u.test(value)) {
          if (otherTokens[j + 1]?.value === "as" && /^[A-Za-z_$][\w$]*$/u.test(otherTokens[j + 2]?.value ?? "")) {
            pairs.push([value, otherTokens[j + 2].value]);
            j += 2;
          } else {
            pairs.push([value, value]);
          }
        }
        j++;
      }
      if (!specifier) continue;
      for (const [targetPath, info] of relevant) {
        if (!matchesCryptoModuleSpecifier(otherDir, specifier, info)) continue;
        const record = usage.get(targetPath);
        for (const [exported, local] of pairs) {
          record.imported.add(exported);
          localBindings.set(local, { targetPath, exported });
        }
      }
    }
    for (let i = 0; i < otherTokens.length; i++) {
      const binding = localBindings.get(otherTokens[i].value);
      if (!binding) continue;
      if (otherTokens[i - 1]?.value === "." || otherTokens[i - 1]?.value === "import") continue;
      const record = usage.get(binding.targetPath);
      if (otherTokens[i + 1]?.value === "(") {
        const args = countCallArgs(otherTokens, i + 1);
        if (args !== undefined) {
          if (!record.arities.has(binding.exported)) record.arities.set(binding.exported, new Set());
          record.arities.get(binding.exported).add(args);
        }
      } else if (otherTokens[i + 1]?.value === "." && /^[A-Za-z_$][\w$]*$/u.test(otherTokens[i + 2]?.value ?? "")) {
        if (!record.members.has(binding.exported)) record.members.set(binding.exported, new Set());
        record.members.get(binding.exported).add(otherTokens[i + 2].value);
      } else if (otherTokens[i - 1]?.value === "=" && otherTokens[i - 2]?.value === "}") {
        // Destructured member access: `const { a, b } = helper;`.
        let k = i - 3;
        while (k >= 0 && otherTokens[k].value !== "{") {
          const tok = otherTokens[k].value;
          if (/^[A-Za-z_$][\w$]*$/u.test(tok) && otherTokens[k - 1]?.value !== ":") {
            if (!record.members.has(binding.exported)) record.members.set(binding.exported, new Set());
            record.members.get(binding.exported).add(tok);
          }
          k--;
        }
      }
    }
  }
  return usage;
}

function parseTsParamList(tokens, openParen, { requireTypes = true } = {}) {
  if (tokens[openParen]?.value !== "(") return undefined;
  let depth = 0;
  let angle = 0;
  let closeParen = -1;
  const params = [];
  let current = [];
  for (let j = openParen + 1; j < tokens.length; j++) {
    const value = tokens[j].value;
    if (["(", "[", "{"].includes(value)) depth++;
    else if ([")", "]", "}"].includes(value)) {
      if (depth === 0 && value === ")") {
        if (current.length > 0) params.push(current);
        closeParen = j;
        break;
      }
      depth--;
    } else if (depth === 0 && value === "<" && tokens[j + 1]?.value !== "=") angle++;
    else if (depth === 0 && value === ">" && tokens[j - 1]?.value !== "=" && tokens[j + 1]?.value !== "=" && angle > 0) angle--;
    if (depth === 0 && angle === 0 && value === ",") {
      if (current.length > 0) params.push(current);
      current = [];
      continue;
    }
    current.push(tokens[j]);
  }
  if (closeParen < 0) return undefined;
  let minArgs = 0;
  let maxArgs = 0;
  for (const param of params) {
    if (param.some((t) => t.value === "any")) return undefined;
    const isRest = param[0]?.value === "." && param[1]?.value === "." && param[2]?.value === ".";
    const hasColon = param.some((t) => t.value === ":");
    if (requireTypes && !hasColon) return undefined;
    const isOptional = isRest || param.some((t) => t.value === "?" || t.value === "=");
    if (!isOptional) minArgs++;
    maxArgs = isRest ? Number.POSITIVE_INFINITY : maxArgs + 1;
  }
  return { minArgs, maxArgs, closeParen };
}

function extractObjectKeys(tokens, openBrace) {
  if (tokens[openBrace]?.value !== "{") return undefined;
  const keys = [];
  let depth = 0;
  let expectKey = true;
  for (let j = openBrace + 1; j < tokens.length; j++) {
    const value = tokens[j].value;
    if (["(", "[", "{"].includes(value)) {
      depth++;
      expectKey = false;
      continue;
    }
    if ([")", "]", "}"].includes(value)) {
      if (depth === 0 && value === "}") return { keys, closeBrace: j };
      depth--;
      continue;
    }
    if (depth !== 0) continue;
    if (value === ",") {
      expectKey = true;
      continue;
    }
    if (expectKey && /^[A-Za-z_$][\w$]*$/u.test(value)) {
      keys.push(value);
      expectKey = false;
    }
  }
  return undefined;
}

function hasImportedGeneratedType(tokens, typeName) {
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].value !== "import") continue;
    let j = i + 1;
    let found = false;
    let specifier;
    while (j < tokens.length && tokens[j].value !== ";") {
      if (tokens[j].value === "from" && tokens[j + 1]?.literal) {
        specifier = tokens[j + 1].literal;
        break;
      }
      if (tokens[j].value === typeName) found = true;
      j++;
    }
    if (found && specifier && /^\.\/gen\/[^/]+\.js$/u.test(specifier)) return true;
  }
  return false;
}

// Recognize package-private @reallyme/crypto implementation helpers behind
// verified generated bindings. Requires a closed package.json export map,
// verified generated signatures, exact consumer boundaries, and no escaping
// aliases or indirect public exposure.
export function privateCryptoHelpers({ trackedFiles, generated, readText, isVerificationSource, lex }) {
  const allowed = new Map();
  const genAgreement = root + "src/gen/primeAgreement.ts";
  const genSignature = root + "src/gen/primeSignature.ts";
  const genLatticeApi = root + "src/gen/latticeApi.ts";
  if (!trackedFiles.has(manifest) || !trackedFiles.has(root + "src/index.ts")) return allowed;
  const pkg = readText(manifest);
  const joseDescriptor = root + "src/proto/generated/reallyme/jose/v1/jose_pb.ts";
  const joseSchema = "crates/proto/proto/reallyme/jose/v1/jose.proto";
  const jose = closedSdkPackage(pkg, "@reallyme/jose", joseTargets) &&
    trackedFiles.has(joseSchema) && /^message JoseOperationRequest \{/mu.test(readText(joseSchema)) &&
    generated.has(joseDescriptor) &&
    /^export const JoseOperationRequestSchema: GenMessage<JoseOperationRequest> =/mu.test(readText(joseDescriptor));
  if (!jose && !closedSdkPackage(pkg, "@reallyme/crypto", cryptoTargets)) return allowed;
  const schemas = [...trackedFiles].filter((path) => path.endsWith(".proto"));
  const agreementOk = generated.has(genAgreement) &&
    hasTrackedSchemaOrigin(readText(genAgreement), schemas) &&
    verifyCryptoGeneratedAgreement(lex(readText(genAgreement)), lex);
  const signatureOk = generated.has(genSignature) &&
    hasTrackedSchemaOrigin(readText(genSignature), schemas) &&
    verifyCryptoGeneratedSignature(lex(readText(genSignature)), lex);
  const latticeApiOk = generated.has(genLatticeApi) &&
    hasTrackedSchemaOrigin(readText(genLatticeApi), schemas) &&
    verifyCryptoGeneratedLatticeApi(lex(readText(genLatticeApi)), lex);

  const strictPaths = new Set(cryptoHelperSpecs.map((spec) => spec.path));
  const candidates = new Map();
  for (const spec of jose ? [] : cryptoHelperSpecs) {
    if (!trackedFiles.has(spec.path)) continue;
    if (spec.path === root + "src/primeAgreement.ts" && !agreementOk) continue;
    if ((spec.path === root + "src/primeSignature.ts" || spec.path === root + "src/p256Normalization.ts") && !signatureOk) continue;
    if ((spec.path === root + "src/kemOperations.ts" || spec.path === root + "src/signatureOperations.ts") && !latticeApiOk) continue;
    if (spec.path === root + "src/primeKeys.ts") {
      if (!agreementOk || !signatureOk) continue;
      const agreementPath = root + "src/primeAgreement.ts";
      const signaturePath = root + "src/primeSignature.ts";
      if (!trackedFiles.has(agreementPath) || !trackedFiles.has(signaturePath)) continue;
      if (!verifyCryptoPrimeKeysConsumer(lex(readText(agreementPath)), lex) ||
          !verifyCryptoPrimeKeysConsumer(lex(readText(signaturePath)), lex)) continue;
    }
    const stem = posix.basename(spec.path, ".ts").toLowerCase();
    const noExt = spec.path.slice(0, -3).toLowerCase();
    candidates.set(spec.path, { ...spec, stem, noExt });
  }

  // Package-private internal modules under packages/ts/src/<name>.ts (excluding
  // package entrypoints and generated directories) behind verified generated bindings.
  const hasGeneratedBindings = [...generated].some((path) => path.startsWith(root + "src/gen/"));
  const packagePrivate = new Map();
  if (jose || hasGeneratedBindings) {
    for (const path of trackedFiles) {
      if (!/^packages\/ts\/src\/[^/]+\.ts$/u.test(path)) continue;
      if (jose && ![root + "src/validate.ts", root + "src/facade-support.ts"].includes(path)) continue;
      if (path === root + "src/index.ts" || path === root + "src/proto.ts" ||
          strictPaths.has(path) || generated.has(path) || isVerificationSource(path)) continue;
      const stem = posix.basename(path, ".ts").toLowerCase();
      const noExt = path.slice(0, -3).toLowerCase();
      packagePrivate.set(path, { stem, noExt });
    }
  }
  if (candidates.size === 0 && packagePrivate.size === 0) return allowed;

  const entrypoints = new Set([root + "src/index.ts", root + "src/proto.ts"]);
  for (const other of trackedFiles) {
    if (!/\.[cm]?[jt]sx?$/iu.test(other) || isVerificationSource(other)) continue;
    const source = readText(other);
    if (source.length > 8 * 1024 * 1024) return new Map();
    const decoded = decodeReference(source);
    let otherTokens;
    for (const [candidatePath, spec] of [...candidates]) {
      if (other === candidatePath) continue;
      if (spec.consumers.has(other)) {
        if (generated.has(other) && decoded.includes(spec.stem)) {
          otherTokens ??= lex(source);
          if (reExportsCryptoModule(other, otherTokens, spec)) candidates.delete(candidatePath);
        }
        continue;
      }
      if (!decoded.includes(spec.stem) && !decoded.includes(spec.name.toLowerCase())) continue;
      otherTokens ??= lex(source);
      if (referencesCryptoHelper(other, otherTokens, spec)) {
        candidates.delete(candidatePath);
      }
    }
    const isEntrypoint = entrypoints.has(other) || (jose && other === root + "src/wasmModuleTypes.ts");
    const isExternal = !other.startsWith(root);
    const isGen = generated.has(other);
    if (isEntrypoint || isExternal || isGen || jose) {
      for (const [candidatePath, info] of [...packagePrivate]) {
        if (!decoded.includes(info.stem)) continue;
        otherTokens ??= lex(source);
        if (isEntrypoint || isExternal || (jose && isGen)) {
          if (referencesCryptoHelper(other, otherTokens, { name: "\0", ...info })) {
            packagePrivate.delete(candidatePath);
          }
        } else if (reExportsCryptoModule(other, otherTokens, info)) {
          packagePrivate.delete(candidatePath);
        }
      }
    }
  }
  for (const [path, { name, kind }] of candidates) {
    allowed.set(path, { name, kind });
  }
  const usage = collectCryptoPackageUsage(trackedFiles, readText, isVerificationSource, lex, packagePrivate);
  for (const path of packagePrivate.keys()) {
    allowed.set(path, { kind: "packagePrivate", usage: usage.get(path) });
  }
  return allowed;
}

function sameModuleCallArities(tokens, declIndex, name) {
  const arities = new Set();
  for (let i = 0; i < tokens.length; i++) {
    if (i === declIndex || tokens[i].value !== name) continue;
    if (tokens[i - 1]?.value === "." || tokens[i - 1]?.value === "function" ||
        tokens[i - 1]?.value === "const" || tokens[i - 1]?.value === "let" ||
        tokens[i - 1]?.value === "var") continue;
    if (tokens[i + 1]?.value === "(") {
      const args = countCallArgs(tokens, i + 1);
      if (args !== undefined) arities.add(args);
    }
  }
  return arities;
}

export function privateCryptoHelperExport(tokens, i, entry, operations) {
  if (!entry) return false;
  if (entry.kind === "packagePrivate") {
    const next = tokens[i + 1]?.value;
    const usage = entry.usage;
    if (next === "function" || (next === "async" && tokens[i + 2]?.value === "function")) {
      const nameIndex = next === "function" ? i + 2 : i + 3;
      const name = tokens[nameIndex]?.value;
      if (!/^[A-Za-z_$][\w$]*$/u.test(name ?? "") || operations.has(name.replaceAll("_", "").toLowerCase())) return false;
      const selfCalls = sameModuleCallArities(tokens, nameIndex, name);
      if (!usage?.imported.has(name) && selfCalls.size === 0) return false;
      let cursor = nameIndex + 1;
      if (tokens[cursor]?.value === "<") {
        let angle = 1;
        cursor++;
        while (cursor < tokens.length && angle > 0) {
          if (tokens[cursor].value === "<") angle++;
          else if (tokens[cursor].value === ">") angle--;
          cursor++;
        }
        if (angle !== 0) return false;
      }
      const parsed = parseTsParamList(tokens, cursor, { requireTypes: true });
      if (!parsed) return false;
      const called = new Set([...(usage?.arities.get(name) ?? []), ...selfCalls]);
      if (called.size > 0 && [...called].some((n) => n < parsed.minArgs || n > parsed.maxArgs)) return false;
      // Require explicit return type (`: ...`) before `{` and reject `any`.
      cursor = parsed.closeParen + 1;
      if (tokens[cursor]?.value !== ":") return false;
      let depth = 0;
      while (cursor < tokens.length) {
        const value = tokens[cursor].value;
        if (value === "any") return false;
        if (depth === 0 && value === "{") return true;
        if (depth === 0 && (value === ";" || value === "export")) return false;
        if (["(", "[", "<"].includes(value)) depth++;
        else if ([")", "]", ">"].includes(value) && tokens[cursor - 1]?.value !== "=") depth--;
        cursor++;
      }
      return false;
    }
    if (next === "const") {
      const name = tokens[i + 2]?.value;
      if (!/^[A-Za-z_$][\w$]*$/u.test(name ?? "") || operations.has(name.replaceAll("_", "").toLowerCase())) return false;
      const selfCalls = sameModuleCallArities(tokens, i + 2, name);
      if (!usage?.imported.has(name) && selfCalls.size === 0) return false;
      let depth = 0;
      let angleDepth = 0;
      let assignIndex = -1;
      let sawArrow = false;
      let arrowIndex = -1;
      for (let j = i + 3; j < tokens.length; j++) {
        const value = tokens[j].value;
        if (["(", "[", "{"].includes(value)) depth++;
        else if ([")", "]", "}"].includes(value)) depth--;
        else if (depth === 0 && value === "<" && tokens[j + 1]?.value !== "=") angleDepth++;
        else if (depth === 0 && value === ">" && tokens[j - 1]?.value !== "=" && tokens[j + 1]?.value !== "=" && angleDepth > 0) angleDepth--;
        if (depth < 0) return false;
        if (depth !== 0 || angleDepth !== 0) continue;
        if (value === "," || value === "export") return false;
        if (value === "=" && tokens[j + 1]?.value === ">") {
          if (assignIndex >= 0 && arrowIndex < 0) {
            sawArrow = true;
            arrowIndex = j;
          }
          j++;
          continue;
        }
        if (value === "=" && assignIndex < 0) {
          assignIndex = j;
          continue;
        }
        if (value === ";") {
          if (assignIndex < 0) return false;
          const rhsStart = assignIndex + 1;
          if (sawArrow) {
            const hasTypeofContract = tokens[i + 3]?.value === ":" && tokens[i + 4]?.value === "typeof" &&
              /^[A-Za-z_$][\w$]*$/u.test(tokens[i + 5]?.value ?? "") &&
              hasImportedGeneratedType(tokens, tokens[i + 5].value);
            let openParen = tokens[rhsStart]?.value === "async" ? rhsStart + 1 : rhsStart;
            // A single unconstrained type parameter does not change call arity.
            if (tokens[openParen]?.value === "<" && /^[A-Z]$/u.test(tokens[openParen + 1]?.value ?? "") &&
                tokens[openParen + 2]?.value === ">") openParen += 3;
            const parsed = parseTsParamList(tokens, openParen, { requireTypes: !hasTypeofContract });
            if (!parsed) return false;
            const called = new Set([...(usage?.arities.get(name) ?? []), ...selfCalls]);
            if (called.size > 0 && [...called].some((n) => n < parsed.minArgs || n > parsed.maxArgs)) return false;
            if (!hasTypeofContract) {
              // Require explicit return type (`: ...`) between `)` and `=>`, and no `any`.
              if (tokens[parsed.closeParen + 1]?.value !== ":") return false;
              for (let k = parsed.closeParen + 2; k < arrowIndex; k++) {
                if (tokens[k].value === "any") return false;
              }
            }
            return true;
          }
          if (tokens[rhsStart]?.value === "Object" && tokens[rhsStart + 1]?.value === "." &&
              tokens[rhsStart + 2]?.value === "freeze" && tokens[j - 1]?.value === ")") {
            let openParen = rhsStart + 3;
            let pickKeys;
            if (tokens[openParen]?.value === "<") {
              let angle = 1;
              const startAngle = openParen;
              openParen++;
              while (openParen < j && angle > 0) {
                if (tokens[openParen].value === "<") angle++;
                else if (tokens[openParen].value === ">") angle--;
                openParen++;
              }
              if (angle !== 0) return false;
              const typeArgs = tokens.slice(startAngle + 1, openParen - 1);
              if (typeArgs[0]?.value === "Pick" && typeArgs[1]?.value === "<" &&
                  typeArgs[2]?.value === "typeof" && /^[A-Za-z_$][\w$]*$/u.test(typeArgs[3]?.value ?? "") &&
                  hasImportedGeneratedType(tokens, typeArgs[3].value)) {
                pickKeys = new Set(typeArgs.filter((t) => t.literal !== undefined).map((t) => t.literal));
              }
            }
            if (tokens[openParen]?.value !== "(" || tokens[openParen + 1]?.value !== "{") return false;
            const extracted = extractObjectKeys(tokens, openParen + 1);
            if (!extracted || extracted.keys.length === 0) return false;
            if (pickKeys) {
              if (pickKeys.size !== extracted.keys.length || !extracted.keys.every((k) => pickKeys.has(k))) return false;
            }
            const usedMembers = usage.members.get(name);
            if (usedMembers && usedMembers.size > 0 && !extracted.keys.every((k) => usedMembers.has(k))) return false;
            return true;
          }
          if (tokens[rhsStart]?.value === "{" && tokens[j - 2]?.value === "as" && tokens[j - 1]?.value === "const") {
            const extracted = extractObjectKeys(tokens, rhsStart);
            if (!extracted || extracted.keys.length === 0) return false;
            const usedMembers = usage.members.get(name);
            if (usedMembers && usedMembers.size > 0 && !extracted.keys.every((k) => usedMembers.has(k))) return false;
            return true;
          }
          return false;
        }
      }
      return false;
    }
    if (next === "type") {
      const name = tokens[i + 2]?.value;
      return /^[A-Za-z_$][\w$]*$/u.test(name ?? "") &&
        !operations.has(name.replaceAll("_", "").toLowerCase()) &&
        (tokens[i + 3]?.value === "=" || tokens[i + 3]?.value === "<");
    }
    return false;
  }
  if (operations.has(entry.name.replaceAll("_", "").toLowerCase())) return false;
  if (tokens.filter(({ value }) => value === "export").length !== 1) return false;
  if (entry.kind === "function") {
    return tokens[i + 1]?.value === "function" &&
      tokens[i + 2]?.value === entry.name &&
      tokens[i + 3]?.value === "(";
  }
  if (entry.kind === "constObject") {
    if (tokens[i + 1]?.value !== "const" || tokens[i + 2]?.value !== entry.name ||
        tokens[i + 3]?.value !== "=" || tokens[i + 4]?.value !== "{") return false;
    let depth = 0;
    for (let j = i + 4; j < tokens.length; j++) {
      const value = tokens[j].value;
      if (["(", "[", "{"].includes(value)) depth++;
      if ([")", "]", "}"].includes(value)) depth--;
      if (depth < 0) return false;
      if (depth === 0) {
        return tokens[j + 1]?.value === "as" && tokens[j + 2]?.value === "const" && tokens[j + 3]?.value === ";";
      }
    }
  }
  if (entry.kind === "frozenObject") {
    if (tokens[i + 1]?.value !== "const" || tokens[i + 2]?.value !== entry.name ||
        tokens[i + 3]?.value !== "=" || tokens[i + 4]?.value !== "Object" ||
        tokens[i + 5]?.value !== "." || tokens[i + 6]?.value !== "freeze" ||
        tokens[i + 7]?.value !== "(" || tokens[i + 8]?.value !== "{") return false;
    let depth = 0;
    for (let j = i + 8; j < tokens.length; j++) {
      const value = tokens[j].value;
      if (["(", "[", "{"].includes(value)) depth++;
      if ([")", "]", "}"].includes(value)) depth--;
      if (depth < 0) return false;
      if (depth === 0) {
        return tokens[j + 1]?.value === ")" && tokens[j + 2]?.value === ";";
      }
    }
  }
  return false;
}
