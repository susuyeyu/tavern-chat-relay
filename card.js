/**
 * 角色卡是一张 PNG：前面是图片，设定写在附带的文字块里。
 * 设定存进 PNG 时会变大很多，酒馆还按新旧两种格式各写一遍，所以拆开传，到那边再合上。
 */
import { fromBase64, toBase64 } from './core.js';

/** 图片太大时，从大到小挨个试。 */
const SIZES = [1536, 1024, 768, 512, 256];
const START = 8;

const latin = new TextDecoder('latin1');
const typeOf = (chunk) => latin.decode(chunk.subarray(4, 8));
const isCard = (chunk) => typeOf(chunk) === 'tEXt' && ['chara\0', 'ccv3\0'].some((key) => latin.decode(chunk.subarray(8, 8 + key.length)) === key);
const glue = async (parts) => new Uint8Array(await new Blob(parts).arrayBuffer());

/** PNG 是一块一块的：4 字节长度、4 字节类型、内容、4 字节校验。 */
export function chunksOf(png) {
    const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
    const chunks = [];
    for (let at = START; at + 12 <= png.length;) {
        const end = at + 12 + view.getUint32(at);
        if (end > png.length) break;
        chunks.push(png.subarray(at, end));
        at = end;
    }
    return chunks;
}

const TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
    for (let i = 0; i < 8; i++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
    return n;
});

function textChunk(text) {
    const body = new TextEncoder().encode(`tEXtchara\0${text}`);
    const chunk = new Uint8Array(body.length + 8);
    const view = new DataView(chunk.buffer);
    let check = 0xffffffff;
    for (const byte of body) check = TABLE[(check ^ byte) & 255] ^ (check >>> 8);
    view.setUint32(0, body.length - 4);
    chunk.set(body, 4);
    view.setUint32(chunk.length - 4, ~check >>> 0);
    return chunk;
}

/** 拆成图片和设定。认不出设定的，整张当图片，没有 note。 */
export async function takeApart(png) {
    const chunks = chunksOf(png);
    // 两种格式的内容是同一份，旧格式的所有酒馆都认。
    const cards = chunks.filter(isCard).map((chunk) => latin.decode(chunk.subarray(8, chunk.length - 4)));
    const text = cards.find((card) => card.startsWith('chara')) ?? cards[0];
    if (!text) return { image: png };
    try {
        const note = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(fromBase64(text.slice(text.indexOf('\0') + 1)));
        return isNote(note) ? { image: await glue([png.subarray(0, START), ...chunks.filter((chunk) => !isCard(chunk))]), note } : { image: png };
    } catch {
        return { image: png };
    }
}

/** 合回一张完整的卡。 */
export async function putTogether(image, note) {
    const chunks = chunksOf(image);
    const end = chunks.pop();
    return glue([image.subarray(0, START), ...chunks, textChunk(toBase64(new TextEncoder().encode(note))), end]);
}

/** 是一份角色设定。 */
export function isNote(note) {
    try {
        const card = JSON.parse(note);
        return typeof (card.data?.name ?? card.name) === 'string';
    } catch {
        return false;
    }
}

/** 把图片压到 limit 字节以内。本来就不大的原样返回；怎么都装不下的返回 null。 */
export async function fitImage(png, limit) {
    if (png.length <= limit) return png;
    const image = await createImageBitmap(new Blob([png], { type: 'image/png' }));
    for (const size of SIZES) {
        const scale = Math.min(1, size / Math.max(image.width, image.height));
        const canvas = new OffscreenCanvas(Math.max(1, Math.round(image.width * scale)), Math.max(1, Math.round(image.height * scale)));
        const pen = canvas.getContext('2d');
        pen.imageSmoothingQuality = 'high';
        pen.drawImage(image, 0, 0, canvas.width, canvas.height);
        const small = await glue([await canvas.convertToBlob({ type: 'image/png' })]);
        if (small.length <= limit) return small;
    }
    return null;
}
