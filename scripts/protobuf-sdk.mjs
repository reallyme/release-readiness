// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { matcher } from "./protobuf-json.mjs";

const swift = "packages/swift/Sources/ReallyMeCodec/";
const kotlin = "packages/kotlin/src/main/kotlin/me/really/codec/";

// Only reviewed method signatures on these concrete receivers qualify.
// The corresponding generated operation and a call to its adapter must
// both exist. Public extensions, further overloads and aliases fail closed.
const dataMethods = [
  "base64Encode(_ data: Data) -> String",
  "base64DecodeData(_ text: String) -> Data",
  "base64urlEncode(_ data: Data) -> String",
  "base64urlDecodeData(_ text: String) -> Data",
  "bytesToLowerHex(_ data: Data) -> String",
  "lowerHexToData(_ text: String) -> Data",
  "base58btcEncode(_ data: Data) -> String",
  "base58btcDecodeData(_ text: String) -> Data",
  "multibaseBase58btcEncode(_ data: Data) -> String",
  "multibaseBase64urlEncode(_ data: Data) -> String",
  "multibaseDecodeData(_ text: String) -> Data",
  "multicodecLookupPrefix(_ data: Data) -> ReallyMeMulticodecLookupResult",
  "multicodecStripPrefix(_ data: Data) -> Data",
  "multikeyEncode(codecName: String, publicKey: Data) -> String",
  "dagCborEncodeData(_ value: ReallyMeDeterministicCborValue) -> Data",
  "dagCborDecode(_ data: Data) -> ReallyMeDeterministicCborValue",
  "dagCborComputeCid(_ data: Data) -> String",
  "dagCborVerifyCid(cid: String, data: Data) -> ReallyMeDagCborCidVerification",
  "dagCborSha256ContentHashData(_ data: Data) -> Data",
  "dagCborMultihashData(_ data: Data) -> Data",
  "deterministicCborEncodeData(_ value: ReallyMeDeterministicCborValue) -> Data",
  "deterministicCborDecode(_ data: Data) -> ReallyMeDeterministicCborValue",
  "processOperation(_ request: Data) -> Data",
  "processOperationJson(_ requestJson: Data) -> Data",
  "decodePem(_ pem: Data, options: ReallyMePemDecodeOptions = ReallyMePemDecodeOptions()) -> ReallyMePemDocument",
  "encodePemData(label: ReallyMePemLabel, der: Data, options: ReallyMePemEncodeOptions = ReallyMePemEncodeOptions()) -> Data",
];
const operations = [
  "multicodecPrefixForName(_ name: String) -> ReallyMeMulticodecMetadata",
  "multicodecLookupPrefix(_ bytes: [UInt8]) -> ReallyMeMulticodecLookupResult",
  "multicodecTable() -> ReallyMeMulticodecTable",
  "multikeyParse(_ multikey: String) -> ReallyMeParsedMultikey",
  "dagCborVerifyCid(cid: String, bytes payload: [UInt8]) -> ReallyMeDagCborCidVerification",
  "processOperation(_ request: [UInt8]) -> [UInt8]",
  "processOperationJson(_ requestJson: [UInt8]) -> [UInt8]",
  "decodePem(_ pem: [UInt8], options: ReallyMePemDecodeOptions = ReallyMePemDecodeOptions()) -> ReallyMePemDocument",
  "encodePem(label: ReallyMePemLabel, der: [UInt8], options: ReallyMePemEncodeOptions = ReallyMePemEncodeOptions()) -> [UInt8]",
];
const cborOperations = [
  "deterministicCborEncode(_ value: ReallyMeDeterministicCborValue) -> [UInt8]",
  "deterministicCborDecode(_ bytes: [UInt8]) -> ReallyMeDeterministicCborValue",
  "dagCborEncode(_ value: ReallyMeDeterministicCborValue) -> [UInt8]",
  "dagCborDecode(_ bytes: [UInt8]) -> ReallyMeDeterministicCborValue",
];

const commonSwift = [
  "null() -> ReallyMeDeterministicCborValue",
  "bool(_ value: Bool) -> ReallyMeDeterministicCborValue",
  "unsigned(_ value: UInt64) -> ReallyMeDeterministicCborValue",
  "negative(_ value: Int64) throws(ReallyMeCodecError) -> ReallyMeDeterministicCborValue",
  "text(_ value: String) -> ReallyMeDeterministicCborValue",
  "bytes(_ value: [UInt8]) -> ReallyMeDeterministicCborValue",
  "bytes(_ value: Data) -> ReallyMeDeterministicCborValue",
  "array(_ values: [ReallyMeDeterministicCborValue]) -> ReallyMeDeterministicCborValue",
  "mapText(_ entries: [(String, ReallyMeDeterministicCborValue)]) -> ReallyMeDeterministicCborValue",
];
const deterministicSwift = [
  "mapInt(_ entries: [(UInt64, ReallyMeDeterministicCborValue)]) -> ReallyMeDeterministicCborValue",
  "intKey(_ value: UInt64) -> ReallyMeDeterministicCborMapKey",
  "intKey(_ value: Int64) throws(ReallyMeCodecError) -> ReallyMeDeterministicCborMapKey",
  "textKey(_ value: String) -> ReallyMeDeterministicCborMapKey",
  "entry(key: ReallyMeDeterministicCborMapKey, value: ReallyMeDeterministicCborValue) -> ReallyMeDeterministicCborMapEntry",
];

