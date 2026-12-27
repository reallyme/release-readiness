// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { posix } from "node:path";
import { MAX_SOURCE_BYTES } from "./protobuf-lex.mjs";
import { testIndices } from "./rust-visibility.mjs";
import { nativeInventory } from "./rust-native-evidence.mjs";
import { rustTokenGroups, rustTokens } from "./rust-native-declarations.mjs";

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

// Resolve a literal response filename against the verified inventory only.
// Different output directories can contain the same basename.
/** @param {ReadonlySet<string>} files @param {string | undefined} name */
function uniqueOutput(files, name) {
  if (!name || !/^[\w.-]+$/u.test(name)) return;
  const paths = [...files].filter(path => posix.basename(path) === name);
  if (paths.length === 1) return paths[0];
}

// A quoted record is source text for the compiler plugin's output. Require
// the same struct and ordered public fields in the reproduced file. A single
// interpolated type identifier may resolve to a concrete type identifier.
/** @param {Tokens} tokens @param {number} start */
function recordFields(tokens, start) {
  if (tokens[start]?.value !== "pub" || tokens[start + 1]?.value !== "struct" ||
      tokens[start + 3]?.value !== "{") return;
  const fields = [];
  let i = start + 4;
  while (tokens[i]?.value === "pub") {
    if (tokens[i + 2]?.value !== ":") return;
    const name = tokens[i + 1]?.value;
    i += 3;
    const interpolated = tokens[i]?.value === "#";
    if (interpolated) i++;
    const type = tokens[i++]?.value;
    if (!name || !type || !/^[A-Za-z_]\w*$/u.test(type)) return;
    fields.push({ name, type, interpolated });
    if (tokens[i]?.value !== ",") break;
    i++;
  }
  if (fields.length && tokens[i]?.value === "}") return fields;
}

/** @param {Tokens} tokens @param {number} start @param {Tokens} output */
function matchesRecord(tokens, start, output) {
  const fields = recordFields(tokens, start);
  if (!fields) return false;
  const name = tokens[start + 2]?.value;
  const candidates = output.flatMap((t, i) => t.value === "struct" && output[i + 1]?.value === name ? [i - 1] : []);
  if (candidates.length !== 1) return false;
  const actual = recordFields(output, candidates[0] ?? -1);
  return actual?.length === fields.length && fields.every((f, i) => f.name === actual[i]?.name &&
    !actual[i]?.interpolated && (f.interpolated || f.type === actual[i]?.type));
}

/** @param {Tokens} tokens @param {number} start @param {ReadonlySet<string>} files
 * @param {(path:string)=>string} readText */
function quotedFile(tokens, start, files, readText) {
  // output("file.rs", &[SCHEMA], quote! { ... })
  if (start < 9 || tokens.slice(start - 9, start).map(t => t.value).join(" ") !==
      "output ( <literal> , & [ " + tokens[start - 3]?.value + " ] ,") return;
  const path = uniqueOutput(files, tokens[start - 7]?.literal);
  if (!path?.endsWith(".rs")) return;
  const source = readText(path);
  if (Buffer.byteLength(source) <= MAX_SOURCE_BYTES) return rustTokens(source);
}

// The serialized value is compiler evidence, never an application payload.
// Require the two private records, the versioned initializer, and the entire
// value flow from the single serializer to the returned plugin response.
const inventoryTypes = rustTokens(`
  #[derive(Serialize)]
  struct Inventory { items: Vec<Consumer>, root: &'static str, schema: String, version: u8, }
  #[derive(Serialize)]
  struct Consumer { declaration: String, guard: &'static str, probe: String, source: String, }
`);
const writerTemplate = String.raw`
  let proof = Inventory {
    items, root: "ROOT", schema: format!("contract/proto/{SOURCE}"), version: 1,
  };
  let mut content = serde_json::to_string_pretty(&proof).map_err(|_| INVALID)?;
  content.push('\n');
  Ok(File { name: Some("OUTPUT".into()), content: Some(content), ..Default::default() })
  }
`;
const inventoryWriter = rustTokens(writerTemplate);

/** @param {Tokens} tokens @param {Tokens} pattern @param {number} start */
function matchesTokens(tokens, pattern, start) {
  return start >= 0 && pattern.length > 0 && pattern.every((p, i) => {
    const token = tokens[start + i];
    return token?.value === p.value && token.quote === p.quote &&
      (p.literal === "ROOT" || p.literal === "OUTPUT" || p.literal === token.literal);
  });
}

const emitter = rustTokens("fn emit(request: &CodeGeneratorRequest) -> Result<File, GeneratorError> {");

