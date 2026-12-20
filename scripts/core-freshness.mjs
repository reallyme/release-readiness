// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { relative } from "node:path";

export function createFreshness({
  fail,
  root,
  assertRepositoryDirectory,
  pathIsInside,
  snapshotDirectory,
  requireTrackedFiles,
  snapshotRepositoryFilesOutside,
  runCommands,
  assertSnapshotsEqual,
  assertRepositorySnapshotsEqual,
  extractProtoBlocks,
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

  return {
    classifyProtoScalars,
    validateGeneratedArtifactsPolicy,
    assertGeneratedArtifactsFresh,
  };
}