const commonKotlin = [
  "nullValue(): ReallyMeDeterministicCborValue",
  "bool(value: Boolean): ReallyMeDeterministicCborValue",
  "unsigned(value: ULong): ReallyMeDeterministicCborValue",
  "unsignedLong(value: Long): ReallyMeDeterministicCborValue",
  "negative(value: Long): ReallyMeDeterministicCborValue",
  "text(value: String): ReallyMeDeterministicCborValue",
  "bytes(value: ByteArray): ReallyMeDeterministicCborValue",
  "array(values: List<ReallyMeDeterministicCborValue>): ReallyMeDeterministicCborValue",
  "mapText(entries: List<Pair<String, ReallyMeDeterministicCborValue>>): ReallyMeDeterministicCborValue",
  "mapText(entries: Map<String, ReallyMeDeterministicCborValue>): ReallyMeDeterministicCborValue",
];
const deterministicKotlin = [
  "unsignedDecimal(value: String): ReallyMeDeterministicCborValue",
  "mapInt(entries: List<Pair<ULong, ReallyMeDeterministicCborValue>>): ReallyMeDeterministicCborValue",
  "mapUnsignedLong(entries: Map<Long, ReallyMeDeterministicCborValue>): ReallyMeDeterministicCborValue",
  "intKey(value: ULong): ReallyMeDeterministicCborMapKey",
  "intKey(value: Long): ReallyMeDeterministicCborMapKey",
  "textKey(value: String): ReallyMeDeterministicCborMapKey",
  "entry(key: ReallyMeDeterministicCborMapKey, value: ReallyMeDeterministicCborValue,): ReallyMeDeterministicCborMapEntry",
];

export function sdkEvidence(generated, readText, schemas, hasOrigin) {
  const source = (path) => {
    if (!generated.has(path)) return "";
    const text = readText(path);
    return hasOrigin(text, schemas) ? text : "";
  };
  const proto = source(swift + "Generated/CodecProto.swift");
  const branches = new Set();
  for (const match of proto.matchAll(/^    case (\w+)\(ReallyMeProtoCodec\w+Request\)$/gmu)) {
    branches.add(match[1].toLowerCase());
  }
  return {
    branches,
    envelope: proto.includes("struct ReallyMeProtoCodecApiOperationRequest:") &&
      proto.includes("struct ReallyMeProtoCodecApiOperationResponse:"),
    swiftValues: source(swift + "Generated/CodecCborViews.swift").includes("enum ReallyMeDeterministicCborValue"),
    kotlinValues: source(kotlin + "generated/CodecCborViews.kt").includes("class ReallyMeDeterministicCborValue"),
  };
}

function swiftMethods(filename, evidence, find, body, allow) {
  const data = filename === "DataErgonomics.swift";
  const main = filename === "ReallyMeCodec.swift";
  const header = main ? "public struct ReallyMeCodec: Sendable {" : "extension ReallyMeCodec {";
  const codec = find(header);
  const scope = body(codec);
  if (!scope || !evidence.envelope) return;
  if (main && find("let provider: ReallyMeCodecRustCAbiProvider", scope)) {
    allow(codec);
    allow(find("public init() throws(ReallyMeCodecError) {", scope));
    allow(find("public init(rustCAbiLibrary: ReallyMeCodecRustCAbiLibrary) throws(ReallyMeCodecError) {", scope));
  }
  if (data) {
    for (const [type, property] of [["MulticodecMetadata", "prefix"], ["ParsedMultikey", "publicKey"], ["PemDocument", "der"]]) {
      const receiver = body(find("extension ReallyMe" + type + " {"));
      allow(find("public var " + property + "Data: Data { Data(" + property + ") }", receiver));
    }
  }
  const aliases = new Map([["bytesToLowerHex", "lowerHexEncode"], ["lowerHexToBytes", "lowerHexDecode"],
    ["encodePem", "pemEncode"], ["decodePem", "pemDecode"]]);
  for (const signature of data ? dataMethods : main ? operations : cborOperations) {
    const name = signature.split("(")[0];
    const method = name === "lowerHexToData" ? "lowerHexToBytes" : name.replace(/Data$/u, "");
    const branch = aliases.get(method) ?? method;
    const transport = ["processOperation", "processOperationJson"].includes(method);
    if (!transport && !evidence.branches.has(branch.toLowerCase())) continue;
    const declaration = find("public func " + signature.replace(" -> ", " throws(ReallyMeCodecError) -> ") + " {", scope);
    const call = data ? "try " + method + "(" : transport ? "provider." + method + "(" :
      main ? branch + "OperationRequestBytes(" : "." + branch + "(request)";
    if (find(call, body(declaration), false)) allow(declaration);
  }
}

