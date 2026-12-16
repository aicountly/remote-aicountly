import hashlib, io, json, sys, tempfile, zipfile
from pathlib import Path
sys.path.insert(0, '.')
import transaction as t
sha = lambda d: hashlib.sha256(d).hexdigest()
def z(files):
    b = io.BytesIO()
    with zipfile.ZipFile(b, 'w') as zz:
        for n, d in files.items(): zz.writestr(n, d)
    return b.getvalue()
def expect(fn, reason):
    try: fn(); print('FAIL no error for', reason); sys.exit(1)
    except RuntimeError as e: assert str(e).startswith(reason), (str(e), reason); print('ok refused', reason)
root = Path(tempfile.mkdtemp()).resolve()/'remote'; root.mkdir()
old = {'A-2.1.0-b1-x.exe': b'old'}
(root/'2.1.0').mkdir(); (root/'2.1.0'/'A-2.1.0-b1-x.exe').write_bytes(b'old')
oldm = json.dumps(dict(product='remote', version='2.1.0', files=[dict(file='A-2.1.0-b1-x.exe', sha256=sha(b'old'), size=3)])).encode()
(root/'manifest.json').write_bytes(oldm)
i = t.inspect(root); assert i['manifest_sha256'] == sha(oldm) and i['versions'] == ['2.1.0']; print('ok inspect')
new = {'A-2.2.0-b2-x.exe': b'new installer', 'SHA256SUMS.txt': b'sums'}
p = z(new); plan = dict(version='2.2.0', files={n: dict(sha256=sha(d), size=len(d)) for n, d in new.items()}, payload_sha256=sha(p))
print(t.files(root, plan, p)); print(t.files(root, plan, p))
bad = dict(new, **{'A-2.2.0-b2-x.exe': b'tampered!!!!!'}); pb = z(bad)
expect(lambda: t.files(root, dict(plan, payload_sha256=sha(pb)), pb), 'member_mismatch')
plan2 = dict(version='2.2.0', files={n: dict(sha256=sha(d), size=len(d)) for n, d in bad.items()}, payload_sha256=sha(pb))
expect(lambda: t.files(root, plan2, pb), 'immutable_file_differs')
expect(lambda: t.files(root, dict(plan, version='../x'), p), 'invalid_version')
newm = json.dumps(dict(product='remote', version='2.2.0', files=[dict(file='A-2.2.0-b2-x.exe', sha256=sha(b'new installer'), size=13)])).encode()
expect(lambda: t.manifest(root, dict(expected_current_sha256='0'*64, manifest_sha256=sha(newm)), newm), 'live_manifest_changed_since_inspect')
ghost = json.dumps(dict(product='remote', version='2.3.0', files=[dict(file='A-2.3.0-b3-x.exe', sha256='0'*64, size=1)])).encode()
expect(lambda: t.manifest(root, dict(expected_current_sha256=sha(oldm), manifest_sha256=sha(ghost)), ghost), 'manifest_file_not_on_disk')
print(t.manifest(root, dict(expected_current_sha256=sha(oldm), manifest_sha256=sha(newm)), newm))
assert (root/'manifest.json').read_bytes() == newm
print(t.manifest(root, dict(expected_current_sha256=sha(newm), manifest_sha256=sha(oldm)), oldm))
assert (root/'manifest.json').read_bytes() == oldm; print('ok rollback restores old manifest')
print('ALL OK')
