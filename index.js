/** 聊天接力：界面和触发时机。 */
import { DEFAULT_RELAY } from './config.js';
import { digest, messagesOf, plain, readCode } from './core.js';
import { Engine, store } from './engine.js';
import { readRelayAddress } from './relay-client.js';
import { accountTag, ctx, openChatOf, openedChat, openedLines, peekChat } from './tavern.js';

const NAME = '聊天接力';
/** 停手 20 秒后上传；一直在聊时，至少隔 90 秒传一次，今天剩的次数少了就隔久一点。切走页面时马上传。 */
const QUIET_MS = 20_000;
const HIDDEN_MS = 2_000;
const uploadGap = () => (engine.uploadsLeft > 200 ? 90_000 : engine.uploadsLeft > 100 ? 4 * 60_000 : 10 * 60_000);
const POLL_MS = 2 * 60_000;
const PAIRING_POLL_MS = 4_000;
/** 这么久没动静，再动时就当人刚回来。 */
const AWAY_MS = 60_000;
const MOST_FLOORS = 100;

const engine = new Engine();
let panel = null;
let options = null;
let foot = null;
let asking = false;
let offering = false;
let uploadTimer = 0;
let lastError = '';
let lastCheck = 0;
let announced = '';
let pendingTimer = 0;
/** 已经说过没传成的，不重复说。 */
const told = new Set();
/** 这次检查有没有自动换过什么。 */
let updated = false;
/** 正打开的聊天，和上次看到它时的样子。 */
let opened = null;

const MESSAGES = {
    offline: '连不上中转站，请检查网络。聊天都在本机，联网后会自动补传。',
    // 码不存在和通道没开，中转站回答的是同一句，这里也不区分。
    no_space: '配对码错误。如果确定没打错，请在第一台设备上重新点「添加设备」。',
    too_many_requests: '申请加入的设备太多了。如果不是你自己点的，说明配对码泄露了，请在已配对的设备上点「全部作废」，换一个新码。',
    request_gone: '这个申请已经过期，请重新点「添加设备」，再到那台设备上输入配对码。',
    pending: '还在等已配对的设备输入这台的数字。',
    too_many_devices: '最多配对 8 台设备，请先移除不用的。',
    too_many_spaces: '今天新建的配对太多了，请明天再试。',
    too_large: '这个聊天太大，传不了。',
    slow_down: '今天传得太勤了，中转站让歇一歇，明天会自动补传。聊天都在本机，不会丢。',
    bad_chat: '另一台设备传来的一个聊天内容不对劲，已经跳过，本机的没动。',
    damaged: '内容解不开，可能传输时损坏，请在另一台设备重新聊一句再试。',
    gone: '这个聊天已经不在中转站了，请在另一台设备打开酒馆，它会重新上传。',
    busy: '中转站正忙，稍后会自动重试。',
    server_error: '中转站出错了，稍后会自动重试。',
    moving: '这个聊天正在变动，这次先没换，稍后会自动再试。本机的没动。',
    no_room: '这个浏览器没法隐藏酒馆的网址，为了不让中转站看到，没有连接。请换个浏览器试试。',
};
const explain = (error) => {
    if (error?.code === 'no_card') {
        return error.asked ? `这台还没有角色「${error.character}」，已经请另一台把角色卡传过来。那边开着酒馆的话，等一两分钟会再提示你同步。`
            : `这台没有角色「${error.character}」，另一台也没能把角色卡带过来。请在这台手动导入这张角色卡，再点「检查新聊天」。`;
    }
    const code = error?.name === 'OperationError' ? 'damaged' : error?.code;
    return Object.hasOwn(MESSAGES, code) ? MESSAGES[code] : '出错了，请稍后再试。';
};
const SKIPPED = {
    too_large: '的聊天太大，没有上传。',
    bad_name: '的文件名里有特殊符号，没法同步。',
    bad_chat: '的聊天文件格式不对，没有上传。',
    big_card: '的角色卡没能带过去。另一台没有这张卡的话，请在那边手动导入。',
    big_kit: '的角色卡和世界书太大，这次只传了聊天。',
    odd_kit: '的世界书或角色卡里有写法很特别的地方，那一份没有同步，聊天照常。',
};

// ---- 小工具 ----

