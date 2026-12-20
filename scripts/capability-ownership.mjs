// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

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

const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

function buildResolveEdges(nodes) {
  const edges = new Map();
  for (const node of nodes) {
    if (!isPlainObject(node) || typeof node.id !== "string" ||
        !(Array.isArray(node.deps) || Array.isArray(node.dependencies))) invalidGraph();
    const deps = [];
    if (Array.isArray(node.deps) && node.deps.length > 0) {
      for (const dep of node.deps) {
        if (typeof dep?.pkg !== "string") invalidGraph();
        const kinds = Array.isArray(dep.dep_kinds) ? dep.dep_kinds : [];
        const allDev = kinds.length > 0 && kinds.every((entry) => entry.kind === "dev");
        if (!allDev) deps.push(dep.pkg);
      }
    } else if (Array.isArray(node.dependencies)) {
      for (const depId of node.dependencies) {
        if (typeof depId !== "string") invalidGraph();
        deps.push(depId);
      }
    }
    edges.set(node.id, deps);
  }
  return edges;
}

function invalidGraph() {
  throw new PolicyError(POLICY_ERROR_CODES.INVALID_GRAPH_INPUT, "expected a complete resolved dependency graph");
}

// An independent test oracle is outside the release graph only when Cargo
// confirms it is a private, non-default conformance tool without a library.
// Traversal from every other workspace root still follows edges into it.
function conformanceTool(pkg, metadata) {
  if (!Array.isArray(pkg.publish) || pkg.publish.length || !metadata.workspace_root ||
      !metadata.workspace_default_members?.length || metadata.workspace_default_members.includes(pkg.id)) return false;
  if (pkg.manifest_path !== metadata.workspace_root + "/crates/conformance/Cargo.toml") return false;
  const kinds = new Set((pkg.targets ?? []).flatMap(target => target.kind));
  return kinds.size === 2 && kinds.has("bin") && kinds.has("test");
}

function cargoGraph(metadata) {
  if (!Array.isArray(metadata?.packages) || !Array.isArray(metadata.resolve?.nodes) ||
      !Array.isArray(metadata.workspace_members) || !metadata.workspace_members.length) invalidGraph();
  const packages = new Map();
  for (const pkg of metadata.packages) {
    if (!pkg?.id || !pkg.name || packages.has(pkg.id)) invalidGraph();
    packages.set(pkg.id, pkg);
  }
  const edges = buildResolveEdges(metadata.resolve.nodes);
  if (edges.size !== metadata.resolve.nodes.length ||
      metadata.workspace_members.some(id => !edges.has(id))) invalidGraph();
  for (const [id, deps] of edges) {
    if (!packages.has(id) || deps.some(dep => !edges.has(dep))) invalidGraph();
  }
  const roots = metadata.workspace_members.filter(id => !conformanceTool(packages.get(id), metadata));
  return { roots, packages, edges };
}

// Prune authorized routes before recording visits. A second route to the same
// package through an unrelated adapter must still be examined. Check every
// incoming edge before deduplication so an exception stays local to its parent.
function reachableCrates({ roots, packages, edges }, owns = () => false, approved = () => false) {
  const reachable = new Map();
  const queue = [];
  const seen = new Set();
  for (const id of roots) {
    if (owns(packages.get(id))) continue;
    seen.add(id);
    queue.push([id, [packages.get(id).name]]);
  }
  for (const [id, chain] of queue) {
    for (const next of edges.get(id)) {
      const pkg = packages.get(next);
      if (owns(pkg) || approved(pkg.name, packages.get(id))) continue;
      const path = [...chain, pkg.name];
      if (!reachable.has(pkg.name)) reachable.set(pkg.name, path);
      if (seen.has(next)) continue;
      seen.add(next);
      queue.push([next, path]);
    }
  }
  return reachable;
}

export function extractCargoDependencyClosure(metadata) {
  return reachableCrates(cargoGraph(metadata));
}

