// SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
// SPDX-License-Identifier: MIT OR Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { assertProtobufSources } from "../scripts/protobuf-source.mjs";

const manifest = { private: true, dependencies: { next: "16.5.0" }, scripts: { build: "next build" } };

function inspect(files) {
  const sources = new Map([
    ["contract.proto", 'syntax = "proto3"; message Contract { string subject = 1; } service Api { rpc Execute(Contract) returns (Contract); }'],
    ...files,
  ]);
  const findings = [];
  assertProtobufSources({ trackedFiles: new Set(sources.keys()), readText: name => sources.get(name), fail: item => findings.push(item) });
  return findings.join("\n");
}

test("private Next.js application hooks work at arbitrary package roots", () => {
  for (const prefix of ["", "apps/help/", "workspace/products/shop/"]) {
    assert.equal(inspect([
      [prefix + "package.json", JSON.stringify(manifest)],
      [prefix + "next.config.mjs", "export default { output: 'export' };"],
      [prefix + "src/app/(catalog)/[item]/layout.tsx", "export default function Layout(props) { return props.children; }"],
      [prefix + "src/app/page.tsx", "export async function generateStaticParams() { return []; }"],
      [prefix + "src/components/tile.tsx", "export function Tile() { return null; }"],
      [prefix + "lib/format.ts", "export function label() { return 'product'; }"],
    ]), "");
  }
});

test("Next.js hooks do not exempt arbitrary routes, protobuf contracts, or handwritten JSON", () => {
  const result = inspect([
    ["apps/help/package.json", JSON.stringify(manifest)],
    ["apps/help/app/layout.tsx", "export default function Layout() { return JSON.parse(value); } export function otherApi() {}"],
    ["apps/help/app/api/route.ts", "export function GET() {}"],
    ["apps/help/components/Bad.tsx", "export interface Contract {} export function Execute() {}"],
  ]);
  assert.match(result, /layout\.tsx.*JSON construction/u);
  assert.match(result, /layout\.tsx.*handwritten public API/u);
  assert.match(result, /route\.ts.*handwritten public API/u);
  assert.match(result, /Bad\.tsx.*handwritten contract type/u);
  assert.match(result, /Bad\.tsx.*parallel protobuf operation/u);
});

test("explicitly static GET hooks keep their body and method checks", () => {
  const prefix = "applications/support/";
  const header = `export const dynamic = "force-static"; export const revalidate = false;`;
  const read = "export async function GET() { return siteIndex(); }";
  function check(source) {
    return inspect([
      [prefix + "package.json", JSON.stringify(manifest)],
      [prefix + "src/app/help/search/route.ts", source],
    ]);
  }
  assert.equal(check(header + read), "");
  assert.match(check(header + "export function POST() {}"), /handwritten public API/u);
  assert.match(check(header + "export const GET = index, POST = mutate;"), /handwritten public API/u);
  assert.match(check(header + "export function GET() { return JSON.parse(value); }"), /JSON construction/u);
  assert.match(check(header.replace("false", "60") + read), /handwritten public API/u);
  assert.match(check(header.replace('"force-static"', '"force-" + "static"') + read), /handwritten public API/u);
  assert.match(check(header.replace('"force-static"', '`force-static`') + read), /handwritten public API/u);
});

test("a metadata declaration cannot authorize an adjacent public export", () => {
  const prefix = "applications/support/";
  const route = prefix + "src/app/layout.tsx";
  const pkg = [prefix + "package.json", JSON.stringify(manifest)];
  assert.equal(inspect([pkg, [route, 'export const metadata = { title: "A", description: "B" };']]), "");
  assert.match(inspect([pkg, [route, 'export const metadata = {}, extraApi = {};']]), /handwritten public API/u);
});

test("the MDX build hook requires a declared Fumadocs dependency", () => {
  const prefix = "apps/knowledge/";
  const file = [prefix + "source.config.ts", "export default defineConfig({});"];
  const enabled = { ...manifest, devDependencies: { "fumadocs-mdx": "16.1.2" } };
  assert.equal(inspect([[prefix + "package.json", JSON.stringify(enabled)], file]), "");
  assert.match(inspect([[prefix + "package.json", JSON.stringify(manifest)], file]), /handwritten public API/u);
});

test("public packages, alternative entry points and nested packages retain the public API checks", () => {
  const layout = "export default function Layout() {}";
  for (const pkg of [
    { ...manifest, private: false },
    { ...manifest, exports: { ".": "./dist/index.js" } },
    { ...manifest, scripts: { build: "tsc" } },
    { ...manifest, dependencies: {} },
  ]) {
    assert.match(inspect([
      ["apps/help/package.json", JSON.stringify(pkg)],
      ["apps/help/app/layout.tsx", layout],
    ]), /handwritten public API/u);
  }
  assert.match(inspect([
    ["package.json", JSON.stringify(manifest)],
    ["sdk/package.json", '{ "name": "sdk" }'],
    ["sdk/src/components/layout.tsx", layout],
  ]), /handwritten public API/u);
});
