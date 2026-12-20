// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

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
    allowedTransitiveOwners: Object.freeze(["reallyme-buffa", "reallyme-crypto"]),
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
    if (!isPlainObject(node) || typeof node.id !== "string") continue;
    const deps = [];
    if (Array.isArray(node.deps) && node.deps.length > 0) {
      for (const dep of node.deps) {
        const kinds = Array.isArray(dep.dep_kinds) ? dep.dep_kinds : [];
        const allDev = kinds.length > 0 && kinds.every((entry) => entry.kind === "dev");
        if (!allDev && typeof dep.pkg === "string") deps.push(dep.pkg);
      }
    } else if (Array.isArray(node.dependencies)) {
      for (const depId of node.dependencies) {
        if (typeof depId === "string") deps.push(depId);
      }
    }
    edges.set(node.id, deps);
  }
  return edges;
}

function buildFallbackEdges(packages) {
  const byName = new Map();
  for (const pkg of packages) {
    if (isPlainObject(pkg) && typeof pkg.name === "string") byName.set(pkg.name, pkg.id);
  }
  const edges = new Map();
  for (const pkg of packages) {
    if (!isPlainObject(pkg) || typeof pkg.id !== "string") continue;
    const deps = [];
    for (const dep of pkg.dependencies ?? []) {
      if (dep.kind === "dev") continue;
      deps.push(byName.get(dep.name) ?? `external:${dep.name}`);
    }
    edges.set(pkg.id, deps);
  }
  return edges;
}

function bfsReachableCrates(workspaceIds, byId, edges) {
  const reachable = new Map();
  for (const rootId of workspaceIds) {
    const rootPkg = byId.get(rootId);
    if (!rootPkg) continue;
    const queue = [[rootId, [rootPkg.name]]];
    const seen = new Set([rootId]);
    while (queue.length > 0) {
      const [current, chain] = queue.shift();
      for (const depId of edges.get(current) ?? []) {
        const depName = byId.get(depId)?.name ?? depId.replace(/^external:/u, "");
        const nextChain = [...chain, depName];
        if (!reachable.has(depName)) reachable.set(depName, nextChain);
        if (!seen.has(depId)) {
          seen.add(depId);
          queue.push([depId, nextChain]);
        }
      }
    }
  }
  return reachable;
}

export function extractCargoDependencyClosure(metadata) {
  if (!isPlainObject(metadata) || !Array.isArray(metadata.packages)) {
    throw new PolicyError(
      POLICY_ERROR_CODES.INVALID_GRAPH_INPUT,
      "cargo metadata must include a packages array",
    );
  }
  const byId = new Map();
  for (const pkg of metadata.packages) {
    if (isPlainObject(pkg) && typeof pkg.id === "string" && typeof pkg.name === "string") {
      byId.set(pkg.id, pkg);
    }
  }
  const workspaceIds = Array.isArray(metadata.workspace_members) ? metadata.workspace_members : [...byId.keys()];
  const edges = isPlainObject(metadata.resolve) && Array.isArray(metadata.resolve.nodes)
    ? buildResolveEdges(metadata.resolve.nodes)
    : buildFallbackEdges(metadata.packages);
  return bfsReachableCrates(workspaceIds, byId, edges);
}

export function extractNpmDependencyClosure({ packageJson = null, packageLockJson = null }) {
  const reachable = new Map();
  if (isPlainObject(packageJson)) {
    for (const depName of Object.keys(packageJson.dependencies ?? {})) {
      reachable.set(depName, [packageJson.name ?? "root", depName]);
    }
  }
  if (isPlainObject(packageLockJson) && isPlainObject(packageLockJson.packages)) {
    for (const [pkgPath, entry] of Object.entries(packageLockJson.packages)) {
      if (!pkgPath || entry?.dev === true) continue;
      const match = /(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/]+)$/u.exec(pkgPath);
      if (match !== null && !reachable.has(match[1])) {
        reachable.set(match[1], [packageLockJson.name ?? "root", pkgPath]);
      }
    }
  }
  return reachable;
}

function isApprovedBoundary(approvedBoundaries, capability, dependencyName, todayIso) {
  for (const boundary of approvedBoundaries) {
    if (boundary.capability !== capability || boundary.dependency !== dependencyName) continue;
    if (typeof boundary.justification !== "string" || boundary.justification.trim().length < 20) continue;
    if (typeof boundary.ownerBoundary !== "string" || boundary.ownerBoundary.length === 0) continue;
    if (boundary.expires !== undefined) {
      if (typeof boundary.expires !== "string" || !/^\d{4}-\d{2}-\d{2}$/u.test(boundary.expires)) continue;
      if (boundary.expires < todayIso) continue;
    }
    return true;
  }
  return false;
}

export function verifyCapabilityOwnership({
  ownedCapabilities = [],
  cargoMetadata = null,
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
  const cargoClosure = cargoMetadata !== null ? extractCargoDependencyClosure(cargoMetadata) : new Map();
  const npmClosure = (npmPackageJson !== null || npmPackageLockJson !== null)
    ? extractNpmDependencyClosure({ packageJson: npmPackageJson, packageLockJson: npmPackageLockJson })
    : new Map();

  const isThroughAuthorizedOwner = (chain, owners) =>
    chain.slice(0, -1).some((node) => owners.some((owner) => node === owner || node.startsWith(`${owner}-`)));

  for (const [capability, spec] of Object.entries(registry)) {
    if (owned.has(capability)) continue;
    const cargoOwners = [spec.owner, ...(spec.allowedTransitiveOwners ?? [])];
    for (const crateName of spec.competingCargoCrates ?? []) {
      const chain = cargoClosure.get(crateName);
      if (chain === undefined || isThroughAuthorizedOwner(chain, cargoOwners)) continue;
      if (isApprovedBoundary(approvedBoundaries, capability, crateName, todayIso)) continue;
      report({
        symbol: crateName,
        authoritativeSource: spec.owner,
        message: `Cargo dependency graph introduces competing ${capability} crate ${crateName} (${chain.join(" -> ")}); delegate to authoritative owner ${spec.owner}`,
      });
    }
    const npmOwners = cargoOwners.map((owner) => `@reallyme/${owner.replace(/^reallyme-/u, "")}`);
    for (const pkgName of spec.competingNpmPackages ?? []) {
      const chain = npmClosure.get(pkgName);
      if (chain === undefined || isThroughAuthorizedOwner(chain, npmOwners)) continue;
      if (isApprovedBoundary(approvedBoundaries, capability, pkgName, todayIso)) continue;
      report({
        symbol: pkgName,
        authoritativeSource: spec.owner,
        message: `npm dependency graph introduces competing ${capability} package ${pkgName} (${chain.join(" -> ")}); delegate to authoritative owner ${spec.owner}`,
      });
    }
  }
  return { ok: diagnostics.length === 0, diagnostics };
}
