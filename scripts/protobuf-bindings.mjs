// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { posix } from "node:path";

const identifier = /^[A-Za-z_][A-Za-z_0-9]*$/u;
const constant = /^[A-Z][A-Z0-9_]*$/u;
const integer = /^(?:u|i)(?:8|16|32|64|128|size)$/u;
const swiftScalar = /^(?:U?Int(?:8|16|32|64)?|Float|Double|Void)$/u;
const swiftIntScalar = /^U?Int(?:8|16|32|64)?$/u;
const kotlinIntScalar = /^(?:U?Byte|U?Short|U?Int|U?Long)$/u;

// Compare two Swift declarations in the same language. A C spelling alone
// cannot establish pointer optionality, ownership or the Swift calling convention.
function swiftDeclaration(tokens, start) {
  const at = (i) => tokens[i]?.value;
  const symbol = tokens[start + 3];
  if (at(start) !== "@" || at(start + 1) !== "_silgen_name" || at(start + 2) !== "(" ||
      symbol?.quote !== '"' || !identifier.test(symbol.literal) || at(start + 4) !== ")") return;
  let i = start + 5;
  if (["private", "fileprivate", "internal"].includes(at(i))) i++;
  if (at(i++) !== "func" || !identifier.test(at(i) ?? "") || at(i + 1) !== "(") return;
  const name = at(i);
  i += 2;
  const type = () => {
    const base = at(i++);
    if (swiftScalar.test(base ?? "")) return base;
    let result = base;
    if (["UnsafePointer", "UnsafeMutablePointer"].includes(base)) {
      if (at(i++) !== "<" || !swiftScalar.test(at(i) ?? "") || at(i + 1) !== ">") return;
      result += "<" + at(i) + ">";
      i += 2;
    } else if (!["UnsafeRawPointer", "UnsafeMutableRawPointer", "OpaquePointer"].includes(base)) return;
    if (at(i) === "?") {
      result += "?";
      i++;
    }
    return result;
  };
  const parameters = [];
  while (at(i) !== ")") {
    if (at(i++) !== "_") return;
    if (identifier.test(at(i) ?? "")) i++;
    if (at(i++) !== ":") return;
    const parameter = type();
    if (!parameter || parameter === "Void") return;
    parameters.push(parameter);
    if (at(i) === ")") break;
    if (at(i++) !== ",") return;
  }
  i++;
  if (at(i++) !== "-" || at(i++) !== ">") return;
  const result = type();
  if (!result || (i < tokens.length && at(i) !== ";" &&
      (tokens[i].line === tokens[i - 1].line || !["@", "#", "import", "func", "private", "internal", "fileprivate"].includes(at(i))))) return;
  return { symbol: symbol.literal, signature: JSON.stringify([name, parameters, result]) };
}

function swiftDeclarations(tokens, generated, visit) {
  // Conditional output cannot establish a binding for another build.
  const conditional = generated && tokens.some(({ value }) => value === "#");
  let depth = 0;
  for (let i = 0; i < tokens.length; i++) {
    const value = tokens[i].value;
    if (value === "@" && tokens[i + 1]?.value === "_silgen_name") {
      const declaration = !conditional && depth === 0 && swiftDeclaration(tokens, i);
      if (declaration) visit(i + 1, declaration);
      else if (generated && tokens[i + 3]?.literal) {
        // A second, unsupported declaration must not leave a usable match.
        visit(i + 1, { symbol: tokens[i + 3].literal, signature: undefined });
      }
    }
    if (["(", "[", "{"].includes(value)) depth++;
    if ([")", "]", "}"].includes(value)) depth--;
  }
}

// Read only tracked manifests, without fetching dependencies or running a
// consumer build. A crate name or matching filename alone is not provenance.
function cargoManifests(files, readText) {
  const paths = [...files].filter((path) => /(?:^|\/)Cargo\.toml$/u.test(path));
  const manifests = new Map();
  if (!paths.length) return manifests;
  const result = spawnSync("python3", ["-I", "-c",
    "import json,sys,tomllib; json.dump([tomllib.loads(s) for s in json.load(sys.stdin)],sys.stdout,default=str)"],
  { input: JSON.stringify(paths.map((path) => readText(path))), encoding: "utf8", timeout: 10000, maxBuffer: 8 * 1024 * 1024 });
  if (result.error || result.status !== 0) return manifests;
  try {
    const data = JSON.parse(result.stdout);
    if (Array.isArray(data) && data.length === paths.length) {
      paths.forEach((path, i) => manifests.set(posix.dirname(path), data[i]));
    }
  } catch {
    // Unreadable metadata never grants permission for an external constant.
    return manifests;
  }
  return manifests;
}

