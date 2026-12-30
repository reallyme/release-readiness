// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { bindGeneratorOutput, indexGeneratedSerializers, runtimeScope, serviceImplementation, sourceDirectory } from "./rust-service-roles.mjs";
import { catalogRoles, catalogServices } from "./compiler-descriptors.mjs";
import { posix } from "node:path";
export { projectionInventory, verifiedProjections } from "./protobuf-projections.mjs";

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

function dependencySpec(manifests, directory, name, optional = false) {
  const owner = manifests.get(directory);
  if (!owner?.package || (owner.lib?.path && owner.lib.path !== "src/lib.rs")) return;
  let dependency = owner.dependencies?.[name];
  if (!optional && dependency?.optional) return;
  if (dependency?.workspace === true) {
    while (!manifests.get(directory)?.workspace) {
      if (directory === ".") return;
      directory = posix.dirname(directory);
    }
    dependency = manifests.get(directory).workspace.dependencies?.[name];
  }
  return { dependency, directory };
}

export function dependencyRoot(manifests, directory, name) {
  const spec = dependencySpec(manifests, directory, name);
  if (!spec) return;
  const { dependency } = spec;
  directory = spec.directory;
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

function shadowedNames(tokens) {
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
  return shadowed;
}

function rustResolver(files, readText, lex, outputs, cargo) {
  const cache = new Map();
  const sources = new Map();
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
    const shadowed = shadowedNames(tokens);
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
        target = dependencyRoot(cargo(), directory, root);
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

function registryDependency(files, manifests, directory, name) {
  if (!directory) return false;
  const dep = dependencySpec(manifests, directory, name, true)?.dependency;
  if (typeof dep !== "string" && (typeof dep?.version !== "string" || dep.path || dep.git ||
      dep.package || dep.registry)) return false;
  const alias = name.replaceAll("-", "_");
  for (let dir = directory; ; dir = posix.dirname(dir)) {
    const manifest = manifests.get(dir);
    if (files.has(posix.join(dir, ".cargo/config")) || files.has(posix.join(dir, ".cargo/config.toml")) ||
        manifest?.patch || manifest?.replace || alias !== name && manifest?.dependencies?.[alias] ||
        manifest?.target && Object.values(manifest.target).some(t =>
          t.dependencies?.[name] || t.dependencies?.[alias])) return false;
    if (dir === ".") return true;
  }
}

export function generatedBindings(files, readText, cargo, lex, inputs, generated, readBytes) {
  const services = catalogServices(files, readText, inputs, generated, readBytes);
  const outputs = new Set();
  const symbols = new Map();
  const swiftConsts = new Map();
  const kotlinConsts = new Map();
  const serializers = new Set();
  const registryAt = (path, name) => registryDependency(files, cargo(), sourceDirectory(path), name);
  return {
    catalog: catalogRoles(files, readText, inputs, generated, readBytes),
    runtimeScope: (path, tokens) => runtimeScope(path, tokens, outputs, readText),
    parentTokens(path) {
      const parent = posix.dirname(path) + ".rs";
      return files.has(parent) ? lex(parent, readText(parent), "rs") : [];
    },
    generatorOutput(path, tokens, bindings) {
      if (!inputs?.has(path) || !sourceDirectory(path)) return;
      const registry = name => registryAt(path, name);
      return bindGeneratorOutput(tokens, bindings, serializers, registry, generated, { path, inputs, readText });
    },
    hasSerde: path => registryAt(path, "serde") && registryAt(path, "serde_json"),
    hasJsonRuntime: path => registryAt(path, "serde_json"),
    hasJsonRuntimeInCrate: directory => registryDependency(files, cargo(), directory, "serde_json"),
    hasZeroize: path => registryAt(path, "zeroize"),
    hasMime: path => registryAt(path, "mime"), pinProject: path => registryAt(path, "pin-project-lite"),
    tracingSubscriber(path) {
      const directory = sourceDirectory(path);
      if (!directory || !registryDependency(files, cargo(), directory, "tracing-subscriber")) return false;
      const dep = dependencySpec(cargo(), directory, "tracing-subscriber")?.dependency;
      return !dep?.optional && Array.isArray(dep?.features) && dep.features.includes("json");
    },
    serviceAdapter(path, tokens, index) {
      const directory = sourceDirectory(path);
      if (!directory) return false;
      const manifests = cargo();
      const adapter = services.get(path);
      if (adapter && tokens[index]?.value === "struct" && tokens[index + 1]?.value === adapter &&
          dependencyRoot(manifests, directory, "reallyme-cloud-contract") === "crates/proto") return true;
      return serviceImplementation(tokens, index, {
        registry: name => registryDependency(files, manifests, directory, name),
        generated(crate, service) {
          const root = dependencyRoot(manifests, directory, crate.replaceAll("_", "-"));
          if (!root) return false;
          const prefix = posix.join(root, "src") + "/";
          for (const file of outputs) {
            if (!file.startsWith(prefix) || !file.endsWith(".__connect.rs")) continue;
            const items = lex(file, readText(file), "rs");
            if (items.some((t, i) => t.value === "trait" && items[i - 1]?.value === "pub" &&
                items[i + 1]?.value === service)) return true;
          }
          return false;
        },
      });
    },
    constants: rustResolver(files, readText, lex, outputs, cargo),
    index(path, source) {
      if (path.endsWith(".rs")) outputs.add(path);
      if (path.endsWith(".rs") && source.includes("to_writer_pretty")) indexGeneratedSerializers(lex(path, source, "rs"), serializers);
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