function el(tag, props = {}, ...children) {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...children.filter((child) => child !== null && child !== undefined));
    return node;
}
const button = (text, onclick, extra = '') => el('div', { className: `menu_button menu_button_icon tcr-button ${extra}`, onclick }, text);
/** 提示里可能带着别的设备传来的名字，一律当文字显示，不管酒馆自己设没设。 */
const tell = (kind, text, options = {}) => toastr[kind](text, NAME, { ...options, escapeHtml: true });
const busy = () => document.body.dataset.generating === 'true';
const hidden = () => document.visibilityState === 'hidden';

function ago(time) {
    const minutes = Math.max(0, Math.round((Date.now() - time) / 60_000));
    if (minutes < 1) return '刚刚';
    if (minutes < 60) return `${minutes} 分钟前`;
    if (minutes < 24 * 60) return `${Math.round(minutes / 60)} 小时前`;
    return `${Math.round(minutes / 1440)} 天前`;
}

function guessLabel() {
    const agent = navigator.userAgent;
    if (/iPad/.test(agent)) return '平板';
    if (/Android|iPhone|Mobile/.test(agent)) return '手机';
    return '电脑';
}

async function copyText(text) {
    try {
        await navigator.clipboard.writeText(text);
    } catch {
        const area = el('textarea', { value: text, className: 'tcr-offscreen' });
        (document.querySelector('dialog[open]') ?? document.body).append(area);
        area.select();
        document.execCommand('copy');
        area.remove();
    }
    tell('success', '已复制');
}

async function popup(content, { ok, cancel = null, custom = [] }) {
    const { callGenericPopup, POPUP_TYPE } = ctx();
    asking = true;
    try {
        return await callGenericPopup(content, POPUP_TYPE.CONFIRM, '', {
            okButton: ok, cancelButton: cancel ?? false, customButtons: custom, allowVerticalScrolling: true,
        });
    } finally {
        asking = false;
    }
}

// ---- 配对 ----

function relayField() {
    const saved = store.get().relay || DEFAULT_RELAY;
    const input = el('input', { type: 'url', className: 'text_pole', value: saved, placeholder: 'https://…', autocomplete: 'off' });
    const box = el('details', { className: 'tcr-advanced', open: !saved },
        el('summary', {}, '中转站地址'),
        el('small', {}, DEFAULT_RELAY ? '用默认的就行；自己搭了中转站才需要改，两台设备要填一样的。' : '填你自己搭的，或者别人给你的中转站地址。两台设备要填一样的。'), input);
    return { box, read: () => readRelayAddress(input.value), empty: () => !input.value.trim() };
}

function labelField() {
    const input = el('input', { type: 'text', className: 'text_pole', maxLength: 20, value: store.get().label || guessLabel(), autocomplete: 'off' });
    return { box: el('label', { className: 'tcr-field' }, '这台设备叫什么', input), read: () => input.value.trim().slice(0, 20) || guessLabel() };
}

async function startFirst() {
    const label = labelField();
    const relay = relayField();
    const content = el('div', { className: 'tcr-popup' }, el('h3', {}, '生成配对码'),
        el('p', {}, '配对码就是钥匙。聊天会先在这台设备上加密再上传，中转站的主人也看不到内容。'), label.box, relay.box);
    if (await popup(content, { ok: '生成', cancel: '取消' }) !== 1) return;
    await pair(label.read(), relay, null);
}

async function startSecond() {
    const label = labelField();
    const relay = relayField();
    const input = el('input', { type: 'text', className: 'text_pole tcr-code-input', placeholder: 'XXXX-XXXX-XXXX-XXXX', autocomplete: 'off', spellcheck: false, maxLength: 24 });
    input.setAttribute('autocapitalize', 'characters');
    const content = el('div', { className: 'tcr-popup' }, el('h3', {}, '输入配对码'),
        el('p', {}, '在已经配对的设备上，打开「扩展 → 聊天接力」，点「添加设备」就能看到。'), input, label.box, relay.box);
    if (await popup(content, { ok: '配对', cancel: '取消' }) !== 1) return;
    const code = readCode(input.value);
    if (!code) {
        tell('error', '配对码不对，请检查有没有打错或漏字。');
        return startSecond();
    }
    await pair(label.read(), relay, code);
}

async function pair(label, field, code) {
    const relay = field.read();
    if (!relay) return void tell('error', field.empty() ? '还没填中转站地址，点开「中转站地址」填上。' : '中转站地址不对，要以 https:// 开头。');
    try {
        tell('info', '正在配对…', { timeOut: 2000 });
        await engine.pair(relay, label, code);
    } catch (error) {
        return void tell('error', explain(error));
    }
    draw();
    if (engine.pending) await waitApproval();
    else await showCode();
}