function dependencyRoot(manifests, directory, name) {
  const owner = manifests.get(directory);
  if (!owner?.package || (owner.lib?.path && owner.lib.path !== "src/lib.rs")) return;
  let dependency = owner.dependencies?.[name];
  if (dependency?.optional) return;
  if (dependency?.workspace === true) {
    while (!manifests.get(directory)?.workspace) {
      if (directory === ".") return;
      directory = posix.dirname(directory);
    }
    dependency = manifests.get(directory).workspace.dependencies?.[name];
  }
  if (typeof dependency?.path !== "string" || posix.isAbsolute(dependency.path) ||
      dependency.git || dependency.registry || dependency.optional) return;
  const root = posix.join(directory, dependency.path).replace(/\/$/u, "") || ".";
  const target = manifests.get(root);
  if (target?.package?.name !== (dependency.package ?? name) ||
      target?.lib?.path && target.lib.path !== "src/lib.rs") return;
  return root;
}

// Limit forwarded constants to a single qualified path with no conversion,
// arithmetic, fallback, or new name. The declaration must end at the semicolon.
function forward(tokens, start) {
  const at = (i) => tokens[i]?.value;
  const name = at(start + 2);
  const type = at(start + 4);
  if (at(start + 1) !== "const" || !constant.test(name ?? "") || at(start + 3) !== ":" ||
      !integer.test(type ?? "") || at(start + 5) !== "=") return;
  let i = start + 6;
  const absolute = at(i) === ":" && at(i + 1) === ":";
  if (absolute) i += 2;
  const parts = [];
  while (identifier.test(at(i) ?? "") && at(i + 1) === ":" && at(i + 2) === ":") {
    if (parts.length >= 32) return;
    parts.push(at(i));
    i += 3;
  }
  if (parts.length && at(i) === name && at(i + 1) === ";") return { parts, name, type, absolute };
}

// Only unconditional module items can provide evidence. Ignore nested
// functions, macros, implementations and tests while following module paths.
function moduleItems(tokens, start, end) {
  const items = new Map();
  const includes = [];
  let depth = 0;
  for (let i = start; i < end; i++) {
    const at = (offset) => tokens[i + offset]?.value;
    const value = at(0);
    if (depth === 0 && value === "#" && at(1) === "!" && ["cfg", "cfg_attr"].includes(at(3))) return;
    if (depth === 0 && (i === start || [";", "}"].includes(at(-1)))) {
      if (value === "include" && at(1) === "!" && at(2) === "(" && tokens[i + 3]?.quote === '"' &&
          at(4) === ")" && at(5) === ";") includes.push(tokens[i + 3].literal);
      let path;
      if (value === "#" && at(1) === "[" && at(2) === "path" && at(3) === "=" &&
          tokens[i + 4]?.quote === '"' && at(5) === "]") {
        path = tokens[i + 4].literal;
        i += 6;
      }
      const visibility = at(0) === "pub" ? 1 : 0;
      const kind = at(visibility);
      const name = at(visibility + 1);
      if (kind === "mod" && at(visibility + 2) === ";") {
        items.set(name, items.has(name) ? null : { path, visibility });
      } else if (!path && kind === "mod" && at(visibility + 2) === "{") {
        const first = i + visibility + 3;
        let nesting = 1;
        i = first;
        while (i < end && nesting) {
          if (tokens[i].value === "{") nesting++;
          if (tokens[i].value === "}") nesting--;
          if (nesting) i++;
        }
        if (nesting) return;
        items.set(name, items.has(name) ? null : { first, end: i, visibility });
        continue;
      } else if (!path && visibility && kind === "const" && at(3) === ":" && at(5) === "=") {
        items.set(name, items.has(name) ? null : { type: at(4) });
      }
    }
    if (["(", "[", "{"].includes(value)) depth++;
    if ([")", "]", "}"].includes(value)) depth--;
  }
  return depth === 0 ? { items, includes } : undefined;
}

