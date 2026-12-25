// 用 Cloudflare 官方的本地运行环境测中转站：node --test test/relay.test.mjs
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';

const require = createRequire(process.env.MINIFLARE_FROM ?? import.meta.url);
const { Miniflare } = require('miniflare');
const script = readFileSync(fileURLToPath(new URL('../relay/worker.js', import.meta.url)), 'utf8');

const start = (limits) => new Miniflare({
    modules: true, script, compatibilityDate: '2026-08-01',
    durableObjects: { SPACES: { className: 'Space', useSQLite: true }, GATE: { className: 'Gate', useSQLite: true } },
    bindings: { LIMITS: JSON.stringify(limits) },
});
const rand = (n) => [...crypto.getRandomValues(new Uint8Array(n))].map((b) => b.toString(16).padStart(2, '0')).join('');
const label = btoa('label');
const idOf = async (secret) => Buffer.from(await crypto.subtle.digest('SHA-256', Buffer.from(secret))).toString('hex').slice(0, 32);

let mf, short, limited, tight;
before(async () => {
    mf = start({ newSpacesPerDay: 1000 });
    short = start({ newSpacesPerDay: 50, keepChatMs: 1500, openMs: 1500, chatBytes: 3 * 1024 * 1024 });
    limited = start({ newSpacesPerDay: 1, allNewSpacesPerDay: 6 });
    tight = start({ newSpacesPerDay: 100, uploadsPerDay: 5, changesPerDay: 6, asks: 4, spaceBytes: 100_000, chatBytes: 80_000, lonelySpaceMs: 1000, keepChatMs: 60_000, bodyMs: 700 });
    await Promise.all([mf.ready, short.ready, limited.ready, tight.ready]);
});
after(() => Promise.all([mf, short, limited, tight].map((server) => server.dispose())));

class Pair {
    constructor(server = mf) { this.server = server; this.space = rand(16); this.token = rand(32); }
    /** 跟插件一样：什么都写在正文第一行，换行之后是内容。 */
    async call(method, path, { device, headers = {}, info = {}, body = '', token = this.token } = {}) {
        const whole = await new Blob([`${JSON.stringify({ method, token, device, ...info })}\n`, body]).arrayBuffer();
        return this.server.dispatchFetch(`http://x/v1/s/${this.space}${path}`, { method: 'POST', body: whole, headers });
    }
    async join(create = false, device = rand(16), ip = null) {
        const headers = ip ? { 'CF-Connecting-IP': ip } : {};
        const answer = await this.call('POST', create ? '/create' : '/join', { device, headers, body: JSON.stringify({ label }) });
        return { status: answer.status, device, body: await answer.json() };
    }
    approve = async (by, device) => (await this.call('POST', `/devices/${await idOf(device)}/approve`, { device: by })).status;
    async add(by) {
        assert.equal((await this.call('POST', '/open', { device: by })).status, 200);
        const joined = await this.join();
        assert.deepEqual([joined.status, joined.body.pending], [200, true]);
        assert.equal(await this.approve(by, joined.device), 200);
        return joined.device;
    }
    async put(device, item, { rev = rand(16), at = Date.now(), body = crypto.getRandomValues(new Uint8Array(500)), meta = btoa('m') } = {}) {
        const answer = await this.call('PUT', `/chats/${item}`, { device, body, info: { rev, at, meta } });
        return { status: answer.status, rev, body: await answer.json() };
    }
    state = async (device) => (await this.call('GET', '/state', { device })).json();
    got = async (device, item, rev) => (await this.call('POST', `/chats/${item}/${rev}/got`, { device })).status;
    get = (device, item, rev) => this.call('GET', `/chats/${item}/${rev}`, { device });
}
async function paired(server) {
    const pair = new Pair(server);
    const first = await pair.join(true);
    assert.equal(first.status, 200);
    assert.equal(first.body.devices.length, 1);
    return [pair, first.device, await pair.add(first.device)];
}

