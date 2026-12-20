// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { nativeFixture, schema, license, candidate, check } from "./cose-fixtures.mjs";
import test from "node:test";
import assert from "node:assert/strict";

const packageRoot = "packages/ts/src/";
const apple = "packages/swift/Sources/";
const java = "packages/kotlin/src/main/kotlin/me/really/cose/";
const hardware = "packages/kotlin-android/src/main/kotlin/me/really/cose/";
const wasmContract = packageRoot + "wasm-contract.ts";

function sdkFixture(change = () => {}) {
  const { files, inputs, outputs } = nativeFixture();
  const registration = 'pub unsafe extern "C" fn rm_cose_public_key_registration(input: Input) -> i32';
  const symbol = "Java_me_really_cose_NativeBridge_publicKeyRegistrationNative";
  const jni = 'pub extern "system" fn ' + symbol + "<'local>(input: JByteArray<'local>) -> jint";
  const wasm = ["executeOperation", "executeOperationJson"].map((name, i) =>
    "#[wasm_bindgen(js_name = " + name + ")] pub fn execute_operation" + (i ? "_json" : "") + "(input: &Uint8Array) -> Uint8Array");
  inputs.set(schema, inputs.get(schema) + "// ABI c_abi: " + registration + "\n// ABI jni: " + jni +
    "\n// ABI wasm: " + wasm.join("\n// ABI wasm: ") + `
// WASM factory: createCose => CoseOperationRequest CoseOperationResponseV2
// WASM bytes: executeProtobuf => executeOperation
// WASM bytes: executeProtoJson => executeOperationJson
// WASM signer: sign1WithCrypto => sign1_prepare_external sign1_finish_external
// Mobile signer: CoseES256Signer.publicKeyX963 => ES256 MESSAGE ECDSA_DER
message CoseOperationRequest {
  oneof operation {
    CoseSign1PrepareExternalRequest sign1_prepare_external = 1;
    CoseSign1FinishExternalRequest sign1_finish_external = 2;
    CoseSign1VerifyProfileRequest sign1_verify_external = 3;
  }
}
message CoseOperationResult {
  oneof result {
    CoseSign1SignatureStructureResult sign1_prepare_external = 1;
    CoseSign1CreateResult sign1_finish_external = 2;
    CoseSign1X5ChainResult sign1_verify_external = 3;
  }
}
message CoseOperationResponseV2 {
  oneof outcome {
    CoseOperationResult result = 1;
    CoseError error = 2;
  }
}
message CoseSigningInput {
  oneof input {
    CoseOpaqueBytes message = 1;
  }
}
message CoseProviderCallRequest {
  oneof call {
    CoseSigningInput sign = 101;
  }
}
message CoseProviderCallResult {
  oneof result {
    CoseOpaqueBytes sign = 101;
  }
}
`);
  const extend = (map, path, text) => map.set(path, map.get(path) + "\n" + text);
  extend(outputs, "crates/ffi/src/generated_contract/abi.rs",
    'const _: unsafe extern "C" fn(input: Input) -> i32 = crate::c_abi::rm_cose_public_key_registration; ' +
    `#[cfg(feature = "jvm-jni")] const _: for<'local> extern "system" fn(input: JByteArray<'local>) -> jint = crate::jni::${symbol};`);
  extend(outputs, "crates/wasm/src/generated_contract/abi.rs",
    "const _: fn(input: &Uint8Array) -> Uint8Array = crate::operation::execute_operation; " +
    "const _: fn(input: &Uint8Array) -> Uint8Array = crate::operation::execute_operation_json;");
  const loader = packageRoot + "wasm-loader.d.ts";
  outputs.set(loader, outputs.get(loader).replace("}\n", "  export const executeOperation: unknown;\n  export const executeOperationJson: unknown;\n}\n"));
  extend(files, "crates/ffi/src/c_abi.rs", "#[no_mangle] " + registration + " { 0 }");
  extend(files, "crates/ffi/src/jni.rs", "#[no_mangle] " + jni + " { 1 }");
  for (const item of wasm) extend(files, "crates/wasm/src/operation.rs", item + " { input.clone() }");
  const entry = name => ({ types: "./dist/" + name + ".d.ts", default: "./dist/" + name + ".js" });
  files.set("packages/ts/package.json", JSON.stringify({
    name: "@reallyme/cose", type: "module", main: "./dist/index.js", types: "./dist/index.d.ts",
    files: ["dist", "LICENSE", "NOTICE", "README.md"],
    exports: {
      ".": entry("index"), "./proto": entry("generated/reallyme/cose/v1/cose_pb"),
      "./wasm/reallyme_cose_wasm.js": entry("wasm/reallyme_cose_wasm"),
      "./wasm/reallyme_cose_wasm_bg.wasm": { default: "./dist/wasm/reallyme_cose_wasm_bg.wasm" },
    },
  }));
  outputs.set(wasmContract, license + "// Generated from reallyme/cose/v1/cose.proto. Do not edit.\n" + `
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
  publicKey: Uint8Array, secretKey: Uint8Array,) => Uint8Array;`);
  files.set(packageRoot + "index.ts", `
export { CoseErrorReason } from "./generated/reallyme/cose/v1/cose_pb.js";
export { createCose } from "./create-cose.js";
export { CoseBoundaryError } from "./wasm-contract.js";
export type { Cose, CoseWasmSource } from "./wasm-contract.js";
export { sign1WithCrypto } from "./sign-with-crypto.js";
export { create, fromBinary, toBinary } from "@bufbuild/protobuf";`);
  files.set(packageRoot + "create-cose.ts", `
import { CoseBoundaryError, type CoseFactory } from "./wasm-contract.js";
import { fromBinary, isMessage, toBinary } from "@bufbuild/protobuf";
import { CoseOperationRequestSchema, type CoseOperationResponseV2, CoseOperationResponseV2Schema, } from "./generated/reallyme/cose/v1/cose_pb.js";
export const createCose: CoseFactory = async (source) => {
  let binaryOperation, jsonOperation;
  try {
    const loader = await import("./wasm/reallyme_cose_wasm.js");
    binaryOperation = loader.executeOperation; jsonOperation = loader.executeOperationJson;
  } catch (err) { throw err; }
  return Object.freeze({
    executeOperation(request: Readonly<CoseOperationRequest>): CoseOperationResponseV2 {
      let encoded;
      try {
        if (!isMessage(request, CoseOperationRequestSchema)) { throw invalid; }
        encoded = toBinary(CoseOperationRequestSchema, request);
        const response = executeBytes(binaryOperation, encoded);
        try { return fromBinary(CoseOperationResponseV2Schema, response, { readUnknownFields: false }); }
        catch (err) { response.fill(0); throw err; }
      } finally { encoded.fill(0); }
    },
    executeProtobuf(request: Uint8Array): Uint8Array { return executeBytes(binaryOperation, request); },
    executeProtoJson(request: Uint8Array): Uint8Array { return executeBytes(jsonOperation, request); },
  });
};`);
  files.set(packageRoot + "sign-with-crypto.ts", `
import { CoseBoundaryError, type Cose, type Sign1WithCrypto } from "./wasm-contract.js";
import { CoseAlgorithmIdentifierSchema, CoseErrorReason, CoseKeyFromPublicBytesRequestSchema, CoseOperationRequestSchema, CoseSign1FinishExternalRequestSchema, CoseSign1PrepareExternalRequestSchema, CoseSignatureAlgorithm, } from "./generated/reallyme/cose/v1/cose_pb.js";
function operationResult(cose, operation) {
  const { outcome } = cose.executeOperation(create(CoseOperationRequestSchema, { operation }));
  return outcome.value.result;
}
export const sign1WithCrypto: Sign1WithCrypto = (cose, request, publicKey, secretKey) => {
  if (!isCose(cose) || !isMessage(request, CoseSign1PrepareExternalRequestSchema) || !isFixedBytes(publicKey) || !isFixedBytes(secretKey) || secretKey.byteLength !== signingSecretBytes) { throw invalid; }
  const sign = cryptoSigner(request.algorithm);
  if (!isValidPublicKeyLength(request.algorithm, publicKey.byteLength)) { throw invalidKey; }
  const enrolledPublicKey = new Uint8Array(publicKey);
  try {
    const checkedKey = operationResult(cose, {
      case: "keyFromPublicBytes",
      value: create(CoseKeyFromPublicBytesRequestSchema, {
        algorithm: create(CoseAlgorithmIdentifierSchema, {
          algorithm: { case: "signature", value: request.algorithm },
        }),
        publicKey: enrolledPublicKey,
      }),
    });
    checkedKey.value.keyBytes.fill(0);
    const prepared = operationResult(cose, { case: "sign1PrepareExternal", value: request });
    const message = prepared.value.signatureStructure;
    let key, signature;
    try { key = new Uint8Array(secretKey); signature = sign(message, key); }
    finally { key?.fill(0); message.fill(0); }
    try {
      const result = operationResult(cose, {
        case: "sign1FinishExternal",
        value: create(CoseSign1FinishExternalRequestSchema, {
          prepared: request,
          publicKey: enrolledPublicKey,
          signature,
        }),
      });
      return result.value.coseSign1;
    } finally { signature.fill(0); }
  } finally { enrolledPublicKey.fill(0); }
};`);
  extend(outputs, apple + "Sign1Contract.swift", `
public protocol CoseES256Signer: Sendable {
  var publicKeyX963: Data { get }
  func sign(message: Data) throws(CoseErrorReason) -> Data
}
public enum CoseKeySignatureAlgorithm: Int32, Sendable { case es256 = 201 }
public enum CoseSign1 {}`);
  extend(outputs, java + "Sign1Contract.kt", `
public interface CoseES256Signer {
  public val publicKeyX963: ByteArray
  @Throws(CoseException::class) public fun sign(message: ByteArray): ByteArray
}
public enum class CoseKeySignatureAlgorithm(public val number: Int) { ES256(201) }
public object CoseSign1 {}`);
  files.set(apple + "CosePublicKey.swift", `
public struct CosePublicKey: Equatable, Sendable {
  public let algorithm: CoseKeySignatureAlgorithm
  public var signatureRegistration: Int32 { algorithm.rawValue }
  public init(inspecting encoded: Data) throws(CoseErrorReason) {
    try checkABI()
    let registration = encoded.withUnsafeBytes { rm_cose_public_key_registration(input($0)) }
    guard registration != 0, registration != Int32.min else { throw .backendInternal }
    guard registration > 0 else { throw CoseErrorReason(rawValue: -registration) }
    guard let value = CoseKeySignatureAlgorithm(rawValue: registration) else { throw .backendInternal }
    algorithm = value
  }
}`);
  files.set(java + "CosePublicKey.kt", `
public class CosePublicKey private constructor(public val algorithm: CoseKeySignatureAlgorithm) {
  public val signatureRegistration: Int get() = algorithm.number
  public companion object {
    @JvmStatic @Throws(CoseException::class) public fun inspect(encoded: ByteArray): CosePublicKey {
      NativeBridge.requireAvailable()
      val result = NativeBridge.publicKeyRegistrationNative(encoded)
      if (result == 0 || result == Int.MIN_VALUE) throw CoseException(CoseErrorReason.BACKEND_INTERNAL)
      if (result < 0) throw CoseException(CoseErrorReason(-result))
      val algorithm = CoseKeySignatureAlgorithm.entries.firstOrNull { it.number == result }
        ?: throw CoseException(CoseErrorReason.BACKEND_INTERNAL)
      return CosePublicKey(algorithm)
    }
  }
}`);
  files.set(apple + "CoseSign1Options.swift", `
public final class CosePreparedSign1: Sendable {
  public var bytesToSign: Data {
    state.withLock { current in current.closed ? Data() : Data(current.message) }
  }
  fileprivate init(request: MobileCoseSign1PrepareExternalRequest, publicKey: Data) throws(CoseErrorReason) {
    operation.sign1PrepareExternal = request
    defer { wipePrepareRequest(&operation.sign1PrepareExternal) }
    var result = try externalSign1(operation)
    defer { wipeOperationResult(&result) }
    guard case .sign1PrepareExternal(let value) = result.result else { throw .backendInternal }
    var encodedRequest = try encodeMessage(request)
    defer { encodedRequest.resetBytes(in: encodedRequest.startIndex..<encodedRequest.endIndex) }
    self.state = OSAllocatedUnfairLock(initialState: State(prepared: Array(encodedRequest), publicKey: Array(publicKey), message: Array(value.signatureStructure)))
  }
  public func close() {
    state.withLock { current in
      if current.closed { return }
      current.prepared.withUnsafeMutableBufferPointer { $0.update(repeating: 0) }
      current.message.withUnsafeMutableBufferPointer { $0.update(repeating: 0) }
      current.publicKey.withUnsafeMutableBufferPointer { $0.update(repeating: 0) }
      current.closed = true
    }
  }
  deinit { close() }
  public func finish(_ signature: Data) throws(CoseErrorReason) -> Data {
    let snapshot = state.withLock { current in
      guard !current.closed else { return nil }
      return (Data(current.prepared), Data(current.publicKey))
    }
    defer {
      preparedCopy.resetBytes(in: preparedCopy.startIndex..<preparedCopy.endIndex)
      publicKeyCopy.resetBytes(in: publicKeyCopy.startIndex..<publicKeyCopy.endIndex)
    }
    var input = MobileCoseSign1FinishExternalRequest()
    do { input.prepared = try MobileCoseSign1PrepareExternalRequest(serializedBytes: preparedCopy) }
    catch { throw .backendInternal }
    input.publicKey = publicKeyCopy
    input.signature = signature
    operation.sign1FinishExternal = input
    var result = try externalSign1(operation)
    defer { wipeOperationResult(&result) }
    guard case .sign1FinishExternal(let value) = result.result, !value.coseSign1.isEmpty else { throw .backendInternal }
    return Data(value.coseSign1)
  }
}`);
  files.set(java + "CoseSign1Options.kt", `
public class CosePreparedSign1 private constructor(
  private val prepared: ByteArray, private val publicKey: ByteArray, private val message: ByteArray,
) : AutoCloseable {
  public val bytesToSign: ByteArray @Synchronized get() { checkOpen() return message.copyOf() }
  @Synchronized @Throws(CoseException::class) public fun finish(signature: ByteArray): ByteArray {
    checkOpen()
    checkBudget(listOf(prepared, publicKey, signature))
    val snapshot = try { Sign1Proto.CoseSign1PrepareExternalRequest.parseFrom(prepared) } catch (e: Exception) { throw e }
    val input = Sign1Proto.CoseSign1FinishExternalRequest.newBuilder().setPrepared(snapshot)
      .setPublicKey(ByteString.copyFrom(publicKey)).setSignature(ByteString.copyFrom(signature))
    val result = externalSign1(CoseOperationRequest.newBuilder().setSign1FinishExternal(input).build())
    return result.sign1FinishExternal.coseSign1.toByteArray()
  }
  @Synchronized override fun close() {
    if (closed) return
    prepared.fill(0)
    publicKey.fill(0)
    message.fill(0)
    closed = true
  }
  internal companion object {
    @JvmSynthetic internal fun prepare(builder: Sign1Proto.CoseSign1PrepareExternalRequest.Builder, algorithm: CoseSign1Algorithm, publicKey: ByteArray,): CosePreparedSign1 {
      val enrolled = publicKey.copyOf()
      var transferred = false
      try {
        CoseSign1.deriveKeyId(algorithm, enrolled).fill(0)
        val input = builder.setAlgorithmValue(algorithm.selector).build()
        val request = CoseOperationRequest.newBuilder().setSign1PrepareExternal(input).build()
        val result = externalSign1(request)
        val snapshot = CosePreparedSign1(input.toByteArray(), enrolled, result.sign1PrepareExternal.signatureStructure.toByteArray(),)
        transferred = true
        return snapshot
      } finally { if (!transferred) enrolled.fill(0) }
    }
  }
}
internal fun prepareSign1() { return CosePreparedSign1.prepare(builder, algorithm, publicKey) }`);
  files.set(apple + "SecureEnclaveSigner.swift", `
public struct SecureEnclaveSigner: CoseES256Signer {
  public let publicKeyX963: Data
  public init(key: SecKey) throws(CoseErrorReason) {
    guard attributes?[kSecAttrTokenID as String] as? String == kSecAttrTokenIDSecureEnclave as String,
      SecKeyIsAlgorithmSupported(key, .sign, .ecdsaSignatureMessageX962SHA256),
      let publicKey = SecKeyCopyPublicKey(key), let point = SecKeyCopyExternalRepresentation(publicKey, nil) as Data?,
      point.count == 65, point.first == 4 else { throw .providerUnavailable }
    self.key = .security(SecurityKey(key))
    self.publicKeyX963 = point
  }
  public init(key: SecureEnclave.P256.Signing.PrivateKey) {
    self.key = .cryptoKit(key)
    self.publicKeyX963 = key.publicKey.x963Representation
  }
  public init(cryptoKeyHandle: Data, authenticationPrompt: String? = nil) throws(CoseErrorReason) {
    let handle = try CryptoKeyHandle(cryptoKeyHandle, authenticationPrompt: authenticationPrompt)
    self.key = .crypto(handle)
    self.publicKeyX963 = handle.publicKeyX963
  }
  public func sign(message: Data) throws(CoseErrorReason) -> Data {
    switch key {
    case .crypto(let handle): return try handle.sign(message)
    case .security(let key): guard let signature = key.sign(message) else { throw .providerUnavailable }
      der = signature
    case .cryptoKit(let key): do { der = try key.signature(for: message).derRepresentation }
      catch { throw .providerUnavailable }
    }
    defer { der.resetBytes(in: der.startIndex..<der.endIndex) }
    do { return Data(try ReallyMeP256EcdsaSignature.normalizeDerLowS(Array(der))) }
    catch { throw .sign1InvalidSignatureEncoding }
  }
}`);
  files.set(hardware + "AndroidCryptoSigner.kt", `
public class AndroidCryptoSigner private constructor(private val handle: ByteArray, private val boundPublicKey: ByteArray,) :
    CoseES256Signer, AutoCloseable {
  public override val publicKeyX963: ByteArray @Synchronized get() { checkOpen() return boundPublicKey.copyOf() }
  @Synchronized public override fun sign(message: ByteArray): ByteArray {
    checkOpen()
    return try { ReallyMeAndroidPlatformKeys.sign(message, handle) } catch (e: Exception) { throw e }
  }
  @Synchronized override fun close() { closed = true handle.fill(0) boundPublicKey.fill(0) }
  public companion object {
    @JvmStatic @Throws(CoseException::class) public fun fromHandle(privateKeyHandle: ByteArray, publicKeyX963: ByteArray): AndroidCryptoSigner {
      val point = publicKeyX963.copyOf()
      val handle = privateKeyHandle.copyOf()
      var transferred = false
      try {
        CoseSign1.deriveKeyId(point).fill(0)
        val publicKey = ReallyMeAndroidPlatformKeys.getPublicKey(handle)
        if (!publicKey.contentEquals(expected)) throw CoseException(CoseErrorReason.KEY_ALGORITHM_MISMATCH)
        val signer = AndroidCryptoSigner(handle, point)
        transferred = true
        return signer
      } finally { if (!transferred) { handle.fill(0) point.fill(0) } }
    }
  }
}`);
  files.set(hardware + "AndroidKeystoreSigner.kt", `
public class AndroidKeystoreSigner private constructor(private val privateKey: PrivateKey, private val publicPoint: ByteArray,) : CoseES256Signer {
  public enum class Protection { STRONGBOX, TRUSTED_EXECUTION_ENVIRONMENT, }
  public override val publicKeyX963: ByteArray get() = publicPoint.copyOf()
  public override fun sign(message: ByteArray): ByteArray = keystore {
    val signature = Signature.getInstance("SHA256withECDSA").run { initSign(privateKey) update(message) sign() }
    try { ReallyMeP256Ecdsa.normalizeDerSignatureLowS(signature) } finally { signature.fill(0) }
  }
  public companion object {
    @Throws(CoseException::class) public fun load(alias: String, protection: Protection): AndroidKeystoreSigner = keystore {
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) unavailable()
      val entry = store.getEntry(alias, null) as? KeyStore.PrivateKeyEntry ?: unavailable()
      val expectedLevel = when (protection) {
        Protection.STRONGBOX -> KeyProperties.SECURITY_LEVEL_STRONGBOX
        Protection.TRUSTED_EXECUTION_ENVIRONMENT -> KeyProperties.SECURITY_LEVEL_TRUSTED_ENVIRONMENT
      }
      if (info.securityLevel != expectedLevel || info.origin != KeyProperties.ORIGIN_GENERATED ||
          info.keySize != P256_BITS || (info.purposes and KeyProperties.PURPOSE_SIGN) == 0 ||
          KeyProperties.DIGEST_SHA256 !in info.digests || key.format != null ||
          !isNistP256(publicKey.params)) { unavailable() }
      val point = x963(publicKey)
      try { CoseSign1.deriveKeyId(point).fill(0) } catch (_: CoseException) { point.fill(0); unavailable() }
      AndroidKeystoreSigner(key, point)
    }
  }
}
private fun isNistP256(params: ECParameterSpec?): Boolean { return true }`);
  change(inputs, outputs, files);
  return new Map([...files, ...candidate({ inputs, outputs })]);
}