// CBOR construction preserves native range checks. These factories can only
// return the generated value, key and entry projections.
function factories(isSwift, find, body, allow) {
  const common = isSwift ? commonSwift : commonKotlin;
  const extra = isSwift ? deterministicSwift : deterministicKotlin;
  for (const kind of ["Deterministic", "Dag"]) {
    const header = find("public " + (isSwift ? "enum" : "object") + " ReallyMe" + kind + "Cbor {");
    const scope = body(header);
    allow(header);
    for (const method of kind === "Dag" ? common : [...common, ...extra]) {
      const declaration = isSwift ? "public static func " + method + " {" : "public fun " + method;
      allow(find(declaration, scope));
    }
  }
  if (!isSwift) return;
  const integer = find("public struct ReallyMeDeterministicCborNegativeInteger: Sendable, CustomStringConvertible, CustomDebugStringConvertible, CustomReflectable {");
  const scope = body(integer);
  const init = find("public init(_ value: Int64) throws(ReallyMeCodecError) {", scope);
  if (!find("guard value < 0 else", body(init))) return;
  allow(integer);
  allow(init);
  allow(find("public let value: Int64", scope));
  presentation(scope, find, allow);
}

function presentation(scope, find, allow) {
  for (const member of ["description: String", "debugDescription: String", "customMirror: Mirror"]) {
    allow(find("public var " + member + " {", scope));
  }
}

export function sdkBindings(path, tokens, contract, lex) {
  const bindings = new Set();
  const isSwift = path.startsWith(swift);
  if (!isSwift && !path.startsWith(kotlin)) return bindings;
  const name = path.slice((isSwift ? swift : kotlin).length);
  const { find, body } = matcher(tokens, lex);
  const allow = (item) => {
    if (item) bindings.add(item.start + (isSwift ? 0 : 1));
  };
  const messages = contract.codec?.messages;
  if (!messages?.has("CodecApiOperationRequest") || !messages.has("CodecApiOperationResult")) return bindings;
  const sdk = contract.sdk;
  if (isSwift && ["ReallyMeCodec.swift", "ProcessCbor.swift", "DataErgonomics.swift"].includes(name)) {
    swiftMethods(name, sdk, find, body, allow);
  }
  if (messages.has("CodecDeterministicCborValue") &&
      (isSwift ? name === "DeterministicCbor.swift" && sdk.swiftValues : name === "DeterministicCbor.kt" && sdk.kotlinValues)) {
    factories(isSwift, find, body, allow);
  }
  if (isSwift && name === "RustCAbiLibrary.swift" && sdk.branches.has("verifylibrary") && sdk.branches.has("loadlibrary")) {
    const library = find("public final class ReallyMeCodecRustCAbiLibrary: @unchecked Sendable {");
    const scope = body(library);
    if (!find("private let handle: UnsafeMutableRawPointer", scope)) return bindings;
    allow(library);
    allow(find("public static let maximumVerifiedLibraryBytes = 134_217_728", scope));
    for (const [args, type] of [["", "LibraryLoad"], [", expectedSHA256: [UInt8]", "VerifiedLibrary"]]) {
      const init = find("public convenience init(path: String" + args + ") throws(ReallyMeCodecError) {", scope);
      if (find("var request = ReallyMeProtoCodec" + type + "Request()", body(init))) allow(init);
    }
  }
  if (!isSwift && name === "ReallyMeCodecRustNativeProvider.kt" && messages.has("CodecLibraryLoadRequest")) {
    const provider = find("public object ReallyMeCodecRustNativeProvider {");
    const load = find("public fun loadLibrary(path: String) { loadLibraryRequest(CodecLibraryLoadRequest.newBuilder().setAbsolutePath(path).build()) }", body(provider));
    if (load) {
      allow(provider);
      allow(load);
    }
  }
  if (!messages.has("CodecPemDecodeResult")) return bindings;
  if (isSwift && name === "StructuredResults.swift") {
    const doc = find("public final class ReallyMePemDocument: @unchecked Sendable, CustomStringConvertible, CustomDebugStringConvertible, CustomReflectable {");
    const scope = body(doc);
    if (find("init(from result: ReallyMeProtoCodecPemDecodeResult) throws(ReallyMeCodecError) {", scope) &&
        find("deinit { ReallyMeCodecMemory.clearOwned(&derBytes) }", scope)) {
      allow(doc);
      allow(find("public let label: ReallyMePemLabel", scope));
      allow(find("public var der: [UInt8] { derBytes }", scope));
      presentation(scope, find, allow);
    }
  }
  if (!isSwift && name === "StructuredResults.kt") {
    const doc = find("public class ReallyMePemDocument internal constructor(result: CodecPemDecodeResult) : AutoCloseable {");
    const scope = body(doc);
    if (find("override fun close() { derBytes.fill(0) closed = true }", scope) &&
        find("derBytes = result.der.toByteArray()", scope, false)) {
      allow(doc);
      allow(find("public val label: ReallyMePemLabel", scope));
      allow(find("public fun der(): ByteArray {", scope));
    }
  }
  return bindings;
}
