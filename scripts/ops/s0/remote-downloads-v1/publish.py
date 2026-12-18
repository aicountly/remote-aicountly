#!/usr/bin/python3 -I
"""Publish AICOUNTLY Remote desktop builds to downloads.aicountly.com from S0.

Replaced the GitHub workflow publish-downloads.yml (switched off at the Dev Lab cutover, since removed).
Profile remote-aicountly--downloads-production. Root only, on S0.

  1. Operator stages a build (checks every file against the manifest and SHA256SUMS, and that its
     version is higher than every version Remote ever published; checked again at publish time):
       publish.py stage <files-dir> <manifest.json>
     It prints the exact owner command for that manifest.
  2. The owner posts that command, unedited, as a comment on any issue or PR of
     aicountly/remote-aicountly on Dev Lab:
       /publish downloads <version> b<build> <manifest-sha256>
  3. The timer (publish.py --scan, every minute) finds it, checks the owner, the local
     authority pin, the branch protection and the release window, then uploads the
     files (write-once), fetches each over HTTPS, switches remote/manifest.json and
     replies on Dev Lab with the receipt. One attempt per comment.

Other modes:
  publish.py inspect                    read-only: live manifest and versions on S01
  publish.py check <manifest.json>      fetch every file over HTTPS, compare size + SHA-256
  publish.py rollback <history-file>    break-glass: switch back to a manifest saved under history/
  publish.py --check-config             validate installation, settings and authority

S01 side: transaction.py, run as downloadsaic in the web-only broker sandbox.
"""
import contextlib
import datetime as dt
import fcntl
import hashlib
import io
import json
import os
from pathlib import Path
import re
import runpy
import shlex
import shutil
import socket
import stat
import subprocess
import sys
import urllib.request
from urllib.parse import urlencode
import zipfile

PROFILE = 'remote-aicountly--downloads-production'
REPO = 'aicountly/remote-aicountly'
HERE = Path('/opt/aicountly-beta-releases/remote-downloads-v1')
STATE = Path('/var/lib/aicountly-beta-releases/remote-downloads-v1')
SETTINGS = Path('/etc/aicountly-beta-releases')
WAIVER = SETTINGS/'remote-downloads-window-waiver.json'
KEY = Path('/root/aicountly-lab-bootstrap/batch-deploy-keys/'+PROFILE)
KNOWN = SETTINGS/'s01-known-hosts'
LOGIN = 'aicd'+hashlib.sha256(PROFILE.encode()).hexdigest()[:16]
HOST, PORT = '103.69.196.155', '9898'
BASE = 'https://downloads.aicountly.com/remote'
LIMIT = 64*1024*1024
IST = dt.timezone(dt.timedelta(hours=5, minutes=30))
NAME = re.compile(r'[A-Za-z0-9][A-Za-z0-9._-]{0,120}')
EXTRA = re.compile(r'SHA256SUMS(-macos)?\.txt|UNSIGNED-(windows|macos)\.txt|NOTARISED-macos\.txt')
COMMAND = re.compile(r'/publish downloads ([0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}) b([0-9]{12}) ([0-9a-f]{64})')
AGENT = {'User-Agent': 'aicountly-remote-downloads-publisher', 'Cache-Control': 'no-cache'}


class Refused(Exception):
    pass


def require(condition, reason):
    if not condition:
        raise Refused(reason)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def now():
    return dt.datetime.now(dt.timezone.utc)


def stamp(raw):
    value = dt.datetime.fromisoformat(raw.strip().replace('Z', '+00:00'))
    require(value.tzinfo is not None, 'timestamp_without_timezone')
    return value


def trusted(path, limit):
    st = Path(path).lstat()
    require(stat.S_ISREG(st.st_mode) and st.st_uid == 0 and not st.st_mode & 0o022 and st.st_size <= limit,
            'untrusted '+str(path))
    return Path(path).read_bytes()


def save(path, data, mode=0o600):
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    tmp = path.with_name('.'+path.name+'.tmp')
    with open(tmp, 'wb') as out:
        os.fchmod(out.fileno(), mode)
        out.write(data)
        out.flush()
        os.fsync(out.fileno())
    os.replace(tmp, path)


