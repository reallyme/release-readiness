// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { isDeepStrictEqual } from "node:util";

const schema = "crates/proto/proto/reallyme/cose/v1/cose.proto";
const ts = "packages/ts/src/";
const wasm = ts + "wasm-contract.ts";
const swift = "packages/swift/Sources/";
const kotlin = "packages/kotlin/src/main/kotlin/me/really/cose/";
const android = "packages/kotlin-android/src/main/kotlin/me/really/cose/";

// Compare source tokens, including string values. A comment, error message or
// nested declaration cannot serve as evidence of a public adapter.
function reader(path, source, tokenize) {
  const language = path.split(".").at(-1);
  const lex = text => tokenize(text, language).map(token => token.literal === undefined ? token.value : JSON.stringify(token.literal));
  const values = lex(source);
  const depths = [];
  let depth = 0;
  for (const value of values) {
    depths.push(depth);
    if (value === "{") depth++;
    if (value === "}") depth--;
  }
  const conditional = language === "swift" && values.some((value, i) => value === "#" && values[i + 1] === "if");
  const scopes = new Map();
  function locate(text, level, start = 0, end = values.length) {
    if (conditional || depth !== 0) return undefined;
    const expected = lex(text);
    let found;
    for (let i = start; i + expected.length <= end; i++) {
      if (level !== undefined && depths[i] !== level) continue;
      if (!expected.every((value, n) => value === values[i + n])) continue;
      if (found !== undefined) return undefined;
      found = i;
    }
    return found;
  }
  const allowed = new Set();
  function bind(signature, keyword, level, evidence = []) {
    const index = locate(signature, level);
    if (index === undefined) return false;
    // A matching method on a different owner cannot discharge this binding.
    const parent = scopes.get(level);
    if (level && (!parent || index <= parent.start || index >= parent.end)) return false;
    const pattern = lex(signature);
    const offset = pattern.indexOf(keyword);
    if (offset < 0) return false;
    let start = index + pattern.length;
    if (evidence.length && pattern.at(-1) !== "{") return false;
    if (pattern.at(-1) === "{") {
      const end = values.findIndex((value, i) => i >= start && value === "}" && depths[i] === level + 1);
      if (end < 0) return false;
      if (level === 0 || keyword === "object") scopes.set(level + 1, { start: start - 1, end });
      for (const [nested, text] of evidence) {
        const position = locate(text, level + nested, start, end);
        if (position === undefined) return false;
        for (let i = start; i < position; i++) {
          if (depths[i] === level + 1 && values[i] === "return") return false;
        }
        start = position + lex(text).length;
      }
    }
    allowed.add(index + offset);
    return true;
  }
  return { allowed, bind, has: (text, level = 0) => locate(text, level) !== undefined,
    exact: text => isDeepStrictEqual(values, lex(text)),
    count: word => values.filter(value => value === word).length };
}

function closedPackage(source) {
  let pkg;
  try { pkg = JSON.parse(source); } catch { return false; }
  const entry = path => ({ types: "./dist/" + path + ".d.ts", default: "./dist/" + path + ".js" });
  return pkg?.name === "@reallyme/cose" && pkg.type === "module" && pkg.main === "./dist/index.js" &&
    pkg.types === "./dist/index.d.ts" && !["typesVersions", "typings", "browser", "module", "bin", "imports"].some(key => Object.hasOwn(pkg, key)) &&
    Array.isArray(pkg.files) && pkg.files.every(name => typeof name === "string") &&
    isDeepStrictEqual([...pkg.files].sort(), ["LICENSE", "NOTICE", "README.md", "dist"]) &&
    isDeepStrictEqual(pkg.exports, {
      ".": entry("index"),
      "./proto": entry("generated/reallyme/cose/v1/cose_pb"),
      "./wasm/reallyme_cose_wasm.js": entry("wasm/reallyme_cose_wasm"),
      "./wasm/reallyme_cose_wasm_bg.wasm": { default: "./dist/wasm/reallyme_cose_wasm_bg.wasm" },
    });
}

