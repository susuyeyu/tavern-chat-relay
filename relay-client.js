/**
 * 跟中转站说话。发出去的正文、名字都已经是密文。
 * 中转站可能不是自己的，所以它的每个回答都先检查再用：限制大小、不跟着跳转、只留认得的字段。
 */
const MAX_REPLY = 1024 * 1024;
const MAX_BODY = 32 * 1024 * 1024;

export class RelayError extends Error {
    constructor(code, status = 0) {
        super(code);
        this.code = code;
        this.status = status;
    }
}

const isLocal = (host) => ['localhost', '127.0.0.1', '[::1]'].includes(host);

/** 只收 https；本机调试地址例外。返回整理好的地址，不合格返回 null。 */
export function readRelayAddress(input) {
    try {
        const url = new URL(String(input ?? '').trim());
        if (url.protocol !== 'https:' && !(isLocal(url.hostname) && url.protocol === 'http:')) return null;
        if (url.username || url.password || url.search || url.hash) return null;
        return (url.origin + url.pathname).replace(/\/+$/, '');
    } catch {
        return null;
    }
}

/**
 * 真正发请求的一小段。它会被整段搬进下面那个隔离的框里运行，所以只能用参数里的东西。
 * 对方回得再多也只收到 limit 为止。
 */
async function carry({ url, headers, body, limit, wait }) {
    try {
        const answer = await fetch(url, {
            method: 'POST', headers, body, cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error', signal: AbortSignal.timeout(wait),
        });
        let total = 0;
        const counted = answer.body?.pipeThrough(new TransformStream({
            transform(chunk, out) {
                total += chunk.byteLength;
                if (total > limit) out.error(new Error('too_large'));
                else out.enqueue(chunk);
            },
        }));
        return { status: answer.status, body: await new Response(counted).arrayBuffer() };
    } catch (error) {
        return { failed: error?.message === 'too_large' ? 'server_error' : 'offline' };
    }
}

/**
 * 浏览器会在跨站请求里自动写上「来源」，也就是酒馆开在哪个网址，插件自己删不掉。
 * 从一个没有身份的空白框里发，来源就是 null。
 */
class Room {
    waiting = new Map();
    last = 0;

    /** 返回通往框里的口子；这个浏览器不让用时是 null。 */
    async door() {
        if (this.frame?.isConnected) return this.port;
        if (!globalThis.document?.body) return null;
        const frame = document.createElement('iframe');
        frame.hidden = true;
        frame.sandbox.add('allow-scripts');
        frame.srcdoc = `<script>${carry}
            onmessage = ({ ports: [port] }) => {
                port.onmessage = async ({ data }) => {
                    const done = await carry(data.job);
                    port.postMessage({ id: data.id, done }, done.body ? [done.body] : []);
                };
                port.postMessage({ ready: true });
            };<\/script>`;
        const { port1, port2 } = new MessageChannel();
        this.frame = frame;
        this.port = new Promise((ready) => {
            port1.onmessage = ({ data }) => {
                if (data.ready) return ready(port1);
                this.waiting.get(data.id)?.(data.done);
                this.waiting.delete(data.id);
            };
            setTimeout(ready, 5000, null);
        });
        frame.onload = () => frame.contentWindow.postMessage('', '*', [port2]);
        document.body.append(frame);
        return this.port;
    }

    async send(job) {
        // 中转站就在这台电脑上：没什么要瞒的，而且浏览器不让没有身份的页面连本机。
        if (isLocal(new URL(job.url).hostname)) return carry(job);
        const port = await this.door();
        if (!port) {
            // 酒馆开在本机时，说了来源也不暴露什么；开在别处的宁可不连。
            const here = globalThis.location;
            const harmless = !here || here.protocol === 'tauri:' || here.hostname === 'tauri.localhost' || isLocal(here.hostname);
            return harmless ? carry(job) : { failed: 'no_room' };
        }
        const id = ++this.last;
        return new Promise((done) => {
            this.waiting.set(id, done);
            port.postMessage({ id, job });
            // 框被别的东西删掉时不会有回音。
            setTimeout(() => { if (this.waiting.delete(id)) done({ failed: 'offline' }); }, job.wait + 5000);
        });
    }
}
const room = new Room();

