// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { tokenize } from "./protobuf-lex.mjs";
import { privateFuzzPackage, libFuzzerRuntime } from "./rust-targets.mjs";

/** @typedef {import("./rust-targets.mjs").Sources} Sources
 * @typedef {ReturnType<typeof import("./rust-targets.mjs").rustSourceGraph>} Graph
 * @typedef {import("./protobuf-lex.mjs").Tokens} Tokens
 * @typedef {ReadonlyMap<string, ReadonlySet<number>>} Compiled
 * @typedef {Readonly<{sources: Sources, graph: Graph}>} Context
 */

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function table(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** @param {string} source */
function lex(source) {
  let valid = true;
  const tokens = tokenize(source, "rs", () => { valid = false; });
  return valid ? tokens : [];
}

/** @param {Tokens} tokens */
const words = tokens => tokens.map(t => t.value).join(" ");

// A publish=false library can still supply an SDK through a renamed dependency.
// Check decoded manifest values (including target tables and patches), the actual
// release resolution, and every source edge into the separate test workspace.
/** @param {Sources} sources */
function isolated(sources) {
  const manifests = sources.cargo();
  const workspace = manifests.get(".")?.workspace;
  if (!table(workspace) || !Array.isArray(workspace.exclude) || !workspace.exclude.includes("fuzz")) return false;
  for (const [dir, manifest] of manifests) {
    if (dir === "fuzz") continue;
    const serialized = JSON.stringify(manifest);
    if (/mdoc[-_]fuzz/iu.test(serialized) || /"path":"[^"]*fuzz/iu.test(serialized)) return false;
  }
  for (const file of sources.trackedFiles) {
    if (file.startsWith("fuzz/")) continue;
    if (/(?:^|\/)\.cargo\/config(?:\.toml)?$/u.test(file)) return false;
    if (/(?:\.rs|Cargo\.lock)$/u.test(file) && /\bmdoc[-_]fuzz\b/iu.test(sources.readText(file))) return false;
  }
  return sources.trackedFiles.has("Cargo.lock");
}

/** @param {Context} context @param {string} path @param {string} parent */
function single({ graph }, path, parent) {
  const edges = graph.inclusions.get(path);
  return edges?.length === 1 && edges[0]?.parent === parent && !edges[0].test &&
    graph.reachable.has(path) && !graph.shared.has(path);
}

/** @param {Context} context */
function workspaceBins(context) {
  const { sources, graph } = context;
  const manifest = sources.cargo().get("fuzz");
  if (!manifest || graph.unverified || !single(context, "fuzz/src/lib.rs", "")) return;
  const pkg = manifest.package;
  if (!table(pkg) || !privateFuzzPackage(pkg) || pkg.name !== "mdoc-fuzz" || pkg.autobins !== false || pkg.build !== undefined) return;
  if (!table(manifest.workspace) || JSON.stringify(manifest.workspace.members) !== '["."]' ||
      !table(manifest.dependencies) || !libFuzzerRuntime(manifest.dependencies["libfuzzer-sys"])) return;
  if (Object.keys(manifest).some(k => !["workspace", "package", "dependencies", "dev-dependencies", "bin", "lints"].includes(k))) return;
  if (!Array.isArray(manifest.bin) || !manifest.bin.length || !isolated(sources)) return;
  if (!closedTargets(context, manifest.bin) || !unshadowed(manifest.dependencies, manifest["dev-dependencies"])) return;
  return manifest.bin;
}

/** @param {Record<string, unknown>} deps @param {unknown} dev */
function unshadowed(deps, dev) {
  if (dev !== undefined && !table(dev)) return false;
  const protectedNames = new Set(["mdoc_fuzz", "libfuzzer_sys", "core"]);
  const conflicting = (/** @type {string} */ name) => protectedNames.has(name.replaceAll("-", "_"));
  return !Object.keys(deps).some(name => name !== "libfuzzer-sys" && conflicting(name)) &&
    !Object.keys(dev ?? {}).some(conflicting);
}

/** @param {Context} context @param {unknown[]} bins */
function closedTargets({ sources, graph }, bins) {
  const targets = new Set(["fuzz/src/lib.rs"]);
  for (const bin of bins) {
    if (!table(bin) || typeof bin.path !== "string") return false;
    targets.add("fuzz/" + bin.path);
  }
  for (const path of sources.trackedFiles) {
    if (!path.startsWith("fuzz/") || !path.endsWith(".rs")) continue;
    if (targets.has(path) || path.startsWith("fuzz/tests/") && graph.tests.has(path)) continue;
    if (!/^fuzz\/src\/\w+\.rs$/u.test(path)) return false;
    const parents = graph.inclusions.get(path);
    if (parents?.length !== 1 || parents[0]?.parent !== "fuzz/src/lib.rs") return false;
  }
  return true;
}

