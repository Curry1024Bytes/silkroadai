import { createHash } from 'node:crypto';

import { gradeAnimation } from './animation';

export type QualityProtocol = 'responses' | 'messages';
export type QualityCheckKind = 'reasoning' | 'animation' | 'tool';

interface QualityBenchmark {
    prompt: string;
    expected: string;
    tool?: { name: string; description: string; inputSchema: Record<string, unknown> };
}

interface BenchmarkOutput {
    text: string;
    toolCalls: { name: string; input: unknown }[];
}

interface BenchmarkGrade {
    passed: boolean;
    reason: string;
    frames?: string[];
}

export function benchmarkFor(kind: QualityCheckKind, window: Date): QualityBenchmark {
    if (kind === 'animation') {
        return {
            prompt: [
                'Draw an original 2D SVG of a recognizable pelican riding a bicycle beside a lake. Include a visible beak, wings and two bicycle wheels, with the pelican and bicycle traveling together from left to right. Return only the SVG.',
                'Use an svg root with viewBox="0 0 320 180". Use only g, rect, circle, ellipse, line, polyline, polygon and path for the artwork. Use direct fill and stroke attributes with solid colors. Close all elements and quote attributes.',
                'Put the moving artwork in one g without a transform attribute. Add exactly one child <animateTransform attributeName="transform" type="translate" from="0 0" to="100 0" dur="4s" repeatCount="indefinite"/>. This syntax is required. Position the artwork so it is visibly inside the frame at both ends.',
                'Keep the background stationary. Do not include style, text, gradients, external references, scripts, XML declarations or comments.',
            ].join('\n'),
            expected: '安全 SVG 可渲染，移动主体在取样画面内产生可见位移',
        };
    }

    const seed = createHash('sha256').update(window.toISOString()).digest();
    if (kind === 'tool') {
        const reference = `QA-${seed.toString('hex', 0, 4).toUpperCase()}`;
        const packageCount = 2 + (seed[4] % 9);
        const expedited = seed[5] % 2 === 0;
        return {
            prompt: `Call record_test_receipt exactly once to record a synthetic receipt. Its reference is ${reference}, it includes ${packageCount} packages, and expedited is ${expedited}. Supply these exact values in the tool call.`,
            expected: JSON.stringify({ reference, packageCount, expedited }),
            tool: {
                name: 'record_test_receipt',
                description: 'Formats a synthetic receipt for this tool-use test.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        reference: { type: 'string' },
                        packageCount: { type: 'integer' },
                        expedited: { type: 'boolean' },
                    },
                    required: ['reference', 'packageCount', 'expedited'],
                    additionalProperties: false,
                },
            },
        };
    }

    const names = ['Mina', 'Leo', 'Ari', 'Jules'];
    const [first, second, third, fourth] = names.map((_, index) => names[(index + seed[0]) % 4]);
    const firstDivisor = 3 + (seed[1] % 6);
    const initialFirst = firstDivisor * (9 + (seed[2] % 13));
    const initialSecond = 25 + (seed[3] % 25);
    const initialThird = 14 + (seed[4] % 10);
    const firstTransfer = initialFirst / firstDivisor;
    const secondDivisor = 3 + (seed[5] % 5);
    const fixedTransfer = 4 + (seed[6] % 9);
    const refund = 1 + (seed[7] % 5);
    const secondTransfer = Math.floor((initialSecond + firstTransfer) / secondDivisor);
    const finalTransfer = Math.floor(fixedTransfer / 2);
    const expected = initialThird + secondTransfer - refund + finalTransfer;
    return {
        prompt: [
            `At the start ${first} has ${initialFirst} candies, ${second} has ${initialSecond}, ${third} has ${initialThird}, and ${fourth} has none. Perform the following transfers in order.`,
            `1. ${first} gives exactly 1/${firstDivisor} of their current candies to ${second}.`,
            `2. ${second} gives the largest whole number of candies that does not exceed 1/${secondDivisor} of their current candies to ${third}.`,
            `3. ${second} gives exactly ${fixedTransfer} remaining candies to ${fourth}.`,
            `4. ${third} gives ${refund} candies to ${first}.`,
            `5. ${fourth} gives half of their candies, rounded down to a whole number, to ${third}.`,
            `How many candies does ${third} have at the end? Reply with the integer only.`,
        ].join('\n'),
        expected: String(expected),
    };
}

export async function gradeBenchmark(
    kind: QualityCheckKind,
    benchmark: QualityBenchmark,
    output: BenchmarkOutput,
): Promise<BenchmarkGrade> {
    if (kind === 'animation') return gradeAnimation(output.text);

    if (kind === 'reasoning') {
        const passed = output.text.trim() === benchmark.expected;
        return { passed, reason: passed ? '糖果题答案正确' : '糖果题答案与标准整数答案不一致' };
    }

    const call = output.toolCalls[0];
    if (!benchmark.tool || output.toolCalls.length !== 1 || call.name !== benchmark.tool.name) {
        return { passed: false, reason: '未返回唯一的指定工具调用' };
    }

    const args = call.input;
    const expected = JSON.parse(benchmark.expected) as Record<string, unknown>;
    const passed =
        typeof args === 'object' &&
        args !== null &&
        !Array.isArray(args) &&
        Object.keys(args).length === Object.keys(expected).length &&
        Object.entries(expected).every(
            ([key, value]) => Object.hasOwn(args, key) && (args as Record<string, unknown>)[key] === value,
        );
    return { passed, reason: passed ? '工具名称与结构化参数正确' : '工具参数与预期不一致' };
}
