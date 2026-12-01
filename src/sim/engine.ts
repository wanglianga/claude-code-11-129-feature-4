import {
  Frame,
  FragHeader,
  HopRecord,
  HostConfig,
  HostRuntime,
  InFlightFrame,
  LinkConfig,
  LogEvent,
  LogKind,
  Project,
  QueuedFrame,
  ReassemblerState,
  ReassemblyEntry,
  SwitchConfig,
  SwitchRuntime,
} from './types';
import {
  assembleContent,
  createEntry,
  fragKey,
  insertFragment,
  planFragments,
  TEACH_HEADER_BYTES,
  validateFragHeader,
} from './fragment';
import { isBroadcast, serializationMs, validateFrameInput, validateMessageInput } from './validation';

/**
 * 二层转发离散事件模拟引擎。
 *
 * 同刻事件顺序（教学约定）：
 *   1. 发送完成（出口发送器释放）、学习项到期、重组超时清退
 *   2. 到达事件，按 帧号 → 设备号 → 端口号 排序处理
 *   3. 启动可发送队列
 *
 * 队列模型（在实验说明中注明）：
 *   - shared（共享 FIFO）：整台交换机一个队列、一个发送器，存在队头阻塞；
 *   - per-port（每出口 FIFO）：各出口独立队列、可并发发送；
 *     洪泛副本在入队前原子计入总缓冲，装不下则整帧丢弃。
 *
 * 教学分片：主机可把报文拆成教学分片承载在二层帧中（20B 教学头），
 * 接收端按（源、目的、会话、报文号）重组；同刻先处理到期再处理到达片，
 * 到期键不得再拼成成功。
 */
export class Engine {
  constructor(public state: Project) {}

  private deviceIndex(deviceId: string): number {
    const i = this.state.devices.findIndex((d) => d.id === deviceId);
    return i < 0 ? Number.MAX_SAFE_INTEGER : i;
  }

  private switchCfg(id: string): SwitchConfig | undefined {
    const d = this.state.devices.find((x) => x.id === id);
    return d && d.kind === 'switch' ? d : undefined;
  }

  private hostCfg(id: string): HostConfig | undefined {
    const d = this.state.devices.find((x) => x.id === id);
    return d && d.kind === 'host' ? d : undefined;
  }

  private linkOnPort(deviceId: string, port: number): LinkConfig | undefined {
    return this.state.links.find(
      (l) =>
        l.connected &&
        ((l.a.deviceId === deviceId && l.a.port === port) ||
          (l.b.deviceId === deviceId && l.b.port === port)),
    );
  }

  private peerOf(link: LinkConfig, deviceId: string, port: number) {
    if (link.a.deviceId === deviceId && link.a.port === port) return link.b;
    return link.a;
  }

  private log(kind: LogKind, detail: string, extra?: Partial<LogEvent>): LogEvent {
    const ev: LogEvent = {
      seq: this.state.nextEventSeq++,
      time: this.state.now,
      kind,
      detail,
      ...extra,
    };
    this.state.logs.push(ev);
    return ev;
  }

  private hop(rec: Omit<HopRecord, 'at' | 'frameNo'> & { frameNo: number }): void {
    this.state.hops.push({ ...rec, at: this.state.now });
  }

  private nextCopyId(): string {
    return `c${this.state.nextCopyId++}`;
  }

  /** 网络是否已无帧活动（队列、发送器、在途均空；学习项老化仍可有待处理时刻） */
  get isIdle(): boolean {
    if (this.state.inFlight.length > 0) return false;
    for (const id of Object.keys(this.state.switchRuntime)) {
      const rt = this.state.switchRuntime[id];
      if (rt.sharedQueue.length > 0 || rt.portQueues.some((q) => q.length > 0)) return false;
      if (rt.transmitting.some((t) => t !== null)) return false;
    }
    return true;
  }

  /** 下一个事件时刻：发送完成、在途到达、学习项老化、重组超时四者取最早 */
  nextEventTime(): number | null {
    let t: number | null = null;
    const consider = (x: number) => {
      if (t === null || x < t) t = x;
    };
    for (const sw of this.state.devices.filter((d): d is SwitchConfig => d.kind === 'switch')) {
      const rt = this.state.switchRuntime[sw.id];
      for (const tx of rt.transmitting) if (tx !== null) consider(tx.finishAt);
      for (const e of rt.table) consider(e.learnedAt + sw.agingMs);
    }
    for (const f of this.state.inFlight) consider(f.arriveAt);
    for (const id of Object.keys(this.state.hostRuntime)) {
      for (const e of this.state.hostRuntime[id].reassembler.entries) consider(e.deadline);
    }
    return t;
  }

