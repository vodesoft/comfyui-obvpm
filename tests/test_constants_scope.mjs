// Constants are global by name: a getter must find its setter in ANY
// instanced graph -- a sibling subgraph, a child, or the root -- not only
// the graphs above it. This is the prompt-fill path (fillConstants ->
// sourceForGetter), which used to walk frames upward only and so left
// `in` out for cross-sibling getters, making the server raise
// "Unbundle: nothing is set as 'sub1'".
//
// Run: node --experimental-vm-modules --test tests/test_constants_scope.mjs
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import test from "node:test";

const root = new URL("../web/", import.meta.url);

const extensions = [];
const app = { registerExtension: (ext) => extensions.push(ext),
              graph: null, rootGraph: null };
const context = vm.createContext({ console, URL,
    setTimeout: (fn) => fn(), clearTimeout() {} });
const mock = (values) => new vm.SyntheticModule(Object.keys(values), function () {
    for (const [name, value] of Object.entries(values)) {
        this.setExport(name, value);
    }
}, { context });

const appMock = mock({ app });
const uiMock = mock({ iconButton: () => "", dropWidgetSockets: () => {},
    keepComboDefined: (combo) => combo });

async function load(file, link) {
    const mod = new vm.SourceTextModule(
        await readFile(new URL(file, root), "utf8"),
        { context, identifier: file });
    await mod.link(link);
    await mod.evaluate();
    return mod;
}

const constantsMod = await load("obvpm_constants.js", (spec) => {
    if (spec.endsWith("scripts/app.js")) return appMock;
    if (spec === "./obvpm_ui.js") return uiMock;
    throw new Error("unexpected import " + spec);
});
const { BUNDLE, UNBUNDLE, fillConstants } = constantsMod.namespace;

// ---- fake graph toolkit -------------------------------------------------
let nextLinkId = 1;
function makeGraph(name) {
    return {
        name, _nodes: [], links: new Map(),
        inputNode: { id: "__in__", type: "SubgraphInputNode",
                     inputs: [], outputs: [{ name: "out0" }] },
        outputNode: { id: "__out__", type: "SubgraphOutputNode",
                      inputs: [], isVirtualNode: false },
        add(n) { this._nodes.push(n); n.graph = this; },
        getNodeById(id) { return this._nodes.find((n) => n.id === id)
            ?? (id === "__in__" ? this.inputNode
            : id === "__out__" ? this.outputNode : null); },
    };
}
function makeNode(graph, id, type, opts = {}) {
    const n = {
        id, type, graph,
        inputs: opts.inputs ?? [], outputs: opts.outputs ?? [],
        widgets: opts.widgets ?? [],
        properties: opts.properties ?? {},
        mode: opts.mode ?? 0,
        subgraph: opts.subgraph ?? null,
        isSubgraphNode: opts.subgraph ? () => true : undefined,
        isVirtualNode: !!opts.virtual,
    };
    graph.add(n);
    return n;
}
function wire(graph, origin, originSlot, target, targetSlot) {
    const link = {
        id: nextLinkId++, origin_id: origin.id, origin_slot: originSlot,
        target_id: target.id, target_slot: targetSlot,
    };
    graph.links.set(link.id, link);
    target.inputs[targetSlot].link = link.id;
    (origin.outputs[originSlot].links ??= []).push(link.id);
    return link;
}
function widgetOf(node, name, value) {
    const w = { name, value, type: "text" };
    node.widgets.push(w);
    return w;
}
// A constant Bundle: hidden names widget, in_N sockets, one bundle output,
// the "set" option on with a name.
function makeSetter(graph, id, name) {
    const b = makeNode(graph, id, BUNDLE, {
        inputs: [{ name: "in_1" }, { name: "in_2" }],
        outputs: [{ name: "out", type: "OBVPM_BUNDLE" }],
        properties: { obvpm_constant: true },
    });
    widgetOf(b, "names", "string");
    widgetOf(b, "set", name);
    return b;
}
// A constant Unbundle: no `in` socket, one output, the "get" option on.
function makeGetter(graph, id, name) {
    const u = makeNode(graph, id, UNBUNDLE, {
        inputs: [],
        outputs: [{ name: "out_1", label: "string", links: [] }],
        properties: { obvpm_constant: true },
    });
    widgetOf(u, "names", "");
    widgetOf(u, "get", name);
    return u;
}
function makeSource(graph, id, value) {
    const n = makeNode(graph, id, "PrimitiveString", {
        inputs: [{ name: "value" }],
        outputs: [{ name: "STRING", links: [] }],
    });
    widgetOf(n, "value", value);
    return n;
}

