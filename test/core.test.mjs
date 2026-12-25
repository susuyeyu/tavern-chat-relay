// 配对码、加密、比较：node --test test/core.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import * as core from '../core.js';

const say = (name, mes, extra = {}) => ({ name, is_user: name === '我', mes, send_date: '2026-12-25', ...extra });
const chat = (...messages) => [{ user_name: '我', character_name: '小雨', chat_metadata: { integrity: 'x' } }, ...messages];
const [m1, m2, m3, m4] = [say('小雨', '你好'), say('我', '在吗'), say('小雨', '在的'), say('我', '出去走走？')];

test('配对码：能读回，容错写法，打错一个字就认出来', () => {
    for (let i = 0; i < 300; i++) {
        const code = core.newCode();
        assert.match(code, /^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){3}$/);
        assert.equal(core.readCode(` ${code.toLowerCase().replaceAll('-', ' ')} `), code);
        assert.equal(core.readCode(code.replaceAll('0', 'O').replaceAll('1', 'l')), code);
        const at = [0, 1, 2, 3, 5, 6, 7, 8, 10, 11, 12, 13, 15, 16, 17, 18][i % 16];
        const wrong = code[at] === '7' ? '8' : '7';
        assert.equal(core.readCode(code.slice(0, at) + wrong + code.slice(at + 1)), null);
    }
    for (const bad of ['', null, 'ABCD', 'U'.repeat(16), 'ABCD-EFGH-JKMN-PQRS-T']) assert.equal(core.readCode(bad), null);
    assert.equal(new Set(Array.from({ length: 2000 }, core.newCode)).size, 2000);
});

test('加密：同码能开，异码、改动、调包都打不开，密文里没有明文', async () => {
    const [one, same, other] = await Promise.all(['ABCD-EFGH-JKMN-PQRS', 'ABCD-EFGH-JKMN-PQRS', 'ABCD-EFGH-JKMN-PQRT'].map(core.deriveKeys));
    assert.deepEqual([one.space, one.token], [same.space, same.token]);
    assert.notEqual(one.space, other.space);
    assert.notEqual(one.token, other.token);
    assert.match(one.space, /^[0-9a-f]{32}$/); assert.match(one.token, /^[0-9a-f]{64}$/);
    await assert.rejects(crypto.subtle.exportKey('raw', one.content));

    const item = await core.itemId(one, '小雨.png', '小雨 - 2026-12-25');
    assert.match(item, /^[0-9a-f]{40}$/);
    assert.notEqual(item, await core.itemId(other, '小雨.png', '小雨 - 2026-12-25'));
    const value = { name: 'SECRETNAME', chat: chat(m1, m2) };
    const box = await core.sealChat(one, item, 'r1', value);
    assert.deepEqual(await core.openChat(same, item, 'r1', box), value);
    await assert.rejects(core.openChat(other, item, 'r1', box));
    await assert.rejects(core.openChat(one, item, 'r2', box));
    await assert.rejects(core.openChat(one, 'f'.repeat(40), 'r1', box));
    for (const at of [1, 13, 500, box.length - 1]) {
        const broken = box.slice(); broken[at] ^= 1;
        await assert.rejects(core.openChat(one, item, 'r1', broken));
    }
    assert.equal(Buffer.from(box).includes('SECRETNAME'), false);
    assert.equal(Buffer.from(box).includes(Buffer.from('你好')), false);
    assert.notDeepEqual(await core.sealChat(one, item, 'r1', value), box, '同样内容每次密文都不同');
    const note = await core.sealNote(one, 'meta|x', { name: '小雨' });
    assert.deepEqual(await core.openNote(one, 'meta|x', note), { name: '小雨' });
    await assert.rejects(core.openNote(one, 'meta|y', note));
});

test('长度补齐：多几句话看不出来', async () => {
    const keys = await core.deriveKeys('ABCD-EFGH-JKMN-PQRS');
    const sizes = await Promise.all([[m1], [m1, m2], [m1, m2, m3, m4]].map(async (m) => (await core.sealChat(keys, 'i', 'r', chat(...m))).length));
    assert.equal(new Set(sizes).size, 1);
});

test('大聊天也能打包还原', async () => {
    const keys = await core.deriveKeys('ABCD-EFGH-JKMN-PQRS');
    const big = chat(...Array.from({ length: 5000 }, (_, i) => say(i % 2 ? '我' : '小雨', `第 ${i} 句 ${core.randomId()}${'哈'.repeat(300)}😀`)));
    const box = await core.sealChat(keys, 'i', 'r', big);
    assert.ok(box.length < 3e6, String(box.length));
    assert.deepEqual(await core.openChat(keys, 'i', 'r', box), big);
});

