import { useState } from 'react';
import type { ProjectController } from '../core/controller';
import { rgbToCss } from '../core/coords';
import type { ToolId } from '../core/types';

export interface ToolDef {
  id: ToolId;
  label: string;
  shortcut: string;
  group: 'view' | 'cell' | 'box' | 'sphere';
  icon: string;
}

export const TOOL_DEFS: ToolDef[] = [
  { id: 'view', label: '旋转视角', shortcut: 'V', group: 'view', icon: 'orbit' },
  { id: 'addCell', label: '点面增格', shortcut: '1', group: 'cell', icon: 'add' },
  { id: 'deleteCell', label: '点格删除', shortcut: '2', group: 'cell', icon: 'delete' },
  { id: 'paintCell', label: '材料涂色', shortcut: '3', group: 'cell', icon: 'paint' },
  { id: 'boxFill', label: '拖框填充', shortcut: '4', group: 'box', icon: 'box-fill' },
  { id: 'boxErase', label: '挖盒', shortcut: '5', group: 'box', icon: 'box-erase' },
  { id: 'spherePaint', label: '球形笔刷', shortcut: '6', group: 'sphere', icon: 'sphere' },
  { id: 'sphereErase', label: '球形擦除', shortcut: '7', group: 'sphere', icon: 'sphere-erase' },
];

function ToolIcon({ name }: { name: string }) {
  const common = {
    width: 20,
    height: 20,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.8,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
  };
  switch (name) {
    case 'orbit':
      return (
        <svg {...common}>
          <circle cx="12" cy="12" r="3.2" />
          <path d="M20 12a8 8 0 0 0-14.9-4M4 12a8 8 0 0 0 14.9 4" />
          <path d="M19 3v5h-5M5 21v-5h5" />
        </svg>
      );
    case 'add':
      return (
        <svg {...common}>
          <path d="M12 3 21 8v8l-9 5-9-5V8l9-5Z" />
          <path d="M12 11v6M9 14h6" />
        </svg>
      );
    case 'delete':
      return (
        <svg {...common}>
          <path d="M12 3 21 8v8l-9 5-9-5V8l9-5Z" />
          <path d="M9.5 9.5l5 5M14.5 9.5l-5 5" />
        </svg>
      );
    case 'paint':
      return (
        <svg {...common}>
          <path d="M15.5 3.5 20.5 8.5 9 20H4v-5L15.5 3.5Z" />
          <path d="M13.5 5.5l5 5" />
        </svg>
      );
    case 'box-fill':
      return (
        <svg {...common}>
          <rect x="3.5" y="3.5" width="17" height="17" rx="1.5" />
          <path d="M3.5 9.5h17M9.5 9.5v11" />
          <path d="M13 13.5h4M13 16.5h4" />
        </svg>
      );
    case 'box-erase':
      return (
        <svg {...common}>
          <rect x="3.5" y="3.5" width="17" height="17" rx="1.5" />
          <path d="M8 8l8 8M16 8l-8 8" />
        </svg>
      );
    case 'sphere':
      return (
        <svg {...common}>
          <circle cx="12" cy="12" r="8.5" />
          <ellipse cx="12" cy="12" rx="8.5" ry="3.4" />
          <path d="M12 3.5c-2.6 2.4-2.6 14.6 0 17M12 3.5c2.6 2.4 2.6 14.6 0 17" />
        </svg>
      );
    case 'sphere-erase':
      return (
        <svg {...common} strokeDasharray="3 2.4">
          <circle cx="12" cy="12" r="8.5" />
          <path d="M8.5 12h7" />
        </svg>
      );
    default:
      return null;
  }
}

interface ToolbarProps {
  controller: ProjectController;
  tool: ToolId;
  onToolChange: (t: ToolId) => void;
  sphereRadius: number;
  onSphereRadiusChange: (r: number) => void;
}

export function Toolbar({ controller, tool, onToolChange, sphereRadius, onSphereRadiusChange }: ToolbarProps) {
  return (
    <aside className="left-panel">
      <div className="panel-section">
        <div className="panel-title">工具</div>
        <div className="tool-grid">
          {TOOL_DEFS.map((t) => (
            <button
              key={t.id}
              className={tool === t.id ? 'tool-btn active' : 'tool-btn'}
              onClick={() => onToolChange(t.id)}
              title={`${t.label} (快捷键 ${t.shortcut})`}
            >
              <ToolIcon name={t.icon} />
              <span className="tool-label">{t.label}</span>
              <kbd className="tool-kbd">{t.shortcut}</kbd>
            </button>
          ))}
        </div>
      </div>

      <div className="panel-section">
        <div className="panel-title">
          球形笔刷半径 <span className="param-value">{sphereRadius} 格</span>
        </div>
        <input
          type="range"
          min={1}
          max={12}
          step={1}
          value={sphereRadius}
          onChange={(e) => onSphereRadiusChange(Number(e.target.value))}
          className="radius-slider"
        />
        <div className="radius-hint">纳入条件：格心到中心距离 ≤ {sphereRadius}（整数格坐标）</div>
      </div>

      <MaterialPalette controller={controller} />
    </aside>
  );
}

function MaterialPalette({ controller }: { controller: ProjectController }) {
  const [name, setName] = useState('');
  const [color, setColor] = useState('#7dd3fc');
  const activeId = controller.activeMaterialId;

  return (
    <div className="panel-section material-section">
      <div className="panel-title">材料表（不透明 RGB）</div>
      <div className="material-grid">
        {controller.doc.materials.map((m) => (
          <button
            key={m.id}
            className={activeId === m.id ? 'material-swatch active' : 'material-swatch'}
            onClick={() => controller.setActiveMaterial(m.id)}
            title={`#${m.id} ${m.name} rgb(${m.rgb.join(',')})`}
          >
            <span className="swatch-color" style={{ background: rgbToCss(m.rgb) }} />
            <span className="swatch-name">{m.name}</span>
            <span className="swatch-id">#{m.id}</span>
          </button>
        ))}
      </div>
      <div className="add-material">
        <input
          type="color"
          value={color}
          onChange={(e) => setColor(e.target.value)}
          title="自定义颜色"
          className="color-input"
        />
        <input
          type="text"
          value={name}
          placeholder="新材料名称"
          maxLength={20}
          onChange={(e) => setName(e.target.value)}
          className="material-name-input"
        />
        <button
          className="mini-btn primary"
          onClick={() => {
            const rgb = [
              parseInt(color.slice(1, 3), 16),
              parseInt(color.slice(3, 5), 16),
              parseInt(color.slice(5, 7), 16),
            ] as [number, number, number];
            controller.addMaterial(name || `材料 ${controller.doc.materials.length + 1}`, rgb);
            setName('');
          }}
        >
          添加
        </button>
      </div>
      <div className="material-hint">当前选材用于增格 / 填充 / 球笔；涂色工具可更换已有格材料。</div>
    </div>
  );
}
