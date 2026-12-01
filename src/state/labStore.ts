import { create } from 'zustand';
import { Engine } from '../sim/engine';
import {
  addDevice,
  addLink,
  createProject,
  engineOf,
  makeHost,
  makeLink,
  makeSwitch,
  removeDevice,
  removeLink,
  resizeSwitchPorts,
  resetSimulation,
  uid,
} from '../sim/project';
import { SCENARIOS } from '../sim/presets';
import {
  DeviceConfig,
  FragStrategy,
  Frame,
  LinkConfig,
  MacAddress,
  Project,
  QueueModel,
  SwitchConfig,
} from '../sim/types';
import {
  macFromIndex,
  normalizeMac,
  validateFragConfig,
  validateLinkParams,
  validateTopology,
} from '../sim/validation';
import {
  clearAutosave,
  deleteProject as dbDelete,
  getAutosave,
  listProjects,
  loadProject as dbLoad,
  ProjectMeta,
  putAutosave,
  projectFromJson,
  saveProject as dbSave,
} from '../db/projectStore';

export type Tool = 'select' | 'host' | 'switch' | 'link' | 'delete';

export type Selection =
  | { type: 'device'; id: string }
  | { type: 'link'; id: string }
  | null;

interface LabState {
  project: Project;
  tool: Tool;
  selection: Selection;
  /** 连线模式下已点选的第一个端口 */
  linkStart: { deviceId: string; port: number } | null;
  running: boolean;
  autoSave: boolean;
  notice: string | null;
  savedProjects: ProjectMeta[];
  /** 逐跳详情中正在追踪的帧号 */
  trackedFrameNo: number | null;
  hostSeq: number;
  switchSeq: number;

  setTool: (t: Tool) => void;
  setSelection: (s: Selection) => void;
  setNotice: (n: string | null) => void;
  setTrackedFrame: (n: number | null) => void;

  loadScenario: (id: string) => void;
  newProject: () => void;
  addHostAt: (x: number, y: number) => void;
  addSwitchAt: (x: number, y: number) => void;
  moveDevice: (id: string, x: number, y: number) => void;
  deleteSelection: () => void;
  removeDeviceById: (id: string) => void;
  removeLinkById: (id: string) => void;

  clickPort: (deviceId: string, port: number) => void;
  cancelLinkStart: () => void;
  toggleLinkConnected: (id: string) => void;
  updateLink: (id: string, patch: Partial<Pick<LinkConfig, 'rateBytesPerMs' | 'propagationMs'>>) => void;
  updateHost: (
    id: string,
    patch: {
      name?: string;
      mac?: string;
      mtu?: number;
      fragStrategy?: FragStrategy;
      fragCapacityBytes?: number;
      fragTimeoutMs?: number;
    },
  ) => void;
  updateSwitch: (
    id: string,
    patch: Partial<Pick<SwitchConfig, 'name' | 'portCount' | 'bufferCapacity' | 'agingMs' | 'queueModel'>>,
  ) => void;

  sendFrame: (hostId: string, dst: string, payloadBytes: number, budget: number) => Frame | null;
  sendMessage: (
    hostId: string,
    dst: string,
    session: number,
    text: string,
    budget: number,
    reverse: boolean,
  ) => { msgId: number; fragCount: number } | null;
  step: () => number;
  runUntil: (target: number) => void;
  runIdle: () => void;
  setRunning: (r: boolean) => void;
  resetSim: () => void;

  refreshSaved: () => Promise<void>;
  saveCurrent: (name?: string) => Promise<void>;
  loadSaved: (id: string) => Promise<void>;
  deleteSaved: (id: string) => Promise<void>;
  restoreAutosave: () => Promise<boolean>;
  persistAutosave: () => Promise<void>;
  exportJson: () => string;
  importJson: (text: string) => void;
}

const DEFAULT_RATE = 10;
const DEFAULT_PROP = 1;

