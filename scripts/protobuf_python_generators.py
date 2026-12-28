# SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
#
# SPDX-License-Identifier: MIT OR Apache-2.0

"""Classify reviewed compiler inputs and their descriptor handoffs."""

import ast
from pathlib import PurePosixPath

from protobuf_python_calls import consumed_callback, joined_constants, module_nodes, rebound
from protobuf_python_commands import clean_module, dotted
from protobuf_python_probes import assignment, constant, option_assertions, repository_root
from protobuf_python_templates import literal_outputs, only_return, response_sites, response_outputs, token_output, token_sites


def inventory_outputs(mapping, value, sibling, known):
    """Trace each literal inventory destination to the expression that supplies its bytes."""
    index = mapping.values.index(value)
    keys = [constant(key) for key in mapping.keys]
    # Later computed keys and ** expansions can silently replace the proof.
    for i, key in enumerate(mapping.keys):
        if i == index or keys[i]:
            continue
        # Only an exact call to a reviewed sibling with a closed output
        # dictionary can establish that a later expansion is disjoint.
        names = known.get(mapping.values[i]) if key is None else None
        if names:
            keys.extend(names)
        elif i > index:
            return None
    result = sibling.body[-1]
    if not isinstance(result, ast.Return):
        return None
    if mapping.keys[index] is not None:
        name = keys[index]
        if not name.endswith(".native-api.json") or keys.count(name) != 1:
            return None
        return [(name, result.value)]
    if not isinstance(result.value, ast.Dict):
        return None
    # Each inventory must travel from one assignment to one literal return
    # entry. A second consumer, rebinding or an unknown later key breaks proof.
    if any(isinstance(n, ast.Name) and n.id in {"exec", "eval", "locals", "globals", "vars"} for n in ast.walk(sibling)):
        return None
    writes = {target.id: (target, stmt.value) for stmt in sibling.body if (target := assignment(stmt))}
    names = [constant(key) for key in result.value.keys]
    outputs = response_outputs(sibling, names, keys) + token_output(sibling, names, keys)
    for i, (name, read) in enumerate(zip(names, result.value.values)):
        if (not name.endswith(".native-api.json") or names.count(name) != 1
                or name in keys or not all(names[i + 1:]) or not isinstance(read, ast.Name) or read.id not in writes):
            continue
        target, expression = writes[read.id]
        if rebound(sibling, read.id, original=target):
            continue
        if any(isinstance(n, (ast.Global, ast.Nonlocal)) and read.id in n.names for n in ast.walk(sibling)):
            continue
        if any(isinstance(n, ast.Name) and n.id == read.id and n not in (target, read) for n in ast.walk(sibling)):
            continue
        outputs.append((name, expression))
    return outputs


