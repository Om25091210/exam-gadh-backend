#!/usr/bin/env python3
"""Monthly current-affairs notes (tools/notes output, one notes.json per month and language) -> ca-feed.json for deploy/import-ca-feed.js.
  python3 ca_feed.py BATCH_DIR out.json
Each "📅 3 February 2026" section holds one or more news items: h3 headline, h4 "#Region #Subject #Topic" tags, bullet points,
a one-line "Mind map" table, an exam angle and a source. English and Hindi files are paired item by item."""
import json, re, sys, os

def parse(path):
    d = json.load(open(path))
    note = d['subjects'][0]['notes'][0]
    out = []
    for sec in note['sections']:
        if not sec['title'].startswith('📅'): continue
        m = re.search(r'(\d{1,2})\D+(\d{4})', sec['title'])
        if not m: continue
        day = int(m.group(1)); cur = None
        for b in sec['blocks']:
            t = b['t']
            if t == 'h3':
                cur = {'day': day, 'title': b['x'].strip(), 'tags': [], 'bullets': [], 'mind': None, 'angle': None, 'src': None}; out.append(cur)
            elif cur is None: continue
            elif t == 'h4' and b['x'].startswith('#'): cur['tags'] = [x.strip('#').strip() for x in b['x'].split() if x.startswith('#')]
            elif t == 'li': cur['bullets'].append(b['x'].strip())
            elif t == 'table' and cur['mind'] is None and b.get('rows'):
                row = b['rows'][0]; cur['mind'] = [re.sub(r'\[/?b\]', '', c).strip() for c in row if c.strip() and c.strip() != '➜']
            elif t == 'p':
                x = b['x'].strip()
                if x.startswith('Source'): cur['src'] = re.search(r'https?://\S+', x).group(0) if re.search(r'https?://\S+', x) else None
                elif '🎯' in x: cur['angle'] = re.sub(r'\[/?[bi]\]', '', re.sub(r'^\[b\]🎯[^:：]*[:：]\[/b\]', '', x)).strip()
    return out

batch, out = sys.argv[1:3]
items, bad = [], []
for region, cat in (('CG', 'CG'), ('INDIA', 'NAT')):
    for month in range(1, 12):
        en = os.path.join(batch, f'CA{region}EN_M{month:02d}', 'notes.json') if region == 'INDIA' else os.path.join(batch, f'CACGEN_M{month:02d}', 'notes.json')
        hi = en.replace('EN_M', 'HI_M')
        if not (os.path.exists(en) and os.path.exists(hi)): continue
        a, b = parse(en), parse(hi)
        if len(a) != len(b): bad.append(f'{cat} month {month}: {len(a)} English vs {len(b)} Hindi items'); continue
        for x, y in zip(a, b):
            if x['day'] != y['day']: bad.append(f'{cat} month {month}: day mismatch {x["day"]}/{y["day"]}'); break
            tags = [f'{e}|{h}' for e, h in zip(x['tags'][1:], y['tags'][1:])]
            if not tags: continue
            def summary(z): return '\n'.join(z['bullets'] + ([('§mind:' + ' ➜ '.join(z['mind']))] if z['mind'] else []))
            items.append({'date': f'2026-{month:02d}-{x["day"]:02d}', 'category': cat, 'titleEn': x['title'], 'titleHi': y['title'], 'topic': x['tags'][1], 'tags': tags,
                          'summaryEn': summary(x), 'summaryHi': summary(y), 'angleEn': x['angle'], 'angleHi': y['angle'], 'sourceUrl': x['src']})
json.dump(items, open(out, 'w'), ensure_ascii=False, separators=(',', ':'))
print(len(items), 'items;', *bad, sep='\n')
