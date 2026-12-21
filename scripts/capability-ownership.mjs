// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { readCargoResolution } from "./cargo-resolution.mjs";
import { codecEvidence } from "./codec-framing.mjs";
import { secretVisitor } from "./guarded-json.mjs";
import { tokenize, hasGeneratorHeader, hasSchemaOrigin, MAX_SOURCE_BYTES } from "./protobuf-lex.mjs";
import { POLICY_ERROR_CODES, PolicyError } from "./diagnostics.mjs";

// Authoritative ReallyMe Capability Ownership Registry.
// Inspects direct and transitive dependency graphs so consumers do not
// introduce competing implementations of centrally owned capabilities.

export const DEFAULT_CAPABILITY_OWNERSHIP_REGISTRY = Object.freeze({
  "cryptographic-primitives": Object.freeze({
    owner: "reallyme-crypto",
    competingCargoCrates: Object.freeze([
      "ring", "openssl", "openssl-sys", "sha2", "sha3", "blake2", "blake3",
      "aes-gcm", "chacha20poly1305", "ed25519-dalek", "p256", "p384", "k256",
      "x25519-dalek", "hkdf", "hmac", "rsa", "ecdsa",
    ]),
    competingNpmPackages: Object.freeze([
      "@noble/curves", "@noble/hashes", "@noble/ciphers", "tweetnacl", "elliptic", "node-forge",
    ]),
  }),
  "encodings-canonicalization": Object.freeze({
    owner: "reallyme-codec",
    // ProtoJSON runtime (reallyme-buffa) and PEM/DER crypto primitives (reallyme-crypto)
    // may transitively depend on base64 codecs without consumers introducing competing encodings.
    allowedTransitiveOwners: Object.freeze({
      base64: Object.freeze(["reallyme-buffa", "reallyme-crypto"]),
      base64ct: Object.freeze(["reallyme-buffa", "reallyme-crypto"]),
    }),
    competingCargoCrates: Object.freeze([
      "ciborium", "serde_cbor", "minicbor", "base64", "base64ct", "bs58", "multibase", "serde_jcs",
    ]),
    competingNpmPackages: Object.freeze(["cbor", "cbor-x", "canonicalize", "bs58", "multiformats"]),
  }),
  "jose-processing": Object.freeze({
    owner: "reallyme-jose",
    competingCargoCrates: Object.freeze(["jsonwebtoken", "josekit", "biscuit", "jwt-simple", "jose-jwk"]),
    competingNpmPackages: Object.freeze(["jose", "jsonwebtoken", "node-jose"]),
  }),
  "cose-processing": Object.freeze({
    owner: "reallyme-cose",
    competingCargoCrates: Object.freeze(["coset", "cose-rust"]),
    competingNpmPackages: Object.freeze(["cose-js"]),
  }),
  "protobuf-runtime": Object.freeze({
    owner: "reallyme-buffa",
    competingCargoCrates: Object.freeze([
      "prost", "prost-types", "prost-build", "protobuf",
      "buffa", "buffa-types", "buffa-codegen", "buffa-build", "protoc-gen-buffa",
    ]),
    competingNpmPackages: Object.freeze([]),
  }),
  "identity-protocol": Object.freeze({
    owner: "reallyme-ssi",
    competingCargoCrates: Object.freeze(["ssi", "didkit", "identity_iota"]),
    competingNpmPackages: Object.freeze(["did-jwt", "did-jwt-vc", "@veramo/core"]),
  }),
});

/** @typedef {import("./cargo-resolution.mjs").CargoPackage} CargoPackage
 * @typedef {ReturnType<typeof readCargoResolution>} Resolution
 * @typedef {ReadonlyMap<string, string | null>} Predecessors
 * @typedef {Readonly<Record<string, unknown>>} Metadata
 * @typedef {Readonly<{
 *   owner: string, competingCargoCrates?: readonly string[], competingNpmPackages?: readonly string[],
 *   allowedTransitiveOwners?: Readonly<Record<string, readonly string[]>>
 * }>} Capability
 * @typedef {Readonly<{symbol: string, message: string, authoritativeSource?: string}>} OwnershipFinding
 */