function typescript(read, code, lines) {
  const declarations = [
    "// WASM factory: createCose => CoseOperationRequest CoseOperationResponseV2",
    "// WASM bytes: executeProtobuf => executeOperation",
    "// WASM bytes: executeProtoJson => executeOperationJson",
    "// WASM signer: sign1WithCrypto => sign1_prepare_external sign1_finish_external",
  ];
  if (!lines.includes("// ABI wasm: #[wasm_bindgen(js_name = executeOperation)] pub fn execute_operation(input: &Uint8Array) -> Uint8Array") ||
      !lines.includes("// ABI wasm: #[wasm_bindgen(js_name = executeOperationJson)] pub fn execute_operation_json(input: &Uint8Array) -> Uint8Array") ||
      !closedPackage(read("packages/ts/package.json")) ||
      !isDeepStrictEqual(lines.filter(line => line.startsWith("// WASM ")), declarations)) return false;
  const contract = code(wasm);
  if (!contract.exact(`
    import type { CoseErrorReason, CoseOperationRequest, CoseOperationResponseV2, CoseSign1PrepareExternalRequest, }
      from "./generated/reallyme/cose/v1/cose_pb.js";
    export class CoseBoundaryError extends Error {
      constructor(public readonly reason: CoseErrorReason) { super("COSE request failed"); this.name = "CoseBoundaryError"; }
    }
    export type Cose = Readonly<{
      executeOperation(request: Readonly<CoseOperationRequest>): CoseOperationResponseV2;
      executeProtobuf(request: Uint8Array): Uint8Array;
      executeProtoJson(request: Uint8Array): Uint8Array;
    }>;
    export type CoseWasmSource = BufferSource | URL | Request | Response | WebAssembly.Module;
    export type CoseFactory = (source?: CoseWasmSource) => Promise<Cose>;
    export type Sign1WithCrypto = (cose: Cose, request: Readonly<CoseSign1PrepareExternalRequest>,
      publicKey: Uint8Array, secretKey: Uint8Array,) => Uint8Array;`)) return false;
  const index = code(ts + "index.ts");
  const exports = [
    '{ CoseErrorReason } from "./generated/reallyme/cose/v1/cose_pb.js";',
    '{ createCose } from "./create-cose.js";',
    '{ CoseBoundaryError } from "./wasm-contract.js";',
    'type { Cose, CoseWasmSource } from "./wasm-contract.js";',
    '{ sign1WithCrypto } from "./sign-with-crypto.js";',
    '{ create, fromBinary, toBinary } from "@bufbuild/protobuf";',
  ].map(entry => "export " + entry);
  if (!index.exact(exports.join("\n")) || !exports.every(entry => index.bind(entry, "export", 0))) return false;
  const factory = code(ts + "create-cose.ts");
  const signer = code(ts + "sign-with-crypto.ts");
  return factory.count("export") === 1 && signer.count("export") === 1 &&
    factory.has('import { CoseBoundaryError, type CoseFactory } from "./wasm-contract.js";') &&
    factory.has('import { fromBinary, isMessage, toBinary } from "@bufbuild/protobuf";') &&
    factory.has('CoseOperationRequestSchema, type CoseOperationResponseV2, CoseOperationResponseV2Schema, } from "./generated/reallyme/cose/v1/cose_pb.js";', 1) &&
    factory.bind("export const createCose: CoseFactory = async (source) => {", "export", 0, [
      [2, 'const loader = await import("./wasm/reallyme_cose_wasm.js");'],
      [2, "binaryOperation = loader.executeOperation; jsonOperation = loader.executeOperationJson;"],
      [1, "return Object.freeze({"],
      [2, "executeOperation(request: Readonly<CoseOperationRequest>): CoseOperationResponseV2 {"],
      [4, "if (!isMessage(request, CoseOperationRequestSchema)) {"],
      [4, "encoded = toBinary(CoseOperationRequestSchema, request);"],
      [4, "const response = executeBytes(binaryOperation, encoded);"],
      [5, "return fromBinary(CoseOperationResponseV2Schema, response, { readUnknownFields: false });"],
      [4, "encoded.fill(0);"],
      [2, "executeProtobuf(request: Uint8Array): Uint8Array { return executeBytes(binaryOperation, request); }"],
      [2, "executeProtoJson(request: Uint8Array): Uint8Array { return executeBytes(jsonOperation, request); }"],
    ]) &&
    signer.has('import { CoseBoundaryError, type Cose, type Sign1WithCrypto } from "./wasm-contract.js";') &&
    signer.has('CoseSign1FinishExternalRequestSchema, CoseSign1PrepareExternalRequestSchema, CoseSignatureAlgorithm, } from "./generated/reallyme/cose/v1/cose_pb.js";', 1) &&
    signer.has("const { outcome } = cose.executeOperation(create(CoseOperationRequestSchema, { operation }));", 1) &&
    signer.bind("export const sign1WithCrypto: Sign1WithCrypto = (cose, request, publicKey, secretKey) => {", "export", 0, [
      [1, "if (!isCose(cose) || !isMessage(request, CoseSign1PrepareExternalRequestSchema) || !isFixedBytes(publicKey) || !isFixedBytes(secretKey) || secretKey.byteLength !== signingSecretBytes) {"],
      [1, "const sign = cryptoSigner(request.algorithm);"],
      [1, "if (!isValidPublicKeyLength(request.algorithm, publicKey.byteLength)) {"],
      [1, "const enrolledPublicKey = new Uint8Array(publicKey);"],
      [2, 'const checkedKey = operationResult(cose, { case: "keyFromPublicBytes", value: create(CoseKeyFromPublicBytesRequestSchema, { algorithm: create(CoseAlgorithmIdentifierSchema, { algorithm: { case: "signature", value: request.algorithm }, }), publicKey: enrolledPublicKey, }), });'],
      [2, "checkedKey.value.keyBytes.fill(0);"],
      [2, 'const prepared = operationResult(cose, { case: "sign1PrepareExternal", value: request });'],
      [2, "const message = prepared.value.signatureStructure;"],
      [3, "key = new Uint8Array(secretKey); signature = sign(message, key);"],
      [2, "finally { key?.fill(0); message.fill(0); }"],
      [3, 'const result = operationResult(cose, { case: "sign1FinishExternal", value: create(CoseSign1FinishExternalRequestSchema, { prepared: request, publicKey: enrolledPublicKey, signature, }), });'],
      [3, "return result.value.coseSign1;"],
      [2, "finally { signature.fill(0); }"],
      [1, "finally { enrolledPublicKey.fill(0); }"],
    ]);
}

