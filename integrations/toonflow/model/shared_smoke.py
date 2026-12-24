"""Smoke test for a disposable shared studio with fixture workspaces a, b, c."""
import argparse
import hashlib
import json
import socket
from concurrent.futures import ThreadPoolExecutor
from http.client import HTTPConnection
from urllib.parse import urlencode
from uuid import UUID, uuid4


class Studio(HTTPConnection):
    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX)
        self.sock.settimeout(15)
        self.sock.connect('/run/toonflow/studio.sock')


def request(account, path, method='GET', body=None, expected=200):
    key = 'w' + account * 32
    client = Studio('studio-' + key + '.example.test')
    headers = {'X-Llmroute-Workspace': key, 'X-Toonflow-Workspace': '1', 'Origin': 'https://' + client.host,
               'Accept-Language': 'zh-CN', 'Content-Type': 'application/octet-stream'}
    if isinstance(body, dict):
        headers['Content-Type'] = 'application/json'
        body = json.dumps(body)
    try:
        client.request(method, '/api/' + path, body, headers)
        response = client.getresponse()
        value = response.read()
        allowed = (expected,) if isinstance(expected, int) else expected
        if response.status not in allowed:
            raise AssertionError((path.split('?')[0], response.status, expected))
        return response, value
    finally:
        client.close()


def exercise(account, phase, run):
    def data(path, *args):
        return json.loads(request(account, path, *args)[1])['data']

    root = data('workspaces/list')['absolutePath']
    other = 'b' if account == 'a' else 'a'
    foreign = root.replace(account * 32, other * 32)
    assert foreign != root
    if phase == 'write':
        conflict_path = f'{run}-existing-directory'
        mkdir_body = {'directory': root, 'path': conflict_path}
        request(account, 'workspaces/files/mkdir', 'POST', mkdir_body)
        request(account, 'workspaces/files/mkdir', 'POST', mkdir_body, 409)
        request(account, 'settings/get')
        renderers = data('tools/renderers')
        for renderer in renderers:
            assert renderer['url'].startswith('/api/tools/client?')
            script_path = renderer['url'][len('/api/'):]
            response, script = request(account, script_path)
            assert response.getheader('Content-Type', '').startswith('application/javascript')
            assert script
        request(account, 'tools/client?name=askUser&version=' + '0' * 64, expected=404)
        _, response_body = request(account, 'singleAgent/create', 'POST', {'tools': [], 'directory': root})
        session_id = json.loads(response_body)['data']['sessionId']
        UUID(session_id)
        request(account, 'singleAgent/create', 'POST', {'tools': [], 'directory': foreign}, expected=403)
        _, foreign_close = request(other, 'singleAgent/control', 'POST', {
            'sessionId': session_id, 'action': 'close'
        }, expected=404)
        _, missing_close = request(other, 'singleAgent/control', 'POST', {
            'sessionId': str(uuid4()), 'action': 'close'
        }, expected=404)
        assert foreign_close == missing_close
        request(other, 'singleAgent/control', 'POST', {'sessionId': session_id, 'action': 'pause'}, expected=404)
        request(other, 'singleAgent/toolResult', 'POST', {
            'sessionId': session_id, 'callId': str(uuid4()), 'error': 'smoke test'
        }, expected=404)
        request(other, 'singleAgent/answer', 'POST', {
            'sessionId': session_id, 'callId': str(uuid4()), 'cancelled': True
        }, expected=404)
        request(other, 'singleAgent/run', 'POST', {
            'sessionId': session_id, 'runId': str(uuid4()), 'prompt': 'smoke test',
            'providerId': 'missing-provider', 'modelId': 'missing-model'
        }, expected=404)
        request(account, 'singleAgent/control', 'POST', {'sessionId': session_id, 'action': 'close'})
        request(account, 'singleAgent/control', 'POST', {'sessionId': session_id, 'action': 'close'}, expected=404)
        request(account, 'singleAgent/create', 'POST', {'tools': []}, expected=400)
        _, blocked = request(account, 'workspaces/files/importImage', 'POST', {
            'directory': root, 'url': 'http://127.0.0.1/blocked-by-remote-address'
        }, expected=403)
        assert '不能下载本机、内网或特殊网络地址的文件' in json.loads(blocked)['message']
    files = 'workspaces/files/'
    filename = f'{run}.png'
    payload = (account + run).encode()
    query = urlencode({'directory': root, 'path': filename})
    if phase == 'write':
        request(account, files + 'write?' + query, 'PUT', payload)
        revision = request(account, 'settings/get')[0].getheader('X-Toonflow-Settings-Revision')
        settings = {'ui': {'language': account}, 'personalization': {'memoryEnabled': account != 'b'}}
        body = {'expectedRevision': int(revision), 'settings': settings}
        request(account, 'settings/save', 'PUT', body)
        request(account, 'settings/save', 'PUT', body, 409)
        for name in ('memory', 'agents'):
            previous = data('settings/personalization/get?document=' + name)
            request(account, 'settings/personalization/save', 'PUT', {
                'document': name, 'revision': previous['revision'], 'content': account + run,
            })
        target = urlencode({'directory': root, 'path': run + '.json'})
        request(account, files + 'write?' + target, 'PUT', b'initial')
        checksum = hashlib.sha256(b'initial').hexdigest()

        def update(content):
            return request(account, files + 'write?' + target + '&expectedRevision=' + checksum,
                           'PUT', content, (200, 409))[0].status

        with ThreadPoolExecutor(2) as pool:
            assert sorted(pool.map(update, [b'first', b'second'])) == [200, 409]
    if phase == 'move':
        # First access after restart, when the media file is still sparse.
        data(files + 'copy', 'POST', {'directory': root, 'path': filename, 'target': 'copy-' + filename})
        data(files + 'rename', 'POST', {'directory': root, 'path': filename, 'target': 'moved-' + filename})
    if phase != 'write':
        for prefix in ('copy-', 'moved-'):
            target = urlencode({'directory': root, 'path': prefix + filename})
            assert request(account, files + 'read?' + target)[1] == payload
        request(account, files + 'read?' + query, expected=404)
    settings = data('settings/get')
    assert settings['ui']['language'] == account
    assert settings['personalization']['memoryEnabled'] == (account != 'b')
    for name in ('memory', 'agents'):
        assert data('settings/personalization/get?document=' + name)['content'] == account + run
    foreign_query = urlencode({'directory': foreign, 'path': run + '.json'})
    request(account, files + 'read?' + foreign_query, expected=403)
    request(account, files + 'write?' + foreign_query, 'PUT', b'other', 403)
    print(account, phase, 'passed')


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('phase', choices=['write', 'move', 'verify'])
    parser.add_argument('run_id', type=lambda value: UUID(value).hex)
    options = parser.parse_args()
    with ThreadPoolExecutor(3) as executor:
        list(executor.map(lambda account: exercise(account, options.phase, options.run_id), 'abc'))