function rustResolver(files, readText, lex, outputs) {
  const cache = new Map();
  const sources = new Map();
  let manifests;
  function resolve(path, modules, name, type, external, first = 0, end, hops = 0) {
    if (hops > 32 || !files.has(path) || !path.endsWith(".rs")) return false;
    const key = JSON.stringify([path, first, end]);
    if (!cache.has(key)) {
      if (!sources.has(path)) sources.set(path, lex(path, readText(path), "rs"));
      const tokens = sources.get(path);
      cache.set(key, moduleItems(tokens, first, end ?? tokens.length));
    }
    const scope = cache.get(key);
    if (!scope) return false;
    const [module, ...rest] = modules;
    const item = scope.items.get(module ?? name);
    const directory = posix.dirname(path);
    if (!item && !scope.items.has(module ?? name) && scope.includes.length === 1) {
      const include = scope.includes[0];
      if (!/^[\w./-]+\.rs$/u.test(include) || posix.isAbsolute(include)) return false;
      const target = posix.join(directory, include);
      return outputs.has(target) && resolve(target, modules, name, type, external, 0, undefined, hops + 1);
    }
    if (!item) return false;
    if (!module) return outputs.has(path) && item.type === type;
    if (item.type || (external && !item.visibility)) return false;
    if (item.first !== undefined) return resolve(path, rest, name, type, external, item.first, item.end, hops + 1);
    if (first || item.path && (!/^[\w./-]+\.rs$/u.test(item.path) || posix.isAbsolute(item.path))) return false;
    const base = /(?:^|\/)(lib|mod)\.rs$/u.test(path) ? directory : path.slice(0, -3);
    const options = item.path ? [posix.join(directory, item.path)] :
      [posix.join(base, module + ".rs"), posix.join(base, module, "mod.rs")];
    const targets = options.filter((candidate) => files.has(candidate));
    return targets.length === 1 && resolve(targets[0], rest, name, type, external, 0, undefined, hops + 1);
  }
  return (path, tokens, bindings) => {
    if (!outputs.size) return;
    const src = path.lastIndexOf("src/");
    if (src < 0 || src && path[src - 1] !== "/") return;
    const directory = posix.dirname(path.slice(0, src + 3));
    const shadowed = new Set();
    let importing = false;
    // A local module or import can win resolution over a Cargo dependency.
    // Collect names before checking aliases so source order cannot affect it.
    for (let i = 0; i < tokens.length; i++) {
      const value = tokens[i].value;
      if (value === "use") importing = true;
      if (value === ";") importing = false;
      if ((importing && tokens[i + 1]?.value !== ":") ||
          ["mod", "as", "crate", "type", "struct", "enum", "trait"].includes(tokens[i - 1]?.value)) {
        shadowed.add(value);
      }
    }
    let depth = 0;
    for (let i = 0; i < tokens.length; i++) {
      const value = tokens[i].value;
      if (["(", "[", "{"].includes(value)) depth++;
      if ([")", "]", "}"].includes(value)) depth--;
      if (depth || value !== "pub" || tokens[i - 1]?.value === "]") continue;
      const alias = forward(tokens, i);
      if (!alias) continue;
      const [root, ...modules] = alias.parts;
      let target = directory;
      if (root !== "crate") {
        if (["self", "super"].includes(root)) continue;
        if (!alias.absolute && (shadowed.has(root) || shadowed.has("*"))) continue;
        manifests ??= cargoManifests(files, readText);
        target = dependencyRoot(manifests, directory, root);
        if (!target) continue;
      }
      if (resolve(posix.join(target, "src/lib.rs"), modules, alias.name, alias.type, root !== "crate")) bindings.add(i);
    }
  };
}

function indexSwiftConstants(tokens, constants) {
  // Conditional output cannot establish a constant for another build.
  if (tokens.some(({ value }) => value === "#")) return;
  const scopes = [];
  let pendingScope;
  let restricted = false;
  for (let i = 0; i < tokens.length; i++) {
    const value = tokens[i].value;
    if (["private", "fileprivate", "internal"].includes(value)) restricted = true;
    if (["enum", "struct", "class", "actor"].includes(value) && identifier.test(tokens[i + 1]?.value ?? "")) {
      pendingScope = restricted ? { kind: "private" } : { kind: "type", name: tokens[i + 1].value };
    }
    if (value === "func" || value === "init") pendingScope = { kind: "block" };
    if (value === "{") {
      scopes.push(pendingScope ?? { kind: "block" });
      pendingScope = undefined;
      restricted = false;
      continue;
    }
    if (value === "}") {
      scopes.pop();
      pendingScope = undefined;
      restricted = false;
      continue;
    }
    if (value === ";") {
      pendingScope = undefined;
      restricted = false;
      continue;
    }
    if (value === "public" && !scopes.some((s) => s.kind !== "type")) {
      let j = i + 1;
      if (tokens[j]?.value === "static") j++;
      if (tokens[j]?.value === "let" && identifier.test(tokens[j + 1]?.value ?? "") &&
          tokens[j + 2]?.value === ":" && swiftIntScalar.test(tokens[j + 3]?.value ?? "") &&
          tokens[j + 4]?.value === "=") {
        const name = tokens[j + 1].value;
        const type = tokens[j + 3].value;
        const owner = scopes.map((s) => s.name).join(".");
        const key = owner ? `${owner}.${name}` : name;
        constants.set(key, constants.has(key) ? undefined : type);
      }
    }
  }
}

