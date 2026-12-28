// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { borrowedStatusInputs, forwardsStatusClaims } from "./rust-document-delegation.mjs";
import { posix } from "node:path";
import { rustItems, rustTokenGroups, rustTokens } from "./rust-native-declarations.mjs";

/** @typedef {import("./protobuf-lex.mjs").Tokens} Tokens
 * @typedef {ReturnType<typeof import("./rust-targets.mjs").rustSourceGraph>} Graph
 * @typedef {{path:string, graph:Graph, read:(path:string)=>Tokens, generated:ReadonlySet<string>}} Context
 * @typedef {{start:number, end:number}} Range
 * @typedef {{start:number, end:number, body:number, item:number}} Item
 * @typedef {{hasJsonRuntime:(path:string)=>boolean, hasSerde:(path:string)=>boolean,
 * hasZeroize:(path:string)=>boolean, hasJsonRuntimeInCrate:(dir:string)=>boolean}} References
 * @typedef {{projection:Set<string>, owners:Set<string>, imports:Set<number>, names:Set<string>, traits:Set<string>,
 * included:number, extra:Tokens[], zeroize:boolean, alias:string}} Evidence
 */

const imports = new Set([
  "use serde_json : : Value ;",
  "use serde_json : : { Map , Value } ;",
  "use serde_json : : Value as JsonValue ;",
  "use serde_json : : Map as JsonMap ;",
  "use serde_json : : { Map as JsonMap , Value as JsonValue } ;",
  "use serde_json : : { Map as JsonMap , Number as JsonNumber , Value as JsonValue } ;",
]);
const traits = new Set(["Deserialize", "Deserializer", "Serialize", "Serializer"]);
const jsonTypes = new Set(["Value", "JsonValue", "JsonMap", "Map", "JsonNumber"]);
const blocked = new Set(["serialize", "deserialize", "from_str", "from_slice", "from_reader", "to_writer",
  "to_string_pretty", "to_vec_pretty", "macro_rules", "macro_use", "cfg_attr", "extern"]);
const macros = new Set(["include", "matches", "cfg", "vec", "thread_local"]);
const importPatterns = new Set([
  "use serde : : de : : { DeserializeSeed , MapAccess , SeqAccess , Visitor } ;",
  "use serde : : Deserialize ;",
  "use serde : : Deserializer ;",
  "use serde : : { Deserialize , Serialize } ;",
  "use serde : : { Deserialize , Deserializer , Serialize , Serializer } ;",
]);

/** @param {Tokens} tokens @param {Map<number, number>} pairs @param {Evidence} evidence @param {boolean} generated */
function recordImports(tokens, pairs, evidence, generated) {
  for (const { start, end, item } of rustItems(tokens, pairs, 0, tokens.length)) {
    if (start !== item || tokens[item]?.value !== "use") continue;
    const words = tokens.slice(start, end).map(t => t.value);
    const text = words.join(" ");
    const runtime = imports.has(text);
    if (!runtime && (generated || !importPatterns.has(text))) continue;
    if (runtime) {
      if (words.includes("Value")) {
        if (evidence.alias) return false;
        evidence.alias = words.includes("JsonValue") ? "JsonValue" : "Value";
      }
      for (const [i, name] of words.entries()) {
        if (jsonTypes.has(name) && words[i + 1] !== "as") evidence.names.add(name);
      }
    }
    if (generated) continue;
    for (let i = start; i < end; i++) {
      const name = tokens[i]?.value;
      if (name && traits.has(name)) evidence.traits.add(name);
      evidence.imports.add(i);
    }
  }
  return true;
}

// Only direct, unconditional includes share bindings with the host. A
// handwritten fragment is never a source of proof. It must account for all
// inherited references just like the host, and cannot introduce new ones.
/** @param {Context} context @param {Tokens} tokens @param {Map<number, number>} pairs
 * @param {References} references */
