"""Exercise archive assembly without fetching or compiling any binaries."""
import hashlib
import json
from pathlib import Path
import tempfile
import unittest
from unittest import mock
import zipfile
import package_release as release


class PackageTest(unittest.TestCase):
    def test_all_platform_libraries_and_manifest(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            parts = root / "parts"
            for platform, (_, _, filename, _, _, _) in release.PLATFORMS.items():
                binary = parts / ("native-" + platform) / filename
                binary.parent.mkdir(parents=True)
                binary.write_bytes(platform.encode())
            archive = release.package(parts, root / "dist", "a" * 40)
            with zipfile.ZipFile(archive) as z:
                prefix = f"addons/{release.NAME}/"
                manifest = json.loads(z.read(prefix + "package.json"))
                self.assertEqual(manifest["version"], release.VERSION)
                self.assertEqual(manifest["source_commit"], "a" * 40)
                self.assertEqual(len(z.namelist()), 2 + len(release.PLATFORMS))
                self.assertIn("web-wasm32", manifest["platforms"])
                self.assertEqual(z.read(prefix + f"{release.NAME}.gdextension").decode(), release.descriptor())
                for platform, (_, _, filename, feature, _, _) in release.PLATFORMS.items():
                    self.assertEqual(z.read(prefix + "bin/" + filename), platform.encode())
                    self.assertIn(f'{feature} = "./bin/{filename}"', release.descriptor())
            self.assertEqual(archive.with_suffix(".zip.sha256").read_text().split()[0], hashlib.sha256(archive.read_bytes()).hexdigest())

    def test_stages_the_whole_demo(self):
        platform = "linux-x86_64"
        target, source, filename, _, _, _ = release.PLATFORMS[platform]
        demo = ("project.godot", "smoke.gd", "graph_smoke.gd", "fixtures.json")
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp) / "root"
            built = [f"rust/target/{target}/release/{source}"] + ["rust/godot-demo/" + file for file in demo]
            for file in built:
                (root / file).parent.mkdir(parents=True, exist_ok=True)
                (root / file).write_text(file)
            with mock.patch.object(release, "ROOT", root):
                staged = release.stage(platform, Path(temp) / "stage")
            for file in demo:
                self.assertEqual((staged / file).read_text(), "rust/godot-demo/" + file)
            self.assertTrue((staged / "addons" / release.NAME / "bin" / filename).is_file())

    def test_missing_platform_fails(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            with self.assertRaises(ValueError):
                release.package(root / "parts", root / "dist", "a" * 40)


if __name__ == "__main__":
    unittest.main()
