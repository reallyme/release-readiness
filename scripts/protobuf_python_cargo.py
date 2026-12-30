# SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
#
# SPDX-License-Identifier: MIT OR Apache-2.0

"""Verify narrow local uses of Cargo inputs, configuration and cache fingerprints."""

import ast
import re

from protobuf_python_calls import function_body, module_nodes, rebound
from protobuf_python_commands import clean_module, dotted, statement_is, statements_in
from protobuf_python_probes import assignment, constant
from protobuf_python_tools import expression, only_use, reflective_access, site


def cargo_path(fn, call):
    # Cargo parses --config as TOML. A quoted build path is neither a
    # document nor an unqualified string returned to another caller.
    if not expression(call, "json.dumps(str(build_directory), ensure_ascii=False)"):
        return False
    for stmt in fn.body:
        target = assignment(stmt)
        if not target or not isinstance(stmt.value, ast.List):
            continue
        argv = stmt.value.elts
        if (len(argv) < 8 or constant(argv[0]) != "cargo" or constant(argv[2]) != "test"
                or not expression(argv[1], "f'+{toolchain}'")
                or not {"--locked", "--no-run"} <= {constant(arg) for arg in argv[3:-4]}
                or not expression(argv[-4], "'--target-dir'") or not expression(argv[-3], "str(build_directory)")
                or constant(argv[-2]) != "--config" or call not in ast.walk(argv[-1])
                or not expression(argv[-1], """f'build.build-dir={json.dumps(str(build_directory), ensure_ascii=False)}'""")):
            continue
        refs = [n for n in ast.walk(fn) if isinstance(n, ast.Name) and n.id == target.id and n is not target]
        runs = [c for c in function_body(fn) if isinstance(c, ast.Call) and dotted(c.func) == "subprocess.run"
                and len(c.args) == 1 and c.args[0] in refs and c.lineno > stmt.lineno
                and any(k.arg == "check" and expression(k.value, "True") for k in c.keywords)
                and not any(k.arg in (None, "shell", "executable") for k in c.keywords)]
        if len(runs) == 1 and not rebound(fn, target.id, original=target):
            refs.remove(runs[0].args[0])
            if not refs or len(refs) == 1 and any(isinstance(n, ast.Expr) and statement_is(
                    n, f"{target.id}.append('--offline')") and n.value.func.value is refs[0] for n in function_body(fn)):
                return True
    return False


def cache_profile(tree):
    for stmt in tree.body:
        if (assignment(stmt) and assignment(stmt).id == "PROFILE" and isinstance(stmt.value, ast.Dict)
                and all(constant(k) and isinstance(v, ast.Constant) and type(v.value) in (bool, int, str)
                        for k, v in zip(stmt.value.keys, stmt.value.values)) and stmt.value.keys
                and not rebound(tree, "PROFILE", original=assignment(stmt))):
            return True
    return False


def release_inputs(fn, call):
    # Only filenames plus source and compiler hashes make up the local cache
    # key. A new producer, including an alias, requires separate verification.
    value = call.args[0]
    fields = {assignment(n) for n in fn.body if statement_is(n, f"{value.id} = []")}
    if len(fields) != 1 or not statements_in(fn, [
            "workspace = tomllib.loads((ROOT / 'Cargo.toml').read_text())['workspace']",
            f"{value.id}.append(('compiler', hashlib.sha256(compiler).hexdigest()))"]):
        return False
    allowed = ("(relative,hashlib.sha256(path.read_bytes()).hexdigest())", "(relative,'deleted')",
               "(relative,hashlib.sha256(content).hexdigest())", "('compiler',hashlib.sha256(compiler).hexdigest())",
               "('build-target',os.environ.get('CARGO_BUILD_TARGET','host'))")
    builders = {n.func.value for n in function_body(fn) if isinstance(n, ast.Call)
                and dotted(n.func) == value.id + ".append" and not n.keywords and len(n.args) == 1
                and any(expression(n.args[0], text) for text in allowed)}
    return only_use(fn, value.id, fields.pop(), builders | {value})


