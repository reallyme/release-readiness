// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

const schema = "crates/proto/proto/reallyme/jose/v1/jose.proto";
const ts = "packages/ts/src/";
const swift = "packages/swift/Sources/ReallyMeJOSE/";
const kotlin = "packages/kotlin/src/main/kotlin/me/really/jose/";
const android = "packages/kotlin-android/src/main/kotlin/me/really/jose/";

// Keep lexical ownership, literal values and the selected method body together.
// Evidence from another overload, nested declaration or comment cannot qualify.
function reader(source, path, tokenize) {
  const language = path.split(".").at(-1);
  const lex = text => tokenize(text, language).map(t => t.literal === undefined ? t.value : JSON.stringify(t.literal));
  const tokens = lex(source);
  const stack = [];
  const end = new Map();
  const depth = [];
  for (const [i, value] of tokens.entries()) {
    depth.push(stack.length);
    if (value === "{") stack.push(i);
    if (value === "}") {
      if (!stack.length) return undefined;
      end.set(stack.pop(), i);
    }
  }
  if (stack.length) return undefined;
  // SDK implementations are unconditional except for the selected Swift
  // runtime. Conditional decoys must not supply evidence to other bodies.
  if (language === "swift" && path !== swift + "NativeProvider.swift") {
    const guards = tokens.flatMap((value, i) => value === "#" ? [tokens[i + 1]] : []);
    if (guards.length && (guards.join(",") !== "if,endif" ||
        tokens[tokens.indexOf("#") + 2] !== "REALLYME_JOSE_LINKED_FFI")) return undefined;
  }
  const all = { start: 0, stop: tokens.length, level: 0 };
  const allowed = new Set();
  function matches(pattern, scope = all, level = scope.level) {
    const parts = lex(pattern);
    const found = [];
    for (let i = scope.start; i + parts.length <= scope.stop; i++) {
      if (level !== null && depth[i] !== level) continue;
      if (parts.every((value, j) => tokens[i + j] === value)) found.push(i);
    }
    return found;
  }
  function item(pattern, keyword, scope = all, required = []) {
    if (!scope) return undefined;
    const hits = matches(pattern, scope);
    if (hits.length !== 1) return undefined;
    const parts = lex(pattern);
    const offset = parts.indexOf(keyword);
    if (offset < 0) return undefined;
    const index = hits[0];
    const last = index + parts.length - 1;
    const body = parts.at(-1) === "{" ? { start: last + 1, stop: end.get(last), level: scope.level + 1 } : undefined;
    if (body && (body.stop === undefined || body.stop >= scope.stop)) return undefined;
    if (required.length && (!body || !required.every(part => matches(part, body, null).length === 1))) return undefined;
    const authorize = () => allowed.add(index + offset);
    return { index, last, body, authorize };
  }
  function bind(...args) {
    const match = item(...args);
    match?.authorize();
    return match;
  }
  return { tokens, depth, allowed, matches, item, bind, all };
}

const upper = text => text[0].toUpperCase() + text.slice(1);
const lower = text => text[0].toLowerCase() + text.slice(1);
const camel = text => text.replace(/_([a-z])/gu, (_, c) => c.toUpperCase());
const swiftName = text => text.replace(/Jws|Jwt|Jwe|Json/gu, part => part.toUpperCase());
const aliases = new Map([["kid", "keyIdentifier"], ["apu", "agreementPartyUInfo"], ["apv", "agreementPartyVInfo"],
  ["typ", "type"], ["cty", "contentType"]]);