test('送达后立刻删除，只剩没有内容的回执', async () => {
    const [pair, a, b] = await paired();
    const item = rand(20);
    const body = crypto.getRandomValues(new Uint8Array(65536)); 
    const { status, rev } = await pair.put(a, item, { body });
    assert.equal(status, 200);
    let chat = (await pair.state(b)).chats[0];
    assert.deepEqual([chat.held, chat.done, chat.sender], [false, false, await idOf(a)]);
    assert.equal((await pair.state(a)).chats[0].held, true);
    assert.deepEqual(new Uint8Array(await (await pair.get(b, item, rev)).arrayBuffer()), body);
    assert.equal(await pair.got(b, item, rev), 200);
    assert.equal((await pair.get(b, item, rev)).status, 404);
    chat = (await pair.state(a)).chats[0];
    assert.deepEqual([chat.done, chat.meta, chat.size], [true, '', 0]);
});

test('跨多块的大文件原样取回，超限拒绝', async () => {
    const [pair, a, b] = await paired(short);
    const item = rand(20);
    const body = new Uint8Array(3 * 1024 * 1024); for (let i = 0; i < body.length; i += 65536) crypto.getRandomValues(body.subarray(i, i + 65536));
    const { status, rev } = await pair.put(a, item, { body });
    assert.equal(status, 200);
    assert.equal(Buffer.compare(Buffer.from(await (await pair.get(b, item, rev)).arrayBuffer()), Buffer.from(body)), 0);
    const over = await pair.put(a, rand(20), { body: new Uint8Array(3 * 1024 * 1024 + 1) });
    assert.deepEqual([over.status, over.body.error], [413, 'too_large']);
});

test('最多留 4 个，挤掉最旧的；更旧的不能挤掉更新的', async () => {
    const [pair, a, b] = await paired();
    const now = Date.now();
    const items = Array.from({ length: 6 }, () => rand(20));
    for (let i = 0; i < 6; i++) assert.equal((await pair.put(a, items[i], { at: now + i })).status, 200);
    assert.deepEqual((await pair.state(b)).chats.map((c) => c.item), [items[5], items[4], items[3], items[2]]);
    const late = await pair.put(a, items[0], { at: now });
    assert.deepEqual([late.status, late.body.error], [409, 'full']);
});

test('没取过对方新版本时不能盖掉它，取过就可以', async () => {
    const [pair, a, b] = await paired();
    const item = rand(20);
    const first = await pair.put(a, item);
    const clash = await pair.put(b, item);
    assert.deepEqual([clash.status, clash.body.error, clash.body.rev], [409, 'newer_waiting', first.rev]);
    assert.equal((await pair.put(a, item)).status, 200, '发送的人可以更新自己的');
    const rev = (await pair.state(b)).chats[0].rev;
    await pair.got(b, item, rev);
    assert.equal((await pair.put(b, item)).status, 200);
    assert.equal(await pair.got(a, item, rev), 404, '旧版本的确认不算数');
});

test('三台设备要都拿到才删；移除设备后重新结算', async () => {
    const [pair, a, b] = await paired();
    const c = await pair.add(a);
    const item = rand(20);
    const { rev } = await pair.put(a, item);
    await pair.got(b, item, rev);
    assert.equal((await pair.state(a)).chats[0].done, false);
    assert.equal((await pair.call('DELETE', `/devices/${await idOf(c)}`, { device: a })).status, 200);
    assert.equal((await pair.state(a)).chats[0].done, true);
    assert.equal((await pair.call('GET', '/state', { device: c })).status, 404);
});

test('口令不对什么都做不了', async () => {
    const [pair, a] = await paired();
    const item = rand(20);
    const { rev } = await pair.put(a, item);
    const token = rand(32);
    for (const [method, path] of [['GET', '/state'], ['GET', `/chats/${item}/${rev}`], ['DELETE', ''], ['DELETE', `/devices/${await idOf(a)}`], ['POST', `/devices/${await idOf(a)}/approve`], ['POST', `/chats/${item}/${rev}/got`]]) {
        assert.equal((await pair.call(method, path, { device: a, token })).status, 404, `${method} ${path}`);
    }
    assert.equal((await pair.call('POST', '/join', { token, device: rand(16), body: JSON.stringify({ label }) })).status, 404);
    assert.equal((await pair.call('GET', '/state', { device: a, token: 'x' })).status, 401);
    assert.equal((await pair.state(a)).chats.length, 1);
});

