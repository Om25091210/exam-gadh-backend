#!/usr/bin/env python3
"""Mock-test workbook (one sheet per test, 20 bilingual columns) -> mocks.json for deploy/import-mock-tests.js.
  python3 xlsx_to_mocks.py book.xlsx out.json --paper cgpsc_pre_gs --prefix P1
Columns: Topic/Subtopic/Difficulty/Question/Option 1-4/Correct Option/Explanation in English, then the same in Hindi."""
import argparse, json, re, sys
import openpyxl

ap = argparse.ArgumentParser()
ap.add_argument('xlsx'); ap.add_argument('out')
ap.add_argument('--paper', required=True); ap.add_argument('--prefix', required=True)
a = ap.parse_args()
wb = openpyxl.load_workbook(a.xlsx, read_only=True)
s = lambda v: '' if v is None else str(v).strip()
topics, subs, tests, issues = {}, {}, [], []
for ws in wb.worksheets:
    m = re.search(r'(\d+)', ws.title)
    n = int(m.group(1)) if m else len(tests) + 1
    rows = []
    for i, r in enumerate(ws.iter_rows(min_row=2, values_only=True), start=2):
        r = list(r) + [None] * (20 - len(r))
        if not s(r[3]) and not s(r[13]):
            continue
        te, se, de, qe, o1, o2, o3, o4, ce, ee, th, sh, dh, qh, h1, h2, h3, h4, ch, eh = [s(x) for x in r[:20]]
        mm = re.search(r'([1-4])', ce or ch)
        if not mm or not te:
            issues.append(f'{ws.title} row {i}: answer/topic missing'); continue
        tcode = topics.setdefault(te, {'code': f'{a.prefix}T{len(topics) + 1:03d}', 'en': te, 'hi': th or te})['code']
        key = (te, se)
        scode = None
        if se:
            scode = subs.setdefault(key, {'code': f'{tcode}S{sum(1 for k in subs if k[0] == te) + 1:02d}', 'topic': tcode, 'en': se, 'hi': sh or se})['code']
        rows.append({'topic': tcode, 'subtopic': scode, 'difficulty': de or 'Medium', 'answer': mm.group(1),
                     'en': {'stem': qe, 'a': o1, 'b': o2, 'c': o3, 'd': o4, 'exp': ee},
                     'hi': {'stem': qh, 'a': h1, 'b': h2, 'c': h3, 'd': h4, 'exp': eh}})
    tests.append({'n': n, 'rows': rows})
json.dump({'paper': a.paper, 'prefix': a.prefix, 'topics': list(topics.values()), 'subtopics': list(subs.values()), 'tests': tests}, open(a.out, 'w', encoding='utf-8'), ensure_ascii=False, separators=(',', ':'))
print(f'tests {len(tests)}, questions {sum(len(t["rows"]) for t in tests)}, topics {len(topics)}, subtopics {len(subs)}, issues {len(issues)}')
print(*issues[:10], sep='\n')
print('rows per test:', sorted({len(t['rows']) for t in tests}))
