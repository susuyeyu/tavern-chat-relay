/**
 * 跟着聊天走的一整套资料：角色卡（设定、正则、脚本）、它绑定的世界书，和聊天自己的附带资料。
 *
 * 第一次整套带过去，以后哪一块变了就只带哪一块。
 * 每样东西叫一份 doc：head 聊天资料，card 角色卡，extra 另外绑定了哪几本书，book:书名 世界书。
 */
import { isFileName, isObject, messagesOf } from './core.js';
import { join, mark, marksOf, split } from './parts.js';
import * as tavern from './tavern.js';

/** 酒馆自己不停改写、跟内容无关的几项，不算改动。 */
const HEAD_NOISE = ['integrity', 'tainted', 'lastInContextMessageId', 'timedWorldInfo', 'chat_id_hash'];
const LINE_NOISE = ['gen_started', 'gen_finished', 'send_date', 'force_avatar', 'swipe_info', 'title'];
const EXTRA_NOISE = ['token_count', 'gen_id', 'time_to_first_token', 'reasoning_duration'];
const MAX_BOOKS = 20;
/** 一本书一下少了这么多条，先另存一份。 */
const KEEP_IF_GONE = 5;

const without = (object, keys) => Object.fromEntries(Object.entries(object ?? {}).filter(([key]) => !keys.includes(key)));

const isEmpty = (value) => value === null || value === '' || (typeof value === 'object' && Object.keys(value).length === 0);
const filled = (object) => Object.fromEntries(Object.entries(object).filter(([, value]) => value !== false && value !== undefined && !isEmpty(value)));

/** 一条消息连同插件写在里面的东西，记成一个指纹。只有一个回复时，备选回复那几项是酒馆自己补的，不算。 */
export function lineMark({ swipes, swipe_id, extra, ...message }) {
    const spares = swipes?.length > 1 ? { swipes, swipe_id: swipe_id ?? 0 } : {};
    return mark({ ...filled(without(message, LINE_NOISE)), ...spares, extra: filled(without(extra, EXTRA_NOISE)) });
}
export const lineMarks = (chat) => messagesOf(chat).map(lineMark);

export const headOf = (chat) => (chat?.[0] && !('mes' in chat[0]) ? chat[0] : {});

const headParts = (chat) => split(without(headOf(chat).chat_metadata, HEAD_NOISE), 3);
const bookParts = ({ originalData, ...book }) => split(book, 2);
/** 名字不跟着改；内嵌的世界书是酒馆从真正那本抄进去的，不用管。 */
function cardParts({ name, character_book, ...card }) {
    const parts = split({ ...card, extensions: without(card.extensions, ['fav']) }, 12);
    for (const [path, value] of parts) if (isEmpty(value)) parts.delete(path);
    return parts;
}

/** 把这个聊天要带的几份都读出来。世界书只带聊天绑定的和角色绑定的。读不出来的那份先不带。 */
export async function readDocs(avatar, chat) {
    const card = await tavern.readCard(avatar);
    const extra = await tavern.extraBooks(avatar);
    const docs = new Map([['head', headParts(chat)], ['card', cardParts(card)]]);
    if (extra) docs.set('extra', new Map(extra.map((name) => [JSON.stringify([name]), true])));
    const names = [headOf(chat).chat_metadata?.world_info, card.extensions?.world, ...(extra ?? [])];
    for (const name of [...new Set(names)].filter(isFileName).slice(0, MAX_BOOKS)) {
        const book = await tavern.readBook(name).catch((error) => void console.warn('[聊天接力]', error));
        if (book) docs.set(`book:${name}`, bookParts(book));
    }
    return docs;
}

/** 能传出去的几份。里面有一处写法太怪、对方不会收的，那一份就不传，免得连累整个聊天。 */
export async function readFitDocs(avatar, chat) {
    const docs = await readDocs(avatar, chat);
    const odd = [...docs].filter(([id, parts]) => ![...parts].every(([path, value]) => isDocPiece(id, JSON.parse(path), value))).map(([id]) => id);
    for (const id of odd) docs.delete(id);
    return { docs, odd };
}

export async function readBookParts(name) {
    const book = await tavern.readBook(name);
    return book && bookParts(book);
}