function scope(context, tokens, pairs, references) {
  const { path, read, generated } = context;
  /** @type {Evidence} */
  const evidence = { projection: new Set(), owners: new Set(), imports: new Set(), names: new Set(), traits: new Set(),
    included: 0, extra: [], zeroize: references.hasZeroize(path), alias: "" };
  if (!recordImports(tokens, pairs, evidence, false)) return;
  for (const { start, item, end } of rustItems(tokens, pairs, 0, tokens.length)) {
    if (tokens[item]?.value !== "include") continue;
    const child = literalInclude(context, tokens, { start, item, end });
    if (!child) return;
    const source = read(child);
    const nested = rustTokenGroups(source);
    if (!source.length || !nested || source.some(t => ["include", "macro_rules", "macro_use"].includes(t.value))) return;
    evidence.included++;
    if (generated.has(child)) {
      if (!recordImports(source, nested, evidence, true)) return;
      for (const token of source) evidence.projection.add(token.value);
      for (const declaration of rustItems(source, nested, 0, source.length)) {
        const start = declaration.item;
        if (source[start]?.value === "pub" && source[start + 1]?.value === "struct") {
          evidence.owners.add(source[start + 2]?.value ?? "");
        }
      }
    } else {
      if (source.some(t => ["use", "mod", "serde_json", "serde"].includes(t.value))) return;
      evidence.extra.push(source);
    }
  }
  if (tokens.filter((t, i) => t.value === "include" && tokens[i + 1]?.value === "!").length !== evidence.included) return;
  if (evidence.traits.size && (!references.hasSerde(path) ||
      [...evidence.traits].some(t => !evidence.projection.has(t)))) return;
  return evidence;
}

/** @param {string[]} words @param {number} i */
function forbidden(words, i) {
  const word = words[i] ?? "";
  if (blocked.has(word) || traits.has(word)) return true;
  if (word === "serde" && words.slice(i, i + 7).join(" ") !== "serde : : de : : Error") return true;
  if (["Visitor", "DeserializeSeed", "MapAccess", "SeqAccess"].includes(word)) return true;
  if (["to_vec", "to_string"].includes(word) && words[i - 1] !== ".") return true;
  if (word === "as" && ["serde", "serde_json", "zeroize", "Drop", "matches", "include"].includes(words[i + 1] ?? "")) return true;
  if (word === "mod" && words[i + 2] === "{") return true;
  if (word === "*" && [":", ",", "{"].includes(words[i - 1] ?? "") &&
      [";", ",", "}"].includes(words[i + 1] ?? "")) return true;
  if (word === "!" && ["(", "{", "["].includes(words[i + 1] ?? "")) {
    const name = words[i - 1] ?? "";
    if (/^[\p{ID_Start}_]/u.test(name) && !["if", "while", "return"].includes(name) && !macros.has(name)) return true;
  }
  return false;
}

// Mark only pattern tokens preceding the arm arrow. Looking at the variant
// name or at a trailing comma cannot distinguish a pattern from a constructor.
/** @param {string[]} words @param {Map<number,number>} pairs @param {string} alias */
function patterns(words, pairs, alias) {
  const sites = new Set();
  if (!alias) return sites;
  const variant = alias + " : : (?:Null|(?:Object|Array|Number|Bool|String) \\( (?:mut )?\\w+ \\))";
  const simple = new RegExp("^" + variant + "(?: \\| " + variant + ")*$", "u");
  const some = /^Some \( Value : : String \( (\w+) \) \) if ! \1 \. is_empty \( \)$/u;
  const comparison = /^\( Self : : (?:Boolean|Integer|String) \( \w+ \) , JsonValue : : (?:Bool|Number|String) \( \w+ \) \)$/u;
  for (let i = 0; i < words.length; i++) {
    if (words[i] === "matches") {
      const end = matchPredicate(words, i, pairs);
      if (end) for (let j = i + 3; j < end; j++) if (words[j] === alias) sites.add(j);
    }
    if (words[i] !== "match") continue;
    let open = i + 1;
    while (open < i + 13 && open < words.length && words[open] !== "{") open++;
    const close = pairs.get(open);
    if (close === undefined || words[open] !== "{") continue;
    const subject = words.slice(i + 1, open).join(" ");
    if (!/^(?:& )?\w+(?: \. \w+(?: \( (?:\w+ )?\))?)?$|^\( self , value \)$/u.test(subject)) continue;
    for (const [first, cursor] of arms(words, pairs, open, close)) {
      const pattern = words.slice(first, cursor).join(" ");
      if (simple.test(pattern) || some.test(pattern) || comparison.test(pattern)) {
        for (let k = first; k < cursor; k++) if (words[k] === alias) sites.add(k);
      }
    }
  }
  return sites;
}

