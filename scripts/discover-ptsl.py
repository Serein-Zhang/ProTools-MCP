#!/usr/bin/env python3
"""Read local PTSL descriptors and generate an uncommitted capability catalog.

This only reads the installed binary or a user-provided SDK descriptor. It does
not load the library, contact Pro Tools, invoke commands, or activate APIs.
Requires the Python protobuf package. --proto additionally requires protoc.
"""
from __future__ import annotations

import argparse
import datetime
import hashlib
import json
import os
from pathlib import Path
import plistlib
import shutil
import subprocess
import sys
import tempfile

try:
    from google.protobuf import descriptor_pb2
except ImportError:
    sys.exit("Missing Python package protobuf. Install it in your Python environment before discovery.")


def library_descriptor(path: Path):
    data = path.read_bytes()
    needle = b"\x0a\x0aPTSL.proto"
    candidates = []
    offset = 0
    while (offset := data.find(needle, offset)) >= 0:
        end = offset
        while (end := data.find(b"\x62\x06proto3", end, min(len(data), offset + 2_000_000))) >= 0:
            end += 8
            payload = data[offset:end]
            descriptor = descriptor_pb2.FileDescriptorProto()
            try:
                descriptor.ParseFromString(payload)
                if descriptor.name == "PTSL.proto" and descriptor.package == "ptsl" and any(s.name == "PTSL" for s in descriptor.service):
                    candidates.append((descriptor, payload, offset))
                    break
            except Exception:
                pass
        offset += len(needle)
    if not candidates:
        raise ValueError("No complete PTSL.proto descriptor found. Supply an official SDK with --proto or --descriptor-set.")
    hashes = {hashlib.sha256(payload).hexdigest() for _, payload, _ in candidates}
    if len(hashes) != 1:
        raise ValueError("The installed library has different PTSL descriptors per architecture; use an explicit SDK descriptor.")
    descriptor, payload, _ = candidates[0]
    return [descriptor], {
        "kind": "installed-library-descriptor", "path": str(path),
        "fileSha256": hashlib.sha256(data).hexdigest(),
        "descriptorSha256": hashlib.sha256(payload).hexdigest(),
        "descriptorOffsets": [offset for _, _, offset in candidates],
    }


def descriptor_set(path: Path, kind: str):
    payload = path.read_bytes()
    bundle = descriptor_pb2.FileDescriptorSet()
    bundle.ParseFromString(payload)
    if not bundle.file:
        raise ValueError("Descriptor set contains no files.")
    return list(bundle.file), {"kind": kind, "path": str(path), "descriptorSha256": hashlib.sha256(payload).hexdigest()}


def camel_case(name: str):
    first, *rest = name.split("_")
    return first + "".join(word[:1].upper() + word[1:] for word in rest)