const closePopup = (content) => content.closest('dialog')?.querySelector('.popup-button-ok')?.click();

/** 等待期间每隔几秒看一次；通过或被拒绝后自己停。 */
function watchApproval(finish = () => {}) {
    clearInterval(pendingTimer);
    pendingTimer = setInterval(async () => {
        if (hidden()) return;
        await engine.check().catch(() => {});
        if (engine.pending) return;
        clearInterval(pendingTimer);
        finish();
        draw();
        if (!engine.paired) return;
        tell('success', '配对成功，两台设备会自动接力。');
        await offer();
    }, PAIRING_POLL_MS);
}

async function waitApproval() {
    const content = el('div', { className: 'tcr-popup' }, el('h3', {}, '去另一台设备输入这个数字'),
        el('div', { className: 'tcr-code' }, engine.digits),
        el('p', {}, '那边会弹出输入框。没弹出来的话，在那边打开「扩展 → 聊天接力」，点「检查新聊天」。'));
    watchApproval(() => closePopup(content));
    await popup(content, { ok: '先关掉，继续等' });
}

/**
 * 有新设备想加入，要照着它屏幕上的数字输入。
 * 这里不显示它的名字：名字是对方自己填的，可以用来骗人。
 */
async function askJoins() {
    while (engine.requests.length) {
        const count = engine.requests.length;
        const input = el('input', { type: 'text', className: 'text_pole tcr-code-input', inputMode: 'numeric', placeholder: '6 位数字', autocomplete: 'off', maxLength: 12 });
        const content = el('div', { className: 'tcr-popup' }, el('h3', {}, '有新设备想加入'),
            el('p', {}, '新设备的屏幕上有 6 位数字，请照着输入。加入后，它能收到你的聊天。'), input,
            count > 1 ? el('p', { className: 'tcr-error' }, `现在有 ${count} 台设备在申请。如果有不是你的，说明配对码泄露了，请都拒绝，再点「全部作废」换一个新码。`) : null,
            el('p', {}, '只输入你自己设备上的数字，别人发来的不要输。'));
        const answer = await popup(content, { ok: '允许加入', cancel: '都拒绝' });
        if (answer !== 1 && answer !== 0) return;
        try {
            if (answer === 0) {
                await engine.closeDoor();
                tell('warning', '已拒绝。如果不是你自己的设备，说明配对码泄露了，请点「全部作废」换一个新码。', { timeOut: 12_000 });
            } else if (await engine.approve(input.value.normalize('NFKC').replace(/\D/g, ''))) {
                tell('success', '新设备已加入');
            } else {
                tell('error', '数字不对，没有允许。请看新设备屏幕上的 6 位数字。');
            }
        } catch (error) {
            tell('error', explain(error));
            return;
        }
        draw();
    }
}

const leftText = () => {
    const seconds = Math.max(0, Math.ceil((engine.openUntil - Date.now()) / 1000));
    return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
};

/** 打开配对通道并显示配对码。 */
async function addDevice() {
    try {
        await engine.openDoor();
    } catch (error) {
        return void tell('error', explain(error));
    }
    await showCode();
}

async function closeDoor() {
    try {
        await engine.closeDoor();
        tell('success', '配对通道已关闭，现在谁输入这个码都连不上。');
    } catch (error) {
        tell('error', explain(error));
    }
    draw();
}

async function showCode() {
    const { code } = store.get();
    const waiting = el('p', { className: 'tcr-left' }, `配对通道还开着 ${leftText()}`);
    const content = el('div', { className: 'tcr-popup' }, el('h3', {}, '配对码'),
        el('div', { className: 'tcr-code' }, code), button('复制', () => copyText(code)),
        el('ol', {}, el('li', {}, '在另一台设备上装好这个插件'), el('li', {}, '点「我有配对码」，输入上面这串')),
        waiting,
        el('p', {}, '连上一台，或者 10 分钟到了，通道就自动关闭，这个码随即失效。已经连上的设备不受影响。'));
    const clock = setInterval(() => {
        const open = engine.openUntil > Date.now();
        waiting.textContent = open ? `配对通道还开着 ${leftText()}` : '配对通道已关闭，要配对请重新点「添加设备」。';
    }, 1000);
    const timer = setInterval(async () => {
        await engine.check().catch(() => {});
        if (engine.requests.length) closePopup(content);
        if (!engine.openUntil) clearInterval(timer);
    }, PAIRING_POLL_MS);
    const answer = await popup(content, { ok: '收起', cancel: '关闭通道' });
    clearInterval(clock);
    clearInterval(timer);
    if (answer === 0) await closeDoor();
    else await askJoins();
}

