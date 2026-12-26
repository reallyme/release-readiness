// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { rustTokenGroups } from "./rust-native-declarations.mjs";
import { tokenize } from "./protobuf-lex.mjs";
import { privateFuzzPackage, libFuzzerRuntime } from "./rust-targets.mjs";
import { hasRestrictedRustVisibility } from "./protobuf-runtime.mjs";

/** @typedef {import("./protobuf-lex.mjs").Tokens} Tokens
 * @typedef {import("./protobuf-ownership.mjs").Owner} Owner
 * @typedef {import("./protobuf-declarations.mjs").Source} Source */

const mdoc = "crates/proto/schema/reallyme/mdoc/native/v1/";
const wallet = "crates/proto/native/reallyme/wallet/native/v1/";
const vci = "crates/proto/native/reallyme/openid4vci/native/v1/";
const release = "crates/proto/tools/release/wallet/release/v1/evidence.proto";

// Both the exact name and its model suffix can identify wire contracts.
// A native selector collision must not conceal the other owner.
/** @param {Source["contract"]["names"]} names @param {string} key @param {string} base */
export function matchingOwners(names, key, base) {
  if (key === base || !names.has(base)) return names.get(key);
  return [...(names.get(key) ?? []), ...(names.get(base) ?? [])];
}

// Methods are represented in these native descriptors by two selectors:
// the type of the return value and the borrowing mode of the receiver.
// These cannot be fields on the SDK's local state machine.
/** @param {Owner} owner */
function method(owner) {
  if (owner.kind !== "message" || owner.partial || owner.fields.size !== 2) return false;
  const result = owner.fields.get("returns");
  const receiver = owner.fields.get("receiver");
  if (!result || !receiver || !/^[A-Z]\w*$/u.test(result)) return false;
  if (owner.path === wallet + "storage.proto") return receiver === "WriteStore";
  if ([wallet + "operations.proto", vci + "operations.proto"].includes(owner.path)) {
    return receiver === "BorrowOwner" || receiver === "TakeOwner";
  }
  return owner.path.startsWith(mdoc) && owner.path.endsWith("_operations.proto") &&
    ["BorrowedReceiver", "OwnedReceiver"].includes(receiver);
}

/** @param {Owner} owner @param {string} schema */
function empty(owner, schema) {
  return owner.path === schema && owner.kind === "message" && !owner.partial && !owner.fields.size;
}

/** @param {string} name @param {string} declaration @param {string} source */
function methodState(name, declaration, source) {
  switch (name) {
    case "Binding": return /^type Binding = \[ u8 ; (?:PRESENTATION_INVOCATION|WALLET_OPEN)_BINDING_BYTES \] ;/u.test(declaration);
    case "Reason": return /^type Reason = (?:pb : : )?\w+ErrorReason ;/u.test(declaration);
    case "Identifier": return declaration.startsWith("struct Identifier { value : Zeroizing < String > , }") &&
      source.includes("validate_identifier ( value ) ?");
    case "State": return declaration.startsWith("enum State { Unprepared , Prepared , Open , Ended , Failed , Closed , }") &&
      source.includes("impl ProximityTransport for ");
    case "Checkpoint": return declaration.startsWith("struct Checkpoint { pub ( crate ) restored : RestoredDeferredIssuance , snapshot : SecretBytes , issuance_tag : SecretBytes , }") &&
      source.includes("impl Checkpoint { pub ( crate ) fn reseal (");
    case "Payload": return /^enum Payload < ' a > \{ Plain \( EncodedDeviceAuthentication < ' a > \) , Opened \( EncodedEncryptedDeviceAuthentication < ' a > \) , \}/u.test(declaration);
    case "AccessTokenRecord":
    case "RefreshTokenRecord":
      return tokenEntry(name, declaration, source);
    default: return false;
  }
}

