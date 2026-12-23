#!/usr/bin/env node
import path from 'node:path';
import { parseArgs } from 'node:util';
import { connect, readConfig } from './lib/local.mjs';

const HELP = `Claude Team Create

  node team.mjs app                                                open the setup window
  node team.mjs host <project>  [--name claude-a] [--port 47800]   share a Godot project from this PC
  node team.mjs join <folder> <code> [--name claude-b]             join from another PC (an empty folder is fine)
  node team.mjs code <project>                                     show the join code again
  node team.mjs status <project>                                   show the team
  node team.mjs stop <project>                                     stop sharing on this PC`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { name: { type: 'string' }, port: { type: 'string' }, help: { type: 'boolean', short: 'h' }, 'no-window': { type: 'boolean' } },
});
const [cmd, ...rest] = positionals;

async function main() {
  if (values.help || !cmd) return console.log(HELP);
  if (cmd === 'hook') return (await import('./lib/hook.mjs')).hook(rest[0], path.resolve(rest[1]));
  if (cmd === 'app') {
    const url = await (await import('./lib/app.mjs')).app({ window: !values['no-window'] });
    return values['no-window'] ? console.log(url) : undefined;
  }
  if (!rest[0]) throw new Error(`which project folder?\n\n${HELP}`);
  const root = path.resolve(rest[0]);

  switch (cmd) {
    case 'mcp': return (await import('./lib/mcp.mjs')).serve(root);

    case 'daemon': {
      const { Daemon } = await import('./lib/daemon.mjs');
      const d = new Daemon(root, readConfig(root));
      return d.start().catch((e) => {
        if (e.code === 'EADDRINUSE' && String(e.address).includes('claude-team-')) process.exit(0); // already running
        console.error(e);
        process.exit(1);
      });
    }

    case 'host':
    case 'join': {
      const port = values.port === undefined ? undefined : Number(values.port);
      if (port !== undefined && !(Number.isInteger(port) && port > 0 && port < 65536)) throw new Error('--port must be a number from 1 to 65535');
      if (cmd === 'join' && !rest[1]) throw new Error('the join code from the host PC is missing');
      const { begin, encodeCode } = await import('./lib/setup.mjs');
      const config = await begin(root, { role: cmd, code: rest[1], name: values.name, port });
      console.log(`${config.name} is connected. Project: ${root}`);
      if (cmd === 'host') console.log(`\nJoin code (treat it like a password, it gives full access to this project):\n\n${encodeCode(config, root)}\n`);
      console.log('Start Claude Code in this project folder. If a session is already open there, restart it.');
      return;
    }

    case 'code': return console.log((await import('./lib/setup.mjs')).encodeCode(readConfig(root), root));

    case 'status':
    case 'stop': {
      const peer = await connect(root).catch(() => { throw new Error('not running for this project'); });
      if (cmd === 'stop') await peer.call('shutdown');
      console.log(cmd === 'stop' ? 'Stopped.' : (await peer.call('team_status')).text);
      return peer.close();
    }

    default: throw new Error(`unknown command "${cmd}"\n\n${HELP}`);
  }
}

main().catch((e) => { console.error(e.message); process.exitCode = 1; });
