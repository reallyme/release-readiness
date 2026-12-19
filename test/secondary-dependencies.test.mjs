// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { checkDependencyMaintenance, dependencyCommand, reviewDependencyVersions } from "../scripts/dependency-maintenance.mjs";
import { createVersionLookup, DependencyMaintenanceError } from "../scripts/dependency-versions.mjs";
import { secondaryInventory } from "../scripts/secondary-dependencies.mjs";

const npmPath = "packages/ts/package-lock.json";
const jvmPath = "packages/kotlin/gradle.lockfile";
const androidPath = "packages/android/gradle.lockfile";
const swiftPath = "Package.resolved";
const pinned = "a".repeat(40);
const integrity = `sha512-${Buffer.alloc(64, 1).toString("base64")}`;
const patched = "b".repeat(40);
const auditReport = { auditReportVersion: 2, vulnerabilities: {},
  metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0, total: 0 } } };
const errorCode = (code) => (error) => error instanceof DependencyMaintenanceError && error.code === code;
const npmDependencies = { "@reallyme/crypto": "^0.5.1" };

function fixture() {
  const files = new Map([
    ["packages/ts/package.json", JSON.stringify({ dependencies: npmDependencies })],
    [npmPath, JSON.stringify({ lockfileVersion: 3, packages: {
      "": { dependencies: npmDependencies },
      "node_modules/@reallyme/crypto": { version: "0.5.1", resolved: "https://registry.npmjs.org/@reallyme/crypto/-/crypto-0.5.1.tgz", integrity },
      "node_modules/@reallyme/crypto/node_modules/codec-alias": {
        name: "@reallyme/codec", version: "0.4.7", resolved: "https://registry.npmjs.org/@reallyme/codec/-/codec-0.4.7.tgz", integrity,
      },
    } })],
    [jvmPath, "# generated\nme.really:crypto:0.5.1=runtimeClasspath\norg.example:runtime:3.6.2=runtimeClasspath\nempty=\n"],
    [androidPath, "me.really:crypto-android:0.5.1=releaseRuntimeClasspath,testClasspath\norg.example:runtime:3.6.2=releaseRuntimeClasspath\n"],
    [swiftPath, JSON.stringify({ version: 3, pins: [
      { identity: "crypto", kind: "remoteSourceControl", location: "https://github.com/ReallyMe/crypto.git", state: { version: "0.5.1", revision: pinned } },
      { identity: "support", kind: "remoteSourceControl", location: "https://github.com/example/support", state: { version: "1.3.1", revision: patched } },
    ] })],
  ]);
  const context = { readText: (path) => files.get(path), readJson: (path) => JSON.parse(files.get(path)) };
  const queries = [];
  const requests = [];
  const root = process.cwd();
  const run = (command, args) => {
    assert.equal(command, "npm");
    assert.equal(args[0], "audit");
    return { stdout: JSON.stringify(auditReport) };
  };
  const fetchAdvisories = async (url, opts) => {
    assert.equal(url, "https://api.osv.dev/v1/querybatch");
    assert.equal(opts.method, "POST");
    assert.equal(opts.redirect, "error");
    queries.push(...JSON.parse(opts.body).queries);
    return Response.json({ results: JSON.parse(opts.body).queries.map(() => ({})) });
  };
  const lookup = async (kind, name) => {
    requests.push([kind, name]);
    const key = `${kind}:${name.toLowerCase()}`;
    const stable = ({
      "npm:@reallyme/crypto": ["0.7.9", "0.6.2", "1.0.0", "0.5.1", "0.5.3", "0.6.0"],
      "npm:@reallyme/codec": ["0.4.7", "0.4.8"],
      "maven:me.really:crypto": ["0.5.1", "0.6.0", "0.6.10", "0.6.9"],
      "maven:me.really:crypto-android": ["0.5.1", "0.5.2"],
      "maven:org.example:runtime": ["3.6.2", "3.6.5", "4.0.0"],
      "swift:reallyme/crypto": ["0.5.1", "0.5.4", "0.6.0"],
      "swift:example/support": ["1.3.1", "1.4.0"],
    })[key];
    assert(stable, key);
    const swiftRevisions = key === "swift:reallyme/crypto"
      ? new Map([["0.5.1", pinned]])
      : key === "swift:example/support"
        ? new Map([["1.3.1", patched]])
        : undefined;
    return { stable, published: stable, ...(swiftRevisions ? { revisions: swiftRevisions } : {}) };
  };
  const check = (options = {}) => checkDependencyMaintenance({
    context, trackedFiles: new Set(files.keys()), root, run, fetchAdvisories, lookup, ...options,
  });
  return { files, context, root, queries, requests, run, fetchAdvisories, check };
}

test("preflight checks each published Crypto channel independently and includes nested npm packages", async () => {
  const { check, queries, requests, files } = fixture();
  const original = new Map(files);
  const result = await check();
  assert.deepEqual(result.updates.map(({ kind, name, latest, path }) => [kind, name, latest, path]), [
    ["npm", "@reallyme/crypto", "0.5.3", npmPath],
    ["npm", "@reallyme/codec", "0.4.8", npmPath],
    ["maven", "me.really:crypto-android", "0.5.2", androidPath],
    ["maven", "org.example:runtime", "3.6.5", androidPath],
    ["maven", "org.example:runtime", "3.6.5", jvmPath],
    ["swift", "ReallyMe/crypto", "0.5.4", swiftPath],
    ["swift", "example/support", "1.4.0", swiftPath],
  ]);
  assert.deepEqual(result.observations.map(({ classification, kind, name, latest }) => [classification, kind, name, latest]), [
    ["pre-1.0-minor-upgrade", "npm", "@reallyme/crypto", "0.6.2"],
    ["major-upgrade", "npm", "@reallyme/crypto", "1.0.0"],
    ["major-upgrade", "maven", "org.example:runtime", "4.0.0"],
    ["pre-1.0-minor-upgrade", "maven", "me.really:crypto", "0.6.10"],
    ["major-upgrade", "maven", "org.example:runtime", "4.0.0"],
    ["pre-1.0-minor-upgrade", "swift", "ReallyMe/crypto", "0.6.0"],
  ]);
  assert.equal(result.checked, 7);
  assert.equal(requests.filter(([kind, name]) => kind === "maven" && name === "me.really:crypto").length, 1);
  assert.equal(queries.filter((query) => query.package?.name === "org.example:runtime").length, 1);
  assert.deepEqual(queries.filter((query) => query.commit).map(({ commit }) => commit), [pinned, patched]);
  assert.deepEqual(queries.filter((query) => query.package?.purl).map(({ package: pkg }) => pkg.purl), [
    "pkg:swift/github.com/reallyme/crypto@0.5.1", "pkg:swift/github.com/ReallyMe/crypto@0.5.1",
    "pkg:swift/github.com/example/support@1.3.1",
  ]);
  assert.deepEqual(files, original);
});