function matchSwiftConstants(tokens, constants, allowed) {
  if (!constants.size) return;
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].value !== "public" || tokens[i - 1]?.value === ".") continue;
    let j = i + 1;
    if (tokens[j]?.value === "static") j++;
    if (tokens[j]?.value !== "let") continue;
    const name = tokens[j + 1]?.value;
    const type = tokens[j + 3]?.value;
    if (!identifier.test(name ?? "") || tokens[j + 2]?.value !== ":" ||
        !swiftIntScalar.test(type ?? "") || tokens[j + 4]?.value !== "=") continue;
    let k = j + 5;
    const parts = [];
    while (identifier.test(tokens[k]?.value ?? "") && tokens[k + 1]?.value === ".") {
      if (parts.length >= 16) break;
      parts.push(tokens[k].value);
      k += 2;
    }
    if (!parts.length || tokens[k]?.value !== name) continue;
    const next = tokens[k + 1];
    if (next && next.line === tokens[k].line && next.value !== ";" && next.value !== "}") continue;
    const fullKey = `${parts.join(".")}.${name}`;
    const shortKey = `${parts.at(-1)}.${name}`;
    const resolved = constants.has(fullKey) ? constants.get(fullKey) :
      (parts.length > 1 && constants.has(shortKey) ? constants.get(shortKey) : undefined);
    if (resolved === type) allowed.add(i);
  }
}

function indexKotlinConstants(tokens, constants) {
  const scopes = [];
  let pendingScope;
  let restricted = false;
  for (let i = 0; i < tokens.length; i++) {
    const value = tokens[i].value;
    if (["private", "internal", "protected"].includes(value)) restricted = true;
    if (["object", "class", "interface"].includes(value) && identifier.test(tokens[i + 1]?.value ?? "")) {
      pendingScope = restricted ? { kind: "private" } : { kind: "type", name: tokens[i + 1].value };
    } else if (value === "companion" && tokens[i + 1]?.value === "object") {
      pendingScope = restricted ? { kind: "private" } : { kind: "companion" };
    }
    if (value === "fun") pendingScope = { kind: "block" };
    if (value === "{") {
      scopes.push(pendingScope ?? { kind: "block" });
      pendingScope = undefined;
      restricted = false;
      continue;
    }
    if (value === "}") {
      scopes.pop();
      pendingScope = undefined;
      restricted = false;
      continue;
    }
    if (value === ";") {
      pendingScope = undefined;
      restricted = false;
      continue;
    }
    if (value === "val" && !restricted && !scopes.some((s) => s.kind === "block" || s.kind === "private")) {
      const name = tokens[i + 1]?.value;
      const type = tokens[i + 3]?.value;
      if (identifier.test(name ?? "") && tokens[i + 2]?.value === ":" &&
          kotlinIntScalar.test(type ?? "") && tokens[i + 4]?.value === "=") {
        const owner = scopes.filter((s) => s.kind === "type").map((s) => s.name).join(".");
        const key = owner ? `${owner}.${name}` : name;
        constants.set(key, constants.has(key) ? undefined : type);
      }
    }
    if (["val", "var", "fun", "class", "object", "interface"].includes(value)) restricted = false;
  }
}