/** @param {unknown} value @returns {value is Metadata} */
const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/** @returns {never} */
function invalidGraph() {
  throw new PolicyError(POLICY_ERROR_CODES.INVALID_GRAPH_INPUT, "expected a complete resolved dependency graph");
}

// An independent test oracle is outside the release graph only when Cargo
// confirms it is a private, non-default conformance tool without a library.
// Traversal from every other workspace root still follows edges into it.
/** @param {CargoPackage} pkg @param {Resolution} graph */
function conformanceTool(pkg, graph) {
  if (!Array.isArray(pkg.publish) || pkg.publish.length || !graph.workspace ||
      !graph.defaults.size || graph.defaults.has(pkg.id)) return false;
  if (pkg.manifest_path !== graph.workspace + "/crates/conformance/Cargo.toml") return false;
  const kinds = new Set((pkg.targets ?? []).flatMap(target => target.kind));
  return kinds.size === 2 && kinds.has("bin") && kinds.has("test");
}

/** @param {Resolution["packages"]} packages @param {string} id */
function packageById(packages, id) {
  const pkg = packages.get(id);
  if (!pkg) invalidGraph();
  return pkg;
}

/** @param {unknown} metadata */
function cargoGraph(metadata) {
  const resolution = readCargoResolution(metadata, invalidGraph);
  const { members, packages, edges, workspace } = resolution;
  const roots = [...members].filter(id => !conformanceTool(packageById(packages, id), resolution));
  return { roots, packages, edges, workspace };
}

// Materialize paths only for requested names. Copying every prefix of a
// long dependency chain would use quadratic space even with no findings.
/** @param {Resolution["packages"]} packages @param {Predecessors} parents
 * @param {string} id @param {string} name
 */
function dependencyPath(packages, parents, id, name) {
  const path = [name];
  /** @type {string | null} */
  let current = id;
  while (current !== null) {
    path.push(packageById(packages, current).name);
    const previous = parents.get(current);
    if (previous === undefined) invalidGraph();
    current = previous;
  }
  return path.reverse();
}

// Prune authorized routes before recording visits. A second route to the same
// package through an unrelated adapter must still be examined. Check every
// incoming edge before deduplication so an exception stays local to its parent.
/** @param {ReturnType<typeof cargoGraph>} graph
 * @param {(pkg: CargoPackage) => boolean} owns
 * @param {(name: string, parent: CargoPackage) => boolean} approved
 * @param {ReadonlySet<string> | null} requested
 */
function reachableCrates({ roots, packages, edges }, owns = () => false, approved = () => false, requested = null) {
  /** @type {Map<string, string[]>} */
  const reachable = new Map();
  /** @type {string[]} */
  const queue = [];
  /** @type {Map<string, string | null>} */
  const parents = new Map();
  for (const id of roots) {
    if (owns(packageById(packages, id))) continue;
    parents.set(id, null);
    queue.push(id);
  }
  for (const id of queue) {
    const dependencies = edges.get(id);
    if (!dependencies) invalidGraph();
    const parent = packageById(packages, id);
    for (const next of dependencies) {
      const pkg = packageById(packages, next);
      if (owns(pkg) || approved(pkg.name, parent)) continue;
      if ((!requested || requested.has(pkg.name)) && !reachable.has(pkg.name)) {
        reachable.set(pkg.name, dependencyPath(packages, parents, id, pkg.name));
      }
      if (parents.has(next)) continue;
      parents.set(next, id);
      queue.push(next);
    }
  }
  return reachable;
}

/** @param {unknown} metadata */
export function extractCargoDependencyClosure(metadata) {
  return reachableCrates(cargoGraph(metadata));
}

