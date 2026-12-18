# Laya serves the optional local decision model on the internal Compose network.
# To build locally, run docker compose --profile laya build laya from deploy/.
# Build inputs are pinned by base-image digest, Python wheel hashes, and the weight
# revision and checksums. The running container loads the weights offline.

FROM python:3.12.16-slim-bookworm@sha256:935c3c5b12357a7e10caa9c1e6ca5692344d97cf229832ef584be2cec9fc03df AS laya

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    HF_HOME=/opt/laya/hf

WORKDIR /opt/laya

# Install CPU-only PyTorch from its own index, then the remaining wheels from PyPI.
# Require hashes and wheels for both installs. pip check validates the installed dependencies.
COPY requirements-torch.txt requirements.txt ./
RUN pip install --require-hashes --only-binary=:all: --no-deps --index-url https://download.pytorch.org/whl/cpu -r requirements-torch.txt \
 && pip install --require-hashes --only-binary=:all: -r requirements.txt \
 && pip check

# Verify the multilingual checkpoint and assign its cache to the runtime user.
# Inherited measurements used this checkpoint in the November 15, 2026 benchmark.
ENV LAYA_REVISION=e333cb7c823cd1787276228260f56d02fbf5180b
COPY weights.sha256 ./
RUN python -I -c "from huggingface_hub import snapshot_download; print(snapshot_download('convaiinnovations/laya', revision='${LAYA_REVISION}', allow_patterns=['multilingual/rl_agent_config.json', 'multilingual/model.safetensors', 'multilingual/tokenizer/*', 'multilingual/encoder/*']))" > /tmp/weights-dir \
 && cd "$(cat /tmp/weights-dir)" && sha256sum -c /opt/laya/weights.sha256 \
 && rm /tmp/weights-dir \
 && chown -R 10001 /opt/laya/hf

# Fail at startup if the expected weights are missing. Do not fetch them at runtime.
ENV HF_HUB_OFFLINE=1 \
    TRANSFORMERS_OFFLINE=1 \
    HF_HUB_DISABLE_TELEMETRY=1

COPY server.py ./
RUN useradd --system --uid 10001 --home-dir /opt/laya --shell /usr/sbin/nologin laya \
 && python -I -m py_compile server.py

# Inventory the installed Python distributions after pip has installed them. The collector
# writes inventory.json, THIRD_PARTY_LICENSES.txt and the copied .dist-info license files.
COPY collect-python-licenses.py /usr/local/bin/collect-python-licenses.py
RUN python -I /usr/local/bin/collect-python-licenses.py --output-dir /usr/share/licenses/arcanex-voice/python

# The combined repository MIT license is a synchronized copy of the root LICENSE and preserves
# both the inherited DeskVoice notice and the ARCANEX notice. Keep LICENSE-ARCANEX in sync.
COPY LICENSE-ARCANEX /usr/share/licenses/arcanex-voice/LICENSE
# Preserve the inherited DeskVoice license that predates the combined repository license.
COPY LICENSE /usr/share/licenses/arcanex-voice/LICENSE-DeskVoice
COPY THIRD_PARTY_NOTICES.md /usr/share/licenses/arcanex-voice/THIRD_PARTY_NOTICES.md
# Convai Innovations licenses the pinned model weights under Apache 2.0 in the model card.
# This copy of the Apache license comes from the publisher's laya 0.4.31 wheel.
COPY LICENSE-LAYA-APACHE-2.0 /usr/share/licenses/laya/LICENSE
USER laya

EXPOSE 8000
CMD ["python", "-I", "-u", "/opt/laya/server.py"]
