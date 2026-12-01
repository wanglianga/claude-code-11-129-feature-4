// 实验台核心数据类型定义。
// 所有帧均为内存中的虚构教学帧，不读取或发送任何真实网卡流量。

/** 设备类型：主机或交换机 */
export type DeviceKind = 'host' | 'switch';

/** 交换机队列模型：共享 FIFO（存在队头阻塞）或每出口独立 FIFO（可并发） */
export type QueueModel = 'shared' | 'per-port';

/** 48 位 MAC 地址，统一存为小写、冒号分隔十六进制，如 0a:1b:2c:3d:4e:5f */
export type MacAddress = string;

export const BROADCAST_MAC: MacAddress = 'ff:ff:ff:ff:ff:ff';

/** 重组缓冲结构选择：整槽预留（按总长占满槽位）或稀疏区段（只存已收不相交区段） */
export type FragStrategy = 'slot' | 'sparse';

export interface HostConfig {
  kind: 'host';
  id: string;
  name: string;
  mac: MacAddress;
  x: number;
  y: number;
  /** 出口 MTU（字节）：教学分片头 20B + 本片字节，整帧不得超过该值 */
  mtu: number;
  /** 新接纳报文使用的重组缓冲结构（进行中的报文保留各自结构） */
  fragStrategy: FragStrategy;
  /** 重组逻辑容量上限（字节）：按已接纳报文的声明总长计，不因稀疏实现放宽 */
  fragCapacityBytes: number;
  /** 重组超时（毫秒）：从首片到达起算，重复片不延期 */
  fragTimeoutMs: number;
}

export interface SwitchConfig {
  kind: 'switch';
  id: string;
  name: string;
  x: number;
  y: number;
  /** 交换机端口数（编号 0..portCount-1） */
  portCount: number;
  /** 总缓冲容量，按帧副本数计 */
  bufferCapacity: number;
  /** 队列模型：共享 FIFO 或每出口 FIFO */
  queueModel: QueueModel;
  /** 学习项寿命（毫秒），到点未刷新即老化 */
  agingMs: number;
}

export type DeviceConfig = HostConfig | SwitchConfig;

/**
 * 点对点全双工链路。
 * 每个方向独立计时：序列化耗时 = ceil(载荷字节数 / 每毫秒速率) 毫秒，
 * 再加整数毫秒传播延迟；本教学模型忽略帧头序列化开销。
 */
export interface LinkConfig {
  id: string;
  a: { deviceId: string; port: number };
  b: { deviceId: string; port: number };
  /** 每毫秒可序列化的字节数（正数） */
  rateBytesPerMs: number;
  /** 传播延迟（非负整数毫秒） */
  propagationMs: number;
  /** 是否处于接通状态；拔线后在途帧丢弃，重插不复活 */
  connected: boolean;
}

/**
 * 教学分片头（20 字节，虚构）：承载在二层帧中的分片报文头。
 * 接收键 = 源 + 目的 + 会话代号 + 报文号。
 */
export interface FragHeader {
  /** 会话代号：同一发送主机同一会话内报文号唯一；墓碑保留到会话结束（重置运行态） */
  session: number;
  /** 本次会话唯一报文号（发送方按会话自增分配） */
  msgId: number;
  /** 报文总长（字节）；最后片不得擅自修改先前已声明的总长 */
  totalLen: number;
  /** 本片在报文中的字节偏移，必须为 8 的倍数 */
  offset: number;
  /** 本片长度（字节），必须为正；非尾片还须为 8 的正整数倍 */
  fragLen: number;
  /** 本片实际字节，长度必须与 fragLen 一致（“字段范围与接收字节数一致”） */
  data: number[];
}

/** 教学帧（虚构，非标准以太帧的完整实现，仅保留二层教学所需字段） */
export interface Frame {
  /** 本次实验唯一编号 */
  frameNo: number;
  src: MacAddress;
  dst: MacAddress;
  /** 有效载荷字节数，必须为正整数；承载分片时 = 20B 教学头 + 本片字节 */
  payloadBytes: number;
  /**
   * 转发预算：教学专用字段，标准以太帧中不存在。
   * 交换机收到预算为 0 的帧即丢弃；否则所有转发副本统一减 1。
   */
  budget: number;
  /** 承载教学分片时存在；普通帧为 undefined */
  frag?: FragHeader;
}

