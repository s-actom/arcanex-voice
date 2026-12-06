"""
Noise-reduction benchmark worker (scripts/bancada-de-voz/reducao-de-ruido.ts).

Run one candidate per CPU process in a separate virtual environment outside the repository and
product. Exchange newline-delimited JSON:
  argument  candidate: speexdsp | rnnoise | deepfilternet | deepfilternet-fluxo
  startup   {"tipo":"pronto","taxa":8000|48000,"quadro":<samples>,"lookahead":<samples>,"versao":"...","fluxo":true|false}
            or {"tipo":"nao_instalou","motivo":"..."} followed by exit
  input     {"id":"...","b64":"<mono PCM16 at candidate sample rate>","pedaco":<samples, optional>}
  output    {"id":"...","b64":"<mono PCM16 at the same sample rate>","cpu_s":<process CPU seconds>,
             "pedacos":[[<wall seconds>,<CPU seconds>], ...] (only with "pedaco"),
             "lentidoes":n,"refeitos":n,"sem_aviso":bool (only for deepfilternet-fluxo)}

Reset state for each audio clip to simulate a new call. Measure process CPU across all threads
with `time.process_time` during processing only. Exclude model load time. Use one compute thread
(`torch.set_num_threads(1)`) to report single-core CPU usage.

Streaming (slice 4b): with `pedaco`, pass chunks one at a time (the bridge uses 20 ms), preserve
state between chunks, and time each chunk separately. Only candidates with `"fluxo": true` accept
`pedaco`. The torch `deepfilternet` processes the whole clip and has no streaming measurement.

`lookahead` is the audio beyond the current frame a candidate needs before producing output. It
may be absent from the whole-clip measurement because DeepFilterNet aligns output internally.
Add lookahead to the delay measured by correlation.
"""
import base64
import json
import os
import sys
import time

os.environ.setdefault("OMP_NUM_THREADS", "1")
os.environ.setdefault("MKL_NUM_THREADS", "1")

import numpy as np  # noqa: E402