  /** 主机亲手发一帧（虚构教学帧，仅存在于内存） */
  sendFrame(
    hostId: string,
    dst: string,
    payloadBytes: number,
    budget: number,
  ): { ok: true; frame: Frame } | { ok: false; error: string } {
    const host = this.hostCfg(hostId);
    if (!host) return { ok: false, error: '发送方主机不存在' };
    const checked = validateFrameInput({ src: host.mac, dst, payloadBytes, budget });
    if (!checked.ok) return { ok: false, error: checked.error };
    const link = this.linkOnPort(hostId, 0);
    if (!link) return { ok: false, error: '主机未接线或链路已断开，无法发送' };

    const frame: Frame = { frameNo: this.state.nextFrameNo++, ...checked.frame };
    const emit = this.emitFromHost(host, link, frame);
    this.log('send', `${host.name} 发出帧 #${frame.frameNo}：${frame.src} → ${frame.dst}，载荷 ${frame.payloadBytes}B，预算 ${frame.budget}`, {
      deviceId: hostId,
      frameNo: frame.frameNo,
    });
    this.hop({
      frameNo: frame.frameNo,
      copyId: emit.copyId,
      deviceId: hostId,
      inPort: null,
      action: 'send',
      outPorts: [],
      note: `序列化 ${emit.ser}ms + 传播 ${link.propagationMs}ms，完整帧将于 t=${emit.arriveAt}ms 到达`,
    });
    return { ok: true, frame };
  }

  /**
   * 发送教学分片报文：先取得有效载荷与本次会话唯一报文号，
   * 按出口 MTU 扣除 20B 教学头分片；reverse=true 时尾片先行（乱序演示）。
   * 需要拆分而 MTU 装不下合法非尾片时直接拒绝发送。
   */
  sendMessage(
    hostId: string,
    dst: string,
    session: number,
    content: number[],
    budget: number,
    reverse = false,
  ): { ok: true; msgId: number; frames: Frame[] } | { ok: false; error: string } {
    const host = this.hostCfg(hostId);
    if (!host) return { ok: false, error: '发送方主机不存在' };
    const checked = validateMessageInput({ dst, session, content, budget });
    if (!checked.ok) return { ok: false, error: checked.error };
    const plan = planFragments(content.length, host.mtu);
    if (!plan.ok) return { ok: false, error: plan.error };
    const link = this.linkOnPort(hostId, 0);
    if (!link) return { ok: false, error: '主机未接线或链路已断开，无法发送' };

    const hostRt = this.state.hostRuntime[hostId];
    const msgId = hostRt.msgSeq[String(session)] ?? 1;
    hostRt.msgSeq[String(session)] = msgId + 1;

    const totalLen = content.length;
    const frags: FragHeader[] = [];
    let offset = 0;
    for (const len of plan.chunks) {
      frags.push({ session, msgId, totalLen, offset, fragLen: len, data: content.slice(offset, offset + len) });
      offset += len;
    }
    // 乱序演示：接收端可能先见尾片，再见头片
    const ordered = reverse ? [...frags].reverse() : frags;
    const frames: Frame[] = [];
    for (const frag of ordered) {
      const frame: Frame = {
        frameNo: this.state.nextFrameNo++,
        src: host.mac,
        dst: checked.dst,
        payloadBytes: TEACH_HEADER_BYTES + frag.fragLen,
        budget,
        frag,
      };
      const emit = this.emitFromHost(host, link, frame);
      const isLast = frag.offset + frag.fragLen === totalLen;
      this.log(
        'frag-send',
        `${host.name} 发出分片：报文 会话${session}/#${msgId} 偏移 ${frag.offset} 片长 ${frag.fragLen}${isLast ? '（尾片）' : ''}，帧 #${frame.frameNo}（${TEACH_HEADER_BYTES}B 教学头 + ${frag.fragLen}B = ${frame.payloadBytes}B ≤ MTU ${host.mtu}）`,
        { deviceId: hostId, frameNo: frame.frameNo },
      );
      this.hop({
        frameNo: frame.frameNo,
        copyId: emit.copyId,
        deviceId: hostId,
        inPort: null,
        action: 'frag-send',
        outPorts: [],
        note: `报文 会话${session}/#${msgId} 总长 ${totalLen}B 之 [${frag.offset}, ${frag.offset + frag.fragLen})；序列化 ${emit.ser}ms + 传播 ${link.propagationMs}ms`,
      });
      frames.push(frame);
    }
    return { ok: true, msgId, frames };
  }