def plugin_output(call, parents, sibling, known):
    """Follow the literal outputs through the plugin's response file loop."""
    result = parents[call]
    if not (isinstance(result, ast.Dict) and call in result.values and isinstance(parents[result], ast.Return)):
        return None
    output = inventory_outputs(result, call, sibling, known)
    builder = parents[parents[result]]
    if not output or not isinstance(builder, ast.FunctionDef):
        return None
    uses = [n for n in parents if isinstance(n, ast.Name) and n.id == builder.name]
    if (len(uses) != 1 or not isinstance(parents[uses[0]], ast.Call)
            or parents[uses[0]].func is not uses[0]):
        return None
    member = parents[parents[uses[0]]]
    if (not isinstance(member, ast.Attribute) or member.attr != "items" or not isinstance(parents[member], ast.Call)
            or parents[member].func is not member or parents[member].args or parents[member].keywords):
        return None
    loop = parents[parents[member]]
    if not (isinstance(loop, ast.For) and loop.iter is parents[member] and isinstance(loop.target, ast.Tuple)
            and len(loop.target.elts) == 2 and all(isinstance(n, ast.Name) for n in loop.target.elts)):
        return None
    filename, body = loop.target.elts
    if filename.id == body.id or rebound(loop, filename.id, original=filename):
        return None
    last = loop.body[-1]
    if not (isinstance(last, ast.Expr) and isinstance(last.value, ast.Call) and not last.value.args):
        return None
    # The destination must be the same plugin response that is serialized,
    # not an unrelated object that also happens to have a file.add method.
    owner = parents[loop]
    if isinstance(owner, ast.Try):
        owner = parents[owner]
    if not isinstance(owner, ast.FunctionDef):
        return None
    response = assignment(owner.body[0])
    if (not response or not isinstance(owner.body[0].value, ast.Call)
            or dotted(owner.body[0].value.func) != "plugin_pb2.CodeGeneratorResponse"
            or rebound(owner, response.id, original=response, member="file")
            or dotted(last.value.func) != response.id + ".file.add"
            or ast.unparse(owner.body[-1]) != f"return {response.id}.SerializeToString()"):
        return None
    args = last.value.keywords
    if [k.arg for k in args] != ["name", "content"] or dotted(args[0].value) != filename.id:
        return None
    reads = [n for n in ast.walk(loop) if isinstance(n, ast.Name) and n.id == body.id and n is not body]
    if len(reads) != 1 or reads[0] not in ast.walk(args[1].value):
        return None
    node = reads[0]
    while node is not args[1].value:
        node = parents[node]
        if not isinstance(node, ast.BinOp) or not isinstance(node.op, ast.Add):
            return None
    return output


def path_import(tree):
    paths = [a for n in tree.body if isinstance(n, ast.ImportFrom) and n.module == "pathlib" and not n.level
             for a in n.names if a.name == "Path" and not a.asname]
    return len(paths) == 1 and not rebound(tree, "Path", original=paths[0])


def plugin_context(tree, reached):
    """Index the immutable command once. Each sibling still needs its own unique loader and uses."""
    if not path_import(tree) or not clean_module(tree, "runpy") or rebound(tree, "str") or rebound(tree, "__file__"):
        return None
    loaders = [(ast.dump(n.value), assignment(n)) for n in tree.body if assignment(n)]
    parents = {child: node for node in module_nodes(tree) for child in ast.iter_child_nodes(node)}
    return loaders, parents, {node for root in reached for node in ast.walk(root)}


def sibling_calls(tree, path, context, defs, callbacks):
    loaders, parents, active = context
    loader = f"runpy.run_path(str(Path(__file__).resolve().with_name({path.name!r})))"
    expected = ast.dump(ast.parse(loader, mode="eval").body)
    matches = [target for value, target in loaders if value == expected]
    if len(matches) != 1 or rebound(tree, matches[0].id, original=matches[0]):
        return {}
    namespace = matches[0]
    calls = {}
    for node in parents:
        if not isinstance(node, ast.Name) or node.id != namespace.id or node is namespace:
            continue
        lookup = parents[node]
        if not (isinstance(lookup, ast.Subscript) and lookup.value is node
                and isinstance(lookup.ctx, ast.Load) and lookup in active):
            return {}
        key = constant(lookup.slice)
        if (key.isupper() and assignment(defs.get(key))) or joined_constants(lookup, parents, defs):
            continue
        fn, call = defs.get(key), parents[lookup]
        if not isinstance(fn, ast.FunctionDef) or fn.decorator_list or not isinstance(call, ast.Call):
            return {}
        if call.func is not lookup:
            callbacks.setdefault(path, []).append((call, lookup))
            calls[fn] = (None, parents)
            continue
        # A compiler helper can emit several sources. Repeated calls prove
        # reachability but cannot attest a unique inventory destination.
        calls[fn] = (None if fn in calls else call, parents)
    return calls