/** @param {Tokens} tokens @param {number} start @param {ReadonlySet<string>} files
 * @param {(path:string)=>string} readText */
function inventoryDestination(tokens, start, files, readText) {
  const filename = tokens[start + inventoryWriter.findIndex(t => t.literal === "OUTPUT")]?.literal;
  const path = uniqueOutput(files, filename);
  if (!path?.endsWith(".native-api.json")) return false;
  const inventory = nativeInventory(readText(path));
  const root = tokens[start + inventoryWriter.findIndex(t => t.literal === "ROOT")]?.literal;
  const schema = tokens.findIndex(t => t.value === "SOURCE");
  return !!inventory && inventory.root === root && schema > 0 &&
    tokens.slice(schema - 1, schema + 6).map(t => t.value).join(" ") === "const SOURCE : & str = <literal>" &&
    inventory.schema === "contract/proto/" + tokens[schema + 5]?.literal;
}

/** @param {Tokens} tokens @param {number} start */
function pluginResponse(tokens, start) {
  if (!matchesTokens(tokens, inventoryWriter, start)) return false;
  const end = start + inventoryWriter.length;
  const fn = tokens.findIndex((t, i) => t.value === "fn" && tokens[i + 1]?.value === "emit");
  if (!matchesTokens(tokens, emitter, fn) || rustTokenGroups(tokens)?.get(fn + emitter.length - 1) !== end - 1) return false;
  return !tokens.some((t, i) => (i < start || i >= end) &&
    (t.value === "proof" || t.value === "content" || t.value === "serde_json"));
}

const groupedEmitter = rustTokens("fn emit(request: &CodeGeneratorRequest) -> Result<[File; 2], GeneratorError> {");
const armPrefix = rustTokens("Surface::Variant => (");
/** @typedef {{path:string, inputs:ReadonlySet<string>, readText:(path:string)=>string}} Generator */
const sharedHeader = rustTokens(`
  fn inventory(surface: Surface, items: Vec<Consumer>) -> Result<File, GeneratorError> {
    let (name, root, source) = match surface {
`);
const sharedWriter = rustTokens(writerTemplate.replace('root: "ROOT"', 'root')
  .replace('{SOURCE}', '{source}').replace('Some("OUTPUT".into())', 'Some(name.into())'));

/** @param {Tokens} tokens @param {string} module @param {Generator} generator */
function reviewedModule(tokens, module, generator) {
  const sites = tokens.flatMap((t, i) => t.value === "mod" && tokens[i + 1]?.value === module ? [i] : []);
  if (sites.length !== 1) return;
  const index = sites[0] ?? -1;
  const attribute = tokens.slice(0, index).findLastIndex(t => t.value === "#");
  const file = tokens[attribute + 4]?.literal;
  if (attribute < 0 || !file || !/^[a-zA-Z_]\w*\.rs$/u.test(file)) return;
  const declaration = rustTokens(`#[path = "${file}"] pub(super) mod ${module};`);
  if (!matchesTokens(tokens, declaration, attribute)) return;
  const path = posix.join(posix.dirname(generator.path), file);
  if (generator.inputs.has(path)) return rustTokens(generator.readText(path));
}

/** @param {Tokens} owner @param {string} variant */
function projectionSource(owner, variant) {
  // Require the terminal call of a descriptor emitter. Quoted Rust or a
  // separate helper mentioning the variant cannot establish its origin.
  const fn = owner.findIndex((t, i) => t.value === "fn" && owner[i + 1]?.value === "emit");
  const single = matchesTokens(owner, emitter, fn);
  const header = single ? emitter : groupedEmitter;
  if (!matchesTokens(owner, header, fn)) return;
  const groups = rustTokenGroups(owner);
  if (!groups) return;
  for (const [start, end] of groups) if (start < fn && end > fn) return;
  const close = groups.get(fn + header.length - 1);
  const tail = single ? "}" : "?])}";
  const caller = rustTokens(`inventory(Surface::${variant}, items)${tail}`);
  if (!close || !matchesTokens(owner, caller, close + 1 - caller.length)) return;
  const count = owner.filter((t, i) => t.value === "inventory" && owner[i + 1]?.value === "(" &&
    owner[i - 1]?.value !== "fn").length;
  if (count !== 1) return;
  const sources = owner.flatMap((t, i) => t.value === "const" && owner[i + 1]?.value === "SOURCE" ? [i] : []);
  const index = sources[0] ?? -1;
  if (sources.length !== 1 || !matchesTokens(owner, rustTokens('const SOURCE: &str = "OUTPUT";'), index)) return;
  return owner.slice(index).find(t => t.literal !== undefined)?.literal;
}

