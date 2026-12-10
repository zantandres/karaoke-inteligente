# Karaoke inteligente

Karaoke de escritorio (Electron) compatible con canciones **UltraStar** (`.txt` + audio + video), con:

- juego para 1–4 cantantes, dúos, Modo Fiesta, puntajes y perfiles;
- **creador de canciones**: desde YouTube o un archivo, busca la letra, separa la voz y genera las notas solo;
- **editor** de notas (escuchar sílaba por sílaba, colores por cantante en dúos);
- DJ con voz (sin internet), cola de pedidos desde el celular (código QR) y 4 temas visuales.

Las canciones **no vienen incluidas**: cada uno crea las suyas con el buscador del Estudio
o copia canciones UltraStar a la carpeta `Canciones/`.

## Instalación (Windows)

1. **Node.js 20+** y luego, en la carpeta del proyecto:
   ```
   npm install
   ```
2. **ffmpeg**: instalarlo en el sistema (que `ffmpeg` funcione en una terminal) o copiar
   `ffmpeg.exe` y `ffprobe.exe` en una carpeta `ffmpeg\` dentro del proyecto.
3. **Python 3.12** en un entorno propio dentro de `Herramientas\py`:
   ```
   py -3.12 -m venv Herramientas\py
   Herramientas\py\Scripts\python -m pip install torch==2.8.0 torchaudio==2.8.0 --index-url https://download.pytorch.org/whl/cu128
   Herramientas\py\Scripts\python -m pip install -r requirements.txt
   ```
   (sin tarjeta NVIDIA también funciona, pero el creador de canciones es mucho más lento).
4. **Voces de la DJ** (Piper), en `Herramientas\voces\`:
   `es_AR-daniela-high.onnx` y su `.onnx.json` desde
   https://huggingface.co/rhasspy/piper-voices/tree/main/es/es_AR/daniela/high
5. Abrir el karaoke:
   ```
   npm start
   ```

Los modelos grandes (separador de voces, transcripción) se descargan solos la primera vez que se usan.

## Estructura

| Carpeta | Qué tiene |
|---|---|
| `main.js`, `preload.cjs` | Electron (ventana, permisos) |
| `server/` | Servidor local: biblioteca, cola, DJ, perfiles, creador de canciones |
| `server/generador/` | Generador de canciones en Python (ubicar la letra, detectar notas) |
| `public/` | Interfaz: juego, editor, temas, página del celular (`pedir.html`) |
| `Canciones/` | Tus canciones (no se suben al repositorio) |
| `Datos/` | Configuración, perfiles, puntajes y pistas procesadas (no se suben) |
