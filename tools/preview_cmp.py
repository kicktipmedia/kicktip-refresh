#!/usr/bin/env python3
"""preview_cmp.py <site_dir> <base_url> : byte-compare a PREVIEW (pages.dev branch) deploy against the local site dir, tolerant of edge blips.

Same fetch rules as bytecmp.py (GET every static file, cache-bust, no-cache, follow redirects, email_off wrappers). It differs only in what it does
with a bad result: if more than KT_PREVIEW_FASTFAIL files (default 5) do not match in round 1, it skips retries and exits 1
(a real preview outage; the caller fails 18). Otherwise it re-fetches ONLY the files that did not match, up to KT_PREVIEW_TRIES
rounds in all (default 4), sleeping KT_PREVIEW_SLEEPS seconds between rounds (default "10,15,20"). After the last round the leftovers are classified:
  warn-only  every leftover is a static asset (icon, image, manifest, robots.txt) whose last answer was HTTP 5xx
  fail       anything else: a 200 with different bytes (any type), any 4xx, a timeout or connection error, or a 5xx on data/HTML/JS/CSS
exit: 0 all match, 3 only static-asset 5xx left (prints WARN lines, caller continues), 1 anything else (caller must fail 18).
Only the preview step uses this. The Production/live compare (live_verify.sh -> bytecmp.py) is not touched."""
import sys, os, random, time, urllib.request, urllib.error, concurrent.futures as cf

STATIC_EXT = ('.ico', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.svg', '.webmanifest')
STATIC_NAMES = ('robots.txt', 'manifest.json', 'browserconfig.xml')
INNER_SLEEP = float(os.environ.get('KT_PREVIEW_INNER_SLEEP', '1'))  # pause between the 3 quick tries of one fetch (bytecmp.py uses 1s)
SKIP = ('_worker.js', '_headers', '_redirects', '_routes.json', '404.html')


def is_static_asset(f):
    """Non-data, non-HTML/JS/CSS asset. Anything else (html, json, js, css, xml feeds, txt data) is never tolerated."""
    b = f.lower()
    return b.endswith(STATIC_EXT) or os.path.basename(b) in STATIC_NAMES


def compare(site, f, loc, b):
    if b == loc:
        return True
    # Cloudflare zone email obfuscation removes <!--email_off--> wrappers on custom domains only (same rule as bytecmp.py)
    n = loc.replace(b'<!--email_off-->', b'').replace(b'<!--/email_off-->', b'')
    return b == n


def fetch_one(site, base, bust, f):
    """-> (f, True) match | (f, ('MISMATCH', 200)) | (f, ('HTTP', code)) | (f, ('ERR', text)). Three quick tries inside, like bytecmp.py."""
    p = '/' + f
    p = p[:-10] if p.endswith('/index.html') else p
    req = urllib.request.Request(base + p + ('&' if '?' in p else '?') + 'cb=' + bust,
                                 headers={'Accept': '*/*', 'User-Agent': 'kt-bytecmp', 'Cache-Control': 'no-cache', 'Pragma': 'no-cache'})
    last = ('ERR', 'no attempt')
    for i in range(3):
        try:
            b = urllib.request.urlopen(req, timeout=30).read()
            loc = open(os.path.join(site, f), 'rb').read()
            return f, True if compare(site, f, loc, b) else ('MISMATCH', 200)
        except urllib.error.HTTPError as e:
            last = ('HTTP', e.code)
        except Exception as e:
            last = ('ERR', str(e))
        time.sleep(INNER_SLEEP)
    return f, last


def run_round(site, base, files, workers=12):
    bust = '%d-%d' % (time.time_ns() // 1000000, random.randrange(1 << 32))  # fresh cache-bust each round
    with cf.ThreadPoolExecutor(workers) as ex:
        return dict(ex.map(lambda f: fetch_one(site, base, bust, f), files))


def tolerable(f, res):
    return res is not True and res[0] == 'HTTP' and 500 <= res[1] <= 599 and is_static_asset(f)


def describe(res):
    if res[0] == 'MISMATCH':
        return 'MISMATCH'
    return 'ERR HTTP Error %s' % res[1] if res[0] == 'HTTP' else 'ERR %s' % res[1]


def main(argv):
    site, base = argv[1], argv[2].rstrip('/')
    tries = max(1, int(os.environ.get('KT_PREVIEW_TRIES', '4')))
    sleeps = [float(x) for x in os.environ.get('KT_PREVIEW_SLEEPS', '10,15,20').split(',') if x != '']
    fastfail = max(0, int(os.environ.get('KT_PREVIEW_FASTFAIL', '5')))
    files = [os.path.relpath(os.path.join(d, f), site) for d, _, x in os.walk(site) for f in x]
    files = sorted(f for f in files if f not in SKIP)
    state = run_round(site, base, files)
    bad = {f: r for f, r in state.items() if r is not True}
    first_bad = len(bad)
    rnd = 1
    # A large first-pass miss is a preview outage, not an edge blip: skip the 10-20s retries and fail now.
    if first_bad > fastfail:
        print('fast-fail: %d file(s) not matching in round 1 (threshold %d); skipping retries, treating as preview outage' % (first_bad, fastfail), flush=True)
        print(base, 'files', len(files), 'match', len(files) - len(bad), 'mismatch', len(bad), '(first pass %d, rounds %d)' % (first_bad, rnd))
        for f in sorted(bad):
            print(' ', (f, describe(bad[f])))
        return 1
    while bad and rnd < tries:
        d = sleeps[min(rnd - 1, len(sleeps) - 1)] if sleeps else 0
        print('retry %d/%d in %gs: %d file(s) not matching: %s' % (rnd, tries - 1, d, len(bad), ', '.join(sorted(bad)[:8])), flush=True)
        time.sleep(d)
        again = run_round(site, base, sorted(bad))
        bad = {f: r for f, r in again.items() if r is not True}
        rnd += 1
    print(base, 'files', len(files), 'match', len(files) - len(bad), 'mismatch', len(bad), '(first pass %d, rounds %d)' % (first_bad, rnd))
    if not bad:
        return 0
    hard = {f: r for f, r in bad.items() if not tolerable(f, r)}
    for f in sorted(hard):
        print(' ', (f, describe(hard[f])))
    if hard:
        return 1
    for f in sorted(bad):
        print('WARN preview static asset %s still HTTP %s after %d round(s); not a content mismatch, Production live byte-compare still guards' % (f, bad[f][1], rnd))
    return 3


if __name__ == '__main__':
    sys.exit(main(sys.argv))
