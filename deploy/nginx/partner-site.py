#!/usr/bin/env python3
"""Provision verified partner website vhosts from a root-owned template."""
import argparse
import fcntl
import hashlib
import ssl
import os
from pathlib import Path
import re
import subprocess
import tempfile
import time

CONF = Path('/etc/nginx/conf.d')
STATE = Path('/var/lib/llmroute-partner-site')
LIVE = Path('/etc/letsencrypt/live')
WEBROOT = '/var/www/partner-site-acme'
TEMPLATE = Path(__file__).with_name('llmroute-partner.conf.example')
CHECK = re.compile(r'(?=.{4,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}')
MARKER = '# managed by partner-site.py\n'
PLACEHOLDER = 'partner.example.com'


def validate_host(host):
    if not CHECK.fullmatch(host) or any(host == h or host.endswith('.' + h) for h in ('llmroute.club', 'silkroadai.io')):
        raise ValueError('Invalid partner hostname')


def render(host, tls=True):
    validate_host(host)
    # The same template can be included for multiple hosts in one http block.
    fmt = 'partner_site_' + hashlib.sha256(host.encode()).hexdigest()[:24]
    template = TEMPLATE.read_text().replace('partner_example_com', fmt)
    first = template.index('server {')
    second = template.index('server {', first + len('server {'))
    log_format = template[:first].replace(PLACEHOLDER, host)
    https = template[second:].replace(PLACEHOLDER, host)
    http = f'''server {{
    listen 80;
    listen [::]:80;
    server_name {host};

    access_log off;
    if ($host != {host}) {{ return 421; }}
    location ^~ /.well-known/acme-challenge/ {{ root {WEBROOT}; try_files $uri =404; }}
    location / {{ return {f'308 https://{host}$request_uri' if tls else '503'}; }}
}}
'''
    return MARKER + (log_format if tls else '') + http + (https if tls else '')


def certificate_ready(host, cert):
    leaf = cert.with_name('cert.pem')
    key = cert.with_name('privkey.pem')
    if not all(p.is_file() for p in (cert, leaf, key)):
        return False
    # x509 -checkhost alone can exit 0 for a mismatch. Verify the actual
    # served leaf and trust chain, then load the matching key without prompting.
    if cert.read_bytes().split(b'-----END CERTIFICATE-----', 1)[0] != leaf.read_bytes().split(b'-----END CERTIFICATE-----', 1)[0]:
        return False
    result = subprocess.run([
        'openssl', 'verify', '-purpose', 'sslserver', '-verify_hostname', host,
        '-untrusted', str(cert), str(leaf),
    ], capture_output=True, timeout=10)
    if result.returncode:
        return False
    try:
        ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER).load_cert_chain(cert, key, password=b'')
    except (ssl.SSLError, ValueError):
        return False
    return True


def existing_names():
    # Inspect includes as loaded by nginx, not just files named after a domain.
    config = subprocess.run(['nginx', '-T'], text=True, capture_output=True, check=True, timeout=20)
    names = set()
    for section in re.split(r'^# configuration file [^\n]+:\n', config.stdout, flags=re.M):
        if section.startswith(MARKER):
            continue
        source = re.sub(r'#[^\n]*', '', section)
        for match in re.finditer(r'(?:^|[;{}])\s*server_name\s+([^;]+);', source, re.M):
            names.update(name.strip('"\'').lower().rstrip('.') for name in match[1].split())
    return names


def write(path, text):
    with tempfile.NamedTemporaryFile('w', dir=CONF, delete=False) as f:
        f.write(text)
    os.replace(f.name, path)


def publish(path, text):
    if path.is_symlink() or (path.exists() and path.stat().st_uid != os.geteuid()):
        raise ValueError('Unsafe vhost file')
    old = path.read_text() if path.exists() else None
    if old == text:
        return
    if old is not None and not old.startswith(MARKER):
        raise ValueError('Refusing to replace unmanaged vhost')
    if text is None:
        path.unlink()
    else:
        write(path, text)
    try:
        result = subprocess.run(['nginx', '-t'], text=True, capture_output=True)
        # Nginx exits successfully even when ignoring a duplicate server_name.
        if result.returncode or 'conflicting server name' in result.stderr:
            raise ValueError('nginx configuration rejected: ' + result.stderr)
        subprocess.run(['systemctl', 'reload', 'nginx'], check=True)
    except Exception:
        if old is None:
            path.unlink()
        else:
            write(path, old)
        raise


def bound_hosts():
    query = """SELECT primary_domain FROM tenants
        WHERE status='active' AND partner_owner_id IS NOT NULL AND primary_domain = ANY(domains)
        AND NOT EXISTS (SELECT 1 FROM partner_api_domains a WHERE a.domain = tenants.primary_domain
            AND (a.state='active' OR a.valid_until > (now() AT TIME ZONE 'UTC')))"""
    rows = subprocess.check_output([
        'docker', 'exec', 'silkroadai-portal-db', 'sh', '-ec',
        'exec psql -XAt -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "$1"',
        'psql', query,
    ], text=True, timeout=20).splitlines()
    for host in rows:
        validate_host(host)
    return set(rows)


def sync():
    rows = bound_hosts()
    existing = existing_names()
    desired = {CONF / f'partner-site-{host}.conf': (host, render(host)) for host in rows if host}
    STATE.mkdir(mode=0o700, parents=True, exist_ok=True)
    failures = []
    for path, (host, text) in desired.items():
        if host in existing:
            continue
        try:
            cert = LIVE / host / 'fullchain.pem'
            if not certificate_ready(host, cert):
                # Never renew or relabel an unrelated Certbot lineage.
                if not path.exists() and cert.parent.exists():
                    raise ValueError('Existing certificate needs manual review')
                publish(path, render(host, False))
                retry = STATE / host
                if retry.exists() and time.time() - retry.stat().st_mtime < 1800:
                    continue
                retry.touch(mode=0o600)
                subprocess.run([
                    'certbot', 'certonly', '--non-interactive', '--webroot', '-w', WEBROOT,
                    '--cert-name', host, '-d', host, '--keep-until-expiring',
                    '--deploy-hook', 'nginx -t && systemctl reload nginx',
                ], check=True, timeout=180)
                if not certificate_ready(host, cert):
                    raise ValueError('Certbot did not produce a currently valid certificate for the hostname')
                if host not in bound_hosts():
                    publish(path, None)
                    continue
            (STATE / host).unlink(missing_ok=True)
            publish(path, text)
        except (OSError, ValueError, subprocess.SubprocessError) as error:
            failures.append((host, str(error)))
    print(f'Bound: {len(rows)}, externally configured: {len(rows & existing)}, failures: {len(failures)}')
    for path in CONF.glob('partner-site-*.conf'):
        if (
            path not in desired
            and not path.is_symlink()
            and path.is_file()
            and path.stat().st_uid == os.geteuid()
            and path.read_text().startswith(MARKER)
        ):
            publish(path, None)
    if failures:
        raise SystemExit(str(failures))


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument('--render')
    mode.add_argument('--sync', action='store_true')
    args = parser.parse_args()
    if args.render:
        print(render(args.render))
    else:
        with open('/run/lock/llmroute-portal-release.lock', 'a+b') as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                raise SystemExit(0)  # Retry on the next timer tick after a release.
            Path(WEBROOT).mkdir(parents=True, exist_ok=True)
            sync()
