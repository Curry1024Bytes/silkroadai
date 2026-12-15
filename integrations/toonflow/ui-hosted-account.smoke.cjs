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
        const standard = model('standard', '标准组', '¥2 / 百万输入 token');
        const premium = model('premium', '专业组', '¥6 / 百万输入 token');
        let textModels = [standard, premium];
        let accountRequests = 0;
        let accountStatus = 200;
        let stale = false;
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
            const headers = { ...route.request().headers(), 'x-toonflow-local-client': '0' };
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
                };
                return route.fulfill({ response, json: data });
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
        page.on('pageerror', (err) => errors.push(err.message));
        await page.goto(browserOrigin, { waitUntil: 'domcontentloaded' });
        await page.waitForURL(/#\/home/);
        await page.getByText('试点客户', { exact: true }).waitFor();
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
        textModels = [standard, { ...premium, priceLabel: '¥7 / 百万输入 token' }];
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
            'PASS: exact model and current price restored, removed model and group switch require a new choice.',
        );
        await page.getByRole('button', { name: '收起侧栏' }).click();
        await page.getByRole('button', { name: '展开侧栏' }).click();
        await page.getByRole('button', { name: '账号与余额', exact: true }).click();
        await page.getByText('账号与余额', { exact: true }).last().click();
        await page.getByText('test@example.test', { exact: true }).waitFor();
        assert.equal(await page.getByText('¥123.4567', { exact: true }).count(), 2);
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