export function extractNpmDependencyClosure({ packageJson = null, packageLockJson = null }) {
  const reachable = new Map();
  const root = packageJson?.name ?? packageLockJson?.name ?? "root";
  for (const group of ["dependencies", "optionalDependencies", "peerDependencies"]) {
    for (const [alias, spec] of Object.entries(packageJson?.[group] ?? {})) {
      const name = /^npm:((?:@[^/]+\/)?[^@]+)/u.exec(spec)?.[1] ?? alias;
      reachable.set(name, [root, name]);
    }
  }
  if (packageLockJson && !isPlainObject(packageLockJson.packages)) invalidGraph();
  for (const [path, pkg] of Object.entries(packageLockJson?.packages ?? {})) {
    if (!path || pkg?.dev === true) continue;
    const name = pkg?.name ?? /(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/]+)$/u.exec(path)?.[1];
    // Flattening can move a transitive package to the root. Its install
    // directory is not evidence that an authorized owner introduced it.
    if (name && !reachable.has(name)) reachable.set(name, [root, path, name]);
  }
  return reachable;
}

function validDate(value) {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/u.test(value) &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString().startsWith(value);
}

function isApprovedBoundary(boundaries, capability, dependency, parent, today) {
  return boundaries.some(entry => entry?.capability === capability &&
    entry.dependency === dependency && parent === entry.ownerBoundary &&
    typeof entry.justification === "string" && entry.justification.trim().length >= 20 &&
    validDate(today) && validDate(entry.expires) && entry.expires >= today);
}

function matchesOwner(pkg, owner) {
  const repository = "https://github.com/reallyme/" + owner.replace(/^reallyme-/u, "");
  if (pkg.repository && pkg.repository.replace(/\.git$/u, "") !== repository) return false;
  return pkg.name === owner || (pkg.name.startsWith(owner + "-") && pkg.repository === repository);
}

function competingCargoPaths(graph, spec, approved) {
  if (!graph) return new Map();
  const results = new Map();
  const closures = new Map();
  for (const name of spec.competingCargoCrates ?? []) {
    const owners = [spec.owner, ...(spec.allowedTransitiveOwners?.[name] ?? [])];
    const key = owners.join(",");
    if (!closures.has(key)) {
      const owns = pkg => owners.some(owner => matchesOwner(pkg, owner));
      closures.set(key, reachableCrates(graph, owns, approved));
    }
    const chain = closures.get(key).get(name);
    if (chain) results.set(name, chain);
  }
  return results;
}

// The generated message runtime may call a bounded ProtoJSON bytes
// visitor. Bind the exception to that one edge, after checking every
// reference to the dependency in the package, including generated sources.
function indexedVisitorPolicy(trackedFiles, readText) {
  const codec = codecEvidence(trackedFiles, readText);
  if (!codec) return null;
  const schemas = [...trackedFiles].filter(path => path.endsWith(".proto"));
  for (const file of trackedFiles) {
    if (!file.startsWith(codec.outputDir) || !file.endsWith(".rs")) continue;
    const source = readText(file);
    if (hasGeneratorHeader(source) && hasSchemaOrigin(source, schemas)) codec.index(source, file);
  }
  return codec;
}

function verifiedBytesVisitor(pkg, workspace, trackedFiles, readText) {
  if (!workspace || pkg.manifest_path !== workspace + "/crates/proto/Cargo.toml" || !trackedFiles || !readText) return false;
  const deps = pkg.dependencies ?? [];
  if (!deps.some(dep => dep.name === "base64" && !dep.rename && dep.optional) ||
      !deps.some(dep => dep.name === "reallyme-buffa" && dep.rename === "buffa")) return false;
  const visitor = "crates/proto/src/secret_json_bytes.rs";
  if (!trackedFiles.has(visitor)) return false;
  const lex = text => tokenize(text, "rs", invalidGraph);
  const codec = indexedVisitorPolicy(trackedFiles, readText);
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

export function verifyCapabilityOwnership({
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
  const diagnostics = [];
  const owned = new Set(ownedCapabilities);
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
    const approved = (name, parent) => isApprovedBoundary(approvedBoundaries, capability, name, parent, todayIso);
    const cargoApproval = (name, parent) => approved(name, parent.name) ||
      (capability === "encodings-canonicalization" && name === "base64" &&
        verifiedBytesVisitor(parent, cargoMetadata.workspace_root, trackedFiles, readText));
    const npmOwner = "@reallyme/" + spec.owner.replace(/^reallyme-/u, "");
    if (owned.has(capability) && npmPackageJson?.name !== npmOwner &&
        !graph?.roots.some(id => matchesOwner(graph.packages.get(id), spec.owner))) {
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
