#!/usr/bin/env python3
"""
Independent checks on exported PDFs (reads the PDF itself, not our HTML).

  pip install pymupdf
  python3 packages/server/scripts/check-pdf.py file1.pdf [file2.pdf ...]
  python3 packages/server/scripts/check-pdf.py --stress 12      # against a running server

For each PDF it reports:
  - headings left as the last line of a page (orphans)
  - images that appear on more than one page (split screenshots)
  - every embedded image's pixel size (sharpness: is the 4K original intact?)
  - whether text is extractable (selectable)

--stress N generates N documents whose headings, long code blocks and long tables fall
at many different positions around page boundaries, exports them through the app,
runs the checks above, then deletes the documents.
"""
import json, random, sys, time, urllib.request
import pymupdf

BASE = 'http://localhost:4310'
FOOTER_MM = 20


def check(pdf_bytes, label):
    doc = pymupdf.open(stream=pdf_bytes, filetype='pdf')
    orphans, image_pages, text_chars = [], {}, 0
    for pno, page in enumerate(doc):
        text_chars += len(page.get_text().strip())
        for img in page.get_images(full=True):
            image_pages.setdefault(img[0], set()).add(pno + 1)
        lines = []
        bottom_limit = page.rect.height - FOOTER_MM * 2.835
        for block in page.get_text('dict')['blocks']:
            for line in block.get('lines', []):
                spans = [s for s in line['spans'] if s['text'].strip()]
                if spans and line['bbox'][1] < bottom_limit:
                    lines.append((line['bbox'][3], max(s['size'] for s in spans), ''.join(s['text'] for s in spans)))
        lines.sort()
        # Headings are >= 12pt; body 10.5pt, code 8.4pt, tables ~9.8pt.
        if lines and lines[-1][1] >= 12 and pno < len(doc) - 1:
            orphans.append((pno + 1, lines[-1][2][:60]))
    split = {x: p for x, p in image_pages.items() if len(p) > 1}
    sizes = sorted({(doc.extract_image(x)['width'], doc.extract_image(x)['height']) for x in image_pages}, reverse=True)
    ok = not orphans and not split and text_chars > 0
    print(f"{'PASS' if ok else 'FAIL'}  {label}: {len(doc)} pages, {len(image_pages)} images "
          f"{['%dx%d' % s for s in sizes][:6]}, orphaned headings={len(orphans)}, split images={len(split)}, "
          f"selectable text={'yes' if text_chars else 'NO'}")
    for p, t in orphans:
        print(f"      orphan on page {p}: {t!r}")
    return ok


def api(method, path, body=None):
    data = json.dumps(body).encode() if body is not None else None
    headers = {'content-type': 'application/json'} if data else {}
    with urllib.request.urlopen(urllib.request.Request(BASE + path, data=data, method=method, headers=headers)) as r:
        raw = r.read()
    return json.loads(raw) if raw else None


def stress_doc(seed):
    rnd = random.Random(seed)
    para = lambda n: ' '.join(['Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor.'] * n)
    code = lambda n: '```go\n' + '\n'.join(f'func step{i}(ctx context.Context) error {{ return retry(ctx, {i}) }}' for i in range(n)) + '\n```'
    table = lambda n: '| Code | Meaning | Action |\n|---|---|---|\n' + '\n'.join(f'| {400 + i} | Status meaning {i} | Retry with backoff {i} |' for i in range(n))
    parts = [f'# Pagination stress {seed}']
    for s in range(14):
        parts.append(para(rnd.randint(1, 9)))
        lvl = '#' * rnd.choice([2, 3])
        kind = s % 4
        if kind == 0:
            parts += [f'{lvl} Section {s}: long code block', code(rnd.randint(25, 70))]
        elif kind == 1:
            parts += [f'{lvl} Section {s}: long table', table(rnd.randint(15, 45))]
        elif kind == 2:
            parts += [f'{lvl} Section {s}: short', para(1)]
        else:
            parts += [f'{lvl} Section {s}: list', '\n'.join(f'- item {i} ' + para(1) for i in range(rnd.randint(3, 12)))]
    return '\n\n'.join(parts) + '\n'


def stress(n):
    jobs = []
    for seed in range(n):
        d = api('POST', '/api/documents', {'markdown': stress_doc(seed)})
        jobs.append((seed, d['id'], api('POST', f"/api/documents/{d['id']}/exports?fresh=1")['id']))
    results = []
    for seed, doc_id, job_id in jobs:
        while (job := api('GET', f'/api/exports/{job_id}'))['status'] not in ('done', 'failed'):
            time.sleep(0.4)
        pdf = urllib.request.urlopen(BASE + job['downloadUrl']).read()
        results.append(check(pdf, f'stress #{seed}'))
        api('DELETE', f'/api/documents/{doc_id}')
    return all(results)


if __name__ == '__main__':
    args = sys.argv[1:]
    if not args:
        sys.exit(__doc__)
    ok = stress(int(args[1]) if len(args) > 1 else 12) if args[0] == '--stress' else all(check(open(p, 'rb').read(), p) for p in args)
    sys.exit(0 if ok else 1)
