# Mide el retraso real micrófono -> parlante: suena un clic por el parlante y se busca en lo que graba el mic.
import sounddevice as sd, numpy as np, time, sys
devs = sd.query_devices(); apis = sd.query_hostapis()
def find(api, part, kind):
    for i, d in enumerate(devs):
        if apis[d['hostapi']]['name'] == api and part.lower() in d['name'].lower() and d['max_' + kind + '_channels'] > 0:
            return i
def measure(name, dev, sr, block, extra=None, lat='low'):
    if None in dev: print(f'{name}: no está'); return
    inch = min(2, devs[dev[0]]['max_input_channels'])
    n = int(sr * 2.6); rec = np.zeros(n, np.float32); pos = [0]
    L = int(sr * 0.03); tt = np.arange(L) / sr; click = (np.sin(2 * np.pi * (500 * tt + (4000 - 500) / (2 * 0.03) * tt ** 2)) * 0.7 * np.hanning(L)).astype(np.float32)
    starts = [int(sr * (0.4 + k * 0.35)) for k in range(6)]
    def cb(indata, outdata, frames, t, status):
        p = pos[0]; outdata.fill(0)
        for s in starts:
            a, b = max(s, p), min(s + L, p + frames)
            if a < b: outdata[a - p:b - p, :] = click[a - s:b - s, None]
        m = min(frames, n - p)
        if m > 0: rec[p:p + m] = indata[:m, 0]
        pos[0] += frames
    try:
        with sd.Stream(device=dev, samplerate=sr, blocksize=block, latency=lat, channels=(inch, 2), dtype='float32', callback=cb, extra_settings=extra) as st:
            rl = st.latency; time.sleep(2.8)
    except Exception as e:
        print(f'{name}: ERROR {str(e)[:110]}'); return
    res = []
    for s in starts:
        seg = rec[s:s + int(sr * 0.33) + L]; c = np.abs(np.correlate(seg, click, 'valid')); k = int(np.argmax(c))
        if c[k] / (np.median(c) + 1e-9) > 12: res.append(round(k / sr * 1000))
    med = sorted(res)[len(res)//2] if res else None
    print(f'{name}: oídos {len(res)}/6 retraso {res} ms -> típico {med} (reportado {round(rl[0]*1000)}+{round(rl[1]*1000)})', flush=True)
# Uso: medir_retraso.py [parte del nombre del mic] [salida WASAPI] [salida WDM-KS]
mic = sys.argv[1] if len(sys.argv) > 1 else 'We Sing'
sal = sys.argv[2] if len(sys.argv) > 2 else 'Altavoces'
sal_ks = sys.argv[3] if len(sys.argv) > 3 else 'Speakers 1'
sh = sd.WasapiSettings(exclusive=False); ex = sd.WasapiSettings(exclusive=True)
wi, wo = find('Windows WASAPI', mic, 'input'), find('Windows WASAPI', sal, 'output')
ki, ko = find('Windows WDM-KS', mic, 'input'), find('Windows WDM-KS', sal_ks, 'output')
measure('WASAPI compartido (como hoy)', (wi, wo), 48000, 0, (sh, sh))
measure('WASAPI mic compartido + salida exclusiva 128', (wi, wo), 48000, 128, (sh, ex))
measure('WASAPI todo exclusivo 128', (wi, wo), 48000, 128, (ex, ex))
for sr in (48000, 44100):
    for b in (256, 128, 64):
        measure(f'WDM-KS {sr} bloque {b}', (ki, ko), sr, b)
