/**
 * Device library HTTP routes extracted from `server.mjs`.
 * Keeps `server.mjs` leaner while preserving identical query, filtering, and header-read contracts.
 */
import { stat } from 'node:fs/promises';
import { dirname } from 'node:path';
import {
  deviceProjectFields,
  headerSfrNames,
  loadDeviceLibrary,
  readDeviceHeader,
} from '../../keil-devices.mjs';
import { lintC51Source } from '../../keil-sfr-lint.mjs';
import { CORE_8051_HEADER, lookupSfr, parseSfrHeader } from '../../keil-sfr-lookup.mjs';
import { calcTimer0Reload, calcUart1Reload } from '../../keil-timer-calc.mjs';

async function resolveDeviceProjectDir({ url, settings, readProjectInfo }) {
  const project = String(url?.searchParams?.get('project') ?? '').trim() || String(settings?.project ?? '').trim();
  if (!project) return '';
  if (typeof readProjectInfo === 'function') {
    const info = await readProjectInfo(project).catch(() => undefined);
    if (info?.projectDir) return info.projectDir;
  }
  const infoStat = await stat(project).catch(() => undefined);
  if (infoStat?.isDirectory()) return project;
  return dirname(project);
}

export async function handleDeviceRoute({ req, res, url, run, settings, readProjectInfo, readBody, sendJson }) {
  if (url.pathname === '/api/devices') {
    const projectDir = await resolveDeviceProjectDir({ url, settings, readProjectInfo });
    const library = await loadDeviceLibrary(run, { projectDir });
    if (!library.ok) {
      sendJson(res, 503, { error: library.error });
      return true;
    }
    const query = String(url.searchParams.get('q') ?? '').trim().toLowerCase();
    const vendor = String(url.searchParams.get('vendor') ?? '').trim();
    const limit = Math.max(0, Math.min(Number(url.searchParams.get('limit') ?? 0) || 0, library.devices.length));
    let list = library.devices;
    if (vendor) list = list.filter((device) => device.vendor === vendor);
    if (query) list = list.filter((device) => device.name.toLowerCase().includes(query));
    // The dropdown only needs identity + memory; descriptions are fetched per
    // device so the initial payload stays small.
    const devices = list.map((device) => ({
      name: device.name,
      vendor: device.vendor,
      family: device.family ?? '',
      includeFile: device.includeFile,
      hasMemory: device.hasMemory,
      hasRom: device.hasRom,
      iromSize: device.iromSize,
      iramSize: device.iramSize,
      source: device.source ?? '',
    }));
    sendJson(res, 200, {
      ok: true,
      dbPath: library.dbPath,
      total: library.devices.length,
      count: devices.length,
      vendors: library.vendors,
      devices: limit ? devices.slice(0, limit) : devices,
    });
    return true;
  }

  if (url.pathname === '/api/device') {
    const name = String(url.searchParams.get('name') ?? '').trim();
    if (!name) {
      sendJson(res, 400, { error: 'name is required' });
      return true;
    }
    const projectDir = await resolveDeviceProjectDir({ url, settings, readProjectInfo });
    const library = await loadDeviceLibrary(run, { projectDir });
    if (!library.ok) {
      sendJson(res, 503, { error: library.error });
      return true;
    }
    const device = library.byName.get(name);
    if (!device) {
      sendJson(res, 404, { error: `器件库里没有 ${name}` });
      return true;
    }
    let header = null;
    if (url.searchParams.get('header') === '1') {
      const read = await readDeviceHeader(run, device);
      header = read.ok
        ? { ok: true, path: read.path, bytes: read.text.length, sfr: headerSfrNames(read.text) }
        : { ok: false, path: read.path, error: read.error };
    }
    sendJson(res, 200, { ok: true, device, project: deviceProjectFields(device), header });
    return true;
  }

  if (url.pathname === '/api/project/lint-c51') {
    const body = await readBody(req);
    if (typeof body.source !== 'string') {
      sendJson(res, 400, { error: 'source string is required' });
      return true;
    }
    sendJson(res, 200, lintC51Source(body.source, body.filePath || ''));
    return true;
  }

  if (url.pathname === '/api/sfr/lookup') {
    const query = String(url.searchParams.get('q') ?? '').trim();
    const deviceName = String(url.searchParams.get('device') ?? '').trim();
    let headerText = CORE_8051_HEADER;
    let source = 'core-8051';

    if (deviceName) {
      const projectDir = await resolveDeviceProjectDir({ url, settings, readProjectInfo });
      const library = await loadDeviceLibrary(run, { projectDir });
      const device = library.ok ? library.byName.get(deviceName) : null;
      if (device) {
        const read = await readDeviceHeader(run, device);
        if (read.ok && read.text) {
          headerText = read.text;
          source = read.path;
        }
      }
    }

    const entries = parseSfrHeader(headerText);
    const matches = lookupSfr(entries, query);
    sendJson(res, 200, { ok: true, source, query, total: entries.length, count: matches.length, matches });
    return true;
  }

  if (url.pathname === '/api/timer/calc') {
    const kind = String(url.searchParams.get('kind') ?? 'timer0').trim().toLowerCase();
    const foscMHz = Number(url.searchParams.get('foscMHz') ?? (kind === 'uart1' ? 11.0592 : 12));
    try {
      if (kind === 'uart1' || kind === 'uart') {
        const baud = Number(url.searchParams.get('baud') ?? 9600);
        const smod = url.searchParams.get('smod') === '1' ? 1 : 0;
        sendJson(res, 200, { ok: true, kind: 'uart1', ...calcUart1Reload({ foscMHz, baud, smod }) });
      } else {
        const periodUs = Number(url.searchParams.get('periodUs') ?? 1000);
        const mode = Number(url.searchParams.get('mode') ?? 1);
        sendJson(res, 200, { ok: true, kind: 'timer0', ...calcTimer0Reload({ foscMHz, periodUs, mode }) });
      }
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message });
    }
    return true;
  }

  return false;
}
