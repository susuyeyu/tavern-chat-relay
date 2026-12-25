/**
 * 读写酒馆里的聊天和角色卡。
 * 只用酒馆自己的标准接口，普通 SillyTavern 和 TauriTavern 都有这些接口。
 */
import { cardPrint, digest, isObject, messagesOf, randomId } from './core.js';
import { join } from './parts.js';

export const ctx = () => globalThis.SillyTavern.getContext();

async function post(path, body) {
    const headers = { ...ctx().getRequestHeaders() };
    const form = body instanceof FormData;
    if (form) {
        for (const name of Object.keys(headers)) if (name.toLowerCase() === 'content-type') delete headers[name];
    }
    const answer = await fetch(path, { method: 'POST', headers, body: form ? body : JSON.stringify(body), cache: 'no-store' });
    if (!answer.ok) throw new Error(`${path} ${answer.status}`);
    return answer;
}

/**
 * 当前酒馆账号的记号。同一个浏览器里换个账号登录，看不到也用不到别人的配对。
 * 老版本酒馆没有账号存储，返回空的。
 */
export function accountTag(key) {
    const storage = ctx().accountStorage;
    if (typeof storage?.getItem !== 'function' || typeof storage.setItem !== 'function') return '';
    const known = storage.getItem(key);
    if (known) return known;
    const tag = randomId();
    storage.setItem(key, tag);
    return tag;
}

const characterOf = (avatar) => ctx().characters.find((character) => character.avatar === avatar);

/** 正在打开的单人聊天；群聊和没打开聊天时返回 null。 */
export function openedChat() {
    const context = ctx();
    if (context.groupId) return null;
    const character = context.characters[context.characterId];
    const file = context.getCurrentChatId?.() ?? character?.chat;
    return character?.avatar && character.avatar !== 'none' && file ? { avatar: character.avatar, file: String(file) } : null;
}

/** 正打开的聊天眼下的全部内容，跟盘上的写法一样。 */
export const openedLines = () => [{ chat_metadata: ctx().chatMetadata ?? {} }, ...ctx().chat];

const isOpened = (avatar, file) => {
    const current = openedChat();
    return current?.avatar === avatar && current.file === file;
};

/** 这一刻的聊天：正打开的看网页里的，别的看盘上的。 */
export const nowChat = (avatar, file) => (isOpened(avatar, file) ? openedLines() : peekChat(avatar, file));

/** 只看盘上的，不动正在打开的聊天。 */
export async function peekChat(avatar, file) {
    const answer = await post('/api/chats/get', {
        ch_name: characterOf(avatar)?.name ?? '', file_name: file, avatar_url: avatar, allow_not_found: true,
    });
    const chat = await answer.json();
    return Array.isArray(chat) ? chat : [];
}

export async function readChat(avatar, file) {
    if (isOpened(avatar, file)) await ctx().saveChat();
    return peekChat(avatar, file);
}

async function save(avatar, file, chat) {
    const answer = await post('/api/chats/save', {
        ch_name: characterOf(avatar)?.name ?? '', file_name: file, avatar_url: avatar, chat, force: true,
    });
    if ((await answer.json().catch(() => ({})))?.error) throw new Error('save failed');
    if (isOpened(avatar, file)) await ctx().reloadCurrentChat();
}

/** 写完回读核对。酒馆自己的延迟保存可能正好盖回旧的，所以不对就再写一次。 */
export async function writeChat(avatar, file, chat) {
    const wanted = await digest(chat);
    for (let attempt = 0; attempt < 2; attempt++) {
        await save(avatar, file, chat);
        if (await digest(await peekChat(avatar, file)) === wanted) return;
    }
    throw new Error('save failed');
}

/** 最近聊过的几个单人聊天。 */
export async function recentChats(count) {
    const list = await (await post('/api/chats/recent', { max: count + 6 })).json().catch(() => []);
    if (!Array.isArray(list)) return [];
    return list.filter((chat) => chat?.avatar && !chat.group && characterOf(chat.avatar) && chat.file_name).slice(0, count).map((chat) => ({
        avatar: chat.avatar,
        file: String(chat.file_name).replace(/\.jsonl$/i, ''),
        at: Number.isFinite(new Date(chat.last_mes).getTime()) ? new Date(chat.last_mes).getTime() : 0,
    }));
}

const fullCharacter = async (avatar) => (await post('/api/characters/get', { avatar_url: avatar })).json();

export const printOf = async (avatar) => cardPrint(await fullCharacter(avatar));
export const nameOf = (avatar) => characterOf(avatar)?.name ?? null;
export const exists = (avatar) => Boolean(characterOf(avatar));
/** 这个角色最后聊的那个聊天。 */
export const lastChatOf = (avatar) => (characterOf(avatar)?.chat ? { avatar, file: String(characterOf(avatar).chat) } : null);

export async function exportCard(avatar) {
    const answer = await post('/api/characters/export', { format: 'png', avatar_url: avatar });
    return new Uint8Array(await answer.arrayBuffer());
}

/** 在这台设备上找同一张角色卡；文件名不同也按内容找。 */
export async function findCharacter({ avatar, name, print }) {
    const characters = ctx().characters;
    if (characters.some((character) => character.avatar === avatar && character.name === name)) return avatar;
    for (const character of characters.filter((candidate) => candidate.name === name)) {
        if (await printOf(character.avatar) === print) return character.avatar;
    }
    return null;
}

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
export const isPng = (bytes) => PNG.every((byte, i) => bytes[i] === byte);

