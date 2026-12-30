// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, mkdtempSync, openSync, opendirSync, readSync, realpathSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import { clientLock, executableGraph, optionalLock, standaloneLock } from "./rust-identity-builds.mjs";

/** @typedef {Record<string,unknown>} Entry */
const owner = "conformance/native-trusted-list-host";
const trustManifest = owner + "/Cargo.toml";
const shim = "ssi/crates/trust/tsl-xmlsec-sys";
const sys = "identity-trust-tsl-xmlsec-sys";
const wrapper = "b0b0248284a99f52e6cc0e0103fa94a83fd34248ea0a6d74d43291bfcb9d6811";

// The SDK, compiler, XMLSec headers and library form a single build input.
// Never accept a link path or output from a different toolchain. Each pair
// of deterministic archives differs only in the object's mode (0644 or 0600).
const builds = {
  "27.2": {
    version: "1.3.13", abi: "10313",
    headers: "69e8529fe1e002a9ae45c07bbb903c65d88e75299ddfa3341277b5eef7e382a1",
    binaries: "c0f49a532b81276554d57f41bcd6a93f2f42047443d8c0b9b1fe901057603a42",
    descriptors: "c6675d5612078e083c5aab5ec743c89889f7b74e517c1d0d2ab6a77b36e2be4c",
    object: "78d6961d9b99dbd61adaae020f71a0ad1f2a9d133e3075d4586963001a444583",
    archives: [
      "938a4a14e103b0c31e21ad652714668a1d6c9bb700b610bc0c256a6a2681a1f2",
      "23520ba27055462a1fbfbf31c1c8b050a5f03e3cb3ae4aac4e38ac00f81c17f8",
    ],
  },
  "27.3": {
    version: "1.3.14", abi: "10314",
    headers: "20aac8eafc30780abb45c685e8f0efdf3fd5edde81acd7e42525d465b05f08bf",
    binaries: "b96b10fdd084601741a34b238cf265156fe7ede8cbe92bdd81956efff18a3220",
    descriptors: "304f8cca5c9bc8bc5b1ba8a7d7ed1f84e9ba437f6b5f8f0331372aee2f85ebec",
    object: "8de4ce346960a49e2649a4439d79c3340ce238cd8498456d22a07685be35cf64",
    archives: [
      "3182b7ead779b980f4c4a8d38ff830876c432931d48bcccb191c8cb8b5859c6d",
      "17463622f8019f5fbe8faedb25262e19e2caf23b7c3b9deedae262ba929d10e8",
    ],
  },
};
/** @typedef {keyof typeof builds} Release */
/** @typedef {Trust & {readonly release: Release}} NativeTrust */

/** @param {string | undefined} hash @param {Release} release */
export function reviewedTrustArchive(hash, release) {
  return !!hash && Object.hasOwn(builds, release) && builds[release].archives.includes(hash);
}

/** @param {Release} release @param {string|undefined} source
 * @param {string|undefined} object @param {string|undefined} archive */
export function reviewedTrustOutput(release, source, object, archive) {
  return source === wrapper && reviewedTrustArchive(archive, release) && builds[release].object === object;
}

// The compiler sees the reviewed Git tree, never an installed copy of the
// wrapper. The build script reads three schemas outside its own package.
const inputs = [
  "tsl-xmlsec-sys/Cargo.toml", "tsl-xmlsec-sys/build.rs", "tsl-xmlsec-sys/build_macos.rs",
  "tsl-xmlsec-sys/src/abi.rs", "tsl-xmlsec-sys/src/generated/abi_symbols_api.rs",
  "tsl-xmlsec-sys/src/wrapper.c.in", "tsl-xmlsec/schemas/19612_xsd.xsd",
  "tsl-xmlsec/schemas/xml.xsd", "tsl-xmlsec/schemas/xmldsig-core-schema.xsd",
];

/** @param {string} path @param {number} limit */
function digest(path, limit) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > limit) return;
    const hash = createHash("sha256");
    const bytes = Buffer.alloc(65536);
    let remaining = info.size;
    while (remaining > 0) {
      const count = readSync(fd, bytes, 0, Math.min(remaining, bytes.length), null);
      if (!count) return;
      hash.update(bytes.subarray(0, count));
      remaining -= count;
    }
    if (!readSync(fd, bytes, 0, 1, null)) return hash.digest("hex");
  } finally {
    closeSync(fd);
  }
}

