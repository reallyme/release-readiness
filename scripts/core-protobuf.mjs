// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { relative } from "node:path";
import { BUFFA_REQUIREMENT, buffaRuntimeMatches, supportedBuffaVersion } from "./protobuf-buffa.mjs";
import { assertProtobufSources } from "./protobuf-source.mjs";
import {
  escapeRegExpLiteral,
  scrubProtoCommentsAndStrings,
  scrubRustCommentsAndStrings,
  scrubSlashCommentsPreservingStrings,
} from "./core-scrub.mjs";

const REALLYME_BUFFA_RUNTIME = "reallyme-buffa";
const REALLYME_BUFFA_GENERATORS = [
  { package: "reallyme-protoc-gen-buffa", executable: "protoc-gen-reallyme-buffa" },
  {
    package: "reallyme-protoc-gen-buffa-packaging",
    executable: "protoc-gen-reallyme-buffa-packaging",
  },
];
const REALLYME_ENGINEERING_REFERENCES = [
  "https://github.com/reallyme/.github/blob/HEAD/ENGINEERING_PHILOSOPHY.md",
  "https://github.com/reallyme/.github/blob/e06ea96b209f3e2037f3414024508b78832d0986/ARCHITECTURE.md",
];

export function createProtobufPolicies({
  root,
  fail,
  requireTrackedFiles,
  requireTracked,
  resolveRepositoryPath,
  assertRegularFile,
  assertRepositoryDirectory,
  assertPathsAbsent,
  readText,
  loadTrackedFiles,
  assertContains,
  assertNotContains,
  run,
  runCommands,
  snapshotDirectory,
  assertSnapshotsEqual,
  snapshotRepositoryFilesOutside,
  assertRepositorySnapshotsEqual,
  pathIsInside,
  readCargoMetadata,
  assertCargoMetadataDocument,
  assertNoUpstreamBuffaDependencies,
  stripWorkflowInlineComment,
  unquoteWorkflowScalar,
  parseWorkflowInlineSequence,
  parseWorkflowBlockSequence,
  normalizeWorkflowCoveragePath,
  assertWorkflowChangePathCovered,
  assertWorkflowUsesStep,
  assertWorkflowUsesStepPinnedTo,
  assertWorkflowRunStep,
  assertWorkflowToolVersion,
  extractWorkflowSteps,
  assertRequiredVerificationStep,
}) {
  const validateGeneratedArtifactsPolicy = (regeneration) => {
    const generatedPaths = regeneration?.generatedPaths ?? [];
    const commands = regeneration?.commands ?? [];
    if (!Array.isArray(generatedPaths) || generatedPaths.length === 0) {
      fail("generated artifact freshness check requires at least one generated path");
    }
    if (generatedPaths.some((path) => typeof path !== "string" || path.length === 0)) {
      fail("generated artifact paths must be non-empty strings");
    }
    if (!Array.isArray(commands) || commands.length === 0) {
      fail("generated artifact freshness check requires at least one regeneration command");
    }
    const normalizedPaths = generatedPaths.map((path) =>
      relative(root, assertRepositoryDirectory(path, "generated artifact path")).replaceAll(
        "\\",
        "/",
      ),
    );
    if (normalizedPaths.some((path) => path.length === 0 || path === ".")) {
      fail("generated artifact paths must not include the repository root");
    }
    for (const [index, path] of normalizedPaths.entries()) {
      if (
        normalizedPaths.some(
          (candidate, candidateIndex) =>
            candidateIndex !== index && pathIsInside(path, candidate),
        )
      ) {
        fail("generated artifact paths must not overlap");
      }
    }
    for (const entry of commands) {
      if (!Array.isArray(entry) || entry.length < 2 || entry.length > 3) {
        fail("regeneration commands must be [command, args, options?] tuples");
      }
      const [command, args] = entry;
      if (
        typeof command !== "string" ||
        command.length === 0 ||
        !Array.isArray(args) ||
        args.some((arg) => typeof arg !== "string")
      ) {
        fail("regeneration commands require a command and string arguments");
      }
      const options = entry[2];
      if (
        options !== undefined &&
        (options === null || typeof options !== "object" || Array.isArray(options))
      ) {
        fail("regeneration command options must be an object");
      }
    }
    return { generatedPaths: normalizedPaths, commands };
  };

  const assertGeneratedArtifactsFresh = (regeneration) => {
    const { generatedPaths, commands } = validateGeneratedArtifactsPolicy(regeneration);

    const snapshotsBefore = new Map(
      generatedPaths.map((path) => [path, snapshotDirectory(path)]),
    );
    const repositoryBefore = requireTrackedFiles
      ? snapshotRepositoryFilesOutside(generatedPaths)
      : null;
    runCommands(commands);
    for (const path of generatedPaths) {
      assertSnapshotsEqual(path, snapshotsBefore.get(path), snapshotDirectory(path));
    }
    if (repositoryBefore !== null) {
      assertRepositorySnapshotsEqual(
        repositoryBefore,
        snapshotRepositoryFilesOutside(generatedPaths),
      );
    }
  };

  const classifyProtoScalars = (protoSchema, protoText, scalarFieldClassifications) => {
    if (!Array.isArray(scalarFieldClassifications)) {
      fail("generated proto scalar field classifications must be an array");
    }
    const classifications = scalarFieldClassifications.map((entry) => {
      if (
        entry !== null &&
        typeof entry === "object" &&
        !Array.isArray(entry) &&
        typeof entry.message === "string" &&
        /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/u.test(entry.message) &&
        typeof entry.field === "string" &&
        /^[A-Za-z_][A-Za-z0-9_]*(?:\.(?:key|value))?$/u.test(entry.field) &&
        (entry.kind === "bytes" || entry.kind === "string") &&
        (entry.sensitivity === "sensitive" || entry.sensitivity === "public") &&
        Object.keys(entry).every((key) =>
          ["message", "field", "kind", "sensitivity"].includes(key),
        )
      ) {
        return {
          field: entry.field,
          kind: entry.kind,
          message: entry.message,
          sensitivity: entry.sensitivity,
        };
      }
      fail(
        "generated proto scalar classifications require { message, field, kind, sensitivity } objects",
      );
    });
    const classificationKeys = new Set();
    for (const entry of classifications) {
      const key = `${entry.message}.${entry.field}:${entry.kind}`;
      if (classificationKeys.has(key)) {
        fail(`generated proto scalar classification is duplicated for ${key}`);
      }
      classificationKeys.add(key);
    }
    const scalarSchemaKeys = new Set();
    if (/\bextend\s+[.A-Za-z_][.A-Za-z0-9_]*\s*\{/u.test(protoText)) {
      fail(`${protoSchema} protobuf extensions require an explicit scalar-classifier extension`);
    }
    const stripNestedMessageBlocks = (body) => {
      if (extractProtoBlocks(body, "message").length === 0) return body;
      const marked = body.replace(
        /\bmessage\s+[A-Za-z_][A-Za-z0-9_]*\s*\{/gu,
        () => "\0NESTED_MSG_START\0",
      );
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
    const collectMessageScalars = (scopeText, prefix = "") => {
      for (const { name, body } of extractProtoBlocks(scopeText, "message")) {
        const qualified = prefix.length === 0 ? name : `${prefix}.${name}`;
        if (/\bgroup\s+[A-Za-z_][A-Za-z0-9_]*\b[^;{}]*\{/u.test(body)) {
          fail(`${protoSchema} protobuf groups require an explicit scalar-classifier extension`);
        }
        // Strip nested message blocks from the parent body before scanning its
        // own fields so nested fields are attributed only to their owning message.
        if (extractProtoBlocks(body, "message").length > 0) {
          collectMessageScalars(body, qualified);
        }
        const ownBody = stripNestedMessageBlocks(body);
        for (const mapMatch of ownBody.matchAll(
          /(?:^|[;{}])\s*map\s*<\s*([A-Za-z_][A-Za-z0-9_]*)\s*,\s*([A-Za-z_][A-Za-z0-9_.]*)\s*>\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*\d+\s*(?=[\[;])/gu,
        )) {
          const [, keyType, valueType, fieldName] = mapMatch;
          if (keyType === "string") {
            scalarSchemaKeys.add(`${qualified}.${fieldName}.key:string`);
          }
          if (valueType === "bytes" || valueType === "string") {
            scalarSchemaKeys.add(`${qualified}.${fieldName}.value:${valueType}`);
          }
        }
        for (const fieldMatch of ownBody.matchAll(
          /(?:^|[;{}])\s*(?:(?:optional|required|repeated)\s+)?(bytes|string)\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*\d+\s*(?=[\[;])/gu,
        )) {
          scalarSchemaKeys.add(`${qualified}.${fieldMatch[2]}:${fieldMatch[1]}`);
        }
      }
    };
    collectMessageScalars(protoText);
    for (const key of scalarSchemaKeys) {
      if (!classificationKeys.has(key)) {
        fail(`${protoSchema} has unclassified protobuf scalar field ${key}`);
      }
    }
    for (const key of classificationKeys) {
      if (!scalarSchemaKeys.has(key)) {
        fail(`generated proto scalar classification is stale for ${key}`);
      }
    }
    return classifications.filter(({ sensitivity }) => sensitivity === "sensitive");
  };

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

  const assertReallyMeBuffaRuntime = (protoCargo, version) => {
    if (requireTrackedFiles) {
      requireTracked(protoCargo);
    }
    const manifestPath = assertRegularFile(protoCargo);
    // Cargo interprets workspace inheritance, aliases, and dependency source
    // declarations. Reading metadata avoids matching unused or commented TOML.
    const metadata = readCargoMetadata([
      "metadata", "--format-version", "1", "--no-deps", "--locked", "--offline",
      "--manifest-path", manifestPath,
    ]);
    if (!Array.isArray(metadata?.packages)) {
      fail("Cargo metadata must expose the protobuf package");
    }
    assertNoUpstreamBuffaDependencies(metadata.packages);
    const protoPackage = metadata.packages.find((candidate) => candidate?.manifest_path === manifestPath);
    if (typeof protoPackage?.name !== "string") {
      fail(`${protoCargo} must identify a Cargo package`);
    }
    assertCargoMetadataDocument(metadata, {
      packages: [{
        name: protoPackage.name,
        dependencies: [{
          name: REALLYME_BUFFA_RUNTIME,
          rename: "buffa",
          kind: null,
          target: null,
          source: "registry",
        }],
      }],
    });
    const acceptsToolchain = (requirement) => buffaRuntimeMatches(requirement, version);
    const runtime = protoPackage.dependencies.find((dependency) =>
      dependency.name === REALLYME_BUFFA_RUNTIME && dependency.rename === "buffa" &&
      dependency.kind === null && dependency.target === null,
    );
    if (!acceptsToolchain(runtime?.req)) {
      fail(`${protoCargo} registry buffa requirement is ${runtime?.req ?? "missing"}, expected =${version} or a caret within ${BUFFA_REQUIREMENT} accepting ${version}`);
    }
    for (const dependency of protoPackage.dependencies) {
      const isBuffaAlias = dependency.rename === "buffa";
      const matchesToolchain = dependency.name === REALLYME_BUFFA_RUNTIME &&
        acceptsToolchain(dependency.req) && dependency.source === runtime.source;
      if (isBuffaAlias && !matchesToolchain) {
        fail(`${protoCargo} must use only the registry ${REALLYME_BUFFA_RUNTIME} runtime as buffa`);
      }
    }
    if (!Array.isArray(runtime.features) || protoPackage.features === null ||
        typeof protoPackage.features !== "object" ||
        !Object.values(protoPackage.features).every((entries) => Array.isArray(entries))) {
      fail(`${protoCargo} has malformed Cargo feature metadata`);
    }
    if (runtime.req.startsWith("^")) {
      // The published requirement permits compatible updates. CI must compile
      // the generated code with the exact runtime used by the generator.
      const locked = readCargoMetadata([
        "metadata", "--format-version", "1", "--locked", "--offline", "--all-features",
        "--manifest-path", manifestPath,
      ]);
      if (!Array.isArray(locked?.resolve?.nodes) || !Array.isArray(locked?.packages)) {
        fail(`${protoCargo} has malformed locked Cargo resolution metadata`);
      }
      const protoNode = locked.resolve.nodes.find(({ id }) => id === protoPackage.id);
      const edges = protoNode?.deps?.filter(({ name, dep_kinds: kinds }) =>
        name === "buffa" && kinds?.some(({ kind, target }) => kind === null && target === null),
      );
      const selected = locked.packages.find(({ id }) => id === edges?.[0]?.pkg);
      if (edges?.length !== 1 || selected?.name !== REALLYME_BUFFA_RUNTIME ||
          selected.version !== version || selected.source !== runtime.source) {
        fail(`${protoCargo} must resolve buffa to locked registry ${REALLYME_BUFFA_RUNTIME} ${version}`);
      }
    }
    const forwardedFeatures = Object.values(protoPackage.features).flat();
    for (const feature of ["json", "zeroize"]) {
      if (
        !runtime.features.includes(feature) &&
        !forwardedFeatures.includes(`buffa/${feature}`) &&
        !forwardedFeatures.includes(`buffa?/${feature}`)
      ) {
        fail(`${protoCargo} must enable the ${feature} feature on buffa`);
      }
    }
  };


  const assertReallyMeBuffaPlugins = (bufGen) => {
    // Require explicit local executables in Buf's block-form plugin list. A
    // comment or a matching option under a different plugin cannot satisfy it.
    const lines = readText(bufGen)
      .split(/\r?\n/u)
      .map((line) => stripWorkflowInlineComment(line).trimEnd())
      .filter((line) => line.length !== 0);
    const pluginHeaders = [...lines.keys()].filter((index) => /^plugins:\s*$/u.test(lines[index]));
    if (pluginHeaders.length !== 1) {
      fail(`${bufGen} must declare one top-level plugins block`);
    }
    const entries = [];
    for (const line of lines.slice(pluginHeaders[0] + 1)) {
      if (!line.startsWith(" ")) {
        break;
      }
      const item = /^ {2}-\s+(.+)$/u.exec(line);
      if (item !== null) {
        entries.push([`    ${item[1]}`]);
      } else if (entries.length !== 0) {
        entries.at(-1).push(line);
      }
    }
    const localEntries = [];
    for (const entry of entries) {
      if (entry.some((line) =>
        /^ {4}(?:local|remote|protoc_builtin):/u.test(line) &&
        /(?<![\w-])(?:protoc-gen-buffa(?:-packaging)?|buffa(?:-packaging)?)(?![\w-])/u.test(line),
      )) {
        fail(`${bufGen} must use the ReallyMe Buffa plugins for Rust generation`);
      }
      const declarations = entry.filter((line) => /^ {4}local:(?:\s|$)/u.test(line));
      if (declarations.length === 0) {
        continue;
      }
      if (declarations.length !== 1) {
        fail(`${bufGen} defines local more than once in a plugin entry`);
      }
      const command = unquoteWorkflowScalar(declarations[0].slice("    local:".length));
      localEntries.push({ command, entry });
    }
    for (const { executable } of REALLYME_BUFFA_GENERATORS) {
      const count = localEntries.filter(({ command }) => command === executable).length;
      if (count !== 1) {
        fail(`${bufGen} must declare local plugin ${executable} exactly once`);
      }
    }
    const generator = localEntries.find(({ command }) => command === REALLYME_BUFFA_GENERATORS[0].executable);
    const optionPrefix = "    opt:";
    const optionHeaders = [...generator.entry.keys()].filter(
      (index) => generator.entry[index].startsWith(optionPrefix),
    );
    if (optionHeaders.length !== 1) {
      fail(`${bufGen} must declare one opt field for ${generator.command}`);
    }
    const optionIndex = optionHeaders[0];
    const inlineOptions = generator.entry[optionIndex].slice(optionPrefix.length).trim();
    const options = inlineOptions.length === 0
      ? parseWorkflowBlockSequence(bufGen, generator.entry, optionIndex, 4, generator.command)
      : parseWorkflowInlineSequence(bufGen, generator.command, inlineOptions);
    const configuredOptions = options.flatMap((entry) => entry.split(","))
      .filter((entry) => entry.trim().length !== 0)
      .map((entry) => entry.split("=").map((part) => part.trim()));
    for (const option of ["views", "json"]) {
      const matches = configuredOptions.filter(([key]) => key === option);
      if (matches.length !== 1 || matches[0].length !== 2 || matches[0][1] !== "true") {
        fail(`${bufGen} ${generator.command} must set ${option}=true exactly once`);
      }
    }
    return configuredOptions;
  };

  const assertReallyMeProtobufReleasePolicy = (policy) => {
    const assertBufBreakingStep = (breaking, label, inputs) => {
      if (breaking === null || typeof breaking !== "object" || Array.isArray(breaking)) {
        fail(`${label} must be an object`);
      }
      if (
        typeof breaking.run !== "string" ||
        !/(?:^|[\n;&|])\s*buf\s+breaking\b/u.test(breaking.run) ||
        /\|\|\s*true\b/u.test(breaking.run)
      ) {
        fail(`${label} run command must execute buf breaking without suppressing failures`);
      }
      assertRequiredVerificationStep(breaking, label, inputs);
    };

    const {
      workflow = ".github/workflows/protobuf-ci.yml",
      checkerPath = "scripts/check_release_readiness.mjs",
      // Retain an explicit legacy override while pinned consumers migrate from
      // the former vendored-core model. New consumers reference their checker;
      // the immutable core remains owned by the package runner.
      corePath = null,
      bufVersion = null,
      buffaVersion = null,
      installBufStepName = "Install buf",
      installBufUses = null,
      installBufAction = null,
      installBufRun = null,
      installBuffaStepName = "Install pinned Buffa generators",
      lintStepName = "Lint protobuf schema",
      generateStepName = "Regenerate protobuf artifacts",
      hardeningPolicy,
      protoCargo = "crates/proto/Cargo.toml",
      bufGen = "buf.gen.yaml",
      protobufFirst,
      breaking,
      generatedFreshnessMode = false,
      generatedFreshness,
      generatedFreshnessStepName = "Check release readiness generated freshness",
      generatedFreshnessStepRun =
        "node .release-readiness/scripts/run-consumer-check.mjs --generated-freshness",
      workflowMode = "explicit",
    } = policy ?? {};

    if (typeof checkerPath !== "string" || checkerPath.length === 0) {
      fail("protobuf release checker path must be a non-empty string");
    }
    if (corePath !== null && (typeof corePath !== "string" || corePath.length === 0)) {
      fail("legacy protobuf release core path must be null or a non-empty string");
    }
    const releaseReadinessPath = normalizeWorkflowCoveragePath(
      workflow,
      corePath ?? checkerPath,
    );

    assertWorkflowToolVersion(workflow, "BUF_VERSION", bufVersion);
    const toolchainVersion = assertWorkflowToolVersion(workflow, "BUFFA_VERSION", buffaVersion);
    if (!supportedBuffaVersion(toolchainVersion)) {
      fail(`${workflow} BUFFA_VERSION must satisfy ${BUFFA_REQUIREMENT}`);
    }
    assertWorkflowChangePathCovered(workflow, releaseReadinessPath);
    const { generatedPaths } = validateGeneratedArtifactsPolicy(generatedFreshness);
    if (protobufFirst !== undefined) {
      assertProtobufFirstPolicy(protobufFirst, checkerPath);
    } else if (requireTrackedFiles) {
      assertProtobufSources({ trackedFiles: loadTrackedFiles(), readText, fail });
    }
    if (breaking !== undefined) {
      assertBufBreakingStep(
        { workflow, ...breaking },
        "protobuf release breaking-change check",
        [releaseReadinessPath],
      );
    }

    if (installBufUses !== null && installBufAction !== null) {
      fail("protobuf release policy must select one install-buf action constraint");
    }
    if (installBufUses !== null) {
      assertWorkflowUsesStep(workflow, installBufStepName, installBufUses);
    }
    if (installBufAction !== null) {
      assertWorkflowUsesStepPinnedTo(workflow, installBufStepName, installBufAction);
    }
    if (installBufRun !== null) {
      assertWorkflowRunStep(workflow, installBufStepName, installBufRun);
    }
    assertWorkflowRunStep(
      workflow,
      installBuffaStepName,
      REALLYME_BUFFA_GENERATORS.map((generator) =>
        `cargo install ${generator.package} --version "=$BUFFA_VERSION" --locked`,
      ).join("\n"),
    );
    assertWorkflowRunStep(workflow, generatedFreshnessStepName, generatedFreshnessStepRun);

    if (workflowMode === "explicit") {
      assertWorkflowRunStep(workflow, lintStepName, "buf lint");
      assertWorkflowRunStep(workflow, generateStepName, "buf generate");
    } else if (workflowMode === "delegated") {
      const duplicateCommands = extractWorkflowSteps(workflow).filter(
        (step) =>
          step.name !== generatedFreshnessStepName &&
          typeof step.run === "string" &&
          /(?:^|\n)\s*buf\s+(?:lint|generate)\b/u.test(step.run),
      );
      if (duplicateCommands.length > 0) {
        fail(
          `${workflow} duplicates protobuf generation outside ${generatedFreshnessStepName}`,
        );
      }
    } else {
      fail(`unsupported protobuf workflow mode ${workflowMode}`);
    }

    if (hardeningPolicy === null || typeof hardeningPolicy !== "object" || Array.isArray(hardeningPolicy)) {
      fail("protobuf release policy requires native Buffa hardeningPolicy");
    }
    assertReallyMeBuffaRuntime(protoCargo, toolchainVersion);
    assertGeneratedProtoHardeningPolicy({ ...hardeningPolicy, bufGen, buffaVersion: toolchainVersion });
    const generatedRust = relative(root, assertRegularFile(hardeningPolicy.generatedRust))
      .replaceAll("\\", "/");
    if (!generatedPaths.some((path) => pathIsInside(generatedRust, path))) {
      fail("native Buffa generatedRust must be inside a declared regeneration directory");
    }

    if (generatedFreshnessMode) {
      for (const { executable } of REALLYME_BUFFA_GENERATORS) {
        const result = run(executable, ["--version"], { capture: true });
        if (result.stdout.trim() !== `${executable} ${toolchainVersion}`) {
          fail(`${executable} must report version ${toolchainVersion}`);
        }
      }
      assertGeneratedArtifactsFresh(generatedFreshness);
    }
  };


  const assertProtobufFirstPolicy = (policy, defaultCheckerPath = "scripts/check_release_readiness.mjs") => {
    if (policy === null || typeof policy !== "object" || Array.isArray(policy)) {
      fail("protobuf-first policy must be an object");
    }
    const {
      contractPath = "contracts/README.md",
      checkerPath = defaultCheckerPath,
      schemaPaths,
      verification,
      breaking,
      sdkConformance,
    } = policy;
    const requireTrackedInputs = (paths, label) => {
      if (!Array.isArray(paths) || paths.length === 0 || new Set(paths).size !== paths.length) {
        fail(`protobuf-first ${label} must list at least one unique tracked file`);
      }
      for (const path of paths) {
        requireTracked(path);
        assertRegularFile(path);
      }
    };

    requireTrackedInputs([contractPath, checkerPath], "contract and checker");
    for (const reference of REALLYME_ENGINEERING_REFERENCES) {
      assertContains(contractPath, `](${reference})`);
    }
    requireTrackedInputs(schemaPaths, "schemaPaths");
    for (const path of schemaPaths) {
      if (!path.endsWith(".proto")) {
        fail(`${path} must be a protobuf schema`);
      }
      assertProtoContract(path);
    }
    assertProtobufSources({ trackedFiles: loadTrackedFiles(), readText, fail });
    const contractInputs = [contractPath, checkerPath, ...schemaPaths];
    assertRequiredVerificationStep(verification, "protobuf-first verification", contractInputs);
    if (breaking !== undefined) {
      if (breaking === null || typeof breaking !== "object" || Array.isArray(breaking)) {
        fail("protobuf-first breaking policy must be an object");
      }
      if (
        typeof breaking.run !== "string" ||
        !/(?:^|[\n;&|])\s*buf\s+breaking\b/u.test(breaking.run) ||
        /\|\|\s*true\b/u.test(breaking.run)
      ) {
        fail("protobuf-first breaking run command must execute buf breaking without suppressing failures");
      }
      assertRequiredVerificationStep(breaking, "protobuf-first breaking-change verification", contractInputs);
    }

    if (sdkConformance === undefined) {
      return;
    }
    if (sdkConformance === null || typeof sdkConformance !== "object" || Array.isArray(sdkConformance)) {
      fail("protobuf-first sdkConformance must be an object");
    }
    const { sharedFixtures, lanes, errorReasonEnum } = sdkConformance;
    requireTrackedInputs(sharedFixtures, "sdkConformance.sharedFixtures");
    if (errorReasonEnum !== undefined) {
      if (
        errorReasonEnum === null ||
        typeof errorReasonEnum !== "object" ||
        Array.isArray(errorReasonEnum) ||
        typeof errorReasonEnum.schemaPath !== "string" ||
        !schemaPaths.includes(errorReasonEnum.schemaPath) ||
        typeof errorReasonEnum.enumName !== "string" ||
        !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(errorReasonEnum.enumName)
      ) {
        fail("protobuf-first sdkConformance.errorReasonEnum requires a declared schemaPath and enumName");
      }
      const proto = scrubSlashCommentsPreservingStrings(readText(errorReasonEnum.schemaPath));
      const enumBlock = extractProtoBlocks(proto, "enum").find(
        (block) => block.name === errorReasonEnum.enumName,
      );
      if (enumBlock === undefined) {
        fail(`${errorReasonEnum.schemaPath} does not define error reason enum ${errorReasonEnum.enumName}`);
      }
      const reasons = [
        ...enumBlock.body.matchAll(/^\s*([A-Z][A-Z0-9_]*)\s*=\s*(-?\d+)\s*(?:\[[^\]]*\])?\s*;/gmu),
      ]
        .map((match) => ({ name: match[1], number: Number.parseInt(match[2], 10) }))
        .filter(({ name, number }) => number !== 0 && !name.endsWith("_UNSPECIFIED"));
      const fixtureCorpus = sharedFixtures.map((fixture) => readText(fixture)).join("\n");
      for (const { name } of reasons) {
        if (!fixtureCorpus.includes(name)) {
          fail(`protobuf-first shared fixtures do not cover shared error reason ${name}`);
        }
      }
    }
    if (!Array.isArray(lanes) || lanes.length === 0) {
      fail("protobuf-first sdkConformance must declare at least one SDK lane");
    }
    const sdkNames = new Set();
    const steps = new Set();
    for (const lane of lanes) {
      const { sdk, workflow, job, step } = lane ?? {};
      if (typeof sdk !== "string" || !/^[a-z][a-z0-9-]*$/u.test(sdk) || sdkNames.has(sdk)) {
        fail("protobuf-first SDK lanes must have distinct lowercase SDK identifiers");
      }
      sdkNames.add(sdk);
      assertRequiredVerificationStep(lane, `protobuf-first SDK lane ${sdk}`, [...contractInputs, ...sharedFixtures]);
      const location = JSON.stringify([workflow, job, step]);
      if (steps.has(location)) {
        fail("protobuf-first SDK lanes must use distinct workflow steps");
      }
      steps.add(location);
    }
  };


  const stripProtoLineComments = (text) =>
    text
      .split("\n")
      .map((line) => {
        const commentStart = line.indexOf("//");
        return commentStart === -1 ? line : line.slice(0, commentStart);
      })
      .join("\n");

  const extractProtoBlocks = (protoText, keyword) => {
    const blocks = [];
    const declarationPattern = new RegExp(`\\b${keyword}\\s+([A-Za-z_][A-Za-z0-9_]*)\\s*\\{`, "g");
    let match = declarationPattern.exec(protoText);
    while (match !== null) {
      let depth = 1;
      let cursor = declarationPattern.lastIndex;
      while (cursor < protoText.length && depth > 0) {
        const char = protoText[cursor];
        if (char === "{") {
          depth += 1;
        } else if (char === "}") {
          depth -= 1;
        }
        cursor += 1;
      }
      if (depth !== 0) {
        fail(`proto ${keyword} ${match[1]} has unbalanced braces`);
      }
      blocks.push({
        name: match[1],
        body: protoText.slice(declarationPattern.lastIndex, cursor - 1),
      });
      declarationPattern.lastIndex = cursor;
      match = declarationPattern.exec(protoText);
    }
    return blocks;
  };

  const parseProtoReservations = (path, ownerKind, ownerName, body) => {
    const numberRanges = [];
    const names = new Set();
    for (const declaration of body.matchAll(/\breserved\s+([^;]+);/gu)) {
      for (const rawEntry of declaration[1].split(",")) {
        const entry = rawEntry.trim();
        const nameMatch = /^"([A-Za-z_][A-Za-z0-9_]*)"$/u.exec(entry);
        if (nameMatch !== null) {
          if (names.has(nameMatch[1])) {
            fail(`${path} ${ownerKind} ${ownerName} reserves name ${nameMatch[1]} more than once`);
          }
          names.add(nameMatch[1]);
          continue;
        }
        const rangeMatch = /^(-?\d+)(?:\s+to\s+(-?\d+|max))?$/u.exec(entry);
        if (rangeMatch === null) {
          fail(`${path} ${ownerKind} ${ownerName} has unsupported reservation ${entry}`);
        }
        const start = Number.parseInt(rangeMatch[1], 10);
        const end =
          rangeMatch[2] === undefined
            ? start
            : rangeMatch[2] === "max"
              ? ownerKind === "message"
                ? 536_870_911
                : 2_147_483_647
              : Number.parseInt(rangeMatch[2], 10);
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end) {
          fail(`${path} ${ownerKind} ${ownerName} has invalid reservation ${entry}`);
        }
        if (
          numberRanges.some(
            ([existingStart, existingEnd]) =>
              start <= existingEnd && end >= existingStart,
          )
        ) {
          fail(`${path} ${ownerKind} ${ownerName} has overlapping reserved number ranges`);
        }
        numberRanges.push([start, end]);
      }
    }
    return { numberRanges, names };
  };

  const isReservedProtoNumber = (number, reservations) =>
    reservations.numberRanges.some(([start, end]) => number >= start && number <= end);

  const assertProtoContract = (path) => {
    const proto = scrubSlashCommentsPreservingStrings(readText(path));

    for (const block of extractProtoBlocks(proto, "enum")) {
      const reservations = parseProtoReservations(path, "enum", block.name, block.body);
      const names = new Set();
      const numbers = new Set();
      const values = [
        ...block.body.matchAll(
          /^\s*([A-Z][A-Z0-9_]*)\s*=\s*(-?\d+)\s*(?:\[[^\]]*\])?\s*;/gmu,
        ),
      ].map((match) => ({
        name: match[1],
        number: Number.parseInt(match[2], 10),
      }));
      if (values.length === 0) {
        fail(`${path} enum ${block.name} must define at least one value`);
      }
      if (values[0].number !== 0 || !values[0].name.endsWith("_UNSPECIFIED")) {
        fail(`${path} enum ${block.name} must start with an UNSPECIFIED value at zero`);
      }
      for (const value of values) {
        if (
          !Number.isSafeInteger(value.number) ||
          value.number < -2_147_483_648 ||
          value.number > 2_147_483_647
        ) {
          fail(`${path} enum ${block.name} value ${value.name} is outside int32 range`);
        }
        if (names.has(value.name)) {
          fail(`${path} enum ${block.name} defines name ${value.name} more than once`);
        }
        if (numbers.has(value.number)) {
          fail(`${path} enum ${block.name} reuses number ${value.number}`);
        }
        if (reservations.names.has(value.name)) {
          fail(`${path} enum ${block.name} reuses reserved name ${value.name}`);
        }
        if (isReservedProtoNumber(value.number, reservations)) {
          fail(`${path} enum ${block.name} reuses reserved number ${value.number}`);
        }
        names.add(value.name);
        numbers.add(value.number);
      }
    }

    for (const block of extractProtoBlocks(proto, "message")) {
      const reservations = parseProtoReservations(path, "message", block.name, block.body);
      const names = new Set();
      const numbers = new Set();
      const fields = [
        ...block.body.matchAll(
          /^\s*(?:optional\s+|repeated\s+)?(?:map\s*<[^>]+>|[A-Za-z_][A-Za-z0-9_.]*)\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(\d+)\s*(?:\[[^\]]*\])?\s*;/gmu,
        ),
      ].map((match) => ({
        name: match[1],
        number: Number.parseInt(match[2], 10),
      }));
      for (const field of fields) {
        if (
          !Number.isSafeInteger(field.number) ||
          field.number < 1 ||
          field.number > 536_870_911 ||
          (field.number >= 19_000 && field.number <= 19_999)
        ) {
          fail(`${path} message ${block.name} field ${field.name} has invalid number ${field.number}`);
        }
        if (names.has(field.name)) {
          fail(`${path} message ${block.name} defines field ${field.name} more than once`);
        }
        if (numbers.has(field.number)) {
          fail(`${path} message ${block.name} reuses field number ${field.number}`);
        }
        if (reservations.names.has(field.name)) {
          fail(`${path} message ${block.name} reuses reserved name ${field.name}`);
        }
        if (isReservedProtoNumber(field.number, reservations)) {
          fail(`${path} message ${block.name} reuses reserved field number ${field.number}`);
        }
        names.add(field.name);
        numbers.add(field.number);
      }
    }
  };

  const assertReallyMeOperationBoundaryContract = (policy) => {
    const {
      protoPath,
      operationRequest,
      operationResponse,
      operationResult = "CodecOperationResult",
      errorMessage = "CodecError",
      protoReadme,
      protoCargo,
      wirePath,
      codecPath = wirePath,
      bufGen = "buf.gen.yaml",
      processOperationNeedle = "pub fn process_operation_response(",
      processOperationJsonNeedle = "pub fn process_operation_response_json(",
      binaryResponseNeedle = "CodecOperationResponse",
      requiredCodecNeedles = [],
      forbiddenCodecNeedles = [],
      sdkAdapters = [],
      allowServices = true,
    } = policy ?? {};
    for (const [name, value] of Object.entries({
      protoPath,
      protoReadme,
      protoCargo,
      wirePath,
      codecPath,
    })) {
      if (typeof value !== "string" || value.length === 0) {
        fail(`operation boundary policy ${name} must be a non-empty string`);
      }
    }
    if (
      !Array.isArray(requiredCodecNeedles) ||
      requiredCodecNeedles.some((needle) => typeof needle !== "string" || needle.length === 0) ||
      !Array.isArray(forbiddenCodecNeedles) ||
      forbiddenCodecNeedles.some((needle) => typeof needle !== "string" || needle.length === 0)
    ) {
      fail("operation boundary codec needles must be arrays of non-empty strings");
    }
    if (
      !Array.isArray(sdkAdapters) ||
      sdkAdapters.some(
        (adapter) =>
          adapter === null ||
          typeof adapter !== "object" ||
          Array.isArray(adapter),
      )
    ) {
      fail("operation boundary policy sdkAdapters must be an array of objects");
    }
    if (typeof allowServices !== "boolean") {
      fail("operation boundary policy allowServices must be a boolean");
    }
    for (const [name, value] of Object.entries({
      operationRequest,
      operationResponse,
      operationResult,
      errorMessage,
    })) {
      if (
        typeof value !== "string" ||
        !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(value)
      ) {
        fail(`operation boundary policy ${name} must be a protobuf identifier`);
      }
    }

    assertProtoContract(protoPath);
    const proto = scrubSlashCommentsPreservingStrings(readText(protoPath));
    if (!allowServices && extractProtoBlocks(proto, "service").length !== 0) {
      fail(`${protoPath} must define messages only and no protobuf service`);
    }
    const operationBlock = extractProtoBlocks(proto, "message").find(
      (block) => block.name === operationRequest,
    );
    if (operationBlock === undefined || !/\boneof\s+operation\s*\{/u.test(operationBlock.body)) {
      fail(`${protoPath} ${operationRequest} must define oneof operation`);
    }
    const responseBlock = extractProtoBlocks(proto, "message").find(
      (block) => block.name === operationResponse,
    );
    if (
      responseBlock === undefined ||
      !/\boneof\s+outcome\s*\{/u.test(responseBlock.body) ||
      !new RegExp(`^\\s*${operationResult}\\s+result\\s*=\\s*1\\s*;`, "mu").test(
        responseBlock.body,
      ) ||
      !new RegExp(`^\\s*${errorMessage}\\s+error\\s*=\\s*2\\s*;`, "mu").test(
        responseBlock.body,
      )
    ) {
      fail(`${protoPath} ${operationResponse} must contain a generated result/error outcome oneof`);
    }
    const resultBlock = extractProtoBlocks(proto, "message").find(
      (block) => block.name === operationResult,
    );
    if (resultBlock === undefined || !/\boneof\s+result\s*\{/u.test(resultBlock.body)) {
      fail(`${protoPath} ${operationResult} must define oneof result`);
    }

    assertContains(
      protoReadme,
      "JSON is a generated ProtoJSON request convenience. Results remain one fully",
    );
    assertReallyMeBuffaPlugins(bufGen);
    assertContains(wirePath, operationRequest);
    assertContains(wirePath, operationResponse);
    assertContains(wirePath, "Zeroizing<Vec<u8>>");
    assertContains(wirePath, processOperationNeedle);
    assertContains(wirePath, processOperationJsonNeedle);
    assertContains(codecPath, "DecodeOptions::new()");
    assertContains(codecPath, binaryResponseNeedle);
    for (const needle of requiredCodecNeedles) {
      assertContains(codecPath, needle);
    }
    for (const needle of forbiddenCodecNeedles) {
      assertNotContains(codecPath, needle);
    }
    assertNotContains(wirePath, "pub fn process_json(");
    assertNotContains(wirePath, "pub fn process_proto_with_operation");
    assertNotContains(wirePath, "pub fn process_proto_operation");
    assertNotContains(wirePath, "CodecProtoResultEnvelope");

    for (const [index, adapter] of sdkAdapters.entries()) {
      const {
        path,
        processOperationNeedle: adapterProcessOperationNeedle,
        processOperationJsonNeedle: adapterProcessOperationJsonNeedle,
        binaryResponseNeedle: adapterBinaryResponseNeedle = operationResponse,
        requiredNeedles = [],
        forbiddenNeedles = [],
      } = adapter;
      for (const [name, value] of Object.entries({
        path,
        processOperationNeedle: adapterProcessOperationNeedle,
        processOperationJsonNeedle: adapterProcessOperationJsonNeedle,
        binaryResponseNeedle: adapterBinaryResponseNeedle,
      })) {
        if (typeof value !== "string" || value.length === 0) {
          fail(
            `operation boundary sdkAdapters[${index}].${name} must be a non-empty string`,
          );
        }
      }
      for (const [name, needles] of Object.entries({
        requiredNeedles,
        forbiddenNeedles,
      })) {
        if (
          !Array.isArray(needles) ||
          needles.some(
            (needle) => typeof needle !== "string" || needle.length === 0,
          )
        ) {
          fail(
            `operation boundary sdkAdapters[${index}].${name} must be an array of non-empty strings`,
          );
        }
      }
      assertContains(path, adapterProcessOperationNeedle);
      assertContains(path, adapterProcessOperationJsonNeedle);
      assertContains(path, adapterBinaryResponseNeedle);
      for (const needle of requiredNeedles) {
        assertContains(path, needle);
      }
      for (const needle of forbiddenNeedles) {
        assertNotContains(path, needle);
      }
    }
  };

  const assertGranularProviderBoundary = (policy) => {
    const {
      protoPath,
      descriptorMessage = "IdentityProviderDescriptor",
      protocolVersionType = "IdentityProtocolVersion",
      capabilityType = "IdentityProviderCapability",
      requestMessage = "IdentityProviderRequest",
      resultMessage = "IdentityProviderResult",
      errorMessage = "IdentityProviderError",
      errorReasonType = "IdentityProviderErrorReason",
      responseMessage = "IdentityProviderResponse",
      allowServices = false,
      codecPath,
      runtimePath,
      requiredCodecNeedles = [],
      requiredRuntimeNeedles = [],
      operations,
      adapters = [],
      retiredPaths = [],
    } = policy ?? {};
    for (const [name, value] of Object.entries({ protoPath, codecPath, runtimePath })) {
      if (typeof value !== "string" || value.length === 0) {
        fail(`granular provider boundary policy ${name} must be a non-empty string`);
      }
    }
    for (const [name, value] of Object.entries({
      descriptorMessage,
      requestMessage,
      resultMessage,
      errorMessage,
      responseMessage,
    })) {
      if (typeof value !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(value)) {
        fail(`granular provider boundary policy ${name} must be a protobuf identifier`);
      }
    }
    for (const [name, value] of Object.entries({
      protocolVersionType,
      capabilityType,
      errorReasonType,
    })) {
      if (typeof value !== "string" || !/^\.?[A-Za-z_][A-Za-z0-9_.]*$/u.test(value)) {
        fail(`granular provider boundary policy ${name} must be a protobuf type name`);
      }
    }
    if (typeof allowServices !== "boolean") {
      fail("granular provider boundary allowServices must be a boolean");
    }
    for (const [name, needles] of Object.entries({
      requiredCodecNeedles,
      requiredRuntimeNeedles,
    })) {
      if (
        !Array.isArray(needles) ||
        needles.some((needle) => typeof needle !== "string" || needle.length === 0)
      ) {
        fail(`granular provider boundary ${name} must be an array of non-empty strings`);
      }
    }
    if (!Array.isArray(operations) || operations.length === 0) {
      fail("granular provider boundary operations must be a non-empty array");
    }
    const operationFieldNames = new Set();
    const operationNumbers = new Set();
    for (const [index, operation] of operations.entries()) {
      if (operation === null || typeof operation !== "object" || Array.isArray(operation)) {
        fail(`granular provider boundary operations[${index}] must be an object`);
      }
      const { fieldName, requestType, resultType, number } = operation;
      for (const [name, value] of Object.entries({ fieldName, requestType, resultType })) {
        if (typeof value !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(value)) {
          fail(`granular provider boundary operations[${index}].${name} must be a protobuf identifier`);
        }
      }
      if (!Number.isSafeInteger(number) || number < 1 || number > 536_870_911) {
        fail(`granular provider boundary operations[${index}].number must be a protobuf field number`);
      }
      if (operationFieldNames.has(fieldName)) {
        fail(`granular provider boundary operation field ${fieldName} is duplicated`);
      }
      if (operationNumbers.has(number)) {
        fail(`granular provider boundary operation field number ${number} is duplicated`);
      }
      operationFieldNames.add(fieldName);
      operationNumbers.add(number);
    }
    if (
      !Array.isArray(adapters) ||
      adapters.some(
        (adapter) =>
          adapter === null || typeof adapter !== "object" || Array.isArray(adapter),
      )
    ) {
      fail("granular provider boundary adapters must be an array of objects");
    }

    assertProtoContract(protoPath);
    const proto = scrubSlashCommentsPreservingStrings(readText(protoPath));
    if (!allowServices && extractProtoBlocks(proto, "service").length !== 0) {
      fail(`${protoPath} must define provider messages without protobuf services`);
    }
    const messages = new Map(
      extractProtoBlocks(proto, "message").map((block) => [block.name, block.body]),
    );
    const parseProtoFields = (body) =>
      [...body.matchAll(
        /^\s*(?:(optional|required|repeated)\s+)?((?:\.?[A-Za-z_][A-Za-z0-9_.]*)|(?:map\s*<\s*[A-Za-z_][A-Za-z0-9_.]*\s*,\s*\.?[A-Za-z_][A-Za-z0-9_.]*\s*>))\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(\d+)\s*(?:\[[^\]]*\])?\s*;/gmu,
      )].map((match) => ({
        label: match[1] ?? null,
        type: match[2],
        name: match[3],
        number: Number.parseInt(match[4], 10),
      }));
    const hasExactField = (fields, expected) =>
      fields.some(
        (field) =>
          field.label === expected.label &&
          field.type === expected.type &&
          field.name === expected.name &&
          field.number === expected.number,
      );
    const descriptor = messages.get(descriptorMessage);
    const descriptorFields = descriptor === undefined ? [] : parseProtoFields(descriptor);
    if (
      descriptor === undefined ||
      descriptorFields.length !== 3 ||
      !hasExactField(descriptorFields, {
        label: null,
        type: protocolVersionType,
        name: "protocol_version",
        number: 1,
      }) ||
      !hasExactField(descriptorFields, {
        label: "repeated",
        type: capabilityType,
        name: "capabilities",
        number: 2,
      }) ||
      !hasExactField(descriptorFields, {
        label: null,
        type: "uint32",
        name: "max_response_bytes",
        number: 3,
      })
    ) {
      fail(`${protoPath} ${descriptorMessage} must define version, capabilities, and response bound`);
    }
    const request = messages.get(requestMessage);
    const operationOneof =
      request === undefined
        ? undefined
        : extractProtoBlocks(request, "oneof").find((block) => block.name === "operation");
    if (
      request === undefined ||
      parseProtoFields(request).length !== operations.length + 2 ||
      !/^\s*uint64\s+executor_id\s*=\s*1\s*;/mu.test(request) ||
      !/^\s*uint64\s+sequence\s*=\s*2\s*;/mu.test(request) ||
      operationOneof === undefined
    ) {
      fail(`${protoPath} ${requestMessage} must define correlated granular operations`);
    }
    const result = messages.get(resultMessage);
    const resultOneof =
      result === undefined
        ? undefined
        : extractProtoBlocks(result, "oneof").find((block) => block.name === "result");
    if (result === undefined || resultOneof === undefined) {
      fail(`${protoPath} ${resultMessage} must define oneof result`);
    }
    const requestFields = parseProtoFields(operationOneof.body);
    const resultFields = parseProtoFields(resultOneof.body);
    if (requestFields.length !== operations.length || resultFields.length !== operations.length) {
      fail(`${protoPath} provider request and result oneofs must contain only declared granular operations`);
    }
    for (const operation of operations) {
      const requestField = requestFields.find((field) => field.name === operation.fieldName);
      const resultField = resultFields.find((field) => field.name === operation.fieldName);
      if (
        requestField === undefined ||
        requestField.type !== operation.requestType ||
        requestField.number !== operation.number ||
        resultField === undefined ||
        resultField.type !== operation.resultType ||
        resultField.number !== operation.number
      ) {
        fail(`${protoPath} provider operation ${operation.fieldName} must match its declared request, result, and field number`);
      }
    }
    const providerError = messages.get(errorMessage);
    const providerErrorFields =
      providerError === undefined ? [] : parseProtoFields(providerError);
    if (
      providerError === undefined ||
      providerErrorFields.length !== 1 ||
      !hasExactField(providerErrorFields, {
        label: null,
        type: errorReasonType,
        name: "reason",
        number: 1,
      })
    ) {
      fail(`${protoPath} ${errorMessage} must define one typed reason field`);
    }
    const response = messages.get(responseMessage);
    const outcomeOneof =
      response === undefined
        ? undefined
        : extractProtoBlocks(response, "oneof").find((block) => block.name === "outcome");
    const outcomeFields = outcomeOneof === undefined ? [] : parseProtoFields(outcomeOneof.body);
    if (
      response === undefined ||
      parseProtoFields(response).length !== 4 ||
      !/^\s*uint64\s+executor_id\s*=\s*1\s*;/mu.test(response) ||
      !/^\s*uint64\s+sequence\s*=\s*2\s*;/mu.test(response) ||
      outcomeOneof === undefined ||
      outcomeFields.length !== 2 ||
      !new RegExp(`^\\s*${resultMessage}\\s+result\\s*=\\s*3\\s*;`, "mu").test(
        response,
      ) ||
      !new RegExp(`^\\s*${errorMessage}\\s+error\\s*=\\s*4\\s*;`, "mu").test(
        response,
      )
    ) {
      fail(`${protoPath} ${responseMessage} must echo correlation and define typed outcomes`);
    }

    for (const needle of requiredCodecNeedles) {
      assertContains(codecPath, needle);
    }
    for (const needle of requiredRuntimeNeedles) {
      assertContains(runtimePath, needle);
    }
    for (const [index, adapter] of adapters.entries()) {
      const { path, requiredNeedles = [], forbiddenNeedles = [] } = adapter;
      if (typeof path !== "string" || path.length === 0) {
        fail(`granular provider boundary adapters[${index}].path must be a non-empty string`);
      }
      for (const [name, needles] of Object.entries({ requiredNeedles, forbiddenNeedles })) {
        if (
          !Array.isArray(needles) ||
          needles.some((needle) => typeof needle !== "string" || needle.length === 0)
        ) {
          fail(
            `granular provider boundary adapters[${index}].${name} must be an array of non-empty strings`,
          );
        }
      }
      for (const needle of requiredNeedles) {
        assertContains(path, needle);
      }
      for (const needle of forbiddenNeedles) {
        assertNotContains(path, needle);
      }
    }
    assertPathsAbsent(retiredPaths);
  };


  return {
    validateGeneratedArtifactsPolicy,
    assertGeneratedArtifactsFresh,
    assertGeneratedProtoHardeningPolicy,
    assertReallyMeProtobufReleasePolicy,
    assertProtobufFirstPolicy,
    stripProtoLineComments,
    extractProtoBlocks,
    assertProtoContract,
    assertReallyMeOperationBoundaryContract,
    assertGranularProviderBoundary,
  };
}