/** @param {string[]} words @param {number} i @param {Map<number, number>} pairs */
function matchPredicate(words, i, pairs) {
  const open = i + 2;
  const end = pairs.get(open);
  if (end === undefined || end > open + 50 || words[i + 1] !== "!") return;
  const predicate = words.slice(open + 1, end).join(" ");
  if (/^& self \. data , JsonValue : : Object \( _ \) \| JsonValue : : String \( _ \)$/u.test(predicate) ||
      /^& self \. data , JsonValue : : (?:String|Object) \( (\w+) \) if \1 \. is_empty \( \)$/u.test(predicate) ||
      /^\( & self \. credential , & self \. trusted_reallyme_zk_v1_compact \) , \( Value : : String \( compact \) , Some \( marker \) \) if compact = = marker$/u.test(predicate)) return end;
}

/** @param {Tokens} tokens @param {string} source */
function exactly(tokens, source) {
  const expected = rustTokens(source);
  return expected.length === tokens.length && expected.every((t, i) =>
    t.value === tokens[i]?.value && t.literal === tokens[i]?.literal);
}

// The container transfer is destructive and confined to the destructor. It
// must never authorize returning, inspecting or retaining a reconstructed map.
const wipeTransferredMap = `impl Drop for SensitiveTransactionDataObject {
  fn drop(&mut self) {
    zeroize_json_value(&mut self.transaction_type);
    zeroize_json_value(&mut self.credential_ids);
    let mut value = JsonValue::Object(core::mem::take(&mut self.payload));
    zeroize_json_value(&mut value);
  }
}`;

/** @param {Tokens} tokens @param {Map<number, number>} pairs @param {Evidence} evidence */
function declarations(tokens, pairs, evidence) {
  const items = [...rustItems(tokens, pairs, 0, tokens.length)];
  const { fields, transfers } = storage(items, tokens, pairs, evidence);
  const signatures = new Set();
  const owners = new Set();
  for (const item of items) {
    const header = tokens.slice(item.item, item.body).map(t => t.value).join(" ");
    const impl = /^impl (?:TryFrom < Value > for )?(\w+)$/u.exec(header)?.[1];
    if (header === "pub trait SdJwtTrustProvider : Send + Sync" && item.start === item.item &&
        evidence.alias === "JsonValue" && evidence.projection.has("VerifiedClaims") && evidence.projection.has(evidence.alias)) {
      for (const index of borrowedStatusInputs(tokens, pairs, item)) signatures.add(index);
    }
    const functions = header.startsWith("impl ")
      ? rustItems(tokens, pairs, item.body + 1, item.end - 1) : [item];
    for (const fn of functions) {
      const signature = tokens.slice(fn.item, fn.body).map(t => t.value).join(" ");
      if (!/^(?:pub (?:\( (?:crate|super) \) )?)?(?:const )?fn \w+/u.test(signature)) continue;
      for (let i = fn.item; i < fn.body; i++) {
        if (tokens[i]?.value !== evidence.alias && tokens[i]?.value !== "serde_json") continue;
        signatures.add(i);
        if (impl && evidence.owners.has(impl)) owners.add(i);
      }
    }
  }
  return { fields, transfers, signatures, owners };
}