/** 导入角色卡，返回它在这台设备上的文件名。绝不覆盖已有的卡。file 是它要打开的聊天。 */
export async function importCard(bytes, avatar, file) {
    // 别的页面可能刚导入过同名的，先看一眼最新的列表。
    await ctx().getCharacters();
    const form = new FormData();
    form.append('avatar', new File([bytes], avatar, { type: 'image/png' }));
    form.append('file_type', 'png');
    // TauriTavern 会把这一项当成「替换旧卡」，找不到旧的就弹两个红框，所以让它自己起名。
    if (!exists(avatar) && !globalThis.__TAURITAVERN__) form.append('preserved_name', avatar);
    const data = await (await post('/api/characters/import', form)).json();
    if (!data?.file_name) throw new Error('import failed');
    const local = `${String(data.file_name).replace(/\.png$/i, '')}.png`;
    // 不指明的话，第一次点开这个角色时酒馆会另建一个空聊天。
    await post('/api/characters/merge-attributes', { avatar: local, chat: file }).catch(() => {});
    await ctx().getCharacters();
    return local;
}

// ---- 角色卡、世界书 ----

/** 角色卡的内容。读存盘的那份：网页里的那份，酒馆每次打开会临时补上不一样的编号。 */
export async function readCard(avatar) {
    const { data } = await fullCharacter(avatar) ?? {};
    return isObject(data) ? data : {};
}

const emptyLike = (value) => (Array.isArray(value) ? [] : isObject(value) ? {} : typeof value === 'string' ? '' : null);

/**
 * 只写变了的那几处。parts 是改好后的整张卡，changed 是哪几块变了，before 是改之前的卡。
 * 酒馆的这个接口只能加和改，不能删，所以删掉的写成空的；比较时空的和没有算一样。
 */
export async function writeCard(avatar, parts, changed, before) {
    const after = join(parts);
    const update = Object.create(null);
    for (const text of changed) {
        // 列表里改了一条，酒馆只能整个列表一起写；上面几层照样只动这一处。
        const path = JSON.parse(text).filter((step) => typeof step === 'string');
        const at = (from) => path.reduce((node, key) => node?.[key], from);
        const last = path.pop();
        let node = update;
        // 名字是别的设备给的，不能让它摸到网页自带的 constructor 这些。
        for (const key of path) node = node[key] ??= Object.create(null);
        path.push(last);
        node[last] = at(after) ?? emptyLike(at(before));
    }
    const old = Object.fromEntries(['description', 'personality', 'scenario', 'first_mes', 'mes_example'].filter((key) => key in update).map((key) => [key, update[key]]));
    await post('/api/characters/merge-attributes', { avatar, ...old, data: update });
    await refreshCard(avatar);
}

/** 让酒馆换上新的卡。右边的编辑面板也要跟着换，不然它下次自动保存会把旧的写回去。 */
async function refreshCard(avatar) {
    await ctx().getOneCharacter?.(avatar);
    const context = ctx();
    if (context.groupId || context.characters[context.characterId]?.avatar !== avatar) return;
    const page = await import('/script.js').catch(() => null);
    page?.select_selected_character?.(context.characterId, { switchMenu: false });
}

/** 另存一张一样的角色卡，返回新卡的文件名。 */
export async function copyCard(avatar) {
    const { path } = await (await post('/api/characters/duplicate', { avatar_url: avatar })).json();
    await ctx().getCharacters();
    return String(path ?? '');
}

export const hasBook = (name) => (ctx().getWorldInfoNames?.() ?? []).includes(name);

/** 没有这本时是 null。有却读不出来时报错：不能当成没有，不然会被整本盖掉。 */
export async function readBook(name) {
    if (!hasBook(name)) return null;
    const book = structuredClone(await ctx().loadWorldInfo(name));
    // 有的工具把条目写成列表，酒馆也认。
    if (Array.isArray(book?.entries)) book.entries = { ...book.entries };
    if (!isObject(book?.entries)) throw new Error(`world info unreadable: ${name}`);
    return book;
}

/** 返回存盘后的样子。酒馆没存进去时不报错，要自己核对。 */
export async function writeBook(name, book) {
    const fresh = !hasBook(name);
    await ctx().saveWorldInfo(name, book, true);
    if (fresh) await ctx().updateWorldInfoList();
    ctx().reloadWorldInfoEditor?.(name);
    return (await post('/api/worldinfo/get', { name })).json();
}

/** 酒馆改完世界书要等 1 秒才存盘，而且存一本会取消另一本还没存的。写之前先等它存完。 */
export const pace = { save: 1200 };
export const letItSave = () => new Promise((done) => { setTimeout(done, pace.save); });

const lore = () => import('/scripts/world-info.js').catch(() => null);
const stem = (avatar) => avatar.replace(/\.[^/.]+$/, '');

/** 角色另外绑定的几本世界书，酒馆记在设置里；只看这一项。读不到设置时是 null。 */
export async function extraBooks(avatar) {
    const page = await lore();
    if (!page?.world_info) return null;
    const list = page.world_info.charLore;
    const books = Array.isArray(list) ? list.find((one) => one?.name === stem(avatar))?.extraBooks : null;
    return Array.isArray(books) ? books.filter((name) => typeof name === 'string') : [];
}

export async function setExtraBooks(avatar, books) {
    (await lore())?.charSetAuxWorlds?.(stem(avatar), books);
}

export async function openChatOf(avatar, file) {
    const context = ctx();
    const index = context.characters.findIndex((character) => character.avatar === avatar);
    if (index < 0) return;
    await context.selectCharacterById(index);
    if (!isOpened(avatar, file)) await ctx().openCharacterChat(file);
}

export const spokenIn = (chat) => messagesOf(chat).some((message) => message.is_user);