def falar(objeto):
    sys.stdout.write(json.dumps(objeto, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def versao(pacote):
    try:
        from importlib.metadata import version

        return f"{pacote} {version(pacote)}"
    except Exception:  # noqa: BLE001
        return pacote


class Speexdsp:
    """SpeexDSP noise suppression at its native 8 kHz rate and default library level."""

    taxa = 8000
    quadro = 80  # 10 ms
    lookahead = 0

    def __init__(self):
        from speexdsp_ns import NoiseSuppression

        self.criar = lambda: NoiseSuppression.create(self.quadro, self.taxa)
        self.versao = versao("speexdsp-ns")

    def processar(self, x):
        ns = self.criar()
        n = len(x)
        pad = (-n) % self.quadro
        x = np.concatenate([x, np.zeros(pad, dtype=np.int16)])
        out = bytearray()
        for i in range(0, len(x), self.quadro):
            out += ns.process(x[i : i + self.quadro].tobytes())
        return np.frombuffer(bytes(out), dtype=np.int16)[:n]


def em_pedacos(x, pedaco, abrir, passo, fechar):
    """
    Process `x` in chunks of `pedaco` samples using state from `abrir()`.
    `passo(estado, pedaco)` returns a chunk of the same size. Time each chunk separately using
    wall-clock and process CPU time.
    """
    n = len(x)
    x = np.concatenate([x, np.zeros((-n) % pedaco, dtype=np.int16)])
    estado = abrir()
    saidas, tempos = [], []
    try:
        for i in range(0, len(x), pedaco):
            r0, c0 = time.perf_counter(), time.process_time()
            saidas.append(passo(estado, x[i : i + pedaco]))
            tempos.append([time.perf_counter() - r0, time.process_time() - c0])
    finally:
        fechar(estado)
    return np.concatenate(saidas)[:n], tempos


class Rnnoise:
    """RNNoise C library through `pyrnnoise`, called one frame at a time at 48 kHz."""

    taxa = 48000
    lookahead = 0
    fluxo = True

    def __init__(self):
        import ctypes

        from pyrnnoise import rnnoise

        self.ctypes = ctypes
        self.lib = rnnoise.lib
        self.quadro = int(rnnoise.FRAME_SIZE)
        self.versao = versao("pyrnnoise")

    def processar(self, x):
        ctypes = self.ctypes
        estado = self.lib.rnnoise_create(None)
        try:
            n = len(x)
            pad = (-n) % self.quadro
            f = np.concatenate([x, np.zeros(pad, dtype=np.int16)]).astype(np.float32)
            out = np.empty_like(f)
            buf = np.empty(self.quadro, dtype=np.float32)
            ptr = buf.ctypes.data_as(ctypes.POINTER(ctypes.c_float))
            for i in range(0, len(f), self.quadro):
                buf[:] = f[i : i + self.quadro]
                self.lib.rnnoise_process_frame(estado, ptr, ptr)
                out[i : i + self.quadro] = buf
            return np.clip(np.round(out[:n]), -32768, 32767).astype(np.int16)
        finally:
            self.lib.rnnoise_destroy(estado)

    def processar_em_fluxo(self, x, pedaco):
        """Process `pedaco`-sample chunks in 10 ms frames and carry remaining samples to the next chunk."""
        ctypes = self.ctypes
        q = self.quadro
        buf = np.empty(q, dtype=np.float32)
        ptr = buf.ctypes.data_as(ctypes.POINTER(ctypes.c_float))

        def abrir():
            # Buffer input until a full frame and hold completed output until sent. Start with one
            # silent frame if the chunk is not a multiple of the frame size.
            return {"st": self.lib.rnnoise_create(None), "ent": np.zeros(0, np.float32), "sai": np.zeros(0 if pedaco % q == 0 else q, np.float32)}

        def passo(e, p):
            e["ent"] = np.concatenate([e["ent"], p.astype(np.float32)])
            prontos = []
            while len(e["ent"]) >= q:
                buf[:] = e["ent"][:q]
                e["ent"] = e["ent"][q:]
                self.lib.rnnoise_process_frame(e["st"], ptr, ptr)
                prontos.append(buf.copy())
            e["sai"] = np.concatenate([e["sai"], *prontos])
            out, e["sai"] = e["sai"][: len(p)], e["sai"][len(p) :]
            return np.clip(np.round(out), -32768, 32767).astype(np.int16)

        return em_pedacos(x, pedaco, abrir, passo, lambda e: self.lib.rnnoise_destroy(e["st"]))


class Deepfilternet:
    """DeepFilterNet3 with default package weights at 48 kHz. Process the entire clip in one batch."""

    taxa = 48000
    fluxo = False

    def __init__(self):
        import torch

        torch.set_num_threads(1)
        torch.set_num_interop_threads(1)
        from df.enhance import enhance, init_df

        self.torch = torch
        self.enhance = enhance
        self.modelo, self.df, _ = init_df(log_level="ERROR")
        self.quadro = int(self.df.hop_size())
        from df.config import config

        la = max(config("conv_lookahead", cast=int, section="deepfilternet", default=0), config("df_lookahead", cast=int, section="df", default=0))
        self.lookahead = la * self.quadro
        self.versao = versao("deepfilternet") + ", DeepFilterNet3"

    def processar(self, x):
        torch = self.torch
        audio = torch.from_numpy(x.astype(np.float32) / 32768.0).unsqueeze(0)
        with torch.no_grad():
            # With pad=False, STFT delays output. The benchmark measures the delay by correlation.
            y = self.enhance(self.modelo, self.df, audio, pad=False)[0].numpy()
        y = np.concatenate([y, np.zeros(max(0, len(x) - len(y)), dtype=y.dtype)])[: len(x)]
        return np.clip(np.round(y * 32768.0), -32768, 32767).astype(np.int16)


class DeepfilternetFluxo:
    """
    Run realtime DeepFilterNet through the upstream LADSPA plugin for that release
    (`libdeep_filter_ladspa-<version>-x86_64-unknown-linux-gnu.so`, set in BANCADA_DF_LADSPA). The
    Rust `deep_filter` implementation (tract) processes one 10 ms frame at a time on its own
    thread. The published plugin uses the low-latency DeepFilterNet3 model (`default-model-ll`
    in the plugin’s Cargo.toml). The torch package uses a different DeepFilterNet3 model.

    Keep library control defaults (`RuntimeParams::default_with_ch`): 100 dB for unlimited
    attenuation, thresholds of −10, 30, and 20 dB, and no post-filter. Set “Min Processing Buffer”
    to one frame because zero lets the plugin trim one frame of delay after 1000 calls.

    Start a child process with a fresh instance for each clip, as for a new call. Discarding an
    instance leaves the plugin thread running, so stop it by exiting its child process. Exclude
    the child’s model load time from the measurements.

    When processing a chunk takes longer than its audio, the plugin warns “Underrun” and adds
    one frame of delay mid-clip. The existing timing alignment then becomes invalid. Retry the
    clip up to `TENTATIVAS` times and use an attempt without warnings for the benchmark. Report
    the warnings and chunk timings from all attempts in the CPU table.
    """

    taxa = 48000
    lookahead = 0
    fluxo = True
    quadro = 480
    TENTATIVAS = 4

    def __init__(self):
        import ctypes
        import hashlib
        import re

        caminho = os.environ.get("BANCADA_DF_LADSPA", "")
        if not caminho or not os.path.isfile(caminho):
            raise RuntimeError("BANCADA_DF_LADSPA must point to the plugin. See the benchmark README.")
        self.ctypes = ctypes
        c = ctypes

        class Dica(c.Structure):
            _fields_ = [("HintDescriptor", c.c_int), ("LowerBound", c.c_float), ("UpperBound", c.c_float)]

        class Descritor(c.Structure):
            pass

        Descritor._fields_ = [
            ("UniqueID", c.c_ulong), ("Label", c.c_char_p), ("Properties", c.c_int),
            ("Name", c.c_char_p), ("Maker", c.c_char_p), ("Copyright", c.c_char_p),
            ("PortCount", c.c_ulong), ("PortDescriptors", c.POINTER(c.c_int)),
            ("PortNames", c.POINTER(c.c_char_p)), ("PortRangeHints", c.POINTER(Dica)),
            ("ImplementationData", c.c_void_p),
            ("instantiate", c.CFUNCTYPE(c.c_void_p, c.POINTER(Descritor), c.c_ulong)),
            ("connect_port", c.CFUNCTYPE(None, c.c_void_p, c.c_ulong, c.POINTER(c.c_float))),
            ("activate", c.CFUNCTYPE(None, c.c_void_p)),
            ("run", c.CFUNCTYPE(None, c.c_void_p, c.c_ulong)),
            ("run_adding", c.c_void_p), ("set_run_adding_gain", c.c_void_p),
            ("deactivate", c.CFUNCTYPE(None, c.c_void_p)),
            ("cleanup", c.CFUNCTYPE(None, c.c_void_p)),
        ]
        # Load only the library in the parent and create no instances or threads there, so each audio
        # job can safely fork.
        lib = c.CDLL(caminho)
        lib.ladspa_descriptor.restype = c.POINTER(Descritor)
        lib.ladspa_descriptor.argtypes = [c.c_ulong]
        d = lib.ladspa_descriptor(0).contents
        if d.Label != b"deep_filter_mono":
            raise RuntimeError(f"unexpected plugin: {d.Label!r}")
        self.lib, self.d = lib, d
        with open(caminho, "rb") as f:
            sha = hashlib.sha256(f.read()).hexdigest()[:12]
        m = re.search(r"ladspa-(\d+\.\d+\.\d+)", os.path.basename(caminho))
        self.versao = f"plugin LADSPA {m.group(1) if m else '?'} (sha256 {sha}), low-latency DeepFilterNet3"

    def _no_filho(self, x, pedaco):
        """Run chunks through a fresh instance in the child process and return output and timings."""
        c, d = self.ctypes, self.d
        h = d.instantiate(c.byref(d), self.taxa)
        if not h:
            raise RuntimeError("the plugin failed to open at 48 kHz")
        controles = {
            b"Attenuation Limit (dB)": 100.0,
            b"Min processing threshold (dB)": -10.0,
            b"Max ERB processing threshold (dB)": 30.0,
            b"Max DF processing threshold (dB)": 20.0,
            b"Min Processing Buffer (frames)": 1.0,
            b"Post Filter Beta": 0.0,
        }
        valores = []
        for k in range(d.PortCount):
            nome = d.PortNames[k]
            if nome in controles:
                v = c.c_float(controles.pop(nome))
                valores.append(v)
                d.connect_port(h, k, c.pointer(v))
        if controles:
            raise RuntimeError(f"controls missing from the plugin: {list(controles)}")
        ent = np.zeros(pedaco, np.float32)
        sai = np.zeros(pedaco, np.float32)
        d.connect_port(h, 0, ent.ctypes.data_as(c.POINTER(c.c_float)))
        d.connect_port(h, 1, sai.ctypes.data_as(c.POINTER(c.c_float)))
        d.activate(h)

        def passo(_, p):
            ent[:] = p.astype(np.float32) / 32768.0
            d.run(h, pedaco)
            return np.clip(np.round(sai * 32768.0), -32768, 32767).astype(np.int16)

        return em_pedacos(x, pedaco, lambda: None, passo, lambda _: None)

    def _uma_vez(self, x, pedaco):
        """Process one clip per child and return output, timings, and the plugin underrun count."""
        import pickle

        r, w = os.pipe()
        er, ew = os.pipe()
        sys.stdout.flush()
        sys.stderr.flush()
        pid = os.fork()
        if pid == 0:
            codigo = 0
            try:
                os.close(r)
                os.close(er)
                os.dup2(ew, 2)
                dados = pickle.dumps(self._no_filho(x, pedaco))
                with os.fdopen(w, "wb") as f:
                    f.write(dados)
            except BaseException as erro:  # noqa: BLE001
                os.write(2, f"child process: {type(erro).__name__}: {erro}\n".encode())
                codigo = 1
            os._exit(codigo)
        os.close(w)
        os.close(ew)
        with os.fdopen(r, "rb") as f:
            dados = f.read()
        with os.fdopen(er, "rb") as f:
            erros = f.read()
        _, status = os.waitpid(pid, 0)
        if erros:
            sys.stderr.write(erros.decode(errors="replace"))
        if status != 0 or not dados:
            raise RuntimeError(f"the plugin subprocess exited with status {status}: {erros.decode(errors='replace')[-300:]}")
        y, tempos = pickle.loads(dados)
        return y, tempos, erros.count(b"Underrun detected")

    def processar_em_fluxo(self, x, pedaco):
        todos, lentidoes = [], 0
        for tentativa in range(self.TENTATIVAS):
            y, tempos, avisos = self._uma_vez(x, pedaco)
            todos += tempos
            lentidoes += avisos
            if avisos == 0:
                break
        # Include all attempts in CPU timing and use the last output. Omit warnings when an attempt
        # succeeded. `refeitos` counts retry attempts.
        self.ultimo = {"lentidoes": lentidoes, "refeitos": tentativa, "sem_aviso": avisos == 0}
        return y, todos

    def processar(self, x):
        y, _ = self.processar_em_fluxo(x, 960)
        return y


CANDIDATOS = {"speexdsp": Speexdsp, "rnnoise": Rnnoise, "deepfilternet": Deepfilternet, "deepfilternet-fluxo": DeepfilternetFluxo}


def main():
    nome = sys.argv[1] if len(sys.argv) > 1 else ""
    if nome not in CANDIDATOS:
        falar({"tipo": "nao_instalou", "motivo": f"unknown candidate: {nome}"})
        return
    try:
        candidato = CANDIDATOS[nome]()
    except Exception as erro:  # noqa: BLE001
        falar({"tipo": "nao_instalou", "motivo": f"{type(erro).__name__}: {erro}"})
        return
    fluxo = bool(getattr(candidato, "fluxo", False))
    falar({"tipo": "pronto", "taxa": candidato.taxa, "quadro": candidato.quadro, "lookahead": candidato.lookahead, "versao": candidato.versao, "fluxo": fluxo})
    for linha in sys.stdin:
        if not linha.strip():
            continue
        pedido = json.loads(linha)
        x = np.frombuffer(base64.b64decode(pedido["b64"]), dtype="<i2").copy()
        pedaco = pedido.get("pedaco")
        if pedaco is not None and not fluxo:
            falar({"id": pedido["id"], "erro": f"{nome} does not support streaming"})
            continue
        inicio = time.process_time()
        tempos = None
        if pedaco is None:
            y = candidato.processar(x)
        else:
            y, tempos = candidato.processar_em_fluxo(x, int(pedaco))
        cpu = time.process_time() - inicio
        resposta = {"id": pedido["id"], "b64": base64.b64encode(y.astype("<i2").tobytes()).decode("ascii"), "cpu_s": cpu}
        resposta.update(getattr(candidato, "ultimo", {}))
        if tempos is not None:
            resposta["pedacos"] = tempos
        falar(resposta)


if __name__ == "__main__":
    main()
