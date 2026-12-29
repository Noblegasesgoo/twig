import type { GraphSymbol, GraphUnit } from "../domain/teamGraph.js";

const identifier = /^[$_\p{ID_Start}][$_\p{ID_Continue}]*$/u;
const modifiers = new Set(["public", "private", "protected", "static", "final", "volatile", "transient"]);
const controls = new Set(["if", "for", "while", "switch", "catch", "try", "synchronized", "return",
  "throw", "assert", "new", "this", "super", "yield", "case", "do", "else", "instanceof"]);
const typeKinds = new Set(["class", "interface", "record", "enum"]);

// Preserve physical line numbers. Unlike route discovery the call graph needs no
// literal values, including those in text blocks and annotation arguments.
function tokenize(body: string) {
  const token = /\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|"""(?:\\(?:[\s\S]|$)|(?!""")[^\\])*(?:"""|$)|"(?:\\(?:[\s\S]|$)|[^"\\])*(?:"|$)|'(?:\\(?:[\s\S]|$)|[^'\\])*(?:'|$)|[$_\p{ID_Start}][$_\p{ID_Continue}]*|\n|\S/gu;
  const words: string[] = [], lines: number[] = [], close: number[] = [], stack: number[] = [];
  // Removing annotations leaves their position at the next declaration token.
  const mappings = new Map<number, number>();
  let line = 1, depth = 0;
  let annotation: "name" | "suffix" | undefined;
  for (const match of body.matchAll(token)) {
    const word = match[0];
    if (word === "\n") { line++; continue; }
    if (word[0] === '"' || word[0] === "'" || word.startsWith("/*") || word.startsWith("//")) {
      for (let i = 0; i < word.length; i++) if (word[i] === "\n") line++;
      continue;
    }
    if (depth) {
      if (word === "(") depth++;
      if (word === ")") depth--;
      continue;
    }
    if (word === "@" || (annotation === "suffix" && word === ".")) { annotation = "name"; continue; }
    if (annotation === "name") {
      if (/^(?:Request|Get|Post|Delete|Put|Patch)Mapping$/.test(word)) mappings.set(line, words.length);
      annotation = "suffix";
      continue;
    }
    if (annotation === "suffix") {
      annotation = undefined;
      if (word === "(") { depth = 1; continue; }
    }
    if (words.length >= 200_000) return { truncated: true as const };
    if ("({[".includes(word)) stack.push(words.length);
    if (")}]".includes(word)) {
      const open = stack.pop();
      if (open === undefined || "({[".indexOf(words[open]) !== ")}]".indexOf(word)) return;
      close[open] = words.length;
      close[words.length] = open;
    }
    words.push(word.length <= 128 ? word : "?");
    lines.push(line);
  }
  if (stack.length || depth) return;
  return { words, lines, close, mappings, truncated: false as const };
}

export function javaFacts(_source: string, body: string, downstream?: Map<GraphSymbol, string>): GraphUnit {
  const types: NonNullable<GraphUnit["types"]> = [];
  const unit: GraphUnit = { symbols: [], calls: [], imports: [], types };
  // Java expands Unicode escapes before tokenization. Escaped delimiters can
  // change where literals and comments begin, so leave those files unindexed.
  if (/\\u+00(?:2[27af]|5c|0[ad])/i.test(body)) return { ...unit, skipped: true };
  const tokens = tokenize(body);
  if (!tokens) return { ...unit, skipped: true };
  if (tokens.truncated) return { ...unit, truncated: true };
  const { words: w, lines, close, mappings } = tokens;
  const declarations = new Map<number, GraphSymbol>();
  const mappingAt = new Map<number, number>();
  for (const [line, position] of mappings) mappingAt.set(position, line);
  const basesByLine = new Map<number, number>();
  unit.mappingBases = basesByLine;
  const id = (i: number) => !!w[i] && identifier.test(w[i]);

  function afterTypeArguments(i: number, end: number) {
    let depth = 0;
    do {
      if (w[i] === "<") depth++;
      if (w[i] === ">") depth--;
      i++;
    } while (i < end && depth);
    return depth ? -1 : i;
  }

  // Erase parameterized types and package prefixes, retaining the simple name.
  function type(i: number, end: number) {
    while (i < end && modifiers.has(w[i])) i++;
    let name = "";
    while (i < end && id(i)) {
      name = w[i++];
      if (w[i] === "<") {
        i = afterTypeArguments(i, end);
        if (i < 0) return { name: "", next: end };
      }
      if (w[i] !== "." || !id(i + 1)) break;
      i++;
    }
    return { name, next: i };
  }

  function parameters(start: number, end: number) {
    const params = new Map<string, string>();
    for (let i = start; i < end;) {
      const { name, next } = type(i, end);
      if (name && next < end && id(next)) params.set(w[next], name);
      i = next;
      while (i < end && w[i] !== ",") i++;
      i++;
    }
    return params;
  }

  function calls(from: GraphSymbol, args: number, start: number, fields: Map<string, string>) {
    const params = parameters(args + 1, close[args]);
    for (let i = start + 1; i < close[start]; i++) {
      const before = i - 1, prev = w[before];
      // Keep the receiver of obj.<List<T>>method() and skip its type arguments.
      if (prev === "." && w[i] === "<") {
        i = afterTypeArguments(i, close[start]);
        if (i < 0 || i >= close[start]) break;
      }
      const name = w[i];
      // Local and anonymous classes have their own receivers.
      if (typeKinds.has(name) && id(i + 1)) {
        while (i < close[start] && w[i] !== "{" && w[i] !== ";") i++;
        if (i < close[start] && w[i] === "{") i = close[i];
        continue;
      }
      if (name === "{" && prev === ")" && !controls.has(w[close[i - 1] - 1])) {
        i = close[i];
        continue;
      }
      // Do not assign a shadowing local or lambda parameter to a field.
      if (fields.has(name) && w[i + 1] !== ".") {
        const after = w[i + 1] === ")" ? i + 2 : i + 1;
        const shadow = (id(i - 1) && !controls.has(prev)) || (prev === ">" && w[i - 2] !== "-") || prev === "]";
        if (shadow || (w[after] === "-" && w[after + 1] === ">")) params.set(name, "");
      }
      if (w[i + 1] !== "(" || !id(i) || controls.has(name) || prev === "new") continue;
      let owner = from.owner;
      if (prev === ".") {
        const receiver = w[before - 1];
        if (downstream && !downstream.has(from) && /^(?:svc|\w{1,60}(?:Service|Strategy|Mapper|Repository|Dao|Client))$/i.test(receiver)
          && /^\w{1,60}$/.test(name)) downstream.set(from, receiver + "." + name);
        if (w[before - 2] === ".") {
          if (w[before - 3] !== "this" || w[before - 4] === ".") continue;
          owner = fields.get(receiver);
        } else if (receiver !== "this" && receiver !== from.owner) {
          owner = params.get(receiver) ?? fields.get(receiver);
        }
      }
      if (!owner) continue;
      if (unit.calls.length >= 5000) { unit.truncated = true; return; }
      unit.calls.push({ from, owner, name, line: lines[i] });
    }
  }

  function members(owner: string, open: number, fields: Map<string, string>, prefix: number) {
    const methods: { from: GraphSymbol; args: number; start: number }[] = [];
    for (let i = open + 1; i < close[open];) {
      const first = i;
      let args = -1, initialized = false;
      for (; i < close[open] && w[i] !== ";"; i++) {
        if (w[i] === "=") initialized = true;
        if (w[i] === "{" && !initialized) break;
        if (w[i] === "(" && !initialized && args < 0) args = i;
        i = close[i] ?? i;
      }
      if (i >= close[open]) break;
      const end = close[i] ?? i;
      if (args > first && w[args - 2] !== "record" && id(args - 1) && (args > first + 1 || w[first] === owner)) {
        if (unit.symbols.length >= 2000) { unit.truncated = true; break; }
        const from: GraphSymbol = { owner, name: w[args - 1], line: lines[args - 1], end: lines[end] };
        if (w.slice(first, args - 1).some(token => ["private", "static", "final"].includes(token))) {
          from.nonVirtual = true;
        }
        unit.symbols.push(from);
        const mapping = mappingAt.get(first);
        if (mapping) {
          declarations.set(first, from);
          basesByLine.set(mapping, prefix);
        }
        if (w[i] === "{") methods.push({ from, args, start: i });
      } else if (w[i] === ";") {
        const { name, next } = type(first, i);
        if (name && next < i && id(next)) fields.set(w[next], name);
      }
      i = end + 1;
    }
    // A bare mapping at the end of a partial class has no handler evidence.
    const dangling = mappingAt.get(close[open]);
    if (downstream && dangling) basesByLine.set(dangling, prefix);
    // Fields may be declared below their users, including Lombok-injected fields.
    for (const { from, args, start } of methods) calls(from, args, start, fields);
  }

  let baseCount = 0;
  for (let i = 0; i < w.length; i++) {
    if (!typeKinds.has(w[i]) || w[i - 1] === "." || !id(i + 1)) continue;
    if (types.length >= 2000) { unit.truncated = true; break; }
    const record = w[i] === "record";
    const { name, next } = type(i + 1, w.length);
    const components = record && w[next] === "(" ? parameters(next + 1, close[next]) : new Map<string, string>();
    const bases: string[] = [];
    let j = w[next] === "(" ? close[next] + 1 : next;
    let deriving = false;
    for (; j < w.length && w[j] !== "{" && w[j] !== ";"; j++) {
      if (w[j] === "permits") deriving = false;
      if (w[j] === "extends" || w[j] === "implements" || (deriving && w[j] === ",")) {
        deriving = true;
        const base = type(j + 1, w.length);
        if (base.name) {
          if (++baseCount <= 2000) bases.push(base.name);
          else unit.truncated = true;
        }
        j = base.next - 1;
      }
    }
    if (w[j] === "{") {
      if (w[i] === "interface") {
        (unit.interfaceRanges ??= []).push({ start: lines[j], end: lines[close[j]] });
      }
      types.push({ name, bases });
      // Class annotations can precede modifiers like "public final".
      let first = i;
      while (first && (modifiers.has(w[first - 1]) || w[first - 1] === "abstract" || w[first - 1] === "sealed")) first--;
      const prefix = mappingAt.get(first) ?? 0;
      if (prefix) basesByLine.set(prefix, prefix);
      members(name, j, components, prefix);
    }
    i = j;
  }
  // The route scanner supplies paths. Only retain sites verified by Java tokens,
  // even if a handler cannot be resolved (e.g. after a symbol budget limit).
  unit.httpSites = new Map();
  for (const [line, position] of mappings) {
    unit.httpSites.set(line, { handler: declarations.get(position) });
  }
  unit.symbols.sort((a, b) => a.line - b.line);
  return unit;
}
