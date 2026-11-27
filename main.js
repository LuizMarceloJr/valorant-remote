// Entry point of ValorantRemote.exe. Opened from Explorer, it starts a hidden copy of itself that lives
// in the system tray, waits until that copy is up, and closes its window. With --foreground (or when
// not attached to a console window, e.g. in tests) it runs the server directly, like `npm start`.
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

let isExe = false;
try { isExe = require('node:sea').isSea(); } catch {}
const args = process.argv.slice(2);
const launch = isExe && process.platform === 'win32' && process.stdout.isTTY &&
  !args.includes('--background') && !args.includes('--foreground') && !process.env.VALORANT_REMOTE_FOREGROUND;

if (!launch) {
  require('./server');
} else {
  process.stdout.write('\x1b]0;Valorant Remote\x07\n  O Valorant Remote está iniciando na bandeja do sistema...\n');
  // Opened by the player (shortcut, Explorer, the installer's last step): show the app window too.
  const child = spawn(process.execPath, ['--background', '--open', ...args], { detached: true, windowsHide: true, stdio: 'ignore' });
  child.unref();
  const dataDir = process.env.VALORANT_REMOTE_DATA || path.join(process.env.APPDATA || os.homedir(), 'ValorantRemote');
  const started = Date.now();
  // The tray copy records itself in instance.json once it is serving.
  const timer = setInterval(() => {
    let ok = false;
    try { ok = JSON.parse(fs.readFileSync(path.join(dataDir, 'instance.json'), 'utf8')).pid === child.pid; } catch {}
    if (ok) {
      process.stdout.write('  Rodando. Procure o ícone do Valorant Remote na bandeja do sistema.\n');
      clearInterval(timer);
      setTimeout(() => process.exit(0), 1200);
    } else if (Date.now() - started > 20000) {
      process.stdout.write('  Está demorando mais que o normal. Se nenhum ícone aparecer na bandeja, rode ValorantRemote.exe --foreground para ver o motivo.\n');
      clearInterval(timer);
      setTimeout(() => process.exit(1), 8000);
    }
  }, 300);
  child.on('exit', code => { if (code) { clearInterval(timer); setTimeout(() => process.exit(1), 300); } }); // it shows its own error box
}
