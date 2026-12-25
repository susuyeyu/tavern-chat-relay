/**
 * 聊天接力的中转站（Cloudflare Worker）。
 *
 * 它只保管已经在设备上加密好的数据，手里没有任何钥匙：
 *   - 聊天内容、角色名、聊天名、设备名都是密文；
 *   - 口令只存 SHA-256，不存原文；
 *   - 不写日志，不保存 IP（防刷计数用的是当天有效的随机盐哈希）。
 *
 * 光有配对码进不来：
 *   - 组里的设备打开配对通道后 10 分钟内才能申请；通道关着时，正确的码和乱填的码得到一样的回答；
 *   - 申请之后还要在组里的设备上照着输入新设备的 6 位数字，在那之前什么都拿不到。
 *
 * 每组配对的设备用一个独立的 Durable Object，互相完全隔开。
 * 一个聊天被所有设备取走后立刻删除；没人取的最多留 3 天；最多同时留 4 个。
 *
 * 免费额度是全站共用的，所以每一处能写库的地方都有上限：
 * 乱试的码不会建库，每组每天的写入有数，每个来源和全站每天能新建的组也有数。
 */
import { DurableObject } from 'cloudflare:workers';

const HOUR = 3600_000;
const DAY = 24 * HOUR;

const DEFAULTS = {
    chats: 4,
    chatBytes: 8 * 1024 * 1024,
    /** 一组里还没送达的内容加起来最多这么大。 */
    spaceBytes: 16 * 1024 * 1024,
    metaChars: 4096,
    labelChars: 512,
    devices: 8,
    pending: 3,
    /** 通道开一次，最多收这么多次申请。 */
    asks: 12,
    openMs: 10 * 60_000,
    receipts: 40,
    keepChatMs: 3 * DAY,
    keepReceiptMs: 30 * DAY,
    sleepingDeviceMs: 45 * DAY,
    emptySpaceMs: 90 * DAY,
    /** 一直只有一台设备的组，留着没用。 */
    lonelySpaceMs: 3 * DAY,
    uploadsPerDay: 300,
    /** 添加、允许设备这类操作另算，上传用完了也不耽误。 */
    changesPerDay: 60,
    newSpacesPerDay: 10,
    allNewSpacesPerDay: 500,
    bodyMs: 120_000,
};
const PART = 1024 * 1024;
/** 正文第一行（口令、设备、要做什么）最多这么长，后面跟的设备名也不会超过 LABEL。 */
const HEAD = 8192;
const LABEL = 4096;

/** 自建的人可以用环境变量 LIMITS（一段 JSON）改上面的数。 */
const limitsOf = (env) => ({ ...DEFAULTS, ...JSON.parse(env.LIMITS || '{}') });

const SPACE = /^[0-9a-f]{32}$/;
const ITEM = /^[0-9a-f]{40}$/;
const ID = /^[0-9a-f]{32}$/;
const TOKEN = /^[0-9a-f]{64}$/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

const COMMON = {
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
};

const json = (body, status = 200) => new Response(JSON.stringify(body), {
    status,
    headers: { ...COMMON, 'Content-Type': 'application/json; charset=utf-8' },
});
const fail = (status, error, extra = {}) => json({ error, ...extra }, status);

async function sha256(text) {
    const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return new Uint8Array(bytes);
}

const hex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');

function sameBytes(a, b) {
    if (a.length !== b.length) return false;
    let different = 0;
    for (let i = 0; i < a.length; i++) different |= a[i] ^ b[i];
    return different === 0;
}

/**
 * 正文在最外层收完，再一次交给存数据的地方：
 * 有人故意慢慢传，也占不住别人要用的计费时间。返回正文，或者一个拒绝的回答。
 */
