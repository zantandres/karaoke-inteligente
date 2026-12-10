#!/bin/bash
# Corre el generador 2 en los clips difíciles y compara con la versión actual de cada canción
cd /c/Users/zanta/Karaoke; export PATH="$PWD/Herramientas/py/Lib/site-packages/torch/lib:$PATH"; export PYTHONIOENCODING=utf-8
P=C:/Users/zanta/Karaoke/Datos/prueba-v2
corre() { # nombre desde hasta primera_linea n_lineas
  echo "### $1 ($2-$3 s)"
  Herramientas/py/Scripts/python.exe server/generador/pruebas/clip2.py $P/actual-$1.txt $P/$1-voz-principal.mp3 $2 $3 $P/letra-$1.txt $5 $4 2>&1 | grep -E "VERSIÓN|GENERADOR|Error|error" 
  cp $P/clip-v2.txt $P/clip-v2-$1.txt
}
corre miranos 110 136 21 4
corre ensename 178 222 23 4
corre viajar 42 80 7 10
corre sinmiedo 104 158 14 8
