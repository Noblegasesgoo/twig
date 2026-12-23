import { expect, it, vi } from "vitest";
import ts from "typescript";
import { webFacts } from "../src/services/teamGraphWeb.js";

it("uses an isolated compiler host even with file, type and package references", () => {
  const methods = ["readFile", "writeFile", "fileExists", "directoryExists", "readDirectory", "getDirectories"] as const;
  const probes = methods.map(method => vi.spyOn(ts.sys, method).mockImplementation(() => {
    throw new Error("unexpected compiler I/O");
  }));
  try {
    const unit = webFacts("screen.ts", [
      '/// <reference path="../../unavailable.ts" />',
      '/// <reference types="unavailable" />',
      'import "unknown"; import { load } from "./store"; load();',
    ].join("\n"));
    expect(unit.calls).toHaveLength(1);
    for (const probe of probes) expect(probe).not.toHaveBeenCalled();
  } finally {
    for (const probe of probes) probe.mockRestore();
  }
});

it("preserves relative dependencies, aliases, default and namespace calls without executing input", () => {
  const unit = webFacts("src/view.tsx", [
    '/// <reference path="../../DO_NOT_READ.ts" />',
    'import make, { load as fetchOne, type Detail } from "../api.js";',
    'import * as db from "./db";',
    'import "./init";',
    'import type { Schema } from "./schema";',
    'export { send as submit } from "./post";',
    'import { other } from "package";',
    'throw new Error("PRIVATE_TEXT");',
    'export const view = () => {',
    '  const alias = fetchOne;',
    '  make(); alias?.(); db.save();',
    '  Detail(); Schema(); other(); db["PRIVATE_KEY"]();',
    '  return <div>fetchOne() {db.read()}</div>;',
    '};',
    'export { view as render }; export default view;',
  ].join("\n"));
  expect(unit.imports).toEqual(["../api.js", "./db", "./init", "./schema", "./post"]
    .map((module, i) => ({ module, line: i + 2 })));
  expect(unit.symbols).toEqual([{ name: "view", line: 9, end: 14, exported: ["view", "render", "default"] }]);
  expect(unit.calls.map(({ name, module, line }) => [name, module, line])).toEqual([
    ["default", "../api.js", 11], ["load", "../api.js", 11], ["save", "./db", 11], ["read", "./db", 13],
  ]);
  for (const call of unit.calls) expect(call.from).toBe(unit.symbols[0]);
  expect(JSON.stringify(unit)).not.toMatch(/PRIVATE|DO_NOT_READ/);
});

it("binds calls to the precise lexical declaration, including scripts, forward references and recursion", () => {
  const { symbols, calls } = webFacts("main.js", [
    "run();",
    "function run() {",
    "  run();",
    "  { const run = function self() { self(); }; run(); }",
    "  again();",
    "}",
    "function again() { run(); }",
  ].join("\n"));
  const [run, inner, again, top] = symbols;
  expect(top.name).toBe("<module>");
  expect(calls.map(c => [c.from.name, c.line, c.target?.line])).toEqual([
    ["<module>", 1, 2], ["run", 3, 2], ["run", 4, 4], ["run", 4, 4], ["run", 5, 7], ["again", 7, 2],
  ]);
  expect(calls[0].target).toBe(run);
  expect(calls[3].target).toBe(inner);
  expect(calls[4].target).toBe(again);
});

it("omits shadowed, mutable, cyclic, computed and ambiguous references and ignores literal examples", () => {
  const unit = webFacts("view.ts", [
    'import { run } from "./ops"; import * as db from "./db";',
    'function a(run: Fn, db: Store) { run(); db.save(); }',
    'function b() { run(); var run; }',
    'function c() { { const run = unknown; run(); } try {} catch (run) { run(); } }',
    'function d({run}: Params) { run(); }',
    'const first = second, second = first; first();',
    'let task = () => 1; task = unknown; task();',
    'function twice() {} function twice() {} twice();',
    '/* run() */ const text = "run()"; const re = /run\\(\\)/; // db.save()',
    'withCallback(() => run()); obj.run(); db[key](); db.save.call(null);',
    'run();',
  ].join("\n"));
  expect(unit.calls).toEqual([{ from: expect.objectContaining({ name: "<module>" }), line: 11, name: "run", module: "./ops" }]);
});

it("invalidates reassigned bindings in exports, destructuring patterns and loops", () => {
  const unit = webFacts("assign.ts", [
    "export let a = () => 1, b = () => 2, c = () => 3, d = () => 4;",
    "const fallback = () => 5;",
    "({ a, nested: [b = fallback] } = source);",
    "for ({ value: c } of items) c();",
    "for (d in keys) d();",
    "a(); b(); fallback();",
  ].join("\n"));
  expect(unit.symbols.filter(s => s.exported)).toEqual([]);
  expect(unit.calls.map(c => c.name)).toEqual(["fallback"]);
});