function matchKotlinConstants(tokens, constants) {
  const allowed = new Set();
  if (!constants.size) return allowed;
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].value !== "val") continue;
    const name = tokens[i + 1]?.value;
    const type = tokens[i + 3]?.value;
    if (!identifier.test(name ?? "") || tokens[i + 2]?.value !== ":" ||
        !kotlinIntScalar.test(type ?? "") || tokens[i + 4]?.value !== "=") continue;
    let k = i + 5;
    const parts = [];
    while (identifier.test(tokens[k]?.value ?? "") && tokens[k + 1]?.value === ".") {
      if (parts.length >= 16) break;
      parts.push(tokens[k].value);
      k += 2;
    }
    if (!parts.length || tokens[k]?.value !== name) continue;
    const next = tokens[k + 1];
    if (next && next.line === tokens[k].line && next.value !== ";" && next.value !== "}") continue;
    const fullKey = `${parts.join(".")}.${name}`;
    const shortKey = `${parts.at(-1)}.${name}`;
    const resolved = constants.has(fullKey) ? constants.get(fullKey) :
      (parts.length > 1 && constants.has(shortKey) ? constants.get(shortKey) : undefined);
    if (resolved === type) allowed.add(i);
  }
  return allowed;
}

export function generatedBindings(files, readText, lex) {
  const outputs = new Set();
  const symbols = new Map();
  const swiftConsts = new Map();
  const kotlinConsts = new Map();
  return {
    constants: rustResolver(files, readText, lex, outputs),
    index(path, source) {
      if (path.endsWith(".rs")) outputs.add(path);
      if (path.endsWith(".swift")) {
        const tokens = lex(path, source, "swift");
        indexSwiftConstants(tokens, swiftConsts);
        if (source.includes("_silgen_name")) {
          swiftDeclarations(tokens, true, (_, { symbol, signature }) => {
            symbols.set(symbol, symbols.has(symbol) ? undefined : signature);
          });
        }
      }
      if (path.endsWith(".kt")) {
        indexKotlinConstants(lex(path, source, "kt"), kotlinConsts);
      }
    },
    swift(tokens) {
      const allowed = new Set();
      if (symbols.size) swiftDeclarations(tokens, false, (index, { symbol, signature }) => {
        if (symbols.get(symbol) === signature) allowed.add(index);
      });
      matchSwiftConstants(tokens, swiftConsts, allowed);
      return allowed;
    },
    kotlin(tokens) {
      return matchKotlinConstants(tokens, kotlinConsts);
    },
  };
}

// JOSE distributes schema projections beside their adapters. Validate the
// complete input set and every destination before trusting any projection.
// Hashes detect drift between builds. Only independent regeneration in the
// protobuf lane establishes that the listed bytes came from the generator.
export const projectionInventory = "gen/projections/jose.json";
const operationSchema = "crates/proto/proto/reallyme/jose/v1/jose.proto";
const projectionHeader = "// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited\n//\n" +
  "// SPDX-License-Identifier: MIT OR Apache-2.0\n\n" +
  "// Derived from the protobuf contract. Change the schema and regenerate.\n";
// Closed generator outputs that do not correspond one-to-one to a view.
// In particular, never admit a new Rust module by directory prefix.
const projectionRoots = [
  /^crates\/(?:ffi|wasm)\/src\/generated_contract\/abi\.rs$/u,
  /^crates\/jose\/src\/generated_contract\/(?:mod|policy_defaults(?:_tests)?)\.rs$/u,
  /^crates\/jose\/src\/(?:jwt\/(?:validate_header|unsigned)|jws\/parse_header|jwe\/validate_header)\.reader\.rs$/u,
  /^crates\/jose\/src\/(?:jwe\/(?:validate_ephemeral_key\.PublicEphemeralJwk|validate_header\.(?:PublicEpkJwk|RawCompactJweProtectedHeader)|encrypt\.SerializableCompactJweProtectedHeader)|jws\/encode_x509_protected_header\.X509ProtectedHeader|jwt\/(?:claims\/deserialize_audience\.AudienceWire|validate_header\.JwtHeader|unsigned\.UnsignedJwtHeader))\.rs$/u,
  /^crates\/jose\/src\/(?:map_failure|jws\/transport\/map_reason|jwk\/(?:usage|member_names|borrow_contract_members))\.rs$/u,
  /^crates\/proto\/src\/generated\/(?:package|contract_values)\.rs$/u,
  /^packages\/ts\/src\/(?:proto|proto\/contract-values|wasmModuleTypes|sdk-models|facade-shapes|contract-verification)\.ts$/u,
  /^packages\/swift\/Sources\/ReallyMeJOSE\/(?:Domain|Contract(?:Values|Algorithms|Verification|Memory)|Clear(?:Jws|Jwe|Jwt|Operation)Memory)\.swift$/u,
  /^packages\/kotlin\/src\/main\/kotlin\/me\/really\/jose\/(?:Domain|Contract(?:Values|Algorithms|Verification))\.kt$/u,
];