async function readBody(request, limit, ms) {
    // 自报的长度只用来早点拒绝，真正的大小边收边数。
    if (Number(request.headers.get('Content-Length')) > limit) return fail(413, 'too_large');
    if (!request.body) return new Uint8Array(0);
    const reader = request.body.getReader();
    const chunks = [];
    let total = 0;
    let timer;
    const late = new Promise((done) => { timer = setTimeout(done, ms, 'late'); });
    try {
        for (;;) {
            const step = await Promise.race([reader.read(), late]);
            if (step === 'late') return fail(408, 'offline');
            if (step.done) break;
            total += step.value.byteLength;
            if (total > limit) return fail(413, 'too_large');
            chunks.push(step.value);
        }
    } finally {
        clearTimeout(timer);
        reader.cancel().catch(() => {});
    }
    return new Uint8Array(await new Blob(chunks).arrayBuffer());
}

/**
 * 正文的第一行是一段 JSON：{ method, token, device, rev, at, meta }，换行之后才是内容。
 * 不放在请求头里，是因为浏览器遇到自定义的请求头会先多问一声，每次操作就要花掉两次免费额度。
 */
function readHead(whole) {
    const end = whole.subarray(0, HEAD).indexOf(10);
    if (end < 0) return null;
    try {
        const { method, token, device, rev, at, meta } = JSON.parse(new TextDecoder().decode(whole.subarray(0, end)));
        if (!['GET', 'PUT', 'POST', 'DELETE'].includes(method)) return null;
        const headers = new Headers();
        for (const [name, value] of Object.entries({ 'X-Token': token, 'X-Device': device, 'X-Rev': rev, 'X-At': at, 'X-Meta': meta })) {
            if (value !== undefined) headers.set(name, value);
        }
        return { method, token, headers, rest: whole.subarray(end + 1) };
    } catch {
        return null;
    }
}

/** 防刷按来源算。IPv6 一户人家就有一整段地址，所以按段算，再往上一级也算一次。 */
function sourcesOf(ip) {
    const v4 = /^(?:::ffff:)?(\d+\.\d+\.\d+\.\d+)$/i.exec(ip)?.[1];
    if (v4 || !ip.includes(':')) return [v4 ?? ip];
    const [head, tail] = ip.toLowerCase().split('::').map((side) => side.split(':').filter(Boolean));
    const zeros = tail ? Array(Math.max(0, 8 - head.length - tail.length)).fill('0') : [];
    const groups = [...head, ...zeros, ...(tail ?? [])].map((group) => group.replace(/^0+(?=.)/, ''));
    return [groups.slice(0, 4).join(':'), `${groups.slice(0, 3).join(':')}/48`];
}

function readLabel(raw) {
    try {
        return JSON.parse(new TextDecoder().decode(raw))?.label;
    } catch {
        return null;
    }
}

const validText = (value, limit) => typeof value === 'string' && value.length > 0 && value.length <= limit && BASE64.test(value);

export default {
    async fetch(request, env) {
        const path = new URL(request.url).pathname.split('/').filter(Boolean);
        if (path.length === 0 || (path.length === 1 && path[0] === 'v1')) {
            return json({ service: 'tavern-chat-relay', version: 1 });
        }
        if (request.method !== 'POST' || path[0] !== 'v1' || path[1] !== 's' || !SPACE.test(path[2] ?? '')) return fail(404, 'not_found');

        try {
            const limits = limitsOf(env);
            const most = path.length === 5 && path[3] === 'chats' ? limits.chatBytes : LABEL;
            const whole = await readBody(request, HEAD + most, limits.bodyMs);
            if (whole instanceof Response) return whole;
            // 只转交需要的东西；来访者的 IP 和浏览器信息不会到达存数据的地方。
            const head = readHead(whole);
            if (!head) return fail(400, 'bad_request');
            const { method, token, headers, rest } = head;
            if (!TOKEN.test(token)) return fail(401, 'bad_token');
            if (rest.length > most) return fail(413, 'too_large');
            const body = method === 'PUT' || method === 'POST' ? rest : undefined;
            const space = env.SPACES.get(env.SPACES.idFromName(path[2]));
            if (method === 'POST' && path.length === 4 && path[3] === 'create' && !(await space.exists())) {
                const allowed = await env.GATE.get(env.GATE.idFromName('gate'))
                    .allow(request.headers.get('CF-Connecting-IP') ?? 'unknown');
                headers.set('X-May-Create', allowed ? '1' : '0');
            }
            const inner = `https://space/${path.slice(3).join('/')}`;
            const answer = await space.fetch(new Request(inner, { method, headers, body }));
            // 同样先取完再慢慢发给对方。
            return new Response(await answer.arrayBuffer(), answer);
        } catch {
            return fail(503, 'busy');
        }
    },
};

