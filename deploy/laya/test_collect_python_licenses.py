"""
Test the Laya Python license collector with synthetic .dist-info fixtures.
Run without network access, Docker, or installed third-party packages:
  python3 -I -m unittest discover -s deploy/laya -p 'test_*.py'
The `scripts/laya-servico.test.ts` test also runs this command as part of `pnpm test`.
"""
import json
import os
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(HERE, "collect-python-licenses.py")


def write_dist(root, dirname, metadata, files=None, links=None):
    """Create a synthetic .dist-info directory below root."""
    dist = os.path.join(root, dirname)
    os.makedirs(dist, exist_ok=True)
    if metadata is not None:
        if isinstance(metadata, str):
            metadata = metadata.encode("utf-8")
        with open(os.path.join(dist, "METADATA"), "wb") as handle:
            handle.write(metadata)
    for relative, content in (files or {}).items():
        path = os.path.join(dist, relative)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "wb") as handle:
            handle.write(content.encode("utf-8"))
    for relative, target in (links or {}).items():
        os.symlink(target, os.path.join(dist, relative))
    return dist


class CollectorTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = os.path.join(self.temp.name, "site-packages")
        self.output = os.path.join(self.temp.name, "licenses")
        os.makedirs(self.root)

    def run_collector(self, output=None, extra=()):
        output = output or self.output
        run = subprocess.run(
            [sys.executable, "-I", SCRIPT, "--output-dir", output, "--path", self.root, *extra],
            capture_output=True,
            text=True,
            timeout=60,
        )
        self.assertEqual(run.returncode, 0, run.stdout + run.stderr)
        with open(os.path.join(output, "inventory.json"), encoding="utf-8") as handle:
            inventory = json.load(handle)
        with open(os.path.join(output, "THIRD_PARTY_LICENSES.txt"), encoding="utf-8") as handle:
            notices = handle.read()
        return run, inventory, notices

    def add_fixtures(self):
        write_dist(
            self.root,
            "sample_package-1.2.3.dist-info",
            """Metadata-Version: 2.1
Name: sample-package
Version: 1.2.3
License-Expression: MIT
License: sample license statement
Classifier: License :: OSI Approved :: MIT License
Classifier: Programming Language :: Python :: 3
Home-page: https://example.test/sample
Project-URL: Homepage, https://example.test/sample
Project-URL: Repository, https://example.test/sample.git
Project-URL: Documentation, https://example.test/sample/docs
""",
            {
                "LICENSE": "Sample license text\n",
                "AUTHORS.txt": "Sample authors\n",
                "licenses/NOTICE": "Sample notice\n",
                "README.txt": "not a license\n",
            },
        )
        write_dist(
            self.root,
            "no_license-2.0.dist-info",
            """Metadata-Version: 2.1
Name: no-license
Version: 2.0
License: Apache-2.0
Classifier: License :: OSI Approved :: Apache Software License
""",
            {"README.txt": "not a license\n"},
        )

    def test_inventory_and_license_copies(self):
        self.add_fixtures()
        run, inventory, notices = self.run_collector()

        self.assertEqual(inventory["schema"], "arcanex-python-license-inventory/1")
        self.assertEqual(inventory["summary"], {
            "distributions": 2,
            "with_license_file": 1,
            "without_license_file": 1,
        })
        packages = {package["name"]: package for package in inventory["packages"]}
        self.assertEqual(set(packages), {"sample-package", "no-license"})

        sample = packages["sample-package"]
        self.assertEqual(sample["version"], "1.2.3")
        self.assertEqual(sample["declared_license"], "MIT")
        self.assertEqual(sample["license_expression"], "MIT")
        self.assertEqual(sample["license_field"], "sample license statement")
        self.assertIn("Programming Language :: Python :: 3", sample["classifiers"])
        self.assertEqual(sample["license_classifiers"], ["License :: OSI Approved :: MIT License"])
        self.assertEqual(sample["homepage"], "https://example.test/sample")
        self.assertEqual(sample["project_urls"]["Repository"], "https://example.test/sample.git")
        self.assertEqual(sample["source"], "https://example.test/sample.git")
        self.assertFalse(sample["missing_license_file"])
        self.assertIsNone(sample["metadata_error"])
        self.assertEqual(sample["license_file_errors"], [])

        copied = sample["license_files"]
        self.assertEqual(len(copied), 3)
        for relative in copied:
            path = os.path.join(self.output, relative)
            self.assertTrue(os.path.isfile(path), path)
            self.assertTrue(relative.startswith("distributions/"))
            self.assertNotIn("..", relative.split("/"))
        contents = {}
        for relative in copied:
            with open(os.path.join(self.output, relative), encoding="utf-8") as handle:
                contents[os.path.basename(relative)] = handle.read()
        self.assertEqual(contents["LICENSE"], "Sample license text\n")
        self.assertEqual(contents["AUTHORS.txt"], "Sample authors\n")
        self.assertEqual(contents["NOTICE"], "Sample notice\n")
        self.assertNotIn("not a license", "".join(contents.values()))

        nolicense = packages["no-license"]
        self.assertEqual(nolicense["declared_license"], "Apache-2.0")
        self.assertTrue(nolicense["missing_license_file"])
        self.assertEqual(nolicense["license_files"], [])
        self.assertEqual(
            inventory["packages_without_license_file"],
            [{"name": "no-license", "version": "2.0"}],
        )

        self.assertIn("Distribution count: 2", notices)
        self.assertIn("Declared license: MIT", notices)
        self.assertIn("sample-package@1.2.3", notices)
        self.assertIn("no-license@2.0", notices)
        self.assertIn("No license file was shipped with this distribution", notices)
        self.assertIn("Distributions without a shipped license file", notices)
        self.assertIn("no-license@2.0 (Apache-2.0)", notices)
        self.assertNotIn(self.temp.name, notices)
        self.assertNotIn(self.temp.name, json.dumps(inventory))
        self.assertIn("2 distribution(s), 1 without a shipped license file", run.stdout)

    def test_output_is_deterministic(self):
        self.add_fixtures()
        first_output = os.path.join(self.temp.name, "first")
        second_output = os.path.join(self.temp.name, "second")
        _, first_inventory, first_notices = self.run_collector(first_output)
        _, second_inventory, second_notices = self.run_collector(second_output)

        self.assertEqual(first_inventory, second_inventory)
        self.assertEqual(first_notices, second_notices)
        with open(os.path.join(first_output, "inventory.json"), "rb") as first:
            first_bytes = first.read()
        with open(os.path.join(second_output, "inventory.json"), "rb") as second:
            second_bytes = second.read()
        self.assertEqual(first_bytes, second_bytes)
        for package in first_inventory["packages"]:
            for relative in package["license_files"]:
                with open(os.path.join(first_output, relative), "rb") as first:
                    with open(os.path.join(second_output, relative), "rb") as second:
                        self.assertEqual(first.read(), second.read())

    def test_malicious_names_stay_inside_output(self):
        write_dist(
            self.root,
            "evil-9.9.dist-info",
            """Metadata-Version: 2.1
Name: ../../escape
Version: ../../9.9
License: MIT
""",
            {"LICENSE": "Evil package license\n"},
        )
        _, inventory, notices = self.run_collector()
        package = inventory["packages"][0]
        self.assertFalse(package["missing_license_file"])
        self.assertEqual(len(package["license_files"]), 1)
        relative = package["license_files"][0]
        self.assertNotIn("..", relative.split("/"))
        copied = os.path.join(self.output, relative)
        self.assertTrue(os.path.isfile(copied))
        self.assertFalse(os.path.exists(os.path.join(self.temp.name, "escape")))
        self.assertNotIn("..", os.path.basename(os.path.dirname(copied)))
        self.assertNotIn(self.temp.name, json.dumps(inventory))
        self.assertNotIn(self.temp.name, notices)

    def test_collects_base_os_common_licenses_and_python_interpreter(self):
        doc_root = os.path.join(self.temp.name, "share-doc")
        package_doc = os.path.join(doc_root, "base-files")
        os.makedirs(package_doc)
        with open(os.path.join(package_doc, "copyright"), "w", encoding="utf-8") as handle:
            handle.write("Base files copyright and licence\n")
        dpkg = os.path.join(self.temp.name, "dpkg-status")
        with open(dpkg, "w", encoding="utf-8") as handle:
            handle.write(
                "Package: base-files\nStatus: install ok installed\nVersion: 12.4+deb12u5\n\n"
                "Package: missing-copyright\nStatus: install ok installed\nVersion: 2.0\n\n"
                "Package: removed-package\nStatus: deinstall ok config-files\nVersion: 1.0\n"
            )
        common = os.path.join(self.temp.name, "common-licenses")
        os.makedirs(common)
        with open(os.path.join(common, "GPL-2"), "w", encoding="utf-8") as handle:
            handle.write("GPL version 2 text\n")
        python_license = os.path.join(self.temp.name, "py-license.txt")
        with open(python_license, "w", encoding="utf-8") as handle:
            handle.write("Python license text\n")

        run, inventory, notices = self.run_collector(
            extra=(
                "--system",
                "--system-doc-root", doc_root,
                "--dpkg-status", dpkg,
                "--common-licenses", common,
                "--python-license", python_license,
            )
        )
        base = inventory["base_os"]
        self.assertTrue(base["enabled"])
        self.assertEqual(base["summary"], {
            "packages": 2,
            "with_license_file": 1,
            "without_license_file": 1,
            "common_licenses": 1,
            "python_interpreter_license": True,
        })
        packages = {package["name"]: package for package in base["packages"]}
        self.assertEqual(set(packages), {"base-files", "missing-copyright"})
        self.assertFalse(packages["base-files"]["missing_license_file"])
        self.assertTrue(packages["missing-copyright"]["missing_license_file"])
        self.assertTrue(os.path.isfile(os.path.join(self.output, packages["base-files"]["license_files"][0])))
        self.assertTrue(os.path.isfile(os.path.join(self.output, base["common_licenses"][0])))
        self.assertTrue(os.path.isfile(os.path.join(self.output, base["python_interpreter"]["license_files"][0])))
        self.assertIn("Base OS packages: 2", notices)
        self.assertIn("Base OS packages without a copyright file: 1", notices)
        self.assertIn("Common license files: 1", notices)
        self.assertIn("Python interpreter license: present", notices)
        self.assertIn("base-files@12.4+deb12u5", notices)
        with open(os.path.join(self.output, packages["base-files"]["license_files"][0]), encoding="utf-8") as handle:
            self.assertEqual(handle.read(), "Base files copyright and licence\n")
        self.assertNotIn(self.temp.name, notices)
        self.assertNotIn(self.temp.name, json.dumps(inventory))

    def test_symlinked_license_files_are_not_followed(self):
        secret_dir = os.path.join(self.temp.name, "outside")
        os.makedirs(secret_dir)
        secret = os.path.join(secret_dir, "secret.txt")
        with open(secret, "w", encoding="utf-8") as handle:
            handle.write("outside secret\n")
        try:
            write_dist(
                self.root,
                "linked-1.0.dist-info",
                """Metadata-Version: 2.1
Name: linked
Version: 1.0
License: MIT
""",
                None,
                {"LICENSE": secret},
            )
        except (OSError, NotImplementedError) as exc:
            self.skipTest("cannot create a symlink: %s" % exc)
        _, inventory, notices = self.run_collector()
        package = inventory["packages"][0]
        self.assertTrue(package["missing_license_file"])
        self.assertEqual(package["license_files"], [])
        self.assertNotIn("outside secret", notices)
        for directory, _, files in os.walk(self.output):
            for name in files:
                path = os.path.join(directory, name)
                self.assertFalse(os.path.islink(path), path)
                with open(path, encoding="utf-8", errors="replace") as handle:
                    self.assertNotIn("outside secret", handle.read())

    def test_invalid_metadata_does_not_fail_collection(self):
        write_dist(
            self.root,
            "badpkg-1.0.dist-info",
            b"Metadata-Version: 2.1\nName: badpkg\nVersion: 1.0\nX-Bad: \xff\n",
            {"LICENSE": "Bad package license\n"},
        )
        _, inventory, notices = self.run_collector()
        package = inventory["packages"][0]
        self.assertEqual(package["name"], "badpkg")
        self.assertEqual(package["version"], "1.0")
        self.assertIsNotNone(package["metadata_error"])
        self.assertIn("UnicodeDecodeError", package["metadata_error"])
        self.assertFalse(package["missing_license_file"])
        self.assertEqual(len(package["license_files"]), 1)
        self.assertIn("Metadata error:", notices)
        self.assertNotIn(self.temp.name, json.dumps(inventory))
        self.assertNotIn(self.temp.name, notices)


if __name__ == "__main__":
    unittest.main()
