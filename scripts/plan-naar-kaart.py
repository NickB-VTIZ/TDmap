# Zet een AutoCAD-PDF van een verdieping om naar kaartachtergrond (.webp) + lokalen-JSON.
# Gebruik: pip install pymupdf opencv-python-headless numpy && python3 plan-naar-kaart.py grondplan.pdf uitvoermap
import sys, re, json, pymupdf, numpy as np, cv2
src, out = sys.argv[1], sys.argv[2]
doc = pymupdf.open(src); p = doc[0]
print('rot', p.rotation, 'rect', p.rect, 'mediabox', p.mediabox)
ZOOM = 6  # ~432 dpi
pix = p.get_pixmap(matrix=pymupdf.Matrix(ZOOM, ZOOM), alpha=False)
img = np.frombuffer(pix.samples, np.uint8).reshape(pix.h, pix.w, pix.n)[:, :, :3]
# lijnwerk -> donkergrijs, achtergrond wit
m = img.min(axis=2)
lut = np.clip(255 - (255 - np.arange(256)) * 0.72, 0, 255).astype(np.uint8)
g = cv2.LUT(m, lut)
# grote gevulde vlakken (daken, vides) licht maken zodat ze niet als zwarte blokken ogen
dark = (g < 200).astype(np.uint8)
solid = cv2.morphologyEx(dark, cv2.MORPH_OPEN, cv2.getStructuringElement(cv2.MORPH_RECT, (31, 31)))
g[solid > 0] = 236
# kader van de layout (cyaan rand) en lege marges wegsnijden: neem bbox van inhoud
ys, xs = np.where(g < 235)
# negeer dunne kaderlijn: zoek bbox van woorden + lijnen binnen 1-99 percentiel
x0, x1 = np.percentile(xs, [0.5, 99.5]).astype(int); y0, y1 = np.percentile(ys, [0.5, 99.5]).astype(int)
pad = 80
x0, y0 = max(0, x0 - pad), max(0, y0 - pad); x1, y1 = min(g.shape[1], x1 + pad), min(g.shape[0], y1 + pad)
crop = g[y0:y1, x0:x1]
cv2.imwrite(out + '/grondplan.webp', crop, [cv2.IMWRITE_WEBP_QUALITY, 80])
cv2.imwrite(out + '/preview.png', cv2.resize(crop, (crop.shape[1] // 6, crop.shape[0] // 6), interpolation=cv2.INTER_AREA))
# woorden in weergavecoördinaten
M = p.rotation_matrix * pymupdf.Matrix(ZOOM, ZOOM)
words = p.get_text('words')
W = []
for w in words:
    r = pymupdf.Rect(w[:4]) * M
    W.append(dict(t=w[4], x=(r.x0 + r.x1) / 2 - x0, y=(r.y0 + r.y1) / 2 - y0, h=abs(r.y1 - r.y0), x0=r.x0 - x0, y0=r.y0 - y0))
code_re = re.compile(r'^[A-G][A-Za-z]{0,2}[0-9][0-9A-Za-z.\-]*$')
rooms = []
for w in W:
    if not code_re.match(w['t']): continue
    # woorden direct eronder in dezelfde kolom
    below = sorted([v for v in W if v is not w and abs(v['x0'] - w['x0']) < 25 and 0 < v['y'] - w['y'] < 90], key=lambda v: v['y'])
    name, area = [], None
    for v in below:
        if re.match(r'^[\d.,]+$', v['t']) or v['t'] == 'm²':
            if area is None and re.match(r'^[\d.,]+$', v['t']): area = v['t'] + ' m²'
            continue
        if code_re.match(v['t']) or v['t'] in ('...', 'x', 'LED'): break
        if area is None: name.append(v['t'])
    rooms.append(dict(code=w['t'], naam=' '.join(name[:3]), opp=area, gebouw=w['t'][0], x=round(w['x']), y=round(w['y'] + 25)))
# dubbels (zelfde code) bewaren met suffix-vrije unieke id
seen = {}
for r in rooms:
    k = r['code']; seen[k] = seen.get(k, 0) + 1
    r['id'] = k if seen[k] == 1 else f"{k}-{seen[k]}"
json.dump(dict(width=crop.shape[1], height=crop.shape[0], rooms=rooms), open(out + '/lokalen.json', 'w'), ensure_ascii=False, indent=1)
print(crop.shape, len(rooms))
for r in rooms[:200]: print(r['code'], '|', r['naam'], '|', r['opp'])
