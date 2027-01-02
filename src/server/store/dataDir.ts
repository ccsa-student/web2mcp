import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FORMER_NAME } from '../../shared/formerName.js';

function folderIn(parent: string): string {
  const folder = path.join(parent, 'unlatch');
  const former = path.join(parent, FORMER_NAME);
  return !fs.existsSync(folder) && fs.existsSync(former) ? former : folder;
}

export function resolveDefaultDataDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  homeDir: string = os.homedir(),
): string {
  const fromEnv = env.UNLATCH_DATA_DIR?.trim();
  if (fromEnv && fromEnv.length > 0) {
    return path.resolve(fromEnv);
  }
  if (platform === 'win32') {
    const appData = env.APPDATA?.trim() || path.join(homeDir, 'AppData', 'Roaming');
    return folderIn(appData);
  }
  if (platform === 'darwin') {
    return folderIn(path.join(homeDir, 'Library', 'Application Support'));
  }
  const xdgDataHome = env.XDG_DATA_HOME?.trim() || path.join(homeDir, '.local', 'share');
  return folderIn(xdgDataHome);
}

export const getDefaultDataDir = resolveDefaultDataDir;
