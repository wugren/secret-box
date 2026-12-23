"""Offline control-panel responses for install-local-zone.ps1 tests."""

import hashlib
import json
import os
from pathlib import Path
import sys


args = sys.argv[1:]
case = os.environ["ZONE_CASE"]
meta = json.loads(Path("dapp_meta/app.json").read_text(encoding="utf8"))
node = json.loads(Path(os.environ["BUCKYOS_ROOT"], "etc/node_identity.json").read_text(encoding="utf8"))
zone, owner = node["zone_did"], node["owner_did"]
version = meta["version"]
app = {"did": "did:bns:secret-box." + owner.split(":")[-1], "version": version}
calls = Path("calls.jsonl")
submitted = Path("submitted")


def option(name):
    return args[args.index(name) + 1]


def reply(data):
    print(json.dumps({"ok": True, "data": data}))
    sys.exit(0)


def fail(code, message=None):
    print(json.dumps({"ok": False, "error": {"code": code, "message": message or code}}))
    sys.exit(1)


with calls.open("a") as log:
    log.write(json.dumps(args) + "\n")

if case in ("legacy", "no-session"):
    assert "--zone" not in args and "--endpoint" not in args
    assert "--identity" not in args and "--session-token-file" not in args
    assert "--policy" not in args
    assert "--config-dir" in args and "--profile" not in args
else:
    assert option("--zone") == zone
    assert option("--endpoint") == "http://127.0.0.1:3180"
    assert Path(option("--session-token-file")).is_file()
    assert "--identity" not in args and "--policy" not in args
    assert "--config-dir" in args and "--profile" not in args
if "whoami" in args:
    if case == "no-key":
        fail("IDENTITY_NOT_FOUND")
    if case in ("legacy", "no-session"):
        reply({"zone": zone, "authentication": "identity", "principal_kind": "device"})
    reply({"zone": "other" if case == "wrong-zone" else zone,
           "authentication": "identity" if case == "identity-auth" else "session-token-file",
           "principal_kind": "device" if case == "device" else "user"})

if "status" in args:
    assert args[-1] == app["did"]
    final = submitted.exists()
    if case == "fresh" and not final:
        fail("RESOURCE_NOT_FOUND", "APP_NOT_INSTALLED")
    digest = "sha256:" + "0" * 64
    if final and case != "stale":
        digest = submitted.read_text(encoding="utf8")
    elif case == "same":
        digest = "sha256:" + hashlib.sha256(next(Path("dist/dev").glob("*.pikg")).read_bytes()).hexdigest()
    if final:
        version = "0.0.0" if case == "bad-version" else version
    elif case in {"upgrade", "blocked", "wrong-plan", "failed", "bad-app", "bad-version", "stale"}:
        version = "0.0.0"
    elif case == "downgrade":
        version = "999.0.0"
    deployment = {"pikg_digest": digest}
    reply({"app_did": "wrong" if case == "bad-app" and final else app["did"],
           "app_version": version, "desired_deployment": deployment,
           "last_successful_deployment": deployment, "active_tasks": []})

digest = "sha256:" + hashlib.sha256(Path(option("--pikg")).read_bytes()).hexdigest()
status = {"readiness": {"install": "OFFLINE_READY"}}
if "fetch" in args:
    assert case == "fresh"
    assert option("--plan").endswith(".install-plan.json")
    Path(option("--plan")).write_text(json.dumps({"app": app, "plan_use": "FRESH_INSTALL"}), encoding="utf8")
    reply({"status": status})
if "--dry-run" in args:
    if case == "blocked":
        fail("POLICY_DENIED")
    if case == "wrong-plan":
        app["did"] = "wrong"
    reply({"plan": {"app": app, "plan_use": "UPGRADE"}, "status": status})
assert "install" in args and not submitted.exists()
assert ("--plan" in args) == (case == "fresh")
submitted.write_text(digest, encoding="utf8")
reply({"task_id": "demo", "status": {"task_outcome": "Failed" if case == "failed" else "Succeeded"}})
