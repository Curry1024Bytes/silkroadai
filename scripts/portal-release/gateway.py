#!/usr/bin/env python3
"""Forced-command SSH gateway for the operator's Mac-only release key."""
import os
import platform
import re
import sys

command = os.environ.get('SSH_ORIGINAL_COMMAND', '')
if (os.geteuid() != 0 or platform.node().casefold() != 'ds7898'
        or not re.fullmatch(r'(status|deploy) [0-9a-f]{40}', command)):
    print('release gateway: command denied', file=sys.stderr)
    raise SystemExit(126)
os.environ['LLMROUTE_RELEASE_MODE'] = 'operator'
os.execv('/usr/bin/python3', ['/usr/bin/python3', '/usr/local/libexec/llmroute-portal-release.py'])