/** @param {string} base @param {string[]} files @param {number} limit */
function fingerprint(base, files, limit) {
  const hash = createHash("sha256");
  for (const file of files) {
    const value = digest(join(base, file), limit);
    if (!value) return;
    hash.update(file).update("\0").update(value);
  }
  return hash.digest("hex");
}

// Both the nested workspace and its parent must have the reviewed graph.
// The client and vector dependency changes are outside Trust. These
// root locks require the same independent lock and executable graph.
const standaloneTrust = {
  nested: "d19ff2931b067b2b4d9c014a794e88640f3f37c55b965615673b231f23de20b7",
  graph: "f4f3ed736ef4a9223f376bf7935acef26a72ab85cc625d5ba01f924b1923bae5",
};

// A matching lock without the corresponding normal dependency edges is
// insufficient, even if Cargo resolves it without any registry updates.
const plans = new Map([
  ["5c7418e45d05615c9b7e0569e59769cc3c18c1698e5a62124229d19ae30b4bd4", {
    nested: "516a70253ba8357e8e93137e008064517fdad78368e05178a886cec37c928ead",
    graph: "7b5ed27bda2a53070aba08bec9f5dd86751408555199e37e578cfa62880c838e",
  }],
  ["32f5d52c8526a06be57e0c1d5204ddbd9ade41b746ca01ac908a27587abd3ff5", {
    nested: "7577f03c8c822e7c9fef10e4bcdda4a61c871dc2a24ad271b2cdf106cb296a22",
    graph: "7a737915aefccf370df44d6637887066b3f60d820ff7e37f249d8d008c0c7d05",
  }],
  [standaloneLock, standaloneTrust],
  [clientLock, standaloneTrust],
  [optionalLock, standaloneTrust],
]);

/** @param {string} parent @param {string} nested @param {string} manifest @param {string} graph */
export function trustPlan(parent, nested, manifest, graph) {
  const plan = plans.get(parent);
  return !!plan && plan.nested === nested && plan.graph === graph &&
    manifest === "6d8793469e01f6238fd11fcf67dc8a9dbbc22a8291d2007a02c7dabb1c395d82";
}

/** @param {string} dir @param {string} member */
function packageId(dir, member) {
  return "path+" + pathToFileURL(dir).href + "#" + member;
}

/** @param {Entry} graph @param {string} base @param {string} id @param {string} lock
 * @param {string} manifest @param {string} root */
function trustWorkspace(graph, base, id, lock, manifest, root) {
  if (lock !== owner + "/Cargo.lock" || manifest !== trustManifest || root !== owner + "/src/lib.rs") return;
  const dir = join(base, "identity");
  const workspace = join(dir, owner);
  if (graph.workspace_root !== workspace || id !== packageId(workspace, "identity-trust-list-composition@0.0.0")) return;
  if (!trustPlan(digest(join(dir, "Cargo.lock"), 1048576) ?? "", digest(join(dir, lock), 1048576) ?? "",
      digest(join(dir, manifest), 65536) ?? "", executableGraph(graph, base, id, false) ?? "") ||
      fingerprint(join(base, "ssi/crates/trust"), inputs, 1048576) !== "0763561c592867f779e29e606f90670e5a923e408d33b3517982f200c2b8c2ae") return;
  const path = join(base, shim);
  return { workspace, path, id: packageId(path, sys + "@0.10.0") };
}

/** @typedef {NonNullable<ReturnType<typeof trustWorkspace>>} Trust */

// Absence is valid only outside the reviewed harness. A mismatched lock
// or missing builder must never fall through as an ordinary Rust package.
/** @param {Entry} graph @param {string} base @param {string} id @param {string} lock
 * @param {string} manifest @param {string} root @param {boolean} identity */
export function reviewedTrust(graph, base, id, lock, manifest, root, identity) {
  if (!identity || manifest !== trustManifest) return;
  return trustWorkspace(graph, base, id, lock, manifest, root) ?? null;
}

