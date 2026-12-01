import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('../deploy/newapi/aigas-seedance.mjs', import.meta.url), 'utf8');

function replaceOnce(code, from, to) {
    const offset = code.indexOf(from);
    if (offset < 0 || code.indexOf(from, offset + from.length) >= 0)
        throw new Error(`AIGAS plugin metadata changed: ${from}`);
    return code.replace(from, to);
}

const withKey = replaceOnce(source, "key: 'aigas-seedance'", "key: 'llmroute_partner_aigas'");
const partner = replaceOnce(withKey, "name: 'AIGAS Seedance'", "name: 'LLmRoute Partner AIGAS Seedance'");
process.stdout.write(partner);