const number = (value) => (Number.isFinite(value) ? value : 0);
const isId = (value) => typeof value === 'string' && /^[0-9a-f]{32}$/.test(value);
const isItem = (value) => typeof value === 'string' && /^[0-9a-f]{40}$/.test(value);

export function readState(raw) {
    if (raw?.pending === true) return { pending: true };
    if (!Array.isArray(raw?.devices) || !Array.isArray(raw.requests) || !Array.isArray(raw.chats)) throw new RelayError('server_error');
    const device = ({ id, label, joined }) => ({ id, label: String(label), joined: number(joined) });
    return {
        pending: false,
        now: number(raw.now) || Date.now(),
        open: number(raw.open),
        maxBytes: Math.min(number(raw.max_bytes), MAX_BODY),
        uploadsLeft: number(raw.uploads_left),
        devices: raw.devices.slice(0, 32).filter((one) => isId(one?.id)).map(device),
        requests: raw.requests.slice(0, 16).filter((one) => isId(one?.id)).map(device),
        chats: raw.chats.slice(0, 200).filter((chat) => isItem(chat?.item) && isId(chat.rev)).map((chat) => ({
            item: chat.item, rev: chat.rev, sender: String(chat.sender), meta: String(chat.meta),
            at: number(chat.at), done: chat.done === true, held: chat.held === true,
        })),
    };
}

export class Relay {
    /** secret 是这台设备自己的秘密，跟配对码无关。 */
    constructor(address, keys, secret) {
        this.root = `${address}/v1/s/${keys.space}`;
        this.token = keys.token;
        this.secret = secret;
    }

    /**
     * 要做什么、口令、设备都写在正文的第一行，后面才是内容。
     * 不能放进请求头：有自定义请求头时，浏览器每次都要先多问一声能不能发，慢一倍，也多用一倍的免费次数。
     */
    async call(method, path, { info = {}, content, limit = MAX_REPLY } = {}) {
        const head = JSON.stringify({ method, token: this.token, device: this.secret, ...info });
        const body = new Uint8Array(await new Blob([`${head}\n`, content ?? '']).arrayBuffer());
        // 语言也不用告诉它。
        const answer = await room.send({ url: this.root + path, body, limit, wait: 120_000, headers: { 'Accept-Language': '*' } });
        if (answer.failed) throw new RelayError(answer.failed);
        if (answer.status >= 200 && answer.status < 300) return new Uint8Array(answer.body);
        let code;
        try {
            code = this.json(new Uint8Array(answer.body))?.error;
        } catch { /* 不是中转站自己的回答 */ }
        throw new RelayError(typeof code === 'string' ? code : 'server_error', answer.status);
    }

    json(bytes) {
        try {
            return JSON.parse(new TextDecoder().decode(bytes));
        } catch {
            throw new RelayError('server_error');
        }
    }

    async join(label, create) {
        return readState(this.json(await this.call('POST', create ? '/create' : '/join', { content: JSON.stringify({ label }) })));
    }

    async state() {
        return readState(this.json(await this.call('GET', '/state')));
    }

    async put(item, rev, at, meta, body) {
        await this.call('PUT', `/chats/${item}`, { info: { rev, at, meta }, content: body });
    }

    get = (item, rev) => this.call('GET', `/chats/${item}/${rev}`, { limit: MAX_BODY });
    got = (item, rev) => this.call('POST', `/chats/${item}/${rev}/got`);
    open = () => this.call('POST', '/open');
    close = () => this.call('DELETE', '/open');
    approve = (device) => this.call('POST', `/devices/${device}/approve`);
    removeDevice = (device) => this.call('DELETE', `/devices/${device}`);
    erase = () => this.call('DELETE', '');
}