  /**
   * 注入手工分片（教学/测试用）：可构造正常发送不会产生的非法字段、
   * 矛盾重叠或乱序分片，帧仍走真实网卡序列化与链路时序。
   */
  injectFragment(
    hostId: string,
    dst: string,
    frag: FragHeader,
    budget = 8,
  ): { ok: true; frame: Frame } | { ok: false; error: string } {
    const host = this.hostCfg(hostId);
    if (!host) return { ok: false, error: '发送方主机不存在' };
    const link = this.linkOnPort(hostId, 0);
    if (!link) return { ok: false, error: '主机未接线或链路已断开，无法发送' };
    const frame: Frame = {
      frameNo: this.state.nextFrameNo++,
      src: host.mac,
      dst: dst.trim().toLowerCase(),
      payloadBytes: TEACH_HEADER_BYTES + (Array.isArray(frag.data) ? frag.data.length : 0),
      budget,
      frag,
    };
    const emit = this.emitFromHost(host, link, frame);
    this.log(
      'frag-send',
      `${host.name} 注入手工分片：报文 会话${frag.session}/#${frag.msgId} 声明偏移 ${frag.offset} 片长 ${frag.fragLen}（实际 ${frag.data?.length ?? 0}B），帧 #${frame.frameNo}`,
      { deviceId: hostId, frameNo: frame.frameNo },
    );
    this.hop({
      frameNo: frame.frameNo,
      copyId: emit.copyId,
      deviceId: hostId,
      inPort: null,
      action: 'frag-send',
      outPorts: [],
      note: `手工注入分片，接收端将按头部校验、墓碑、容量与覆盖规则处理`,
    });
    return { ok: true, frame };
  }

  /** 主机网卡发送公共路径：单网卡 FIFO，连发帧依次序列化，完整帧到达才处理 */
  private emitFromHost(
    host: HostConfig,
    link: LinkConfig,
    frame: Frame,
  ): { copyId: string; ser: number; sentAt: number; arriveAt: number } {
    const peer = this.peerOf(link, host.id, 0);
    const ser = serializationMs(frame.payloadBytes, link.rateBytesPerMs);
    const hostRt = this.state.hostRuntime[host.id];
    const sentAt = Math.max(this.state.now, hostRt.linkBusyUntil);
    hostRt.linkBusyUntil = sentAt + ser;
    const arriveAt = sentAt + ser + link.propagationMs;
    const copyId = this.nextCopyId();
    this.state.inFlight.push({
      copyId,
      linkId: link.id,
      frame,
      from: { deviceId: host.id, port: 0 },
      to: { deviceId: peer.deviceId, port: peer.port },
      sentAt,
      arriveAt,
    });
    this.state.sentFrames.push({ frame, at: this.state.now, fromHostId: host.id });
    return { copyId, ser, sentAt, arriveAt };
  }

  /** 拔线 / 重插。拔线丢弃在途帧与该端口排队副本，重插不复活任何帧 */
  setLinkConnected(linkId: string, connected: boolean): void {
    const link = this.state.links.find((l) => l.id === linkId);
    if (!link || link.connected === connected) return;
    link.connected = connected;
    if (!connected) {
      // 在途帧：两个方向凡经过该链路的一律丢弃
      const dropped = this.state.inFlight.filter((f) => f.linkId === linkId);
      this.state.inFlight = this.state.inFlight.filter((f) => f.linkId !== linkId);
      for (const f of dropped) {
        this.log('link-down', `拔线丢弃在途副本 ${f.copyId}（帧 #${f.frame.frameNo}）`, {
          frameNo: f.frame.frameNo,
        });
      }
      // 排队副本：两端设备上目标出口为该端口的副本立即释放缓冲并丢弃
      for (const ep of [link.a, link.b]) {
        const rt = this.state.switchRuntime[ep.deviceId];
        if (!rt) continue;
        const purge = (q: QueuedFrame[]): QueuedFrame[] =>
          q.filter((qf) => {
            if (qf.outPort !== ep.port) return true;
            rt.bufferUsed--;
            this.log('link-down', `拔线丢弃排队副本 ${qf.copyId}（帧 #${qf.frame.frameNo}）`, {
              deviceId: ep.deviceId,
              port: ep.port,
              frameNo: qf.frame.frameNo,
            });
            return false;
          });
        rt.sharedQueue = purge(rt.sharedQueue);
        rt.portQueues = rt.portQueues.map(purge);
      }
      this.log('link-down', `链路 ${link.id} 已断开`);
    } else {
      this.log('link-up', `链路 ${link.id} 已重新接通（此前在途/排队帧不复活）`);
    }
  }

