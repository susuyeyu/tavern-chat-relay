/**
 * 不碰界面的部分：配对码、加密、打包、比较两份聊天。
 * 所有加密都用浏览器自带的 WebCrypto，没有自己发明的算法。
 */

const LETTERS = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const CODE_LENGTH = 16;
const ROUNDS = 600_000;
const PAD = 16 * 1024;
const FORMAT = 1;
/** 解压后最多这么大。很小的一份数据能展开成几个 G，不设上限会撑爆手机浏览器。 */
const MAX_CHAT = 64 * 1024 * 1024;
const MAX_NOTE = 64 * 1024;

const trouble = (code) => Object.assign(new Error(code), { code });

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export const hex = (bytes) => [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('');
export const randomId = () => hex(crypto.getRandomValues(new Uint8Array(16)));

export function toBase64(bytes) {
    let text = '';
    for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(text);
}

export function fromBase64(text) {
    const raw = atob(text);
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
    return bytes;
}

// ---- 配对码 ----

const checkLetter = (values) => LETTERS[values.reduce((sum, value, i) => sum + value * (2 * i + 1), 0) % 32];

/** 15 位随机字符（75 位随机数）加 1 位校验，写成 ABCD-EFGH-JKMN-PQRS。 */
export function newCode() {
    const values = [...crypto.getRandomValues(new Uint8Array(CODE_LENGTH - 1))].map((b) => b % 32);
    return showCode(values.map((v) => LETTERS[v]).join('') + checkLetter(values));
}

export const showCode = (code) => code.match(/.{1,4}/g).join('-');

/** 整理手输的配对码；输错时返回 null。 */
export function readCode(input) {
    const code = String(input ?? '').toUpperCase().replace(/[\s\-_—–]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
    if (code.length !== CODE_LENGTH) return null;
    const values = [...code].map((letter) => LETTERS.indexOf(letter));
    if (values.includes(-1) || checkLetter(values.slice(0, -1)) !== code.at(-1)) return null;
    return showCode(code);
}

// ---- 钥匙 ----

/**
 * 从配对码算出全部钥匙。中转站只会见到 space 和 token，
 * 它们是单向算出来的，倒推不出配对码，也推不出 content / names。
 */
export async function deriveKeys(code) {
    const base = await crypto.subtle.importKey('raw', encoder.encode(code.replaceAll('-', '')), 'PBKDF2', false, ['deriveBits']);
    const root = await crypto.subtle.deriveBits(
        { name: 'PBKDF2', hash: 'SHA-256', salt: encoder.encode('tavern-chat-relay/v1'), iterations: ROUNDS }, base, 256);
    const hkdf = await crypto.subtle.importKey('raw', root, 'HKDF', false, ['deriveBits', 'deriveKey']);
    const use = (info) => ({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32), info: encoder.encode(info) });
    return {
        space: hex(await crypto.subtle.deriveBits(use('space'), hkdf, 128)),
        token: hex(await crypto.subtle.deriveBits(use('token'), hkdf, 256)),
        content: await crypto.subtle.deriveKey(use('content'), hkdf, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']),
        names: await crypto.subtle.deriveKey(use('names'), hkdf, { name: 'HMAC', hash: 'SHA-256', length: 256 }, false, ['sign']),
    };
}

/** 设备对外的编号是它秘密的指纹。 */
export const deviceId = async (secret) => hex(await crypto.subtle.digest('SHA-256', encoder.encode(secret))).slice(0, 32);

/** 新设备加入时，要在已配对的设备上照着输入的六位数字。 */
export const digitsOf = (id) => String(parseInt(id.slice(0, 12), 16) % 1_000_000).padStart(6, '0');

/** 中转站上代表「某角色的某个聊天」的编号；没有钥匙的人看不出是谁。 */
export async function itemId(keys, avatar, file) {
    return hex(await crypto.subtle.sign('HMAC', keys.names, encoder.encode(JSON.stringify([avatar, file])))).slice(0, 40);
}

// ---- 加密 ----

/** label 写明这段密文是什么、属于谁；被人调换位置就解不开。 */
export async function seal(keys, label, bytes) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const body = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: encoder.encode(label) }, keys.content, bytes);
    const out = new Uint8Array(1 + iv.length + body.byteLength);
    out[0] = FORMAT;
    out.set(iv, 1);
    out.set(new Uint8Array(body), 1 + iv.length);
    return out;
}

