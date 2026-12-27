// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
// SPDX-License-Identifier: MIT OR Apache-2.0

import { createHash } from "node:crypto";
import { tokenize } from "./protobuf-lex.mjs";
import { installedGraph } from "./sdk-test-programs.mjs";

/** @typedef {{trackedFiles:ReadonlySet<string>, readText:(path:string)=>string, generated:ReadonlySet<string>}} Sources
 * @typedef {Map<string,Set<number>>} Sites */

// Each suite is separate from the packaged module. The graph covers both
// consumers and producers, including build inputs and workflow commands.
// Check the actual projections independently before relying on a client.
const applications = "examples/quickstart/";
const scripts = "scripts/conformance/";
const ci = ".github/workflows/";
const rust = "crates/runtime/src/";
const go = "packages/go/internal/walletimportfixture/";
const dotnet = "packages/csharp/tests/WalletImportFixture/";
const jvm = "packages/kotlin/src/installedExamplesTest/kotlin/me/really/identity/";

/** @param {Sources} sources @param {RegExp} extension @param {string} expected */
function projected({ generated, trackedFiles }, extension, expected) {
  const files = [...generated].filter((file) => extension.test(file)).sort();
  return (
    files.every((file) => trackedFiles.has(file)) &&
    createHash("sha256").update(files.join("\0")).digest("hex") === expected
  );
}

/** @param {Sources} src @param {string} file @param {string[]} terms */
function has(src, file, ...terms) {
  if (!src.trackedFiles.has(file)) return false;
  const text = src.readText(file);
  return terms.every((term) => text.includes(term));
}

/** @param {Sources} src @param {string} language */
function runner(src, language) {
  const name = "actual_" + language + "_wallet_add_obeys_commit_expiry_and_exact_replay";
  const runner = "REALLYME_IDENTITY_TEST_" + language.toUpperCase() + "_WALLET_RUNNER";
  return (
    has(
      src,
      ci + language + "-package.yml",
      runner + '="$work/wallet-import"',
      "cargo test --locked -p reallyme-identity-runtime --features sqlite-wallet-import",
      name + " -- --ignored",
    ) &&
    has(src, rust + "lib.rs", "mod verify_wallet_credential_import;") &&
    has(src, rust + "verify_wallet_credential_import.rs", '#[path = "verify_wallet_credential_import_tests.rs"]') &&
    has(src, rust + "verify_wallet_credential_import_tests.rs", '#[path = "wallet_import_provider_turn_tests.rs"]') &&
    has(src, rust + "wallet_import_provider_turn_tests.rs", '#[path = "durable_wallet_import_tests.rs"]') &&
    has(src, rust + "durable_wallet_import_tests.rs", '#[path = "durable_wallet_import_client_tests.rs"]') &&
    has(
      src,
      rust + "durable_wallet_import_client_tests.rs",
      "fn " + name + '() {\n    run_native_sdk("' + runner + '");',
    )
  );
}

// Do not exempt files, methods' bodies, public types in the SDK, or even a
// second declaration in a reviewed file. Return only the introducing token
// of each unique, registered local callback or executable example.
/** @param {Sources} src @param {Sites} sites @param {string} path @param {RegExp} pattern @param {string[]} names */
function select(src, sites, path, pattern, names) {
  if (!src.trackedFiles.has(path)) return;
  const missing = new Set(names);
  const lines = new Map();
  for (const [i, line] of src.readText(path).split("\n").entries()) {
    const name = pattern.exec(line)?.[1];
    if (name === undefined) continue;
    if (!missing.delete(name)) return;
    lines.set(i + 1, name);
  }
  if (missing.size || lines.size !== names.length) return;
  const language = path.split(".").at(-1);
  if (!language) return;
  const introducer = language === "go" ? "func" : language === "kt" ? "fun" : "public";
  let invalid = false;
  const tokens = tokenize(src.readText(path), language, () => {
    invalid = true;
  });
  const indices = new Set();
  for (const [index, token] of tokens.entries()) {
    const name = lines.get(token.line);
    if (token.value !== introducer || !name) continue;
    const declaration = tokens.slice(index + 1, index + 12);
    if (!declaration.some((t) => t.line === token.line && t.value === name)) return;
    lines.delete(token.line);
    indices.add(index);
  }
  if (!invalid && !lines.size) sites.set(path, indices);
}

