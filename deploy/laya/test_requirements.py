"""
The Laya image installs Python dependencies by hash (design R12, slice 8a+). Run these tests
without network access or Docker:
  python3 -I -m unittest discover -s deploy/laya -p 'test_*.py'
The `scripts/laya-servico.test.ts` test also runs this command as part of `pnpm test`.

T1 reads both requirements files and the Dockerfile. It checks every pip invocation format,
including `pip`, `pip3`, `pip3.12`, `python -m pip`, and `python3 -I -m pip`. Each install must
require hashes, use wheels only, and use one of the two requirements files. Run `pip check`
after the last install. Join commands in a RUN containing pip with `&&` because `||`, `;`, `|`,
and `&` can mask a failure. Fetch torch only from the CPU index through `--index-url`.
T2 builds a minimal wheel and checks that pip accepts the right hash and rejects the wrong
one using the same options as the Dockerfile.
"""
import base64
import hashlib
import os
import re
import shlex
import subprocess
import sys
import tempfile
import unittest
import zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
HASH = re.compile(r"--hash=sha256:[0-9a-f]{64}")
SPEC = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]*==[A-Za-z0-9.+!_-]+")


def logical_lines(text):
    """Read logical lines as pip does, skipping comments and joining trailing backslash continuations."""
    joined = re.sub(r"\\\n", " ", text)
    lines = []
    for line in joined.splitlines():
        line = re.sub(r"(^|\s)#.*$", "", line).strip()
        if line:
            lines.append(line)
    return lines


def requirements(name):
    """Return each requirement as (name, version, [hashes]) and reject any other format."""
    with open(os.path.join(HERE, name), encoding="utf-8") as f:
        text = f.read()
    out = []
    for line in logical_lines(text):
        spec, *rest = line.split()
        if not SPEC.fullmatch(spec):
            raise AssertionError("%s: requirement has no exact version pin (==): %r" % (name, line))
        bad = [token for token in rest if not HASH.fullmatch(token)]
        if bad:
            raise AssertionError("%s: unexpected token in %s, expected --hash=sha256:<64 hex>: %r" % (name, spec, bad))
        if not rest:
            raise AssertionError("%s: %s is missing --hash" % (name, spec))
        package, version = spec.split("==")
        out.append((package.lower().replace("_", "-"), version, rest))
    return out


PIP_EXE = re.compile(r"pip(?:3(?:\.\d+)?)?")
PIP_WORD = re.compile(r"pip(?![A-Za-z_])")
# Shlex groups runs of `()<>;&|` into one word (`||(`, `)&&(`, `||>`, `;<`, `>||`). Ignore parentheses
# and split left to right, taking the longest match. Command separators are `&&`, `||`, `;`, `|`, and
# `&`. Redirections are `>&`, `<&`, `>|`, `>>`, `<<`, `<<-`, `<>`, `<`, and `>`. Thus `||>` contains
# `||` and `>`, and `>||` contains `>|` and `|`. The Dockerfile has no `SHELL` override, so RUN uses
# `/bin/sh` (dash). It splits `&>` into background `&` and `>`, and `&>>` into `&` and `>>`.
PUNCTUATION = re.compile(r"[()<>;&|]+")
PIECE = re.compile(r"&&|\|\||[<>]&|>\||>>|<<-?|<>|[<>;&|]")
SEPARATORS = {"&&", "||", ";", "|", "&"}


def separators(token):
    """Return the command separators in a token, in order.

    Return an empty list for tokens containing more than punctuation or containing only
    redirections and parentheses."""
    if not PUNCTUATION.fullmatch(token):
        return []
    pieces = PIECE.findall(token.replace("(", "").replace(")", ""))
    return [piece for piece in pieces if piece in SEPARATORS]


REQUIREMENTS = {"requirements-torch.txt", "requirements.txt"}