export function coseSdkBindings(files, generated, readText, tokenize, reject) {
  const bindings = new Map();
  if (!generated.has(wasm)) return bindings;
  function read(path) {
    if (!files.has(path)) return "";
    const source = readText(path);
    return Buffer.byteLength(source) <= 256 * 1024 ? source : "";
  }
  function code(path) {
    const view = reader(path, read(path), tokenize);
    bindings.set(path, view.allowed);
    return view;
  }
  const lines = readText(schema).split("\n");
  if (!typescript(read, code, lines)) {
    reject("invalid COSE TypeScript package or WASM adapter");
    return new Map();
  }
  if (!mobile(code, lines)) {
    reject("invalid COSE mobile signer, snapshot or inspection adapter");
    return new Map();
  }
  return bindings;
}

// The native inspectors return a signed registration or a negative typed
// reason. Only the generated selector may cross the public boundary.
function inspectKeys(code, lines) {
  const apple = code(swift + "CosePublicKey.swift");
  const jvm = code(kotlin + "CosePublicKey.kt");
  return lines.includes('// ABI c_abi: pub unsafe extern "C" fn rm_cose_public_key_registration(input: Input) -> i32') &&
    lines.some(line => line.startsWith('// ABI jni: pub extern "system" fn Java_me_really_cose_NativeBridge_publicKeyRegistrationNative<')) &&
    apple.bind("public struct CosePublicKey: Equatable, Sendable {", "public", 0) &&
    apple.bind("public let algorithm: CoseKeySignatureAlgorithm", "public", 1) &&
    apple.bind("public var signatureRegistration: Int32 { algorithm.rawValue }", "public", 1) &&
    apple.bind("public init(inspecting encoded: Data) throws(CoseErrorReason) {", "public", 1, [
      [1, "try checkABI()"],
      [1, "let registration = encoded.withUnsafeBytes { rm_cose_public_key_registration(input($0)) }"],
      [1, "guard registration != 0, registration != Int32.min else { throw .backendInternal }"],
      [1, "guard registration > 0 else { throw CoseErrorReason(rawValue: -registration) }"],
      [1, "guard let value = CoseKeySignatureAlgorithm(rawValue: registration) else { throw .backendInternal } algorithm = value"],
    ]) &&
    jvm.bind("public class CosePublicKey private constructor(public val algorithm: CoseKeySignatureAlgorithm) {", "class", 0) &&
    jvm.bind("public val signatureRegistration: Int get() = algorithm.number", "val", 1) &&
    jvm.bind("public companion object {", "object", 1) &&
    jvm.bind("@JvmStatic @Throws(CoseException::class) public fun inspect(encoded: ByteArray): CosePublicKey {", "fun", 2, [
      [1, "NativeBridge.requireAvailable() val result = NativeBridge.publicKeyRegistrationNative(encoded)"],
      [1, "if (result == 0 || result == Int.MIN_VALUE) throw CoseException(CoseErrorReason.BACKEND_INTERNAL)"],
      [1, "if (result < 0) throw CoseException(CoseErrorReason(-result))"],
      [1, "val algorithm = CoseKeySignatureAlgorithm.entries.firstOrNull { it.number == result } ?: throw CoseException(CoseErrorReason.BACKEND_INTERNAL) return CosePublicKey(algorithm)"],
    ]);
}

