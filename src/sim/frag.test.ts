import { describe, expect, it } from 'vitest';
import { coverageRuns, planFragments, structMemoryBytes } from './fragment';
import {
  addDevice,
  addLink,
  createProject,
  engineOf,
  makeHost,
  makeLink,
  resetSimulation,
} from './project';
import { SCENARIOS } from './presets';
import { FragHeader, FragStrategy, HostConfig, Project } from './types';

/** 25 字节教学报文：总长 25、MTU 36 → 偏移0/长16 + 偏移16/长9 */
const MSG25 = 'abcdefghijklmnopqrstuvwxy';

function textBytes(s: string): number[] {
  return Array.from(s).map((c) => c.charCodeAt(0));
}

function frag(partial: Partial<FragHeader> & { offset: number; data: number[] }): FragHeader {
  return { session: 1, msgId: 1, totalLen: 25, fragLen: partial.data.length, ...partial };
}

function host(p: Project, name: string): HostConfig {
  return p.devices.find((d) => d.kind === 'host' && d.name === name) as HostConfig;
}

function kinds(p: Project): string[] {
  return p.logs.map((l) => l.kind);
}

function messages(p: Project, hostId: string) {
  return p.hostRuntime[hostId].receivedMessages;
}

function reassembler(p: Project, hostId: string) {
  return p.hostRuntime[hostId].reassembler;
}

/** 两台主机直连：便于精确控制分片到达时序 */
function twoHosts(opts: {
  mtu?: number;
  strategy?: FragStrategy;
  capacity?: number;
  timeoutMs?: number;
  rate?: number;
  prop?: number;
} = {}) {
  const p = createProject('分片测试');
  const h1 = makeHost('H1', 100, 100, 1);
  const h2 = makeHost('H2', 300, 100, 2);
  h1.mtu = opts.mtu ?? 36;
  if (opts.strategy) h2.fragStrategy = opts.strategy;
  if (opts.capacity !== undefined) h2.fragCapacityBytes = opts.capacity;
  if (opts.timeoutMs !== undefined) h2.fragTimeoutMs = opts.timeoutMs;
  [h1, h2].forEach((d) => addDevice(p, d));
  addLink(
    p,
    makeLink({ deviceId: h1.id, port: 0 }, { deviceId: h2.id, port: 0 }, opts.rate ?? 10, opts.prop ?? 1),
  );
  return { p, h1, h2, eng: engineOf(p) };
}

describe('发送侧分片计划（planFragments）', () => {
  it('总长 25、MTU 36：容量 16B，分为 偏移0/长16 与 偏移16/长9 两片', () => {
    const plan = planFragments(25, 36);
    expect(plan).toMatchObject({ ok: true, capacity: 16, chunks: [16, 9] });
  });

  it('载荷不超过容量时单片发送（片长不必为 8 的倍数）', () => {
    expect(planFragments(10, 36)).toMatchObject({ ok: true, chunks: [10] });
    expect(planFragments(16, 36)).toMatchObject({ ok: true, chunks: [16] });
    expect(planFragments(1, 21)).toMatchObject({ ok: true, chunks: [1] });
  });

  it('整除时最后片为满片；余数不足 8 时最后片为余数字节', () => {
    expect(planFragments(32, 36)).toMatchObject({ ok: true, chunks: [16, 16] });
    expect(planFragments(17, 36)).toMatchObject({ ok: true, chunks: [16, 1] });
    // MTU 28 → 容量 8：25B = 8+8+8+1
    expect(planFragments(25, 28)).toMatchObject({ ok: true, chunks: [8, 8, 8, 1] });
  });

  it('需要拆分而 MTU 装不下合法非尾片（容量 <8B）时直接拒绝发送', () => {
    const r = planFragments(25, 27); // 容量 7B
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain('拒绝发送');
    expect(planFragments(2, 21).ok).toBe(false); // 容量 1B，需拆分
    // 但载荷本身装得下时仍可单片发送
    expect(planFragments(7, 27).ok).toBe(true);
  });

  it('空载荷与非法 MTU 拒绝', () => {
    expect(planFragments(0, 36).ok).toBe(false);
    expect(planFragments(10, 20).ok).toBe(false); // MTU 不够 20B 教学头 + 1B
  });
});