test('比较两份聊天', async () => {
    const old = chat(m1, m2), longer = chat(m1, m2, m3), forked = chat(m1, m2, m4);
    const print = core.digest;
    assert.equal(await core.compare([], old), 'take');
    assert.equal(await core.compare({}, old), 'take');
    assert.equal(await core.compare(old, structuredClone(old)), 'same');
    assert.equal(await core.compare(old, longer), 'take');
    assert.equal(await core.compare(longer, old), 'keep');
    assert.equal(await core.compare(longer, forked, [await print(old)], [await print(old)]), 'both');
    assert.equal(await core.compare(longer, forked), 'both');
    // 对方删掉或改了几句，而本机没动过：跟着对方。
    assert.equal(await core.compare(longer, chat(m1), [], [await print(longer)]), 'take');
    // 收到的是旧的那份：不倒退。
    assert.equal(await core.compare(forked, longer, [await print(longer)]), 'keep');
    // 中转站拿旧的一份冒充新的：它的来历里没有本机这一版，换不掉。
    assert.equal(await core.compare(longer, chat(m1), [await print(chat(m1))], []), 'keep');
    assert.equal(await core.compare(longer, chat(m4), [], [await print(old)]), 'both');
    // 改回以前的样子也算新的一版。
    assert.equal(await core.compare(longer, old, [await print(old)], [await print(old), await print(longer)]), 'take');
    // 换了一条备选回复，正文不同。
    assert.equal(await core.compare(longer, chat(m1, m2, say('小雨', '不在')), [], [await print(longer)]), 'take');
    assert.equal(await core.compare(chat(m1), chat({ ...m1, swipes: ['你好', '嗨'] })), 'take');
    assert.equal(await core.compare(chat({ ...m1, swipes: ['你好', '嗨'] }), chat(m1)), 'keep');
});

test('键的顺序和校验标记不影响指纹，内容改动会影响', async () => {
    const a = chat({ name: 'A', mes: 'x', extra: { b: 1, a: undefined } });
    const b = [{ chat_metadata: { integrity: 'other' } }, { extra: { b: 1 }, mes: 'x', name: 'A' }];
    assert.equal(await core.digest(a), await core.digest(b));
    b[1].mes = 'y';
    assert.notEqual(await core.digest(a), await core.digest(b));
});

test('角色卡按内容认人', async () => {
    const v2 = { name: '小雨', data: { name: '小雨', description: '猫', personality: '', scenario: '', first_mes: '喵' } };
    assert.equal(await core.cardPrint(v2), await core.cardPrint({ name: '小雨', description: '猫', first_mes: '喵' }));
    assert.notEqual(await core.cardPrint(v2), await core.cardPrint({ ...v2, data: { ...v2.data, description: '狗' } }));
});

test('六位数字', async () => {
    const all = await Promise.all(Array.from({ length: 300 }, async () => core.digitsOf(await core.deviceId(core.randomId()))));
    for (const digits of all) assert.match(digits, /^\d{6}$/);
    assert.ok(new Set(all).size > 290);
});

test('不像样的聊天一律不要', () => {
    const good = chat(m1, m2, { ...m3, swipes: ['a', null], swipe_info: [], extra: {} });
    assert.equal(core.isChat(good), true);
    assert.equal(core.isChat([{ user_name: 'x' }]), true);
    for (const bad of [null, {}, [], 'x', [null], [5], chat(null), chat([m1]), chat({ mes: null }), chat({ mes: ['a'] }), chat({ mes: { toString: 1 } }),
        chat({ mes: 'a', name: {} }), chat({ mes: 'a', swipes: 'abc' }), chat({ mes: 'a', swipes: [{}] }), chat({ mes: 'a', extra: 'x' }), [{ chat_metadata: 'x' }, m1]]) {
        assert.equal(core.isChat(bad), false, JSON.stringify(bad));
    }
});

test('文件名里藏不了路径', () => {
    const named = (over) => core.isNamed({ avatar: '小雨.png', file: '小雨 - 2026-12-25@17h11m19s277ms (手机分支 1225-171325)', name: '小雨', ...over });
    assert.equal(named({}), true);
    assert.equal(named({ avatar: "O'Brien & co.png" }), true);
    for (const avatar of ['../a.png', 'a/b.png', 'a\\b.png', '.png', '..png/..', 'a.jpg', 'a', '', null, 5, '__proto__', 'C:a.png', 'a\0.png', 'CON.png', 'x'.repeat(300) + '.png']) {
        assert.equal(named({ avatar }), false, String(avatar));
    }
    for (const file of ['..', '../x', '..\\x', '.x', 'x.', 'x ', 'nul', 'a\nb', 'a<b', '哈'.repeat(100), undefined, {}]) assert.equal(named({ file }), false, String(file));
    for (const name of ['', null, {}, 'x'.repeat(301)]) assert.equal(named({ name }), false);
    assert.equal(core.isNamed(null), false);
});