/** 限制每个来源、以及全站，一天能新建多少组配对。只在当天有效，次日清空。 */
export class Gate extends DurableObject {
    constructor(ctx, env) {
        super(ctx, env);
        this.limits = limitsOf(env);
        ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS seen (who TEXT PRIMARY KEY, times INTEGER NOT NULL)');
        ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS today (day INTEGER PRIMARY KEY, salt TEXT NOT NULL, total INTEGER NOT NULL)');
    }

    async allow(ip) {
        const sql = this.ctx.storage.sql;
        const day = Math.floor(Date.now() / DAY);
        let salt = sql.exec('SELECT salt FROM today WHERE day = ?', day).toArray()[0]?.salt;
        if (!salt) {
            salt = hex(crypto.getRandomValues(new Uint8Array(16)));
            sql.exec('DELETE FROM today');
            sql.exec('DELETE FROM seen');
            sql.exec('INSERT INTO today VALUES (?, ?, 0)', day, salt);
        }
        const sources = await Promise.all(sourcesOf(ip).map(async (source) => hex(await sha256(`${salt}|${source}`))));
        // 从这里到写完都不等待，同时来的请求钻不了空子。
        if (sql.exec('SELECT total FROM today').one().total >= this.limits.allNewSpacesPerDay) return false;
        const used = (who) => sql.exec('SELECT times FROM seen WHERE who = ?', who).toArray()[0]?.times ?? 0;
        if (sources.some((who, i) => used(who) >= this.limits.newSpacesPerDay * (i ? 3 : 1))) return false;
        for (const who of sources) sql.exec('INSERT INTO seen VALUES (?, 1) ON CONFLICT (who) DO UPDATE SET times = times + 1', who);
        sql.exec('UPDATE today SET total = total + 1');
        return true;
    }
}

/** 一组互相配对的设备。 */
export class Space extends DurableObject {
    constructor(ctx, env) {
        super(ctx, env);
        this.limits = limitsOf(env);
        this.sql = ctx.storage.sql;
        // 只看不写：乱试的码到这里为止，不会留下任何东西。
        this.ready = this.rows("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'lock'").length > 0;
    }

    /** 免费额度按写入的行数算，WITHOUT ROWID 让每条少写一份索引。 */
    createTables() {
        this.sql.exec('CREATE TABLE lock (one INTEGER PRIMARY KEY CHECK (one = 1), token BLOB NOT NULL, open INTEGER NOT NULL, asks INTEGER NOT NULL, day INTEGER NOT NULL, uploads INTEGER NOT NULL, changes INTEGER NOT NULL)');
        this.sql.exec('CREATE TABLE devices (id TEXT PRIMARY KEY, label TEXT NOT NULL, joined INTEGER NOT NULL, seen INTEGER NOT NULL, approved INTEGER NOT NULL) WITHOUT ROWID');
        this.sql.exec(`CREATE TABLE chats (
            item TEXT PRIMARY KEY, rev TEXT NOT NULL, sender TEXT NOT NULL, meta TEXT NOT NULL,
            size INTEGER NOT NULL, at INTEGER NOT NULL, stored INTEGER NOT NULL, done INTEGER NOT NULL) WITHOUT ROWID`);
        this.sql.exec('CREATE TABLE parts (item TEXT NOT NULL, n INTEGER NOT NULL, body BLOB NOT NULL, PRIMARY KEY (item, n))');
        this.sql.exec('CREATE TABLE holders (item TEXT NOT NULL, device TEXT NOT NULL, PRIMARY KEY (item, device)) WITHOUT ROWID');
    }

    rows(query, ...values) {
        return this.sql.exec(query, ...values).toArray();
    }

    async exists() {
        return this.ready;
    }

