import {
  addDevice,
  addLink,
  createProject,
  makeHost,
  makeLink,
  makeSwitch,
} from './project';
import { Project } from './types';

/**
 * 六个教学验证场景。每个 build() 返回一份全新工程，
 * 界面与测试都从这些工厂取得完全相同的起点。
 */
export interface ScenarioDef {
  id: string;
  title: string;
  description: string;
  build: () => Project;
}

const RATE = 10; // 字节/毫秒：10B 载荷恰好序列化 1ms
const PROP = 1; // 传播延迟 1ms

/** 场景 1：首次未知洪泛 —— 一台交换机接三台主机 */
function buildFlood(): Project {
  const p = createProject('场景1-首次未知洪泛');
  const sw = makeSwitch('SW1', 420, 200, { portCount: 4, agingMs: 1000 });
  const h1 = makeHost('H1', 120, 100, 1);
  const h2 = makeHost('H2', 120, 220, 2);
  const h3 = makeHost('H3', 120, 340, 3);
  [sw, h1, h2, h3].forEach((d) => addDevice(p, d));
  addLink(p, makeLink({ deviceId: h1.id, port: 0 }, { deviceId: sw.id, port: 0 }, RATE, PROP));
  addLink(p, makeLink({ deviceId: h2.id, port: 0 }, { deviceId: sw.id, port: 1 }, RATE, PROP));
  addLink(p, makeLink({ deviceId: h3.id, port: 0 }, { deviceId: sw.id, port: 2 }, RATE, PROP));
  return p;
}

/** 场景 2：学习后单播 —— 同拓扑，第二帧走已知端口 */
function buildUnicast(): Project {
  return buildFlood();
}

/** 场景 3：老化再洪泛 —— 学习寿命缩短到 30ms */
function buildAging(): Project {
  const p = createProject('场景3-老化再洪泛');
  const sw = makeSwitch('SW1', 420, 200, { portCount: 4, agingMs: 30 });
  const h1 = makeHost('H1', 120, 100, 1);
  const h2 = makeHost('H2', 120, 220, 2);
  const h3 = makeHost('H3', 120, 340, 3);
  [sw, h1, h2, h3].forEach((d) => addDevice(p, d));
  addLink(p, makeLink({ deviceId: h1.id, port: 0 }, { deviceId: sw.id, port: 0 }, RATE, PROP));
  addLink(p, makeLink({ deviceId: h2.id, port: 0 }, { deviceId: sw.id, port: 1 }, RATE, PROP));
  addLink(p, makeLink({ deviceId: h3.id, port: 0 }, { deviceId: sw.id, port: 2 }, RATE, PROP));
  return p;
}

/** 场景 4：地址换口 —— H1 先接端口 0，实验中改接到端口 3 */
function buildMove(): Project {
  const p = createProject('场景4-地址换口');
  const sw = makeSwitch('SW1', 420, 200, { portCount: 4, agingMs: 1000 });
  const h1 = makeHost('H1', 120, 100, 1);
  const h2 = makeHost('H2', 120, 220, 2);
  [sw, h1, h2].forEach((d) => addDevice(p, d));
  addLink(p, makeLink({ deviceId: h1.id, port: 0 }, { deviceId: sw.id, port: 0 }, RATE, PROP));
  addLink(p, makeLink({ deviceId: h2.id, port: 0 }, { deviceId: sw.id, port: 1 }, RATE, PROP));
  return p;
}

/** 场景 5：缓冲不足 —— 缓冲仅 2 副本，洪泛需要 3 个，整帧丢弃 */
function buildBuffer(): Project {
  const p = createProject('场景5-缓冲不足');
  const sw = makeSwitch('SW1', 420, 200, { portCount: 4, bufferCapacity: 2, agingMs: 1000 });
  const hosts = [1, 2, 3, 4].map((i) => makeHost(`H${i}`, 120, 80 + i * 110, i));
  [sw, ...hosts].forEach((d) => addDevice(p, d));
  hosts.forEach((h, i) =>
    addLink(p, makeLink({ deviceId: h.id, port: 0 }, { deviceId: sw.id, port: i }, RATE, PROP)),
  );
  return p;
}

/**
 * 场景 6：环路停止 —— 两台交换机用两条链路连成环，
 * 未知洪泛会被反复复制，转发预算耗尽后逐跳停止。
 */
function buildLoop(): Project {
  const p = createProject('场景6-环路预算停止');
  const sw1 = makeSwitch('SW1', 300, 200, { portCount: 4, bufferCapacity: 64, agingMs: 100000 });
  const sw2 = makeSwitch('SW2', 640, 200, { portCount: 4, bufferCapacity: 64, agingMs: 100000 });
  const h1 = makeHost('H1', 100, 200, 1);
  const h2 = makeHost('H2', 840, 200, 2);
  [sw1, sw2, h1, h2].forEach((d) => addDevice(p, d));
  addLink(p, makeLink({ deviceId: h1.id, port: 0 }, { deviceId: sw1.id, port: 0 }, RATE, PROP));
  addLink(p, makeLink({ deviceId: h2.id, port: 0 }, { deviceId: sw2.id, port: 0 }, RATE, PROP));
  // 两条交换机间链路构成二层环路
  addLink(p, makeLink({ deviceId: sw1.id, port: 1 }, { deviceId: sw2.id, port: 1 }, RATE, PROP));
  addLink(p, makeLink({ deviceId: sw1.id, port: 2 }, { deviceId: sw2.id, port: 2 }, RATE, PROP));
  return p;
}

