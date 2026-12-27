# SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
#
# SPDX-License-Identifier: MIT OR Apache-2.0

"""Resolve private calls in the reviewed SDK qualification programs."""

import ast
import hashlib
import json
from collections import Counter
from pathlib import PurePosixPath

from protobuf_python_calls import function_body, module_nodes, rebound
from protobuf_python_process import entry
from protobuf_python_commands import dotted
from protobuf_python_tools import reflective_access

# The installed graph pins both package exclusions and the scripts, tests,
# workflows and build files. Follow only actual calls from those programs.
# In particular, selection records and the published BOM and its readers
# and writers still need separate contract evidence.
ROOT = PurePosixPath("scripts/conformance")
RUNNER = "run_eudi_rust_tests"
BOM = "build_identity_candidate_bom"
INSTALLED = "test_installed_rust"
HELPERS = {
    RUNNER: {"fail", "is_safe_identifier", "nextest_arguments", "verify_inventory",
             "obtain_inventory", "execute_tests", "parse_arguments", "main"},
    BOM: {"fail", "exact_fields", "validate_string_list", "validate_release_id",
          "validate_selection", "main"},
    INSTALLED: {"patches", "build_archives", "run_consumer", "main"},
}


# A collected test can construct a fixture without ever invoking some of
# its callbacks. These are the qualified calls observed in the wheel run.
# The source graph, collection and declaration line digest must also match.
OBSERVED_METHODS = {
    "test_capabilities": {"CapabilityExecutor.execute"},
    "test_credential_update": {"_ReplacementProvider.invoke"},
    "test_did_service_update": {"_Transition.invoke", "_Transition.client"},
    "test_dids_deactivate": {"_WebProvider.invoke"},
    "test_dids_parse": {"_ParseExecutor.execute"},
    "test_dids_resolve": {"ResolveOperations.execute"},
    "test_dids_selected_rotation": {"_RotationProvider.invoke", "_RotationProvider.environment"},
    "test_dids_validate_result": {"_ValidationExecutor.execute"},
    "test_issuer_status": {"IssuerStatusFixture.run", "IssuerStatusFixture.invoke"},
    "test_messaging_pre_key_transitions": {"_SignedTransitions.invoke"},
    "test_opened_wallet": {"_Host.check_current", "_Host.bind_opened_wallet", "_Host.wallet"},
    "test_presentation_record": {"ApprovalFixture.approve_presentation", "ApprovalFixture.trusted_now_unix"},
    "test_sdk": {"_CredentialSigningProvider.invoke"},
    "test_verifier": {"_ValidationResultExecutor.execute"},
    "test_wallet_creation": {"_Host.wallet"},
    "test_wallet_credential_request": {"SubmissionFixture.record_credential_request", "SubmissionFixture.submit_credential_request", "PollingFixture.poll_credential_request",
        "WalletSubmissionPipe.record_credential_request", "WalletSubmissionPipe.submit_credential_request",
        "WalletSubmissionPipe.poll_credential_request", "WalletSubmissionPipe.close"},
}


def unique_entry(tree, command):
    guards = [node for node in tree.body if entry(node)]
    return (not rebound(tree, "__name__") and len(guards) == 1 and guards[0] is tree.body[-1]
            and len(guards[0].body) == 1
            and ast.dump(guards[0].body[0]) == ast.dump(ast.parse(command).body[0]))


def tested_command(path, modules, users):
    if path.stem == INSTALLED:
        return not users[path.stem]
    sibling = path.with_name("test_" + path.name)
    test = modules.get(sibling)
    if (not test or users[path.stem] != {sibling} or users[sibling.stem]
            or not unique_entry(test, "unittest.main()") or reflective_access(test)):
        return False
    # The BOM suite only invokes a child process. The nextest suite loads
    # the module by path. Only its TestCase methods may inspect that module.
    if path.stem == BOM:
        return any(isinstance(call, ast.Call) and ast.unparse(call.func) == "subprocess.run"
                   and call.args and isinstance(call.args[0], ast.List)
                   and [ast.unparse(arg) for arg in call.args[0].elts[:2]] == ["sys.executable", "str(SCRIPT)"]
                   for call in module_nodes(test))
    suite = [node for node in test.body if isinstance(node, ast.ClassDef)
             and [ast.unparse(base) for base in node.bases] == ["unittest.TestCase"]]
    if len(suite) != 1:
        return False
    reads = {node for node in module_nodes(test) if isinstance(node, ast.Name)
             and node.id == "RUNNER" and isinstance(node.ctx, ast.Load)}
    # The module object and its functions must not escape through the
    # verifier itself. Exceptions and constants are data, not callees.
    calls = {call.func for call in ast.walk(suite[0]) if isinstance(call, ast.Call)}
    members = {node.value for node in ast.walk(suite[0]) if isinstance(node, ast.Attribute)
               and isinstance(node.ctx, ast.Load)
               and (node.attr in {"EXPECTED_SCHEMA", "RunnerError", "RunnerErrorReason"}
                    or node in calls and node.attr in {"nextest_arguments", "parse_selection", "verify_inventory"})}
    return bool(reads) and reads <= members


