#!/usr/bin/env python3
"""Builds definitions/guides.json from the guide sources in this folder.  Run:  python3 guides-src/build.py
Each module defines GUIDES (see lib.py for S, sec, G and the install helper). Order: Start here, Using MendKit,
Mac, Linux, then the tool guides alphabetically."""
import json
import pathlib
import sys

here = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(here))
import basics, mendkit, mac, linux, windows, tools1, tools2, tools3, features2, winsuite, jobs, migrate, programs, drives, benchshop  # noqa: E402
import security  # noqa: E402  agent/security-tools
from toollib import TOOLS  # noqa: E402

using = lambda m: [g for g in m.GUIDES if g['group'] == 'Using MendKit']
group = lambda m, g: [x for x in m.GUIDES if x['group'] == g]
out = basics.GUIDES + group(features2, 'Start here') + mendkit.GUIDES + using(migrate) + using(windows) + using(mac) + using(linux) + using(features2) + using(winsuite) + using(jobs) + using(benchshop) + using(programs) + using(drives) + using(security)
out += [g for g in windows.GUIDES if g['group'] == 'Windows'] + group(winsuite, 'Windows')
out += [g for g in mac.GUIDES if g['group'] == 'Mac'] + [g for g in linux.GUIDES if g['group'] == 'Linux']
out += group(features2, 'Chromebooks and phones')
out += sorted(tools1.GUIDES + tools2.GUIDES + tools3.GUIDES + group(drives, 'Tools'), key=lambda g: g['title'].lower())
import details, details_tools1, details_tools2, details_tools3, details_guides  # noqa: E402,F401
details.apply(out)
ids = [g['id'] for g in out]
assert len(ids) == len(set(ids)), 'duplicate guide ids'
assert not [t for t in TOOLS if t not in ids], 'a tool has no guide'
bad = [(g['id'], r) for g in out for r in g.get('related', []) if r not in ids]
assert not bad, f'links to missing guides: {bad}'
for g in out:
    for s in g['sections']:
        assert s['steps'], (g['id'], s['heading'])
(here.parent / 'definitions' / 'guides.json').write_text(json.dumps(out, indent=1, ensure_ascii=False))
print(f'{len(out)} guides written')