def callback_bindings(tree, path, definitions):
    # Namespace inspection can expose a parameter without a visible read.
    if any(isinstance(n, ast.Name) and n.id in {"exec", "eval", "locals", "globals", "vars"}
           for n in ast.walk(tree)):
        return {}
    return {key: (path, n) for key, n in definitions(tree).items()
            if isinstance(n, ast.FunctionDef) and not rebound(tree, key, original=n)}


def generator_roles(modules, reviewed, tests, users, entry, definitions, reachable, exposes, plugins):
    """A manifest input by itself proves neither execution nor isolation."""
    from protobuf_python_roles import suite_helpers
    if users["*"]:
        return {}, {}
    approved = {PurePosixPath(f) for f in reviewed} & modules.keys()
    isolated = {p for p in modules if tests[p] and not exposes(modules[p])
                and suite_helpers(p, tests[p], users, definitions(modules[p]))}
    approved = {p for p in approved if not exposes(modules[p]) and not any(
        d / "__init__.py" in modules for d in p.parents)}
    active = {}
    for path in approved:
        tree = modules[path]
        roots = [n for n in tree.body if entry(n)]
        if len(roots) == 1:
            active[path] = reachable(roots, definitions(tree))
    # Resolve sibling imports from proven entry points, including callbacks.
    commands = set(active)
    reads = {p: {n.id for root in active[p] for n in ast.walk(root) if isinstance(n, ast.Name)} for p in commands}
    contexts = {p: plugin_context(modules[p], active[p]) for p in commands & plugins}
    outputs, callbacks, targets = {}, {}, {}
    for path in approved - commands:
        defs = definitions(modules[path])
        roots = set()
        for caller in users[path.stem] & commands:
            if caller.parent != path.parent:
                continue
            tree = modules[caller]
            if contexts.get(caller) and users[path.stem] == {caller} and not any(
                    {"runpy", "pathlib"}.intersection((*p.parts, p.stem)) for p in modules):
                calls = sibling_calls(tree, path, contexts[caller], defs, callbacks)
                for fn, (call, _) in calls.items():
                    if call:
                        targets[call] = (path, fn)
                roots.update(calls)
                outputs.update(calls)
            names = reads[caller]
            for stmt in tree.body:
                if isinstance(stmt, ast.ImportFrom) and stmt.module == path.stem and not stmt.level:
                    roots.update(defs[a.name] for a in stmt.names if not a.asname and a.name in names and defs.get(a.name))
                if isinstance(stmt, ast.Import) and any(a.name == path.stem and not a.asname for a in stmt.names):
                    roots.update(defs[n.attr] for root in active[caller] for n in ast.walk(root)
                                 if isinstance(n, ast.Attribute) and dotted(n.value) == path.stem and defs.get(n.attr))
        if roots:
            active[path] = reachable(roots, defs)
    # Forwarding a compiler helper can establish private use only if the
    # receiving module remains reviewed and every use ends in a direct call.
    dependencies, bindings = {}, {}
    for path, sites in callbacks.items():
        for call, argument in sites:
            target = targets.get(call)
            if target and target[0] not in bindings:
                owner = target[0]
                bindings[owner] = callback_bindings(modules[owner], owner, definitions)
            if (not target or target[1].name not in bindings[target[0]] or argument not in call.args
                    or not consumed_callback(bindings, target[0], call, argument, 8, target=target)):
                active.pop(path, None)
                break
            dependencies.setdefault(path, set()).add(target[0])
    while True:
        exposed = [p for p in active if users[p.stem] - active.keys() - isolated
                   or dependencies.get(p, set()) - active.keys()]
        if not exposed:
            break
        for path in exposed:
            del active[path]
    result = {}
    for path, reached in active.items():
        local = {n for n in reached if isinstance(n, ast.FunctionDef) and not n.decorator_list}
        result[path] = local | {child for fn in local for child in fn.body
                                if isinstance(child, ast.FunctionDef) and not child.decorator_list}
    active_functions = set().union(*result.values())
    known = {call: literal_outputs(fn) for fn, (call, _) in outputs.items() if call and fn in active_functions}
    return result, {fn: plugin_output(call, parents, fn, known) if call else None
                    for fn, (call, parents) in outputs.items() if fn in active_functions}


