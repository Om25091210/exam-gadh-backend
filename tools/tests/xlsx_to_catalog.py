#!/usr/bin/env python3
"""Subject_Papers + Topic_Papers workbooks -> catalog.json.gz for deploy/import-test-catalog.js.
  python3 xlsx_to_catalog.py SUBJECT_DIR TOPIC_DIR out.json.gz
Layout is the "ExamGadh Test Tab - File Mapping" document: a Subject Test Papers file (50 sheets x 50 questions) per subject,
a Topic-wise Tests file (10 sheets x 20 questions) per chapter. Each question is stored once and referenced by index."""
import gzip, json, os, re, sys, collections
import openpyxl

SUBJECTS = [  # code, area, English, Hindi, Subject_Papers file
 ('ANCMED', 'indian_gs', 'Ancient & Medieval Indian History', 'प्राचीन एवं मध्यकालीन भारतीय इतिहास', 'Ancient_Medieval_Indian_History_50_Papers.xlsx'),
 ('MODHIS', 'indian_gs', 'Modern Indian History & National Movement', 'आधुनिक भारतीय इतिहास एवं राष्ट्रीय आंदोलन', 'Modern_Indian_History_National_Movement_50_Papers.xlsx'),
 ('ARTCUL', 'indian_gs', 'Indian Art, Culture & Philosophy', 'भारतीय कला, संस्कृति एवं दर्शन', 'Indian_Art_Culture_Philosophy_50_Papers.xlsx'),
 ('GEOIND', 'indian_gs', 'Geography of India & World', 'भारत एवं विश्व का भूगोल', 'Geography_of_India_World_50_Papers.xlsx'),
 ('POLIND', 'indian_gs', 'Indian Polity & Governance', 'भारतीय राजव्यवस्था एवं शासन', 'Indian_Polity_Governance_50_Papers.xlsx'),
 ('ECOIND', 'indian_gs', 'Indian Economy', 'भारतीय अर्थव्यवस्था', 'Indian_Economy_50_Papers.xlsx'),
 ('SCITEC', 'indian_gs', 'General Science, Technology & Environment', 'सामान्य विज्ञान, प्रौद्योगिकी एवं पर्यावरण', 'General_Science_Technology_Environment_50_Papers.xlsx'),
 ('CGHIST', 'cg_gs', 'History & Archaeology of Chhattisgarh', 'छत्तीसगढ़ का इतिहास एवं पुरातत्व', 'History_Archaeology_of_Chhattisgarh_50_Papers.xlsx'),
 ('CGGEO', 'cg_gs', 'Geography of Chhattisgarh', 'छत्तीसगढ़ का भूगोल', 'Geography_of_Chhattisgarh_50_Papers.xlsx'),
 ('CGPOL', 'cg_gs', 'Polity & Administration of Chhattisgarh', 'छत्तीसगढ़ की राजव्यवस्था एवं प्रशासन', 'Polity_Administration_of_Chhattisgarh_50_Papers.xlsx'),
 ('CGECO', 'cg_gs', 'Economy & Development of Chhattisgarh', 'छत्तीसगढ़ की अर्थव्यवस्था एवं विकास', 'Economy_Development_of_Chhattisgarh_50_Papers.xlsx'),
 ('CGSOC', 'cg_gs', 'Society, Tribes, Culture & Literature of Chhattisgarh', 'छत्तीसगढ़ का समाज, जनजातियाँ, संस्कृति एवं साहित्य', 'Society_Tribes_Culture_Literature_of_Chhattisgarh_50_Papers.xlsx'),
 ('CURAFF', 'cg_gs', 'Current Affairs, Sports, Personalities & Facts (India & Chhattisgarh)', 'समसामयिकी, खेल, व्यक्तित्व एवं तथ्य (भारत एवं छत्तीसगढ़)', 'Current_Affairs_Sports_Personalities_Facts_India_Chhattisgarh_50_Papers.xlsx'),
 ('NUMER', 'maths', 'Basic Numeracy', 'आधारभूत संख्यात्मकता', 'Basic_Numeracy_50_Papers.xlsx'),
 ('DATINT', 'maths', 'Data Interpretation', 'आँकड़ा निर्वचन', 'Data_Interpretation_50_Papers.xlsx'),
 ('LOGREA', 'reasoning', 'Logical Reasoning & Analytical Ability', 'तार्किक अभिक्षमता एवं विश्लेषण क्षमता', 'Logical_Reasoning_Analytical_Ability_50_Papers.xlsx'),
 ('GENMEN', 'reasoning', 'General Mental Ability', 'सामान्य मानसिक योग्यता', 'General_Mental_Ability_50_Papers.xlsx'),
 ('DECMAK', 'reasoning', 'Decision Making & Problem Solving', 'निर्णय क्षमता एवं समस्या समाधान', 'Decision_Making_Problem_Solving_50_Papers.xlsx'),
 ('INTPER', 'reasoning', 'Interpersonal Skills & Communication', 'अंतर्वैयक्तिक कौशल एवं संप्रेषण', 'Interpersonal_Skills_Communication_50_Papers.xlsx'),
 ('HINDI', 'language', 'Hindi Language', 'हिन्दी भाषा', 'Hindi_Language_50_Papers.xlsx'),
 ('CGLANG', 'language', 'Chhattisgarhi Language', 'छत्तीसगढ़ी भाषा', 'Chhattisgarhi_Language_50_Papers.xlsx'),
 ('COMPRE', 'language', 'Comprehension', 'गद्यांश बोध', 'Comprehension_50_Papers.xlsx'),
]
SUBJ = {s[0]: s for s in SUBJECTS}

