import { useMemo, useState } from 'react';
import { useLab } from '../state/labStore';
import { FragStrategy, HostConfig, LinkConfig, ReassemblyEntry, SwitchConfig } from '../sim/types';
import { coverageRuns, planFragments, structMemoryBytes } from '../sim/fragment';
import { serializationMs } from '../sim/validation';

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="field">
      <span className="field-label">{label}</span>
      {children}
    </label>
  );
}

const textDecoder = new TextDecoder();
function decodePreview(content: number[]): string {
  const s = textDecoder.decode(new Uint8Array(content));
  return s.length > 40 ? `${s.slice(0, 40)}…` : s;
}

function HostInspector({ host }: { host: HostConfig }) {
  const { updateHost, sendFrame } = useLab.getState();
  const project = useLab((s) => s.project);
  const rt = project.hostRuntime[host.id];
  return (
    <div className="inspector-body">
      <Field label="主机名">
        <input className="input" defaultValue={host.name} onBlur={(e) => updateHost(host.id, { name: e.target.value })} />
      </Field>
      <Field label="48 位 MAC（唯一）">
        <input
          className="input mono"
          defaultValue={host.mac}
          onBlur={(e) => updateHost(host.id, { mac: e.target.value })}
        />
      </Field>
      <div className="hint">主机只有一块网卡（端口 0），连发帧按 FIFO 依次序列化。</div>

      <div className="section-title">分片 / 重组配置</div>
      <div className="field-row">
        <Field label="出口 MTU（含 20B 教学头）">
          <input
            className="input"
            type="number"
            min={21}
            step={1}
            defaultValue={host.mtu}
            onBlur={(e) => updateHost(host.id, { mtu: Number(e.target.value) })}
          />
        </Field>
        <Field label="重组结构（新接纳报文）">
          <select
            className="select"
            value={host.fragStrategy}
            onChange={(e) => updateHost(host.id, { fragStrategy: e.target.value as FragStrategy })}
          >
            <option value="slot">整槽预留（按总长占位）</option>
            <option value="sparse">稀疏区段（只存已收）</option>
          </select>
        </Field>
      </div>
      <div className="field-row">
        <Field label="重组逻辑容量（B）">
          <input
            className="input"
            type="number"
            min={1}
            step={1}
            defaultValue={host.fragCapacityBytes}
            onBlur={(e) => updateHost(host.id, { fragCapacityBytes: Number(e.target.value) })}
          />
        </Field>
        <Field label="重组超时（ms，首片起算）">
          <input
            className="input"
            type="number"
            min={1}
            step={1}
            defaultValue={host.fragTimeoutMs}
            onBlur={(e) => updateHost(host.id, { fragTimeoutMs: Number(e.target.value) })}
          />
        </Field>
      </div>
      <div className="hint">
        单片容量 = MTU − 20B 教学头；非尾片为不超过容量的最大 8 倍数，偏移均为 8 的倍数。
        逻辑容量按已接纳报文声明总长计，两种结构同一上限；墓碑保留到「重置运行态」（会话结束）。
      </div>

      <SendMessageForm host={host} />
      <ReassemblyPanel host={host} />

      <div className="section-title">接收报文档案（{rt?.receivedMessages.length ?? 0}）</div>
      <div className="recv-list">
        {(rt?.receivedMessages ?? []).slice(-6).reverse().map((m, i) => (
          <div key={i} className="recv-item">
            <span className="mono">t={m.at}ms · 会话{m.session}/#{m.msgId} · {m.totalLen}B</span>
            <span>自 {m.src}</span>
            <span className="mono msg-preview">「{decodePreview(m.content)}」</span>
          </div>
        ))}
        {(!rt || rt.receivedMessages.length === 0) && <div className="empty">尚未重组出完整报文</div>}
      </div>

      <SendForm hostId={host.id} mac={host.mac} onSend={sendFrame} />
      <div className="section-title">本机接收帧档案（{rt?.received.length ?? 0}）</div>
      <div className="recv-list">
        {(rt?.received ?? []).slice(-8).reverse().map((r, i) => (
          <div key={i} className="recv-item">
            <span className="mono">t={r.at}ms</span>
            <span>帧 #{r.frame.frameNo} {r.frame.src}→{r.frame.dst}</span>
            <span>{r.frame.payloadBytes}B · 预算 {r.frame.budget}</span>
          </div>
        ))}
        {(!rt || rt.received.length === 0) && <div className="empty">尚未完整收到任何帧</div>}
      </div>
    </div>
  );
}