/** 酒馆读世界书时会给词条补上这些默认值，补了等于没改。没列出来的，空着就是默认。 */
const ENTRY_DEFAULTS = {
    selective: true, useProbability: true, order: 100, probability: 100, groupWeight: 100, depth: 4,
    scanDepth: null, caseSensitive: null, matchWholeWords: null, useGroupScoring: null,
};
const isDefault = (key, value) => (key in ENTRY_DEFAULTS ? value === ENTRY_DEFAULTS[key] : value === false || value === 0 || isEmpty(value));

/** 只对哪些角色生效：新版酒馆会把旧写法改成新写法，意思一样。 */
function filterOf(filter) {
    if (Array.isArray(filter)) return filter.map((item) => (isObject(item) ? { type: item.type, name: item.name, state: item.state || (item.exclude ? 'excluded' : 'oneOf') } : item));
    const list = (names, type, state) => (Array.isArray(names) ? names : []).map((name) => ({ type, name, state: filter.isExclude ? 'excluded' : state }));
    return [...list(filter?.names, 'character', 'oneOf'), ...list(filter?.tags, 'tag', filter?.names?.length ? 'required' : 'oneOf')];
}

function markEntry(entry, path) {
    const uid = uidOf(path);
    if (uid === null || !isObject(entry)) return mark(entry);
    const { uid: _, displayIndex, ...rest } = { ...entry, characterFilter: filterOf(entry.characterFilter) };
    if ((displayIndex ?? Number(uid)) !== Number(uid)) rest.displayIndex = displayIndex;
    return mark(Object.fromEntries(Object.entries(rest).filter(([key, value]) => key === 'displayIndex' || !isDefault(key, value))));
}

/** 这份资料的每一块怎么算指纹。 */
export const howToMark = (id) => (bookOf(id) ? markEntry : mark);

export const isDocId = (id) => ['head', 'card', 'extra'].includes(id) || (id.startsWith('book:') && isFileName(id.slice(5)));
export const bookOf = (id) => (id.startsWith('book:') ? id.slice(5) : null);

// ---- 检查内容 ----

const isText = (value) => typeof value === 'string';
const isTexts = (value) => Array.isArray(value) && value.every(isText);
const isTextOrNone = (value) => value === null || isText(value);
const isPlain = (value) => value === null || ['string', 'number', 'boolean'].includes(typeof value);

const ENTRY_PLAIN = ['order', 'position', 'depth', 'probability', 'disable', 'constant', 'selective', 'selectiveLogic', 'group', 'groupWeight', 'role',
    'sticky', 'cooldown', 'delay', 'scanDepth', 'displayIndex', 'automationId', 'outletName'];
const isEntry = (entry) => isObject(entry) && Object.entries(entry).every(([key, value]) => {
    if (['key', 'keysecondary'].includes(key)) return isTextOrNone(value) || isTexts(value);
    if (['content', 'comment'].includes(key)) return isTextOrNone(value);
    if (key === 'uid') return Number.isSafeInteger(value) || (isText(value) && /^\d{1,9}$/.test(value));
    // 新版酒馆会逐项改写它，里面夹着空的会报错，整本书就打不开了。
    if (key === 'characterFilter') return value === null || (Array.isArray(value) ? value.every(isObject) : isObject(value));
    return !ENTRY_PLAIN.includes(key) || isPlain(value);
});
const isRegex = (script) => isObject(script) && isText(script.scriptName) && isText(script.findRegex) && isTexts(script.trimStrings ?? []);

const CARD_TEXTS = ['description', 'personality', 'scenario', 'first_mes', 'mes_example', 'creator_notes', 'system_prompt', 'post_history_instructions', 'creator', 'character_version'];

function isCardPiece([top, second, ...rest], value) {
    if (CARD_TEXTS.includes(top)) return second === undefined && isText(value);
    if (['alternate_greetings', 'tags', 'group_only_greetings'].includes(top)) return second === undefined && isTexts(value);
    if (top !== 'extensions') return top !== 'name' && top !== 'character_book';
    if (second === undefined) return isObject(value);
    // 酒馆会逐条运行正则，少了这几项会报错。
    if (second === 'regex_scripts') {
        if (rest.length === 0) return Array.isArray(value) && value.every(isRegex);
        return rest.length === 1 && Array.isArray(rest[0]) && (rest[0].length === 0 || isRegex(value));
    }
    if (second === 'world') return rest.length === 0 && (value === '' || isFileName(value));
    return true;
}

