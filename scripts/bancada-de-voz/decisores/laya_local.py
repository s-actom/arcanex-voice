"""
Laya voice benchmark worker (scripts/bancada-de-voz/decisores/laya.ts).

Execute the state and questions supplied by `laya.ts`. Jev receives the same requests through
`filtro.ts`, so both models answer the same questions in the same dataset. Read one JSON document
and write one JSON result:
  input  {"pedidos": [{"estado": "...", "perguntas": {...}}], "aquecimento": 3, "concorrencias": [1, 3]}
  output {"versao", "modelo", "carregamento_s", "memoria_mb",
          "por_concorrencia": {"1": {"nucleos_ocupados", "resultados": [{"i", "ms", "respostas" | "erro"}]}}}

For N concurrent calls, each of the N threads executes all requests, as with Jev.

The `laya` package and `convaiinnovations/laya` checkpoint (multilingual subdirectory) use Apache
2.0. Checked on huggingface.co and PyPI on November 14, 2026.
"""
import json
import resource
import sys
import threading
import time
from importlib.metadata import version

from laya import Router


def cpu_s():
    uso = resource.getrusage(resource.RUSAGE_SELF)
    return uso.ru_utime + uso.ru_stime


def main():
    entrada = json.load(sys.stdin)
    pedidos = entrada["pedidos"]
    inicio = time.perf_counter()
    router = Router()
    router.predict("Agente: Em que posso ajudar?", {"x": {"type": "noul", "instructions": "teste"}}, model="multilingual")
    carregamento = time.perf_counter() - inicio
    # Warm up the model before measuring requests.
    for pedido in pedidos[: entrada["aquecimento"]]:
        router.predict(pedido["estado"], pedido["perguntas"], model="multilingual")

    resultado = {}
    for concorrencia in entrada["concorrencias"]:
        resultados = []
        trava = threading.Lock()

        def trabalhar():
            for i, pedido in enumerate(pedidos):
                t = time.perf_counter()
                try:
                    saida = router.predict(pedido["estado"], pedido["perguntas"], model="multilingual")
                    registro = {"i": i, "respostas": saida.get("answers", {})}
                except Exception as erro:  # Record the failure type and continue measuring.
                    registro = {"i": i, "erro": type(erro).__name__}
                registro["ms"] = (time.perf_counter() - t) * 1000
                with trava:
                    resultados.append(registro)

        cpu0, parede0 = cpu_s(), time.perf_counter()
        linhas = [threading.Thread(target=trabalhar) for _ in range(concorrencia)]
        for linha in linhas:
            linha.start()
        for linha in linhas:
            linha.join()
        parede = time.perf_counter() - parede0
        resultado[str(concorrencia)] = {"nucleos_ocupados": (cpu_s() - cpu0) / parede, "resultados": resultados}

    json.dump(
        {
            "versao": version("laya"),
            "modelo": "convaiinnovations/laya (multilingual)",
            "carregamento_s": carregamento,
            "memoria_mb": resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024,
            "por_concorrencia": resultado,
        },
        sys.stdout,
    )


if __name__ == "__main__":
    main()
