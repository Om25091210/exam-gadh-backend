#!/usr/bin/env python3
"""
Turns a notes Word file (.docx) into ExamGadh notes: Subject -> Topic -> Subtopic index -> content.

  python3 docx_to_notes.py INPUT.docx OUT_DIR --prefix CGM [--lang en]

How the Word file is read (the same rules for every file, so new notes need no manual formatting):
  Heading 1 "Part-N: Title" ...... a SUBJECT (a group of topics)
  Heading 1 "Chapter N: Title" .... a TOPIC (one note)
  Heading 2 ....................... a SUBTOPIC: it becomes a line of the clickable index at the top of the topic
  Heading 3 / Heading 4 ........... sub-headings inside a subtopic
  Normal paragraphs / bullet lists  text (bold, italic, red key terms and blue notes are kept)
  Tables .......................... real tables (a 1-column table becomes a highlighted callout box)
  Pictures ........................ optimised (WebP) and placed where they were
Output: OUT_DIR/notes.json, OUT_DIR/images/*.webp and OUT_DIR/report.txt.
Needs: python3, lxml, Pillow.
"""
import argparse, hashlib, json, os, re, sys, zipfile
from concurrent.futures import ProcessPoolExecutor
from lxml import etree
from PIL import Image

W = '{http://schemas.openxmlformats.org/wordprocessingml/2006/main}'
A = '{http://schemas.openxmlformats.org/drawingml/2006/main}'
R = '{http://schemas.openxmlformats.org/officeDocument/2006/relationships}'
WP = '{http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing}'
RED = {'C92A2A', '8B1E1E', 'E03131', 'C0392B', 'B91C1C', 'D6336C'}
BLUE = {'1565C0', '1971C2', '0B7285', '1C7ED6', '0C8599', '1864AB'}
MARK = re.compile(r'\[(/?)(b|i|k|h|sub|sup)\]')


def on(el):
    """A run property such as <w:b/> is on unless it says val=0/false."""
    if el is None:
        return False
    v = el.get(W + 'val')
    return v is None or v.lower() not in ('0', 'false', 'off', 'none')


def run_fmt(r):
    rp = r.find(W + 'rPr')
    if rp is None:
        return ()
    f = []
    if on(rp.find(W + 'b')): f.append('b')
    if on(rp.find(W + 'i')): f.append('i')
    c = rp.find(W + 'color')
    col = c.get(W + 'val').upper() if c is not None and c.get(W + 'val') else ''
    if col in RED: f.append('k')
    elif col in BLUE: f.append('h')
    va = rp.find(W + 'vertAlign')
    if va is not None and va.get(W + 'val') in ('subscript', 'superscript'):
        f.append('sub' if va.get(W + 'val') == 'subscript' else 'sup')
    return tuple(f)


def esc(s):
    return MARK.sub(lambda m: '［' + m.group(0)[1:-1] + '］', s)


def runs_to_markup(p, strip_color=False):
    """Paragraph -> text with [b] [i] [k] (key term) [h] (note) markers; adjacent runs with the same look are merged."""
    parts = []  # (fmt, text)
    for r in p.iter(W + 'r'):
        t = ''.join((x.text or '') for x in r if x.tag in (W + 't',)) + ('\n' if r.find(W + 'br') is not None and r.find(W + 'br').get(W + 'type') in (None, 'textWrapping') else '')
        if not t:
            continue
        f = run_fmt(r)
        if strip_color:
            f = tuple(x for x in f if x not in ('k', 'h'))
        if parts and parts[-1][0] == f:
            parts[-1] = (f, parts[-1][1] + t)
        else:
            parts.append((f, t))
    out = []
    for f, t in parts:
        t = esc(t)
        if not f or not t.strip():
            out.append(t)
            continue
        lead = t[: len(t) - len(t.lstrip())]
        trail = t[len(t.rstrip()):]
        core = t.strip()
        for m in f: core = f'[{m}]{core}[/{m}]'
        out.append(lead + core + trail)
    return ''.join(out)


def plain(p):
    return ''.join(t.text or '' for t in p.iter(W + 't')).strip()


def all_bold(p):
    runs = [r for r in p.iter(W + 'r') if ''.join((t.text or '') for t in r.iter(W + 't')).strip()]
    return bool(runs) and all(on((r.find(W + 'rPr').find(W + 'b')) if r.find(W + 'rPr') is not None else None) for r in runs)


def style_of(p):
    s = p.find(W + 'pPr/' + W + 'pStyle')
    return s.get(W + 'val') if s is not None else ''


def slug(s, n=40):
    s = re.sub(r'[^a-z0-9]+', '-', s.lower()).strip('-')
    return s[:n].strip('-') or 'x'