def fingerprint(tree, fn, call, parents):
    # Digesting a release dependency graph does not publish its intermediate
    # bytes. Follow that expression through encoding and a single hash sink.
    if len(call.args) != 1 or not isinstance(call.args[0], ast.Name):
        return False
    if any(k.arg not in {"sort_keys", "separators"} or
           not expression(k.value, "True" if k.arg == "sort_keys" else "(',', ':')") for k in call.keywords):
        return False
    encoded = parents.get(parents.get(call))
    if (not isinstance(encoded, ast.Call) or not isinstance(encoded.func, ast.Attribute)
            or encoded.func.value is not call or encoded.func.attr != "encode" or encoded.keywords
            or encoded.args and (len(encoded.args) != 1 or constant(encoded.args[0]) != "ascii")):
        return False
    digest_input = encoded
    if isinstance(parents.get(encoded), ast.BinOp):
        digest_input = parents[encoded]
        if not expression(digest_input, "(root / 'Cargo.lock').read_bytes() + deps.encode() + probe_source.encode()"
                          " + target.encode() + json.dumps(PROFILE, sort_keys=True).encode()"):
            return False
    digest = parents.get(digest_input)
    if not (isinstance(digest, ast.Call) and dotted(digest.func) == "hashlib.sha256"
            and digest.args == [digest_input] and not digest.keywords):
        return False
    output = parents.get(parents.get(digest))
    if not (isinstance(output, ast.Call) and isinstance(output.func, ast.Attribute) and output.func.attr == "hexdigest"
            and not output.args and not output.keywords):
        return False
    if digest_input is not encoded:
        target = assignment(parents[output])
        return (target and target.id == "cache_key" and cache_profile(tree)
                and statements_in(fn, ["cache = root / 'target/release-stack' / cache_key"]))
    if not isinstance(parents[output], ast.Return) or fn.body[-1] is not parents[output]:
        return False
    value = call.args[0].id
    if len(fn.body) >= 2 and statement_is(fn.body[-2],
            f"{value} = {{'packages': registry, 'resolve': sorted(nodes), 'build_context': build_context}}"):
        return statements_in(fn, ["packages = metadata['packages']", "resolve = metadata.get('resolve')"])
    return release_inputs(fn, call)


def temporary_deps(block, parents):
    # Trace the generated text until it reaches the private manifest, a cache
    # fingerprint, or the runtime probe's corresponding private workspace.
    outer = parents[block]
    if not isinstance(outer, ast.FunctionDef):
        return False
    origins = [assignment(s) for s in block.body if statement_is(s, "directory = Path(temporary)")]
    if len(origins) != 1 or rebound(outer, "directory", original=origins[0]):
        return False
    contents = set(ast.walk(block))
    for use in ast.walk(outer):
        if not isinstance(use, ast.Name) or use.id != "deps":
            continue
        if use not in contents:
            return False
        sink = parents[use]
        if not isinstance(use.ctx, ast.Load):
            if not statement_is(sink, "deps = dependencies(selected, hpke)"):
                return False
        elif expression(parents.get(sink), "deps.encode()"):
            cache = parents[sink]
            while isinstance(parents.get(cache), ast.BinOp):
                cache = parents[cache]
            if not (isinstance(parents.get(cache), ast.Call) and dotted(parents[cache].func) == "hashlib.sha256"):
                return False
        elif not (expression(sink, "probe_manifest(deps)") or
                  expression(sink, "runtime_check(directory, source, target, fields, deps, production, selected)")):
            return False
    return True


def private_manifest(fn):
    if not (len(fn.body) == 2 and isinstance(fn.body[-1], ast.Return) and not fn.decorator_list):
        return False
    value = fn.body[-1].value
    terms = []
    while isinstance(value, ast.BinOp) and isinstance(value.op, ast.Add):
        terms.append(value.right)
        value = value.left
    header = constant(value)
    return (len(terms) == 4 and constant(terms[0]) == "\n" and dotted(terms[1]) == "profile"
            and constant(terms[2]) == "[profile.release]\n" and dotted(terms[3]) == "deps"
            and header.startswith("[package]\n") and header.endswith("[dependencies]\n")
            and "\npublish=false\n[workspace]\n" in header)