  /** 推进一个事件时刻 */
  step(): LogEvent[] {
    const t = this.nextEventTime();
    if (t === null || t < this.state.now) return [];
    this.state.now = t;
    const before = this.state.logs.length;

    // 1a. 发送完成：释放出口发送器
    for (const [id, rt] of Object.entries(this.state.switchRuntime)) {
      rt.transmitting.forEach((tx, port) => {
        if (tx && tx.finishAt === t) {
          rt.transmitting[port] = null;
          this.log('tx-done', `出口 ${port} 完成帧 #${tx.frame.frameNo} 副本 ${tx.copyId} 的序列化，发送器释放`, {
            deviceId: id,
            port,
            frameNo: tx.frame.frameNo,
          });
        }
      });
    }

    // 1b. 学习项到期（按最后一次收到该源的模拟时刻老化）
    for (const [id, rt] of Object.entries(this.state.switchRuntime)) {
      const sw = this.switchCfg(id);
      if (!sw) continue;
      const expired = rt.table.filter((e) => e.learnedAt + sw.agingMs <= t);
      rt.table = rt.table.filter((e) => e.learnedAt + sw.agingMs > t);
      for (const e of expired) {
        this.log('age', `${sw.name} 学习项 ${e.mac} → 端口 ${e.port} 老化`, {
          deviceId: id,
          port: e.port,
        });
      }
    }

    // 1c. 重组超时清退：同刻先处理到期，再处理到达片 —— 到期键不得再拼成成功
    for (const host of this.state.devices.filter((d): d is HostConfig => d.kind === 'host')) {
      const rea = this.state.hostRuntime[host.id].reassembler;
      const expired = rea.entries.filter((e) => e.deadline <= t);
      for (const e of expired) {
        this.removeEntry(rea, e);
        rea.tombstones.push({
          key: e.key,
          src: e.src,
          dst: e.dst,
          session: e.session,
          msgId: e.msgId,
          outcome: 'timeout',
          at: t,
        });
        this.log(
          'frag-timeout',
          `${host.name} 报文 会话${e.session}/#${e.msgId} 重组超时（首片 t=${e.firstAt}ms 起算，截止 t=${e.deadline}ms，已收 ${e.receivedBytes}/${e.totalLen}B），清退并释放 ${e.totalLen}B 逻辑容量`,
          { deviceId: host.id },
        );
      }
    }

    // 2. 到达：按 帧号 → 设备号 → 端口号 排序
    const arrivals = this.state.inFlight
      .filter((f) => f.arriveAt === t)
      .sort((x, y) => {
        if (x.frame.frameNo !== y.frame.frameNo) return x.frame.frameNo - y.frame.frameNo;
        const dx = this.deviceIndex(x.to.deviceId) - this.deviceIndex(y.to.deviceId);
        if (dx !== 0) return dx;
        return x.to.port - y.to.port;
      });
    this.state.inFlight = this.state.inFlight.filter((f) => f.arriveAt !== t);
    for (const f of arrivals) this.handleArrival(f);

    // 3. 启动可发送队列
    this.startQueues(t);

    return this.state.logs.slice(before);
  }

  /** 连续模拟直到网络无帧活动 */
  runUntilIdle(maxTicks = 100000): LogEvent[] {
    const out: LogEvent[] = [];
    let guard = 0;
    while (!this.isIdle && guard++ < maxTicks) {
      const evs = this.step();
      out.push(...evs);
    }
    return out;
  }

  /** 推进到不晚于 target 的所有事件（用于精确观察老化等时刻） */
  runUntil(target: number, maxTicks = 100000): LogEvent[] {
    const out: LogEvent[] = [];
    let guard = 0;
    while (guard++ < maxTicks) {
      const t = this.nextEventTime();
      if (t === null || t > target) break;
      out.push(...this.step());
    }
    return out;
  }

