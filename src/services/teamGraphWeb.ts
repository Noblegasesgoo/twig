import ts from "typescript";
import type { GraphCall, GraphSymbol, GraphUnit, WebRequest } from "../domain/teamGraph.js";

type Reference = Pick<GraphCall, "name" | "target" | "owner" | "module">;
const local = (target: GraphSymbol): Reference =>
  target.owner ? { name: target.name, owner: target.owner, target } : { name: target.name, target };

// A virtual root and an entirely in-memory host. Even triple-slash references
// and package imports must never send the compiler to the input repository.
function bind(file: ts.SourceFile) {
  const program = ts.createProgram([file.fileName], {
    target: ts.ScriptTarget.Latest, module: ts.ModuleKind.ESNext, allowJs: true,
    noResolve: true, noLib: true, types: [], noEmit: true,
  }, {
    getSourceFile: name => name === file.fileName ? file : undefined,
    getCurrentDirectory: () => "/", getDefaultLibFileName: () => "",
    getCanonicalFileName: name => name, useCaseSensitiveFileNames: () => true,
    getNewLine: () => "\n", fileExists: () => false, readFile: () => undefined, writeFile: () => {},
  });
  if (program.getSyntacticDiagnostics(file).length) return;
  const checker = program.getTypeChecker();
  const bindings = new Map<ts.Symbol, ts.Declaration | undefined>();
  return (id: ts.Identifier) => {
    // Resolve lexical bindings only. Do not infer types for arbitrary receivers.
    const symbol = checker.resolveName(id.text, id, ts.SymbolFlags.Value | ts.SymbolFlags.Alias, false);
    if (!symbol) return;
    if (!bindings.has(symbol)) {
      const declarations = symbol.declarations?.filter(d => !ts.isFunctionDeclaration(d) || d.body);
      bindings.set(symbol, declarations?.length === 1 ? declarations[0] : undefined);
    }
    return bindings.get(symbol);
  };
}

function unwrap(expr: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(expr) || ts.isAsExpression(expr) ||
    ts.isNonNullExpression(expr) || ts.isSatisfiesExpression(expr) || ts.isTypeAssertionExpression(expr)) {
    expr = expr.expression;
  }
  return expr;
}

function fetchMethod(options?: ts.Expression) {
  if (!options) return "GET";
  const value = unwrap(options);
  if (!ts.isObjectLiteralExpression(value)) return;
  let method = "GET";
  for (const prop of value.properties) {
    if (!prop.name || ts.isComputedPropertyName(prop.name)) return;
    if (!(ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)) || prop.name.text !== "method") continue;
    if (!ts.isPropertyAssignment(prop)) return;
    const verb = unwrap(prop.initializer);
    if (!ts.isStringLiteralLike(verb) || !/^(GET|POST|PUT|PATCH|DELETE)$/i.test(verb.text)) return;
    method = verb.text.toUpperCase();
  }
  return method;
}