/** @param {Trust|undefined} trust @param {boolean} approved @param {boolean} worker @param {ReadonlySet<string>} needed */
export function authorizedTrust(trust, approved, worker, needed) {
  return !trust || approved && !worker && needed.has(trust.id);
}
/** @param {Trust} trust @param {Entry} pkg @param {Entry} target */
export function trustBuilder(trust, pkg, target) {
  return pkg.id === trust.id && pkg.name === sys && pkg.source === null && pkg.version === "0.10.0" &&
    pkg.manifest_path === join(trust.path, "Cargo.toml") && target.src_path === join(trust.path, "build.rs") &&
    target.name === "build-script-build" && target.edition === "2021" &&
    Array.isArray(target.kind) && target.kind.length === 1 && target.kind[0] === "custom-build" &&
    Array.isArray(target.crate_types) && target.crate_types.length === 1 && target.crate_types[0] === "bin";
}

// Native tool flags come from pkg-config, not just from Rust source.
// Use only the reviewed host toolchain and a private search directory
// containing the six verified package descriptors. Other hosts fail closed.
const developer = "/Applications/Xcode.app/Contents/Developer";
const tools = developer + "/Toolchains/XcodeDefault.xctoolchain/usr/bin";
const cellar = "/opt/homebrew/Cellar";
/** @param {Release} release */
function xmlRoot(release) {
  return cellar + "/libxmlsec1/" + builds[release].version;
}
const libxml = cellar + "/libxml2/2.15.4";
const openssl = cellar + "/openssl@4/4.1.1";
const pkgconf = cellar + "/pkgconf/3.0.11";
const sdkPackages = "/opt/homebrew/Library/Homebrew/os/mac/pkgconfig/27";
/** @param {Release} release */
function toolchain(release) {
  const build = builds[release];
  const xml = xmlRoot(release);
  const host = Object.freeze({
    SDKROOT: developer + "/Platforms/MacOSX.platform/Developer/SDKs/MacOSX" + release + ".sdk",
    CC: tools + "/clang",
    AR: tools + "/ar",
    OTOOL: tools + "/llvm-otool",
    PKG_CONFIG: pkgconf + "/bin/pkgconf",
    ZERO_AR_DATE: "1",
    CARGO_BUILD_JOBS: "2",
  });
  const binaries = [
    host.CC, host.AR, host.OTOOL, host.PKG_CONFIG, host.SDKROOT + "/SDKSettings.json",
    pkgconf + "/lib/libpkgconf.8.dylib", xml + "/lib/libxmlsec1." + build.abi + ".dylib",
    xml + "/lib/libxmlsec1-openssl." + build.abi + ".dylib", openssl + "/lib/libcrypto.4.dylib",
    cellar + "/libxml2/2.15.4/lib/libxml2.16.dylib",
  ];
  const descriptors = [
    xml + "/lib/pkgconfig/xmlsec1-openssl.pc", sdkPackages + "/libxml-2.0.pc", sdkPackages + "/libxslt.pc",
    ...["openssl", "libcrypto", "libssl"].map(name => openssl + "/lib/pkgconfig/" + name + ".pc"),
  ];
  return { host, binaries, descriptors, xml, build };
}

// Include search order matters. An additional header can shadow an SDK
// header even when none of the previously selected files has changed.
/** @param {string} directory @param {number} depth @param {string[]} names */
function headers(directory, depth, names) {
  if (depth > 4 || realpathSync(directory) !== directory) return false;
  const handle = opendirSync(directory);
  try {
    const start = names.length;
    for (let entry = handle.readSync(); entry; entry = handle.readSync()) {
      const file = join(directory, entry.name);
      if (names.length >= 256) return false;
      if (entry.isFile() && entry.name.endsWith(".h")) names.push(file);
      else if (!entry.isDirectory() || !headers(file, depth + 1, names)) return false;
    }
    return names.length > start;
  } finally {
    handle.closeSync();
  }
}

/** @param {string} xml @param {string} expected */
function verifiedHeaders(xml, expected) {
  /** @type {string[]} */
  const files = [];
  for (const root of [xml, libxml, openssl]) {
    /** @type {string[]} */
    const names = [];
    if (!headers(root + "/include", 0, names)) return false;
    files.push(...names.sort());
  }
  return fingerprint("/", files, 1048576) === expected;
}