// The same private writer may serve several crate roots. Each match arm
// must bind a filename, a root and its reviewed schema as one unit.
/** @param {Tokens} tokens @param {Tokens} arm @param {Generator} generator @param {ReadonlySet<string>} files */
function destinationArm(tokens, arm, generator, files) {
  const [variant, module] = arm.filter(t => /^[A-Za-z_]\w*$/u.test(t.value)).slice(1).map(t => t.value);
  const [filename, root] = arm.filter(t => t.literal !== undefined).map(t => t.literal);
  const file = uniqueOutput(files, filename);
  if (!variant || !module || !file?.endsWith(".native-api.json") || !root) return;
  const local = module === "SOURCE";
  const ref = local ? "SOURCE" : module + "::SOURCE";
  const comma = arm.at(-2)?.value === "," ? "," : "";
  const form = rustTokens(`Surface::${variant} => ("OUTPUT", "ROOT", ${ref}${comma})`);
  if (arm.length !== form.length || !matchesTokens(arm, form, 0)) return;
  const owner = local ? tokens : reviewedModule(tokens, module, generator);
  const source = owner && projectionSource(owner, variant);
  const receipt = nativeInventory(generator.readText(file));
  if (source && receipt?.root === root && receipt.schema === "contract/proto/" + source) return { variant, file };
}

/** @param {Tokens} tokens @param {number} serializer @param {ReadonlySet<string>} files @param {Generator} generator */
function sharedDestinations(tokens, serializer, files, generator) {
  const start = serializer - sharedWriter.findIndex(t => t.value === "serde_json");
  if (!matchesTokens(tokens, sharedWriter, start)) return false;
  const fn = tokens.findIndex((t, i) => t.value === "fn" && tokens[i + 1]?.value === "inventory");
  if (!matchesTokens(tokens, sharedHeader, fn)) return false;
  const groups = rustTokenGroups(tokens);
  const end = start + sharedWriter.length;
  const match = fn + sharedHeader.length - 1;
  if (!groups || groups.get(match) !== start - 2 || tokens[start - 1]?.value !== ";" ||
      groups.get(fn + sharedHeader.findIndex(t => t.value === "{")) !== end - 1) return false;
  if (tokens.some((t, j) => (j < start || j >= end) &&
      ["proof", "content", "serde_json"].includes(t.value))) return false;
  const variants = new Set();
  const outputs = new Set();
  let i = match + 1;
  while (i < start - 2) {
    const close = groups.get(i + armPrefix.length - 1);
    if (!close || close >= start - 2 || tokens[close + 1]?.value !== ",") return false;
    const arm = destinationArm(tokens, tokens.slice(i, close + 1), generator, files);
    if (!arm || variants.has(arm.variant) || outputs.has(arm.file)) return false;
    variants.add(arm.variant);
    outputs.add(arm.file);
    i = close + 2;
  }
  const surface = rustTokens(`enum Surface { ${[...variants].join(",")}, }`);
  return variants.size > 0 && i === start - 2 && matchesTokens(tokens, surface, fn - surface.length) &&
    tokens[fn - surface.length - 1]?.value !== "pub";
}

/** @param {Tokens} tokens @param {ReadonlySet<string>} files @param {Generator} generator */
function inventorySites(tokens, files, generator) {
  const source = tokens.map(t => t.value).join(" ");
  if (!directImport(source, "serde", "Serialize") || !directImport(source, "buffa_codegen", "File") ||
      /\bmacro_(?:rules|use|export)\b/u.test(source)) return;
  const imported = tokens.findIndex(t => t.value === "Serialize");
  if (tokens.slice(imported - 4, imported + 2).map(t => t.value).join(" ") !== "use serde : : Serialize ;") return;
  const first = tokens.findIndex((t, i) => i > imported && t.value === "Serialize") - 4;
  if (tokens[first - 1]?.value === "]" || !matchesTokens(tokens, inventoryTypes, first)) return;
  const serializer = tokens.findIndex(t => t.value === "serde_json");
  const write = serializer - inventoryWriter.findIndex(t => t.value === "serde_json");
  if (!(pluginResponse(tokens, write) && inventoryDestination(tokens, write, files, generator.readText)) &&
      !sharedDestinations(tokens, serializer, files, generator)) return;
  const derives = inventoryTypes.flatMap((t, i) => t.value === "Serialize" ? [first + i] : []);
  const sites = new Set([imported, serializer, ...derives]);
  if (tokens.some((t, i) => t.value === "Serialize" && !sites.has(i))) return;
  return sites;
}

/** @param {Tokens} tokens @param {Set<number>} bindings @param {ReadonlySet<string>} serializers
 * @param {(name:string)=>boolean} registry @param {ReadonlySet<string>} files @param {Generator} generator */
