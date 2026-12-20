// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { occurrences, decodeReference, root } from "./typescript-entrypoints.mjs";
import { posix } from "node:path";

const cryptoTargets = new Map([
  [".", { types: "./dist/index.d.ts", default: "./dist/index.js" }],
  ["./proto", { types: "./dist/proto.d.ts", default: "./dist/proto.js" }],
  ["./wasm/reallyme_crypto_wasm.js", { types: "./dist/gen/wasmModuleTypes.d.ts", default: "./dist/wasm/reallyme_crypto_wasm.js" }],
  ["./wasm/reallyme_crypto_wasm_bg.wasm", { default: "./dist/wasm/reallyme_crypto_wasm_bg.wasm" }],
]);

const cryptoForbiddenPackageFields = [
  "module", "browser", "typesVersions", "typings", "imports", "react-native",
];

const joseTargets = new Map([
  [".", { types: "./dist/index.d.ts", default: "./dist/index.js" }],
  ["./proto", { types: "./dist/proto.d.ts", default: "./dist/proto.js" }],
  ["./wasm/reallyme_jose_wasm.js", { types: "./dist/wasmModuleTypes.d.ts", default: "./dist/wasm/reallyme_jose_wasm.js" }],
  ["./wasm/reallyme_jose_wasm_bg.wasm", { default: "./dist/wasm/reallyme_jose_wasm_bg.wasm" }],
]);

function closedSdkPackage(text, name, expectedTargets) {
  let pkg;
  try {
    pkg = JSON.parse(text);
  } catch {
    return false;
  }
  if (pkg?.name !== name || pkg.type !== "module" ||
      pkg.main !== "./dist/index.js" || pkg.types !== "./dist/index.d.ts" ||
      cryptoForbiddenPackageFields.some((key) => Object.hasOwn(pkg, key)) ||
      !pkg.exports || typeof pkg.exports !== "object" || Array.isArray(pkg.exports) ||
      !Object.hasOwn(pkg.exports, ".")) return false;
  const entries = Object.entries(pkg.exports);
  if (entries.length !== expectedTargets.size) return false;
  return entries.every(([key, entry]) => {
    const expected = expectedTargets.get(key);
    if (!expected || !entry || typeof entry !== "object" || Array.isArray(entry)) return false;
    const expectedKeys = Object.keys(expected);
    return Object.keys(entry).length === expectedKeys.length &&
      expectedKeys.every((field) => entry[field] === expected[field]);
  });
}

function hasTrackedSchemaOrigin(source, schemas) {
  let matched = false;
  for (const line of source.slice(0, 1024).split(/\r?\n/u)) {
    if (line.trim() && !line.startsWith("//")) break;
    const origin = /^\/\/[ \t]*source:[ \t]*([\w./-]+\.proto)[ \t]*$/iu.exec(line)?.[1];
    if (origin) {
      if (matched || schemas.filter((schema) => schema === origin || schema.endsWith("/" + origin)).length !== 1) return false;
      matched = true;
    }
  }
  return matched;
}

const cryptoPrimeAgreementType = `type PrimeAgreement = Readonly<{
  generateKeyPair: () => ReallyMeKeyAgreementKeyPair;
  deriveKeyPair: (secretKey: Uint8Array) => ReallyMeKeyAgreementKeyPair;
  derivePublicKey: (secretKey: Uint8Array) => Uint8Array;
  deriveSharedSecret: (publicKey: Uint8Array, secretKey: Uint8Array) => Uint8Array;
}>;`;

const cryptoPrimeSignatureType = `type PrimeSignature = Readonly<{
  generateKeyPair: () => ReallyMeSignatureKeyPair;
  deriveKeyPair: (secretKey: Uint8Array) => ReallyMeSignatureKeyPair;
  derivePublicKey: (secretKey: Uint8Array) => Uint8Array;
  sign: (message: Uint8Array, secretKey: Uint8Array) => Uint8Array;
  verify: (signature: Uint8Array, message: Uint8Array, publicKey: Uint8Array) => void;
}>;`;