def manifest_sinks(tree, block):
    for stmt in block.body:
        if statement_is(stmt, "(directory / 'Cargo.toml').write_text(probe_manifest(deps))"):
            yield stmt.value.args[0].func
    for fn in tree.body:
        if (not isinstance(fn, ast.FunctionDef) or fn.name != "runtime_check" or fn.decorator_list
                or not statements_in(fn, ["runtime = directory / 'runtime'"])):
            continue
        calls = {n.func for n in ast.walk(block) if isinstance(n, ast.Call) and
                 expression(n, "runtime_check(directory, source, target, fields, deps, production, selected)")}
        if len(calls) != 1 or not only_use(tree, fn.name, fn, calls):
            continue
        for stmt in fn.body:
            if statement_is(stmt, "(runtime / 'Cargo.toml').write_text(probe_manifest(deps))"):
                yield stmt.value.args[0].func


def manifest_quotes(tree, fn, call, parents):
    # A manifest written in an ephemeral unpublished workspace can use
    # JSON-compatible TOML scalars. Require an exclusive manifest sink.
    if len(call.args) != 1 or call.keywords or not isinstance(call.args[0], ast.Name):
        return False
    field = parents[call]
    if not isinstance(field, ast.FormattedValue):
        return False
    text = parents[field]
    if not isinstance(text, ast.JoinedStr):
        return False
    required = {
        "name": """f'{alias}={{package={json.dumps(name)},version="={package["version"]}",default-features=false,features={json.dumps(features)}}}'""",
        "value": 'f"{key}={json.dumps(value)}"',
    }
    if not expression(text, required.get("name" if call.args[0].id == "features" else call.args[0].id, "None")):
        return False
    if call.args[0].id == "value":
        if (fn.name != "probe_manifest" or not cache_profile(tree)
                or not statement_is(fn.body[0],
                    r"""profile = "\n".join(f"{key}={json.dumps(value)}" for key, value in PROFILE.items())""")):
            return False
    else:
        append = parents[text]
        loop = parents.get(parents.get(append))
        if (fn.name != "dependencies" or not isinstance(append, ast.Call)
                or dotted(append.func) != "result.append" or append.args != [text] or append.keywords
                or not isinstance(loop, ast.For) or len(loop.body) != 2
                or not statement_is(loop.body[0], "package, features = selected[name]")
                or not statement_is(fn.body[-1], r"""return "\n".join(result) + "\n" """)):
            return False
        origin = [assignment(n) for n in fn.body if statement_is(n, "result = []")]
        output = fn.body[-1].value.left.args[0]
        if len(origin) != 1 or not only_use(fn, "result", origin[0], {output, append.func.value}):
            return False
    # The two producers are private, but a new use of either helper could
    # expose their output. Verify the complete dependency-to-manifest edge.
    for block in module_nodes(tree):
        if not isinstance(block, ast.With) or not any(
                isinstance(i.context_expr, ast.Call) and dotted(i.context_expr.func) == "tempfile.TemporaryDirectory"
                and dotted(i.optional_vars) == "temporary" for i in block.items):
            continue
        expected = ("directory = Path(temporary)", "deps = dependencies(selected, hpke)",
                    "(directory / 'Cargo.toml').write_text(probe_manifest(deps))")
        if not temporary_deps(block, parents) or not all(
                any(statement_is(s, wanted) for s in block.body) for wanted in expected):
            continue
        producers = {n.name: n for n in tree.body if isinstance(n, ast.FunctionDef)
                     and n.name in {"dependencies", "probe_manifest"}}
        if fn not in producers.values() or len(producers) != 2:
            continue
        dependency = producers["dependencies"]
        call_sites = {s.value.func for s in block.body if statement_is(s, expected[1])}
        if len(call_sites) != 1 or not only_use(tree, dependency.name, dependency, call_sites):
            continue
        manifest = producers["probe_manifest"]
        sinks = set(manifest_sinks(tree, block))
        if not sinks or not only_use(tree, manifest.name, manifest, sinks) or not private_manifest(manifest):
            continue
        return True
    return False


