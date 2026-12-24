// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { posix } from "node:path";
import { MAX_SOURCE_BYTES, tokenize } from "./protobuf-lex.mjs";
import { rustTokenGroups } from "./rust-native-declarations.mjs";

/** @typedef {import("./protobuf-lex.mjs").Tokens} Tokens
 * @typedef {Readonly<{registry: (name:string) => boolean,
 *   generated: (crate:string, service:string) => boolean}>} Dependencies
 */

// Restrict this evidence to a file-scope implementation with an unambiguous
// import. A local trait, glob or alias can change what an impl actually binds.
/** @param {string} source @param {string} root @param {string} trait */
function directImport(source, root, trait) {
  const names = new Set([root, trait]);
  const words = source.split(" ");
  for (const [i, word] of words.entries()) {
    if (!names.has(word)) continue;
    if (["trait", "struct", "enum", "union", "as", "mod", "crate"].includes(words[i - 1] ?? "")) return false;
  }
  let count = 0;
  for (const match of source.matchAll(/(?:^| )(\] )?use ([^;]+) ;/gu)) {
    const path = match[2]?.split(" ") ?? [];
    if (path.includes("*")) return false;
    if (path.includes(root) && path[0] !== root) return false;
    if (!path.includes(trait)) continue;
    if (match[1] || path[0] !== root) return false;
    count++;
  }
  return count === 1;
}

/** @param {Tokens} tokens @param {number} start */
function body(tokens, start) {
  const open = tokens.findIndex((t, i) => i >= start && t.value === "{");
  if (open < 0) return "";
  let depth = 1;
  for (let i = open + 1; i < tokens.length; i++) {
    if (tokens[i]?.value === "{") depth++;
    if (tokens[i]?.value === "}" && !--depth) return tokens.slice(open + 1, i).map(t => t.value).join(" ");
  }
  return "";
}

