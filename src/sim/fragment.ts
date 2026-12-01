// 教学分片报文的纯函数模块：分片计划、头部校验、整槽/稀疏两种重组结构。
// 不依赖引擎与 DOM，可独立单测。所有字节均为内存中的虚构教学数据。

import {
  FragHeader,
  FragStrategy,
  MacAddress,
  ReassemblyEntry,
  ReassemblySegment,
} from './types';

/** 教学分片头固定长度（字节）：从出口 MTU 中扣除后才是本片可用容量 */
export const TEACH_HEADER_BYTES = 20;

/** 接收键：源 + 目的 + 会话代号 + 报文号 */
export function fragKey(src: MacAddress, dst: MacAddress, session: number, msgId: number): string {
  return `${src}|${dst}|${session}|${msgId}`;
}

/**
 * 发送侧分片计划：按出口 MTU 扣除 20B 教学头得到单片容量，
 * 非尾片装入不超过容量的最大 8 倍数，余下字节作最后片。
 * 需要拆分而容量不足以容纳合法非尾片（<8B）时拒绝发送。
 */
export function planFragments(
  totalLen: number,
  mtu: number,
): { ok: true; capacity: number; chunks: number[] } | { ok: false; error: string } {
  if (!Number.isInteger(totalLen) || totalLen <= 0) {
    return { ok: false, error: '有效载荷必须为非空正整数字节' };
  }
  if (!Number.isInteger(mtu) || mtu < TEACH_HEADER_BYTES + 1) {
    return { ok: false, error: `出口 MTU 至少为 ${TEACH_HEADER_BYTES + 1} 字节（20B 教学头 + 1B 载荷）` };
  }
  const capacity = mtu - TEACH_HEADER_BYTES;
  if (totalLen <= capacity) return { ok: true, capacity, chunks: [totalLen] };
  // 不超过容量的最大 8 倍数
  const chunk = Math.floor(capacity / 8) * 8;
  if (chunk < 8) {
    return {
      ok: false,
      error: `需要拆分（${totalLen}B > 单片容量 ${capacity}B），但 MTU ${mtu} 扣掉 20B 教学头后不足 8B，装不下合法非尾片，拒绝发送`,
    };
  }
  const n = Math.ceil(totalLen / chunk);
  const chunks: number[] = [];
  for (let i = 0; i < n - 1; i++) chunks.push(chunk);
  chunks.push(totalLen - chunk * (n - 1)); // 余下字节作最后片（1..chunk）
  return { ok: true, capacity, chunks };
}

/**
 * 接收侧分片头校验：有效载荷非空、片长为正、偏移非负且为 8 的倍数、
 * 偏移加片长不超过总长、非尾片长为 8 的正整数倍、声明片长与实际接收字节数一致。
 * 返回 null 表示可接纳，否则为拒绝原因。
 */
export function validateFragHeader(frag: FragHeader): string | null {
  if (!Number.isInteger(frag.session) || frag.session < 0) return '会话代号必须为非负整数';
  if (!Number.isInteger(frag.msgId) || frag.msgId <= 0) return '报文号必须为正整数';
  if (!Number.isInteger(frag.totalLen) || frag.totalLen <= 0) return '总长必须为正整数';
  if (!Number.isInteger(frag.offset) || frag.offset < 0) return '偏移必须为非负整数';
  if (frag.offset % 8 !== 0) return '偏移必须为 8 的倍数';
  if (!Number.isInteger(frag.fragLen) || frag.fragLen <= 0) return '片长必须为正整数';
  if (!Array.isArray(frag.data) || frag.data.length === 0) return '有效载荷必须非空';
  if (frag.data.length !== frag.fragLen) {
    return `声明片长 ${frag.fragLen} 与实际接收字节数 ${frag.data.length} 不一致`;
  }
  if (frag.offset + frag.fragLen > frag.totalLen) {
    return `偏移加片长（${frag.offset}+${frag.fragLen}）超过总长 ${frag.totalLen}`;
  }
  const isLast = frag.offset + frag.fragLen === frag.totalLen;
  if (!isLast && frag.fragLen % 8 !== 0) return '非尾片长度必须为 8 的正整数倍';
  for (const b of frag.data) {
    if (!Number.isInteger(b) || b < 0 || b > 255) return '载荷字节必须为 0..255 的整数';
  }
  return null;
}

export type InsertResult =
  | { result: 'inserted'; newBytes: number }
  | { result: 'duplicate' }
  | { result: 'conflict' };

/** 整槽插入：逐字节比对，重叠字节不同即冲突；相同字节重复只记一次 */
export function insertSlot(
  entry: Extract<ReassemblyEntry, { strategy: 'slot' }>,
  frag: FragHeader,
): InsertResult {
  let newBytes = 0;
  for (let i = 0; i < frag.fragLen; i++) {
    const pos = frag.offset + i;
    const cur = entry.slots[pos];
    if (cur === null) {
      entry.slots[pos] = frag.data[i];
      newBytes++;
    } else if (cur !== frag.data[i]) {
      // 重叠部分字节不同：整份报文标冲突（不靠先到或后到覆盖）
      return { result: 'conflict' };
    }
  }
  entry.receivedBytes += newBytes;
  return newBytes === 0 ? { result: 'duplicate' } : { result: 'inserted', newBytes };
}

