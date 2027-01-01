import { NPM_PACKAGE_NAME, NPM_PACKAGE_PUBLISHED } from './npmPackage.js';

export function npxCommand(cliArgs: string[]): { command: string; args: string[] } | undefined {
  return NPM_PACKAGE_PUBLISHED ? { command: 'npx', args: ['-y', NPM_PACKAGE_NAME, ...cliArgs] } : undefined;
}

export function commandLine({ command, args }: { command: string; args: string[] }): string {
  return [command, ...args].map((part) => (/^[\w@%+=:,./\\-]+$/.test(part) ? part : `"${part}"`)).join(' ');
}