const cryptoP256NormalizationType = `type P256Normalization = Readonly<{
  normalizeDerSignatureLowS: (signature: Uint8Array) => Uint8Array;
  normalizeJoseSignatureLowS: (signature: Uint8Array) => Uint8Array;
}>;`;

function verifyCryptoGeneratedAgreement(tokens, lex) {
  const curves = [
    ["p256", "P256"],
    ["p384", "P384"],
    ["p521", "P521"],
  ];
  const required = [
    'import { bindPrimeAgreement } from "../primeAgreement.js";',
    cryptoPrimeAgreementType,
    ...curves.flatMap(([lower, upper]) => [
      `const ${lower}Agreement = bindPrimeAgreement(${lower}, {
        secret: ${upper}_ECDH_SECRET_KEY_LENGTH,
        compressed: ${upper}_ECDH_COMPRESSED_PUBLIC_KEY_LENGTH,
        shared: ${upper}_ECDH_SHARED_SECRET_LENGTH,
      });`,
      `export const ReallyMe${upper}Ecdh: PrimeAgreement = {
        generateKeyPair: ${lower}Agreement.generateKeyPair,
        deriveKeyPair: ${lower}Agreement.deriveKeyPair,
        derivePublicKey: ${lower}Agreement.derivePublicKey,
        deriveSharedSecret: ${lower}Agreement.deriveSharedSecret,
      };`,
    ]),
  ];
  if (!required.every((snippet) => occurrences(tokens, lex(snippet)).length === 1)) return false;
  if (tokens.filter(({ value }) => value === "export").length !== 3) return false;
  if (tokens.filter(({ value }) => value === "bindPrimeAgreement").length !== 4) return false;
  if (tokens.filter(({ literal }) => literal && decodeReference(literal).includes("primeagreement")).length !== 1) return false;
  return curves.every(([lower]) => tokens.filter(({ value }) => value === `${lower}Agreement`).length === 5);
}

function verifyCryptoGeneratedSignature(tokens, lex) {
  const curves = [
    ["p256", "P256", "sha256", true],
    ["p384", "P384", "sha384", false],
    ["p521", "P521", "sha512", false],
  ];
  const required = [
    'import { bindPrimeSignature } from "../primeSignature.js";',
    'import { p256Normalization } from "../p256Normalization.js";',
    cryptoPrimeSignatureType,
    cryptoP256NormalizationType,
    ...curves.flatMap(([lower, upper, hash, hasNorm]) => [
      `const ${lower}Signature = bindPrimeSignature(${lower}, ${hash}, {
        secret: ${upper}_ECDSA_SECRET_KEY_LENGTH,
        compressed: ${upper}_ECDSA_COMPRESSED_PUBLIC_KEY_LENGTH,
        uncompressed: ${upper}_ECDSA_UNCOMPRESSED_PUBLIC_KEY_LENGTH,
        derMax: ${upper}_ECDSA_DER_SIGNATURE_MAX_LENGTH,
      });`,
      hasNorm
        ? `export const ReallyMe${upper}Ecdsa: PrimeSignature & P256Normalization = {
            generateKeyPair: ${lower}Signature.generateKeyPair,
            deriveKeyPair: ${lower}Signature.deriveKeyPair,
            derivePublicKey: ${lower}Signature.derivePublicKey,
            sign: ${lower}Signature.sign,
            verify: ${lower}Signature.verify,
            normalizeDerSignatureLowS: p256Normalization.normalizeDerSignatureLowS,
            normalizeJoseSignatureLowS: p256Normalization.normalizeJoseSignatureLowS,
          };`
        : `export const ReallyMe${upper}Ecdsa: PrimeSignature = {
            generateKeyPair: ${lower}Signature.generateKeyPair,
            deriveKeyPair: ${lower}Signature.deriveKeyPair,
            derivePublicKey: ${lower}Signature.derivePublicKey,
            sign: ${lower}Signature.sign,
            verify: ${lower}Signature.verify,
          };`,
    ]),
  ];
  if (!required.every((snippet) => occurrences(tokens, lex(snippet)).length === 1)) return false;
  if (tokens.filter(({ value }) => value === "export").length !== 3) return false;
  if (tokens.filter(({ value }) => value === "bindPrimeSignature").length !== 4) return false;
  if (tokens.filter(({ value }) => value === "p256Normalization").length !== 3) return false;
  if (tokens.filter(({ literal }) => literal && decodeReference(literal).includes("primesignature")).length !== 1) return false;
  if (tokens.filter(({ literal }) => literal && decodeReference(literal).includes("p256normalization")).length !== 1) return false;
  return curves.every(([lower]) => tokens.filter(({ value }) => value === `${lower}Signature`).length === 6);
}

