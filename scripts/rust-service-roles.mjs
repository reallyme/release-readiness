// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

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

// In a reviewed generator, a direct quote! invocation constructs tokens.
// Only visibility tokens inside its balanced input belong to the emitted
// source. The generator's own exports and codec checks are independent.
/** @param {Tokens} tokens @param {Set<number>} bindings */
export function bindQuotedVisibility(tokens, bindings) {
  const source = tokens.map(t => t.value).join(" ");
  if (!directImport(source, "quote", "quote") || /\bmacro_(?:rules|use|export)\b/u.test(source) ||
      !/(?:^| )use quote : : (?:quote|\{ format_ident , quote \}) ;/u.test(source)) return;
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i]?.value !== "quote" || tokens[i - 1]?.value === ":" ||
        tokens[i + 1]?.value !== "!" || tokens[i + 2]?.value !== "{") continue;
    let depth = 1;
    const sites = [];
    for (i += 3; i < tokens.length; i++) {
      const value = tokens[i]?.value;
      if (value === "{") depth++;
      if (value === "}" && !--depth) break;
      if (value === "pub") sites.push(i);
    }
    if (!depth) for (const site of sites) bindings.add(site);
  }
}
