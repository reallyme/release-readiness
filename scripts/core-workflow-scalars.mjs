// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { relative } from "node:path";

export function createWorkflowScalars({ fail, resolveRepositoryPath, root }) {
  const normalizeWorkflowRunCommand = (command) =>
    command
      .replace(/\r\n/gu, "\n")
      .split("\n")
      .map((line) => line.trimEnd())
      .join("\n")
      .trim();

  const stripWorkflowInlineComment = (value) => {
    let quote = null;
    for (let index = 0; index < value.length; index += 1) {
      const character = value[index];
      if (quote !== null) {
        if (character === quote && value[index - 1] !== "\\") {
          quote = null;
        }
        continue;
      }
      if (character === '"' || character === "'") {
        quote = character;
        continue;
      }
      if (character === "#" && (index === 0 || /\s/u.test(value[index - 1]))) {
        return value.slice(0, index);
      }
    }
    return value;
  };

  const unquoteWorkflowScalar = (value) => {
    const trimmed = stripWorkflowInlineComment(value).trim();
    if (
      (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'"))
    ) {
      return trimmed.slice(1, -1);
    }
    return trimmed;
  };

  const parseWorkflowInlineSequence = (path, label, value) => {
    const trimmed = stripWorkflowInlineComment(value).trim();
    if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) {
      fail(`${path} ${label} must use a block sequence or a simple inline sequence`);
    }
    const contents = trimmed.slice(1, -1).trim();
    if (contents.length === 0) {
      fail(`${path} ${label} sequence must not be empty`);
    }
    const entries = contents.split(",").map((entry) => unquoteWorkflowScalar(entry));
    if (entries.some((entry) => entry.length === 0 || entry.includes(","))) {
      fail(`${path} ${label} contains an unsupported inline sequence entry`);
    }
    return entries;
  };

  const parseWorkflowBlockSequence = (path, lines, headerIndex, headerIndent, label) => {
    const entries = [];
    for (let index = headerIndex + 1; index < lines.length; index += 1) {
      const line = lines[index];
      const trimmed = line.trim();
      if (trimmed.length === 0 || trimmed.startsWith("#")) {
        continue;
      }
      const indent = countLeadingSpaces(line);
      if (indent <= headerIndent) {
        break;
      }
      const entryMatch = /^\s*-\s+(.+?)\s*$/u.exec(line);
      if (indent !== headerIndent + 2 || entryMatch === null) {
        fail(`${path} ${label} must be a flat sequence`);
      }
      const entry = unquoteWorkflowScalar(entryMatch[1]);
      if (entry.length === 0) {
        fail(`${path} ${label} contains an empty entry`);
      }
      entries.push(entry);
    }
    if (entries.length === 0) {
      fail(`${path} ${label} sequence must not be empty`);
    }
    return entries;
  };

  const normalizeWorkflowCoveragePath = (path, value) => {
    if (
      typeof value !== "string" ||
      value.length === 0 ||
      value.trim() !== value ||
      value.includes("\\")
    ) {
      fail(`${path} workflow coverage path must be a canonical repository-relative path`);
    }
    const absolute = resolveRepositoryPath(value, "workflow coverage path");
    const normalized = relative(root, absolute).replaceAll("\\", "/");
    if (normalized === "." || normalized !== value) {
      fail(`${path} workflow coverage path must be a canonical repository-relative path`);
    }
    return normalized;
  };

  const countLeadingSpaces = (line) => {
    const match = /^ */u.exec(line);
    return match?.[0].length ?? 0;
  };

  return {
    normalizeWorkflowCoveragePath,
    stripWorkflowInlineComment,
    parseWorkflowInlineSequence,
    unquoteWorkflowScalar,
    countLeadingSpaces,
    parseWorkflowBlockSequence,
    normalizeWorkflowRunCommand,
  };
}
