#!/bin/bash
# Los 6 clips de prueba del generador 2 (2 con referencia del usuario + 4 difíciles). ~3 minutos.
cd /c/Users/zanta/Karaoke; export PATH="$PWD/Herramientas/py/Lib/site-packages/torch/lib:$PATH"; export PYTHONIOENCODING=utf-8
P=C:/Users/zanta/Karaoke/Datos/prueba-v2; PY=Herramientas/py/Scripts/python.exe; C=server/generador/pruebas/clip2.py
f() { grep -E "VERSIÓN|GENERADOR|Error|error" | sed 's/^/   /'; }
echo "### Incomprendido intro (ref. usuario)"; $PY $C $P/referencia-incomprendido.txt $P/voz-principal.mp3 0 39 C:/Users/zanta/Karaoke/Datos/prueba-separador/letra.txt 11 0 --con-ref 2>&1 | f
echo "### Pedropiedra (control)"; $PY $C $P/referencia-pedropiedra.txt $P/pedropiedra-voz-principal.mp3 26 68 $P/letra-pedropiedra.txt 12 0 --con-ref 2>&1 | f
for c in "miranos 110 136 21 4" "ensename 178 222 23 4" "viajar 42 80 7 10" "sinmiedo 104 158 14 8"; do set -- $c
  echo "### $1 ($2-$3 s)"; $PY $C $P/actual-$1.txt $P/$1-voz-principal.mp3 $2 $3 $P/letra-$1.txt $5 $4 2>&1 | f; cp $P/clip-v2.txt $P/clip-v2-$1.txt
done