  private handleArrival(f: InFlightFrame): void {
    const target = this.state.devices.find((d) => d.id === f.to.deviceId);
    if (!target) return;
    if (target.kind === 'host') {
      const rt = this.state.hostRuntime[target.id];
      // 承载教学分片的帧：进入分片头校验与重组流程，不进普通接收档案
      if (f.frame.frag) {
        if (f.frame.dst !== target.mac) {
          this.log('arrive', `${target.name} 观察到分片帧 #${f.frame.frameNo}（目的 ${f.frame.dst} 非本机），不进入重组`, {
            deviceId: target.id,
            port: f.to.port,
            frameNo: f.frame.frameNo,
          });
          this.hop({
            frameNo: f.frame.frameNo,
            copyId: f.copyId,
            deviceId: target.id,
            inPort: f.to.port,
            action: 'arrive',
            outPorts: [],
            note: '分片目的非本机，主机不接纳（重组键含目的地址）',
          });
          return;
        }
        this.acceptFragment(target, rt, f);
        return;
      }
      rt.received.push({ frame: f.frame, at: this.state.now, fromPort: f.to.port });
      this.log('deliver', `${target.name} 完整收到帧 #${f.frame.frameNo}（${f.frame.src} → ${f.frame.dst}，载荷 ${f.frame.payloadBytes}B）`, {
        deviceId: target.id,
        port: f.to.port,
        frameNo: f.frame.frameNo,
      });
      this.hop({
        frameNo: f.frame.frameNo,
        copyId: f.copyId,
        deviceId: target.id,
        inPort: f.to.port,
        action: 'deliver',
        outPorts: [],
        note: '主机完整收帧，上交协议栈（教学模型中记入接收档案）',
      });
      return;
    }

    // 交换机：完整帧到达才处理
    const sw = target;
    const rt = this.state.switchRuntime[sw.id];
    const inPort = f.to.port;
    const link = this.linkOnPort(sw.id, inPort);
    if (!link) {
      this.log('drop-input', `帧 #${f.frame.frameNo} 从已断开端口 ${inPort} 到达，丢弃`, {
        deviceId: sw.id,
        port: inPort,
        frameNo: f.frame.frameNo,
      });
      return;
    }

    // 预算为零即丢弃（教学字段，非标准以太帧字段）
    if (f.frame.budget <= 0) {
      this.log('drop-budget', `帧 #${f.frame.frameNo} 副本 ${f.copyId} 转发预算为 0，丢弃以终止环路洪泛`, {
        deviceId: sw.id,
        port: inPort,
        frameNo: f.frame.frameNo,
      });
      this.hop({
        frameNo: f.frame.frameNo,
        copyId: f.copyId,
        deviceId: sw.id,
        inPort,
        action: 'drop-budget',
        outPorts: [],
        note: '收到预算为 0 的帧即丢弃，不学习、不转发',
      });
      return;
    }

    // 学习源地址所在入口（按最后一次收到该源的模拟时刻刷新；地址移动覆盖旧端口）
    this.learn(sw, rt, f.frame.src, inPort, f.frame.frameNo, f.copyId);

    // 转发决策
    let outPorts: number[];
    let action: LogKind;
    let note: string;
    if (isBroadcast(f.frame.dst)) {
      outPorts = this.connectedOtherPorts(sw, inPort);
      action = 'flood';
      note = '广播帧：复制到所有其他已连接端口';
    } else {
      const entry = rt.table.find((e) => e.mac === f.frame.dst);
      if (!entry) {
        outPorts = this.connectedOtherPorts(sw, inPort);
        action = 'flood';
        note = `目的 ${f.frame.dst} 未知：洪泛到所有其他已连接端口`;
      } else if (entry.port === inPort) {
        outPorts = [];
        action = 'drop-same-port';
        note = `目的 ${f.frame.dst} 的学习项正指向入口 ${inPort}，不向来源回发，丢弃`;
      } else if (!this.linkOnPort(sw.id, entry.port)) {
        outPorts = [];
        action = 'drop-nolink';
        note = `目的端口 ${entry.port} 链路未接通，丢弃`;
      } else {
        outPorts = [entry.port];
        action = 'unicast';
        note = `目的已知：仅转发到端口 ${entry.port}`;
      }
    }

    if (action === 'drop-same-port' || action === 'drop-nolink') {
      this.log(action, note, { deviceId: sw.id, port: inPort, frameNo: f.frame.frameNo });
      this.hop({
        frameNo: f.frame.frameNo,
        copyId: f.copyId,
        deviceId: sw.id,
        inPort,
        action,
        outPorts: [],
        note,
      });
      return;
    }

    if (outPorts.length === 0) {
      this.log('drop-nolink', '没有任何其他已连接出口，帧无处可去，丢弃', {
        deviceId: sw.id,
        port: inPort,
        frameNo: f.frame.frameNo,
      });
      this.hop({
        frameNo: f.frame.frameNo,
        copyId: f.copyId,
        deviceId: sw.id,
        inPort,
        action: 'drop-nolink',
        outPorts: [],
        note: '唯一链路即入口，无其他出口',
      });
      return;
    }

    // 洪泛全部副本原子计入缓冲：装不下就整帧丢弃
    const need = outPorts.length;
    if (rt.bufferUsed + need > sw.bufferCapacity) {
      this.log(
        'drop-buffer',
        `帧 #${f.frame.frameNo} 需要 ${need} 个副本缓冲，已用 ${rt.bufferUsed}/${sw.bufferCapacity}，整帧丢弃`,
        { deviceId: sw.id, port: inPort, frameNo: f.frame.frameNo },
      );
      this.hop({
        frameNo: f.frame.frameNo,
        copyId: f.copyId,
        deviceId: sw.id,
        inPort,
        action: 'drop-buffer',
        outPorts: [],
        note: `缓冲不足（需要 ${need}，剩余 ${sw.bufferCapacity - rt.bufferUsed}），洪泛整帧丢弃，不部分入队`,
      });
      return;
    }

    // 所有转发副本预算统一减 1
    const forwarded: Frame = { ...f.frame, budget: f.frame.budget - 1 };
    const copies: QueuedFrame[] = outPorts.map((p) => ({
      copyId: this.nextCopyId(),
      frame: forwarded,
      enqueuedAt: this.state.now,
      outPort: p,
    }));
    rt.bufferUsed += copies.length;
    if (sw.queueModel === 'shared') {
      rt.sharedQueue.push(...copies);
    } else {
      for (const c of copies) rt.portQueues[c.outPort].push(c);
    }
    this.log(
      action,
      `${action === 'flood' ? '洪泛' : '单播'}帧 #${f.frame.frameNo}，${copies.length} 个副本入缓冲（预算 ${f.frame.budget}→${forwarded.budget}），出口 ${outPorts.join(', ')}`,
      { deviceId: sw.id, port: inPort, frameNo: f.frame.frameNo },
    );
    this.hop({
      frameNo: f.frame.frameNo,
      copyId: f.copyId,
      deviceId: sw.id,
      inPort,
      action,
      outPorts,
      note: `${note}；副本 ${copies.map((c) => c.copyId).join(', ')} 预算统一减 1`,
    });
  }

