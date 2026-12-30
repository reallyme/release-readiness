// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { isDeepStrictEqual } from "node:util";
import { tokenize } from "./protobuf-lex.mjs";
import { createHash } from "node:crypto";
/** @param {string} source */
function digest(source) {
  return createHash("sha256").update(source).digest("hex");
}

// Only the successful isolated replay holds these digests. A generated
// fragment never authorizes the host file or another output of the same tool.
/** @param {Readonly<Record<string,string>>} files */
function inventory(files) {
  return digest(JSON.stringify(Object.keys(files).sort().map(path => [path, files[path]])));
}

// The key generator also emits the prohibited member list in three SDKs.
// The fragments stayed identical, but the generator and all whole-file
// outputs must belong to the same independently reproduced build.
const builds = new Map([
  ["08a8f385ba9f842b483dd2a3b7214140d5d2e87912c3e8dcb580789c9fda20e8",
    "0c35d1a02f4dcdfcbfb7f308f334ab4549b4c80da82537c45c33df333bd7354e"],
  ["21c1969d938c502981b65b9ce77f994aacf77926dddfa27b30ba32e04e7191e2",
    "7676300eebb2aa85b0c3e2717f96abe47c9af0a8b1a46b9a3cd7f9b958e3576d"],
]);

/** @param {string} inputs @param {string} outputs @param {string} fragments */
export function reviewedProjectionBuild(inputs, outputs, fragments) {
  return fragments === "d2d4326e11d5b48ad3126e8b0b0d715e5c9bc3583b6717933f4d09ce07db4c24" &&
    builds.has(inputs) && builds.get(inputs) === outputs;
}

/** @param {import("./regeneration-inventory.mjs").Receipt} receipt */
export function verifiedReceipt(receipt) {
  return Object.isFrozen(receipt) && Object.isFrozen(receipt.inputs) &&
    Object.isFrozen(receipt.outputs) && Object.isFrozen(receipt.fragments) &&
    reviewedProjectionBuild(inventory(receipt.inputs), inventory(receipt.outputs), inventory(receipt.fragments));
}

// Byte intervals are half open, in the independently rebuilt marker-only
// fragment. The API token is distinct from the start (e.g. annotations).
/** @typedef {readonly [number, number, number, string, string]} Declaration
 * @typedef {readonly [string, string, string, number, number, readonly Declaration[]]} Receipt
 * @typedef {ReadonlyArray<import("./protobuf-lex.mjs").Token>} Tokens
 * @typedef {Readonly<{start:number, end:number, name:string}>} TypeSpan
 * @typedef {{byte:number, value:string, literal?:string, quote?:string}} Positioned
 * @type {readonly Receipt[]} */
