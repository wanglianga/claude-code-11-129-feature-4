// 端到端冒烟：真实浏览器中驱动 React UI，验证发帧、模拟、日志与 IndexedDB 恢复。
// 运行：npm run smoke（需先启动 vite dev，或脚本内部自行处理）
import { chromium } from 'playwright';

const BASE = process.env.SMOKE_URL || 'http://localhost:8099';
const errors = [];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const page = await chromium.launch({ headless: true }).then((b) => b.newPage({ baseURL: BASE }));
page.on('console', (m) => {
  if (m.type() === 'error') errors.push(`console.error: ${m.text()}`);
});
page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));

await page.goto('/');
await page.waitForFunction(() => window.__lab !== undefined);

const getState = () => page.evaluate(() => window.__lab.getState());
const action = (name, ...args) => page.evaluate(([n, a]) => window.__lab.getState()[n](...a), [name, args]);
const scenarioSelect = () => page.locator('.toolbar select').first();

async function loadScenario(id) {
  await scenarioSelect().selectOption(id);
  await sleep(100);
}
async function selectDevice(id) {
  await action('setSelection', { type: 'device', id });
}
async function sendFromHost(hostId, dst, bytes = 10, budget = 8) {
  await selectDevice(hostId);
  await page.locator('input[name="dst"]').fill(dst);
  await page.locator('input[name="bytes"]').fill(String(bytes));
  await page.locator('input[name="budget"]').fill(String(budget));
  await page.getByRole('button', { name: '发送帧' }).click();
  await sleep(50);
}
async function runIdle() {
  await page.getByRole('button', { name: /跑到静止/ }).click();
  await sleep(200);
}
const host = (s, name) => s.project.devices.find((d) => d.kind === 'host' && d.name === name);
const sw = (s, name) => s.project.devices.find((d) => d.kind === 'switch' && d.name === name);
const kinds = (s) => s.project.logs.map((l) => l.kind);
const recv = (s, id) => s.project.hostRuntime[id].received.length;

// ---------- 场景① 首次未知洪泛（走 UI 发帧表单） ----------
await loadScenario('flood');
let s = await getState();
const h1 = host(s, 'H1'), h2 = host(s, 'H2'), h3 = host(s, 'H3');
await sendFromHost(h1.id, h2.mac);
// 单步几次，确认 SVG 在途帧出现
await page.getByRole('button', { name: /单步/ }).click();
await sleep(80);
const inflightCount = await page.locator('.inflight').count();
if (!(inflightCount >= 1)) throw new Error('单步后画布未出现 SVG 在途帧');
await runIdle();
s = await getState();
if (recv(s, h2.id) !== 1 || recv(s, h3.id) !== 1) throw new Error('场景①：洪泛交付数量不对');
if (!kinds(s).includes('flood') || !kinds(s).includes('learn')) throw new Error('场景①：缺少 flood/learn 日志');
if (s.project.switchRuntime[sw(s, 'SW1').id].table.length !== 1) throw new Error('场景①：学习表应为 1 项');
if (await page.locator('.log-row').count() < 3) throw new Error('场景①：日志表未渲染实际事件');

// ---------- 场景② 学习后单播 ----------
await sendFromHost(h2.id, h1.mac);
await runIdle();
s = await getState();
if (!kinds(s).includes('unicast')) throw new Error('场景②：缺少 unicast 日志');
if (recv(s, h3.id) !== 1) throw new Error('场景②：单播不应再送达 H3');

// ---------- 场景③ 老化再洪泛 ----------
await loadScenario('aging');
s = await getState();
const a1 = host(s, 'H1'), a2 = host(s, 'H2'), a3 = host(s, 'H3');
const swA = sw(s, 'SW1');
await sendFromHost(a1.id, a2.mac);
await runIdle();
s = await getState();
if (s.project.switchRuntime[swA.id].table.length !== 1) throw new Error('场景③：首帧后应有学习项');
await action('runUntil', s.project.now + 30);
s = await getState();
if (!kinds(s).includes('age')) throw new Error('场景③：缺少老化事件');
if (s.project.switchRuntime[swA.id].table.length !== 0) throw new Error('场景③：老化后学习表应清空');
await selectDevice(a1.id);
await sendFromHost(a1.id, a2.mac);
await runIdle();
s = await getState();
if (kinds(s).filter((k) => k === 'flood').length !== 2) throw new Error('场景③：老化后应再次洪泛');
if (recv(s, a3.id) !== 2) throw new Error('场景③：H3 应收到两次洪泛');