/** 发分片报文表单：实时显示分片计划或 MTU 拒绝原因 */
function SendMessageForm({ host }: { host: HostConfig }) {
  const { sendMessage } = useLab.getState();
  const project = useLab((s) => s.project);
  const [text, setText] = useState('');
  const [reverse, setReverse] = useState(false);
  const others = project.devices.filter((d) => d.kind === 'host' && d.id !== host.id) as HostConfig[];
  const byteLen = useMemo(() => new TextEncoder().encode(text).length, [text]);
  const plan = byteLen > 0 ? planFragments(byteLen, host.mtu) : null;
  return (
    <form
      className="send-form"
      onSubmit={(e) => {
        e.preventDefault();
        const fd = new FormData(e.currentTarget);
        const dst = String(fd.get('msg-dst') || '');
        const session = Number(fd.get('msg-session'));
        const budget = Number(fd.get('msg-budget'));
        sendMessage(host.id, dst, session, text, budget, reverse);
      }}
    >
      <div className="section-title">发分片报文（教学分片）</div>
      <Field label="目的 MAC（单播）">
        <input className="input mono" name="msg-dst" list="msg-mac-list" placeholder="02:00:.." required />
      </Field>
      <datalist id="msg-mac-list">
        {others.map((h) => (
          <option key={h.id} value={h.mac}>
            {h.name}
          </option>
        ))}
      </datalist>
      <div className="field-row">
        <Field label="会话代号">
          <input className="input" name="msg-session" type="number" min={0} step={1} defaultValue={1} required />
        </Field>
        <Field label="转发预算">
          <input className="input" name="msg-budget" type="number" min={0} step={1} defaultValue={8} required />
        </Field>
      </div>
      <Field label={`报文内容（UTF-8，${byteLen} 字节）`}>
        <input
          className="input"
          name="msg-text"
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder="例如 25 个 ASCII 字符"
          required
        />
      </Field>
      <label className="check-row">
        <input type="checkbox" name="msg-reverse" checked={reverse} onChange={(e) => setReverse(e.target.checked)} />
        乱序发送（尾片先行，验证接收端先见尾片再见头片）
      </label>
      {plan &&
        (plan.ok ? (
          <div className="hint">
            分片计划：单片容量 {plan.capacity}B → {plan.chunks.length} 片（{plan.chunks.join(' + ')}），
            报文号按会话自动分配。
          </div>
        ) : (
          <div className="hint hint-bad">{plan.error}</div>
        ))}
      <button className="btn btn-primary btn-block" type="submit" disabled={byteLen === 0 || (plan !== null && !plan.ok)}>
        发送报文
      </button>
    </form>
  );
}

/** 重组缓冲实况：进行中条目（含覆盖条）与墓碑/完成记录 */
function ReassemblyPanel({ host }: { host: HostConfig }) {
  const project = useLab((s) => s.project);
  const rt = project.hostRuntime[host.id];
  const rea = rt?.reassembler;
  if (!rea) return null;
  const structBytes = rea.entries.reduce((acc, e) => acc + structMemoryBytes(e), 0);
  return (
    <>
      <div className="section-title">
        重组缓冲（逻辑 {rea.usedBytes}/{host.fragCapacityBytes}B · 结构内存 {structBytes}B）
      </div>
      {rea.entries.map((e) => (
        <EntryCard key={e.key} entry={e} />
      ))}
      {rea.entries.length === 0 && <div className="empty">无进行中的报文</div>}
      <div className="section-title">墓碑 / 完成记录（{rea.tombstones.length}，仅身份，保留到会话结束）</div>
      <div className="tomb-list">
        {rea.tombstones.slice(-8).reverse().map((t, i) => (
          <span key={i} className={`tomb-chip tomb-${t.outcome}`} title={`${t.src} → ${t.dst}`}>
            会话{t.session}/#{t.msgId} {t.outcome === 'delivered' ? '已交付' : t.outcome === 'conflict' ? '冲突' : '超时'} · t={t.at}
          </span>
        ))}
        {rea.tombstones.length === 0 && <div className="empty">暂无墓碑</div>}
      </div>
    </>
  );
}

function EntryCard({ entry }: { entry: ReassemblyEntry }) {
  const runs = coverageRuns(entry);
  return (
    <div className="frag-entry">
      <div className="frag-entry-head">
        <b>会话{entry.session}/#{entry.msgId}</b>
        <span className="tag">{entry.strategy === 'slot' ? '整槽' : '稀疏'}</span>
        <span className="mono">
          {entry.receivedBytes}/{entry.totalLen}B
        </span>
      </div>
      <div className="cov-bar" title={runs.map(([s, e]) => `[${s},${e})`).join(' ')}>
        {runs.map(([s, e], i) => (
          <div
            key={i}
            className="cov-fill"
            style={{ left: `${(s / entry.totalLen) * 100}%`, width: `${((e - s) / entry.totalLen) * 100}%` }}
          />
        ))}
      </div>
      <div className="frag-entry-sub mono">
        {entry.src} → {entry.dst} · 首片 t={entry.firstAt}ms · 截止 t={entry.deadline}ms · 结构内存{' '}
        {structMemoryBytes(entry)}B
      </div>
    </div>
  );
}