// Derive both mobile signatures from the same ordered protobuf fields.
// Only optional metadata and the two optional nested header views default.
function operations(source) {
  const messages = new Map();
  for (const [, name, body] of source.matchAll(/^message (Jose\w+) \{\n([\s\S]*?)^\}/gmu)) {
    if (messages.has(name)) return [];
    messages.set(name, body.replace(/\/\/[^\n]*/gu, ""));
  }
  const requests = messages.get("JoseOperationRequest")?.match(/oneof operation \{([^{}]*)\}/u)?.[1] ?? "";
  const responses = messages.get("JoseOperationResponse")?.match(/oneof response \{([^{}]*)\}/u)?.[1] ?? "";
  const result = [];
  for (const [route, method, output] of [
    ["jws_sign", "signJws", "compact"], ["jws_verify", "verifyJws", "verify"],
    ["jwt_encode_unsigned", "encodeUnsignedJwt", "compact"], ["jwt_decode_unsigned", "decodeUnsignedJwt", "claims"],
    ["jwt_sign", "signJwt", "compact"], ["jwt_verify", "verifyJwt", "claims"],
    ["jwe_encrypt", "encryptJwe", "compact"], ["jwe_decrypt", "decryptJwe", "plaintext"],
  ]) {
    const selector = camel(route);
    const name = "Jose" + upper(selector);
    const id = new RegExp("^    " + name + "Request " + route + " = ([1-9]\\d*);$", "mu").exec(requests)?.[1];
    if (!id || !responses.split("\n").includes("    " + name + "Response " + route + " = " + id + ";")) continue;
    const fields = [];
    for (const line of (messages.get(name + "Request") ?? "").split("\n")) {
      if (!line.trim() || line.startsWith("  reserved ")) continue;
      const match = /^  (optional )?(bytes|string|Jose\w+) (\w+) = [1-9]\d*;$/u.exec(line.trimEnd());
      if (!match) return [];
      const [, optional, type, field] = match;
      fields.push({ type, name: camel(field), arg: aliases.get(field) ?? camel(field),
        optional: Boolean(optional) || ["header_options", "header_policy", "compression_algorithm"].includes(field) });
    }
    if (fields.length) result.push({ name, method, output, selector, route, fields });
  }
  return result;
}

function mobileSignature(op, apple) {
  const bytes = apple ? "[UInt8]" : "ByteArray";
  const params = op.fields.map(({ arg, type, optional }) => {
    const domain = "ReallyMe" + type.replace("HeaderEncodeOptions", "HeaderOptions")
      .replace("HeaderValidationPolicy", "HeaderPolicy").replace("VerificationPolicy", "Verification");
    const label = apple && op.method === "decodeUnsignedJwt" ? "_ compact" : apple ? swiftName(arg) : arg;
    const native = type === "bytes" ? bytes : type === "string" ? "String" : apple ? swiftName(domain).replace("MeJose", "MeJOSE") : domain;
    return label + ": " + native + (optional ? apple ? "? = nil" : "? = null" : "");
  });
  const output = op.output === "compact" ? "String" : op.output === "verify" ? "Unit" : bytes;
  return apple ? "public func " + swiftName(op.method) + "(" + params.join(",") + ") throws(ReallyMeJOSEError)" +
    (output === "Unit" ? "" : " -> " + output) + " {" :
    "@JvmStatic " + (op.fields.some(f => f.optional) ? "@JvmOverloads " : "") + "public fun " + op.method + "(" + params.join(",") + (params.length > 3 ? "," : "") + "): " + output;
}

