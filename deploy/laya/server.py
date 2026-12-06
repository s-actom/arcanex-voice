"""
Internal HTTP endpoint for the Laya noul, choice, and score decision primitives.

GET /health returns 503 while loading. When ready it returns the weight revision,
package version, process CPU time, and peak RSS.
POST /v1/decide takes state and questions and returns model and answers in Jev format.

The image includes digest-verified weights and loads them offline. The server verifies
weights.sha256 again before loading. Request logs include route, status, and duration.

LAYA_PORT defaults to 8000. LAYA_THREADS follows the Compose CPU limit.
LAYA_MAX_CONCURRENT defaults to four. Extra requests wait up to one second for a slot
before receiving 503. LAYA_REVISION is pinned in the Dockerfile.
"""
import json
import math
import os
import resource
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from importlib.metadata import version

HERE = os.path.dirname(os.path.abspath(__file__))
MODEL = "multilingual"
REPO = "convaiinnovations/laya"
MAX_BODY_BYTES = 64 * 1024
MAX_STATE_CHARS = 16 * 1024
MAX_QUESTIONS = 16
MAX_OPTIONS = 255
KINDS = ("noul", "choice", "score")


class Invalid(ValueError):
    """Invalid request. Report a fixed error message without the request text."""


def read_digests(path):
    """Read the checksums Laya verifies before loading the weights."""
    digests = {}
    with open(path) as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            digest, name = line.split(None, 1)
            prefix = MODEL + "/"
            if not name.startswith(prefix):
                raise ValueError("weights.sha256: file outside %s/: %s" % (MODEL, name))
            digests[name[len(prefix):]] = digest
    return digests


def threads_from(value):
    """Round a fractional CPU limit down to a PyTorch thread count of at least one."""
    try:
        return max(1, int(math.floor(float(value))))
    except (TypeError, ValueError):
        return None


def validate(body):
    """Validate state and questions for the three allowed primitives."""
    if not isinstance(body, dict):
        raise Invalid("body must be an object")
    state = body.get("state")
    questions = body.get("questions")
    if not isinstance(state, str) or not state:
        raise Invalid("state must be a non-empty string")
    if len(state) > MAX_STATE_CHARS:
        raise Invalid("state is too long")
    if not isinstance(questions, dict) or not questions:
        raise Invalid("questions must be a non-empty object")
    if len(questions) > MAX_QUESTIONS:
        raise Invalid("too many questions")
    clean = {}
    for qid, q in questions.items():
        if not isinstance(q, dict) or q.get("type") not in KINDS:
            raise Invalid("each question needs a type: noul, choice or score")
        if not isinstance(q.get("instructions"), str) or not q["instructions"]:
            raise Invalid("each question needs instructions")
        out = {"type": q["type"], "instructions": q["instructions"]}
        criteria = q.get("criteria")
        if q["type"] == "choice":
            if not isinstance(criteria, dict) or not criteria or len(criteria) > MAX_OPTIONS:
                raise Invalid("choice needs criteria with 1 to 255 options")
            out["criteria"] = criteria
        elif q["type"] == "score":
            if not isinstance(criteria, list) or not 2 <= len(criteria) <= 10:
                raise Invalid("score needs criteria with 2 to 10 levels")
            out["criteria"] = criteria
        elif criteria is not None:
            if not isinstance(criteria, dict) or set(criteria) != {"true", "false"}:
                raise Invalid("noul criteria must have true and false")
            out["criteria"] = criteria
        clean[qid] = out
    return state, clean


def number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def project(answer, kind):
    """Return the supported Jev response fields, or None if the answer is invalid."""
    if not isinstance(answer, dict) or answer.get("type") != kind:
        return None
    if kind == "noul":
        return {"type": "noul", "noul": answer["noul"]} if number(answer.get("noul")) else None
    out = {"type": kind}
    if kind == "choice":
        if not isinstance(answer.get("choice"), str):
            return None
        out["choice"] = answer["choice"]
    else:
        if not number(answer.get("score")):
            return None
        out["score"] = answer["score"]
    if number(answer.get("confidence")):
        out["confidence"] = answer["confidence"]
    probabilities = answer.get("probabilities")
    if isinstance(probabilities, dict):
        out["probabilities"] = {str(k): v for k, v in probabilities.items() if number(v)}
    return out