describe('引擎发送报文（sendMessage）', () => {
  it('25B/MTU36 产生两帧：20B 教学头 + 片长，报文号按会话自增', () => {
    const { p, h1, h2, eng } = twoHosts();
    const r = eng.sendMessage(h1.id, h2.mac, 1, textBytes(MSG25), 8);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.msgId).toBe(1);
    expect(r.frames).toHaveLength(2);
    expect(r.frames[0].frag).toMatchObject({ session: 1, msgId: 1, totalLen: 25, offset: 0, fragLen: 16 });
    expect(r.frames[1].frag).toMatchObject({ session: 1, msgId: 1, totalLen: 25, offset: 16, fragLen: 9 });
    expect(r.frames[0].payloadBytes).toBe(36); // 20B 教学头 + 16B
    expect(r.frames[1].payloadBytes).toBe(29); // 20B 教学头 + 9B
    expect(r.frames[0].frag!.data).toEqual(textBytes(MSG25).slice(0, 16));

    // 同会话报文号自增；不同会话各自编号
    const r2 = eng.sendMessage(h1.id, h2.mac, 1, textBytes('xy'), 8);
    const r3 = eng.sendMessage(h1.id, h2.mac, 2, textBytes('xy'), 8);
    expect(r2.ok && r2.msgId).toBe(2);
    expect(r3.ok && r3.msgId).toBe(1);
    expect(p.inFlight.length).toBe(4);
  });

  it('需要拆分而 MTU 不足时拒绝发送：不产生在途帧、不消耗报文号', () => {
    const { p, h1, h2, eng } = twoHosts({ mtu: 27 });
    const r = eng.sendMessage(h1.id, h2.mac, 1, textBytes(MSG25), 8);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain('拒绝发送');
    expect(p.inFlight).toHaveLength(0);
    expect(p.hostRuntime[h1.id].msgSeq[String(1)] ?? 1).toBe(1);
  });

  it('未接线主机不能发送报文', () => {
    const p = createProject('空');
    const h = makeHost('Hx', 0, 0, 1);
    addDevice(p, h);
    const r = engineOf(p).sendMessage(h.id, '02:00:00:00:00:02', 1, textBytes('abc'), 8);
    expect(r.ok).toBe(false);
  });

  it('广播目的不参与重组教学，发送即拒绝', () => {
    const { h1, eng } = twoHosts();
    const r = eng.sendMessage(h1.id, 'ff:ff:ff:ff:ff:ff', 1, textBytes('abc'), 8);
    expect(r.ok).toBe(false);
  });
});

