#!/usr/bin/env python3
"""Add new strings to the dashboard's catalogues without LuCI's tools.

dev/i18n/update.sh is the real way (it rescans the sources with LuCI's
i18n-scan.pl and merges with msgmerge), but it needs perl and GNU gettext
and is very slow on Windows. This adds only the strings named in a JSON
file, each in its sorted place, to po/templates/<domain>.pot and every
po/<lang>/<domain>.po of a package, with the translations given for the
languages that have one (the others stay empty: English is shown).

    python3 dev/i18n/add.py strings.json [--package luci-app-vantage]

strings.json:

    { "ref": "luci-app-vantage/htdocs/luci-static/resources/vantage/drawer.js",
      "strings": { "TV box": { "zh_Hans": "电视盒子", "zh_Hant": "電視盒" } } }

A string already there (same msgid, no msgctxt) is left alone. Run
dev/i18n/update.sh --check where it works to confirm the result.
"""
import argparse, glob, json, os, sys

def msgid(block):
    for line in block.split('\n'):
        if line.startswith('msgid "'):
            return line[7:-1]
    return None

def quote(s):
    return s.replace('\\', '\\\\').replace('"', '\\"')

def add(path, lang, ref, strings):
    with open(path, encoding='utf-8', newline='') as f:
        blocks = f.read().rstrip('\n').split('\n\n')
    have = {msgid(b) for b in blocks if '\nmsgctxt ' not in '\n' + b}
    added = 0
    for mid in sorted(strings):
        if quote(mid) in have:
            continue
        val = strings[mid].get(lang, '')
        block = f'#: {ref}\nmsgid "{quote(mid)}"\nmsgstr "{quote(val)}"'
        i = 1  # after the header
        while i < len(blocks) and (msgid(blocks[i]) or '') <= quote(mid):
            i += 1
        blocks.insert(i, block)
        added += 1
    with open(path, 'w', encoding='utf-8', newline='') as f:
        f.write('\n\n'.join(blocks) + '\n')
    return added

def main():
    ap = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    ap.add_argument('json')
    ap.add_argument('--package', default='luci-app-vantage')
    a = ap.parse_args()
    with open(a.json, encoding='utf-8') as f:
        spec = json.load(f)
    root = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..', a.package, 'po')
    files = glob.glob(os.path.join(root, 'templates', '*.pot')) + glob.glob(os.path.join(root, '*', '*.po'))
    if not files:
        sys.exit(f'add.py: no catalogues under {root}')
    for p in sorted(files):
        lang = os.path.basename(os.path.dirname(p))
        n = add(p, lang, spec['ref'], spec['strings'])
        print(f'{os.path.relpath(p)}: {n} added')

if __name__ == '__main__':
    main()
