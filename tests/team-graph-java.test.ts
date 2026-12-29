import { expect, it } from "vitest";
import { javaFacts } from "../src/services/teamGraphJava.js";

it("tracks Spring handlers, explicit receivers and calls through final fields declared later", () => {
  const facts = javaFacts("Controller.java", [
    "@RestController @RequiredArgsConstructor",
    "public class Controller {",
    '  @PostMapping(value = "/private", produces = {"a", "b"})',
    "  @Validated",
    "  public Response<List<Item>> create(",
    "      @RequestBody @Valid Request body) throws IOException {",
    "    check();",
    "    return this.orders.",
    "        save(this.clean(body));",
    "  }",
    "  private void check() {}",
    "  private Request clean(Request body) { return body; }",
    "  private final example.OrderService<Map<K, V>> orders;",
    "}",
  ].join("\r\n"));
  expect(facts.symbols).toEqual([
    { owner: "Controller", name: "create", line: 5, end: 10 },
    { owner: "Controller", name: "check", line: 11, end: 11, nonVirtual: true },
    { owner: "Controller", name: "clean", line: 12, end: 12, nonVirtual: true },
  ]);
  expect(facts.calls.map(({ owner, name, line }) => [owner, name, line])).toEqual([
    ["Controller", "check", 7], ["OrderService", "save", 9], ["Controller", "clean", 9],
  ]);
  for (const call of facts.calls) expect(call.from).toBe(facts.symbols[0]);
  expect(facts.imports).toEqual([]);
});

it("retains declared interfaces, type inheritance and ownership of overloaded methods", () => {
  const facts = javaFacts("Store.java", [
    "interface Store<T extends Serializable> extends Crud<T, Integer>, Audit {",
    "  T load(Integer id);",
    "  default T first() { return load(1); }",
    "}",
    "class Impl<T> extends GenericBase<T> implements api.Store<T>, Cloneable {",
    "  @Resource(name = \"private\") private StoreMapper<T> mapper;",
    "  @Override public T load(Integer id) { return mapper.find(id); }",
    "  T load() { return this.load(1); }",
    "}",
  ].join("\n"));
  expect(facts.types).toEqual([
    { name: "Store", bases: ["Crud", "Audit"] },
    { name: "Impl", bases: ["GenericBase", "Store", "Cloneable"] },
  ]);
  expect(facts.symbols[0]).toEqual({ owner: "Store", name: "load", line: 2, end: 2 });
  expect(facts.calls.map(c => [c.from.line, c.owner, c.name])).toEqual([
    [3, "Store", "load"], [7, "StoreMapper", "find"], [8, "Impl", "load"],
  ]);
});

it("resolves constructor arguments, qualified annotations, field injection and shadowing", () => {
  const facts = javaFacts("App.java", [
    "class App {",
    "  private final Service service;",
    "  @Autowired App(@Qualifier(\"private\") final Service incoming) {",
    "    this.service = incoming; incoming.prepare();",
    "  }",
    "  @jakarta.inject.Inject @Lazy private Client client;",
    "  @Options({@Option(v = \"private\"), @Option(v = \"private\")})",
    "  void run(@Valid Other service) {",
    "    service.run(); this.service.run(); client.run();",
    "  }",
    "  void shadow() { var service = unknown.factory(); service.run(); }",
    "}",
  ].join("\n"));
  expect(facts.calls.map(c => [c.from.name, c.owner, c.name])).toEqual([
    ["App", "Service", "prepare"], ["run", "Other", "run"],
    ["run", "Service", "run"], ["run", "Client", "run"],
  ]);
});

it("excludes literals, comments, dynamic receivers, initializers and anonymous bodies", () => {
  const facts = javaFacts("/PRIVATE.java", [
    "class Demo {",
    "  private Service service = factory.PRIVATE();",
    "  /* class PRIVATE { void log() { service.PRIVATE(); } } */",
    "  void work() {",
    '    String x = "escaped \\" service.PRIVATE(); }";',
    '    String y = """',
    '      service.PRIVATE(); " }',
    '      """;',
    "    char c = '}'; // service.PRIVATE();",
    "    unknown.PRIVATE(); other.service.PRIVATE();",
    "    new Object() { void PRIVATE() { service.PRIVATE(); } };",
    "    if (true) { service.send().PRIVATE(); }",
    "  }",
    "}",
  ].join("\n"));
  expect(facts.calls).toEqual([{ from: facts.symbols[0], owner: "Service", name: "send", line: 12 }]);
  expect(JSON.stringify(facts)).not.toContain("PRIVATE");
  const escaped = "class A { void f() { String s = \\u0022PRIVATE()\\u0022; } }";
  expect(javaFacts("A.java", escaped).skipped).toBe(true);
});

it("separates nested classes and record components from the enclosing class", () => {
  const facts = javaFacts("A.java", [
    "class A {",
    "  private Client api;",
    "  record B(Other api) { void run() { api.read(); } }",
    "  void run() { api.read(); }",
    "}",
  ].join("\n"));
  expect(facts.symbols).toHaveLength(2);
  expect(facts.calls.map(c => [c.from.owner, c.owner])).toEqual([["A", "Client"], ["B", "Other"]]);
});

it("bounds extraction without dropping references at the symbol and call limits", () => {
  const methods = javaFacts("A.java", "class A {" + "void f() {}\n".repeat(2001) + "}");
  expect(methods.symbols).toHaveLength(2000);
  expect(methods.truncated).toBe(true);
  const calls = javaFacts("B.java", "class B { void g() {" + "g();".repeat(5001) + "}}");
  expect(calls.calls).toHaveLength(5000);
  expect(calls.calls[4999].from).toBe(calls.symbols[0]);
  expect(calls.truncated).toBe(true);
  expect(javaFacts("C.java", "class C { void work() {").skipped).toBe(true);
});

it("records actual mapping lines and binds them to the annotated declaration", () => {
  const facts = javaFacts("Demo.java", [
    "class Demo {",
    '  String sample = """',
    '    @GetMapping("/fake")',
    '    """;',
    '  // @DeleteMapping("/fake")',
    "  @PostMapping(",
    '    path = "/items")',
    "  @Validated",
    "  void add() {}",
    '  @GetMapping("/items") String list() { return ""; }',
    "}",
    "class Second {",
    '  @RequestMapping(value = "/next", method = RequestMethod.PUT)',
    "  public void next() {}",
    "}",
  ].join("\n"));
  expect([...facts.httpSites!.keys()]).toEqual([6, 10, 13]);
  expect(facts.httpSites!.get(6)?.handler).toBe(facts.symbols[0]);
  expect(facts.httpSites!.get(10)?.handler).toBe(facts.symbols[1]);
  expect(facts.httpSites!.get(13)?.handler).toBe(facts.symbols[2]);
});

it("distinguishes explicit type arguments from comparisons when resolving receivers", () => {
  const facts = javaFacts("Demo.java", [
    "class Demo {",
    "  Service service;",
    "  void run(Client other) {",
    "    service.<String>get();",
    "    other.<List<String>, Integer>get();",
    "    unknown.<String>get();",
    "    this.service.<String>get();",
    "    if (limit > service.size()) this.<Integer>get();",
    "    if (limit > size()) service.get();",
    "  }",
    "}",
  ].join("\n"));
  expect(facts.calls.map(c => [c.owner, c.name, c.line])).toEqual([
    ["Service", "get", 4], ["Client", "get", 5], ["Service", "get", 7],
    ["Service", "size", 8], ["Demo", "get", 8], ["Demo", "size", 9], ["Service", "get", 9],
  ]);
});