function mobileFacade(r, ops, apple) {
  if (!r) return;
  if (apple && r.tokens.includes("#") && r.matches("#if REALLYME_JOSE_LINKED_FFI public init() throws(ReallyMeJOSEError) { provider = try ReallyMeJOSERustProvider() } #endif", r.all, 1).length !== 1) return;
  const key = apple ? "public" : "fun";
  const owner = apple ? r.item("public struct ReallyMeJOSE: Sendable {", key) :
    r.item("public object ReallyMeJose {", "object");
  if (!owner) return;
  const scope = owner.body;
  for (const op of ops) {
    const { name, selector, route, fields } = op;
    const bytes = fields.filter(f => f.type === "bytes");
    const owners = bytes.map(f => f.arg + (f.optional ? " ?: ByteArray(0)" : ""));
    const signature = mobileSignature(op, apple) + (apple ? "" :
      owners.length ? " = withOwned(" + owners.join(",") + ") {" : " {");
    const required = apple ? [
      "var operation = ReallyMeProto" + name + "Request()",
      "var request = ReallyMeProtoJoseOperationRequest() request.operation = ." + selector + "(operation)",
      "try execute(&request)", "guard case ." + selector + "(", "selected.unknownFields.data.isEmpty",
    ] : [
      name + "Request.newBuilder()", "execute(JoseOperationRequest.newBuilder().set" + upper(selector) + "(",
      "if (response.responseCase != JoseOperationResponse.ResponseCase." + route.toUpperCase() + ") malformed()",
      "val selected = response." + selector + " requireClean(selected)", name + "Response.OutcomeCase.ERROR -> throw sdkError(selected.error)",
    ];
    for (const field of fields) {
      if (field.type === "bytes") {
        required.push(apple ? "operation." + field.name + " = ReallyMeJOSEMemory.ownedData(" + swiftName(field.arg) + ")" :
          ".set" + upper(field.name) + "(wrap(owned[" + bytes.indexOf(field) + "]))");
      } else if (field.type.endsWith("Algorithm")) {
        const conversion = "proto" + field.type.replace(/^Jose(?:Jwe)?/u, "") + "(" + field.arg + ")";
        required.push(apple ? "operation." + field.name + " = " + conversion : ".set" + upper(field.name) + "(" + conversion + ")");
      } else {
        required.push(apple ? "operation." + field.name + " =" : ".set" + upper(field.name) + "(");
      }
    }
    const match = r.item(signature, key, scope, required);
    if (!match || r.matches(apple ? "request.operation =" : "execute(", match.body, null).length !== 1) continue;
    const dispatch = r.matches(apple ? "try execute(" : "execute(", match.body, null);
    if (dispatch.length !== 1) continue;
    const before = { ...match.body, stop: dispatch[0] };
    if (r.matches("return", before, null).length !== (owners.length || apple ? 0 : 1) ||
        (!apple && !owners.length && r.tokens[dispatch[0] - 1] !== "return")) continue;
    if (apple && (r.matches("throw ReallyMeJOSEError.malformedProviderResponse", match.body, null).length === 0 ||
        r.matches("throw try sdkError(error)", match.body, null).length !== 1)) continue;
    if (fields.some(field => r.matches(apple ? "operation." + field.name + " =" : ".set" + upper(field.name) + "(",
      before, null).length !== 1)) continue;
    match.authorize();
  }
  for (const json of [false, true]) {
    if (apple) r.bind("public func executeWire" + (json ? "JSON" : "") +
      "Request(_ request: [UInt8]) throws(ReallyMeJOSEError) -> [UInt8] { try provider.execute" +
      (json ? "JSON" : "Binary") + "(request) }", key, scope);
    else r.bind("@JvmStatic public fun executeWire" + (json ? "Json" : "") +
      "Request(request: ByteArray): ByteArray = executeOwned(request, " + json + ")", key, scope);
  }
  if (apple) {
    r.bind("public init(nativeLibrary: ReallyMeJOSENativeLibrary) throws(ReallyMeJOSEError) { provider = try ReallyMeJOSERustProvider(library: nativeLibrary) }", key, scope);
    r.bind("#if REALLYME_JOSE_LINKED_FFI public init() throws(ReallyMeJOSEError) { provider = try ReallyMeJOSERustProvider() } #endif", key, scope);
  } else {
    r.bind(`@JvmStatic public fun signJws(protectedHeaderJson: ByteArray, payload: ByteArray, provider: ReallyMeJoseSignatureProvider,
      allowEmbeddedJwk: Boolean = false,): String = signExternalJws(protectedHeaderJson, payload, provider, allowEmbeddedJwk)`, key, scope);
    r.bind(`@JvmStatic public fun signJwt(claimsJson: ByteArray, jwkJson: ByteArray, provider: ReallyMeJoseSignatureProvider,
      headerOptions: ReallyMeJoseJwtHeaderOptions? = null,): String = signExternalJwt(claimsJson, jwkJson, provider, headerOptions)`, key, scope);
  }
  if (r.allowed.size) owner.authorize();
}