// ---- 提示和同步 ----

/** 有新聊天就问一句。上一句还没答完时不再问。 */
async function offer(options = {}) {
    if (asking || offering) return;
    offering = true;
    try {
        await askNews(options);
    } finally {
        offering = false;
    }
}

const putOff = (news) => store.change((data) => { for (const chat of news) data.later[chat.item] = chat.rev; });

/** quiet 时只在角落提示，不挡住正在用的人。 */
async function askNews({ quiet = false, again = false }) {
    if (engine.requests.length) {
        if (!quiet && !busy() && !document.querySelector('dialog[open]')) {
            await askJoins();
        } else {
            const key = engine.requests.map((request) => request.id).join();
            if (announced !== key) tell('warning', '有新设备想加入，点这里处理', { timeOut: 12_000, onclick: askJoins });
            announced = key;
            return;
        }
    }
    const { later } = store.get();
    const news = engine.news.filter((chat) => again || (!chat.waiting && later[chat.item] !== chat.rev));
    if (news.length === 0) return;
    if (quiet || busy() || document.querySelector('dialog[open]')) {
        const key = news.map((chat) => chat.rev).join();
        if (announced === key) return;
        announced = key;
        tell('info', `有 ${news.length} 个聊天更新了，点这里同步`, { timeOut: 12_000, onclick: () => offer({ again: true }) });
        return;
    }
    if (news.length === 1 && news[0].ask) return await askMore(news[0], news[0].ask) ? receiveAll(news, true) : void putOff(news);
    const rows = await Promise.all(news.map(async (chat) => {
        const mine = messagesOf(await engine.peekLocal(chat)).length;
        const more = chat.ask ? ASKS[chat.ask] : mine === 0 ? '新聊天' : chat.count > mine ? `多了 ${chat.count - mine} 条` : chat.count < mine ? `少了 ${mine - chat.count} 条` : '有改动';
        return el('li', {}, el('b', {}, plain(chat.name, 40)), el('span', {}, more), el('small', {}, `${chat.from} · ${ago(chat.at)} · ${plain(chat.file, 80)}`));
    }));
    const content = el('div', { className: 'tcr-popup' }, el('h3', {}, `有 ${news.length} 个聊天更新了，要同步吗？`), el('ul', { className: 'tcr-news' }, ...rows));
    if (await popup(content, { ok: '同步', cancel: '稍后' }) === 1) return receiveAll(news);
    putOff(news);
}

const ASKS = { code: '脚本或正则有改动', card: '角色卡两边都改过' };

/** 会让新代码在这台运行的，或者要换掉本机改过的角色卡，单独问一句。 */
async function askMore(chat, reason) {
    const text = reason === 'code'
        ? '这次还带来了脚本、正则或世界书里的代码改动，换上后会在这台设备上运行。是你自己改的，就点「换上」。不是你改的，请点「先不要」，再点「全部作废」换一个新配对码。'
        : '这张角色卡两台都改过。点「换上」会用对方那份，本机这份另存成一张新的角色卡，不会丢。';
    const content = el('div', { className: 'tcr-popup' }, el('h3', {}, `「${plain(chat.name, 40)}」${ASKS[reason]}`), el('p', {}, text));
    if (await popup(content, { ok: '换上', cancel: '先不要' }) !== 1) return false;
    return true;
}

/** 另存过世界书或角色卡的，告诉人存成了什么。 */
function tellSaved(done) {
    const saved = done.flatMap((chat) => chat.saved);
    if (saved.length) tell('warning', `本机原来的那份另存成了「${saved.map((name) => plain(name, 60)).join('」「')}」，没丢。`, { timeOut: 15_000 });
}

const tellWait = (names) => tell('info', `「${names.join('、')}」两边对不上，要等对方那台打开酒馆，把整份再传一次。本机的没动。`, { timeOut: 12_000 });

const changesOf = ({ books, card }) => [books && `世界书 ${books} 处`, card && `角色卡 ${card} 处`].filter(Boolean).join('，');

