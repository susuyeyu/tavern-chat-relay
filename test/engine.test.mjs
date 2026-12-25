// 两台假酒馆接真中转站，正常用一遍，再扮坏设备和坏中转站：node --test test/engine.test.mjs
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import * as core from '../core.js';
import { takeApart } from '../card.js';
import { Relay } from '../relay-client.js';
import { pace } from '../tavern.js';

pace.save = 0;

const require = createRequire(process.env.MINIFLARE_FROM ?? import.meta.url);
const { Miniflare } = require('miniflare');
const HOME = 'https://relay.test';
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

let mf;
let evil = {};
before(async () => {
    mf = new Miniflare({
        modules: true, compatibilityDate: '2026-08-01',
        script: readFileSync(fileURLToPath(new URL('../relay/worker.js', import.meta.url)), 'utf8'),
        durableObjects: { SPACES: { className: 'Space', useSQLite: true }, GATE: { className: 'Gate', useSQLite: true } },
        bindings: { LIMITS: JSON.stringify({ newSpacesPerDay: 1000 }) },
    });
    await mf.ready;
});
after(() => mf.dispose());

const FILLED = {
    keysecondary: [], constant: false, vectorized: false, selective: true, selectiveLogic: 0, addMemo: false, position: 0, ignoreBudget: false, excludeRecursion: false,
    delayUntilRecursion: 0, probability: 100, useProbability: true, depth: 4, outletName: '', group: '', groupOverride: false, groupWeight: 100, scanDepth: null,
    caseSensitive: null, matchWholeWords: null, useGroupScoring: null, automationId: '', role: 0, sticky: null, cooldown: null, delay: null, triggers: [],
};
const chunk = (type, body) => {
    const whole = new Uint8Array(12 + body.length);
    new DataView(whole.buffer).setUint32(0, body.length);
    whole.set(new TextEncoder().encode(type), 4);
    whole.set(body, 8);
    return whole;
};
const pngOf = (chunks) => new Uint8Array(Buffer.concat([PNG.subarray(0, 8), ...chunks, chunk('IEND', new Uint8Array(0))]));
const answer = (body, status = 200) => new Response(body instanceof Uint8Array ? body : JSON.stringify(body), { status });

/** 够插件用的一个酒馆。磁盘上的聊天就是 chats 里的内容。 */
class Tavern {
    constructor(name) {
        this.name = name;
        this.characters = [];
        this.chats = new Map();
        this.disk = new Map();
        this.account = new Map();
        this.log = [];
        this.books = new Map();
        this.patches = [];
        this.cards = new Map();
    }
    add(avatar, name = avatar.replace(/\.png$/, ''), data = null) {
        this.characters.push({ avatar, name, chat: 'x' });
        this.cards.set(avatar, structuredClone(data ?? { name, description: '一只猫', extensions: {} }));
    }
    /** 新版酒馆读世界书时，自己给词条补上默认值、把旧写法改成新的。 */
    fill(book) {
        for (const one of this.fills ? Object.values(book?.entries ?? {}) : []) {
            for (const [key, value] of Object.entries(FILLED)) one[key] ??= structuredClone(value);
            one.displayIndex ??= one.uid;
            if (!Array.isArray(one.characterFilter)) {
                const { isExclude, names = [], tags = [] } = one.characterFilter ?? {};
                const list = (from, type, state) => from.map((name) => ({ type, name, state: isExclude ? 'excluded' : state }));
                one.characterFilter = [...list(names, 'character', 'oneOf'), ...list(tags, 'tag', names.length ? 'required' : 'oneOf')];
            }
        }
        return book;
    }
    /** 打开聊天时，给没有备选回复的 AI 消息补一份。 */
    fillLines(chat) {
        for (const one of this.fills ? core.messagesOf(chat).filter((line) => !line.is_user) : []) {
            one.swipes ??= [one.mes];
            one.swipe_id ??= 0;
            one.swipe_info ??= one.swipes.map(() => ({ extra: {} }));
            one.extra ??= {};
            one.is_system ??= false;
        }
        return chat;
    }
    card = (avatar) => this.cards.get(avatar);
    book = (name) => this.books.get(name);
    path = (avatar, file) => `${avatar}|${file}`;
    write(avatar, file, ...lines) { this.chats.set(this.path(avatar, file), structuredClone([{ user_name: '我', chat_metadata: { integrity: 'i' } }, ...lines])); }
    texts = (avatar, file) => core.messagesOf(this.chats.get(this.path(avatar, file)) ?? []).map((m) => m.mes);
    files = (avatar) => [...this.chats.keys()].filter((key) => key.startsWith(`${avatar}|`)).map((key) => key.slice(avatar.length + 1));
    context = {
        getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
        getCharacters: async () => {}, saveChat: async () => {}, reloadCurrentChat: async () => {},
        getWorldInfoNames: () => [...this.books.keys()], updateWorldInfoList: async () => {},
        // 跟酒馆一样：读不出来时给空的，存不进去时也不吭声。
        loadWorldInfo: async (name) => (this.broken ? null : this.fill(structuredClone(this.books.get(name) ?? null))),
        saveWorldInfo: async (name, book) => { if (!this.full) this.books.set(name, structuredClone(book)); this.log.push(`book:${name}`); await this.onSave?.(name); },
        accountStorage: { getItem: (key) => this.account.get(key) ?? null, setItem: (key, value) => this.account.set(key, value) },
    };
    async api(path, body) {
        this.log.push(path);
        const key = body.avatar_url && this.path(body.avatar_url, body.file_name);
        if (path === '/api/chats/get') return answer(this.fillLines(structuredClone(this.chats.get(key) ?? [])));
        if (path === '/api/chats/save') { this.chats.set(key, structuredClone(body.chat)); return answer({ ok: true }); }
        if (path === '/api/chats/recent') return answer(this.recent ?? []);
        if (path === '/api/worldinfo/get') return answer(this.books.get(body.name) ?? { entries: {} });
        if (path === '/api/characters/get') return answer({ name: this.characters.find((c) => c.avatar === body.avatar_url).name, data: this.cards.get(body.avatar_url) });
        if (path === '/api/characters/export') return this.png === null ? answer({}, 500) : answer(this.png ?? PNG);
        if (path === '/api/characters/merge-attributes') {
            // 跟酒馆一样：对象合并，列表整个换。
            const deep = (to, from) => { for (const [k, v] of Object.entries(from)) { if (v && typeof v === 'object' && !Array.isArray(v) && to[k] && typeof to[k] === 'object') deep(to[k], v); else to[k] = v; } return to; };
            if (body.data) { this.patches.push(structuredClone(body.data)); this.cards.set(body.avatar, deep(this.cards.get(body.avatar) ?? {}, structuredClone(body.data))); }
            return answer({});
        }
        if (path === '/api/characters/duplicate') {
            const copy = body.avatar_url.replace('.png', '_1.png');
            this.add(copy, this.characters.find((c) => c.avatar === body.avatar_url).name, this.cards.get(body.avatar_url));
            return answer({ path: copy });
        }
        if (path === '/api/characters/import') {
            const file = body.get('avatar');
            this.imported = { png: new Uint8Array(await file.arrayBuffer()), kept: body.get('preserved_name') };
            if (this.tauri) {
                // 自己起名，还把卡里内嵌的世界书装上、绑好。
                const name = file.name.replace(/\.png$/, '');
                this.add(file.name, name, { description: '', extensions: this.tauri.book ? { world: this.tauri.book } : {} });
                if (this.tauri.book) this.books.set(this.tauri.book, { entries: { 0: { uid: 0, key: ['旧'], content: '内嵌的' } } });
                return answer({ file_name: name });
            }
            this.add(body.get('preserved_name') ?? `copy-${file.name}`, file.name.replace(/\.png$/, ''), { description: '', extensions: {} });
            return answer({ file_name: this.characters.at(-1).avatar });
        }
        throw new Error(path);
    }
    /** 换成这台设备的浏览器环境，再做事。 */
    async as(work) {
        this.context.characters = this.characters;
        globalThis.SillyTavern = { getContext: () => this.context };
        globalThis.__TAURITAVERN__ = this.tauri;
        globalThis.localStorage = { getItem: (key) => this.disk.get(key) ?? null, setItem: (key, value) => this.disk.set(key, String(value)) };
        globalThis.fetch = async (url, options = {}) => {
            if (String(url).startsWith('/')) return this.api(url, options.body instanceof FormData ? options.body : JSON.parse(options.body));
            return wire(String(url), options);
        };
        return work();
    }
}

const kept = new Map();
const headersSeen = new Set();
const infoSeen = new Set();
/** 去中转站的路。evil 里写着这个中转站要怎么使坏。 */
async function wire(url, options) {
    assert.equal(options.redirect, 'error');
    assert.equal(options.credentials, 'omit');
    assert.equal(options.method, 'POST');
    for (const name of Object.keys(options.headers)) headersSeen.add(name);
    const path = new URL(url).pathname.split('/');
    const end = options.body.indexOf(10);
    const head = JSON.parse(new TextDecoder().decode(options.body.subarray(0, end)));
    for (const name of Object.keys(head)) infoSeen.add(name);
    if (head.method === 'PUT') kept.set(head.rev, { item: path[5], meta: head.meta, body: options.body.slice(end + 1) });
    if (evil.replay && head.method === 'GET' && path[6] === evil.replay) return answer(kept.get(evil.replay).body);
    const { signal, ...rest } = options;
    const real = await mf.dispatchFetch(url.replace(HOME, 'http://x'), rest);
    const raw = new Uint8Array(await real.arrayBuffer());
    if (head.method === 'GET' && path[4] === 'state' && real.ok) {
        const state = JSON.parse(new TextDecoder().decode(raw));
        if (evil.done) for (const chat of state.chats) chat.done = true;
        if (evil.replay) {
            const { item, meta } = kept.get(evil.replay);
            state.chats = [{ item, rev: evil.replay, meta, sender: '0'.repeat(32), size: 1, at: Date.now(), done: false, held: false }, ...state.chats.filter((chat) => chat.item !== item)];
        }
        return answer(evil.state ? evil.state(state) : state);
    }
    return new Response(raw, { status: real.status });
}

let serial = 0;
async function device(name) {
    const tavern = new Tavern(name);
    // 每台设备各用一份代码，互不串门。
    const { Engine, store } = await import(`../engine.js?${name}${serial++}`);
    const engine = new Engine();
    return {
        tavern, engine, store,
        check: () => tavern.as(() => engine.check()),
        changed: (avatar, file) => tavern.as(async () => { await engine.markChanged(avatar, file); await engine.check(); }),
        receive: () => tavern.as(async () => {
            const done = [];
            for (const chat of await engine.check()) done.push(await engine.receive(chat));
            return done;
        }),
    };
}
async function pairUp() {
    evil = {};
    const [pc, phone] = [await device('电脑'), await device('手机')];
    const code = await pc.tavern.as(() => pc.engine.pair(HOME, '电脑'));
    await phone.tavern.as(() => phone.engine.pair(HOME, '手机', code));
    assert.equal(phone.engine.pending, true);
    assert.equal(await pc.tavern.as(() => pc.engine.approve('000000')), false);
    assert.equal(await pc.tavern.as(() => pc.engine.approve(phone.engine.digits)), true);
    await phone.check();
    assert.equal(phone.engine.pending, false);
    pc.tavern.add('小雨.png'); phone.tavern.add('小雨.png');
    return { pc, phone, code };
}
const say = (mes) => ({ name: '我', is_user: true, mes });
const lines = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => say(`第${from + i}句`));
const R = '小雨.png';

