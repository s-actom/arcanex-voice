#!/usr/bin/env bash
# get.sh downloads or reuses the checkout without forwarding unread `curl | bash` input to installer
# prompts.
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
set +e
# Use real Git to clone a local fixture repository without a network.
REAL_PATH="${PATH#"$TEST_DIR/fake:"}"
real_git="$(PATH="$REAL_PATH" command -v git || true)"
if [ -z "$real_git" ]; then echo "  10-get.sh: SKIPPED (Git is unavailable on this host)"; finish; fi

origin="$SANDBOX/origin"; mkdir -p "$origin/install"
cat > "$origin/install/install.sh" <<'STUB'
#!/usr/bin/env bash
echo "INSTALADOR args=[$*]"
if [ -t 0 ]; then echo "entrada=terminal"; else echo "entrada=$(cat | wc -c | tr -d ' ') bytes"; fi
STUB
( cd "$origin" && "$real_git" init -q -b main && "$real_git" add . && "$real_git" -c user.email=t@example.com -c user.name=t commit -qm stub ) >/dev/null 2>&1
# Pipe the script as in `curl | bash`, with extra input after it. Bash reads in blocks, so leave
# more than a block of comment lines to catch any leakage of unread input to the installer.
stream() { cat "$KIT/get.sh"; awk 'BEGIN { for (i = 0; i < 6000; i++) print "# sobra do download que nao pode virar resposta do instalador" }'; }
# When the pipe reader ends, the producer of the extra input is interrupted. That is not a get.sh
# failure.
get() { { stream 2>/dev/null || true; } | PATH="$REAL_PATH" DESKVOICE_REPO="$origin" DESKVOICE_REF=main DESKVOICE_DIR="$1" bash -s -- "${@:2}" 2>&1; }

# Pass the script on stdin as in the README and use --yes to run without prompts.
target="$SANDBOX/alvo"
out="$(get "$target" --yes --dry-run)"; equal "download and installer exit with status 0" 0 "$?"
check "clone into the requested directory" test -f "$target/install/install.sh"
contains "forward arguments to the installer" "$out" "INSTALADOR args=[--yes --dry-run]"
contains "keep download output out of installer stdin" "$out" "entrada=0 bytes"

# Running a second time reuses the existing checkout.
out="$(get "$target" --yes)"; equal "second run exits with status 0" 0 "$?"
contains "second run reports reuse of the checkout" "$out" "Using the existing Arcanex Voice checkout"
contains "second run invokes the installer" "$out" "INSTALADOR args=[--yes]"

# The default installer must refuse a checkout whose origin belongs to another project.
out="$(cat "$KIT/get.sh" | PATH="$REAL_PATH" DESKVOICE_REPO= DESKVOICE_DIR="$target" bash -s -- --yes 2>&1)"
equal "default upstream mismatch exits with an error" 1 "$?"
contains "default upstream mismatch identifies the directory" "$out" "$target is a Git checkout with a different origin"
lacks "default upstream mismatch does not start the installer" "$out" "INSTALADOR"

# Leave an existing directory alone if it is not an Arcanex Voice checkout.
mkdir -p "$SANDBOX/ocupada"; echo importante > "$SANDBOX/ocupada/arquivo.txt"
out="$(get "$SANDBOX/ocupada" --yes)"; equal "unrelated directory exits with an error" 1 "$?"
contains "unrelated directory error gives recovery steps" "$out" "DESKVOICE_DIR="
equal "leave unrelated directory contents intact" importante "$(cat "$SANDBOX/ocupada/arquivo.txt")"
lacks "do not run the installer in an unrelated directory" "$out" "INSTALADOR"

# A nonexistent repository gives a clear error without leaving a partial installation directory.
out="$(cat "$KIT/get.sh" | PATH="$REAL_PATH" DESKVOICE_REPO="$SANDBOX/nao-existe" DESKVOICE_DIR="$SANDBOX/falhou" bash -s -- --yes 2>&1)"; equal "failed download exits with an error" 1 "$?"
contains "failed download gives recovery steps" "$out" "Check the VPS internet connection"
refuse "failed download leaves no partial installer" test -f "$SANDBOX/falhou/install/install.sh"

# Without DESKVOICE_REF, use the latest published release rather than main HEAD.
( cd "$origin" && "$real_git" tag v0.1.0 && "$real_git" tag v0.2.0-rc.1 && echo novo > depois-da-versao && "$real_git" add . && "$real_git" -c user.email=t@example.com -c user.name=t commit -qm depois ) >/dev/null 2>&1
tagged="$SANDBOX/alvo-versao"
out="$({ stream 2>/dev/null || true; } | PATH="$REAL_PATH" DESKVOICE_REPO="$origin" DESKVOICE_DIR="$tagged" bash -s -- --yes 2>&1)"; equal "default release exits with status 0" 0 "$?"
contains "default release identifies the downloaded version" "$out" "Downloaded version: 0.1.0"
check "default release uses the tagged code instead of main HEAD" test ! -e "$tagged/depois-da-versao"
onmain="$SANDBOX/alvo-main"
out="$(get "$onmain" --yes)"; check "requested branch uses that branch’s HEAD" test -e "$onmain/depois-da-versao"

# On AlmaLinux or Rocky with dnf and no apt-get or Git, install Git through dnf. Limit PATH to the
# tools get.sh uses. The dnf stub installs a wrapper for real Git.
nogit="$SANDBOX/sem-git"; mkdir -p "$nogit"
for tool in bash env id cat wc tr grep head; do ln -s "$(PATH="$REAL_PATH" command -v "$tool")" "$nogit/$tool"; done
cp "$TEST_DIR/fake/sudo" "$nogit/sudo"
cat > "$nogit/dnf" <<DNF
#!$(PATH="$REAL_PATH" command -v bash)
echo "dnf \$*" >> "$FAKE_DIR/calls.log"
printf '#!/bin/sh\nPATH="%s" exec "%s" "\$@"\n' "$REAL_PATH" "$real_git" > "$nogit/git"; $(PATH="$REAL_PATH" command -v chmod) +x "$nogit/git"
DNF
chmod +x "$nogit/dnf"
: > "$FAKE_DIR/calls.log"
out="$({ stream 2>/dev/null || true; } | PATH="$nogit" DESKVOICE_REPO="$origin" DESKVOICE_REF=main DESKVOICE_DIR="$SANDBOX/alvo-dnf" "$nogit/bash" -s -- --yes 2>&1)"
equal "missing Git with dnf available exits with status 0" 0 "$?"
contains "missing Git with dnf available announces installation" "$out" "Installing Git, the only prerequisite for the installer"
equal "missing Git with dnf available installs Git through dnf" 1 "$(grep -c '^dnf install -y -q git$' "$FAKE_DIR/calls.log")"
if [ "$(id -u)" != 0 ]; then equal "missing Git with dnf as non-root runs it through sudo" 1 "$(grep -c '^sudo dnf install -y -q git$' "$FAKE_DIR/calls.log")"; fi
check "after installing Git through dnf, clone and invoke the installer" test -f "$SANDBOX/alvo-dnf/install/install.sh"
contains "after installing Git through dnf, invoke the installer" "$out" "INSTALADOR args=[--yes]"
finish