def receipt(entry):
    STATE.mkdir(mode=0o700, parents=True, exist_ok=True)
    with open(STATE/'receipts.jsonl', 'a') as log:
        log.write(json.dumps(dict(entry, at=now().strftime('%Y-%m-%dT%H:%M:%SZ'),
                                  operator=os.environ.get('SUDO_USER', 'root')), sort_keys=True)+'\n')


@contextlib.contextmanager
def locked():
    STATE.mkdir(mode=0o700, parents=True, exist_ok=True)
    with open(STATE/'lock', 'w') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise Refused('another_publish_running')
        yield


# ---------------------------------------------------------------- S01 broker

def broker(mode, plan, payload=b''):
    trusted(KEY, 16384)
    trusted(KNOWN, 16384)
    program = trusted(HERE/'transaction.py', 256*1024).decode()
    command = 'exec '+shlex.join(['/usr/bin/python3', '-I', '-c', program, mode, json.dumps(dict(plan, product='remote'))])
    result = subprocess.run(['/usr/bin/ssh', '-T', '-F', '/dev/null', '-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes',
                             '-o', 'IdentityAgent=none', '-o', 'StrictHostKeyChecking=yes', '-o', 'UserKnownHostsFile='+str(KNOWN),
                             '-o', 'GlobalKnownHostsFile=/dev/null', '-o', 'ConnectTimeout=12', '-i', str(KEY), '-p', PORT,
                             LOGIN+'@'+HOST, command], input=payload, capture_output=True, timeout=900)
    if result.returncode:
        tail = [l for l in result.stderr.decode(errors='replace').splitlines() if l.strip()][-4:]
        receipt(dict(mode=mode, result='failed', error=tail))
        signal = re.search(r'RuntimeError: ([A-Za-z0-9_:.-]{1,160})\s*$', '\n'.join(tail))
        raise Refused('s01_'+(signal[1] if signal else 'exit_'+str(result.returncode)))
    out = json.loads(result.stdout)
    receipt(dict(mode=mode, **{k: v for k, v in out.items() if k != 'manifest'}))
    return out


# ---------------------------------------------------------------- build checks

def load_manifest(data):
    require(len(data) <= 256*1024, 'manifest_too_large')
    doc = json.loads(data)
    require(doc.get('product') == 'remote' and re.fullmatch(r'[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}', str(doc.get('version', ''))),
            'not_a_remote_manifest')
    require(doc.get('channel') in ('beta', 'production') and isinstance(doc.get('files'), list) and 0 < len(doc['files']) <= 20,
            'manifest_without_files')
    builds = set()
    for f in doc['files']:
        require(NAME.fullmatch(f.get('file', '')) and re.fullmatch('[0-9a-f]{64}', f.get('sha256', '')) and type(f.get('size')) is int,
                'bad_manifest_entry')
        require(re.fullmatch('[0-9]{12}', str(f.get('build'))) and f['build'] in f['file'] and doc['version'] in f['file'],
                'file_name_lacks_version_or_build')
        builds.add(f['build'])
    return doc, max(builds)


def version_key(version):
    return tuple(int(part) for part in version.split('.'))


HISTORY_NAME = re.compile(r'[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{6}Z-([0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3})-[0-9a-f]{12}\.json')


def require_new_version(version):
    """Every build is published under a version higher than any Remote ever published: never the same
    version again, not even a rebuild or a signed build after an unsigned one, and never one in between.
    The installed app compares versions only, so a same-version rebuild would never reach anybody.
    Ever published means the live manifest, every version directory on S01 and every manifest S0 has
    replaced (its history). The version's own directory is ignored unless that version was live once:
    a publish that failed after uploading files leaves it behind, and the retry of that same build must
    still go through. The same check as Connect's publisher (connect-downloads-v1)."""
    current = broker('inspect', {})
    seen = {v for v in current.get('versions', []) if v != version}
    if current.get('manifest'):
        seen.add(str(json.loads(current['manifest']).get('version', '')))
    for path in (STATE/'history').glob('*.json'):
        found = HISTORY_NAME.fullmatch(path.name)
        if found:
            seen.add(found[1])
    seen = {v for v in seen if re.fullmatch(r'[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}', v)}
    highest = max(seen, key=version_key) if seen else None
    require(highest is None or version_key(version) > version_key(highest),
            'version_%s_is_not_higher_than_published_%s' % (version, highest))