// ---------- 场景④ 地址换口 ----------
await loadScenario('move');
s = await getState();
const m1 = host(s, 'H1'), m2 = host(s, 'H2'), swM = sw(s, 'SW1');
await sendFromHost(m1.id, m2.mac);
await runIdle();
const oldLink = s.project.links.find((l) => l.a.deviceId === m1.id || l.b.deviceId === m1.id);
await action('toggleLinkConnected', oldLink.id);
await action('removeLinkById', oldLink.id);
await action('clickPort', m1.id, 0);
await action('clickPort', swM.id, 3);
await sendFromHost(m1.id, m2.mac);
await runIdle();
s = await getState();
if (!kinds(s).includes('move')) throw new Error('场景④：缺少地址移动事件');
const entry = s.project.switchRuntime[swM.id].table.find((e) => e.mac === m1.mac);
if (entry.port !== 3) throw new Error('场景④：学习项应覆盖到端口 3');

// ---------- 场景⑤ 缓冲不足 ----------
await loadScenario('buffer');
s = await getState();
const b1 = host(s, 'H1');
await sendFromHost(b1.id, 'ff:ff:ff:ff:ff:ff');
await runIdle();
s = await getState();
if (!kinds(s).includes('drop-buffer')) throw new Error('场景⑤：缺少缓冲不足整帧丢弃');
if (s.project.switchRuntime[sw(s, 'SW1').id].bufferUsed !== 0) throw new Error('场景⑤：丢弃后缓冲应归零');

// ---------- 场景⑥ 环路预算停止 ----------
await loadScenario('loop');
s = await getState();
const l1 = host(s, 'H1');
await sendFromHost(l1.id, '02:00:00:00:00:99', 10, 5);
await runIdle();
s = await getState();
if (!kinds(s).includes('drop-budget')) throw new Error('场景⑥：缺少预算耗尽丢弃');
const idle = await page.evaluate(() => {
  const st = window.__lab.getState();
  return st.project.inFlight.length === 0 &&
    Object.values(st.project.switchRuntime).every((rt) =>
      rt.sharedQueue.length === 0 && rt.portQueues.every((q) => q.length === 0) &&
      rt.transmitting.every((t) => t === null));
});
if (!idle) throw new Error('场景⑥：环路未在预算耗尽后静止');

// ---------- 队头阻塞对照（经 store 切换两种队列模型） ----------
async function holExperiment(model) {
  await loadScenario('hol');
  s = await getState();
  const swH = sw(s, 'SW1');
  await action('updateSwitch', swH.id, { queueModel: model });
  const sender = host(s, 'Sender'), slow = host(s, 'Hslow'), fast = host(s, 'Hfast');
  await action('sendFrame', slow.id, sender.mac, 10, 8);
  await action('runIdle');
  await action('sendFrame', fast.id, sender.mac, 10, 8);
  await action('runIdle');
  await action('sendFrame', sender.id, slow.mac, 100, 8);
  await action('sendFrame', sender.id, slow.mac, 100, 8);
  await action('sendFrame', sender.id, fast.mac, 100, 8);
  await action('runIdle');
  s = await getState();
  const at = (name) => s.project.hostRuntime[host(s, name).id].received.filter((r) => r.frame.payloadBytes === 100)[0].at;
  return { fast: at('Hfast'), slow: at('Hslow') };
}
const perPort = await holExperiment('per-port');
if (!(perPort.fast < perPort.slow)) throw new Error('队头阻塞：每出口 FIFO 应让快出口先走');
const shared = await holExperiment('shared');
if (!(shared.fast > shared.slow)) throw new Error('队头阻塞：共享 FIFO 应挡住快出口');

// ---------- 场景⑦ 教学分片与重组（UI 发报文表单 + 乱序尾片先行） ----------
await loadScenario('frag');
s = await getState();
const g1 = host(s, 'H1'), g2 = host(s, 'H2'), g3 = host(s, 'H3');
if (g1.mtu !== 36) throw new Error('场景⑦：H1 出口 MTU 应为 36');
await selectDevice(g1.id);
await page.locator('input[name="msg-dst"]').fill(g2.mac);
await page.locator('input[name="msg-text"]').fill('abcdefghijklmnopqrstuvwxy'); // 25B → 16+9 两片
await page.getByRole('button', { name: '发送报文' }).click();
await sleep(50);
await runIdle();
s = await getState();
let msgs2 = s.project.hostRuntime[g2.id].receivedMessages;
if (msgs2.length !== 1) throw new Error('场景⑦：应重组交付 1 条报文');
if (msgs2[0].totalLen !== 25) throw new Error('场景⑦：报文总长应为 25');
if (String.fromCharCode(...msgs2[0].content) !== 'abcdefghijklmnopqrstuvwxy') throw new Error('场景⑦：报文字节与原报文不一致');
if (!kinds(s).includes('frag-send') || !kinds(s).includes('frag-accept') || !kinds(s).includes('frag-deliver'))
  throw new Error('场景⑦：缺少分片发出/接纳/交付日志');
