// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { rustTokens } from "./rust-native-declarations.mjs";
import { nameKey, tokenize } from "./protobuf-lex.mjs";

/** @typedef {import("./rust-native-evidence.mjs").Check} Check
 * @typedef {import("./rust-targets.mjs").Sources} Sources
 * @typedef {import("./protobuf-ownership.mjs").Owner} Owner
 * @typedef {import("./protobuf-lex.mjs").Tokens} Tokens */

const schemaRoot = /^crates\/proto\/(?:schema\/reallyme\/mdoc|native\/reallyme\/(?:wallet|openid4vp|openid4vci))\/native\/v1\//u;
const nativeFiles = /^(?:access|core_access|reader_access|operations|state|names|reader|outcomes|owners|adapters|declarations|records)\.proto$/u;

/** @param {string} path */
function family(path) {
  const root = schemaRoot.exec(path)?.[0];
  return root && nativeFiles.test(path.slice(root.length)) ? root : undefined;
}

// Operation messages encode the signature, starting with the return marker.
// An owner containing only these nested operations has no storage fields.
/** @param {Tokens} tokens @param {number} start */
function signatureEnd(tokens, start) {
  let cursor = start;
  for (let field = 1; tokens[cursor]?.value === "Types"; field++) {
    if (tokens[cursor + 1]?.value !== "." || !tokens[cursor + 2]?.value ||
        field === 1 && tokens[cursor + 3]?.value !== "returns" ||
        tokens[cursor + 4]?.value !== "=" || tokens[cursor + 5]?.value !== String(field) ||
        tokens[cursor + 6]?.value !== ";") return;
    cursor += 7;
  }
  if (cursor !== start && tokens[cursor]?.value === "}") return cursor + 1;
}

/** @param {Tokens} tokens @param {number} cursor */
function operationGroup(tokens, cursor) {
  while (tokens[cursor]?.value === "message" && tokens[cursor + 2]?.value === "{") {
    if (["Handle", "OpaqueHandle"].includes(tokens[cursor + 1]?.value ?? "") && tokens[cursor + 3]?.value === "}") {
      cursor += 4;
      continue;
    }
    const next = signatureEnd(tokens, cursor + 3);
    if (!next) return false;
    cursor = next;
  }
  return tokens[cursor]?.value === "}";
}

/** @param {Tokens} tokens @param {Owner} owner @param {string} name */
function marker(tokens, owner, name) {
  if (owner.kind !== "message" || owner.partial || owner.name !== nameKey(name)) return false;
  const at = tokens.findIndex((t, i) => t.line === owner.line && t.value === "message" &&
    tokens[i + 1]?.value === name && tokens[i + 2]?.value === "{");
  if (at < 0) return false;
  if (!owner.fields.size && tokens[at + 3]?.value === "}") return true;
  if (!owner.path.endsWith("/operations.proto")) return false;
  // A method on another receiver can share a handle's name. Its first
  // field is a type selector, never a part of the handle representation.
  return owner.fields.size ? !!signatureEnd(tokens, at + 3) : operationGroup(tokens, at + 3);
}

/** @param {Check} handle @param {Check} method */
function accessor(handle, method) {
  if (method.site.kind !== "fn" || handle.path !== method.path || handle.source !== method.source ||
      handle.guard !== method.guard) return false;
  // The compiler establishes type and availability. Also require the matched
  // impl and the *entire* probe call to name this borrowed receiver. A string
  // literal, a nested call, or a method with the same name is not sufficient.
  const declaration = rustTokens(method.declaration).map(t => t.value).join(" ");
  const signature = /^impl (?:< [^{}<>]+ > )?(\w+) (?:< [^{}<>]+ > )?\{ (?:# \[ must_use \] )?pub (?:const )?fn (\w+) \( & self \) - > /u.exec(declaration);
  if (signature?.[1] !== handle.site.name || signature[2] !== method.site.name) return false;
  const tokens = rustTokens(method.probe);
  if (tokens.some(t => t.literal !== undefined)) return false;
  const probe = tokens.map(t => t.value).join(" ");
  const call = /^fn verify (?:< [^{}<>]+ > )?\( (\w+) : & (?:' \w+ )?(crate (?:: : \w+ )+)(?:< [^{}<>]+ > )?\) - > [^{}]+\{ (.+) \}$/u.exec(probe);
  if (!call || !call[2]?.endsWith(" : : " + handle.site.name + " ")) return false;
  return call[3] === call[2] + ": : " + method.site.name + " ( " + call[1] + " )";
}

// Consider only the bindings that passed the declaration and compiler
// checks. A matching bare name, a similarly named wire schema, or a single
// unverified getter cannot establish a native storage role.
/** @param {Sources} sources @param {Check[]} checks */
export function nativeSelectors(sources, checks) {
  /** @type {Map<string,Tokens>} */
  const schemas = new Map();
  /** @param {Check} handle @param {Owner} owner */
  function related(handle, owner) {
    const familyRoot = family(handle.schema);
    return !!familyRoot && familyRoot === family(owner.path) &&
      sources.generatorInputs?.has(owner.path) && sources.generatorInputs.has(handle.schema);
  }
  return {
    /** @param {Check} handle @param {readonly Owner[]} owners */
    markers(handle, owners) {
      return owners.length > 0 && owners.every(owner => {
        if (!related(handle, owner)) return false;
        let tokens = schemas.get(owner.path);
        if (!tokens) {
          let valid = true;
          tokens = tokenize(sources.readText(owner.path), "proto", () => { valid = false; });
          if (!valid) return false;
          schemas.set(owner.path, tokens);
        }
        return marker(tokens, owner, handle.site.name);
      });
    },
    /** @param {Check} handle @param {readonly Owner[]} owners */
    view(handle, owners) {
      if (!handle.schema.endsWith("/access.proto") && !handle.schema.endsWith("_access.proto")) return false;
      const suffix = handle.schema.endsWith("_access.proto") ? "Access" : "View";
      const views = new Set();
      for (const owner of owners) {
        if (owner.partial || owner.kind !== "message" || owner.path !== handle.schema || !related(handle, owner)) return false;
        // Several independently typed views can have identical getter names.
        // Each needs its own verified receiver and complete method inventory.
        const candidates = checks.filter(check => check.schema === owner.path &&
          check.site.kind === "struct" && !check.site.unit && !check.site.projected &&
          nameKey(check.site.name + suffix) === owner.name);
        const [receiver] = candidates;
        if (!receiver || candidates.length !== 1 || views.has(receiver)) return false;
        const methods = checks.filter(check => accessor(receiver, check)).map(check => nameKey(check.site.name));
        if (methods.length !== owner.fields.size || new Set(methods).size !== methods.length ||
            !methods.every(key => owner.fields.has(key))) return false;
        views.add(receiver);
      }
      return views.has(handle);
    },
  };
}
