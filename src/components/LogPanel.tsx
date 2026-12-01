import { useMemo, useState } from 'react';
import { useLab } from '../state/labStore';
import { LogKind } from '../sim/types';

const KIND_LABEL: Record<LogKind, { text: string; cls: string }> = {
  send: { text: '发送', cls: 'log-send' },
  'tx-done': { text: '发送完成', cls: 'log-neutral' },
  arrive: { text: '到达', cls: 'log-neutral' },
  learn: { text: '学习', cls: 'log-learn' },
  move: { text: '地址移动', cls: 'log-move' },
  unicast: { text: '单播', cls: 'log-unicast' },
  flood: { text: '洪泛', cls: 'log-flood' },
  'drop-budget': { text: '预算丢弃', cls: 'log-drop' },
  'drop-buffer': { text: '缓冲丢弃', cls: 'log-drop' },
  'drop-same-port': { text: '同口丢弃', cls: 'log-drop' },
  'drop-nolink': { text: '无链路丢弃', cls: 'log-drop' },
  'drop-input': { text: '断口丢弃', cls: 'log-drop' },
  age: { text: '老化', cls: 'log-age' },
  deliver: { text: '交付主机', cls: 'log-deliver' },
  'link-down': { text: '拔线', cls: 'log-link' },
  'link-up': { text: '重插', cls: 'log-link' },
  'frag-send': { text: '分片发出', cls: 'log-fragsend' },
  'frag-accept': { text: '分片接纳', cls: 'log-frag' },
  'frag-dup': { text: '重复片', cls: 'log-fragdup' },
  'frag-deliver': { text: '报文交付', cls: 'log-deliver' },
  'frag-conflict': { text: '冲突清退', cls: 'log-drop' },
  'frag-timeout': { text: '重组超时', cls: 'log-age' },
  'frag-reject': { text: '容量拒绝', cls: 'log-drop' },
  'frag-invalid': { text: '非法分片', cls: 'log-drop' },
  'frag-tomb': { text: '墓碑拦截', cls: 'log-fragdup' },
};

const FILTERS: { id: LogKind | 'all' | 'drop' | 'frag'; label: string }[] = [
  { id: 'all', label: '全部' },
  { id: 'send', label: '发送' },
  { id: 'flood', label: '洪泛/单播' },
  { id: 'learn', label: '学习/老化' },
  { id: 'drop', label: '丢弃' },
  { id: 'deliver', label: '交付' },
  { id: 'frag', label: '分片/重组' },
];

export function LogPanel() {
  // 订阅整个 project：引擎原地修改数组，bump 只替换 project 根对象
  const project = useLab((s) => s.project);
  const logs = project.logs;
  const hops = project.hops;
  const devices = project.devices;
  const tracked = useLab((s) => s.trackedFrameNo);
  const [filter, setFilter] = useState<LogKind | 'all' | 'drop' | 'frag'>('all');
  const { setTrackedFrame } = useLab.getState();

  const deviceName = (id?: string) => devices.find((d) => d.id === id)?.name ?? id ?? '';

  const visible = useMemo(() => {
    const all = logs.slice(-400);
    if (filter === 'all') return all;
    if (filter === 'drop') return all.filter((l) => l.kind.startsWith('drop'));
    if (filter === 'frag') return all.filter((l) => l.kind.startsWith('frag'));
    if (filter === 'flood') return all.filter((l) => l.kind === 'flood' || l.kind === 'unicast');
    if (filter === 'learn') return all.filter((l) => l.kind === 'learn' || l.kind === 'move' || l.kind === 'age');
    return all.filter((l) => l.kind === filter);
    // 引擎原地修改数组，依赖长度而非数组引用
  }, [logs, logs.length, filter]);

  const trackedHops = tracked === null ? [] : hops.filter((h) => h.frameNo === tracked);
  const frameNos = useMemo(
    () => Array.from(new Set(hops.map((h) => h.frameNo))).sort((a, b) => a - b),
    [hops, hops.length],
  );

  return (
    <div className="bottom-panel">
      <div className="bottom-col log-col">
        <div className="panel-head">
          <span className="panel-title">事件日志（实际模拟生成，{logs.length} 条）</span>
          <div className="filter-row">
            {FILTERS.map((f) => (
              <button
                key={f.id}
                className={`btn btn-small ${filter === f.id ? 'btn-primary' : ''}`}
                onClick={() => setFilter(f.id)}
              >
                {f.label}
              </button>
            ))}
          </div>
        </div>
        <div className="log-scroll">
          <table className="log-table">
            <tbody>
              {visible.map((l) => {
                const meta = KIND_LABEL[l.kind];
                return (
                  <tr
                    key={l.seq}
                    className={`log-row ${meta.cls} ${l.frameNo !== undefined && l.frameNo === tracked ? 'log-tracked' : ''}`}
                    onClick={() => l.frameNo !== undefined && setTrackedFrame(l.frameNo)}
                  >
                    <td className="log-seq">#{l.seq}</td>
                    <td className="log-time">{l.time}ms</td>
                    <td><span className={`kind-tag ${meta.cls}`}>{meta.text}</span></td>
                    <td className="log-device">{deviceName(l.deviceId)}{l.port !== undefined ? `:${l.port}` : ''}</td>
                    <td className="log-detail">{l.detail}</td>
                  </tr>
                );
              })}
              {visible.length === 0 && <tr><td colSpan={5} className="empty">暂无日志，发帧后单步或连续模拟即可生成</td></tr>}
            </tbody>
          </table>
        </div>
      </div>

      <div className="bottom-col hop-col">
        <div className="panel-head">
          <span className="panel-title">逐跳详情</span>
          <select
            className="select select-small"
            value={tracked ?? ''}
            onChange={(e) => setTrackedFrame(e.target.value === '' ? null : Number(e.target.value))}
          >
            <option value="">选择帧号…</option>
            {frameNos.map((n) => (
              <option key={n} value={n}>帧 #{n}</option>
            ))}
          </select>
        </div>
        <div className="hop-scroll">
          {tracked === null && <div className="empty">点击日志行或在上方选择帧号，追踪一帧的完整旅程</div>}
          {tracked !== null && trackedHops.length === 0 && <div className="empty">该帧暂无逐跳记录</div>}
          {trackedHops.map((h, i) => (
            <div key={`${h.copyId}-${i}`} className="hop-item">
              <div className="hop-head">
                <span className="hop-index">{i + 1}</span>
                <b>{deviceName(h.deviceId)}</b>
                <span className={`kind-tag ${KIND_LABEL[h.action].cls}`}>{KIND_LABEL[h.action].text}</span>
                <span className="mono hop-time">t={h.at}ms</span>
              </div>
              <div className="hop-note">
                入口 {h.inPort === null ? '—（主机发出）' : h.inPort}
                {h.outPorts.length > 0 && <> → 出口 [{h.outPorts.join(', ')}]</>} · 副本 {h.copyId}
              </div>
              <div className="hop-note">{h.note}</div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