    async fetch(request) {
        const path = new URL(request.url).pathname.split('/').filter(Boolean);
        const method = request.method;
        const token = await sha256(request.headers.get('X-Token') ?? '');
        // 设备拿自己的秘密来，对外的编号是它的指纹；同组的人知道编号也冒充不了。
        const secret = request.headers.get('X-Device') ?? '';
        if (!ID.test(secret)) return fail(400, 'bad_request');
        const device = hex(await sha256(secret)).slice(0, 32);
        // 要等的都在这里等完；从核对身份到写入一气呵成，中途被移除的设备插不进来。
        const body = await request.arrayBuffer();

        if (method === 'POST' && path.length === 1 && (path[0] === 'create' || path[0] === 'join')) {
            const label = readLabel(body);
            if (!validText(label, this.limits.labelChars)) return fail(400, 'bad_request');
            if (path[0] === 'join') return this.join(token, device, label);
            return this.create(token, device, label, request.headers.get('X-May-Create') === '1');
        }
        // 码不存在、口令不对、不是组里的设备，都是同一个回答，不透露是哪一种。
        if (!this.ready) return fail(404, 'no_space');
        this.closeIfDue();
        const known = this.unlocks(token) && this.rows('SELECT approved FROM devices WHERE id = ?', device)[0];
        if (!known) return fail(404, 'no_space');
        const asking = method === 'GET' && path[0] === 'state' && path.length === 1;
        const target = path[0] === 'devices' && ID.test(path[1] ?? '') ? path[1] : null;
        if (!known.approved) {
            if (asking) return json({ pending: true, now: Date.now() });
            if (method === 'DELETE' && target === device && path.length === 2) return this.removeDevice(device);
            return fail(403, 'pending');
        }

        this.touch(device);
        if (asking) return json(this.state(device));
        if (method === 'DELETE' && path.length === 0) return this.erase();
        if (method === 'DELETE' && target && path.length === 2) return this.removeDevice(target);
        if (path[0] === 'open' && path.length === 1) {
            if (method === 'POST') return this.spend('changes') ?? this.setOpen(Date.now() + this.limits.openMs);
            if (method === 'DELETE') return this.setOpen(0);
        }
        if (method === 'POST' && target && path[2] === 'approve' && path.length === 3) return this.approve(target);
        if (path[0] === 'chats' && ITEM.test(path[1] ?? '')) {
            if (method === 'PUT' && path.length === 2) return this.put(request.headers, new Uint8Array(body), path[1], device);
            if (ID.test(path[2] ?? '')) {
                if (method === 'GET' && path.length === 3) return this.get(path[1], path[2]);
                if (method === 'POST' && path[3] === 'got' && path.length === 4) return this.got(path[1], path[2], device);
            }
        }
        return fail(404, 'not_found');
    }

    /** 新建一组。第一台不用谁允许，通道也顺便打开。 */
    async create(token, device, label, allowed) {
        if (this.ready) return fail(404, 'no_space');
        if (!allowed) return fail(429, 'too_many_spaces');
        const now = Date.now();
        this.ctx.storage.transactionSync(() => {
            this.createTables();
            this.sql.exec('INSERT INTO lock VALUES (1, ?, ?, 0, 0, 0, 0)', token, now + this.limits.openMs);
            this.sql.exec('INSERT INTO devices VALUES (?, ?, ?, ?, 1)', device, label, now, now);
        });
        this.ready = true;
        await this.wakeLater();
        return json(this.state(device));
    }

    /** 申请加入；已经在组里的设备也用它来改名。 */
    join(token, device, label) {
        if (!this.ready) return fail(404, 'no_space');
        this.closeIfDue();
        if (!this.unlocks(token)) return fail(404, 'no_space');
        const now = Date.now();
        const known = this.rows('SELECT approved FROM devices WHERE id = ?', device)[0];
        if (known?.approved) {
            const refused = this.spend('changes');
            if (refused) return refused;
            this.sql.exec('UPDATE devices SET label = ?, seen = ? WHERE id = ?', label, now, device);
            return json(this.state(device));
        }
        const { open, asks } = this.rows('SELECT open, asks FROM lock')[0];
        if (open <= now) return fail(404, 'no_space');
        if (!known) {
            this.dropSleepingDevices(now);
            const count = (approved) => this.rows('SELECT COUNT(*) AS n FROM devices WHERE approved = ?', approved)[0].n;
            if (count(1) >= this.limits.devices) return fail(409, 'too_many_devices');
            if (count(0) >= this.limits.pending || asks >= this.limits.asks) return fail(429, 'too_many_requests');
            this.sql.exec('UPDATE lock SET asks = asks + 1');
            this.sql.exec('INSERT INTO devices VALUES (?, ?, ?, ?, 0)', device, label, now, now);
        }
        return json({ pending: true, now });
    }