def descriptor_sites(tree, functions):
    """Identify the bounded Buf descriptor handoff, never arbitrary JSON reads."""
    if not clean_module(tree, "json"):
        return []
    uses = [n for n in ast.walk(tree) if isinstance(n, ast.Name) and n.id == "json"]
    loads = [n for n in ast.walk(tree) if isinstance(n, ast.Call) and dotted(n.func) == "json.loads"]
    if len(loads) != 1 or len(uses) != 2 or not any(isinstance(n, ast.Attribute)
            and n.attr == "JSONDecodeError" and n.value in uses for n in ast.walk(tree)):
        return []
    call = loads[0]
    if len(call.args) != 1 or not isinstance(call.args[0], ast.Call) or dotted(call.args[0].func) != "raw.decode":
        return []
    if {k.arg for k in call.keywords} != {"object_pairs_hook", "parse_constant"}:
        return []
    for fn in functions:
        if not descriptor_reader(fn, call):
            continue
        return [(n.end_lineno, n.end_col_offset - 4) for n in tree.body if isinstance(n, ast.Import)
                and len(n.names) == 1 and n.names[0].name == "json"] + [
                    (call.func.end_lineno, call.func.end_col_offset - 5)]
    return []


def descriptor_reader(fn, call):
    # Compare AST nodes. Docstrings or examples containing the same
    # statements cannot establish a bounded compiler handoff.
    def matches(node, source):
        return ast.dump(node) == ast.dump(ast.parse(source).body[0])

    def rejects(stmt, condition):
        return (isinstance(stmt, ast.If) and not stmt.orelse and len(stmt.body) == 1
                and isinstance(stmt.body[0], ast.Raise)
                and ast.dump(stmt.test) == ast.dump(ast.parse(condition, mode="eval").body))

    if len(fn.body) < 7:
        return False
    read, limit, decoder, shape, files, nonempty = fn.body[:6]
    if not (isinstance(decoder, ast.Try) and not decoder.orelse and not decoder.finalbody
            and len(decoder.body) == 1 and assignment(decoder.body[0])
            and decoder.body[0].value is call and decoder.body[0].targets[0].id == "descriptor"
            and all(len(h.body) == 1 and isinstance(h.body[0], ast.Raise) for h in decoder.handlers)):
        return False
    return (matches(read, "raw = stream.read(MAX_DESCRIPTOR_BYTES + 1)")
            and rejects(limit, "len(raw) > MAX_DESCRIPTOR_BYTES")
            and rejects(shape, "not isinstance(descriptor, dict) or set(descriptor) != {'file'}")
            and matches(files, "files = descriptor['file']")
            and rejects(nonempty, "not isinstance(files, list) or not files")
            and matches(fn.body[-1], "return descriptor")
            and sum(isinstance(n, ast.Return) for n in ast.walk(fn)) == 1)


def descriptor_import(path, modules, approved, name):
    tree = modules[path]
    for stmt in tree.body:
        if not isinstance(stmt, ast.ImportFrom) or not stmt.module or stmt.level:
            continue
        sibling = path.parent / (stmt.module + ".py")
        for symbol in stmt.names:
            if symbol.name != name or symbol.asname or rebound(tree, name, original=symbol):
                continue
            readers = [fn for fn in approved.get(sibling, ()) if fn.name == name]
            return bool(readers and descriptor_sites(modules[sibling], readers))
    return False


