// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { rustItems, rustTokenGroups, rustTokens } from "./rust-native-declarations.mjs";
import { libFuzzerRuntime, privateFuzzPackage } from "./rust-targets.mjs";
import { fuzzEntry } from "./rust-verification-guards.mjs";

/** @typedef {import("./protobuf-lex.mjs").Tokens} Tokens
 * @typedef {import("./rust-targets.mjs").Sources} Sources
 * @typedef {Parameters<typeof import("./rust-json-inspections.mjs").jsonInspections>[0]} Context
 * @typedef {Parameters<typeof import("./rust-json-inspections.mjs").jsonInspections>[2]} References
 * @typedef {{start:number, end:number, item:number, body:number}} Item
 * @typedef {{tokens:Tokens, words:string[], pairs:Map<number, number>, items:Item[]}} File
 * @typedef {Readonly<Record<string, unknown>>} Table
 */

/** @param {unknown} value @returns {value is Table} */
function table(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** @param {string[]} words @param {number} index @param {string} pattern */
function at(words, index, pattern) {
  return pattern.split(" ").every((value, n) => words[index + n] === value);
}

/** @param {Set<number>} sites */
function ranges(sites) {
  return [...sites].map(start => ({ start, end: start + 1 }));
}

// A bin's mere presence in a cargo-fuzz package does not prove isolation.
// A second module route would expose these operations to ordinary builds.
/** @param {Context} context @param {Sources} sources @param {References} references */
function fuzzDependencies({ path, graph }, sources, references) {
  const name = /^fuzz\/fuzz_targets\/(\w+)\.rs$/u.exec(path)?.[1];
  const edges = graph.inclusions.get(path);
  if (!name || edges?.length !== 1 || edges[0]?.parent !== "" || edges[0].test) return;
  const manifest = sources.cargo().get("fuzz");
  if (!manifest || !privateFuzzPackage(manifest.package) || !table(manifest.dependencies) ||
      !table(manifest.workspace) || !Array.isArray(manifest.bin) || manifest.target || manifest.patch ||
      manifest.replace || !libFuzzerRuntime(manifest.dependencies["libfuzzer-sys"])) return;
  if (fuzzBin(manifest.bin, name, path.slice(5)) && references.hasJsonRuntimeInCrate("fuzz")) return manifest.dependencies;
}

/** @param {readonly unknown[]} bins @param {string} name @param {string} path */
function fuzzBin(bins, name, path) {
  const entries = bins.filter(bin => table(bin) && (bin.name === name || bin.path === path));
  const [bin] = entries;
  return entries.length === 1 && table(bin) && bin.name === name && bin.path === path &&
    bin.test === false && bin.bench === false && bin.doc === false;
}

const forbidden = new Set(["unsafe", "include", "macro_rules", "macro", "cfg_attr", "extern",
  "macro_use", "pub", "serialize", "deserialize", "Serialize", "Deserialize", "serde", "type"]);

/** @param {Tokens} tokens @param {number} first */
function file(tokens, first) {
  const pairs = rustTokenGroups(tokens);
  if (!pairs) return;
  const words = tokens.map(t => t.value);
  if (words.some(word => forbidden.has(word))) return;
  const items = [...rustItems(tokens, pairs, first, tokens.length)];
  if (items.at(-1)?.end !== tokens.length) return;
  return { tokens, words, pairs, items };
}

/** @param {File} f */
function entry({ tokens, words, items, pairs }) {
  if (fuzzEntry(tokens) !== "imported") return;
  const roots = items.filter(i => words[i.item] === "fuzz_target");
  const [root] = roots;
  if (roots.length !== 1 || !root || !at(words, root.item, "fuzz_target ! ( | data : & [ u8 ] | {") ||
      pairs.get(root.item + 11) !== root.end - 3) return;
  for (const item of items) {
    if (item.start !== item.item) return;
    const kind = words[item.item] ?? "";
    if (kind === "mod" && !at(words, item.item, "mod runtime_support ;")) return;
    if (!["use", "mod", "const", "fn", "impl", "struct", "fuzz_target"].includes(kind)) return;
    if (kind === "use" && words.slice(item.item, item.end).includes("*")) return;
  }
  if (words.slice(root.item + 12, root.end).some(w => ["fn", "impl", "mod", "use"].includes(w))) return;
  return { ...root, body: root.item + 11 };
}

// Imports of decoder types must refer directly to a local SDK dependency,
// never a DTO or a custom deserializer inside the harness.
/** @param {File} f @param {Table} deps */
function imports({ words, items }, deps) {
  const imported = new Set();
  for (const { item, end } of items) {
    if (words[item] !== "use") continue;
    const root = words[item + 1] ?? "";
    const dep = deps[root.replaceAll("_", "-")];
    if (!table(dep) || typeof dep.path !== "string" || !/^\.\.\/crates\/[\w-]+$/u.test(dep.path)) continue;
    const tree = words.slice(item + 4, end - 1).join(" ");
    if (!/^(?:\w+|\{ \w+(?: , \w+)*(?: ,)? \})$/u.test(tree)) continue;
    for (const name of tree.split(" ")) if (/^[A-Z]\w+$/u.test(name)) imported.add(name);
  }
  return imported;
}

/** @param {File} f @param {Item} root @param {Table} deps */
function readers(f, root, deps) {
  const { words } = f;
  const models = imports(f, deps);
  const accepted = new Set();
  for (let i = root.body + 1; i < root.end - 3; i++) {
    if (words[i] !== "serde_json" || i - root.body > 64) continue;
    const slice = at(words, i, "serde_json : : from_slice : : <");
    if (!slice && !at(words, i, "serde_json : : from_str : : <")) continue;
    if (!directInput(words, root.body + 1, i, slice)) continue;
    if (slice && at(words, i + 7, "serde_json : : Value > ( data )")) {
      accepted.add(i + 7);
    } else if (!models.has(words[i + 7]) || !at(words, i + 8, slice ? "> ( data )" : "> ( body )")) continue;
    accepted.add(i);
  }
  return accepted;
}

// Accept only bytes supplied to the closure, or their UTF-8 view in the
// immediately enclosing branch. A helper or a rebinding needs its own proof.
/** @param {string[]} words @param {number} start @param {number} i @param {boolean} slice */
function directInput(words, start, i, slice) {
  const prefix = words.slice(start, i).join(" ");
  if (!slice) {
    return /^if let Ok \( body \) = core : : str : : from_utf8 \( data \) \{ (?:if let Ok \( \w+ \)|let _) =$/u.test(prefix);
  }
  const setup = "let encoded = reallyme_codec : : base64url : : bytes_to_base64url ( data ) ; " +
    "let _ = decode_transaction_data_string ( & encoded ) ; ";
  if (prefix.startsWith(setup)) return /^if let Ok \( \w+ \) =$/u.test(prefix.slice(setup.length));
  return /^(?:let _ = serde_json : : from_slice : : < \w+ > \( data \) ; )?(?:(?:if )?let Ok \( \w+ \)|let _) =$/u.test(prefix);
}

/** @param {File} f @param {Item} root */
function calledHelpers({ words, items }, root) {
  const functions = new Map(items.filter(i => words[i.item] === "fn").map(i => [words[i.item + 1], i]));
  const queue = [root];
  const live = new Set(queue);
  for (const caller of queue) {
    for (let i = caller.body + 1; i < caller.end - 1; i++) {
      if (words[i + 1] !== "(" || words[i - 1] === "." || at(words, i - 2, ": :")) continue;
      const callee = functions.get(words[i]);
      if (!callee || live.has(callee)) continue;
      queue.push(callee);
      live.add(callee);
    }
  }
  return live;
}

const fixtureImports = new Set([
  "use serde_json : : json ;",
  "use serde_json : : Map as JsonMap ;",
  "use serde_json : : { json , Map as JsonMap } ;",
  "use serde_json : : { json , Map as JsonMap , Value as JsonValue } ;",
]);

// No arbitrary expressions in JSON fixtures. The exception to literals is
// a public point derived from a fixed test scalar, independent of the input.
const point = rustTokens(`
  let Ok((public_key, _)) = reallyme_crypto::p256::generate_p256_keypair_from_secret_key(&[17; 32])
  else { return; };
  let Ok(uncompressed) = reallyme_crypto::p256::decompress_public_key(&public_key) else { return; };
  let Some(x) = uncompressed.get(1..33) else { return; };
  let Some(y) = uncompressed.get(33..65) else { return; };
  let Ok(jwk) = PublicJwk::new(json!({
    "kty": "EC", "crv": "P-256", "alg": "ECDH-ES", "use": "enc",
    "kid": "wallet-key-1", "x": bytes_to_base64url(x), "y": bytes_to_base64url(y)
  })) else { return; };`);

/** @param {Tokens} tokens @param {number} i */
function fixedPoint(tokens, i) {
  const first = i - point.findIndex(t => t.value === "json");
  return first > 0 && point.length > 0 && point.every(({ value, literal }, j) =>
    tokens[first + j]?.value === value && tokens[first + j]?.literal === literal);
}

/** @param {File} f @param {number} i @param {Item} caller */
function fixture({ tokens, words, pairs }, i, caller) {
  if (words[caller.item] === "fuzz_target") return fixedPoint(tokens, i);
  const signature = words.slice(caller.start, caller.body).join(" ");
  if (!/ - > (?:Option < (?:CredentialCandidate|CredentialQuery|DcqlQuery) >|DcqlQuery)$/u.test(signature)) return false;
  if (words[i] === "JsonMap") {
    return at(words, i - 2, "meta : JsonMap : : new ( ) ,") ||
      at(words, i - 4, "let mut meta = JsonMap : : new ( ) ;") ||
      at(words, i - 2, "meta : JsonMap : : from_iter ( [ ( <literal> . to_owned ( ) , json !");
  }
  if (words[caller.item] !== "fn" || !at(words, i, "json ! (")) return false;
  const end = pairs.get(i + 2);
  if (!end || !["[", "{"].includes(words[i + 3] ?? "") || pairs.get(i + 3) !== end - 1) return false;
  const literals = new Set(["[", "]", "{", "}", ":", ",", "true", "false"]);
  return tokens.slice(i + 3, end).every(t => t.quote === '"' || literals.has(t.value));
}

/** @param {File} f @param {Item} caller */
function fixedVerifier({ words }, caller) {
  if (!at(words, caller.item, "impl SdJwtTrustProvider for FixedTrustProvider {")) return false;
  const status = "fn verify_credential_status ( & self , _issuer_payload : & JsonValue , _resolved_payload : & JsonValue , ) " +
    "- > Result < ( ) , SdJwtFormatError > { Ok ( ( ) ) } }";
  return at(words, caller.end - status.split(" ").length, status);
}

/** @param {File} f @param {Item} root @param {Set<number>} sites */
function fixtures(f, root, sites) {
  const { words, items } = f;
  const imports = items.filter(i => fixtureImports.has(words.slice(i.start, i.end).join(" ")));
  const [binding] = imports;
  if (!binding) return true;
  if (imports.length !== 1) return false;
  const helpers = calledHelpers(f, root);
  const used = new Set();
  for (const [i, word] of words.entries()) {
    if (i >= binding.start && i < binding.end) continue;
    if (!["json", "JsonMap", "JsonValue"].includes(word)) continue;
    const owner = root.body < i && i < root.end ? root : items.find(item => item.body < i && item.end > i);
    if (!owner) return false;
    if (word === "JsonValue") {
      if (!fixedVerifier(f, owner) || !at(words, i - 2, ": & JsonValue ,")) return false;
    } else if (!helpers.has(owner) || !fixture(f, i, owner)) return false;
    used.add(word);
    sites.add(i);
  }
  for (let i = binding.item + 1; i < binding.end; i++) {
    const name = words[i];
    if (name === "serde_json") sites.add(i);
    if (["json", "JsonMap", "JsonValue"].includes(name ?? "")) {
      if (!used.has(name)) return false;
      sites.add(i);
    }
  }
  return true;
}

/** @param {Tokens} tokens @param {Table} deps */
function fuzzSites(tokens, deps) {
  const f = file(tokens, 5);
  if (!f) return [];
  const root = entry(f);
  if (!root) return [];
  const sites = readers(f, root, deps);
  if (!fixtures(f, root, sites)) return [];
  for (const [i, word] of f.words.entries()) {
    if (word === "serde_json" && !sites.has(i)) return [];
    if (word === "libfuzzer_sys" && !at(f.words, i - 1, "use libfuzzer_sys : : fuzz_target ;")) return [];
    if (word === "fuzz_target" && i !== root.item && !at(f.words, i - 4, "use libfuzzer_sys : : fuzz_target ;")) return [];
  }
  return ranges(sites);
}

// The proof has no parser. It indexes a finite, immutable truth table under
// explicit bounds, then compares against an independently asserted invariant.
/** @param {File} f @param {Item} owner */
function truthTable({ words }, owner) {
  const head = words.slice(owner.start, owner.item).join(" ");
  if (head !== "# [ kani : : proof ] # [ kani : : unwind ( 4 ) ]") return false;
  const text = words.slice(owner.body + 1, owner.end - 1).join(" ");
  return text.startsWith("static JSON_VALUES : [ JsonValue ; 3 ] = [ JsonValue : : Bool ( false ) , " +
    "JsonValue : : Bool ( true ) , JsonValue : : Null , ] ;") &&
    text.includes("let resolved : [ usize ; 2 ] = kani : : any ( ) ; kani : : assume ( resolved [ 0 ] < JSON_VALUES . len ( ) " +
      "& & resolved [ 1 ] < JSON_VALUES . len ( ) ) ;") &&
    text.includes("let resolved_values = [ & JSON_VALUES [ resolved [ 0 ] ] , & JSON_VALUES [ resolved [ 1 ] ] ] ;") &&
    text.includes("expected . matches_json ( actual )") && text.includes("assert_eq ! ( actual , Ok (");
}

/** @param {Tokens} tokens */
function proofSites(tokens) {
  const f = file(tokens, 0);
  if (!f) return [];
  const { words, items } = f;
  const imports = items.filter(i => words.slice(i.start, i.end).join(" ") === "use serde_json : : Value as JsonValue ;");
  const owners = items.filter(i => words[i.item] === "fn" && truthTable(f, i));
  const [binding] = imports;
  const [owner] = owners;
  if (!binding || !owner || imports.length !== 1 || owners.length !== 1) return [];
  const sites = new Set([binding.item + 1, binding.item + 6]);
  for (const [i, word] of words.entries()) {
    if (word === "serde_json" && !sites.has(i)) return [];
    if (word === "JsonValue" && !sites.has(i)) {
      if (i <= owner.body || i >= owner.end) return [];
      sites.add(i);
    }
  }
  return sites.size === 6 && words.filter(w => w === "JSON_VALUES").length === 5 ? ranges(sites) : [];
}

/** @param {Context} context @param {Tokens} tokens @param {References} references @param {Sources} sources */
export function verificationJson(context, tokens, references, sources) {
  const { graph, path } = context;
  const edges = graph.inclusions.get(path);
  if (graph.unverified || edges?.length !== 1) return [];
  if (graph.proofs?.has(path) && edges[0]?.proof && references.hasJsonRuntime(path)) return proofSites(tokens);
  const deps = fuzzDependencies(context, sources, references);
  return deps ? fuzzSites(tokens, deps) : [];
}
