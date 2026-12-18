# Third-party notices — Laya image

This notice ships with the optional `deskvoice-laya` image built from `deploy/laya/`. It
supplements the repository's `LICENSE` and `THIRD_PARTY_NOTICES.md`; it does not replace them.

## Model weights

The image contains the unmodified multilingual checkpoint from
[`convaiinnovations/laya`](https://huggingface.co/convaiinnovations/laya) at revision
`e333cb7c823cd1787276228260f56d02fbf5180b`. Convai Innovations licenses the pinned model
weights under Apache 2.0 in the model card. The checkpoint was trained on
[JHU CLSP's mmBERT-base](https://huggingface.co/jhu-clsp/mmBERT-base) encoder under the MIT
License. The image verifies the files against `deploy/laya/weights.sha256` before loading.
The Apache License 2.0 text at `/usr/share/licenses/laya/LICENSE` is the publisher's copy from
the `laya` 0.4.31 wheel.

## Python packages

The image installs `laya` 0.4.31 and its dependencies from the pinned, hashed files
`requirements.txt` and `requirements-torch.txt`. Each package retains its own license. During
the image build, `collect-python-licenses.py` enumerates every installed distribution with
`importlib.metadata` and writes:

- `/usr/share/licenses/arcanex-voice/python/inventory.json` — machine-readable inventory with
  the package name, version, declared license, classifiers, project and home URLs, source,
  copied license-file paths relative to this directory and an explicit missing-license
  marker;
- `/usr/share/licenses/arcanex-voice/python/THIRD_PARTY_LICENSES.txt` — human-readable notice;
- `/usr/share/licenses/arcanex-voice/python/distributions/` — license and notice files copied
  from each distribution's `.dist-info` directory.

Distributions that ship no license file are listed explicitly in both generated files instead
of being silently omitted.

The build passes `--system`, so the collector also records every installed Debian base-OS package
from `/var/lib/dpkg/status`, copies its `/usr/share/doc/<package>/copyright`, copies the texts in
`/usr/share/common-licenses`, and copies the Python interpreter's `LICENSE.txt`. The generated
inventory and notice are the complete base-OS manifest for this image; the copied files are under
`/usr/share/licenses/arcanex-voice/python/base-os/`. Base OS packages without a copyright file,
or a missing interpreter license, are recorded explicitly and fail the image gate.

## Laya server

The combined repository MIT license with the inherited and project copyright
notices is `/usr/share/licenses/arcanex-voice/LICENSE`. The model weights remain under Apache 2.0.
See the repository `CREDITS.md` for upstream attribution.
