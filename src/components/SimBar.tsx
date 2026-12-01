import { useEffect, useRef } from 'react';
import { useLab } from '../state/labStore';
import { Engine } from '../sim/engine';

/** 模拟控制条：时钟显示、单步、连续模拟、跳到静止、重置；自动保存现场 */
export function SimBar() {
  const project = useLab((s) => s.project);
  const running = useLab((s) => s.running);
  const autoSave = useLab((s) => s.autoSave);
  const timer = useRef<number | null>(null);

  const { step, setRunning, resetSim, runIdle, persistAutosave } = useLab.getState();

  // 连续模拟：按固定墙钟节拍推进离散事件，暂停/恢复不丢队列、学习表、时钟与事件序号
  useEffect(() => {
    if (!running) {
      if (timer.current !== null) {
        window.clearInterval(timer.current);
        timer.current = null;
      }
      return;
    }
    timer.current = window.setInterval(() => {
      const state = useLab.getState();
      const eng = new Engine(state.project);
      if (eng.isIdle && eng.nextEventTime() === null) {
        state.setRunning(false);
        return;
      }
      // 每个节拍最多推进 8 个事件时刻，避免长环路一次卡死界面
      for (let i = 0; i < 8; i++) {
        const t = eng.nextEventTime();
        if (t === null) {
          state.setRunning(false);
          break;
        }
        state.step();
        if (useLab.getState().running === false) break;
      }
      if (autoSave) void persistAutosave();
    }, 120);
    return () => {
      if (timer.current !== null) window.clearInterval(timer.current);
    };
  }, [running, autoSave, persistAutosave]);

  // 单步与停止时自动保存
  useEffect(() => {
    if (autoSave) void persistAutosave();
  }, [project.now, project.logs.length, autoSave, persistAutosave]);

  const nextT = new Engine(project).nextEventTime();

  return (
    <div className="simbar">
      <div className="clock">
        <span className="clock-label">模拟时钟</span>
        <span className="clock-value">{project.now} ms</span>
        <span className="clock-next">{nextT === null ? '无待处理事件' : `下一事件 t=${nextT}ms`}</span>
      </div>
      <div className="sim-actions">
        <button className="btn" onClick={() => step()} title="推进一个事件时刻（同刻按 帧号→设备号→端口号 处理）">
          单步 ▸
        </button>
        <button
          className={`btn ${running ? 'btn-warn' : 'btn-primary'}`}
          onClick={() => setRunning(!running)}
        >
          {running ? '暂停 ❚❚' : '连续模拟 ▶'}
        </button>
        <button
          className="btn"
          onClick={() => {
            setRunning(false);
            runIdle();
          }}
        >
          跑到静止 ⏭
        </button>
        <button className="btn btn-danger" onClick={resetSim}>
          重置运行态
        </button>
      </div>
      <div className="sim-meta">
        事件序号 {project.nextEventSeq - 1} · 在途 {project.inFlight.length} 帧 · 帧编号 {Math.max(0, project.nextFrameNo - 1)}
      </div>
    </div>
  );
}
