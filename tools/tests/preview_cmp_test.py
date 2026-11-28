#!/usr/bin/env python3
"""Offline test for tools/preview_cmp.py and its glue in tools/auto_refresh.sh (local stub HTTP server, no Cloudflare, no GitHub).
Run: python3 tools/tests/preview_cmp_test.py   (exit 0 = all pass)
Rules under test (spec for the Nov 28 2026 preview-500 fix):
  retry only mismatched files; leftover static-asset 5xx only -> exit 3 + WARN (continue to Production);
  any 200 content mismatch (html/json/js/css or static), any 4xx, any 5xx on a data/HTML file, a connection error -> exit 1 (fail 18)."""
import os, sys, subprocess, tempfile, threading, http.server, collections, shutil, re

HERE = os.path.dirname(os.path.abspath(__file__)); ROOT = os.path.dirname(os.path.dirname(HERE))
CMP = os.path.join(ROOT, 'tools', 'preview_cmp.py')
SITE_FILES = {
    'index.html': b'<html>home</html>', 'team/byu/index.html': b'<html>byu</html>', 'data/scores.json': b'{"a":1}',
    'app.js': b'var a=1;', 'app.css': b'a{}', 'favicon.ico': b'\x00\x00ico', 'robots.txt': b'User-agent: *\n',
    'logo.png': b'\x89PNG', 'site.webmanifest': b'{"name":"k"}', '_worker.js': b'skipped', '_headers': b'skipped',
}
F = 0
def chk(name, ok, extra=''):
    global F
    if ok: print('ok   ' + name)
    else: F += 1; print('FAIL ' + name + ' ' + extra)

class H(http.server.BaseHTTPRequestHandler):
    behavior = {}   # path -> callable(n) -> (status, body|None) ; n = how many times this path was requested so far
    hits = collections.Counter()
    def log_message(self, *a): pass
    def do_GET(self):
        path = self.path.split('?')[0]; path = path if path == '/' else path.rstrip('/'); key = path  # bytecmp strips 'index.html' and leaves '/team/byu/'
        H.hits[key] += 1; n = H.hits[key]
        local = '/' + path.lstrip('/')
        rule = H.behavior.get(key)
        if rule: status, body = rule(n)
        else:
            f = 'index.html' if path == '/' else path.lstrip('/')
            if f + '/index.html' in SITE_FILES: f += '/index.html'
            body = SITE_FILES.get(f); status = 200 if body is not None else 404
        if body is None: body = b'x'
        self.send_response(status); self.send_header('Content-Length', str(len(body))); self.end_headers(); self.wfile.write(body)

def serve():
    s = http.server.ThreadingHTTPServer(('127.0.0.1', 0), H); threading.Thread(target=s.serve_forever, daemon=True).start(); return s

def run(behavior, tries='4'):
    H.behavior = behavior; H.hits = collections.Counter()
    env = dict(os.environ, KT_PREVIEW_TRIES=tries, KT_PREVIEW_SLEEPS='0.2', KT_PREVIEW_INNER_SLEEP='0.05')
    p = subprocess.run([sys.executable, CMP, SITE, 'http://127.0.0.1:%d' % srv.server_address[1]], capture_output=True, text=True, env=env)
    return p.returncode, p.stdout + p.stderr

tmp = tempfile.mkdtemp(prefix='kt-pcmp-', dir=os.environ.get('TMPDIR'))
SITE = os.path.join(tmp, 'site')
for f, b in SITE_FILES.items():
    os.makedirs(os.path.dirname(os.path.join(SITE, f)), exist_ok=True); open(os.path.join(SITE, f), 'wb').write(b)