const reviews = [
  ["packages/csharp/src/ReallyMe.Identity/Trust.cs",
    "963bb63402ecd0ed8b92c355719e392ac99db9164175c32c7d4d79f6129d2f4d",
    "c9b3c821c44bb3340111119327af73cea85bdbd5e96aa0e68c0b6547a90cea0c",
    2259, 3678, [
      [54, 746, 54, "Resolve", "e661c8a874307148b8ae8753a7e837f9d39bc2ebd4c3dca4af1e818a4e462c09"],
      [752, 1867, 752, "Explain", "76dc6140def12dcf970b81efba30fe19cb98c2f79ce4d7da8e8dcdde467e34db"],
      [1873, 3087, 1873, "GetChain", "1c221cf3d432094b416603d8137e22e694433988d0a2ef616614fce6dc0ebcbc"],
      [3093, 3649, 3093, "ValidateAnchor", "8b62e82351aa9ca5ab2bacdd12ca9bc5ba4fe884713059547127c0f22e774e2a"],
    ]],
  ["packages/go/trust.go",
    "f8fbff2e822b5715b10920d5044ef7d51d320c722194efb413be0033610330f2",
    "d7aecb5ccf0122e0cf2c6c048d2fd1c1c1075e4d850a5f2e774772eceabdb770",
    518, 3610, [
      [46, 201, 46, "Resolve", "304ac9c54ea6c9f7895794fba635ecbdbaa0cb4b49ed5925585b97764c654f36"],
      [203, 879, 203, "ResolveWithContext", "5b06002048f72bffba6ba57a9655d511efef391b72eb45b7f72edbcac03bc4b8"],
      [955, 1930, 955, "Explain", "6297fc936f069baefcb50e59ad9e07fd6808f12e040aae014f22edc4cc555190"],
      [2005, 3167, 2005, "GetChain", "a93cfd266a8e7f6b647e62e2ee25cfc907dbeb9d2d23225813f018d5338d77b6"],
      [3248, 3584, 3248, "ValidateAnchor", "f5b65baa92e8c7da9122faa99af24cc9409e66e008d1f4b184c75bfa29ad6e99"],
    ]],
  ["packages/kotlin/src/main/kotlin/me/really/identity/Trust.kt",
    "9521080b5a9756c01841437c235fe6deb6102c90b7c40ba239a3f7178e0df91d",
    "943916860f59c0df0b769fa9c2b0aeb37939abc90f07bdaf23cdd665c91dc459",
    3282, 3774, [
      [54, 801, 79, "resolve", "4d6f70c7f1552e2ba9d1edec2d9e8b9f5a928e99874694b91204780d47918dca"],
      [807, 1875, 832, "explain", "9c8005965e49e6873756143eb0863f0a970e8af2a2fc25bcbb477fa41fcc865a"],
      [1881, 3122, 1906, "getChain", "55400dfb01226365152aaf493ac06331827f6915a517aba72d8f272c49ca4100"],
      [3128, 3745, 3153, "validateAnchor", "b34f524836b3bfcf0fe38297e3118ff2ae3cb9ba56c48ad4fd24510883ebcd2f"],
    ]],
  ["packages/python/src/reallyme_identity/trust.py",
    "03aac038143731d3452b002ab86e940a3ac95d43d051859e0e9f731140749ff7",
    "785a5bfdce76a6a66cf66ced630e8b924437b0e2b0bf3d1855da095e388a7776",
    2126, 3716, [
      [53, 765, 53, "resolve", "95d0d930193e2882cb31a3427df5386fc35a2d713492835049883061f2e02e06"],
      [771, 1890, 771, "explain", "92f10f9010f288d4a614dd3cab1c886a8c64349d5cf2b288d3149a711c014f73"],
      [1896, 3081, 1896, "get_chain", "d85b25232808c7d3969c030b2eb55f0255c58ebf7e9ded71c57271192cbe3206"],
      [3087, 3688, 3087, "validate_anchor", "b090d5153b8ebceebbc48b2aa45b049c5b329b9e0e82ca2aabb3713bc4ab7567"],
    ]],
  ["packages/swift/Sources/ReallyMe/Trust.swift",
    "abe2c144a529b7587b52e7b362cb7401a238e957f9572018c1e80fff1e75a3f8",
    "1bedc90144f046719f14b308b6522b2ba4f5d137f120decbf146ea0110f5e5fa",
    702, 2546, [
      [50, 497, 50, "resolve", "efda5bc44b62b62bda266059252acb9ba8c9db40291237d8cbb305f0813e22ea"],
      [501, 1274, 501, "explain", "5ee4125e82314ae9a071c1d4f1645402e845d7827b66d1aec18cd5a490630ef2"],
      [1278, 2053, 1278, "getChain", "f0550ba8fb53eec89d2d0e7c2a6f88977e090f1bb22b6b527c0b6ecdec3b685f"],
      [2057, 2519, 2057, "validateAnchor", "620e89fa7891b0461835cb6d00361b8aeb52720cc59ec6d289b33519739ea282"],
    ]],
  ["packages/ts/src/trust.ts",
    "e895477463fdf29fd4518f693b121a54bd7be481de420484d54e170659e08fd8",
    "20aae480c4b600630e95938705386c580189004c0a98c4a269eb21c1eeee362e",
    1127, 4264, [
      [46, 645, 46, "ReallyMeTrust", "12aa02c9a88c3851a8cf58555a086c93feada187ec3f7a24ea4480a0900df691"],
    ]],
  ["packages/csharp/src/ReallyMe.Identity/LocalUtilities.cs",
    "9236df4c93e22e7e1754a770f025f8b3435990ee5e9142948570194a9d10e19c",
    "d658dd56192eeb6e559aa8063ee86992820606b918fa51d8d92ada424a00567d",
    8110, 892, [
      [97, 865, 97, "ExplainPresentationRequest", "9525e8884d185406d2d0224aa47343ff79a86a769792b72fe4de3de0ac01bf73"],
    ]],
  ["packages/go/local_utilities.go",
    "7a3ea0f448301f6991e4b3e6359e082f3b4db5ec70b71108f965da2f8ea18909",
    "a30086f8aeb54dbbae8ab717dbe77ae1df377aad30524a91d78d5c410a353a51",
    7223, 858, [
      [188, 834, 188, "ExplainPresentationRequest", "459b3e75ef7f34469fbfc5faa773a1a6ac0d7acd058dc2ad54da0518565da1ac"],
    ]],
  ["packages/kotlin/src/main/kotlin/me/really/identity/LocalUtilities.kt",
    "46d8f6b73a61deaa9ab0ea843fc73be410946067fbf5f91728a9ce4f7ff1be36",
    "1c72c825a9634348757f418266e8708938224ef46f43a4cd2a785a0e1c8fc90e",
    6834, 600, [
      [97, 573, 104, "explainPresentationRequest", "9700b68cdd07e1ad928c4d39a0ab789d6f5dc6bd25704f21fe817f54c937d113"],
    ]],
  ["packages/python/src/reallyme_identity/local_utilities.py",
    "5307266dd230d6b803cd2bfbdb168b758674a474bb4164c9f65e6b2881ac24cb",
    "490e3cba05a286711342cb0f3e8bae1c2ae717a634ef91f7ca5f51c687ff1b3d",
    7708, 753, [
      [96, 727, 96, "explain_presentation_request", "ec30d542a4bb25b9e1ac52fd850a60e20b8f95becce8a40001abd189e2d0c9e9"],
    ]],
  ["packages/swift/Sources/ReallyMe/LocalUtilities.swift",
    "dce8e9687501d5c2dbb42457513dcb3c7cc67c18703bf91ad68797b1d81b6bca",
    "ebf75337a2cb89102a596d82d630fde58ff296be6633d370ca33eb328a2faddd",
    5174, 884, [
      [93, 859, 93, "explainPresentationRequest", "690167983a51527a915bec98919a0e4fced0b31bae2ac4bcbc5f8f3b76b5a184"],
    ]],
  ["packages/ts/src/hostedVerification.ts",
    "901bfa244639d7a8ee1612a16b9ef05d86100ec21b8d525c86c6fc343e4be544",
    "200c62fa05db330a97a0b8c882ef25e775e6c461702c1f5c09a16710f00e6bbf",
    4629, 1024, [
      [0, 480, 0, "ReallyMeHostedVerificationResult", "b9c60ea85fa1676b075ab27d1b033fc89d83422b7fe69097078e849450746017"],
      [482, 1022, 482, "ReallyMeHostedVerificationWaitResult", "81f22f335a607fe408579ca828a14816b4d632fe3e311b2fe7ca7d16847d6206"],
    ]],
  ["packages/ts/src/credentialTypes.ts",
    "230bdd41261e5ee8180c1742dab20b56cda0b0c4740aa136816f21dac41170fa",
    "c6c77b0d10c42798f54b8a8b22aef4b146931d4b151c52cd4b778716006294d1",
    2430, 2360, [
      [945, 1005, 945, "ReallyMeIssuerIdentifier", "f67ca6581ffa143e045c0ee86e1aac58e4bf178796555aec7a7addcee7e184b4"],
      [1101, 1172, 1101, "ReallyMeCredentialSubjectIdentifier", "8d13b937b441b51706af9fc3c46e277998a9bb90228ad4f1e9fdd31942591fdc"],
      [1256, 1369, 1256, "ReallyMeIdentityReference", "7b52b08f64b95beb60e3ce8381967fc52dd2854aa6ba9f7f47c76b61dfc82a7c"],
      [1370, 1441, 1370, "ReallyMeIssuerIdentityReference", "f281a40f4c8647493c45d501cb1841e2693b3dea2788e9049f33f9dfecfa955f"],
      [1443, 1623, 1443, "ReallyMeCredentialIssuer", "1c685a47895c533c910d3506aee40459627284c0ab3e036e11dbb8021a7070fa"],
      [1625, 1897, 1625, "ReallyMeCredentialHolderBinding", "d6a3cb459c9f241723480474fa69ba3820ea43183322d2805129bb7fce78fdaa"],
      [1899, 2250, 1899, "ReallyMeCredentialSubject", "90b1a3a6052144762b1c7ae48638643655b669ccfa7ded0cfdeae2741608cdb0"],
    ]],
];

