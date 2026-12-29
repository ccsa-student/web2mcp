import { spawn } from 'node:child_process';

export function openBrowserUrl(url: string): void {
  let command: string;
  let args: string[];
  const options: {
    detached: boolean;
    stdio: 'ignore';
    windowsHide?: boolean;
  } = {
    detached: true,
    stdio: 'ignore',
  };

  if (process.platform === 'win32') {
    command = 'cmd.exe';
    args = ['/c', 'start', '', url];
    options.windowsHide = true;
  } else if (process.platform === 'darwin') {
    command = 'open';
    args = [url];
  } else {
    command = 'xdg-open';
    args = [url];
  }

  const child = spawn(command, args, options);
  child.on('error', (err) => {
    console.error(`Could not open browser automatically: ${err.message}`);
  });
  child.unref();
}