srv = serve()
S = lambda f: SITE_FILES[f]
try:
    # unit: classification of file names
    sys.path.insert(0, os.path.join(ROOT, 'tools')); import preview_cmp as pc
    chk('static ext set', all(pc.is_static_asset(x) for x in ('favicon.ico', 'robots.txt', 'a/b/logo.PNG', 'site.webmanifest', 'img/x.svg', 'manifest.json')))
    chk('data/html/js/css never static', not any(pc.is_static_asset(x) for x in ('index.html', 'data/scores.json', 'app.js', 'app.css', 'sitemap.xml', 'data/robots.json', 'a.txt')))
    chk('tolerable only 5xx on static', pc.tolerable('favicon.ico', ('HTTP', 500)) and not pc.tolerable('favicon.ico', ('HTTP', 404)) and not pc.tolerable('favicon.ico', ('MISMATCH', 200))
        and not pc.tolerable('index.html', ('HTTP', 500)) and not pc.tolerable('favicon.ico', ('ERR', 'timed out')) and pc.tolerable('robots.txt', ('HTTP', 503)))

    rc, out = run({}); chk('A all match -> 0', rc == 0 and 'mismatch 0' in out, out)
    # B: favicon 500 for the first 4 requests (round 1 uses 3 inner tries, round 2 gets the 4th then OK) -> recovers, 0
    rc, out = run({'/favicon.ico': lambda n: (500, b'e') if n <= 4 else (200, S('favicon.ico'))})
    chk('B favicon 500 then 200 -> 0', rc == 0 and 'retry 1/3' in out, out)
    chk('B retries only the mismatched file (index fetched once)', H.hits['/'] == 1 and H.hits['/team/byu'] == 1 and H.hits['/favicon.ico'] > 3, str(dict(H.hits)))
    # C: robots persistent 500 -> warn exit 3
    rc, out = run({'/robots.txt': lambda n: (500, b'e')})
    chk('C robots persistent 500 -> 3 + WARN naming it', rc == 3 and re.search(r'WARN preview static asset robots\.txt still HTTP 500', out), out)
    chk('C used all 4 rounds', 'retry 3/3' in out, out)
    # C2: favicon + robots + png + manifest all 5xx -> 3
    rc, out = run({'/favicon.ico': lambda n: (502, b'e'), '/robots.txt': lambda n: (500, b'e'), '/logo.png': lambda n: (503, b'e'), '/site.webmanifest': lambda n: (500, b'e')})
    chk('C2 four static assets 5xx -> 3', rc == 3 and out.count('WARN preview static asset') == 4, out)
    # D: html content mismatch with 200
    rc, out = run({'/team/byu': lambda n: (200, b'<html>STALE</html>')})
    chk('D html mismatch -> 1', rc == 1 and 'team/byu/index.html' in out and 'MISMATCH' in out, out)
    # E: json mismatch
    rc, out = run({'/data/scores.json': lambda n: (200, b'{"a":2}')}); chk('E json mismatch -> 1', rc == 1 and 'data/scores.json' in out, out)
    # E2: js and css mismatch
    rc, out = run({'/app.js': lambda n: (200, b'x')}); chk('E2 js mismatch -> 1', rc == 1, out)
    rc, out = run({'/app.css': lambda n: (200, b'x')}); chk('E3 css mismatch -> 1', rc == 1, out)
    # F: static asset 200 with wrong bytes
    rc, out = run({'/favicon.ico': lambda n: (200, b'WRONG')}); chk('F favicon 200 wrong bytes -> 1', rc == 1 and 'favicon.ico' in out, out)
    # G: 4xx on static asset
    rc, out = run({'/robots.txt': lambda n: (404, b'nf')}); chk('G robots 404 -> 1', rc == 1 and 'robots.txt' in out, out)
    # H: persistent 5xx on data / html
    rc, out = run({'/data/scores.json': lambda n: (500, b'e')}); chk('H json 500 persistent -> 1', rc == 1 and 'data/scores.json' in out, out)
    rc, out = run({'/team/byu': lambda n: (500, b'e')}); chk('H2 html 500 persistent -> 1', rc == 1, out)
    # I: mixed: favicon 5xx (tolerable) + html mismatch -> 1, and the html is reported
    rc, out = run({'/favicon.ico': lambda n: (500, b'e'), '/': lambda n: (200, b'<html>STALE</html>')})
    chk('I favicon 5xx + html mismatch -> 1', rc == 1 and 'index.html' in out, out)
    # J: recovers mid-way for html (5xx twice then good) -> 0 (retry also covers real files)
    rc, out = run({'/team/byu': lambda n: (500, b'e') if n <= 4 else (200, S('team/byu/index.html'))}); chk('J html 5xx then OK -> 0', rc == 0, out)
    # K: robots 5xx for the whole of round 1-3 but OK on round 4 -> 0
    rc, out = run({'/robots.txt': lambda n: (500, b'e') if n <= 9 else (200, S('robots.txt'))}); chk('K robots OK on last round -> 0', rc == 0, out)
    # L: connection refused -> not a 5xx -> 1
    srv2 = http.server.ThreadingHTTPServer(('127.0.0.1', 0), H); port = srv2.server_address[1]; srv2.server_close()
    env = dict(os.environ, KT_PREVIEW_TRIES='2', KT_PREVIEW_SLEEPS='0.1', KT_PREVIEW_INNER_SLEEP='0.05')
    p = subprocess.run([sys.executable, CMP, SITE, 'http://127.0.0.1:%d' % port], capture_output=True, text=True, env=env)
    chk('L connection refused -> 1', p.returncode == 1, p.stdout + p.stderr)
    # M: tries=1 means no retry (a 5xx that would recover is a leftover; static -> 3)
    rc, out = run({'/favicon.ico': lambda n: (500, b'e') if n <= 3 else (200, S('favicon.ico'))}, tries='1'); chk('M tries=1: no retry rounds', 'retry' not in out and rc == 3, out)

    # glue: the exact case-block from auto_refresh.sh, with stub say/fail, mapped to the real exit codes
    sh = open(os.path.join(ROOT, 'tools', 'auto_refresh.sh')).read()
    m = re.search(r'^PRC=0; .*?^esac$', sh, re.S | re.M); chk('glue block found in auto_refresh.sh', bool(m))
    glue = m.group(0) if m else 'exit 99'
    def sh_run(behavior):
        H.behavior = behavior; H.hits = collections.Counter()
        rd = os.path.join(tmp, 'rd'); os.makedirs(rd, exist_ok=True); os.makedirs(os.path.join(rd, 'deploy'), exist_ok=True)
        shutil.rmtree(os.path.join(rd, 'deploy')); shutil.copytree(SITE, os.path.join(rd, 'deploy'))
        script = 'say(){ echo "SAY $*"; }\nfail(){ echo "FAIL($1): $2"; exit $1; }\nTOOLS=%s/tools RD=%s PURL=http://127.0.0.1:%d\n%s\necho CONTINUED\n' % (ROOT, rd, srv.server_address[1], glue)
        p = subprocess.run(['bash', '-c', script], capture_output=True, text=True, env=dict(os.environ, KT_PREVIEW_TRIES='3', KT_PREVIEW_SLEEPS='0.2', KT_PREVIEW_INNER_SLEEP='0.05'))
        return p.returncode, p.stdout + p.stderr
    rc, out = sh_run({}); chk('glue ok -> continues', rc == 0 and 'CONTINUED' in out, out)
    rc, out = sh_run({'/robots.txt': lambda n: (500, b'e'), '/favicon.ico': lambda n: (500, b'e')})
    chk('glue static 5xx -> WARN line names both, continues', rc == 0 and 'CONTINUED' in out and 'SAY' in out and 'WARN preview byte-compare' in out and 'robots.txt' in out and 'favicon.ico' in out, out)
    rc, out = sh_run({'/data/scores.json': lambda n: (200, b'{"a":2}')}); chk('glue json mismatch -> fail 18, no continue', rc == 18 and 'CONTINUED' not in out and 'FAIL(18): preview byte-compare' in out, out)
    rc, out = sh_run({'/robots.txt': lambda n: (404, b'x')}); chk('glue 404 -> fail 18', rc == 18 and 'CONTINUED' not in out, out)
finally:
    srv.shutdown(); shutil.rmtree(tmp, ignore_errors=True)
print('FAILED %d' % F if F else 'ALL PASS'); sys.exit(1 if F else 0)