/** @param {string} source @param {string} name */
function assertion(source, name) {
  const text = words(lex(source));
  const main = "# ! [ no_main ] ";
  const runtime = main + "use libfuzzer_sys : : fuzz_target ; ";
  const call = "mdoc_fuzz : : " + name;
  const body = "fuzz_target ! ( | data : & [ u8 ] | { assert ! ( " + call + " ( data ) . is_ok ( ) ) ; } ) ;";
  return text === runtime + body || text === runtime + body.replaceAll("data", "input") ||
    text === main + "libfuzzer_sys : : " + body ||
    text === runtime + "use " + call + " ; " + body.replace(call, name);
}

const outcomes = new Map([
  ["CertificateDetailsOracleOutcome", "Rejected , Signer , Reader ,"],
  ["IssuerCertificateOracleOutcome", "Rejected , Bound { country : IssuerSubjectClaimStatus , jurisdiction : IssuerSubjectClaimStatus , } ,"],
]);

/** @param {Tokens} tokens */
function entry(tokens) {
  const indices = [];
  let depth = 0;
  for (const [i, t] of tokens.entries()) {
    if (t.value === "{") depth++;
    if (t.value === "}") depth--;
    if (t.value === "pub" && tokens[i + 1]?.value !== "(") {
      if (depth || indices.length >= 2) return;
      indices.push(i);
    }
  }
  const index = indices.at(-1);
  if (index === undefined || depth || (index && ![";", "}"].includes(tokens[index - 1]?.value ?? ""))) return;
  const signature = words(tokens.slice(index, index + 30));
  const match = /^pub fn (exercise_\w+) \( (?:input|data|encoded) : & \[ u8 \] (?:, )?\) - > Result < (\( \)|bool|\w+OracleOutcome) , InvariantError > \{/u.exec(signature);
  if (!match?.[1] || !match[2]) return;
  const name = match[1];
  return resultShape(match[2], name, tokens, indices, index);
}

/** @param {string} outcome @param {string} name @param {Tokens} tokens @param {number[]} indices @param {number} index */
function resultShape(outcome, name, tokens, indices, index) {
  if (indices.length === 1 && ["( )", "bool"].includes(outcome)) return { name, exported: name, indices, type: outcome === "bool" ? "::core::primitive::bool" : "()" };
  const fields = outcomes.get(outcome);
  if (!fields || indices.length !== 2) return;
  const first = indices[0] ?? 0;
  if (words(tokens.slice(Math.max(0, first - 15), first)) !== "# [ derive ( Clone , Copy , Debug , Eq , PartialEq ) ]") return;
  if (first > 15 && ![";", "}"].includes(tokens[first - 16]?.value ?? "")) return;
  const declaration = words(tokens.slice(first, index));
  if (!declaration.startsWith("pub enum " + outcome + " { " + fields + " }")) return;
  return { name, exported: "{ " + outcome + " , " + name + " , }", indices, type: "crate::" + outcome };
}

/** @param {Context} context @param {unknown} bin @param {string} exports */
function registered(context, bin, exports) {
  if (!table(bin) || typeof bin.path !== "string" || typeof bin.name !== "string" ||
      bin.test !== false || bin.bench !== false || bin.doc !== false || Object.keys(bin).length !== 5) return;
  const module = /^fuzz_targets\/(exercise_\w+)_tests\.rs$/u.exec(bin.path)?.[1];
  if (!module || !single(context, "fuzz/" + bin.path, "")) return;
  const path = "fuzz/src/" + module + ".rs";
  if (!single(context, path, "fuzz/src/lib.rs") ||
      context.graph.inclusions.get(path)?.[0]?.module !== module) return;
  const tokens = lex(context.sources.readText(path));
  const imports = words(tokens).match(/\buse [^;]+ ;/gu) ?? [];
  const errors = imports.filter(text => /\bInvariantError\b/u.test(text));
  if (errors.length !== 1 || !errors[0]?.startsWith("use crate : : { InvariantError , ")) return;
  const result = entry(tokens);
  if (!result || !exports.includes("pub use " + module + " : : " + result.exported + " ;")) return;
  if (!assertion(context.sources.readText("fuzz/" + bin.path), result.name)) return;
  // The spelling of Result and even the primitive names can be shadowed.
  // Force the compiler to resolve the exact function at its exported path.
  const signature = "fn(&[::core::primitive::u8]) -> ::core::result::Result<" + result.type + ", crate::InvariantError>";
  return { path, sites: new Set(result.indices), probe: "const _: " + signature + " = crate::" + result.name + ";\n" };
}

/** @param {string} module @param {string} source */
function support(module, source) {
  const tokens = lex(source);
  const text = words(tokens);
  if (module === "define_constants") {
    if (!/^pub const MAX_FUZZ_INPUT_BYTES : usize = [\d ]+; pub const MAX_OWNED_BYTES : usize = [\d ]+;$/u.test(text)) return;
  } else {
    const derive = "# [ derive ( Clone , Copy , Debug , Eq , PartialEq , Error ) ] ";
    const reason = "use thiserror : : Error ; " + derive + "pub enum InvariantReason { ";
    const wrapper = "} " + derive + "# [ error ( <literal> ) ] pub struct InvariantError { reason : InvariantReason , } " +
      "impl InvariantError { # [ must_use ] pub const fn reason ( self ) - > InvariantReason { self . reason } } " +
      "impl From < InvariantReason > for InvariantError { fn from ( reason : InvariantReason ) - > Self { Self { reason } } }";
    if (!text.startsWith(reason) || !text.endsWith(wrapper) ||
        !/^(?:# \[ error \( <literal> \) \] [A-Z]\w* , )+$/u.test(text.slice(reason.length, -wrapper.length))) return;
  }
  return new Set(tokens.flatMap((t, i) => t.value === "pub" ? [i] : []));
}

/** @param {Sources} sources @param {Graph} graph */
function oraclePlan(sources, graph) {
  const context = { sources, graph };
  const bins = workspaceBins(context);
  const exports = "fuzz/src/define_oracle_exports.rs";
  if (!bins || !single(context, exports, "fuzz/src/lib.rs")) return;
  const root = words(lex(sources.readText("fuzz/src/lib.rs")));
  if (!/^# ! \[ forbid \( unsafe_code \) \] (?:mod \w+ ; )+include ! \( <literal> \) ;$/u.test(root)) return;
  const bindings = words(lex(sources.readText(exports)));
  if (!bindings.split(" ;").slice(0, -1).every(line =>
    /^pub use \w+ : : (?:\w+|\{ \w+ , \w+(?: ,)? \})$/u.test(line.trim())) || !bindings.endsWith(" ;")) return;
  const sites = new Map();
  const probes = [];
  for (const bin of bins) {
    const registration = registered(context, bin, bindings);
    if (!registration || sites.has(registration.path)) return;
    sites.set(registration.path, registration.sites);
    probes.push(registration.probe);
  }
  for (const module of ["define_errors", "define_constants"]) {
    const path = "fuzz/src/" + module + ".rs";
    const symbols = module === "define_errors" ? "InvariantError , InvariantReason" : "MAX_FUZZ_INPUT_BYTES , MAX_OWNED_BYTES";
    if (!bindings.includes("pub use " + module + " : : { " + symbols + " } ;")) return;
    if (!single(context, path, "fuzz/src/lib.rs")) return;
    const indices = support(module, sources.readText(path));
    if (!indices) return;
    sites.set(path, indices);
  }
  return { sites, probes: "\n" + probes.join("") };
}

// The isolated compilation must see the probes, and every provider must
// have compiler evidence. These sites apply only to API ownership, never to
// wire-model, codec or visibility checks.
/** @param {Sources} sources @param {Graph} graph
 * @param {{changed:(path:string)=>boolean,readText:(path:string)=>string}} native */
export function oracleSnapshot(sources, graph, native) {
  const plan = oraclePlan(sources, graph);
  const root = "fuzz/src/lib.rs";
  return {
    ...sources,
    /** @param {string} path */
    changed: path => native.changed(path) || !!plan && path === root,
    /** @param {string} path */
    readText: path => native.readText(path) + (plan && path === root ? plan.probes : ""),
    /** @param {Compiled} compiled */
    oracleSites(compiled) {
      if (!plan || !compiled.has(root) || !compiled.has("fuzz/src/define_oracle_exports.rs")) return new Map();
      for (const path of plan.sites.keys()) if (!compiled.has(path)) return new Map();
      return plan.sites;
    },
  };
}