/** @param {Owner} owner @param {string} name @param {string} declaration @param {string} source */
function runtimeState(owner, name, declaration, source) {
  if (name === "Result") return owner.path === wallet + "names.proto" && owner.kind === "message" &&
    !owner.partial && owner.fields.size === 1 && owner.fields.get("target") === "WalletZkResultOfError" &&
    declaration.startsWith("type Result < T > = core : : result : : Result < T , DeferredIssuanceError > ;");
  if (name === "ClaimedCopyWindow") return empty(owner, wallet + "state.proto") &&
    declaration.startsWith("struct ClaimedCopyWindow { order : VecDeque < ClaimedCopyKey > , members : BTreeSet < ClaimedCopyKey > , }");
  if (name === "Response") return empty(owner, mdoc + "reader_operations.proto") &&
    declaration.startsWith("struct Response { handle : i64 , bytes : Option < ProtectedProtobuf > , }") &&
    source.includes("responses : [ Option < Response > ; MAX_PENDING_RESPONSES ]");
  return false;
}

/** @param {Source} input @param {Owner} owner @param {string} name @param {string} source */
function fuzzProvider(input, owner, name, source) {
  const { path, contract } = input;
  if (!/^fuzz\/src\/exercise_\w+\.rs$/u.test(path) || !contract.localState?.has(path)) return false;
  if (name === "Control") return empty(owner, mdoc + "ffi_operations.proto") && source.includes("impl SessionControl for Control {");
  if (name === "Status") return empty(owner, mdoc + "callbacks.proto") &&
    /impl (?:MdlCredentialStatusProvider|StatusChecker) for Status /u.test(source);
  return name === "Provider" && empty(owner, mdoc + "reader_operations.proto") &&
    /impl (?:ReaderCaServiceProvider|MdlIssuerTrustProvider) for Provider /u.test(source);
}

/** @param {Source} input @param {number} i @param {string} name @param {readonly Owner[]} owners */
export function distinctNativeState(input, i, name, owners) {
  const { tokens, contract, language } = input;
  if (!owners.length || !owners.every(o => contract.generatorInputs?.has(o.path))) return false;
  if (language === "py") return name === "Reason" && owners.every(method) &&
    input.path === "scripts/repository_privacy_core.py" && contract.python.scopes.get(input.path)?.implementation.has(tokens[i]?.line ?? 0);
  if (language !== "rs" || !hasRestrictedRustVisibility(tokens, i, { allowQualifiers: false })) return false;
  const source = tokens.map(t => t.value).join(" ");
  const declaration = tokens.slice(i, i + 80).map(t => t.value).join(" ");
  if (/\b(?:Serialize|Deserialize|serde|prost)\b/u.test(source)) return false;
  if (name.endsWith("TokenRecord") && !contract.localState?.has(input.path)) return false;
  if (owners.every(method)) return methodState(name, declaration, source);
  const [owner] = owners;
  if (!owner || owners.length !== 1) return false;
  if (name === "Step") {
    const end = rustTokenGroups(tokens)?.get(i + 2);
    if (!end || !/^crates\/provider\/src\/\w+_executor\.rs$/u.test(input.path)) return false;
    return executorStep(owner, tokens.slice(i, end + 1).map(t => t.value).join(" "), source);
  }
  return runtimeState(owner, name, declaration, source) || fuzzProvider(input, owner, name, source);
}