// Source offsets from the lexer count UTF-16 code units. The receipt counts
// UTF-8 bytes. Even the copyright notice before the first declaration differs.
/** @param {string} source @param {Tokens} tokens */
function position(source, tokens) {
  /** @type {Positioned[]} */
  const result = [];
  let previous = 0;
  let byte = 0;
  for (const { offset, value, literal, quote } of tokens) {
    if (offset === undefined || offset < previous || offset >= source.length) return;
    byte += Buffer.byteLength(source.slice(previous, offset));
    result.push({ byte, value, literal, quote });
    previous = offset;
  }
  return result;
}

/** @param {string} source @param {string} language @param {boolean} [offsets] */
function scan(source, language, offsets = true) {
  let rejected = false;
  const tokens = tokenize(source, language, () => { rejected = true; }, undefined, offsets);
  return rejected ? undefined : tokens;
}

// Check the declaration head rather than accepting the identifier anywhere
// in the body. Method receivers and return types remain part of the interval.
/** @param {Positioned[]} tokens @param {string} language @param {string} name @param {number} site */
function declarationHead(tokens, language, name, site) {
  const key = tokens[site]?.value;
  const index = tokens.findIndex(t => t.value === name);
  if (index <= site || tokens[index]?.literal !== undefined) return false;
  if (language === "ts") return key === "export" && index === 2 &&
    ["type", "interface"].includes(tokens[1]?.value ?? "");
  if (tokens[index + 1]?.value !== "(") return false;
  switch (language) {
    case "cs": return key === "public" && index > 1;
    case "go": return key === "func" && tokens[1]?.value === "(" && tokens[index - 1]?.value === ")";
    case "kt": return key === "fun" && tokens[site - 1]?.value === "public" && index === site + 1;
    case "py": return key === "def" && index === 1;
    case "swift": return key === "public" && tokens[1]?.value === "func" && index === 2;
    default: return false;
  }
}