export async function open(keys, label, bytes) {
    if (bytes[0] !== FORMAT) throw trouble('damaged');
    return new Uint8Array(await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: bytes.subarray(1, 13), additionalData: encoder.encode(label) }, keys.content, bytes.subarray(13)));
}

/** 把一个流读完；超过上限立刻停手。 */
async function readStream(stream, limit) {
    const reader = stream.getReader();
    const chunks = [];
    let total = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > limit) {
            reader.cancel().catch(() => {});
            throw trouble('too_large');
        }
        chunks.push(value);
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        out.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return out;
}

const pipe = (bytes, stream, limit) => readStream(new Blob([bytes]).stream().pipeThrough(stream), limit);

/** 压缩并补齐到整块大小，让人没法从长度细看聊天多了几个字。 */
async function pack(value, block, limit) {
    let body = encoder.encode(JSON.stringify(value));
    if (body.length > limit) throw trouble('too_large');
    const zipped = typeof CompressionStream === 'function';
    if (zipped) body = await pipe(body, new CompressionStream('gzip'), Infinity);
    const out = new Uint8Array(Math.ceil((body.length + 5) / block) * block);
    out[0] = zipped ? 1 : 0;
    new DataView(out.buffer).setUint32(1, body.length);
    out.set(body, 5);
    return out;
}

async function unpack(bytes, limit) {
    const length = new DataView(bytes.buffer, bytes.byteOffset).getUint32(1);
    let body = bytes.subarray(5, 5 + length);
    if (bytes[0] === 1) body = await pipe(body, new DecompressionStream('gzip'), limit);
    return JSON.parse(decoder.decode(body));
}

export const sealChat = async (keys, item, rev, value) => seal(keys, `chat|${item}|${rev}`, await pack(value, PAD, MAX_CHAT));
export const openChat = async (keys, item, rev, bytes) => unpack(await open(keys, `chat|${item}|${rev}`, bytes), MAX_CHAT);
export const sealNote = async (keys, label, value) => toBase64(await seal(keys, label, await pack(value, 256, MAX_NOTE)));
export const openNote = async (keys, label, text) => unpack(await open(keys, label, fromBase64(text)), MAX_NOTE);

// ---- 检查别的设备传来的东西 ----
// 能解密只说明对方有配对码，不说明内容没问题：那台设备可能中了毒，也可能只是坏了。

export const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const absentOr = (value, test) => value === undefined || value === null || test(value);

/** 每一行都是酒馆能正常打开的样子。有一处不对就整份不要，免得把好好的聊天盖坏。 */
export const isChat = (chat) => Array.isArray(chat) && chat.length > 0 && chat.length <= 200_000 && chat.every((line) => isObject(line)
    && absentOr(line.chat_metadata, isObject) && absentOr(line.extra, isObject) && absentOr(line.extra?.reasoning, (text) => typeof text === 'string')
    && (!('mes' in line) || (typeof line.mes === 'string'
        && absentOr(line.name, (name) => typeof name === 'string')
        && absentOr(line.swipes, (swipes) => Array.isArray(swipes) && swipes.every((swipe) => absentOr(swipe, (text) => typeof text === 'string')))
        && absentOr(line.swipe_info, Array.isArray))));

