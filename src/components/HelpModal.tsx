import { SCENARIOS } from '../sim/presets';

/** 实验说明：模型约定、队列模型选择、教学字段声明与六场景验证步骤 */
export function HelpModal({ onClose }: { onClose: () => void }) {
  return (
    <div className="modal-mask" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <h2>实验说明与验证指南</h2>
          <button className="btn btn-small" onClick={onClose}>关闭</button>
        </div>
        <div className="modal-body">
          <section>
            <h3>模型边界</h3>
            <p>
              本实验台完全使用内存中的<strong>虚构教学帧</strong>，不读取也不发送任何真实网卡流量。
              每台主机拥有唯一 48 位十六进制 MAC；帧含源地址、目的地址、有效载荷字节数与本次实验唯一编号。
            </p>
          </section>
          <section>
            <h3>二层转发规则</h3>
            <ul>
              <li>交换机收到<strong>完整帧</strong>后先学习源地址所在入口，再做转发决策。</li>
              <li>目的已知：仅转发到对应端口；目的未知或广播：复制到所有<strong>其他已连接</strong>端口。</li>
              <li>学习项按最后一次收到该源的模拟时刻老化；地址移动覆盖旧端口；不会从未实际到达的未来帧预学习。</li>
              <li>同刻顺序：先处理发送完成与学习项到期，再按「帧号 → 设备号 → 端口号」处理到达，最后启动可发送队列。</li>
            </ul>
          </section>
          <section>
            <h3>链路时序</h3>
            <ul>
              <li>全双工链路，每个方向独立计时：占用整数毫秒 = ⌈载荷字节数 ÷ 每毫秒速率⌉，忽略帧头序列化开销。</li>
              <li>另加整数毫秒传播延迟；完整帧到达后才被处理。载荷必须非空，速率为正，传播延迟非负。</li>
            </ul>
          </section>
          <section>
            <h3>队列与缓冲（开发者选择的模型，可在交换机检视器切换对照）</h3>
            <ul>
              <li><strong>每出口 FIFO（默认）</strong>：各出口独立队列、可并发发送；洪泛副本在入队前原子计入总缓冲。</li>
              <li><strong>共享 FIFO</strong>：整台交换机一个队列、一个发送器，队头是忙出口时会挡住后续去往空闲出口的帧（队头阻塞）。</li>
              <li>总缓冲容量按副本数计；洪泛全部副本装不下时<strong>整帧丢弃</strong>，不部分入队；副本开始发送即释放缓冲，同一出口保持 FIFO。</li>
            </ul>
          </section>
          <section>
            <h3>转发预算（教学字段，不是标准以太帧字段）</h3>
            <p>
              每帧另带转发预算。交换机收到预算为 0 的帧即丢弃；否则所有转发副本统一减 1。
              环路中反复洪泛的帧因此会在有限跳数后停止，网络最终静止。
            </p>
          </section>
          <section>
            <h3>教学分片报文（承载在二层帧中，不依赖路由或可靠传送扩展）</h3>
            <ul>
              <li>
                发送者先取得有效载荷与<strong>本次会话唯一报文号</strong>（按会话代号自动分配），按出口 MTU 扣除
                <strong>固定 20B 教学头</strong>得到单片容量：非尾片装入不超过容量的<strong>最大 8 倍数</strong>，
                余下字节作最后片；需要拆分而容量不足 8B 时<strong>直接拒绝发送</strong>。
              </li>
              <li>
                片头携带源、目的、会话代号、报文号、总长、偏移、片长：有效载荷必须非空，片长为正，
                偏移非负且为 8 的倍数，偏移加片长不超过总长，非尾片长为 8 的正整数倍，
                声明片长与实际接收字节数一致才可接纳。
              </li>
              <li>
                接收键 = 源 + 目的 + 会话代号 + 报文号；<strong>最后片不得擅自修改先前声明总长</strong>；
                覆盖必须恰为 [0, 总长)。相同范围相同字节重复只记一次（重复片不延期）；
                重叠字节不同则<strong>整份报文标冲突并清退</strong>，不靠先到或后到覆盖。
              </li>
              <li>
                重组逻辑容量按<strong>已接纳报文声明总长</strong>计：容量不足拒绝新报文、已有报文不驱逐；
                交付 / 冲突 / 超时都立即释放容量。超时自<strong>首片到达</strong>起算；
                同刻先处理到期再处理到达片，到期键不得再拼成成功；暂停/恢复保留原截止时刻。
              </li>
              <li>
                墓碑与完成记录<strong>仅保留身份</strong>，保留到会话结束（「重置运行态」）：
                应用只见完整报文一次；失败清退后迟到片命中失败墓碑被丢弃。
              </li>
              <li>
                两种重组结构可切换对照：<strong>整槽预留</strong>按总长占满槽位（头尾两片也占整块空间，覆盖查询简单）；
                <strong>稀疏区段</strong>只存已收不相交区段（省空洞，但需区段合并与重叠比较）。
                逻辑容量上限不因稀疏而放宽；检视器实时显示两种结构的内存占用。
              </li>
            </ul>
          </section>
          <section>
            <h3>拔线 / 暂停 / 恢复</h3>
            <ul>
              <li>拔线后该链路上的在途帧与目标端口排队副本立即丢弃；重插不复活任何旧帧。</li>
              <li>暂停与页面刷新不会丢失现场：队列、学习表、重组缓冲、模拟时钟与事件序号随工程整体保存在 IndexedDB。</li>
            </ul>
          </section>
          <section>
            <h3>七个必验场景（顶部下拉载入，日志均由实际模拟生成）</h3>
            <ol className="scenario-list">
              {SCENARIOS.map((s) => (
                <li key={s.id}>
                  <b>{s.title}</b>
                  <p>{s.description}</p>
                </li>
              ))}
            </ol>
          </section>
        </div>
      </div>
    </div>
  );
}