export function bindGeneratorOutput(tokens, bindings, serializers, registry, files, generator) {
  const records = new Set();
  const codecs = new Set();
  if (registry("quote")) bindQuotedOutput(tokens, bindings, serializers, records, codecs, files, generator.readText);
  if (registry("serde") && registry("serde_json")) {
    for (const index of inventorySites(tokens, files, generator) ?? []) codecs.add(index);
  }
  return { records, codecs };
}

// Only balanced quote! input in a reviewed generator represents output.
// A serializer must also appear in the independently regenerated inventory.
// Inspections of the generator's own exports and executable calls continue.
/** @param {Tokens} tokens @param {Set<number>} bindings @param {ReadonlySet<string>} serializers
 * @param {Set<number>} records @param {Set<number>} codecs
 * @param {ReadonlySet<string>} files @param {(path:string)=>string} readText */
function bindQuotedOutput(tokens, bindings, serializers, records, codecs, files, readText) {
  // Imports in a test module cannot shadow a parent emitter. Its own
  // invocations must never inherit the verified production macro binding.
  const tests = testIndices(tokens);
  const source = tokens.map((t, i) => tests.has(i) ? "" : t.value).join(" ");
  if (!directImport(source, "quote", "quote") || tokens.some(t => /^macro_(?:rules|use|export)$/u.test(t.value)) ||
      !/(?:^| )use quote : : (?:quote|\{ format_ident , quote \}) ;/u.test(source)) return;
  // Rust permits all three delimiter pairs for a macro invocation. Require
  // a complete token tree so a malformed quote cannot absorb a real export.
  const groups = rustTokenGroups(tokens);
  if (!groups) return;
  for (let i = 0; i < tokens.length; i++) {
    if (tests.has(i) || tokens[i]?.value !== "quote" || tokens[i - 1]?.value === ":" ||
        tokens[i + 1]?.value !== "!") continue;
    const end = groups.get(i + 2);
    if (end === undefined) continue;
    const output = quotedFile(tokens, i, files, readText);
    for (let site = i + 3; site < end; site++) {
      if (tokens[site]?.value !== "pub") continue;
      bindings.add(site);
      if (output && matchesRecord(tokens, site, output)) records.add(site + 1);
      const item = serializers.size && serializerTrait(tokens, site, end);
      if (item && serializers.has(item.identity)) for (const index of item.sites) codecs.add(index);
    }
    i = end;
  }
}

// Prove the inclusion site and destination here. Each caller still has to
// establish that the output cannot shadow the particular bindings it uses.
/** @param {string} path @param {Tokens} tokens @param {ReadonlySet<string>} outputs
 * @param {(path:string) => string} readText */
export function verifiedInclusion(path, tokens, outputs, readText) {
  const i = tokens.findIndex(t => t.value === "include");
  if (i < 0 || tokens.slice(i + 1, i + 6).map(t => t.value).join("") !== "!(<literal>);" ||
      ![undefined, ";", "}"].includes(tokens[i - 1]?.value)) return;
  const literal = tokens[i + 3]?.literal;
  if (!literal || !/^[\w./-]+\.rs$/u.test(literal) || posix.isAbsolute(literal)) return;
  const target = posix.join(posix.dirname(path), literal);
  if (!outputs.has(target) || target === path) return;
  let depth = 0;
  for (let j = 0; j < i; j++) {
    const value = tokens[j]?.value;
    if (["{", "(", "["].includes(value ?? "")) depth++;
    if (["}", ")", "]"].includes(value ?? "")) depth--;
  }
  if (depth !== 0) return;
  const source = readText(target);
  if (Buffer.byteLength(source) > MAX_SOURCE_BYTES) return;
  const output = rustTokens(source);
  if (output.length && rustTokenGroups(output)) return { index: i, output };
}

/** @param {string} path @param {Tokens} tokens @param {ReadonlySet<string>} outputs
 * @param {(path:string) => string} readText */
export function runtimeScope(path, tokens, outputs, readText) {
  const site = verifiedInclusion(path, tokens, outputs, readText);
  if (!site || !passiveDeclarations(site.output)) return tokens;
  return tokens.map((t, index) => index === site.index ? { ...t, value: "" } : t);
}

// A reproduced output could still alias a dependency or generate competing
// implementations. Accept only data items and checked function pointers.
/** @param {Tokens} tokens */
function passiveDeclarations(tokens) {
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

/** @param {string} path */
export function sourceDirectory(path) {
  const src = path.lastIndexOf("src/");
  if (src < 0 || src && path[src - 1] !== "/") return;
  return posix.dirname(path.slice(0, src + 3));
}
