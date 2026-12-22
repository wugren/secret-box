import io
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import unittest
import zipfile


NPM = shutil.which("npm")
NODE = shutil.which("node")
DOWNLOAD = "downloads/secret-box-extension.zip"


def web_dids(scripts):
    return {did.decode() for script in scripts
            for did in re.findall(rb"did:bns:secret-box\.[a-z0-9-]+", script)}


def check_extension(test, payload, expected):
    with zipfile.ZipFile(io.BytesIO(payload)) as archive:
        test.assertIsNone(archive.testzip())
        manifest = json.loads(archive.read("manifest.json"))
        test.assertEqual(manifest, json.loads(Path("extension/manifest.json").read_bytes()))
        files = set(archive.namelist())
        for name in [manifest["background"]["service_worker"], manifest["action"]["default_popup"],
                     *manifest["icons"].values(), "content.js", "hint.html", "offscreen.html"]:
            test.assertIn(name, files)
        for name in files:
            test.assertNotIn(b"not-for-export", archive.read(name))
            test.assertFalse(name.endswith((".zip", "node_identity.json")))
        test.assertEqual(web_dids(archive.read(f) for f in files if f.endswith(".js")), {expected})


class Channels(unittest.TestCase):
    def test_missing_config(self):
        # Keep both the real configuration and any existing packages untouched.
        with tempfile.TemporaryDirectory(dir=".") as directory:
            root = Path(directory)
            shutil.copy("package.json", root)
            (root / "scripts").mkdir()
            shutil.copy("scripts/pack-channel.mjs", root / "scripts")
            (root / "channels").mkdir()
            result = subprocess.run([NPM, "run", "pack_production"], cwd=root,
                                    capture_output=True, text=True, errors="replace")
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("production.json", result.stderr)
            self.assertFalse((root / "dist").exists())

    def test_packages(self):
        metadata = {p: p.read_bytes() for p in Path("dapp_meta").glob("*.json")}
        app = json.loads(metadata[Path("dapp_meta/app.json")])
        filename = f"{app['name']}-{app['version']}.pikg"
        env = dict(os.environ, BUCKYOS_ROOT=str(Path("missing-node").resolve()))
        subprocess.run([NPM, "run", "build"], check=True, env=env)
        scripts = Path("web/dist/assets").glob("*.js")
        self.assertEqual(web_dids(p.read_bytes() for p in scripts), {app["did"]})
        check_extension(self, Path("web/dist", DOWNLOAD).read_bytes(), app["did"])

        subprocess.run([NPM, "run", "pack_production"], check=True, env=env)
        check_package(self, Path("dist/production", filename), "wugren", app["version"])
        for path, original in metadata.items():
            self.assertEqual(path.read_bytes(), original)

    def test_git(self):
        for name in ("channels/dev.json", "channels/dev.json.1.tmp", "demo.install-plan.json", "dist/dev/demo.pikg"):
            subprocess.run(["git", "check-ignore", "-q", name], check=True)
        self.assertEqual(subprocess.run(["git", "check-ignore", "-q", "channels/production.json"]).returncode, 1)


def check_package(test, package, identity, version):
    expected = f"did:bns:secret-box.{identity}"
    with zipfile.ZipFile(package) as archive:
        doc = json.loads(archive.read("APPDOC.json"))
        test.assertEqual(doc["did"], expected)
        test.assertEqual(doc["version"], version)
        test.assertEqual(doc["owner"], f"did:bns:{identity}")
        test.assertEqual(doc["author"], doc["owner"])
        with tarfile.open(fileobj=io.BytesIO(archive.read("web.tar.gz"))) as web:
            test.assertEqual([name for name in web.getnames() if name.endswith(".zip")], [DOWNLOAD])
            check_extension(test, web.extractfile(DOWNLOAD).read(), expected)
            scripts = (web.extractfile(f).read() for f in web if f.isfile() and f.name.endswith(".js"))
            test.assertEqual(web_dids(scripts), {expected})