def cargo_spool(tree, call, parents):
    if not (len(call.args) == 1 and isinstance(call.args[0], ast.Name) and not call.keywords
            and clean_module(tree, "subprocess") and clean_module(tree, "tempfile")):
        return False
    output = call.args[0].id
    block = parents[call]
    while block in parents and not isinstance(block, ast.With):
        block = parents[block]
    if not isinstance(block, ast.With) or not any(
            dotted(item.optional_vars) == output and expression(item.context_expr, "tempfile.TemporaryFile()")
            for item in block.items):
        return False
    stream = next(item.optional_vars for item in block.items if dotted(item.optional_vars) == output)
    for stmt in block.body:
        if not isinstance(stmt, (ast.Expr, ast.Assign)) or not isinstance(stmt.value, ast.Call):
            continue
        run = stmt.value
        if (dotted(run.func) != "subprocess.run" or len(run.args) != 1 or not isinstance(run.args[0], ast.List)
                or any(k.arg in (None, "executable", "shell") for k in run.keywords)):
            continue
        args = [constant(a) for a in run.args[0].elts]
        if (args[:2] != ["cargo", "metadata"] and not (len(args) > 2 and args[0] == "cargo"
                and re.fullmatch(r"\+[0-9]+\.[0-9]+\.[0-9]+", args[1]) and args[2] == "metadata")):
            continue
        stdout = [k.value for k in run.keywords if k.arg == "stdout" and dotted(k.value) == output]
        rewind = [s for s in block.body if run.lineno < s.lineno < call.lineno and statement_is(s, f"{output}.seek(0)")]
        if len(stdout) == 1 and len(rewind) == 1 and "--locked" in args and "--format-version" in args:
            return only_use(block, output, stream, {stdout[0], rewind[0].value.func.value, call.args[0]})
    return False


def matches_body(fn, source):
    statements = fn.body[1:] if ast.get_docstring(fn) is not None else fn.body
    return [ast.dump(n) for n in statements] == [ast.dump(n) for n in ast.parse(source).body]


def input_guards(tree, functions):
    # A launcher cannot replace either JSON hook or loosen the byte cap.
    for name, limit in (("MAX_METADATA_BYTES", "32 * 1024 * 1024"), ("MAX_PROVENANCE_BYTES", "16 * 1024")):
        bindings = [assignment(n) for n in tree.body if statement_is(n, f"{name} = {limit}")]
        if len(bindings) != 1 or rebound(tree, name, original=bindings[0]):
            return False
    if any(rebound(tree, name) for name in ("len", "dict", "isinstance", "float")):
        return False
    return (matches_body(functions["bounded_bytes"], """
raw = source.read(limit + 1)
if len(raw) > limit:
    raise CargoInputError
return raw""")
            and matches_body(functions["_members"], """
result = {}
for name, value in pairs:
    if name in result:
        raise CargoInputError
    result[name] = value
return result""")
            and matches_body(functions["_finite"], """
value = float(token)
if not math.isfinite(value):
    raise CargoInputError
return value"""))


