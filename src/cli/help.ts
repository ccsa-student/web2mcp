import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const COMMAND_ALIASES: Record<string, string> = {
  ls: 'list',
  run: 'invoke',
  'serve-mcp': 'mcp',
};

export interface CommandHelpEntry {
  usage: string;
  summary: string;
  options: string[];
  examples: string[];
}

const COMMAND_HELP: Record<string, CommandHelpEntry> = {
  serve: {
    usage: 'unlatch serve [options]',
    summary: 'Start the Studio UI, REST API, and Streamable HTTP MCP server.',
    options: [
      '--port <number>       HTTP port (default: 4321 or PORT)',
      '--host <address>      Bind address (default: 127.0.0.1 or HOST)',
      '--open                Open the Studio UI in your default browser on start',
      '--data-dir <path>     Data directory (default: OS user-data dir or UNLATCH_DATA_DIR)',
    ],
    examples: [
      'unlatch serve --open',
      'unlatch serve --port 8080 --data-dir ./my-data',
    ],
  },
  mcp: {
    usage: 'unlatch mcp <url-or-slug> [options]',
    summary: 'Serve a saved site or auto-discover a URL immediately over stdio MCP.',
    options: [
      '--slug <slug>         Override or select the saved site slug',
      '--name <name>         Custom display name when discovering a URL',
      '--headless            Force headless browser rendering during discovery',
      '--ai                  Use configured LLM for AI-assisted discovery',
      '--allow-localhost     Allow discovering localhost URLs',
      '--refresh             Read a saved site again, keep your settings and say what changed',
      '--print-config        Print MCP client JSON config instead of starting stdio',
      '--code-mode           Enable sandboxed MCP Code Mode (describe_tools + execute_code)',
      '--data-dir <path>     Data directory (default: OS user-data dir or UNLATCH_DATA_DIR)',
    ],
    examples: [
      'unlatch mcp https://books.toscrape.com/',
      'unlatch mcp books --code-mode',
      'unlatch mcp books --print-config',
    ],
  },
  install: {
    usage: 'unlatch install <slug> --client <name> [options]',
    summary: 'Add a saved site to Claude Desktop, Cursor, or Antigravity MCP config.',
    options: [
      '--client <name>       Target client: claude, cursor, or antigravity (required)',
      '--mode <mode>         Transport mode: stdio, http, or instant',
      '--code-mode           Enable MCP Code Mode in the installed config',
      '--dry-run             Preview changes without modifying the config file',
      '--config-path <path>  Override the client config file path',
      '--base-url <url>      Server base URL for http mode',
      '--data-dir <path>     Data directory (default: OS user-data dir or UNLATCH_DATA_DIR)',
    ],
    examples: [
      'unlatch install books --client claude --dry-run',
      'unlatch install books --client cursor --mode http --code-mode',
    ],
  },
  discover: {
    usage: 'unlatch discover <url> [options]',
    summary: 'Crawl a website and save its blueprint and discovered tools.',
    options: [
      '--name <name>         Custom display name for the site',
      '--slug <slug>         Custom slug for the saved blueprint',
      '--allow-localhost     Allow discovering localhost URLs',
      '--headless            Force headless browser rendering',
      '--ai                  Use configured LLM for AI-assisted discovery',
      '--data-dir <path>     Data directory (default: OS user-data dir or UNLATCH_DATA_DIR)',
    ],
    examples: [
      'unlatch discover https://books.toscrape.com/ --slug books',
      'unlatch discover http://127.0.0.1:4321/lab/spa --slug spa --allow-localhost --headless',
    ],
  },
  list: {
    usage: 'unlatch list [options]   (alias: ls)',
    summary: 'List all saved site blueprints in the current data directory.',
    options: [
      '--json                Output JSON array instead of tab-separated rows',
      '--data-dir <path>     Data directory (default: OS user-data dir or UNLATCH_DATA_DIR)',
    ],
    examples: [
      'unlatch list',
      'unlatch ls --json',
    ],
  },
  status: {
    usage: 'unlatch status [slug] [options]',
    summary: 'Show health, versions, tools, and session info for one site or all sites.',
    options: [
      '--json                Output JSON instead of formatted text',
      '--data-dir <path>     Data directory (default: OS user-data dir or UNLATCH_DATA_DIR)',
    ],
    examples: [
      'unlatch status',
      'unlatch status books --json',
    ],
  },
  login: {
    usage: 'unlatch login <url-or-slug> [options]',
    summary: 'Open a browser window to sign in and save encrypted cookies/storage locally.',
    options: [
      '--data-dir <path>     Data directory (default: OS user-data dir or UNLATCH_DATA_DIR)',
    ],
    examples: [
      'unlatch login my-site',
      'unlatch login https://example.com/login',
    ],
  },
  export: {
    usage: 'unlatch export <slug> [options]',
    summary: 'Export a saved site as a standalone portable Node.js MCP server folder.',
    options: [
      '--out <dir>           Output directory (default: ./unlatch-export-<slug>)',
      '--no-docker           Skip generating the Dockerfile',
      '--data-dir <path>     Data directory (default: OS user-data dir or UNLATCH_DATA_DIR)',
    ],
    examples: [
      'unlatch export books --out ./books-mcp',
      'unlatch export books --no-docker',
    ],
  },
  invoke: {
    usage: 'unlatch invoke <slug> <tool> [jsonParams] [options]   (alias: run)',
    summary: `Run a single tool directly and print the JSON result.

A tool that changes the site waits up to 45 seconds for your answer, which you give in Studio under Requests.
Studio (unlatch serve --open) or the desktop app must be running on the same data folder.
Exit codes: 0 accepted, 2 any other state (also still waiting), 1 error.
For a tool that only reads: 0 success, 2 failed run, 1 error.`,
    options: [
      '--no-heal             Disable automatic self-healing on drift (no effect for a tool that changes the site)',
      '--dry-run             Do not persist healed blueprint changes (refused for a tool that changes the site)',
      '--accept              Take what the tool returns now as right, so that a warning about it stops',
      '--at <YYYY-MM-DD>     Read the Internet Archive copy of the page nearest to this date; nothing is saved or repaired',
      '--data-dir <path>     Data directory (default: OS user-data dir or UNLATCH_DATA_DIR)',
    ],
    examples: [
      'unlatch invoke books list_items \'{"maxPages":2}\'',
      'unlatch invoke books list_items --at 2025-03-01',
      'unlatch run books list_items --no-heal --dry-run',
    ],
  },
  check: {
    usage: 'unlatch check <slug> [options]',
    summary: 'Run a health check (and healing if enabled) against a saved site.',
    options: [
      '--data-dir <path>     Data directory (default: OS user-data dir or UNLATCH_DATA_DIR)',
    ],
    examples: [
      'unlatch check books',
    ],
  },
  doctor: {
    usage: 'unlatch doctor [options]',
    summary: 'Check Node.js, Playwright/browser readiness, data store, and config health.',
    options: [
      '--port <number>       Port to inspect (default: 4321 or PORT)',
      '--json                Output JSON report',
      '--data-dir <path>     Data directory (default: OS user-data dir or UNLATCH_DATA_DIR)',
    ],
    examples: [
      'unlatch doctor',
      'unlatch doctor --json',
    ],
  },
};