test("channel preflight reports unrelated compatible upgrades without blocking on them", async () => {
  const { check } = fixture();
  const result = await check({ releaseEcosystem: "npm" });
  assert.deepEqual(result.updates.map(({ name }) => name), ["@reallyme/crypto", "@reallyme/codec"]);
  assert.deepEqual(result.observations.map(({ classification, name }) => [classification, name]), [
    ["pre-1.0-minor-upgrade", "@reallyme/crypto"],
    ["major-upgrade", "@reallyme/crypto"],
    ["compatible-update-other-channel", "me.really:crypto-android"],
    ["major-upgrade", "org.example:runtime"],
    ["compatible-update-other-channel", "org.example:runtime"],
    ["pre-1.0-minor-upgrade", "me.really:crypto"],
    ["major-upgrade", "org.example:runtime"],
    ["compatible-update-other-channel", "org.example:runtime"],
    ["pre-1.0-minor-upgrade", "ReallyMe/crypto"],
    ["compatible-update-other-channel", "ReallyMe/crypto"],
    ["compatible-update-other-channel", "example/support"],
  ]);
  await assert.rejects(() => check({ releaseEcosystem: "npm", fetchAdvisories: async (_url, options) => Response.json({
    results: JSON.parse(options.body).queries.map((query) => query.commit ? { vulns: [{ id: "GHSA-swift-issue" }] } : ({})),
  }) }), errorCode("SECURITY_AUDIT_FAILED"));
});

test("a locally staged Gradle consumer still checks upstream libraries while its own candidate is unpublished", async () => {
  const { files, check, queries } = fixture();
  files.set(".github/release-readiness.json", JSON.stringify({ release: { maven: { manifests: ["packages/android/build.gradle.kts"] } } }));
  files.set("packages/android/build.gradle.kts", 'group = "me.really"\nversion = "0.8.1"\npublishing {\n  artifactId = "jose-android"\n}\n');
  files.set(androidPath, files.get(androidPath) + "me.really:jose-android:0.8.1=releaseRuntimeClasspath\n");
  const result = await check();
  assert.equal(result.updates.find(({ name }) => name === "me.really:crypto-android").latest, "0.5.2");
  assert(queries.some(({ package: pkg }) => pkg?.name === "me.really:jose-android"));
});

test("first-party freshness never crosses a compatible boundary and validates registry presence and Swift tag identity", () => {
  const npm = { kind: "npm", path: npmPath, name: "@reallyme/crypto", current: "0.0.3" };
  assert.deepEqual(reviewDependencyVersions([npm], new Map([["npm:@reallyme/crypto", {
    stable: ["0.0.3", "0.0.4", "0.1.0", "0.9.3", "0.10.1"], published: ["0.0.3", "0.0.4", "0.1.0", "0.9.3", "0.10.1"],
  }]]), []), {
    updates: [], held: [], observations: [{ ...npm, latest: "0.1.0", classification: "pre-1.0-minor-upgrade" }],
  });
  assert.throws(() => reviewDependencyVersions([npm], new Map([["npm:@reallyme/crypto", {
    stable: [], published: [],
  }]]), []), errorCode("SECONDARY_RELEASE_NOT_PUBLISHED"));
  const swift = { kind: "swift", path: swiftPath, name: "reallyme/crypto", current: "0.5.1", revision: pinned };
  assert.throws(() => reviewDependencyVersions([swift], new Map([["swift:reallyme/crypto", {
    stable: ["0.5.1"], published: ["0.5.1"], revisions: new Map([["0.5.1", patched]]),
  }]]), []), errorCode("SWIFT_RELEASE_REVISION_MISMATCH"));
});

test("secondary migration findings do not require or consume a compatible-update hold", () => {
  const dependency = { kind: "npm", path: npmPath, name: "@reallyme/crypto", current: "0.5.1" };
  const hold = { ...dependency, latest: "0.5.3", reason: "Await runtime compatibility confirmation", expires: "2027-01-01" };
  const versions = ["0.5.1", "0.5.3", "0.10.1", "0.9.3"];
  const releases = new Map([["npm:@reallyme/crypto", { stable: versions, published: versions }]]);
  const result = reviewDependencyVersions([dependency], releases, [hold]);
  assert.deepEqual(result.updates, []);
  assert.deepEqual(result.held, [{ ...hold, classification: "compatible-lockfile-update" }]);
  assert.deepEqual(result.observations, [{ ...dependency, latest: "0.9.3", classification: "pre-1.0-minor-upgrade" }]);
  assert.throws(() => reviewDependencyVersions([dependency], releases, [{ ...hold, latest: "0.9.3" }]),
    errorCode("UNUSED_DEPENDENCY_EXCEPTION"));
});