/** @param {Item[]} items @param {Tokens} tokens @param {Map<number, number>} pairs @param {Evidence} evidence */
function storage(items, tokens, pairs, evidence) {
  const { clearers, drops, transfers } = destructors(items, tokens, pairs, evidence);
  const fields = new Set();
  for (const item of items) {
    const header = tokens.slice(item.item, item.body).map(t => t.value).join(" ");
    const owner = /^(?:pub (?:\( (?:crate|super) \) )?)?struct (\w+)(?: |$)/u.exec(header)?.[1];
    const drop = owner && drops.get(owner);
    if (drop && evidence.projection.size && item.start === item.item) {
      const tuple = tupleDestructor(header, drop, owner, clearers.has(owner));
      for (let i = item.item; i < item.end; i++) {
        if (tokens[i]?.value !== evidence.alias) continue;
        if (tuple) fields.add(i);
        if (tokens[i - 1]?.value === ":" && tokens[i - 3]?.value === "{" &&
            tokens[i - 2]?.value === "protected_header" &&
            /^impl Drop for \w+ \{ fn drop \( & mut self \) \{ (?:crate : : build_key_proof : : )?zeroize_json_strings \( & mut self \. protected_header \) ; /u.test(drop)) fields.add(i);
      }
    }
  }
  return { fields, transfers };
}

// A reference to self.0 and a separate cleanup call are insufficient. The
// destructor must consume the actual field, including every map key.
/** @param {string} header @param {string} drop @param {string} owner @param {boolean} clearer */
function tupleDestructor(header, drop, owner, clearer) {
  const start = "impl Drop for " + owner + " { fn drop ( & mut self ) { ";
  if (!drop.startsWith(start)) return false;
  const body = drop.slice(start.length);
  if (header.endsWith("struct " + owner + " ( JsonValue )")) {
    return body === "zeroize_json_value ( & mut self . 0 ) ; } }" ||
      clearer && body === "self . zeroize ( ) ; } }";
  }
  if (header.endsWith("struct " + owner + " ( Value )")) {
    return /^crate : : (?:model|build_key_proof) : : zeroize_json_strings \( & mut self \. 0 \) ; \} \}$/u.test(body);
  }
  if (header.endsWith("struct " + owner + " ( Vec < JsonValue > )")) {
    return body === "for value in & mut self . 0 { zeroize_json_value ( value ) ; } } }";
  }
  return header.endsWith("struct " + owner + " ( JsonMap < String , JsonValue > )") &&
    body === "let old = core : : mem : : take ( & mut self . 0 ) ; for ( mut key , mut value ) in old { " +
      "zeroize_sensitive_string ( & mut key ) ; zeroize_json_value ( & mut value ) ; } } }";
}

/** @param {Item[]} items @param {Tokens} tokens @param {Map<number, number>} pairs @param {Evidence} evidence */
function destructors(items, tokens, pairs, evidence) {
  const clearers = new Set();
  const transfers = new Set();
  /** @type {Map<string, string>} */
  const drops = new Map();
  for (const item of items) {
    const header = tokens.slice(item.item, item.body).map(t => t.value).join(" ");
    if (header.startsWith("fn zeroize_json_value ") && item.start === item.item && evidence.zeroize) {
      const fn = tokens.slice(item.start, item.end);
      if (exactly(fn, resetAfterWipe)) transfers.add(item.end - 6);
    }
    if (header.startsWith("impl ") && item.start === item.item) {
      for (const method of rustItems(tokens, pairs, item.body + 1, item.end - 1)) {
        if (exactly(tokens.slice(method.start, method.end), `pub(super) fn zeroize(&mut self) {
          zeroize_json_value(&mut self.0);
        }`)) clearers.add(header.slice("impl ".length));
      }
    }
    if (item.start !== item.item || !header.startsWith("impl Drop for ") || !evidence.zeroize) continue;
    const drop = tokens.slice(item.start, item.end);
    drops.set(header.slice("impl Drop for ".length), drop.map(t => t.value).join(" "));
    if (evidence.projection.has("SensitiveTransactionDataObject") && exactly(drop, wipeTransferredMap)) {
      transfers.add(item.start + drop.findIndex(t => t.value === "JsonValue"));
    }
  }
  return { clearers, transfers, drops };
}