// Re-tokenize each complete declaration independently. Compare every token
// including nested bodies, and never inherit authority for nested declarations.
/** @param {Positioned[]} tokens @param {string} language @param {Buffer} wire
 * @param {number} origin @param {Declaration} item */
function covered(tokens, language, wire, origin, item) {
  const [start, end, site, name, expected] = item;
  if (site < start || site >= end || end > wire.length) return;
  const bytes = wire.subarray(start, end);
  if (createHash("sha256").update(bytes).digest("hex") !== expected) return;
  const body = bytes.toString("utf8");
  const cold = scan(body, language);
  const sequence = cold && position(body, cold);
  if (!sequence?.length || sequence[0]?.byte !== 0) return;
  const last = sequence.at(-1)?.value;
  if (language !== "py" && last !== "}" && !(language === "ts" && last === ";")) return;
  const first = tokens.findIndex(t => t.byte === origin + start);
  if (first < 0) return;
  const after = tokens[first + sequence.length];
  if (after && after.byte < origin + end) return;
  const projected = sequence.map(t => ({ ...t, byte: t.byte + origin + start }));
  if (!isDeepStrictEqual(projected, tokens.slice(first, first + sequence.length))) return;
  const anchor = sequence.findIndex(t => t.byte === site - start);
  return anchor >= 0 && declarationHead(sequence, language, name, anchor) ? first + anchor : undefined;
}

/** @param {string} language @param {number} origin
 * @param {readonly Declaration[]} declarations @param {TypeSpan} span */
function matchesSpan(language, origin, declarations, span) {
  // A forwarding module needs proof of the complete compiler declaration.
  // A valid export token alone cannot rule out a handwritten continuation.
  return language === "ts" && declarations.some(([start, end, site, name]) =>
    start === site && name === span.name && origin + start === span.start && origin + end === span.end);
}

/** @param {string} source @param {Tokens} live @param {Receipt} receipt
 * @param {TypeSpan} [span] */
