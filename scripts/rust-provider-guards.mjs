// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { createHash } from "node:crypto";
import { dirname } from "node:path";
import { forwardedProduct, guardedProduct, providerManifest, runtimeManifests, standaloneBackends } from "./rust-identity-builds.mjs";

// A rejected build cannot prove an item private. Only a compiler rejection of
// the configuration itself can put it outside the supported feature matrix.
// Match the dependency identity, primary site and compile_error! text together.
// In particular, a downstream build script printing the same text is no proof.
const joseMessage = "reallyme-jose requires a supported runtime lane: enable feature `native` for native Rust cryptography or `wasm` for the WebAssembly lane with package-owned cryptography.";
const dispatchMessage = "reallyme-identity-dispatch requires the native or wasm provider feature";
const codecMessage = "reallyme-wallet-proto-codec requires either the `native` or `wasm` runtime feature";
const codecPath = "crates/proto-codec/src/lib.rs";
const identityFacade = "11d823be8f13eb33454f39e453f29f426bc81cfd23b9d3feca92409b462b5d6d";
const issuerPath = "crates/issuer/src/lib.rs";
const issuerMessage = "openid4vci-issuer requires the `native` or `wasm` feature";
const issuerGuard = '#[cfg(any(feature = "native", feature = "wasm"))]';
const issuerError = 'compile_error!("' + issuerMessage + '");';
const registry = "registry+https://github.com/rust-lang/crates.io-index#";