// A prepared operation owns its original message and enrolled public key.
// There is no public initializer for an arbitrary snapshot or replacement key.
function snapshots(code) {
  const apple = code(swift + "CoseSign1Options.swift");
  const jvm = code(kotlin + "CoseSign1Options.kt");
  return apple.bind("public final class CosePreparedSign1: Sendable {", "public", 0, [
    [1, "fileprivate init(request: MobileCoseSign1PrepareExternalRequest, publicKey: Data) throws(CoseErrorReason) {"],
    [2, "operation.sign1PrepareExternal = request defer { wipePrepareRequest(&operation.sign1PrepareExternal) } var result = try externalSign1(operation) defer { wipeOperationResult(&result) }"],
    [2, "var encodedRequest = try encodeMessage(request) defer { encodedRequest.resetBytes(in: encodedRequest.startIndex..<encodedRequest.endIndex) }"],
    [2, "self.state = OSAllocatedUnfairLock(initialState: State(prepared: Array(encodedRequest), publicKey: Array(publicKey), message: Array(value.signatureStructure)))"],
    [1, "deinit { close() }"],
  ]) &&
    apple.bind("public var bytesToSign: Data {", "public", 1, [
      [2, "current.closed ? Data() : Data(current.message)"],
    ]) &&
    apple.bind("public func close() {", "public", 1, [
      [2, "if current.closed { return }"],
      [2, "current.prepared.withUnsafeMutableBufferPointer { $0.update(repeating: 0) }"],
      [2, "current.message.withUnsafeMutableBufferPointer { $0.update(repeating: 0) }"],
      [2, "current.publicKey.withUnsafeMutableBufferPointer { $0.update(repeating: 0) }"],
      [2, "current.closed = true"],
    ]) &&
    apple.bind("public func finish(_ signature: Data) throws(CoseErrorReason) -> Data {", "public", 1, [
      [2, "guard !current.closed else { return nil } return (Data(current.prepared), Data(current.publicKey))"],
      [1, "defer { preparedCopy.resetBytes(in: preparedCopy.startIndex..<preparedCopy.endIndex) publicKeyCopy.resetBytes(in: publicKeyCopy.startIndex..<publicKeyCopy.endIndex) }"],
      [1, "var input = MobileCoseSign1FinishExternalRequest()"],
      [2, "input.prepared = try MobileCoseSign1PrepareExternalRequest(serializedBytes: preparedCopy)"],
      [1, "input.publicKey = publicKeyCopy input.signature = signature"],
      [1, "operation.sign1FinishExternal = input"],
      [1, "var result = try externalSign1(operation)"],
      [1, "defer { wipeOperationResult(&result) }"],
      [1, "guard case .sign1FinishExternal(let value) = result.result, !value.coseSign1.isEmpty else { throw .backendInternal } return Data(value.coseSign1)"],
    ]) &&
    jvm.bind("public class CosePreparedSign1 private constructor(private val prepared: ByteArray, private val publicKey: ByteArray, private val message: ByteArray,) : AutoCloseable {", "class", 0, [
      [1, "@Synchronized override fun close() { if (closed) return prepared.fill(0) publicKey.fill(0) message.fill(0) closed = true }"],
    ]) &&
    jvm.bind("public val bytesToSign: ByteArray @Synchronized get() { checkOpen() return message.copyOf() }", "val", 1) &&
    jvm.bind("@Synchronized @Throws(CoseException::class) public fun finish(signature: ByteArray): ByteArray {", "fun", 1, [
      [1, "checkOpen() checkBudget(listOf(prepared, publicKey, signature))"],
      [2, "Sign1Proto.CoseSign1PrepareExternalRequest.parseFrom(prepared)"],
      [1, "val input = Sign1Proto.CoseSign1FinishExternalRequest.newBuilder().setPrepared(snapshot).setPublicKey(ByteString.copyFrom(publicKey)).setSignature(ByteString.copyFrom(signature))"],
      [1, "val result = externalSign1(CoseOperationRequest.newBuilder().setSign1FinishExternal(input).build())"],
      [1, "return result.sign1FinishExternal.coseSign1.toByteArray()"],
    ]) &&
    jvm.has("internal companion object { @JvmSynthetic internal fun prepare(builder: Sign1Proto.CoseSign1PrepareExternalRequest.Builder, algorithm: CoseSign1Algorithm, publicKey: ByteArray,): CosePreparedSign1 {", 1) &&
    jvm.has("val enrolled = publicKey.copyOf() var transferred = false try { CoseSign1.deriveKeyId(algorithm, enrolled).fill(0)", 3) &&
    jvm.has("val input = builder.setAlgorithmValue(algorithm.selector).build() val request = CoseOperationRequest.newBuilder().setSign1PrepareExternal(input).build() val result = externalSign1(request)", 4) &&
    jvm.has("val snapshot = CosePreparedSign1(input.toByteArray(), enrolled, result.sign1PrepareExternal.signatureStructure.toByteArray(),) transferred = true return snapshot", 4) &&
    jvm.has("finally { if (!transferred) enrolled.fill(0) }", 3) &&
    jvm.has("return CosePreparedSign1.prepare(builder, algorithm, publicKey)", 1);
}

