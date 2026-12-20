// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { root, manifest, decodeReference } from "./typescript-entrypoints.mjs";
import {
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
} from "./typescript-crypto.mjs";
import { posix } from "node:path";
import {
  reExportsCryptoModule,
  collectCryptoPackageUsage,
  countCallArgs,
  parseTsParamList,
  hasImportedGeneratedType,
  extractObjectKeys,
} from "./typescript-usage.mjs";

// Recognize package-private @reallyme/crypto implementation helpers behind
// verified generated bindings. Requires a closed package.json export map,
// verified generated signatures, exact consumer boundaries, and no escaping
// aliases or indirect public exposure.
export function privateCryptoHelpers({ trackedFiles, generated, readText, isVerificationSource, lex }) {
  const allowed = new Map();
  const genAgreement = root + "src/gen/primeAgreement.ts";
  const genSignature = root + "src/gen/primeSignature.ts";
  const genLatticeApi = root + "src/gen/latticeApi.ts";
  if (!trackedFiles.has(manifest) || !trackedFiles.has(root + "src/index.ts")) return allowed;
  const pkg = readText(manifest);
  const joseDescriptor = root + "src/proto/generated/reallyme/jose/v1/jose_pb.ts";
  const joseSchema = "crates/proto/proto/reallyme/jose/v1/jose.proto";
  const jose = closedSdkPackage(pkg, "@reallyme/jose", joseTargets) &&
    trackedFiles.has(joseSchema) && /^message JoseOperationRequest \{/mu.test(readText(joseSchema)) &&
    generated.has(joseDescriptor) &&
    /^export const JoseOperationRequestSchema: GenMessage<JoseOperationRequest> =/mu.test(readText(joseDescriptor));
  if (!jose && !closedSdkPackage(pkg, "@reallyme/crypto", cryptoTargets)) return allowed;
  const schemas = [...trackedFiles].filter((path) => path.endsWith(".proto"));
  const agreementOk = generated.has(genAgreement) &&
    hasTrackedSchemaOrigin(readText(genAgreement), schemas) &&
    verifyCryptoGeneratedAgreement(lex(readText(genAgreement)), lex);
  const signatureOk = generated.has(genSignature) &&
    hasTrackedSchemaOrigin(readText(genSignature), schemas) &&
    verifyCryptoGeneratedSignature(lex(readText(genSignature)), lex);
  const latticeApiOk = generated.has(genLatticeApi) &&
    hasTrackedSchemaOrigin(readText(genLatticeApi), schemas) &&
    verifyCryptoGeneratedLatticeApi(lex(readText(genLatticeApi)), lex);

  const strictPaths = new Set(cryptoHelperSpecs.map((spec) => spec.path));
  const candidates = new Map();
  for (const spec of jose ? [] : cryptoHelperSpecs) {
    if (!trackedFiles.has(spec.path)) continue;
    if (spec.path === root + "src/primeAgreement.ts" && !agreementOk) continue;
    if ((spec.path === root + "src/primeSignature.ts" || spec.path === root + "src/p256Normalization.ts") && !signatureOk) continue;
    if ((spec.path === root + "src/kemOperations.ts" || spec.path === root + "src/signatureOperations.ts") && !latticeApiOk) continue;
    if (spec.path === root + "src/primeKeys.ts") {
      if (!agreementOk || !signatureOk) continue;
      const agreementPath = root + "src/primeAgreement.ts";
      const signaturePath = root + "src/primeSignature.ts";
      if (!trackedFiles.has(agreementPath) || !trackedFiles.has(signaturePath)) continue;
      if (!verifyCryptoPrimeKeysConsumer(lex(readText(agreementPath)), lex) ||
          !verifyCryptoPrimeKeysConsumer(lex(readText(signaturePath)), lex)) continue;
    }
    const stem = posix.basename(spec.path, ".ts").toLowerCase();
    const noExt = spec.path.slice(0, -3).toLowerCase();
    candidates.set(spec.path, { ...spec, stem, noExt });
  }

  // Package-private internal modules under packages/ts/src/<name>.ts (excluding
  // package entrypoints and generated directories) behind verified generated bindings.
  const hasGeneratedBindings = [...generated].some((path) => path.startsWith(root + "src/gen/"));
  const packagePrivate = new Map();
  if (jose || hasGeneratedBindings) {
    for (const path of trackedFiles) {
      if (!/^packages\/ts\/src\/[^/]+\.ts$/u.test(path)) continue;
      if (jose && ![root + "src/validate.ts", root + "src/facade-support.ts"].includes(path)) continue;
      if (path === root + "src/index.ts" || path === root + "src/proto.ts" ||
          strictPaths.has(path) || generated.has(path) || isVerificationSource(path)) continue;
      const stem = posix.basename(path, ".ts").toLowerCase();
      const noExt = path.slice(0, -3).toLowerCase();
      packagePrivate.set(path, { stem, noExt });
    }
  }
  if (candidates.size === 0 && packagePrivate.size === 0) return allowed;

  const entrypoints = new Set([root + "src/index.ts", root + "src/proto.ts"]);
  for (const other of trackedFiles) {
    if (!/\.[cm]?[jt]sx?$/iu.test(other) || isVerificationSource(other)) continue;
    const source = readText(other);
    if (source.length > 8 * 1024 * 1024) return new Map();
    const decoded = decodeReference(source);
    let otherTokens;
    for (const [candidatePath, spec] of [...candidates]) {
      if (other === candidatePath) continue;
      if (spec.consumers.has(other)) {
        if (generated.has(other) && decoded.includes(spec.stem)) {
          otherTokens ??= lex(source);
          if (reExportsCryptoModule(other, otherTokens, spec)) candidates.delete(candidatePath);
        }
        continue;
      }
      if (!decoded.includes(spec.stem) && !decoded.includes(spec.name.toLowerCase())) continue;
      otherTokens ??= lex(source);
      if (referencesCryptoHelper(other, otherTokens, spec)) {
        candidates.delete(candidatePath);
      }
    }
    const isEntrypoint = entrypoints.has(other) || (jose && other === root + "src/wasmModuleTypes.ts");
    const isExternal = !other.startsWith(root);
    const isGen = generated.has(other);
    if (isEntrypoint || isExternal || isGen || jose) {
      for (const [candidatePath, info] of [...packagePrivate]) {
        if (!decoded.includes(info.stem)) continue;
        otherTokens ??= lex(source);
        if (isEntrypoint || isExternal || (jose && isGen)) {
          if (referencesCryptoHelper(other, otherTokens, { name: "\0", ...info })) {
            packagePrivate.delete(candidatePath);
          }
        } else if (reExportsCryptoModule(other, otherTokens, info)) {
          packagePrivate.delete(candidatePath);
        }
      }
    }
  }
  for (const [path, { name, kind }] of candidates) {
    allowed.set(path, { name, kind });
  }
  const usage = collectCryptoPackageUsage(trackedFiles, readText, isVerificationSource, lex, packagePrivate);
  for (const path of packagePrivate.keys()) {
    allowed.set(path, { kind: "packagePrivate", usage: usage.get(path) });
  }
  return allowed;
}

function sameModuleCallArities(tokens, declIndex, name) {
  const arities = new Set();
  for (let i = 0; i < tokens.length; i++) {
    if (i === declIndex || tokens[i].value !== name) continue;
    if (tokens[i - 1]?.value === "." || tokens[i - 1]?.value === "function" ||
        tokens[i - 1]?.value === "const" || tokens[i - 1]?.value === "let" ||
        tokens[i - 1]?.value === "var") continue;
    if (tokens[i + 1]?.value === "(") {
      const args = countCallArgs(tokens, i + 1);
      if (args !== undefined) arities.add(args);
    }
  }
  return arities;
}

export function privateCryptoHelperExport(tokens, i, entry, operations) {
  if (!entry) return false;
  if (entry.kind === "packagePrivate") {
    const next = tokens[i + 1]?.value;
    const usage = entry.usage;
    if (next === "function" || (next === "async" && tokens[i + 2]?.value === "function")) {
      const nameIndex = next === "function" ? i + 2 : i + 3;
      const name = tokens[nameIndex]?.value;
      if (!/^[A-Za-z_$][\w$]*$/u.test(name ?? "") || operations.has(name.replaceAll("_", "").toLowerCase())) return false;
      const selfCalls = sameModuleCallArities(tokens, nameIndex, name);
      if (!usage?.imported.has(name) && selfCalls.size === 0) return false;
      let cursor = nameIndex + 1;
      if (tokens[cursor]?.value === "<") {
        let angle = 1;
        cursor++;
        while (cursor < tokens.length && angle > 0) {
          if (tokens[cursor].value === "<") angle++;
          else if (tokens[cursor].value === ">") angle--;
          cursor++;
        }
        if (angle !== 0) return false;
      }
      const parsed = parseTsParamList(tokens, cursor, { requireTypes: true });
      if (!parsed) return false;
      const called = new Set([...(usage?.arities.get(name) ?? []), ...selfCalls]);
      if (called.size > 0 && [...called].some((n) => n < parsed.minArgs || n > parsed.maxArgs)) return false;
      // Require explicit return type (`: ...`) before `{` and reject `any`.
      cursor = parsed.closeParen + 1;
      if (tokens[cursor]?.value !== ":") return false;
      let depth = 0;
      while (cursor < tokens.length) {
        const value = tokens[cursor].value;
        if (value === "any") return false;
        if (depth === 0 && value === "{") return true;
        if (depth === 0 && (value === ";" || value === "export")) return false;
        if (["(", "[", "<"].includes(value)) depth++;
        else if ([")", "]", ">"].includes(value) && tokens[cursor - 1]?.value !== "=") depth--;
        cursor++;
      }
      return false;
    }
    if (next === "const") {
      const name = tokens[i + 2]?.value;
      if (!/^[A-Za-z_$][\w$]*$/u.test(name ?? "") || operations.has(name.replaceAll("_", "").toLowerCase())) return false;
      const selfCalls = sameModuleCallArities(tokens, i + 2, name);
      if (!usage?.imported.has(name) && selfCalls.size === 0) return false;
      let depth = 0;
      let angleDepth = 0;
      let assignIndex = -1;
      let sawArrow = false;
      let arrowIndex = -1;
      for (let j = i + 3; j < tokens.length; j++) {
        const value = tokens[j].value;
        if (["(", "[", "{"].includes(value)) depth++;
        else if ([")", "]", "}"].includes(value)) depth--;
        else if (depth === 0 && value === "<" && tokens[j + 1]?.value !== "=") angleDepth++;
        else if (depth === 0 && value === ">" && tokens[j - 1]?.value !== "=" && tokens[j + 1]?.value !== "=" && angleDepth > 0) angleDepth--;
        if (depth < 0) return false;
        if (depth !== 0 || angleDepth !== 0) continue;
        if (value === "," || value === "export") return false;
        if (value === "=" && tokens[j + 1]?.value === ">") {
          if (assignIndex >= 0 && arrowIndex < 0) {
            sawArrow = true;
            arrowIndex = j;
          }
          j++;
          continue;
        }
        if (value === "=" && assignIndex < 0) {
          assignIndex = j;
          continue;
        }
        if (value === ";") {
          if (assignIndex < 0) return false;
          const rhsStart = assignIndex + 1;
          if (sawArrow) {
            const hasTypeofContract = tokens[i + 3]?.value === ":" && tokens[i + 4]?.value === "typeof" &&
              /^[A-Za-z_$][\w$]*$/u.test(tokens[i + 5]?.value ?? "") &&
              hasImportedGeneratedType(tokens, tokens[i + 5].value);
            let openParen = tokens[rhsStart]?.value === "async" ? rhsStart + 1 : rhsStart;
            // A single unconstrained type parameter does not change call arity.
            if (tokens[openParen]?.value === "<" && /^[A-Z]$/u.test(tokens[openParen + 1]?.value ?? "") &&
                tokens[openParen + 2]?.value === ">") openParen += 3;
            const parsed = parseTsParamList(tokens, openParen, { requireTypes: !hasTypeofContract });
            if (!parsed) return false;
            const called = new Set([...(usage?.arities.get(name) ?? []), ...selfCalls]);
            if (called.size > 0 && [...called].some((n) => n < parsed.minArgs || n > parsed.maxArgs)) return false;
            if (!hasTypeofContract) {
              // Require explicit return type (`: ...`) between `)` and `=>`, and no `any`.
              if (tokens[parsed.closeParen + 1]?.value !== ":") return false;
              for (let k = parsed.closeParen + 2; k < arrowIndex; k++) {
                if (tokens[k].value === "any") return false;
              }
            }
            return true;
          }
          if (tokens[rhsStart]?.value === "Object" && tokens[rhsStart + 1]?.value === "." &&
              tokens[rhsStart + 2]?.value === "freeze" && tokens[j - 1]?.value === ")") {
            let openParen = rhsStart + 3;
            let pickKeys;
            if (tokens[openParen]?.value === "<") {
              let angle = 1;
              const startAngle = openParen;
              openParen++;
              while (openParen < j && angle > 0) {
                if (tokens[openParen].value === "<") angle++;
                else if (tokens[openParen].value === ">") angle--;
                openParen++;
              }
              if (angle !== 0) return false;
              const typeArgs = tokens.slice(startAngle + 1, openParen - 1);
              if (typeArgs[0]?.value === "Pick" && typeArgs[1]?.value === "<" &&
                  typeArgs[2]?.value === "typeof" && /^[A-Za-z_$][\w$]*$/u.test(typeArgs[3]?.value ?? "") &&
                  hasImportedGeneratedType(tokens, typeArgs[3].value)) {
                pickKeys = new Set(typeArgs.filter((t) => t.literal !== undefined).map((t) => t.literal));
              }
            }
            if (tokens[openParen]?.value !== "(" || tokens[openParen + 1]?.value !== "{") return false;
            const extracted = extractObjectKeys(tokens, openParen + 1);
            if (!extracted || extracted.keys.length === 0) return false;
            if (pickKeys) {
              if (pickKeys.size !== extracted.keys.length || !extracted.keys.every((k) => pickKeys.has(k))) return false;
            }
            const usedMembers = usage.members.get(name);
            if (usedMembers && usedMembers.size > 0 && !extracted.keys.every((k) => usedMembers.has(k))) return false;
            return true;
          }
          if (tokens[rhsStart]?.value === "{" && tokens[j - 2]?.value === "as" && tokens[j - 1]?.value === "const") {
            const extracted = extractObjectKeys(tokens, rhsStart);
            if (!extracted || extracted.keys.length === 0) return false;
            const usedMembers = usage.members.get(name);
            if (usedMembers && usedMembers.size > 0 && !extracted.keys.every((k) => usedMembers.has(k))) return false;
            return true;
          }
          return false;
        }
      }
      return false;
    }
    if (next === "type") {
      const name = tokens[i + 2]?.value;
      return /^[A-Za-z_$][\w$]*$/u.test(name ?? "") &&
        !operations.has(name.replaceAll("_", "").toLowerCase()) &&
        (tokens[i + 3]?.value === "=" || tokens[i + 3]?.value === "<");
    }
    return false;
  }
  if (operations.has(entry.name.replaceAll("_", "").toLowerCase())) return false;
  if (tokens.filter(({ value }) => value === "export").length !== 1) return false;
  if (entry.kind === "function") {
    return tokens[i + 1]?.value === "function" &&
      tokens[i + 2]?.value === entry.name &&
      tokens[i + 3]?.value === "(";
  }
  if (entry.kind === "constObject") {
    if (tokens[i + 1]?.value !== "const" || tokens[i + 2]?.value !== entry.name ||
        tokens[i + 3]?.value !== "=" || tokens[i + 4]?.value !== "{") return false;
    let depth = 0;
    for (let j = i + 4; j < tokens.length; j++) {
      const value = tokens[j].value;
      if (["(", "[", "{"].includes(value)) depth++;
      if ([")", "]", "}"].includes(value)) depth--;
      if (depth < 0) return false;
      if (depth === 0) {
        return tokens[j + 1]?.value === "as" && tokens[j + 2]?.value === "const" && tokens[j + 3]?.value === ";";
      }
    }
  }
  if (entry.kind === "frozenObject") {
    if (tokens[i + 1]?.value !== "const" || tokens[i + 2]?.value !== entry.name ||
        tokens[i + 3]?.value !== "=" || tokens[i + 4]?.value !== "Object" ||
        tokens[i + 5]?.value !== "." || tokens[i + 6]?.value !== "freeze" ||
        tokens[i + 7]?.value !== "(" || tokens[i + 8]?.value !== "{") return false;
    let depth = 0;
    for (let j = i + 8; j < tokens.length; j++) {
      const value = tokens[j].value;
      if (["(", "[", "{"].includes(value)) depth++;
      if ([")", "]", "}"].includes(value)) depth--;
      if (depth < 0) return false;
      if (depth === 0) {
        return tokens[j + 1]?.value === ")" && tokens[j + 2]?.value === ";";
      }
    }
  }
  return false;
}