function SendForm({
  hostId,
  mac,
  onSend,
}: {
  hostId: string;
  mac: string;
  onSend: (hostId: string, dst: string, payloadBytes: number, budget: number) => unknown;
}) {
  const project = useLab((s) => s.project);
  const others = project.devices.filter((d) => d.kind === 'host' && d.id !== hostId) as HostConfig[];
  return (
    <form
      className="send-form"
      onSubmit={(e) => {
        e.preventDefault();
        const fd = new FormData(e.currentTarget);
        const dst = String(fd.get('dst') || '');
        const payloadBytes = Number(fd.get('bytes'));
        const budget = Number(fd.get('budget'));
        onSend(hostId, dst, payloadBytes, budget);
      }}
    >
      <div className="section-title">亲手发一帧（虚构教学帧）</div>
      <Field label="目的 MAC">
        <input className="input mono" name="dst" list="mac-list" placeholder="02:00:.. 或 ff:ff:ff:ff:ff:ff" required />
        <datalist id="mac-list">
          {others.map((h) => (
            <option key={h.id} value={h.mac}>
              {h.name}
            </option>
          ))}
          <option value="ff:ff:ff:ff:ff:ff">广播</option>
        </datalist>
      </Field>
      <div className="field-row">
        <Field label="载荷字节数（正整数）">
          <input className="input" name="bytes" type="number" min={1} step={1} defaultValue={10} required />
        </Field>
        <Field label="转发预算（教学字段）">
          <input className="input" name="budget" type="number" min={0} step={1} defaultValue={8} required />
        </Field>
      </div>
      <div className="hint">
        源 MAC 自动取本机 {mac}；转发预算不是标准以太帧字段，预算为 0 的帧到交换机即丢弃。
      </div>
      <button className="btn btn-primary btn-block" type="submit">发送帧</button>
    </form>
  );
}

function SwitchInspector({ sw }: { sw: SwitchConfig }) {
  const { updateSwitch, toggleLinkConnected } = useLab.getState();
  const project = useLab((s) => s.project);
  const rt = project.switchRuntime[sw.id];
  return (
    <div className="inspector-body">
      <Field label="交换机名">
        <input className="input" defaultValue={sw.name} onBlur={(e) => updateSwitch(sw.id, { name: e.target.value })} />
      </Field>
      <div className="field-row">
        <Field label="端口数">
          <input
            className="input"
            type="number"
            min={1}
            max={24}
            defaultValue={sw.portCount}
            onChange={(e) => updateSwitch(sw.id, { portCount: Number(e.target.value) })}
          />
        </Field>
        <Field label="总缓冲（副本数）">
          <input
            className="input"
            type="number"
            min={1}
            defaultValue={sw.bufferCapacity}
            onChange={(e) => updateSwitch(sw.id, { bufferCapacity: Number(e.target.value) })}
          />
        </Field>
      </div>
      <Field label={`学习寿命（ms）—— 随工程保存`}>
        <input
          className="input"
          type="number"
          min={1}
          defaultValue={sw.agingMs}
          onChange={(e) => updateSwitch(sw.id, { agingMs: Number(e.target.value) })}
        />
      </Field>
      <Field label="队列模型">
        <select
          className="select"
          value={sw.queueModel}
          onChange={(e) => updateSwitch(sw.id, { queueModel: e.target.value as SwitchConfig['queueModel'] })}
        >
          <option value="per-port">每出口 FIFO（可并发，无队头阻塞）</option>
          <option value="shared">共享 FIFO（单发送器，存在队头阻塞）</option>
        </select>
      </Field>

      <div className="section-title">MAC 学习表（{rt?.table.length ?? 0}）</div>
      <table className="mini-table">
        <thead>
          <tr><th>MAC</th><th>端口</th><th>学习时刻</th><th>老化时刻</th></tr>
        </thead>
        <tbody>
          {rt?.table.map((e) => (
            <tr key={e.mac}>
              <td className="mono">{e.mac}</td>
              <td>{e.port}</td>
              <td>{e.learnedAt}</td>
              <td>{e.learnedAt + sw.agingMs}</td>
            </tr>
          ))}
          {(!rt || rt.table.length === 0) && (
            <tr><td colSpan={4} className="empty">暂无学习项（只从实际到达的帧学习）</td></tr>
          )}
        </tbody>
      </table>

      <div className="section-title">
        端口与队列（缓冲 {rt?.bufferUsed ?? 0}/{sw.bufferCapacity}）
      </div>
      {Array.from({ length: sw.portCount }, (_, port) => {
        const link = project.links.find(
          (l) =>
            (l.a.deviceId === sw.id && l.a.port === port) ||
            (l.b.deviceId === sw.id && l.b.port === port),
        );
        const q = sw.queueModel === 'shared' ? rt?.sharedQueue.filter((qf) => qf.outPort === port) : rt?.portQueues[port];
        const tx = rt?.transmitting[port];
        return (
          <div key={port} className="port-row">
            <div className="port-row-head">
              <b>端口 {port}</b>
              {link ? (
                <>
                  <span className={link.connected ? 'tag tag-ok' : 'tag tag-bad'}>
                    {link.connected ? '已接通' : '已断开'}
                  </span>
                  <button className="btn btn-small" onClick={() => toggleLinkConnected(link.id)}>
                    {link.connected ? '拔线' : '重插'}
                  </button>
                </>
              ) : (
                <span className="tag">空闲</span>
              )}
              {tx && <span className="tag tag-busy">发送中→{tx.finishAt}ms</span>}
            </div>
            <div className="queue-row">
              {(q ?? []).map((qf) => (
                <span key={qf.copyId} className="queue-chip" title={`帧 #${qf.frame.frameNo}，预算 ${qf.frame.budget}`}>
                  #{qf.frame.frameNo}
                </span>
              ))}
              {(!q || q.length === 0) && !tx && <span className="empty">队列空</span>}
            </div>
          </div>
        );
      })}
    </div>
  );
}

