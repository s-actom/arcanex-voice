#!/usr/bin/env python3
"""Collect the license and notice files shipped by installed Python distributions.

The Laya image runs this script after pip installs the pinned dependencies. It
enumerates distributions with importlib.metadata (there is no hard-coded package
list), copies matching license files from each .dist-info directory into a
deterministic directory, and writes a machine-readable inventory plus a readable
notice file. It needs only the Python standard library and works offline.

A distribution without a license file or with unreadable metadata does not fail
the build. Both files record the gap explicitly instead.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import sys
from importlib import metadata
from pathlib import Path, PurePosixPath

SCHEMA = "arcanex-python-license-inventory/1"
GENERATOR = "deploy/laya/collect-python-licenses.py"
DEFAULT_OUTPUT_DIR = "/usr/share/licenses/arcanex-voice/python"
INVENTORY_NAME = "inventory.json"
NOTICES_NAME = "THIRD_PARTY_LICENSES.txt"
DEFAULT_SYSTEM_DOC_ROOT = "/usr/share/doc"
DEFAULT_DPKG_STATUS = "/var/lib/dpkg/status"
DEFAULT_COMMON_LICENSES = "/usr/share/common-licenses"
BASE_OS_SCOPE = (
    "Debian base-OS packages in /var/lib/dpkg/status with copyright files from "
    "/usr/share/doc, files in /usr/share/common-licenses, and the Python interpreter LICENSE.txt"
)

# LICENSE, LICENCE, COPYING, NOTICE, AUTHORS and COPYRIGHT, optionally followed
# by a separator and a suffix such as LICENSE.txt or COPYING.LESSER.
LICENSE_NAME = re.compile(
    r"^(?:LICEN[CS]E|COPYING|NOTICE|AUTHORS?|COPYRIGHT)(?:[._-].*)?$",
    re.IGNORECASE,
)
UNSAFE_SEGMENT = re.compile(r"[^A-Za-z0-9._+-]+")
REPEATED_DOTS = re.compile(r"\.{2,}")
MAX_SEGMENT = 80
HOME_LABELS = ("homepage", "home page", "home", "website")
SOURCE_LABELS = ("repository", "source", "source code", "code", "vcs", "repository url")


def clean_text(value):
    """Return a printable UTF-8 string, or None for an absent value."""
    if value is None:
        return None
    if not isinstance(value, str):
        value = str(value)
    # Filesystem names and metadata can contain surrogate escapes. Replace them
    # so the output files are always valid UTF-8.
    value = value.encode("utf-8", "replace").decode("utf-8")
    value = value.strip()
    return value or None


def error_text(exc):
    """Describe an exception without its traceback."""
    return clean_text("%s: %s" % (type(exc).__name__, exc)) or type(exc).__name__


def redact_paths(text, *paths):
    """Remove local filesystem prefixes from generated error messages."""
    if not text:
        return text
    for path in paths:
        if path is None:
            continue
        try:
            value = os.fspath(path)
        except TypeError:
            continue
        if value:
            text = text.replace(value, "<path>")
    return text


def safe_segment(value, fallback="unknown"):
    """Make one path component safe, deterministic and non-traversing."""
    value = clean_text(value) or ""
    safe = UNSAFE_SEGMENT.sub("_", value)
    safe = REPEATED_DOTS.sub("_", safe)
    safe = safe.strip("._")
    if not safe:
        safe = fallback
    if len(safe) > MAX_SEGMENT:
        safe = safe[:MAX_SEGMENT].rstrip("._") or fallback
    return safe


def distribution_slug(name, version):
    """Return a deterministic directory name for a distribution."""
    digest = hashlib.sha256(
        ("%s\0%s" % (name or "", version or "")).encode("utf-8", "replace")
    ).hexdigest()[:10]
    return "%s-%s-%s" % (
        safe_segment(name, "unknown"),
        safe_segment(version, "unknown"),
        digest,
    )


def distribution_info_path(dist):
    """Return the .dist-info directory for a distribution, or None."""
    raw = getattr(dist, "_path", None)
    if raw is None:
        return None
    try:
        path = Path(os.fspath(raw))
    except (TypeError, ValueError):
        return None
    if not path.name.endswith(".dist-info"):
        return None
    return path


def name_from_dist_info(path):
    """Fallback name and version from a .dist-info directory name."""
    if path is None:
        return "unknown", "unknown"
    stem = path.name
    if stem.endswith(".dist-info"):
        stem = stem[: -len(".dist-info")]
    if "-" in stem:
        name, version = stem.rsplit("-", 1)
        return clean_text(name) or "unknown", clean_text(version) or "unknown"
    return clean_text(stem) or "unknown", "unknown"


def header(meta, name, errors):
    """Read one metadata header without trusting its contents."""
    if meta is None:
        return None
    try:
        return clean_text(meta.get(name))
    except Exception as exc:  # corrupt metadata must not stop collection
        errors.append("metadata %s: %s" % (name, error_text(exc)))
        return None


def headers(meta, name, errors):
    """Read a repeated metadata header."""
    if meta is None:
        return []
    try:
        values = meta.get_all(name) or []
    except Exception as exc:
        errors.append("metadata %s: %s" % (name, error_text(exc)))
        return []
    out = []
    for value in values:
        value = clean_text(value)
        if value:
            out.append(value)
    return out


def read_distribution(dist):
    """Extract metadata for one installed distribution.

    Every metadata access is guarded so a broken METADATA file cannot abort the
    build. Missing names and versions fall back to the .dist-info directory name
    and the error is recorded.
    """
    dist_info = distribution_info_path(dist)
    errors = []
    meta = None
    try:
        meta = dist.metadata
    except Exception as exc:
        errors.append(redact_paths("metadata: %s" % error_text(exc), dist_info))

    fallback_name, fallback_version = name_from_dist_info(dist_info)

    name = header(meta, "Name", errors)
    version = header(meta, "Version", errors)
    if name is None:
        name = fallback_name
        errors.append("metadata: missing Name")
    if version is None:
        version = fallback_version
        errors.append("metadata: missing Version")

    license_expression = header(meta, "License-Expression", errors)
    license_field = header(meta, "License", errors)
    declared_license = license_expression or license_field
    classifiers = headers(meta, "Classifier", errors)
    license_classifiers = [
        item for item in classifiers if item.casefold().startswith("license ::")
    ]

    project_urls = {}
    for raw in headers(meta, "Project-URL", errors):
        label, separator, url = raw.partition(",")
        label = clean_text(label)
        url = clean_text(url)
        if separator and label and url and label not in project_urls:
            project_urls[label] = url

    homepage = header(meta, "Home-page", errors)
    if homepage is None:
        for label, url in project_urls.items():
            if label.casefold() in HOME_LABELS:
                homepage = url
                break

    source = None
    for label, url in project_urls.items():
        if label.casefold() in SOURCE_LABELS:
            source = url
            break

    return {
        "name": name,
        "version": version,
        "declared_license": declared_license,
        "license_expression": license_expression,
        "license_field": license_field,
        "classifiers": classifiers,
        "license_classifiers": license_classifiers,
        "homepage": homepage,
        "project_urls": project_urls,
        "source": source,
        "dist_info": dist_info,
        "metadata_error": redact_paths("; ".join(errors), dist_info) if errors else None,
    }


def find_license_files(dist_info, errors):
    """Find license files below a .dist-info directory without following links.

    Returns (relative_path, absolute_path) pairs. The relative path is a
    PurePosixPath and is used to preserve subdirectories such as licenses/.
    """
    found = []
    if dist_info is None:
        return found

    def walk(directory, relative):
        try:
            names = sorted(os.listdir(directory))
        except OSError as exc:
            errors.append(
                "cannot read %s: %s"
                % (relative or ".", redact_paths(error_text(exc), dist_info, directory))
            )
            return
        for name in names:
            source = directory / name
            rel = relative / name
            # A symlink could point outside the .dist-info directory. Skip links
            # instead of copying unrelated files into the image notice tree.
            if os.path.islink(source):
                continue
            if os.path.isdir(source):
                walk(source, rel)
            elif os.path.isfile(source) and LICENSE_NAME.match(name):
                found.append((rel, source))

    walk(dist_info, PurePosixPath())
    found.sort(key=lambda item: item[0].as_posix())
    return found


def safe_relative_path(relative):
    """Turn a dist-info relative path into a safe destination path."""
    parts = []
    for part in relative.parts:
        safe = safe_segment(part, "file")
        if safe not in ("", ".", ".."):
            parts.append(safe)
    if not parts:
        return None
    return Path(*parts)


def is_within(base, candidate):
    """Return True when candidate resolves inside base."""
    try:
        candidate.resolve(strict=False).relative_to(base.resolve())
    except (OSError, ValueError):
        return False
    return True


def copy_license_files(dist_info, destination, output_dir, errors):
    """Copy matching files and return paths relative to the output directory."""
    copied = []
    used = set()
    for relative, source in find_license_files(dist_info, errors):
        safe_relative = safe_relative_path(relative)
        if safe_relative is None:
            errors.append("unsafe license path: %s" % relative.as_posix())
            continue
        target = destination / safe_relative
        if target in used:
            digest = hashlib.sha256(relative.as_posix().encode("utf-8", "replace")).hexdigest()[:8]
            target = target.with_name("%s-%s%s" % (target.stem, digest, target.suffix))
        if target.is_symlink() or not is_within(destination, target):
            errors.append("unsafe license destination: %s" % relative.as_posix())
            continue
        try:
            target.parent.mkdir(parents=True, exist_ok=True)
            if not is_within(destination, target):
                errors.append("unsafe license destination: %s" % relative.as_posix())
                continue
            shutil.copyfile(source, target)
        except OSError as exc:
            errors.append(
                "cannot copy %s: %s"
                % (
                    relative.as_posix(),
                    redact_paths(
                        error_text(exc),
                        dist_info,
                        source,
                        target,
                        destination,
                        output_dir,
                    ),
                )
            )
            continue
        used.add(target)
        copied.append(target.relative_to(output_dir).as_posix())
    return copied



def read_dpkg_versions(path, errors):
    """Read installed package versions from a Debian dpkg status file."""
    versions = {}
    try:
        text = Path(path).read_text(encoding="utf-8", errors="replace")
    except OSError as exc:
        errors.append("cannot read dpkg status: %s" % redact_paths(error_text(exc), path))
        return versions
    for block in re.split(r"\n\s*\n", text):
        fields = {}
        for line in block.splitlines():
            if line.startswith((" ", "\t")):
                continue
            key, separator, value = line.partition(":")
            if separator:
                fields[key.strip()] = value.strip()
        if fields.get("Status") != "install ok installed":
            continue
        name = fields.get("Package")
        if name:
            versions[name] = fields.get("Version") or "unknown"
    return versions


def empty_base_os():
    """Return the base-OS shape for runs that did not enable system collection."""
    return {
        "enabled": False,
        "scope": BASE_OS_SCOPE,
        "packages": [],
        "common_licenses": [],
        "python_interpreter": {"license_files": [], "missing_license_file": True},
        "summary": {
            "packages": 0,
            "with_license_file": 0,
            "without_license_file": 0,
            "common_licenses": 0,
            "python_interpreter_license": False,
        },
        "errors": [],
    }


def copy_system_file(source, target, output_dir, output_label, errors):
    """Copy one regular base-OS file without following symlinks."""
    source = Path(source)
    target = Path(target)
    if source.is_symlink() or not source.is_file():
        return None
    if target.is_symlink() or not is_within(output_dir, target):
        errors.append("unsafe destination for %s" % output_label)
        return None
    try:
        target.parent.mkdir(parents=True, exist_ok=True)
        if target.is_symlink() or not is_within(output_dir, target):
            errors.append("unsafe destination for %s" % output_label)
            return None
        shutil.copyfile(source, target)
    except OSError as exc:
        errors.append("cannot copy %s: %s" % (output_label, redact_paths(error_text(exc), source, target)))
        return None
    return target.relative_to(output_dir).as_posix()


def collect_base_os(output_dir, doc_root, dpkg_status, common_licenses, python_license):
    """Inventory Debian base-OS packages, common licenses and the Python interpreter."""
    output_dir = Path(output_dir)
    errors = []
    root = output_dir / "base-os"
    versions = read_dpkg_versions(dpkg_status, errors)
    packages = []
    for name in sorted(versions):
        source = Path(doc_root) / name / "copyright"
        target = root / "packages" / safe_segment(name) / "copyright"
        copied = copy_system_file(source, target, output_dir, "%s/copyright" % name, errors)
        files = [copied] if copied else []
        packages.append({
            "name": name,
            "version": versions[name],
            "license_files": files,
            "missing_license_file": not files,
        })

    common = []
    common_root = Path(common_licenses)
    try:
        names = sorted(os.listdir(common_root))
    except OSError as exc:
        errors.append("cannot read common licenses: %s" % redact_paths(error_text(exc), common_root))
        names = []
    for name in names:
        source = common_root / name
        if source.is_symlink() or not source.is_file():
            continue
        target = root / "common-licenses" / safe_segment(name, "license")
        copied = copy_system_file(source, target, output_dir, "common-licenses/%s" % name, errors)
        if copied:
            common.append(copied)

    if python_license is None:
        python_license = Path(sys.base_prefix) / ("lib/python%d.%d/LICENSE.txt" % sys.version_info[:2])
    target = root / "python" / "LICENSE.txt"
    copied = copy_system_file(python_license, target, output_dir, "python/LICENSE.txt", errors)
    interpreter_files = [copied] if copied else []

    missing = [package for package in packages if package["missing_license_file"]]
    return {
        "enabled": True,
        "scope": BASE_OS_SCOPE,
        "packages": packages,
        "common_licenses": common,
        "python_interpreter": {
            "license_files": interpreter_files,
            "missing_license_file": not interpreter_files,
        },
        "summary": {
            "packages": len(packages),
            "with_license_file": len(packages) - len(missing),
            "without_license_file": len(missing),
            "common_licenses": len(common),
            "python_interpreter_license": bool(interpreter_files),
        },
        "errors": errors,
    }


def collect(
    output_dir,
    paths=None,
    system=False,
    system_doc_root=DEFAULT_SYSTEM_DOC_ROOT,
    dpkg_status=DEFAULT_DPKG_STATUS,
    common_licenses=DEFAULT_COMMON_LICENSES,
    python_license=None,
):
    """Build the inventory and write the generated files.

    `paths` limits the importlib.metadata search to the given directories. The
    image build uses the default sys.path search; tests pass a fixture tree.
    """
    output_dir = Path(output_dir)
    try:
        output_dir.mkdir(parents=True, exist_ok=True)
    except OSError as exc:
        raise SystemExit("cannot create output directory %s: %s" % (output_dir, error_text(exc)))

    if paths:
        distributions = list(metadata.distributions(path=list(paths)))
    else:
        distributions = list(metadata.distributions())

    entries = [read_distribution(dist) for dist in distributions]
    entries.sort(
        key=lambda entry: (
            entry["name"].casefold(),
            entry["version"],
            entry["name"],
            entry["version"],
            entry["dist_info"].name if entry["dist_info"] is not None else "",
        )
    )

    licenses_root = output_dir / "distributions"
    packages = []
    used_slugs = set()
    for entry in entries:
        name = entry["name"]
        version = entry["version"]
        slug = distribution_slug(name, version)
        if slug in used_slugs:
            counter = 2
            while "%s-%d" % (slug, counter) in used_slugs:
                counter += 1
            slug = "%s-%d" % (slug, counter)
        used_slugs.add(slug)

        destination = licenses_root / slug
        if not is_within(output_dir, destination):
            file_errors = ["unsafe distribution destination"]
        else:
            try:
                destination.mkdir(parents=True, exist_ok=True)
            except OSError as exc:
                file_errors = ["cannot create %s: %s" % (slug, error_text(exc))]
            else:
                file_errors = []
                if not is_within(output_dir, destination):
                    file_errors = ["unsafe distribution destination"]

        license_files = []
        metadata_error = entry["metadata_error"]
        if not file_errors:
            license_files = copy_license_files(
                entry["dist_info"], destination, output_dir, file_errors
            )
        if entry["dist_info"] is None:
            metadata_error = "; ".join(
                filter(None, [metadata_error, "distribution has no .dist-info directory"])
            )

        # Errors that only prevented a copy still leave an explicit missing marker.
        packages.append(
            {
                "name": name,
                "version": version,
                "declared_license": entry["declared_license"],
                "license_expression": entry["license_expression"],
                "license_field": entry["license_field"],
                "classifiers": entry["classifiers"],
                "license_classifiers": entry["license_classifiers"],
                "homepage": entry["homepage"],
                "project_urls": entry["project_urls"],
                "source": entry["source"],
                "license_files": sorted(license_files),
                "missing_license_file": not license_files,
                "metadata_error": metadata_error,
                "license_file_errors": file_errors,
            }
        )

    missing = [
        {"name": package["name"], "version": package["version"]}
        for package in packages
        if package["missing_license_file"]
    ]
    base_os = (
        collect_base_os(output_dir, system_doc_root, dpkg_status, common_licenses, python_license)
        if system
        else empty_base_os()
    )
    inventory = {
        "schema": SCHEMA,
        "generator": GENERATOR,
        "scope": (
            "Python distributions installed in the image, enumerated with "
            "importlib.metadata.distributions()"
        ),
        "packages": packages,
        "summary": {
            "distributions": len(packages),
            "with_license_file": len(packages) - len(missing),
            "without_license_file": len(missing),
        },
        "packages_without_license_file": missing,
        "base_os": base_os,
    }

    inventory_file = output_dir / INVENTORY_NAME
    notices_file = output_dir / NOTICES_NAME
    inventory_file.write_text(
        json.dumps(inventory, indent=2, sort_keys=True, ensure_ascii=False) + "\n",
        encoding="utf-8",
    )
    notices_file.write_text(render_notices(inventory), encoding="utf-8")

    for package in packages:
        if package["metadata_error"]:
            print(
                "collect-python-licenses: %s@%s: %s"
                % (package["name"], package["version"], package["metadata_error"]),
                file=sys.stderr,
            )
        if package["missing_license_file"]:
            print(
                "collect-python-licenses: %s@%s: no license file found in its .dist-info directory"
                % (package["name"], package["version"]),
                file=sys.stderr,
            )
    print(
        "python license inventory: %d distribution(s), %d without a shipped license file"
        % (len(packages), len(missing))
    )
    print("inventory: %s" % inventory_file)
    print("notices: %s" % notices_file)
    return inventory


def render_notices(inventory):
    """Render a readable companion to inventory.json."""
    packages = inventory["packages"]
    missing = [package for package in packages if package["missing_license_file"]]
    counts = {}
    for package in packages:
        label = package["declared_license"] or "UNDECLARED"
        counts[label] = counts.get(label, 0) + 1

    lines = [
        "Python dependency license notices",
        "============================================================",
        "Product: Arcanex Voice Laya image",
        "Distribution count: %d" % len(packages),
        "Distributions without a shipped license file: %d" % len(missing),
        "Scope: every Python distribution installed in the image, enumerated with importlib.metadata.",
        "The machine-readable inventory is inventory.json.",
        "License files copied from each .dist-info directory are listed below and stored",
        "under distributions/<name>-<version>-<digest>/ in this directory.",
        "",
        "Declared license summary",
        "------------------------",
    ]
    for label in sorted(counts):
        lines.append("%s: %d" % (label, counts[label]))
    lines.append("")

    for package in packages:
        lines.append("============================================================")
        lines.append("%s@%s" % (package["name"], package["version"]))
        lines.append("Declared license: %s" % (package["declared_license"] or "UNDECLARED"))
        if package["license_expression"]:
            lines.append("License expression: %s" % package["license_expression"])
        if package["license_field"] and package["license_field"] != package["declared_license"]:
            lines.append("License field: %s" % package["license_field"])
        if package["classifiers"]:
            lines.append("Classifiers:")
            for classifier in package["classifiers"]:
                lines.append("  - %s" % classifier)
        if package["homepage"]:
            lines.append("Homepage: %s" % package["homepage"])
        if package["source"]:
            lines.append("Source: %s" % package["source"])
        if package["project_urls"]:
            lines.append("Project URLs:")
            for label in sorted(package["project_urls"]):
                lines.append("  %s: %s" % (label, package["project_urls"][label]))
        if package["license_files"]:
            lines.append("License files:")
            for path in package["license_files"]:
                lines.append("  - %s" % path)
        else:
            lines.append(
                "No license file was shipped with this distribution in its .dist-info directory."
            )
        if package["metadata_error"]:
            lines.append("Metadata error: %s" % package["metadata_error"])
        if package["license_file_errors"]:
            lines.append("License file errors:")
            for error in package["license_file_errors"]:
                lines.append("  - %s" % error)
        lines.append("")

    if missing:
        lines.append("============================================================")
        lines.append("Distributions without a shipped license file")
        lines.append("============================================================")
        for package in missing:
            lines.append(
                "%s@%s (%s)"
                % (
                    package["name"],
                    package["version"],
                    package["declared_license"] or "UNDECLARED",
                )
            )
        lines.append("")

    lines.append("============================================================")
    lines.append("Base OS and interpreter licenses")
    lines.append("============================================================")
    if not inventory["base_os"]["enabled"]:
        lines.append("Base OS collection was not enabled for this run.")
    else:
        base = inventory["base_os"]
        lines.append("Scope: %s" % base["scope"])
        lines.append("Base OS packages: %d" % base["summary"]["packages"])
        lines.append("Base OS packages without a copyright file: %d" % base["summary"]["without_license_file"])
        lines.append("Common license files: %d" % base["summary"]["common_licenses"])
        lines.append("Python interpreter license: %s" % ("present" if base["summary"]["python_interpreter_license"] else "missing"))
        for package in base["packages"]:
            lines.append("")
            lines.append("%s@%s" % (package["name"], package["version"]))
            if package["license_files"]:
                lines.append("License files:")
                for path in package["license_files"]:
                    lines.append("  - %s" % path)
            else:
                lines.append("No copyright file was found in /usr/share/doc/%s." % package["name"])
        if base["common_licenses"]:
            lines.append("")
            lines.append("Common licenses:")
            for path in base["common_licenses"]:
                lines.append("  - %s" % path)
        lines.append("")
        lines.append("Python interpreter:")
        for path in base["python_interpreter"]["license_files"]:
            lines.append("  - %s" % path)
        if base["python_interpreter"]["missing_license_file"]:
            lines.append("  No interpreter LICENSE.txt was found.")
        for error in base["errors"]:
            lines.append("Base OS error: %s" % error)
    lines.append("")

    return "\n".join(lines).rstrip() + "\n"


def parse_args(argv):
    parser = argparse.ArgumentParser(
        description="Collect license files and an inventory for installed Python distributions."
    )
    parser.add_argument(
        "--output-dir",
        default=DEFAULT_OUTPUT_DIR,
        help="directory for inventory.json, THIRD_PARTY_LICENSES.txt and copied license files",
    )
    parser.add_argument(
        "--path",
        "--metadata-path",
        action="append",
        dest="paths",
        metavar="DIR",
        help="search this metadata path instead of sys.path; repeat for several paths (tests)",
    )
    parser.add_argument(
        "--system",
        action="store_true",
        help="also inventory Debian base-OS packages, common licenses and the Python interpreter",
    )
    parser.add_argument("--system-doc-root", default=DEFAULT_SYSTEM_DOC_ROOT)
    parser.add_argument("--dpkg-status", default=DEFAULT_DPKG_STATUS)
    parser.add_argument("--common-licenses", default=DEFAULT_COMMON_LICENSES)
    parser.add_argument("--python-license", default=None)
    return parser.parse_args(argv)


def main(argv=None):
    args = parse_args(sys.argv[1:] if argv is None else argv)
    collect(
        args.output_dir,
        args.paths,
        system=args.system,
        system_doc_root=args.system_doc_root,
        dpkg_status=args.dpkg_status,
        common_licenses=args.common_licenses,
        python_license=args.python_license,
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