/** 能当文件名：没有路径符号，不是系统保留的名字，也不会被截短成别的文件。 */
export const isFileName = (text) => typeof text === 'string' && text.length > 0 && encoder.encode(text).length <= 240
    && !/[\\/:*?"<>|\p{Cc}]/u.test(text) && !/^\.|[. ]$/.test(text) && !/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(text);

/** 角色文件名、聊天名、角色名都像样。 */
export const isNamed = (value) => isObject(value) && isFileName(value.avatar) && /\.png$/i.test(value.avatar)
    && isFileName(value.file) && typeof value.name === 'string' && value.name.length > 0 && value.name.length <= 300;

export const isDigest = (value) => typeof value === 'string' && /^[0-9a-f]{40}$/.test(value);

/** 拿来显示的文字：去掉看不见的和会颠倒顺序的字符，过长的截断。 */
export function plain(text, max) {
    const letters = [...String(text ?? '').replace(/[\p{C}\p{Zl}\p{Zp}]/gu, '').replace(/\s+/g, ' ').trim()];
    return letters.length > max ? `${letters.slice(0, max).join('')}…` : letters.join('');
}

// ---- 比较 ----

/** 键的顺序不影响结果，两种酒馆存盘的写法不同也能认出是同一份。 */
export function canonical(value) {
    if (Array.isArray(value)) return `[${value.map((v) => canonical(v ?? null)).join(',')}]`;
    if (value && typeof value === 'object') {
        return `{${Object.keys(value).filter((k) => value[k] !== undefined).sort()
            .map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
    }
    return JSON.stringify(value);
}

export const messagesOf = (chat) => (Array.isArray(chat) ? chat.filter((line) => line && typeof line === 'object' && 'mes' in line) : []);

/** 一条消息里人能看到、能改的：谁说的、说了什么、有没有隐藏、思维链。酒馆自己补的附加字段不算。 */
export const shape = (message) => [message.name ?? '', Boolean(message.is_user), Boolean(message.is_system), message.mes ?? '', message.extra?.reasoning || ''];
const spares = (message) => (message.swipes?.length > 1 ? message.swipes : null);
const spoken = (chat) => canonical(messagesOf(chat).map((message) => [...shape(message), spares(message)]));

export const digest = async (chat) => hex(await crypto.subtle.digest('SHA-256', encoder.encode(spoken(chat)))).slice(0, 40);

/** whole 里有 part 的每一句，备选回复也一个不少。 */
const covers = (whole, part) => part.length <= whole.length && part.every((message, i) => JSON.stringify(shape(message)) === JSON.stringify(shape(whole[i]))
    && (spares(message) ?? []).every((swipe) => whole[i].swipes?.includes(swipe)));

/**
 * 收到的聊天和本机的怎么合：
 *   same 一样；take 用收到的；keep 本机更新，不动；both 两边各聊各的，两份都留。
 *
 * ourPast / theirPast 是两份各自经历过的版本（指纹）。theirPast 加密在内容里，
 * 所以中转站拿旧的一份冒充新的、或者谎报「已送达」，都骗不了这里：
 * 只有对方确实在本机这一版上接着聊，才会直接换掉本机的。
 */
export async function compare(local, remote, ourPast = [], theirPast = []) {
    const ours = messagesOf(local);
    const theirs = messagesOf(remote);
    if (ours.length === 0) return 'take';
    const [localDigest, remoteDigest] = await Promise.all([digest(local), digest(remote)]);
    if (localDigest === remoteDigest) return 'same';
    if (theirPast.includes(localDigest)) return 'take';
    if (ourPast.includes(remoteDigest)) return 'keep';
    if (covers(theirs, ours)) return 'take';
    return covers(ours, theirs) ? 'keep' : 'both';
}

/** 换成收到的那份，本机有几句会不见。 */
export function lostLines(local, remote) {
    const kept = new Map();
    for (const { mes } of messagesOf(remote)) kept.set(mes, (kept.get(mes) ?? 0) + 1);
    let lost = 0;
    for (const { mes } of messagesOf(local)) {
        const left = kept.get(mes) ?? 0;
        if (left) kept.set(mes, left - 1);
        else lost++;
    }
    return lost;
}

/** 同一张角色卡在两台设备上文件名可能不同，用内容认人。 */
export async function cardPrint(character) {
    const data = character?.data ?? character ?? {};
    const text = canonical(['name', 'description', 'personality', 'scenario', 'first_mes'].map((key) => String(data[key] ?? character?.[key] ?? '')));
    return hex(await crypto.subtle.digest('SHA-256', encoder.encode(text))).slice(0, 32);
}