// Preserve package identity through classification. The issuer and the
// Wallet codec both reject absent providers, but cannot explain each
// other's Cargo summaries. Only the Wallet codec can fail alongside JOSE.
const rejectedPackages = {
  wasm: ["reallyme-crypto"],
  binding: ["reallyme-crypto"],
  jose: ["reallyme-jose"],
  provider: ["reallyme-wallet-proto-codec"],
  "provider-jose": ["reallyme-wallet-proto-codec", "reallyme-jose"],
  issuer: ["openid4vci-issuer"],
  facade: ["reallyme-jose", "reallyme-wallet-proto-codec", "openid4vci-issuer"],
  dispatch: ["reallyme-identity-dispatch"],
};
/** @typedef {keyof typeof rejectedPackages} Rejection
 * @typedef {"jose"|"provider"|"wasm"|"binding"|"dispatch"|"facade"|"provider-jose"} IdentityGuard
 * @typedef {{wallet?:boolean, issuer?:boolean, identity?:IdentityGuard}} ProviderGuards */

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function object(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** @param {unknown} span @param {number} line @param {string[]} lines */
function guardSite(span, line, lines) {
  if (!object(span) || span.is_primary !== true || span.line_start !== line ||
      span.line_end !== line + lines.length - 1 || span.column_start !== 1 ||
      !Array.isArray(span.text) || span.text.length !== lines.length) return false;
  return span.text.every((part, i) => object(part) && part.text === lines[i]);
}

// A Wasm backend cannot prove anything about visibility on the host.
// A recognized host refusal requires a real build of the same feature
// closure on the Wasm target, even when it was not initially scheduled.
/** @param {readonly string[]} enabled @param {boolean} wasmTarget */
function wasmBackend(enabled, wasmTarget) {
  return wasmTarget === false && enabled.includes("wasm") && !enabled.includes("native");
}

/** @param {import("./rust-targets.mjs").Sources} sources @param {"identity"|"runtime"} name
 * @param {string} digest @param {boolean} standalone
 * @returns {(enabled:string[], wasmTarget:boolean)=>IdentityGuard|undefined} */
function runtimeProvider(sources, name, digest, standalone) {
  // With optional backends, both Wallet and JOSE reject these two rows.
  // A lone dependency failure could conceal an unrelated compiler error.
  if (name === "runtime" && standalone && digest === runtimeManifests.optional) {
    return (enabled, wasm) => {
      if (wasmBackend(enabled, wasm)) return "wasm";
      if (!enabled.length || enabled.length === 1 && enabled[0] === "reallyme-trust") return "provider-jose";
    };
  }
  const facade = name === "identity" && standalone && guardedProduct(sources);
  const expected = name === "identity" ? identityFacade : runtimeManifests.wasmEntropy;
  return (enabled, wasmTarget) => {
    if (standalone && digest === expected && wasmBackend(enabled, wasmTarget)) return "wasm";
    if (!providerFreeRow(name, digest, enabled, wasmTarget)) return;
    return facade ? "facade" : "jose";
  };
}

// Only reviewed manifests can authorize a provider refusal.
/** @param {import("./rust-targets.mjs").Sources} sources @param {string} manifest @param {string} root
 * @returns {((enabled:string[], wasmTarget:boolean)=>IdentityGuard|undefined)|undefined} */
export function identityProvider(sources, manifest, root) {
  const members = new Map([
    ["dispatch", "a4d8670c9a17a8a6112ca6c7a0d30e27c6acbd665aa1d6f0befa419327cf2c7d"],
    ["mdoc", "588bdd36a51a780572c0bfa094ecba1e9961636da76d7cfe73cc7940ea888bd2"],
    ["openid4vci-http-client", "efd74fda8b2bbf80c0743acfe4a0089eb203a56c6bcb0a384ec40b579c8a507d"],
    ["openid4vp-product", "ff5492af20c5c07a3b8249dda95ad2bfd3f9e052c8d372b1862ee9c0b92d3abf"],
    ["provider", "103acd7407b883b7f9ec2ee157eea4e42c819d9b927afb43190116e71cccead3"],
  ]);
  if (!sources.trackedFiles.has("Cargo.toml") ||
      !sources.trackedFiles.has(manifest) || !sources.trackedFiles.has(root) ||
      createHash("sha256").update(sources.readText("Cargo.toml")).digest("hex") !==
        "2ccb7696514162b50580d32e8e1451ccf4107971859eaed20dab2f45706a5a3f") return;
  const digest = createHash("sha256").update(sources.readText(manifest)).digest("hex");
  const standalone = standaloneBackends(sources);
  if (manifest === "bindings/wasm/Cargo.toml") {
    if (!standalone || root !== "bindings/wasm/src/lib.rs" ||
        digest !== "1c38771cc104e53882a0fe684288b672c31c3358987551b2e9f942cdc7bfcfca") return;
    return (enabled, wasmTarget) => wasmTarget === false && bindingRow(enabled) ? "binding" : undefined;
  }
  const name = manifest.split("/")[1];
  if (!name || manifest !== "crates/" + name + "/Cargo.toml" || root !== "crates/" + name + "/src/lib.rs") return;
  if (name === "identity" || name === "runtime") {
    return runtimeProvider(sources, name, digest, standalone);
  }
  if (digest !== providerManifest(sources, name, members.get(name))) return;
  if (standalone && name === "openid4vp-product") {
    if (digest === forwardedProduct) return productProvider;
    if (guardedProduct(sources)) return (enabled, wasm) => productProvider(enabled, wasm, true);
  }
  return (enabled, wasmTarget) => {
    if (standalone && ["dispatch", "provider", "mdoc", "openid4vci-http-client"].includes(name) &&
        wasmBackend(enabled, wasmTarget)) return "wasm";
    if (name === "mdoc") return enabled.includes("openid4vp") &&
      enabled.every(flag => flag === "openid4vp" || flag === "default") ? "jose" : undefined;
    if (enabled.length) return;
    return name === "provider" ? "provider" : "jose";
  };
}

// A target-selected reader can enable JOSE without selecting a provider
// for dispatch. Only that exact mdoc row can be rejected by dispatch.
/** @param {readonly string[]} enabled @param {boolean} wasmTarget @param {boolean} [guarded]
 * @returns {IdentityGuard|undefined} */
export function productProvider(enabled, wasmTarget, guarded = false) {
  if (typeof wasmTarget !== "boolean") return;
  if (!enabled.length) return "jose";
  if (enabled.length === 1 && enabled[0] === "mdoc") return guarded ? "dispatch" : "jose";
  // The target-selected reader also activates native crypto on the host.
  // That mixed row must compile locally even when wasm is requested.
  if (wasmBackend(enabled, wasmTarget) && (enabled.length === 1 ||
      !guarded && enabled.length === 2 && enabled[0] === "mdoc")) return "wasm";
}

// The binding enables Crypto's Wasm backend unconditionally, even when
// the optional runtime is absent. These are its three closed Cargo rows.
/** @param {readonly string[]} enabled */
function bindingRow(enabled) {
  return enabled.length === 0 || enabled.length === 1 && enabled[0] === "identity-runtime" ||
    enabled.length === 2 && enabled[0] === "default" && enabled[1] === "identity-runtime";
}

// Match the complete Cargo feature closure, including implicit optional
// dependencies. The facade's OpenID integration also activates mdoc.
// A host JOSE refusal cannot explain a missing Wasm entropy backend.
// These rows still need a real rejection at the pinned JOSE source site.
/** @param {"identity"|"runtime"} member @param {string} digest
 * @param {readonly string[]} enabled @param {boolean} wasmTarget */
export function providerFreeRow(member, digest, enabled, wasmTarget) {
  if (typeof wasmTarget !== "boolean") return false;
  if (member === "runtime") {
    if (digest !== runtimeManifests.wasmEntropy && (wasmTarget || digest !== runtimeManifests.original)) return false;
    return !enabled.length || enabled.length === 1 && enabled[0] === "reallyme-trust";
  }
  if (member !== "identity" || digest !== identityFacade) return false;
  return !enabled.length || enabled[0] === "mdoc" &&
    (enabled.length === 1 || enabled.length === 2 && enabled[1] === "mdoc-openid4vp");
}

const cryptoDependency = { path: "/crypto/crates/crypto", member: "reallyme-crypto@0.6.1" };
const identityDependencies = {
  jose: { path: "/jose/crates/jose", member: "reallyme-jose@0.10.1" },
  provider: { path: "/wallet/crates/proto-codec", member: "reallyme-wallet-proto-codec@0.5.0" },
  wasm: cryptoDependency,
  binding: cryptoDependency,
};

/** @param {string} workspace @param {Record<string,unknown>} event @param {Record<string,unknown>} target
 * @param {Record<string,unknown>} message @param {Record<string,unknown>} span */
function siblingIssuer(workspace, event, target, message, span) {
  const issuer = dirname(workspace) + "/openid4vci/crates/issuer";
  return event.package_id === "path+file://" + issuer + "#openid4vci-issuer@0.6.0" &&
    event.manifest_path === issuer + "/Cargo.toml" && target.src_path === issuer + "/src/lib.rs" &&
    span.file_name === target.src_path && message.message === issuerMessage && guardSite(span, 14, [issuerError]) && "issuer";
}

// A workspace diagnostic uses a relative span, unlike the external JOSE guard.
/** @param {string} workspace @param {Record<string, unknown>} event
 * @param {Record<string, unknown>} target @param {Record<string, unknown>} message
 * @param {Record<string, unknown>} span */
function dispatchSite(workspace, event, target, message, span) {
  const member = workspace + "/crates/dispatch";
  return event.package_id === "path+file://" + member + "#reallyme-identity-dispatch@0.1.0" &&
    event.manifest_path === member + "/Cargo.toml" && target.name === "reallyme_identity_dispatch" &&
    target.src_path === member + "/src/lib.rs" && span.file_name === "crates/dispatch/src/lib.rs" &&
    message.message === dispatchMessage && guardSite(span, 10, ['compile_error!("' + dispatchMessage + '");']) &&
    "dispatch";
}

// Identity uses pinned path dependencies. Cargo reports their absolute
// source paths, unlike guards compiled inside the consumer workspace. The
// caller has already authenticated the complete sibling plan and root lock.
/** @param {IdentityGuard} expected @param {string} workspace
 * @param {Record<string, unknown>} event @param {Record<string, unknown>} target
 * @param {Record<string, unknown>} message @param {Record<string, unknown>} span */
function identityRejection(expected, workspace, event, target, message, span) {
  if (!workspace.endsWith("/identity") || !Array.isArray(target.kind) ||
      target.kind.length !== 1 || target.kind[0] !== "lib") return false;
  if (expected === "dispatch") return dispatchSite(workspace, event, target, message, span);
  if (expected === "provider-jose") {
    return dependencyGuard(target.name === "reallyme_jose" ? "jose" : "provider", workspace, event, target, message, span);
  }
  if (expected === "facade") {
    if (target.name === "openid4vci_issuer") return siblingIssuer(workspace, event, target, message, span);
    expected = target.name === "reallyme_jose" ? "jose" : "provider";
  }
  return dependencyGuard(expected, workspace, event, target, message, span);
}

/** @param {keyof typeof identityDependencies} expected @param {string} workspace
 * @param {Record<string,unknown>} event @param {Record<string,unknown>} target
 * @param {Record<string,unknown>} message @param {Record<string,unknown>} span */
function dependencyGuard(expected, workspace, event, target, message, span) {
  if (!Object.hasOwn(identityDependencies, expected)) return false;
  const { path, member } = identityDependencies[expected];
  const root = dirname(workspace) + path;
  if (event.package_id !== "path+file://" + root + "#" + member || event.manifest_path !== root + "/Cargo.toml" ||
      target.src_path !== root + "/src/lib.rs" || span.file_name !== target.src_path) return false;
  if (identityDependencies[expected] === cryptoDependency) return cryptoSite(target, message, span) && expected;
  if (expected === "jose") {
    return target.name === "reallyme_jose" && message.message === joseMessage &&
      guardSite(span, 32, ['compile_error!("' + joseMessage + '");']) && "jose";
  }
  return target.name === "reallyme_wallet_proto_codec" && message.message === codecMessage &&
    guardSite(span, 12, ["compile_error!(", '    "' + codecMessage + '"', ");"]) && "provider";
}

/** @param {Record<string, unknown>} event @param {string} workspace @param {IdentityGuard} [identity] */
function providerRejection(event, workspace, identity) {
  const { message, target, package_id: id } = event;
  if (event.reason !== "compiler-message" || !object(message) || !object(target) ||
      message.level !== "error" || message.code !== null || !Array.isArray(message.spans) ||
      message.spans.length !== 1) return false;
  const [span] = message.spans;
  if (!object(span) || span.expansion !== null || typeof target.src_path !== "string") return false;
  if (identity) return identityRejection(identity, workspace, event, target, message, span);
  return runtimeGuard(id, target, message, span, workspace);
}

/** @param {unknown} id @param {Record<string,unknown>} target @param {Record<string,unknown>} message
 * @param {Record<string,unknown>} span @param {string} workspace */
function runtimeGuard(id, target, message, span, workspace) {
  if (typeof target.src_path !== "string") return false;
  if (id === registry + "reallyme-crypto@0.6.1") {
    return target.src_path.endsWith("/reallyme-crypto-0.6.1/src/lib.rs") && cryptoSite(target, message, span) && "wasm";
  }
  if (id === registry + "reallyme-jose@0.10.1") {
    return target.name === "reallyme_jose" && target.src_path.endsWith("/reallyme-jose-0.10.1/src/lib.rs") &&
      span.file_name === target.src_path && message.message === joseMessage &&
      guardSite(span, 32, ['compile_error!("' + joseMessage + '");']) && "jose";
  }
  return workspaceGuard(id, target, message, span, workspace);
}

/** @param {unknown} id @param {Record<string,unknown>} target @param {Record<string,unknown>} message
 * @param {Record<string,unknown>} span @param {string} workspace */
function workspaceGuard(id, target, message, span, workspace) {
  if (id === "path+file://" + workspace + "/crates/issuer#openid4vci-issuer@0.6.0") {
    return target.name === "openid4vci_issuer" && target.src_path === workspace + "/" + issuerPath &&
      span.file_name === issuerPath && message.message === issuerMessage && guardSite(span, 14, [issuerError]) && "issuer";
  }
  if (id !== "path+file://" + workspace + "/crates/proto-codec#reallyme-wallet-proto-codec@0.5.0") return false;
  return target.name === "reallyme_wallet_proto_codec" && target.src_path === workspace + "/" + codecPath &&
    span.file_name === codecPath && message.message === codecMessage &&
    guardSite(span, 12, ["compile_error!(", '    "' + codecMessage + '"', ");"]) && "provider";
}

/** @param {Record<string,unknown>} target @param {Record<string,unknown>} message
 * @param {Record<string,unknown>} span */
function cryptoSite(target, message, span) {
  const lines = [
    "reallyme-crypto's `wasm` backend lane must be checked with",
    "`--target wasm32-unknown-unknown`. Host builds should use the `native`",
    "backend lane, or include `native` when running all-feature host checks.",
  ];
  return target.name === "reallyme_crypto" && typeof target.src_path === "string" &&
    span.file_name === target.src_path &&
    message.message === lines.join(" ") && guardSite(span, 28, [
      "compile_error!(", '    "' + lines[0] + " \\", "     " + lines[1] + " \\", "     " + lines[2] + '"', ");",
    ]);
}

// A local crate controls its own version, path and error text. Require the
// actual guard at the reported site in the tracked source, before any items.
/** @param {import("./rust-targets.mjs").Sources} sources */
export function walletProviderGuard(sources) {
  if (!sources.trackedFiles.has(codecPath)) return false;
  const lines = sources.readText(codecPath).split("\n", 14);
  return lines.slice(0, 10).every(line => !line.trim() || line.startsWith("//")) &&
    lines[10] === '#[cfg(not(any(feature = "native", feature = "wasm")))]' &&
    lines[11] === "compile_error!(" && lines[12] === '    "' + codecMessage + '"' && lines[13] === ");";
}

// The complementary cfg covers every product item. The private caller
// module can follow it only behind Rust's test gate. Its presence supplies
// no evidence for a production declaration or an alternate implementation.
/** @param {import("./rust-targets.mjs").Sources} sources */
export function issuerProviderGuard(sources) {
  if (!sources.trackedFiles.has(issuerPath) || !sources.trackedFiles.has("crates/issuer/src/issuer_api.rs")) return false;
  const lines = sources.readText(issuerPath).split("\n");
  if (lines.slice(0, 12).some(line => line.trim() && !line.startsWith("//"))) return false;
  const guard = [
    '#[cfg(not(any(feature = "native", feature = "wasm")))]', issuerError, "",
    issuerGuard, 'include!("issuer_api.rs");', "",
  ].join("\n");
  const body = lines.slice(12).join("\n");
  if (body === guard) return true;
  const caller = "crates/issuer/src/operation_api_tests.rs";
  return body === guard + "\n#[cfg(test)]\nmod operation_api_tests;\n" &&
    sources.trackedFiles.has(caller) && !sources.generated?.has(caller) &&
    !sources.trackedFiles.has("crates/issuer/src/operation_api_tests/mod.rs");
}

// Keep the availability observation unconditional. Only the generated call
// must follow the inclusion guard, or it would introduce unresolved symbols
// into the negative build and mask the original compiler rejection.
/** @param {string} scope @param {boolean} guarded */
export function issuerProbeGuard(scope, guarded) {
  return guarded && scope === issuerPath ? issuerGuard + "\n" : "";
}

/** @param {string} workspace @param {ProviderGuards} [guards] */
export function configurationErrors(workspace, guards = {}) {
  /** @type {Set<ReturnType<typeof providerRejection>>} */
  const errors = new Set([]);
  let finished = false;
  let invalid = false;
  return {
    /** @param {Record<string,unknown>} event */
    observe(event) {
      if (finished) invalid = true;
      if (event.reason === "build-finished") {
        finished = true;
        invalid ||= event.success !== false;
      } else if (event.reason === "compiler-message") {
        if (!object(event.message) || !Array.isArray(event.message.spans)) invalid = true;
        else if (event.message.level === "error") {
          const failure = providerRejection(event, workspace, guards.identity);
          if (errors.has(failure)) invalid = true;
          errors.add(failure);
        } else if (typeof event.message.level !== "string" ||
            !["note", "warning", "help", "failure-note"].includes(event.message.level)) invalid = true;
      } else if (event.reason !== "compiler-artifact" && event.reason !== "build-script-executed") invalid = true;
    },
    /** @returns {Rejection|undefined} */
    rejection() {
      if (!finished || invalid || errors.has(false) || !errors.size) return;
      // The first failed dependency depends on Cargo scheduling. With
      // --keep-going every independent refusal must be observed.
      if (guards.identity === "provider-jose") return pairedRuntime(errors);
      if (guards.identity === "facade") return completeFacade(errors);
      return individualRejection(guards, errors);
    },
  };
}

/** @param {ProviderGuards} guards @param {ReadonlySet<ReturnType<typeof providerRejection>>} errors
 * @returns {Rejection|undefined} */
function individualRejection(guards, errors) {
  if (errors.has("dispatch")) return errors.size === 1 ? "dispatch" : undefined;
  if (errors.has("binding")) return errors.size === 1 ? "binding" : undefined;
  if (errors.has("wasm")) return errors.size === 1 ? "wasm" : undefined;
  if (errors.has("issuer")) return guards.issuer && errors.size === 1 ? "issuer" : undefined;
  if (!errors.has("provider")) return errors.has("jose") ? "jose" : undefined;
  if (!guards.wallet && guards.identity !== "provider") return;
  return errors.has("jose") ? "provider-jose" : "provider";
}

// Cargo may finish parallel jobs in either order. Match each summary once
// against an independently authenticated rustc rejection. Even a known
// package can fail for an unrelated reason in the same invocation.
/** @param {Rejection} rejection @param {string} stderr */
function matchingSummaries(rejection, stderr) {
  if (typeof stderr !== "string" || !Object.hasOwn(rejectedPackages, rejection)) return false;
  const expected = new Set(rejectedPackages[rejection]);
  for (const line of stderr.split(/\r?\n/u)) {
    if (!line || /^ +(?:Checking|Compiling|Blocking|Fresh) /u.test(line) || line.startsWith("warning: ")) continue;
    const name = /^error: could not compile `([a-z\d-]+)` \(lib\) due to 1 previous error(?:; \d+ warnings? emitted)?$/u.exec(line)?.[1];
    if (!name || !expected.delete(name)) return false;
  }
  return !expected.size;
}

/** @param {string[]} features @param {string[]} enabled @param {boolean} wasm */
function dispatchDisposition(features, enabled, wasm) {
  if (typeof wasm !== "boolean" || enabled.length !== 1 || enabled[0] !== "mdoc" ||
      features.length !== 4 || !["default", "mdoc", "native", "wasm"].every(name => features.includes(name))) return {};
  return { unsupportedProvider: true };
}

// Only the original invocation can establish that a target is unsupported.
// In particular a failure induced by an inactivity probe must never count.
/** @param {Rejection|undefined} rejection @param {number} status @param {string[]} features
 * @param {string[]} enabled @param {boolean} wasm @param {string} stderr */
export function runtimeDisposition(rejection, status, features, enabled, wasm, stderr) {
  if (!rejection || status !== 101 || enabled.includes("native") || !matchingSummaries(rejection, stderr)) return {};
  if (rejection === "dispatch") return dispatchDisposition(features, enabled, wasm);
  if (rejection === "facade" && !providerFreeRow("identity", identityFacade, enabled, wasm)) return {};
  if (rejection === "binding") {
    if (wasm !== false || !bindingRow(enabled) || features.length !== 2 ||
        !features.includes("default") || !features.includes("identity-runtime")) return {};
    return { requiresWasm: /** @type {const} */ ("binding") };
  }
  if (rejection === "wasm" && wasmBackend(enabled, wasm)) return { requiresWasm: true };
  if (rejection !== "wasm" && features.includes("native") && !enabled.includes("wasm")) {
    return { unsupportedProvider: true, ...(rejection === "jose" ? { unsupportedJose: true } : {}) };
  }
  return {};
}

/** @param {ReadonlySet<ReturnType<typeof providerRejection>>} errors */
function pairedRuntime(errors) {
  if (errors.size === 2 && errors.has("provider") && errors.has("jose")) return "provider-jose";
}

/** @param {ReadonlySet<ReturnType<typeof providerRejection>>} errors */
function completeFacade(errors) {
  if (errors.size === 3 && errors.has("issuer") && errors.has("jose") && errors.has("provider")) return "facade";
}

/** @param {IdentityGuard | false | undefined} guard */
export function providerArguments(guard) {
  return guard && guard !== "binding" && guard !== "wasm" ? ["--keep-going"] : [];
}