function LinkInspector({ link }: { link: LinkConfig }) {
  const { updateLink, toggleLinkConnected } = useLab.getState();
  const project = useLab((s) => s.project);
  const da = project.devices.find((d) => d.id === link.a.deviceId);
  const db = project.devices.find((d) => d.id === link.b.deviceId);
  return (
    <div className="inspector-body">
      <div className="hint">
        全双工点对点链路：{da?.name}(端口{link.a.port}) ⇄ {db?.name}(端口{link.b.port})
      </div>
      <Field label="速率（字节/毫秒，正数）">
        <input
          className="input"
          type="number"
          min={0.0001}
          step="0.1"
          defaultValue={link.rateBytesPerMs}
          onChange={(e) => updateLink(link.id, { rateBytesPerMs: Number(e.target.value) })}
        />
      </Field>
      <Field label="传播延迟（非负整数毫秒）">
        <input
          className="input"
          type="number"
          min={0}
          step={1}
          defaultValue={link.propagationMs}
          onChange={(e) => updateLink(link.id, { propagationMs: Number(e.target.value) })}
        />
      </Field>
      <div className="hint">
        示例：10 字节载荷在当前链路上序列化耗时 = ceil(10 / {link.rateBytesPerMs}) ={' '}
        {serializationMs(10, link.rateBytesPerMs)}ms，另加传播 {link.propagationMs}ms。
        本模型忽略帧头序列化开销，完整帧到达才处理。
      </div>
      <button className="btn btn-block" onClick={() => toggleLinkConnected(link.id)}>
        {link.connected ? '拔线（在途帧丢弃，重插不复活）' : '重新接通（不复活旧帧）'}
      </button>
    </div>
  );
}

export function Inspector() {
  const selection = useLab((s) => s.selection);
  const project = useLab((s) => s.project);
  const device = selection?.type === 'device' ? project.devices.find((d) => d.id === selection.id) : undefined;
  const link = selection?.type === 'link' ? project.links.find((l) => l.id === selection.id) : undefined;

  return (
    <aside className="inspector">
      <div className="panel-title">检视器</div>
      {device?.kind === 'host' && <HostInspector host={device} />}
      {device?.kind === 'switch' && <SwitchInspector sw={device} />}
      {link && <LinkInspector link={link} />}
      {!device && !link && (
        <div className="inspector-body">
          <div className="hint">
            点选画布中的主机、交换机或链路查看与编辑参数。接线时先用「接线」工具点第一个端口，再点第二个端口。
          </div>
          <div className="section-title">交换机总览</div>
          {project.devices.filter((d) => d.kind === 'switch').map((d) => {
            const sw = d as SwitchConfig;
            const rt = project.switchRuntime[sw.id];
            return (
              <div key={sw.id} className="overview-card">
                <b>{sw.name}</b>
                <div>学习项 {rt?.table.length ?? 0} · 缓冲 {rt?.bufferUsed ?? 0}/{sw.bufferCapacity}</div>
                <div>{sw.queueModel === 'shared' ? '共享 FIFO（队头阻塞可见）' : '每出口 FIFO（端口并发）'}</div>
              </div>
            );
          })}
          {project.devices.every((d) => d.kind !== 'switch') && <div className="empty">工程中还没有交换机</div>}
        </div>
      )}
    </aside>
  );
}