/** @param {Sources} src @param {Sites} sites */
function goClients(src, sites) {
  if (!projected(src, /\.go$/u, "77631a99ea05c30b6e21e57618f05cc8677d959d839dcf30a80c28d850aa597c")) return;
  const job = ci + "go-package.yml";
  if (
    runner(src, "go") &&
    has(src, job, 'go build -o "$work/wallet-import" ./internal/walletimportfixture') &&
    has(
      src,
      go + "main.go",
      "package main",
      "func main()",
      "type fixture struct",
      "Provider: fixture{",
      "client.Wallet.Add(",
    )
  ) {
    select(src, sites, go + "main.go", /^func \(fixture fixture\) ([A-Z]\w*)\(/u, ["Wallet", "Import"]);
  }
  const example = applications + "go/";
  if (
    has(src, job, "run: examples/quickstart/go/run.sh") &&
    has(src, example + "run.sh", 'cd "$root/examples/quickstart/go"', "go run .") &&
    has(
      src,
      example + "main.go",
      "package main",
      "func main()",
      "defer provider.Close()",
      "Provider:           provider,",
    ) &&
    has(src, example + "provider.go", "package main", "type quickstartProvider struct")
  ) {
    select(src, sites, example + "provider.go", /^func \(p \*quickstartProvider\) (\w+)\(/u, ["Close", "Invoke"]);
  }
}

const csharp = /^    public (?:static )?(?:[\w.\[\]]+ )?(\w+)(?:\(| \{)/u;
/** @param {Sources} src @param {Sites} sites */
function csharpClients(src, sites) {
  if (!projected(src, /\.cs$/u, "2b62b932fd9f44dcc69f117fe5cbab7225230ae86c03253f36d154ecb5f90d1c")) return;
  const job = ci + "dotnet-package.yml";
  if (!has(src, job, "dotnet pack packages/csharp/src/ReallyMe.Identity/ReallyMe.Identity.csproj")) return;
  if (
    runner(src, "dotnet") &&
    has(
      src,
      job,
      "project=" + dotnet + "WalletImportFixture.csproj",
      'dotnet restore "$project" --locked-mode',
      'dotnet build "$project" --configuration Release --no-restore --output "$work"',
      '"$work/WalletImportFixture.dll"',
    ) &&
    has(src, dotnet + "WalletImportFixture.csproj", "<OutputType>Exe</OutputType>") &&
    has(
      src,
      dotnet + "Program.cs",
      "sealed class Provider(string directory) : IWalletImportProvider",
      "new Provider(directory)",
      "ProtectedFixture.Run(directory, operation);",
    ) &&
    has(src, dotnet + "ProtectedFixture.cs", "internal static class ProtectedFixture")
  ) {
    select(src, sites, dotnet + "Program.cs", csharp, ["Wallet", "Import"]);
    select(src, sites, dotnet + "ProtectedFixture.cs", csharp, ["Run"]);
  }
  const dir = applications + "csharp/";
  if (
    !has(
      src,
      job,
      "run: DOTNET_COMMAND=dotnet examples/quickstart/csharp/run.sh",
      "bash scripts/conformance/test_installed_dotnet.sh",
    ) ||
    !has(src, dir + "ReallyMe.CSharpQuickstart.csproj", "<OutputType>Exe</OutputType>") ||
    !has(src, scripts + "test_installed_dotnet.sh", 'dotnet run --project "$work/$project"') ||
    !has(
      src,
      dir + "Program.cs",
      "internal sealed class QuickstartProvider : IIdentityProvider",
      "new QuickstartProvider()",
      "CommittedIssuance.Check(reallyme, provider.PublicKey)",
    )
  )
    return;
  select(src, sites, dir + "Program.cs", csharp, ["QuickstartProvider", "PublicKey", "Invoke"]);
  const uses = src.readText(dir + "Program.cs") + src.readText(dir + "tests/CommittedIssuance.cs");
  const credentials = ["Issue", "Verify", "Revoke", "Suspend", "Reactivate"].map(
    (prefix) => prefix + "MembershipCredential",
  );
  const identity = [
    "CreateIdentity",
    "ResolveIdentity",
    "UpdateIdentity",
    "RotateIdentityKeys",
    "DeactivateIdentity",
    "ReadDidUrl",
    "SelectIdentityResource",
    "CheckIdentityDocument",
    "RotateSelectedIdentityKeys",
    "RotateAuthenticationKeys",
    "RecoverCompromisedKeys",
    "ChangeIdentityKeyRoles",
  ];
  for (const [name, methods] of /** @type {[string,string[]][]} */ ([
    ["CredentialLifecycle", credentials],
    ["IdentityLifecycle", identity],
  ])) {
    const path = dir + name + ".cs";
    if (
      has(src, path, "internal static class " + name) &&
      methods.every((method) => uses.includes(name + "." + method + "("))
    ) {
      select(src, sites, path, csharp, methods);
    }
  }
}

/** @param {Sources} src @param {Sites} sites */
function javaAndKotlinClients(src, sites) {
  if (
    !projected(src, /\.(?:java|kt)$/u, "eee3b9b37868809bab57d5dcd759c0a9a6e152817cb7484e4672ba905cc5e385") ||
    !has(
      src,
      ci + "kotlin-jvm-package.yml",
      "bash scripts/conformance/test_installed_jvm.sh",
      "testInstalledExamples",
    ) ||
    !has(
      src,
      "packages/kotlin/build.gradle.kts",
      'sourceSets.create("installedExamplesTest")',
      'java.srcDir("../../examples/quickstart/java/src/main/java")',
      'kotlin.srcDir("../../examples/quickstart/kotlin/src/main/kotlin")',
      'tasks.register<Test>("testInstalledExamples")',
      "testClassesDirs = installedExamples.output.classesDirs",
    ) ||
    !has(
      src,
      scripts + "test_installed_jvm.sh",
      'cp -R examples/quickstart/java/src/main/java "$app/src/main/"',
      'cp -R examples/quickstart/kotlin/src/main/kotlin "$app/src/main/"',
      'cp -R packages/kotlin/src/installedExamplesTest/kotlin "$app/src/test/"',
      "failOnNoDiscoveredTests.set(true)",
      "python3 scripts/conformance/check_example_results.py jvm",
    ) ||
    !has(
      src,
      jvm + "ConsumerOpenedWalletTest.kt",
      "@Test\n    fun runPackagedRuntime()",
      "Quickstart.main(emptyArray())\n        main()",
    )
  )
    return;
  const android = "packages/kotlin-android/scripts/";
  const fixture = "packages/kotlin/src/test/java/me/really/identity/WalletImportJniFixture";
  const replay = "actual_android_wallet_add_obeys_commit_expiry_and_exact_replay";
  if (
    has(
      src,
      ci + "android-package.yml",
      "walletFixtureClasspath",
      android + "build-wallet-fixture.py",
      replay + " -- --ignored",
      replay + " ... ok",
    ) &&
    has(src, android + "build-wallet-fixture.py", "me/really/identity/WalletImportJniFixture*.class") &&
    has(
      src,
      rust + "durable_wallet_import_client_tests.rs",
      "fn " + replay + "()",
      android + "wallet-import-fixture.py",
      ".arg(&script)",
    ) &&
    has(
      src,
      android + "wallet-import-fixture.py",
      'FIXTURE_CLASS = "me.really.identity.WalletImportJniFixture"',
      'f"{FIXTURE_CLASS}Policy"',
      "return run_fixture(",
    )
  ) {
    const entry = /^ *(?:public final class |public record |public static void )(\w+)(?:\(| \{)/u;
    select(src, sites, fixture + ".java", entry, ["WalletImportJniFixture", "main", "ProviderFixture"]);
    select(src, sites, fixture + "Policy.java", entry, ["WalletImportJniFixturePolicy", "main"]);
  }
  const java = applications + "java/src/main/java/me/really/examples/";
  const kotlin = applications + "kotlin/src/main/kotlin/me/really/examples/";
  const kotlinMain = src.readText(kotlin + "CreateDid.kt");
  const javaMain = src.readText(java + "Quickstart.java");
  const tests =
    src.readText(jvm + "ConsumerOpenedWalletTest.kt") + src.readText(jvm + "ConsumerCredentialUpdateTest.kt");
  /** @type {Record<string,string[]>} */
  const methods = {
    CreateIdentity: ["createIdentity"],
    ResolveIdentity: ["resolveIdentity"],
    UpdateIdentity: ["updateIdentity"],
    RotateIdentityKeys: ["rotateIdentityKeys"],
    DeactivateIdentity: ["deactivateIdentity"],
    CredentialLifecycle: [
      "revokeMembershipCredential",
      "suspendMembershipCredential",
      "reactivateMembershipCredential",
    ],
    DidLifecycle: [
      "readDidUrl",
      "selectIdentityResource",
      "checkIdentityDocument",
      "rotateSelectedIdentityKeys",
      "rotateAuthenticationKeys",
      "recoverCompromisedKeys",
      "changeIdentityKeyRoles",
    ],
    IssueCredential: ["issueMembershipCredential"],
    VerifyCredential: ["verifyMembershipCredential"],
    CredentialRecovery: ["resumeCorrection", "firstWalletPage", "nextWalletPage", "readSelectedCredential"],
    Quickstart: ["main"],
  };
  const javaPattern = /^ *(?:public final class |public static [\w<>]+ )(\w+)(?:\(| \{)/u;
  const kotlinPattern = /^public fun (\w+)\(/u;
  for (const [name, calls] of Object.entries(methods)) {
    const target = name === "CredentialRecovery" || name === "Quickstart" ? tests : javaMain;
    if (calls.every((call) => target.includes(name + "." + call + "(") || target.includes(name + "::" + call))) {
      select(src, sites, java + name + ".java", javaPattern, [name, ...calls]);
    }
    if (name === "Quickstart") {
      select(src, sites, kotlin + "CreateDid.kt", kotlinPattern, ["main"]);
    } else if (name === "CredentialRecovery") {
      const callbacks = ["resumeCorrection", "readWalletPage", "readSelectedCredential"];
      if (callbacks.every((call) => tests.includes("::" + call)))
        select(src, sites, kotlin + name + ".kt", kotlinPattern, callbacks);
    } else if (calls.every((call) => kotlinMain.includes(call + "("))) {
      const file =
        (name === "CreateIdentity" ? "CreateDid" : name) + (name.endsWith("Lifecycle") ? "Snippets" : "Snippet");
      select(src, sites, kotlin + file + ".kt", kotlinPattern, calls);
    }
  }
}

/** @param {Sources} src @returns {Sites} */
export function nativeExercises(src) {
  /** @type {Sites} */
  const sites = new Map();
  if (!src.trackedFiles.has(jvm + "ConsumerOpenedWalletTest.kt") || !installedGraph(src.trackedFiles, src.readText))
    return sites;
  goClients(src, sites);
  csharpClients(src, sites);
  javaAndKotlinClients(src, sites);
  return sites;
}