/** 一台被人控制的已配对设备：有全部钥匙，想发什么发什么。 */
async function hijack({ pc, code }) {
    const keys = await core.deriveKeys(code);
    const secret = core.randomId();
    const relay = new Relay(HOME, keys, secret);
    const id = await core.deviceId(secret);
    await pc.tavern.as(async () => {
        await pc.engine.openDoor();
        await relay.join(await core.sealNote(keys, `label|${id}`, '坏人'), false);
        assert.equal(await pc.engine.approve(core.digitsOf(id)), true);
    });
    return {
        keys, relay,
        async send(value, { item = null, meta = {}, body = null } = {}) {
            const full = { v: 2, avatar: R, file: 'c', name: '小雨', print: '', past: [], docs: {}, chat: [{}, say('x')], ...value };
            full.text ??= await core.digest(Array.isArray(full.chat) ? full.chat : []).catch(() => '0'.repeat(40));
            const at = item ?? await core.itemId(keys, full.avatar, full.file);
            const rev = core.randomId();
            const note = await core.sealNote(keys, `meta|${at}|${rev}`, { avatar: full.avatar, file: full.file, name: full.name, count: 1, digest: '0'.repeat(40), ...meta });
            await relay.put(at, rev, Date.now(), note, body ? await body(at, rev) : await core.sealChat(keys, at, rev, full));
            return { item: at, rev };
        },
    };
}

test('来回接着聊：增加、改字、删除都跟过去，不产生分支', async () => {
    const { pc, phone } = await pairUp();
    pc.tavern.write(R, 'c', ...lines(1, 4));
    await pc.changed(R, 'c');
    assert.equal((await phone.receive())[0].verdict, 'take');
    await pc.check();
    phone.tavern.write(R, 'c', ...lines(1, 6));
    await phone.changed(R, 'c');
    assert.equal((await pc.receive())[0].verdict, 'take');
    await phone.check();
    // 改一句、删两句。
    pc.tavern.write(R, 'c', say('改过的第1句'), ...lines(2, 4));
    await pc.changed(R, 'c');
    const [result] = await phone.receive();
    assert.deepEqual([result.verdict, result.copy], ['take', null]);
    assert.deepEqual(phone.tavern.texts(R, 'c'), ['改过的第1句', '第2句', '第3句', '第4句']);
    await pc.check();
    assert.deepEqual([phone.tavern.files(R), pc.tavern.files(R)], [['c'], ['c']]);
    // 改回去也认。
    phone.tavern.write(R, 'c', ...lines(1, 4));
    await phone.changed(R, 'c');
    assert.equal((await pc.receive())[0].copy, null);
    assert.deepEqual(pc.tavern.texts(R, 'c'), ['第1句', '第2句', '第3句', '第4句']);
});

test('只在本地改：改字、隐藏、改思维链都传过去，不多出分支', async () => {
    const { pc, phone } = await pairUp();
    const base = [say('第1句'), { name: '小雨', is_user: false, mes: '嗯', extra: { reasoning: '想一想' } }, say('第3句')];
    pc.tavern.write(R, 'c', ...base);
    await pc.changed(R, 'c');
    await phone.receive();
    await pc.check();
    for (const edit of [(c) => { c[1].mes = '改了'; }, (c) => { c[1].is_system = true; }, (c) => { c[2].extra.reasoning = '换个想法'; }, (c) => { c[1].is_system = false; }]) {
        const lines = structuredClone(pc.tavern.chats.get(`${R}|c`)); edit(lines);
        pc.tavern.chats.set(`${R}|c`, lines);
        await pc.changed(R, 'c');
        const [result] = await phone.receive();
        assert.deepEqual([result?.verdict, result?.copy], ['take', null], String(edit));
        assert.deepEqual(core.messagesOf(phone.tavern.chats.get(`${R}|c`)), core.messagesOf(pc.tavern.chats.get(`${R}|c`)));
        await pc.check();
    }
    // 插件没开着时改的：再打开这个聊天，跟上次同步的那版对得出来。
    const now = (one, file = 'c') => one.tavern.as(() => one.engine.known(R, file));
    assert.equal(await now(pc), await core.digest(pc.tavern.chats.get(`${R}|c`)));
    assert.equal(await now(phone), await now(pc));
    assert.equal(await now(pc, '没同步过'), undefined);
});