/** 自动换好的，说一声换了几处。 */
function tellQuiet(result) {
    const { verdict, name, more, avatar, file } = result;
    const floors = verdict !== 'take' ? '' : more > 0 ? `多了 ${more} 层` : more < 0 ? `少了 ${-more} 层` : '聊天有改动';
    const text = [floors, changesOf(result)].filter(Boolean).join('，');
    if (text) tell('info', `「${name}」已自动${floors ? '同步' : '更新'}：${text}`, { timeOut: 4000, onclick: floors ? () => openChatOf(avatar, file) : null });
    if (verdict === 'wait') tellWait([name]);
    updated ||= Boolean(text) || verdict === 'wait';
    tellSaved([result]);
}

/** allow：要问的已经问过了。 */
async function receiveAll(news, allow = false) {
    if (busy()) return void tell('warning', '等这条回复写完再同步。');
    const working = tell('info', '正在同步…', { timeOut: 0, extendedTimeOut: 0 });
    const done = [];
    const failed = [];
    const asked = [];
    for (const chat of news) {
        try {
            let result = await engine.receive(chat, { allow });
            if (result?.ask) {
                if (!await askMore(chat, result.ask)) {
                    putOff([chat]);
                    continue;
                }
                result = await engine.receive(chat, { allow: true });
            }
            if (result) done.push(result);
        } catch (error) {
            console.warn('[聊天接力] 同步失败', error);
            (error?.asked ? asked : failed).push(explain(error));
        }
    }
    working?.remove?.();
    draw();
    for (const text of new Set(failed)) tell('error', text, { timeOut: 10_000 });
    for (const text of asked) tell('info', text, { timeOut: 12_000 });
    const split = done.filter((chat) => chat.verdict === 'both');
    if (split.length) {
        tell('warning', `「${split.map((chat) => chat.name).join('、')}」两边都聊过，这台原来的那份另存成了「${store.get().label}分支」，都没丢。`, { timeOut: 12_000 });
    }
    for (const chat of done.filter((other) => other.backup)) {
        tell('warning', `「${chat.name}」收到的这份少了 ${chat.lost} 句。这台原来的那份另存成了「${store.get().label}备份」，没丢。`, { timeOut: 15_000 });
    }
    const waiting = done.filter((chat) => chat.verdict === 'wait');
    if (waiting.length) tellWait(waiting.map((chat) => chat.name));
    tellSaved(done);
    const fresh = done.filter((chat) => chat.verdict === 'take' || chat.verdict === 'both');
    if (fresh.length) {
        const [first] = fresh;
        tell('success', `已同步 ${fresh.length} 个聊天，点这里打开「${first.name}」`, { timeOut: 8000, onclick: () => openChatOf(first.avatar, first.file) });
    } else if (done.length && !waiting.length) {
        const text = done.map(changesOf).filter(Boolean).join('，');
        tell('success', text ? `已更新：${text}` : '本机已经是最新的');
    }
    // 留着的分支和本机更新的内容，顺手传出去。
    await engine.check().catch(() => {});
}

/** loud 是用户自己点的：结果和错误都要说。send 为 false 时只收不传。all：自动同步没攒够层数的也收下，人刚打开、刚回来时都这样。 */
async function check({ loud = false, quiet = false, send = true, all = !quiet } = {}) {
    // 回复写到一半时不传，写完会再来。
    if (!engine.paired || (busy() && !loud)) return;
    lastCheck = Date.now();
    try {
        await look();
        updated = false;
        await engine.check({ send, all });
        lastError = '';
        draw();
        if (engine.pending) {
            if (loud) tell('info', MESSAGES.pending);
            return;
        }
        if (loud && !updated && engine.news.length === 0 && engine.requests.length === 0) tell('success', '没有新的聊天');
        await offer({ quiet, again: loud });
    } catch (error) {
        // 配对已经没了时，onLost 会说明，这里不重复。
        lastError = engine.paired ? explain(error) : '';
        draw();
        if (!lastError) return;
        if (loud) tell('error', lastError);
        else console.warn('[聊天接力]', error);
    }
}

/**
 * 有些改动酒馆不发通知，比如隐藏一条消息、别的插件改了字。
 * 所以记下聊天打开时的样子，检查、切走、换聊天时再对一次。
 * 刚打开的聊天跟上次同步的那版对，改完马上关掉网页的也不会漏。books 是刚改过的世界书。
 */
