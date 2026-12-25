/**
 * 把一份资料拆成小块，只传、只改变了的那几块。
 *
 * 世界书按词条拆，角色卡按字段拆，正则和脚本按单条拆。
 * 每块记一个指纹：跟上次同步时一样的不传，对方没动过的不碰。
 * 「路径」写明是哪一块，例如 ["entries","3"]；列表里按编号找的那一项写成 ["regex_scripts",["编号"]]。
 */
import { canonical, isObject } from './core.js';

const MAX_PARTS = 50_000;

/** 短指纹，只用来看有没有变，不是加密。 */
export function mark(value) {
    const text = canonical(value ?? null);
    let a = 0xdeadbeef;
    let b = 0x41c6ce57;
    for (let i = 0; i < text.length; i++) {
        const c = text.charCodeAt(i);
        a = Math.imul(a ^ c, 2654435761);
        b = Math.imul(b ^ c, 1597334677);
    }
    a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
    b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
    return (4294967296 * (2097151 & b) + (a >>> 0)).toString(36);
}

const hasId = (item) => isObject(item) && ((typeof item.id === 'string' && item.id !== '') || Number.isSafeInteger(item.id));
/** 每一项都有自己的编号，才能一条一条地改；没有编号的列表当成一整块。 */
const isListed = (value) => Array.isArray(value) && value.length > 0 && value.every(hasId) && new Set(value.map((item) => item.id)).size === value.length;

/** 拆到第几层为止。返回 路径 → 内容。 */
export function split(value, depth) {
    const parts = new Map();
    const walk = (node, path) => {
        if (node === undefined || (path.length === 0 && Object.keys(node).length === 0)) return;
        if (path.length < depth && isObject(node) && Object.keys(node).length) {
            for (const key of Object.keys(node)) walk(node[key], [...path, key]);
        } else if (path.length < depth && isListed(node)) {
            parts.set(JSON.stringify([...path, []]), node.map((item) => item.id));
            for (const item of node) parts.set(JSON.stringify([...path, [item.id]]), item);
        } else {
            parts.set(JSON.stringify(path), node);
        }
    };
    walk(value, []);
    return parts;
}

/** 把小块拼回去。 */
export function join(parts) {
    const root = { kids: new Map() };
    for (const [path, value] of parts) {
        let node = root;
        for (const step of JSON.parse(path)) {
            const key = JSON.stringify(step);
            node.kids ??= new Map();
            if (!node.kids.has(key)) node.kids.set(key, { step });
            node = node.kids.get(key);
        }
        node.value = value;
    }
    const build = (node) => {
        if (!node.kids?.size) return node.value;
        const kids = [...node.kids.values()];
        const items = kids.filter((kid) => Array.isArray(kid.step));
        if (items.length === 0) return Object.fromEntries(kids.map((kid) => [kid.step, build(kid)]));
        const order = items.find((kid) => kid.step.length === 0)?.value ?? [];
        const place = (kid) => (order.includes(kid.step[0]) ? order.indexOf(kid.step[0]) : order.length);
        return items.filter((kid) => kid.step.length).sort((a, b) => place(a) - place(b)).map(build);
    };
    return build(root) ?? {};
}

/** 每一块的指纹。how：这份资料怎么算指纹，默认照原样算。 */
export const marksOf = (parts, how = mark) => Object.fromEntries([...parts].map(([path, value]) => [path, how(value, path)]));

/**
 * 从 base（所有设备都有的那版的指纹）到现在，变了哪几块。没有 base 就是全部。每块都带上它原来的指纹。
 * near：最近一次跟别的设备对上时的那版。moved：从 base 起动过的地方。
 * 动过又改回 base 的样子，也要带上：有的设备还停在动过的那版。
 */
export function changesSince(parts, base, how = mark, near = base, moved = []) {
    const change = { set: {}, gone: {} };
    const old = { ...base, ...(base && near) };
    const again = new Set(base && moved);
    for (const [path, value] of parts) {
        const now = how(value, path);
        if (now !== base?.[path] || now !== old[path] || again.has(path)) change.set[path] = [old[path] ?? 0, value];
    }
    for (const path of [...Object.keys(old), ...again]) if (!parts.has(path)) change.gone[path] = old[path] ?? '';
    return change;
}

/** 这份改动动了哪几处。 */
export const placesOf = ({ set, gone }) => [...Object.keys(set), ...Object.keys(gone)];

/**
 * 把对方改的几块改到本机这份上，别的一概不碰。base 是上次两边一致时的指纹，all 是所有设备都有的那版的。
 * 只有一边动过的听动过的那边；两边都改过的列在 clash 里，值是本机原来的。
 * seen：对方见过本机上次的那版。没见过的话，它跟本机不一样可能只是它旧，不能悄悄换。
 */
export function merge(mine, change, base, how = mark, seen = true, all = base) {
    const parts = new Map(mine);
    const taken = [];
    const clash = [];
    const print = (path) => how(mine.get(path), path);
    const untouched = (path, was) => print(path) === was || (seen && print(path) === base?.[path]);
    for (const [path, [was, value]] of Object.entries(change.set)) {
        if (mine.has(path)) {
            const theirs = how(value, path);
            if (print(path) === theirs) continue;
            if (!untouched(path, was)) {
                // 对方那份还是上次一致时的样子，只有本机动过。
                if (theirs === base?.[path] || (!seen && theirs === all?.[path])) continue;
                // 只是排列顺序不同的，不算。
                if (!path.endsWith('[]]')) clash.push([path, mine.get(path)]);
            }
        }
        parts.set(path, value);
        taken.push(path);
    }
    // 整份传来时没写删了哪些：上次两边都有、本机没动过、这次没带来的，就是对方删的。
    const gone = change.full && seen ? Object.keys(base ?? {}).filter((path) => !(path in change.set)).map((path) => [path, base[path]]) : Object.entries(change.gone);
    for (const [path, was] of gone) {
        // 对方删了、本机却改过的，留着。
        if (!mine.has(path) || !untouched(path, was)) continue;
        parts.delete(path);
        taken.push(path);
    }
    return { parts, taken, clash };
}

const isId = (id) => typeof id === 'string' || Number.isSafeInteger(id);
const isStep = (step) => (typeof step === 'string' && step !== '__proto__') || (Array.isArray(step) && step.length < 2 && step.every(isId));

function readPath(text) {
    try {
        const path = JSON.parse(text);
        return Array.isArray(path) && path.length > 0 && path.length <= 14 && path.every(isStep) && path.slice(0, -1).every((step) => typeof step === 'string')
            && JSON.stringify(path) === text ? path : null;
    } catch {
        return null;
    }
}

function isPiece(text, pair) {
    const last = readPath(text)?.at(-1);
    if (last === undefined || !Array.isArray(pair) || pair.length !== 2 || !(pair[0] === 0 || typeof pair[0] === 'string') || pair[1] === undefined) return false;
    if (!Array.isArray(last)) return true;
    return last.length ? isObject(pair[1]) && pair[1].id === last[0] : Array.isArray(pair[1]) && pair[1].every(isId);
}

/** 别的设备传来的改动，写法对不对。每块内容像不像样，由用它的地方再查。 */
export const isChange = (change) => isObject(change) && isObject(change.set) && isObject(change.gone)
    && Object.keys(change.set).length + Object.keys(change.gone).length <= MAX_PARTS
    && Object.entries(change.set).every(([path, pair]) => isPiece(path, pair))
    && Object.entries(change.gone).every(([path, was]) => readPath(path) && typeof was === 'string');
