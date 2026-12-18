"""Gate tests for publish.py with a fake Dev Lab and a fake S01. Run as root on S0 (python3 -I test_publish.py)."""
import datetime as dt
import hashlib
import json
import os
from pathlib import Path
import runpy
import sys
import tempfile

HERE = Path(__file__).resolve().parent
sha = lambda d: hashlib.sha256(d).hexdigest()
UTC = dt.timezone.utc

def fresh(now_utc, comments, waiver=None, authority_ok=True, live='2.2.1', s01_versions=('2.2.0', '2.2.1')):
    m = runpy.run_path(str(HERE/'publish.py'))['scan'].__globals__
    base = Path(tempfile.mkdtemp()).resolve()
    m['STATE'] = base/'state'
    m['WAIVER'] = base/'waiver.json'
    m['STATE'].mkdir(mode=0o700)
    m['save'](m['STATE']/'activated-at', b'2026-12-16T00:00:00+00:00')
    if waiver:
        m['save'](m['WAIVER'], json.dumps(waiver).encode(), 0o644)
    calls = []
    posted = []
    def lab(path, method='GET', data=None):
        if method == 'POST':
            posted.append((path, data['body']))
            return {}
        if '/issues/comments?' in path:
            return comments
        if '/issues/comments/' in path:
            cid = int(path.rsplit('/', 1)[1])
            return next(c for c in comments if c['id'] == cid)
        raise AssertionError(path)
    def authorized(_lab):
        m['require'](authority_ok, 'local_authority_does_not_grant_downloads')
    def broker(mode, plan, payload=b''):
        if mode == 'inspect':
            doc = json.dumps(dict(product='remote', version=live)) if live else None
            return dict(result='inspected', manifest=doc, manifest_sha256=sha(doc.encode()) if doc else None,
                        versions=list(s01_versions))
        calls.append(mode)
        return dict(result='files_in_place', written=len(plan['files']), already_present=0)
    def switch(manifest_bytes, rollback=False):
        calls.append('switch')
        return dict(result='manifest_switched', previous_sha256='a'*64)
    real_trusted = m['trusted']
    m.update(lab_client=lambda: lab, authorized=authorized, broker=broker, switch_manifest=switch, now=lambda: now_utc,
             trusted=lambda p, limit: (json.dumps({'login': 'rahul', 'id': 1}).encode()
                                       if str(p).endswith('forgejo-owner.json') else real_trusted(p, limit)))
    m['socket'].gethostname = lambda: 's0'
    return m, base, calls, posted

def build(base):
    files = base/'build'
    files.mkdir()
    exe = b'installer bytes'
    (files/'Aicountly-Remote-9.9.9-b202612160722-x64-Setup.exe').write_bytes(exe)
    (files/'SHA256SUMS.txt').write_text(sha(exe)+'  Aicountly-Remote-9.9.9-b202612160722-x64-Setup.exe\n')
    man = json.dumps(dict(product='remote', version='9.9.9', channel='beta', generated='x', files=[dict(
        file='Aicountly-Remote-9.9.9-b202612160722-x64-Setup.exe', build='202612160722', size=len(exe), sha256=sha(exe))])).encode()
    (base/'manifest.json').write_bytes(man)
    return files, man

def comment(cid, body, user_id=1, login='rahul', edited=False, at='2026-12-16T15:00:00Z'):
    return dict(id=cid, body=body, user=dict(id=user_id, login=login), created_at=at,
                updated_at='2026-12-16T15:05:00Z' if edited else at,
                issue_url='http://127.0.0.1:13000/api/v1/repos/aicountly/remote-aicountly/issues/22')

NIGHT = dt.datetime(2026, 12, 16, 16, 0, tzinfo=UTC)   # 21:30 IST, window open
DAY = dt.datetime(2026, 12, 16, 8, 0, tzinfo=UTC)      # 13:30 IST, window closed
ok = 0

def case(name, condition):
    global ok
    assert condition, name
    ok += 1
    print('ok', name)

# 1. staging refuses a build whose file differs from the manifest
m, base, calls, posted = fresh(NIGHT, [])
files, man = build(base)
(files/'UNEXPECTED.bin').write_bytes(b'x')
try:
    m['stage'](files, base/'manifest.json'); case('stage refuses extra file', False)
except m['Refused'] as e:
    case('stage refuses extra file', 'unexpected_staging_files' in str(e))
(files/'UNEXPECTED.bin').unlink()
(files/'Aicountly-Remote-9.9.9-b202612160722-x64-Setup.exe').write_bytes(b'tampered bytes!')
try:
    m['stage'](files, base/'manifest.json'); case('stage refuses tampered installer', False)
except m['Refused'] as e:
    case('stage refuses tampered installer', 'manifest_mismatch' in str(e))

def staged(now_utc, comments, **kw):
    m, base, calls, posted = fresh(now_utc, comments, **kw)
    files, man = build(base)
    m['stage'](files, base/'manifest.json')
    return m, base, calls, posted, sha(man)

digest = sha(build(Path(tempfile.mkdtemp()))[1])
good = '/publish downloads 9.9.9 b202612160722 '+digest

