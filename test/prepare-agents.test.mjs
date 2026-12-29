// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync,
  rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { agents } from "../.github/actions/prepare-readiness/agents-profile.mjs";
import { checkedAgentDriver, stageAgents, stageSchema } from "../.github/actions/prepare-readiness/agents.mjs";

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agents-schema-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test("the preview compiler and all external source selections share the reviewed input boundary", () => {
  assert.equal(agents.generators.length, 49);
  assert.equal(agents.generators.filter(path => path.endsWith(".proto")).length, 19);
  assert.deepEqual(agents.generators, [...new Set(agents.generators)].sort());
  for (const path of [
    "package-lock.json", "scripts/identity.inputs.json", "scripts/presentation.inputs.json",
    "scripts/generate-workflow.sh", "scripts/generate-schema.mjs", "scripts/identity-descriptor.mjs",
  ]) assert(agents.generators.includes(path));
  const extra = agents.generators.filter(path => !path.endsWith(".proto") && path !== "buf.gen.yaml");
  const fingerprint = createHash("sha256").update(extra.join("\0")).digest("hex");
  assert.equal(fingerprint, "531ad0e1254374fe6dc8cd018076d3b404ee5ccff4312ba9a6f7d6b6240e5991");
  assert(agents.outputs.includes("integrations/mcp/generated"));
  assert.equal(agents.outputs.filter(path => path.startsWith("scripts/contracts/")).length, 5);
});

test("Agents stages distinct authenticated schemas and rejects changed, linked or oversized inputs", t => {
  const root = fixture(t);
  const source = join(root, "source");
  const rejected = join(root, "rejected");
  const bytes = Buffer.from('syntax = "proto3";\n');
  const pin = createHash("sha256").update(bytes).digest("hex");
  writeFileSync(source, bytes);
  const staged = join(root, "identity/reallyme/crypto/v1/crypto.proto");
  stageSchema(source, staged, pin);
  assert.deepEqual(readFileSync(staged), bytes);
  const linked = join(root, "alias");
  symlinkSync(source, linked);
  assert.throws(() => stageSchema(linked, rejected, pin), { code: "INVALID_AGENTS_INPUT" });
  symlinkSync(root, join(root, "nested"));
  assert.throws(() => stageSchema(join(root, "nested/source"), rejected, pin), { code: "INVALID_AGENTS_INPUT" });
  writeFileSync(source, Buffer.concat([bytes, Buffer.from("\n")]));
  assert.throws(() => stageSchema(source, rejected, pin), { code: "INVALID_AGENTS_INPUT" });
  const changed = readFileSync(source);
  const other = join(root, "presentation/reallyme/crypto/v1/crypto.proto");
  stageSchema(source, other, createHash("sha256").update(changed).digest("hex"));
  assert.deepEqual(readFileSync(staged), bytes);
  assert.deepEqual(readFileSync(other), changed);
  for (const invalid of [Buffer.alloc(0), Buffer.alloc(128 * 1024 + 1)]) {
    writeFileSync(source, invalid);
    const hash = createHash("sha256").update(invalid).digest("hex");
    assert.throws(() => stageSchema(source, rejected, hash), { code: "INVALID_AGENTS_INPUT" });
  }
  assert(!existsSync(rejected));
});

test("Agents rejects checkout sources and replacement driver or Buf bytes before launch", t => {
  const root = fixture(t);
  const tools = fixture(t);
  mkdirSync(join(root, "agents-inputs"));
  assert.throws(() => stageAgents(root, tools, root), /schemas must be external/u);
  mkdirSync(join(tools, "bin"));
  writeFileSync(join(tools, "bin/buf"), "unreviewed");
  for (const file of ["agents.mjs", "agents-profile.mjs"]) {
    copyFileSync(new URL("../.github/actions/prepare-readiness/" + file, import.meta.url), join(tools, file));
  }
  assert.throws(() => checkedAgentDriver(tools), /unexpected Agents Buf/u);
  writeFileSync(join(tools, "agents.mjs"), "unreviewed");
  assert.throws(() => checkedAgentDriver(tools), /driver changed/u);
});
