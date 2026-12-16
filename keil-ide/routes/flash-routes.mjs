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
import { runBuildFlashPipeline } from '../../keil-pipeline.mjs';
import { analyzeProjectMemory } from '../../keil-memory-map.mjs';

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
      return true;
    } finally {
      if (getActiveFlash() === task) setActiveFlash(null);
      if (!res.writableEnded) res.end();
    }
  }

  /* ---------- Universal MCU Flasher bridge (STC/STM32/ESP/WCH/AVR) ---------- */
  if (url.pathname === '/api/universal-flash/status') {
    const requestedDir = String(url.searchParams.get('dir') ?? '').trim();
    const overrideDir = requestedDir || (settings.flash?.universalDir ?? '');
    const [bridge, ports, probes] = await Promise.all([
      discoverUniversalFlasher(run, overrideDir),
      listSerialPorts(run),
      listUniversalProbes(run, overrideDir),
    ]);
    sendJson(res, 200, {
      ...bridge,
      configuredDir: settings.flash?.universalDir ?? '',
      ports,
      probes,
      busy: Boolean(getActiveFlash()),
    });
    return true;
  }

  if (url.pathname === '/api/universal-flash/open-gui') {
    try {
      const result = launchUniversalFlasherGui(settings.flash?.universalDir ?? '');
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

    const optNum = (v) => {
      if (v === undefined || v === null || v === '') return undefined;
      const n = Number(v);
      return Number.isFinite(n) ? n : undefined;
    };

    const task = startUniversalFlash({
      overrideDir: settings.flash?.universalDir ?? '',
      mode,
      filePath,
      port: body.port ? String(body.port).trim() : '',
      baud: optNum(body.baud),
      target: body.target ? String(body.target).trim() : undefined,
      address: body.address ? String(body.address).trim() : undefined,
      transport: body.transport ? String(body.transport).trim() : undefined,
      programmer: body.programmer ? String(body.programmer).trim() : undefined,
      handshake: optNum(body.handshake),
      trim: optNum(body.trim),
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
      return true;
    } finally {
      if (getActiveFlash() === task) setActiveFlash(null);
      if (!res.writableEnded) res.end();
    }
  }

  if (url.pathname === '/api/pipeline/run') {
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
    const optNum = (v) => {
      if (v === undefined || v === null || v === '') return undefined;
      const n = Number(v);
      return Number.isFinite(n) ? n : undefined;
    };
    const pipelineParams = {
      project: body.project || settings.project || '',
      filePath: body.filePath ? String(body.filePath).trim() : '',
      mode,
      port: body.port ? String(body.port).trim() : '',
      baud: optNum(body.baud),
      target: body.target ? String(body.target).trim() : undefined,
      address: body.address ? String(body.address).trim() : undefined,
      transport: body.transport ? String(body.transport).trim() : undefined,
      programmer: body.programmer ? String(body.programmer).trim() : undefined,
      handshake: optNum(body.handshake),
      trim: optNum(body.trim),
      eepromFile: body.eepromFile ? String(body.eepromFile).trim() : undefined,
      probeId: body.probeId ? String(body.probeId).trim() : undefined,
      overrideDir: body.overrideDir ? String(body.overrideDir).trim() : (settings.flash?.universalDir ?? ''),
      dryRun: body.dryRun !== false,
      skipBuild: Boolean(body.skipBuild),
      run,
    };
    const accept = String(req.headers?.accept ?? '').toLowerCase();
    if (accept.includes('text/event-stream')) {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      let clientGone = false;
      res.on('close', () => {
        if (res.writableEnded) return;
        clientGone = true;
      });
      const frame = (payload) => {
        if (!clientGone && !res.writableEnded && !res.destroyed) {
          res.write(`data: ${JSON.stringify(payload)}\n\n`);
        }
      };
      try {
        const result = await runBuildFlashPipeline({
          ...pipelineParams,
          send: (event) => frame(event),
        });
        frame({ type: 'done', result });
      } catch (err) {
        frame({ type: 'done', result: { ok: false, error: err?.message || String(err) } });
      } finally {
        if (!res.writableEnded) res.end();
      }
      return true;
    }
    const result = await runBuildFlashPipeline(pipelineParams);
    sendJson(res, result.ok ? 200 : 400, result);
    return true;
  }

  if (url.pathname === '/api/project/memory') {
    const project = url.searchParams.get('project') || settings.project || '';
    if (!project) {
      sendJson(res, 400, { error: 'no project selected' });
      return true;
    }
    try {
      const result = await analyzeProjectMemory(project);
      sendJson(res, result.ok ? 200 : 404, result);
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message });
    }
    return true;
  }

  return false;
}