def convert_image(args):
    src, dst, max_w = args
    try:
        im = Image.open(src)
        if im.mode not in ('RGB', 'RGBA'):
            im = im.convert('RGBA' if 'A' in im.mode else 'RGB')
        if im.width > max_w:
            im = im.resize((max_w, round(im.height * max_w / im.width)), Image.LANCZOS)
        im.save(dst, 'WEBP', quality=82, method=4)
        return dst, im.width, im.height
    except Exception as e:  # a broken picture must not stop the import
        return dst, 0, 0


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('docx')
    ap.add_argument('out')
    ap.add_argument('--prefix', default='N', help='short code used in subject/topic ids, e.g. CGM')
    ap.add_argument('--lang', default='en', choices=['en', 'hi'])
    ap.add_argument('--subject-code', help='document code (default: --prefix). Several Word files may share one code to form one document')
    ap.add_argument('--part', default='', help='group label for every chapter of this file (e.g. the month)')
    ap.add_argument('--sort-base', type=int, default=0, help='chapter numbers start after this (when files share a document)')
    ap.add_argument('--exam', default=None); ap.add_argument('--stage', default='both', choices=['prelims', 'mains', 'both']); ap.add_argument('--category', default='book', choices=['book', 'current_affairs']); ap.add_argument('--doc-order', type=int, default=1)
    ap.add_argument('--h1-chapters', action='store_true', help='every Heading 1 starts a topic (for files without "Chapter N" headings)')
    ap.add_argument('--single-note', default=None, help='the whole file is ONE topic with this title; Heading 1 and Heading 2 both become subtopics')
    ap.add_argument('--title', required=True, help='name of the document as students see it (one card on the Notes home)')
    ap.add_argument('--max-width', type=int, default=1200)
    a = ap.parse_args()
    os.makedirs(os.path.join(a.out, 'images'), exist_ok=True)
    z = zipfile.ZipFile(a.docx)
    rels = {}
    for r in etree.fromstring(z.read('word/_rels/document.xml.rels')):
        rels[r.get('Id')] = r.get('Target')
    root = etree.fromstring(z.read('word/document.xml'))
    body = root.find(W + 'body')

    subjects, cur_subj, cur_note, cur_sec, cur_part = [], None, None, None, a.part
    subjects.append({'code': (a.subject_code or a.prefix).upper(), 'order': a.doc_order, 'title': a.title, 'meta': {'exam': a.exam, 'stage': a.stage, 'category': a.category}, 'notes': []})
    cur_subj = subjects[0]
    pending_images = {}  # media path -> hash name
    stats = {'tables': 0, 'callouts': 0, 'images': 0, 'paragraphs': 0, 'bullets': 0, 'skipped_empty': 0}

    def image_blocks(el):
        out = []
        for d in el.iter(W + 'drawing'):
            blip = d.find('.//' + A + 'blip')
            if blip is None:
                continue
            target = rels.get(blip.get(R + 'embed'))
            if not target:
                continue
            path = 'word/' + target.lstrip('/').replace('word/', '', 1)
            if path not in z.namelist():
                continue
            h = hashlib.sha1(z.read(path)).hexdigest()[:16]
            pending_images[path] = h
            dp = d.find('.//' + WP + 'docPr')
            alt = (dp.get('descr') or dp.get('title') or '').strip() if dp is not None else ''
            out.append({'t': 'img', 'k': f'img/{h}.webp', 'a': alt[:200]})
            stats['images'] += 1
        return out

    def add(block):
        nonlocal cur_sec
        if cur_note is None:
            return
        if cur_sec is None:  # content before the first subtopic heading
            cur_sec = {'anchor': 'overview', 'title': 'Overview' if a.lang == 'en' else 'परिचय', 'blocks': []}
            cur_note['sections'].append(cur_sec)
        cur_sec['blocks'].append(block)

    def new_note(title):
        nonlocal cur_note, cur_sec
        n = len(sum((s['notes'] for s in subjects), [])) + 1 + a.sort_base
        cur_note = {'id': f'{a.prefix.lower()}-c{n}', 'order': n, 'part': cur_part, 'title': title, 'sections': []}
        cur_sec = None
        cur_subj['notes'].append(cur_note)

    started = bool(a.h1_chapters or a.single_note)
    if a.single_note:
        new_note(a.single_note)
    for el in body:
        tag = el.tag.replace(W, '')
        if tag == 'p':
            st = style_of(el)
            text = plain(el)
            if st == 'Title':
                continue
            if a.single_note and st in ('Heading1', 'Heading2'):
                if text:
                    cur_sec = {'anchor': f's{len(cur_note["sections"]) + 1}', 'title': text, 'blocks': []}
                    cur_note['sections'].append(cur_sec)
                continue
            if a.h1_chapters and st == 'Heading1':
                if text:
                    new_note(text)
                continue
            if st == 'Heading1':
                t = text
                if re.match(r'^(Part|खंड|खण्ड)\s*[-–]?\s*\d+', t, re.I):
                    started = True
                    cur_part = re.sub(r'^(Part|खंड|खण्ड)\s*[-–]?\s*\d+\s*[:：\-–—]?\s*', '', t, flags=re.I).strip() or t
                    cur_note = None
                elif re.match(r'^(Chapter|Unit|Topic|अध्याय)\s*\d+', t, re.I):
                    started = True
                    title = re.sub(r'^(Chapter|Unit|Topic|अध्याय)\s*\d+\s*[:：\-–—]?\s*', '', t, flags=re.I).strip() or t
                    new_note(title)
                continue
            if not started or cur_note is None:
                continue
            if st == 'Heading2':
                cur_sec = {'anchor': f's{len(cur_note["sections"]) + 1}', 'title': text, 'blocks': []}
                cur_note['sections'].append(cur_sec)
                continue
            if st in ('Heading3', 'Heading4', 'Heading5'):
                if text:
                    add({'t': 'h3' if st == 'Heading3' else 'h4', 'x': runs_to_markup(el, strip_color=True).strip()})
                continue
            numpr = el.find(W + 'pPr/' + W + 'numPr')
            m = runs_to_markup(el).strip()
            if m:
                if numpr is not None:
                    il = numpr.find(W + 'ilvl')
                    add({'t': 'li', 'l': min(3, int(il.get(W + 'val')) if il is not None else 0), 'x': m})
                    stats['bullets'] += 1
                elif all_bold(el) and len(text) <= 140:
                    add({'t': 'h4', 'x': text})
                else:
                    add({'t': 'p', 'x': m})
                    stats['paragraphs'] += 1
            else:
                stats['skipped_empty'] += 1
            for ib in image_blocks(el):
                add(ib)
        elif tag == 'tbl' and started and cur_note is not None:
            rows = el.findall(W + 'tr')
            if not rows:
                continue
            grid = []
            for tr in rows:
                cells = []
                for tc in tr.findall(W + 'tc'):
                    paras = [runs_to_markup(p, strip_color=True).strip() for p in tc.findall('.//' + W + 'p')]
                    cells.append('\n'.join(x for x in paras if x))
                grid.append(cells)
            ncols = max(len(r) for r in grid)
            if ncols == 1:  # a one-column table is a boxed note: keep its colours
                lines = []
                for tr in rows:
                    for tc in tr.findall(W + 'tc'):
                        for p in tc.findall('.//' + W + 'p'):
                            mk = runs_to_markup(p).strip()
                            if mk: lines.append(mk)
                if lines:
                    add({'t': 'callout', 'x': '\n'.join(lines)})
                    stats['callouts'] += 1
            else:
                head = rows[0].find(W + 'trPr/' + W + 'tblHeader') is not None
                add({'t': 'table', 'head': [c for c in grid[0]] if head else None, 'rows': [r + [''] * (ncols - len(r)) for r in (grid[1:] if head else grid)]})
                stats['tables'] += 1
            for ib in image_blocks(el):
                add(ib)

    # pictures: convert once each, in parallel
    jobs, names = [], {}
    for path, h in pending_images.items():
        if h in names:
            continue
        tmp = os.path.join(a.out, 'images', f'_{h}.src')
        with open(tmp, 'wb') as f:
            f.write(z.read(path))
        names[h] = tmp
        jobs.append((tmp, os.path.join(a.out, 'images', f'{h}.webp'), a.max_width))
    dims = {}
    with ProcessPoolExecutor() as ex:
        for dst, w, h in ex.map(convert_image, jobs, chunksize=8):
            dims[os.path.basename(dst)[:-5]] = (w, h)
    for tmp in names.values():
        os.remove(tmp)
    for s in subjects:
        for n in s['notes']:
            for sec in n['sections']:
                for b in sec['blocks']:
                    if b['t'] == 'img':
                        w, h = dims.get(b['k'][4:-5], (0, 0))
                        b['w'], b['h'] = w, h
                sec['blocks'] = [b for b in sec['blocks'] if not (b['t'] == 'img' and b['w'] == 0)]
    for s in subjects:
        s['notes'] = [n for n in s['notes'] if n['sections']]
    subjects = [s for s in subjects if s['notes']]
    json.dump({'lang': a.lang, 'prefix': a.prefix.upper(), 'title': a.title, 'subjects': subjects}, open(os.path.join(a.out, 'notes.json'), 'w', encoding='utf-8'), ensure_ascii=False, separators=(',', ':'))
    nn = sum(len(s['notes']) for s in subjects)
    ns = sum(len(n['sections']) for s in subjects for n in s['notes'])
    rep = [f'subjects: {len(subjects)}', f'topics: {nn}', f'subtopics: {ns}'] + [f'{k}: {v}' for k, v in stats.items()] + [f'images written: {len(dims)}']
    open(os.path.join(a.out, 'report.txt'), 'w').write('\n'.join(rep) + '\n')
    print('\n'.join(rep))


if __name__ == '__main__':
    main()