/**
 * 队头阻塞对照场景：慢出口 Hslow（1 字节/毫秒）排两帧，
 * 再向空闲快出口 Hfast 发一帧。
 * 共享 FIFO：Hfast 被队头挡住；每出口 FIFO：Hfast 并发先走。
 */
function buildHeadOfLine(): Project {
  const p = createProject('附-队头阻塞对照');
  const sw = makeSwitch('SW1', 420, 200, {
    portCount: 4,
    bufferCapacity: 32,
    agingMs: 1000,
    queueModel: 'per-port',
  });
  const sender = makeHost('Sender', 100, 360, 1);
  const slow = makeHost('Hslow', 120, 100, 2);
  const fast = makeHost('Hfast', 120, 220, 3);
  [sw, sender, slow, fast].forEach((d) => addDevice(p, d));
  addLink(p, makeLink({ deviceId: sender.id, port: 0 }, { deviceId: sw.id, port: 0 }, RATE, PROP));
  addLink(p, makeLink({ deviceId: slow.id, port: 0 }, { deviceId: sw.id, port: 1 }, 1, PROP)); // 慢链路
  addLink(p, makeLink({ deviceId: fast.id, port: 0 }, { deviceId: sw.id, port: 2 }, RATE, PROP));
  return p;
}

/**
 * 场景 ⑦：教学分片与重组 —— H1 出口 MTU 36（20B 教学头 + 16B 容量），
 * 25B 报文分为 偏移0/长16 与 偏移16/长9 两片；H3 旁观验证“目的非本机不重组”。
 */
function buildFragment(): Project {
  const p = createProject('场景7-教学分片与重组');
  const sw = makeSwitch('SW1', 420, 200, { portCount: 4, agingMs: 1000 });
  const h1 = makeHost('H1', 120, 100, 1);
  h1.mtu = 36; // 容量 = 36 - 20 = 16B/片
  const h2 = makeHost('H2', 120, 220, 2);
  const h3 = makeHost('H3', 120, 340, 3);
  [sw, h1, h2, h3].forEach((d) => addDevice(p, d));
  addLink(p, makeLink({ deviceId: h1.id, port: 0 }, { deviceId: sw.id, port: 0 }, RATE, PROP));
  addLink(p, makeLink({ deviceId: h2.id, port: 0 }, { deviceId: sw.id, port: 1 }, RATE, PROP));
  addLink(p, makeLink({ deviceId: h3.id, port: 0 }, { deviceId: sw.id, port: 2 }, RATE, PROP));
  return p;
}

export const SCENARIOS: ScenarioDef[] = [
  {
    id: 'flood',
    title: '① 首次未知洪泛',
    description: 'H1 向 H2 发帧，SW1 不认识目的地址，复制到除入口外所有端口；H2、H3 都收到，同时 SW1 学会 H1 的入口。',
    build: buildFlood,
  },
  {
    id: 'unicast',
    title: '② 学习后单播',
    description: '重复发送 H1→H2：第二帧目的已知，仅转发到 H2 所在端口，H3 不再收到。',
    build: buildUnicast,
  },
  {
    id: 'aging',
    title: '③ 老化再洪泛',
    description: '学习寿命仅 30ms。首帧洪泛并学习；时钟越过老化时刻后学习项到期，再发同目的帧重新洪泛。',
    build: buildAging,
  },
  {
    id: 'move',
    title: '④ 地址换口',
    description: '先让 SW1 在端口 0 学会 H1；把 H1 的线改接到端口 3 后再发帧，学习项被覆盖（move 事件）。',
    build: buildMove,
  },
  {
    id: 'buffer',
    title: '⑤ 缓冲不足整帧丢弃',
    description: 'SW1 总缓冲只有 2 个副本位，广播洪泛需要 3 个副本：装不下，整帧丢弃，不部分入队。',
    build: buildBuffer,
  },
  {
    id: 'loop',
    title: '⑥ 环路与转发预算',
    description: '两台交换机双链路口成环，未知帧反复洪泛；教学转发预算逐跳减 1，预算为 0 即丢弃，网络最终静止。',
    build: buildLoop,
  },
  {
    id: 'hol',
    title: '附 队头阻塞对照',
    description: '慢出口连排两帧后再向空闲出口发一帧：切换共享/每出口 FIFO 模型，对照队头阻塞与并发结果。',
    build: buildHeadOfLine,
  },
  {
    id: 'frag',
    title: '⑦ 教学分片与重组',
    description:
      'H1 出口 MTU 36（20B 教学头+16B 容量）。向 H2 发 25B 报文：分为 偏移0/长16、偏移16/长9 两片；勾选乱序让尾片先行，H2 仍按 [0,25) 覆盖重组交付。在 H2 检视器观察重组缓冲、覆盖条与墓碑，切换整槽/稀疏结构对照内存。',
    build: buildFragment,
  },
];
