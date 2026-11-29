#!/usr/bin/env python3
"""Regression: last remaining SEC conference games go final (Nov 28, 2026, run 46225015066).

Live is the unbaked 8:27 PM MT Production SEC page (still lists Tennessee-Vanderbilt and
Auburn-Alabama as in progress). S0 is the 8:27 pipeline page of the same data, post-fixed
the way apply_data does. S1 is that pipeline page after both games go final: build.py
omits the Remaining conference games card (rem_html = "" if not rem) and the two finals
move to the Recent results table.

Old merge3 conflicted (conference/sec/index.html rc=2) and apply_data exited 16, holding
the Saturday night refresh. The new resolver must: drop the rem card, take S1's recent
results and standings, and keep live-only chrome (kc / What-if lab).
usage: python3 tree/tests/confmerge_sec_1128_test.py [old_merge3.py]  -> exit 0 on PASS
"""
import json,os,re,subprocess,sys,tempfile,shutil
H=os.path.dirname(os.path.abspath(__file__)); FX=H+'/fixtures/confmerge_sec_1128'
M3=os.path.join(H,'..','tools','merge3.py')
FM=json.dumps([
    ["Sat, Nov 28, 2026, 8:27 PM MT","Sat, Nov 28, 2026, 9:29 PM MT"],
    ["Nov 28, 2026, 8:27 PM MT","Nov 28, 2026, 9:29 PM MT"],
    ["Nov 28, 8:27 PM MT","Nov 28, 9:29 PM MT"],
    ["2026-11-28 20:27 MT","2026-11-28 21:29 MT"],
])
fail=0
def ok(c,m):
    global fail; print(('ok   ' if c else 'FAIL ')+m); fail+=0 if c else 1

def run(m3,live,s0,s1):
    td=tempfile.mkdtemp(); out=td+'/out'; shutil.copytree(live,out)
    r=subprocess.run([sys.executable,m3,live,s0,s1,out,td+'/r.json',FM],capture_output=True,text=True)
    return json.load(open(td+'/r.json')),out,r

def recent_table(t):
    i=t.find('<h2>Recent results</h2>')
    a=t.find('<table',i); b=t.find('</table>',a)
    return t[a:b+8]
def recent_card(t):
    import re
    m=re.search(r'<div class="card">\s*<h2>Recent results</h2>',t)
    if not m: return ''
    i=m.start(); d=0
    for x in re.finditer(r'<div\b|</div>',t[i:]):
        d+=1 if x.group(0)!='</div>' else -1
        if d==0: return t[i:i+x.end()]
    return ''
def has_rem(t):
    return bool(re.search(r'<h2>Remaining(?: conference)? games</h2>',t))
def standings_tbody(t):
    i=t.find('<table'); i=t.find('<tbody',i); j=t.find('</tbody>',i)
    return t[i:j+8]
TOK=re.compile(r'\?v=[0-9a-f]{10}')

if len(sys.argv)>1:
    r,_,_=run(sys.argv[1],FX+'/live',FX+'/s0',FX+'/s1')
    ok(any('conference/sec/index.html rc=' in x for x in r.get('conflict') or []),'regression reproduced with the old merge3: '+str(r.get('conflict')))

r,out,proc=run(M3,FX+'/live',FX+'/s0',FX+'/s1')
ok(r.get('conflict')==[],'new merge3: no conflict %s' % (r.get('conflict'),))
ok('conference/sec/index.html' in (r.get('resolved') or {}),'resolver used on the SEC page')
markers=r.get('resolved',{}).get('conference/sec/index.html') or []
ok('<!--KTRREMC-->' in markers,'rem-card deletion marker present '+str(markers))
ok(any(m=='<!--KTR2-->' or m.startswith('<!--KTR2') for m in markers) or '<!--KTR2-->' in markers,'recent-results table marker present '+str(markers))

O=open(out+'/conference/sec/index.html',encoding='utf-8').read()
L=open(FX+'/live/conference/sec/index.html',encoding='utf-8').read()
S1=open(FX+'/s1/conference/sec/index.html',encoding='utf-8').read()
ok(not has_rem(O),'merged page dropped the Remaining conference games card')
ok('href="/team/auburn/"' in recent_table(O) and 'href="/team/tennessee/"' in recent_table(O) and '30' in recent_table(O) and '26' in recent_table(O),'recent results has both Saturday night finals')
ok(TOK.sub('?v=X',recent_card(O))==TOK.sub('?v=X',recent_card(S1)),'recent results card (table + count note) is S1')
ok('Showing the latest 20 of 72' in O and '20 of 70' not in O,'count note is 20 of 72')
ok(TOK.sub('?v=X',standings_tbody(O))==TOK.sub('?v=X',standings_tbody(S1)),'standings tbody is S1')
# live-only chrome must survive (What-if lab / kc were the site-only bits next to the data)
ok('What if… in the SEC race?' in O or 'wl-cx' in O or 'data-w2lab' in O,'live What-if lab chrome kept')
ok('kc-key' in O or 'data-kc="conf"' in O or 'class="kc-t"' in O,'live kc / standings chrome kept')
ok('In progress' not in O or 'In progress' not in recent_table(O),'no leftover in-progress row in recent results')

# live-edited recent results: resolver must skip r2, not silently overwrite
td=tempfile.mkdtemp()
for s in ('live','s0','s1'): shutil.copytree(FX+'/'+s,td+'/'+s)
f=td+'/live/conference/sec/index.html'; t=open(f,encoding='utf-8').read()
rt=recent_card(t)
t=t.replace(rt, rt.replace('Showing the latest 20 of 70','Showing the latest 20 of 70 LIVE-EDIT'),1)
open(f,'w',encoding='utf-8').write(t)
r2,_,_=run(M3,td+'/live',td+'/s0',td+'/s1')
ok(any('r2 live-edited' in x for x in r2.get('resolver_skipped') or []),'live edit inside recent results: resolver skips r2 '+str(r2.get('resolver_skipped')))

print('CONFMERGE_SEC_1128','FAIL %d'%fail if fail else 'PASS'); sys.exit(1 if fail else 0)