    approve(device) {
        const row = this.rows('SELECT approved FROM devices WHERE id = ?', device)[0];
        if (!row) return fail(404, 'request_gone');
        if (row.approved) return json({ ok: true });
        if (this.rows('SELECT COUNT(*) AS n FROM devices WHERE approved = 1')[0].n >= this.limits.devices) return fail(409, 'too_many_devices');
        const refused = this.spend('changes');
        if (refused) return refused;
        const now = Date.now();
        this.sql.exec('UPDATE devices SET approved = 1, joined = ?, seen = ? WHERE id = ?', now, now, device);
        // 连上一台就关门，要加下一台得重新打开。
        return this.setOpen(0);
    }

    /** 打开或关上配对通道。关上时，还没被允许的申请一起作废；已经连上的不受影响。 */
    setOpen(until) {
        this.sql.exec('UPDATE lock SET open = ?, asks = 0', until);
        if (!until) this.sql.exec('DELETE FROM devices WHERE approved = 0');
        return json({ ok: true, now: Date.now(), open: until });
    }

    closeIfDue() {
        if (this.rows('SELECT 1 FROM lock WHERE open > 0 AND open <= ?', Date.now()).length) this.setOpen(0);
    }

    unlocks(token) {
        const lock = this.rows('SELECT token FROM lock')[0];
        return Boolean(lock) && sameBytes(new Uint8Array(lock.token), token);
    }

    /** 今天已经写了多少次。 */
    used() {
        const { day, uploads, changes } = this.rows('SELECT day, uploads, changes FROM lock')[0];
        return day === Math.floor(Date.now() / DAY) ? { uploads, changes } : { uploads: 0, changes: 0 };
    }

    /** 记一次写入；今天的次数用完时返回拒绝的回答。kind 是 uploads 或 changes。 */
    spend(kind) {
        const today = Math.floor(Date.now() / DAY);
        const used = this.used();
        if (used[kind] >= this.limits[`${kind}PerDay`]) return fail(429, 'slow_down');
        used[kind]++;
        this.sql.exec('UPDATE lock SET day = ?, uploads = ?, changes = ?', today, used.uploads, used.changes);
        return null;
    }

    /** 记下设备来过；为了少写库，六小时内只记一次。 */
    touch(device) {
        const row = this.rows('SELECT seen FROM devices WHERE id = ? AND approved = 1', device)[0];
        const now = Date.now();
        if (row && now - row.seen > 6 * HOUR) this.sql.exec('UPDATE devices SET seen = ? WHERE id = ?', now, device);
    }

    state(device) {
        this.expire(Date.now());
        const held = new Set(this.rows('SELECT item FROM holders WHERE device = ?', device).map((row) => row.item));
        return {
            now: Date.now(),
            open: this.rows('SELECT open FROM lock')[0].open,
            keep: this.limits.chats,
            max_bytes: this.limits.chatBytes,
            uploads_left: Math.max(0, this.limits.uploadsPerDay - this.used().uploads),
            devices: this.rows('SELECT id, label, joined, seen FROM devices WHERE approved = 1 ORDER BY joined, id'),
            requests: this.rows('SELECT id, label FROM devices WHERE approved = 0 ORDER BY joined, id'),
            chats: this.rows('SELECT item, rev, sender, meta, size, at, done FROM chats ORDER BY at DESC')
                .map((row) => ({ ...row, done: row.done === 1, held: held.has(row.item) })),
        };
    }