/** 稀疏插入：先做重叠比较，再把本片与重叠/相邻区段合并为一条不相交区段 */
export function insertSparse(
  entry: Extract<ReassemblyEntry, { strategy: 'sparse' }>,
  frag: FragHeader,
): InsertResult {
  const s = frag.offset;
  const e = frag.offset + frag.fragLen;
  let overlapBytes = 0;
  for (const seg of entry.segments) {
    if (seg.end <= s || seg.start >= e) continue; // 不相交（含相邻）
    const lo = Math.max(s, seg.start);
    const hi = Math.min(e, seg.end);
    for (let pos = lo; pos < hi; pos++) {
      if (seg.data[pos - seg.start] !== frag.data[pos - s]) {
        return { result: 'conflict' };
      }
    }
    overlapBytes += hi - lo;
  }
  const newBytes = frag.fragLen - overlapBytes;
  if (newBytes > 0) {
    // 合并所有与本片重叠或相邻的区段，保持区段两两不相交
    const absorbed = entry.segments.filter((seg) => seg.start <= e && seg.end >= s);
    const start = Math.min(s, ...absorbed.map((seg) => seg.start));
    const end = Math.max(e, ...absorbed.map((seg) => seg.end));
    const data: number[] = new Array(end - start);
    for (const seg of absorbed) {
      for (let pos = seg.start; pos < seg.end; pos++) data[pos - start] = seg.data[pos - seg.start];
    }
    for (let pos = s; pos < e; pos++) data[pos - start] = frag.data[pos - s];
    const merged: ReassemblySegment = { start, end, data };
    entry.segments = entry.segments.filter((seg) => !(seg.start <= e && seg.end >= s));
    entry.segments.push(merged);
    entry.segments.sort((a, b) => a.start - b.start);
    entry.receivedBytes += newBytes;
  }
  return newBytes === 0 ? { result: 'duplicate' } : { result: 'inserted', newBytes };
}

/** 按结构把分片写入条目（条目的结构在接纳时确定，不随主机配置切换而改变） */
export function insertFragment(entry: ReassemblyEntry, frag: FragHeader): InsertResult {
  return entry.strategy === 'slot'
    ? insertSlot(entry as Extract<ReassemblyEntry, { strategy: 'slot' }>, frag)
    : insertSparse(entry as Extract<ReassemblyEntry, { strategy: 'sparse' }>, frag);
}

/** 覆盖恰为 [0, 总长) 时取出完整字节；调用前须确认 receivedBytes === totalLen */
export function assembleContent(entry: ReassemblyEntry): number[] {
  if (entry.strategy === 'slot') return entry.slots.map((b) => b ?? 0);
  const seg = entry.segments.find((x) => x.start === 0 && x.end === entry.totalLen);
  return seg ? [...seg.data] : [];
}

/** 结构内存占用（字节）：整槽按总长预留，稀疏只算已收区段 —— 用于两种结构的对照 */
export function structMemoryBytes(entry: ReassemblyEntry): number {
  if (entry.strategy === 'slot') return entry.totalLen;
  return entry.segments.reduce((acc, seg) => acc + (seg.end - seg.start), 0);
}

/** 已覆盖区间列表（界面覆盖条用）：[start, end) 升序 */
export function coverageRuns(entry: ReassemblyEntry): [number, number][] {
  if (entry.strategy === 'sparse') {
    return entry.segments.map((seg) => [seg.start, seg.end]);
  }
  const runs: [number, number][] = [];
  let start = -1;
  for (let i = 0; i < entry.slots.length; i++) {
    if (entry.slots[i] !== null && start < 0) start = i;
    if (entry.slots[i] === null && start >= 0) {
      runs.push([start, i]);
      start = -1;
    }
  }
  if (start >= 0) runs.push([start, entry.slots.length]);
  return runs;
}

/** 新建重组条目：结构由主机当前策略决定；逻辑容量占用（总长）在引擎中记账 */
export function createEntry(
  strategy: FragStrategy,
  key: string,
  src: MacAddress,
  dst: MacAddress,
  frag: FragHeader,
  firstAt: number,
  timeoutMs: number,
): ReassemblyEntry {
  const base = {
    key,
    src,
    dst,
    session: frag.session,
    msgId: frag.msgId,
    totalLen: frag.totalLen,
    firstAt,
    deadline: firstAt + timeoutMs,
    receivedBytes: 0,
  };
  if (strategy === 'slot') {
    return { ...base, strategy: 'slot', slots: new Array(frag.totalLen).fill(null) };
  }
  return { ...base, strategy: 'sparse', segments: [] };
}