/** @param {string} path @param {unknown} pkg */
function installedNpmName(path, pkg) {
  if (!isPlainObject(pkg)) invalidGraph();
  if (!path || pkg.dev === true) return null;
  if (pkg.name !== undefined) {
    if (typeof pkg.name !== "string" || !pkg.name || pkg.name.trim() !== pkg.name) invalidGraph();
    return pkg.name;
  }
  // Unaliased lock entries often omit the name. Resolve the final path
  // segment including its scope, never a similarly named ancestor.
  const match = /(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/]+)$/u.exec(path);
  return match?.[1] ?? null;
}

/** @param {{packageJson?: unknown, packageLockJson?: unknown}} input */
export function extractNpmDependencyClosure({ packageJson = null, packageLockJson = null }) {
  /** @type {Map<string, string[]>} */
  const reachable = new Map();
  if (packageJson !== null && !isPlainObject(packageJson)) invalidGraph();
  if (packageLockJson !== null && !isPlainObject(packageLockJson)) invalidGraph();
  const root = packageJson?.name ?? packageLockJson?.name ?? "root";
  if (typeof root !== "string" || !root) invalidGraph();
  for (const group of ["dependencies", "optionalDependencies", "peerDependencies"]) {
    const dependencies = packageJson?.[group];
    if (dependencies === undefined) continue;
    if (!isPlainObject(dependencies)) invalidGraph();
    for (const [alias, spec] of Object.entries(dependencies)) {
      if (!alias || typeof spec !== "string") invalidGraph();
      const name = /^npm:((?:@[^/]+\/)?[^@]+)/u.exec(spec)?.[1] ?? alias;
      reachable.set(name, [root, name]);
    }
  }
  if (!packageLockJson) return reachable;
  if (!isPlainObject(packageLockJson.packages)) invalidGraph();
  for (const [path, pkg] of Object.entries(packageLockJson.packages)) {
    const name = installedNpmName(path, pkg);
    // Flattening can move a transitive package to the root. Its install
    // directory is not evidence that an authorized owner introduced it.
    if (name && !reachable.has(name)) reachable.set(name, [root, path, name]);
  }
  return reachable;
}

/** @param {unknown} value @returns {value is string} */
function validDate(value) {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/u.test(value) &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString().startsWith(value);
}

/** @param {readonly Metadata[]} boundaries @param {string} capability @param {string} dependency
 * @param {string | undefined} parent @param {string} today
 */
function isApprovedBoundary(boundaries, capability, dependency, parent, today) {
  return parent !== undefined && boundaries.some(entry => entry?.capability === capability &&
    entry.dependency === dependency && parent === entry.ownerBoundary &&
    typeof entry.justification === "string" && entry.justification.trim().length >= 20 &&
    validDate(today) && validDate(entry.expires) && entry.expires >= today);
}

/** @param {CargoPackage} pkg @param {string} owner */
function matchesOwner(pkg, owner) {
  const repository = "https://github.com/reallyme/" + owner.replace(/^reallyme-/u, "");
  if (pkg.repository && pkg.repository.replace(/\.git$/u, "") !== repository) return false;
  return pkg.name === owner || (pkg.name.startsWith(owner + "-") && pkg.repository === repository);
}

/** @param {ReturnType<typeof cargoGraph> | null} graph @param {Capability} spec
 * @param {(name: string, parent: CargoPackage) => boolean} approved
 */
function competingCargoPaths(graph, spec, approved) {
  if (!graph) return new Map();
  const results = new Map();
  const closures = new Map();
  const requested = new Set(spec.competingCargoCrates);
  for (const name of requested) {
    const owners = [spec.owner, ...(spec.allowedTransitiveOwners?.[name] ?? [])];
    const key = owners.join(",");
    if (!closures.has(key)) {
      /** @param {CargoPackage} pkg */
      const owns = pkg => owners.some(owner => matchesOwner(pkg, owner));
      closures.set(key, reachableCrates(graph, owns, approved, requested));
    }
    const chain = closures.get(key).get(name);
    if (chain) results.set(name, chain);
  }
  return results;
}

