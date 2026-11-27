// The console window: a QR code to scan, plus live Valorant / phone status.
// Only used when running in a real terminal; otherwise the server just prints log lines.
'use strict';
const QRCode = require('qrcode');

const ESC = '\x1b[';
const c = {
  reset: ESC + '0m', bold: ESC + '1m', dim: ESC + '2m',
  green: ESC + '92m', red: ESC + '91m', yellow: ESC + '93m', gold: ESC + '33m', cyan: ESC + '96m',
};
const PHASES = {
  Lobby: 'No lobby', Matchmaking: 'Na fila', MatchFound: 'Partida encontrada!',
  Pregame: 'Seleção de agentes', InGame: 'Em partida', Range: 'Campo de treinamento', Loading: 'Cliente carregando…',
};

// A QR code drawn with half-block characters (two rows per text line), black on white.
function qrLines(text) {
  const { size, data } = QRCode.create(text, { errorCorrectionLevel: 'L' }).modules;
  const margin = 2;
  const dark = (x, y) => x >= 0 && y >= 0 && x < size && y < size && data[y * size + x];
  const lines = [];
  for (let y = -margin; y < size + margin; y += 2) {
    let line = '';
    for (let x = -margin; x < size + margin; x++) {
      const top = dark(x, y), bottom = dark(x, y + 1);
      line += top && bottom ? '█' : top ? '▀' : bottom ? '▄' : ' ';
    }
    lines.push(ESC + '30;107m' + line + c.reset);
  }
  return lines;
}

const visibleLength = s => s.replace(/\x1b\[[0-9;]*m/g, '').length;

function createConsoleUI() {
  if (!process.stdout.isTTY) return null;
  const recent = [];
  let info = null, last = '', qrCache = { url: null, lines: [] };

  const origLog = console.log.bind(console);
  console.log = (...args) => {
    const time = new Date().toTimeString().slice(0, 5);
    recent.push(`${c.dim}${time}${c.reset} ${args.join(' ')}`);
    if (recent.length > 6) recent.shift();
    draw();
  };
  process.stdout.write(ESC + '?25l' + '\x1b]0;Valorant Remote\x07'); // hide cursor, set window title
  process.on('exit', () => process.stdout.write(ESC + '?25h' + c.reset));
  process.stdout.on('resize', () => { last = ''; draw(); });

  function statusLines() {
    const { urls, key, game, phone, version, update = {} } = info;
    const dot = (ok, warn) => ok ? `${c.green}●${c.reset}` : warn ? `${c.yellow}●${c.reset}` : `${c.red}●${c.reset}`;
    const updateText = {
      checking: 'procurando atualizações…',
      latest: 'atualizado',
      available: `${c.yellow}versão ${update.version} disponível no GitHub${c.reset}`,
      downloading: `${c.yellow}baixando atualização ${update.version}…${c.reset}`,
      ready: `${c.yellow}a atualização ${update.version} instala quando você não estiver na fila nem na seleção${c.reset}`,
      installing: `${c.yellow}iniciando ${update.version}…${c.reset}`,
      failed: 'falha ao procurar atualização — tenta de novo depois',
      off: 'atualizações desligadas',
    }[update.status] || '';
    const lines = [
      `${c.bold}${c.red}VALORANT REMOTE${c.reset} ${c.dim}v${version}${updateText ? ` · ${updateText}` : ''}${c.reset}`,
      '',
      `Valorant ${dot(game.connected)} ${game.connected
        ? `${c.bold}Conectado${c.reset}${game.player ? ` · ${game.player}` : ''}`
        : `${c.bold}Não encontrado${c.reset} ${c.dim}— abra o Valorant${c.reset}`}`,
      game.connected ? `         ${c.dim}${PHASES[game.phase] || game.phase || ''}${c.reset}` : '',
      `Celular  ${dot(phone.connected, phone.ever)} ${phone.connected
        ? `${c.bold}Conectado${c.reset} ${c.dim}(${phone.ip})${c.reset}`
        : phone.ever ? `${c.bold}Desconectado${c.reset} ${c.dim}— celular em repouso?${c.reset}` : `${c.bold}Aguardando${c.reset} ${c.dim}— escaneie o QR code${c.reset}`}`,
      '',
      `${c.dim}Escaneie com a câmera do celular (mesmo Wi-Fi) ou abra:${c.reset}`,
      ...(urls.length ? urls.map(u => `  ${c.cyan}${u}${c.reset}`) : [`  ${c.red}Nenhuma rede encontrada — conecte este PC ao Wi-Fi/cabo${c.reset}`]),
      `${c.dim}Código de pareamento:${c.reset} ${c.bold}${key}${c.reset}`,
    ];
    if (recent.length) lines.push('', `${c.dim}Recentes:${c.reset}`, ...recent);
    lines.push('', `${c.dim}Deixe esta janela aberta enquanto joga. Feche para parar.${c.reset}`);
    return lines;
  }

  function draw() {
    if (!info) return;
    const url = info.urls[0];
    if (url && qrCache.url !== url) qrCache = { url, lines: qrLines(url) };
    const qr = qrCache.lines;
    const status = statusLines();
    const qrWidth = qr.length ? visibleLength(qr[0]) : 0;
    const cols = process.stdout.columns || 80;
    let out;
    if (qr.length && cols >= qrWidth + 4 + 56) {
      // QR on the left, status on the right
      const rows = Math.max(qr.length, status.length);
      out = [];
      for (let i = 0; i < rows; i++) {
        const left = qr[i] || ' '.repeat(qrWidth);
        out.push('  ' + left + '   ' + (status[i] || ''));
      }
    } else {
      out = [...qr.map(l => '  ' + l), '', ...status.map(l => '  ' + l)];
    }
    const frame = '\n' + out.join('\n') + '\n';
    if (frame === last) return;
    last = frame;
    process.stdout.write(ESC + '2J' + ESC + '3J' + ESC + 'H' + frame);
  }

  return {
    update(next) { info = next; draw(); },
    error(msg) { origLog(msg); },
  };
}

module.exports = { createConsoleUI, qrLines };