// Use the actual first argument and its lexical bindings. A non-literal base
// is unknown, while a later identifier can represent a route parameter.
function requestPath(arg: ts.Expression | undefined, declaration: NonNullable<ReturnType<typeof bind>>,
  mutated: Set<ts.Declaration>) {
  if (!arg) return;
  let path = unwrap(arg);
  if (ts.isCallExpression(path) && ts.isIdentifier(path.expression) && path.arguments.length === 1) {
    path = unwrap(path.arguments[0]);
  }
  if (path.end - path.getStart() > 202) return;
  let value: string;
  if (ts.isStringLiteralLike(path)) value = path.text;
  else if (ts.isTemplateExpression(path)) {
    value = path.head.text;
    for (const span of path.templateSpans) {
      if (/[?#]/.test(value)) break;
      if (!ts.isIdentifier(span.expression)) return;
      const decl = declaration(span.expression);
      const init = decl && !mutated.has(decl) && ts.isVariableDeclaration(decl) && ts.isIdentifier(decl.name) &&
        (decl.parent.flags & ts.NodeFlags.Const) && decl.initializer ? unwrap(decl.initializer) : undefined;
      if (init && ts.isStringLiteralLike(init) && /^\/[\w./-]{0,142}$/.test(init.text)) value += init.text;
      else if (value) value += "{id}";
      else return;
      value += span.literal.text;
    }
  } else return;
  const clean = value.split(/[?#]/, 1)[0];
  if (clean.startsWith("/") && !clean.startsWith("//")) return clean;
}

function script(unit: GraphUnit, text: string, ext: string, offset: number, requests?: WebRequest[]) {
  const file = ts.createSourceFile("unit." + ext, text, ts.ScriptTarget.Latest, true);
  const declaration = bind(file);
  if (!declaration) { unit.skipped = true; return; }
  const line = (pos: number) => file.getLineAndCharacterOfPosition(pos).line + offset + 1;
  const start = (node: ts.Node) => line(node.getStart(file));
  const references = new Map<ts.Declaration, Reference>();
  const methods = new Map<ts.ClassLikeDeclaration, Map<string, GraphSymbol | undefined>>();
  const mutated = new Set<ts.Declaration>();
  const exports: [ts.Identifier, string][] = [];
  function alias(id: ts.Identifier, name: string) {
    if (exports.length < 2000) exports.push([id, name]);
    else unit.truncated = true;
  }
  const calls: [ts.CallExpression, GraphSymbol | undefined | null][] = [];
  const isStatic = (node: ts.Declaration) => !!(ts.getCombinedModifierFlags(node) & ts.ModifierFlags.Static);
  const methodKey = (name: string, staticMember: boolean) => staticMember ? "static:" + name : name;

  for (const node of file.statements) {
    if (ts.isExportAssignment(node) && !node.isExportEquals) {
      const value = unwrap(node.expression);
      if (ts.isIdentifier(value)) alias(value, "default");
    }
    if (ts.isVariableStatement(node) && node.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword) &&
      node.declarationList.flags & ts.NodeFlags.Const) {
      for (const item of node.declarationList.declarations) {
        if (!ts.isIdentifier(item.name) || !item.initializer) continue;
        const value = unwrap(item.initializer);
        if (ts.isIdentifier(value)) alias(value, item.name.text);
      }
    }
    if (!ts.isImportDeclaration(node) && !ts.isExportDeclaration(node)) continue;
    const spec = node.moduleSpecifier;
    if (!spec && ts.isExportDeclaration(node) && !node.isTypeOnly && node.exportClause && ts.isNamedExports(node.exportClause)) {
      for (const entry of node.exportClause.elements) {
        const id = entry.propertyName ?? entry.name;
        if (!entry.isTypeOnly && ts.isIdentifier(id) && ts.isIdentifier(entry.name)) alias(id, entry.name.text);
      }
    }
    if (!spec || !ts.isStringLiteral(spec) || !/^\.\.?\//.test(spec.text)) continue;
    if (unit.imports.length >= 2000 || spec.text.length > 512) { unit.truncated = true; continue; }
    const module = spec.text;
    unit.imports.push({ module, line: start(node) });
    if (!ts.isImportDeclaration(node) || !node.importClause || node.importClause.isTypeOnly) continue;
    const clause = node.importClause;
    if (clause.name) references.set(clause, { module, name: "default" });
    const names = clause.namedBindings;
    if (!names) continue;
    if (ts.isNamespaceImport(names)) references.set(names, { module, name: "*" });
    else for (const entry of names.elements) {
      const id = entry.propertyName ?? entry.name;
      if (!entry.isTypeOnly && ts.isIdentifier(id)) references.set(entry, { module, name: id.text });
    }
  }

  function define(node: ts.SignatureDeclaration) {
    if (!(ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) ||
      ts.isArrowFunction(node) || ts.isMethodDeclaration(node) || ts.isConstructorDeclaration(node)) || !node.body) return;
    let binding: ts.NamedDeclaration | ts.ExportAssignment = node;
    let outer: ts.Node = node;
    if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
      while (ts.isParenthesizedExpression(outer.parent) || ts.isAsExpression(outer.parent) ||
        ts.isSatisfiesExpression(outer.parent) || ts.isNonNullExpression(outer.parent)) outer = outer.parent;
      const parent = outer.parent;
      if (ts.isVariableDeclaration(parent) || ts.isPropertyDeclaration(parent) ||
        ts.isPropertyAssignment(parent) || ts.isExportAssignment(parent)) binding = parent;
    }
    const flags = ts.getCombinedModifierFlags(binding);
    const isDefault = !!(flags & ts.ModifierFlags.Default) || (ts.isExportAssignment(binding) && !binding.isExportEquals);
    const id = ts.isExportAssignment(binding) ? node.name : binding.name;
    const name = id && ts.isIdentifier(id) ? id.text : ts.isConstructorDeclaration(node)
      ? "constructor" : isDefault ? "default" : undefined;
    if (!name) return;
    if (unit.symbols.length >= 2000) { unit.truncated = true; return; }
    const symbol: GraphSymbol = { name, line: start(binding), end: line(binding.end) };
    unit.symbols.push(symbol);
    if (isDefault) symbol.exported = ["default"];
    else if (flags & ts.ModifierFlags.Export && (ts.isVariableDeclaration(binding)
      ? binding.parent.parent.parent === file : binding.parent === file)) symbol.exported = [name];
    if (ts.isClassLike(binding.parent) && binding.parent.name) {
      symbol.owner = binding.parent.name.text;
      const members = methods.get(binding.parent) ?? new Map<string, GraphSymbol | undefined>();
      const key = methodKey(name, isStatic(binding));
      members.set(key, members.has(key) ? undefined : symbol);
      methods.set(binding.parent, members);
    }
    references.set(binding, local(symbol));
    if (ts.isFunctionExpression(node) && node.name) references.set(node, local(symbol));
    return symbol;
  }

  // Follow only assignment targets, never computed keys or default values.
  const markWrite = (expr: ts.Expression): void => {
    const lhs = unwrap(expr);
    if (ts.isIdentifier(lhs)) {
      const changed = declaration(lhs);
      if (changed) mutated.add(changed);
    } else if (ts.isArrayLiteralExpression(lhs)) {
      for (const item of lhs.elements) markWrite(item);
    } else if (ts.isObjectLiteralExpression(lhs)) {
      for (const item of lhs.properties) {
        if (ts.isShorthandPropertyAssignment(item)) markWrite(item.name);
        else if (ts.isPropertyAssignment(item)) markWrite(item.initializer);
        else if (ts.isSpreadAssignment(item)) markWrite(item.expression);
      }
    } else if (ts.isSpreadElement(lhs)) markWrite(lhs.expression);
    // Nested defaults like [a = fallback] are themselves assignments in walk.
  };

  // Collect declarations before resolving calls, so order, shadowing and
  // recursion do not require guessing targets by their spelling.
  const walk = (node: ts.Node, depth: number, from?: GraphSymbol | null) => {
    if (depth > 256) throw new RangeError();
    if (ts.isTypeNode(node) || ts.isWithStatement(node) || ts.isModuleDeclaration(node)) return;
    // null is an anonymous function boundary, undefined is the module.
    if (ts.isFunctionLike(node)) from = define(node) ?? null;
    if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
      node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) {
      markWrite(node.left);
    } else if ((ts.isForOfStatement(node) || ts.isForInStatement(node)) && !ts.isVariableDeclarationList(node.initializer)) {
      markWrite(node.initializer);
    }
    if (ts.isCallExpression(node)) calls.push([node, from]);
    ts.forEachChild(node, child => walk(child, depth + 1, from));
  };
  walk(file, 0);

  const resolve = (expr: ts.Expression, hops = 0): Reference | undefined => {
    if (hops > 16) return;
    const value = unwrap(expr);
    if (ts.isIdentifier(value)) {
      const decl = declaration(value);
      if (!decl || mutated.has(decl)) return;
      const ref = references.get(decl);
      if (ref) return ref;
      if (ts.isVariableDeclaration(decl) && decl.initializer && ts.isIdentifier(decl.name) &&
        decl.parent.flags & ts.NodeFlags.Const) return resolve(decl.initializer, hops + 1);
    }
    if (!ts.isPropertyAccessExpression(value) || !ts.isIdentifier(value.name)) return;
    const name = value.name.text;
    const receiver = unwrap(value.expression);
    if (ts.isIdentifier(receiver)) {
      const decl = declaration(receiver);
      if (decl && ts.isClassLike(decl) && !mutated.has(decl)) {
        const member = methods.get(decl)?.get(methodKey(name, true));
        return member && local(member);
      }
      const ref = resolve(receiver, hops + 1);
      if (ref?.name === "*" && ref.module) return { name, module: ref.module };
    }
    if (receiver.kind === ts.SyntaxKind.ThisKeyword) {
      for (let parent = receiver.parent; parent.parent; parent = parent.parent) {
        if (ts.isClassLike(parent.parent)) {
          if (!ts.isMethodDeclaration(parent) && !ts.isPropertyDeclaration(parent) && !ts.isConstructorDeclaration(parent)) return;
          const member = methods.get(parent.parent)?.get(methodKey(name, isStatic(parent)));
          return member && local(member);
        }
        if (ts.isFunctionLike(parent) && !ts.isArrowFunction(parent)) return;
      }
    }
  };

  // Direct exports are live bindings too. A reassignment invalidates the
  // original target for importers just as it does for local callers.
  for (const changed of mutated) {
    const target = references.get(changed)?.target;
    if (target) delete target.exported;
  }
  for (const [id, name] of exports) {
    const target = resolve(id)?.target;
    if (target && !target.exported?.includes(name)) (target.exported ??= []).push(name);
  }
  let top = unit.symbols.find(s => s.name === "<module>");
  if (top) top.end = line(file.end);
  for (const [node, from] of calls) {
    const expr = node.expression;
    const verb = ts.isIdentifier(expr) && /^fetch$/i.test(expr.text) ? "fetch" :
      ts.isPropertyAccessExpression(expr) ? expr.name.text.toLowerCase() : "";
    if (/^(fetch|get|post|put|patch|delete)$/.test(verb)) {
      const sites = unit.httpSites ??= new Map();
      const at = start(expr);
      const last = node.arguments.at(-1);
      const handler = last && ts.isIdentifier(last) ? resolve(last)?.target : undefined;
      sites.set(at, sites.has(at) ? null : { from: from ?? undefined, handler });
      if (requests) {
        const method = verb === "fetch" ? fetchMethod(node.arguments[1]) : verb.toUpperCase();
        const path = requestPath(node.arguments[0], declaration, mutated);
        const server = verb !== "fetch" && ts.isPropertyAccessExpression(expr) &&
          ts.isIdentifier(expr.expression) && /^(app|router|server)$/i.test(expr.expression.text);
        if (path && method) requests.push({ line: at, method, path, server, symbol: from?.name });
      }
    }
    if (from === null) continue;
    const ref = resolve(node.expression);
    if (!ref || ref.name === "*") continue;
    if (unit.calls.length >= 5000) { unit.truncated = true; break; }
    if (!from && !top) {
      if (unit.symbols.length >= 2000) { unit.truncated = true; continue; }
      top = { name: "<module>", line: 1, end: line(file.end) };
      unit.symbols.push(top);
    }
    unit.calls.push({ from: from ?? top!, line: start(node), ...ref });
  }
}

// Keep script and setup scopes separate. Skip examples in templates, comments
// and styles, and never load a script's src attribute.
function vue(unit: GraphUnit, body: string, requests?: WebRequest[]) {
  const tags = /<!--|<(\/?)(template|script|style)(?=[\s/>])/gi;
  // A quoted generic constraint can contain ">". Consume entire attributes
  // so neither that character nor a data-src attribute changes script scope.
  const attribute = /\s+([^\s"'=<>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>]+)))?/y;
  const tagEnd = /\s*(\/?)>/y;
  let nesting = 0, count = 0;
  for (let match; (match = tags.exec(body));) {
    if (match[0] === "<!--") {
      const end = body.indexOf("-->", tags.lastIndex);
      if (end < 0) break;
      tags.lastIndex = end + 3;
      continue;
    }
    const tag = match[2].toLowerCase();
    const attrs = new Map<string, string>();
    attribute.lastIndex = tags.lastIndex;
    for (let attr; (attr = attribute.exec(body));) {
      attrs.set(attr[1].toLowerCase(), attr[2] ?? attr[3] ?? attr[4] ?? "");
      tags.lastIndex = attribute.lastIndex;
    }
    tagEnd.lastIndex = tags.lastIndex;
    const finish = tagEnd.exec(body);
    if (!finish) { unit.skipped = true; return; }
    tags.lastIndex = tagEnd.lastIndex;
    const end = tags.lastIndex - 1;
    if (finish[1]) continue;
    if (tag === "template") { nesting += match[1] ? -1 : 1; continue; }
    if (match[1] || nesting) continue;
    const close = tag === "script" ? /<\/script\s*>/ig : /<\/style\s*>/ig;
    close.lastIndex = end + 1;
    const stop = close.exec(body);
    if (!stop) { unit.skipped = true; return; }
    tags.lastIndex = close.lastIndex;
    if (tag !== "script" || attrs.has("src")) continue;
    const type = attrs.get("type");
    if (type && !/^(?:module|(?:text|application)\/javascript)$/i.test(type)) continue;
    const lang = attrs.get("lang")?.toLowerCase() ?? "js";
    if (!/^(?:js|ts)x?$/.test(lang)) continue;
    if (++count > 2) { unit.skipped = true; return; }
    const offset = body.slice(0, end + 1).split(/\r\n?|[\n\u2028\u2029]/).length - 1;
    const begin = end + 1;
    script(unit, body.slice(begin, stop.index), lang, offset, requests);
  }
}

export function webGraphInput(source: string, body: string) {
  const requests: WebRequest[] = [];
  const facts = webFacts(source, body, requests);
  return { facts, requests: facts.skipped ? [] : requests };
}

export function webFacts(source: string, body: string, requests?: WebRequest[]): GraphUnit {
  const unit: GraphUnit = { symbols: [], calls: [], imports: [] };
  try {
    const ext = source.split(".").at(-1)!.toLowerCase();
    if (ext === "vue") vue(unit, body, requests);
    else script(unit, body, ext, 0, requests);
  } catch (error) {
    // Compiler recursion limits and hostile nesting must not abort a scan.
    if (error instanceof RangeError) unit.truncated = true;
    unit.skipped = true;
  }
  if (unit.skipped) return { ...unit, symbols: [], calls: [], imports: [] };
  return unit;
}