/** 每一块的内容都是酒馆能正常打开的样子。 */
export function isDocPiece(id, path, value) {
    if (id === 'card') return isCardPiece(path, value);
    if (id === 'extra') return path.length === 1 && isFileName(path[0]) && value === true;
    if (id === 'head') return path[0] !== 'world_info' || (path.length === 1 && (isPlain(value) && (!value || isFileName(value))));
    if (path[0] !== 'entries') return true;
    return path.length === 1 ? isObject(value) && Object.keys(value).length === 0 : path.length === 2 && /^\d{1,9}$/.test(path[1]) && isEntry(value);
}

const PLAIN_EXTENSIONS = ['world', 'depth_prompt', 'talkativeness'];
/** 有些插件会运行写在文字里的代码，把那几段挑出来。 */
const codeIn = (value) => (JSON.stringify(value ?? null).match(/<%.*?(%>|$)|<script.*?(<\/script|$)/gis) ?? []).join('\n');

/** 这一块换了以后，会不会让新的代码在这台设备上运行。 */
export function runsCode(id, path, value, old) {
    if (id === 'card' && path[0] === 'extensions' && !PLAIN_EXTENSIONS.includes(path[1])
        && !(/^tavern_?helper$/i.test(path[1]) && path[2] === 'variables')) return true;
    if (id === 'head' && path.some((step) => /script/i.test(String(step)))) return true;
    const code = codeIn(value);
    return code !== '' && code !== codeIn(old);
}

// ---- 写回本机 ----

const uidOf = (path) => { const [top, uid] = JSON.parse(path); return top === 'entries' && uid !== undefined ? uid : null; };
const sameEntry = (a, b) => mark([a.comment ?? '', a.key ?? []]) === mark([b.comment ?? '', b.key ?? []]);

/** 同一条两边都改过：对方的占原位，本机的另起一条留着。 */
export function keepBoth(parts, clash, label) {
    let next = Math.max(-1, ...[...parts.keys()].map((path) => Number(uidOf(path) ?? -1)));
    for (const [path, mine] of clash) {
        if (uidOf(path) === null) continue;
        next++;
        const copy = { ...structuredClone(mine), uid: next };
        // 说的是同一件事的，先关着，免得 AI 看到两份；本来就是两件事的，照样开着。
        if (sameEntry(mine, parts.get(path))) Object.assign(copy, { disable: true, comment: `${mine.comment ?? ''}（${label}那份）` });
        parts.set(JSON.stringify(['entries', String(next)]), copy);
    }
}

/** 换完以后，这本书里有几条的内容再也找不到了；多到不正常才算。 */
export function lostTooMany(mine, parts) {
    const entries = (from) => [...from].filter(([path]) => uidOf(path) !== null).map(([, entry]) => entry.content ?? '');
    const kept = new Set(entries(parts));
    const before = entries(mine);
    const lost = before.filter((content) => content && !kept.has(content)).length;
    return lost > KEEP_IF_GONE && lost * 2 > before.length;
}

export async function writeBookParts(name, parts) {
    const book = join(parts);
    book.entries ??= {};
    for (const [uid, entry] of Object.entries(book.entries)) entry.uid ??= Number(uid);
    const saved = await tavern.writeBook(name, structuredClone(book));
    const print = (one) => mark(marksOf(bookParts(one), markEntry));
    if (!isObject(saved?.entries) || print(saved) !== print(book)) throw new Error(`world info not saved: ${name}`);
}

/** 把改好的聊天资料放回聊天开头那一行。酒馆自己维护的几项照旧。 */
export function withHead(chat, parts) {
    const head = headOf(chat);
    const own = head.chat_metadata ?? {};
    const kept = Object.fromEntries(HEAD_NOISE.filter((key) => key in own).map((key) => [key, own[key]]));
    return [{ ...head, chat_metadata: { ...join(parts), ...kept } }, ...messagesOf(chat)];
}