export function joseSdkBindings(files, generated, readText, tokenize) {
  const bindings = new Map();
  if (!files.has(schema) || !generated.has("crates/proto/src/generated/contract_values.rs")) return bindings;
  const source = readText(schema);
  if (source.includes("/*") || !source.includes("message JoseExternalSignatureInput {") ||
      !source.includes("message JoseExternalSignatureCompleteRequest {")) return bindings;
  const ops = operations(source);
  if (ops.length !== 8) return bindings;
  function read(path) {
    if (!files.has(path)) return undefined;
    const r = reader(readText(path), path, tokenize);
    if (r) bindings.set(path, r.allowed);
    return r;
  }
  if (generated.has(swift + "Domain.swift") && generated.has(swift + "ContractValues.swift") &&
      source.includes("// Swift capability: Domain.swift#ReallyMeJOSESignatureProvider\n")) {
    mobileFacade(read(swift + "ReallyMeJOSE.swift"), ops, true);
    swiftProviders(read);
    swiftErrors(read(swift + "Errors.swift"), source);
  }
  if (generated.has(kotlin + "Domain.kt") && generated.has(kotlin + "ContractValues.kt") &&
      source.includes("// Kotlin capability: Domain.kt#ReallyMeJoseSignatureProvider\n")) {
    mobileFacade(read(kotlin + "ReallyMeJose.kt"), ops, false);
    kotlinProviders(read);
  }
  if (["sdk-models", "facade-shapes", "proto/contract-values", "contract-verification"].every(file =>
    generated.has(ts + file + ".ts")) &&
      source.includes("// TypeScript capability: sdk-models.ts#ReallyMeJoseSignatureProvider\n") &&
      source.includes("// TypeScript capability: sdk-models.ts#ReallyMeJoseWasmProvider\n") &&
      source.includes("// WASM transport: executeOperation = protobuf\n// WASM transport: executeOperationJson = protojson\n")) {
    typescriptBindings(read, ops);
  }
  return bindings;
}

function kotlinProviders(read) {
  for (const hardware of [false, true]) {
    const r = read(hardware ? android + "AndroidSignatureProvider.kt" : kotlin + "SignatureProvider.kt");
    if (!r) continue;
    const name = "ReallyMeJose" + (hardware ? "Android" : "Crypto") + "SignatureProvider";
    const storage = hardware ? "handle" : "secret";
    const args = hardware ? "" : "override val algorithm: ReallyMeJoseSignatureAlgorithm,";
    const owner = r.item(`public class ${name} private constructor(${args} private val ${storage}: ByteArray,
      private val boundPublicKey: ByteArray,) : ReallyMeJoseSignatureProvider, AutoCloseable {`, "class", r.all, [
      "@Synchronized get() = boundPublicKey.copyOf()",
      "@Synchronized override fun sign(message: ByteArray): ByteArray { if (closed) throw providerFailure()",
      hardware ? "ReallyMeAndroidPlatformKeys.sign(message, handle)" : "ReallyMeCrypto.sign(cryptoAlgorithm(algorithm), message, secret)",
      `@Synchronized override fun close() { closed = true ${storage}.fill(0) boundPublicKey.fill(0) }`,
    ]);
    if (!owner) continue;
    const companion = r.item("public companion object {", "object", owner.body);
    if (!companion) continue;
    const factory = hardware ? r.bind(`@JvmStatic public fun fromHandle(privateKeyHandle: ByteArray): ${name} {`,
      "fun", companion.body, ["if (privateKeyHandle.size > ReallyMeJoseRustNativeProvider.binaryRequestLimit()) throw resourceLimit()",
        "val handle = privateKeyHandle.copyOf()", name + "(handle, ReallyMeAndroidPlatformKeys.getPublicKey(handle))",
        "handle.fill(0) throw providerFailure()"]) :
      r.bind(`@JvmStatic public fun software(algorithm: ReallyMeJoseSignatureAlgorithm, privateKey: ByteArray,): ${name} {`,
        "fun", companion.body, ["val secret = privateKey.copyOf()", "pair.secretKey.fill(0) pair.publicKey.fill(0)",
          "return " + name + "(algorithm, secret, publicKey)", "secret.fill(0) throw providerFailure()"]);
    if (factory) {
      owner.authorize();
      companion.authorize();
    }
  }
  const loader = read(kotlin + "RustNativeProvider.kt");
  const owner = loader?.item("public object ReallyMeJoseRustNativeProvider {", "object", loader.all, [
    "private const val EXPECTED_JOSE_ABI_VERSION: Int = JoseContractValues.NATIVE_ABI_VERSION",
    "if (state != LoadState.AVAILABLE) return false state = LoadState.LOADING",
    "load() state = LoadState.REJECTED if (!validateLoadedNativeContract()) return false state = LoadState.READY",
    "if (!isCompatibleAbiVersion(ReallyMeJoseNative.abiVersionNative()))",
  ]);
  if (owner && loader.bind(`@JvmStatic @Synchronized public fun loadLibrary(path: String) {
    if (path.isEmpty()) { throw ReallyMeJoseException.InvalidInput() }
    if (!loadAndValidate { System.load(File(path).absolutePath) }) { throw ReallyMeJoseException.NativeProviderFailure() }
  }`, "fun", owner.body)) owner.authorize();
}