test('有正确配对码、但没被允许的设备什么都拿不到', async () => {
    const [pair, a, b] = await paired();
    const item = rand(20);
    const { rev } = await pair.put(a, item);
    await pair.call('POST', '/open', { device: a });
    const thief = await pair.join();
    assert.deepEqual(Object.keys(thief.body).sort(), ['now', 'pending']);
    const state = await pair.state(thief.device);
    assert.deepEqual(Object.keys(state).sort(), ['now', 'pending']);
    const [idA, idT] = [await idOf(a), await idOf(thief.device)];
    for (const [method, path] of [['GET', `/chats/${item}/${rev}`], ['PUT', `/chats/${item}`], ['POST', `/chats/${item}/${rev}/got`],
        ['DELETE', ''], ['POST', '/open'], ['DELETE', `/devices/${idA}`], ['POST', `/devices/${idT}/approve`]]) {
        const answer = await pair.call(method, path, { device: thief.device, body: method === 'PUT' ? 'x' : undefined });
        assert.deepEqual([answer.status, (await answer.json()).error], [403, 'pending'], `${method} ${path}`);
    }
    // 重新加入一次、声称自己是新建者，都不能自己变成已允许。
    assert.equal((await pair.join(false, thief.device)).body.pending, true);
    assert.equal((await pair.join(true, thief.device)).status, 404);
    // 等待中的设备不算数：不影响送达就删。
    await pair.got(b, item, rev);
    assert.equal((await pair.state(a)).chats[0].done, true);
    // 拿公开的编号当秘密也冒充不了。
    assert.equal((await pair.call('GET', '/state', { device: idA })).status, 404);
    assert.deepEqual((await pair.state(a)).requests.map((r) => r.id), [idT]);
    assert.equal((await pair.call('DELETE', `/devices/${idT}`, { device: a })).status, 200);
    assert.equal((await pair.call('GET', '/state', { device: thief.device })).status, 404);
    assert.equal((await pair.call('POST', `/devices/${idT}/approve`, { device: a })).status, 404);
});

test('通道关着时，正确的码和乱填的码回答一模一样', async () => {
    const [pair, a, b] = await paired();
    const whole = async (answer) => [answer.status, await answer.text(), [...answer.headers].filter(([name]) => name !== 'date').sort()];
    const nobody = new Pair();
    for (const [method, path] of [['POST', '/join'], ['GET', '/state'], ['DELETE', ''], ['POST', '/open'], ['GET', `/chats/${rand(20)}/${rand(16)}`]]) {
        const body = method === 'POST' && path === '/join' ? JSON.stringify({ label }) : undefined;
        const right = await whole(await pair.call(method, path, { device: rand(16), body }));
        const wrong = await whole(await nobody.call(method, path, { device: rand(16), body }));
        assert.equal(right[0], 404);
        assert.deepEqual(right, wrong, `${method} ${path}`);
    }
    // 已经连上的不受影响，还能重新打开通道。
    assert.equal((await pair.state(b)).devices.length, 2);
    assert.equal((await pair.state(a)).open, 0, '连上一台后自动关');
    await pair.call('POST', '/open', { device: b });
    assert.ok((await pair.state(a)).open > Date.now() + 9 * 60_000);
    assert.equal((await pair.join()).body.pending, true);
    await pair.call('DELETE', '/open', { device: a });
    assert.equal((await pair.state(a)).requests.length, 0);
    assert.equal((await pair.join()).status, 404);
});

test('到时自动关：没连上的作废，已连上的保持', async () => {
    const pair = new Pair(short);
    const { device: a } = await pair.join(true);
    const late = await pair.join();
    assert.equal(late.body.pending, true);
    await new Promise((done) => setTimeout(done, 1700));
    assert.equal((await pair.join()).status, 404);
    assert.equal((await pair.call('GET', '/state', { device: late.device })).status, 404);
    assert.equal(await pair.approve(a, late.device), 404);
    assert.equal((await pair.state(a)).devices.length, 1);
    const b = await pair.add(a);
    await new Promise((done) => setTimeout(done, 1700));
    assert.equal((await pair.state(b)).devices.length, 2);
});

test('输错码不占用新建次数', async () => {
    for (let i = 0; i < 6; i++) assert.equal((await new Pair(limited).join()).status, 404);
    assert.equal((await new Pair(limited).join(true)).status, 200);
    assert.equal((await new Pair(limited).join(true)).body.error, 'too_many_spaces');
});

