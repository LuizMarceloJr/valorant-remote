// Builds dist/ValorantRemote.exe — one file with Node.js, the server and the phone app inside.
// Usage: npm install && npm run build
'use strict';
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const esbuild = require('esbuild');
const { inject } = require('postject');
const rcedit = require('rcedit');

const root = __dirname;
const dist = path.join(root, 'dist');
const exe = path.join(dist, 'ValorantRemote.exe');
const { version } = require('./package.json');
const ASSETS = ['index.html', 'pair.html', 'manifest.webmanifest', 'icon.svg', 'icon-192.png', 'icon-512.png', 'apple-touch-icon.png',
  ...fs.readdirSync(path.join(__dirname, 'public', 'fonts')).filter(f => f.endsWith('.woff2')).map(f => `fonts/${f}`)];

(async () => {
  if (process.platform !== 'win32') throw new Error('Build on Windows to get a Windows .exe');
  fs.rmSync(dist, { recursive: true, force: true });
  fs.mkdirSync(dist);

  // 1. Bundle the server and its one dependency (qrcode) into a single script.
  esbuild.buildSync({
    entryPoints: [path.join(root, 'main.js')], // main.js starts the tray copy, then server.js
    bundle: true, platform: 'node', target: 'node22', format: 'cjs',
    outfile: path.join(dist, 'bundle.js'),
    logLevel: 'warning',
  });

  // 2. Turn it into a Node single-executable blob, with the phone app files as assets.
  const seaConfig = {
    main: path.join(dist, 'bundle.js'),
    output: path.join(dist, 'sea-prep.blob'),
    disableExperimentalSEAWarning: true,
    useCodeCache: false,
    assets: { ...Object.fromEntries(ASSETS.map(f => [f, path.join(root, 'public', f)])), 'icon.ico': path.join(root, 'assets', 'icon.ico') },
  };
  fs.writeFileSync(path.join(dist, 'sea-config.json'), JSON.stringify(seaConfig, null, 2));
  execFileSync(process.execPath, ['--experimental-sea-config', path.join(dist, 'sea-config.json')], { stdio: 'inherit' });

  // 3. Copy node.exe, give it our icon and name (before injecting, which must come last), then inject the blob.
  fs.copyFileSync(process.execPath, exe);
  await rcedit(exe, {
    icon: path.join(root, 'assets', 'icon.ico'),
    'file-version': version,
    'product-version': version,
    'version-string': {
      ProductName: 'Valorant Remote',
      FileDescription: 'Valorant Remote',
      InternalName: 'ValorantRemote',
      OriginalFilename: 'ValorantRemote.exe',
      CompanyName: 'Valorant Remote',
      LegalCopyright: 'MIT License',
    },
  });
  await inject(exe, 'NODE_SEA_BLOB', fs.readFileSync(seaConfig.output), {
    sentinelFuse: 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2',
  });

  for (const f of ['bundle.js', 'sea-prep.blob', 'sea-config.json']) fs.rmSync(path.join(dist, f));
  const mb = (fs.statSync(exe).size / 1048576).toFixed(0);
  console.log(`\nBuilt ${path.relative(root, exe)} (${mb} MB, Node ${process.version})`);

  // 4. With --installer: wrap the exe in dist/ValorantRemote-Setup.exe (Inno Setup), the file people
  //    download from the site. It installs per user, so it never asks for an administrator.
  if (!process.argv.includes('--installer')) return;
  const iscc = [process.env.LOCALAPPDATA, process.env['ProgramFiles(x86)'], process.env.ProgramFiles].filter(Boolean)
    .map(dir => path.join(dir, dir === process.env.LOCALAPPDATA ? 'Programs' : '', 'Inno Setup 6', 'ISCC.exe')).find(f => fs.existsSync(f));
  if (!iscc) throw new Error('Inno Setup não encontrado: winget install JRSoftware.InnoSetup');
  execFileSync(iscc, ['/Q', `/DAppVersion=${version}`, path.join(root, 'installer', 'ValorantRemote.iss')], { stdio: 'inherit' });
  console.log(`Built dist/ValorantRemote-Setup.exe (${(fs.statSync(path.join(dist, 'ValorantRemote-Setup.exe')).size / 1048576).toFixed(0)} MB)`);
})().catch(e => { console.error(e); process.exit(1); });