describe('完整交付与乱序到达', () => {
  it('顺序到达：覆盖恰为 [0,25) 后交付原字节，应用只见一次，容量立即释放', () => {
    const { p, h1, h2, eng } = twoHosts();
    eng.sendMessage(h1.id, h2.mac, 1, textBytes(MSG25), 8);
    eng.runUntilIdle();
    const msgs = messages(p, h2.id);
    expect(msgs).toHaveLength(1);
    expect(msgs[0].content).toEqual(textBytes(MSG25));
    expect(msgs[0]).toMatchObject({ session: 1, msgId: 1, totalLen: 25 });
    expect(kinds(p)).toContain('frag-accept');
    expect(kinds(p)).toContain('frag-deliver');
    // 交付后立即释放逻辑容量并留完成记录（仅身份）
    const rea = reassembler(p, h2.id);
    expect(rea.usedBytes).toBe(0);
    expect(rea.entries).toHaveLength(0);
    expect(rea.tombstones).toHaveLength(1);
    expect(rea.tombstones[0]).toMatchObject({ outcome: 'delivered', session: 1, msgId: 1 });
    expect(rea.tombstones[0]).not.toHaveProperty('content');
    // 分片帧不进普通接收帧档案
    expect(p.hostRuntime[h2.id].received).toHaveLength(0);
  });

  it('交换到达顺序（尾片先行）仍交付原字节', () => {
    const { p, h1, h2, eng } = twoHosts();
    eng.sendMessage(h1.id, h2.mac, 1, textBytes(MSG25), 8, true);
    eng.runUntilIdle();
    // 先接纳的是尾片（偏移 16）
    const firstAccept = p.logs.find((l) => l.kind === 'frag-accept');
    expect(firstAccept?.detail).toContain('偏移 16');
    const msgs = messages(p, h2.id);
    expect(msgs).toHaveLength(1);
    expect(msgs[0].content).toEqual(textBytes(MSG25));
  });

  it.each(['slot', 'sparse'] as const)('两种重组结构交付结果一致（%s）', (strategy) => {
    const { p, h1, h2, eng } = twoHosts({ strategy });
    eng.sendMessage(h1.id, h2.mac, 1, textBytes(MSG25), 8);
    eng.runUntilIdle();
    expect(messages(p, h2.id)).toHaveLength(1);
    expect(messages(p, h2.id)[0].content).toEqual(textBytes(MSG25));
  });

  it('缺中间几字节（只到头尾片）不能交付', () => {
    const { p, h1, h2, eng } = twoHosts();
    // 总长 40 → 计划 [16,16,8]；只注入头片与尾片
    eng.injectFragment(h1.id, h2.mac, frag({ totalLen: 40, offset: 0, data: textBytes(MSG25).slice(0, 16) }));
    eng.injectFragment(h1.id, h2.mac, frag({ totalLen: 40, offset: 32, data: textBytes('abcdefgh') }));
    eng.runUntilIdle();
    expect(messages(p, h2.id)).toHaveLength(0);
    const entry = reassembler(p, h2.id).entries[0];
    expect(entry.receivedBytes).toBe(24);
    expect(coverageRuns(entry)).toEqual([
      [0, 16],
      [32, 40],
    ]);
  });
});