test("COSE accepts only closed, schema-bound WASM entry points", () => {
  check(sdkFixture());
  for (const [path, before, after] of [
    [schema, "CoseSign1CreateResult sign1_finish_external = 2", "CoseSign1CreateResult sign1_finish_external = 8"],
    [schema, "CoseOpaqueBytes sign = 101", "CoseOpaqueBytes sign = 100"],
    [wasmContract, "Promise<Cose>", "Promise<Other>"],
    ["packages/ts/package.json", '"./proto":', '"./*":"./dist/*","./proto":'],
    [packageRoot + "index.ts", "createCose", "createCose as custom"],
    [packageRoot + "create-cose.ts", "let binaryOperation", "return other; let binaryOperation"],
    [packageRoot + "create-cose.ts", "./wasm-contract.js", "./unverified.js"],
    [packageRoot + "create-cose.ts", "executeBytes(jsonOperation", "executeBytes(binaryOperation"],
    [packageRoot + "create-cose.ts", "encoded.fill(0);", "/*encoded.fill(0);*/"],
    [packageRoot + "sign-with-crypto.ts", "sign(message, key)", "sign(key, message)"],
    [packageRoot + "sign-with-crypto.ts", "prepared: request", "prepared: other"],
    [packageRoot + "sign-with-crypto.ts", "isValidPublicKeyLength(request.algorithm, publicKey.byteLength)", "true"],
    [packageRoot + "sign-with-crypto.ts", "checkedKey.value.keyBytes.fill(0);", ""],
  ]) {
    assert.throws(() => check(modifiedSdk(path, before, after)), /invalid .*COSE/u);
  }
});

