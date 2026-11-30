import sharp from 'sharp';

const WIDTH = 320;
const HEIGHT = 180;
const PIXELS = WIDTH * HEIGHT;
const MAX_SOURCE_LENGTH = 32_768;
const MAX_NODES = 100;
const MAX_DEPTH = 8;
const FRAME_POINTS = [0, 1 / 3, 2 / 3, 1];
const SVG_NS = 'http://www.w3.org/2000/svg';

const PRESENTATION =
    'fill stroke stroke-width fill-opacity stroke-opacity opacity stroke-linecap stroke-linejoin fill-rule';
const SHAPES = new Map([
    ['rect', 'x y width height rx ry'],
    ['circle', 'cx cy r'],
    ['ellipse', 'cx cy rx ry'],
    ['line', 'x1 y1 x2 y2'],
    ['polyline', 'points'],
    ['polygon', 'points'],
    ['path', 'd'],
]);
const NONNEGATIVE = new Set(['width', 'height', 'r', 'rx', 'ry', 'stroke-width']);
const OPACITY = new Set(['fill-opacity', 'stroke-opacity', 'opacity']);
const NUMBER_SOURCE = '[+-]?(?:\\d{1,4}(?:\\.\\d{1,4})?|\\.\\d{1,4})';
const NUMBER = new RegExp('^' + NUMBER_SOURCE + '$');

type Point = [number, number];

interface SvgNode {
    tag: string;
    attributes: Map<string, string>;
    children: SvgNode[];
}

function readNumber(value: string): number {
    if (!NUMBER.test(value)) throw new Error('invalid SVG number');
    const number = Number(value);
    if (Math.abs(number) > 2_048) throw new Error('SVG number out of bounds');
    return number;
}

function readNumbers(value: string): number[] {
    return value
        .trim()
        .split(/[\s,]+/)
        .map(readNumber);
}

function readPoint(value: string): Point {
    const numbers = readNumbers(value);
    if (numbers.length !== 2) throw new Error('invalid SVG translation');
    return [numbers[0], numbers[1]];
}

function checkPath(value: string): void {
    if (value.length > 2400 || !/^[Mm]/.test(value)) throw new Error('invalid SVG path');
    const token = new RegExp(NUMBER_SOURCE + '|[MmLlHhVvCcSsQqTtAaZz]|[ ,\\t\\r\\n]+', 'gy');
    while (token.lastIndex < value.length) {
        const part = token.exec(value);
        if (!part) throw new Error('invalid SVG path syntax');
        if (NUMBER.test(part[0])) readNumber(part[0]);
    }
}

function checkTransform(value: string): void {
    const fragment = /(translate|rotate|scale)\(([^()]*)\)(?:\s+|$)/gy;
    let count = 0;
    if (!value.length) throw new Error('empty SVG transform');
    while (fragment.lastIndex < value.length) {
        const match = fragment.exec(value);
        if (!match || ++count > 2) throw new Error('invalid SVG transform');
        const [, type, params] = match;
        const numbers = readNumbers(params);
        if (type === 'rotate' && ![1, 3].includes(numbers.length)) throw new Error('invalid SVG rotation');
        if (type === 'translate' && numbers.length > 2) throw new Error('invalid SVG translation');
        if (type === 'scale' && (numbers.length > 2 || numbers.some((part) => Math.abs(part) > 4))) {
            throw new Error('invalid SVG scale');
        }
    }
}