describe('重复片与重叠片', () => {
  it('相同范围相同字节重复只记一次，且重复片不延期', () => {
    const { p, h1, h2, eng } = twoHosts({ timeoutMs: 100 });
    const head = frag({ offset: 0, data: textBytes(MSG25).slice(0, 16) });
    eng.injectFragment(h1.id, h2.mac, head);
    eng.runUntilIdle(); // 头片 t=5 接纳，截止 105
    const deadline = reassembler(p, h2.id).entries[0].deadline;
    expect(deadline).toBe(105);

    eng.injectFragment(h1.id, h2.mac, frag({ offset: 0, data: textBytes(MSG25).slice(0, 16) }));
    eng.runUntilIdle();
    expect(kinds(p)).toContain('frag-dup');
    const entry = reassembler(p, h2.id).entries[0];
    expect(entry.receivedBytes).toBe(16); // 只记一次
    expect(entry.deadline).toBe(105); // 不延期

    // 补尾片后正常交付
    eng.injectFragment(h1.id, h2.mac, frag({ offset: 16, data: textBytes(MSG25).slice(16) }));
    eng.runUntilIdle();
    expect(messages(p, h2.id)).toHaveLength(1);
  });

  it.each(['slot', 'sparse'] as const)('相同字节的重叠片去重合并（%s）', (strategy) => {
    const { p, h1, h2, eng } = twoHosts({ strategy });
    eng.injectFragment(h1.id, h2.mac, frag({ offset: 0, data: textBytes(MSG25).slice(0, 16) }));
    // [8,24) 与已收 [0,16) 重叠 8 字节且完全一致
    eng.injectFragment(h1.id, h2.mac, frag({ offset: 8, data: textBytes(MSG25).slice(8, 24) }));
    eng.runUntilIdle();
    expect(kinds(p)).not.toContain('frag-conflict');
    const entry = reassembler(p, h2.id).entries[0];
    expect(entry.receivedBytes).toBe(24);
    eng.injectFragment(h1.id, h2.mac, frag({ offset: 24, data: textBytes(MSG25).slice(24) }));
    eng.runUntilIdle();
    expect(messages(p, h2.id)).toHaveLength(1);
    expect(messages(p, h2.id)[0].content).toEqual(textBytes(MSG25));
  });

  it.each(['slot', 'sparse'] as const)('重叠字节矛盾：整份标冲突并清退，迟到片命中失败墓碑（%s）', (strategy) => {
    const { p, h1, h2, eng } = twoHosts({ strategy });
    eng.injectFragment(h1.id, h2.mac, frag({ offset: 0, data: textBytes(MSG25).slice(0, 16) }));
    // [8,24) 与已收重叠，但重叠字节不同（篡改第 8 字节起的内容）
    const evil = textBytes(MSG25).slice(8, 24);
    evil[0] = evil[0] ^ 0xff;
    eng.injectFragment(h1.id, h2.mac, frag({ offset: 8, data: evil }));
    eng.runUntilIdle();
    expect(kinds(p)).toContain('frag-conflict');
    const rea = reassembler(p, h2.id);
    expect(rea.entries).toHaveLength(0); // 清退
    expect(rea.usedBytes).toBe(0); // 立即释放逻辑容量
    expect(rea.tombstones).toHaveLength(1);
    expect(rea.tombstones[0].outcome).toBe('conflict');
    expect(messages(p, h2.id)).toHaveLength(0);

    // 失败清退后迟到片命中墓碑，不得重新拼成
    eng.injectFragment(h1.id, h2.mac, frag({ offset: 24, data: textBytes(MSG25).slice(24) }));
    eng.runUntilIdle();
    expect(kinds(p)).toContain('frag-tomb');
    expect(messages(p, h2.id)).toHaveLength(0);
    expect(reassembler(p, h2.id).entries).toHaveLength(0);
  });

  it('稀疏结构：尾片先到时只存已收区段，头片到达后合并为一条', () => {
    const { p, h1, h2, eng } = twoHosts({ strategy: 'sparse' });
    eng.injectFragment(h1.id, h2.mac, frag({ offset: 16, data: textBytes(MSG25).slice(16) }));
    eng.runUntilIdle();
    let entry = reassembler(p, h2.id).entries[0];
    expect(entry.strategy).toBe('sparse');
    if (entry.strategy === 'sparse') expect(entry.segments).toHaveLength(1);
    expect(structMemoryBytes(entry)).toBe(9); // 稀疏：只占已收 9B
    eng.injectFragment(h1.id, h2.mac, frag({ offset: 0, data: textBytes(MSG25).slice(0, 16) }));
    eng.runUntilIdle();
    expect(messages(p, h2.id)).toHaveLength(1);
    expect(messages(p, h2.id)[0].content).toEqual(textBytes(MSG25));
    entry = reassembler(p, h2.id).entries[0];
    expect(entry).toBeUndefined(); // 已交付清退
  });
});

describe('重组逻辑容量（按已接纳报文总长计）', () => {
  it('容量不足拒绝新报文，已有报文不驱逐；容量释放后可再接纳', () => {
    const { p, h1, h2, eng } = twoHosts({ capacity: 30 });
    eng.injectFragment(h1.id, h2.mac, frag({ msgId: 1, offset: 0, data: textBytes(MSG25).slice(0, 16) }));
    eng.runUntilIdle();
    expect(reassembler(p, h2.id).usedBytes).toBe(25);

    // 第二份报文（同会话不同报文号）：25+25 > 30 → 拒绝
    eng.injectFragment(h1.id, h2.mac, frag({ msgId: 2, offset: 0, data: textBytes(MSG25).slice(0, 16) }));
    eng.runUntilIdle();
    expect(kinds(p)).toContain('frag-reject');
    expect(reassembler(p, h2.id).entries).toHaveLength(1); // 已有的不驱逐
    expect(reassembler(p, h2.id).entries[0].msgId).toBe(1);
    expect(reassembler(p, h2.id).usedBytes).toBe(25);

    // 第一份交付后容量释放，第二份可再接纳
    eng.injectFragment(h1.id, h2.mac, frag({ msgId: 1, offset: 16, data: textBytes(MSG25).slice(16) }));
    eng.runUntilIdle();
    expect(reassembler(p, h2.id).usedBytes).toBe(0);
    eng.injectFragment(h1.id, h2.mac, frag({ msgId: 2, offset: 0, data: textBytes(MSG25).slice(0, 16) }));
    eng.runUntilIdle();
    expect(reassembler(p, h2.id).entries).toHaveLength(1);
    expect(reassembler(p, h2.id).usedBytes).toBe(25);
  });

  it('稀疏实现不放宽上限：按声明总长计而非已收字节', () => {
    const { p, h1, h2, eng } = twoHosts({ strategy: 'sparse', capacity: 30 });
    // 总长 40 > 容量 30：即使首片只有 16B 也拒绝
    eng.injectFragment(h1.id, h2.mac, frag({ totalLen: 40, offset: 0, data: textBytes(MSG25).slice(0, 16) }));
    eng.runUntilIdle();
    expect(kinds(p)).toContain('frag-reject');
    expect(reassembler(p, h2.id).entries).toHaveLength(0);
  });
});

