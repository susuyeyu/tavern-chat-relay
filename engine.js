/**
 * 同步的规则：什么时候传、收到了怎么合、哪些已经送达。
 *
 * 原则只有一条：任何情况下都不丢本机的聊天。
 * 两边各聊各的时，本机那份先另存成「某某设备分支」，再换成收到的。
 */
import { fitImage, isNote, putTogether, takeApart } from './card.js';
import {
    compare, deriveKeys, deviceId, digest, digitsOf, fromBase64, isChat, isDigest, isNamed, isObject, itemId, lostLines, messagesOf,
    newCode, openChat, openNote, plain, randomId, sealChat, sealNote, shape, toBase64,
} from './core.js';
import {
    bookOf, headOf, howToMark, isDocId, isDocPiece, keepBoth, lineMark, lineMarks, lostTooMany, readBookParts, readDocs, readFitDocs, runsCode, withHead, writeBookParts,
} from './kit.js';
import { changesSince, isChange, mark, marksOf, merge, placesOf } from './parts.js';
import { Relay, RelayError } from './relay-client.js';
import * as tavern from './tavern.js';

const NAME = 'tavern-chat-relay';
const MAX_CARD = 5 * 1024 * 1024;
const CARD_SPARE = 64 * 1024;
const WORLD = JSON.stringify(['extensions', 'world']);
const SEED_CHATS = 2;
const union = (...lists) => [...new Set(lists.flatMap((list) => list ?? []))];

/** 本机记住多少个聊天的来历，每个聊天记多少个版本，记住多少份已经收过的。 */
const REMEMBER_CHATS = 300;
const REMEMBER_VERSIONS = 40;
const REMEMBER_SEEN = 200;
/** 换成收到的会丢掉这么多句以上，就先把本机那份另存一份。 */
const KEEP_IF_LOST = 5;
/** 说了新话、聊天又比这小（字数），就整份传：压缩后才几十 KB，对方那份对不上时也不用再要一次。 */
const SMALL_CHAT = 100_000;
/** 没说新话、只是插件改了点东西的，连着传这么多次就歇一歇，免得两台来回传个没完。 */
const SMALL_SENDS = 5;
const SMALL_REST_MS = 10 * 60_000;
/** 记住几个聊天每一句的指纹、几套资料的指纹，用来算哪里变了。 */
const REMEMBER_BASES = 12;
const REMEMBER_KITS = 40;

/**
 * past：两边确认过的版本，最后一个是眼下一致的那版。tries：传上去了、还没确认送达的版本。
 * seen：已经处理过的投递，中转站再拿来一次也不理。
 * base：聊天每一句的指纹。lines 是所有设备都有的那一版，near 是最近一次跟别的设备对上时的；只有两台时两样相同，不记 near。
 * docs：角色卡、世界书这些，每一块的指纹。marks、near 同上，of 是最近一次对上的时间，past 最后一个是那一版。
 * moved：base、docs、sent 里都有，从 lines、marks 那一版起动过哪几处，动过又改回来的也算。所有设备都有了就清空。
 * want：对不上、要请对方整份重传的，png 是角色卡那张图。small：只有小改动的上传连着传了几次。
 * got：每个聊天最近收下的是哪一次投递，下次上传时告诉对方。
 */
const EMPTY = {
    code: '', relay: '', secret: '', pending: false, label: '', seeded: 0, offset: 0,
    dirty: {}, sent: {}, past: {}, tries: {}, seen: [], alias: {}, cards: {}, later: {},
    base: {}, docs: {}, want: {}, asked: {}, small: {}, got: {},
    // 新聊天攒够几层就自动收下；0 是每次都问。只管这台设备。
    auto: 0,
};

/** 存在这台设备的浏览器里，不进酒馆的设置文件，导出设置或备份时不会带出去。 */
export const store = {
    key: NAME,
    use(tag) {
        this.key = tag ? `${NAME}:${tag}` : NAME;
    },
    get() {
        try {
            return { ...structuredClone(EMPTY), ...JSON.parse(localStorage.getItem(this.key) ?? '{}') };
        } catch {
            return structuredClone(EMPTY);
        }
    },
    change(edit) {
        const data = this.get();
        edit(data);
        for (const [list, most] of [[data.past, REMEMBER_CHATS], [data.tries, REMEMBER_CHATS], [data.asked, REMEMBER_CHATS], [data.small, REMEMBER_CHATS], [data.got, REMEMBER_CHATS], [data.base, REMEMBER_BASES], [data.docs, REMEMBER_KITS]]) {
            const names = Object.keys(list);
            for (const name of names.slice(0, Math.max(0, names.length - most))) delete list[name];
        }
        data.seen = data.seen.slice(-REMEMBER_SEEN);
        try {
            localStorage.setItem(this.key, JSON.stringify(data));
        } catch {
            // 浏览器给的地方不够了：指纹可以不要，大不了下次整份传。
            Object.assign(data, { base: {}, docs: {} });
            localStorage.setItem(this.key, JSON.stringify(data));
        }
        return data;
    },
    clear() {
        const { label, relay, welcomed, auto } = this.get();
        localStorage.setItem(this.key, JSON.stringify({ label, relay, welcomed, auto }));
    },
};

/** 把几个版本接到来历后面；重复的只留最后一次，太久远的忘掉。 */
const extend = (list = [], ...more) => [...new Set([...list, ...more].reverse())].reverse().slice(-REMEMBER_VERSIONS);

/** 两边在这一版上一致了。 */
function agree(data, item, ...versions) {
    const past = extend(data.past[item], ...versions);
    // 重新放到最后，经常聊的不会先被忘掉。
    delete data.past[item];
    data.past[item] = past;
    delete data.tries[item];
}

/** 记到最后面，常用的不会先被忘掉。 */
function remember(list, name, value) {
    delete list[name];
    list[name] = value;
}

/** 聊天资料跟着聊天走，其余的跟着角色走。 */
const placeOf = (id, item, canon) => (id === 'head' ? item : canon);
const docOf = (data, id, item, canon) => data.docs[placeOf(id, item, canon)]?.[id];
function setDoc(data, id, item, canon, state) {
    const place = placeOf(id, item, canon);
    remember(data.docs, place, { ...data.docs[place], [id]: state });
}
/**
 * 传出去的这一份，对方收到了：在这一版上一致。
 * all：是不是所有设备都有了。还有设备没拿到时，base 和 marks 不能往前走，以后传的改动要从它有的那版算起。
 */
