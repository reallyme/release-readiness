#!/usr/bin/env python3
# SPDX-FileCopyrightText: 2026 ReallyMe Technologies Limited
#
# SPDX-License-Identifier: MIT OR Apache-2.0

"""Read dependency metadata from staged release files without extracting archives."""

import json
import os
from pathlib import Path, PurePosixPath
import re
import sys
import tarfile
import tomllib
import xml.etree.ElementTree as xml
import zipfile

MAX_FILES = 100_000
MAX_METADATA_BYTES = 4 * 1024 * 1024
MAX_METADATA_TOTAL = 16 * 1024 * 1024
MAX_ARCHIVE_BYTES = 1024 * 1024 * 1024
MAVEN_NS = "{http://maven.apache.org/POM/4.0.0}"


class InvalidMetadata(Exception):
    """Malformed or incomplete staged package metadata."""


def unique_json(pairs):
    result = {}
    for name, value in pairs:
        if name in result:
            raise InvalidMetadata()
        result[name] = value
    return result


def read_json(text):
    return json.loads(text, object_pairs_hook=unique_json)


def read_pom(text):
    # ElementTree does not fetch external entities. Reject DTDs as well so
    # internal expansion cannot change the coordinates or dependency ranges.
    if re.search(r"<!\s*(?:DOCTYPE|ENTITY)\b", text, re.IGNORECASE):
        raise InvalidMetadata()
    root = xml.fromstring(text)
    namespace = MAVEN_NS if root.tag == MAVEN_NS + "project" else ""
    if root.tag != namespace + "project" or any(
        element.tag.rpartition("}")[0] != namespace.rstrip("}") for element in root.iter()
    ):
        raise InvalidMetadata()

    def child(node, name):
        values = node.findall(namespace + name)
        if len(values) > 1:
            raise InvalidMetadata()
        return values[0] if values else None

    def value(node, name):
        element = child(node, name)
        if element is None:
            return None
        if len(element):
            raise InvalidMetadata()
        return (element.text or "").strip()

    def dependencies(node, section):
        block = child(node, "dependencies") if node is not None else None
        if block is None:
            return
        for item in block:
            if item.tag != namespace + "dependency":
                raise InvalidMetadata()
            scope = value(item, "scope")
            if scope == "test":
                continue
            if scope == "system" or child(item, "systemPath") is not None:
                raise InvalidMetadata()
            yield {
                "section": section,
                "group": value(item, "groupId"),
                "name": value(item, "artifactId"),
                "version": value(item, "version"),
            }

    if child(root, "profiles") is not None:
        # Profiles can change the dependency graph on a consumer's host.
        # A single effective graph cannot substantiate the published profile.
        raise InvalidMetadata()
    parent = child(root, "parent")
    return {
        "group": value(root, "groupId") or (value(parent, "groupId") if parent is not None else None),
        "name": value(root, "artifactId"),
        "version": value(root, "version") or (value(parent, "version") if parent is not None else None),
        "parent": None if parent is None else {key: value(parent, key) for key in ("groupId", "artifactId", "version")},
        "moduleMarker": "published-with-gradle-metadata" in text,
        "dependencies": [
            *dependencies(root, "dependencies"),
            *dependencies(child(root, "dependencyManagement"), "dependencyManagement"),
        ],
    }


def read_archive(path, ecosystem):
    metadata_name = "Cargo.toml" if ecosystem == "crates" else "package.json"
    metadata = None
    seen = set()
    root = None
    nested = []
    native = False
    uncompressed = 0
    metadata_bytes = 0
    with tarfile.open(path, "r|gz") as archive:
        for item in archive:
            name = item.name.removeprefix("./").rstrip("/")
            parts = name.split("/")
            if (len(seen) >= MAX_FILES or any(part in ("", ".", "..") for part in parts)
                    or "\\" in name or name in seen or not (item.isdir() or item.isfile())):
                raise InvalidMetadata()
            seen.add(name)
            root = root or parts[0]
            if parts[0] != root or (ecosystem == "npm" and root != "package"):
                raise InvalidMetadata()
            uncompressed += item.size
            if uncompressed > MAX_ARCHIVE_BYTES:
                raise InvalidMetadata()
            if ecosystem == "npm":
                if len(parts) >= 2 and (parts[1] == "node_modules" or parts[1:] == ["npm-shrinkwrap.json"]):
                    # These entries change the shipped graph independently of package.json.
                    raise InvalidMetadata()
                native |= PurePosixPath(name).suffix.lower() in {".wasm", ".node", ".so", ".dll", ".dylib"}
            if parts[-1] != metadata_name or (ecosystem == "crates" and len(parts) != 2):
                continue
            metadata_bytes += item.size
            if not item.isfile() or item.size > MAX_METADATA_BYTES or metadata_bytes > MAX_METADATA_TOTAL:
                raise InvalidMetadata()
            stream = archive.extractfile(item)
            if stream is None:
                raise InvalidMetadata()
            with stream:
                data = stream.read(item.size + 1)
            if len(data) != item.size:
                raise InvalidMetadata()
            source = data.decode("utf-8")
            document = tomllib.loads(source) if ecosystem == "crates" else read_json(source)
            if len(parts) == 2:
                metadata = document
            else:
                nested.append({"path": "/".join(parts[1:]), "metadata": document})
    if metadata is None:
        raise InvalidMetadata()
    return {"kind": ecosystem, "metadata": metadata, "native": native, "nested": nested}