it("distinguishes static and instance methods and respects class receiver scope", () => {
  const { symbols, calls } = webFacts("store.ts", [
    "class Store {",
    "  save() { this.flush(); Store.flush(); }",
    "  flush = () => this.save();",
    "  static flush() { this.flush(); }",
    "  nested() { function other() { this.flush(); } const arrow = () => this.flush(); }",
    "}",
    "class Other { flush() { this.flush(); } }",
    "function shadow(Store: unknown) { Store.flush(); }",
    "this.flush(); Store.save();",
  ].join("\n"));
  expect(calls.map(c => [c.from.name, c.owner, c.name, c.target?.line])).toEqual([
    ["save", "Store", "flush", 3], ["save", "Store", "flush", 4], ["flush", "Store", "save", 2],
    ["flush", "Store", "flush", 4], ["arrow", "Store", "flush", 3], ["flush", "Other", "flush", 7],
  ]);
  for (const call of calls) expect(symbols).toContain(call.target);
});

it("keeps named functions inside callbacks and constructor calls in the correct scope", () => {
  const unit = webFacts("setup.ts", [
    "function start() {}",
    "onReady(() => { start(); function open() { start(); } });",
    "class Box { constructor() { this.init(); } init() { start(); } }",
  ].join("\n"));
  expect(unit.calls.map(c => [c.from.name, c.name])).toEqual([
    ["open", "start"], ["constructor", "init"], ["init", "start"],
  ]);
});

it("preserves Vue source coordinates and excludes template, style and comment examples", () => {
  const unit = webFacts("component.vue", [
    '<!-- <script>function nope(){}</script> -->',
    '<template><template #nested><script>function nope(){}</script></template></template>',
    '<style>.x { content: "<script>function nope(){}</script>" }</style>',
    '<script>',
    'import load from "./api";',
    'export default { methods: { open() { load(); } } };',
    '</script>',
    '<script setup lang="ts">',
    'import {save} from "./save";',
    'const submit = (id: number) => save(id);',
    'submit(1);',
    '</script>',
  ].join("\r\n"));
  expect(unit.symbols.map(s => s.name)).toEqual(["open", "submit", "<module>"]);
  expect(unit.calls.map(c => [c.from.line, c.name, c.line])).toEqual([[6, "default", 6], [10, "save", 10], [1, "submit", 11]]);
  expect(unit.imports).toEqual([{ module: "./api", line: 5 }, { module: "./save", line: 9 }]);
});

it("reads Vue generic attributes without treating quoted text or data attributes as script options", () => {
  const unit = webFacts("generic.vue", [
    '<script setup lang="ts"',
    '  data-src="example" generic="T extends Record<string, unknown>">',
    'import { save } from "./api";',
    'const submit = (item: T) => save(item);',
    '</script>',
    '<script src="./external.ts">function ignored() {}</script>',
  ].join("\n"));
  expect(unit.symbols.map(s => [s.name, s.line])).toEqual([["submit", 4]]);
  expect(unit.calls.map(c => [c.name, c.line])).toEqual([["save", 4]]);
  expect(unit.imports).toEqual([{ module: "./api", line: 3 }]);
});

it("retains only runtime implementations and original export names", () => {
  const unit = webFacts("api.ts", [
    "export function read(id: string): string;",
    "export function read(id: string) { return id; }",
    "export default (id: string) => read(id);",
    "export type { read as Signature };",
    "export const get = read;",
  ].join("\n"));
  expect(unit.symbols).toEqual([
    { name: "read", line: 2, end: 2, exported: ["read", "get"] },
    { name: "default", line: 3, end: 3, exported: ["default"] },
  ]);
  expect(unit.calls[0].target).toBe(unit.symbols[0]);
});

it("drops incomplete syntax and excessively nested input without leaking parser diagnostics", () => {
  const empty = { skipped: true, symbols: [], calls: [], imports: [] };
  expect(webFacts("a.ts", "function valid(){}; function PRIVATE(")).toEqual(empty);
  expect(webFacts("a.vue", "<script>function never(){}")).toEqual(empty);
  expect(webFacts("deep.ts", "(".repeat(10000) + "fn()" + ")".repeat(10000)))
    .toMatchObject({ ...empty, truncated: true });
});

it("limits each fact kind independently", () => {
  const unit = webFacts("large.ts", [
    'import "./setup";'.repeat(2001),
    Array.from({ length: 2001 }, (_, i) => "function f" + i + "(){}").join("\n"),
    'function extra() {}',
  ].join("\n"));
  expect(unit.imports).toHaveLength(2000);
  expect(unit.symbols).toHaveLength(2000);
  expect(unit.truncated).toBe(true);
  const calls = webFacts("calls.js", "function f(){}" + "f();".repeat(5001));
  expect(calls.calls).toHaveLength(5000);
  expect(calls.truncated).toBe(true);
});