# 2. the exact owner command publishes once, and replies
m, base, calls, posted, d = staged(NIGHT, [comment(10, good)])
m['scan']()
case('owner command publishes', calls == ['files', 'switch'] and 'is published' in posted[0][1] and posted[0][0].endswith('/issues/22/comments'))
calls.clear(); m['scan']()
case('one attempt per comment', calls == [])

# 3. not the owner, edited, wrong digest, wrong text
for label, c in [('other user ignored', comment(11, good, user_id=7, login='mallory')),
                 ('edited command ignored', comment(12, good, edited=True)),
                 ('extra words ignored', comment(13, good+' please')),
                 ('old command ignored', comment(14, good, at='2026-12-13T15:00:00Z'))]:
    m, base, calls, posted, d = staged(NIGHT, [c])
    m['scan']()
    case(label, calls == [] and posted == [])

# 4. a command naming a build that was not staged fails and says so
m, base, calls, posted = fresh(NIGHT, [comment(15, '/publish downloads 9.9.9 b202612160722 '+'b'*64)])
try:
    m['scan'](); case('unstaged digest refused', False)
except Exception:
    case('unstaged digest refused', calls == [] and 'failed' in posted[0][1])

# 5. daytime: held without spending the attempt; a waiver for this manifest opens it
m, base, calls, posted, d = staged(DAY, [comment(16, good, at='2026-12-16T07:45:00Z')])
r = m['scan']()
case('held outside window', r == 'held' and calls == [] and not (m['STATE']/'attempts'/'16').exists())
w = dict(profile='remote-aicountly--downloads-production', manifest_sha256=digest, reason='allowed by admin',
         granted_utc='2026-12-16T07:30:00+00:00', expires_utc='2026-12-16T09:00:00+00:00')
m, base, calls, posted, d = staged(DAY, [comment(17, good, at='2026-12-16T07:45:00Z')], waiver=w)
m['scan']()
case('waiver opens window', calls == ['files', 'switch'])
m, base, calls, posted, d = staged(DAY, [comment(18, good, at='2026-12-16T07:45:00Z')], waiver=dict(w, manifest_sha256='c'*64))
m['scan']()
case('waiver for another manifest does not', calls == [])

# 6. local authority withdrawn: refused before any S01 call
m, base, calls, posted, d = staged(NIGHT, [comment(19, good)], authority_ok=False)
try:
    m['scan'](); case('authority withdrawn refused', False)
except Exception:
    case('authority withdrawn refused', calls == [] and 'local_authority' in posted[0][1])

# 7. a command for a different version than the staged manifest
m, base, calls, posted, d = staged(NIGHT, [comment(20, '/publish downloads 9.9.8 b202612160722 '+digest)])
try:
    m['scan'](); case('version mismatch refused', False)
except Exception:
    case('version mismatch refused', calls == [] and 'command_does_not_match' in posted[0][1])

# 8. every build carries a version above everything Remote ever published
def refused(m, action, reason):
    try:
        action()
    except m['Refused'] as e:
        return reason in str(e)
    return False

for label, kw in [('the live version again is refused', dict(live='9.9.9', s01_versions=('9.9.9',))),
                  ('a lower version is refused', dict(live='10.0.0', s01_versions=('10.0.0',))),
                  ('a version below a directory on S01 is refused', dict(live='2.2.1', s01_versions=('2.2.1', '9.10.0')))]:
    m, base, calls, posted = fresh(NIGHT, [], **kw)
    files, man = build(base)
    case(label, refused(m, lambda: m['stage'](files, base/'manifest.json'), 'is_not_higher_than_published'))
    case(label+' (nothing staged)', not (m['STATE']/'staging').exists() or not any((m['STATE']/'staging').iterdir()))
m, base, calls, posted = fresh(NIGHT, [], live='2.2.1', s01_versions=('2.2.1', '9.9.9'))
m['save'](m['STATE']/'history'/'2026-12-18T150000Z-9.9.9-0123456789ab.json', b'{}')
files, man = build(base)
case('a version that was live once, then rolled back, is refused',
     refused(m, lambda: m['stage'](files, base/'manifest.json'), 'is_not_higher_than_published_9.9.9'))
m, base, calls, posted = fresh(NIGHT, [], live=None, s01_versions=())
files, man = build(base)
m['stage'](files, base/'manifest.json')
case('the first version ever goes through', (m['STATE']/'staging'/sha(man)).is_dir())
m, base, calls, posted, d = staged(NIGHT, [comment(24, good)], s01_versions=('2.2.1', '9.9.9'))
m['scan']()
case('a retry after a failed upload (its own directory, never live) goes through', calls == ['files', 'switch'])
m, base, calls, posted, d = staged(NIGHT, [comment(25, good)])
real_broker = m['broker']
m['broker'] = lambda mode, plan, *a, **k: (dict(manifest=json.dumps(dict(version='9.9.9')), manifest_sha256='x', versions=['9.9.9'])
                                           if mode == 'inspect' else real_broker(mode, plan, *a, **k))
try:
    m['scan'](); case('a version published after staging is refused at publish time', False)
except Exception:
    case('a version published after staging is refused at publish time', calls == [] and 'is_not_higher_than_published' in posted[0][1])

print('ALL OK', ok)