describe('重组超时与墓碑', () => {
  it('超时自首片到达起算：清退、释放容量、留失败墓碑，迟到片不再拼成', () => {
    const { p, h1, h2, eng } = twoHosts({ timeoutMs: 100 });
    eng.injectFragment(h1.id, h2.mac, frag({ offset: 0, data: textBytes(MSG25).slice(0, 16) }));
    eng.runUntilIdle(); // 头片 t=5 接纳，截止 t=105
    expect(reassembler(p, h2.id).entries).toHaveLength(1);

    eng.runUntil(105);
    expect(kinds(p)).toContain('frag-timeout');
    const rea = reassembler(p, h2.id);
    expect(rea.entries).toHaveLength(0);
    expect(rea.usedBytes).toBe(0);
    expect(rea.tombstones).toHaveLength(1);
    expect(rea.tombstones[0]).toMatchObject({ outcome: 'timeout', at: 105 });

    // 迟到的尾片命中失败墓碑
    eng.injectFragment(h1.id, h2.mac, frag({ offset: 16, data: textBytes(MSG25).slice(16) }));
    eng.runUntilIdle();
    expect(kinds(p)).toContain('frag-tomb');
    expect(messages(p, h2.id)).toHaveLength(0);
  });

  it('同刻先处理到期再处理到达片：到期键不得重新拼成成功', () => {
    // 速率 1B/ms、传播 71ms：头片 t=107 到达，截止 207；尾片恰好 t=207 到达
    const { p, h1, h2, eng } = twoHosts({ timeoutMs: 100, rate: 1, prop: 71 });
    eng.injectFragment(h1.id, h2.mac, frag({ offset: 0, data: textBytes(MSG25).slice(0, 16) }));
    eng.runUntil(107);
    expect(reassembler(p, h2.id).entries).toHaveLength(1);
    expect(reassembler(p, h2.id).entries[0].deadline).toBe(207);

    eng.injectFragment(h1.id, h2.mac, frag({ offset: 16, data: textBytes(MSG25).slice(16) }));
    eng.runUntilIdle();
    // 同一时刻：先超时清退，尾片到达时只能命中墓碑
    expect(kinds(p)).toContain('frag-timeout');
    expect(kinds(p)).toContain('frag-tomb');
    expect(kinds(p)).not.toContain('frag-deliver');
    expect(messages(p, h2.id)).toHaveLength(0);
    const timeoutLog = p.logs.find((l) => l.kind === 'frag-timeout');
    const tombLog = p.logs.find((l) => l.kind === 'frag-tomb');
    expect(timeoutLog!.time).toBe(207);
    expect(tombLog!.time).toBe(207);
    expect(timeoutLog!.seq).toBeLessThan(tombLog!.seq);
  });

  it('暂停/恢复保留原截止时刻（快照恢复后按原时刻超时）', () => {
    const { p, h1, h2, eng } = twoHosts({ timeoutMs: 100 });
    eng.injectFragment(h1.id, h2.mac, frag({ offset: 0, data: textBytes(MSG25).slice(0, 16) }));
    eng.runUntil(5); // 头片到达，截止 105
    expect(reassembler(p, h2.id).entries[0].deadline).toBe(105);

    // 暂停（快照持久化）→ 恢复：新引擎从快照继续，截止时刻不变
    const snapshot = structuredClone(p);
    const resumed = engineOf(snapshot);
    expect(reassembler(snapshot, h2.id).entries[0].deadline).toBe(105);
    resumed.runUntil(104);
    expect(kinds(snapshot)).not.toContain('frag-timeout');
    resumed.runUntil(105);
    expect(kinds(snapshot)).toContain('frag-timeout');
    expect(snapshot.now).toBe(105);
  });
});

