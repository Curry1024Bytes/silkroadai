import sharp from 'sharp';
import { describe, expect, it } from 'vitest';

import { benchmarkFor, gradeBenchmark } from './benchmarks';

const window = new Date('2026-11-30T00:00:00.000Z');
const validSvg =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 180">' +
    '<rect width="320" height="180" fill="#d7effb"/>' +
    '<path fill="#7dcce1" d="M0 128H320V180H0Z"/>' +
    '<g><animateTransform attributeName="transform" type="translate" from="0 0" to="100 0" dur="4s" repeatCount="indefinite"/>' +
    '<circle cx="48" cy="130" r="18" fill="none" stroke="#333" stroke-width="3"/>' +
    '<circle cx="106" cy="130" r="18" fill="none" stroke="#333" stroke-width="3"/>' +
    '<path fill="none" stroke="#da4221" stroke-width="4" d="M48 130L67 96L106 130Z"/>' +
    '<ellipse cx="74" cy="86" rx="18" ry="12" fill="white"/>' +
    '<circle cx="91" cy="73" r="10" fill="white"/>' +
    '<polygon points="96,68 121,74 96,79" fill="#ff793c"/>' +
    '</g></svg>';

describe('model quality benchmarks', () => {
    it('generates deterministic candy problems with precise whole-number grading', async () => {
        const first = benchmarkFor('reasoning', window);
        const next = benchmarkFor('reasoning', new Date('2026-11-30T01:00:00.000Z'));
        expect(benchmarkFor('reasoning', new Date(window))).toEqual(first);
        expect(next.prompt).not.toBe(first.prompt);
        // Of Mina's 58 candies, 19 are given to Leo. Leo has 14, refunds 2, and receives 6 at the end.
        expect(first.expected).toBe('37');
        await expect(gradeBenchmark('reasoning', first, { text: ' 37\n', toolCalls: [] })).resolves.toMatchObject({
            passed: true,
        });
        for (const answer of ['37.0', 'The answer is 37', '37 38', '']) {
            await expect(gradeBenchmark('reasoning', first, { text: answer, toolCalls: [] })).resolves.toMatchObject({
                passed: false,
            });
        }
    });

    it('compares the Claude tool name, argument value types and field set without execution', async () => {
        const benchmark = benchmarkFor('tool', window);
        const input = { expedited: true, packageCount: 5, reference: 'QA-DFFB3990' };
        const call = { name: 'record_test_receipt', input };
        await expect(gradeBenchmark('tool', benchmark, { text: '', toolCalls: [call] })).resolves.toMatchObject({
            passed: true,
        });
        const invalid = [
            [],
            [call, call],
            [{ ...call, name: 'unknown' }],
            [{ ...call, input: { ...input, packageCount: '5' } }],
            [{ ...call, input: { ...input, extra: true } }],
            [{ ...call, input: JSON.stringify(input) }],
        ];
        for (const toolCalls of invalid) {
            await expect(gradeBenchmark('tool', benchmark, { text: '', toolCalls })).resolves.toMatchObject({
                passed: false,
            });
        }
    });

    it('rasterizes four bounded, distinct keyframes of a foreground translation', async () => {
        const benchmark = benchmarkFor('animation', window);
        const grade = await gradeBenchmark('animation', benchmark, { text: validSvg, toolCalls: [] });
        expect(grade).toMatchObject({ passed: true });
        expect(new Set(grade.frames).size).toBe(4);
        for (const frame of grade.frames ?? []) {
            const info = await sharp(Buffer.from(frame, 'base64')).metadata();
            expect(info).toMatchObject({ format: 'png', width: 320, height: 180 });
        }
    });

    it.each([
        validSvg.replace('to="100 0"', 'to="0 0"'),
        validSvg.replace('to="100 0"', 'to="310 0"'),
        validSvg.replace('<g>', '<g opacity="0">'),
        validSvg.replace('<g>', '<g onload="noop()">'),
        validSvg.replace('<g>', '<g><script/>'),
        validSvg.replace('<g>', '<g><image href="https://example.invalid/remote.svg"/>'),
        validSvg.replace('<g>', '<g><foreignObject/>'),
        validSvg.replace('fill="#d7effb"', 'fill="url(https://example.invalid/paint.svg)"'),
        validSvg.replace('fill="#d7effb"', 'style="fill:#d7effb"'),
        validSvg.replace('viewBox="0 0 320 180"', 'viewBox="0 0 10000 10000"'),
        validSvg.replace('<g>', '<g>'.repeat(10)).replace('</g>', '</g>'.repeat(10)),
        '<!DOCTYPE svg [<!ENTITY color "black">]>' + validSvg,
        validSvg + ' '.repeat(33_000),
    ])('rejects unsupported or insufficient animation case %#', async (text) => {
        const benchmark = benchmarkFor('animation', window);
        const result = await gradeBenchmark('animation', benchmark, { text, toolCalls: [] });
        expect(result.passed).toBe(false);
        expect(result.frames).toBeUndefined();
    });
});