function swiftProviders(read) {
  const loader = read(swift + "NativeProvider.swift");
  const image = loader?.item("public final class ReallyMeJOSENativeLibrary: Sendable {", "public", loader.all,
    ["private let handleAddress: UInt", "dlclose(handle)"]);
  if (image && loader.matches("try Self.requireCompatibleABI(version())", loader.all, null).length === 1 &&
      loader.bind("public init(path: String) throws(ReallyMeJOSEError) {", "public", image.body, [
        "guard let loaded = dlopen(path, RTLD_NOW | RTLD_LOCAL) else", "handleAddress = UInt(bitPattern: loaded)",
        "throw ReallyMeJOSEError.unsupportedPlatform",
      ])) image.authorize();
  const r = read(swift + "CryptoSignatureProvider.swift");
  const owner = r?.item("public final class ReallyMeJOSECryptoSignatureProvider: ReallyMeJOSESignatureProvider, CustomReflectable {",
    "public", r.all, ["deinit { close() }", "private let lock = NSLock()"]);
  if (owner) {
    const scope = owner.body;
    const lock = "lock.lock() defer { lock.unlock() }";
    const close = r.bind(`public func close() { ${lock} closed = true ReallyMeJOSEMemory.clearOwned(&key)
      ReallyMeJOSEMemory.clearOwned(&boundPublicKey) }`, "public", scope);
    if (close) {
      owner.authorize();
      r.bind("public let algorithm: ReallyMeJOSESignatureAlgorithm", "public", scope);
      r.bind("public var encoding: ReallyMeProtoJoseSignatureEncoding { algorithm == .es256 ? .der : .fixedWidth }", "public", scope);
      r.bind(`public var publicKey: [UInt8] { ${lock} return boundPublicKey }`, "public", scope);
      r.bind(`public init(algorithm: ReallyMeJOSESignatureAlgorithm, privateKey: [UInt8], crypto: ReallyMeCrypto = ReallyMeCrypto())
        throws(ReallyMeJOSEError) {`, "public", scope, ["guard privateKey.count == secretKeyBytes else",
        "ReallyMeJOSEMemory.clearOwned(&returnedSecret)", "platformKey = false key = ReallyMeJOSEMemory.ownedData(privateKey)"]);
      r.bind("public init(secureEnclaveHandle: [UInt8]) throws(ReallyMeJOSEError) {", "public", scope, [
        "guard secureEnclaveHandle.count <= JoseContractValues.compactBytes else",
        "ReallyMeP256SecureEnclaveEcdsa.derivePublicKey(privateKeyHandle: secureEnclaveHandle)",
        "platformKey = true key = ReallyMeJOSEMemory.ownedData(secureEnclaveHandle)",
      ]);
      r.bind("public func sign(message: [UInt8]) throws(ReallyMeJOSEError) -> [UInt8] {", "public", scope, [
        lock + " guard !closed else", "defer { ReallyMeJOSEMemory.clearOwned(&keyBytes) }",
        "return try ReallyMeP256SecureEnclaveEcdsa.sign(message: message, privateKeyHandle: keyBytes)",
        "return try crypto.sign(cryptoAlgorithm(algorithm), message: message, secretKey: keyBytes)",
      ]);
      r.bind("public var customMirror: Mirror { Mirror(self, children: [:], displayStyle: .class) }", "public", scope);
    }
  }
  const external = read(swift + "SignExternal.swift");
  const extension = external?.item("extension ReallyMeJOSE {", "extension", external.all, [
    "request.operation = .externalSignaturePrepare(prepare)", "result.algorithm == protoSignatureAlgorithm(algorithm)",
    "var signature = try provider.sign(message: signingInput)", "complete.input = input",
    "complete.signature = ReallyMeJOSEMemory.ownedData(signature)", "request.operation = .externalSignatureComplete(complete)",
  ]);
  if (!extension) return;
  for (const jwt of [true, false]) {
    const method = jwt ? "JWT" : "JWS";
    const args = jwt ? "claimsJSON: [UInt8], jwkJSON: [UInt8], provider: any ReallyMeJOSESignatureProvider, headerOptions: ReallyMeJOSEJWTHeaderOptions? = nil" :
      "protectedHeaderJSON: [UInt8], payload: [UInt8], provider: any ReallyMeJOSESignatureProvider, allowEmbeddedJWK: Bool = false";
    const selector = method.toLowerCase();
    const header = `public func sign${method}(${args}) throws(ReallyMeJOSEError) -> String {`;
    const prefix = ["let algorithm = provider.algorithm let publicKey = provider.publicKey", `input.operation = .${selector}(${selector})`,
      "input.publicKey = ReallyMeJOSEMemory.ownedData(publicKey)"];
    const tail = "return try signExternal(&input, algorithm: algorithm, provider: provider)";
    if (!external.bind(header, "public", extension.body, [...prefix, "defer { input = ReallyMeProtoJoseExternalSignatureInput() }", tail])) {
      external.bind(header, "public", extension.body, [...prefix, "defer { clearSensitiveFields(&input) }", tail]);
    }
  }
}

