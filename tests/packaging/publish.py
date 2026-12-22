import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

from channels import NPM, check_package


class PublicationFixture(unittest.TestCase):
    def setUp(self):
        # Resolve installed dependencies from the parent checkout, with all outputs in this copy.
        temp = tempfile.TemporaryDirectory(dir=".")
        self.addCleanup(temp.cleanup)
        root = self.root = Path(temp.name).resolve()
        for name in ("package.json", "tsconfig.json", "vite.config.ts", "scripts/pack-channel.mjs",
                     "scripts/publish-production.mjs", "dapp_meta/app.json", "dapp_meta/pikg.json",
                     "channels/production.json"):
            (root / name).parent.mkdir(exist_ok=True)
            shutil.copy(name, root / name)
        self.version = json.loads(Path("dapp_meta/app.json").read_bytes())["version"]
        self.old = root / "dist/production" / f"secret-box-{self.version}.pikg"
        self.dev = root / "dist/dev" / self.old.name
        for path in (self.old, self.dev):
            path.parent.mkdir(parents=True)
            path.write_bytes(b"previous")
        self.cli = root / "mock node/bin" / ("buckyos.cmd" if os.name == "nt" else "buckyos")
        self.cli.parent.mkdir(parents=True)
        fixture = Path(__file__).with_name("publish_cli.py").resolve()
        if os.name == "nt":
            self.cli.write_text(f'@"{sys.executable}" "{fixture}" %*\n')
        else:
            self.cli.write_text(f'#!/bin/sh\nexec "{sys.executable}" "{fixture}" "$@"\n')
            self.cli.chmod(0o755)
        preload = Path(__file__).with_name("zone-fetch.mjs").resolve().as_uri()
        self.env = dict(os.environ, BUCKYOS_ROOT=str(self.cli.parents[1]), NODE_OPTIONS=f"--import={preload}",
                        npm_config_offline="true")
        self.tsc = root / "node_modules/typescript/bin/tsc"
        self.launcher = root / "node_modules/buckyos/cli/launcher.mjs"
        for target in (self.tsc, self.launcher):
            target.parent.mkdir(parents=True)

    def command(self, case, error=None, *, zone=None, offline=False, submissions=0):
        log = self.root / "calls.jsonl"
        log.unlink(missing_ok=True)
        submitted = self.root / "submitted.pikg"
        submitted.unlink(missing_ok=True)
        args = [NPM, "run", "pack_production" if offline else "publish:production"]
        if zone:
            args.extend(["--", "--zone", zone])
        result = subprocess.run(args, cwd=self.root, env=dict(self.env, RELEASE_CASE=case),
                                capture_output=True, text=True, errors="replace")
        output = result.stdout + result.stderr
        self.assertNotIn("secret-marker", output)
        if error:
            self.assertNotEqual(result.returncode, 0, output)
            self.assertIn(error, output)
            self.assertNotIn("Published did:", output)
        else:
            self.assertEqual(result.returncode, 0, output)
        calls = [json.loads(line) for line in log.read_text(encoding="utf8").splitlines()] if log.exists() else []
        self.assertEqual(sum(a[-3:-1] == ["app", "publish"] for a in calls), submissions, calls)
        self.assertEqual(submitted.exists(), bool(submissions))
        self.assertFalse(list(self.old.parent.glob(".build-*")))
        self.assertEqual(self.dev.read_bytes(), b"previous")
        if not offline:
            self.assertEqual(self.old.read_bytes(), b"previous")
        return output, calls


class Publication(PublicationFixture):
    def test_success(self):
        """T-001: exercise both documented invocations and the existing offline command."""
        readme = Path("README.md").read_text(encoding="utf8").splitlines()
        for name in ("app", "shared", "extension"):
            shutil.copytree(name, self.root / name, ignore=shutil.ignore_patterns("dist", "releases"))
        for target in (self.tsc, self.launcher):
            target.write_text(f'import("{Path(target.relative_to(self.root)).resolve().as_uri()}")\n')
        for zone in (None, "zone.example.com"):
            self.assertIn("npm run publish:production" + (f" -- --zone {zone}" if zone else ""), readme)
            output, calls = self.command("success", zone=zone, submissions=1)
            host = zone or "prod.example.com"
            endpoint = "https://" + host
            base = ["--output", "json"]
            flags = base + ([] if zone else ["--profile", "production"]) + ["--zone", host, "--endpoint", endpoint]
            path = Path(calls[1][-1])
            self.assertEqual(path.parents[2], Path("dist/production"))
            self.assertTrue(path.parents[1].name.startswith(".build-"))
            self.assertEqual(path.name, self.old.name)
            expected = [base + ["command", "describe", "app", "publish"], base + ["pikg", "info", str(path)]]
            if not zone:
                expected.append(base + ["config", "get", "--profile-name", "production"])
            expected.extend([["fetch", endpoint + "/kapi/control-panel", "POST", "error", "zone.presentation.get"],
                             flags + ["auth", "whoami"], flags + ["app", "publish", str(path)]])
            self.assertEqual(calls, expected)
            self.assertIn("Sign in again when prompted", output)
            check_package(self, self.root / "submitted.pikg", "wugren", self.version)
            self.assertIn(f"Published did:bns:secret-box.wugren v{self.version}", output)
        text = Path("README.md").read_text(encoding="utf8")
        for phrase in ("命令会调用两次 CLI", "登录失败", "同版本内容冲突"):
            self.assertIn(phrase, text)
        _, calls = self.command("success", offline=True)
        self.assertEqual(calls, [])
        check_package(self, self.old, "wugren", self.version)


