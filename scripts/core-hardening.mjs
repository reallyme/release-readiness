// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { BUFFA_REQUIREMENT, supportedBuffaVersion } from "./protobuf-buffa.mjs";
import { escapeRegExpLiteral, scrubProtoCommentsAndStrings, scrubRustCommentsAndStrings } from "./core-scrub.mjs";

export function createHardening({
  fail,
  readText,
  classifyProtoScalars,
  assertReallyMeBuffaPlugins,
  extractProtoBlocks,
}) {
  const assertGeneratedProtoHardeningPolicy = (policy) => {
    const {
      protoSchema,
      generatedRust,
      scalarFieldClassifications,
      bufGen = "buf.gen.yaml",
      buffaVersion,
    } = policy ?? {};
    const supportedKeys = ["protoSchema", "generatedRust", "scalarFieldClassifications", "bufGen", "buffaVersion"];
    if (
      policy === null || typeof policy !== "object" || Array.isArray(policy) ||
      Object.keys(policy).some((key) => !supportedKeys.includes(key))
    ) {
      fail("configure native Buffa hardening with protoSchema, generatedRust and scalarFieldClassifications; remove legacy hardening script settings");
    }
    for (const [name, path] of Object.entries({ protoSchema, generatedRust, bufGen })) {
      if (typeof path !== "string" || path.trim().length === 0) {
        fail(`native Buffa hardening policy requires a ${name} path`);
      }
    }
    if (!supportedBuffaVersion(buffaVersion)) {
      fail(`native Buffa hardening policy requires an exact Buffa version satisfying ${BUFFA_REQUIREMENT}`);
    }

    const rawProto = readText(protoSchema);
    const protoText = scrubProtoCommentsAndStrings(rawProto);
    const sensitiveFields = classifyProtoScalars(protoSchema, protoText, scalarFieldClassifications);

    // Presence-bearing integers, such as provider handles and NumericDate
    // claims, require redaction and a field-specific wipe without a heap owner.
    // All other non-text annotations remain unsupported.
    const integers = new Map();
    const sensitiveByField = new Set(sensitiveFields.map(({ message, field }) => `${message}.${field}`));
    const rawLines = rawProto.split(/\r?\n/u);
    const codeLines = protoText.split(/\n/u);
    const messageStack = [];
    let pendingSensitive = false;
    let pendingMessageName = null;
    let pendingFieldCode = "";
    const inspectSensitiveField = (statement, inOneof) => {
      const normalized = statement.replace(/\s+/gu, " ").trim();
      const fieldMatch = /^(?:(?:optional|required|repeated)\s+)?(map\s*<[^>]+>|\.?[A-Za-z_][A-Za-z0-9_.]*)\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*\d+\s*(?=[\[;])/u.exec(normalized);
      if (fieldMatch === null) return false;
      const [, fieldType, fieldName] = fieldMatch;
      const qualifiedMessage = messageStack.map(({ name }) => name).join(".");
      const isOptionalInteger =
        ["uint64", "sint64"].includes(fieldType) &&
        ((!inOneof && /^optional\s+(?:uint64|sint64)\s+[a-z][a-z0-9_]*\s*=\s*[1-9]\d*;$/u.test(normalized)) ||
          (inOneof && /^(?:uint64|sint64)\s+[a-z][a-z0-9_]*\s*=\s*[1-9]\d*;$/u.test(normalized)));
      if (isOptionalInteger) {
        if (!integers.has(qualifiedMessage)) integers.set(qualifiedMessage, new Map());
        integers.get(qualifiedMessage).set(fieldName, fieldType === "uint64" ? "u64" : "i64");
      } else if (fieldType !== "bytes" && fieldType !== "string") {
        fail(`${protoSchema} marks non-text field ${qualifiedMessage}.${fieldName} (${fieldType}) as SENSITIVE; non-text sensitive fields cannot silently pass`);
      } else if (!sensitiveByField.has(`${qualifiedMessage}.${fieldName}`)) {
        fail(`${protoSchema} marks ${qualifiedMessage}.${fieldName} as SENSITIVE but scalarFieldClassifications did not classify it as sensitive`);
      }
      return true;
    };
    for (const [lineNumber, line] of rawLines.entries()) {
      const hasSensitiveComment = /\/\/\s*SENSITIVE:/u.test(line);
      const code = codeLines[lineNumber].trim();
      const opens = (code.match(/\{/gu) ?? []).length;
      const closes = (code.match(/\}/gu) ?? []).length;
      if (pendingMessageName !== null) {
        if (code.startsWith("{")) {
          if (opens > closes) messageStack.push({ name: pendingMessageName, depth: opens - closes, oneofDepth: 0 });
          pendingMessageName = null;
          pendingSensitive = false;
          pendingFieldCode = "";
          continue;
        }
        if (code.length > 0) {
          pendingMessageName = null;
        }
      }
      const msgOpen = /^message\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{/u.exec(code);
      if (msgOpen !== null) {
        // An inline message may also close on this line. Its following
        // siblings must not inherit its path or sensitivity annotations.
        if (opens > closes) messageStack.push({ name: msgOpen[1], depth: opens - closes, oneofDepth: 0 });
        pendingSensitive = false;
        pendingFieldCode = "";
        continue;
      }
      const msgHeaderOnly = /^message\s+([A-Za-z_][A-Za-z0-9_]*)$/u.exec(code);
      if (msgHeaderOnly !== null) {
        pendingMessageName = msgHeaderOnly[1];
        pendingSensitive = false;
        pendingFieldCode = "";
        continue;
      }
      if (messageStack.length > 0) {
        const current = messageStack.at(-1);
        const oneofOpen = /^oneof\s+[A-Za-z_][A-Za-z0-9_]*\s*\{(.*)$/u.exec(code);
        const effectiveCode = oneofOpen !== null ? oneofOpen[1].replace(/\}\s*$/u, "").trim() : code;
        const inOneof = current.oneofDepth > 0 || oneofOpen !== null;
        if (hasSensitiveComment || pendingSensitive) {
          if (effectiveCode.length === 0) {
            if (hasSensitiveComment) pendingSensitive = true;
          } else {
            const candidate = pendingFieldCode.length > 0 ? `${pendingFieldCode} ${effectiveCode}` : effectiveCode;
            if (inspectSensitiveField(candidate, inOneof)) {
              pendingSensitive = false;
              pendingFieldCode = "";
            } else if (!candidate.includes(";") && !candidate.includes("{") && !candidate.includes("}")) {
              // Accumulate multiline field declarations (e.g. type on one line, name = tag; on the next).
              pendingSensitive = true;
              pendingFieldCode = candidate;
            } else {
              pendingSensitive = false;
              pendingFieldCode = "";
            }
          }
        }
        if (oneofOpen !== null && opens > closes) {
          current.oneofDepth += opens - closes;
        } else if (current.oneofDepth > 0) {
          current.oneofDepth = Math.max(0, current.oneofDepth + opens - closes);
        }
        current.depth += opens - closes;
        while (messageStack.length > 0 && messageStack.at(-1).depth <= 0) {
          messageStack.pop();
        }
      }
    }

    const options = assertReallyMeBuffaPlugins(bufGen);
    const generated = readText(generatedRust).replaceAll("\r\n", "\n");
    if (!generated.startsWith(`// @generated by reallyme-buffa-codegen ${buffaVersion}. DO NOT EDIT.\n`)) {
      fail(`${generatedRust} must identify the pinned native Buffa generator ${buffaVersion}`);
    }
    const source = scrubRustCommentsAndStrings(generated);
    if (/\b__reallyme_\w*/u.test(source)) {
      fail(`${generatedRust} contains a legacy hardening shim; regenerate with native Buffa`);
    }
    if (sensitiveFields.length === 0 && integers.size === 0) {
      return;
    }

    // Buffa resolves selectors by protobuf path segments. Custom owners use
    // the last matching selector, so a narrower rule can replace a default.
    const matchesSelector = (selector, path) => {
      if (!/^(?:\.|\.?[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*\.*)$/u.test(selector)) {
        fail(`${bufGen} contains an invalid native Buffa protobuf selector`);
      }
      const prefix = selector === "." ? selector : `.${selector.replace(/^\.|\.+$/gu, "")}`;
      return prefix === "." || path === prefix || path.startsWith(`${prefix}.`);
    };
    const selects = (option, path) => options.some(
      ([key, selector, extra]) => key === option && selector !== undefined &&
        extra === undefined && matchesSelector(selector, path),
    );
    const booleanOption = (name, fallback) => {
      const matches = options.filter(([key]) => key === name);
      if (matches.length === 0) {
        return fallback;
      }
      if (matches.length !== 1 || matches[0].length !== 2 || !["true", "false"].includes(matches[0][1])) {
        fail(`${bufGen} must set native Buffa option ${name} at most once to true or false`);
      }
      return matches[0][1] === "true";
    };
    const zeroize = booleanOption("zeroize", false);
    const preserveUnknown = booleanOption("unknown_fields", true);
    const strictJson = booleanOption("deny_unknown_json_fields", false);
    const packageName = /\bpackage\s+([A-Za-z_][A-Za-z0-9_.]*)\s*;/u.exec(protoText)?.[1];
    const qualifyMessage = (name) => (packageName === undefined ? `.${name}` : `.${packageName}.${name}`);
    const integerPaths = new Map([...integers].map(([name, fields]) => [qualifyMessage(name), fields]));
    const messagePaths = new Set(integerPaths.keys());
    for (const { message, field, kind } of sensitiveFields) {
      const messagePath = qualifyMessage(message);
      const fieldPath = `${messagePath}.${field}`;
      messagePaths.add(messagePath);
      const owner = options.findLast(
        ([key, selector]) => key === `${kind}_type_custom_in` &&
          selector !== undefined && matchesSelector(selector, fieldPath),
      );
      if (owner?.length !== 3 || owner[2].length === 0) {
        fail(`${bufGen} must configure a guarded ${kind} owner for ${fieldPath}`);
      }
      // Buffa checks the Rust owner traits and routes ProtoJSON through this
      // type's ProtoBytesJson or ProtoStringJson implementation.
      const ownerType = owner[2].replace(/\s+/gu, "");
      if (!options.some(([key, value, extra]) => key === "json_policy_type" &&
        value?.replace(/\s+/gu, "") === ownerType && extra === undefined)) {
        fail(`${bufGen} must configure json_policy_type for the guarded owner of ${fieldPath}`);
      }
    }

    // Transitive sensitive-owner closure: any message that owns a sensitive
    // message (directly, via repeated/optional/oneof, or as a map value) must
    // also satisfy full native Buffa zeroization, redaction, and strict ProtoJSON.
    const stripNestedMessages = (body) => {
      if (extractProtoBlocks(body, "message").length === 0) return body;
      const marked = body.replace(/\bmessage\s+[A-Za-z_][A-Za-z0-9_]*\s*\{/gu, () => "\0NESTED_MSG_START\0");
      let stripped = "";
      let cursor = 0;
      while (cursor < marked.length) {
        const marker = marked.indexOf("\0NESTED_MSG_START\0", cursor);
        if (marker === -1) {
          stripped += marked.slice(cursor);
          break;
        }
        stripped += marked.slice(cursor, marker);
        cursor = marker + "\0NESTED_MSG_START\0".length;
        let depth = 1;
        while (cursor < marked.length && depth > 0) {
          if (marked[cursor] === "{") depth += 1;
          else if (marked[cursor] === "}") depth -= 1;
          cursor += 1;
        }
        stripped += ";";
      }
      return stripped;
    };
    const messageRefs = new Map();
    const collectMessageRefs = (scopeText, prefix = "") => {
      for (const { name, body } of extractProtoBlocks(scopeText, "message")) {
        const qualified = prefix.length === 0 ? name : `${prefix}.${name}`;
        const fullPath = qualifyMessage(qualified);
        const ownBody = stripNestedMessages(body);
        const refs = new Set();
        for (const mapMatch of ownBody.matchAll(
          /(?:^|[;{}])\s*map\s*<\s*[A-Za-z_][A-Za-z0-9_]*\s*,\s*(\.?[A-Za-z_][A-Za-z0-9_.]*)\s*>\s+[A-Za-z_][A-Za-z0-9_]*\s*=\s*\d+\s*(?=[\[;])/gu,
        )) {
          refs.add(mapMatch[1]);
        }
        for (const fieldMatch of ownBody.matchAll(
          /(?:^|[;{}])\s*(?:(?:optional|required|repeated)\s+)?(\.?[A-Za-z_][A-Za-z0-9_.]*)\s+[A-Za-z_][A-Za-z0-9_]*\s*=\s*\d+\s*(?=[\[;])/gu,
        )) {
          refs.add(fieldMatch[1]);
        }
        messageRefs.set(fullPath, { qualified, refs });
        collectMessageRefs(body, qualified);
      }
    };
    collectMessageRefs(protoText);
    const resolveRef = (ownerQualified, ref) => {
      if (ref.startsWith(".")) return ref;
      if (packageName !== undefined && ref.startsWith(`${packageName}.`)) return `.${ref}`;
      const nestedCandidate = qualifyMessage(`${ownerQualified}.${ref}`);
      if (messageRefs.has(nestedCandidate)) return nestedCandidate;
      return qualifyMessage(ref);
    };
    let closureChanged = true;
    while (closureChanged) {
      closureChanged = false;
      for (const [ownerPath, { qualified, refs }] of messageRefs) {
        if (messagePaths.has(ownerPath)) continue;
        for (const ref of refs) {
          if (messagePaths.has(resolveRef(qualified, ref))) {
            messagePaths.add(ownerPath);
            closureChanged = true;
            break;
          }
        }
      }
    }

    // Extract balanced `{ ... }` blocks from scrubbed Rust source so formatting
    // (such as indented nested modules or multi-block oneof impls) cannot break
    // structural assertions.
    const extractRustBlock = (text, headerPattern) => {
      const match = headerPattern.exec(text);
      if (match === null) return null;
      const openBrace = text.indexOf("{", match.index + match[0].length - 1);
      if (openBrace === -1) return null;
      let depth = 0;
      for (let cursor = openBrace; cursor < text.length; cursor += 1) {
        if (text[cursor] === "{") depth += 1;
        else if (text[cursor] === "}") {
          depth -= 1;
          if (depth === 0) {
            return {
              index: match.index,
              text: text.slice(match.index, cursor + 1),
              body: text.slice(openBrace + 1, cursor),
            };
          }
        }
      }
      return null;
    };

    // The MessageName impl binds the Rust identifier (which may be prefixed)
    // to the protobuf message whose generator settings were just verified.
    const rustMessages = new Map();
    for (const match of generated.matchAll(
      /^[ \t]*impl ::buffa::MessageName for ((?:r#)?[A-Za-z_][A-Za-z0-9_]*)\s*\{[^}]*?\bconst FULL_NAME:\s*&'static str\s*=\s*"([A-Za-z0-9_.]+)";/gmu,
    )) {
      if (source.slice(match.index).trimStart().startsWith("impl ::buffa::MessageName for ")) {
        rustMessages.set(`.${match[2]}`, match[1]);
      }
    }
    for (const path of messagePaths) {
      if (!zeroize && !selects("zeroize_in", path)) {
        fail(`${bufGen} must enable native zeroization for ${path}`);
      }
      if (preserveUnknown || selects("unknown_fields_in", path)) {
        fail(`${bufGen} must disable binary unknown-field storage for ${path}`);
      }
      if (!strictJson && !selects("deny_unknown_json_fields_in", path)) {
        fail(`${bufGen} must reject unknown ProtoJSON fields for ${path}`);
      }
      if (!selects("borrowed_views_only_in", path)) {
        fail(`${bufGen} must use borrowed-only Buffa views for ${path}`);
      }
      if (selects("skip_debug", path)) {
        fail(`${bufGen} must keep native Debug redaction for ${path}`);
      }
      const name = rustMessages.get(path);
      if (name === undefined) {
        fail(`${generatedRust} is missing native Buffa message ${path}`);
      }
      const escapedName = escapeRegExpLiteral(name);
      const drop = new RegExp(
        `^[ \\t]*impl ::core::ops::Drop for ${escapedName}\\s*\\{\\s*fn drop\\(&mut self\\)\\s*\\{\\s*::buffa::sensitive::Zeroize::zeroize\\(self\\);\\s*\\}\\s*\\}`,
        "mu",
      );
      const zeroizeImpl = extractRustBlock(
        source,
        new RegExp(`^[ \\t]*impl ::buffa::sensitive::Zeroize for ${escapedName}\\s*\\{`, "mu"),
      );
      if (
        zeroizeImpl === null ||
        !new RegExp(`^[ \\t]*impl ::buffa::sensitive::ZeroizeOnDrop for ${escapedName}\\s*\\{\\s*\\}`, "mu").test(source) ||
        !drop.test(source)
      ) {
        fail(`${generatedRust} is missing native Buffa zeroization for ${path}`);
      }
      const message = extractRustBlock(
        source,
        new RegExp(`^[ \\t]*pub struct ${escapedName}\\s*\\{`, "mu"),
      );
      if (message === null || /\b__buffa_unknown_fields\b/u.test(message.text)) {
        fail(`${generatedRust} must define ${path} without binary unknown-field storage`);
      }
      const deserialize = extractRustBlock(
        source,
        new RegExp(`^[ \\t]*impl<'de> ::serde::Deserialize<'de> for ${escapedName}\\s*\\{`, "mu"),
      );
      if (!deserialize?.text.includes("::buffa::sensitive::JsonErrorReason::UnknownField")) {
        fail(`${generatedRust} must reject unknown ProtoJSON fields for ${path}`);
      }
      const debug = extractRustBlock(
        source,
        new RegExp(`^[ \\t]*impl ::core::fmt::Debug for ${escapedName}\\s*\\{`, "mu"),
      );
      const debugBody = debug === null ? "" : generated.slice(debug.index, debug.index + debug.text.length);
      const fields = [...debugBody.matchAll(/\.field\s*\(/gu)].filter(({ index }) =>
        debug.text.startsWith(".field", index));
      for (const [field, type] of integerPaths.get(path) ?? []) {
        const storage = new RegExp(`\\bpub\\s+${field}:\\s*::core::option::Option<${type}>,`, "u");
        const wipeFn = extractRustBlock(
          zeroizeImpl.body,
          /\bfn zeroize\s*\(\s*&mut self\s*\)\s*\{/u,
        );
        const wipe = wipeFn?.body ?? "";
        // Inspect the actual wipe implementation, not a setter that clears
        // the previous value or a comment containing the same statement.
        // Buffa 0.1.4+ emits `zeroize_option(&mut self.<field>)` for optional
        // fields so both the contained value and residual Option storage are
        // wiped, while non-optional sibling fields use `Zeroize::zeroize`.
        const statements = wipe.split(";").map(line => line.trim()).filter(Boolean);
        const optionWipe = new RegExp(
          `^::buffa::sensitive::zeroize_option\\(\\s*&mut\\s+self\\.${field}\\s*,?\\s*\\)$`,
          "u",
        );
        const validStatement =
          /^::buffa::sensitive::(?:Zeroize::zeroize|zeroize_option)\(\s*&mut\s+self\.\w+\s*,?\s*\)$/u;
        if (!storage.test(message.text) || !statements.some(line => optionWipe.test(line)) ||
            statements.some(line => !validStatement.test(line)) ||
            !fields.some(({ index }) => debugBody.startsWith(`.field("${field}", &::core::format_args!("[REDACTED]"))`, index))) {
          fail(`${generatedRust} must store, wipe and redact sensitive integer ${path}.${field}`);
        }
      }
      if (fields.length === 0 || fields.some(({ index }) =>
        !/^\.field\(\s*"[A-Za-z_][A-Za-z0-9_]*",\s*&::core::format_args!\("\[REDACTED\]"\),?\s*\)/u
          .test(debugBody.slice(index)),
      )) {
        fail(`${generatedRust} is missing native Buffa Debug redaction for ${path}`);
      }
    }
  };

  return { assertGeneratedProtoHardeningPolicy };
}