  /**
   * 接收侧分片接纳与重组：
   *   1. 头部字段校验（范围、8 倍数、与接收字节数一致）；
   *   2. 墓碑拦截（已完成/已失败键的迟到片直接丢弃）；
   *   3. 已接纳报文声明总长不得被最后片擅自修改；
   *   4. 新报文按声明总长计逻辑容量，不足即拒绝，已有报文不驱逐；
   *   5. 相同范围相同字节重复只记一次，重叠字节不同整份标冲突并清退；
   *   6. 覆盖恰为 [0, 总长) 时交付应用（仅一次），立即释放逻辑容量。
   */
  private acceptFragment(host: HostConfig, rt: HostRuntime, f: InFlightFrame): void {
    const frame = f.frame;
    const frag = frame.frag!;
    const rea = rt.reassembler;
    const key = fragKey(frame.src, frame.dst, frag.session, frag.msgId);
    const label = `报文 会话${frag.session}/#${frag.msgId}`;
    const inPort = f.to.port;
    const mkHop = (action: LogKind, note: string) =>
      this.hop({ frameNo: frame.frameNo, copyId: f.copyId, deviceId: host.id, inPort, action, outPorts: [], note });

    // 1. 头部校验：所有字段范围与接收字节数一致才可接纳
    const invalid = validateFragHeader(frag);
    if (invalid) {
      this.log('frag-invalid', `${host.name} 丢弃非法分片（${label}）：${invalid}`, {
        deviceId: host.id,
        port: inPort,
        frameNo: frame.frameNo,
      });
      mkHop('frag-invalid', `分片头校验失败：${invalid}`);
      return;
    }

    // 2. 墓碑：完成记录与失败墓碑都保留到会话结束，迟到片不得再交付或再拼成
    const tomb = rea.tombstones.find((x) => x.key === key);
    if (tomb) {
      const outcomeText =
        tomb.outcome === 'delivered' ? '已交付完成记录' : tomb.outcome === 'conflict' ? '冲突失败墓碑' : '超时失败墓碑';
      this.log('frag-tomb', `${host.name} 迟到片命中${outcomeText}（${label}），丢弃`, {
        deviceId: host.id,
        port: inPort,
        frameNo: frame.frameNo,
      });
      mkHop('frag-tomb', `该键已于 t=${tomb.at}ms 留下${outcomeText}，墓碑仅保留身份、保留到会话结束`);
      return;
    }

    // 3. 进行中的条目：最后片不得擅自修改先前声明总长
    let entry = rea.entries.find((e) => e.key === key);
    if (entry && frag.totalLen !== entry.totalLen) {
      this.log(
        'frag-invalid',
        `${host.name} 丢弃分片（${label}）：声明总长 ${frag.totalLen} 与先前声明的 ${entry.totalLen} 不符，最后片不得擅自修改总长`,
        { deviceId: host.id, port: inPort, frameNo: frame.frameNo },
      );
      mkHop('frag-invalid', `声明总长 ${frag.totalLen} ≠ 先前声明 ${entry.totalLen}，丢弃本片，原条目不变`);
      return;
    }

    // 4. 新报文接纳：逻辑容量按声明总长记账（稀疏实现同上限），不足即拒绝，不驱逐已有报文
    if (!entry) {
      if (rea.usedBytes + frag.totalLen > host.fragCapacityBytes) {
        this.log(
          'frag-reject',
          `${host.name} 重组逻辑容量不足：${label} 声明总长 ${frag.totalLen}B，已用 ${rea.usedBytes}/${host.fragCapacityBytes}B，拒绝接纳新报文（已有报文不驱逐）`,
          { deviceId: host.id, port: inPort, frameNo: frame.frameNo },
        );
        mkHop('frag-reject', `容量不足拒绝接纳；已有 ${rea.entries.length} 份报文保留`);
        return;
      }
      entry = createEntry(host.fragStrategy, key, frame.src, frame.dst, frag, this.state.now, host.fragTimeoutMs);
      rea.entries.push(entry);
      rea.usedBytes += frag.totalLen;
    }

    // 5. 写入覆盖：相同范围相同字节重复只记一次；重叠字节不同整份标冲突并清退
    const r = insertFragment(entry, frag);
    if (r.result === 'conflict') {
      this.removeEntry(rea, entry);
      rea.tombstones.push({
        key,
        src: entry.src,
        dst: entry.dst,
        session: entry.session,
        msgId: entry.msgId,
        outcome: 'conflict',
        at: this.state.now,
      });
      this.log(
        'frag-conflict',
        `${host.name} ${label} 重叠字节矛盾（偏移 ${frag.offset} 片长 ${frag.fragLen}），整份报文标冲突并清退，释放 ${entry.totalLen}B 逻辑容量`,
        { deviceId: host.id, port: inPort, frameNo: frame.frameNo },
      );
      mkHop('frag-conflict', '重叠部分字节不同：不靠先到或后到覆盖，整份标冲突并清退');
      return;
    }
    if (r.result === 'duplicate') {
      this.log(
        'frag-dup',
        `${host.name} ${label} 偏移 ${frag.offset} 片长 ${frag.fragLen} 与已收完全相同，去重（重复片不延期，截止保持 t=${entry.deadline}ms）`,
        { deviceId: host.id, port: inPort, frameNo: frame.frameNo },
      );
      mkHop('frag-dup', `相同范围相同字节只记一次；超时仍自首片 t=${entry.firstAt}ms 起算`);
      return;
    }
    this.log(
      'frag-accept',
      `${host.name} ${label} 接纳偏移 ${frag.offset} 片长 ${frag.fragLen}：新增 ${r.newBytes}B，覆盖 ${entry.receivedBytes}/${entry.totalLen}B（${entry.strategy === 'slot' ? '整槽' : '稀疏'}结构，截止 t=${entry.deadline}ms）`,
      { deviceId: host.id, port: inPort, frameNo: frame.frameNo },
    );
    mkHop('frag-accept', `覆盖 ${entry.receivedBytes}/${entry.totalLen}B，${entry.strategy === 'slot' ? '整槽预留' : '稀疏区段'}`);

    // 6. 覆盖恰为 [0, 总长)：交付应用（仅一次），立即释放逻辑容量并留完成记录
    if (entry.receivedBytes === entry.totalLen) {
      const content = assembleContent(entry);
      rt.receivedMessages.push({
        src: entry.src,
        dst: entry.dst,
        session: entry.session,
        msgId: entry.msgId,
        totalLen: entry.totalLen,
        at: this.state.now,
        content,
      });
      this.removeEntry(rea, entry);
      rea.tombstones.push({
        key,
        src: entry.src,
        dst: entry.dst,
        session: entry.session,
        msgId: entry.msgId,
        outcome: 'delivered',
        at: this.state.now,
      });
      this.log(
        'frag-deliver',
        `${host.name} 重组完成：${label} 总长 ${entry.totalLen}B 交付应用（仅一次），释放 ${entry.totalLen}B 逻辑容量并留完成记录`,
        { deviceId: host.id, port: inPort, frameNo: frame.frameNo },
      );
      mkHop('frag-deliver', `覆盖恰为 [0, ${entry.totalLen})，交付应用；同键迟到片将命中完成记录`);
    }
  }

