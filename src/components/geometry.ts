import { DeviceConfig } from '../sim/types';

export const HOST_W = 96;
export const HOST_H = 58;
export const SW_W = 148;
export const SW_H = 78;
export const PORT_R = 6;

export interface Point {
  x: number;
  y: number;
}

/** 设备端口在画布坐标中的锚点位置 */
export function getPortPos(device: DeviceConfig, port: number): Point {
  if (device.kind === 'host') {
    return { x: device.x + HOST_W, y: device.y + HOST_H / 2 };
  }
  const slot = SW_W / (device.portCount + 1);
  return { x: device.x + slot * (port + 1), y: device.y + SW_H };
}

export function deviceCenter(d: DeviceConfig): Point {
  const w = d.kind === 'host' ? HOST_W : SW_W;
  const h = d.kind === 'host' ? HOST_H : SW_H;
  return { x: d.x + w / 2, y: d.y + h / 2 };
}

/** 在途帧沿链路的插值位置（0..1） */
export function packetProgress(sentAt: number, arriveAt: number, now: number): number {
  if (arriveAt <= sentAt) return 1;
  return Math.min(1, Math.max(0, (now - sentAt) / (arriveAt - sentAt)));
}

export function lerp(a: Point, b: Point, t: number): Point {
  return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
}

const FRAME_COLORS = ['#ff7849', '#38bdf8', '#a78bfa', '#34d399', '#f472b6', '#facc15', '#fb923c', '#22d3ee'];

export function frameColor(frameNo: number): string {
  return FRAME_COLORS[frameNo % FRAME_COLORS.length];
}