/** 一条学习表项 */
export interface LearningEntry {
  mac: MacAddress;
  port: number;
  /** 最后一次收到该源地址帧的模拟时刻（毫秒），老化以此为基准 */
  learnedAt: number;
}

/** 队列中缓冲的一个帧副本 */
export interface QueuedFrame {
  /** 同一原始帧在同一交换机内的副本标识 */
  copyId: string;
  frame: Frame;
  /** 进入缓冲的时刻 */
  enqueuedAt: number;
  /** 目标出口端口 */
  outPort: number;
}

/** 链路上正在传输的帧（某一方向） */
export interface InFlightFrame {
  copyId: string;
  /** 所在链路 id，拔线时据此丢弃在途帧 */
  linkId: string;
  frame: Frame;
  /** 发送方设备与端口 */
  from: { deviceId: string; port: number };
  /** 接收方设备与端口 */
  to: { deviceId: string; port: number };
  /** 帧完整到达（可被处理）的模拟时刻 */
  arriveAt: number;
  /** 开始发送的时刻（副本开始发送即释放缓冲） */
  sentAt: number;
}

/** 交换机内部可变运行态 */
export interface SwitchRuntime {
  /** MAC 学习表 */
  table: LearningEntry[];
  /** 共享 FIFO（queueModel = 'shared' 时使用） */
  sharedQueue: QueuedFrame[];
  /** 每出口 FIFO（queueModel = 'per-port' 时使用） */
  portQueues: QueuedFrame[][];
  /** 当前已占用缓冲（副本数） */
  bufferUsed: number;
  /** 各出口正在发送的副本及完成时刻；共享模型下整台交换机同时只发一帧 */
  transmitting: ({ copyId: string; frame: Frame; outPort: number; finishAt: number } | null)[];
}

/** 重组进行中的报文：整槽结构按总长预留全部槽位（头尾两片也占整块空间） */
export interface ReassemblySlotEntry {
  strategy: 'slot';
  key: string;
  src: MacAddress;
  dst: MacAddress;
  session: number;
  msgId: number;
  totalLen: number;
  /** 首片到达时刻（超时基准，重复片不刷新） */
  firstAt: number;
  /** 截止时刻 = firstAt + 超时寿命；暂停/恢复保留原截止时刻 */
  deadline: number;
  /** 完整字节槽：null 为未收空洞；结构内存占用 = totalLen */
  slots: (number | null)[];
  /** 已覆盖字节数（去重后）；等于 totalLen 时交付 */
  receivedBytes: number;
}

/** 稀疏表达的一条已收不相交区段 [start, end) */
export interface ReassemblySegment {
  start: number;
  end: number;
  data: number[];
}

/** 重组进行中的报文：稀疏结构只保存已收到的不相交区段（省空洞，需区段合并与重叠比较） */
export interface ReassemblySparseEntry {
  strategy: 'sparse';
  key: string;
  src: MacAddress;
  dst: MacAddress;
  session: number;
  msgId: number;
  totalLen: number;
  firstAt: number;
  deadline: number;
  /** 已收不相交区段，按 start 升序；结构内存占用 = Σ(end-start) */
  segments: ReassemblySegment[];
  receivedBytes: number;
}

export type ReassemblyEntry = ReassemblySlotEntry | ReassemblySparseEntry;

/** 墓碑 / 完成记录：仅保留身份（键与结局），保留到会话结束（重置运行态） */
export interface FragTombstone {
  key: string;
  src: MacAddress;
  dst: MacAddress;
  session: number;
  msgId: number;
  /** delivered=完成记录（去重）；conflict/timeout=失败墓碑（迟到片不得再拼成） */
  outcome: 'delivered' | 'conflict' | 'timeout';
  at: number;
}

/** 主机重组缓冲运行态：逻辑容量按已接纳报文总长计，两种结构同一上限 */
export interface ReassemblerState {
  entries: ReassemblyEntry[];
  tombstones: FragTombstone[];
  /** 已接纳报文声明总长之和（逻辑容量占用）；交付/冲突/超时立即释放 */
  usedBytes: number;
}