test('被移除的设备有配对码也要重新等允许；申请有上限、会过期', async () => {
    const [pair, a, b] = await paired(short);
    await pair.call('DELETE', `/devices/${await idOf(b)}`, { device: a });
    assert.equal((await pair.join(false, b)).status, 404);
    await pair.call('POST', '/open', { device: a });
    assert.equal((await pair.join(false, b)).body.pending, true);
    await pair.join(); await pair.join();
    const extra = await pair.join();
    assert.deepEqual([extra.status, extra.body.error], [429, 'too_many_requests']);
    await new Promise((done) => setTimeout(done, 1700));
    assert.equal((await pair.state(a)).requests.length, 0);
    assert.equal((await pair.call('GET', '/state', { device: b })).status, 404);
});

test('最后一台退出后整组清空', async () => {
    const pair = new Pair();
    const { device } = await pair.join(true);
    await pair.join();
    await pair.call('DELETE', `/devices/${await idOf(device)}`, { device });
    assert.equal((await pair.join()).body.error, 'no_space');
});

test('同一个聊天从大改小，不会残留旧的尾巴', async () => {
    const [pair, a, b] = await paired();
    const item = rand(20);
    await pair.put(a, item, { body: new Uint8Array(2_500_000).fill(1) });
    const { rev } = await pair.put(a, item, { body: new Uint8Array(1_200_000).fill(2) });
    const back = new Uint8Array(await (await pair.get(b, item, rev)).arrayBuffer());
    assert.equal(back.length, 1_200_000);
    assert.ok(back.every((byte) => byte === 2));
    await pair.got(b, item, rev);
    const again = await pair.put(b, item, { body: new Uint8Array(10).fill(3) });
    const chat = (await pair.state(a)).chats[0];
    assert.deepEqual([chat.rev, chat.done, chat.held, chat.size], [again.rev, false, false, 10]);
    assert.deepEqual([...new Uint8Array(await (await pair.get(a, item, again.rev)).arrayBuffer())], Array(10).fill(3));
});

test('两组配对互相看不到', async () => {
    const [one, a] = await paired();
    const [two, b] = await paired();
    const item = rand(20);
    const { rev } = await one.put(a, item);
    assert.equal((await two.state(b)).chats.length, 0);
    assert.equal((await two.get(b, item, rev)).status, 404);
    assert.equal((await two.call('GET', '/state', { device: a })).status, 404);
});

test('不存在的配对码不会被当成新建', async () => {
    const pair = new Pair();
    const answer = await pair.join(false);
    assert.deepEqual([answer.status, answer.body.error], [404, 'no_space']);
    assert.equal((await pair.join(true)).status, 200);
});

test('全部作废后什么都不剩，可以重新建', async () => {
    const [pair, a] = await paired();
    await pair.put(a, rand(20));
    assert.equal((await pair.call('DELETE', '', { device: a })).status, 200);
    assert.equal((await pair.call('GET', '/state', { device: a })).status, 404);
    assert.equal((await pair.join(true)).body.chats.length, 0);
});

test('坏请求都被挡下', async () => {
    const [pair, a] = await paired();
    const item = rand(20);
    const bad = async (options) => (await pair.put(a, item, options)).status;
    assert.equal(await bad({ rev: 'zz' }), 400);
    assert.equal(await bad({ at: 0 }), 400);
    assert.equal(await bad({ at: -5 }), 400);
    assert.equal(await bad({ at: 1.5 }), 400);
    assert.equal(await bad({ meta: 'A'.repeat(5000) }), 400);
    assert.equal(await bad({ meta: '<b>' }), 400);
    assert.equal((await pair.call('PUT', '/chats/abc', { device: a, body: 'x' })).status, 404);
    assert.equal((await pair.call('POST', '/join', { device: a, body: '{' })).status, 400);
    assert.equal((await pair.call('POST', '/join', { device: a, body: 'x'.repeat(5000) })).status, 413);
    assert.equal(await bad({ body: '' }), 400);
    assert.equal((await pair.call('POST', '/join', { device: 'x', body: JSON.stringify({ label }) })).status, 400);
    assert.equal((await mf.dispatchFetch('http://x/v1/s/../../etc')).status, 404);
    assert.equal((await pair.state(a)).chats.length, 0);
});

test('最多 8 台设备', async () => {
    const [pair, a] = await paired();
    for (let i = 0; i < 6; i++) await pair.add(a);
    await pair.call('POST', '/open', { device: a });
    const extra = await pair.join();
    assert.deepEqual([extra.status, extra.body.error], [409, 'too_many_devices']);
});