function enclave(apple) {
  return apple.bind("public struct SecureEnclaveSigner: CoseES256Signer {", "public", 0) &&
    apple.bind("public let publicKeyX963: Data", "public", 1) &&
    apple.bind("public init(key: SecKey) throws(CoseErrorReason) {", "public", 1, [
      [1, "guard attributes?[kSecAttrTokenID as String] as? String == kSecAttrTokenIDSecureEnclave as String,"],
      [1, "SecKeyIsAlgorithmSupported(key, .sign, .ecdsaSignatureMessageX962SHA256),"],
      [1, "let publicKey = SecKeyCopyPublicKey(key), let point = SecKeyCopyExternalRepresentation(publicKey, nil) as Data?,"],
      [1, "point.count == 65, point.first == 4 else { throw .providerUnavailable }"],
      [1, "self.key = .security(SecurityKey(key)) self.publicKeyX963 = point"],
    ]) &&
    apple.bind("public init(key: SecureEnclave.P256.Signing.PrivateKey) { self.key = .cryptoKit(key) self.publicKeyX963 = key.publicKey.x963Representation }", "public", 1) &&
    apple.bind("public init(cryptoKeyHandle: Data, authenticationPrompt: String? = nil) throws(CoseErrorReason) { let handle = try CryptoKeyHandle(cryptoKeyHandle, authenticationPrompt: authenticationPrompt) self.key = .crypto(handle) self.publicKeyX963 = handle.publicKeyX963 }", "public", 1) &&
    apple.bind("public func sign(message: Data) throws(CoseErrorReason) -> Data {", "public", 1, [
      [1, "switch key {"],
      [2, "case .crypto(let handle): return try handle.sign(message)"],
      [2, "case .security(let key): guard let signature = key.sign(message) else { throw .providerUnavailable }"],
      [3, "der = try key.signature(for: message).derRepresentation"],
      [1, "defer { der.resetBytes(in: der.startIndex..<der.endIndex) }"],
      [2, "return Data(try ReallyMeP256EcdsaSignature.normalizeDerLowS(Array(der)))"],
    ]);
}