function delivered(data, item, sent, all) {
    agree(data, item, sent.digest);
    const base = data.base[item];
    if (!all) remember(data.base, item, { at: 0, lines: [], ...base, near: sent.lines, moved: union(base?.moved, sent.moved) });
    else if (!(base?.at >= sent.time)) remember(data.base, item, { at: sent.time, lines: sent.lines });
    for (const [id, { now, marks, moved }] of Object.entries(sent.docs)) {
        const state = docOf(data, id, item, sent.canon);
        // 后来又跟对方对上过更新的一版，这一版就不算了。
        if (state?.of >= sent.time) continue;
        const tries = state?.tries ?? [];
        setDoc(data, id, item, sent.canon, {
            at: all ? sent.time : state?.at ?? 0, of: sent.time, past: extend(state?.past, now), tries: tries.slice(tries.indexOf(now) + 1),
            ...(all ? { marks: marks ?? state?.marks } : { marks: state?.marks, near: marks ?? state?.near, moved: union(state?.moved, moved) }),
        });
    }
    if (sent.card && all) data.cards[sent.canon] = Date.now() + data.offset;
}

/** 这份资料最近一次传出去、或跟别的设备对上时，是哪一版。 */
function latestOf(data, id, item, canon) {
    const state = docOf(data, id, item, canon);
    const flying = Object.entries(data.sent).filter(([key, sent]) => sent.docs[id] && !(state?.of >= sent.time) && (id === 'head' ? key === item : sent.canon === canon));
    const [, newest] = flying.sort(([, a], [, b]) => a.time - b.time).at(-1) ?? [];
    return newest ? newest.docs[id].now : state?.past.at(-1);
}

const printOfDoc = (id, parts) => mark(marksOf(parts, howToMark(id)));
const pastOfDoc = (state) => [...(state?.past ?? []), ...(state?.tries ?? [])];

/** 对方那句跟本机这句说的一样，只是附带的东西不同：没动过的一边听动过的，都动过就合在一起。 */
const sameText = (a, b) => JSON.stringify(shape(a)) === JSON.stringify(shape(b));
function mergeLine(theirs, mine, base) {
    if (!mine || !sameText(theirs, mine)) return theirs;
    const [a, b] = [lineMark(mine), lineMark(theirs)];
    if (a === b || (base && base === b)) return mine;
    if (base === a) return theirs;
    return { ...mine, ...theirs, extra: { ...mine.extra, ...theirs.extra } };
}

const isPrint = (value) => typeof value === 'string' && value.length > 0 && value.length <= 40;
const isPrints = (list) => Array.isArray(list) && list.length <= 2 * REMEMBER_VERSIONS && list.every(isPrint);
const isDocs = (docs) => isObject(docs) && Object.keys(docs).length <= 40 && Object.entries(docs).every(([id, doc]) => isDocId(id)
    && isChange(doc) && isPrint(doc.now) && isPrints(doc.past)
    && Object.entries(doc.set).every(([path, [, value]]) => isDocPiece(id, JSON.parse(path), value)));
const isLines = (lines) => isObject(lines) && Number.isSafeInteger(lines.size) && lines.size > 0 && lines.size <= 200_000 && isObject(lines.set)
    && Object.keys(lines.set).every((i) => /^\d{1,6}$/.test(i)) && isChat([{}, ...Object.values(lines.set)]) && Object.values(lines.set).every((line) => 'mes' in line);
const isWant = (want) => Array.isArray(want) && want.length <= 42 && want.every((id) => typeof id === 'string' && (['chat', 'png'].includes(id) || isDocId(id)));

/** 本机没有这个角色，对方也没带卡来。asked 是已经请对方补传。 */
export class NoCardError extends Error {
    constructor(name, asked) {
        super('no_card');
        this.code = 'no_card';
        this.character = name;
        this.asked = asked;
    }
}

/** 另存一本世界书用的名字。 */
const spareBook = (name, word) => {
    let start = [...name];
    while (new Blob([start.join('')]).size > 150) start = start.slice(0, -1);
    return `${start.join('').trim()} (${fileSafe(word)} ${stamp()}-${randomId().slice(0, 3)})`;
};

