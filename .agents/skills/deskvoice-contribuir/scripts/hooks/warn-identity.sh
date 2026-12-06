#!/usr/bin/env bash
# Warn if GitHub cannot credit the commit to its author.
#
# A direct commit on a VPS may use `root@vps-…`, which GitHub cannot associate with the contributor's
# profile. The pre-commit hook calls this check. It warns and always exits with 0.
#
# Use the identity that Git will record via `git var GIT_AUTHOR_IDENT`. It considers
# `GIT_AUTHOR_EMAIL`, `git -c user.email=…`, and `git config` in that order. Reading only `git config
# user.email` missed root addresses set in the environment and warned even when the environment
# supplied a valid email address.
set -uo pipefail

ident="$(git var GIT_AUTHOR_IDENT 2>/dev/null)"
status=$?

name=""
email=""
if [ "$status" -eq 0 ]; then
  # Format: "Name <email> 1700000000 -0300". The email starts at the last < and ends at the next >.
  name="${ident%% <*}"
  email="${ident##*<}"
  email="${email%%>*}"
fi

if [ -z "$email" ]; then
  echo "warning: Git has no author email (GIT_AUTHOR_EMAIL or user.email). GitHub cannot credit this commit to your profile." >&2
  echo "       git config --global user.email \"<your GitHub account email>\"" >&2
  exit 0
fi
case "$email" in
  root@* | *@localhost | *@vps* | *@srv* | *@*.local)
    echo "warning: Git will record the machine identity '${name:-?} <$email>' as the author." >&2
    echo "       To credit this work to your profile: git config --global user.email \"<your GitHub account email>\"" >&2
    echo "       If you set GIT_AUTHOR_EMAIL, update it as well. It takes precedence over Git configuration." >&2
    ;;
esac
exit 0