/** @param {ReturnType<typeof toolchain>} tools */
function verifiedLibraries({ xml, build, binaries }) {
  return realpathSync("/opt/homebrew/opt/libxml2") === libxml &&
    realpathSync("/opt/homebrew/opt/openssl@4") === openssl &&
    realpathSync(xml + "/lib/libxmlsec1.dylib") === xml + "/lib/libxmlsec1." + build.abi + ".dylib" &&
    realpathSync(xml + "/lib/libxmlsec1-openssl.dylib") === xml + "/lib/libxmlsec1-openssl." + build.abi + ".dylib" &&
    realpathSync(libxml + "/lib/libxml2.dylib") === libxml + "/lib/libxml2.16.dylib" &&
    realpathSync(openssl + "/lib/libcrypto.dylib") === openssl + "/lib/libcrypto.4.dylib" &&
    verifiedHeaders(xml, build.headers) && fingerprint("/", binaries, 134217728) === build.binaries;
}

/** @param {Trust} trust */
export function trustEnvironment(trust) {
  if (process.platform !== "darwin" || process.arch !== "arm64") return;
  const root = realpathSync("/opt/homebrew/opt/libxmlsec1");
  /** @type {Release} */
  const release = root === xmlRoot("27.3") ? "27.3" : "27.2";
  const tools = toolchain(release);
  if (root !== tools.xml || !verifiedLibraries(tools)) return;
  const { build, host, descriptors } = tools;
  const directory = mkdtempSync(join(trust.workspace, ".native-"));
  const names = [];
  for (const file of descriptors) {
    const bytes = Buffer.alloc(8193);
    const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    try {
      if (!fstatSync(fd).isFile()) return;
      const count = readSync(fd, bytes);
      if (!count || count === bytes.length || readSync(fd, bytes, 0, 1, null)) return;
      const name = basename(file);
      writeFileSync(join(directory, name), bytes.subarray(0, count), { flag: "wx", mode: 0o400 });
      names.push(name);
    } finally {
      closeSync(fd);
    }
  }
  if (fingerprint(directory, names, 8192) !== build.descriptors) return;
  return { ...trust, release, env: { ...host, PKG_CONFIG_LIBDIR: directory } };
}

/** @param {unknown} actual @param {string[]} expected */
function matches(actual, expected) {
  return Array.isArray(actual) && actual.length === expected.length &&
    expected.every((value, i) => value === actual[i]);
}

// A successful Rust metadata build alone is not evidence that the native
// verifier was enabled. Check the exact emitted link plan and the actual
// wrapper, object and deterministic archive, including on cache hits.
/** @param {NativeTrust} trust @param {Entry} event */
export function trustDirectory(trust, event) {
  if (!Object.hasOwn(builds, trust.release) || event.reason !== "build-script-executed" || event.package_id !== trust.id ||
      typeof event.out_dir !== "string" || !matches(event.cfgs, []) || !matches(event.env, [])) return false;
  const root = join(trust.workspace, "target/debug/build", sys) + "/";
  const out = event.out_dir;
  if (!out.startsWith(root) || !/^[a-f0-9]{16}\/out$/u.test(out.slice(root.length)) ||
      !matches(event.linked_libs, ["static=meid_xmlsec_wrapper", "xmlsec1-openssl", "xmlsec1", "crypto", "xslt", "xml2"]) ||
      !matches(event.linked_paths, ["native=" + out, "native=/opt/homebrew/opt/libxml2/lib",
        "native=" + xmlRoot(trust.release) + "/lib", "native=/opt/homebrew/opt/openssl@4/lib"])) return false;
  return out;
}

/** @param {NativeTrust} trust @param {Entry} event */
function trustOutput(trust, event) {
  const out = trustDirectory(trust, event);
  if (!out) return false;
  try {
    return realpathSync(out) === out &&
      reviewedTrustOutput(trust.release, digest(join(out, "meid_xmlsec_wrapper.c"), 1048576),
        digest(join(out, "meid_xmlsec_wrapper.o"), 1048576), digest(join(out, "libmeid_xmlsec_wrapper.a"), 1048576));
  } catch {
    // The compiler can report an output directory with incomplete artifacts.
    return false;
  }
}

/** @param {NativeTrust|undefined} trust */
export function trustEvidence(trust) {
  let observed = 0;
  let verified = false;
  return {
    /** @param {Entry} event */
    observe(event) {
      if (trust && event.reason === "build-script-executed" && event.package_id === trust.id) {
        observed++;
        verified = observed === 1 && trustOutput(trust, event);
      }
    },
    complete: () => !trust || observed === 1 && verified,
  };
}
