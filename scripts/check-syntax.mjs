// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
//
// SPDX-License-Identifier: MIT OR Apache-2.0

import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";

for (const path of ["core.mjs", ...["scripts", "templates", "test"].flatMap(dir =>
  readdirSync(dir).filter(file => file.endsWith(".mjs")).map(file => dir + "/" + file))]) {
  const result = spawnSync(process.execPath, ["--check", path], { stdio: "inherit" });
  if (result.status !== 0 || result.error) {
    console.error("Syntax check failed for %s", path);
    process.exitCode = 1;
  }
}
