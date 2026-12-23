import json
import os
import shutil
import subprocess
import sys
from io import BytesIO
from pathlib import Path
from tarfile import open as open_tar
from zipfile import ZipFile


test_dir = Path(__file__).resolve().parent
root = test_dir.parents[2]
npm = shutil.which("npm.cmd" if os.name == "nt" else "npm")
web_root = root / "web/dist"


def run_npm(*args, cwd=root):
    if not npm:
        raise SystemExit("npm is required.")
    subprocess.run([npm, *args], cwd=cwd, check=True)


def check_web():
    files = {file.relative_to(web_root) for file in web_root.rglob("*") if file.is_file()}
    assert Path("index.html") in files, "Web entry is missing"
    assert any(file.parts[0] == "assets" and file.suffix == ".js" for file in files), "Web bundle is missing"
    extension_names = {file.name for file in (root / "extension").iterdir() if file.is_file()}
    mixed = {file.as_posix() for file in files if file.name in extension_names}
    assert not mixed, f"Extension files in web output: {sorted(mixed)}"
    assert Path("downloads/secret-box-extension.zip") in files, "Packaged extension is missing"
    print("Web output contains the downloadable ZIP and no loose extension entry points.")


def check_package(path, compare_web=False):
    with ZipFile(path) as package:
        app_doc = json.loads(package.read("APPDOC.json"))
        if compare_web:
            with open_tar(fileobj=BytesIO(package.read("web.tar.gz")), mode="r:gz") as web:
                members = {entry.name: entry for entry in web.getmembers() if entry.isfile()}
                expected = {
                    file.relative_to(web_root).as_posix(): file
                    for file in web_root.rglob("*") if file.is_file()
                }
                assert members.keys() == expected.keys(), "PIKG web payload has missing or unexpected files"
                for name, file in expected.items():
                    with web.extractfile(members[name]) as packaged:
                        assert packaged.read() == file.read_bytes(), f"PIKG web payload differs for {name}"
            print("PIKG web payload matches web/dist.")
    app_meta = json.loads((root / "dapp_meta" / "app.json").read_bytes())
    assert app_doc["did"] == app_meta["did"] == "did:bns:secret-box.wugren100"
    titles = app_doc.get("presentation", {}).get("title")
    expected = {"en": "Secret Box", "zh": "密匣", "zh-CN": "密匣", "zh-TW": "密匣"}
    assert titles == expected, f"Expected {expected}, found {titles}"
    assert titles == app_meta.get("presentation", {}).get("title"), "Packaged titles differ from AppDoc"
    assert app_doc["version"] == app_meta["version"]
    print("Packaged AppDoc has the Chinese and English titles and the original App DID.")


if sys.argv[1:] == ["build"]:
    run_npm("run", "build")
elif sys.argv[1:] == ["web"]:
    check_web()
elif sys.argv[1:] in (["package"], ["package", "--built"]):
    if sys.argv[1:] == ["package"]:
        run_npm("run", "build")
    run_npm("run", "pikg:doctor")
    meta_dir = root / "dapp_meta"
    config = json.loads((meta_dir / "pikg.json").read_bytes())
    output_dir = (meta_dir / config["output_dir"]).resolve()
    package_path = output_dir / config["pikg_file"]
    pikg = ["node", root / "node_modules/buckyos/cli/launcher.mjs", "pikg"]
    subprocess.run([*pikg, "build", meta_dir], cwd=root, check=True)
    subprocess.run([*pikg, "pack", output_dir], cwd=root, check=True)
    subprocess.run([*pikg, "info", package_path], cwd=root, check=True)
    check_package(package_path, compare_web=True)
elif len(sys.argv) == 3 and sys.argv[1] == "package":
    check_package(Path(sys.argv[2]))
elif sys.argv[1:] == ["browser"]:
    run_npm("ci", "--ignore-scripts", "--no-audit", "--no-fund", cwd=test_dir)
    run_npm("test", "--", "launch.spec.mjs", cwd=test_dir)
elif sys.argv[1:2] in (["extension"], ["extension-navigation"], ["extension-all"], ["vault-policy"]):
    if sys.argv[1] != "extension-navigation":
        # The extension's management links are checked against the actual web app.
        run_npm("run", "build")
    run_npm("run", "build:extension")
    run_npm("ci", "--ignore-scripts", "--no-audit", "--no-fund", cwd=test_dir)
    specs = {
        "extension": ["extension.spec.mjs"],
        "extension-navigation": ["extension-navigation.spec.mjs"],
        "extension-all": ["extension.spec.mjs", "extension-navigation.spec.mjs"],
        "vault-policy": ["master-password.spec.mjs", "idle-lock.spec.mjs", "extension.spec.mjs"],
    }[sys.argv[1]]
    node = shutil.which("node")
    if not node:
        raise SystemExit("node is required.")
    cli = test_dir / "node_modules" / "playwright" / "cli.js"
    subprocess.run([node, str(cli), "test", *specs, "--workers", "3", *sys.argv[2:]], cwd=test_dir, check=True)
else:
    raise SystemExit("Usage: run.py build | web | package [--built | PIKG] | browser | (extension | extension-navigation | extension-all | vault-policy) [Playwright options]")