function modifiedSdk(path, before, after) {
  return sdkFixture((inputs, outputs, files) => {
    const map = [inputs, outputs, files].find(values => values.has(path));
    assert.ok(map.get(path).includes(before));
    map.set(path, map.get(path).replace(before, after));
  });
}

test("mobile bindings reject mismatched keys, exported constructors, weak protection and extra methods", () => {
  for (const [path, before, after] of [
    [schema, "ES256 MESSAGE ECDSA_DER", "ES256 MESSAGE COSE_NATIVE"],
    [apple + "Sign1Contract.swift", "sign(message: Data)", "sign(digest: Data)"],
    [java + "CosePublicKey.kt", "it.number == result", "it.number != result"],
    [apple + "CosePublicKey.swift", "public init", "} private struct Decoy { public init"],
    [apple + "CosePublicKey.swift", "Int32.min", "Int32.max"],
    [java + "CoseSign1Options.kt", "private constructor", "internal constructor"],
    [java + "CoseSign1Options.kt", "setAlgorithmValue(algorithm.selector)", "setAlgorithmValue(201)"],
    [java + "CoseSign1Options.kt", "message.copyOf()", "message"],
    [apple + "CoseSign1Options.swift", "input.publicKey = publicKeyCopy", "input.publicKey = signature"],
    [apple + "CoseSign1Options.swift", "current.prepared.withUnsafeMutableBufferPointer", "current.message.withUnsafeMutableBufferPointer"],
    [apple + "SecureEnclaveSigner.swift", "public struct", "#if DEBUG\npublic struct"],
    [apple + "SecureEnclaveSigner.swift", "handle.sign(message)", "handle.sign(digest)"],
    [hardware + "AndroidCryptoSigner.kt", "sign(message, handle)", "sign(handle, message)"],
    [hardware + "AndroidKeystoreSigner.kt", "SECURITY_LEVEL_STRONGBOX", "SECURITY_LEVEL_TRUSTED_ENVIRONMENT"],
    [hardware + "AndroidKeystoreSigner.kt", "STRONGBOX,", "STRONGBOX, SOFTWARE,"],
    [hardware + "AndroidKeystoreSigner.kt", "!isNistP256(publicKey.params)", "false"],
    [hardware + "AndroidKeystoreSigner.kt", "CoseSign1.deriveKeyId(point).fill(0)", ""],
  ]) {
    assert.throws(() => check(modifiedSdk(path, before, after)), /invalid COSE mobile/u);
  }
  for (const [path, extra] of [[apple + "SecureEnclaveSigner.swift", "public func extra() {}"],
    [java + "CoseSign1Options.kt", "fun extra() {}"]]) {
    const files = sdkFixture();
    files.set(path, files.get(path) + "\n" + extra);
    assert.throws(() => check(files), /handwritten public API/u);
  }
});
