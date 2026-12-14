#!/usr/bin/env python3
"""Provision verified API vhosts from a root-owned copy of the platform template."""
import argparse
import fcntl
import os
from pathlib import Path
import re
import subprocess
import tempfile
import time

CONF = Path('/etc/nginx/conf.d')
STATE = Path('/var/lib/llmroute-partner-api')
LIVE = Path('/etc/letsencrypt/live')
WEBROOT = '/var/www/partner-api-acme'
TEMPLATE = Path(__file__).with_name('llmroute-api.conf')
CHECK = re.compile(r'(?=.{4,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}')
MARKER = '# managed by partner-api.py\n'


def render(host, tls=True):
    if not CHECK.fullmatch(host) or any(host == h or host.endswith('.'+h) for h in ('llmroute.club','silkroadai.io')):
        raise ValueError('Invalid partner hostname')
    http = f'''server {{
    listen 80;
    listen [::]:80;
    server_name {host};
    access_log off;
    location ^~ /.well-known/acme-challenge/ {{ root {WEBROOT}; }}
    location / {{ return 308 https://{host}$request_uri; }}
}}
'''
    if not tls:
        return MARKER + http
    template = TEMPLATE.read_text()
    fmt = 'partner_' + host.replace('-', '_h').replace('.', '_d')
    log = template[template.index('log_format '):template.index('server {')].replace('llmroute_api', fmt)
    https = template[template.index('server {', template.index('listen 80;')):]
    https = https.replace('api.llmroute.club', host).replace('llmroute_api', fmt)
    https = https.replace('/etc/nginx/ssl/llmroute.club.pem', f'/etc/letsencrypt/live/{host}/fullchain.pem')
    https = https.replace('/etc/nginx/ssl/llmroute.club.key', f'/etc/letsencrypt/live/{host}/privkey.pem')
    https = https.replace('    server_tokens off;', '''    server_tokens off;
    if ($host != HOSTNAME) { return 421; }
    location = /.well-known/partner-api {
        if ($request_method != HEAD) { return 405; }
        proxy_pass http://127.0.0.1:3002/api/portal/partner/api-check;
    }'''.replace('HOSTNAME', host))
    return MARKER + log + http + https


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


def sync():
    query = """SELECT d.domain FROM partner_api_domains d JOIN tenants t ON t.id=d.tenant_id
        WHERE t.status='active' AND t.partner_owner_id IS NOT NULL
        AND (d.state='active' OR d.valid_until > (now() AT TIME ZONE 'UTC'))"""
    rows = subprocess.check_output([
        'docker', 'exec', 'silkroadai-portal-db', 'sh', '-ec',
        'exec psql -XAt -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "$1"',
        'psql', query,
    ], text=True, timeout=20).splitlines()
    # Validate all database values before modifying even one vhost.
    desired = {CONF / f'partner-api-{host}.conf': (host, render(host)) for host in rows}
    STATE.mkdir(mode=0o700, parents=True, exist_ok=True)
    failures = []
    for path, (host, text) in desired.items():
        try:
            cert = LIVE / host / 'fullchain.pem'
            if not cert.exists():
                if not path.exists():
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
                retry.unlink()
            publish(path, text)
        except (OSError, ValueError, subprocess.SubprocessError) as error:
            failures.append((host, str(error)))
    for path in CONF.glob('partner-api-*.conf'):
        if path not in desired and path.read_text().startswith(MARKER):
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
        with open('/run/lock/llmroute-portal-release.lock','a+b') as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                raise SystemExit(0)  # A release is in progress; retry on the next timer tick.
            Path(WEBROOT).mkdir(parents=True,exist_ok=True)
            sync()