def dockerfile_runs():
    """Return the command words and intervening operators for each Dockerfile RUN.

    `shlex` honors quoting and splits `&&`, `||`, `;`, `|`, and `&` even next to parentheses
    or redirections, as with `||(true)` and `||>/dev/null`."""
    with open(os.path.join(HERE, "Dockerfile"), encoding="utf-8") as f:
        text = f.read()
    runs = []
    for line in logical_lines(text):
        keyword, _, body = line.partition(" ")
        if keyword.upper() != "RUN":
            continue
        lexer = shlex.shlex(body, posix=True, punctuation_chars=True)
        lexer.whitespace_split = True
        commands, operators, current = [], [], []
        for token in lexer:
            ops = separators(token)
            if ops:
                operators.extend(ops)
                commands.append(current)
                current = []
            else:
                current.append(token)
        commands.append(current)
        runs.append(([c for c in commands if c], operators))
    return text, runs


def pip_commands():
    """Return pip commands in file order as (subcommand, words, RUN operators).

    Recognize `pip`, `pip3`, `pip3.12` (with or without a path), `python -m pip`, `python3 -m pip`,
    `python -I -m pip`, and `-mpip`. The subcommand is the first word after pip without a leading
    hyphen. Every use of `pip` outside comments must match. Unrecognized syntax such as
    `sh -c "pip3 install x"` or a heredoc fails the test."""
    text, runs = dockerfile_runs()
    found = []
    for commands, operators in runs:
        for words in commands:
            for i, word in enumerate(words):
                if PIP_EXE.fullmatch(word.rsplit("/", 1)[-1]) or word == "-mpip":
                    rest = [w for w in words[i + 1:] if not w.startswith("-")]
                    found.append((rest[0] if rest else None, words[i + 1:], operators))
                    break
    seen = len(PIP_WORD.findall("\n".join(logical_lines(text))))
    if seen != len(found):
        raise AssertionError(
            "the Dockerfile mentions pip %d times, but only %d commands were parsed: %r" % (seen, len(found), found)
        )
    return found


def option_value(words, name):
    """Return the value from `--option value` or `--option=value`, or None if absent."""
    for i, word in enumerate(words):
        if word == name and i + 1 < len(words):
            return words[i + 1]
        if word.startswith(name + "="):
            return word[len(name) + 1:]
    return None


class T1Static(unittest.TestCase):
    def test_requirements_have_exact_version_and_hash(self):
        reqs = requirements("requirements.txt")
        self.assertGreater(len(reqs), 1)
        self.assertNotIn("torch", [package for package, _, _ in reqs])

    def test_torch_file_has_only_torch_with_two_hashes(self):
        reqs = requirements("requirements-torch.txt")
        self.assertEqual([package for package, _, _ in reqs], ["torch"])
        _, version, hashes = reqs[0]
        self.assertTrue(version.endswith("+cpu"), version)
        self.assertGreaterEqual(len(set(hashes)), 2, "expect at least two hashes for x86_64 and aarch64")

    def test_dockerfile_installs_only_by_hash(self):
        commands = pip_commands()
        installs = [words for sub, words, _ in commands if sub == "install"]
        for sub, words, operators in commands:
            self.assertIn(sub, ("install", "check"), "unexpected pip subcommand: %r" % words)
            # RUN reports the exit code of the last command, so `pip check || true`, `pip check; true`,
            # `pip check | cat`, and `pip check & true` can hide failure. Only `&&` stops on the first
            # failure.
            others = [op for op in operators if op != "&&"]
            self.assertEqual(others, [], "use only && between commands in a RUN containing pip: %r in %r" % (others, words))
        for words in installs:
            self.assertIn("--require-hashes", words, words)
            self.assertIn("--only-binary=:all:", words, words)
            self.assertIn(option_value(words, "-r"), REQUIREMENTS, "pip install must pass one of the two requirements files to -r: %r" % words)
        self.assertEqual(len(installs), 2, installs)
        torch, rest = installs
        self.assertEqual(option_value(torch, "-r"), "requirements-torch.txt", torch)
        self.assertIn("--no-deps", torch, torch)
        self.assertEqual(option_value(torch, "--index-url"), "https://download.pytorch.org/whl/cpu", torch)
        self.assertFalse(
            [w for w in torch if w.startswith("--extra-index-url")], "torch must come from the CPU index only: %r" % torch
        )
        self.assertEqual(option_value(rest, "-r"), "requirements.txt", rest)

    def test_dockerfile_pip_check_after_last_install(self):
        subs = [sub for sub, _, _ in pip_commands()]
        self.assertIn("install", subs)
        last_install = max(i for i, sub in enumerate(subs) if sub == "install")
        self.assertEqual(subs.count("check"), 1, "expected exactly one pip check after the last install: %r" % subs)
        self.assertGreater(subs.index("check"), last_install, "pip check precedes the last install: %r" % subs)


