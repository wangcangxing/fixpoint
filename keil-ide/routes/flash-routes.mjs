/**
 * STC ISP & Universal MCU Flasher HTTP/SSE routes extracted from `server.mjs`.
 * Keeps `server.mjs` lean while preserving identical security, SSE, and single-flash lock semantics.
 */
import { STCGAL_BAUDS, STCGAL_PROTOCOLS, discoverStcgal, listSerialPorts, startStcgalFlash } from '../../keil-flash.mjs';
import {
  discoverUniversalFlasher,
  launchUniversalFlasherGui,
  listUniversalProbes,
  startUniversalFlash,
} from '../../keil-universal-flasher.mjs';

export async function handleFlashRoute({
  req,
  res,
  url,
  settings,
  saveSettings,
  run,
  readBody,
  sendJson,
  readProjectInfo,
  statOrNull,
  getActiveFlash,
  setActiveFlash,
}) {
  /* ---------- STC ISP flashing (legacy /api/flash/*) ---------- */
  if (url.pathname === '/api/flash/status') {
    const probe = await discoverStcgal(run, settings.flash?.python ?? '');
    const ports = await listSerialPorts(run);
    sendJson(res, 200, {
      ...probe,
      ports,
      busy: Boolean(getActiveFlash()),
      flash: settings.flash ?? {},
      protocols: STCGAL_PROTOCOLS,
      bauds: STCGAL_BAUDS,
    });
    return true;
  }

  if (url.pathname === '/api/flash/cancel') {
    const active = getActiveFlash();
    const had = Boolean(active);
    if (active) active.cancel();
    sendJson(res, 200, { cancelled: had });
    return true;
  }

  if (url.pathname === '/api/flash/start') {
    if (getActiveFlash()) {
      sendJson(res, 409, { error: '已有烧录任务在运行' });
      return true;
    }
    const body = await readBody(req);
    const project = body.project || settings.project;
    const cfg = settings.flash ?? {};
    let filePath = typeof body.filePath === 'string' ? body.filePath.trim() : '';
    if (!filePath) {
      const info = project ? await readProjectInfo(project).catch(() => undefined) : undefined;
      if (!info?.hexPath || !info.createHexFile) {
        sendJson(res, 400, {
          error: '当前工程没有生成 hex：请在 Keil 工程选项里勾选 Create Hex File 并重新编译，或直接指定固件文件',
        });
        return true;
      }
      if (!(await statOrNull(info.hexPath))) {
        sendJson(res, 400, { error: `找不到 hex 文件：${info.hexPath}（请先编译，或勾选 Create Hex File）` });
        return true;
      }
      filePath = info.hexPath;
    }
    const port = String(body.port || cfg.port || '').trim();
    if (!port) {
      sendJson(res, 400, { error: '未选择串口（COM口）' });
      return true;
    }
    const probe = await discoverStcgal(run, cfg.python ?? '');
    if (!probe.python) {
      sendJson(res, 400, { error: probe.error || '找不到可用的 Python / stcgal' });
      return true;
    }

    const baud = Number(body.baud ?? cfg.baud ?? 115200) || 115200;
    const protocol = String(body.protocol || cfg.protocol || 'auto');
    const autoreset = body.autoreset === undefined ? cfg.autoreset === true : body.autoreset === true;
    await saveSettings({ flash: { port, baud, protocol, autoreset } }).catch(() => undefined);

    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    });
    let clientGone = false;
    res.on('close', () => {
      if (res.writableEnded) return;
      clientGone = true;
      const active = getActiveFlash();
      if (active) active.cancel();
    });
    const frame = (payload) => {
      if (!clientGone && !res.writableEnded) res.write(`data: ${JSON.stringify(payload)}\n\n`);
    };
    const task = startStcgalFlash({
      python: probe.python,
      port,
      filePath,
      baud,
      protocol,
      autoreset,
      send(event) {
        if (event.kind === 'status') frame({ status: event.status });
        else if (event.kind === 'progress') frame({ progress: { percent: event.percent, detail: event.detail } });
        else if (event.kind === 'log') frame({ log: event.text });
      },
    });
    setActiveFlash(task);
    try {
      const outcome = await task.done;
      frame({ done: outcome });
      res.end();
      return true;
    } finally {
      if (getActiveFlash() === task) setActiveFlash(null);
    }
  }

  /* ---------- Universal MCU Flasher bridge (STC/STM32/ESP/WCH/AVR) ---------- */
  if (url.pathname === '/api/universal-flash/status') {
    const [bridge, ports, probes] = await Promise.all([
      discoverUniversalFlasher(run),
      listSerialPorts(run),
      listUniversalProbes(run),
    ]);
    sendJson(res, 200, {
      ...bridge,
      ports,
      probes,
      busy: Boolean(getActiveFlash()),
    });
    return true;
  }

  if (url.pathname === '/api/universal-flash/open-gui') {
    try {
      const result = launchUniversalFlasherGui();
      sendJson(res, 200, result);
    } catch (err) {
      sendJson(res, 404, { ok: false, error: err.message });
    }
    return true;
  }

  if (url.pathname === '/api/universal-flash/cancel') {
    const active = getActiveFlash();
    const had = Boolean(active);
    if (active) active.cancel();
    sendJson(res, 200, { ok: true, cancelled: had });
    return true;
  }

  if (url.pathname === '/api/universal-flash/start') {
    if (getActiveFlash()) {
      sendJson(res, 409, { error: '已有烧录任务在运行' });
      return true;
    }
    const body = await readBody(req);
    const mode = String(body.mode ?? '').trim();
    if (!mode) {
      sendJson(res, 400, { error: '缺少 mode 参数' });
      return true;
    }

    const project = body.project || settings.project || '';
    const info = project ? await readProjectInfo(project).catch(() => undefined) : undefined;
    const filePath = String(body.filePath ?? '').trim() || (info?.hexPath ?? '');
    if (!filePath) {
      sendJson(res, 400, { error: '缺少固件路径（当前工程也还没有生成 hex）' });
      return true;
    }

    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    });
    let clientGone = false;
    res.on('close', () => {
      if (res.writableEnded) return;
      clientGone = true;
      const active = getActiveFlash();
      if (active) active.cancel();
    });
    const frame = (payload) => {
      if (!clientGone && !res.writableEnded) res.write(`data: ${JSON.stringify(payload)}\n\n`);
    };

    const task = startUniversalFlash({
      mode,
      filePath,
      port: body.port ? String(body.port).trim() : '',
      baud: body.baud ? Number(body.baud) : undefined,
      target: body.target ? String(body.target).trim() : undefined,
      address: body.address ? String(body.address).trim() : undefined,
      transport: body.transport ? String(body.transport).trim() : undefined,
      programmer: body.programmer ? String(body.programmer).trim() : undefined,
      handshake: body.handshake ? Number(body.handshake) : undefined,
      trim: body.trim ? Number(body.trim) : undefined,
      eepromFile: body.eepromFile ? String(body.eepromFile).trim() : undefined,
      probeId: body.probeId ? String(body.probeId).trim() : undefined,
      dryRun: Boolean(body.dryRun),
      send(event) {
        if (event.kind === 'progress') frame({ progress: { percent: event.percent, detail: event.detail } });
        else if (event.kind === 'log') frame({ log: event.text });
      },
    });
    setActiveFlash(task);
    try {
      const outcome = await task.done;
      frame({ done: { ...outcome, success: Boolean(outcome.ok ?? outcome.success) } });
      res.end();
      return true;
    } finally {
      if (getActiveFlash() === task) setActiveFlash(null);
    }
  }

  return false;
}
