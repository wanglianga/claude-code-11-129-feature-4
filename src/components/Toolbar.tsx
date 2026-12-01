import { useRef } from 'react';
import { useLab } from '../state/labStore';
import { SCENARIOS } from '../sim/presets';
import { projectFromJson } from '../db/projectStore';

export function Toolbar() {
  const tool = useLab((s) => s.tool);
  const autoSave = useLab((s) => s.autoSave);
  const savedProjects = useLab((s) => s.savedProjects);
  const project = useLab((s) => s.project);
  const fileRef = useRef<HTMLInputElement>(null);
  const {
    setTool,
    loadScenario,
    newProject,
    saveCurrent,
    refreshSaved,
    loadSaved,
    deleteSaved,
    exportJson,
    importJson,
  } = useLab.getState();

  const tools: { id: typeof tool; label: string; hint: string }[] = [
    { id: 'select', label: '选择/拖动', hint: '移动设备、点选查看详情' },
    { id: 'host', label: '加主机', hint: '在画布空白处点击放置主机' },
    { id: 'switch', label: '加交换机', hint: '在画布空白处点击放置交换机' },
    { id: 'link', label: '接线', hint: '依次点两个端口建立点对点链路' },
    { id: 'delete', label: '删除', hint: '点击设备或链路删除' },
  ];

  const onExport = () => {
    const blob = new Blob([exportJson()], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${project.name || 'lan-lab-project'}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const onImportFile = async (file: File) => {
    const text = await file.text();
    try {
      const data = projectFromJson(text);
      importJson(JSON.stringify(data));
    } catch (e) {
      useLab.getState().setNotice((e as Error).message);
    }
  };

  return (
    <div className="toolbar">
      <div className="toolbar-group">
        <span className="brand">局域网二层实验台</span>
      </div>
      <div className="toolbar-group">
        {tools.map((t) => (
          <button
            key={t.id}
            className={`btn ${tool === t.id ? 'btn-primary' : ''}`}
            title={t.hint}
            onClick={() => setTool(t.id)}
          >
            {t.label}
          </button>
        ))}
      </div>
      <div className="toolbar-group">
        <select
          className="select"
          defaultValue=""
          onChange={(e) => {
            if (e.target.value) loadScenario(e.target.value);
            e.target.value = '';
          }}
        >
          <option value="" disabled>载入验证场景…</option>
          {SCENARIOS.map((s) => (
            <option key={s.id} value={s.id}>
              {s.title}
            </option>
          ))}
        </select>
        <button className="btn" onClick={newProject}>空白工程</button>
      </div>
      <div className="toolbar-group">
        <button className="btn" onClick={() => saveCurrent()}>保存</button>
        <button
          className="btn"
          onClick={async () => {
            await refreshSaved();
          }}
        >
          存档列表({savedProjects.length})
        </button>
        <button className="btn" onClick={onExport}>导出 JSON</button>
        <button className="btn" onClick={() => fileRef.current?.click()}>导入 JSON</button>
        <input
          ref={fileRef}
          type="file"
          accept="application/json"
          style={{ display: 'none' }}
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) onImportFile(f);
            e.target.value = '';
          }}
        />
        <label className="autosave">
          <input
            type="checkbox"
            checked={autoSave}
            onChange={(e) => useLab.setState({ autoSave: e.target.checked })}
          />
          自动保存
        </label>
      </div>
      {savedProjects.length > 0 && (
        <div className="toolbar-group saved-list">
          {savedProjects.map((m) => (
            <span key={m.id} className="saved-item">
              <button className="btn btn-small" onClick={() => loadSaved(m.id)} title="恢复此存档">
                {m.name}
              </button>
              <button className="btn btn-small btn-danger" onClick={() => deleteSaved(m.id)}>
                ×
              </button>
            </span>
          ))}
        </div>
      )}
    </div>
  );
}