def inventory_path(node, inventories):
    if not isinstance(node, ast.Call) or dotted(node.func) != "Path" or len(node.args) != 1 or node.keywords:
        return False
    template = node.args[0]
    if not isinstance(template, ast.JoinedStr):
        return False
    # A placeholder can supply one component, never a directory tree.
    parts = []
    for part in template.values:
        if isinstance(part, ast.FormattedValue):
            if not isinstance(part.value, ast.Name) or part.format_spec or part.conversion != -1:
                return False
            parts.append("*")
        elif "*" in constant(part):
            return False
        else:
            parts.append(constant(part))
    pattern = "".join(parts).removesuffix(".native-api.json").split("/")
    if not parts or not parts[-1].endswith(".native-api.json"):
        return False
    for filename in inventories:
        actual = filename.removesuffix(".native-api.json").split("/")
        if len(actual) == len(pattern) and all(p in ("*", a) for p, a in zip(pattern, actual)):
            return True
    return False


def inventory_items(entries):
    # Check cardinality before collapsing duplicate keys. Field order has no meaning.
    if len(entries) != 4:
        return None
    fields = dict(entries)
    if fields.keys() == {"version", "schema", "root", "items"} and ast.unparse(fields["version"]) == "1":
        return fields["items"]


def inventory_assignment(stmt, name):
    if not isinstance(stmt, ast.Assign) or len(stmt.targets) != 1:
        return None
    dest, data = stmt.targets[0], stmt.value
    if not isinstance(dest, ast.Subscript) or dotted(dest.value) != name or not isinstance(dest.slice, ast.Name):
        return None
    if not isinstance(data, ast.Call) or dotted(data.func) != "dict" or data.args:
        return None
    return dest if inventory_items([(k.arg, k.value) for k in data.keywords]) is not None else None


def inventory_builder(fn, inventories):
    # Only a fresh output map with a single versioned assignment may reach
    # the writer. The Rust verifier checks each reproduced inventory itself.
    first, last = fn.body[0], fn.body[-1]
    target = assignment(first)
    if not target or not isinstance(first.value, ast.Dict) or first.value.keys:
        return False
    if not isinstance(last, ast.Return) or dotted(last.value) != target.id or len(fn.args.args) != 1:
        return False
    loops = [n for n in fn.body if isinstance(n, ast.For)]
    if len(loops) != 1 or ast.unparse(loops[0].iter) != f"{fn.args.args[0].arg}['file']":
        return False
    loop = loops[0]
    dest = inventory_assignment(loop.body[-1], target.id)
    if not dest:
        return False
    paths = [n for n in loop.body if assignment(n) and assignment(n).id == dest.slice.id]
    if len(paths) != 1 or not inventory_path(paths[0].value, inventories):
        return False
    if rebound(fn, dest.slice.id, original=assignment(paths[0])):
        return False
    allowed = {target, last.value, dest.value}
    assertions = {f"require({dest.slice.id} not in {target.id})", f"require({target.id})"}
    for stmt in loop.body + fn.body:
        if isinstance(stmt, ast.Expr) and ast.unparse(stmt) in assertions:
            allowed.update(ast.walk(stmt))
    return not any((isinstance(n, ast.Name) and n.id == target.id and n not in allowed)
                   or (isinstance(n, ast.Return) and n is not last)
                   or isinstance(n, (ast.Yield, ast.YieldFrom)) for n in ast.walk(fn))


# Compare the complete write, including the value passed to dumps and the
# destination. Local variable names can vary without changing that flow.
WRITER = r"""
for destination, data in generate(reader(sys.stdin.buffer)).items():
    output = root / destination
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
"""


def writer_bindings(loop):
    if not isinstance(loop, ast.For):
        return {}
    template = ast.parse(WRITER).body[0]
    names = {"sys": "sys", "json": "json"}
    for expected, actual in zip(ast.walk(template), ast.walk(loop)):
        if isinstance(expected, ast.Name) and isinstance(actual, ast.Name):
            expected.id = names.setdefault(expected.id, actual.id)
    if len(set(names.values())) != len(names) or ast.dump(template) != ast.dump(loop):
        return {}
    return names


