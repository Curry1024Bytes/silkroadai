import { createHash, randomBytes } from 'node:crypto';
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
import {
    ensureWorkspace,
    getWorkspace,
    getLatestWorkspaceCheckpoint,
    getWorkspaceCheckpoint,
    requestWorkspaceCheckpoint,
} from '@/lib/toonflow/workspace-scheduler';
import { getRoutableWorkspace } from '@/lib/toonflow/workspace-access';
import { ensureWorkspaceDns, WorkspaceDnsError } from '@/lib/toonflow/workspace-dns';
import { verifyWorkspaceGateway, WorkspaceGatewayError } from '@/lib/toonflow/workspace-gateway';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
type Context = { params: Promise<{ action: string }> };
const headers = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' };
const deny = (status: number) => new NextResponse(null, { status, headers });
const verifiedHosts = new Map<string, number>();
const checkpointId = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function shellOrigin(request: NextRequest) {
    const config = getToonflowConfig();
    return config?.selfService && trustedGatewayHost(request.headers, config) === config.baseDomain
        ? 'https://' + config.baseDomain
        : null;
}

function logWorkspaceCheckFailure(host: string, reason: string) {
    const workspaceRef = createHash('sha256').update(host).digest('hex').slice(0, 16);
    console.warn('[toonflow/shell] workspace connectivity check failed', { reason, workspaceRef });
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
    const existing = await getWorkspace(account.tenant.id, account.user.id);
    const workspace =
        !existing && process.env.TOONFLOW_SHARED_NODE_ID
            ? await ensureWorkspace(account.tenant.id, account.user.id)
            : existing;
    const configuredSuffix = getToonflowConfig()!.baseDomain.slice('studio.'.length);
    const workspaceHost = workspace?.host;
    const workspaceLabel = workspaceHost?.endsWith('.' + configuredSuffix)
        ? workspaceHost.slice(0, -configuredSuffix.length - 1)
        : '';
    const frameOrigin = /^studio-(?:w[0-9a-f]{32}|t[0-9a-f]{40})$/.test(workspaceLabel)
        ? 'https://' + workspaceHost
        : '';
    // Chromium applies clipboard permissions to cross-origin frames from the iframe allowlist.
    // The workspace host is validated above, so only the currently authorized workspace receives it.
    const frameAllow = frameOrigin ? `fullscreen; clipboard-write ${frameOrigin}` : 'fullscreen';
    const nonce = randomBytes(18).toString('base64');
    const brand = account.tenant.brand_name.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
    const html = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${brand} · 创作台</title><style nonce="${nonce}">
html,body{margin:0;height:100%;font:16px system-ui,sans-serif;background:#111;color:#eee}
body{display:flex;flex-direction:column}
header{display:flex;align-items:center;justify-content:flex-end;flex-wrap:wrap;gap:8px;padding:8px 12px;background:#181818;border-bottom:1px solid #333}
header p{margin:0 4px;font-size:14px}
header p:empty{margin:0}
main{display:grid;place-content:center;flex:1;text-align:center;gap:16px}
button,.button{padding:8px 12px;border:1px solid #666;border-radius:8px;background:#222;color:inherit;font:inherit;cursor:pointer;text-decoration:none}
button:focus-visible,.button:focus-visible{outline:2px solid #eee;outline-offset:2px}
button:disabled,.button[aria-disabled="true"]{color:#aaa;cursor:default}
#leave{color:#ffd8d8;border-color:#a45555}
iframe{display:none;flex:1;min-height:0;width:100%;border:0}
</style>
<header aria-label="工作台操作">
  <p id="operation-state" role="status"></p>
  <p id="cloud-state" role="status"></p>
  <button id="save" type="button" hidden>保存</button>
  <a id="exit" class="button" href="${account.portalOrigin}/studio">返回门户</a>
  <button id="resume" type="button" hidden>继续编辑</button>
  <button id="leave" type="button" hidden>仍然离开</button>
</header>
<main id="waiting"><h1>正在准备 ${brand} 创作台</h1><p id="state" aria-live="polite">连接工作台…</p><button id="retry" type="button" hidden>重试</button></main>
<iframe id="studio" name="studio" title="创作台" allow="${frameAllow}" allowfullscreen></iframe><script nonce="${nonce}">
const origin = ${JSON.stringify(frameOrigin)};
let shared = ${workspace?.shared_revision != null};
let cloudEnabled = ${workspace?.shared_revision == null && process.env.TOONFLOW_LIVE_CHECKPOINTS_ENABLED === 'true'};
const waiting = document.getElementById('waiting');
const state = document.getElementById('state');
const retry = document.getElementById('retry');
const frame = document.getElementById('studio');
const save = document.getElementById('save');
const exit = document.getElementById('exit');
const resume = document.getElementById('resume');
const leave = document.getElementById('leave');
const operationState = document.getElementById('operation-state');
const cloudState = document.getElementById('cloud-state');
let started = false;
let activate = true;
let loading = false;
let channel = '';
let ready = false;
let initRetry = 0;
let frameTimeout = 0;
let dirty = null;
let operation = null;
let leaving = false;
let loadFailed = false;
let hasLoadedWorkbench = false;
let syncSequence = 0;
let innerCheckpoint = null;

function needsUnloadPrompt() {
  return hasLoadedWorkbench && !leaving && (dirty !== false || operation !== null);
}
function writeShellClipboardText(text) {
  let clipboardWrite;
  try {
    if (navigator.clipboard?.writeText) clipboardWrite = navigator.clipboard.writeText(text);
  } catch {}
  let legacyCopied = false;
  let textarea;
  try {
    textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.top = '0';
    textarea.style.left = '0';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.select();
    textarea.setSelectionRange(0, textarea.value.length);
    legacyCopied = document.execCommand('copy');
  } catch {}
  finally { textarea?.remove(); }
  if (legacyCopied) return Promise.resolve(true);
  if (!clipboardWrite) return Promise.resolve(false);
  return Promise.resolve(clipboardWrite).then(() => true, () => false);
}
function beforeUnload(event) {
  event.preventDefault();
  event.returnValue = true;
}
function updateUnloadPrompt() {
  if (needsUnloadPrompt()) window.addEventListener('beforeunload', beforeUnload);
  else window.removeEventListener('beforeunload', beforeUnload);
}
function resetExitPrompt() {
  exit.textContent = '返回门户';
  leave.hidden = true;
  resume.hidden = true;
  operationState.textContent = '';
}
function goToPortal() {
  leaving = true;
  clearTimeout(initRetry);
  clearTimeout(frameTimeout);
  updateUnloadPrompt();
  location.assign(exit.href);
}
function finishOperation(ok, localSaved = false) {
  if (!operation) return;
  const { kind, timeout } = operation;
  clearTimeout(timeout);
  operation = null;
  if (!ok && !localSaved) dirty = null;
  save.disabled = false;
  exit.removeAttribute('aria-disabled');
  frame.inert = false;
  updateUnloadPrompt();
  if (ok && kind === 'exit') { goToPortal(); return; }
  operationState.textContent = ok ? (shared ? '已保存到云端。' : cloudEnabled ? '本地已保存。' : '已保存到工作台本地。') : localSaved ? '本地已保存，云端副本尚未确认，请重试。' : '未能确认保存，最近的更改可能尚未保存。';
  if (!ok && kind === 'exit') {
    exit.textContent = '重试保存并返回';
    leave.hidden = false;
    resume.hidden = false;
    exit.focus();
  }
}
function showCloud(value) {
  if (!value) { cloudState.textContent = ''; return; }
  cloudState.textContent = value.state === 'pending' ? (value.captured ? '最近一次保存正在同步到云端…' : '正在准备云端副本…')
    : value.state === 'succeeded' ? '最近一次保存已同步到云端。'
    : value.state === 'failed' ? '最近一次云端同步失败，请重新保存。' : '云端同步暂不可用。';
}
async function enqueueCheckpoint(id) {
  const sequence = ++syncSequence;
  async function checkpointRequest(action) {
    const response = await fetch('/_llmroute/status', {
      method: 'POST', credentials: 'same-origin', cache: 'no-store',
      headers: { 'X-Toonflow-Checkpoint-Action': action, 'X-Toonflow-Checkpoint-Id': id },
      signal: AbortSignal.timeout(5000)
    });
    if (!response.ok) throw new Error('checkpoint unavailable');
    return response.json();
  }
  try {
    let value;
    try { value = await checkpointRequest('request'); }
    catch { value = await checkpointRequest('status'); }
    const deadline = Date.now() + 25000;
    while (value?.state === 'pending' && value.captured !== true && Date.now() < deadline) {
      if (sequence === syncSequence) showCloud(value);
      await new Promise(resolve => setTimeout(resolve, 1000));
      value = await checkpointRequest('status');
    }
    if (!value || !['pending','succeeded','failed','disabled','unavailable'].includes(value.state))
      throw new Error('checkpoint unavailable');
    if (sequence === syncSequence) showCloud(value);
    return value.state === 'succeeded' ||
      (value.captured === true && ['pending','failed'].includes(value.state));
  } catch {
    if (sequence === syncSequence) showCloud({state:'unavailable'});
    return false;
  }
}
async function acceptLocalSave(current, ok) {
  if (!ok || dirty !== false) { finishOperation(false); return; }
  if (!cloudEnabled) { finishOperation(true); return; }
  current.localSaved = true;
  clearTimeout(current.timeout);
  operationState.textContent = '本地已保存，正在提交云端同步请求…';
  const accepted = await enqueueCheckpoint(current.id);
  if (operation !== current) return;
  if (dirty !== false) { finishOperation(false); return; }
  finishOperation(accepted, true);
}
function sendOperation() {
  if (!ready || !operation || operation.sent) return;
  operation.sent = true;
  frame.contentWindow.postMessage({ type: 'llmroute:studio:' + operation.kind + '-request', channel, requestId: operation.id }, origin);
}
function sendInit() {
  clearTimeout(initRetry);
  if (!started || !channel || ready || leaving) return;
  frame.contentWindow.postMessage({ type: 'llmroute:studio:init', channel }, origin);
  initRetry = setTimeout(sendInit, 500);
}
function failFrameLoad(message) {
  if (ready || leaving) return;
  clearTimeout(initRetry);
  clearTimeout(frameTimeout);
  started = false;
  channel = '';
  loadFailed = true;
  activate = false;
  frame.style.display = 'none';
  waiting.style.display = 'grid';
  save.hidden = true;
  state.textContent = message;
  retry.textContent = '重试';
  retry.hidden = false;
  updateUnloadPrompt();
}
function startOperation(kind) {
  if (operation || innerCheckpoint || leaving) return;
  resetExitPrompt();
  operation = { kind, id: crypto.randomUUID(), sent: false, timeout: setTimeout(() => finishOperation(false), 15000) };
  save.disabled = true;
  exit.setAttribute('aria-disabled', 'true');
  frame.inert = true;
  operationState.textContent = '正在保存到工作台本地…';
  updateUnloadPrompt();
  sendInit();
  sendOperation();
}
frame.addEventListener('load', () => {
  if (!started) return;
  ready = false;
  dirty = null;
  if (operation?.sent) finishOperation(false);
  frame.style.display = 'none';
  waiting.style.display = 'grid';
  save.hidden = true;
  retry.hidden = true;
  state.textContent = '正在连接创作台…';
  clearTimeout(frameTimeout);
  frameTimeout = setTimeout(() => failFrameLoad('创作台页面没有响应，请检查网络后重试。'), 20000);
  channel = crypto.randomUUID();
  updateUnloadPrompt();
  sendInit();
});
window.addEventListener('message', async (event) => {
  if (!started || !channel || event.origin !== origin || event.source !== frame.contentWindow) return;
  const value = event.data;
  if (ready && value?.type === 'llmroute:studio:clipboard-write-request' &&
      typeof value.requestId === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value.requestId) &&
      typeof value.text === 'string' && value.text.length <= 1000000) {
    const currentChannel = channel;
    const ok = await writeShellClipboardText(value.text);
    if (channel === currentChannel && ready)
      frame.contentWindow.postMessage({ type: 'llmroute:studio:clipboard-write-result', requestId: value.requestId, ok }, origin);
    return;
  }
  if (!value || value.channel !== channel) return;
  if (value.type === 'llmroute:studio:ready' && typeof value.dirty === 'boolean') {
    ready = true;
    loadFailed = false;
    hasLoadedWorkbench = true;
    clearTimeout(initRetry);
    clearTimeout(frameTimeout);
    dirty = value.dirty;
    waiting.style.display = 'none';
    frame.style.display = 'block';
    retry.hidden = true;
    save.hidden = false;
    updateUnloadPrompt();
    sendOperation();
  } else if (ready && value.type === 'llmroute:studio:dirty' && typeof value.dirty === 'boolean') {
    dirty = value.dirty;
    if (!operation && dirty && ['已保存到工作台本地。','本地已保存。'].includes(operationState.textContent)) operationState.textContent = '';
    updateUnloadPrompt();
  } else if (ready && operation?.sent && !operation.localSaved && value.type === 'llmroute:studio:' + operation.kind + '-result' &&
             value.requestId === operation.id && typeof value.ok === 'boolean') {
    await acceptLocalSave(operation, value.ok);
  } else if (ready && value.type === 'llmroute:studio:checkpoint-request' &&
             typeof value.requestId === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value.requestId)) {
    const currentChannel = channel;
    let ok = false;
    if (!operation && !innerCheckpoint && dirty === false) {
      innerCheckpoint = value.requestId;
      ok = !cloudEnabled || await enqueueCheckpoint(value.requestId);
      if (innerCheckpoint === value.requestId) innerCheckpoint = null;
    }
    if (channel === currentChannel && ready)
      frame.contentWindow.postMessage({type:'llmroute:studio:checkpoint-result',channel,requestId:value.requestId,ok}, origin);
  }
});
save.addEventListener('click', () => startOperation('save'));
exit.addEventListener('click', (event) => {
  if (!started) return;
  event.preventDefault();
  if (!ready && !hasLoadedWorkbench) { goToPortal(); return; }
  startOperation('exit');
});
resume.addEventListener('click', () => { resetExitPrompt(); exit.focus(); });
leave.addEventListener('click', () => { frame.remove(); goToPortal(); });

function resetFrame() {
  if (operation) finishOperation(false);
  clearTimeout(initRetry);
  clearTimeout(frameTimeout);
  started = false;
  channel = '';
  ready = false;
  dirty = null;
  loadFailed = false;
  hasLoadedWorkbench = false;
  resetExitPrompt();
  updateUnloadPrompt();
}
async function refresh() {
  if (loading || leaving) return;
  loading = true;
  const sequence = syncSequence;
  try {
    const res = await fetch('/_llmroute/status', {method:'POST',credentials:'same-origin',cache:'no-store',headers:{'X-Toonflow-Frame-Needed': activate && !started ? '1':'0'},signal:AbortSignal.timeout(17000)});
    if (res.status === 401 || res.status === 403) { if (!needsUnloadPrompt()) location.reload(); return; }
    if (!res.ok) throw new Error('unavailable');
    const value = await res.json();
    if (value.shared && !shared) {
      shared = true;
      cloudEnabled = false;
      cloudState.textContent = '';
    }
    if (cloudEnabled && !operation && !innerCheckpoint && sequence === syncSequence && value.checkpoint)
      showCloud(value.checkpoint);
    if (value.state === 'dns_failed' || value.state === 'gateway_failed' || value.state === 'migration_required') {
      loadFailed = value.state === 'dns_failed' || value.state === 'gateway_failed';
      activate = false;
      frame.style.display = 'none';
      waiting.style.display = 'grid';
      save.hidden = true;
      retry.hidden = !loadFailed;
      retry.textContent = '重试';
      state.textContent = value.state === 'migration_required'
        ? '此工作台仍绑定旧试点，需迁移到新工作台后才能打开。'
        : value.state === 'gateway_failed'
          ? '工作台网关尚未通过连接检查，请重试；如持续失败请联系平台支持。'
          : '工作台域名暂不可用，请重试；如持续失败请联系平台支持。';
      return;
    }
    if (value.origin && value.origin !== origin) { if (!needsUnloadPrompt()) location.reload(); return; }
    if (value.state === 'ready' && value.origin === origin && value.ticket && !started) {
      const form = document.createElement('form');
      form.method = 'POST'; form.action = origin + '/_llmroute/bootstrap'; form.target = 'studio';
      const field = document.createElement('input'); field.type = 'hidden'; field.name = 'ticket'; field.value = value.ticket;
      form.append(field); document.body.append(form); form.submit(); form.remove();
      started = true; activate = false; loadFailed = false;
      frameTimeout = setTimeout(() => failFrameLoad('工作台连接超时，请检查网络后重试。'), 45000);
      waiting.style.display = 'grid'; frame.style.display = 'none'; save.hidden = true; retry.hidden = true;
      state.textContent = '工作台已启动，正在加载编辑器…';
      updateUnloadPrompt();
    }
    if (value.state === 'ready' && started && ready) {
      waiting.style.display = 'none'; frame.style.display = 'block'; retry.hidden = true; save.hidden = false;
    } else {
      if (started && value.state === 'stopped' && !needsUnloadPrompt()) {
        resetFrame(); activate = false;
      }
      if (!ready) { frame.style.display = 'none'; waiting.style.display = 'grid'; save.hidden = true; }
      if (!loadFailed) {
        state.textContent = started && !ready ? '工作台已启动，正在加载编辑器…' : value.state === 'stopped' ? (started ? '工作台已停止，最近的更改可能尚未保存。' : '工作台已停止，可重新打开。') : value.state === 'stopping' ? '正在安全保存工作台…' : value.state === 'waiting' ? '等待可用资源…' : value.state === 'offline' ? '工作台节点暂不可用…' : value.state === 'failed' ? '工作台准备失败，可重试。' : value.state === 'ready' ? '工作台已就绪，可重新打开。' : '正在启动工作台…';
        retry.hidden = value.state === 'stopping' || (value.state === 'stopped' && started) || (activate && value.state !== 'failed' && value.state !== 'offline');
        retry.textContent = !activate && ['stopped','ready'].includes(value.state) ? '重新打开' : '重试';
      }
    }
  } catch {
    if (!started && !loadFailed) { state.textContent = '创作台暂不可用，请重试。'; retry.hidden = false; }
  }
  finally { loading = false; }
}
retry.addEventListener('click', () => {
  if (needsUnloadPrompt() && !confirm('工作台连接中断，最近的修改可能尚未保存。仍要重新加载吗？')) return;
  resetFrame(); loadFailed = false; activate = true; refresh();
});
refresh();
setInterval(() => { if (activate && !started && retry.hidden) refresh(); }, 1000);
setInterval(refresh, 10000);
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
        const action = request.headers.get('x-toonflow-checkpoint-action');
        const id = request.headers.get('x-toonflow-checkpoint-id');
        if (action !== null || id !== null) {
            if (!id || !checkpointId.test(id) || !['request', 'status'].includes(action ?? '')) return deny(400);
            const status = await (action === 'request' ? requestWorkspaceCheckpoint : getWorkspaceCheckpoint)(
                account.tenant.id,
                account.user.id,
                id,
            );
            return NextResponse.json(status, { headers });
        }
        const existingWorkspace = await getWorkspace(account.tenant.id, account.user.id);
        const checkpoint =
            existingWorkspace?.shared_revision == null && process.env.TOONFLOW_LIVE_CHECKPOINTS_ENABLED === 'true'
                ? await getLatestWorkspaceCheckpoint(account.tenant.id, account.user.id)
                : null;
        const checkpointPayload = checkpoint ? { checkpoint } : {};
        const frameNeeded = request.headers.get('x-toonflow-frame-needed') === '1';
        // Status polls must not refresh the workspace's activity or reallocate
        // a stopped workspace. A frame launch is an explicit activation.
        if (existingWorkspace?.instance_key.startsWith('u')) {
            return NextResponse.json({ state: 'migration_required' }, { headers });
        }
        const workspace =
            frameNeeded && existingWorkspace?.shared_revision == null
                ? await ensureWorkspace(account.tenant.id, account.user.id)
                : existingWorkspace;
        if (!workspace) return NextResponse.json({ state: 'stopped', ...checkpointPayload }, { headers });
        const workspaceOrigin = 'https://' + workspace.host;
        if (workspace.state !== 'ready')
            return NextResponse.json(
                { state: workspace.state, origin: workspaceOrigin, ...checkpointPayload },
                { headers },
            );
        if (!(await getRoutableWorkspace(workspace.host)))
            return NextResponse.json({ state: 'offline', origin: workspaceOrigin, ...checkpointPayload }, { headers });
        if (!frameNeeded)
            return NextResponse.json({ state: 'ready', origin: workspaceOrigin, ...checkpointPayload }, { headers });
        const launchDeadline = AbortSignal.timeout(14_000);
        const shouldProbe = workspace.shared_revision == null || (verifiedHosts.get(workspace.host) ?? 0) <= Date.now();
        try {
            if (shouldProbe) await ensureWorkspaceDns(workspace.host, launchDeadline);
        } catch (error) {
            if (error instanceof WorkspaceDnsError) {
                logWorkspaceCheckFailure(workspace.host, error.code);
                return NextResponse.json(
                    { state: error.code === 'workspace_dns_legacy_host' ? 'migration_required' : 'dns_failed' },
                    { headers },
                );
            }
            throw error;
        }
        try {
            if (shouldProbe) {
                await verifyWorkspaceGateway(workspace.host, launchDeadline);
                if (workspace.shared_revision != null) {
                    if (verifiedHosts.size >= 1024) verifiedHosts.clear();
                    verifiedHosts.set(workspace.host, Date.now() + 30_000);
                }
            }
        } catch (error) {
            if (error instanceof WorkspaceGatewayError) {
                logWorkspaceCheckFailure(workspace.host, error.reason);
                return NextResponse.json({ state: 'gateway_failed' }, { headers });
            }
            throw error;
        }
        if (!(await getRoutableWorkspace(workspace.host)))
            return NextResponse.json({ state: 'offline', origin: workspaceOrigin, ...checkpointPayload }, { headers });
        const ticket = await issueWorkspaceTicket(session);
        if (!ticket) return deny(401);
        return NextResponse.json(
            {
                state: 'ready',
                origin: workspaceOrigin,
                ticket,
                ...(workspace.shared_revision != null ? { shared: true } : checkpointPayload),
            },
            { headers },
        );
    } catch {
        return NextResponse.json({ state: 'failed' }, { status: 503, headers });
    }
}