class Development(unittest.TestCase):
    def setUp(self):
        # Never edit the developer's channel or contact the installed BuckyOS node.
        temp = tempfile.TemporaryDirectory(dir=".")
        self.addCleanup(temp.cleanup)
        root = self.root = Path(temp.name).resolve()
        for name in ("package.json", "tsconfig.json", "vite.config.ts", "install-local-zone.ps1",
                     "install-local-zone.bat", "scripts/pack-channel.mjs", "dapp_meta/app.json",
                     "dapp_meta/pikg.json"):
            (root / name).parent.mkdir(exist_ok=True)
            shutil.copy(name, root / name)
        self.app = json.loads(Path("dapp_meta/app.json").read_text(encoding="utf8"))
        self.package = root / "dist/dev" / f"secret-box-{self.app['version']}.pikg"
        self.channel = root / "channels/dev.json"
        self.token = root / "session-token.txt"
        self.token.write_text("test-session-token", encoding="utf8")
        self.node = root / "mock node/etc/node_identity.json"
        self.node.parent.mkdir(parents=True)
        self.env = dict(os.environ, BUCKYOS_ROOT=str(self.node.parents[1]))
        cli = root / "mock node/bin/buckyos.cmd"
        cli.parent.mkdir()
        cli.write_text(f'@"{sys.executable}" "{Path(__file__).with_name("zone_cli.py").resolve()}" %*\n')
        # The isolated project resolves Vite and its dependencies from the parent checkout.
        for entry in ("typescript/bin/tsc", "buckyos/cli/launcher.mjs"):
            target = root / "node_modules" / entry
            target.parent.mkdir(parents=True)
            target.write_text(f'import("{Path("node_modules", entry).resolve().as_uri()}")\n')
        if os.name == "nt":
            (root / "node_modules/.bin").mkdir()
            shutil.copy("node_modules/.bin/buckyos.cmd", root / "node_modules/.bin")

    def node_config(self, name):
        did = f"did:bns:{name}"
        self.node.write_text(json.dumps({"zone_did": did, "owner_did": did, "other": "not-for-export"}))

    def command(self, script, case="overwrite", error=None, token=None):
        calls = self.root / "calls.jsonl"
        calls.unlink(missing_ok=True)
        (self.root / "submitted").unlink(missing_ok=True)
        args = [NPM, "run", script] if script else ["cmd.exe", "/c", "install-local-zone.bat"]
        if script == "deploy:dev" and token is not False:
            args += ["--", "-SessionTokenFile", str(self.token)]
        elif not script and token:
            args += ["-SessionTokenFile", str(self.token)]
        result = subprocess.run(args, cwd=self.root, env=dict(self.env, ZONE_CASE=case),
                                stdin=subprocess.DEVNULL, capture_output=True, text=True, errors="replace")
        output = result.stdout + result.stderr
        if error:
            self.assertNotEqual(result.returncode, 0, output)
            self.assertIn(error, output)
        else:
            self.assertEqual(result.returncode, 0, output)
        return [json.loads(line) for line in calls.read_text().splitlines()] if calls.exists() else []

    def build_fixture(self):
        for name in ("app", "shared"):
            shutil.copytree(name, self.root / name)
        shutil.copytree("extension", self.root / "extension", ignore=shutil.ignore_patterns("dist", "releases"))
        self.node_config("devbox")

    def test_extension_failure(self):
        self.build_fixture()
        old = self.root / "extension/releases/secret-box-extension-0.0.1.zip"
        old.parent.mkdir()
        old.write_bytes(b"stale")
        (self.root / "extension/manifest.json").unlink()
        self.command("pack_dev", error="manifest.json")
        self.assertFalse(self.package.exists())
        self.assertEqual(old.read_bytes(), b"stale")

    def test_login_requires_terminal(self):
        script = Path(__file__).resolve().parents[2] / "scripts/zone-login.mjs"
        result = subprocess.run(
            [NODE, str(script), "--endpoint", "http://127.0.0.1:3180"],
            stdin=subprocess.DEVNULL, capture_output=True, text=True, errors="replace")
        self.assertNotEqual(result.returncode, 0, result.stdout)
        reply = json.loads(result.stdout)
        self.assertFalse(reply["ok"])
        self.assertEqual(reply["error"]["code"], "NOT_A_TTY")

    def test_standalone_extension(self):
        self.build_fixture()
        self.command("build:extension")
        ext = self.root / "extension"
        manifest = json.loads((ext / "dist/manifest.json").read_bytes())
        self.command("pack:extension")
        package = ext / "releases" / f"secret-box-extension-{manifest['version']}.zip"
        check_extension(self, package.read_bytes(), self.app["did"])

    def test_switch(self):
        self.build_fixture()
        for name in ("devbox", "second"):
            self.node_config(name)
            self.assertFalse(self.command("pack_dev"))
            did = f"did:bns:{name}"
            self.assertEqual(json.loads(self.channel.read_text()), {"profile": "dev", "owner": did, "zone": did})
            check_package(self, self.package, name, self.app["version"])
        if os.name == "nt":
            self.node_config("third")
            self.command("deploy:dev", "fresh")
            check_package(self, self.package, "third", self.app["version"])

    def test_invalid(self):
        self.channel.parent.mkdir()
        self.channel.write_text('{"owner":"did:bns:old","profile":"dev"}')
        for content in (None, "{", '{"zone_did":"invalid"}'):
            if content is not None:
                self.node.write_text(content)
            for script in (["pack_dev", "deploy:dev"] if os.name == "nt" else ["pack_dev"]):
                self.assertFalse(self.command(script, error="node_identity.json"))
                self.assertFalse(self.package.exists())

    @unittest.skipUnless(os.name == "nt", "Windows installer")
    def test_deploy(self):
        self.build_fixture()
        calls = self.command("deploy:dev", "fresh")
        self.assertEqual(sum("fetch" in args for args in calls), 1)
        self.assertEqual(sum("install" in args and "--dry-run" not in args for args in calls), 1)
        check_package(self, self.package, "devbox", self.app["version"])
        for name in ("app.json", "pikg.json"):
            self.assertEqual((self.root / "dapp_meta" / name).read_bytes(), Path("dapp_meta", name).read_bytes())

    @unittest.skipUnless(os.name == "nt", "Windows installer")
    def test_decisions(self):
        self.build_fixture()
        self.command("pack_dev")
        # Reuse one real build for the installer branches. Only the control plane is simulated.
        manifest = self.root / "package.json"
        package = json.loads(manifest.read_text())
        package["scripts"]["pack_dev"] = "node -e \"process.exit(0)\""
        manifest.write_text(json.dumps(package))
        for case, error in [
            ("same", None), ("fresh", None), ("upgrade", None),
            ("downgrade", "must be newer"), ("overwrite", "must be newer"),
            ("no-key", "IDENTITY_NOT_FOUND"), ("no-session", "requires an administrator user session"),
            ("device", "requires an administrator user session"),
            ("identity-auth", "requires an administrator user session"),
            ("wrong-zone", "Expected local Zone"), ("wrong-plan", "install plan does not match"),
            ("blocked", "POLICY_DENIED"), ("failed", "did not report Succeeded"),
            ("bad-app", "Final Zone status"), ("bad-version", "Final Zone status"),
            ("stale", "Final Zone status"),
        ]:
            with self.subTest(case=case):
                calls = self.command("deploy:dev", case, error, token=case != "no-session")
                submit = case in {"fresh", "upgrade", "failed", "bad-app", "bad-version", "stale"}
                self.assertEqual(sum("install" in a and "--dry-run" not in a for a in calls), int(submit))
                self.assertEqual(any("fetch" in a for a in calls), case == "fresh")
                if case == "upgrade":
                    self.assertTrue(any("--dry-run" in a for a in calls))
        package["scripts"]["pack_dev"] = "node -e \"process.exit(1)\""
        manifest.write_text(json.dumps(package))
        self.assertFalse(self.command("deploy:dev", error="npm run pack_dev failed"))

        self.node_config(self.app["owner"].split(":")[-1])
        calls = self.command(None, "legacy", "must be newer")
        self.assertFalse(any("install" in a for a in calls))
        calls = self.command(None, "wrong-zone", "Expected local Zone", token=True)
        self.assertTrue(any("--session-token-file" in a for a in calls))
        self.assertFalse(any("--policy" in a or "--identity" in a for a in calls))


if __name__ == "__main__":
    unittest.main()
