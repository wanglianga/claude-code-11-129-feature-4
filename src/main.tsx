import React from 'react';
import ReactDOM from 'react-dom/client';
import { App } from './components/App';
import { bootstrapAutosave, useLab } from './state/labStore';
import './styles.css';

// 开发环境暴露 store，供无头浏览器端到端冒烟使用；生产构建中不存在
if (import.meta.env.DEV) {
  (window as unknown as { __lab: typeof useLab }).__lab = useLab;
}

// 启动时尝试恢复上次自动保存的工程现场（IndexedDB）
void bootstrapAutosave().finally(() => {
  ReactDOM.createRoot(document.getElementById('root')!).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>,
  );
});