async function look(books = []) {
    if (!engine.paired) return;
    for (const { avatar, file } of books.flatMap((name) => engine.usersOf(name))) {
        if (await engine.drift(avatar, file)) await engine.markChanged(avatar, file);
    }
    const now = openedChat();
    const print = now && await digest(ctx().chat);
    const before = opened;
    opened = now && { ...now, print };
    const same = now && now.avatar === before?.avatar && now.file === before.file;
    if (before && !same) {
        const changed = await digest(await peekChat(before.avatar, before.file)) !== before.print || await engine.drift(before.avatar, before.file);
        if (changed) await engine.markChanged(before.avatar, before.file);
    }
    if (!now) return;
    // 刚从别的设备收下的也会跟打开时不一样，那不算本机的改动。
    const known = await engine.known(now.avatar, now.file);
    const last = same ? before.print : known;
    if (last && print !== last && print !== known) await engine.markChanged(now.avatar, now.file);
    // 话没变，再看世界书、角色卡和插件写在聊天里的东西。
    else if (known && await engine.drift(now.avatar, now.file, openedLines())) await engine.markChanged(now.avatar, now.file);
}

async function changed() {
    const chat = engine.paired && openedChat();
    if (!chat) return;
    await engine.markChanged(chat.avatar, chat.file).catch((error) => console.warn('[聊天接力]', error));
    uploadLater();
}

const untilUpload = () => engine.lastUpload + uploadGap() - Date.now();

/** 页面已经切走时，写完的回复马上传：手机很快会让它停下。次数不多了就照旧隔开。 */
function uploadLater() {
    clearTimeout(uploadTimer);
    const wait = hidden() ? HIDDEN_MS : QUIET_MS;
    uploadTimer = setTimeout(uploadSoon, hidden() && engine.uploadsLeft > 100 ? wait : Math.max(wait, untilUpload()));
}

function uploadSoon() {
    if (busy()) uploadTimer = setTimeout(uploadSoon, hidden() ? HIDDEN_MS : QUIET_MS);
    else check({ quiet: true });
}

async function sendCurrent() {
    const chat = openedChat();
    if (!chat) return void tell('warning', '先打开一个单人聊天。');
    if (busy()) return void tell('warning', '等这条回复写完再上传。');
    if (engine.devices.length === 1) return void tell('warning', '还没有别的设备，请先在另一台设备输入配对码。');
    told.clear();
    await engine.markChanged(chat.avatar, chat.file, Date.now(), true);
    await check({ quiet: true });
    const isThis = (other) => other.avatar === chat.avatar && other.file === chat.file;
    if (lastError) tell('error', lastError);
    else if (engine.justSent.some(isThis)) tell('success', '已上传，另一台设备打开酒馆就会提示');
    else if (engine.tired) tell('warning', MESSAGES.slow_down);
    else if (engine.news.some((other) => other.file === chat.file)) tell('warning', '没有上传：另一台设备传来的还没收。请先点「检查新聊天」同步，再上传。');
    // 传不了的原因，上面已经说过。
    else if (told.size === 0) tell('warning', '没有上传：在这个聊天里说过话才能上传。');
}

// ---- 设置面板 ----

async function confirmThen(question, ok, work) {
    if (await popup(el('div', { className: 'tcr-popup' }, el('p', {}, question)), { ok, cancel: '取消' }) !== 1) return;
    try {
        await work();
    } catch (error) {
        tell('error', explain(error));
    }
    draw();
}

/** 收到新聊天时怎么办。单独一块，不跟着状态重画，免得正在填的数字被冲掉。 */
function autoField() {
    const { auto } = store.get();
    const way = el('select', { className: 'text_pole' }, el('option', { value: 'ask' }, '每次问我'), el('option', { value: 'auto' }, '自动同步'));
    way.value = auto ? 'auto' : 'ask';
    const floors = el('input', { type: 'number', className: 'text_pole', min: 1, max: MOST_FLOORS, value: auto || 1 });
    const more = el('div', {}, el('label', { className: 'tcr-line' }, '每', floors, '层同步一次'),
        el('small', {}, '你说的和 AI 回的各算一层，填 1 就是一有变化就同步。没攒够的，点「检查新聊天」或你回到这台设备时一起收下。两边都聊过、新角色、脚本有改动时，还是会先问你。'));
    const save = () => {
        const count = Math.min(MOST_FLOORS, Math.max(1, Math.round(Number(floors.value)) || 1));
        floors.value = count;
        more.hidden = way.value === 'ask';
        engine.setAuto(way.value === 'ask' ? 0 : count);
        // 刚打开自动时，等着的那几个马上收下。
        check({ quiet: true, all: true });
    };
    way.onchange = save;
    floors.onchange = save;
    more.hidden = !auto;
    return [el('label', { className: 'tcr-line' }, '收到新聊天时', way), more];
}