def package(folder, manifest_bytes):
    """Check a build folder against its manifest and SHA256SUMS; return the S01 file plan and payload."""
    doc, _ = load_manifest(manifest_bytes)
    folder = Path(folder)
    named = {f['file']: f for f in doc['files']}
    entries = list(folder.iterdir())
    require(all(p.is_file() and not p.is_symlink() for p in entries), 'staging_holds_non_files')
    present = {p.name for p in entries}
    require(set(named) <= present, 'staging_lacks_'+','.join(sorted(set(named)-present)))
    require(all(EXTRA.fullmatch(n) for n in present-set(named)), 'unexpected_staging_files')
    wanted, buf = {}, io.BytesIO()
    with zipfile.ZipFile(buf, 'w', zipfile.ZIP_STORED) as z:
        for name in sorted(present):
            data = (folder/name).read_bytes()
            if name in named:
                require(sha(data) == named[name]['sha256'] and len(data) == named[name]['size'], 'manifest_mismatch_'+name)
            wanted[name] = dict(sha256=sha(data), size=len(data))
            z.writestr(zipfile.ZipInfo(name), data)
    sums = [n for n in present if n.startswith('SHA256SUMS')]
    require(sums, 'no_SHA256SUMS')
    for name in sums:
        for line in (folder/name).read_text().splitlines():
            if line.strip():
                digest, member = line.split(None, 1)
                member = member.strip().lstrip('*')
                require(member in wanted and wanted[member]['sha256'] == digest, name+'_disagrees_'+member)
    payload = buf.getvalue()
    require(len(payload) <= LIMIT, 'payload_too_large')
    return doc, dict(version=doc['version'], files=wanted, payload_sha256=sha(payload)), payload


def https_check(doc):
    for f in doc['files']:
        url = BASE+'/'+doc['version']+'/'+f['file']
        with urllib.request.urlopen(urllib.request.Request(url, headers=AGENT), timeout=120) as r:
            data = r.read(LIMIT+1)
            require(r.status == 200, 'https_status_'+f['file'])
        require(len(data) == f['size'] and sha(data) == f['sha256'], 'https_content_differs_'+f['file'])
        print('ok', f['size'], url, flush=True)


def switch_manifest(manifest_bytes, rollback=False):
    doc, _ = load_manifest(manifest_bytes)
    https_check(doc)
    current = broker('inspect', {})
    if current['manifest']:
        old = current['manifest'].encode()
        require(sha(old) == current['manifest_sha256'], 'inspected_manifest_changed_in_transit')
        name = now().strftime('%Y-%m-%dT%H%M%SZ')+'-'+str(json.loads(old).get('version', 'x'))+'-'+current['manifest_sha256'][:12]+'.json'
        save(STATE/'history'/name, old)
    out = broker('manifest', dict(expected_current_sha256=current['manifest_sha256'], manifest_sha256=sha(manifest_bytes),
                                  rollback=rollback), manifest_bytes)
    with urllib.request.urlopen(urllib.request.Request(BASE+'/manifest.json', headers=AGENT), timeout=60) as r:
        served = r.read(256*1024)
    require(sha(served) == sha(manifest_bytes), 'served_manifest_is_not_the_new_one')
    return out


# ---------------------------------------------------------------- staging

