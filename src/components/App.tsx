import { useEffect, useState } from 'react';
import { Canvas } from './Canvas';
import { Inspector } from './Inspector';
import { LogPanel } from './LogPanel';
import { SimBar } from './SimBar';
import { Toolbar } from './Toolbar';
import { useLab } from '../state/labStore';
import { HelpModal } from './HelpModal';

export function App() {
  const notice = useLab((s) => s.notice);
  const autoSave = useLab((s) => s.autoSave);
  const [helpOpen, setHelpOpen] = useState(false);
  const { setNotice, persistAutosave, refreshSaved } = useLab.getState();

  useEffect(() => {
    void refreshSaved();
  }, [refreshSaved]);

  // 提示条自动消失
  useEffect(() => {
    if (!notice) return;
    const t = window.setTimeout(() => setNotice(null), 4200);
    return () => window.clearTimeout(t);
  }, [notice, setNotice]);

  // 关闭页面前再保存一次完整现场（队列、学习表、时钟、事件序号）
  useEffect(() => {
    const onUnload = () => {
      if (autoSave) void persistAutosave();
    };
    window.addEventListener('beforeunload', onUnload);
    return () => window.removeEventListener('beforeunload', onUnload);
  }, [autoSave, persistAutosave]);

  return (
    <div className="app">
      <Toolbar />
      <SimBar />
      <div className="workspace">
        <div className="canvas-wrap">
          <Canvas />
          <button className="btn help-fab" onClick={() => setHelpOpen(true)}>
            实验说明
          </button>
        </div>
        <Inspector />
      </div>
      <LogPanel />
      {notice && (
        <div className="toast" onClick={() => setNotice(null)}>
          {notice}
        </div>
      )}
      {helpOpen && <HelpModal onClose={() => setHelpOpen(false)} />}
    </div>
  );
}