    async put(headers, body, item, device) {
        const rev = headers.get('X-Rev') ?? '';
        const meta = headers.get('X-Meta') ?? '';
        const said = Number(headers.get('X-At'));
        const now = Date.now();
        if (!ID.test(rev) || !validText(meta, this.limits.metaChars) || !Number.isSafeInteger(said) || said <= 0 || body.length === 0) {
            return fail(400, 'bad_request');
        }
        // 不许把时间写到将来，不然别人的新聊天永远挤不进来。
        const at = Math.min(said, now);
        // 没有别的设备来取，就没有理由存。
        if (this.rows('SELECT COUNT(*) AS n FROM devices WHERE approved = 1')[0].n < 2) return fail(409, 'alone');

        this.expire(now);
        const current = this.rows('SELECT rev, done FROM chats WHERE item = ?', item)[0];
        if (current && current.rev === rev) return json({ ok: true });
        // 别的设备刚传了更新的一份，而这台还没取：先取再传，免得把它盖掉。
        if (current && !current.done && !this.holds(item, device)) return fail(409, 'newer_waiting', { rev: current.rev });
        // 个数或总大小放不下时，挤掉比它旧的；都比它新就让它等。
        const waiting = this.rows('SELECT item, at, size FROM chats WHERE done = 0 AND item <> ? ORDER BY at', item);
        const dropped = [];
        let bytes = waiting.reduce((sum, chat) => sum + chat.size, body.length);
        while (waiting.length && (waiting.length >= this.limits.chats || bytes > this.limits.spaceBytes)) {
            const oldest = waiting.shift();
            if (oldest.at >= at) return fail(409, 'full');
            bytes -= oldest.size;
            dropped.push(oldest.item);
        }
        const refused = this.spend('uploads');
        if (refused) return refused;

        this.ctx.storage.transactionSync(() => {
            for (const old of dropped) this.forget(old);
            // 在原来的行上改，比先删再加少写一半。
            this.sql.exec(`INSERT INTO chats VALUES (?, ?, ?, ?, ?, ?, ?, 0) ON CONFLICT (item) DO UPDATE SET
                rev = excluded.rev, sender = excluded.sender, meta = excluded.meta, size = excluded.size,
                at = excluded.at, stored = excluded.stored, done = 0`, item, rev, device, meta, body.length, at, now);
            const parts = Math.ceil(body.length / PART);
            for (let n = 0; n < parts; n++) {
                this.sql.exec('INSERT INTO parts VALUES (?, ?, ?) ON CONFLICT (item, n) DO UPDATE SET body = excluded.body',
                    item, n, body.slice(n * PART, (n + 1) * PART));
            }
            this.sql.exec('DELETE FROM parts WHERE item = ? AND n >= ?', item, parts);
            this.sql.exec('DELETE FROM holders WHERE item = ? AND device <> ?', item, device);
            this.sql.exec('INSERT OR IGNORE INTO holders VALUES (?, ?)', item, device);
        });
        await this.wakeLater();
        return json({ ok: true });
    }

    get(item, rev) {
        const chat = this.rows('SELECT size FROM chats WHERE item = ? AND rev = ? AND done = 0', item, rev)[0];
        if (!chat) return fail(404, 'gone');
        const body = new Uint8Array(chat.size);
        let offset = 0;
        for (const part of this.sql.exec('SELECT body FROM parts WHERE item = ? ORDER BY n', item)) {
            body.set(new Uint8Array(part.body), offset);
            offset += part.body.byteLength;
        }
        return new Response(body, { headers: { ...COMMON, 'Content-Type': 'application/octet-stream' } });
    }

    got(item, rev, device) {
        const chat = this.rows('SELECT done FROM chats WHERE item = ? AND rev = ?', item, rev)[0];
        if (!chat) return fail(404, 'gone');
        // 重复确认不再写库。
        if (chat.done || this.holds(item, device)) return json({ ok: true });
        this.ctx.storage.transactionSync(() => {
            this.sql.exec('INSERT OR IGNORE INTO holders VALUES (?, ?)', item, device);
            this.settle(item);
        });
        return json({ ok: true });
    }

