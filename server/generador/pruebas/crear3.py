# PROTOTIPO de creador paralelo: reglas + anclas (A, B, C) + alertas (D) guardadas para el editor.
# Uso: crear3.py carpeta(con voz-principal.mp3 y coros.mp3) letra.txt quitado.json salida.txt cabeceras.json
import json
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import anclas  # noqa: E402
import reglas3  # noqa: E402
import silabas as S  # noqa: E402
import v2  # noqa: E402

W, letra, quitado_f, salida, cab_f = sys.argv[1:6]
lineas = [l.strip() for l in open(letra, encoding="utf-8").read().splitlines() if l.strip()]
cab = json.load(open(cab_f, encoding="utf-8"))
S.usar_idioma(S.detectar_idioma(lineas))
cab.setdefault("LANGUAGE", v2.IDIOMAS[S.IDIOMA])
VP, CO = v2.cargar(os.path.join(W, "voz-principal.mp3")), v2.cargar(os.path.join(W, "coros.mp3"))
op = anclas.transcribir_trozos(VP)
oc = anclas.transcribir_trozos(CO)
notas, cuenta, decision, chocaban = reglas3.ubicar_con_reglas(VP, CO, lineas, op, oc, dbg=bool(os.environ.get("KARAOKE_DEBUG")))
notas = v2.dar_respiro(notas)
v2.escribir_ultrastar(notas, cab, salida)
quitado = json.load(open(quitado_f, encoding="utf-8")) if quitado_f != "-" else []
ocultas = v2.guardar_ocultas(salida, lineas, notas, decision, chocaban, quitado)
alertas = anclas.control(lineas, notas, op, oc) + anclas.alarmas_forma(lineas, notas)
alertas.sort(key=lambda a: a["t"])
f = os.path.splitext(salida)[0] + ".alertas.json"
if alertas:
    json.dump(alertas, open(f, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
elif os.path.exists(f):
    os.remove(f)
print(json.dumps({"ok": True, "idioma": S.IDIOMA, "lineas": cuenta, "notas": len(notas), "ocultas": ocultas, "alertas": len(alertas)}, ensure_ascii=False))
for a in alertas:
    print(f"  ⚠ {a['t']:6.1f}  {a['linea'][:40]}  ({a['motivo']})")