function platformKeys(handle, store) {
  return handle.bind("public class AndroidCryptoSigner private constructor(private val handle: ByteArray, private val boundPublicKey: ByteArray,) : CoseES256Signer, AutoCloseable {", "class", 0, [
    [1, "public override val publicKeyX963: ByteArray @Synchronized get() { checkOpen() return boundPublicKey.copyOf() }"],
    [1, "@Synchronized public override fun sign(message: ByteArray): ByteArray { checkOpen() return try { ReallyMeAndroidPlatformKeys.sign(message, handle) }"],
    [1, "@Synchronized override fun close() { closed = true handle.fill(0) boundPublicKey.fill(0) }"],
  ]) &&
    handle.bind("public companion object {", "object", 1) &&
    handle.bind("@JvmStatic @Throws(CoseException::class) public fun fromHandle(privateKeyHandle: ByteArray, publicKeyX963: ByteArray): AndroidCryptoSigner {", "fun", 2, [
      [1, "val point = publicKeyX963.copyOf() val handle = privateKeyHandle.copyOf()"],
      [2, "CoseSign1.deriveKeyId(point).fill(0)"],
      [2, "val publicKey = ReallyMeAndroidPlatformKeys.getPublicKey(handle) if (!publicKey.contentEquals(expected)) throw CoseException(CoseErrorReason.KEY_ALGORITHM_MISMATCH)"],
      [2, "val signer = AndroidCryptoSigner(handle, point) transferred = true return signer"],
      [1, "finally { if (!transferred) { handle.fill(0) point.fill(0) } }"],
    ]) &&
    store.bind("public class AndroidKeystoreSigner private constructor(private val privateKey: PrivateKey, private val publicPoint: ByteArray,) : CoseES256Signer {", "class", 0, [
      [1, "public override val publicKeyX963: ByteArray get() = publicPoint.copyOf()"],
      [1, "public override fun sign(message: ByteArray): ByteArray = keystore {"],
      [2, 'val signature = Signature.getInstance("SHA256withECDSA").run { initSign(privateKey) update(message) sign() }'],
      [3, "ReallyMeP256Ecdsa.normalizeDerSignatureLowS(signature)"],
      [2, "finally { signature.fill(0) }"],
    ]) &&
    store.bind("public enum class Protection { STRONGBOX, TRUSTED_EXECUTION_ENVIRONMENT, }", "class", 1) &&
    store.bind("public companion object {", "object", 1) &&
    store.bind("@Throws(CoseException::class) public fun load(alias: String, protection: Protection): AndroidKeystoreSigner = keystore {", "fun", 2, [
      [1, "if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) unavailable()"],
      [1, "val entry = store.getEntry(alias, null) as? KeyStore.PrivateKeyEntry ?: unavailable()"],
      [1, "val expectedLevel = when (protection) { Protection.STRONGBOX -> KeyProperties.SECURITY_LEVEL_STRONGBOX Protection.TRUSTED_EXECUTION_ENVIRONMENT -> KeyProperties.SECURITY_LEVEL_TRUSTED_ENVIRONMENT }"],
      [1, "if (info.securityLevel != expectedLevel || info.origin != KeyProperties.ORIGIN_GENERATED || info.keySize != P256_BITS || (info.purposes and KeyProperties.PURPOSE_SIGN) == 0 || KeyProperties.DIGEST_SHA256 !in info.digests || key.format != null || !isNistP256(publicKey.params)) { unavailable() }"],
      [1, "val point = x963(publicKey)"],
      [2, "CoseSign1.deriveKeyId(point).fill(0)"],
      [1, "AndroidKeystoreSigner(key, point)"],
    ]) &&
    store.has("private fun isNistP256(params: ECParameterSpec?): Boolean {");
}

function mobile(code, lines) {
  const apple = code(swift + "Sign1Contract.swift");
  const jvm = code(kotlin + "Sign1Contract.kt");
  return lines.includes("// Mobile signer: CoseES256Signer.publicKeyX963 => ES256 MESSAGE ECDSA_DER") &&
    apple.has("public protocol CoseES256Signer: Sendable { var publicKeyX963: Data { get } func sign(message: Data) throws(CoseErrorReason) -> Data }") &&
    jvm.has("public interface CoseES256Signer { public val publicKeyX963: ByteArray @Throws(CoseException::class) public fun sign(message: ByteArray): ByteArray }") &&
    apple.has("public enum CoseKeySignatureAlgorithm: Int32, Sendable {") &&
    jvm.has("public enum class CoseKeySignatureAlgorithm(public val number: Int) {") &&
    apple.has("public enum CoseSign1 {") && jvm.has("public object CoseSign1 {") &&
    inspectKeys(code, lines) && snapshots(code) && enclave(code(swift + "SecureEnclaveSigner.swift")) &&
    platformKeys(code(android + "AndroidCryptoSigner.kt"), code(android + "AndroidKeystoreSigner.kt"));
}