test('到期自动删，不靠有人来取', async () => {
    const [pair, a, b] = await paired(short);
    const item = rand(20);
    const { rev } = await pair.put(a, item);
    assert.equal((await pair.get(b, item, rev)).status, 200);
    await new Promise((done) => setTimeout(done, 3200));
    // 直接取内容（这条路不会顺手清理），能证明是闹钟删的。
    assert.equal((await pair.get(b, item, rev)).status, 404);
});

test('第一行乱写的都拒绝，写什么也冒充不了中转站自己加的标记', async (t) => {
    const own = start({ newSpacesPerDay: 1 });
    t.after(() => own.dispose());
    const [pair, a] = await paired(own);
    const send = async (body, options = {}) => (await own.dispatchFetch(`http://x/v1/s/${options.space ?? pair.space}${options.path ?? '/state'}`, { method: options.method ?? 'POST', body })).status;
    const good = { method: 'GET', token: pair.token, device: a };
    const line = (change) => `${JSON.stringify({ ...good, ...change })}\n`;
    assert.equal(await send(line({})), 200);
    for (const bad of ['', '\n', 'x', 'null\n', '[]\n', '{\n', JSON.stringify(good), ' '.repeat(8192) + line({}), '\xff\xfe\n',
        line({ method: undefined }), line({ method: 'OPTIONS' }), line({ method: ['GET', 'x'] }), line({ device: 'a\nX-May-Create: 1' }), line({ device: '名字' })]) {
        assert.equal(await send(bad), 400, JSON.stringify(bad).slice(0, 80));
    }
    for (const token of [undefined, null, '', 'x', 5, {}, `${pair.token} `, `${pair.token}\n`]) assert.ok([400, 401].includes(await send(line({ token }))), String(token));
    assert.equal(await send(undefined, { method: 'GET' }), 404);
    assert.equal(await send(line({}), { method: 'PUT' }), 404);
    // 这个来源今天已经建过一组，自己写上「允许新建」也没用。
    const extra = { method: 'POST', 'X-May-Create': '1', mayCreate: '1', headers: { 'X-May-Create': '1' } };
    assert.equal(await send(line(extra) + JSON.stringify({ label }), { space: rand(16), path: '/create' }), 429);
});

test('跨站访问头齐全', async () => {
    const [pair, a] = await paired();
    const answer = await pair.call('GET', '/state', { device: a });
    assert.equal(answer.headers.get('access-control-allow-origin'), '*');
    assert.equal(answer.headers.get('cache-control'), 'no-store');
});

test('乱试的码不留下任何东西', async () => {
    const pair = new Pair();
    for (const [method, path] of [['POST', '/join'], ['GET', '/state'], ['PUT', `/chats/${rand(20)}`], ['DELETE', '']]) {
        const body = method === 'POST' || method === 'PUT' ? JSON.stringify({ label }) : undefined;
        assert.equal((await pair.call(method, path, { device: rand(16), body })).status, 404, `${method} ${path}`);
    }
    // 之后照样能用这个码新建，说明前面没有占住。
    assert.equal((await pair.join(true)).status, 200);
});

test('新建次数：IPv6 按段算，全站每天也有上限', async () => {
    const create = async (ip) => (await new Pair(limited).join(true, undefined, ip)).status;
    assert.equal(await create('2001:db8:1:2::1'), 200);
    assert.equal(await create('2001:db8:1:2:ffff::9'), 429, '同一段地址里换一个');
    assert.equal(await create('2001:0db8:0001:0002:0:0:0:7'), 429, '换个写法');
    assert.equal(await create('2001:db8:1:3::1'), 200);
    assert.equal(await create('2001:db8:1:4::1'), 200);
    assert.equal(await create('2001:db8:1:5::1'), 429, '上一级的段也有数');
    assert.equal(await create('::ffff:9.9.9.9'), 200);
    assert.equal(await create('9.9.9.9'), 429, '同一个 IPv4 的两种写法');
    const more = [];
    for (let i = 0; i < 4; i++) more.push(await create(`8.8.8.${i}`));
    assert.equal(more.at(-1), 429, '全站上限');
});

test('只有一台设备时不收内容', async () => {
    const pair = new Pair();
    const { device } = await pair.join(true);
    const answer = await pair.put(device, rand(20));
    assert.deepEqual([answer.status, answer.body.error], [409, 'alone']);
});