  /** 清退重组条目并立即释放其逻辑容量 */
  private removeEntry(rea: ReassemblerState, entry: ReassemblyEntry): void {
    rea.entries = rea.entries.filter((e) => e !== entry);
    rea.usedBytes -= entry.totalLen;
  }

  private learn(
    sw: SwitchConfig,
    rt: SwitchRuntime,
    src: string,
    port: number,
    frameNo: number,
    copyId: string,
  ): void {
    const existing = rt.table.find((e) => e.mac === src);
    if (!existing) {
      rt.table.push({ mac: src, port, learnedAt: this.state.now });
      this.log('learn', `${sw.name} 学习 ${src} → 端口 ${port}`, { deviceId: sw.id, port, frameNo });
      this.hop({
        frameNo,
        copyId,
        deviceId: sw.id,
        inPort: port,
        action: 'learn',
        outPorts: [],
        note: `新学习项，老化时刻 t=${this.state.now + sw.agingMs}ms`,
      });
    } else if (existing.port !== port) {
      const old = existing.port;
      existing.port = port;
      existing.learnedAt = this.state.now;
      this.log('move', `${sw.name} 地址移动：${src} 端口 ${old} → ${port}，旧学习项被覆盖`, {
        deviceId: sw.id,
        port,
        frameNo,
      });
      this.hop({
        frameNo,
        copyId,
        deviceId: sw.id,
        inPort: port,
        action: 'move',
        outPorts: [],
        note: `地址移动覆盖旧端口 ${old}，老化时刻刷新为 t=${this.state.now + sw.agingMs}ms`,
      });
    } else {
      existing.learnedAt = this.state.now;
      this.log('learn', `${sw.name} 刷新 ${src} → 端口 ${port} 的学习时刻`, {
        deviceId: sw.id,
        port,
        frameNo,
      });
    }
  }