def stage(folder, manifest_path):
    manifest_bytes = Path(manifest_path).read_bytes()
    doc, plan, _ = package(folder, manifest_bytes)
    _, build = load_manifest(manifest_bytes)
    require_new_version(doc['version'])
    digest = sha(manifest_bytes)
    target = STATE/'staging'/digest
    require(not target.exists(), 'already_staged '+str(target))
    tmp = STATE/'staging'/('.'+digest+'.tmp')
    shutil.rmtree(tmp, ignore_errors=True)
    (tmp/'files').mkdir(mode=0o700, parents=True)
    for name in plan['files']:
        shutil.copyfile(Path(folder)/name, tmp/'files'/name)
    save(tmp/'manifest.json', manifest_bytes)
    package(tmp/'files', manifest_bytes)
    os.replace(tmp, target)
    receipt(dict(mode='stage', version=doc['version'], build=build, manifest_sha256=digest, files=len(plan['files'])))
    print('Staged', doc['version'], 'build', build, '('+doc['channel']+')', 'as', target)
    print('Owner command, to post unedited on Dev Lab', REPO+':')
    print('  /publish downloads %s b%s %s' % (doc['version'], build, digest))


# ---------------------------------------------------------------- Dev Lab gate

def lab_client():
    def safe(p):
        s = p.lstat()
        require(p.resolve() == p and stat.S_ISREG(s.st_mode) and not s.st_uid and not s.st_mode & 0o022, 'unsafe_dependency')
        return p
    worker = runpy.run_path(str(safe(Path('/opt/aic-pr-sync/worker.py'))))
    require(worker['LAB'] == 'http://127.0.0.1:13000', 'unexpected_private_origin')
    token = trusted(Path('/root/aicountly-lab-bootstrap/migration-token'), 8192).decode().strip()
    return worker['Forge']('forgejo', worker['LAB'], token).api


def authorized(lab):
    pins = json.loads(trusted(Path('/etc/aicountly-local-authority.json'), 1024*1024))
    pin = pins.get(REPO)
    require(pin and 'downloads-production' in pin['profiles'], 'local_authority_does_not_grant_downloads')
    meta = lab('/repos/'+REPO)
    require(meta['id'] == pin['id'] and meta['full_name'].lower() == REPO and meta['private'] and not meta.get('mirror')
            and not meta.get('archived') and meta['default_branch'] == 'main', 'repository_changed')
    guard = lab('/repos/'+REPO+'/branch_protections/main')
    require(all(guard.get(k) == v for k, v in pin['guard'].items()), 'branch_protection_weakened')


def window_open(digest, when):
    if not 8 <= when.astimezone(IST).hour < 20:
        return True
    if not WAIVER.exists():
        return False
    w = json.loads(trusted(WAIVER, 4096))
    granted, expires = stamp(w['granted_utc']), stamp(w['expires_utc'])
    return (w.get('profile') == PROFILE and w.get('manifest_sha256') == digest and w.get('reason')
            and granted <= when < expires and expires-granted <= dt.timedelta(hours=2))