test('显示用的文字去掉隐藏字符', () => {
    assert.equal(core.plain('手\u202e机\u0000\n A', 20), '手机 A');
    assert.equal(core.plain('😀'.repeat(30), 5), '😀😀😀😀😀…');
    assert.equal(core.plain({ toString: () => 'x' }, 5), 'x');
    assert.equal(core.plain(null, 5), '');
});

test('会丢几句', () => {
    assert.equal(core.lostLines(chat(m1, m2, m3), chat(m1, m3)), 1);
    assert.equal(core.lostLines(chat(m1, m1, m2), chat(m1)), 2);
    assert.equal(core.lostLines([], chat(m1)), 0);
});

test('解压炸弹：超过上限立刻停', async () => {
    const keys = await core.deriveKeys('ABCD-EFGH-JKMN-PQRS');
    const { gzipSync } = await import('node:zlib');
    const bomb = async (label, mb) => {
        const zipped = gzipSync(Buffer.alloc(mb * 1024 * 1024, 32));
        const bytes = new Uint8Array(5 + zipped.length);
        bytes[0] = 1;
        new DataView(bytes.buffer).setUint32(1, zipped.length);
        bytes.set(zipped, 5);
        return core.seal(keys, label, bytes);
    };
    await assert.rejects(core.openChat(keys, 'i', 'r', await bomb('chat|i|r', 80)), { code: 'too_large' });
    await assert.rejects(core.openNote(keys, 'n', core.toBase64(await bomb('n', 1))), { code: 'too_large' });
    await assert.rejects(core.sealNote(keys, 'n', 'x'.repeat(70_000)), { code: 'too_large' });
});

test('隐藏消息、改思维链也算改动，两边各改各的都留着', async () => {
    const think = (text) => ({ ...m3, extra: { reasoning: text } });
    const hidden = { ...m1, is_system: true };
    const old = chat(m1, m2, think('甲'));
    for (const edited of [chat(hidden, m2, think('甲')), chat(m1, m2, think('乙')), chat(m1, m2, m3)]) {
        assert.notEqual(await core.digest(edited), await core.digest(old));
        assert.equal(await core.compare(old, edited, [], [await core.digest(old)]), 'take');
        // 这边改了，那边没见过这一改、又接着聊了。
        assert.equal(await core.compare(edited, chat(m1, m2, think('甲'), m4), [await core.digest(old)], [await core.digest(old)]), 'both');
    }
    const swiped = (...swipes) => ({ ...m1, swipes });
    assert.equal(await core.compare(chat(swiped('你好', '嗨')), chat(swiped('你好', '早'), m2)), 'both', '备选回复也不能丢');
    assert.equal(await core.compare(chat(swiped('你好', '嗨')), chat(swiped('你好', '嗨', '早'), m2)), 'take');
    assert.equal(core.isChat(chat({ mes: 'a', extra: { reasoning: {} } })), false);
});

test('酒馆开在公开网址上，又没法隐藏来源时，一个请求都不发', async () => {
    const { Relay } = await import('../relay-client.js');
    const sent = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url) => { sent.push(String(url)); return new Response('{"pending":true}'); };
    const at = (href) => Object.defineProperty(globalThis, 'location', { value: href && new URL(href), configurable: true });
    const ask = (relay) => new Relay(relay, { space: '0'.repeat(32), token: 'f'.repeat(64) }, 'e'.repeat(32)).state();
    try {
        at('https://tavern.example.com/');
        await assert.rejects(ask('https://relay.example.com'), { code: 'no_room' });
        assert.deepEqual(sent, []);
        // 酒馆就开在本机，或者中转站就在本机：没有要瞒的网址，照常。
        await ask('http://127.0.0.1:9');
        for (const home of ['http://localhost:8000/', 'http://127.0.0.1:8000/', 'http://tauri.localhost/', 'tauri://localhost']) {
            at(home);
            assert.deepEqual(await ask('https://relay.example.com'), { pending: true });
        }
        assert.equal(sent.length, 5);
    } finally {
        globalThis.fetch = realFetch;
        delete globalThis.location;
    }
});