test('一组每天能上传的次数有数，用完了还能管理设备', async () => {
    const [pair, a, b] = await paired(tight);
    const item = rand(20);
    let last;
    for (let i = 0; i < 5; i++) { last = await pair.put(a, item); assert.equal(last.status, 200); }
    const over = await pair.put(a, item);
    assert.deepEqual([over.status, over.body.error], [429, 'slow_down']);
    assert.equal((await pair.state(a)).uploads_left, 0);
    assert.equal(await pair.got(b, item, last.rev), 200, '已经传的照样能取走');
    assert.equal((await pair.state(a)).chats[0].done, true);
    await pair.add(a);
    assert.equal((await pair.state(a)).devices.length, 3);
    // 改名、开通道也有数。
    let status = 200;
    for (let i = 0; i < 8 && status === 200; i++) status = (await pair.join(false, a)).status;
    assert.equal(status, 429);
});

test('一组占用的总大小有上限，挤掉最旧的', async () => {
    const [pair, a, b] = await paired(tight);
    const now = Date.now() - 1000;
    const [one, two] = [rand(20), rand(20)];
    assert.equal((await pair.put(a, one, { at: now, body: new Uint8Array(60_000).fill(1) })).status, 200);
    assert.equal((await pair.put(a, two, { at: now + 1, body: new Uint8Array(60_000).fill(1) })).status, 200);
    assert.deepEqual((await pair.state(b)).chats.map((c) => c.item), [two]);
    const older = await pair.put(a, one, { at: now, body: new Uint8Array(60_000).fill(1) });
    assert.deepEqual([older.status, older.body.error], [409, 'full']);
});

test('时间写到将来也占不了便宜', async () => {
    const [pair, a, b] = await paired();
    for (let i = 0; i < 4; i++) assert.equal((await pair.put(a, rand(20), { at: Date.now() + 9e10 })).status, 200);
    const mine = rand(20);
    await new Promise((done) => setTimeout(done, 5));
    assert.equal((await pair.put(b, mine)).status, 200);
    assert.ok((await pair.state(a)).chats.some((c) => c.item === mine));
});

test('通道开一次，申请次数有限；等待中的反复申请不算新的', async () => {
    const pair = new Pair(tight);
    const { device: a } = await pair.join(true);
    const seen = [];
    for (let i = 0; i < 6; i++) {
        const guest = await pair.join();
        seen.push(guest.status);
        if (guest.status === 200) {
            assert.equal((await pair.join(false, guest.device)).body.pending, true);
            assert.equal((await pair.call('DELETE', `/devices/${await idOf(guest.device)}`, { device: guest.device })).status, 200);
        }
    }
    assert.deepEqual(seen, [200, 200, 200, 200, 429, 429]);
    await pair.add(a);
});

test('一直只有一台设备的组会自己消失', async () => {
    const pair = new Pair(tight);
    const { device } = await pair.join(true);
    const [full, a] = await paired(tight);
    await new Promise((done) => setTimeout(done, 3200));
    assert.equal((await pair.call('GET', '/state', { device })).status, 404);
    assert.equal((await full.state(a)).devices.length, 2);
    assert.equal((await pair.join(true)).status, 200);
});

test('只剩一台时，没送出去的内容马上删', async () => {
    const [pair, a, b] = await paired();
    const item = rand(20);
    const { rev } = await pair.put(a, item);
    await pair.call('DELETE', `/devices/${await idOf(b)}`, { device: a });
    assert.equal((await pair.state(a)).chats.length, 0);
    assert.equal((await pair.get(a, item, rev)).status, 404);
});

test('故意慢慢传的，到时就断开', async () => {
    const [pair, a] = await paired(tight);
    const url = await tight.ready;
    const { request } = await import('node:http');
    const started = Date.now();
    const status = await new Promise((done) => {
        const slow = request(new URL(`/v1/s/${pair.space}/chats/${rand(20)}`, url), {
            method: 'POST', headers: { 'Content-Length': 5000 },
        }, (answer) => { answer.resume(); done(answer.statusCode); });
        slow.on('error', () => done('cut'));
        slow.write(`${JSON.stringify({ method: 'PUT', token: pair.token, device: a, rev: rand(16), at: Date.now(), meta: btoa('m') })}\nx`);
        setTimeout(() => slow.destroy(), 5000).unref();
    });
    assert.ok(status === 408 || status === 'cut', String(status));
    assert.ok(Date.now() - started < 4000);
});