function swiftErrors(r, source) {
  if (!r) return;
  const codes = ["joseFailure", "unsupportedPlatform", "nativeLibraryNotFound", "nativeLibraryLoadFailed",
    "nativeSymbolMissing", "incompatibleAbi", "malformedProviderResponse"];
  const labels = codes.map(c => c === "joseFailure" ? "jose" : c === "incompatibleAbi" ? "incompatibleABI" : c);
  const enumeration = /^enum JoseSdkErrorCode \{([^{}]*)\}/mu.exec(source)?.[1] ?? "";
  if (codes.some(code => !enumeration.includes("\n  JOSE_SDK_ERROR_CODE_" +
      code.replace(/[A-Z]/gu, ch => "_" + ch).toUpperCase() + " = "))) return;
  const cases = labels.map(label => "case " + label + (label === "jose" ? "(reason: ReallyMeJOSEErrorReason)" : "")).join(" ");
  const map = labels.map((label, i) => "case ." + label + ": ." + codes[i]).join(" ");
  const header = "public enum ReallyMeJOSEError: Error, Sendable, Equatable {";
  const accessor = "public var code: ReallyMeProtoJoseSdkErrorCode { switch self { " + map + " } }";
  if (r.bind(header + cases + " " + accessor + "}", "public")) r.bind(accessor, "public", r.item(header, "public").body);
}

// A single export exposes the entire frozen object. Consume every method,
// including separators, so an extra property or spread cannot ride along.
function typescriptFacade(r, ops) {
  const owner = r?.item("export const ReallyMeJose = Object.freeze({", "export");
  if (!owner) return false;
  let cursor = owner.body.start;
  for (const { method, selector, output, fields } of ops) {
    const params = method === "encodeUnsignedJwt" ? "claimsJson: Uint8Array" :
      method === "decodeUnsignedJwt" ? "compact: string" : "options: ReallyMeJose" + upper(method) + "Options";
    const result = output === "compact" ? "string" : output === "verify" ? "void" : "Uint8Array";
    const required = [
      "const request = create(JoseOperationRequestSchema, { operation: { case: " + JSON.stringify(selector) + ", value: {",
      "withResponse(request, (response) => { const operation = response.response; if (operation.case === " +
        JSON.stringify(selector) + ")",
      "return " + output + "Outcome(operation.value.outcome);", "return malformedProviderResponse();",
    ];
    const members = [];
    for (const { type, name, arg } of fields) {
      let value = name;
      if (type === "bytes") {
        value = name === "claimsJson" ? "claims" : name === "jwkJson" ? "jwk" : name;
        const input = method === "encodeUnsignedJwt" ? arg : "options." + arg;
        required.push("const " + value + " = " + (["apu", "apv"].includes(name) ? input + " === undefined ? undefined : " : "") +
          "ownedBytes(" + input + ", owners);");
      } else if (name === "compressionAlgorithm") value = "options.compressionAlgorithm ?? JoseJweCompressionAlgorithm.UNSPECIFIED";
      else if (type.endsWith("Algorithm") || (name === "compact" && method !== "decodeUnsignedJwt")) value = "options." + name;
      else if (name === "headerPolicy" && method === "decryptJwe") value = "jweHeaderPolicy(options.headerPolicy, expectedApu, expectedApv)";
      else if (type === "string") value = arg;
      members.push(name === value ? name : name + ": " + value);
    }
    required.push("value: { " + members.join(",") + (["verifyJwt", "encryptJwe", "decryptJwe"].includes(method) ? "," : "") + " }");
    if (fields.some(field => field.type === "bytes")) required.push("finally { for (const owned of owners) owned.fill(0); }");
    const member = r.item(method + "(" + params + "): " + result + " {", method, owner.body, required);
    if (!member || member.index !== cursor || r.tokens[member.body.stop + 1] !== "," ||
        r.matches("create(", member.body, null).length !== 1 || r.matches("withResponse(", member.body, null).length !== 1) return false;
    const dispatch = r.matches("withResponse(", member.body, null)[0];
    const exits = r.matches("return", { ...member.body, stop: dispatch }, null);
    if (exits.length !== (output === "verify" ? 0 : 1) || (exits.length && exits[0] !== dispatch - 1)) return false;
    cursor = member.body.stop + 2;
  }
  if (cursor !== owner.body.stop || r.tokens[cursor + 1] !== ")" || r.tokens[cursor + 2] !== ";") return false;
  owner.authorize();
  return true;
}

