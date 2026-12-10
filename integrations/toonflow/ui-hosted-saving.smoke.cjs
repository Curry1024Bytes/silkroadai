const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const { randomUUID } = require('node:crypto');
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { join, resolve } = require('node:path');
const { spawnSync } = require('node:child_process');
const assert = require('node:assert/strict');

// Run against the already-patched pinned Toonflow source with its dependencies installed.
const fixtureSource = String.raw`
import { effectScope, ref, shallowReactive } from "vue";
import { registerHostedStudioEditor, requestHostedStudioCheckpoint, useHostedStudioSaving } from "../src/lib/hostedStudioSaving.ts";

const root = effectScope();
root.run(useHostedStudioSaving);
let scope: ReturnType<typeof effectScope>;
const panels = shallowReactive(new Map<string, ReturnType<typeof ref<boolean>>>());
const gates: { resolve(): void; reject(): void }[] = [];
let saved = 0;
let sceneScope: ReturnType<typeof effectScope> | undefined;
const sceneDirty = ref(false);

function installScene() {
  sceneScope = effectScope();
  sceneScope.run(() => registerHostedStudioEditor({
    dirty: () => sceneDirty.value,
    async save() {
      saved++;
      await new Promise<void>(resolve => gates.push({ resolve, reject: () => {} }));
    },
  }));
}
function removeScene() {
  sceneScope?.stop();
  sceneScope = undefined;
  sceneDirty.value = false;
}
function install() {
  scope?.stop();
  panels.clear();
  scope = effectScope();
  scope.run(() => registerHostedStudioEditor({
    dirty: () => [...panels.values()].some(panel => panel.value),
    async save() {
      saved++;
      await new Promise<void>((resolve, reject) => gates.push({ resolve, reject: () => reject(new Error("simulated autosave rejection")) }));
    },
  }));
}
install();
Object.assign(window, {
  fixture: {
    dirty(name: string, value: boolean) {
      if (!panels.has(name)) panels.set(name, ref(value));
      else panels.get(name)!.value = value;
    },
    install,
    installScene,
    removeScene,
    sceneDirty: (value: boolean) => { sceneDirty.value = value; },
    settle(ok: boolean, clear = false) {
      if (clear) { for (const panel of panels.values()) panel.value = false; sceneDirty.value = false; }
      const gate = gates.shift();
      if (!gate) throw new Error("no pending save");
      ok ? gate.resolve() : gate.reject();
    },
    saved: () => saved,
    beforeUnload: () => {
      const event = new Event("beforeunload", { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    },
    requestHostedStudioCheckpoint,
  },
});
`;
const buildSource = String.raw`
const result = await Bun.build({
    entrypoints: ["./hosted-studio-saving-fixture.ts"],
    target: "browser",
    outdir: "./build",
    plugins: [{
        name: "fixture-hosted-account",
        setup(build) {
            build.onResolve({ filter: /^@\/lib\/llmrouteAccount$/ }, () => ({ path: "hosted-account", namespace: "fixture" }));
            build.onLoad({ filter: /^hosted-account$/, namespace: "fixture" }, () => ({ contents: "export const llmrouteHosted = { value: true };", loader: "js" }));
        },
    }],
});
if (!result.success) throw new Error(result.logs.map(String).join("\n"));
`;
function buildFixture() {
    assert.ok(process.env.TOONFLOW_SOURCE, 'Set TOONFLOW_SOURCE to the disposable patched Toonflow checkout');
    const directory = mkdtempSync(join(resolve(process.env.TOONFLOW_SOURCE), 'apps/web/.llmroute-saving-test-'));
    try {
        writeFileSync(join(directory, 'hosted-studio-saving-fixture.ts'), fixtureSource);
        writeFileSync(join(directory, 'fixture-build.ts'), buildSource);
        const result = spawnSync(process.env.BUN_EXECUTABLE || 'bun', ['fixture-build.ts'], {
            cwd: directory,
            stdio: 'inherit',
        });
        if (result.error) throw result.error;
        assert.equal(result.status, 0, 'Unable to bundle the actual child bridge with its Vue dependencies');
        return readFileSync(join(directory, 'build/hosted-studio-saving-fixture.js'));
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
}

(async () => {
    const bundle = buildFixture();
    const parent = 'https://studio.example.test';
    const child = 'https://studio-w123456789abcdef123456789abcdef123.example.test';
    const browser = await chromium.launch({
        executablePath: process.env.CHROME_EXECUTABLE,
        args: ['--host-resolver-rules=MAP * ~NOTFOUND'],
    });
    try {
        const context = await browser.newContext();
        await context.route('**/*', async (route) => {
            const url = new URL(route.request().url());
            if (url.origin === parent)
                return route.fulfill({
                    contentType: 'text/html',
                    body: `<iframe src="${child}"></iframe><script>window.messages=[];window.addEventListener('message', e => window.messages.push(e.data));</script>`,
                });
            if (url.origin === child)
                return route.fulfill({
                    contentType: url.pathname === '/bridge.js' ? 'application/javascript' : 'text/html',
                    body: url.pathname === '/bridge.js' ? bundle : '<script type="module" src="/bridge.js"></script>',
                });
            await route.abort();
        });
        const page = await context.newPage();
        page.setDefaultTimeout(10000);
        const errors = [];
        page.on('pageerror', (error) => errors.push(error.message));
        await page.goto(parent);
        const frame = page.frames().find((f) => f.url().startsWith(child));
        assert.ok(frame);
        await frame.waitForFunction(() => !!window.fixture);
        let channel = randomUUID();
        async function send(type, payload = {}, useChannel = channel) {
            await page.evaluate(
                ({ type, payload, useChannel, child }) =>
                    document
                        .querySelector('iframe')
                        .contentWindow.postMessage(
                            { type: 'llmroute:studio:' + type, channel: useChannel, ...payload },
                            child,
                        ),
                { type, payload, useChannel, child },
            );
        }
        async function received(type, payload) {
            await page.waitForFunction(
                ({ type, payload }) =>
                    window.messages.some(
                        (message) =>
                            message.type === 'llmroute:studio:' + type &&
                            Object.entries(payload).every(([key, value]) => message[key] === value),
                    ),
                { type, payload },
            );
        }
        async function noResult(requestId) {
            assert.equal(
                await page.evaluate(
                    (requestId) =>
                        window.messages.some(
                            (message) => message.requestId === requestId && message.type.endsWith('-result'),
                        ),
                    requestId,
                ),
                false,
            );
        }
        async function setDirty(name, presence) {
            await frame.evaluate(([n, p]) => window.fixture.dirty(n, p), [name, presence]);
        }
        async function settle(ok, clear) {
            await frame.evaluate(([a, b]) => window.fixture.settle(a, b), [ok, clear]);
        }
        await send('init');
        await received('ready', { channel, dirty: false });
        assert.equal(await frame.evaluate(() => window.fixture.beforeUnload()), false);
        await setDirty('canvas', true);
        await received('dirty', { channel, dirty: true });
        await setDirty('document', true);
        await setDirty('canvas', false);
        assert.equal(await frame.evaluate(() => window.fixture.beforeUnload()), true);
        const first = randomUUID();
        await send('save-request', { requestId: first });
        await frame.waitForFunction(() => window.fixture.saved() === 1);
        await noResult(first);
        await settle(true, true);
        await received('save-result', { channel, requestId: first, ok: true });
        assert.equal(await frame.evaluate(() => window.fixture.beforeUnload()), false);
        await setDirty('canvas', true);
        const failure = randomUUID();
        await send('exit-request', { requestId: failure });
        await frame.waitForFunction(() => window.fixture.saved() === 2);
        await settle(false, false);
        await received('exit-result', { channel, requestId: failure, ok: false });
        assert.equal(await frame.evaluate(() => window.fixture.beforeUnload()), true);
        const changed = randomUUID();
        await send('exit-request', { requestId: changed });
        await frame.waitForFunction(() => window.fixture.saved() === 3);
        await frame.evaluate(() => window.fixture.install());
        await settle(true, true);
        await received('exit-result', { channel, requestId: changed, ok: false });
        const checkpoint = randomUUID();
        await frame.evaluate((id) => {
            window.checkpointResolved = undefined;
            window.fixture.requestHostedStudioCheckpoint(id).then((ok) => (window.checkpointResolved = ok));
        }, checkpoint);
        await received('checkpoint-request', { channel, requestId: checkpoint });
        assert.equal(await frame.evaluate(() => window.checkpointResolved), undefined);
        await send('checkpoint-result', { requestId: randomUUID(), ok: true });
        assert.equal(await frame.evaluate(() => window.checkpointResolved), undefined);
        await send('checkpoint-result', { requestId: checkpoint, ok: true });
        await frame.waitForFunction(() => window.checkpointResolved === true);
        await frame.goto(child, { waitUntil: 'load' });
        await frame.waitForFunction(() => !!window.fixture);
        const stale = randomUUID();
        await send('save-request', { requestId: stale });
        await page.waitForTimeout(100);
        assert.equal(await frame.evaluate(() => window.fixture.saved()), 0);
        await noResult(stale);
        channel = randomUUID();
        await send('init');
        await received('ready', { channel, dirty: false });
        const reloaded = randomUUID();
        await send('save-request', { requestId: reloaded });
        await frame.waitForFunction(() => window.fixture.saved() === 1);
        await settle(true, true);
        await received('save-result', { channel, requestId: reloaded, ok: true });
        await frame.evaluate(() => {
            window.fixture.installScene();
            window.fixture.sceneDirty(true);
        });
        assert.equal(await frame.evaluate(() => window.fixture.beforeUnload()), true);
        const combined = randomUUID();
        await send('save-request', { requestId: combined });
        await frame.waitForFunction(() => window.fixture.saved() === 2);
        await settle(true, false);
        await frame.waitForFunction(() => window.fixture.saved() === 3);
        await noResult(combined);
        await settle(true, true);
        await received('save-result', { channel, requestId: combined, ok: true });
        await frame.evaluate(() => window.fixture.removeScene());
        await setDirty('canvas', true);
        assert.equal(await frame.evaluate(() => window.fixture.beforeUnload()), true);
        assert.deepEqual(errors, []);
        console.log(
            'PASS: browser cross-origin handshake, canvas/document combined dirty state, local flush acknowledgement, failed autosave warning, workspace-switch rejection, cloud receipt routing, reload handshake, two editor registrations.',
        );
    } finally {
        await browser.close();
    }
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