function verifyCryptoPrimeKeysConsumer(tokens, lex) {
  const required = [
    'import { bindPrimeKeys } from "./primeKeys.js";',
    "...bindPrimeKeys(curve, widths),",
  ];
  return required.every((snippet) => occurrences(tokens, lex(snippet)).length === 1) &&
    tokens.filter(({ value }) => value === "bindPrimeKeys").length === 2 &&
    tokens.filter(({ literal }) => literal && decodeReference(literal).includes("primekeys")).length === 1;
}

function referencesCryptoHelper(otherPath, otherTokens, { name, noExt, stem }) {
  const otherDir = posix.dirname(otherPath);
  for (const token of otherTokens) {
    if (token.value === name) return true;
    if (!token.literal) continue;
    const decoded = decodeReference(token.literal);
    if (decoded.includes(name.toLowerCase())) return true;
    if (!decoded.includes(stem)) continue;
    const normalized = decoded.replace(/[?#].*$/u, "").replace(/\.[cm]?[jt]s$/iu, "");
    if (normalized.startsWith(".")) {
      const resolved = posix.join(otherDir, normalized);
      if (resolved === noExt) return true;
    } else if (!normalized.endsWith("/gen/" + stem) &&
        (normalized === noExt || normalized.endsWith("/" + noExt) ||
          (normalized.startsWith("@reallyme/crypto/") && normalized.endsWith("/" + stem)))) {
      return true;
    }
  }
  return false;
}

function verifyCryptoGeneratedLatticeApi(tokens, lex) {
  const sigImport = 'import { signatureOperations } from "../signatureOperations.js";';
  const kemImport = 'import { kemOperations } from "../kemOperations.js";';
  const required = [
    [sigImport, 1],
    [kemImport, 1],
    ["export const ReallyMeMlDsa = Object.freeze({", 1],
    ["export const ReallyMeSlhDsa = Object.freeze({", 1],
    ["export const ReallyMeMlKem = Object.freeze({", 1],
    ["export const ReallyMeXWing = Object.freeze({", 1],
    ["generateKeyPair(algorithm: ReallyMeSignatureAlgorithm,): ReallyMeSignatureKeyPair {", 2],
    ["deriveKeyPair(algorithm: ReallyMeSignatureAlgorithm, secretKey: Uint8Array,): ReallyMeSignatureKeyPair {", 1],
    ["deriveKeyPair(algorithm: ReallyMeSignatureAlgorithm, skSeed: Uint8Array, skPrf: Uint8Array, pkSeed: Uint8Array,): ReallyMeSignatureKeyPair {", 1],
    ["sign(algorithm: ReallyMeSignatureAlgorithm, message: Uint8Array, secretKey: Uint8Array,): Uint8Array {", 2],
    ["verify(algorithm: ReallyMeSignatureAlgorithm, signature: Uint8Array, message: Uint8Array, publicKey: Uint8Array,): void {", 2],
    ["generateKeyPair(algorithm: ReallyMeKemAlgorithm,): ReallyMeKemKeyPair {", 2],
    ["deriveKeyPair(algorithm: ReallyMeKemAlgorithm, secretKey: Uint8Array,): ReallyMeKemKeyPair {", 2],
    ["encapsulate(algorithm: ReallyMeKemAlgorithm, publicKey: Uint8Array,): ReallyMeKemEncapsulation {", 2],
    ["decapsulate(algorithm: ReallyMeKemAlgorithm, ciphertext: Uint8Array, secretKey: Uint8Array,): Uint8Array {", 2],
  ];
  if (!required.every(([snippet, count]) => occurrences(tokens, lex(snippet)).length === count)) return false;
  if (tokens.filter(({ literal }) => literal && decodeReference(literal).includes("signatureoperations")).length !== 1) return false;
  if (tokens.filter(({ literal }) => literal && decodeReference(literal).includes("kemoperations")).length !== 1) return false;

  const sigMethods = new Set(["generateKeyPair", "deriveKeyPair", "deriveSlhKeyPair", "sign", "verify"]);
  const kemMethods = new Set(["generateKeyPair", "deriveKeyPair", "encapsulate", "decapsulate"]);
  const checkDirectCalls = (name, methods, expectedCalls) => {
    let calls = 0;
    let imports = 0;
    for (let i = 0; i < tokens.length; i++) {
      if (tokens[i].value !== name) continue;
      if (tokens[i - 2]?.value === "import" && tokens[i - 1]?.value === "{" && tokens[i + 1]?.value === "}") {
        imports++;
        continue;
      }
      if (tokens[i - 1]?.value !== "return" || tokens[i + 1]?.value !== "." ||
          !methods.has(tokens[i + 2]?.value) || tokens[i + 3]?.value !== "(") {
        return false;
      }
      calls++;
    }
    return imports === 1 && calls === expectedCalls;
  };
  return checkDirectCalls("signatureOperations", sigMethods, 16) &&
    checkDirectCalls("kemOperations", kemMethods, 16);
}

const cryptoHelperSpecs = [
  {
    path: root + "src/primeKeys.ts",
    name: "bindPrimeKeys",
    kind: "function",
    consumers: new Set([
      root + "src/primeAgreement.ts",
      root + "src/primeSignature.ts",
      root + "src/gen/identityProviders.ts",
      root + "src/gen/bip340Schnorr.ts",
    ]),
  },
  {
    path: root + "src/primeAgreement.ts",
    name: "bindPrimeAgreement",
    kind: "function",
    consumers: new Set([root + "src/gen/primeAgreement.ts"]),
  },
  {
    path: root + "src/primeSignature.ts",
    name: "bindPrimeSignature",
    kind: "function",
    consumers: new Set([root + "src/gen/primeSignature.ts"]),
  },
  {
    path: root + "src/p256Normalization.ts",
    name: "p256Normalization",
    kind: "constObject",
    consumers: new Set([root + "src/gen/primeSignature.ts"]),
  },
  {
    path: root + "src/kemOperations.ts",
    name: "kemOperations",
    kind: "frozenObject",
    consumers: new Set([root + "src/gen/latticeApi.ts"]),
  },
  {
    path: root + "src/signatureOperations.ts",
    name: "signatureOperations",
    kind: "frozenObject",
    consumers: new Set([root + "src/gen/latticeApi.ts"]),
  },
];

export {
  closedSdkPackage,
  joseTargets,
  cryptoTargets,
  hasTrackedSchemaOrigin,
  verifyCryptoGeneratedAgreement,
  verifyCryptoGeneratedSignature,
  verifyCryptoGeneratedLatticeApi,
  cryptoHelperSpecs,
  verifyCryptoPrimeKeysConsumer,
  referencesCryptoHelper,
};