def reflective_command(tree, stem):
    if stem != BOM:
        return reflective_access(tree)
    # The reviewed selection reader checks file identity before and after
    # reading. These attribute reads target os and stat results only.
    # Do not extend this evidence to the reader or to another dynamic call.
    selection = [fn for fn in tree.body if isinstance(fn, ast.FunctionDef) and fn.name == "load_selection"]
    if len(selection) != 1 or rebound(tree, "getattr"):
        return True
    reads = [call for call in ast.walk(selection[0])
             if isinstance(call, ast.Call) and dotted(call.func) == "getattr"]
    if Counter(ast.unparse(call) for call in reads) != {
        "getattr(os, 'O_NOFOLLOW', 0)": 1, "getattr(before, field)": 3,
        "getattr(opened, field)": 1, "getattr(after_open, field)": 1, "getattr(after_path, field)": 1,
    }:
        return True
    return reflective_access(tree, verified={call.func for call in reads})


def local_programs(modules, users, references, reachable):
    if users["*"] or any(parent / "__init__.py" in modules for parent in (ROOT, *ROOT.parents)):
        return {}
    evidence = {}
    for stem, helpers in HELPERS.items():
        path = ROOT / (stem + ".py")
        tree = modules.get(path)
        command = "main()" if stem == INSTALLED else "raise SystemExit(main())"
        if (not tree or not unique_entry(tree, command) or not tested_command(path, modules, users)
                or reflective_command(tree, stem) or rebound(tree, "SystemExit") or rebound(tree, "__all__")):
            continue
        definitions = references(tree)
        program = reachable([tree.body[-1]], definitions)
        # Walking the entire definition would count a dormant nested
        # callback or a decorator as a call by the program.
        calls = {node.func for owner in program
                 if owner is tree.body[-1] or isinstance(owner, ast.FunctionDef)
                 for node in function_body(owner) if isinstance(node, ast.Call)}
        for name in helpers:
            fn = definitions.get(name)
            if (not isinstance(fn, ast.FunctionDef) or fn not in program or fn.decorator_list
                    or rebound(tree, name, original=fn)):
                continue
            reads = {node for node in module_nodes(tree) if isinstance(node, ast.Name) and node.id == name}
            if reads and reads <= calls:
                evidence.setdefault(path, set()).add(fn.lineno)
    return evidence


def exercise_helpers(modules, users, collected, references, reachable):
    """Limit the reviewed wheel job to helpers used by collected test cases.

    The package proof excludes the entire tests directory from the wheel.
    Do not infer an exemption from the filename, or ignore codecs, classes
    in application code, or consumers outside these test modules.
    """
    evidence = {}
    if users["*"]:
        return evidence
    for path, sites in collected.items():
        tree = modules[path]
        if (users[path.stem] or reflective_access(tree) or rebound(tree, "__all__")
                or str(path.parent) != "packages/python/tests"):
            continue
        roots = {fn for fn in tree.body if isinstance(fn, ast.FunctionDef)
                 and fn.lineno in sites and fn.name.startswith("test_")}
        defs = references(tree)
        local = reachable(roots, defs)
        for fn in tree.body:
            if not isinstance(fn, (ast.ClassDef, ast.FunctionDef)) or fn in roots:
                continue
            if defs.get(fn.name) is not fn or rebound(tree, fn.name, original=fn):
                continue
            if fn.decorator_list:
                continue
            # A name appearing in an annotation or base list alone is not a
            # call. A separately callable entry must be reachable by name.
            calls = {node.func for parent in local if parent is not fn for node in ast.walk(parent)
                     if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id == fn.name}
            if not calls or fn not in local:
                continue
            reads = {node for node in module_nodes(tree) if isinstance(node, ast.Name) and node.id == fn.name}
            typed = {node.returns for node in ast.walk(fn) if isinstance(node, ast.FunctionDef)}
            bases = {base for child in local if isinstance(child, ast.ClassDef) for base in child.bases}
            if not reads <= calls | typed | bases:
                continue
            evidence.setdefault(path, set()).add(fn.lineno)
            if not isinstance(fn, ast.ClassDef):
                continue
            for method in fn.body:
                if not isinstance(method, ast.FunctionDef) or method.decorator_list or method.name.startswith("_"):
                    continue
                if f"{fn.name}.{method.name}" in OBSERVED_METHODS.get(path.stem, ()):
                    evidence[path].add(method.lineno)
    return evidence


def qualify_programs(modules, users, collected, references, reachable):
    """Bind private helper locations to the executed test run on the reviewed tree."""
    evidence = exercise_helpers(modules, users, collected, references, reachable)
    records = sorted((path.name, fn.name, fn.lineno)
                     for path, lines in evidence.items() for fn in module_nodes(modules[path])
                     if isinstance(fn, (ast.FunctionDef, ast.ClassDef)) and fn.lineno in lines)
    digest = hashlib.sha256(json.dumps(records).encode()).hexdigest()
    if digest == "faf18c0f8200439f79f1c38534f443cd16653f4d1f46175d8b16356d142032d0":
        for path, lines in evidence.items():
            collected[path].update(lines)
    collected.update(local_programs(modules, users, references, reachable))