export function verifiedIndices(source, live, receipt, span) {
  const [file, host, fragment, origin, length, declarations] = receipt;
  if (digest(source) !== host || !Number.isSafeInteger(origin) || origin < 0 ||
      !Number.isSafeInteger(length) || length <= 0 || !declarations.length) return;
  const language = file.slice(file.lastIndexOf(".") + 1);
  const wire = Buffer.from(source).subarray(origin, origin + length);
  if (wire.length !== length || createHash("sha256").update(wire).digest("hex") !== fragment) return;
  // A sibling outside the fragment may change parsing or the enclosing owner.
  // Require a complete scan identical to the one used for source reporting.
  // Collect extra offset information separately. All other ownership and
  // codec checks must continue to see the normal lexer output.
  const positioned = scan(source, language);
  if (!positioned || positioned.length !== live.length ||
      !isDeepStrictEqual(live, scan(source, language, false))) return;
  const tokens = position(source, positioned);
  if (!tokens) return;
  /** @type {Set<number>} */
  const sites = new Set();
  let limit = 0;
  for (const entry of declarations) {
    if (!entry.slice(0, 3).every(Number.isSafeInteger) || entry[0] < limit) return;
    const index = covered(tokens, language, wire, origin, entry);
    if (index === undefined || sites.has(index)) return;
    limit = entry[1];
    sites.add(index);
  }
  if (span && !matchesSpan(language, origin, declarations, span)) return;
  return sites;
}

/** @param {{trackedFiles: ReadonlySet<string>, generated: ReadonlySet<string>,
 * generatorInputs?: ReadonlySet<string>}} sources
 * @param {import("./regeneration-inventory.mjs").Receipt|undefined} proof */
export function projectedApi({ trackedFiles, generated, generatorInputs }, proof) {
  if (!generatorInputs || !proof || !verifiedReceipt(proof)) return;
  for (const part of ["sdk-views", "trust-views", "trust-resolution", "verified-query", "verification-views"]) {
    const path = "scripts/generation/generate-" + part + ".mjs";
    if (!generatorInputs.has(path) || !trackedFiles.has(path)) return;
  }
  for (const path of ["gen/typescript/ssi/identity/trust/v1/trust_pb.ts",
    "gen/typescript/ssi/reallyme/identity/v1/identity_pb.ts", "packages/ts/src/operationViews.ts"]) {
    if (!generated.has(path) || !trackedFiles.has(path)) return;
  }
  /** @type {Map<string, (source:string, live:Tokens, span?:TypeSpan) => Set<number>|undefined>} */
  const approved = new Map();
  for (const receipt of reviews) {
    const [file] = receipt;
    if (!trackedFiles.has(file) || generated.has(file) || proof.fragments[file] !== receipt[2]) continue;
    if (file === "packages/ts/src/credentialTypes.ts") {
      const writer = "scripts/generation/generate-key-views.mjs";
      const schema = "gen/typescript/ssi/identity/credential/v1/credential_pb.ts";
      if (!trackedFiles.has(writer) || !generatorInputs.has(writer) ||
          !trackedFiles.has(schema) || !generated.has(schema)) continue;
    }
    approved.set(file, (source, live, span) => verifiedIndices(source, live, receipt, span));
  }
  return approved;
}

// A generated fragment in a handwritten module can own one interface
// without owning its siblings. Match the compiler span in receipt bytes,
// then confirm that its export is the exact token the source pass checked.
/** @param {ReturnType<typeof projectedApi>} projections @param {string} path
 * @param {import("typescript-compiler-api").InterfaceDeclaration | import("typescript-compiler-api").TypeAliasDeclaration} declaration */
export function projectedTypeExport(projections, path, declaration) {
  const proof = projections?.get(path);
  if (!proof) return false;
  const tree = declaration.getSourceFile();
  const start = declaration.getStart(tree);
  const tokens = scan(tree.text, "ts", false);
  if (!tokens) return false;
  const sites = proof(tree.text, tokens, {
    name: declaration.name.text, start: Buffer.byteLength(tree.text.slice(0, start)),
    end: Buffer.byteLength(tree.text.slice(0, declaration.getEnd())),
  });
  return !!sites && [...sites].some(i => tokens[i]?.offset === start && tokens[i]?.value === "export");
}
