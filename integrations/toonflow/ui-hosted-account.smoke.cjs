const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const assert = require('node:assert/strict');
(async () => {
    const browserOrigin = process.env.TOONFLOW_TEST_ORIGIN || 'http://127.0.0.1:3000';
    assert.ok(
        new URL(browserOrigin).hostname === '127.0.0.1',
        'Run this smoke against a disposable loopback Toonflow instance',
    );
    const browser = await chromium.launch({
        executablePath: process.env.CHROME_EXECUTABLE,
        args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'],
    });
    try {
        const context = await browser.newContext({ locale: 'zh-CN', serviceWorkers: 'block' });
        const officialRequests = [];
        const model = (groupId, groupName, priceLabel) => ({
            providerId: 'llmRoute',
            modelId: `lr-${groupId}-text`,
            label: '同名文本模型',
            groupId,
            groupName,
            priceLabel,
            modality: 'text',
            reasoningLevels: [],
        });
        const standard = model('standard', '标准组', '$2 / 百万输入 token');
        const premium = model('premium', '专业组', '$6 / 百万输入 token');
        let textModels = [standard, premium];
        let accountRequests = 0;
        let accountStatus = 200;
        let stale = false;
        const hostedRoot = '/srv/toonflow/workspaces/代理试点';
        const deletedProjectDirectory = `${hostedRoot}/已删除项目`;
        const previousAccountDirectory = '/srv/toonflow/workspaces/旧账号/私人项目';
        const restoredProjectDirectory = `${hostedRoot}/代理已有项目`;
        const secondProjectDirectory = `${hostedRoot}/客户自定义项目名`;
        let workspaceFilesFailure = false;
        let workspaceRootDelayMs = 1200;
        const restoredCanvas = JSON.stringify({
            toonflowCanvas: true,
            nodes: [
                {
                    id: 'saved-story-node',
                    type: 'canvasGroup',
                    position: { x: 0, y: 0 },
                    style: { width: '320px', height: '180px' },
                    data: { label: '原有分镜节点' },
                },
            ],
            edges: [],
            viewport: { x: 0, y: 0, zoom: 1 },
        });
        const secondCanvas = JSON.stringify({
            toonflowCanvas: true,
            nodes: [],
            edges: [],
            viewport: { x: 0, y: 0, zoom: 1 },
        });
        const canvasFiles = new Map([
            [restoredProjectDirectory, { path: '剧本/第一幕.json', text: restoredCanvas }],
            [secondProjectDirectory, { path: '画布.json', text: secondCanvas }],
        ]);
        const restoredCanvasReads = [];
        const workspaceRequests = [];
        const workspaceCheckRequests = [];
        const workspaceFileListRequests = [];
        const workspaceCheckFailures = new Set();
        let workspaceIndex = {
            project: { directory: deletedProjectDirectory, name: '已删除项目', lastOpenedAt: 2 },
            projectList: [
                { directory: deletedProjectDirectory, name: '已删除项目', lastOpenedAt: 2 },
                { directory: previousAccountDirectory, name: '旧账号私人项目', lastOpenedAt: 1 },
            ],
            sceneList: [],
        };
        let saveWorkspaceIndex = true;
        const platformLogo =
            'data:image/x-icon;base64,' +
            require('node:fs')
                .readFileSync(require('node:path').resolve(__dirname, '../../public/favicon.ico'))
                .toString('base64');
        let brand = { brandName: '测试伙伴', brandColor: '#1967ac', brandLogo: null };
        let balance = 123.4567;
        const account = () => ({
            ...brand,
            user: { email: 'test@example.test', nickname: '试点客户' },
            balanceCny: stale ? null : balance,
            spentCny: 42.25,
            stale,
            currency: 'CNY',
            links: {
                account: 'https://partner.example.test/dashboard',
                recharge: 'https://partner.example.test/pay',
                usage: 'https://partner.example.test/logs',
                studio: 'https://partner.example.test/studio',
            },
        });
        await context.route('**/*', async (route) => {
            const url = new URL(route.request().url());
            if (url.origin !== new URL(browserOrigin).origin) return route.abort();
            if (url.pathname.startsWith('/api/workspaces/')) workspaceRequests.push(`${url.pathname}${url.search}`);
            const headers = { ...route.request().headers(), 'x-toonflow-local-client': '0' };
            if (url.pathname === '/api/workspaces/list') {
                if (workspaceRootDelayMs) await new Promise((resolve) => setTimeout(resolve, workspaceRootDelayMs));
                return route.fulfill({
                    json: {
                        code: 200,
                        data: { path: '', absolutePath: hostedRoot, parent: null },
                    },
                });
            }
            if (url.pathname === '/api/workspaces/files/list') {
                workspaceFileListRequests.push(
                    `${url.searchParams.get('directory')}|${url.searchParams.get('path') || ''}`,
                );
                if (workspaceFilesFailure) {
                    return route.fulfill({ status: 503, json: { code: 503, message: 'fixture temporary failure' } });
                }
                const directory = url.searchParams.get('directory');
                const path = url.searchParams.get('path') || '';
                let entries = [];
                if (directory === hostedRoot && !path) {
                    entries = [
                        { name: '代理已有项目', path: '代理已有项目', type: 'directory' },
                        { name: '客户自定义项目名', path: '客户自定义项目名', type: 'directory' },
                    ];
                } else {
                    const canvas = canvasFiles.get(directory);
                    const parts = canvas?.path.split('/') || [];
                    const folderParts = parts.slice(0, -1);
                    const currentParts = path ? path.split('/') : [];
                    if (canvas && currentParts.length < folderParts.length) {
                        const name = folderParts[currentParts.length];
                        entries = [{ name, path: [...currentParts, name].join('/'), type: 'directory' }];
                    } else if (canvas && path === folderParts.join('/') && parts.length) {
                        entries = [{ name: parts.at(-1), path: canvas.path, type: 'file' }];
                    }
                }
                return route.fulfill({
                    json: {
                        code: 200,
                        data: {
                            directory,
                            empty: entries.length === 0,
                            entries,
                        },
                    },
                });
            }
            if (url.pathname === '/api/workspaces/files/read') {
                const directory = url.searchParams.get('directory');
                const path = url.searchParams.get('path');
                const canvas = canvasFiles.get(directory);
                if (path !== canvas?.path || !canvas) {
                    return route.fulfill({ status: 404, json: { code: 404, message: 'fixture file not found' } });
                }
                restoredCanvasReads.push({ directory, path, ranged: !!route.request().headers().range });
                const size = Buffer.byteLength(canvas.text);
                const range = route.request().headers().range;
                const end = range ? Math.min(Number(range.match(/-(\d+)/)?.[1] ?? size - 1), size - 1) : size - 1;
                return route.fulfill({
                    status: range ? 206 : 200,
                    headers: range ? { 'content-range': `bytes 0-${end}/${size}` } : {},
                    body: range ? Buffer.from(canvas.text).subarray(0, end + 1) : canvas.text,
                });
            }
            if (url.pathname === '/api/workspaces/check') {
                const directory = url.searchParams.get('directory');
                workspaceCheckRequests.push(directory);
                if (directory === deletedProjectDirectory) {
                    return route.fulfill({ status: 404, json: { code: 404, message: 'fixture project was deleted' } });
                }
                if (workspaceCheckFailures.has(directory)) {
                    return route.fulfill({ status: 503, json: { code: 503, message: 'fixture temporary failure' } });
                }
                return route.fulfill({
                    json: { code: 200, data: { directory } },
                });
            }
            if (url.pathname === '/api/ai/models') return route.fulfill({ json: { code: 200, data: textModels } });
            if (url.pathname === '/api/settings/get') {
                const response = await route.fetch({ headers });
                const data = await response.json();
                assert.equal(data.code, 200, 'fixture settings unavailable');
                data.data = {
                    ...data.data,
                    llmrouteHosted: true,
                    helloCompleted: true,
                    llmrouteCatalog: [],
                    customProviders: [],
                    stores: {
                        ...(data.data.stores || {}),
                        'toonflow.projectList': workspaceIndex,
                    },
                };
                return route.fulfill({ response, json: data });
            }
            if (url.pathname === '/api/settings/save' && route.request().method() === 'PUT') {
                const savedStores = route.request().postDataJSON()?.settings?.stores;
                if (saveWorkspaceIndex && savedStores?.['toonflow.projectList'])
                    workspaceIndex = savedStores['toonflow.projectList'];
                return route.continue({ headers });
            }
            if (url.pathname === '/_llmroute/account') {
                accountRequests++;
                return route.fulfill({
                    status: accountStatus,
                    json: accountStatus === 200 ? account() : { error: 'expired' },
                });
            }
            if (url.pathname.startsWith('/api/channel/')) officialRequests.push(url.pathname);
            if (url.pathname.startsWith('/api/channel/'))
                return route.fulfill({
                    status: 503,
                    json: { code: 503, data: null, message: 'fixture blocks native cloud' },
                });
            return route.continue({ headers });
        });
        const page = await context.newPage();
        page.setDefaultTimeout(10000);
        const errors = [];
        const browserMessages = [];
        page.on('pageerror', (err) => errors.push(err.message));
        page.on('console', (message) => {
            if (message.type() === 'error' || message.type() === 'warning') browserMessages.push(message.text());
        });
        await page.goto(browserOrigin, { waitUntil: 'domcontentloaded' });
        await page.waitForURL(/#\/home/);
        await page.locator('.workspaceRecoveryPending').waitFor();
        const pendingBody = await page.locator('body').innerText();
        assert.equal(pendingBody.includes('旧账号私人项目'), false);
        assert.equal(pendingBody.includes('已删除项目'), false);
        assert.equal(await page.locator('.creationPanel .workspaceButton').count(), 0);
        assert.equal(
            await page.locator('.homePanel > .previewSection[aria-labelledby="homeProjectsTitle"]').count(),
            0,
        );
        await page.getByText('试点客户', { exact: true }).waitFor();
        const workspaceButton = page.locator('.creationPanel .workspaceButton');
        try {
            await workspaceButton.waitFor();
        } catch (error) {
            console.error('Workspace selection diagnostics:', {
                body: await page.locator('body').innerText(),
                workspaceRequests,
                workspaceCheckRequests,
                workspaceFileListRequests,
                pageErrors: errors,
                browserMessages,
            });
            throw error;
        }
        try {
            await page.getByRole('button', { name: '打开项目 代理已有项目', exact: true }).waitFor();
            await page.getByRole('button', { name: '打开项目 客户自定义项目名', exact: true }).waitFor();
        } catch (error) {
            console.error('Workspace recovery diagnostics:', {
                selectedDirectory: await workspaceButton.getAttribute('title'),
                workspaceRequests,
                pageErrors: errors,
                browserMessages,
                browserLogs: await page.locator('body').innerText(),
            });
            throw error;
        }
        assert.ok(
            [restoredProjectDirectory, secondProjectDirectory].includes(await workspaceButton.getAttribute('title')),
            'a server-side project should be selected after stale browser entries are checked',
        );
        assert.ok(
            workspaceCheckRequests.includes(deletedProjectDirectory),
            'a saved project should be checked against the current account',
        );
        assert.equal(await page.getByRole('button', { name: '打开项目 已删除项目', exact: true }).count(), 0);
        assert.equal(await page.getByRole('button', { name: '打开项目 旧账号私人项目', exact: true }).count(), 0);
        for (let attempt = 0; attempt < 40; attempt++) {
            if (workspaceIndex.projectList.some((project) => project.directory === restoredProjectDirectory)) break;
            await new Promise((resolve) => setTimeout(resolve, 50));
        }
        const customProjectName = '代理自定义项目名';
        workspaceIndex = {
            ...workspaceIndex,
            projectList: workspaceIndex.projectList.map((project) =>
                project.directory === restoredProjectDirectory ? { ...project, name: customProjectName } : project,
            ),
            project:
                workspaceIndex.project?.directory === restoredProjectDirectory
                    ? { ...workspaceIndex.project, name: customProjectName }
                    : workspaceIndex.project,
        };
        const workspaceScanCountBeforeReload = workspaceFileListRequests.filter(
            (request) => !request.endsWith('|assets'),
        ).length;
        workspaceRootDelayMs = 0;
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.waitForURL(/#\/home/);
        await page.getByText('试点客户', { exact: true }).waitFor();
        await page.waitForFunction(
            (directory) =>
                document.querySelector('.creationPanel .workspaceButton')?.getAttribute('title') === directory,
            restoredProjectDirectory,
        );
        assert.equal(
            await page.locator('.creationPanel .workspaceButton').getAttribute('title'),
            restoredProjectDirectory,
            'the selected project should remain available after reloading before it has been opened',
        );
        try {
            await page.getByRole('button', { name: `打开项目 ${customProjectName}`, exact: true }).waitFor();
        } catch (error) {
            console.error('Persisted project diagnostics:', {
                body: await page.locator('body').innerText(),
                savedIndex: workspaceIndex,
                workspaceRequests,
                workspaceChecks: workspaceCheckRequests,
            });
            throw error;
        }
        assert.ok(
            workspaceFileListRequests.filter((request) => !request.endsWith('|assets')).length >
                workspaceScanCountBeforeReload,
            'the server workspace should be rescanned to discover projects missing from browser storage',
        );
        const restoredProject = page.getByRole('button', {
            name: `打开项目 ${customProjectName}`,
            exact: true,
        });
        await restoredProject.click();
        await page.waitForURL(/#\/workspace$/);
        const addNodeButton = page.getByRole('button', { name: '添加节点', exact: true });
        await addNodeButton.waitFor();
        await page.waitForFunction(() => {
            const button = document.querySelector('.addNodeButton');
            return button instanceof HTMLButtonElement && !button.disabled;
        });
        await page.getByText('原有分镜节点', { exact: true }).waitFor();
        assert.ok(
            restoredCanvasReads.some(
                (item) =>
                    item.directory === restoredProjectDirectory && item.path === '剧本/第一幕.json' && !item.ranged,
            ),
            'opening the restored project should read the full existing canvas file',
        );
        await page.goto(browserOrigin, { waitUntil: 'domcontentloaded' });
        await page.waitForURL(/#\/home/);
        await page.getByText('试点客户', { exact: true }).waitFor();
        const restoredWorkspaceButton = page.locator('.creationPanel .workspaceButton');
        await restoredWorkspaceButton.waitFor();
        assert.equal(
            await restoredWorkspaceButton.getAttribute('title'),
            restoredProjectDirectory,
            'the selected project should remain available after reloading the newly recovered browser session',
        );
        workspaceIndex = { project: null, projectList: [], sceneList: [] };
        saveWorkspaceIndex = false;
        workspaceFilesFailure = true;
        await page.reload({ waitUntil: 'domcontentloaded' });
        try {
            await page
                .locator('.workspaceRecoveryPending')
                .getByText('项目恢复暂时失败，请检查网络后重试。', { exact: true })
                .waitFor();
        } catch (error) {
            console.error('Retry-state diagnostics:', {
                body: await page.locator('body').innerText(),
                workspaceRequests,
                workspaceFilesFailure,
                workspaceIndex,
                pageErrors: errors,
            });
            throw error;
        }
        workspaceFilesFailure = false;
        await page.locator('.workspaceRecoveryPending').getByRole('button', { name: '重试', exact: true }).click();
        await page.getByRole('button', { name: '打开项目 代理已有项目', exact: true }).waitFor();
        assert.equal(await page.getByRole('alert').count(), 0, 'a retry should clear a temporary recovery error');
        workspaceIndex = {
            project: { directory: restoredProjectDirectory, name: customProjectName, lastOpenedAt: 4 },
            projectList: [{ directory: restoredProjectDirectory, name: customProjectName, lastOpenedAt: 4 }],
            sceneList: [],
        };
        const fileScansBeforeMixedCache = workspaceFileListRequests.length;
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.waitForURL(/#\/home/);
        await page.getByRole('button', { name: `打开项目 ${customProjectName}`, exact: true }).waitFor();
        await page.getByRole('button', { name: '打开项目 客户自定义项目名', exact: true }).waitFor();
        assert.equal(
            await page.locator('.creationPanel .workspaceButton').getAttribute('title'),
            restoredProjectDirectory,
            'scanning for an unindexed project should preserve the valid cached selection',
        );
        assert.ok(
            workspaceFileListRequests
                .slice(fileScansBeforeMixedCache)
                .some((request) => request.startsWith(`${secondProjectDirectory}|`)),
            'an unindexed server project should be scanned even when another cached project is valid',
        );
        workspaceIndex = {
            project: { directory: restoredProjectDirectory, name: customProjectName, lastOpenedAt: 4 },
            projectList: [
                { directory: restoredProjectDirectory, name: customProjectName, lastOpenedAt: 4 },
                { directory: secondProjectDirectory, name: '客户自定义项目名', lastOpenedAt: 3 },
            ],
            sceneList: [],
        };
        workspaceCheckFailures.add(secondProjectDirectory);
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.waitForURL(/#\/home/);
        await page
            .locator('.workspaceRecoveryPending')
            .getByText('部分项目暂时无法校验，请检查网络后重试。', { exact: true })
            .waitFor();
        assert.equal(await page.getByRole('button', { name: `打开项目 ${customProjectName}`, exact: true }).count(), 0);
        assert.equal(await page.getByRole('button', { name: '打开项目 客户自定义项目名', exact: true }).count(), 0);
        workspaceCheckFailures.clear();
        await page.locator('.workspaceRecoveryPending').getByRole('button', { name: '重试', exact: true }).click();
        await page.getByRole('button', { name: `打开项目 ${customProjectName}`, exact: true }).waitFor();
        await page.getByRole('button', { name: '打开项目 客户自定义项目名', exact: true }).waitFor();
        const name = page.locator('.sidebarBrand .brandName');
        const marks = page.locator('.sidebarBrand .hostedMark, .creationPanel .hostedMark');
        assert.equal(await name.innerText(), brand.brandName);
        assert.deepEqual(await marks.allTextContents(), ['测', '测']);
        assert.equal(
            await marks
                .first()
                .locator('.initial')
                .evaluate((el) => getComputedStyle(el).backgroundColor),
            'rgb(25, 103, 172)',
        );
        const trigger = page.locator('.creationPanel .studioTrigger');
        const picker = page.locator('.studioFields:visible');
        const fields = picker.locator('.el-select');
        async function choose(field, label) {
            await field.locator('.el-select__wrapper').click();
            await field.getByRole('option', { name: label, exact: true }).click();
        }
        await trigger.click();
        await choose(fields.first(), premium.groupName);
        await choose(fields.nth(1), premium.label);
        await picker.getByText(premium.priceLabel, { exact: true }).waitFor();
        textModels = [standard, { ...premium, priceLabel: '$7 / 百万输入 token' }];
        await page.reload();
        await trigger.getByText(premium.label, { exact: true }).waitFor();
        assert.equal(await trigger.getAttribute('title'), `${premium.groupName} · ${premium.label}`);
        await trigger.click();
        await picker.getByText(textModels[1].priceLabel, { exact: true }).waitFor();
        textModels = [standard];
        await page.reload();
        await trigger.getByText('选择模型', { exact: true }).waitFor();
        assert.equal(await trigger.getAttribute('title'), standard.groupName);
        textModels = [standard, premium];
        await page.reload();
        await trigger.click();
        await choose(fields.first(), standard.groupName);
        await page.reload();
        await trigger.getByText('选择模型', { exact: true }).waitFor();
        assert.equal(await trigger.getAttribute('title'), standard.groupName);
        console.log(
            'PASS: custom project and canvas names, nested canvas recovery, reload selection, and saved node verified.',
        );
        await page.getByRole('button', { name: '收起侧栏' }).click();
        await page.getByRole('button', { name: '展开侧栏' }).click();
        await page.getByRole('button', { name: '账号与余额', exact: true }).click();
        await page.getByText('账号与余额', { exact: true }).last().click();
        await page.getByText('test@example.test', { exact: true }).waitFor();
        assert.equal(await page.getByText('$123.4567', { exact: true }).count(), 2);
        assert.equal(
            await page.getByRole('link', { name: '充值', exact: true }).getAttribute('href'),
            account().links.recharge,
        );
        assert.equal(
            await page.getByRole('link', { name: '充值', exact: true }).getAttribute('rel'),
            'noopener noreferrer',
        );
        assert.equal(await page.getByRole('button', { name: '登录', exact: true }).count(), 0);
        assert.equal(officialRequests.filter((path) => path.includes('/account/')).length, 0);
        stale = true;
        await page.getByRole('button', { name: '刷新', exact: true }).click();
        await page.getByText('余额暂时无法更新，请稍后刷新或前往账户门户查看。', { exact: true }).waitFor();
        accountStatus = 401;
        await page.getByRole('button', { name: '刷新', exact: true }).click();
        await page.getByText('工作台会话已失效，请从账户门户重新进入。', { exact: true }).waitFor();
        assert.equal(await page.getByText('test@example.test', { exact: true }).count(), 0);
        assert.ok(accountRequests >= 3);
        assert.equal(await name.innerText(), '创作台');
        accountStatus = 200;
        brand = { brandName: 'LLmRoute', brandLogo: platformLogo };
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.getByText('试点客户', { exact: true }).waitFor();
        assert.equal(await name.innerText(), brand.brandName);
        assert.equal(await marks.locator('img').count(), 2);
        for (const image of await marks.locator('img').all()) {
            await image.evaluate((el) => el.decode());
            assert.equal(await image.getAttribute('src'), platformLogo);
        }
        brand = { brandName: '长名称影像创作工作室测试伙伴', brandLogo: 'https://invalid.example.test/logo.webp' };
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.getByText('试点客户', { exact: true }).waitFor();
        await marks.last().locator('.initial').waitFor();
        assert.deepEqual(await marks.allTextContents(), ['长', '长']);
        assert.equal(await name.getAttribute('title'), brand.brandName);
        const nameBox = await name.boundingBox();
        const toggleBox = await page.locator('.sidebarToggle').boundingBox();
        assert.ok(nameBox.x + nameBox.width <= toggleBox.x, 'brand should leave the sidebar toggle accessible');
        console.log(
            'PASS: hosted startup, partner identity/links, live balance, stale status, expired state, no official account requests.',
        );
        if (errors.length) console.log('Browser initialization errors:', errors);
    } finally {
        await browser.close();
    }
})().catch((err) => {
    console.error(err);
    process.exitCode = 1;
});
