import 'server-only';
import { createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, rename, rm, statfs, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';

const ENDPOINT = new URL('https://llmroute.club/api/tools/seedance/upload');
const TTL_MS = 60 * 60 * 1000;
const MIB = 1024 * 1024;
const USER_BYTES = 256 * MIB;
const TOTAL_BYTES = 2048 * MIB;
const DISK_RESERVE = 256 * MIB;
const USER_FILES = 128;
const TOTAL_FILES = 2048;

// Private filenames double as a bounded, restart-safe index. Never persist the
// bearer capability, the API key, the original filename or client-supplied paths.
const ENTRY = /^([a-f0-9]{64})\.([a-f0-9]{64})\.(\d{13})\.(\d{1,8})\.((?:image|audio)_[a-z0-9-]+)(\.part)?$/;
const digest = (value: string) => createHash('sha256').update(value).digest('hex');

export function isTemporarySeedanceInput(url: string): boolean {
    try {
        const parsed = new URL(url);
        return parsed.origin === ENDPOINT.origin && parsed.pathname.replace(/\/$/, '') === ENDPOINT.pathname;
    } catch {
        return false;
    }
}

async function privateDirectory() {
    const root = process.env.SEEDANCE_INPUT_DIR || '/tmp/seedance-inputs';
    if (!isAbsolute(root) || root === '/') throw new Error('Invalid input directory');
    await mkdir(root, { recursive: true, mode: 0o700 });
    const info = await lstat(root);
    if (!info.isDirectory() || (info.mode & 0o077) !== 0 || (process.getuid && info.uid !== process.getuid())) {
        throw new Error('Input directory is not private');
    }
    return root;
}

async function inventory(root: string, owner?: string) {
    let deleted = 0;
    let files = 0;
    let bytes = 0;
    let userFiles = 0;
    let userBytes = 0;
    const now = Date.now();
    for (const name of await readdir(root)) {
        const entry = ENTRY.exec(name);
        if (!entry) continue;
        if (Number(entry[3]) <= now) {
            await rm(join(root, name), { force: true });
            deleted++;
            continue;
        }
        files++;
        bytes += Number(entry[4]);
        if (entry[2] === owner) {
            userFiles++;
            userBytes += Number(entry[4]);
        }
    }
    return { deleted, files, bytes, userFiles, userBytes };
}

export async function sweepExpiredSeedanceInputs(): Promise<number> {
    return (await inventory(await privateDirectory())).deleted;
}

export class SeedanceInputCapacityError extends Error {}

// One Portal process owns each private container directory. Serialize quota checks
// with publication so simultaneous multi-image uploads cannot overrun either limit.
let pending = Promise.resolve();
export function storeTemporarySeedanceInput(userId: string, bytes: Buffer, mime: string) {
    const write = pending.then(async () => {
        if (ENDPOINT.protocol !== 'https:' || !/^(image|audio)\/[a-z0-9-]+$/.test(mime)) {
            throw new Error('Invalid input URL or media type');
        }
        const root = await privateDirectory();
        const owner = digest(userId);
        const usage = await inventory(root, owner);
        const disk = await statfs(root);
        if (
            usage.userFiles >= USER_FILES ||
            usage.files >= TOTAL_FILES ||
            usage.userBytes + bytes.length > USER_BYTES ||
            usage.bytes + bytes.length > TOTAL_BYTES ||
            disk.bavail * disk.bsize - bytes.length < DISK_RESERVE
        )
            throw new SeedanceInputCapacityError();

        const token = randomBytes(24).toString('base64url');
        const expires = Date.now() + TTL_MS;
        const name = [digest(token), owner, expires, bytes.length, mime.replace('/', '_')].join('.');
        const target = join(root, name);
        const staging = `${target}.part`;
        try {
            await writeFile(staging, bytes, { mode: 0o600, flag: 'wx' });
            await rename(staging, target);
        } catch (error) {
            await rm(staging, { force: true });
            throw error;
        }
        const url = new URL(ENDPOINT);
        url.searchParams.set('token', token);
        return { url: url.href, expires_at: new Date(expires).toISOString() };
    });
    pending = write.then(
        () => {},
        () => {},
    );
    return write;
}

/** Anonymous readers need the full capability. Submission also checks its owner. */
export async function readSeedanceInput(params: URLSearchParams, head: boolean, userId?: string) {
    const tokens = params.getAll('token');
    if (tokens.length !== 1 || !/^[A-Za-z0-9_-]{32}$/.test(tokens[0])) return null;
    const root = await privateDirectory();
    const prefix = digest(tokens[0]) + '.';
    const name = (await readdir(root)).find((file) => file.startsWith(prefix) && !file.endsWith('.part'));
    if (!name) return null;
    const entry = ENTRY.exec(name);
    if (!entry || Number(entry[3]) <= Date.now() || (userId !== undefined && entry[2] !== digest(userId))) return null;
    const file = await open(join(root, name), constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
        const info = await file.stat();
        if (!info.isFile() || info.size !== Number(entry[4]) || (info.mode & 0o077) !== 0) return null;
        const body = head ? null : await file.readFile();
        if (Number(entry[3]) <= Date.now()) return null;
        return { body, size: info.size, mime: entry[5].replace('_', '/') };
    } finally {
        await file.close();
    }
}

export async function isSeedanceInputUsable(url: string, userId: string): Promise<boolean> {
    if (!userId || !isTemporarySeedanceInput(url)) return false;
    const parsed = new URL(url);
    if (parsed.username || parsed.password) return false;
    return Boolean(await readSeedanceInput(parsed.searchParams, true, userId));
}