// Build the BugSubSub topology: root has Set top and a Get sub1; Sub-1
// sets sub1, Sub-2 sets sub2; New Subgraph reads sub1, sub2 and top.
function bugSubSub() {
    const root = makeGraph("root");
    app.rootGraph = root;
    root._subgraphs = new Map();

    const topSrc = makeSource(root, 4, "This is top");
    const setTop = makeSetter(root, 3, "top");
    wire(root, topSrc, 0, setTop, 0);
    const getSub1Root = makeGetter(root, 2, "sub1");

    const sub1 = makeGraph("Sub-1");
    const s1Src = makeSource(sub1, 5, "this is sub 1");
    const setSub1 = makeSetter(sub1, 6, "sub1");
    wire(sub1, s1Src, 0, setSub1, 0);
    root._subgraphs.set("sub1", sub1);
    makeNode(root, 7, "sub1", { subgraph: sub1 });

    const sub2 = makeGraph("Sub-2");
    const s2Src = makeSource(sub2, 8, "this is sub 2");
    const setSub2 = makeSetter(sub2, 9, "sub2");
    wire(sub2, s2Src, 0, setSub2, 0);
    root._subgraphs.set("sub2", sub2);
    makeNode(root, 10, "sub2", { subgraph: sub2 });

    const inner = makeGraph("New Subgraph");
    const getSub1 = makeGetter(inner, 11, "sub1");
    const getSub2 = makeGetter(inner, 14, "sub2");
    const getTop = makeGetter(inner, 16, "top");
    root._subgraphs.set("inner", inner);
    makeNode(root, 12, "inner", { subgraph: inner });

    return { root, getSub1Root, getSub1, getSub2, getTop };
}

// The prompt dict fillConstants expects: every node keyed by its execution
// id (instanceId:nodeId inside a subgraph), each with an empty `inputs`.
function emptyPrompt(root) {
    const out = {};
    const walk = (graph, path) => {
        for (const n of graph._nodes) {
            out[[...path, n.id].join(":")] = {
                class_type: n.type, inputs: {},
            };
            if (n.subgraph) walk(n.subgraph, [...path, n.id]);
        }
    };
    walk(root, []);
    return out;
}

test("cross-sibling getters resolve their setter's bundle", () => {
    const { root, getSub1, getSub2, getTop } = bugSubSub();
    const out = emptyPrompt(root);
    fillConstants(out, root);

    // Getters inside New Subgraph (instance 12) read setters that live in
    // sibling subgraphs (Sub-1 = 7, Sub-2 = 10) and at the root (3).
    assert.equal(JSON.stringify(out["12:11"].inputs.in), JSON.stringify(["7:6", 0]),
        "Get sub1 in New Subgraph -> Set sub1 in Sub-1");
    assert.equal(JSON.stringify(out["12:14"].inputs.in), JSON.stringify(["10:9", 0]),
        "Get sub2 in New Subgraph -> Set sub2 in Sub-2");
    assert.equal(JSON.stringify(out["12:16"].inputs.in), JSON.stringify(["3", 0]),
        "Get top in New Subgraph -> Set top at root");
    assert.ok(getSub1 && getSub2 && getTop);
});

test("a getter at the root reads a setter in a child subgraph", () => {
    const { root, getSub1Root } = bugSubSub();
    const out = emptyPrompt(root);
    fillConstants(out, root);
    assert.equal(JSON.stringify(out["2"].inputs.in), JSON.stringify(["7:6", 0]),
        "Get sub1 at root -> Set sub1 inside Sub-1");
    assert.ok(getSub1Root);
});

test("two same-named setters in sibling subgraphs refuse (stay real)", () => {
    const root = makeGraph("root");
    app.rootGraph = root;
    root._subgraphs = new Map();

    const getter = makeGetter(root, 1, "dup");

    const a = makeGraph("Sub-A");
    makeSetter(a, 6, "dup");
    root._subgraphs.set("a", a);
    makeNode(root, 3, "a", { subgraph: a });

    const b = makeGraph("Sub-B");
    makeSetter(b, 8, "dup");
    root._subgraphs.set("b", b);
    makeNode(root, 4, "b", { subgraph: b });

    const out = emptyPrompt(root);
    fillConstants(out, root);
    assert.equal(out["1"].inputs.in, undefined,
        "ambiguous name must not pick a copy");
    assert.ok(getter);
});

test("a unique setter still resolves when a sibling has a different name", () => {
    const root = makeGraph("root");
    app.rootGraph = root;
    root._subgraphs = new Map();

    const getter = makeGetter(root, 1, "wanted");

    const a = makeGraph("Sub-A");
    makeSetter(a, 6, "wanted");
    root._subgraphs.set("a", a);
    makeNode(root, 3, "a", { subgraph: a });

    const b = makeGraph("Sub-B");
    makeSetter(b, 8, "other");
    root._subgraphs.set("b", b);
    makeNode(root, 4, "b", { subgraph: b });

    const out = emptyPrompt(root);
    fillConstants(out, root);
    assert.equal(JSON.stringify(out["1"].inputs.in), JSON.stringify(["3:6", 0]),
        "the one setter named 'wanted' resolves");
    assert.ok(getter);
});