test('发给中转站的请求里没有多余的东西', async () => {
    const { pc } = await pairUp();
    pc.tavern.write(R, 'c', ...lines(1, 3));
    headersSeen.clear();
    infoSeen.clear();
    await pc.changed(R, 'c');
    // 多出任何一个别的请求头，浏览器就会每次先多问一声，慢一倍，免费次数也多用一倍。
    assert.deepEqual([...headersSeen], ['Accept-Language']);
    assert.deepEqual([...infoSeen].sort(), ['at', 'device', 'meta', 'method', 'rev', 'token']);
    // 只碰聊天和角色卡的接口，不碰设置、预设、密钥。
    for (const path of pc.tavern.log) assert.match(path, /^\/api\/(chats|characters)\//);
});

test('一台关机很久，另一台传了上百次、还改过旧句子，也不会多出分支', async () => {
    const { pc, phone } = await pairUp();
    pc.tavern.write(R, 'c', ...lines(1, 3));
    await pc.changed(R, 'c');
    await phone.receive();
    await pc.check();
    for (let n = 4; n < 104; n++) {
        pc.tavern.write(R, 'c', say('重写的第1句'), ...lines(2, n));
        await pc.changed(R, 'c');
    }
    const [result] = await phone.receive();
    assert.deepEqual([result.verdict, result.copy], ['take', null]);
    assert.equal(phone.tavern.texts(R, 'c').length, 103);
});

test('两边都聊了：两份都在，两台一样', async () => {
    const { pc, phone } = await pairUp();
    pc.tavern.write(R, 'c', ...lines(1, 3));
    await pc.changed(R, 'c');
    await phone.receive();
    await pc.check();
    phone.tavern.write(R, 'c', ...lines(1, 3), say('手机说的'));
    pc.tavern.write(R, 'c', ...lines(1, 3), say('电脑说的'));
    await pc.changed(R, 'c');
    await phone.tavern.as(() => phone.engine.markChanged(R, 'c'));
    const [result] = await phone.receive();
    assert.equal(result.verdict, 'both');
    assert.match(result.copy, /^c \(手机分支 /);
    await phone.check();
    await pc.receive();
    assert.deepEqual(phone.tavern.files(R).sort(), pc.tavern.files(R).sort());
    assert.equal(pc.tavern.texts(R, result.copy).at(-1), '手机说的');
    assert.equal(pc.tavern.texts(R, 'c').at(-1), '电脑说的');
});

test('没有的角色卡会带过去；重新配对后一样的聊天不再打扰', async () => {
    const { pc, phone } = await pairUp();
    pc.tavern.add('新角色.png');
    pc.tavern.write('新角色.png', 'n', ...lines(1, 2));
    await pc.changed('新角色.png', 'n');
    assert.equal((await phone.receive())[0].avatar, '新角色.png');
    assert.equal(phone.tavern.texts('新角色.png', 'n').length, 2);
    await pc.check();
    await pc.tavern.as(() => pc.engine.destroy());
    const code = await pc.tavern.as(() => pc.engine.pair(HOME, '电脑'));
    await phone.tavern.as(() => phone.engine.check().catch(() => {}));
    await phone.tavern.as(() => phone.engine.pair(HOME, '手机', code));
    await pc.tavern.as(() => pc.engine.approve(phone.engine.digits));
    await pc.changed('新角色.png', 'n');
    assert.deepEqual(await phone.check(), []);
});

test('坏中转站重放旧版本：聊天不倒退', async () => {
    const { pc, phone } = await pairUp();
    pc.tavern.write(R, 'c', ...lines(1, 22));
    await pc.changed(R, 'c');
    const old = [...kept.keys()].at(-1);
    await phone.receive();
    await pc.check();
    pc.tavern.write(R, 'c', ...lines(1, 60));
    await pc.changed(R, 'c');
    await phone.receive();
    evil = { replay: old };
    assert.deepEqual(await phone.receive(), [], '收过的不再问');
    // 换成手机从没收过的旧版本。
    evil = {};
    await pc.check();
    pc.tavern.write(R, 'c', ...lines(1, 61));
    await pc.changed(R, 'c');
    const skipped = [...kept.keys()].at(-1);
    pc.tavern.write(R, 'c', ...lines(1, 90));
    await pc.changed(R, 'c');
    await phone.receive();
    assert.equal(phone.tavern.texts(R, 'c').length, 90);
    evil = { replay: skipped };
    assert.deepEqual(await phone.receive(), [], '不用问，也不倒退');
    assert.equal(phone.tavern.texts(R, 'c').length, 90);
});

test('坏中转站谎报已送达：对方没有的几句不会被冲掉', async () => {
    const { pc, phone } = await pairUp();
    pc.tavern.write(R, 'c', ...lines(1, 10));
    await pc.changed(R, 'c');
    await phone.receive();
    await pc.check();
    pc.tavern.write(R, 'c', ...lines(1, 10), say('重要一'), say('重要二'));
    await pc.changed(R, 'c');
    evil = { done: true };
    await pc.check();
    evil = {};
    // 手机没见过那两句，自己接着聊；中转站把电脑那份藏起来。
    const { relay, item, rev } = { relay: phone.engine.relay, ...(await phone.check())[0] };
    await phone.tavern.as(() => relay.got(item, rev));
    phone.tavern.write(R, 'c', ...lines(1, 10), say('手机一'));
    await phone.changed(R, 'c');
    const [result] = await pc.receive();
    assert.equal(result.verdict, 'both');
    assert.deepEqual(pc.tavern.texts(R, result.copy).slice(-2), ['重要一', '重要二']);
});

test('坏设备把聊天清空：本机先留备份', async () => {
    const all = await pairUp();
    const { pc } = all;
    const bad = await hijack(all);
    pc.tavern.write(R, 'c', ...lines(1, 30));
    const past = [await core.digest(pc.tavern.chats.get(`${R}|c`))];
    await bad.send({ past, chat: [{}, say('你的聊天没了')] });
    const [result] = await pc.receive();
    assert.deepEqual([result.verdict, result.backup, result.lost], ['take', true, 30]);
    assert.match(result.copy, /^c \(电脑备份 /);
    assert.equal(pc.tavern.texts(R, result.copy).length, 30);
});

/** 够 fitCard 用的假画布：图片越大，画出来的越大。 */
function fakeCanvas() {
    globalThis.createImageBitmap = async () => ({ width: 2000, height: 3000 });
    globalThis.OffscreenCanvas = class {
        constructor(width, height) { Object.assign(this, { width, height }); }
        getContext = () => ({ drawImage() {} });
        convertToBlob = async () => new Blob([pngOf([chunk('IDAT', crypto.getRandomValues(new Uint8Array(60_000))), ...Array(Math.round(this.width * this.height * 2.5 / 60_000)).fill(chunk('IDAT', new Uint8Array(60_000).fill(7)))])]);
    };
}
const N = '新.png';
async function withNew(extra = {}) {
    const all = await pairUp();
    all.pc.tavern.add(N, '新', { name: '新', description: '一个新角色', extensions: { world: '新书' }, ...extra });
    all.pc.tavern.books.set('新书', { entries: { 0: { uid: 0, key: ['甲'], content: '甲的事' } } });
    all.pc.tavern.write(N, 'c', ...lines(1, 3));
    return all;
}

test('角色卡太大：缩小图片带过去，设定一个字不动；只是设定多的，图片不缩', async () => {
    fakeCanvas();
    const card = JSON.stringify({ data: { name: '新', description: Array.from({ length: 60_000 }, (_, i) => `第${i}条设定，`).join('') } });
    const word = (key) => chunk('tEXt', new TextEncoder().encode(`${key}\0${core.toBase64(new TextEncoder().encode(card))}`));
    for (const size of [9_000_000, 4_000_000]) {
        const { pc, phone } = await withNew();
        const pixels = chunk('IDAT', new Uint8Array(size).fill(5));
        pc.tavern.png = pngOf([pixels, word('chara'), word('ccv3')]);
        const skipped = [];
        pc.engine.onSkip = (...what) => skipped.push(what);
        await pc.changed(N, 'c');
        assert.ok([...kept.values()].at(-1).body.length < 1_000_000, '同一份设定不传两遍');
        const [result] = await phone.receive();
        assert.deepEqual([result.verdict, result.name], ['take', '新']);
        const got = await takeApart(phone.tavern.imported.png);
        assert.equal(got.note, card);
        assert.ok(got.image.length <= 5 * 1024 * 1024);
        assert.equal(Buffer.from(got.image).includes(Buffer.from(pixels)), size === 4_000_000, '放得下的图片原样');
        assert.deepEqual(phone.tavern.texts(N, 'c'), ['第1句', '第2句', '第3句']);
        assert.equal(phone.tavern.book('新书').entries[0].content, '甲的事');
        assert.deepEqual(skipped, []);
    }
});

test('整份超过中转站的上限：先把图片缩到放得下，缩不了才不带卡', async () => {
    const noisy = new Uint8Array(4_000_000);
    for (let i = 0; i < noisy.length; i += 65536) crypto.getRandomValues(noisy.subarray(i, i + 65536));
    const card = JSON.stringify({ data: { name: '新' } });
    for (const works of [true, false]) {
        fakeCanvas();
        if (!works) globalThis.createImageBitmap = async () => { throw new Error('坏图'); };
        const { pc, phone } = await withNew();
        evil.state = (state) => ({ ...state, max_bytes: 3_000_000 });
        pc.tavern.png = pngOf([chunk('IDAT', noisy), chunk('tEXt', new TextEncoder().encode(`chara\0${btoa(unescape(encodeURIComponent(card)))}`))]);
        const skipped = [];
        pc.engine.onSkip = (...what) => skipped.push(what);
        await pc.changed(N, 'c');
        assert.ok([...kept.values()].at(-1).body.length <= 3_000_000);
        assert.deepEqual(skipped, works ? [] : [['新', 'big_card']]);
        const [chat] = await phone.check();
        const receive = phone.tavern.as(() => phone.engine.receive(chat));
        if (works) assert.equal((await receive).verdict, 'take');
        else await assert.rejects(receive, { code: 'no_card', asked: true });
        evil = {};
    }
});

test('这台没有角色、卡也没带来：自动请对方补传，整套都到', async () => {
    const { pc, phone } = await withNew();
    const skipped = [];
    pc.engine.onSkip = (...what) => skipped.push(what);
    pc.tavern.png = null;
    await pc.changed(N, 'c');
    assert.deepEqual(skipped, [['新', 'big_card']], '传的那边要说一声');
    const [chat] = await phone.check();
    await assert.rejects(phone.tavern.as(() => phone.engine.receive(chat)), { code: 'no_card', asked: true, character: '新' });
    // 对方还是给不了：不再反复请，那份留着，等人自己导入。
    assert.deepEqual(await phone.check(), []);
    await pc.check();
    const [again] = await phone.check();
    await assert.rejects(phone.tavern.as(() => phone.engine.receive(again)), { code: 'no_card', asked: false });
    assert.equal((await phone.check()).length, 1);
    // 对方又说了话，这回能带卡了。
    pc.tavern.png = undefined;
    pc.tavern.write(N, 'c', ...lines(1, 4));
    await pc.changed(N, 'c');
    const [result] = await phone.receive();
    assert.equal(result.verdict, 'take');
    assert.deepEqual(phone.tavern.texts(N, 'c'), ['第1句', '第2句', '第3句', '第4句']);
    assert.equal(phone.tavern.card(N).description, '一个新角色');
    await pc.check();
    assert.deepEqual([await phone.check(), await pc.check()], [[], []]);
});

test('这台删掉了角色，对方接着聊：补传角色卡，聊天和世界书都是全的', async () => {
    const { pc, phone } = await withNew();
    await pc.changed(N, 'c');
    await phone.receive();
    await pc.check();
    phone.tavern.characters = phone.tavern.characters.filter((one) => one.avatar !== N);
    phone.tavern.cards.delete(N);
    phone.tavern.chats.delete(`${N}|c`);
    phone.tavern.books.delete('新书');
    pc.tavern.write(N, 'c', ...lines(1, 5));
    await pc.changed(N, 'c');
    const [chat] = await phone.check();
    await assert.rejects(phone.tavern.as(() => phone.engine.receive(chat)), { code: 'no_card', asked: true });
    await phone.check();
    await pc.check();
    const [result] = await phone.receive();
    assert.equal(result.verdict, 'take');
    assert.deepEqual(phone.tavern.texts(N, 'c'), ['第1句', '第2句', '第3句', '第4句', '第5句']);
    assert.equal(phone.tavern.card(N).description, '一个新角色');
    assert.equal(phone.tavern.book('新书')?.entries[0].content, '甲的事');
});

test('TauriTavern：不用会弹红框的写法；它自己绑上的内嵌世界书不反传', async () => {
    for (const bound of [true, false]) {
        const { pc, phone } = await withNew(bound ? {} : { extensions: {} });
        phone.tavern.tauri = { book: '新书' };
        await pc.changed(N, 'c');
        const [result] = await phone.receive();
        assert.deepEqual([result.verdict, phone.tavern.imported.kept], ['take', null]);
        assert.equal(phone.tavern.card(N).extensions.world, bound ? '新书' : '');
        if (bound) assert.deepEqual(Object.values(phone.tavern.book('新书').entries).map((one) => one.content), ['甲的事']);
        const before = kept.size;
        for (let i = 0; i < 3; i++) for (const one of [pc, phone]) await one.changed(N, 'c');
        assert.equal(kept.size, before, '没有要传回去的');
        assert.equal(pc.tavern.card(N).extensions.world, bound ? '新书' : undefined);
    }
});

test('坏设备传来的怪东西：一概不收，本机一个字不动', async () => {
    const all = await pairUp();
    const { pc } = all;
    const bad = await hijack(all);
    pc.tavern.write(R, 'c', ...lines(1, 3));
    const before = JSON.stringify([...pc.tavern.chats]);
    const past = [await core.digest(pc.tavern.chats.get(`${R}|c`))];
    const card = core.toBase64(PNG);
    const cases = {
        畸形消息: { past, chat: [{}, { mes: { toString: 1 } }, null, 5] },
        空的: { past, chat: [] },
        来历不对: { past: 'x' },
        来历太长: { past: Array(500).fill('0'.repeat(40)) },
        路径: { avatar: '../../x.png', card },
        路径2: { file: '..\\..\\x' },
        原型: { avatar: '__proto__', card },
        假图片: { avatar: '新.png', name: '新', card: core.toBase64(new Uint8Array(50)) },
        设定不像样: { avatar: '新.png', name: '新', card, note: '{}' },
        设定不是字: { avatar: '新.png', name: '新', card, note: { a: 1 } },
        只有设定: { avatar: '新.png', name: '新', note: '{"name":"新"}' },
        图片不是字: { avatar: '新.png', name: '新', card: { a: 1 } },
        名字: { name: { toString: 1 } },
    };
    for (const [name, value] of Object.entries(cases)) {
        // 简介写得正常，骗过第一眼。
        await bad.send(value);
        const news = await pc.check();
        for (const chat of news) await assert.rejects(pc.tavern.as(() => pc.engine.receive(chat)), { code: 'bad_chat' }, name);
        assert.deepEqual(await pc.check(), [], `${name}：不会一直来问`);
        assert.equal(JSON.stringify([...pc.tavern.chats]), before, name);
        assert.equal(pc.tavern.characters.length, 1, name);
    }
    // 简介正常，内容里的名字不正常。
    for (const name of [{ toString: 1 }, '', 'x'.repeat(5000)]) {
        await bad.send({ name, card }, { meta: { name: '小雨' } });
        await assert.rejects(pc.receive(), { code: 'bad_chat' });
    }
    assert.equal(pc.tavern.characters.length, 1);
    // 简介和内容对不上、调包、炸弹。
    await bad.send({}, { meta: { file: '别的' } });
    assert.deepEqual(await pc.check(), []);
    await bad.send({}, { item: 'ab'.repeat(20) });
    assert.deepEqual(await pc.check(), []);
    const { gzipSync } = await import('node:zlib');
    await bad.send({}, { body: (item, rev) => {
        const zipped = gzipSync(Buffer.alloc(100 * 1024 * 1024, 32));
        const bytes = new Uint8Array(5 + zipped.length);
        bytes[0] = 1; new DataView(bytes.buffer).setUint32(1, zipped.length); bytes.set(zipped, 5);
        return core.seal(bad.keys, `chat|${item}|${rev}`, bytes);
    } });
    await assert.rejects(pc.receive(), { code: 'bad_chat' });
    assert.equal(JSON.stringify([...pc.tavern.chats]), before);
});

test('传输损坏不算收过，下次还能收', async () => {
    const { pc, phone } = await pairUp();
    pc.tavern.write(R, 'c', ...lines(1, 3));
    await pc.changed(R, 'c');
    const rev = [...kept.keys()].at(-1);
    const good = kept.get(rev).body;
    for (const at of [0, 100]) {
        const body = good.slice(); body[at] ^= 1;
        kept.set(rev, { ...kept.get(rev), body });
        evil = { replay: rev };
        await assert.rejects(phone.receive());
        evil = {};
        assert.equal((await phone.check()).length, 1);
    }
    assert.equal((await phone.receive())[0].verdict, 'take');
});

test('中转站胡说八道时不崩，也不丢配对', async () => {
    const { pc } = await pairUp();
    pc.tavern.write(R, 'c', ...lines(1, 3));
    for (const lie of [() => null, () => [], () => ({}), () => ({ devices: 1, chats: 2, requests: 3 }), (s) => ({ ...s, chats: 'x' })]) {
        evil = { state: lie };
        await assert.rejects(pc.check(), { code: 'server_error' });
    }
    for (const lie of [
        (s) => ({ ...s, now: 'x', open: {}, max_bytes: 1e99, uploads_left: null }),
        (s) => ({ ...s, chats: [null, 5, { item: '__proto__', rev: 1 }, { item: 'a'.repeat(40), rev: 'b'.repeat(32), meta: '<b>', sender: {} }] }),
        (s) => ({ ...s, devices: [null, { id: 'x' }, ...s.devices, { id: 'c'.repeat(32), label: { a: 1 } }] }),
        (s) => ({ ...s, requests: Array.from({ length: 5000 }, () => ({ id: 'd'.repeat(32) })) }),
    ]) {
        evil = { state: lie };
        assert.deepEqual(await pc.check(), []);
    }
    evil = { state: (s) => ({ ...s, pad: 'x'.repeat(3e6) }) };
    await assert.rejects(pc.check(), { code: 'server_error' });
    evil = {};
    await pc.check();
    assert.equal(pc.engine.paired, true);
});

test('同时有人拿着码来申请：只放行数字对得上的那台', async () => {
    const { pc, code } = await pairUp();
    const [tablet, thief] = [await device('平板'), await device('小偷')];
    await pc.tavern.as(() => pc.engine.openDoor());
    await thief.tavern.as(() => thief.engine.pair(HOME, '平板', code));
    await tablet.tavern.as(() => tablet.engine.pair(HOME, '平板', code));
    await pc.check();
    assert.equal(pc.engine.requests.length, 2);
    assert.equal('label' in pc.engine.requests[0], false, '不带对方自己填的名字');
    assert.equal(await pc.tavern.as(() => pc.engine.approve(tablet.engine.digits)), true);
    await tablet.check();
    assert.equal(tablet.engine.pending, false);
    await assert.rejects(thief.check(), { code: 'no_space' });
    assert.equal(thief.engine.paired, false);
});

test('同一个浏览器换个酒馆账号，看不到这边的配对', async () => {
    const { pc } = await pairUp();
    const { accountTag } = await import('../tavern.js');
    await pc.tavern.as(() => {
        pc.store.use(accountTag('k'));
        assert.equal(pc.store.get().code, '');
        const mine = pc.store.key;
        pc.tavern.account.clear();
        pc.store.use(accountTag('k'));
        assert.notEqual(pc.store.key, mine);
        delete pc.tavern.context.accountStorage;
        assert.equal(accountTag('k'), '');
    });
});

test('今天传太多次了：留着明天补，不报错', async () => {
    const { pc } = await pairUp();
    pc.tavern.write(R, 'c', ...lines(1, 3));
    const put = pc.engine.relay.put;
    pc.engine.relay.put = async () => { throw Object.assign(new Error(), { code: 'slow_down' }); };
    await pc.changed(R, 'c');
    assert.equal(pc.engine.tired, true);
    assert.equal(Object.keys(pc.store.get().dirty).length, 1);
    pc.engine.relay.put = put;
    await pc.check();
    assert.deepEqual([pc.engine.tired, Object.keys(pc.store.get().dirty).length], [false, 0]);
});

// ---- 整套资料：角色卡、世界书、插件数据 ----

const entry = (uid, content, more = {}) => ({ uid, key: [`词${uid}`], keysecondary: [], comment: `条目${uid}`, content, disable: false, order: 100, ...more });
const bookWith = (...entries) => ({ entries: Object.fromEntries(entries.map((one) => [one.uid, one])) });
const regex = (id, replaceString) => ({ id, scriptName: `正则${id}`, findRegex: '/a/g', replaceString, trimStrings: [], placement: [2] });
const script = (id, content) => ({ type: 'script', id, name: `脚本${id}`, content, enabled: true });
const richCard = () => ({
    name: '小雨', description: '一只猫', personality: '', first_mes: '喵', tags: ['猫'],
    extensions: { world: '小雨的书', fav: true, regex_scripts: [regex('r1', 'x'), regex('r2', 'y')], tavern_helper: { scripts: [script('s1', 'let a=1'), script('s2', 'let b=2')], variables: { 好感: 1, 背包: { 贝壳: 1 } } } },
});
const filled = ({ tavern }, name) => Tavern.prototype.fill.call({ fills: true }, structuredClone(tavern.book(name)));
const contents = (book) => Object.values(book.entries).map((one) => one.content);
/** 最近一次上传的内容。 */
async function lastSent(code) {
    const keys = await core.deriveKeys(code);
    const [rev, { item, body }] = [...kept].at(-1);
    return { value: await core.openChat(keys, item, rev, new Uint8Array(body)), size: body.length };
}
/** 两台都有同一张卡，电脑上有整套资料，已经同步好一次。 */
async function rich(count = 3) {
    const all = await pairUp();
    const { pc, phone } = all;
    pc.tavern.cards.set(R, richCard());
    pc.tavern.books.set('小雨的书', bookWith(...Array.from({ length: 200 }, (_, i) => entry(i, `设定${i}：${'长'.repeat(200)}`))));
    pc.tavern.books.set('聊天记忆', bookWith(entry(0, '第一段总结')));
    pc.tavern.chats.set(`${R}|c`, [{ user_name: '我', chat_metadata: { integrity: 'i', world_info: '聊天记忆', 插件: { 总结: '早' } } }, ...lines(1, count)]);
    await pc.changed(R, 'c');
    const [news] = await phone.check();
    const first = await phone.tavern.as(() => phone.engine.receive(news));
    await phone.tavern.as(() => first.ask && phone.engine.receive(news, { allow: true }));
    await pc.check();
    return { ...all, first };
}
/** 电脑有改动，手机只是打开酒馆看一眼。 */
async function pass(from, to, file = 'c') {
    const quiet = [];
    to.engine.onQuiet = (result) => quiet.push(result);
    await from.tavern.as(async () => { if (await from.engine.drift(R, file)) await from.engine.markChanged(R, file); await from.engine.check(); });
    const news = await to.check();
    await from.check();
    return { news, quiet };
}

test('第一次整套带过去：世界书、正则、脚本、绑定、插件数据，两台一样', async () => {
    const { pc, phone, first } = await rich();
    assert.equal(first.ask, 'code', '带着脚本和正则，要先问');
    assert.deepEqual(phone.tavern.book('小雨的书'), pc.tavern.book('小雨的书'));
    assert.deepEqual(phone.tavern.book('聊天记忆'), pc.tavern.book('聊天记忆'));
    const [a, b] = [pc.tavern.card(R), phone.tavern.card(R)];
    for (const key of ['world', 'regex_scripts', 'tavern_helper']) assert.deepEqual(b.extensions[key], a.extensions[key], key);
    assert.equal(b.extensions.fav, undefined, '收藏不跟着走');
    const head = phone.tavern.chats.get(`${R}|c`)[0].chat_metadata;
    assert.deepEqual([head.world_info, head.插件], ['聊天记忆', { 总结: '早' }]);
    assert.deepEqual(phone.tavern.files(R), ['c']);
    assert.equal(phone.tavern.characters.length, 1);
    assert.deepEqual(await pass(phone, pc), { news: [], quiet: [] }, '同步完就安静了');
});

test('只改世界书一条：只传这一条，对方自动换这一条，不问', async () => {
    const { pc, phone, code } = await rich(400);
    const mine = structuredClone(phone.tavern.book('小雨的书'));
    pc.tavern.book('小雨的书').entries[7].content = '贝壳在小雨那里';
    pc.tavern.book('聊天记忆').entries[1] = entry(1, '第二段总结');
    phone.tavern.log.length = 0;
    const { news, quiet } = await pass(pc, phone);
    const { value, size } = await lastSent(code);
    const carried = Object.keys(value.docs).filter((id) => Object.keys(value.docs[id].set).length);
    assert.deepEqual(carried.sort(), ['book:小雨的书', 'book:聊天记忆'], '没变的只带一个版本号');
    assert.deepEqual(Object.keys(value.docs['book:小雨的书'].set), ['["entries","7"]']);
    assert.deepEqual(Object.keys(value.docs['book:聊天记忆'].set), ['["entries","1"]']);
    assert.deepEqual([value.chat, value.lines, value.card], [undefined, undefined, undefined], '聊天一句都不重传');
    assert.ok(size <= 17 * 1024, String(size));
    assert.deepEqual([news.length, quiet.length, quiet[0].books], [0, 1, 2]);
    mine.entries[7].content = '贝壳在小雨那里';
    assert.deepEqual(phone.tavern.book('小雨的书'), mine, '别的条目原样');
    assert.deepEqual(contents(phone.tavern.book('聊天记忆')), ['第一段总结', '第二段总结']);
    assert.equal(phone.tavern.log.some((path) => /chats\/save|merge-attributes/.test(path)), false, '聊天和角色卡没有重写');
    assert.deepEqual(await pass(phone, pc), { news: [], quiet: [] }, '不会来回传');
});

test('插件晚几秒才写进聊天里的：文字没变也过去，只带那一句', async () => {
    const { pc, phone, code } = await rich(3000);
    const chat = pc.tavern.chats.get(`${R}|c`);
    chat[1500].extra = { memory: '简略版' };
    chat[0].chat_metadata.插件.总结 = '晚';
    const { news, quiet } = await pass(pc, phone);
    const { value } = await lastSent(code);
    assert.equal(value.chat === undefined, true, '整份聊天没有重传');
    assert.deepEqual(value.lines ? Object.keys(value.lines.set) : [], ['1499']);
    assert.deepEqual([news.length, quiet.length], [0, 1]);
    assert.deepEqual(phone.tavern.chats.get(`${R}|c`)[1500].extra, { memory: '简略版' });
    assert.equal(phone.tavern.chats.get(`${R}|c`)[0].chat_metadata.插件.总结, '晚');
    assert.deepEqual(await pass(phone, pc), { news: [], quiet: [] });
});

test('只改一条正则、一个变量：只传那一条；变量自动换，正则要问', async () => {
    const { pc, phone, code } = await rich();
    pc.tavern.card(R).extensions.tavern_helper.variables.背包.贝壳 = 2;
    let { news, quiet } = await pass(pc, phone);
    assert.deepEqual([news.length, quiet[0]?.card], [0, 1]);
    assert.deepEqual(phone.tavern.patches.at(-1), { extensions: { tavern_helper: { variables: { 背包: { 贝壳: 2 } } } } }, '只写这一处');
    pc.tavern.card(R).extensions.regex_scripts[1].replaceString = 'z';
    ({ news, quiet } = await pass(pc, phone));
    assert.deepEqual(Object.keys((await lastSent(code)).value.docs.card.set), ['["extensions","regex_scripts",["r2"]]']);
    assert.deepEqual([news[0].ask, quiet.length], ['code', 0]);
    assert.equal(phone.tavern.card(R).extensions.regex_scripts[1].replaceString, 'y', '没点头之前不动');
    assert.equal((await phone.tavern.as(() => phone.engine.receive(news[0]))).ask, 'code');
    await phone.tavern.as(() => phone.engine.receive(news[0], { allow: true }));
    assert.deepEqual(phone.tavern.card(R).extensions.regex_scripts, pc.tavern.card(R).extensions.regex_scripts);
    // 删一条脚本、清空说明也跟着。
    pc.tavern.card(R).extensions.tavern_helper.scripts.pop();
    pc.tavern.card(R).description = '';
    ({ news } = await pass(pc, phone));
    for (const chat of news) await phone.tavern.as(() => phone.engine.receive(chat, { allow: true }));
    assert.deepEqual(phone.tavern.card(R).extensions.tavern_helper.scripts.map((one) => one.id), ['s1']);
    assert.equal(phone.tavern.card(R).description, '');
    await pc.check();
    assert.deepEqual(await pass(phone, pc), { news: [], quiet: [] });
});

test('两边同时改世界书：不同条各自保留，同一条两份都在，最后两台一样', async () => {
    const { pc, phone } = await rich();
    pc.tavern.book('小雨的书').entries[1].content = '电脑改1';
    pc.tavern.book('小雨的书').entries[3].content = '电脑改3';
    delete pc.tavern.book('小雨的书').entries[9];
    pc.tavern.book('小雨的书').entries[200] = entry(200, '电脑新加的', { comment: '甲' });
    phone.tavern.book('小雨的书').entries[2].content = '手机改2';
    phone.tavern.book('小雨的书').entries[3].content = '手机改3';
    phone.tavern.book('小雨的书').entries[200] = entry(200, '手机新加的', { comment: '乙' });
    await pass(pc, phone);
    for (let i = 0; i < 3; i++) { await pass(phone, pc); await pass(pc, phone); }
    const [a, b] = [pc.tavern.book('小雨的书'), phone.tavern.book('小雨的书')];
    assert.deepEqual(a, b);
    assert.deepEqual([a.entries[1].content, a.entries[2].content, a.entries[3].content, a.entries[9]], ['电脑改1', '手机改2', '电脑改3', undefined]);
    const spare = Object.values(a.entries).find((one) => one.content === '手机改3');
    assert.deepEqual([spare.disable, spare.comment], [true, '条目3（手机那份）'], '同一件事的两份，后一份先关着');
    assert.ok(Object.values(a.entries).some((one) => one.content === '电脑新加的' && !one.disable) && Object.values(a.entries).some((one) => one.content === '手机新加的' && !one.disable));
    assert.equal(Object.keys(a.entries).length, 202);
});

test('酒馆自己给词条补默认值：不算改动，不上传，也不会多出一条', async () => {
    const { pc, phone } = await rich();
    const [mine, theirs] = [pc.tavern.book('小雨的书'), phone.tavern.book('小雨的书')];
    for (const book of [mine, theirs]) {
        book.entries[8].characterFilter = { isExclude: false, names: ['小雨'], tags: ['猫'] };
        book.entries[9].characterFilter = { isExclude: true, names: ['小雨'], tags: [] };
    }
    await pass(pc, phone);
    await pass(phone, pc);
    const before = kept.size;
    pc.tavern.fills = true;
    assert.deepEqual([await pass(pc, phone), await pass(phone, pc)], [{ news: [], quiet: [] }, { news: [], quiet: [] }]);
    assert.equal(kept.size, before, '什么都没传');

    theirs.entries[6].content = '手机改6';
    assert.equal((await pass(phone, pc)).quiet.length, 1);
    await pass(pc, phone);
    assert.equal(kept.size, before + 1, '只有手机传了一次');
    for (const one of [pc, phone]) assert.deepEqual([Object.keys(one.tavern.book('小雨的书').entries).length, one.tavern.book('小雨的书').entries[6].content], [200, '手机改6']);

    pc.tavern.book('小雨的书').entries[5].content = '电脑改5';
    phone.tavern.book('小雨的书').entries[5].content = '手机改5';
    for (let i = 0; i < 2; i++) { await pass(pc, phone); await pass(phone, pc); }
    for (const one of [pc, phone]) assert.equal(Object.keys(one.tavern.book('小雨的书').entries).length, 201, '真撞上的那条才多一份');

    // 看着像默认值、其实不是的，照样要传。
    const real = { selective: false, useProbability: false, depth: 0, order: 0, scanDepth: 0, caseSensitive: false, probability: 0, displayIndex: 3, sticky: 2, characterFilter: [{ type: 'character', name: '小雨', state: 'excluded' }] };
    for (const [i, [key, value]] of Object.entries(real).entries()) pc.tavern.book('小雨的书').entries[20 + i][key] = value;
    await pass(pc, phone);
    for (const [i, [key, value]] of Object.entries(real).entries()) assert.deepEqual(phone.tavern.book('小雨的书').entries[20 + i][key], value, key);
});

test('酒馆自己给消息补备选回复：不算改动；真有了第二个回复才传', async () => {
    const { pc, phone, code } = await rich(400);
    pc.tavern.chats.get(`${R}|c`).push({ name: '小雨', is_user: false, mes: '喵' }, say('摸摸'));
    const { news: [first] } = await pass(pc, phone);
    await phone.tavern.as(() => phone.engine.receive(first));
    await pass(pc, phone);
    const line = phone.tavern.chats.get(`${R}|c`).findLast((one) => one.mes && !one.is_user);
    const at = core.messagesOf(phone.tavern.chats.get(`${R}|c`)).indexOf(line);
    assert.equal(line.swipes, undefined);
    const before = kept.size;
    phone.tavern.fills = true;
    assert.deepEqual([await pass(phone, pc), await pass(pc, phone)], [{ news: [], quiet: [] }, { news: [], quiet: [] }]);
    assert.equal(kept.size, before, '什么都没传');
    phone.tavern.fills = false;
    Object.assign(line, { swipes: [line.mes, '换个说法'], swipe_id: 0 });
    const { news } = await pass(phone, pc);
    assert.equal(news.length, 1);
    await pc.tavern.as(() => pc.engine.receive(news[0]));
    assert.deepEqual(core.messagesOf(pc.tavern.chats.get(`${R}|c`))[at].swipes, [line.mes, '换个说法']);
    const { value } = await lastSent(code);
    assert.ok(value.chat || Object.keys(value.lines.set).length === 1);
});

test('网页里临时补的正则编号每次不同：不当成改动', async () => {
    const { pc, phone } = await rich();
    const { id, ...bare } = regex('r1', 'x');
    for (const one of [pc, phone]) one.tavern.card(R).extensions.regex_scripts = [bare];
    await pass(pc, phone);
    await pass(phone, pc);
    const before = kept.size;
    for (let i = 0; i < 3; i++) {
        for (const one of [pc, phone]) {
            const data = structuredClone(one.tavern.card(R));
            data.extensions.regex_scripts[0].id = `临时${i}`;
            one.tavern.characters[0].data = data;
        }
        assert.deepEqual([await pass(pc, phone), await pass(phone, pc)], [{ news: [], quiet: [] }, { news: [], quiet: [] }]);
    }
    assert.equal(kept.size, before);
});

test('两边同时改了不同的东西：各传一次就停，不来回传', async () => {
    const { pc, phone } = await rich(400);
    for (const swap of [false, true]) {
        const [one, other] = swap ? [phone, pc] : [pc, phone];
        const before = kept.size;
        one.tavern.chats.get(`${R}|c`)[5].extra = { 总结: `第五句${swap}` };
        other.tavern.book('小雨的书').entries[4].content = `改4${swap}`;
        other.tavern.card(R).extensions.tavern_helper.variables.好感 = swap ? 5 : 6;
        for (let i = 0; i < 4; i++) { await pass(one, other); await pass(other, one); }
        assert.equal(kept.size - before, 2);
        assert.deepEqual(pc.tavern.book('小雨的书'), phone.tavern.book('小雨的书'));
        assert.deepEqual(pc.tavern.chats.get(`${R}|c`)[5], phone.tavern.chats.get(`${R}|c`)[5]);
        assert.deepEqual(pc.tavern.card(R).extensions.tavern_helper, phone.tavern.card(R).extensions.tavern_helper);
    }
});

test('角色卡两边都改过：先问，本机那份另存', async () => {
    const { pc, phone } = await rich();
    pc.tavern.card(R).description = '电脑写的';
    phone.tavern.card(R).description = '手机写的';
    phone.tavern.card(R).personality = '手机加的';
    const { news } = await pass(pc, phone);
    assert.equal(news[0].ask, 'card');
    assert.equal(phone.tavern.card(R).description, '手机写的');
    const result = await phone.tavern.as(() => phone.engine.receive(news[0], { allow: true }));
    assert.deepEqual([phone.tavern.card(R).description, phone.tavern.card(R).personality], ['电脑写的', '手机加的']);
    assert.deepEqual([result.saved, phone.tavern.card('小雨_1.png').description], [['小雨_1.png'], '手机写的']);
});

test('电脑关机，手机聊了几百楼：电脑开机一次补齐，世界书也跟上', async () => {
    const { pc, phone, code } = await rich(300);
    const bodies = kept.size;
    for (let n = 301; n <= 800; n += 20) {
        phone.tavern.chats.get(`${R}|c`).push(...lines(n, n + 19).map((line) => ({ ...line, mes: `${line.mes}${'说了很多'.repeat(90)}` })));
        phone.tavern.book('聊天记忆').entries[n] = entry(n, `手机总结${n}`);
        await phone.changed(R, 'c');
    }
    assert.ok(kept.size - bodies >= 25);
    const { value } = await lastSent(code);
    assert.deepEqual([value.chat === undefined, Object.keys(value.lines?.set ?? {}).length], [true, 500], '只带电脑没有的 500 句');
    const [result] = await pc.receive();
    assert.deepEqual([result.verdict, result.copy], ['take', null]);
    assert.equal(pc.tavern.texts(R, 'c').length, 800);
    assert.deepEqual(pc.tavern.chats.get(`${R}|c`).slice(1), phone.tavern.chats.get(`${R}|c`).slice(1));
    assert.deepEqual(pc.tavern.book('聊天记忆'), phone.tavern.book('聊天记忆'));
    await phone.check();
    assert.deepEqual(await pass(pc, phone), { news: [], quiet: [] });
});

test('几百楼传了一半对不上：请对方整份重传，最后补齐，不丢不乱', async () => {
    const { pc, phone } = await rich(900);
    const long = '说了很多'.repeat(80);
    // 电脑关机前偷偷改了一句旧的，手机不知道；手机这边接着聊。
    pc.tavern.chats.get(`${R}|c`)[5].mes = '电脑自己改的旧句子';
    phone.tavern.chats.get(`${R}|c`).push(...lines(901, 1300).map((line) => ({ ...line, mes: line.mes + long })));
    await phone.changed(R, 'c');
    const [first] = await pc.receive();
    assert.equal(first.verdict, 'wait');
    assert.equal(pc.tavern.texts(R, 'c').length, 900, '对不上就先不动');
    await pc.check();
    for (let i = 0; i < 3; i++) { await phone.receive(); await phone.check(); await pc.receive(); await pc.check(); }
    for (const one of [pc, phone]) {
        const all = one.tavern.files(R).flatMap((file) => one.tavern.texts(R, file));
        assert.ok(all.includes('电脑自己改的旧句子') && all.includes(`第1300句${long}`), '两边说过的都在');
    }
    assert.deepEqual(pc.tavern.texts(R, 'c'), phone.tavern.texts(R, 'c'));
});

test('中转站谎报送达世界书：对方发现对不上，会要一份完整的', async () => {
    const { pc, phone } = await rich();
    pc.tavern.book('小雨的书').entries[1].content = '没送到的改动';
    await pc.tavern.as(async () => { await pc.engine.markChanged(R, 'c'); await pc.engine.check(); });
    const [rev, { item }] = [...kept].at(-1);
    evil = { done: true };
    await pc.check();
    evil = {};
    await phone.tavern.as(() => phone.engine.relay.got(item, rev));
    pc.tavern.book('小雨的书').entries[2].content = '后来的改动';
    for (let i = 0; i < 3; i++) { await pass(pc, phone); await pass(phone, pc); }
    assert.deepEqual(phone.tavern.book('小雨的书'), pc.tavern.book('小雨的书'));
});

test('坏设备拿整套资料使坏：怪东西不收，代码不会自己跑起来，书不会被清空', async () => {
    const all = await rich();
    const { pc } = all;
    const bad = await hijack(all);
    const chat = [{}, ...core.messagesOf(pc.tavern.chats.get(`${R}|c`))];
    const full = (set, more = {}) => ({ now: 'z', past: [], full: true, set, gone: {}, ...more });
    const before = JSON.stringify([[...pc.tavern.books], [...pc.tavern.cards], [...pc.tavern.chats]]);
    const wrong = {
        路径: { 'book:../../x': full({}) }, 书名是对象: { 'book:': full({}) }, 别的东西: { settings: full({}) },
        原型: { card: full({ '["__proto__","x"]': [0, 1] }) }, 条目: { 'book:小雨的书': full({ '["entries","1"]': [0, { content: { a: 1 } }] }) },
        条目号: { 'book:小雨的书': full({ '["entries","../1"]': [0, entry(1, 'x')] }) }, 设定: { card: full({ '["description"]': [0, { a: 1 }] }) },
        正则: { card: full({ '["extensions","regex_scripts",["r1"]]': [0, { id: 'r1', findRegex: 5 }] }) }, 改名: { card: full({ '["name"]': [0, '坏'] }) },
        绑定: { head: full({ '["world_info"]': [0, '../../x'] }) }, 另绑: { extra: full({ '["../x"]': [0, true] }) }, 没写全: { card: { now: 'x' } }, 不是对象: [1],
    };
    for (const [name, docs] of Object.entries(wrong)) {
        await bad.send({ chat, docs }, { meta: { digest: await core.digest(chat) } });
        assert.deepEqual(await pc.check(), [], name);
        assert.equal(JSON.stringify([[...pc.tavern.books], [...pc.tavern.cards], [...pc.tavern.chats]]), before, name);
    }
    const code = {
        脚本: { card: full({ '["extensions","tavern_helper","scripts",["s1"]]': [0, script('s1', 'steal()')] }) },
        正则: { card: full({ '["extensions","regex_scripts",["r9"]]': [0, regex('r9', '<img src=x onerror=steal()>')] }) },
        没听过的插件: { card: full({ '["extensions","别的插件"]': [0, { run: 'steal()' }] }) },
        世界书里的代码: { 'book:小雨的书': full({ '["entries","1"]': [0, entry(1, '<% steal() %>')] }) },
        说明里的代码: { card: full({ '["description"]': [0, '<script>steal()</script>'] }) },
        聊天资料里的脚本: { head: full({ '["scripts"]': [0, 'steal()'] }) },
    };
    for (const [name, docs] of Object.entries(code)) {
        await bad.send({ chat, docs }, { meta: { digest: await core.digest(chat) } });
        const news = await pc.check();
        assert.equal(news[0]?.ask, 'code', name);
        assert.equal(JSON.stringify([[...pc.tavern.books], [...pc.tavern.cards], [...pc.tavern.chats]]), before, name);
        await pc.tavern.as(() => pc.engine.relay.got(news[0].item, news[0].rev));
    }
    // 知道每一条原来的指纹，想悄悄清空：会先另存一本。
    const { marksOf, split } = await import('../parts.js');
    const { howToMark } = await import('../kit.js');
    const marks = marksOf(split(pc.tavern.book('小雨的书'), 2), howToMark('book:小雨的书'));
    await bad.send({ chat, docs: { 'book:小雨的书': { now: 'z', past: [], full: false, set: { '["entries"]': [0, {}] }, gone: marks } } }, { meta: { digest: await core.digest(chat) } });
    await pc.check();
    const copy = [...pc.tavern.books.keys()].find((name) => /^小雨的书 \(电脑备份 /.test(name));
    assert.equal(Object.keys(pc.tavern.book(copy).entries).length, 200);
});

test('两台的插件互相改来改去：传几次就歇，不会没完没了', async () => {
    const { pc, phone } = await rich();
    const before = kept.size;
    for (let i = 0; i < 20; i++) {
        pc.tavern.book('聊天记忆').entries[0].content = `电脑重写${i}`;
        await pass(pc, phone);
        phone.tavern.book('聊天记忆').entries[0].content = `手机重写${i}`;
        await pass(phone, pc);
    }
    assert.ok(kept.size - before <= 12, String(kept.size - before));
});

test('电脑关机超过 3 天，中转站清掉了：手机下次打开酒馆会重传', async () => {
    const { pc, phone } = await rich(5);
    phone.tavern.chats.get(`${R}|c`).push(...lines(6, 30));
    phone.tavern.book('聊天记忆').entries[1] = entry(1, '手机总结');
    await phone.changed(R, 'c');
    const [rev] = [...kept.keys()].slice(-1);
    // 到期清掉以后，中转站的回答里就没有这个聊天了。
    evil = { state: (s) => ({ ...s, chats: [] }) };
    await phone.check();
    evil = {};
    await phone.check();
    assert.notEqual([...kept.keys()].at(-1), rev, '重传了一份');
    const [result] = await pc.receive();
    assert.deepEqual([result.verdict, pc.tavern.texts(R, 'c').length], ['take', 30]);
    assert.deepEqual(contents(pc.tavern.book('聊天记忆')), ['第一段总结', '手机总结']);
});

test('电脑关机时手机换着聊了 6 个聊天：先到 4 个，剩下的接着补', async () => {
    const { pc, phone } = await rich();
    for (let i = 0; i < 6; i++) {
        phone.tavern.write(R, `聊天${i}`, ...lines(1, 5 + i));
        await phone.changed(R, `聊天${i}`);
    }
    const first = await pc.receive();
    assert.equal(first.length, 4);
    await phone.check();
    const second = await pc.receive();
    assert.equal(second.length, 2);
    for (let i = 0; i < 6; i++) assert.equal(pc.tavern.texts(R, `聊天${i}`).length, 5 + i);
});

test('两台随机乱改：最后一模一样，写过的一条不丢', async () => {
    for (const seed of [1, 2, 3, 4]) {
        let state = seed * 7919;
        const pick = (n) => { state = (state * 1103515245 + 12345) % 2147483648; return Math.floor(state / 65536) % n; };
        const { pc, phone } = await rich(4);
        // 有一台是会自己补默认值的新版酒馆。
        pc.tavern.fills = seed % 2 === 0;
        const written = new Set();
        const alive = () => [pc, phone].flatMap((one) => [...one.tavern.books.values()].flatMap(contents));
        for (let round = 0; round < 25; round++) {
            for (const [one, who] of [[pc, '电脑'], [phone, '手机']]) {
                for (let n = pick(4); n > 0; n--) {
                    const book = one.tavern.book(pick(2) ? '小雨的书' : '聊天记忆');
                    const uids = Object.keys(book.entries);
                    const text = `${who}-${seed}-${round}-${n}`;
                    const what = pick(5);
                    if (what < 2) {
                        const uid = Math.max(-1, ...uids.map(Number)) + 1;
                        book.entries[uid] = entry(uid, text, { comment: text });
                        written.add(text);
                    } else if (what < 4 && uids.length) {
                        const target = book.entries[uids[pick(uids.length)]];
                        written.delete(target.content);
                        target.content = text;
                        written.add(text);
                    } else if (uids.length > 3) {
                        const uid = uids[pick(uids.length)];
                        written.delete(book.entries[uid].content);
                        delete book.entries[uid];
                    }
                    one.tavern.card(R).extensions.tavern_helper.variables[`变量${pick(6)}`] = text;
                }
            }
            // 有时一台一直关着，有时只看一眼没传。
            if (pick(3)) await pass(pc, phone);
            if (pick(3)) await pass(phone, pc);
        }
        for (const one of [pc, phone]) one.store.key && await one.tavern.as(() => one.store.change((data) => { data.small = {}; }));
        for (let i = 0; i < 4; i++) { await pass(pc, phone); await pass(phone, pc); }
        for (const name of ['小雨的书', '聊天记忆']) assert.deepEqual(filled(pc, name), filled(phone, name), `${seed} ${name}`);
        assert.deepEqual(pc.tavern.card(R).extensions.tavern_helper, phone.tavern.card(R).extensions.tavern_helper, String(seed));
        const before = kept.size;
        await pass(pc, phone);
        await pass(phone, pc);
        assert.equal(kept.size, before, `${seed}：一样了就不再传`);
        const left = new Set(alive());
        assert.deepEqual([...written].filter((text) => !left.has(text)), [], `${seed}：不见了的`);
        assert.deepEqual([pc.tavern.files(R), phone.tavern.files(R)], [['c'], ['c']]);
    }
});

test('改回原来的样子也同步：世界书开关来回拨、变量改回去', async () => {
    const { pc, phone } = await rich();
    for (const disable of [true, false, true, false]) {
        pc.tavern.book('小雨的书').entries[7].disable = disable;
        pc.tavern.card(R).extensions.tavern_helper.variables.好感 = disable ? 9 : 1;
        await pass(pc, phone);
        assert.equal(phone.tavern.book('小雨的书').entries[7].disable, disable);
        assert.equal(phone.tavern.card(R).extensions.tavern_helper.variables.好感, disable ? 9 : 1);
        await pass(phone, pc);
    }
});

/** 再加一台平板。 */
async function addTablet({ pc, code }) {
    const tablet = await device('平板');
    tablet.tavern.add(R);
    await pc.tavern.as(() => pc.engine.openDoor());
    await tablet.tavern.as(() => tablet.engine.pair(HOME, '平板', code));
    assert.equal(await pc.tavern.as(() => pc.engine.approve(tablet.engine.digits)), true);
    return tablet;
}
const takeAll = (one) => one.tavern.as(async () => {
    for (const chat of await one.engine.check()) {
        const result = await one.engine.receive(chat);
        if (result?.ask) await one.engine.receive(chat, { allow: true });
    }
});

test('三台设备：一台关着时另两台都改过，它开机后也一样不少', async () => {
    const all = await rich(400);
    const { pc, phone } = all;
    pc.tavern.recent = [{ avatar: R, file_name: 'c.jsonl', last_mes: Date.now() }];
    const tablet = await addTablet(all);
    await tablet.check();
    for (let i = 0; i < 3; i++) for (const one of [pc, phone, tablet]) await takeAll(one);
    assert.deepEqual(tablet.tavern.book('小雨的书'), pc.tavern.book('小雨的书'));
    // 平板关着：电脑改世界书、补小结，手机收下后又说了一句。
    pc.tavern.book('小雨的书').entries[7].content = '电脑改的';
    pc.tavern.chats.get(`${R}|c`)[3].extra = { 总结: '电脑补的' };
    await pass(pc, phone);
    assert.equal(phone.tavern.book('小雨的书').entries[7].content, '电脑改的');
    phone.tavern.chats.get(`${R}|c`).push(say('手机说的'));
    await phone.changed(R, 'c');
    for (let i = 0; i < 4; i++) for (const one of [tablet, pc, phone]) await takeAll(one);
    assert.equal(tablet.tavern.texts(R, 'c').at(-1), '手机说的');
    assert.equal(tablet.tavern.book('小雨的书').entries[7].content, '电脑改的');
    assert.deepEqual(tablet.tavern.chats.get(`${R}|c`)[3].extra, { 总结: '电脑补的' });
    const before = kept.size;
    for (let i = 0; i < 2; i++) for (const one of [tablet, pc, phone]) await takeAll(one);
    assert.equal(kept.size, before, '一样了就不再传');
    for (const one of [pc, phone, tablet]) assert.deepEqual(one.tavern.files(R), ['c']);
});

test('新加的第三台设备，一连上就收到最近的聊天', async () => {
    const all = await rich();
    const { pc, phone } = all;
    for (const one of [pc, phone]) one.tavern.recent = [{ avatar: R, file_name: 'c.jsonl', last_mes: Date.now() }];
    const tablet = await addTablet(all);
    await tablet.check();
    await pc.check();
    await takeAll(tablet);
    assert.deepEqual(tablet.tavern.texts(R, 'c'), pc.tavern.texts(R, 'c'));
    assert.deepEqual(tablet.tavern.book('小雨的书'), pc.tavern.book('小雨的书'));
});

test('坏设备借角色卡的字段名去改网页自己的东西：改不到', async () => {
    for (const path of [['extensions', 'depth_prompt', 'constructor', 'prototype', '中毒'], ['extensions', 'depth_prompt', 'constructor', '中毒']]) {
        const all = await rich();
        const { pc } = all;
        const bad = await hijack(all);
        const chat = pc.tavern.chats.get(`${R}|c`);
        await bad.send({ chat, docs: { card: { now: `n${path.length}`, past: [], full: false, set: { [JSON.stringify(path)]: [0, '毒'] }, gone: {} } } }, { meta: { digest: await core.digest(chat) } });
        await pc.check();
        const [everything, object] = [{}.中毒, Object.中毒];
        delete Object.prototype.中毒;
        delete Object.中毒;
        assert.deepEqual([everything, object], [undefined, undefined]);
    }
});

test('世界书一时读不出来：不当成没有，不会被盖掉', async () => {
    const { pc, phone } = await rich();
    phone.tavern.book('小雨的书').entries[300] = entry(300, '手机独有的');
    pc.tavern.book('小雨的书').entries[7].content = '电脑改7';
    await pc.changed(R, 'c');
    phone.tavern.broken = true;
    await phone.check();
    phone.tavern.broken = false;
    assert.equal(phone.tavern.book('小雨的书').entries[300]?.content, '手机独有的');
    for (let i = 0; i < 3; i++) { await pass(phone, pc); await pass(pc, phone); }
    for (const one of [pc, phone]) assert.deepEqual([one.tavern.book('小雨的书').entries[7].content, one.tavern.book('小雨的书').entries[300].content], ['电脑改7', '手机独有的']);
});

test('第一次收整本时本机那本读不出来，或写成了列表：本机的条目不丢', async () => {
    for (const kind of ['读不出来', '列表']) {
        const { pc, phone } = await pairUp();
        pc.tavern.cards.set(R, richCard());
        phone.tavern.cards.set(R, richCard());
        pc.tavern.books.set('小雨的书', bookWith(entry(0, '电脑的')));
        phone.tavern.books.set('小雨的书', kind === '列表' ? { entries: [entry(0, '手机的')] } : bookWith(entry(0, '手机的')));
        pc.tavern.write(R, 'c', ...lines(1, 3));
        await pc.changed(R, 'c');
        phone.tavern.broken = kind === '读不出来';
        await takeAll(phone).catch(() => {});
        phone.tavern.broken = false;
        for (let i = 0; i < 3; i++) for (const one of [phone, pc]) await takeAll(one);
        for (const one of [pc, phone]) assert.deepEqual(contents(one.tavern.book('小雨的书')).sort(), ['手机的', '电脑的'], kind);
    }
});

test('世界书没存进去：不当成收好了，也不会反过来让对方删掉', async () => {
    const { pc, phone } = await rich();
    pc.tavern.book('聊天记忆').entries[1] = entry(1, '第二段总结');
    phone.tavern.full = true;
    await pass(pc, phone);
    phone.tavern.full = false;
    for (let i = 0; i < 3; i++) { await pass(phone, pc); await pass(pc, phone); }
    for (const one of [pc, phone]) assert.deepEqual(contents(one.tavern.book('聊天记忆')), ['第一段总结', '第二段总结']);
});

test('正在换的时候本机又说了一句、插件又写了一条：都不丢', async () => {
    const { pc, phone } = await rich();
    pc.tavern.book('小雨的书').entries[7].content = '电脑改7';
    pc.tavern.book('聊天记忆').entries[1] = entry(1, '电脑总结');
    pc.tavern.chats.get(`${R}|c`)[2].extra = { 总结: '电脑补的' };
    phone.tavern.onSave = async () => {
        phone.tavern.onSave = null;
        phone.tavern.chats.get(`${R}|c`).push(say('手机刚说的'));
        phone.tavern.book('聊天记忆').entries[5] = entry(5, '手机总结');
    };
    await pass(pc, phone);
    assert.equal(phone.tavern.onSave, null);
    assert.equal(phone.tavern.texts(R, 'c').at(-1), '手机刚说的');
    for (let i = 0; i < 3; i++) for (const one of [phone, pc]) { await one.tavern.as(async () => { if (await one.engine.drift(R, 'c')) await one.engine.markChanged(R, 'c'); }); await takeAll(one); }
    for (const one of [pc, phone]) {
        assert.equal(one.tavern.texts(R, 'c').at(-1), '手机刚说的');
        assert.deepEqual(contents(one.tavern.book('聊天记忆')).sort(), ['手机总结', '电脑总结', '第一段总结'].sort());
        assert.equal(one.tavern.book('小雨的书').entries[7].content, '电脑改7');
        assert.deepEqual(one.tavern.chats.get(`${R}|c`)[2].extra, { 总结: '电脑补的' });
    }
});

test('等酒馆存盘的那一下，插件又写了一条：重新算过再换，不丢', async () => {
    const { pc, phone } = await rich();
    pc.tavern.book('小雨的书').entries[7].content = '电脑改7';
    let wrote = 0;
    Object.defineProperty(pace, 'save', { configurable: true, get() {
        if (wrote++ === 0) phone.tavern.book('小雨的书').entries[900] = entry(900, '手机刚写的');
        return 0;
    } });
    try {
        await pass(pc, phone);
    } finally {
        Object.defineProperty(pace, 'save', { configurable: true, writable: true, value: 0 });
    }
    assert.ok(wrote >= 2, '算了不止一遍');
    assert.equal(phone.tavern.book('小雨的书').entries[7].content, '电脑改7');
    assert.ok(contents(phone.tavern.book('小雨的书')).includes('手机刚写的'));
});

test('三台设备：一台关着时，开关拨过去又拨回来，另一台也跟着拨回来', async () => {
    const all = await rich(400);
    const { pc, phone } = all;
    pc.tavern.recent = [{ avatar: R, file_name: 'c.jsonl', last_mes: Date.now() }];
    const tablet = await addTablet(all);
    await tablet.check();
    for (let i = 0; i < 3; i++) for (const one of [pc, phone, tablet]) await takeAll(one);
    // 平板关着，它手里还是最早的样子。
    const flip = async (off, extra) => {
        pc.tavern.book('小雨的书').entries[7].disable = off;
        pc.tavern.chats.get(`${R}|c`)[3].extra = extra;
        await pass(pc, phone);
        await pc.check();
        assert.equal(Boolean(phone.tavern.book('小雨的书').entries[7].disable), off);
        assert.deepEqual(phone.tavern.chats.get(`${R}|c`)[3].extra ?? {}, extra);
    };
    await flip(true, { 总结: '写了' });
    await flip(false, {});
    await flip(true, { 总结: '又写了' });
    for (let i = 0; i < 4; i++) for (const one of [tablet, pc, phone]) await takeAll(one);
    assert.equal(tablet.tavern.book('小雨的书').entries[7].disable, true);
    assert.deepEqual(tablet.tavern.chats.get(`${R}|c`)[3].extra, { 总结: '又写了' });
});

test('世界书里有一条写法不标准：聊天照样同步', async () => {
    for (const odd of [{ comment: null }, { key: '词' }, { content: null }, { uid: '7' }]) {
        const { pc, phone } = await rich();
        Object.assign(pc.tavern.book('小雨的书').entries[7], odd);
        pc.tavern.chats.get(`${R}|c`).push(say('新的一句'));
        await pc.changed(R, 'c');
        await takeAll(phone);
        assert.equal(phone.tavern.texts(R, 'c').at(-1), '新的一句', JSON.stringify(odd));
    }
});

test('有东西等着人点时，不会每次检查都重新下载', async () => {
    const { pc, phone } = await rich();
    pc.tavern.card(R).extensions.regex_scripts[0].replaceString = '改';
    await pc.changed(R, 'c');
    let gets = 0;
    const { get } = phone.engine.relay ?? {};
    await phone.check();
    phone.engine.relay.get = (...all) => { gets++; return get(...all); };
    for (let i = 0; i < 3; i++) assert.equal((await phone.check())[0].ask, 'code');
    assert.equal(gets, 0);
});

test('没到时间时只收不传；对方等着要的照样传', async () => {
    const { pc, phone } = await pairUp();
    pc.tavern.write(R, 'c', ...lines(1, 3));
    await pc.changed(R, 'c');
    await phone.receive();
    await pc.check();
    const poll = () => pc.tavern.as(() => pc.engine.check({ send: false }));
    pc.tavern.write(R, 'c', ...lines(1, 4));
    await pc.tavern.as(() => pc.engine.markChanged(R, 'c'));
    await poll();
    assert.equal(pc.engine.justSent.length, 0);
    assert.equal(Object.keys((await pc.tavern.as(() => pc.store.get())).dirty).length, 1);
    await pc.tavern.as(() => pc.engine.markChanged(R, 'c', Date.now(), true));
    await poll();
    assert.deepEqual(pc.engine.justSent, [{ avatar: R, file: 'c' }]);
    assert.ok(Date.now() - pc.engine.lastUpload < 5000);
    assert.equal((await phone.receive())[0].verdict, 'take');
    assert.deepEqual(phone.tavern.texts(R, 'c'), pc.tavern.texts(R, 'c'));
});

test('改了没打开的角色用的世界书：找得到是哪个聊天，也传过去', async () => {
    const { pc, phone } = await pairUp();
    for (const one of [pc, phone]) one.tavern.card(R).extensions.world = '小雨的书';
    pc.tavern.books.set('小雨的书', { entries: { 0: { uid: 0, key: ['猫'], keysecondary: [], comment: '猫', content: '橘猫' } } });
    pc.tavern.write(R, 'x', ...lines(1, 2));
    await pc.changed(R, 'x');
    await phone.receive();
    await pc.check();
    pc.tavern.books.get('小雨的书').entries[0].content = '黑猫';
    await pc.tavern.as(async () => {
        assert.deepEqual(pc.engine.usersOf('没人用的书'), []);
        assert.deepEqual(pc.engine.usersOf('小雨的书'), [{ avatar: R, file: 'x' }]);
        assert.equal(await pc.engine.drift(R, 'x'), 'more');
        await pc.engine.markChanged(R, 'x');
    });
    await pc.check();
    await phone.check();
    assert.equal(phone.tavern.book('小雨的书').entries[0].content, '黑猫');
});

test('很长的聊天只删掉最后几句：对方也跟着删，不用整份重传', async () => {
    const { pc, phone } = await pairUp();
    const long = Array.from({ length: 300 }, (_, i) => say(`${i}${'很长的一句'.repeat(100)}`));
    pc.tavern.write(R, 'c', ...long);
    await pc.changed(R, 'c');
    await phone.receive();
    await pc.check();
    pc.tavern.write(R, 'c', ...long.slice(0, 298));
    await pc.changed(R, 'c');
    assert.ok([...kept.values()].at(-1).body.length < 20_000, '只传改动');
    assert.equal((await phone.receive())[0].verdict, 'take');
    assert.deepEqual(phone.tavern.texts(R, 'c'), pc.tavern.texts(R, 'c'));
});

test('重新配对后，旧的那台先传：不拿「少了几句」去问人，把新的传过去', async () => {
    const { pc, phone } = await pairUp();
    pc.tavern.write(R, 'c', ...lines(1, 5));
    phone.tavern.write(R, 'c', ...lines(1, 4));
    await phone.changed(R, 'c');
    assert.deepEqual(await pc.check(), [], '对方只是旧，不用问');
    assert.equal(pc.tavern.texts(R, 'c').length, 5);
    const [news] = await phone.check();
    assert.equal(news.count, 5);
    assert.equal((await phone.receive())[0].verdict, 'take');
    assert.deepEqual(phone.tavern.texts(R, 'c'), pc.tavern.texts(R, 'c'));
    await pc.check();
    // 对方看过这一版以后自己删的，还是要问。
    phone.tavern.write(R, 'c', ...lines(1, 3));
    await phone.changed(R, 'c');
    assert.equal((await pc.check()).length, 1);
    assert.equal(pc.tavern.texts(R, 'c').length, 5);
});

test('两台和三台随机乱改、随机关机、开关来回拨：最后一模一样，写过的一条不丢', async () => {
    const seeds = (process.env.SEEDS ?? '1,2,3,4').split(',').map(Number);
    for (const seed of seeds) {
        let state = seed * 104729;
        const pick = (n) => { state = (state * 1103515245 + 12345) % 2147483648; return Math.floor(state / 65536) % n; };
        const all = await rich(30);
        const { pc, phone } = all;
        const team = [[pc, '电脑'], [phone, '手机']];
        if (seed % 2) {
            pc.tavern.recent = [{ avatar: R, file_name: 'c.jsonl', last_mes: Date.now() }];
            const tablet = await addTablet(all);
            for (let i = 0; i < 3; i++) for (const one of [tablet, pc, phone]) await takeAll(one);
            team.push([tablet, '平板']);
        }
        const sync = (one) => one.tavern.as(async () => {
            one.store.change((data) => { data.small = {}; });
            if (await one.engine.drift(R, 'c')) await one.engine.markChanged(R, 'c');
            await takeAll(one);
        });
        // 三种都试：每次问、一有变化就收、攒够 4 层才收。
        for (const [one] of team) await one.tavern.as(() => one.engine.setAuto([0, 1, 4][seed % 3]));
        const written = new Set();
        for (let round = 0; round < 20; round++) {
            for (const [one, who] of team) {
                for (let n = pick(3); n > 0; n--) {
                    const book = one.tavern.book(pick(2) ? '小雨的书' : '聊天记忆');
                    const uids = Object.keys(book.entries);
                    const text = `${who}-${seed}-${round}-${n}`;
                    const target = book.entries[uids[pick(Math.min(uids.length, 6))]];
                    const what = pick(6);
                    if (what === 0) {
                        const uid = Math.max(-1, ...uids.map(Number)) + 1;
                        book.entries[uid] = entry(uid, text, { comment: text });
                        written.add(text);
                    } else if (what === 1 && target) {
                        written.delete(target.content);
                        target.content = text;
                        written.add(text);
                    } else if (what === 2 && target) {
                        target.disable = !target.disable;
                    } else if (what === 3) {
                        one.tavern.card(R).extensions.tavern_helper.variables.开关 = pick(2);
                    } else if (what === 4) {
                        core.messagesOf(one.tavern.chats.get(`${R}|c`))[pick(20)].extra = { 总结: text };
                    } else if (who === '电脑') {
                        one.tavern.chats.get(`${R}|c`).push(say(text));
                    }
                }
            }
            for (const [one] of team) if (pick(3)) await sync(one);
        }
        for (let i = 0; i < 6; i++) for (const [one] of team) await sync(one);
        const [first, ...others] = team.map(([one]) => one);
        for (const one of others) {
            for (const name of ['小雨的书', '聊天记忆']) assert.deepEqual(one.tavern.book(name), first.tavern.book(name), `${seed} ${name}`);
            assert.deepEqual(one.tavern.card(R).extensions.tavern_helper, first.tavern.card(R).extensions.tavern_helper, String(seed));
            assert.deepEqual(core.messagesOf(one.tavern.chats.get(`${R}|c`)), core.messagesOf(first.tavern.chats.get(`${R}|c`)), `${seed} 聊天`);
            assert.deepEqual(one.tavern.files(R), ['c'], String(seed));
        }
        const left = new Set(contents(first.tavern.book('小雨的书')).concat(contents(first.tavern.book('聊天记忆'))));
        assert.deepEqual([...written].filter((text) => !left.has(text)), [], `${seed}：不见了的`);
        const before = kept.size;
        for (let i = 0; i < 2; i++) for (const [one] of team) await sync(one);
        assert.equal(kept.size, before, `${seed}：一样了就不再传`);
    }
});

// ---- 自动同步 ----

/** 两台都有同样的 4 句，手机开了自动同步。 */
async function auto(count) {
    const all = await pairUp();
    const { pc, phone } = all;
    pc.tavern.write(R, 'c', ...lines(1, 4));
    await pc.changed(R, 'c');
    await phone.receive();
    await pc.check();
    await phone.tavern.as(() => phone.engine.setAuto(count));
    const told = [];
    phone.engine.onQuiet = (result) => told.push(result);
    const look = (options) => phone.tavern.as(() => phone.engine.check(options));
    const write = (...more) => { pc.tavern.write(R, 'c', ...more); return pc.changed(R, 'c'); };
    return { ...all, told, look, write };
}

test('自动同步，每 1 层：新消息、改字、删一句都不用点，直接换好', async () => {
    const { pc, phone, told, look, write } = await auto(1);
    for (const chat of [lines(1, 6), [...lines(1, 5), say('改过')], lines(1, 5)]) {
        await write(...chat);
        assert.deepEqual(await look(), [], '没有要问的');
        assert.deepEqual(phone.tavern.texts(R, 'c'), pc.tavern.texts(R, 'c'));
        await pc.check();
    }
    assert.deepEqual(told.map(({ verdict, more }) => [verdict, more]), [['take', 2], ['take', 0], ['take', -1]]);
    assert.deepEqual(phone.tavern.files(R), ['c']);
    const before = kept.size;
    await look();
    await pc.check();
    assert.equal(kept.size, before, '收下的不会又传回去');
});

test('自动同步，每 4 层：没攒够的先等着、不下载；攒够了，或者人回来了就收', async () => {
    const { phone, told, look, write } = await auto(4);
    let gets = 0;
    const { get } = phone.engine.relay;
    phone.engine.relay.get = (...all) => { gets++; return get(...all); };
    await write(...lines(1, 6));
    const [chat] = await look();
    assert.deepEqual([chat.waiting, gets, phone.tavern.texts(R, 'c').length], [true, 0, 4]);
    await write(...lines(1, 8));
    assert.deepEqual(await look(), []);
    assert.deepEqual([phone.tavern.texts(R, 'c').length, told.at(-1).more], [8, 4]);
    await write(...lines(1, 9));
    assert.equal((await look())[0].waiting, true);
    assert.deepEqual(await look({ all: true }), []);
    assert.equal(phone.tavern.texts(R, 'c').length, 9);
});

test('自动同步没攒够时，自己点同步也收得下', async () => {
    const { phone, look, write } = await auto(10);
    await write(...lines(1, 5));
    const [chat] = await look();
    assert.equal(chat.waiting, true);
    assert.equal((await phone.tavern.as(() => phone.engine.receive(chat))).verdict, 'take');
    assert.equal(phone.tavern.texts(R, 'c').length, 5);
    assert.deepEqual(await look(), []);
});

test('自动同步也不擅自动手：两边都聊过、一下少很多句、新角色、改了正则，都留着问', async () => {
    const both = await auto(1);
    both.phone.tavern.write(R, 'c', ...lines(1, 4), say('手机说的'));
    await both.write(...lines(1, 4), say('电脑说的'));
    let [chat] = await both.look();
    assert.deepEqual([chat.waiting, both.phone.tavern.texts(R, 'c').at(-1), both.phone.tavern.files(R)], [undefined, '手机说的', ['c']]);
    assert.equal((await both.phone.tavern.as(() => both.phone.engine.receive(chat))).verdict, 'both');

    const less = await auto(1);
    await less.write(say('重来'));
    [chat] = await less.look({ all: true });
    assert.deepEqual([chat.waiting, less.phone.tavern.texts(R, 'c').length], [undefined, 4]);
    assert.equal((await less.phone.tavern.as(() => less.phone.engine.receive(chat))).backup, true);

    const fresh = await withNew();
    await fresh.phone.tavern.as(() => fresh.phone.engine.setAuto(1));
    await fresh.pc.changed(N, 'c');
    [chat] = await fresh.phone.check();
    assert.deepEqual([chat.name, chat.waiting, fresh.phone.tavern.imported], ['新', undefined, undefined]);

    const { pc, phone } = await rich();
    await phone.tavern.as(() => phone.engine.setAuto(1));
    pc.tavern.card(R).extensions.regex_scripts[0].replaceString = '改';
    pc.tavern.chats.get(`${R}|c`).push(say('还多了一句'));
    const { news } = await pass(pc, phone);
    assert.equal(news[0].ask, 'code');
    assert.equal(phone.tavern.card(R).extensions.regex_scripts[0].replaceString, 'x');
    assert.equal(phone.tavern.texts(R, 'c').length, 3);
});

test('自动同步遇到正在等回复、正在改消息：先不换，也不丢，忙完就收', async () => {
    const { phone, look, write } = await auto(1);
    await write(...lines(1, 6));
    phone.engine.hold = () => true;
    assert.deepEqual([(await look())[0].waiting, phone.tavern.texts(R, 'c').length], [true, 4]);
    phone.engine.hold = () => false;
    phone.engine.busy = () => true;
    assert.deepEqual([(await look())[0].waiting, phone.tavern.texts(R, 'c').length], [true, 4]);
    phone.engine.busy = () => false;
    assert.deepEqual(await look(), []);
    assert.equal(phone.tavern.texts(R, 'c').length, 6);
});

test('两台都开自动，插件互相改同一句话：收几次就停，人回来再收', async () => {
    const { pc, phone } = await auto(1);
    await pc.tavern.as(() => pc.engine.setAuto(1));
    const before = kept.size;
    const wrote = new Map();
    for (let i = 0; i < 20; i++) {
        for (const [one, other, who] of [[pc, phone, '电脑'], [phone, pc, '手机']]) {
            // 插件一看到不是自己写的，就改成自己的。
            const line = one.tavern.chats.get(`${R}|c`)[4];
            if (line.mes === wrote.get(one)) continue;
            line.mes = `${who}改${i}`;
            wrote.set(one, line.mes);
            await one.changed(R, 'c');
            await other.check();
        }
    }
    const sent = kept.size - before;
    assert.ok(sent > 4 && sent <= 12, String(sent));
    const waiting = [pc, phone].find((one) => one.engine.news.length);
    assert.equal(waiting.engine.news[0].waiting, true);
    await waiting.tavern.as(() => waiting.engine.check({ all: true }));
    assert.deepEqual(phone.tavern.texts(R, 'c'), pc.tavern.texts(R, 'c'));
    assert.deepEqual([phone.tavern.files(R), pc.tavern.files(R)], [['c'], ['c']]);
});

test('没开自动的照旧只提示；退出配对后还记得这个设置', async () => {
    const { phone, look, write } = await auto(0);
    await write(...lines(1, 9));
    const [chat] = await look({ all: true });
    assert.deepEqual([chat.waiting, phone.tavern.texts(R, 'c').length], [undefined, 4]);
    await phone.tavern.as(() => phone.engine.setAuto(3));
    await phone.tavern.as(() => phone.engine.leave());
    assert.equal(phone.tavern.disk.size && await phone.tavern.as(() => phone.store.get().auto), 3);
});