describe('结构内存对照：大总长只到头尾片', () => {
  const TOTAL = 100000;
  const headData = Array.from({ length: 16 }, (_, i) => i);
  const tailData = Array.from({ length: 16 }, (_, i) => 200 + i);

  function bigSetup(strategy: FragStrategy) {
    const { p, h1, h2, eng } = twoHosts({ strategy, capacity: 200000, timeoutMs: 1000 });
    eng.injectFragment(h1.id, h2.mac, frag({ totalLen: TOTAL, offset: 0, data: headData }));
    eng.injectFragment(h1.id, h2.mac, frag({ totalLen: TOTAL, offset: TOTAL - 16, data: tailData }));
    eng.runUntilIdle();
    return { p, h2 };
  }

  it('整槽预留：头尾两片也占整块空间（结构内存 = 总长）', () => {
    const { p, h2 } = bigSetup('slot');
    const rea = reassembler(p, h2.id);
    const entry = rea.entries[0];
    expect(entry.receivedBytes).toBe(32); // 覆盖判断：只收 32B，远未完整
    expect(structMemoryBytes(entry)).toBe(TOTAL); // 结构内存 100000B
    expect(rea.usedBytes).toBe(TOTAL); // 逻辑容量同样按总长计
    expect(messages(p, h2.id)).toHaveLength(0);
    expect(coverageRuns(entry)).toEqual([
      [0, 16],
      [TOTAL - 16, TOTAL],
    ]);
  });

  it('稀疏区段：只存已收不相交区段（结构内存 = 32B），逻辑容量不放宽', () => {
    const { p, h2 } = bigSetup('sparse');
    const rea = reassembler(p, h2.id);
    const entry = rea.entries[0];
    expect(entry.receivedBytes).toBe(32);
    expect(structMemoryBytes(entry)).toBe(32); // 结构内存仅 32B
    expect(rea.usedBytes).toBe(TOTAL); // 逻辑容量仍按总长 100000B 计
    expect(messages(p, h2.id)).toHaveLength(0);
    if (entry.strategy === 'sparse') expect(entry.segments).toHaveLength(2);
  });
});