/** 已交付应用的完整报文（应用只见一次） */
export interface ReceivedMessage {
  src: MacAddress;
  dst: MacAddress;
  session: number;
  msgId: number;
  totalLen: number;
  at: number;
  content: number[];
}

export interface HostRuntime {
  /** 主机已完整收到的帧记录（用于界面展示与测试断言） */
  received: { frame: Frame; at: number; fromPort: number }[];
  /** 主机网卡出口占用到的时刻：单网卡 FIFO，同主机连发帧依次序列化 */
  linkBusyUntil: number;
  /** 重组完成并交付应用的报文档案 */
  receivedMessages: ReceivedMessage[];
  /** 分片重组缓冲（进行中条目 + 墓碑） */
  reassembler: ReassemblerState;
  /** 各会话代号下一个可用报文号（本次会话唯一） */
  msgSeq: Record<string, number>;
}

/** 日志事件种类 */
export type LogKind =
  | 'send'        // 主机发出帧
  | 'tx-done'     // 出口完成序列化（发送器释放）
  | 'arrive'      // 帧完整到达某设备
  | 'learn'       // 学习 / 刷新学习项
  | 'move'        // 地址移动，覆盖旧端口
  | 'unicast'     // 已知单播转发
  | 'flood'       // 未知 / 广播洪泛
  | 'drop-budget' // 预算耗尽丢弃
  | 'drop-buffer' // 缓冲不足整帧丢弃
  | 'drop-same-port' // 目的学习项指向入口，丢弃
  | 'drop-nolink' // 目标出口无可用链路，丢弃
  | 'drop-input'  // 从断开端口到达（理论上不会出现，留作防御）
  | 'age'         // 学习项老化
  | 'deliver'     // 帧交付主机
  | 'link-down'   // 拔线，在途帧丢弃
  | 'link-up'     // 重插（不复活在途帧）
  | 'frag-send'    // 主机发出一个教学分片
  | 'frag-accept'  // 分片被接纳，覆盖新增字节
  | 'frag-dup'     // 完全重复的分片（去重，不刷新超时）
  | 'frag-deliver' // 报文重组完成，交付应用（仅一次）
  | 'frag-conflict'// 重叠字节矛盾，整份报文标冲突并清退
  | 'frag-timeout' // 重组超时清退（自首片到达起算）
  | 'frag-reject'  // 重组逻辑容量不足，拒绝接纳新报文
  | 'frag-invalid' // 分片头字段非法 / 与接收字节数不一致，丢弃
  | 'frag-tomb';   // 迟到片命中墓碑（已完成或已失败的键），丢弃

export interface LogEvent {
  /** 事件序号（暂停/恢复后保持连续） */
  seq: number;
  /** 模拟时刻（毫秒） */
  time: number;
  kind: LogKind;
  deviceId?: string;
  port?: number;
  frameNo?: number;
  detail: string;
}

/** 一帧从发出到交付/丢弃的逐跳记录 */
export interface HopRecord {
  frameNo: number;
  /** 网络范围内的副本序号，便于区分洪泛出的多个副本 */
  copyId: string;
  at: number;
  deviceId: string;
  inPort: number | null; // 主机发出时为 null
  action: LogKind;
  outPorts: number[];
  note: string;
}

/** 可整体持久化的工程（拓扑 + 运行态 + 时钟） */
export interface Project {
  version: 1;
  name: string;
  devices: DeviceConfig[];
  links: LinkConfig[];
  /** 学习寿命等链路参数均随工程保存 —— 学习寿命位于交换机配置内 */
  nextFrameNo: number;
  nextEventSeq: number;
  /** 副本 id 分配计数器，保证网络范围内 copyId 唯一 */
  nextCopyId: number;
  now: number;
  switchRuntime: Record<string, SwitchRuntime>;
  hostRuntime: Record<string, HostRuntime>;
  inFlight: InFlightFrame[];
  logs: LogEvent[];
  hops: HopRecord[];
  /** 已发帧档案（发帧面板历史） */
  sentFrames: { frame: Frame; at: number; fromHostId: string }[];
}
