# PROTOTIPO de creador (aparte): letra sin paréntesis + reglas2 + respiro + lo quitado guardado como invisible.
# Uso: crear2.py carpeta_trabajo(con voz-principal.mp3 y coros.mp3) letra-limpia.txt quitado.json salida.txt cabeceras.json
import json
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import reglas2  # noqa: E402
import v2  # noqa: E402

W, letra, quitado_f, salida, cab_f = sys.argv[1:6]
lineas = [l.strip() for l in open(letra, encoding="utf-8").read().splitlines() if l.strip()]
cab = json.load(open(cab_f, encoding="utf-8"))
VP, CO = v2.cargar(os.path.join(W, "voz-principal.mp3")), v2.cargar(os.path.join(W, "coros.mp3"))
op, _ = v2.transcribir_palabras(VP)
oc, _ = v2.transcribir_palabras(CO)
notas, cuenta, decision, chocaban = reglas2.ubicar_con_reglas(VP, CO, lineas, op, oc, dbg=bool(os.environ.get("KARAOKE_DEBUG")))

# ---- respiro: nota final larga pegada a la línea siguiente -> se acorta para dejar 0,3 s libres
RESPIRO, MIN_NOTA, LARGA = 0.3, 0.2, 0.4
notas.sort(key=lambda n: (n[1], n[0]))
acortadas = 0
for k in range(len(notas) - 1):
    n, sig = notas[k], notas[k + 1]
    if n[0] == sig[0]:
        continue  # no es fin de línea
    dur, hueco = n[2] - n[1], sig[1] - n[2]
    if dur >= LARGA and hueco < RESPIRO:
        nuevo_fin = max(n[1] + MIN_NOTA, sig[1] - RESPIRO)
        if nuevo_fin < n[2]:
            notas[k] = (n[0], n[1], nuevo_fin) + tuple(n[3:])
            acortadas += 1
v2.escribir_ultrastar(notas, cab, salida)

# ---- invisible: todo lo que una regla quitó de la letra (nunca lo transcrito), con dónde iría
fin_linea = {}
for n in notas:
    fin_linea[n[0]] = max(fin_linea.get(n[0], 0), n[2])
ocultos = []
for q in json.load(open(quitado_f, encoding="utf-8")):
    ocultos.append({"texto": q["texto"], "motivo": "entre paréntesis", "cerca_de": round(fin_linea.get(q["despues_de_linea"], 0), 2)})
for li in sorted(set(n[0] for n in chocaban)):
    ns = [n for n in chocaban if n[0] == li]
    ocultos.append({"texto": lineas[li], "motivo": "choca con la voz principal", "desde": round(ns[0][1], 2),
                    "notas": [[round(n[1], 3), round(n[2], 3), n[3], n[4]] for n in ns]})
for li, (d, _) in decision.items():
    if d == "quitar":
        ocultos.append({"texto": lineas[li], "motivo": "no se oye"})
json.dump(ocultos, open(os.path.splitext(salida)[0] + ".ocultas.json", "w", encoding="utf-8"), ensure_ascii=False, indent=1)
print(json.dumps({"ok": True, "lineas": cuenta, "notas": len(notas), "acortadas_por_respiro": acortadas, "ocultas": len(ocultos)}, ensure_ascii=False))
