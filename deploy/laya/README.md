# Laya image

This optional image serves the local decision model on the internal Compose network. It is
disabled by default and starts through the `laya` Compose profile. Build it locally with
`docker compose --profile laya build laya` from `deploy/`.

The build pins the base image by digest, Python wheels by hash in
`requirements-torch.txt` and `requirements.txt`, and the model by `weights.sha256`. The
container loads the verified weights offline. The server source is `server.py`; the image
does not run Laya's bundled server.

## Licenses and notices

- `/usr/share/licenses/arcanex-voice/LICENSE` — combined repository MIT license, synchronized
  from the root [`LICENSE`](../../LICENSE) through `LICENSE-ARCANEX`;
- `/usr/share/licenses/arcanex-voice/THIRD_PARTY_NOTICES.md` — image-specific third-party
  notice;
- `/usr/share/licenses/laya/LICENSE` — Apache License 2.0 for the model and `laya` package;
- `/usr/share/licenses/arcanex-voice/python/inventory.json` — generated machine-readable Python
  distribution inventory;
- `/usr/share/licenses/arcanex-voice/python/THIRD_PARTY_LICENSES.txt` — generated readable
  Python notice, including distributions without a license file;
- `/usr/share/licenses/arcanex-voice/python/distributions/` — license and notice files copied
  from each installed `.dist-info` directory;
- `/usr/share/licenses/arcanex-voice/python/base-os/` — Debian base-OS copyright files from
  `/usr/share/doc`, the files in `/usr/share/common-licenses`, and the Python interpreter
  `LICENSE.txt`.

The Python inventory is generated during the image build by `collect-python-licenses.py` with
`importlib.metadata`, after pip installs the pinned dependencies. It records the package name,
version, declared license, classifiers, project and home URLs, source, copied license-file
paths relative to `/usr/share/licenses/arcanex-voice/python/`, and an explicit missing-license
marker. The image build uses `--system`, so the inventory also records the Debian base-OS packages
read from `/var/lib/dpkg/status`, their copyright files, the common licenses and the Python
interpreter license. See the root
[`THIRD_PARTY_NOTICES.md`](../../THIRD_PARTY_NOTICES.md) and [`CREDITS.md`](../../CREDITS.md) for
provenance.

Run the local tests without network access or Docker:

```sh
python3 -I -m unittest discover -s deploy/laya -p 'test_*.py'
```