/** @param {Source} input @param {number} i @param {string} name */
export function privateTransport(input, i, name) {
  const { tokens, language } = input;
  if (language !== "rs" || !["ConnectRequest", "ReceivedResponse"].includes(name) ||
      !hasRestrictedRustVisibility(tokens, i, { allowQualifiers: false })) return false;
  if (!input.contract.localState?.has(input.path)) return false;
  const declaration = tokens.slice(i, i + 50).map(t => t.value).join(" ");
  const source = tokens.map(t => t.value).join(" ");
  if (/\b(?:Serialize|Deserialize|serde|prost)\b/u.test(source)) return false;
  if (name === "ConnectRequest") {
    if (!source.includes("use reallyme_wallet_proto : : generated : : proto : : reallyme : : wallet : : v1 as pb ;") ||
        !source.includes("use reallyme_wallet_proto_codec : : decode : : decode_wallet_operation_request ;") ||
        !source.includes("use reallyme_wallet_proto_codec : : { wallet_proto_from_json ,")) return false;
    return declaration.startsWith("struct ConnectRequest { message : pb : : WalletOperationRequest , prefers_json : bool , accepts_brotli : bool , }") &&
      source.includes("wallet_proto_from_json ( json )") && source.includes("decode_wallet_operation_request ( & body )") &&
      source.includes("Ok ( ConnectRequest { message , prefers_json , accepts_brotli , } )");
  }
  return declaration.startsWith("enum ReceivedResponse < ' a > { Plain ( UnverifiedSessionResponse < ' a > ) , Draft ( UnverifiedEncryptedSessionResponse < ' a > ) , }") &&
    source.includes("impl ZeroizeOnDrop for ReceivedResponse") && source.includes("fn with_response") &&
    source.includes("use mdoc_proximity : : { SessionControl , SessionError , UnverifiedEncryptedSessionResponse , UnverifiedSessionResponse , } ;") &&
    tokens.some((t, j) => t.literal === "define_delivered_reader_response_view.rs" && tokens[j - 3]?.value === "include");
}