const fileSafe = (text) => text.replace(/[\\/:*?"<>|\x00-\x1f.]/g, '').trim();

const stamp = (time = new Date()) => {
    const two = (n) => String(n).padStart(2, '0');
    return `${two(time.getMonth() + 1)}${two(time.getDate())}-${two(time.getHours())}${two(time.getMinutes())}${two(time.getSeconds())}`;
};

export class Engine {
    keys = null;
    relay = null;
    me = '';
    devices = [];
    requests = [];
    openUntil = 0;
    news = [];
    uploadsLeft = Infinity;
    /** 今天上传的次数用完了。 */
    tired = false;
    /** 中转站上还没收的是哪几个聊天。对方有更新的一份在等着时，先收再传。 */
    unread = new Set();
    /** 看过内容、要等人点头的投递，记下问什么，免得每次检查都重新下载。 */
    asks = new Map();
    /** 自动同步时，没有新楼层、只是改了字的，连着收了几次。两台的插件互相改字时靠它停下。 */
    edits = new Map();
    /** 上次传东西是什么时候，那一次传了哪几个聊天。 */
    lastUpload = 0;
    justSent = [];
    onChange = () => {};

    /** 只有两台时，对方有了就是都有了。 */
    get duo() {
        return this.devices.length <= 2;
    }

    get paired() {
        return Boolean(store.get().code);
    }

    /** 已经填了配对码，还在等别的设备点「允许」。 */
    get pending() {
        return store.get().pending;
    }

    /** 新聊天攒够几层就自动收下，0 是每次都问。之前要问人的重新看一遍。 */
    setAuto(count) {
        store.change((data) => { data.auto = count; });
        this.asks.clear();
    }

    get digits() {
        return this.me && digitsOf(this.me);
    }

    /** 同一时间只做一件事；同一个浏览器开了几个酒馆页面也不会抢着写。 */
    async alone(work) {
        if (navigator.locks) return navigator.locks.request(store.key, work);
        this.queue = (this.queue ?? Promise.resolve()).catch(() => {}).then(work);
        return this.queue;
    }

    async connect() {
        const { code, relay, secret } = store.get();
        if (!code) return false;
        const session = `${code}|${relay}|${secret}`;
        if (this.session !== session) {
            this.keys = await deriveKeys(code);
            this.relay = new Relay(relay, this.keys, secret);
            this.me = await deviceId(secret);
            this.session = session;
        }
        return true;
    }

    // ---- 配对 ----

    async pair(relayAddress, label, code = null) {
        const create = code === null;
        const chosen = code ?? newCode();
        const secret = randomId();
        const keys = await deriveKeys(chosen);
        const relay = new Relay(relayAddress, keys, secret);
        const { pending } = await relay.join(await sealNote(keys, `label|${await deviceId(secret)}`, label), create);
        store.clear();
        store.change((data) => Object.assign(data, { code: chosen, relay: relayAddress, secret, label, pending: Boolean(pending) }));
        await this.check();
        return chosen;
    }

    async rename(label) {
        await this.connect();
        await this.relay.join(await sealNote(this.keys, `label|${this.me}`, label), false);
        store.change((data) => { data.label = label; });
        await this.check();
    }

    /** 只让这台退出。 */
    async leave() {
        await this.connect();
        await this.relay.removeDevice(this.me).catch((error) => {
            if (error.code !== 'no_space') throw error;
        });
        this.reset();
    }

    /** 打开配对通道，过时自动关。通道关着时，谁拿着码都连不进来。 */
    async openDoor() {
        await this.connect();
        await this.guard(() => this.relay.open());
        await this.check();
    }

    async closeDoor() {
        await this.connect();
        await this.guard(() => this.relay.close());
        await this.check();
    }

    /**
     * 允许屏幕上显示这个数字的设备加入。没有正好对上一台时返回 false。
     * 要照着输入，而不是点一下「允许」：别人同时来申请时，手快也不会放错人。
     */
    async approve(digits) {
        await this.check();
        const matches = this.requests.filter((request) => request.digits === digits);
        if (matches.length !== 1) return false;
        await this.relay.approve(matches[0].id);
        await this.check();
        return true;
    }

    /** 移除一台设备，或拒绝一个申请。 */
    async removeDevice(device) {
        await this.connect();
        await this.relay.removeDevice(device);
        await this.check();
    }

    /** 整组作废：中转站上的东西全删，旧配对码不能再用。 */
    async destroy() {
        await this.connect();
        await this.relay.erase().catch((error) => {
            if (error.code !== 'no_space') throw error;
        });
        this.reset();
    }

    reset() {
        store.clear();
        this.session = null;
        this.keys = null;
        this.relay = null;
        this.me = '';
        this.devices = [];
        this.requests = [];
        this.openUntil = 0;
        this.news = [];
        this.onChange();
    }

    // ---- 本机有改动 ----

    /** force：就算看着没变也要传。 */
    async markChanged(avatar, file, at = Date.now(), force = false) {
        if (!await this.connect()) return;
        const { alias, offset } = store.get();
        const name = tavern.nameOf(avatar);
        if (name === null) return;
        if (!isNamed({ avatar: alias[avatar] ?? avatar, file, name })) return void this.onSkip?.(name, 'bad_name');
        const item = await itemId(this.keys, alias[avatar] ?? avatar, file);
        store.change((data) => {
            data.dirty[item] = { avatar, file, at: at + offset, ...((force || data.dirty[item]?.force) && { force: true }) };
            const names = Object.keys(data.dirty).sort((a, b) => data.dirty[b].at - data.dirty[a].at);
            for (const name of names.slice(30)) delete data.dirty[name];
        });
    }

    /** 这个聊天上次传出去或收下时的样子；从没同步过的是 undefined。 */
    async known(avatar, file) {
        if (!await this.connect()) return undefined;
        const { alias, sent, past } = store.get();
        const item = await itemId(this.keys, alias[avatar] ?? avatar, file);
        return sent[item]?.digest ?? past[item]?.at(-1);
    }

    /**
     * 跟上次传出去或收下的比：'text' 说的话变了，'more' 只是附带的资料变了，null 没变。
     * 从没同步过的是 undefined。
     */
    async drift(avatar, file, chat = null) {
        if (!await this.connect()) return undefined;
        const data = store.get();
        const canon = data.alias[avatar] ?? avatar;
        const item = await itemId(this.keys, canon, file);
        if (!data.sent[item] && !data.past[item]) return undefined;
        const now = chat ?? await tavern.peekChat(avatar, file);
        return this.compareWithLast(data, item, canon, await digest(now), lineMarks(now), (await readFitDocs(avatar, now)).docs);
    }

    /** 同步过的角色里，哪些用着这本世界书。返回它们各自最后聊的那个聊天。 */
    usersOf(book) {
        const { alias, docs } = store.get();
        return Object.keys(docs).filter((canon) => Object.keys(docs[canon]).some((id) => bookOf(id) === book))
            .map((canon) => tavern.lastChatOf(Object.keys(alias).find((local) => alias[local] === canon && tavern.exists(local)) ?? canon)).filter(Boolean);
    }

    compareWithLast(data, item, canon, print, lines, docs) {
        const sent = data.sent[item];
        if (print !== (sent?.digest ?? data.past[item]?.at(-1))) return 'text';
        const base = data.base[item];
        const last = sent?.lines ?? base?.near ?? base?.lines;
        if (last && mark(last) !== mark(lines)) return 'more';
        return [...docs].some(([id, parts]) => latestOf(data, id, item, canon) !== printOfDoc(id, parts)) ? 'more' : null;
    }

    // ---- 看看中转站 ----

    /** 返回这台设备还没有的聊天，同时把该传的传上去。send 为 false 时，只传对方等着要的。 */
    /** send 为 false 时只收不传。all：自动同步时，没攒够层数的也收下。 */
    async check({ send = true, all = false } = {}) {
        return this.alone(async () => {
            if (!await this.connect()) return [];
            const state = await this.guard(() => this.relay.state());
            if (state.pending !== this.pending) store.change((data) => { data.pending = state.pending; });
            if (state.pending) {
                this.onChange();
                return [];
            }
            const named = (list) => Promise.all(list.map(async (device) => ({
                ...device,
                me: device.id === this.me,
                label: plain(await openNote(this.keys, `label|${device.id}`, device.label).catch(() => ''), 20) || '未知设备',
            })));
            this.openUntil = state.open ? state.open - (state.now - Date.now()) : 0;
            this.uploadsLeft = state.uploadsLeft;
            this.devices = await named(state.devices);
            this.requests = state.requests.map(({ id }) => ({ id, digits: digitsOf(id) }));
            store.change((data) => { data.offset = state.now - Date.now(); });
            this.settle(state);
            this.unread = new Set(state.chats.filter((chat) => !chat.done && !chat.held).map((chat) => chat.item));
            this.news = (await Promise.all(state.chats.filter((chat) => !chat.done && !chat.held).map((chat) => this.look(chat)))).filter(Boolean);
            await this.takeQuietly(all);
            if (this.devices.length > 1) {
                const epoch = Math.max(...this.devices.filter((device) => !device.me).map((device) => device.joined));
                await this.seed(epoch);
                await this.upload(state, epoch, send);
            }
            this.onChange();
            return this.news;
        });
    }

    /** 看一眼有什么可收的。收过的、不像样的，直接回一声「收到」，不打扰人。 */
    async look(chat) {
        const meta = await openNote(this.keys, `meta|${chat.item}|${chat.rev}`, chat.meta).catch(() => null);
        if (!meta) return null;
        const usable = !store.get().seen.includes(chat.rev) && isNamed(meta) && isDigest(meta.digest) && Number.isSafeInteger(meta.count)
            && await itemId(this.keys, meta.avatar, meta.file) === chat.item;
        if (!usable) {
            await this.gotIt(chat.item, chat.rev);
            return null;
        }
        const from = this.devices.find((device) => device.id === chat.sender)?.label ?? '另一台设备';
        const { avatar, file, name, count, digest: print } = meta;
        const number = (value) => (Number.isSafeInteger(value) && value > 0 ? value : 0);
        const more = { request: meta.request === true, books: number(meta.books), card: number(meta.card) };
        return { avatar, file, name, count, digest: print, ...more, item: chat.item, rev: chat.rev, at: chat.at - store.get().offset, from };
    }

    async gotIt(item, rev) {
        this.unread.delete(item);
        this.asks.delete(rev);
        await this.guard(() => this.relay.got(item, rev)).catch((error) => {
            if (error.code !== 'gone') throw error;
        });
    }

    /**
     * 说的话本机都有，只是世界书、插件数据这些变了：不用问，直接换上变了的那几处。
     * 会让新代码运行的，和两边都改过角色卡的，留着问人。
     * 开了自动同步时，说的话变了也直接换，没攒够层数的先等着（waiting）。
     */
    async takeQuietly(all) {
        const { past, tries, auto } = store.get();
        for (const chat of [...this.news]) {
            const mine = messagesOf(await this.peekLocal(chat));
            const heard = chat.request || [...(past[chat.item] ?? []), ...(tries[chat.item] ?? [])].includes(chat.digest);
            // 对方那份只是本机的前半段，也算都有：重新配对后，旧的那台先传时就是这样。也可能是对方删掉了最后几句。
            const known = heard || (chat.count > 0 && await digest(mine.slice(0, chat.count)) === chat.digest);
            if (!known && !auto) continue;
            if (this.asks.has(chat.rev)) {
                chat.ask = this.asks.get(chat.rev);
                continue;
            }
            const drop = () => { this.news = this.news.filter((other) => other !== chat); };
            // 这次先不换：本机都有的不用提，说的话变了的留在列表里，但不弹出来。
            const later = () => { if (known) drop(); else chat.waiting = true; };
            const floors = Math.abs(chat.count - mine.length);
            const edits = all ? 0 : this.edits.get(chat.item) ?? 0;
            const enough = known || all || (auto === 1 ? floors > 0 || edits < SMALL_SENDS : floors >= auto);
            if (!enough || this.hold?.()) {
                later();
                continue;
            }
            try {
                const result = await this.take(chat, heard || !auto ? { quiet: true } : { auto: true });
                if (!known) this.edits.set(chat.item, floors ? 0 : edits + 1);
                if (result?.ask) {
                    // 只是说的话变了，照平常那样提示就行。
                    chat.ask = result.ask === 'text' ? null : result.ask;
                    this.asks.set(chat.rev, chat.ask);
                    continue;
                }
                drop();
                if (result) this.onQuiet?.(result);
            } catch (error) {
                later();
                console.warn('[聊天接力] 没换上，下次再试', error);
            }
        }
    }

    /** 按中转站的回执，记下哪些已经送达；没送到就被清掉的，重新排队。 */
    settle(state) {
        const chats = new Map(state.chats.map((chat) => [chat.item, chat]));
        store.change((data) => {
            for (const [item, sent] of Object.entries(data.sent)) {
                const chat = chats.get(item);
                if (chat?.rev === sent.rev && !chat.done) continue;
                if (chat?.rev === sent.rev) delivered(data, item, sent, true);
                else if (!chat) data.dirty[item] ??= { avatar: sent.avatar, file: sent.file, at: sent.at };
                // 被对方新传的一份顶掉了：收没收到，那份里会写明，看过再说。
                else if (!chat.done && !chat.held) continue;
                delete data.sent[item];
            }
            for (const item of Object.keys(data.later)) if (chats.get(item)?.rev !== data.later[item]) delete data.later[item];
        });
    }

    /** 连上一台新设备时，把最近的两个聊天先送过去。别的设备早就有的，也为它再传一次。 */
    async seed(epoch) {
        const { seeded } = store.get();
        if (seeded >= epoch) return;
        for (const chat of await tavern.recentChats(SEED_CHATS)) {
            await this.markChanged(chat.avatar, chat.file, Math.min(chat.at || Date.now(), Date.now()), seeded > 0);
        }
        store.change((data) => { data.seeded = epoch; });
    }

    async upload(state, epoch, send) {
        if (send) this.tired = false;
        this.justSent = [];
        const queue = Object.entries(store.get().dirty).sort(([, a], [, b]) => b.at - a.at);
        for (const [item, entry] of queue) {
            // 对方有更新的一份在等着，先收再传。
            if (this.unread.has(item) || (!send && !entry.force)) continue;
            try {
                const sent = await this.uploadOne(item, entry, epoch, state.maxBytes);
                if (sent === false) this.clean(item, entry);
                if (!sent) continue;
                this.lastUpload = Date.now();
                this.justSent.push({ avatar: entry.avatar, file: entry.file });
            } catch (error) {
                this.tired = error.code === 'slow_down';
                if (this.tired || error.code === 'full' || error.code === 'alone') break;
                if (error.code === 'newer_waiting') continue;
                if (error.code === 'too_large' || error.code === 'bad_chat') {
                    this.clean(item, entry);
                    this.onSkip?.(tavern.nameOf(entry.avatar) ?? entry.file, error.code);
                    continue;
                }
                if (error instanceof RelayError) throw error;
                // 这一个聊天读不出来，不耽误别的；下次再试。
                console.warn('[聊天接力] 读取失败', error);
            }
        }
    }

    /** 传完就不算有改动了；上传期间又聊了新的，就留着下次再传。 */
    clean(item, entry) {
        store.change((data) => {
            if (data.dirty[item]?.at === entry.at) delete data.dirty[item];
        });
    }

    /** 传了返回 true；没什么可传的返回 false；小改动传得太勤、先等等的返回 null。 */
    async uploadOne(item, entry, epoch, maxBytes) {
        const { avatar, file, at } = entry;
        if (!tavern.exists(avatar)) return entry.card ? this.request(item, entry, { avatar, ...entry.card }, store.get().want[item] ?? []) : false;
        const chat = await tavern.readChat(avatar, file);
        const data = store.get();
        const canon = data.alias[avatar] ?? avatar;
        if (!tavern.spokenIn(chat)) return data.want[item]?.length
            ? this.request(item, entry, { avatar: canon, name: tavern.nameOf(avatar), print: await tavern.printOf(avatar) }, data.want[item]) : false;
        if (!isChat(chat)) throw new RelayError('bad_chat');
        const [print, lines, { docs, odd }] = [await digest(chat), lineMarks(chat), await readFitDocs(avatar, chat)];
        if (odd.length) this.onSkip?.(tavern.nameOf(avatar), 'odd_kit');
        const want = data.want[item] ?? [];
        const drift = this.compareWithLast(data, item, canon, print, lines, docs);
        const urgent = want.length > 0 || entry.force;
        if (!drift && !urgent) return false;
        const small = data.small[item] ?? { count: 0, at: 0 };
        if (drift === 'more' && !urgent && small.count >= SMALL_SENDS && Date.now() - small.at < SMALL_REST_MS) return null;

        const time = Date.now() + data.offset;
        const value = {
            v: 2, avatar: canon, name: tavern.nameOf(avatar), file, print: await tavern.printOf(avatar), text: print,
            past: [...(data.past[item] ?? []), ...(data.tries[item] ?? [])], docs: {}, got: data.got[item], time,
        };
        if (want.length) value.want = want;
        const base = data.base[item]?.at > epoch ? data.base[item] : null;
        // 上一份还没等到所有设备都收下的，它动过的地方这次也带上。
        const flying = data.sent[item];
        const moved = base ? this.movedLines(lines, base, flying?.moved) : [];
        Object.assign(value, this.packChat(chat, base && moved, drift === 'text'));
        const sentDocs = {};
        for (const [id, parts] of docs) {
            const state = docOf(data, id, item, canon);
            const marks = marksOf(parts, howToMark(id));
            const now = mark(marks);
            const shared = (state?.at > epoch && state.marks) || null;
            // 没变的也写明眼下是哪一版，对方才知道自己缺没缺。
            const same = shared && [shared, state.near ?? shared].every((one) => mark(one) === now);
            const change = changesSince(parts, shared, howToMark(id), state?.near ?? shared, union(state?.moved, flying?.docs[id]?.moved));
            value.docs[id] = { now, past: pastOfDoc(state).slice(same ? -10 : -REMEMBER_VERSIONS), full: !shared, ...change };
            sentDocs[id] = { now, ...(!same && { marks }), ...(shared && { moved: placesOf(change) }) };
        }
        let card = null;
        const owes = !(data.cards[canon] > epoch);
        if (owes) {
            try {
                const { image, note } = await takeApart(await tavern.exportCard(avatar));
                card = await fitImage(image, MAX_CARD);
                if (card) Object.assign(value, { card: toBase64(card), note });
            } catch (error) {
                console.warn('[聊天接力] 角色卡没带上', error);
            }
        }
        const rev = randomId();
        let body = await sealChat(this.keys, item, rev, value);
        // 太大就先把图片缩到放得下，再不行不带图片，最后只带聊天。
        if (body.length > maxBytes && card) {
            // 图片压不动，它占多大就是多大。留一点余地。
            const small = await fitImage(card, maxBytes - (body.length - card.length) - CARD_SPARE).catch(() => null);
            if (small) {
                value.card = toBase64(small);
                body = await sealChat(this.keys, item, rev, value);
            }
        }
        for (const key of ['card', 'docs']) {
            if (body.length <= maxBytes || !value[key]) continue;
            if (key === 'docs') {
                this.onSkip?.(value.name, 'big_kit');
                // 去掉以后就没东西可传了，不用白传一次。
                if (drift === 'more' && !urgent && !value.chat && !value.lines) return false;
            }
            value[key] = key === 'docs' ? {} : undefined;
            if (key === 'card') delete value.note;
            body = await sealChat(this.keys, item, rev, value);
        }
        if (body.length > maxBytes) throw new RelayError('too_large');
        if (owes && !value.card) this.onSkip?.(value.name, 'big_card');
        const pieces = (test) => Object.entries(value.docs).filter(([id]) => test(id)).reduce((sum, [, doc]) => sum + Object.keys(doc.set).length, 0);
        const meta = await sealNote(this.keys, `meta|${item}|${rev}`, {
            name: value.name, file, count: messagesOf(chat).length, avatar: canon, digest: print, books: pieces(bookOf), card: pieces((id) => id === 'card'),
        });
        await this.guard(() => this.relay.put(item, rev, at, meta, body));
        store.change((next) => {
            next.tries[item] = extend(next.tries[item], print);
            for (const id of Object.keys(sentDocs)) {
                if (!value.docs[id]) {
                    delete sentDocs[id];
                    continue;
                }
                const state = docOf(next, id, item, canon);
                setDoc(next, id, item, canon, { at: 0, past: [], ...state, tries: extend(state?.tries, sentDocs[id].now) });
            }
            next.sent[item] = { rev, digest: print, avatar, canon, file, at, time, card: Boolean(value.card), lines, moved, docs: sentDocs };
            remember(next.small, item, drift === 'text' ? { count: 0, at: 0 } : { count: small.count + 1, at: Date.now() });
            delete next.want[item];
            if (next.dirty[item]?.at === at) delete next.dirty[item];
        });
        return true;
    }

    /** 本机还没有这个聊天，或者连角色都没有：什么也不带，光请对方整份传。 */
    async request(item, { file, at }, { avatar, name, print }, want) {
        const rev = randomId();
        const text = await digest([]);
        const meta = await sealNote(this.keys, `meta|${item}|${rev}`, { name, file, count: 0, avatar, digest: text, request: true });
        const value = { v: 2, avatar, name, file, print, text, past: [], docs: {}, want, request: true, time: Date.now() + store.get().offset };
        await this.guard(async () => this.relay.put(item, rev, at, meta, await sealChat(this.keys, item, rev, value)));
        store.change((data) => {
            delete data.want[item];
            if (data.dirty[item]?.at === at) delete data.dirty[item];
        });
        return true;
    }

    /** 从 base 起动过哪几句，动过又改回来的、已经删掉的也算。 */
    movedLines(lines, base, flying) {
        const olds = [base.lines, base.near ?? base.lines];
        const size = Math.max(lines.length, ...olds.map((old) => old.length));
        return union(base.moved, flying, Array.from({ length: size }, (_, i) => i).filter((i) => olds.some((old) => old[i] !== lines[i])));
    }

    /** 一句没变就不带聊天；说了新话的小聊天整份带；其余只带动过的那几句。moved 是 null 就是不知道，整份带。 */
    packChat(chat, moved, spoke) {
        const messages = messagesOf(chat);
        const { chat_metadata, ...head } = headOf(chat);
        const whole = { chat: [head, ...messages] };
        if (!moved) return whole;
        if (moved.length === 0) return {};
        if (spoke && JSON.stringify(messages).length < SMALL_CHAT) return whole;
        return { lines: { size: messages.length, set: Object.fromEntries(moved.filter((i) => i < messages.length).map((i) => [i, messages[i]])) } };
    }

    // ---- 收 ----

    /** 本机的同一个聊天；没有时是空的。 */
    async peekLocal({ avatar, name, file }) {
        const { alias } = store.get();
        const local = Object.keys(alias).find((candidate) => alias[candidate] === avatar && tavern.exists(candidate)) ?? avatar;
        return tavern.nameOf(local) === name ? tavern.peekChat(local, file).catch(() => []) : [];
    }

    /** 另存一份时用的名字。原名太长就截短，不然酒馆会把后面区分用的时间截掉。 */
    async spareName(avatar, file, word) {
        let start = [...file];
        while (new Blob([start.join('')]).size > 150) start = start.slice(0, -1);
        const name = `${start.join('').trim()} (${fileSafe(store.get().label)}${word} ${stamp()})`;
        return (await tavern.peekChat(avatar, name)).length ? `${name} ${randomId().slice(0, 4)}` : name;
    }

    /**
     * 收下一个聊天。返回 { verdict, avatar, file, name, copy, … }；已经收过的返回 null。
     * 返回 { ask } 表示要先问人，这时本机什么都没动；人同意了再带上 allow 来一次。
     */
    async receive(chat, options) {
        return this.alone(async () => {
            await this.connect();
            return this.take(chat, options);
        });
    }

    /**
     * quiet：没人点过「同步」，说过的话要变就不动，留着问。
     * auto：自动同步，对方只是接着本机往下聊的就换；新角色、两边都聊过、一下少了很多句的，还是留着问。
     */
    async take({ item, rev }, { allow = false, quiet = false, auto = false } = {}) {
        if (store.get().seen.includes(rev)) return null;
        const value = await openChat(this.keys, item, rev, await this.guard(() => this.relay.get(item, rev))).catch((error) => {
            // 打不开是传输或中转站的问题，留着；能打开却不像样，才是那台设备的问题。
            if (error instanceof RelayError || error.code === 'damaged' || error.name === 'OperationError') throw error;
            return null;
        });
        const card = this.readCard(value?.card);
        const valid = value?.v === 2 && isNamed(value) && isDigest(value.text) && card !== false && (value.note === undefined || (card && isNote(value.note))) && isDocs(value.docs)
            && Array.isArray(value.past) && value.past.length <= 2 * REMEMBER_VERSIONS && value.past.every(isDigest)
            && (value.want === undefined || isWant(value.want)) && (value.lines === undefined || isLines(value.lines))
            && (value.chat === undefined || (isChat(value.chat) && await digest(value.chat) === value.text))
            && await itemId(this.keys, value.avatar, value.file) === item;
        if (!valid) {
            store.change((data) => { data.seen.push(rev); });
            this.news = this.news.filter((chat) => chat.rev !== rev);
            await this.gotIt(item, rev);
            throw new RelayError('bad_chat');
        }

        const { alias } = store.get();
        let avatar = Object.keys(alias).find((local) => alias[local] === value.avatar && tavern.exists(local))
            ?? await tavern.findCharacter(value);
        if (value.request) {
            if (avatar) await this.sendWhole(item, value, avatar);
            store.change((data) => { data.seen.push(rev); });
            await this.gotIt(item, rev);
            return { verdict: 'request', avatar, file: value.file, name: plain(value.name, 40), copy: null, backup: false, lost: 0, books: 0, card: 0, saved: [] };
        }
        const isNew = !avatar;
        if (isNew && auto) return { ask: 'text' };
        let fresh = null;
        if (isNew) {
            if (!card) throw new NoCardError(plain(value.name, 40), !quiet && await this.askCard(item, rev, value));
            fresh = Object.keys(value.docs).map(bookOf).filter((book) => book && !tavern.hasBook(book));
            avatar = await tavern.importCard(value.note ? await putTogether(card, value.note) : card, value.avatar, value.file);
        }
        if (avatar !== value.avatar) store.change((data) => { data.alias[avatar] = value.avatar; });

        // 对方写明收到了本机上次传的，就不用再传。这话加了密，中转站编不出来。
        store.change((data) => {
            const sent = data.sent[item];
            if (!sent || value.got !== sent.rev) return;
            delivered(data, item, sent, this.duo);
            delete data.sent[item];
        });
        const saved = { names: [], fork: null };
        for (let round = 0; round < 3; round++) {
            const result = await this.apply(item, rev, value, { avatar, isNew, fresh, allow, quiet, auto, saved });
            if (result) return result;
        }
        throw new RelayError('moving');
    }

    /** 这一刻聊天和各份资料的样子，用来发现「正要换的时候，本机又变了」。正在等 AI 回复时不能动手。 */
    async snapshot(avatar, file) {
        if (this.busy?.()) throw new RelayError('moving');
        const chat = await tavern.nowChat(avatar, file);
        return mark([await digest(chat), lineMarks(chat), [...await readDocs(avatar, chat)].map(([id, parts]) => [id, printOfDoc(id, parts)])]);
    }

    async chatPrint(avatar, file) {
        if (this.busy?.()) throw new RelayError('moving');
        const chat = await tavern.nowChat(avatar, file);
        return mark([await digest(chat), lineMarks(chat)]);
    }

    /** 真正换上去。半路发现本机又变了就停手，返回 null，由外面重新算一遍。 */
    async apply(item, rev, value, { avatar, isNew, fresh, allow, quiet, auto, saved }) {
        const start = await this.snapshot(avatar, value.file);
        const time = Math.min(Number.isFinite(value.time) ? value.time : 0, Date.now() + store.get().offset + 60_000);

        // 先算好，再动手。
        const data = store.get();
        const canon = value.avatar;
        const mine = await tavern.readChat(avatar, value.file);
        const { verdict, theirs } = await this.weigh(mine, value, [...(data.past[item] ?? []), ...(data.tries[item] ?? [])]);
        if (quiet && (verdict === 'take' || verdict === 'both')) return { ask: 'text' };
        const lost = verdict === 'take' ? lostLines(mine, theirs) : 0;
        // 对方删几句、改几句很正常；一下少了很多，就先留一份本机的。
        const backup = lost > KEEP_IF_LOST || (lost > 1 && lost * 2 > messagesOf(mine).length);
        if (auto && (verdict === 'both' || backup)) return { ask: 'text' };
        const want = verdict === 'wait' ? ['chat'] : [];
        const plan = await this.planDocs(value.docs, { data, item, canon, avatar, fresh, mine, fork: verdict === 'both', want, time });
        if (!allow && !isNew) {
            const code = plan.filter((doc) => doc.code).map((doc) => doc.id);
            if (code.length) return { ask: 'code', what: code };
            if (plan.some((doc) => doc.id === 'card' && doc.clash.length)) return { ask: 'card' };
        }

        if (plan.some((doc) => doc.book && doc.taken.length)) await tavern.letItSave();
        const print = await this.chatPrint(avatar, value.file);
        if (await this.snapshot(avatar, value.file) !== start) return null;
        await this.applyDocs(plan, { avatar, isNew, saved });
        if (await this.chatPrint(avatar, value.file) !== print) return null;
        let copy = null;
        if (verdict === 'both' || backup) {
            copy = await this.spareName(avatar, value.file, backup ? '备份' : '分支');
            const own = structuredClone(mine);
            if (own[0]?.chat_metadata) {
                own[0].chat_metadata.integrity = crypto.randomUUID();
                // 分出来的聊天用它自己那本世界书。
                if (saved.fork) own[0].chat_metadata.world_info = saved.fork;
            }
            await tavern.writeChat(avatar, copy, own);
        }
        const base = data.base[item]?.near ?? data.base[item]?.lines;
        const own = messagesOf(mine);
        // 本机说得更多时，话听本机的，同一句上附带的东西照样合。
        const lines = verdict === 'wait' ? own : verdict === 'keep'
            ? own.map((line, i) => { const other = value.lines ? value.lines.set[i] : theirs?.[i]; return other && sameText(other, line) ? mergeLine(other, line, base?.[i]) : line; })
            : theirs.map((line, i) => mergeLine(line, own[i], base?.[i]));
        const head = plan.find((doc) => doc.id === 'head');
        const first = mine.length ? headOf(mine) : headOf(value.chat);
        const next = head ? withHead([first, ...lines], head.parts) : [first, ...lines];
        if (verdict === 'take' || verdict === 'both' || head?.taken.length || mark(lineMarks(next)) !== mark(lineMarks(mine))) {
            if (lines.length) await tavern.writeChat(avatar, value.file, next);
        }

        const now = Date.now() + data.offset;
        store.change((after) => {
            after.seen.push(rev);
            remember(after.got, item, rev);
            if (verdict === 'keep') {
                // 本机的更新：记下对方那版是本机经历过的，传过去时对方就知道可以直接换。
                after.past[item] = extend(value.past, ...(after.past[item] ?? []), value.text);
            } else if (verdict !== 'wait') {
                agree(after, item, ...value.past, ...(after.tries[item] ?? []), value.text);
                delete after.dirty[item];
            }
            if (value.chat || (theirs && value.lines)) {
                // 没传过来的那几句，对方那边还是上次一致时的样子。
                const near = theirs.map((line, i) => (value.lines && !value.lines.set[i] && base?.[i]) || lineMark(line));
                const old = after.base[item];
                remember(after.base, item, this.duo ? { at: now, lines: near } : { at: 0, lines: [], ...old, near, moved: union(old?.moved, old && this.movedLines(near, old)) });
            }
            for (const doc of plan) {
                const state = docOf(after, doc.id, item, canon);
                // 本机连上次的样子都不记得，又在等完整的一份：等来了再记。
                if (doc.ask && !state?.past.length) continue;
                const marks = this.duo ? { at: now, marks: doc.shared } : { at: state?.at ?? 0, marks: state?.marks, near: doc.shared, moved: union(state?.moved, doc.moved) };
                setDoc(after, doc.id, item, canon, {
                    ...marks, of: Math.max(state?.of ?? 0, time), tries: [],
                    // 在等完整的一份时，不能记成收过这一版，不然等来了会当成旧的丢掉。
                    past: extend(state?.past, ...(state?.tries ?? []), ...(doc.ask ? [] : [...doc.past, doc.now])),
                });
            }
            if (want.length) after.want[item] = want;
            for (const id of want) if (id !== 'chat') after.asked[`${item}|${id}`] = value.docs[id].now;
            if (['take', 'both'].includes(verdict)) delete after.small[item];
            delete after.sent[item];
            delete after.later[item];
            if (this.devices.length === 2) after.cards[value.avatar] = now;
        });
        // 本机还有对方没有的，或者要请对方重传，就传回去。
        if (want.length || verdict === 'keep' || await this.drift(avatar, value.file)) await this.markChanged(avatar, value.file, Date.now(), want.length > 0);
        if (value.want?.length) await this.sendWhole(item, value, avatar);
        if (verdict === 'both') await this.markChanged(avatar, copy);
        this.news = this.news.filter((chat) => chat.item !== item);
        await this.gotIt(item, rev);
        this.onChange();
        const count = (test) => plan.filter((doc) => test(doc.id)).reduce((sum, doc) => sum + doc.taken.length, 0);
        return {
            verdict, avatar, file: value.file, name: plain(value.name, 40), copy, backup, lost, more: lines.length - own.length,
            books: count(bookOf), card: isNew ? 0 : count((id) => id === 'card'), saved: saved.names.filter(Boolean),
        };
    }

    /**
     * 本机没有这个角色：请对方连卡带聊天整份再传。同一份只请一次，返回有没有请。
     * 对方传不了卡时，这份就留着，等人自己导入角色卡。
     */
    async askCard(item, rev, value) {
        const { avatar, name, print, file, text, docs } = value;
        const { asked, offset } = store.get();
        if (typeof print !== 'string' || asked[`${item}|png`] === text) return false;
        store.change((data) => {
            data.seen.push(rev);
            data.asked[`${item}|png`] = text;
            data.want[item] = ['chat', 'png', ...Object.keys(docs)];
            data.dirty[item] = { avatar, file, at: Date.now() + offset, force: true, card: { name, print } };
        });
        this.news = this.news.filter((chat) => chat.item !== item);
        await this.gotIt(item, rev);
        return true;
    }

    /** 对方说它那边对不上：把它点名的几样整份再传一次。 */
    async sendWhole(item, { want, avatar: canon, file }, avatar) {
        store.change((data) => {
            for (const id of want) {
                if (id === 'chat') delete data.base[item];
                else if (id === 'png') delete data.cards[canon];
                else if (docOf(data, id, item, canon)) docOf(data, id, item, canon).at = 0;
            }
            // 上一份还没送到的也作废，不然会以为没什么可传。
            delete data.sent[item];
        });
        await this.markChanged(avatar, file, Date.now(), true);
    }

    /** 对方那份跟本机的比。只传了几句的，先在本机这份上拼出对方的全文，对不上就不用。 */
    async weigh(mine, value, ourPast) {
        const own = messagesOf(mine);
        let theirs = null;
        if (value.chat) {
            theirs = messagesOf(value.chat);
        } else if (value.lines) {
            const { size, set } = value.lines;
            const lines = Array.from({ length: Math.min(size, own.length + Object.keys(set).length) }, (_, i) => set[i] ?? own[i]);
            if (lines.length === size && lines.every(Boolean) && await digest(lines) === value.text) theirs = lines;
        } else if (await digest(mine) === value.text) {
            theirs = own;
        }
        if (theirs) return { theirs, verdict: await compare(mine, theirs, ourPast, value.past) };
        return { theirs, verdict: ourPast.includes(value.text) ? 'keep' : 'wait' };
    }

    /** 每一份资料要改哪几处。只算，不写。time 是对方传出这一份的时间。fresh：刚导入的角色，导入前本机没有的那几本书。 */
    async planDocs(docs, { data, item, canon, avatar, fresh, mine, fork, want, time }) {
        const own = await readDocs(avatar, mine);
        const plan = [];
        for (const [id, doc] of Object.entries(docs)) {
            const state = docOf(data, id, item, canon);
            const book = bookOf(id);
            const how = howToMark(id);
            const near = state?.near ?? state?.marks;
            const canAsk = data.asked[`${item}|${id}`] !== doc.now;
            // TauriTavern 导入卡时，会自己装上并绑好卡里内嵌的世界书。那是旧的，听对方传来的。
            let parts = fresh?.includes(book) ? null : own.get(id) ?? (book && await readBookParts(book)) ?? null;
            // 只来了几处改动，可本机根本没有这一本：请对方整本传。以前有过、对方也没改的，是人自己删的，不去要。
            if (!parts && !doc.full) {
                if (book && canAsk && (!state?.past.length || Object.keys(doc.set).length)) want.push(id);
                continue;
            }
            const before = parts ?? new Map();
            const print = printOfDoc(id, before);
            // 对方见过本机的哪一版。见过还传来以前的一版，是它改回去了；没见过的，只是它旧。
            const seen = [print, state?.past.at(-1)].some((version) => doc.past.includes(version));
            if (print !== doc.now && pastOfDoc(state).includes(doc.now) && (!seen || time < state.of)) continue;
            // 聊天分成两份时，本机新写进聊天世界书的归分出来的那份，不混进来。
            const forked = fork && book && headOf(mine).chat_metadata?.world_info === book && parts && (doc.full || near);
            if (forked) parts = new Map([...parts].filter(([path]) => near?.[path]));
            const stray = fresh && id === 'card' && !doc.set[WORLD] && parts?.has(WORLD);
            if (stray) parts = new Map([...parts].filter(([path]) => path !== WORLD));
            const { parts: after, taken, clash } = merge(parts ?? before, doc, near, how, seen, state?.marks);
            if (forked || stray) taken.push(...[...before.keys()].filter((path) => !after.has(path) && !taken.includes(path)));
            // 照对方写的改动，算出对方那份每一块的指纹；跟它说的对不上，就是本机漏过什么。
            const shared = doc.full ? {} : { ...near };
            for (const [path, [, value]] of Object.entries(doc.set)) shared[path] = how(value, path);
            for (const path of Object.keys(doc.gone)) delete shared[path];
            const missed = !doc.full && printOfDoc(id, after) !== doc.now && mark(shared) !== doc.now;
            // 对方没见过本机上次那版的，是它漏了，等它来要。
            const ask = missed && canAsk && (!state?.past.length || seen);
            if (ask) want.push(id);
            plan.push({
                id, book, before, parts: after, taken, shared, ask, moved: doc.full ? [] : placesOf(doc), now: doc.now, past: doc.past, forked: Boolean(forked), isNew: parts === null,
                clash: clash.filter(([path]) => id !== 'card' || !/^\["extensions","tavern_?helper","variables"/i.test(path)),
                code: taken.some((path) => doc.set[path] && runsCode(id, JSON.parse(path), doc.set[path][1], before.get(path))),
            });
        }
        return plan;
    }

    /** 照着算好的改。只写有变化的；世界书最先写，绑定它的后写。 */
    async applyDocs(plan, { avatar, isNew, saved }) {
        const { label } = store.get();
        const { names } = saved;
        for (const doc of plan.filter((one) => one.book && one.taken.length)) {
            if (doc.forked) {
                if (!saved.fork) {
                    const fork = spareBook(doc.book, `${label}分支`);
                    await writeBookParts(fork, doc.before);
                    saved.fork = fork;
                }
            } else {
                if (lostTooMany(doc.before, doc.parts)) {
                    const copy = spareBook(doc.book, `${label}备份`);
                    await writeBookParts(copy, doc.before);
                    names.push(copy);
                }
                keepBoth(doc.parts, doc.clash, label);
            }
            await writeBookParts(doc.book, doc.parts);
        }
        const card = plan.find((doc) => doc.id === 'card' && doc.taken.length);
        if (card) {
            if (card.clash.length && !isNew) names.push(await tavern.copyCard(avatar));
            await tavern.writeCard(avatar, card.parts, card.taken, await tavern.readCard(avatar));
        }
        const extra = plan.find((doc) => doc.id === 'extra' && doc.taken.length);
        if (extra) await tavern.setExtraBooks(avatar, [...extra.parts.keys()].map((path) => JSON.parse(path)[0]));
    }

    /** 没带角色卡是 null，带了但不像样是 false。 */
    readCard(text) {
        if (text === undefined) return null;
        if (typeof text !== 'string' || text.length > MAX_CARD * 1.4) return false;
        try {
            const bytes = fromBase64(text);
            return tavern.isPng(bytes) && bytes;
        } catch {
            return false;
        }
    }

    /** 这台被移除，或整组已作废时，清掉本机的配对。 */
    async guard(work) {
        try {
            return await work();
        } catch (error) {
            if (error.code === 'no_space') {
                const refused = this.pending;
                this.reset();
                this.onLost?.(refused);
            }
            throw error;
        }
    }
}