function schemaDestinations(schema) {
  const paths = new Set();
  for (const [, name, scope] of schema.matchAll(/^\/\/ Rust selector: (\w+); (public|crate|ffi); \w+; \w+$/gmu)) {
    const module = name.replace(/([a-z0-9])([A-Z])/gu, "$1_$2").toLowerCase();
    const base = "crates/" + (scope === "ffi" ? "ffi" : "jose") + "/src/generated_contract/" + module;
    paths.add(base + ".rs");
    paths.add(base + "_tests.rs");
  }
  for (const [, file, name] of schema.matchAll(/^\/\/ Rust view: (jw[ekst](?:\/\w+)+)\.rs#(\w+)$/gmu)) {
    paths.add("crates/jose/src/" + file + "." + name + ".rs");
  }
  for (const [, file] of schema.matchAll(/^ *\/\/ Rust adapter: ((?:jw[ekst]|wire)(?:\/[a-z][a-z_0-9]*)*)\.rs#[a-z]\w*$/gmu)) {
    paths.add("crates/jose/src/" + file + ".adapters.rs");
  }
  return paths;
}

export function verifiedProjections(files, readText, fail) {
  if (!files.has(projectionInventory)) return new Set();
  const invalid = () => {
    fail("invalid or stale schema projection inventory");
    return new Set();
  };
  const raw = readText(projectionInventory);
  if (Buffer.byteLength(raw) > 128 * 1024) return invalid();
  let index;
  try {
    index = JSON.parse(raw);
  } catch {
    return invalid();
  }
  if (index?.version !== 1 || !Array.isArray(index.inputs) || !Array.isArray(index.outputs) ||
      !index.outputs.length || index.outputs.length > 512) return invalid();
  const inputs = [
    "buf.yaml", "buf.gen.yaml", "scripts/read-proto-schema.mjs",
    "packages/ts/src/proto/generated/reallyme/jose/v1/jose_pb.ts",
    ...(files.has("scripts/generate-native-abi.mjs") ? [
      "crates/ffi/include/reallyme_jose.h",
      "packages/kotlin/src/main/kotlin/me/really/jose/ReallyMeJoseNative.kt",
    ] : []),
    ...[...files].filter(path => /^(?:crates\/proto\/proto|contracts)\/.+\.proto$/u.test(path) ||
      /^scripts\/generate-[\w-]+\.mjs$/u.test(path)),
  ].sort();
  if (!inputs.includes(operationSchema) || !inputs.includes("scripts/generate-contract-values.mjs") ||
      !files.has(".github/workflows/protobuf-ci.yml") ||
      !/^ +run: node \.release-readiness\/scripts\/run-consumer-check\.mjs --generated-freshness --policy-only$/mu
        .test(readText(".github/workflows/protobuf-ci.yml"))) return invalid();
  const hash = source => createHash("sha256").update(source).digest("hex");
  if (inputs.some(path => !files.has(path))) return invalid();
  const expected = inputs.map(path => [path, hash(readText(path))]);
  const schema = readText(operationSchema);
  if (Buffer.byteLength(schema) > 8 * 1024 * 1024 || !/^package reallyme\.jose\.v1;$/mu.test(schema)) return invalid();
  const destinations = schemaDestinations(schema);
  const outputs = [];
  let previous = "";
  for (const entry of index.outputs) {
    if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== "string") return invalid();
    const [path] = entry;
    if (path <= previous || !files.has(path) ||
        (!destinations.has(path) && !projectionRoots.some(pattern => pattern.test(path)))) return invalid();
    const source = readText(path);
    if (!source.startsWith(projectionHeader) || Buffer.byteLength(source) > 8 * 1024 * 1024 ||
        /[\0\uFFFD]|\b(?:no_mangle|export_name|wasm_bindgen|link_name|_cdecl|_silgen_name)\b/u.test(source)) return invalid();
    outputs.push([path, hash(source)]);
    previous = path;
  }
  // Exact serialization rejects duplicate keys, reordered rows and extra data.
  if (raw !== JSON.stringify({ version: 1, inputs: expected, outputs }, null, 2) + "\n") return invalid();
  return new Set(outputs.map(([path]) => path));
}