// The generated message runtime may call a bounded ProtoJSON bytes
// visitor. Bind the exception to that one edge, after checking every
// reference to the dependency in the package, including generated sources.
/** @param {ReadonlySet<string>} trackedFiles @param {(path: string) => string} readText
 * @param {ReadonlySet<string> | null} generated @param {string | undefined} buffaVersion */
function indexedVisitorPolicy(trackedFiles, readText, generated, buffaVersion) {
  const codec = codecEvidence(trackedFiles, readText, buffaVersion);
  if (!codec) return null;
  if (generated !== null) {
    for (const file of generated) {
      if (file.startsWith(codec.outputDir) && file.endsWith(".rs")) codec.index(readText(file), file);
    }
    return codec;
  }
  const schemas = [...trackedFiles].filter(path => path.endsWith(".proto"));
  for (const file of trackedFiles) {
    if (!file.startsWith(codec.outputDir) || !file.endsWith(".rs")) continue;
    const source = readText(file);
    if (hasGeneratorHeader(source) && hasSchemaOrigin(source, schemas)) codec.index(source, file);
  }
  return codec;
}

/** @param {CargoPackage} pkg @param {string | undefined} workspace
 * @param {ReadonlySet<string> | null} trackedFiles @param {((path: string) => string) | null} readText
 * @param {ReadonlySet<string> | null} generated @param {string | undefined} buffaVersion
 */
function verifiedBytesVisitor(pkg, workspace, trackedFiles, readText, generated, buffaVersion) {
  if (!workspace || pkg.manifest_path !== workspace + "/crates/proto/Cargo.toml" || !trackedFiles || !readText) return false;
  const deps = pkg.dependencies ?? [];
  if (!deps.some(dep => dep.name === "base64" && !dep.rename && dep.optional === true) ||
      !deps.some(dep => dep.name === "reallyme-buffa" && dep.rename === "buffa")) return false;
  const visitor = "crates/proto/src/secret_json_bytes.rs";
  if (!trackedFiles.has(visitor)) return false;
  /** @param {string} text */
  const lex = text => tokenize(text, "rs", invalidGraph);
  const codec = indexedVisitorPolicy(trackedFiles, readText, generated, buffaVersion);
  if (!codec?.customPolicies?.has("SecretBytes")) return false;
  for (const path of trackedFiles) {
    if (!path.startsWith("crates/proto/") || !path.endsWith(".rs")) continue;
    const text = readText(path);
    if (!text.includes("base64") && path !== visitor) continue;
    if (Buffer.byteLength(text) > MAX_SOURCE_BYTES) return false;
    const tokens = lex(text);
    if (path === visitor) {
      if (!secretVisitor(path, tokens, { codec }, lex).length || !onlyVisitorUses(tokens)) return false;
    } else if (tokens.some(token => token.value === "base64")) return false;
  }
  return true;
}

/** @param {ReadonlyArray<{readonly value: string}>} tokens */
function onlyVisitorUses(tokens) {
  const methods = new Set(["encode_slice", "decode_slice"]);
  let encodedLengths = 0;
  for (const [i, token] of tokens.entries()) {
    if (/^(?:encode|decode)(?:_.*)?$/u.test(token.value) && tokens[i + 1]?.value === "(") {
      if (!methods.delete(token.value)) return false;
    }
    if (token.value !== "base64") continue;
    const reference = tokens.slice(i, i + 4).map(t => t.value).join("");
    if (reference === "base64::encoded_len") encodedLengths++;
    else if (tokens[i - 1]?.value !== "use" ||
        !["base64::alphabet", "base64::engine", "base64::Engine"].includes(reference)) return false;
  }
  return encodedLengths === 1 && !methods.size;
}

