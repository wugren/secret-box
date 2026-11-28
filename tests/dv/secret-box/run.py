import json
import os
import shutil
import subprocess
import sys
from pathlib import Path
from zipfile import ZipFile


test_dir = Path(__file__).resolve().parent
root = test_dir.parents[2]
npm = shutil.which("npm.cmd" if os.name == "nt" else "npm")


def run_npm(*args, cwd=root):
    if not npm:
        raise SystemExit("npm is required.")
    subprocess.run([npm, *args], cwd=cwd, check=True)


def check_package(path):
    with ZipFile(path) as package:
        app_doc = json.loads(package.read("APPDOC.json"))
    assert app_doc["did"] == "did:bns:secret-box.wugren100"
    titles = app_doc.get("presentation", {}).get("title")
    expected = {"en": "Secret Box", "zh": "密匣", "zh-CN": "密匣", "zh-TW": "密匣"}
    assert titles == expected, f"Expected {expected}, found {titles}"
    app_meta = json.loads((root / "dapp_meta" / "app.json").read_bytes())
    assert app_doc["version"] == app_meta["version"]
    print("Packaged AppDoc has the Chinese and English titles and the original App DID.")


if sys.argv[1:] == ["package"]:
    for step in ("build", "pikg:doctor", "pikg:build", "pikg:pack"):
        run_npm("run", step)
    meta_dir = root / "dapp_meta"
    config = json.loads((meta_dir / "pikg.json").read_bytes())
    package_path = meta_dir / config["output_dir"] / config["pikg_file"]
    run_npm("run", "pikg:info", "--", str(package_path.resolve()))
    check_package(package_path)
elif len(sys.argv) == 3 and sys.argv[1] == "package":
    check_package(Path(sys.argv[2]))
elif sys.argv[1:] == ["browser"]:
    run_npm("ci", "--ignore-scripts", "--no-audit", "--no-fund", cwd=test_dir)
    run_npm("test", cwd=test_dir)
else:
    raise SystemExit("Usage: run.py package [PIKG] | browser")