test('拆开再拼回去是原样；只改一处就只多一处改动', async () => {
    const { changesSince, isChange, join, mark, marksOf, merge, split } = await import('../parts.js');
    const value = {
        a: 1, 空: {}, 空列表: [], 没有: null, 深: { 一: { 二: { 三: [1, 2] } } },
        列表: [{ id: 'x', v: 1 }, { id: 'y', v: 2 }], 编号: [{ id: 3, v: 1 }], 没编号: [{ v: 1 }], 重号: [{ id: 'x' }, { id: 'x' }], '0': 'n', '["a"]': '怪名字',
    };
    for (const depth of [1, 2, 3, 12]) assert.deepEqual(join(split(value, depth)), value, String(depth));
    assert.deepEqual(join(split({}, 3)), {});
    const next = structuredClone(value); next.列表[1].v = 9; delete next.a; next.深.一.二.新 = 1;
    const change = changesSince(split(next, 12), marksOf(split(value, 12)));
    assert.deepEqual([Object.keys(change.set).sort(), Object.keys(change.gone)], [['["列表",["y"]]', '["深","一","二","新"]'], ['["a"]']]);
    assert.deepEqual(join(merge(split(value, 12), change, null).parts), next);
    assert.equal(isChange(JSON.parse(JSON.stringify(change))), true);
    for (const path of ['["__proto__"]', '["a",["x"],"b"]', '[]', 'x', '["a", "b"]', '[["x","y"]]', '[1]']) assert.equal(isChange({ set: { [path]: [0, 1] }, gone: {} }), false, path);
    assert.equal(isChange({ set: { '["a",["x"]]': [0, { id: 'y' }] }, gone: {} }), false, '编号对不上');
    assert.equal(({}).polluted, undefined);
    const marks = new Set(Array.from({ length: 200_000 }, (_, i) => mark(`第${i}句`)));
    assert.equal(marks.size, 200_000, '指纹不撞');
});

test('角色卡拆开再合上：设定一个字不差，图片原样；太大时只缩图片', async () => {
    const { chunksOf, fitImage, isNote, putTogether, takeApart } = await import('../card.js');
    const { crc32 } = await import('node:zlib');
    const chunk = (type, body) => {
        const whole = Buffer.concat([Buffer.alloc(4), Buffer.from(type), Buffer.from(body), Buffer.alloc(4)]);
        whole.writeUInt32BE(whole.length - 12);
        whole.writeUInt32BE(crc32(whole.subarray(4, -4)), whole.length - 4);
        return whole;
    };
    const start = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const png = (...chunks) => new Uint8Array(Buffer.concat([start, ...chunks, chunk('IEND', '')]));
    const word = (key, text) => chunk('tEXt', `${key}\0${Buffer.from(text).toString('base64')}`);
    const kinds = (bytes) => chunksOf(bytes).map((one) => Buffer.from(one.subarray(4, 8)).toString()).join();
    const card = JSON.stringify({ spec: 'chara_card_v2', data: { name: '小雨', description: '😀\n设定'.repeat(9000) } });
    const [pixels, other] = [chunk('IDAT', Buffer.alloc(5000, 3)), chunk('tEXt', 'parameters\0abc')];

    const whole = png(pixels, other, word('chara', card), word('ccv3', card.replace('v2', 'v3')));
    const { image, note } = await takeApart(whole);
    assert.equal(note, card);
    assert.deepEqual(Buffer.from(image), Buffer.from(png(pixels, other)), '图片和别的块不动');
    const again = await putTogether(image, note);
    assert.deepEqual(Buffer.from(again), Buffer.from(png(pixels, other, word('chara', card))), '跟酒馆写的一模一样，校验也对');
    assert.equal((await takeApart(png(pixels, word('ccv3', card)))).note, card, '只有新格式的也认');
    // 认不出来的，整张原样传。
    for (const odd of [png(pixels), png(pixels, chunk('tEXt', 'chara\0***')), png(pixels, word('chara', '不是设定')), png(pixels, word('chara', Buffer.from([0xff, 0xfe]))), new Uint8Array([...start, 1, 2, 3])]) {
        assert.deepEqual(await takeApart(odd), { image: odd });
    }
    for (const bad of [undefined, null, 5, '', 'null', '[]', '{}', '{"data":{"name":1}}']) assert.equal(isNote(bad), false, String(bad));
    // 写坏的长度不会读过头。
    const broken = png(pixels);
    new DataView(broken.buffer).setUint32(8, 0xffffffff);
    assert.equal(kinds(broken), '');

    const drawn = [];
    globalThis.createImageBitmap = async () => ({ width: 3000, height: 1500 });
    globalThis.OffscreenCanvas = class {
        constructor(width, height) { Object.assign(this, { width, height }); }
        getContext = () => ({ drawImage() {} });
        async convertToBlob() { drawn.push([this.width, this.height]); return new Blob([png(chunk('IDAT', Buffer.alloc(this.width * 10)))]); }
    };
    try {
        assert.equal(await fitImage(whole, whole.length), whole, '放得下就不动');
        assert.ok((await fitImage(whole, 9_000)).length <= 9_000);
        assert.deepEqual(drawn, [[1536, 768], [1024, 512], [768, 384]], '从大到小试，比例不变');
        assert.equal(await fitImage(whole, 2_000), null, '最小的图也装不下');
    } finally {
        delete globalThis.createImageBitmap;
        delete globalThis.OffscreenCanvas;
    }
});