export function resolveCommandAlias(command: string): string {
  return COMMAND_ALIASES[command] ?? command;
}

export function getCliVersion(): string {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(currentDir, '..', '..', 'package.json'),
    path.resolve(currentDir, '..', 'package.json'),
  ];
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(fs.readFileSync(candidate, 'utf8')) as { version?: unknown };
      if (typeof parsed.version === 'string' && parsed.version.trim().length > 0) {
        return parsed.version.trim();
      }
    } catch {
      continue;
    }
  }
  return '0.1.0';
}

export function printMainHelp(write: (text: string) => void = console.log): void {
  write(`unlatch v${getCliVersion()} — turn any website into a self-healing MCP server and REST API

Start & Connect:
  serve                         Start Studio UI, REST API, and Streamable HTTP MCP server
  mcp <url-or-slug>             Serve a saved site or discover a URL over stdio MCP
  install <slug> --client <c>   Add a site to Claude Desktop, Cursor, or Antigravity

Discover & Manage:
  discover <url>                Crawl a site and save its blueprint
  list (ls)                     List saved sites
  status [slug]                 Show health, versions, tools, and session info
  login <url-or-slug>           Save an encrypted browser session locally
  export <slug>                 Export a standalone portable MCP server folder

Test & Diagnostics:
  invoke <slug> <tool> (run)    Run a tool directly and print JSON output
  check <slug>                  Run a health check against a saved site
  doctor                        Check runtime, browser, data store, and config health

Global Options:
  --data-dir <path>             Override data directory (default: OS user-data dir or UNLATCH_DATA_DIR)
  -h, --help                    Show help
  -v, --version                 Show version

Aliases:
  ls -> list, run -> invoke, serve-mcp -> mcp

Run "unlatch <command> --help" for options and examples.`);
}

export function printCommandHelp(
  command: string,
  write: (text: string) => void = console.log,
): boolean {
  const canonical = resolveCommandAlias(command);
  const entry = COMMAND_HELP[canonical];
  if (!entry) {
    return false;
  }
  const lines = [
    entry.usage,
    '',
    entry.summary,
    '',
    'Options:',
    ...entry.options.map((opt) => `  ${opt}`),
    '',
    'Examples:',
    ...entry.examples.map((ex) => `  ${ex}`),
  ];
  write(lines.join('\n'));
  return true;
}

export function getFlagValue(args: string[], flag: string): string | undefined {
  const prefix = `${flag}=`;
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (token === flag) {
      return i + 1 < args.length ? args[i + 1] : undefined;
    }
    if (token.startsWith(prefix)) {
      return token.slice(prefix.length);
    }
  }
  return undefined;
}

export function hasFlag(args: string[], flag: string): boolean {
  return args.includes(flag);
}

export function getPositionalArgs(
  args: string[],
  valueFlags: ReadonlySet<string>,
): string[] {
  const positionals: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (token === '--') {
      positionals.push(...args.slice(i + 1));
      break;
    }
    if (token.startsWith('--')) {
      const eqIdx = token.indexOf('=');
      if (eqIdx === -1 && valueFlags.has(token) && i + 1 < args.length) {
        i += 1;
      }
      continue;
    }
    if (token === '-h' || token === '-v') {
      continue;
    }
    positionals.push(token);
  }
  return positionals;
}

export function extractCommandAndArgs(
  argv: string[],
  globalValueFlags: ReadonlySet<string>,
): { command: string | undefined; cmdArgs: string[] } {
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const eqIdx = token.indexOf('=');
      if (eqIdx === -1 && globalValueFlags.has(token) && i + 1 < argv.length) {
        i += 1;
      }
      continue;
    }
    if (token === '-h' || token === '-v') {
      continue;
    }
    const cmdArgs = [...argv.slice(0, i), ...argv.slice(i + 1)];
    return { command: token, cmdArgs };
  }
  return { command: undefined, cmdArgs: argv };
}