def consumer_list(call, tree, approved):
    if not (isinstance(call, ast.Call) and isinstance(call.func, ast.Name) and not call.keywords
            and len(call.args) == 1 and isinstance(call.args[0], ast.Name)):
        return False
    helpers = [n for n in tree.body if n in approved and n.name == call.func.id]
    if len(helpers) != 1 or rebound(tree, call.func.id, original=helpers[0]) or not only_return(helpers[0]):
        return False
    args = helpers[0].args
    if len(args.args) != 1 or args.vararg or args.kwarg or args.posonlyargs or args.kwonlyargs or args.defaults:
        return False
    records = helpers[0].body[-1].value
    if not isinstance(records, ast.List) or not 1 <= len(records.elts) <= 4096:
        return False
    for record in records.elts:
        if not isinstance(record, ast.Dict) or len(record.keys) != 4 or {
                constant(k) for k in record.keys} != {"source", "guard", "declaration", "probe"}:
            return False
        for value in record.values:
            if any(not isinstance(n, (ast.Name, ast.Load, ast.JoinedStr, ast.FormattedValue, ast.BinOp, ast.Add))
                   and not (isinstance(n, ast.Constant) and isinstance(n.value, str)) for n in ast.walk(value)):
                return False
    return True


def plugin_inventory(fn, output, inventories, tree, approved):
    if not output or not only_return(fn):
        return []
    name, call = output
    if sum(PurePosixPath(p).name == name for p in inventories) != 1:
        return []
    if not (isinstance(call, ast.Call) and dotted(call.func) == "json.dumps" and len(call.args) == 1
            and len(call.keywords) == 1 and call.keywords[0].arg == "indent"
            and ast.unparse(call.keywords[0].value) == "2" and isinstance(call.args[0], ast.Dict)):
        return []
    data = call.args[0]
    items = inventory_items([(constant(k), v) for k, v in zip(data.keys, data.values)])
    if isinstance(items, ast.Name):
        builds = [stmt for stmt in fn.body if assignment(stmt) and assignment(stmt).id == items.id]
        if (len(builds) != 1 or not isinstance(builds[0].value, ast.ListComp)
                or not isinstance(builds[0].value.elt, ast.Call)
                or rebound(fn, items.id, original=assignment(builds[0]))):
            return []
    elif not consumer_list(items, tree, approved):
        return []
    return [(call.func.end_lineno, call.func.end_col_offset - len("dumps"))]


def inventory_sites(path, modules, approved, inventories, entry, outputs):
    tree = modules[path]
    if any(p.stem in {"json", "pathlib"} or {"json", "pathlib"}.intersection(p.parts) for p in modules):
        return []
    templates = [site for fn in approved[path] for site in response_sites(fn, outputs.get(fn), inventories)]
    templates.extend(token_sites(tree, approved[path], outputs, inventories))
    if not clean_module(tree, "json"):
        return templates
    inventories = [p for p in inventories if p.endswith(".native-api.json")]
    if any(fn in outputs for fn in approved[path]):
        sites = [site for fn in approved[path] for output in outputs.get(fn) or ()
                 for site in plugin_inventory(fn, output, inventories, tree, approved[path])]
        return templates + sites + (list(option_assertions(tree, approved[path])) if sites else [])
    if not clean_module(tree, "sys") or not path_import(tree) or rebound(tree, "dict"):
        return []
    guards = [n for n in tree.body if entry(n)]
    if len(guards) != 1 or len(guards[0].body) != 1:
        return []
    loop = guards[0].body[0]
    names = writer_bindings(loop)
    if not names or names["root"] not in repository_root(path, tree, modules):
        return []
    builders = [fn for fn in approved[path] if fn.name == names["generate"]]
    if len(builders) != 1 or not descriptor_import(path, modules, approved, names["reader"]):
        return []
    if not inventory_builder(builders[0], inventories):
        return []
    return [(n.end_lineno, n.end_col_offset - len("dumps")) for n in ast.walk(loop.body[-1])
            if isinstance(n, ast.Attribute) and dotted(n) == "json.dumps"]