test("secondary stable majors allow minor updates and reject invalid registry candidates", () => {
  const dependency = { kind: "npm", path: npmPath, name: "@reallyme/crypto", current: "1.5.1" };
  const review = (stable) => reviewDependencyVersions([dependency], new Map([["npm:@reallyme/crypto", {
    stable, published: ["1.5.1"],
  }]]), []);
  assert.deepEqual(review(["0.6.9", "2.0.0", "1.6.0", "1.5.1"]), {
    updates: [{ ...dependency, latest: "1.6.0", classification: "compatible-lockfile-update" }],
    held: [],
    observations: [{ ...dependency, latest: "2.0.0", classification: "major-upgrade" }],
  });
  for (const versions of [null, [null], ["1.6.0-rc.1"], ["1.06.0"], ["1.6.0\n"], new Array(1)]) {
    assert.throws(() => review(versions), errorCode("INVALID_RELEASE_INVENTORY"));
  }
});

test("secondary advisories, partial or unavailable results and changed candidate inputs fail closed", async () => {
  const { check, files } = fixture();
  for (const [replacement, code] of [
    [{ vulns: [{ id: "GHSA-abcd-abcd-abcd" }] }, "SECURITY_AUDIT_FAILED"],
    [{ next_page_token: "another-page" }, "INCOMPLETE_OSV_RESULT"],
    [{ ignored: true }, "INVALID_OSV_RESULT"],
    [null, "INVALID_OSV_RESULT"],
  ]) {
    await assert.rejects(() => check({ fetchAdvisories: async (_url, options) => Response.json({
      results: JSON.parse(options.body).queries.map((_query, index) => index === 0 ? replacement : ({})),
    }) }), errorCode(code));
  }
  await assert.rejects(() => check({ fetchAdvisories: async () => new Response("", { status: 503 }) }),
    errorCode("DEPENDENCY_SERVICE_UNAVAILABLE"));
  await assert.rejects(() => check({ fetchAdvisories: async (_url, options) => {
    files.set(jvmPath, files.get(jvmPath) + "# changed\n");
    return Response.json({ results: JSON.parse(options.body).queries.map(() => ({})) });
  } }), errorCode("DEPENDENCY_CHECK_CHANGED_INPUTS"));
});

test("stale npm manifests and malformed Gradle lock entries fail before querying public services", async () => {
  const { files, check } = fixture();
  const manifest = files.get("packages/ts/package.json");
  files.set("packages/ts/package.json", JSON.stringify({ dependencies: { "@reallyme/crypto": "^0.5.2" } }));
  await assert.rejects(check, errorCode("NPM_LOCKFILE_MANIFEST_MISMATCH"));
  files.set("packages/ts/package.json", manifest);
  const lock = files.get(npmPath);
  const invalid = JSON.parse(lock);
  invalid.packages["node_modules/@reallyme/crypto"].version = { toString: null, valueOf: null };
  files.set(npmPath, JSON.stringify(invalid));
  await assert.rejects(check, errorCode("UNVERIFIED_NPM_DEPENDENCY"));
  files.set(npmPath, lock);
  files.set(jvmPath, "me.really:crypto:latest.release\n");
  await assert.rejects(check, errorCode("INVALID_GRADLE_LOCKFILE"));
});

test("removing a required dependency graph cannot turn an advisory check into a clean result", async () => {
  const { files, check } = fixture();
  const saved = files.get(npmPath);
  files.delete(npmPath);
  await assert.rejects(check, errorCode("UNREVIEWED_JAVASCRIPT_PROJECT"));
  files.set(npmPath, saved);
  files.delete(jvmPath);
  files.set("packages/kotlin/build.gradle.kts", 'dependencies { implementation("me.really:crypto:[0.5.1,0.6.0)") }\n');
  await assert.rejects(check, errorCode("UNREVIEWED_GRADLE_PROJECT"));
});

test("alternate lock scan covers tracked inputs and supplies resolved first-party packages", async () => {
  const path = "workspace/pnpm-lock.yaml";
  const run = (command, args) => {
    assert.equal(command, "osv-scanner");
    assert(args.includes("--all-packages"));
    assert.deepEqual(args.slice(-2), ["--lockfile", path]);
    return { stdout: JSON.stringify({ results: [{ source: { path, type: "lockfile" },
      packages: [{ package: { ecosystem: "npm", name: "@reallyme/crypto", version: "0.5.2" } }] }] }) };
  };
  const tracked = new Set([path]);
  const result = await secondaryInventory({}, tracked, process.cwd(), run);
  assert.equal(result.scannerAudits, 1);
  assert.deepEqual(result.dependencies, [{ kind: "npm", path, name: "@reallyme/crypto", current: "0.5.2" }]);
  await assert.rejects(() => secondaryInventory({}, tracked, process.cwd(), () => ({ stdout: '{"results":[]}' })),
    errorCode("UNVERIFIED_OSV_SCAN"));
});

test("Maven scanner accepts same-POM transitive metadata and blocks its advisories", async () => {
  const path = "pom.xml";
  const direct = { source: { path, type: "lockfile" },
    packages: [{ package: { ecosystem: "Maven", name: "me.really:crypto", version: "0.5.1" } }] };
  const transitive = { source: { path, type: "unknown" },
    packages: [{ package: { ecosystem: "Maven", name: "me.really:codec", version: "0.4.7" } }] };
  const scan = (results) => secondaryInventory({}, new Set([path]), process.cwd(), () => ({ stdout: JSON.stringify({ results }) }));
  const { dependencies } = await scan([direct, transitive]);
  assert.deepEqual(dependencies.map(({ name }) => name), ["me.really:crypto", "me.really:codec"]);
  await assert.rejects(() => scan([transitive]), errorCode("UNVERIFIED_OSV_SCAN"));
  transitive.packages[0].vulnerabilities = [{ id: "GHSA-example" }];
  await assert.rejects(() => scan([direct, transitive]), errorCode("SECURITY_AUDIT_FAILED"));
});

