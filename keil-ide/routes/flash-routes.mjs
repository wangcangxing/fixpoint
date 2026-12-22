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
import { captureSerialWindow } from '../../keil-serial-capture.mjs';
import { analyzeProjectMemory } from '../../keil-memory-map.mjs';

const SERIAL_LOCK_ERROR = '串口监控正在占用 COM 口，请先关闭串口监控后再烧录';

function isSerialMonitorBlocking(serialMonitor, targetPort) {
  const snap = serialMonitor?.getSnapshot?.();
  if (!snap?.connected) return false;
  const requested = String(targetPort ?? '').trim().toUpperCase();
  const activePort = String(snap.port ?? '').trim().toUpperCase();
  if (!requested || !activePort) return true;
  return requested === activePort;
}

function modeUsesSerial(mode, transport) {
  const cleanMode = String(mode ?? '').trim().toLowerCase();
  if (cleanMode === 'stm32-swd') return false;
  if (cleanMode === 'wch') return String(transport ?? 'usb').trim().toLowerCase() === 'serial';
  return true;
}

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
  serialMonitor,
  pipelineHistory,
}) {
  /* ---------- pipeline run history (read-only) ---------- */
  if (url.pathname === '/api/pipeline/runs' && req.method === 'GET') {
    if (!pipelineHistory || typeof pipelineHistory.listRuns !== 'function') {
      sendJson(res, 503, { ok: false, error: '流水线历史服务不可用' });
      return true;
    }
    const rawLimit = Number(url.searchParams.get('limit') ?? 20);
    const limit = Number.isFinite(rawLimit) ? rawLimit : 20;
    try {
      const runs = await pipelineHistory.listRuns({ limit });
      sendJson(res, 200, { ok: true, count: runs.length, runs });
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err?.message || String(err) });
    }
    return true;
  }

  if (url.pathname.startsWith('/api/pipeline/runs/') && req.method === 'GET') {
    let id = '';
    try {
      id = decodeURIComponent(url.pathname.slice('/api/pipeline/runs/'.length));
    } catch {
      id = '';
    }
    const run = pipelineHistory?.getRun && id ? await pipelineHistory.getRun(id).catch(() => null) : null;
    if (!run) {
      sendJson(res, 404, { ok: false, error: '未找到运行记录' });
      return true;
    }
    sendJson(res, 200, { ok: true, run });
    return true;
  }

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
    const requestedPort = String(body.port || cfg.port || '').trim();
    if (isSerialMonitorBlocking(serialMonitor, requestedPort)) {
      sendJson(res, 409, { error: SERIAL_LOCK_ERROR });
      return true;
    }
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
    if (!body.dryRun && modeUsesSerial(mode, body.transport) && isSerialMonitorBlocking(serialMonitor, body.port)) {
      sendJson(res, 409, { error: SERIAL_LOCK_ERROR });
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
      verify: body.verify === undefined ? undefined : Boolean(body.verify),
      serialCapture: body.serialCapture === undefined ? undefined : Boolean(body.serialCapture),
      serialPort: body.serialPort ? String(body.serialPort).trim() : '',
      serialBaud: optNum(body.serialBaud),
      serialDurationMs: optNum(body.serialDurationMs) ?? 1500,
      serialMaxLines: optNum(body.serialMaxLines) ?? 200,
      serialCaptureRunner: serialMonitor
        ? (opts) => captureSerialWindow({ monitor: serialMonitor, ...opts })
        : undefined,
      proteus: body.proteus ? String(body.proteus).trim() : '',
      proteusSeconds: optNum(body.proteusSeconds) ?? 3,
      proteusLog: body.proteusLog === undefined ? true : Boolean(body.proteusLog),
      proteusNetlist: body.proteusNetlist ? String(body.proteusNetlist).trim() : '',
      proteusScreenshot: body.proteusScreenshot ? String(body.proteusScreenshot).trim() : '',
      proteusMcu: body.proteusMcu ? String(body.proteusMcu).trim() : '',
      proteusExe: body.proteusExe ? String(body.proteusExe).trim() : '',
      proteusWorkdir: body.proteusWorkdir ? String(body.proteusWorkdir).trim() : '',
      proteusDir: body.proteusDir ? String(body.proteusDir).trim() : (settings.proteus?.bridgeDir ?? ''),
      simulate: body.simulate === undefined ? undefined : Boolean(body.simulate),
      run,
    };
    if (!pipelineParams.dryRun) {
      if (getActiveFlash()) {
        sendJson(res, 409, { error: '已有烧录任务在运行' });
        return true;
      }
      const flashUsesSerial = modeUsesSerial(mode, pipelineParams.transport);
      const captureUsesSerial = Boolean(pipelineParams.serialCapture);
      if (
        (flashUsesSerial && isSerialMonitorBlocking(serialMonitor, pipelineParams.port)) ||
        (captureUsesSerial && isSerialMonitorBlocking(serialMonitor, pipelineParams.serialPort || pipelineParams.port))
      ) {
        sendJson(res, 409, { error: SERIAL_LOCK_ERROR });
        return true;
      }
    }
    const abortController = new AbortController();
    const activeTask = !pipelineParams.dryRun ? { cancel: () => abortController.abort() } : null;
    if (activeTask) setActiveFlash(activeTask);
    const persistRun = async (result) => {
      if (!pipelineHistory || typeof pipelineHistory.saveRun !== 'function' || !result || typeof result !== 'object') {
        return result;
      }
      const saved = await pipelineHistory
        .saveRun(result, { project: pipelineParams.project, port: pipelineParams.port })
        .catch(() => null);
      if (saved?.id) result.runId = saved.id;
      return result;
    };
    const accept = String(req.headers?.accept ?? '').toLowerCase();
    if (accept.includes('text/event-stream')) {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      let clientGone = false;
      const onDisconnect = () => {
        if (res.writableEnded) return;
        clientGone = true;
        abortController.abort();
      };
      res.on?.('close', onDisconnect);
      req.on?.('aborted', onDisconnect);
      const frame = (payload) => {
        if (!clientGone && !res.writableEnded && !res.destroyed) {
          res.write(`data: ${JSON.stringify(payload)}\n\n`);
        }
      };
      try {
        const result = await persistRun(
          await runBuildFlashPipeline({
            ...pipelineParams,
            signal: abortController.signal,
            send: (event) => frame(event),
          }),
        );
        if (!clientGone && !res.writableEnded) {
          frame({ type: 'done', result });
        }
      } catch (err) {
        if (!clientGone && !res.writableEnded) {
          frame({ type: 'done', result: { ok: false, error: err?.message || String(err) } });
        }
      } finally {
        if (typeof res.off === 'function') res.off('close', onDisconnect);
        else res.removeListener?.('close', onDisconnect);
        if (typeof req.off === 'function') req.off('aborted', onDisconnect);
        else req.removeListener?.('aborted', onDisconnect);
        if (activeTask && getActiveFlash() === activeTask) setActiveFlash(null);
        if (!res.writableEnded) res.end();
      }
      return true;
    }
    try {
      const result = await persistRun(
        await runBuildFlashPipeline({
          ...pipelineParams,
          signal: abortController.signal,
        }),
      );
      sendJson(res, result.ok ? 200 : 400, result);
    } finally {
      if (activeTask && getActiveFlash() === activeTask) setActiveFlash(null);
    }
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