def cargo_sources(path, modules, internal):
    # Account for every reference to the decoder and both public helpers.
    # A second consumer, alias, or different source loses this proof.
    tree = modules[path]
    functions = {n.name: n for n in tree.body if isinstance(n, ast.FunctionDef) and not n.decorator_list}
    required = {"cargo_metadata", "published_revision", "_record", "bounded_bytes", "_members", "_finite"}
    if not required <= functions.keys() or not clean_module(tree, "math"):
        return
    if any(rebound(tree, name, original=functions[name]) for name in required):
        return
    decoder = functions["_record"]
    if not (decoder.lineno in internal[path] and len(decoder.body) == 3 and isinstance(decoder.body[0], ast.Try)
            and len(decoder.body[0].body) == 2 and statement_is(decoder.body[0].body[0],
                "text = bounded_bytes(source, limit).decode('utf-8')")
            and statement_is(decoder.body[0].body[1],
                "record = json.loads(text, object_pairs_hook=_members, parse_constant=_finite, parse_float=_finite)")
            and statement_is(decoder.body[1], "if not isinstance(record, dict): raise CargoInputError")
            and statement_is(decoder.body[2], "return record")):
        return
    metadata, revision = functions["cargo_metadata"], functions["published_revision"]
    if not (statement_is(metadata.body[0], "record = _record(source, MAX_METADATA_BYTES)")
            and statement_is(revision.body[0], "git = _record(source, MAX_PROVENANCE_BYTES).get('git')")
            and only_use(tree, decoder.name, decoder, {metadata.body[0].value.func, revision.body[0].value.func.value.func})
            and input_guards(tree, functions) and not decoder.body[0].orelse and not decoder.body[0].finalbody
            and all(len(h.body) == 1 and isinstance(h.body[0], ast.Raise) for h in decoder.body[0].handlers)
            and all(only_use(tree, fn.name, fn, set()) for fn in (metadata, revision))):
        return
    found = set()
    for peer in internal:
        other = modules[peer]
        imports = [a for n in module_nodes(other) if isinstance(n, ast.ImportFrom) and n.module == path.stem
                   for a in n.names if a.name in required]
        if any(isinstance(n, ast.Import) and any(a.name == path.stem for a in n.names) for n in other.body):
            return
        if peer == path or not imports:
            continue
        if peer.parent != path.parent or any(a.asname or a.name.startswith("_") for a in imports):
            return
        parents = {kid: n for n in module_nodes(other) for kid in ast.iter_child_nodes(n)}
        for alias in imports:
            name = alias.name
            if name == "bounded_bytes":
                continue
            calls = [c for c in module_nodes(other) if isinstance(c, ast.Call) and dotted(c.func) == name]
            if not calls or not only_use(other, name, alias, {c.func for c in calls}):
                return
            for call in calls:
                if name == "cargo_metadata" and not cargo_spool(other, call, parents):
                    return
                if name == "published_revision" and not (statement_is(parents[parents[call]],
                        "with provenance.open('rb') as source:\n    revision = published_revision(source)")
                        and statements_in(other, ["provenance = Path(package['manifest_path']).parent / '.cargo_vcs_info.json'"])):
                    return
                found.add(name)
    if found == {"cargo_metadata", "published_revision"}:
        yield site(decoder.body[0].body[1].value)


def reader_path(path, tree, users, source):
    """Accept a path quote only in the two statements inside the verified launcher."""
    if (path.as_posix() != "scripts/conformance/run_mdoc_reader_tests.py" or users["*"]
            or users[path.stem] or not clean_module(tree, "json")):
        return []
    functions = [node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name == "prepare_test"]
    if len(functions) != 1 or len(functions[0].body) < 3:
        return []
    assign, write, following = functions[0].body[:3]
    # The start and end delimiters of the variable region must be actual
    # statements. Strings, comments and trailing code cannot move either edge.
    start = source.find("    patches = identity")
    end = source.find("    crate = identity")
    if (start < 0 or end <= start or source[start - 1] != "\n" or source[end - 1] != "\n"
            or (assign.lineno, assign.col_offset) != (source.count("\n", 0, start) + 1, 4)
            or (following.lineno, following.col_offset) != (source.count("\n", 0, end) + 1, 4)
            or not statement_is(assign, 'patches = identity / "reader-patches.toml"')
            or not statement_is(following, 'crate = identity / "crates/mdoc"')):
        return []
    # AST equality covers every formatted expression, conversion flag and
    # format specifier, as well as the map iterator and the only write sink.
    if not statement_is(write, r'''patches.write_text(
        "[patch.crates-io]\n" + "".join(
            f"{package} = {{ path = {json.dumps(str(reader / 'crates' / crate))} }}\n"
            for package, crate in READER_PATCHES.items()
        ), encoding="utf-8")'''):
        return []
    calls = [n for n in ast.walk(write) if isinstance(n, ast.Call) and dotted(n.func) == "json.dumps"]
    uses = [n for n in module_nodes(tree) if isinstance(n, ast.Name) and n.id == "json"]
    if len(calls) != 1 or uses != [calls[0].func.value]:
        return []
    return [site(calls[0])]