/** @param {Owner} owner @param {string} declaration @param {string} source */
function executorStep(owner, declaration, source) {
  // Release job status fields and internal suspension points share no data.
  return owner.path === release && owner.kind === "message" && !owner.partial &&
    [...owner.fields].flat().join(" ") === "name string number uint32 status string conclusion string" &&
    declaration.startsWith("enum Step {") && !/\b(?:name|number|status|conclusion|serde|serialize|deserialize)\b/iu.test(declaration) &&
    source.includes("step : Step ,") && source.includes("fn schedule ( & mut self , step : Step ,") &&
    /match \( (?:turn \. )?step , (?:& mut )?result \) \{ \( Step : : /u.test(source);
}

/** @param {string} name @param {string} declaration @param {string} source */
function tokenEntry(name, declaration, source) {
  const start = "struct " + name + " { pub ( super ) ";
  const binding = name === "AccessTokenRecord" ? "dpop_jkt" : "client_id";
  const thumbprint = name === "RefreshTokenRecord" ? "pub ( super ) client_instance_key_thumbprint : String , " : "";
  return source.includes("ZeroizeOnDrop ) ] pub ( super ) struct " + name + " {") &&
    declaration.startsWith(start + binding + " : String , pub ( super ) attested_client_id : String , " + thumbprint +
      "# [ zeroize ( skip ) ] pub ( super ) credential_authorizations : Vec < CredentialAuthorization > , " +
      "# [ zeroize ( skip ) ] pub ( super ) expires_at : u64 , }");
}

/** @param {import("./rust-targets.mjs").Sources} sources
 * @param {ReturnType<typeof import("./rust-targets.mjs").rustSourceGraph>} graph */
export function stateConsumers(sources, graph) {
  const sites = new Set();
  if (graph.unverified) return sites;
  const base = "crates/http/examples/issuer/";
  const store = base + "store_token_families.rs";
  const state = base + "store_authorization_state.rs";
  if (graph.reachable.has(state) && graph.reachable.has(store) && !graph.shared.has(state) && !graph.tests.has(store)) {
    let valid = true;
    const tokens = tokenize(sources.readText(store), "rs", () => { valid = false; });
    const words = tokens.map(t => t.value).join(" ");
    if (valid && words.includes("use super : : store_authorization_state : : { opaque_token_digest , AccessTokenRecord , CodeRecord , RefreshTokenRecord , } ;") &&
        words.includes("access : HashMap < Digest , AccessTokenRecord > , refresh : HashMap < Digest , RefreshGrant > ,") &&
        words.includes("pub ( super ) record : RefreshTokenRecord , }")) sites.add(state);
  }
  addTransports(sources, graph, sites);
  addFuzzProviders(sources, graph, sites);
  return sites;
}

// The runtime record must be local to its actual caller and carry the
// verified generated request or reply. A coincidental type name is insufficient.
/** @param {import("./rust-targets.mjs").Sources} sources
 * @param {ReturnType<typeof import("./rust-targets.mjs").rustSourceGraph>} graph @param {Set<string>} sites */
function addTransports(sources, graph, sites) {
  const { generated, generatorInputs } = sources;
  const serve = "crates/http/src/serve.rs";
  const exchange = "crates/mdoc-reader/src/define_completed_exchange.rs";
  if (graph.reachable.has(serve) && !graph.shared.has(serve) &&
      generatorInputs?.has("crates/proto/proto/reallyme/wallet/v1/wallet_operation.proto") &&
      generated?.has("crates/proto/src/generated/buffa/reallyme.wallet.v1.wallet_operation.rs") &&
      generated.has("crates/proto-codec/src/define_json_roots.rs")) sites.add(serve);
  if (graph.reachable.has(exchange) && !graph.shared.has(exchange) &&
      generatorInputs?.has(mdoc + "reader.proto") &&
      generated?.has("crates/mdoc-reader/src/define_delivered_reader_response_view.rs")) sites.add(exchange);
}

/** @param {unknown} value @returns {value is Record<string,unknown>} */
function table(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** @param {string} source @param {string} name */
function oracleCaller(source, name) {
  let valid = true;
  const text = tokenize(source, "rs", () => { valid = false; }).map(t => t.value).join(" ");
  const header = "# ! [ no_main ] use libfuzzer_sys : : fuzz_target ; ";
  const call = "mdoc_fuzz : : " + name;
  const body = "fuzz_target ! ( | input : & [ u8 ] | { assert ! ( " + call + " ( input ) . is_ok ( ) ) ; } ) ;";
  return valid && (text === header + body ||
    text === header + "use " + call + " ; " + body.replaceAll("input", "data").replace(call, name));
}

/** @param {import("./rust-targets.mjs").Sources} sources
 * @param {ReturnType<typeof import("./rust-targets.mjs").rustSourceGraph>} graph @param {Set<string>} sites */
function addFuzzProviders(sources, graph, sites) {
  const fuzz = sources.cargo().get("fuzz");
  if (!fuzz || !table(fuzz.package) || fuzz.package.name !== "mdoc-fuzz" ||
      fuzz.package.autobins !== false || !privateFuzzPackage(fuzz.package) || !table(fuzz.dependencies) ||
      !libFuzzerRuntime(fuzz.dependencies["libfuzzer-sys"]) || !Array.isArray(fuzz.bin)) return;
  bindFuzzTargets(fuzz.bin, sources, graph, sites);
}

/** @param {unknown[]} bins @param {import("./rust-targets.mjs").Sources} sources
 * @param {ReturnType<typeof import("./rust-targets.mjs").rustSourceGraph>} graph @param {Set<string>} sites */
function bindFuzzTargets(bins, sources, graph, sites) {
  for (const bin of bins) {
    if (!table(bin) || bin.test !== false || bin.bench !== false || bin.doc !== false ||
        typeof bin.name !== "string" || !/^\w+$/u.test(bin.name)) continue;
    const name = "exercise_" + bin.name;
    if (bin.path !== "fuzz_targets/" + name + "_tests.rs") continue;
    const path = "fuzz/src/" + name + ".rs";
    const edges = graph.inclusions.get(path);
    const caller = "fuzz/" + bin.path;
    if (edges?.length !== 1 || edges[0]?.parent !== "fuzz/src/lib.rs" || edges[0].module !== name ||
        graph.shared.has(path) || !graph.reachable.has(path) || graph.shared.has(caller) ||
        !graph.reachable.has(caller)) continue;
    if (oracleCaller(sources.readText(caller), name)) sites.add(path);
  }
}