test("live registry adapters retain stable versions from npm, Maven Central and Swift tags separately", async () => {
  const dependencyRun = dependencyCommand(process.cwd());
  const run = (command, args, options) => command === "git"
    ? { stdout: `${pinned}\trefs/tags/v0.5.1\n${patched}\trefs/tags/0.5.2\n${pinned}\trefs/tags/v0.6.0-rc.1\n` }
    : dependencyRun(command, args, options);
  const urls = [];
  const lookup = createVersionLookup(run, { fetchRegistry: async (url, options) => {
    urls.push(url);
    assert.equal(options.redirect, "error");
    if (url.startsWith("https://registry.npmjs.org/")) return Response.json({ name: "@reallyme/crypto", versions: {
      "0.5.1": { version: "0.5.1" }, "0.5.2": { version: "0.5.2", deprecated: "Use the maintained build" },
      "0.5.3": { version: "0.5.3" }, "0.5.4-rc.1": {},
    } });
    return new Response(`<metadata><groupId>me.really</groupId><artifactId>crypto</artifactId>
      <versioning><versions><version>0.5.1</version><version>0.5.2-SNAPSHOT</version></versions></versioning></metadata>`);
  } });
  assert.deepEqual(await lookup("npm", "@reallyme/crypto"), { stable: ["0.5.1", "0.5.3"], published: ["0.5.1", "0.5.2", "0.5.3"] });
  assert.deepEqual(await lookup("maven", "me.really:crypto"), { stable: ["0.5.1"], published: ["0.5.1"] });
  assert.equal((await lookup("swift", "reallyme/crypto")).revisions.get("0.5.2"), patched);
  assert.deepEqual(urls, ["https://registry.npmjs.org/%40reallyme%2Fcrypto", "https://repo.maven.apache.org/maven2/me/really/crypto/maven-metadata.xml"]);
});

test("Maven metadata uses the publishing registry and retains only stable releases", async () => {
  const google = "https://dl.google.com/dl/android/maven2";
  const portal = "https://plugins.gradle.org/m2";
  const central = "https://repo.maven.apache.org/maven2";
  for (const [group, artifact, base] of [
    ["androidx.databinding", "databinding-common", google],
    ["com.android.application", "com.android.application.gradle.plugin", google],
    ["org.jlleitschuh.gradle", "ktlint-gradle", portal],
    ["org.jlleitschuh.gradle.ktlint", "org.jlleitschuh.gradle.ktlint.gradle.plugin", portal],
    ["org.jlleitschuh.gradle", "another-artifact", central],
    ["com.androidx", "library", central],
    ["androidxexample", "library", central],
  ]) {
    const requests = [];
    const lookup = createVersionLookup(dependencyCommand(process.cwd()), { fetchRegistry: async (url, options) => {
      requests.push([url, options.redirect]);
      const repeated = base === portal ? "<version>1.0.0</version>" : "";
      return new Response(`<metadata><groupId>${group}</groupId><artifactId>${artifact}</artifactId>
        <versioning><versions><version>1.0.0</version>${repeated}<version>1.1.0-beta</version>
        </versions></versioning></metadata>`);
    } });
    assert.deepEqual(await lookup("maven", `${group}:${artifact}`), { stable: ["1.0.0"], published: ["1.0.0"] });
    assert.deepEqual(requests, [[`${base}/${group.replaceAll(".", "/")}/${artifact}/maven-metadata.xml`, "error"]]);
  }
});

test("Maven failures never switch registries or relax duplicate checks outside the portal", async () => {
  for (const name of ["androidx.databinding:databinding-common", "org.jlleitschuh.gradle:ktlint-gradle", "me.really:crypto"]) {
    let requests = 0;
    const unavailable = createVersionLookup(dependencyCommand(process.cwd()), { fetchRegistry: async () => {
      requests += 1;
      return new Response(null, { status: 404 });
    } });
    await assert.rejects(() => unavailable("maven", name), errorCode("DEPENDENCY_SERVICE_UNAVAILABLE"));
    assert.equal(requests, 1);
  }
  for (const group of ["androidx.databinding", "me.really"]) {
    const lookup = createVersionLookup(dependencyCommand(process.cwd()), { fetchRegistry: async () =>
      new Response(`<metadata><groupId>${group}</groupId><artifactId>lib</artifactId><versioning><versions>
        <version>1.0.0</version><version>1.0.0</version></versions></versioning></metadata>`) });
    await assert.rejects(() => lookup("maven", `${group}:lib`), errorCode("INVALID_MAVEN_REGISTRY_RESPONSE"));
  }
});

test("unlisted Central releases require matching POM coordinates and retain newer index entries", async () => {
  const name = "net.sf.kxml:kxml2";
  const directory = "https://repo.maven.apache.org/maven2/net/sf/kxml/kxml2";
  const metadata = `<metadata><groupId>net.sf.kxml</groupId><artifactId>kxml2</artifactId>
    <versioning><versions><version>2.4.0</version></versions></versioning></metadata>`;
  const pom = `<project><groupId>net.sf.kxml</groupId><artifactId>kxml2</artifactId><version>2.3.0</version></project>`;
  const requests = [];
  const lookupFor = (source) => createVersionLookup(dependencyCommand(process.cwd()), {
    dependencies: ["2.3.0", "2.4.0", "2.3.0"].map((current) => ({ kind: "maven", name, current })),
    fetchRegistry: async (url, options) => {
      requests.push([url, options.redirect]);
      return new Response(url.endsWith("maven-metadata.xml") ? metadata : source);
    },
  });
  for (const source of [pom, pom.replace("<project>", '<project xmlns="http://maven.apache.org/POM/4.0.0">')]) {
    requests.length = 0;
    const result = await lookupFor(source)("maven", name);
    assert.deepEqual(result, { published: ["2.4.0", "2.3.0"], stable: ["2.4.0", "2.3.0"] });
    assert.deepEqual(requests, [
      [`${directory}/maven-metadata.xml`, "error"],
      [`${directory}/2.3.0/kxml2-2.3.0.pom`, "error"],
    ]);
  }
  for (const source of [
    pom.replace("net.sf.kxml", "other"), pom.replace("kxml2", "other"), pom.replace("2.3.0", "2.3.1"),
    pom.replace("</project>", "<version>2.3.0</version></project>"), `<!DOCTYPE project>${pom}`, "<project>",
  ]) {
    await assert.rejects(() => lookupFor(source)("maven", name), errorCode("DEPENDENCY_COMMAND_FAILED"));
  }
});