/** @param {Tokens} tokens @param {string} source @param {string} name @param {number} i */
function middleware(tokens, source, name, i) {
  const fields = body(tokens, i);
  if (!/(?:^|, )inner : S(?: ,|$)/u.test(fields) || /\bpub\b|#|!/u.test(fields)) return false;
  if (!source.includes("use tower : : { Layer , Service } ;") || !directImport(source, "tower", "Service")) return false;
  if (!directImport(source, "tower", "Layer")) return false;
  let layer = false;
  let service = false;
  for (const [j, token] of tokens.entries()) {
    if (token.value !== "impl") continue;
    const header = tokens.slice(j, j + 32).map(t => t.value).join(" ");
    if (/^impl < S(?: : Clone)? > Layer < S > for \w+ (?:where|\{)/u.test(header)) {
      const implementation = body(tokens, j);
      layer ||= implementation.includes("type Service = " + name + " < S > ;") &&
        implementation.includes("fn layer ( & self , inner : S ) - > Self : : Service");
    }
    if (!header.startsWith("impl < S > Service < Request < ") ||
        !header.includes("> > for " + name + " < S > where S : Service < Request < ")) continue;
    const implementation = body(tokens, j);
    service ||= ["fn poll_ready ( & mut self", "fn call ( & mut self", "type Response =", "type Future =", "type Error ="]
      .every(part => implementation.includes(part));
  }
  return layer && service;
}

/** @param {string} source @param {string} name */
function healthAdapter(source, name) {
  return directImport(source, "tonic_health", "Health") &&
    source.includes("use tonic_health : : pb : : health_server : : Health ;") &&
    source.includes("struct " + name + " { inner : Arc < HealthService > , }") &&
    source.includes("impl Health for " + name + " { async fn check (") &&
    source.includes("self . inner . check ( request ) . await") &&
    source.includes("self . inner . watch ( request ) . await");
}

// A service-name descriptor contains no service implementation. Recognize
// only the immutable metadata shape, its constructor and its accessor.
/** @param {string} source @param {string} name */
function descriptor(source, name) {
  return source.includes("struct " + name + " { service_name : & ' static str , } impl " + name +
    " { pub const fn new ( service_name : & ' static str ) - > Self { Self { service_name } } " +
    "pub const fn service_name ( self ) - > & ' static str { self . service_name } }");
}

// This decides only whether the suffix suggests a duplicate service.
// Schema names, record shapes, exported APIs and codecs are checked separately.
/** @param {Tokens} tokens @param {number} index @param {Dependencies} dependencies */
export function serviceImplementation(tokens, index, dependencies) {
  const name = tokens[index + 1]?.value;
  if (!name) return false;
  const source = tokens.map(t => t.value).join(" ");
  if (/\b(?:macro_rules|macro|include|Deserialize|Serialize)\b|\bmod \w+ \{/u.test(source)) return false;
  if (descriptor(source, name)) return true;
  if (tokens[index + 2]?.value === "<") return dependencies.registry("tower") && middleware(tokens, source, name, index);
  if (source.includes("impl Health for " + name + " ")) {
    return dependencies.registry("tonic-health") && healthAdapter(source, name);
  }
  for (const match of source.matchAll(/\bimpl (\w+Service) for (\w+) \{/gu)) {
    const trait = match[1];
    if (!trait || match[2] !== name) continue;
    for (const binding of source.matchAll(/\buse (\w+) : : generated : : (?:\{ )?connect : : ([^;]+) ;/gu)) {
      const crate = binding[1];
      if (crate && binding[2]?.split(" ").includes(trait) && directImport(source, crate, trait) &&
          dependencies.generated(crate, trait)) return true;
    }
  }
  return false;
}

/** @param {Tokens} tokens @param {number} i */
function formatterComma(tokens, i) {
  return tokens[i + 1]?.value === ">" || (tokens[i - 1]?.value === "self" && tokens[i + 1]?.value === ")");
}

// Compare only a complete, static output item. The formatter may wrap a
// parameter list or a generic return type with a trailing comma. Tuple
// punctuation in the body or types must retain its original meaning.
/** @param {Tokens} tokens @param {number} start @param {number} limit */
function serializerTrait(tokens, start, limit) {
  if (tokens[start + 4]?.value !== "trait") return;
  let depth = 0;
  const sites = [];
  const shape = [];
  for (let i = start; i < limit && i - start < 512; i++) {
    const value = tokens[i]?.value;
    if (!value || ["#", "!", "<literal>"].includes(value)) return;
    if (value === "{") depth++;
    if (value === "Serialize" || value === "serde_json") sites.push(i);
    if (value === "," && formatterComma(tokens, i)) continue;
    shape.push(value);
    if (value === "}" && --depth === 0) break;
  }
  const identity = shape.join(" ");
  if (depth || sites.length !== 2 ||
      !/^pub \( super \) trait \w+ : sealed : : \w+ \+ : : buffa : : Message \+ : : serde : : Serialize \{/u.test(identity) ||
      !/ : : serde_json : : to_writer_pretty \( & mut \* \w+ , self \)/u.test(identity) ||
      !identity.includes(" : : zeroize : : Zeroizing < ")) return;
  return { identity, sites };
}

/** @param {Tokens} tokens @param {Set<string>} serializers */
export function indexGeneratedSerializers(tokens, serializers) {
  for (const [i, token] of tokens.entries()) {
    if (token.value !== "pub") continue;
    const output = serializerTrait(tokens, i, tokens.length);
    if (output) serializers.add(output.identity);
  }
}

// Only balanced quote! input in a reviewed generator represents output.
// A serializer must also appear in the independently regenerated inventory.
// Inspections of the generator's own exports and executable calls continue.
/** @param {Tokens} tokens @param {Set<number>} bindings @param {ReadonlySet<string>} serializers */
export function bindQuotedOutput(tokens, bindings, serializers) {
  const source = tokens.map(t => t.value).join(" ");
  if (!directImport(source, "quote", "quote") || /\bmacro_(?:rules|use|export)\b/u.test(source) ||
      !/(?:^| )use quote : : (?:quote|\{ format_ident , quote \}) ;/u.test(source)) return;
  // Rust permits all three delimiter pairs for a macro invocation. Require
  // a complete token tree so a malformed quote cannot absorb a real export.
  const groups = rustTokenGroups(tokens);
  if (!groups) return;
  const codecs = new Set();
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i]?.value !== "quote" || tokens[i - 1]?.value === ":" ||
        tokens[i + 1]?.value !== "!") continue;
    const end = groups.get(i + 2);
    if (end === undefined) continue;
    for (let site = i + 3; site < end; site++) {
      if (tokens[site]?.value !== "pub") continue;
      bindings.add(site);
      const item = serializers.size && serializerTrait(tokens, site, end);
      if (item && serializers.has(item.identity)) for (const index of item.sites) codecs.add(index);
    }
    i = end;
  }
  return codecs;
}

// Runtime import resolution needs to see anything that can introduce a new
// binding. Only a single verified, direct include of passive SDK declarations
// can be transparent to this check. Preserve every original token offset.
/** @param {string} path @param {Tokens} tokens @param {ReadonlySet<string>} outputs
 * @param {(path:string) => string} readText */
export function runtimeScope(path, tokens, outputs, readText) {
  const i = tokens.findIndex(t => t.value === "include");
  if (i < 0 || tokens.slice(i + 1, i + 6).map(t => t.value).join("") !== "!(<literal>);" ||
      ![undefined, ";", "}"].includes(tokens[i - 1]?.value)) return tokens;
  const literal = tokens[i + 3]?.literal;
  if (!literal || !/^[\w./-]+\.rs$/u.test(literal) || posix.isAbsolute(literal)) return tokens;
  const target = posix.join(posix.dirname(path), literal);
  if (!outputs.has(target) || target === path) return tokens;
  let depth = 0;
  for (let j = 0; j < i; j++) {
    const value = tokens[j]?.value;
    if (["{", "(", "["].includes(value ?? "")) depth++;
    if (["}", ")", "]"].includes(value ?? "")) depth--;
  }
  if (depth !== 0 || !passiveDeclarations(readText(target))) return tokens;
  return tokens.map((t, index) => index === i ? { ...t, value: "" } : t);
}

// A reproduced output could still alias a dependency or generate competing
// implementations. Accept only data items and checked function pointers.
/** @param {string} source */
function passiveDeclarations(source) {
  if (Buffer.byteLength(source) > MAX_SOURCE_BYTES) return false;
  let valid = true;
  const tokens = tokenize(source, "rs", () => { valid = false; });
  if (!valid || !tokens.length) return false;
  for (const [i, token] of tokens.entries()) {
    const value = token.value;
    if (/^(?:as|use|mod|extern|trait|impl|union|macro|macro_rules|include|static|unsafe|!)$/u.test(value)) return false;
    if (value === "fn" && tokens[i + 1]?.value !== "(") return false;
    if (value === "const" && tokens[i + 1]?.value !== "_") return false;
    if (["type", "enum", "struct"].includes(value) && !passiveName(tokens[i + 1]?.value)) return false;
    if (value === "#" && !passiveAttribute(tokens, i)) return false;
  }
  return true;
}

/** @param {string | undefined} name */
function passiveName(name) {
  return !!name && /^[A-Z]\w*$/u.test(name) && !/(?:Service|^(?:Health|Layer|Mutex|RwLock))$/u.test(name);
}

/** @param {Tokens} tokens @param {number} i */
function passiveAttribute(tokens, i) {
  const attribute = tokens.slice(i, i + 32).map(t => t.value).join(" ");
  if (attribute.startsWith("# [ error ( <literal> ) ]")) return true;
  const derive = /^# \[ derive \( ([\w :,]+) \) \]/u.exec(attribute);
  return !!derive?.[1]?.split(" , ").every(name =>
    ["Clone", "Copy", "Debug", "Default", "Eq", "PartialEq", "thiserror : : Error"].includes(name));
}