def build_catalog(files, source):
    target = next((f for f in files if f.name.split("/")[-1] == "PTSL.proto" and f.package == "ptsl"), None)
    if target is None:
        raise ValueError("Descriptor set does not contain ptsl/PTSL.proto.")
    messages, enums = {}, {}

    def enum_schema(enum, prefix):
        full_name = f"{prefix}.{enum.name}" if prefix else enum.name
        enums[full_name] = {"name": full_name, "allowAlias": enum.options.allow_alias,
                            "values": [{"name": value.name, "number": value.number} for value in enum.value]}

    def message_schema(message, prefix):
        full_name = f"{prefix}.{message.name}" if prefix else message.name
        fields = []
        for field in message.field:
            item = {"name": field.name, "jsonName": field.json_name or camel_case(field.name), "number": field.number,
                    "type": descriptor_pb2.FieldDescriptorProto.Type.Name(field.type).removeprefix("TYPE_").lower(),
                    "repeated": field.label == descriptor_pb2.FieldDescriptorProto.LABEL_REPEATED,
                    "required": field.label == descriptor_pb2.FieldDescriptorProto.LABEL_REQUIRED}
            if field.type_name:
                item["typeName"] = field.type_name.lstrip(".")
            if field.HasField("oneof_index"):
                item["oneof"] = message.oneof_decl[field.oneof_index].name
            fields.append(item)
        messages[full_name] = {"name": full_name, "fields": fields, "mapEntry": message.options.map_entry}
        for nested in message.nested_type:
            message_schema(nested, full_name)
        for enum in message.enum_type:
            enum_schema(enum, full_name)

    for file in files:
        for message in file.message_type:
            message_schema(message, file.package)
        for enum in file.enum_type:
            enum_schema(enum, file.package)

    command_enum = next((enum for enum in target.enum_type if enum.name == "CommandId"), None)
    if command_enum is None:
        raise ValueError("PTSL descriptor has no CommandId enum.")
    grouped = {}
    for value in command_enum.value:
        grouped.setdefault(value.number, []).append(value.name)
    commands = []
    for number, aliases in sorted(grouped.items()):
        canonical = next((name for name in aliases if not name.startswith("CId_")), aliases[0].removeprefix("CId_"))
        item = {"id": number, "name": canonical, "aliases": aliases, "evidence": "descriptor-only"}
        for direction in ("Request", "Response"):
            type_name = f"{target.package}.{canonical}{direction}Body"
            if type_name in messages:
                item[f"{direction.lower()}Type"] = type_name
        commands.append(item)
    services = [{"name": f"{file.package}.{service.name}", "methods": [
        {"name": method.name, "requestType": method.input_type.lstrip("."), "responseType": method.output_type.lstrip("."),
         "clientStreaming": method.client_streaming, "serverStreaming": method.server_streaming}
        for method in service.method]} for file in files for service in file.service]
    source["extractedAt"] = datetime.datetime.now(datetime.timezone.utc).isoformat()
    return {"schemaVersion": 1, "source": source, "package": target.package, "commands": commands,
            "messages": messages, "enums": enums, "services": services}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sources = parser.add_mutually_exclusive_group()
    sources.add_argument("--library", type=Path, help="Installed libPTSL.dylib to inspect")
    sources.add_argument("--descriptor-set", type=Path, help="User-provided protoc FileDescriptorSet (.pb)")
    sources.add_argument("--proto", type=Path, help="User-provided official PTSL.proto (requires protoc)")
    parser.add_argument("--output", type=Path, default=Path(__file__).resolve().parents[1] / ".local" / "ptsl-descriptor.json")
    args = parser.parse_args()
    if args.proto:
        protoc = shutil.which("protoc")
        if not protoc:
            raise ValueError("--proto requires protoc on PATH; alternatively supply --descriptor-set.")
        proto = args.proto.expanduser().resolve(strict=True)
        with tempfile.TemporaryDirectory(prefix="protools-mcp-control-ptsl-") as temporary:
            output = Path(temporary) / "descriptor.pb"
            subprocess.run([protoc, f"--proto_path={proto.parent}", "--include_imports", f"--descriptor_set_out={output}", proto.name], check=True, cwd=proto.parent)
            files, source = descriptor_set(output, "user-sdk-proto")
            source["path"] = str(proto)
    elif args.descriptor_set:
        files, source = descriptor_set(args.descriptor_set.expanduser().resolve(strict=True), "user-sdk-descriptor-set")
    else:
        library = (args.library or Path("/Applications/Pro Tools.app/Contents/Frameworks/libPTSL.dylib")).expanduser().resolve(strict=True)
        files, source = library_descriptor(library)
        info = library.parent.parent / "Info.plist"
        if info.is_file():
            with info.open("rb") as stream:
                source["applicationVersion"] = plistlib.load(stream).get("CFBundleShortVersionString")
    catalog = build_catalog(files, source)
    output = args.output.expanduser().resolve()
    output.parent.mkdir(parents=True, exist_ok=True)
    # Local generated data is intentionally excluded by .gitignore's .local/.
    temporary = output.with_suffix(output.suffix + ".tmp")
    temporary.write_text(json.dumps(catalog, indent=2) + "\n", encoding="utf8")
    os.replace(temporary, output)
    print(json.dumps({"output": str(output), "commands": len(catalog["commands"]), "messages": len(catalog["messages"]),
                      "enums": len(catalog["enums"]), "evidence": "descriptor-only", "source": source}, indent=2))


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        sys.exit(str(error))