test("case-distinct Maven coordinates cannot share a cached registry response", async () => {
  const requests = [];
  const lookup = createVersionLookup(dependencyCommand(process.cwd()), { fetchRegistry: async (url) => {
    requests.push(url);
    const group = url.includes("/AndroidX/") ? "AndroidX" : "androidx";
    return new Response(`<metadata><groupId>${group}</groupId><artifactId>lib</artifactId>
      <versioning><versions><version>1.0.0</version></versions></versioning></metadata>`);
  } });
  await lookup("maven", "androidx:lib");
  await lookup("maven", "AndroidX:lib");
  assert.deepEqual(requests, [
    "https://dl.google.com/dl/android/maven2/androidx/lib/maven-metadata.xml",
    "https://repo.maven.apache.org/maven2/AndroidX/lib/maven-metadata.xml",
  ]);
});

test("npm and Gradle parent requirements bound compatible updates instead of blocking on unreachable same-major releases", async () => {
  const files = new Map([
    ["packages/ts/package.json", JSON.stringify({ dependencies: { parent: "^1.0.0" } })],
    [npmPath, JSON.stringify({
      lockfileVersion: 3,
      packages: {
        "": { dependencies: { parent: "^1.0.0" } },
        "node_modules/parent": {
          version: "1.0.0",
          dependencies: { "tilde-dep": "~1.2.3", "exact-dep": "2.1.0" },
        },
        "node_modules/tilde-dep": { version: "1.2.3" },
        "node_modules/exact-dep": { version: "2.1.0" },
      },
    })],
    ["packages/kotlin/build.gradle.kts", `dependencies {
      implementation("org.example:ranged:[3.6.0,3.7.0)")
      implementation("org.example:strict:1.4.0!!")
    }`],
    [jvmPath, "org.example:ranged:3.6.2=runtimeClasspath\norg.example:strict:1.4.0=runtimeClasspath\nempty=\n"],
  ]);
  const context = { readText: (p) => files.get(p), readJson: (p) => JSON.parse(files.get(p)) };
  const run = () => ({ stdout: JSON.stringify(auditReport) });
  const fetchAdvisories = async (_url, opts) =>
    Response.json({ results: JSON.parse(opts.body).queries.map(() => ({})) });
  const lookup = async (kind, name) => {
    const table = {
      "npm:parent": ["1.0.0"],
      "npm:tilde-dep": ["1.2.3", "1.2.9", "1.5.0"],
      "npm:exact-dep": ["2.1.0", "2.4.0"],
      "maven:org.example:ranged": ["3.6.2", "3.6.5", "3.8.0"],
      "maven:org.example:strict": ["1.4.0", "1.9.0"],
    };
    const stable = table[`${kind}:${name.toLowerCase()}`];
    assert(stable, `${kind}:${name}`);
    return { stable, published: stable };
  };
  const result = await checkDependencyMaintenance({
    context, trackedFiles: new Set(files.keys()), root: process.cwd(), run, fetchAdvisories, lookup,
  });
  // Only versions permitted by parent constraints become blocking compatible-lockfile-updates.
  assert.deepEqual(result.updates.map(({ kind, name, latest }) => [kind, name, latest]), [
    ["npm", "tilde-dep", "1.2.9"],
    ["maven", "org.example:ranged", "3.6.5"],
  ]);
  // Higher same-major versions blocked by parent constraints are reported as observations.
  assert.deepEqual(
    result.observations.map(({ classification, kind, name, latest }) => [classification, kind, name, latest]),
    [
      ["parent-constrained-update", "npm", "tilde-dep", "1.5.0"],
      ["parent-constrained-update", "npm", "exact-dep", "2.4.0"],
      ["parent-constrained-update", "maven", "org.example:ranged", "3.8.0"],
      ["parent-constrained-update", "maven", "org.example:strict", "1.9.0"],
    ],
  );
});

