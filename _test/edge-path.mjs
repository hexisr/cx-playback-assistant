// 定位本机 Edge。优先用 EDGE_PATH 环境变量，其次查两个默认安装位置。
import fs from 'node:fs';

const candidates = [
  process.env.EDGE_PATH,
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
];

export const EDGE_PATH = candidates.find(p => p && fs.existsSync(p));

if (!EDGE_PATH) {
  console.error('找不到 Microsoft Edge，请设置 EDGE_PATH 指向 msedge.exe');
  process.exit(1);
}
