"""Offline stand-in for the installed CLI. Record every invocation before answering it."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import sys
import zipfile


args = sys.argv[1:]
case = os.environ["RELEASE_CASE"]
with open("calls.jsonl", "a", encoding="utf8") as log:
    print(json.dumps(args), file=log)


def fail(code, message="secret-marker"):
    print(json.dumps({"ok": False, "error": {"code": code, "message": message}}))
    print("secret-marker", file=sys.stderr)
    sys.exit(1)


def package(file):
    path = Path(file)
    if not path.is_file():
        fail("INVALID_PACKAGE")
    if case == "success":
        with zipfile.ZipFile(path) as archive:
            app = json.loads(archive.read("APPDOC.json"))
    else:
        app = json.loads(path.read_bytes())
    app["app_doc_object_id"] = "object"
    return {"valid": True, "app": app, "pikg_digest": "sha256:" + hashlib.sha256(path.read_bytes()).hexdigest()}


if args[:2] != ["--output", "json"]:
    fail("OUTPUT_REQUIRED")
if args[2:] == ["command", "describe", "app", "publish"]:
    data = {"syntax": "buckyos app publish <dir>" if case == "old-cli" else "buckyos app publish <pikg>"}
elif args[2:4] == ["pikg", "info"]:
    data = package(args[4])
elif args[2:] == ["config", "get", "--profile-name", "production"]:
    if case == "no-profile":
        fail("PROFILE_NOT_FOUND")
    config = {"zone": "prod.example.com", "token": "secret-marker"}
    if case == "local-endpoint":
        config["endpoint"] = "http://localhost"
    data = {"value": config}
elif args[-2:] == ["auth", "whoami"]:
    if case == "unauthorized":
        fail("AUTH_REQUIRED")
    data = {"zone": "other.example.com" if case == "other-session" else args[args.index("--zone") + 1],
            "principal_kind": "device" if case == "device" else "user", "principal": "secret-marker"}
elif args[-3:-1] == ["app", "publish"]:
    info = package(args[-1])
    shutil.copyfile(args[-1], "submitted.pikg")
    if case == "auth-failure":
        fail("OPERATION_FAILED", "RPC call error: Invalid password secret-marker")
    if case == "upload-failed":
        fail("PIKG_UPLOAD_FAILED")
    if case == "conflict":
        fail("VERSION_CONFLICT")
    if case == "conflict-text":
        fail("OPERATION_FAILED", "RPC call error: Failed due to reason: same_version_different_content: secret-marker")
    if case == "failure":
        fail("secret-marker")
    if case == "timeout":
        fail("TIMEOUT")
    if case == "unreadable":
        print("secret-marker")
        sys.exit(0)
    entry = {"version": info["app"]["version"], "pikg_digest": info["pikg_digest"], "app_doc_object_id": "object"}
    if case in entry:
        entry[case] = "secret-marker"
    did = {"published": case != "unsigned", "reason": "write_failed",
           "app_did": "did:bns:secret-box.other" if case == "wrong-did" else info["app"]["did"]}
    data = {"entry": entry, "did": None if case == "no-did" else did}
else:
    fail("UNKNOWN_COMMAND")
print(json.dumps({"ok": True, "data": data}))