test("Kotlin ABI compatibility recognition enforces exact anchors, component set, and fails closed on ambiguity or drift", async () => {
  const abiModules = [
    "org.jetbrains.kotlin:kotlin-build-tools-api",
    "org.jetbrains.kotlin:kotlin-build-tools-cri-impl",
    "org.jetbrains.kotlin:kotlin-build-tools-impl",
    "org.jetbrains.kotlin:kotlin-compiler-embeddable",
    "org.jetbrains.kotlin:kotlin-compiler-runner",
    "org.jetbrains.kotlin:kotlin-daemon-client",
    "org.jetbrains.kotlin:kotlin-daemon-embeddable",
    "org.jetbrains.kotlin:kotlin-script-runtime",
    "org.jetbrains.kotlin:kotlin-stdlib",
  ];
  const runAbi = async (lines, extraVersions = []) => {
    const files = new Map([[jvmPath, [...lines, "empty="].join("\n")]]);
    const queries = [];
    const fetchAdvisories = async (_url, opts) => {
      queries.push(...JSON.parse(opts.body).queries);
      return Response.json({ results: JSON.parse(opts.body).queries.map(() => ({})) });
    };
    const lookup = async (_kind, name) => {
      const stable = name.startsWith("org.jetbrains.kotlin:")
        ? ["2.0.0", "2.2.0", "2.3.0", "2.4.0", "2.4.1", "2.5.0", ...extraVersions]
        : ["1.0.0", "1.1.0"];
      return { stable, published: stable };
    };
    const result = await checkDependencyMaintenance({
      context: { readText: (p) => files.get(p), readJson: (p) => JSON.parse(files.get(p)) },
      trackedFiles: new Set(files.keys()),
      root: process.cwd(),
      run: () => ({ stdout: "{}" }),
      fetchAdvisories,
      lookup,
    });
    return { result, queries };
  };

  // 1. Active 2.5.0, compatibility anchors 2.4.0, all nine components 2.4.0 -> Constrained.
  const validLines = [
    "org.jetbrains.kotlin:kotlin-compiler-embeddable:2.5.0=kotlinCompilerClasspath",
    ...abiModules.map((m) => `${m}:2.4.0=kotlinAbiValidationCompatClasspath`),
  ];
  const positive = await runAbi(validLines);
  assert.deepEqual(positive.result.updates, []);
  assert.equal(positive.result.observations.filter((o) => o.classification === "parent-constrained-update").length, 9);
  assert.ok(positive.queries.some((q) => q.package?.name === "org.jetbrains.kotlin:kotlin-stdlib" && q.version === "2.4.0"));

  // 2. Compatibility anchors 2.4.0, stdlib 2.3.0 -> Blocking.
  const staleStdlib = await runAbi([
    "org.jetbrains.kotlin:kotlin-compiler-embeddable:2.5.0=kotlinCompilerClasspath",
    ...abiModules.filter((m) => m !== "org.jetbrains.kotlin:kotlin-stdlib").map((m) => `${m}:2.4.0=kotlinAbiValidationCompatClasspath`),
    "org.jetbrains.kotlin:kotlin-stdlib:2.3.0=kotlinAbiValidationCompatClasspath",
  ]);
  assert.deepEqual(staleStdlib.result.updates.map((u) => [u.name, u.current]), [["org.jetbrains.kotlin:kotlin-stdlib", "2.3.0"]]);

  // 3. Compatibility anchors 2.4.0, daemon client 2.2.0 -> Blocking.
  const staleDaemon = await runAbi([
    "org.jetbrains.kotlin:kotlin-compiler-embeddable:2.5.0=kotlinCompilerClasspath",
    ...abiModules.filter((m) => m !== "org.jetbrains.kotlin:kotlin-daemon-client").map((m) => `${m}:2.4.0=kotlinAbiValidationCompatClasspath`),
    "org.jetbrains.kotlin:kotlin-daemon-client:2.2.0=kotlinAbiValidationCompatClasspath",
  ]);
  assert.deepEqual(staleDaemon.result.updates.map((u) => [u.name, u.current]), [["org.jetbrains.kotlin:kotlin-daemon-client", "2.2.0"]]);

  // 4. Missing compatibility build-tools implementation -> Blocking.
  const missingImpl = await runAbi(validLines.filter((l) => !l.startsWith("org.jetbrains.kotlin:kotlin-build-tools-impl:")));
  assert.equal(missingImpl.result.updates.length, 8);

  // 5. Missing compatibility compiler -> Blocking.
  const missingCompatCompiler = await runAbi(validLines.filter((l) => l !== "org.jetbrains.kotlin:kotlin-compiler-embeddable:2.4.0=kotlinAbiValidationCompatClasspath"));
  assert.equal(missingCompatCompiler.result.updates.length, 8);

  // 6. Compatibility compiler and build-tools versions disagree -> Blocking.
  const disagreeingAnchors = await runAbi([
    "org.jetbrains.kotlin:kotlin-compiler-embeddable:2.5.0=kotlinCompilerClasspath",
    "org.jetbrains.kotlin:kotlin-compiler-embeddable:2.4.0=kotlinAbiValidationCompatClasspath",
    "org.jetbrains.kotlin:kotlin-build-tools-impl:2.3.0=kotlinAbiValidationCompatClasspath",
  ]);
  assert.equal(disagreeingAnchors.result.updates.length, 2);

  // 7. Multiple active compiler versions -> Blocking.
  const multipleActive = await runAbi([
    "org.jetbrains.kotlin:kotlin-compiler-embeddable:2.5.0=kotlinCompilerClasspath",
    "org.jetbrains.kotlin:kotlin-compiler-embeddable:2.6.0=kotlinCompilerClasspath",
    "org.jetbrains.kotlin:kotlin-compiler-embeddable:2.4.0=kotlinAbiValidationCompatClasspath",
    "org.jetbrains.kotlin:kotlin-build-tools-impl:2.4.0=kotlinAbiValidationCompatClasspath",
  ], ["2.6.0"]);
  assert.ok(multipleActive.result.updates.some((u) => u.name === "org.jetbrains.kotlin:kotlin-compiler-embeddable" && u.current === "2.4.0"));

  // 8. Multiple compatibility compiler versions -> Blocking.
  const multipleCompat = await runAbi([
    "org.jetbrains.kotlin:kotlin-compiler-embeddable:2.5.0=kotlinCompilerClasspath",
    "org.jetbrains.kotlin:kotlin-compiler-embeddable:2.4.0=kotlinAbiValidationCompatClasspath",
    "org.jetbrains.kotlin:kotlin-compiler-embeddable:2.3.0=kotlinAbiValidationCompatClasspath",
    "org.jetbrains.kotlin:kotlin-build-tools-impl:2.4.0=kotlinAbiValidationCompatClasspath",
  ]);
  assert.equal(multipleCompat.result.updates.length, 3);

  // 9. Arbitrary org.jetbrains.kotlin artifact -> Blocking.
  const arbitraryKotlin = await runAbi([
    ...validLines,
    "org.jetbrains.kotlin:kotlin-test:2.4.0=kotlinAbiValidationCompatClasspath",
  ]);
  assert.deepEqual(arbitraryKotlin.result.updates.map((u) => u.name), ["org.jetbrains.kotlin:kotlin-test"]);

  // 10. Compatibility-only kotlin-reflect at 2.2.0 -> Blocking.
  const compatReflect = await runAbi([
    ...validLines,
    "org.jetbrains.kotlin:kotlin-reflect:2.2.0=kotlinAbiValidationCompatClasspath",
  ]);
  assert.deepEqual(compatReflect.result.updates.map((u) => [u.name, u.current]), [["org.jetbrains.kotlin:kotlin-reflect", "2.2.0"]]);

  // 11. Compatibility and runtime configurations combined -> Blocking.
  const combinedRuntime = await runAbi([
    "org.jetbrains.kotlin:kotlin-compiler-embeddable:2.5.0=kotlinCompilerClasspath",
    "org.jetbrains.kotlin:kotlin-compiler-embeddable:2.4.0=kotlinAbiValidationCompatClasspath",
    "org.jetbrains.kotlin:kotlin-build-tools-impl:2.4.0=kotlinAbiValidationCompatClasspath",
    "org.jetbrains.kotlin:kotlin-stdlib:2.4.0=kotlinAbiValidationCompatClasspath,runtimeClasspath",
  ]);
  assert.deepEqual(combinedRuntime.result.updates.map((u) => u.name), ["org.jetbrains.kotlin:kotlin-stdlib"]);

  // 12. Active compiler missing or no newer than compatibility compiler -> Blocking.
  const noActive = await runAbi(validLines.filter((l) => !l.includes("=kotlinCompilerClasspath")));
  assert.equal(noActive.result.updates.length, 9);
  const notNewer = await runAbi([
    "org.jetbrains.kotlin:kotlin-compiler-embeddable:2.3.0=kotlinCompilerClasspath",
    "org.jetbrains.kotlin:kotlin-compiler-embeddable:2.4.0=kotlinAbiValidationCompatClasspath",
    "org.jetbrains.kotlin:kotlin-build-tools-impl:2.4.0=kotlinAbiValidationCompatClasspath",
  ]);
  assert.ok(notNewer.result.updates.length > 0);

  // 13. All nine compatibility components consistently downgraded to 2.3.0 -> Blocking.
  const allDowngradedCompat = await runAbi([
    "org.jetbrains.kotlin:kotlin-compiler-embeddable:2.5.0=kotlinCompilerClasspath",
    ...abiModules.map((m) => `${m}:2.3.0=kotlinAbiValidationCompatClasspath`),
  ]);
  assert.equal(allDowngradedCompat.result.updates.length, 9);
});