class Failures(PublicationFixture):
    def setUp(self):
        super().setUp()
        # DV exercises the same npm entry and CLI boundary with a lightweight AppDoc payload.
        self.tsc.write_text("if (process.env.RELEASE_CASE === 'build') throw Error('typecheck failed');")
        vite = self.root / "node_modules/vite"
        vite.mkdir()
        (vite / "package.json").write_text('{"type":"module","main":"index.js"}')
        (vite / "index.js").write_text("""
            export const normalizePath = s => s;
            export const build = ({resolve}) => ({
              output: [{type: 'chunk', moduleIds: [resolve.alias[0].replacement]}]
            });
        """)
        self.launcher.write_text("""
            import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
            import { join } from 'node:path';
            const [, , , action, dist] = process.argv;
            if (action === 'pack' && process.env.RELEASE_CASE !== 'missing') {
              const app = JSON.parse(readFileSync(join(dist, '../dapp_meta/app.json')));
              mkdirSync(dist);
              writeFileSync(join(dist, app.name + '-' + app.version + '.pikg'), JSON.stringify(app));
            }
        """)

    def test_build_failure(self):
        self.assertFalse(self.command("build", "typecheck failed")[1])
        _, calls = self.command("missing", "Cannot inspect")
        self.assertEqual(len(calls), 2)
        self.assertEqual(calls[-1][2:4], ["pikg", "info"])

    def test_preflight(self):
        for case, error in [
            ("old-cli", "supporting app publish"), ("no-profile", "PROFILE_NOT_FOUND"),
            ("local-endpoint", "matching HTTPS endpoint"), ("wrong-zone", "Cannot verify production Zone"),
            ("offline", "Cannot verify production Zone"), ("unauthorized", "AUTH_REQUIRED"),
            ("device", "signed-in user"), ("other-session", "signed-in user"),
        ]:
            with self.subTest(case=case):
                _, calls = self.command(case, error)
                if case in ("old-cli", "no-profile", "local-endpoint"):
                    self.assertFalse(any(a[0] == "fetch" for a in calls))
                if case not in ("unauthorized", "device", "other-session"):
                    self.assertFalse(any("auth" in a for a in calls))
        self.command("bad-host", "matching HTTPS endpoint", zone="localhost")
        self.cli.unlink()
        self.assertFalse(self.command("missing-cli", "Check BUCKYOS_ROOT")[1])

    def test_unconfirmed(self):
        for case in ("failure", "unreadable", "version", "pikg_digest", "app_doc_object_id", "timeout"):
            with self.subTest(case=case):
                output, _ = self.command(case, "Publication failed or unconfirmed", submissions=1)
                if case == "timeout":
                    self.assertIn("TIMEOUT", output)

    def test_auth_failure(self):
        output, _ = self.command("auth-failure", "Sign-in for publication failed", submissions=1)
        self.assertIn("nothing was published", output)
        self.assertIn("AUTH_FAILED", output)
        self.assertNotIn("Publication failed or unconfirmed", output)

    def test_not_submitted(self):
        output, _ = self.command("upload-failed", "Publication was not submitted", submissions=1)
        self.assertIn("nothing was published", output)
        self.assertIn("PIKG_UPLOAD_FAILED", output)
        self.assertNotIn("Publication failed or unconfirmed", output)

    def test_conflict(self):
        for case in ("conflict", "conflict-text"):
            with self.subTest(case=case):
                output, _ = self.command(case, "same-version content conflict", submissions=1)
                self.assertIn("nothing was changed", output)
                self.assertIn("VERSION_CONFLICT", output)
                self.assertNotIn("Publication failed or unconfirmed", output)

    def test_partial(self):
        for case in ("unsigned", "wrong-did", "no-did"):
            with self.subTest(case=case):
                self.command(case, "Package is on the shelf, but App DID publication failed", submissions=1)


if __name__ == "__main__":
    unittest.main()