function draw() {
    if (!panel) return;
    options.hidden = !engine.paired || engine.pending;
    foot.replaceChildren();
    if (!engine.paired) {
        panel.replaceChildren(
            el('p', {}, '手机和电脑接着聊。一边聊完，另一边打开酒馆就会提示同步。'),
            el('div', { className: 'tcr-row' }, button('这是第一台设备', startFirst), button('我有配对码', startSecond)));
        return;
    }
    if (engine.pending) {
        panel.replaceChildren(
            el('p', {}, '去已配对的设备上，输入这个数字：'), el('div', { className: 'tcr-code' }, engine.digits || '…'),
            el('div', { className: 'tcr-row' }, button('取消配对', () => confirmThen('取消这次配对？本机聊天不受影响。', '取消配对', () => engine.leave()))));
        return;
    }
    const others = engine.devices.filter((device) => !device.me);
    const status = lastError || (others.length === 0 ? '还没有别的设备。点「添加设备」，在另一台设备上输入配对码。'
        : engine.news.length ? `有 ${engine.news.length} 个聊天可以同步${engine.news.every((chat) => chat.waiting) ? '，稍后自动收下' : ''}` : engine.tired ? MESSAGES.slow_down : '都是最新的');
    const devices = engine.devices.map((device) => el('li', {},
        el('span', {}, device.label + (device.me ? '（这台）' : '')),
        device.me ? null : button('移除', () => confirmThen(`移除「${device.label}」？它以后收不到新聊天，已经同步过去的还在它上面。设备丢了或被偷，请改用「全部作废」，换一个新配对码。`, '移除', () => engine.removeDevice(device.id)))));
    if (engine.requests.length) devices.unshift(el('li', {}, el('b', {}, `有 ${engine.requests.length} 台新设备想加入`), button('处理', askJoins)));
    panel.replaceChildren(...[
        el('p', { className: lastError ? 'tcr-error' : '' }, status),
        el('div', { className: 'tcr-row' }, button('检查新聊天', () => check({ loud: true })), button('上传当前聊天', sendCurrent), button('添加设备', addDevice)),
        engine.openUntil > Date.now() ? el('div', { className: 'tcr-row' }, el('span', {}, `配对通道开着，还剩 ${leftText()}`), button('关闭通道', closeDoor)) : null].filter(Boolean));
    foot.replaceChildren(
        el('ul', { className: 'tcr-devices' }, ...devices),
        el('div', { className: 'tcr-row' },
            button('这台退出', () => confirmThen('这台设备退出配对？本机聊天不受影响。', '退出', () => engine.leave())),
            button('全部作废', () => confirmThen('作废这组配对？中转站上的内容会全部删除，旧配对码不能再用，所有设备都要重新配对。各设备上的聊天不受影响。', '作废', () => engine.destroy()), 'tcr-danger')));
}

function mount() {
    const host = document.querySelector('#extensions_settings2') ?? document.querySelector('#extensions_settings');
    if (!host || document.querySelector('#tavern-chat-relay')) return;
    panel = el('div');
    options = el('div', { className: 'tcr-options', hidden: true }, ...autoField());
    foot = el('div');
    host.append(el('div', { id: 'tavern-chat-relay', className: 'extension_container' }, el('div', { className: 'inline-drawer' },
        el('div', { className: 'inline-drawer-toggle inline-drawer-header' }, el('b', {}, NAME),
            el('div', { className: 'inline-drawer-icon fa-solid fa-circle-chevron-down down' })),
        el('div', { className: 'inline-drawer-content tcr-panel' }, panel, options, foot))));
    draw();
}

async function welcome() {
    if (engine.paired || store.get().welcomed) return;
    store.change((data) => { data.welcomed = true; });
    const content = el('div', { className: 'tcr-popup' }, el('h3', {}, '聊天接力装好了'),
        el('p', {}, '手机和电脑可以接着聊。先把两台设备配对，以后随时能在「扩展 → 聊天接力」里找到它。'));
    const answer = await popup(content, { ok: '我有配对码', cancel: '以后再说', custom: [{ text: '这是第一台设备', result: 1001 }] });
    if (answer === 1) await startSecond();
    if (answer === 1001) await startFirst();
}

