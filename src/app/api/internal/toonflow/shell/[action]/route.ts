import { randomBytes } from 'node:crypto';
import { type NextRequest, NextResponse } from 'next/server';
import { getToonflowConfig, trustedGatewayHost } from '@/lib/toonflow/access';
import {
    authenticateShellSession,
    exchangeSelfServiceTicket,
    issueWorkspaceTicket,
    revokePriorShellSession,
    STUDIO_SHELL_COOKIE,
    STUDIO_SHELL_PENDING_COOKIE,
} from '@/lib/toonflow/grants';
import { ensureWorkspace, getWorkspace } from '@/lib/toonflow/workspace-scheduler';
import { getRoutableWorkspace } from '@/lib/toonflow/workspace-access';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
type Context = { params: Promise<{ action: string }> };
const headers = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' };
const deny = (status: number) => new NextResponse(null, { status, headers });

function shellOrigin(request: NextRequest) {
    const config = getToonflowConfig();
    return config?.selfService && trustedGatewayHost(request.headers, config) === config.baseDomain
        ? 'https://' + config.baseDomain
        : null;
}

export async function GET(request: NextRequest, context: Context) {
    if ((await context.params).action !== 'page' || !shellOrigin(request)) return deny(404);
    const previous = request.cookies.get(STUDIO_SHELL_COOKIE)?.value;
    const pending = request.cookies.get(STUDIO_SHELL_PENDING_COOKIE)?.value;
    const session = pending || previous;
    const account = session && (await authenticateShellSession(session));
    if (!account)
        return NextResponse.redirect(new URL('/login?next=%2Fstudio', getToonflowConfig()!.portalOrigin), {
            status: 303,
            headers,
        });
    const workspace = await getWorkspace(account.tenant.id, account.user.id);
    const frameOrigin =
        workspace && /^studio-[a-z0-9]{20,64}\.[a-z0-9.-]+$/.test(workspace.host) ? 'https://' + workspace.host : '';
    const nonce = randomBytes(18).toString('base64');
    const html = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>创作台</title><style nonce="${nonce}">html,body{margin:0;height:100%;font:16px system-ui,sans-serif;background:#111;color:#eee}main{display:grid;place-content:center;height:100%;text-align:center;gap:16px}button{padding:12px 20px;border:1px solid #666;border-radius:8px;background:#222;color:inherit;cursor:pointer}a{color:#eee}iframe{display:none;width:100%;height:100%;border:0}</style><main id="waiting"><h1>正在准备创作台</h1><p id="state" aria-live="polite">连接工作台…</p><button id="retry" type="button" hidden>重试</button><a href="${account.portalOrigin}/studio">返回门户</a></main><iframe id="studio" name="studio" title="创作台" allow="fullscreen" allowfullscreen></iframe><script nonce="${nonce}">
const origin = ${JSON.stringify(frameOrigin)};
const waiting = document.getElementById('waiting');
const state = document.getElementById('state');
const retry = document.getElementById('retry');
const frame = document.getElementById('studio');
let started = false;
let activate = true;
let loading = false;
async function refresh() {
  if (loading) return;
  loading = true;
  try {
    const res = await fetch('/_llmroute/status', {method:'POST',credentials:'same-origin',cache:'no-store',headers:{'X-Toonflow-Frame-Needed': activate && !started ? '1':'0'}});
    if (res.status === 401 || res.status === 403) { location.reload(); return; }
    if (!res.ok) throw new Error('unavailable');
    const value = await res.json();
    if (value.origin && value.origin !== origin) { location.reload(); return; }
    if (value.state === 'ready' && value.origin === origin && value.ticket && !started) {
      const form = document.createElement('form');
      form.method = 'POST'; form.action = origin + '/_llmroute/bootstrap'; form.target = 'studio';
      const field = document.createElement('input'); field.type = 'hidden'; field.name = 'ticket'; field.value = value.ticket;
      form.append(field); document.body.append(form); form.submit(); form.remove();
      started = true; activate = false;
    }
    if (value.state === 'ready' && started) {
      waiting.style.display = 'none'; frame.style.display = 'block'; retry.hidden = true;
    } else {
      if (started && value.state === 'stopped') {
        started = false; activate = false;
      }
      frame.style.display = 'none'; waiting.style.display = 'grid';
      state.textContent = value.state === 'stopped' ? '工作台已停止，可重新打开。' : value.state === 'stopping' ? '正在安全保存工作台…' : value.state === 'waiting' ? '等待可用资源…' : value.state === 'offline' ? '工作台节点暂不可用…' : value.state === 'failed' ? '工作台准备失败，可重试。' : value.state === 'ready' ? '工作台已就绪，可重新打开。' : '正在启动工作台…';
      retry.hidden = value.state === 'stopping' || (activate && value.state !== 'failed' && value.state !== 'offline');
      retry.textContent = !activate && ['stopped','ready'].includes(value.state) ? '重新打开' : '重试';
    }
  } catch { state.textContent = '创作台暂不可用，请重试。'; retry.hidden = false; }
  finally { loading = false; }
}
retry.addEventListener('click', () => { started = false; activate = true; refresh(); }); refresh(); setInterval(refresh, 10000);
</script></html>`;
    const response = new NextResponse(html, {
        headers: {
            ...headers,
            'Content-Type': 'text/html; charset=utf-8',
            // A cross-origin form with no-referrer serializes Origin as null in Chromium.
            'Referrer-Policy': 'strict-origin-when-cross-origin',
            'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; frame-src ${frameOrigin || "'none'"}; form-action ${frameOrigin || "'none'"}; frame-ancestors 'none'; base-uri 'none'`,
            'X-Content-Type-Options': 'nosniff',
            'X-Frame-Options': 'DENY',
        },
    });
    if (pending) {
        if (previous) await revokePriorShellSession(previous, pending);
        response.cookies.set(STUDIO_SHELL_COOKIE, pending, {
            path: '/',
            secure: true,
            httpOnly: true,
            sameSite: 'lax',
            expires: account.grant.shell_expires_at!,
        });
        response.cookies.set(STUDIO_SHELL_PENDING_COOKIE, '', {
            path: '/',
            secure: true,
            httpOnly: true,
            sameSite: 'lax',
            maxAge: 0,
        });
    }
    return response;
}