def subject_of_topic(code):
    c = code.lower()
    m = re.match(r'(in|cg)(\d+)', c)
    if m:
        p, n = m.group(1), int(m.group(2))
        if p == 'in':
            for lo, hi, s in ((1,10,'ANCMED'),(11,19,'MODHIS'),(20,25,'ARTCUL'),(26,36,'GEOIND'),(37,49,'POLIND'),(50,56,'ECOIND'),(57,67,'SCITEC'),(68,70,'CURAFF')):
                if lo <= n <= hi: return s
        else:
            for lo, hi, s in ((1,3,'CURAFF'),(4,11,'CGGEO'),(12,21,'CGHIST'),(22,35,'CGSOC'),(36,43,'CGPOL'),(44,52,'CGECO'),(53,54,'CGGEO'),(55,59,'CURAFF')):
                if lo <= n <= hi: return s
    for pre, s in (('NUM','NUMER'),('DI','DATINT'),('RSN','LOGREA'),('GMA','GENMEN'),('DEC','DECMAK'),('INT','INTPER'),('HIN','HINDI'),('CGI','CGLANG'),('COMP','COMPRE')):
        if code.upper().startswith(pre): return s
    raise SystemExit(f'no subject for topic {code}')

def s(v): return '' if v is None else str(v).strip()
questions, qindex = [], {}
def add_q(row, topic):
    te, se, de, qe, o1, o2, o3, o4, ce, ee, th, sh, dh, qh, h1, h2, h3, h4, ch, eh = [s(x) for x in (list(row) + [None] * 20)[:20]]
    m = re.search(r'([1-4])', ce or ch)
    if not qe or not m: return None
    k = (qe.lower(), o1.lower(), o2.lower(), o3.lower(), o4.lower(), m.group(1))
    if k in qindex: return qindex[k]
    questions.append({'t': topic, 'd': de or 'Medium', 'a': m.group(1), 'en': [qe, o1, o2, o3, o4, ee], 'hi': [qh, h1, h2, h3, h4, eh]})
    qindex[k] = len(questions) - 1
    return qindex[k]

sdir, tdir, out = sys.argv[1:4]
topics, topic_papers, name_to_topic = [], [], {}
files = sorted(os.listdir(tdir))
def order_key(f):
    code = re.sub(r'^(India|CG|CSAT)_', '', f).split('_')[0]
    return code
issues = []
for f in files:
    if not f.endswith('.xlsx'): continue
    code = re.sub(r'^(India|CG|CSAT)_', '', f).split('_')[0]
    wb = openpyxl.load_workbook(os.path.join(tdir, f), read_only=True)
    names, hnames, sets = {}, {}, []
    for ws in wb.worksheets:
        n = int(re.search(r'(\d+)', ws.title).group(1))
        ids = []
        for row in ws.iter_rows(min_row=2, values_only=True):
            if not row or not s(row[3]): continue
            te = s(row[0]); th = s(row[10])
            names.setdefault(te, 0); names[te] += 1; hnames.setdefault(te, th)
            i = add_q(row, code)
            if i is None: issues.append(f'{f} {ws.title}: bad row'); continue
            if i not in ids: ids.append(i)
        sets.append({'n': n, 'q': ids})
    nm = list(names)
    for x in nm: name_to_topic.setdefault(x.lower(), code)
    short = lambda x: x.split(' — ')[0].strip()
    topics.append({'code': code, 'subject': subject_of_topic(code), 'en': nm[0] if len(nm) == 1 else ', '.join(short(x) for x in nm), 'hi': hnames[nm[0]] if len(nm) == 1 else ', '.join(short(hnames[x]) for x in nm), 'names': nm, 'file': f})
    topic_papers.append({'topic': code, 'sets': sets})
subject_papers = []
for code, area, en, hi, f in SUBJECTS:
    wb = openpyxl.load_workbook(os.path.join(sdir, f), read_only=True)
    papers, missing = [], collections.Counter()
    for ws in wb.worksheets:
        n = int(re.search(r'(\d+)', ws.title).group(1)); ids = []
        for row in ws.iter_rows(min_row=2, values_only=True):
            if not row or not s(row[3]): continue
            key = (s(row[3]).lower(), s(row[4]).lower(), s(row[5]).lower(), s(row[6]).lower(), s(row[7]).lower(), (re.search(r'([1-4])', s(row[8]) or s(row[18])) or [None, ''])[1])
            if key in qindex: i = qindex[key]
            else:
                t = name_to_topic.get(s(row[0]).lower())
                if not t: missing[s(row[0])] += 1; t = 'GEN-' + code
                i = add_q(row, t)
            if i is not None and i not in ids: ids.append(i)
        papers.append({'n': n, 'q': ids})
    subject_papers.append({'subject': code, 'papers': papers})
    if missing: issues.append(f'{code}: {sum(missing.values())} rows whose topic is not a chapter file -> GEN-{code}: {list(missing)[:3]}')
used = {q['t'] for q in questions}
for code, area, en, hi, f in SUBJECTS:
    if 'GEN-' + code in used: topics.append({'code': 'GEN-' + code, 'subject': code, 'en': en + ': General', 'hi': hi + ': सामान्य', 'names': [], 'file': ''})
data = {'subjects': [{'code': c, 'area': a, 'en': e, 'hi': h} for c, a, e, h, _ in SUBJECTS], 'topics': topics, 'questions': questions, 'topicPapers': topic_papers, 'subjectPapers': subject_papers}
with gzip.open(out, 'wt', encoding='utf-8') as fh: json.dump(data, fh, ensure_ascii=False, separators=(',', ':'))
print('topics', len(topics), 'questions', len(questions), 'topic sets', sum(len(t['sets']) for t in topic_papers), 'subject papers', sum(len(p['papers']) for p in subject_papers))
print(*issues[:30], sep='\n')
print('size MB', os.path.getsize(out) / 1e6)