if (s.project.hostRuntime[g3.id].receivedMessages.length !== 0) throw new Error('场景⑦：H3 目的非本机不应重组');
if (s.project.hostRuntime[g2.id].reassembler.usedBytes !== 0) throw new Error('场景⑦：交付后逻辑容量应释放为 0');
if (s.project.hostRuntime[g2.id].reassembler.tombstones.length !== 1) throw new Error('场景⑦：应留下 1 条完成记录');
await selectDevice(g2.id); // 检视器只渲染选中主机的重组面板
await sleep(80);
if ((await page.locator('.tomb-chip').count()) < 1) throw new Error('场景⑦：检视器应渲染完成记录墓碑');

// 乱序（尾片先行）：重新选中 H1（检视器随选中设备重挂载，表单需重填），勾选乱序后再发
await selectDevice(g1.id);
await sleep(80);
await page.locator('input[name="msg-dst"]').fill(g2.mac);
await page.locator('input[name="msg-reverse"]').check();
await page.locator('input[name="msg-text"]').fill('ABCDEFGHIJKLMNOPQRSTUVWXY');
await page.getByRole('button', { name: '发送报文' }).click();
await sleep(50);
await runIdle();
s = await getState();
msgs2 = s.project.hostRuntime[g2.id].receivedMessages;
if (msgs2.length !== 2) throw new Error('场景⑦：乱序报文应再交付 1 条');
if (String.fromCharCode(...msgs2[1].content) !== 'ABCDEFGHIJKLMNOPQRSTUVWXY') throw new Error('场景⑦：乱序报文字节不一致');
const acceptDetails = s.project.logs.filter((l) => l.kind === 'frag-accept').map((l) => l.detail);
if (!acceptDetails[2] || !acceptDetails[2].includes('偏移 16')) throw new Error('场景⑦：乱序应先接纳尾片（偏移 16）');
if (s.project.hostRuntime[g2.id].reassembler.tombstones.length !== 2) throw new Error('场景⑦：应有 2 条完成记录');

// ---------- 拔线：在途帧丢弃、重插不复活 ----------
await loadScenario('flood');
s = await getState();
const f1 = host(s, 'H1'), f2 = host(s, 'H2');
await selectDevice(f1.id);
await sendFromHost(f1.id, f2.mac, 100, 8);
const link = s.project.links.find((l) => l.a.deviceId === f1.id || l.b.deviceId === f1.id);
await action('toggleLinkConnected', link.id);
await runIdle();
s = await getState();
if (recv(s, f2.id) !== 0) throw new Error('拔线：在途帧应被丢弃');
await action('toggleLinkConnected', link.id);
await runIdle();
s = await getState();
if (recv(s, f2.id) !== 0) throw new Error('拔线：重插不应复活旧帧');

// ---------- IndexedDB 工程恢复 ----------
await loadScenario('flood');
s = await getState();
await sendFromHost(host(s, 'H1').id, host(s, 'H2').mac);
await runIdle();
await sleep(600); // 等待自动写入 IndexedDB
const before = await getState();
const snapshot = { now: before.project.now, logs: before.project.logs.length, seq: before.project.nextEventSeq };
await page.reload();
await page.waitForFunction(() => window.__lab !== undefined);
await sleep(300);
const after = await getState();
if (after.project.now !== snapshot.now || after.project.logs.length !== snapshot.logs || after.project.nextEventSeq !== snapshot.seq) {
  throw new Error('IndexedDB 恢复后时钟/日志/事件序号不一致');
}

if (errors.length) throw new Error('浏览器控制台错误：\n' + errors.join('\n'));
console.log('SMOKE OK：七场景（含教学分片与乱序重组）+ 队头阻塞对照 + 拔线 + IndexedDB 恢复全部通过，无控制台错误');
await page.context().browser().close();