def staged_files(inputs):
    checkout = Path.cwd()
    roots = [(checkout, checkout, Path())]
    if os.environ.get("GITHUB_ACTIONS") == "true" and os.environ.get("RUNNER_TEMP"):
        temporary = Path(os.environ["RUNNER_TEMP"])
        if not temporary.is_absolute() or not temporary.is_dir():
            raise InvalidMetadata()
        # The hosted runner supplies this staging root. Canonicalize the root
        # itself, then reject symlinks below it as we do in the checkout.
        canonical = temporary.resolve(strict=True)
        roots.extend([(temporary, canonical, Path("runner-temp")), (canonical, canonical, Path("runner-temp"))])
    for source in inputs:
        path = Path(source).absolute()
        for logical, physical, prefix in roots:
            if path.is_relative_to(logical):
                relative = path.relative_to(logical)
                break
        else:
            raise InvalidMetadata()
        path = physical / relative
        if ".." in relative.parts or path.resolve(strict=True) != path:
            raise InvalidMetadata()
        if path.is_file():
            yield path, prefix / relative
            continue
        if not path.is_dir():
            raise InvalidMetadata()

        def unreadable(_error):
            raise InvalidMetadata()

        for directory, directories, files in os.walk(path, onerror=unreadable):
            if any((Path(directory) / name).is_symlink() for name in directories):
                raise InvalidMetadata()
            for name in files:
                item = Path(directory) / name
                if item.is_symlink() or not item.is_file():
                    raise InvalidMetadata()
                yield item, prefix / item.relative_to(physical)


def inventory(ecosystem, inputs):
    suffixes = {"crates": {".crate"}, "npm": {".tgz"}, "maven": {".pom", ".module"}}
    if ecosystem not in suffixes or not inputs:
        raise InvalidMetadata()
    artifacts = []
    visited = set()
    total = 0
    native = False
    for path, logical_path in staged_files(inputs):
        if path in visited:
            continue
        visited.add(path)
        if len(visited) > MAX_FILES:
            raise InvalidMetadata()
        if ecosystem == "maven" and path.suffix in {".aar", ".jar", ".klib"}:
            with zipfile.ZipFile(path) as archive:
                if len(archive.filelist) > MAX_FILES:
                    raise InvalidMetadata()
                native |= any(PurePosixPath(item.filename).suffix.lower() in {".so", ".dll", ".dylib", ".a", ".wasm", ".bc"}
                              for item in archive.filelist)
        if path.suffix not in suffixes[ecosystem]:
            continue
        if ecosystem in ("crates", "npm"):
            entry = read_archive(path, ecosystem)
        else:
            with path.open("rb") as stream:
                data = stream.read(MAX_METADATA_BYTES + 1)
            total += len(data)
            if len(data) > MAX_METADATA_BYTES:
                raise InvalidMetadata()
            source = data.decode("utf-8")
            kind = path.suffix[1:]
            entry = {"kind": kind, "metadata": read_pom(source) if kind == "pom" else read_json(source)}
        entry["path"] = logical_path.as_posix()
        artifacts.append(entry)
    if not artifacts or total > MAX_METADATA_TOTAL:
        raise InvalidMetadata()
    return {"artifacts": sorted(artifacts, key=lambda item: item["path"]), "native": native}


def main():
    try:
        if len(sys.argv) != 3:
            raise InvalidMetadata()
        if sys.argv[1] == "--registry-pom":
            source = sys.stdin.read(MAX_METADATA_BYTES + 1)
            if len(source) > MAX_METADATA_BYTES:
                raise InvalidMetadata()
            pom = read_pom(source)
            coordinate = (pom["group"], pom["name"], pom["version"])
            if not all(coordinate) or list(coordinate) != sys.argv[2].split(":"):
                raise InvalidMetadata()
            sys.stdout.write(pom["version"])
            return 0
        if sys.argv[1] == "--registry-versions":
            name = sys.argv[2]
            source = sys.stdin.read(MAX_METADATA_BYTES + 1)
            if len(source) > MAX_METADATA_BYTES or re.search(r"<!\s*(?:DOCTYPE|ENTITY)\b", source, re.IGNORECASE):
                raise InvalidMetadata()
            metadata = xml.fromstring(source)
            namespace = "{http://maven.apache.org/METADATA/1.1.0}" if metadata.tag.startswith("{") else ""
            group = metadata.findall(namespace + "groupId")
            artifact = metadata.findall(namespace + "artifactId")
            if (metadata.tag != namespace + "metadata" or len(group) != 1 or len(artifact) != 1
                    or f"{group[0].text}:{artifact[0].text}" != name):
                raise InvalidMetadata()
            versions = metadata.findall(f"{namespace}versioning/{namespace}versions/{namespace}version")
            if not versions or any(len(entry) or not entry.text for entry in versions):
                raise InvalidMetadata()
            json.dump([entry.text.strip() for entry in versions], sys.stdout)
            return 0
        json.dump(inventory(sys.argv[1], sys.argv[2].splitlines()), sys.stdout, default=str)
        return 0
    except (InvalidMetadata, OSError, ValueError, RuntimeError, OverflowError,
            tarfile.TarError, xml.ParseError, zipfile.BadZipFile, EOFError):
        # Do not print manifest contents or host paths on errors.
        return 1


if __name__ == "__main__":
    sys.exit(main())