def scan():
    require(socket.gethostname().split('.')[0] == 's0', 'expected_s0')
    activated = stamp(trusted(STATE/'activated-at', 128).decode())
    when = now()
    after = max(activated, when-dt.timedelta(hours=48))
    owner = json.loads(trusted(Path('/etc/aicountly-pr-sync/forgejo-owner.json'), 4096))
    require(owner.get('login') == 'rahul' and type(owner.get('id')) is int, 'owner_config_changed')
    lab = lab_client()
    ep = '/repos/'+REPO
    found = []
    for page in range(1, 41):
        rows = lab(ep+'/issues/comments?'+urlencode(dict(since=after.isoformat(), limit=50, page=page)))
        for row in rows:
            actor = row.get('user') or {}
            match = COMMAND.fullmatch(row.get('body') or '')
            issue = re.search(re.escape(ep)+r'/issues/([1-9][0-9]*)/?$', row.get('issue_url') or '') or \
                re.search(r'/'+re.escape(REPO)+r'/(?:pulls|issues)/([1-9][0-9]*)/?$', row.get('pull_request_url') or '')
            if (match and issue and actor.get('id') == owner['id'] and actor.get('login') == owner['login']
                    and row['created_at'] == row['updated_at'] and after <= stamp(row['created_at']) <= when
                    and type(row['id']) is int and row['id'] > 0 and not (STATE/'attempts'/str(row['id'])).exists()):
                found.append((row['id'], int(issue[1]), match.groups()))
        if len(rows) < 50:
            break
    else:
        raise Refused('comment_scan_limit')
    if not found:
        return
    comment, number, (version, build, digest) = min(found)
    if not window_open(digest, when):
        print('held outside_release_window', comment, flush=True)
        return 'held'
    with locked():
        save(STATE/'attempts'/str(comment), b'')
        reply = lambda text: lab(ep+'/issues/'+str(number)+'/comments', 'POST', dict(body=text))
        try:
            authorized(lab)
            fresh = lab(ep+'/issues/comments/'+str(comment))
            require(fresh['body'] == '/publish downloads %s b%s %s' % (version, build, digest) and
                    fresh['user']['id'] == owner['id'] and fresh['created_at'] == fresh['updated_at'], 'command_changed')
            folder = STATE/'staging'/digest
            manifest_bytes = trusted(folder/'manifest.json', 256*1024)
            require(sha(manifest_bytes) == digest, 'staged_manifest_changed')
            doc, top = load_manifest(manifest_bytes)
            require(doc['version'] == version and top == build, 'command_does_not_match_staged_build')
            doc, plan, payload = package(folder/'files', manifest_bytes)
            # Again at publish time: another version may have gone live since this one was staged.
            require_new_version(doc['version'])
            files = broker('files', plan, payload)
            out = switch_manifest(manifest_bytes)
        except Exception as error:
            reason = str(error) if isinstance(error, Refused) else type(error).__name__
            receipt(dict(mode='owner_command', comment=comment, result='failed', reason=reason))
            reply('Remote downloads publish **failed** for %s b%s: `%s`. Nothing after the failing step ran; '
                  'the live manifest changes only in the last step. One attempt per command: post a new one after fixing.' % (version, build, reason))
            raise
        receipt(dict(mode='owner_command', comment=comment, result='published', version=version, build=build, manifest_sha256=digest))
        reply('Remote %s (build %s, %s) is published on downloads.aicountly.com.\n\n'
              '- Files: %d written, %d already present, each fetched back over HTTPS and checked\n'
              '- Manifest: %s → %s (previous saved on S0 for rollback)\n'
              '- Owner command: comment %d' % (version, build, doc['channel'], files['written'], files['already_present'],
                                              (out.get('previous_sha256') or 'none')[:12], digest[:12], comment))
        print('AIC_REMOTE_DOWNLOADS_PUBLISHED', json.dumps(dict(version=version, build=build, comment=comment)), flush=True)
        return 'published'


def check_config():
    for name in ('publish.py', 'transaction.py'):
        trusted(HERE/name, 256*1024)
    trusted(KEY, 16384)
    trusted(KNOWN, 16384)
    stamp(trusted(STATE/'activated-at', 128).decode())
    authorized(lab_client())
    print('AIC_REMOTE_DOWNLOADS_READY', PROFILE)


def main(argv):
    require(os.geteuid() == 0, 'run_as_root')
    mode, args = (argv[1] if len(argv) > 1 else ''), argv[2:]
    try:
        if mode == '--scan' and not args:
            scan()
        elif mode == '--check-config' and not args:
            check_config()
        elif mode == 'inspect' and not args:
            out = broker('inspect', {})
            live = json.loads(out['manifest']) if out['manifest'] else {}
            print(json.dumps(dict(live_version=live.get('version'), live_generated=live.get('generated'),
                                  manifest_sha256=out['manifest_sha256'], versions=out['versions']), indent=1))
        elif mode == 'stage' and len(args) == 2:
            with locked():
                stage(*args)
        elif mode == 'check' and len(args) == 1:
            https_check(load_manifest(Path(args[0]).read_bytes())[0])
        elif mode == 'rollback' and len(args) == 1:
            path = Path(args[0]).resolve()
            require(path.parent == STATE/'history', 'rollback_takes_a_file_under_'+str(STATE/'history'))
            with locked():
                print(json.dumps(switch_manifest(trusted(path, 256*1024), rollback=True)))
        else:
            raise SystemExit(__doc__)
    except Refused as error:
        raise SystemExit('refused: '+str(error))


if __name__ == '__main__':
    main(sys.argv)