test("Gradle embedded buildscript Kotlin requires authenticated wrapper distribution, unique newer plugin, and exact embedded version", async () => {
  const buildscriptPath = "packages/kotlin-android/buildscript-gradle.lockfile";
  const wrapperPath = "packages/kotlin-android/gradle/wrapper/gradle-wrapper.properties";
  const validWrapper = [
    "distributionSha256Sum=4f2135b741f272acc88c168a52202a0a63fceee0cd61ee753da79694cd2b1e4b",
    "distributionUrl=https\\://services.gradle.org/distributions/gradle-9.9.3-bin.zip",
  ].join("\n");

  const runEmbedded = async (lockLines, wrapper = validWrapper) => {
    const files = new Map([[buildscriptPath, [...lockLines, "empty="].join("\n")]]);
    if (wrapper !== null) files.set(wrapperPath, wrapper);
    const queries = [];
    const fetchAdvisories = async (_url, opts) => {
      queries.push(...JSON.parse(opts.body).queries);
      return Response.json({ results: JSON.parse(opts.body).queries.map(() => ({})) });
    };
    const lookup = async () => ({
      stable: ["2.0.0", "2.3.0", "2.4.20", "2.4.21", "2.5.0", "2.6.0"],
      published: ["2.0.0", "2.3.0", "2.4.20", "2.4.21", "2.5.0", "2.6.0"],
    });
    const result = await checkDependencyMaintenance({
      context: { readText: (p) => files.get(p), readJson: (p) => JSON.parse(files.get(p)) },
      trackedFiles: new Set(files.keys()),
      root: process.cwd(),
      run: () => ({ stdout: "{}" }),
      fetchAdvisories,
      lookup,
    });
    return { result, queries };
  };

  const validLock = [
    "org.jetbrains.kotlin:kotlin-gradle-plugin-api:2.5.0=classpath",
    "org.jetbrains.kotlin:kotlin-reflect:2.4.21=classpath",
    "org.jetbrains.kotlin:kotlin-stdlib:2.4.21=classpath",
    "org.jetbrains.kotlin:kotlin-stdlib-jdk7:2.4.21=classpath",
    "org.jetbrains.kotlin:kotlin-stdlib-jdk8:2.4.21=classpath",
  ];

  // 1. Verified Gradle 9.9.3, plugin 2.5.0, embedded Kotlin 2.4.21 -> Constrained (and OSV checked).
  const ok = await runEmbedded(validLock);
  assert.deepEqual(ok.result.updates.filter((u) => u.name !== "org.jetbrains.kotlin:kotlin-gradle-plugin-api"), []);
  assert.equal(ok.result.observations.filter((o) => o.classification === "parent-constrained-update").length, 4);
  assert.ok(ok.queries.some((q) => q.package?.name === "org.jetbrains.kotlin:kotlin-stdlib" && q.version === "2.4.21"));

  const wrapper994 = validWrapper.replace("9.9.3-bin", "9.9.4-bin").replace(
    "4f2135b741f272acc88c168a52202a0a63fceee0cd61ee753da79694cd2b1e4b",
    "b2e9488498a2495d12f499d55c9a16fc48b1961ef051d384e13276e333de9f9b",
  );
  const split = [
    "org.jetbrains.kotlin:kotlin-compiler-runner:2.5.0=classpath",
    ...validLock.map(line => line.includes(":kotlin-stdlib:") ? line : line.replace("2.4.21", "2.5.0")),
  ];
  const mixed = await runEmbedded(split, wrapper994);
  assert.deepEqual(mixed.result.observations.filter(o => o.classification === "parent-constrained-update")
    .map(o => o.name), ["org.jetbrains.kotlin:kotlin-stdlib"]);
  assert.ok(mixed.queries.some(q => q.package?.name === "org.jetbrains.kotlin:kotlin-stdlib" && q.version === "2.4.21"));
  for (const [graph, wrapper] of [
    [split.slice(1), wrapper994],
    [split.map(line => line.replace("reflect:2.5.0", "reflect:2.4.21")), wrapper994],
    [split.map(line => line.replace("2.4.21=classpath", "2.4.21=classpath,runtimeClasspath")), wrapper994],
    [split, wrapper994.replace("b2e94884", "00000000")],
  ]) {
    const rejected = await runEmbedded(graph, wrapper);
    assert.ok(rejected.result.updates.some(u => u.name === "org.jetbrains.kotlin:kotlin-stdlib"));
  }

  // 2. Same graph with reflect 2.0.0 -> Blocking.
  const badReflect = await runEmbedded([
    "org.jetbrains.kotlin:kotlin-gradle-plugin-api:2.5.0=classpath",
    "org.jetbrains.kotlin:kotlin-reflect:2.0.0=classpath",
    "org.jetbrains.kotlin:kotlin-stdlib:2.4.21=classpath",
  ]);
  assert.ok(badReflect.result.updates.some((u) => u.name === "org.jetbrains.kotlin:kotlin-reflect" && u.current === "2.0.0"));

  // 3. Same graph with stdlib 2.4.20 -> Blocking.
  const badStdlib = await runEmbedded([
    "org.jetbrains.kotlin:kotlin-gradle-plugin-api:2.5.0=classpath",
    "org.jetbrains.kotlin:kotlin-reflect:2.4.21=classpath",
    "org.jetbrains.kotlin:kotlin-stdlib:2.4.20=classpath",
  ]);
  assert.ok(badStdlib.result.updates.some((u) => u.name === "org.jetbrains.kotlin:kotlin-stdlib" && u.current === "2.4.20"));

  // 4. All embedded modules consistently downgraded to 2.3.0 -> Blocking.
  const allDowngraded = await runEmbedded([
    "org.jetbrains.kotlin:kotlin-gradle-plugin-api:2.5.0=classpath",
    "org.jetbrains.kotlin:kotlin-reflect:2.3.0=classpath",
    "org.jetbrains.kotlin:kotlin-stdlib:2.3.0=classpath",
    "org.jetbrains.kotlin:kotlin-stdlib-jdk7:2.3.0=classpath",
    "org.jetbrains.kotlin:kotlin-stdlib-jdk8:2.3.0=classpath",
  ]);
  assert.equal(allDowngraded.result.updates.filter((u) => u.name !== "org.jetbrains.kotlin:kotlin-gradle-plugin-api").length, 4);

  // 5. Incorrect Gradle distribution checksum -> Blocking.
  const badChecksum = await runEmbedded(validLock, validWrapper.replace("4f2135b74", "000000000"));
  assert.equal(badChecksum.result.updates.filter((u) => u.name !== "org.jetbrains.kotlin:kotlin-gradle-plugin-api").length, 4);

  // 6. Unknown Gradle distribution -> Blocking.
  const unknownDist = await runEmbedded(validLock, validWrapper.replace("gradle-9.9.3-bin.zip", "gradle-9.9.5-bin.zip"));
  assert.equal(unknownDist.result.updates.filter((u) => u.name !== "org.jetbrains.kotlin:kotlin-gradle-plugin-api").length, 4);

  // 7. Missing wrapper metadata -> Blocking.
  const missingWrapper = await runEmbedded(validLock, null);
  assert.equal(missingWrapper.result.updates.filter((u) => u.name !== "org.jetbrains.kotlin:kotlin-gradle-plugin-api").length, 4);

  // 8. Conflicting plugin versions -> Blocking.
  const conflictingPlugins = await runEmbedded([
    "org.jetbrains.kotlin:kotlin-gradle-plugin-api:2.5.0=classpath",
    "org.jetbrains.kotlin:kotlin-compiler-runner:2.6.0=classpath",
    "org.jetbrains.kotlin:kotlin-stdlib:2.4.21=classpath",
  ]);
  assert.ok(conflictingPlugins.result.updates.some((u) => u.name === "org.jetbrains.kotlin:kotlin-stdlib"));

  // 9. Buildscript entry shared with runtime configuration -> Blocking.
  const sharedRuntime = await runEmbedded([
    "org.jetbrains.kotlin:kotlin-gradle-plugin-api:2.5.0=classpath",
    "org.jetbrains.kotlin:kotlin-stdlib:2.4.21=classpath,runtimeClasspath",
  ]);
  assert.ok(sharedRuntime.result.updates.some((u) => u.name === "org.jetbrains.kotlin:kotlin-stdlib"));

  // 10. Unrelated Kotlin dependency on buildscript classpath -> Blocking.
  const unrelatedKotlin = await runEmbedded([
    ...validLock,
    "org.jetbrains.kotlin:kotlin-test:2.4.21=classpath",
  ]);
  assert.ok(unrelatedKotlin.result.updates.some((u) => u.name === "org.jetbrains.kotlin:kotlin-test"));
});
