// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const digest = bytes => createHash("sha256").update(bytes).digest("hex");

// Provision a test authority independently of the checkout and the manifest.
export function provisionGenerator(t, files, configPath, output, program, additional = []) {
  const directory = mkdtempSync(join(tmpdir(), "fixture-authority-"));
  const previous = process.env.RELEASE_READINESS_GENERATOR_POLICY;
  t.after(() => {
    if (previous === undefined) delete process.env.RELEASE_READINESS_GENERATOR_POLICY;
    else process.env.RELEASE_READINESS_GENERATOR_POLICY = previous;
    rmSync(directory, { recursive: true, force: true });
  });
  const id = "schema-compiler";
  const executablePath = join(directory, id);
  const executable = `#!${process.execPath}
const fs = require("node:fs");
const schema = fs.readFileSync(process.argv[2], "utf8");
const config = fs.readFileSync(process.argv[3], "utf8");
${program}
`;
  writeFileSync(executablePath, executable, { mode: 0o700 });
  const pin = {
    version: "1", executablePath, executableDigest: digest(executable),
    configPath, configDigest: digest(files.get(configPath)),
  };
  const schema = [...files.keys()].find(path => path.endsWith(".proto"));
  const inputs = Object.fromEntries(additional.map(path => [path, digest(files.get(path))]));
  const commands = [[executablePath, [schema, configPath]]];
  const outputDirectories = [output];
  const policy = join(directory, "generators.json");
  writeFileSync(policy, JSON.stringify({ generators: { [id]: pin }, commands, inputs, outputDirectories }));
  process.env.RELEASE_READINESS_GENERATOR_POLICY = policy;
  return {
    generator: { id, version: pin.version, configPath, executableDigest: pin.executableDigest },
    expectedGenerators: new Map([[id, pin]]),
    isolatedRegeneration: { extraInputs: additional, commands, outputDirectories },
  };
}