export async function POST(request: NextRequest, context: Context) {
    const origin = shellOrigin(request);
    if (!origin) return deny(404);
    const { action } = await context.params;
    if (action === 'bootstrap') {
        if (request.headers.get('content-type') !== 'application/x-www-form-urlencoded') return deny(415);
        const ticket = /^ticket=([A-Za-z0-9_-]{43})$/.exec(await request.text())?.[1];
        if (!ticket) return deny(400);
        const exchanged = await exchangeSelfServiceTicket('shell', ticket, request.headers.get('origin'));
        if (!exchanged) return deny(403);
        const response = new NextResponse(null, { status: 303, headers: { ...headers, Location: '/' } });
        response.cookies.set(STUDIO_SHELL_PENDING_COOKIE, exchanged.session, {
            path: '/',
            secure: true,
            httpOnly: true,
            sameSite: 'lax',
            expires: exchanged.expiresAt,
        });
        return response;
    }
    if (
        action !== 'status' ||
        request.headers.get('origin') !== origin ||
        request.headers.get('sec-fetch-site') === 'cross-site'
    )
        return deny(403);
    const session = request.cookies.get(STUDIO_SHELL_COOKIE)?.value;
    const account = session && (await authenticateShellSession(session));
    if (!account || !session) return deny(401);
    try {
        const frameNeeded = request.headers.get('x-toonflow-frame-needed') === '1';
        // Status polls must not refresh the workspace's activity or reallocate
        // a stopped workspace. A frame launch is an explicit activation.
        const workspace = frameNeeded
            ? await ensureWorkspace(account.tenant.id, account.user.id)
            : await getWorkspace(account.tenant.id, account.user.id);
        if (!workspace) return NextResponse.json({ state: 'stopped' }, { headers });
        const workspaceOrigin = 'https://' + workspace.host;
        if (workspace.state !== 'ready')
            return NextResponse.json({ state: workspace.state, origin: workspaceOrigin }, { headers });
        if (!(await getRoutableWorkspace(workspace.host)))
            return NextResponse.json({ state: 'offline', origin: workspaceOrigin }, { headers });
        if (!frameNeeded) return NextResponse.json({ state: 'ready', origin: workspaceOrigin }, { headers });
        const ticket = await issueWorkspaceTicket(session);
        if (!ticket) return deny(401);
        return NextResponse.json({ state: 'ready', origin: workspaceOrigin, ticket }, { headers });
    } catch {
        return NextResponse.json({ state: 'failed' }, { status: 503, headers });
    }
}