    async removeDevice(device) {
        // 最后一台也走了，就整组清掉；否则以后谁都点不了「允许」。
        const others = this.rows('SELECT 1 FROM devices WHERE approved = 1 AND id <> ?', device).length;
        if (others === 0) return this.erase();
        this.ctx.storage.transactionSync(() => {
            this.sql.exec('DELETE FROM devices WHERE id = ?', device);
            this.sql.exec('DELETE FROM holders WHERE device = ?', device);
            // 只剩一台时，没送出去的内容不会再有人来取，马上删；它会记得以后重新上传。
            for (const { item } of this.rows('SELECT item FROM chats WHERE done = 0')) {
                if (others === 1) this.forget(item);
                else this.settle(item);
            }
        });
        await this.wakeLater();
        return json({ ok: true });
    }

    async erase() {
        await this.ctx.blockConcurrencyWhile(async () => {
            this.ready = false;
            await this.ctx.storage.deleteAlarm();
            await this.ctx.storage.deleteAll();
        });
        return json({ ok: true });
    }

    holds(item, device) {
        return this.rows('SELECT 1 FROM holders WHERE item = ? AND device = ?', item, device).length > 0;
    }

    forget(item) {
        this.sql.exec('DELETE FROM parts WHERE item = ?', item);
        this.sql.exec('DELETE FROM holders WHERE item = ?', item);
        this.sql.exec('DELETE FROM chats WHERE item = ?', item);
    }

    /** 所有设备都拿到了就立刻删掉内容，只留一张「已送达」的回执（没有内容，也没有名字）。 */
    settle(item) {
        const missing = this.rows(`SELECT 1 FROM devices WHERE approved = 1 AND seen > ?
            AND id NOT IN (SELECT device FROM holders WHERE item = ?)`, Date.now() - this.limits.sleepingDeviceMs, item).length;
        const holders = this.rows('SELECT COUNT(*) AS n FROM holders WHERE item = ?', item)[0].n;
        if (missing > 0 || holders < 2) return;
        this.sql.exec('DELETE FROM parts WHERE item = ?', item);
        this.sql.exec("UPDATE chats SET done = 1, meta = '', size = 0 WHERE item = ?", item);
    }

    dropSleepingDevices(now) {
        // 至少留一台，不然没人能让新设备加入。
        for (const { id } of this.rows(`SELECT id FROM devices WHERE seen <= ?
            AND id <> (SELECT id FROM devices WHERE approved = 1 ORDER BY seen DESC, id LIMIT 1)`, now - this.limits.sleepingDeviceMs)) {
            this.sql.exec('DELETE FROM devices WHERE id = ?', id);
            this.sql.exec('DELETE FROM holders WHERE device = ?', id);
        }
    }

    expire(now) {
        const old = this.rows('SELECT item FROM chats WHERE (done = 0 AND stored <= ?) OR (done = 1 AND stored <= ?)',
            now - this.limits.keepChatMs, now - this.limits.keepReceiptMs);
        const extra = this.rows('SELECT item FROM chats WHERE done = 1 ORDER BY stored DESC LIMIT -1 OFFSET ?', this.limits.receipts);
        for (const { item } of [...old, ...extra]) this.forget(item);
    }

    /** 到点自己醒来清理，不靠有人访问。 */
    async wakeLater() {
        const oldest = this.rows('SELECT MIN(stored) AS t FROM chats WHERE done = 0')[0].t;
        const due = Math.min(this.emptyAt(), oldest === null ? Infinity : oldest + this.limits.keepChatMs) + 1000;
        const planned = await this.ctx.storage.getAlarm();
        if (planned === null || planned > due) await this.ctx.storage.setAlarm(due);
    }

    /** 没人再来的话，这一组什么时候该整个清掉。 */
    emptyAt() {
        const { n, seen } = this.rows('SELECT COUNT(*) AS n, MAX(seen) AS seen FROM devices WHERE approved = 1')[0];
        return (seen ?? 0) + (n > 1 ? this.limits.emptySpaceMs : this.limits.lonelySpaceMs);
    }

    async alarm() {
        if (!this.ready) return;
        const now = Date.now();
        this.closeIfDue();
        this.expire(now);
        if (now >= this.emptyAt()) await this.erase();
        else await this.wakeLater();
    }
}