function listen() {
    const { eventSource, event_types: events } = ctx();
    // 下面的处理都不返回 Promise：酒馆会等它们做完才接着存盘，不能拖它。
    for (const name of ['MESSAGE_SENT', 'MESSAGE_RECEIVED', 'MESSAGE_EDITED', 'MESSAGE_DELETED', 'MESSAGE_SWIPED', 'MESSAGE_SWIPE_DELETED', 'MESSAGE_UPDATED',
        'MESSAGE_REASONING_EDITED', 'MESSAGE_REASONING_DELETED', 'GENERATION_ENDED']) {
        if (events[name]) eventSource.on(events[name], () => { changed(); });
    }
    const lookAgain = (names = []) => {
        look(names).then(() => { if (Object.keys(store.get().dirty).length) uploadLater(); }).catch((error) => console.warn('[聊天接力]', error));
    };
    eventSource.on(events.CHAT_CHANGED, () => { lookAgain(); });
    // 世界书和角色卡常常一连改好几处，等停一下再看。
    let pause = 0;
    const books = new Set();
    const lookSoon = () => {
        clearTimeout(pause);
        pause = setTimeout(() => {
            const names = [...books];
            books.clear();
            lookAgain(names);
        }, 1500);
    };
    for (const name of ['WORLDINFO_UPDATED', 'CHARACTER_EDITED']) if (events[name]) eventSource.on(events[name], lookSoon);
    // 改的也可能是别的角色用的世界书，那个聊天这时没有打开。
    if (events.WORLDINFO_UPDATED) eventSource.on(events.WORLDINFO_UPDATED, (name) => { if (typeof name === 'string') books.add(name); });
    lookAgain();
    let hiddenAt = 0;
    document.addEventListener('visibilitychange', () => {
        if (hidden()) {
            hiddenAt = Date.now();
            // 切走前把还没传的先传掉。
            if (!busy()) look().then(() => { if (Object.keys(store.get().dirty).length) check({ quiet: true }); }).catch(() => {});
        } else if (Date.now() - hiddenAt > 20_000) {
            check();
        }
    });
    // 页面一直开着、人离开过：一动手就把没攒够层数的先收下，免得接着旧的聊。
    let acted = Date.now();
    const back = () => {
        const away = Date.now() - acted > AWAY_MS;
        acted = Date.now();
        if (away && engine.news.some((chat) => chat.waiting)) check({ quiet: true, all: true });
    };
    for (const name of ['pointerdown', 'pointermove', 'keydown']) document.addEventListener(name, back, { capture: true, passive: true });
    window.addEventListener('online', () => check({ quiet: true }));
    setInterval(() => {
        if (!hidden() && Date.now() - lastCheck > POLL_MS - 5000) check({ quiet: true, send: untilUpload() <= 0 });
    }, POLL_MS);
}

async function begin() {
    if (!globalThis.crypto?.subtle) {
        mount();
        panel?.replaceChildren(el('p', { className: 'tcr-error' }, '当前地址不支持加密。请用 https 或 127.0.0.1 打开酒馆，再使用聊天接力。'));
        return;
    }
    store.use(accountTag('tavern-chat-relay'));
    engine.busy = busy;
    engine.onChange = draw;
    engine.onQuiet = tellQuiet;
    // 正在等回复、改消息、改角色卡时先不换，免得把手上的冲掉。
    engine.hold = () => busy() || Boolean(document.querySelector('#curEditTextarea')) || Boolean(document.activeElement?.closest?.('#form_create, #world_popup'));
    engine.onLost = (refused) => tell('warning', refused ? '没有连上：另一台设备没有允许，或者配对通道已经关闭。' : '这台设备已不在配对里，请重新配对。本机聊天不受影响。', { timeOut: 10_000 });
    engine.onSkip = (name, code) => {
        if (told.has(name + code)) return;
        told.add(name + code);
        tell('warning', `「${plain(name, 40)}」${SKIPPED[code]}`, { timeOut: 10_000 });
    };
    mount();
    listen();
    if (engine.pending) watchApproval();
    if (engine.paired) await check();
    else await welcome();
}

const { eventSource, event_types } = ctx();
eventSource.on(event_types.APP_READY, begin);