/** @param {Readonly<{
 *   generatedFiles?: ReadonlySet<string> | null, buffaVersion?: string, ownedCapabilities?: readonly string[], cargoMetadata?: unknown, trackedFiles?: ReadonlySet<string> | null,
 *   readText?: ((path: string) => string) | null, npmPackageJson?: Metadata | null, npmPackageLockJson?: Metadata | null,
 *   registry?: Readonly<Record<string, Capability>>, approvedBoundaries?: readonly Metadata[],
 *   todayIso?: string, collector?: ReturnType<typeof import("./diagnostics.mjs").createDiagnosticCollector> | null
 * }>} options
 */
export function verifyCapabilityOwnership({
  generatedFiles = null,
  buffaVersion,
  ownedCapabilities = [],
  cargoMetadata = null,
  trackedFiles = null,
  readText = null,
  npmPackageJson = null,
  npmPackageLockJson = null,
  registry = DEFAULT_CAPABILITY_OWNERSHIP_REGISTRY,
  approvedBoundaries = [],
  todayIso = new Date().toISOString().slice(0, 10),
  collector = null,
}) {
  /** @type {Array<OwnershipFinding & { rule: string, rootCause: string, remediation: string }>} */
  const diagnostics = [];
  const owned = new Set(ownedCapabilities);
  /** @param {OwnershipFinding} details */
  const report = (details) => {
    const entry = {
      rule: "ARCH-007",
      rootCause: "competing-capability-implementation",
      remediation: "delegate-to-authoritative-reallyme-owner",
      ...details,
    };
    diagnostics.push(entry);
    collector?.add(entry);
  };
  const graph = cargoMetadata === null ? null : cargoGraph(cargoMetadata);
  const npmClosure = extractNpmDependencyClosure({ packageJson: npmPackageJson, packageLockJson: npmPackageLockJson });
  if (!graph && !npmPackageJson && !npmPackageLockJson) invalidGraph();

  // Extensions may register new capabilities, never remove a built-in owner.
  const capabilities = { ...registry, ...DEFAULT_CAPABILITY_OWNERSHIP_REGISTRY };
  for (const capability of owned) {
    if (!Object.hasOwn(capabilities, capability)) invalidGraph();
  }
  for (const [capability, spec] of Object.entries(capabilities)) {
    /** @param {string} name @param {string | undefined} parent */
    const approved = (name, parent) => isApprovedBoundary(approvedBoundaries, capability, name, parent, todayIso);
    /** @param {string} name @param {CargoPackage} parent */
    const cargoApproval = (name, parent) => approved(name, parent.name) ||
      (capability === "encodings-canonicalization" && name === "base64" &&
        verifiedBytesVisitor(parent, graph?.workspace, trackedFiles, readText, generatedFiles, buffaVersion));
    const npmOwner = "@reallyme/" + spec.owner.replace(/^reallyme-/u, "");
    if (owned.has(capability) && npmPackageJson?.name !== npmOwner &&
        !graph?.roots.some(id => matchesOwner(packageById(graph.packages, id), spec.owner))) {
      report({ symbol: capability, message: "declared ownership is inconsistent with package identity" });
    }
    for (const [crateName, chain] of competingCargoPaths(graph, spec, cargoApproval)) {
      report({
        symbol: crateName,
        authoritativeSource: spec.owner,
        message: `Cargo dependency graph introduces competing ${capability} crate ${crateName} (${chain.join(" -> ")}); delegate to authoritative owner ${spec.owner}`,
      });
    }
    for (const pkgName of spec.competingNpmPackages ?? []) {
      const chain = npmClosure.get(pkgName);
      if (!chain || chain[0] === npmOwner || approved(pkgName, chain.at(-2))) continue;
      report({
        symbol: pkgName,
        authoritativeSource: spec.owner,
        message: `npm dependency graph introduces competing ${capability} package ${pkgName} (${chain.join(" -> ")}); delegate to authoritative owner ${spec.owner}`,
      });
    }
  }
  return { ok: diagnostics.length === 0, diagnostics };
}