describe('分片头字段校验（非法分片丢弃，不产生条目）', () => {
  it('片长与接收字节数不一致 / 空载荷 / 负偏移 / 偏移非 8 倍', () => {
    const { p, h1, h2, eng } = twoHosts();
    const base = textBytes(MSG25);
    eng.injectFragment(h1.id, h2.mac, frag({ offset: 0, fragLen: 5, data: base.slice(0, 3) })); // 片长≠字节数
    eng.injectFragment(h1.id, h2.mac, frag({ msgId: 2, offset: 0, data: [] })); // 空载荷
    eng.injectFragment(h1.id, h2.mac, frag({ msgId: 3, offset: -8, data: base.slice(0, 8) })); // 负偏移
    eng.injectFragment(h1.id, h2.mac, frag({ msgId: 4, offset: 4, data: base.slice(0, 8) })); // 偏移非 8 倍
    eng.runUntilIdle();
    expect(kinds(p).filter((k) => k === 'frag-invalid')).toHaveLength(4);
    expect(reassembler(p, h2.id).entries).toHaveLength(0);
    expect(reassembler(p, h2.id).usedBytes).toBe(0);
  });

  it('偏移加片长超过总长 / 非尾片长非 8 的正整数倍', () => {
    const { p, h1, h2, eng } = twoHosts();
    const base = textBytes(MSG25);
    eng.injectFragment(h1.id, h2.mac, frag({ offset: 16, data: base.slice(0, 16) })); // 16+16>25
    eng.injectFragment(h1.id, h2.mac, frag({ msgId: 2, offset: 0, data: base.slice(0, 10) })); // 非尾片 10B
    eng.runUntilIdle();
    expect(kinds(p).filter((k) => k === 'frag-invalid')).toHaveLength(2);
    expect(reassembler(p, h2.id).entries).toHaveLength(0);
  });

  it('最后片不得擅自修改先前声明总长：丢弃本片，原条目不变', () => {
    const { p, h1, h2, eng } = twoHosts();
    eng.injectFragment(h1.id, h2.mac, frag({ offset: 0, data: textBytes(MSG25).slice(0, 16) }));
    eng.runUntilIdle();
    // 自称总长 32 的“最后片”：与已声明的 25 矛盾
    eng.injectFragment(h1.id, h2.mac, frag({ totalLen: 32, offset: 16, data: textBytes(MSG25).slice(0, 16) }));
    eng.runUntilIdle();
    expect(kinds(p)).toContain('frag-invalid');
    const entry = reassembler(p, h2.id).entries[0];
    expect(entry.totalLen).toBe(25);
    expect(entry.receivedBytes).toBe(16);
    // 正确的尾片仍可完成交付
    eng.injectFragment(h1.id, h2.mac, frag({ offset: 16, data: textBytes(MSG25).slice(16) }));
    eng.runUntilIdle();
    expect(messages(p, h2.id)).toHaveLength(1);
    expect(messages(p, h2.id)[0].totalLen).toBe(25);
  });
});

describe('完成记录与会话生命周期', () => {
  it('应用只见完整报文一次：完成键的迟到片命中文付记录', () => {
    const { p, h1, h2, eng } = twoHosts();
    eng.sendMessage(h1.id, h2.mac, 1, textBytes(MSG25), 8);
    eng.runUntilIdle();
    expect(messages(p, h2.id)).toHaveLength(1);
    // 同键重传分片：命中完成记录，不再交付
    eng.injectFragment(h1.id, h2.mac, frag({ offset: 0, data: textBytes(MSG25).slice(0, 16) }));
    eng.runUntilIdle();
    expect(kinds(p)).toContain('frag-tomb');
    expect(messages(p, h2.id)).toHaveLength(1);
  });

  it('重置运行态即会话结束：墓碑、条目、报文号全部清空', () => {
    const { p, h1, h2, eng } = twoHosts();
    eng.sendMessage(h1.id, h2.mac, 1, textBytes(MSG25), 8);
    eng.runUntilIdle();
    expect(reassembler(p, h2.id).tombstones).toHaveLength(1);
    resetSimulation(p);
    const rea = reassembler(p, h2.id);
    expect(rea.entries).toHaveLength(0);
    expect(rea.tombstones).toHaveLength(0);
    expect(rea.usedBytes).toBe(0);
    expect(messages(p, h2.id)).toHaveLength(0);
    expect(p.hostRuntime[h1.id].msgSeq).toEqual({});
  });
});

describe('场景⑦ 教学分片与重组（经交换机）', () => {
  it('H1(MTU36) → H2 发 25B 报文：两片经交换机洪泛到达，H2 交付原字节，H3 旁观不重组', () => {
    const p = SCENARIOS.find((s) => s.id === 'frag')!.build();
    const eng = engineOf(p);
    const h1 = host(p, 'H1');
    const h2 = host(p, 'H2');
    const h3 = host(p, 'H3');
    expect(h1.mtu).toBe(36);
    eng.sendMessage(h1.id, h2.mac, 1, textBytes(MSG25), 8);
    eng.runUntilIdle();
    expect(messages(p, h2.id)).toHaveLength(1);
    expect(messages(p, h2.id)[0].content).toEqual(textBytes(MSG25));
    // H3 观察到分片帧但目的非本机：不进入重组、无交付
    expect(messages(p, h3.id)).toHaveLength(0);
    expect(reassembler(p, h3.id).entries).toHaveLength(0);
    expect(kinds(p)).toContain('frag-deliver');
    expect(kinds(p)).toContain('flood');
  });
});