function readAttributes(tag: string, source: string): Map<string, string> {
    const attributes = new Map<string, string>();
    const common = PRESENTATION + ' transform';
    let names: string;
    if (tag === 'svg') names = 'xmlns viewBox width height';
    else if (tag === 'g') names = common;
    else if (tag === 'animateTransform') names = 'attributeName type from to dur repeatCount';
    else names = common + ' ' + (SHAPES.get(tag) ?? '');

    const allowed = new Set(names.split(' '));
    const token = /\s+([A-Za-z][A-Za-z0-9-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/gy;
    const input = source.trimEnd();
    while (token.lastIndex < input.length) {
        const match = token.exec(input);
        if (!match) throw new Error('invalid SVG attribute syntax');
        const name = match[1];
        const value = (match[2] ?? match[3]).trim();
        if (!allowed.has(name) || attributes.has(name) || !value.length || /[<>&"']/.test(value)) {
            throw new Error('unsupported SVG attribute');
        }
        attributes.set(name, value);
    }
    return attributes;
}

function checkDrawing(node: SvgNode): void {
    for (const [name, value] of node.attributes) {
        switch (name) {
            case 'fill':
            case 'stroke':
                if (!/^(?:#[0-9a-f]{3,8}|[a-z]{1,20})$/i.test(value)) throw new Error('unsupported SVG paint');
                break;
            case 'stroke-linecap':
                if (!/^(?:butt|round|square)$/.test(value)) throw new Error('invalid SVG line cap');
                break;
            case 'stroke-linejoin':
                if (!/^(?:miter|round|bevel)$/.test(value)) throw new Error('invalid SVG line join');
                break;
            case 'fill-rule':
                if (!/^(?:nonzero|evenodd)$/.test(value)) throw new Error('invalid SVG fill rule');
                break;
            case 'd':
                checkPath(value);
                break;
            case 'points': {
                const points = readNumbers(value);
                if (points.length < 4 || points.length % 2 || points.length > 160) {
                    throw new Error('invalid SVG points');
                }
                break;
            }
            case 'transform':
                checkTransform(value);
                break;
            default: {
                const number = readNumber(value);
                if (NONNEGATIVE.has(name) && number < 0) throw new Error('negative SVG dimension');
                if (OPACITY.has(name) && (number < 0 || number > 1)) throw new Error('invalid SVG opacity');
                break;
            }
        }
    }
}

function readScene(output: string): { root: SvgNode; moving: SvgNode; from: Point; to: Point } {
    if (output.length > MAX_SOURCE_LENGTH) throw new Error('SVG exceeds size limit');
    const trimmed = output.trim();
    const fenced = /^```(?:svg|xml)?\s*\r?\n([\s\S]*?)\r?\n```$/i.exec(trimmed);
    const input = fenced ? fenced[1].trim() : trimmed;
    const stack: SvgNode[] = [];
    let root: SvgNode | undefined;
    let motion: { moving: SvgNode; from: Point; to: Point } | undefined;
    let index = 0;
    let count = 0;
    const element = /<(\/?)([A-Za-z][A-Za-z0-9]*)\b([^<>]*?)(\/?)>/gy;
    while (index < input.length) {
        const whitespace = /^\s*/.exec(input.slice(index));
        index += whitespace?.[0].length ?? 0;
        if (index === input.length) break;

        element.lastIndex = index;
        const match = element.exec(input);
        if (!match) throw new Error('unsupported SVG markup');
        index = element.lastIndex;
        const [, closing, tag, attrs, selfClosing] = match;
        if (closing) {
            if (attrs.trim() || selfClosing || stack.pop()?.tag !== tag) throw new Error('invalid SVG nesting');
            continue;
        }
        if (++count > MAX_NODES || stack.length >= MAX_DEPTH) throw new Error('SVG is too complex');

        const parent = stack.at(-1);
        const node = { tag, attributes: readAttributes(tag, attrs), children: [] } as SvgNode;
        if (tag === 'svg') {
            if (root || parent || selfClosing) throw new Error('invalid SVG root');
            if (node.attributes.has('xmlns') && node.attributes.get('xmlns') !== SVG_NS) {
                throw new Error('invalid SVG namespace');
            }
            const viewBox = readNumbers(node.attributes.get('viewBox') ?? '');
            if (viewBox.length !== 4 || viewBox.join(' ') !== '0 0 320 180') throw new Error('invalid SVG viewBox');
            for (const [key, bounds] of [
                ['width', WIDTH],
                ['height', HEIGHT],
            ] as const) {
                if (node.attributes.has(key) && readNumber(node.attributes.get(key) ?? '') !== bounds) {
                    throw new Error('unexpected SVG dimensions');
                }
            }
            root = node;
        } else if (tag === 'animateTransform') {
            const type = node.attributes.get('type');
            const duration = /^(\d{1,2}(?:\.\d{1,3})?)s$/.exec(node.attributes.get('dur') ?? '');
            if (
                motion ||
                parent?.tag !== 'g' ||
                parent.attributes.has('transform') ||
                stack.length !== 2 ||
                node.attributes.get('attributeName') !== 'transform' ||
                type !== 'translate' ||
                node.attributes.get('repeatCount') !== 'indefinite' ||
                !duration ||
                Number(duration[1]) < 1 ||
                Number(duration[1]) > 12
            ) {
                throw new Error('unsupported SVG animation');
            }
            const from = readPoint(node.attributes.get('from') ?? '');
            const to = readPoint(node.attributes.get('to') ?? '');
            if (to[0] - from[0] < 36 || [...from, ...to].some((value) => Math.abs(value) > WIDTH)) {
                throw new Error('insufficient SVG translation');
            }
            motion = { moving: parent, from, to };
        } else {
            if ((!SHAPES.has(tag) && tag !== 'g') || (parent?.tag !== 'svg' && parent?.tag !== 'g')) {
                throw new Error('unsupported SVG element');
            }
            checkDrawing(node);
            parent.children.push(node);
        }
        if (!selfClosing) stack.push(node);
    }
    if (!root || !motion || stack.length) throw new Error('missing SVG animation');
    return { root, ...motion };
}

function serialize(node: SvgNode, moving: SvgNode, point?: Point): string {
    if (node === moving && !point) return '';
    if (node.tag === 'svg') {
        const children = node.children.map((child) => serialize(child, moving, point)).join('');
        return '<svg xmlns="' + SVG_NS + '" width="320" height="180" viewBox="0 0 320 180">' + children + '</svg>';
    }

    let attributes = Array.from(node.attributes, ([key, value]) => ' ' + key + '="' + value + '"').join('');
    if (node === moving && point) attributes += ' transform="translate(' + point.join(' ') + ')"';
    const children = node.children.map((child) => serialize(child, moving, point)).join('');
    return '<' + node.tag + attributes + '>' + children + '</' + node.tag + '>';
}

async function render(svg: string): Promise<Buffer> {
    return sharp(Buffer.from(svg), { limitInputPixels: PIXELS })
        .timeout({ seconds: 2 })
        .flatten({ background: '#fff' })
        .toColourspace('srgb')
        .removeAlpha()
        .raw()
        .toBuffer();
}

function measureDifference(first: Buffer, second: Buffer): { pixels: number; centerX: number } {
    let pixels = 0;
    let sumX = 0;
    for (let index = 0; index < first.length; index += 3) {
        const delta =
            Math.abs(first[index] - second[index]) +
            Math.abs(first[index + 1] - second[index + 1]) +
            Math.abs(first[index + 2] - second[index + 2]);
        if (delta >= 36) {
            pixels++;
            sumX += (index / 3) % WIDTH;
        }
    }
    return { pixels, centerX: sumX / Math.max(1, pixels) };
}

export async function gradeAnimation(output: string): Promise<{ passed: boolean; reason: string; frames?: string[] }> {
    try {
        const { root, moving, from, to } = readScene(output);
        // Sharp sees only reconstructed static SVGs, never model-supplied markup or SMIL.
        const background = await render(serialize(root, moving));
        const rendered: Buffer[] = [];
        const centers: number[] = [];
        for (const fraction of FRAME_POINTS) {
            const point: Point = [
                Math.round(from[0] + (to[0] - from[0]) * fraction),
                Math.round(from[1] + (to[1] - from[1]) * fraction),
            ];
            const frame = await render(serialize(root, moving, point));
            const { pixels, centerX } = measureDifference(background, frame);
            if (pixels < PIXELS * 0.004 || pixels > PIXELS * 0.5) {
                return { passed: false, reason: '移动主体在取样画面中的面积不符合要求' };
            }
            centers.push(centerX);
            rendered.push(frame);
        }
        if (
            centers[centers.length - 1] - centers[0] < 24 ||
            centers.slice(1).some((center, i) => center - centers[i] < 3)
        ) {
            return { passed: false, reason: '取样画面未检测到连续的可见位移' };
        }
        const frames: string[] = [];
        for (const frame of rendered) {
            const png = await sharp(frame, { raw: { width: WIDTH, height: HEIGHT, channels: 3 } })
                .png({ palette: true })
                .toBuffer();
            frames.push(png.toString('base64'));
        }
        return { passed: true, reason: 'SVG 渲染成功，取样画面存在可见位移', frames };
    } catch {
        return { passed: false, reason: 'SVG 格式、动画或渲染结果不符合要求' };
    }
}