  private connectedOtherPorts(sw: SwitchConfig, inPort: number): number[] {
    const out: number[] = [];
    for (let p = 0; p < sw.portCount; p++) {
      if (p === inPort) continue;
      if (this.linkOnPort(sw.id, p)) out.push(p);
    }
    return out;
  }

  private startQueues(t: number): void {
    for (const sw of this.state.devices.filter((d): d is SwitchConfig => d.kind === 'switch')) {
      const rt = this.state.switchRuntime[sw.id];
      if (sw.queueModel === 'shared') {
        // 单一发送器：队头不出队，后续帧不能绕过 —— 队头阻塞由此产生
        // 发送器状态记录在队头帧目标出口对应的 transmitting 槽位上
        if (!rt.transmitting.some((tx) => tx !== null)) {
          while (rt.sharedQueue.length > 0) {
            const qf = rt.sharedQueue.shift()!;
            const link = this.linkOnPort(sw.id, qf.outPort);
            rt.bufferUsed--;
            if (!link) {
              this.log('drop-nolink', `排队副本 ${qf.copyId} 的出口 ${qf.outPort} 已断开，丢弃`, {
                deviceId: sw.id,
                port: qf.outPort,
                frameNo: qf.frame.frameNo,
              });
              continue;
            }
            this.startTransmit(sw.id, rt, qf, link, t);
            break; // 同一时刻共享发送器只启动一帧
          }
        }
      } else {
        // 每出口独立：各出口可并发，各自保持 FIFO
        for (let p = 0; p < sw.portCount; p++) {
          if (rt.transmitting[p] !== null) continue;
          const q = rt.portQueues[p];
          while (q.length > 0) {
            const qf = q.shift()!;
            const link = this.linkOnPort(sw.id, qf.outPort);
            rt.bufferUsed--;
            if (!link) {
              this.log('drop-nolink', `排队副本 ${qf.copyId} 的出口 ${qf.outPort} 已断开，丢弃`, {
                deviceId: sw.id,
                port: qf.outPort,
                frameNo: qf.frame.frameNo,
              });
              continue;
            }
            this.startTransmit(sw.id, rt, qf, link, t);
            break;
          }
        }
      }
    }
  }

  private startTransmit(
    switchId: string,
    rt: SwitchRuntime,
    qf: QueuedFrame,
    link: LinkConfig,
    t: number,
  ): void {
    const ser = serializationMs(qf.frame.payloadBytes, link.rateBytesPerMs);
    const finishAt = t + ser; // 副本开始发送即释放缓冲；出口占用序列化整数毫秒
    const peer = this.peerOf(link, switchId, qf.outPort);
    rt.transmitting[qf.outPort] = { copyId: qf.copyId, frame: qf.frame, outPort: qf.outPort, finishAt };
    this.state.inFlight.push({
      copyId: qf.copyId,
      linkId: link.id,
      frame: qf.frame,
      from: { deviceId: switchId, port: qf.outPort },
      to: { deviceId: peer.deviceId, port: peer.port },
      sentAt: t,
      arriveAt: finishAt + link.propagationMs, // 完整帧到达才处理
    });
  }
}
