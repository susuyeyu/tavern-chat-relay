/**
 * 角色卡是一张 PNG：前面是图片，设定写在附带的文字块里。
 * 图片常常好几 MB，太大时只缩小图片，设定一个字不动。
 */
const SIZES = [1536, 1024, 768, 512, 256];
const START = 8;

const typeOf = (chunk) => String.fromCharCode(...chunk.subarray(4, 8));
const isNote = (chunk) => ['tEXt', 'zTXt', 'iTXt'].includes(typeOf(chunk));
const keyOf = (chunk) => String.fromCharCode(...chunk.subarray(8, 8 + chunk.subarray(8, 88).indexOf(0)));
const sizeOf = (chunks) => chunks.reduce((sum, chunk) => sum + chunk.length, 0);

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

async function redraw(image, size) {
    const scale = Math.min(1, size / Math.max(image.width, image.height));
    const canvas = new OffscreenCanvas(Math.max(1, Math.round(image.width * scale)), Math.max(1, Math.round(image.height * scale)));
    const pen = canvas.getContext('2d');
    pen.imageSmoothingQuality = 'high';
    pen.drawImage(image, 0, 0, canvas.width, canvas.height);
    return new Uint8Array(await (await canvas.convertToBlob({ type: 'image/png' })).arrayBuffer());
}

/** 把整张卡压到 limit 字节以内。本来就不大的原样返回；怎么都装不下的返回 null。 */
export async function fitCard(png, limit) {
    if (png.length <= limit) return png;
    let notes = chunksOf(png).filter(isNote);
    // 酒馆把同一份设定按新旧两种格式各写一遍，只留旧格式那份，新旧酒馆都认。
    if (notes.some((note) => keyOf(note) === 'chara')) notes = notes.filter((note) => keyOf(note) !== 'ccv3');
    const room = limit - sizeOf(notes);
    if (room <= 0) return null;
    const image = await createImageBitmap(new Blob([png], { type: 'image/png' }));
    for (const size of SIZES) {
        const small = await redraw(image, size);
        if (small.length > room) continue;
        const chunks = chunksOf(small);
        const end = chunks.pop();
        return new Uint8Array(await new Blob([small.subarray(0, START), ...chunks, ...notes, end]).arrayBuffer());
    }
    return null;
}
