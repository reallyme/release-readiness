// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { scrubSlashCommentsPreservingStrings } from "./core-scrub.mjs";
import { MAX_DEPTH, MAX_SOURCE_BYTES, tokenize } from "./protobuf-lex.mjs";

// A nested type owns its declarations and reservations. A oneof only groups
// alternatives, so its fields share the containing message's tag namespace.
function contractScopes(source, reject) {
  if (Buffer.byteLength(source) > MAX_SOURCE_BYTES) reject("protobuf source exceeds size limit");
  const tokens = tokenize(source, "proto", (line, reason) => reject("line " + line + " " + reason));
  const blocks = [];
  const stack = [{ owner: undefined, statement: [] }];
  for (const token of tokens) {
    const frame = stack.at(-1);
    if (token.value === "{") {
      if (stack.length > MAX_DEPTH) reject("protobuf nesting limit exceeded");
      stack.push(openScope(frame, blocks, reject));
    } else if (token.value === "}") {
      if (stack.length === 1) reject("unbalanced braces");
      stack.pop();
    } else if (frame.opaque) {
      continue;
    } else if (token.value === ";") {
      if (frame.owner) recordMember(frame.owner, frame.statement, reject);
      frame.statement = [];
    } else {
      frame.statement.push(token);
    }
  }
  if (stack.length !== 1) reject("unbalanced braces");
  return blocks;
}

function openScope(frame, blocks, reject) {
  if (frame.opaque) {
    return { opaque: true };
  }
  const [head, name] = frame.statement;
  let owner;
  if (frame.statement.length === 2 && ["message", "enum"].includes(head.value)) {
    const prefix = frame.owner ? frame.owner.name + "." : "";
    owner = { kind: head.value, name: prefix + name.value, members: [], reservations: [] };
    blocks.push(owner);
  } else if (head?.value === "oneof" && frame.owner?.kind === "message") {
    owner = frame.owner;
  } else if (frame.owner && name?.value === "group" && ["optional", "required", "repeated"].includes(head.value)) {
    const group = frame.statement[2]?.value;
    if (!group) reject("missing protobuf group name");
    recordMember(frame.owner, frame.statement, reject);
    owner = { kind: "message", name: frame.owner.name + "." + group, members: [], reservations: [] };
    blocks.push(owner);
  } else if (frame.statement.some(t => t.value === "=")) {
    // An aggregate option can contain arbitrary names, numbers and nested
    // braces. Preserve the field before it, ignoring only the option body.
    return { opaque: true };
  }
  frame.statement = [];
  return { owner, statement: [] };
}

// Normalize only declaration numbers. A numeric option may be a float,
// while a field number written as 020 aliases both 16 and 0x10.
function declarationNumber(text, reject) {
  if (/^0[0-7]+$/u.test(text)) return Number.parseInt(text, 8);
  if (/^(?:0|[1-9]\d*|0[xX][\da-fA-F]+)$/u.test(text)) return Number(text);
  reject("unsupported protobuf number");
}

function recordMember(owner, statement, reject) {
  if (!statement.length || statement[0].value === "option") return;
  if (statement[0].value === "reserved") {
    const entries = statement.slice(1).map(t => {
      if (t.literal === undefined) return /^\d/u.test(t.value) ? declarationNumber(t.value, reject) : t.value;
      if (!/^[A-Za-z_]\w*$/u.test(t.literal)) reject("invalid reserved protobuf name");
      return '"' + t.literal + '"';
    });
    owner.reservations.push(entries.join(" ").replaceAll("- ", "-"));
    return;
  }
  const equal = statement.findIndex(t => t.value === "=");
  if (equal < 1) return;
  const name = statement[equal - 1].value;
  const negative = statement[equal + 1]?.value === "-";
  const index = equal + (negative ? 2 : 1);
  const digits = statement[index]?.value;
  if (!digits || (statement[index + 1] && statement[index + 1].value !== "[")) {
    reject("unsupported protobuf number in " + owner.name + "." + name);
  }
  const field = statement[1]?.value === "group" && equal === 3 ? name.toLowerCase() : name;
  owner.members.push({ name: field, number: declarationNumber(digits, reject) * (negative ? -1 : 1) });
}

export function createSchema({ fail, readText, assertContains, assertReallyMeBuffaPlugins, assertNotContains }) {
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

  const parseProtoReservations = (path, ownerKind, ownerName, declarations) => {
    const numberRanges = [];
    const names = new Set();
    for (const declaration of declarations) {
      for (const rawEntry of declaration.split(",")) {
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
    const blocks = contractScopes(readText(path), reason => fail(path + " " + reason));
    for (const block of blocks) {
      if (block.kind === "enum") assertEnumContract(path, block);
      else assertMessageContract(path, block);
    }
  };

  const assertEnumContract = (path, block) => {
    const reservations = parseProtoReservations(path, "enum", block.name, block.reservations);
    const names = new Set();
    const numbers = new Set();
    const values = block.members;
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
  };

  const assertMessageContract = (path, block) => {
    const reservations = parseProtoReservations(path, "message", block.name, block.reservations);
    const names = new Set();
    const numbers = new Set();
    for (const field of block.members) {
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

  return {
    extractProtoBlocks,
    assertProtoContract,
    stripProtoLineComments,
    assertReallyMeOperationBoundaryContract,
  };
}