/** @param {string} before @param {string} after @param {Evidence} evidence @param {boolean} owner */
function typeUse(before, after, evidence, owner) {
  if (/(?:[:(<,] |- > )& (?:' \w+ )?(?:\[ )?$/u.test(before + " ") &&
      /^(?:JsonValue|Value) (?:\]|>|,|\)|\{)/u.test(after)) return true;
  if (!evidence.projection.size) return false;
  if (before.endsWith("fn discard_untrusted_json ( mut value :") &&
      /^Value \) \{ zeroize_json_strings \( & mut value \) ; \}/u.test(after)) return evidence.zeroize;
  if (/(?:[:(] |- > )& (?:' \w+ )?(?:serde_json : : )?(?:JsonMap|Map) < String ,$/u.test(before) &&
      /^(?:JsonValue|Value) >/u.test(after)) return true;
  if (/- > OpenId4VciResult <$/u.test(before) && /^Value > \{ self \. encode_keys \( \)/u.test(after) &&
      evidence.projection.has("encode_keys")) return true;
  if (/- > IssuerResult <$/u.test(before) && /^Value > \{/u.test(after) &&
      evidence.projection.has("compact_credential")) return true;
  return transferType(before, after, evidence, owner);
}

/** @param {string} before @param {string} after @param {Evidence} evidence @param {boolean} owner */
function transferType(before, after, evidence, owner) {
  if (/- >$/u.test(before) && /^JsonValue \{ (?:self \. 0 \. take \( \)|core : : mem : : replace \( & mut self \. 0 , JsonValue : : Null \)) \}/u.test(after)) return true;
  if (/: & mut$/u.test(before) && /^(?:JsonValue|Value) (?:,|\))/u.test(after)) {
    return evidence.zeroize && /fn zeroize_json_\w+ \( \w+ : & mut$/u.test(before) ||
      before.endsWith("resolved_payload : & mut") && evidence.projection.has("VerifiedClaims");
  }
  if (/- > & mut$/u.test(before) && /^JsonValue \{ & mut self \. 0 \}/u.test(after)) return evidence.zeroize;
  return owner && /(?:^|[,(] )(?:mut )?\w+ : (?:Option < )?$/u.test(before + " ") &&
    /^(?:Value|JsonValue) (?:> )?[,)]/u.test(after);
}

/** @param {string} before @param {string} after @param {Evidence} evidence */
function qualified(before, after, evidence) {
  if (before.endsWith(". and_then (") && /^serde_json : : Value : : as_str \)/u.test(after)) return true;
  if (before.endsWith(". map_or ( 0 ,") && /^serde_json : : Map : : len \)/u.test(after)) return true;
  if (!evidence.projection.size) return false;
  if (before.endsWith(". is_none_or (") && /^serde_json : : Map : : is_empty \)/u.test(after)) return true;
  if (/: & (?:' \w+ )?$/u.test(before + " ") && /^serde_json : : Map < String , Value > ,/u.test(after)) return true;
  return before.endsWith(": &") && /^serde_json : : Value \)/u.test(after);
}

/** @param {Tokens} tokens @param {Map<number, number>} pairs @param {Evidence} evidence @param {boolean} child */
function uses(tokens, pairs, evidence, child) {
  const words = tokens.map(t => t.value);
  const approved = patterns(words, pairs, evidence.alias);
  const roles = { ...declarations(tokens, pairs, evidence), approved };
  const sites = [];
  let count = 0;
  for (const [i, word] of words.entries()) {
    if (!child && evidence.imports.has(i)) {
      if (["serde_json", "JsonValue"].includes(word) || traits.has(word)) sites.push({ start: i, end: i + 1 });
      continue;
    }
    if (forbidden(words, i)) return;

    if (word !== "serde_json" && word !== "JsonValue" && !evidence.names.has(word)) continue;
    const before = words.slice(Math.max(0, i - 16), i).join(" ");
    const after = words.slice(i, i + 26).join(" ");
    if (word === "serde_json") {
      if (!qualified(before, after, evidence)) return;
    } else if (word === "Map" || word === "JsonMap") {
      if (!mapUse(before, after, evidence)) return;
    } else {
      if (word !== evidence.alias || !permitted(words, i, before, after, evidence, roles)) return;
      count++;
    }
    sites.push({ start: i, end: i + 1 });
  }
  return { sites, count };
}

/** @param {Context} context @param {Tokens} tokens */
function example({ path, graph, read, generated }, tokens) {
  const owner = graph.inclusions.get(path);
  if (owner?.length !== 1 || !owner[0]?.module) return false;
  const sibling = posix.join(posix.dirname(path), "issuer_projection.rs");
  const route = graph.inclusions.get(sibling);
  if (!generated.has(sibling) || route?.length !== 1 || route[0]?.parent !== owner[0].parent ||
      route[0].module !== "issuer_projection") return false;
  const words = tokens.map(t => t.value).join(" ");
  return words.includes("super : : issuer_projection : : credential_parts ( credential_issuer , now , expires_at , proof_jwk , digests , )") &&
    read(sibling).some((t, i, members) => t.value === "fn" && members[i + 1]?.value === "credential_parts");
}

/** @param {Context} context @param {Tokens} tokens @param {References} references
 * @param {boolean} [native] @returns {Range[]} */
export function jsonInspections(context, tokens, references, native = false) {
  const { path } = context;
  const pairs = rustTokenGroups(tokens);
  if (!pairs) return [];
  if (!native && !references.hasJsonRuntime(path)) {
    const dir = path.split("/examples/")[0];
    if (!dir || dir === path || !references.hasJsonRuntimeInCrate(dir) || !example(context, tokens)) return [];
  }
  const evidence = scope(context, tokens, pairs, references);
  if (!evidence) return [];
  if (native) evidence.zeroize = true;
  if (!evidence.included && evidence.alias === "JsonValue") {
    if (!exactly(tokens, `use reallyme_openid4vp_types::PresentationValue;
      use serde_json::Value as JsonValue;
      pub(crate) fn zeroize_json_value(value: &mut JsonValue) {
        drop(PresentationValue::Json(value.take()));
      }`)) return [];
    return tokens.flatMap(({ value }, i) => ["serde_json", "JsonValue"].includes(value) ? [{ start: i, end: i + 1 }] : []);
  }
  return inspectReferences(tokens, pairs, evidence, context);
}

/** @param {Tokens} tokens @param {Map<number, number>} pairs @param {Evidence} evidence @param {Context} context */
function inspectReferences(tokens, pairs, evidence, context) {
  if (evidence.extra.length && !evidence.projection.size) return [];
  const host = uses(tokens, pairs, evidence, false);
  if (!host) return [];
  for (const extra of evidence.extra) {
    const nested = rustTokenGroups(extra);
    const fragment = nested && uses(extra, nested, evidence, true);
    if (!fragment || !fragment.count) return [];
    host.count += fragment.count;
  }
  if (evidence.alias && !host.count) return [];
  if (!evidence.included && evidence.alias === "Value" && !context.path.includes("/examples/") &&
      !standaloneWalk(tokens) && !forwardsStatusClaims(context, tokens)) return [];
  return host.sites;
}

/** @param {Context} context @param {Tokens} tokens @param {Range & {item:number}} entry */
function literalInclude({ path, graph }, tokens, { start, item, end }) {
  const relative = tokens[item + 3]?.literal;
  if (start !== item || end !== item + 6 || tokens[item + 1]?.value !== "!" ||
    tokens[item + 2]?.value !== "(" || tokens[item + 4]?.value !== ")" ||
    tokens[item + 3]?.quote !== '"' || !relative || !/^[\w.-]+\.rs$/u.test(relative)) return;
  const child = posix.join(posix.dirname(path), relative);
  const parents = graph.inclusions.get(child);
  if (parents?.length !== 1 || parents[0]?.parent !== path || !parents[0].included) return;
  return child;
}

/** @param {string[]} words @param {Map<number, number>} pairs @param {number} open @param {number} close
 * @returns {Generator<[number,number]>} */
function* arms(words, pairs, open, close) {
  let cursor = open + 1;
  while (cursor < close) {
    const first = cursor;
    while (cursor < close && cursor < first + 50 &&
        !(words[cursor] === "=" && words[cursor + 1] === ">")) cursor++;
    if (cursor >= first + 50 || cursor >= close) break;
    yield [first, cursor];
    cursor += 2;
    if (words[cursor] === "{") cursor = (pairs.get(cursor) ?? close) + 1;
    else {
      while (cursor < close && words[cursor] !== ",") cursor = (pairs.get(cursor) ?? cursor) + 1;
    }
    if (words[cursor] === ",") cursor++;
  }
}

/** @param {string} before @param {string} after @param {Evidence} evidence */
function mapUse(before, after, evidence) {
  if (/^(?:Map|JsonMap) < String , (?:JsonValue|Value) >/u.test(after)) return true;
  return before.endsWith("meta :") && /^JsonMap : : new \( \) , claims : resolved_payload \. take \( \) ,/u.test(after) &&
    evidence.projection.has("VerifiedClaims");
}

/** @param {string[]} words @param {number} i @param {string} before @param {string} after @param {Evidence} evidence
 * @param {ReturnType<typeof declarations> & {approved:Set<number>}} roles */
function permitted(words, i, before, after, evidence, { approved, signatures, owners, fields, transfers }) {
  if (approved.has(i) || fields.has(i) || transfers.has(i)) return true;
  if (signatures.has(i)) return typeUse(before, after, evidence, owners.has(i));
  if (before.endsWith("impl TryFrom <") && /^Value > for (?:PublicJwk|PublicJwkSet) \{/u.test(after) &&
      evidence.projection.has(words[i + 3] ?? "")) return true;
  if (/\. (?:and_then|all) \($/u.test(before) &&
      /^(?:Value|JsonValue) : : (?:as_str|as_object|as_u64|is_string) \)/u.test(after)) return true;
  if (!evidence.zeroize) return false;
  return before.endsWith("JsonValue { core : : mem : : replace ( & mut self . 0 ,") &&
      /^JsonValue : : Null \) \}/u.test(after);
}

/** @param {Tokens} tokens */
function standaloneWalk(tokens) {
  const body = tokens.map(t => t.value).join(" ");
  const callback = body.includes("impl FnMut ( & [ Value ] ) - >") &&
    body.includes(". validate_received_claims ( & mut has_verified_claim ) ?");
  const budget = body.includes("Value : : Array (") && body.includes("Value : : Object (") &&
    body.includes("Value : : String (") && /\. checked_(?:add|sub) \( 1 \)/u.test(body);
  return callback || budget;
}
// Erasure replaces an already drained tree with null. Unlike a match arm,
// this is an expression, so account for the entire operation including keys.
const resetAfterWipe = `fn zeroize_json_value(value: &mut JsonValue) {
  match value {
    JsonValue::String(value) => zeroize_sensitive_string(value),
    JsonValue::Array(values) => {
      for value in values { zeroize_json_value(value); }
    }
    JsonValue::Object(values) => {
      let old = core::mem::take(values);
      for (mut key, mut value) in old {
        zeroize_sensitive_string(&mut key);
        zeroize_json_value(&mut value);
      }
    }
    JsonValue::Null | JsonValue::Bool(_) | JsonValue::Number(_) => {}
  }
  *value = JsonValue::Null;
}`;
