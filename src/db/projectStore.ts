import { openDB, type IDBPDatabase } from 'idb';
import { Project } from '../sim/types';
import { validateTopology } from '../sim/validation';

/**
 * IndexedDB 工程仓库。
 * stores:
 *   projects —— 用户显式保存的工程（含拓扑、运行态、时钟、学习寿命与链路参数）
 *   kv       —— 自动保存槽等单值数据
 * 全程只在浏览器本地存储虚构教学数据，不涉及任何真实网卡流量。
 */

const DB_NAME = 'lan-lab-bench';
const DB_VERSION = 1;
const STORE_PROJECTS = 'projects';
const STORE_KV = 'kv';
const AUTOSAVE_KEY = 'autosave';

export interface ProjectRecord {
  id: string;
  name: string;
  updatedAt: number;
  data: Project;
}

export interface ProjectMeta {
  id: string;
  name: string;
  updatedAt: number;
}

let dbPromise: Promise<IDBPDatabase> | null = null;

function db(): Promise<IDBPDatabase> {
  if (!dbPromise) {
    dbPromise = openDB(DB_NAME, DB_VERSION, {
      upgrade(database) {
        if (!database.objectStoreNames.contains(STORE_PROJECTS)) {
          database.createObjectStore(STORE_PROJECTS, { keyPath: 'id' });
        }
        if (!database.objectStoreNames.contains(STORE_KV)) {
          database.createObjectStore(STORE_KV);
        }
      },
    });
  }
  return dbPromise;
}

export async function listProjects(): Promise<ProjectMeta[]> {
  const all = (await (await db()).getAll(STORE_PROJECTS)) as ProjectRecord[];
  return all
    .map((r) => ({ id: r.id, name: r.name, updatedAt: r.updatedAt }))
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function saveProject(record: ProjectRecord): Promise<void> {
  const err = validateTopology(record.data.devices, record.data.links);
  if (err) throw new Error(`工程校验失败，未保存：${err}`);
  await (await db()).put(STORE_PROJECTS, record);
}

export async function loadProject(id: string): Promise<Project | null> {
  const rec = (await (await db()).get(STORE_PROJECTS, id)) as ProjectRecord | undefined;
  return rec ? migrate(rec.data) : null;
}

export async function deleteProject(id: string): Promise<void> {
  await (await db()).delete(STORE_PROJECTS, id);
}

/** 自动保存：暂停/恢复所依赖的完整运行态都在 Project 内，刷新页面后可从此恢复 */
export async function putAutosave(project: Project): Promise<void> {
  await (await db()).put(STORE_KV, { at: Date.now(), data: project }, AUTOSAVE_KEY);
}

export async function getAutosave(): Promise<{ at: number; data: Project } | null> {
  const v = await (await db()).get(STORE_KV, AUTOSAVE_KEY);
  if (!v) return null;
  return { at: v.at, data: migrate(v.data) };
}

export async function clearAutosave(): Promise<void> {
  await (await db()).delete(STORE_KV, AUTOSAVE_KEY);
}

/** 导出为可下载的 JSON 文本 */
export function projectToJson(project: Project): string {
  return JSON.stringify(project, null, 2);
}

/** 导入 JSON 并做结构与拓扑校验 */
export function projectFromJson(text: string): Project {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error('不是合法的 JSON 文件');
  }
  const p = migrate(raw);
  const err = validateTopology(p.devices, p.links);
  if (err) throw new Error(`工程文件校验失败：${err}`);
  return p;
}

/** 轻量迁移：补齐后续版本可能新增的字段，保证旧存档可恢复 */
function migrate(raw: unknown): Project {
  if (typeof raw !== 'object' || raw === null) throw new Error('工程数据结构无效');
  const p = raw as Partial<Project>;
  if (!Array.isArray(p.devices) || !Array.isArray(p.links)) throw new Error('工程数据缺少 devices/links');
  p.version = 1;
  p.logs ??= [];
  p.hops ??= [];
  p.inFlight ??= [];
  p.sentFrames ??= [];
  p.switchRuntime ??= {};
  p.hostRuntime ??= {};
  p.now ??= 0;
  p.nextFrameNo ??= 1;
  p.nextEventSeq ??= 1;
  p.nextCopyId ??= 1;
  // 教学分片版本新增的主机配置字段：旧存档补默认值
  for (const d of p.devices) {
    if (d.kind !== 'host') continue;
    d.mtu ??= 64;
    d.fragStrategy ??= 'slot';
    d.fragCapacityBytes ??= 512;
    d.fragTimeoutMs ??= 200;
  }
  for (const h of Object.values(p.hostRuntime)) {
    h.received ??= [];
    h.linkBusyUntil ??= 0;
    h.receivedMessages ??= [];
    h.reassembler ??= { entries: [], tombstones: [], usedBytes: 0 };
    h.reassembler.entries ??= [];
    h.reassembler.tombstones ??= [];
    h.reassembler.usedBytes ??= 0;
    h.msgSeq ??= {};
  }
  for (const s of Object.values(p.switchRuntime)) {
    s.table ??= [];
    s.sharedQueue ??= [];
    s.portQueues ??= [];
    s.transmitting ??= [];
    s.bufferUsed ??= 0;
  }
  return p as Project;
}