export const useLab = create<LabState>((set, get) => {
  /** 变更后触发 React 更新（引擎原地修改工程，这里换 project 引用） */
  const bump = (patch?: Partial<LabState>) => set({ project: { ...get().project }, ...patch });

  const eng = (): Engine => engineOf(get().project);

  return {
    project: SCENARIOS[0].build(),
    tool: 'select',
    selection: null,
    linkStart: null,
    running: false,
    autoSave: true,
    notice: null,
    savedProjects: [],
    trackedFrameNo: null,
    hostSeq: 4,
    switchSeq: 2,

    setTool: (t) => set({ tool: t, linkStart: null }),
    setSelection: (s) => set({ selection: s }),
    setNotice: (n) => set({ notice: n }),
    setTrackedFrame: (n) => set({ trackedFrameNo: n }),

    loadScenario: (id) => {
      const def = SCENARIOS.find((s) => s.id === id);
      if (!def) return;
      set({
        project: def.build(),
        selection: null,
        linkStart: null,
        running: false,
        trackedFrameNo: null,
        notice: `已载入场景：${def.title}`,
        hostSeq: 4,
        switchSeq: 2,
      });
    },

    newProject: () =>
      set({
        project: createProject('我的实验工程'),
        selection: null,
        linkStart: null,
        running: false,
        trackedFrameNo: null,
        notice: '已新建空白工程',
        hostSeq: 1,
        switchSeq: 1,
      }),

    addHostAt: (x, y) => {
      const n = get().hostSeq;
      const h = makeHost(`H${n}`, x, y, n);
      addDevice(get().project, h);
      bump({ hostSeq: n + 1, selection: { type: 'device', id: h.id }, tool: 'select' });
    },

    addSwitchAt: (x, y) => {
      const n = get().switchSeq;
      const s = makeSwitch(`SW${n}`, x, y);
      addDevice(get().project, s);
      bump({ switchSeq: n + 1, selection: { type: 'device', id: s.id }, tool: 'select' });
    },

    moveDevice: (id, x, y) => {
      const d = get().project.devices.find((v) => v.id === id);
      if (!d) return;
      d.x = Math.max(20, x);
      d.y = Math.max(20, y);
      bump();
    },

    deleteSelection: () => {
      const sel = get().selection;
      if (!sel) return;
      if (sel.type === 'device') get().removeDeviceById(sel.id);
      else get().removeLinkById(sel.id);
    },

    removeDeviceById: (id) => {
      removeDevice(get().project, id);
      bump({ selection: null });
    },

    removeLinkById: (id) => {
      removeLink(get().project, id);
      bump({ selection: null });
    },

    clickPort: (deviceId, port) => {
      const start = get().linkStart;
      if (!start) {
        set({ linkStart: { deviceId, port } });
        return;
      }
      if (start.deviceId === deviceId && start.port === port) {
        set({ linkStart: null });
        return;
      }
      const link = makeLink({ ...start }, { deviceId, port }, DEFAULT_RATE, DEFAULT_PROP);
      const err = addLink(get().project, link);
      if (err) {
        set({ notice: err, linkStart: null });
        return;
      }
      const topoErr = validateTopology(get().project.devices, get().project.links);
      if (topoErr) {
        removeLink(get().project, link.id);
        set({ notice: topoErr, linkStart: null });
        return;
      }
      bump({ linkStart: null, notice: '链路已建立，可在右侧检视器调整速率与传播延迟' });
    },

    cancelLinkStart: () => set({ linkStart: null }),

    toggleLinkConnected: (id) => {
      const link = get().project.links.find((l) => l.id === id);
      if (!link) return;
      eng().setLinkConnected(id, !link.connected);
      bump();
    },

    updateLink: (id, patch) => {
      const link = get().project.links.find((l) => l.id === id);
      if (!link) return;
      if (patch.rateBytesPerMs !== undefined) {
        const err = validateLinkParams(patch.rateBytesPerMs, link.propagationMs);
        if (err) return set({ notice: err });
        link.rateBytesPerMs = patch.rateBytesPerMs;
      }
      if (patch.propagationMs !== undefined) {
        const err = validateLinkParams(link.rateBytesPerMs, patch.propagationMs);
        if (err) return set({ notice: err });
        link.propagationMs = patch.propagationMs;
      }
      bump();
    },

    updateHost: (id, patch) => {
      const d = get().project.devices.find((v): v is Extract<DeviceConfig, { kind: 'host' }> => v.id === id && v.kind === 'host');
      if (!d) return;
      if (patch.name !== undefined) d.name = patch.name;
      if (patch.mac !== undefined) {
        const r = normalizeMac(patch.mac);
        if (!r.ok) return set({ notice: r.error });
        const dup = get().project.devices.some((v) => v.kind === 'host' && v.id !== id && v.mac === r.mac);
        if (dup) return set({ notice: 'MAC 地址与其他主机冲突' });
        d.mac = r.mac as MacAddress;
      }
      const next = {
        mtu: patch.mtu ?? d.mtu,
        fragStrategy: patch.fragStrategy ?? d.fragStrategy,
        fragCapacityBytes: patch.fragCapacityBytes ?? d.fragCapacityBytes,
        fragTimeoutMs: patch.fragTimeoutMs ?? d.fragTimeoutMs,
      };
      const fragErr = validateFragConfig(next);
      if (fragErr) return set({ notice: fragErr });
      d.mtu = next.mtu;
      d.fragStrategy = next.fragStrategy;
      d.fragCapacityBytes = next.fragCapacityBytes;
      d.fragTimeoutMs = next.fragTimeoutMs;
      bump();
    },

    updateSwitch: (id, patch) => {
      const d = get().project.devices.find((v): v is Extract<DeviceConfig, { kind: 'switch' }> => v.id === id && v.kind === 'switch');
      if (!d) return;
      if (patch.name !== undefined) d.name = patch.name;
      if (patch.queueModel !== undefined) d.queueModel = patch.queueModel as QueueModel;
      if (patch.bufferCapacity !== undefined) {
        if (!Number.isInteger(patch.bufferCapacity) || patch.bufferCapacity <= 0)
          return set({ notice: '缓冲容量必须为正整数' });
        d.bufferCapacity = patch.bufferCapacity;
      }
      if (patch.agingMs !== undefined) {
        if (!Number.isInteger(patch.agingMs) || patch.agingMs <= 0)
          return set({ notice: '学习寿命必须为正整数毫秒' });
        d.agingMs = patch.agingMs;
      }
      if (patch.portCount !== undefined) {
        const usedPorts = new Set<number>();
        for (const l of get().project.links) {
          if (l.a.deviceId === id) usedPorts.add(l.a.port);
          if (l.b.deviceId === id) usedPorts.add(l.b.port);
        }
        if (Math.max(...usedPorts, -1) >= patch.portCount)
          return set({ notice: '仍有链路接在待删除端口上，请先拔线' });
        resizeSwitchPorts(get().project, d, patch.portCount);
      }
      bump();
    },

    sendFrame: (hostId, dst, payloadBytes, budget) => {
      const r = eng().sendFrame(hostId, dst, payloadBytes, budget);
      if (!r.ok) {
        set({ notice: r.error });
        return null;
      }
      bump({ notice: `帧 #${r.frame.frameNo} 已进入发送网卡`, trackedFrameNo: r.frame.frameNo });
      return r.frame;
    },

    sendMessage: (hostId, dst, session, text, budget, reverse) => {
      const content = Array.from(new TextEncoder().encode(text));
      const r = eng().sendMessage(hostId, dst, session, content, budget, reverse);
      if (!r.ok) {
        set({ notice: r.error });
        return null;
      }
      bump({
        notice: `报文 会话${session}/#${r.msgId}（${content.length}B）分为 ${r.frames.length} 片进入发送网卡${reverse ? '（尾片先行）' : ''}`,
        trackedFrameNo: r.frames[0]?.frameNo ?? null,
      });
      return { msgId: r.msgId, fragCount: r.frames.length };
    },

    step: () => {
      const e = eng();
      const t = e.nextEventTime();
      if (t === null) {
        set({ running: false, notice: '网络已静止：没有在途帧、排队副本或待老化表项' });
        return get().project.now;
      }
      e.step();
      if (e.isIdle) set({ running: false });
      bump();
      return get().project.now;
    },

    runUntil: (target) => {
      eng().runUntil(target);
      bump();
    },

    /** 跑到帧活动静止：不把未来的学习项老化时刻快进掉 */
    runIdle: () => {
      eng().runUntilIdle();
      bump();
    },

    setRunning: (r) => set({ running: r }),

    resetSim: () => {
      resetSimulation(get().project);
      set({ running: false, trackedFrameNo: null, notice: '模拟运行态已清空，拓扑与参数保留' });
      bump();
    },

    refreshSaved: async () => {
      set({ savedProjects: await listProjects() });
    },

    saveCurrent: async (name) => {
      const p = get().project;
      if (name) p.name = name;
      const rec = { id: uid('prj'), name: p.name, updatedAt: Date.now(), data: structuredClone(p) };
      await dbSave(rec);
      set({ notice: `工程「${p.name}」已保存到浏览器 IndexedDB`, savedProjects: await listProjects() });
    },

    loadSaved: async (id) => {
      const data = await dbLoad(id);
      if (!data) return set({ notice: '未找到该工程存档' });
      set({ project: data, selection: null, linkStart: null, running: false, notice: '工程已恢复（含队列、学习表、时钟与事件序号）' });
    },

    deleteSaved: async (id) => {
      await dbDelete(id);
      set({ savedProjects: await listProjects(), notice: '存档已删除' });
    },

    restoreAutosave: async () => {
      const v = await getAutosave();
      if (!v) return false;
      set({ project: v.data, notice: '已恢复上次自动保存的工程现场' });
      return true;
    },

    persistAutosave: async () => {
      if (!get().autoSave) return;
      await putAutosave(structuredClone(get().project));
    },

    exportJson: () => JSON.stringify(get().project, null, 2),

    importJson: (text) => {
      const data = projectFromJson(text);
      set({ project: data, selection: null, linkStart: null, running: false, notice: '工程文件已导入' });
    },
  };
});

/** 开机时尝试恢复自动保存现场 */
export async function bootstrapAutosave(): Promise<boolean> {
  const v = await getAutosave();
  if (!v) return false;
  useLab.setState({ project: v.data, notice: '已自动恢复上次未关闭的工程现场' });
  return true;
}

export async function wipeAutosave(): Promise<void> {
  await clearAutosave();
}

/** 供界面快速生成一个不冲突的建议 MAC */
export function suggestMac(used: MacAddress[]): MacAddress {
  let i = 1;
  const set = new Set(used);
  while (set.has(macFromIndex(i))) i++;
  return macFromIndex(i);
}