def checked_child(statement):
    if not (isinstance(statement, ast.Expr) and isinstance(statement.value, ast.Call)):
        return None
    call = statement.value
    if (dotted(call.func) != "subprocess.run" or len(call.args) != 1 or not isinstance(call.args[0], ast.List)
            or not all(k.arg in {"cwd", "env", "check"} for k in call.keywords)
            or len(call.keywords) != len({k.arg for k in call.keywords})):
        return None
    options = {k.arg: k.value for k in call.keywords}
    if not expression(options.get("check"), "True") or not isinstance(options.get("cwd"), ast.Name):
        return None
    return call.args[0].elts, options["cwd"].id


def cargo_runner(main):
    if len(main.body) < 2 or not statement_is(main.body[-1], "return 0"):
        return False
    block = main.body[-2]
    if not (isinstance(block, ast.With) and len(block.items) == 1 and len(block.body) >= 3):
        return False
    owner = block.items[0]
    context = owner.context_expr
    if (not isinstance(context, ast.Call) or dotted(context.func) != "tempfile.TemporaryDirectory"
            or context.args or len(context.keywords) != 1 or context.keywords[0].arg != "prefix"
            or not constant(context.keywords[0].value) or not isinstance(owner.optional_vars, ast.Name)):
        return False
    if not statement_is(block.body[0], f"stage = Path({owner.optional_vars.id})"):
        return False
    if rebound(main, "stage", original=assignment(block.body[0])) or rebound(
            main, owner.optional_vars.id, original=owner.optional_vars):
        return False
    runs = [run for statement in block.body if (run := checked_child(statement))]
    if len(runs) < 2 or not checked_child(block.body[-1]):
        return False
    update, root = runs[0]
    last, target = runs[-1]
    if (root != target or len(update) < 4 or constant(update[1]) != "update"
            or [constant(arg) for arg in update[-2:]] != ["--offline", "--workspace"]):
        return False
    if root != "stage":
        first = block.body[1]
        if not statement_is(first, f"{root} = stage / 'identity'") or rebound(main, root, original=assignment(first)):
            return False
    if constant(update[0]) == "cargo":
        return [constant(arg) for arg in last[:2]] == ["cargo", "test"]
    # A wrapper can run a specific test executable returned by the build.
    return (isinstance(update[0], ast.Starred) and dotted(update[0].value) == "cargo"
            and any(statement_is(n, 'cargo = ["cargo"]') for n in main.body)
            and any(statement_is(n, 'tests = compile_tests(stage, cargo, env)') for n in block.body)
            and bool(last) and expression(last[0], "str(tests)"))


def temporary_runners(modules, roots, users, local):
    # Only declarations reached through direct calls in a closed CLI graph.
    # Data definitions and uses of JSON inside these functions remain subject
    # to their own checks, including Cargo's machine-readable diagnostics.
    result = {}
    required = {"argparse", "sys", "subprocess", "tempfile"}
    if users["*"] or any((required | {"pathlib"}).intersection((*p.parts, p.stem)) for p in modules):
        return result
    for path in roots:
        tree = modules[path]
        if (path.parent.parts != ("scripts", "conformance") or users[path.stem] or not local.get(path)
                or reflective_access(tree) or not all(clean_module(tree, name) for name in required)
                or any(p / "__init__.py" in modules for p in path.parents)):
            continue
        paths = [a for n in tree.body if isinstance(n, ast.ImportFrom) and n.module == "pathlib" and not n.level
                 for a in n.names if a.name == "Path" and not a.asname]
        if len(paths) != 1 or rebound(tree, "Path", original=paths[0]) or tree.body[-1] not in roots[path]:
            continue
        functions = [n for n in tree.body if isinstance(n, ast.FunctionDef)]
        main = [fn for fn in functions if fn.name == "main"]
        if len(main) != 1 or not cargo_runner(main[0]) or main[0].lineno not in local[path]:
            continue
        calls = {n.func for fn in [tree.body[-1], *functions] for n in function_body(fn) if isinstance(n, ast.Call)}
        lines = set()
        for fn in functions:
            if fn.decorator_list or fn.lineno not in local[path] or rebound(tree, fn.name, original=fn):
                break
            reads = {n for n in module_nodes(tree) if isinstance(n, ast.Name) and n.id == fn.name}
            if not reads or not reads <= calls:
                break
            lines.add(fn.lineno)
        if len(lines) == len(functions):
            result[path] = lines
    return result
