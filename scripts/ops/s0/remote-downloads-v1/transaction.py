"""S01 side of the Remote desktop downloads publisher (remote-aicountly--downloads-production).

Runs as downloadsaic inside the S01 web-only broker sandbox. Three modes:
  inspect   read-only: the live manifest and the versions on disk
  files     add one version's files under public_html/remote/<version>/ (write-once:
            an existing file must already hold exactly the same bytes)
  manifest  replace public_html/remote/manifest.json, only if the live one is still the
            one S0 inspected, and only if every file it names is on disk with that size
            and SHA-256. Rollback is this same mode with an earlier manifest.
"""
import hashlib
import io
import json
import os
from pathlib import Path
import pwd
import re
import stat
import sys
import tempfile
import zipfile

LIMIT = 64*1024*1024
PRODUCT = 'remote'
NAME = re.compile(r'[A-Za-z0-9][A-Za-z0-9._-]{0,120}')
VERSION = re.compile(r'[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}')


def require(condition, reason):
    if not condition:
        raise RuntimeError(reason)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def regular(path):
    """SHA-256 and size of a plain file, None if absent; refuses links and odd files."""
    if not path.parent.exists():
        return None
    require(path.parent.resolve(strict=True) == path.parent, 'unexpected_symlink')
    try:
        st = path.lstat()
    except FileNotFoundError:
        return None
    require(stat.S_ISREG(st.st_mode) and st.st_nlink == 1 and st.st_size <= LIMIT, 'unexpected_file')
    return sha(path.read_bytes()), st.st_size


def place(path, data, mode=0o644):
    with tempfile.NamedTemporaryFile(dir=path.parent, prefix='.rdl-', delete=False) as tmp:
        name = Path(tmp.name)
        try:
            tmp.write(data)
            tmp.flush()
            os.fchmod(tmp.fileno(), mode)
            os.fsync(tmp.fileno())
            os.replace(name, path)
        finally:
            name.unlink(missing_ok=True)
    require(regular(path) == (sha(data), len(data)), 'write_verification_failed')


def check_manifest(root, data):
    doc = json.loads(data)
    require(doc.get('product') == PRODUCT and VERSION.fullmatch(str(doc.get('version', ''))), 'manifest_identity')
    files = doc.get('files')
    require(isinstance(files, list) and 0 < len(files) <= 20, 'manifest_files')
    folder = root/doc['version']
    for entry in files:
        name = entry.get('file', '')
        require(NAME.fullmatch(name) is not None, 'manifest_file_name')
        require(regular(folder/name) == (entry.get('sha256'), entry.get('size')), 'manifest_file_not_on_disk:'+name)
    return doc


def inspect(root):
    live = root/'manifest.json'
    state = regular(live)
    versions = sorted(p.name for p in root.iterdir() if p.is_dir() and not p.is_symlink() and VERSION.fullmatch(p.name))
    return dict(result='inspected', manifest_sha256=state and state[0],
                manifest=live.read_bytes().decode() if state else None, versions=versions)


def files(root, plan, payload):
    version = plan['version']
    require(VERSION.fullmatch(version) is not None, 'invalid_version')
    wanted = plan['files']
    require(isinstance(wanted, dict) and 0 < len(wanted) <= 20 and all(NAME.fullmatch(n) for n in wanted), 'invalid_file_list')
    require(sha(payload) == plan['payload_sha256'], 'payload_changed')
    with zipfile.ZipFile(io.BytesIO(payload)) as z:
        items = z.infolist()
        require(sorted(i.filename for i in items) == sorted(wanted) and sum(i.file_size for i in items) <= LIMIT, 'unexpected_members')
        content = {i.filename: z.read(i) for i in items}
    for name, data in content.items():
        require(sha(data) == wanted[name]['sha256'] and len(data) == wanted[name]['size'], 'member_mismatch:'+name)
    folder = root/version
    if not folder.exists():
        folder.mkdir(mode=0o755)
    require(folder.resolve(strict=True) == folder and folder.is_dir(), 'unexpected_version_folder')
    written = kept = 0
    for name in sorted(content):
        have = regular(folder/name)
        if have is not None:
            require(have == (wanted[name]['sha256'], wanted[name]['size']), 'immutable_file_differs:'+name)
            kept += 1
            continue
        place(folder/name, content[name])
        written += 1
    return dict(result='files_in_place', version=version, written=written, already_present=kept)


def manifest(root, plan, payload):
    require(sha(payload) == plan['manifest_sha256'] and len(payload) <= 256*1024, 'payload_changed')
    live = root/'manifest.json'
    current = regular(live)
    require((current and current[0]) == plan['expected_current_sha256'], 'live_manifest_changed_since_inspect')
    doc = check_manifest(root, payload)
    if current and current[0] == plan['manifest_sha256']:
        return dict(result='already_active', version=doc['version'], manifest_sha256=plan['manifest_sha256'])
    place(live, payload)
    return dict(result='manifest_switched', version=doc['version'], previous_sha256=current and current[0],
                manifest_sha256=plan['manifest_sha256'])


def main(argv, stdin):
    require(os.getpid() == 1 and os.environ.get('AICOUNTLY_S01_WEB_ONLY') == '1'
            and pwd.getpwuid(os.getuid()).pw_name == 'downloadsaic', 'incorrect_broker_scope')
    root = Path('/home/downloadsaic/public_html/remote')
    require(root.resolve(strict=True) == root and root.is_dir(), 'missing_product_folder')
    mode, plan = argv[1], json.loads(argv[2])
    require(plan.get('product') == PRODUCT, 'wrong_product')
    if mode == 'inspect':
        return inspect(root)
    payload = stdin.read(LIMIT+1)
    require(len(payload) <= LIMIT, 'oversize_payload')
    if mode == 'files':
        return files(root, plan, payload)
    if mode == 'manifest':
        return manifest(root, plan, payload)
    raise RuntimeError('unknown_mode')


if __name__ == '__main__':
    print(json.dumps(dict(main(sys.argv, sys.stdin.buffer), product=PRODUCT)))