function typescriptBindings(read, ops) {
  const index = read(ts + "index.ts");
  function expose(file, names, type = false) {
    index?.bind("export " + (type ? "type " : "") + "{ " + names + ' } from "./' + file + '.js";', "export");
  }
  if (typescriptFacade(read(ts + "facade.ts"), ops)) expose("facade", "ReallyMeJose");
  const memory = read(ts + "memory.ts");
  if (memory?.bind("export const bestEffortClear = (value: Uint8Array): void => { borrowBytes(value).fill(0); };", "export")) {
    expose("memory", "bestEffortClear");
  }
  const provider = read(ts + "provider.ts");
  if (provider?.bind(`export const createReallyMeJoseWasmProvider = (module: unknown,): ReallyMeJoseWasmProvider => {
    const object = requireObject(module);
    return Object.freeze({ executeOperation: requireFunction(object, "executeOperation"),
      executeOperationJson: requireFunction(object, "executeOperationJson"), });
  };`, "export") && provider.bind(`export const installReallyMeJoseWasmProvider = (module: unknown): void => {
    installedProvider = createReallyMeJoseWasmProvider(module);
  };`, "export") && provider.bind(`export const requireReallyMeJoseWasmProvider = (): ReallyMeJoseWasmProvider => {
    if (installedProvider === undefined) { throw new ReallyMeJoseError(ReallyMeJoseSdkErrorCode.PROVIDER_NOT_INSTALLED); }
    return installedProvider;
  };`, "export")) expose("provider", "createReallyMeJoseWasmProvider, installReallyMeJoseWasmProvider,");
  const boundary = read(ts + "boundary.ts");
  if (boundary?.item("const execute = (provider: ReallyMeJoseWasmProvider, input: Uint8Array, maximum: number, json: boolean,): Uint8Array => {",
    "execute", boundary.all, ["const request = borrowBytes(input); if (request.length > maximum) { resourceLimit(); }",
      "const raw = json ? provider.executeOperationJson(request) : provider.executeOperation(request);",
      "const result = borrowBytes(raw, ReallyMeJoseSdkErrorCode.PROVIDER_FAILURE); ensureIndependentBytes(result, [request]);",
      "if (result.length === 0 || result.length > MAX_JOSE_RESPONSE_BYTES) { result.fill(0);"])) {
    if ([false, true].every(json => boundary.bind("export const executeOperation" + (json ? "Json" : "") +
      " = (request: Uint8Array): Uint8Array => execute(requireReallyMeJoseWasmProvider(), request," +
      (json ? "PROTO_JSON_BYTES" : "COMPACT_BYTES") + "," + json + ",);", "export"))) {
      expose("boundary", "executeOperation, executeOperationJson");
    }
  }
  const errors = read(ts + "errors.ts");
  if (errors?.bind(`export class ReallyMeJoseError extends Error {
    readonly code: ReallyMeJoseSdkErrorCode; readonly schemaCode: JoseSdkErrorCode;
    readonly branch: ReallyMeJoseErrorBranch | undefined; readonly reason: JoseErrorReason | undefined;
    constructor(code: Exclude<ReallyMeJoseSdkErrorCode, typeof ReallyMeJoseSdkErrorCode.JOSE_FAILURE>);
    constructor(code: typeof ReallyMeJoseSdkErrorCode.JOSE_FAILURE, reason: JoseErrorReason);
    constructor(code: ReallyMeJoseSdkErrorCode, reason?: JoseErrorReason) {
      const knownCode = typeof code === "string" && Object.hasOwn(sdkErrorSchemaCodes, code);
      const requestedCode = knownCode ? code : ReallyMeJoseSdkErrorCode.INVALID_INPUT;
      const operation = requestedCode === ReallyMeJoseSdkErrorCode.JOSE_FAILURE;
      const branch = operation && reason !== undefined ? errorBranch(reason) : undefined;
      const safeCode = operation && branch === undefined ? ReallyMeJoseSdkErrorCode.MALFORMED_PROVIDER_RESPONSE : requestedCode;
      super(safeCode === ReallyMeJoseSdkErrorCode.JOSE_FAILURE ? "JOSE operation failed" : safeCode);
      this.name = "ReallyMeJoseError"; this.code = safeCode; this.schemaCode = sdkErrorSchemaCodes[safeCode];
      this.branch = branch; this.reason = branch === undefined ? undefined : reason;
    }
  }`, "export")) {
    expose("errors", "ReallyMeJoseError, ReallyMeJoseSdkErrorCode");
    expose("errors", "ReallyMeJoseErrorBranch", true);
  }
  const signature = read(ts + "signature-provider.ts");
  if (signature?.bind(`export const createReallyMeCryptoSignatureProvider = (algorithm: JoseSignatureAlgorithm,
    privateKey: Uint8Array,): ReallyMeJoseSignatureProvider & { dispose(): void } => {`, "export", signature.all, [
    "const key = borrowBytes(privateKey);", "const secret = new Uint8Array(key);",
    "get publicKey(): Uint8Array { return new Uint8Array(publicKey); }",
    "if (disposed) throw new ReallyMeJoseError(ReallyMeJoseSdkErrorCode.PROVIDER_FAILURE);",
    "dispose(): void { disposed = true; secret.fill(0); publicKey.fill(0); }",
  ])) expose("signature-provider", "createReallyMeCryptoSignatureProvider");
  const external = read(ts + "sign-external.ts");
  if (external?.item(`const signExternal = async (input: JoseExternalSignatureInput, algorithm: JoseSignatureAlgorithm,
    provider: ReallyMeJoseSignatureProvider, owners: Uint8Array[],): Promise<string> => {`, "signExternal", external.all, [
    'case: "externalSignaturePrepare", value: { input }', "outcome.value.algorithm !== algorithm",
    "result = await provider.sign(message);", "const transferred = borrowBytes(descriptor.value);",
    "try { signature = ownedBytes(transferred, owners); } finally { transferred.fill(0); }",
    'case: "externalSignatureComplete", value: { input, signature, encoding }',
  ])) {
    const signed = ["jws", "jwt"].every(mode => {
      const type = mode === "jws" ? "Readonly<{ protectedHeaderJson: Uint8Array; payload: Uint8Array; allowEmbeddedJwk?: boolean }>" :
        'Omit<ReallyMeJoseSignJwtOptions, "privateKey">';
      return external.bind("export const sign" + upper(mode) + "WithProvider = async (options: " + type +
        ", provider: ReallyMeJoseSignatureProvider,): Promise<string> => {", "export", external.all, [
        "const algorithm = provider.algorithm;", "const publicKey = ownedBytes(provider.publicKey, owners);",
        "create(JoseExternalSignatureInputSchema, { publicKey, operation: { case: " + JSON.stringify(mode),
        "return await signExternal(input, algorithm, provider, owners);", "finally { for (const owner of owners) owner.fill(0); }",
      ]);
    });
    if (signed) expose("sign-external", "signJwsWithProvider, signJwtWithProvider");
  }
}