class Laya:
    """Loaded model and concurrency slots."""

    def __init__(self, predict, revision, package, max_concurrent):
        self.predict = predict
        self.revision = revision
        self.package = package
        self.slots = threading.BoundedSemaphore(max_concurrent)

    def decide(self, state, questions):
        if not self.slots.acquire(timeout=1.0):
            return None
        try:
            raw = self.predict(state, questions)
        finally:
            self.slots.release()
        answers = {}
        given = raw.get("answers", {}) if isinstance(raw, dict) else {}
        for qid, q in questions.items():
            answer = project(given.get(qid), q["type"])
            if answer is None:
                raise RuntimeError("answer out of shape")
            answers[qid] = answer
        return {"model": "%s/%s@%s" % (REPO, MODEL, self.revision), "answers": answers}


def cpu_seconds():
    usage = resource.getrusage(resource.RUSAGE_SELF)
    return usage.ru_utime + usage.ru_stime


def make_handler(holder):
    class Handler(BaseHTTPRequestHandler):
        server_version = "deskvoice-laya"
        sys_version = ""

        def log_message(self, fmt, *args):  # Log only the summary, omitting the request line.
            return

        def reply(self, status, payload):
            data = json.dumps(payload).encode()
            self.send_response(status)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self):
            if self.path != "/health":
                return self.reply(404, {"error": "not_found"})
            laya = holder.get("laya")
            if laya is None:
                return self.reply(503, {"ok": False, "error": holder.get("error", "loading")})
            return self.reply(200, {
                "ok": True,
                "model": "%s/%s" % (REPO, MODEL),
                "revision": laya.revision,
                "package": laya.package,
                "cpu_s": cpu_seconds(),
                "max_rss_mb": resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024,
            })

        def do_POST(self):
            started = time.perf_counter()
            status = self.handle_decide()
            sys.stderr.write("POST /v1/decide %d %.0fms\n" % (status, (time.perf_counter() - started) * 1000))

        def handle_decide(self):
            if self.path != "/v1/decide":
                self.reply(404, {"error": "not_found"})
                return 404
            laya = holder.get("laya")
            if laya is None:
                self.reply(503, {"error": "loading"})
                return 503
            try:
                length = int(self.headers.get("content-length") or "0")
            except ValueError:
                length = -1
            if length <= 0 or length > MAX_BODY_BYTES:
                self.reply(413 if length > MAX_BODY_BYTES else 400, {"error": "bad_length"})
                return 413 if length > MAX_BODY_BYTES else 400
            try:
                state, questions = validate(json.loads(self.rfile.read(length)))
            except (Invalid, ValueError) as error:
                message = str(error) if isinstance(error, Invalid) else "body is not JSON"
                self.reply(400, {"error": "invalid_request", "message": message})
                return 400
            try:
                result = laya.decide(state, questions)
            except Exception as error:  # Return the error type because its message may include state.
                self.reply(500, {"error": "inference_failed", "type": type(error).__name__})
                return 500
            if result is None:
                self.reply(503, {"error": "busy"})
                return 503
            self.reply(200, result)
            return 200

    return Handler


def load(holder):
    """Load the model in the background. Health returns 503 until it is ready."""
    try:
        import torch
        from laya import Router

        threads = threads_from(os.environ.get("LAYA_THREADS"))
        if threads:
            torch.set_num_threads(threads)
        revision = os.environ.get("LAYA_REVISION", "").strip()
        if not revision:
            raise RuntimeError("LAYA_REVISION is not set")
        digests = read_digests(os.path.join(HERE, "weights.sha256"))
        router = Router(revision=revision, sha256_digests={MODEL: digests}, max_loaded=1, default=MODEL, vega=False)
        predict = lambda state, questions: router.predict(state, questions, model=MODEL)  # noqa: E731
        predict("Agent: How can I help?", {"x": {"type": "noul", "instructions": "warm up"}})
        max_concurrent = int(os.environ.get("LAYA_MAX_CONCURRENT", "4"))
        holder["laya"] = Laya(predict, revision, version("laya"), max(1, max_concurrent))
        sys.stderr.write("laya: ready (%s/%s@%s)\n" % (REPO, MODEL, revision))
    except Exception as error:
        holder["error"] = type(error).__name__
        sys.stderr.write("laya: could not load model: %s: %s\n" % (type(error).__name__, error))
        os._exit(1)


def main():
    holder = {}
    port = int(os.environ.get("LAYA_PORT", "8000"))
    server = ThreadingHTTPServer(("0.0.0.0", port), make_handler(holder))
    server.daemon_threads = True
    threading.Thread(target=load, args=(holder,), daemon=True).start()
    sys.stderr.write("laya: escutando em :%d\n" % port)
    server.serve_forever()


if __name__ == "__main__":
    main()