def make_wheel(folder):
    """Build a minimal wheel (METADATA, WHEEL, RECORD) and return its hash."""
    name, version = "deskvoice_hashprobe", "1.0"
    dist = "%s-%s.dist-info" % (name, version)
    files = {
        "%s.py" % name: b"VALUE = 1\n",
        dist + "/METADATA": b"Metadata-Version: 2.1\nName: deskvoice-hashprobe\nVersion: 1.0\n",
        dist + "/WHEEL": b"Wheel-Version: 1.0\nGenerator: deskvoice-test\nRoot-Is-Purelib: true\nTag: py3-none-any\n",
    }
    record = ""
    for path, data in files.items():
        digest = base64.urlsafe_b64encode(hashlib.sha256(data).digest()).rstrip(b"=").decode()
        record += "%s,sha256=%s,%d\n" % (path, digest, len(data))
    record += dist + "/RECORD,,\n"
    files[dist + "/RECORD"] = record.encode()
    path = os.path.join(folder, "%s-%s-py3-none-any.whl" % (name, version))
    with zipfile.ZipFile(path, "w") as z:
        for member, data in files.items():
            z.writestr(member, data)
    with open(path, "rb") as f:
        return hashlib.sha256(f.read()).hexdigest()


class T2WrongHashFails(unittest.TestCase):
    def setUp(self):
        probe = subprocess.run([sys.executable, "-I", "-m", "pip", "--version"], capture_output=True, text=True)
        if probe.returncode != 0:
            self.fail("T2 requires pip in %s. Restore pip and rerun the test: %s" % (sys.executable, probe.stderr.strip()))

    def install(self, folder, digest):
        req = os.path.join(folder, "req.txt")
        with open(req, "w") as f:
            f.write("deskvoice-hashprobe==1.0 --hash=sha256:%s\n" % digest)
        target = tempfile.mkdtemp(dir=folder)
        env = dict(os.environ, PIP_NO_CACHE_DIR="1", PIP_DISABLE_PIP_VERSION_CHECK="1", PIP_CONFIG_FILE=os.devnull)
        return subprocess.run(
            [sys.executable, "-I", "-m", "pip", "install", "--require-hashes", "--only-binary=:all:", "--no-deps",
             "--no-index", "--find-links", folder, "--target", target, "-r", req],
            capture_output=True, text=True, env=env, timeout=120,
        )

    def test_right_hash_installs_and_wrong_hash_stops(self):
        with tempfile.TemporaryDirectory() as folder:
            digest = make_wheel(folder)
            ok = self.install(folder, digest)
            self.assertEqual(ok.returncode, 0, ok.stdout + ok.stderr)
            wrong = digest[:-1] + ("0" if digest[-1] != "0" else "1")
            bad = self.install(folder, wrong)
            self.assertNotEqual(bad.returncode, 0, bad.stdout + bad.stderr)
            self.assertIn("DO NOT MATCH THE HASHES", bad.stderr)
            self.assertIn(wrong, bad.stderr)
            self.assertIn(digest, bad.stderr)


if __name__ == "__main__":
    unittest.main()
