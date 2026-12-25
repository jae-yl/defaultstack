'use strict';

const { execFile } = require('child_process');
const fs = require('fs/promises');
const path = require('path');

function round1(val) {
  if (typeof val !== 'number' || !Number.isFinite(val)) return null;
  if (val <= -50 || val >= 200) return null;
  return Math.round(val * 10) / 10;
}

function execFilePromise(file, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(file, args, options, (err, stdout, stderr) => {
      if (err) return reject(err);
      resolve({ stdout, stderr });
    });
  });
}

function isDedicatedCpuChip(chipName) {
  return /k10temp|coretemp|zenpower|cpu_thermal|dell_smm|thinkpad/i.test(chipName);
}

function isCpuChip(chipName) {
  return isDedicatedCpuChip(chipName) || /acpitz/i.test(chipName);
}

function isGpuChip(chipName) {
  return /amdgpu|nouveau|nvidia|radeon/i.test(chipName);
}

function isDriveChip(chipName) {
  return /nvme|drivetemp|sata/i.test(chipName);
}

function isMemoryChip(chipName) {
  return /spd5118|jc42/i.test(chipName);
}

function isNetworkChip(chipName) {
  return /mt7925|iwlwifi|ath\d/i.test(chipName);
}

function formatGpuLabel(label) {
  const lower = String(label || '').toLowerCase();
  if (lower.includes('junction') || lower.includes('hotspot')) return 'GPU Junction';
  if (lower.includes('mem')) return 'GPU Memory';
  if (lower.includes('edge')) return 'GPU Edge';
  return label ? `GPU ${label}` : 'GPU Sensor';
}

function formatCpuExtraLabel(label) {
  if (!label) return 'CPU Sensor';
  return label.toUpperCase().startsWith('CPU') ? label : `CPU ${label}`;
}

function normalizeChipReadings(chips, source = 'sensors') {
  const memoryTemps = [];
  let cpuTemp = null;
  let cpuIsDedicated = false;
  let gpuTemp = null;
  const drives = [];
  const extras = [];
  let ramIndex = 0;
  let driveIndex = 0;

  for (const chip of chips) {
    const chipName = String(chip.chipName || '');
    const readings = Array.isArray(chip.readings)
      ? chip.readings
          .map((r) => ({ label: String(r.label || ''), temp: round1(r.temp) }))
          .filter((r) => r.temp !== null)
      : [];

    if (readings.length === 0) continue;

    if (isCpuChip(chipName)) {
      const dedicated = isDedicatedCpuChip(chipName);
      const primary =
        readings.find((r) => /^(tctl|tdie|package id 0)$/i.test(r.label)) ||
        readings.find((r) => /tctl|tdie|package/i.test(r.label)) ||
        readings[0];

      if (cpuTemp === null || (dedicated && !cpuIsDedicated)) {
        cpuTemp = primary.temp;
        cpuIsDedicated = dedicated;
      }

      if (dedicated) {
        for (const r of readings) {
          if (r === primary) continue;
          extras.push({
            name: formatCpuExtraLabel(r.label),
            category: 'cpu',
            temp: r.temp,
          });
        }
      }
      continue;
    }

    if (isGpuChip(chipName)) {
      const primary =
        readings.find((r) => /^edge$/i.test(r.label)) ||
        readings.find((r) => /edge|core/i.test(r.label)) ||
        readings[0];

      if (gpuTemp === null) {
        gpuTemp = primary.temp;
      }

      for (const r of readings) {
        if (r === primary) continue;
        extras.push({
          name: formatGpuLabel(r.label),
          category: 'gpu',
          temp: r.temp,
        });
      }
      continue;
    }

    if (isDriveChip(chipName)) {
      const primary =
        readings.find((r) => /^composite$/i.test(r.label)) || readings[0];
      const isNvme = /nvme/i.test(chipName);
      const friendlyName = isNvme
        ? `NVMe ${driveIndex}`
        : `Drive ${driveIndex}`;
      driveIndex += 1;
      drives.push({ name: friendlyName, temp: primary.temp });
      continue;
    }

    if (isMemoryChip(chipName)) {
      ramIndex += 1;
      memoryTemps.push(readings[0].temp);
      extras.push({
        name: `RAM DIMM ${ramIndex}`,
        category: 'memory',
        temp: readings[0].temp,
      });
      continue;
    }

    if (isNetworkChip(chipName)) {
      extras.push({
        name: 'Wi-Fi',
        category: 'network',
        temp: readings[0].temp,
      });
      continue;
    }
  }

  const memoryTemp =
    memoryTemps.length > 0 ? round1(Math.max(...memoryTemps)) : null;

  return {
    cpuTemp,
    gpuTemp,
    memoryTemp,
    drives,
    extras,
    source,
    updatedAt: Date.now(),
  };
}

function hasAnyReading(result) {
  return Boolean(
    result &&
      (result.cpuTemp !== null ||
        result.gpuTemp !== null ||
        result.memoryTemp !== null ||
        (Array.isArray(result.drives) && result.drives.length > 0) ||
        (Array.isArray(result.extras) && result.extras.length > 0))
  );
}

function parseSensorsJson(rawJson) {
  const data = typeof rawJson === 'string' ? JSON.parse(rawJson) : rawJson;
  if (!data || typeof data !== 'object') {
    return normalizeChipReadings([], 'sensors');
  }

  const chips = [];
  for (const [chipName, chipObj] of Object.entries(data)) {
    if (!chipObj || typeof chipObj !== 'object') continue;
    const readings = [];

    for (const [featureName, featureObj] of Object.entries(chipObj)) {
      if (featureName === 'Adapter' || !featureObj || typeof featureObj !== 'object') {
        continue;
      }
      for (const [key, value] of Object.entries(featureObj)) {
        if (/^temp\d+_input$/.test(key) && typeof value === 'number') {
          readings.push({ label: featureName, temp: value });
        }
      }
    }

    if (readings.length > 0) {
      chips.push({ chipName, readings });
    }
  }

  return normalizeChipReadings(chips, 'sensors');
}

async function readLinuxHwmon(baseDir = '/sys/class/hwmon') {
  const chips = [];
  let entries = [];
  try {
    entries = await fs.readdir(baseDir);
  } catch {
    return normalizeChipReadings([], 'hwmon');
  }

  const hwmonDirs = entries.filter((e) => e.startsWith('hwmon')).sort();

  for (const dir of hwmonDirs) {
    const fullDir = path.join(baseDir, dir);
    let chipName = dir;
    try {
      chipName = (await fs.readFile(path.join(fullDir, 'name'), 'utf8')).trim();
    } catch {
      continue;
    }

    let files = [];
    try {
      files = await fs.readdir(fullDir);
    } catch {
      continue;
    }

    const inputFiles = files
      .filter((f) => /^temp\d+_input$/.test(f))
      .sort((a, b) => {
        const na = Number(a.match(/^temp(\d+)_input$/)[1]);
        const nb = Number(b.match(/^temp(\d+)_input$/)[1]);
        return na - nb;
      });

    const readings = [];
    for (const inputFile of inputFiles) {
      const idx = inputFile.match(/^temp(\d+)_input$/)[1];
      try {
        const raw = (await fs.readFile(path.join(fullDir, inputFile), 'utf8')).trim();
        const milli = Number(raw);
        if (!Number.isFinite(milli)) continue;
        const temp = milli / 1000;

        let label = '';
        try {
          label = (
            await fs.readFile(path.join(fullDir, `temp${idx}_label`), 'utf8')
          ).trim();
        } catch {
          label = `temp${idx}`;
        }

        readings.push({ label, temp });
      } catch {
        // Ignore unreadable sensor file
      }
    }

    if (readings.length > 0) {
      chips.push({ chipName, readings });
    }
  }

  return normalizeChipReadings(chips, 'hwmon');
}

function parseTempString(str) {
  if (typeof str === 'number') return round1(str);
  if (typeof str !== 'string') return null;
  const match = str.replace(',', '.').match(/-?\d+(?:\.\d+)?/);
  if (!match) return null;
  return round1(Number(match[0]));
}

function parseLhmJson(tree) {
  let cpuTemp = null;
  let gpuTemp = null;
  const memoryTemps = [];
  const drives = [];
  const extras = [];
  let gpuHotspot = null;

  function walk(node, context = {}) {
    if (!node || typeof node !== 'object') return;
    const text = String(node.Text || '');
    const img = String(node.ImageURL || '');
    const children = Array.isArray(node.Children) ? node.Children : [];

    let nextContext = context;
    if (/cpu\.png/i.test(img) || /^amd ryzen|^intel core/i.test(text)) {
      nextContext = { ...context, section: 'cpu', deviceName: text };
    } else if (/nvidia\.png|ati\.png|amd\.png/i.test(img) && !/cpu/i.test(img)) {
      nextContext = { ...context, section: 'gpu', deviceName: text };
    } else if (/ram\.png/i.test(img) || /^generic memory|^ddr/i.test(text)) {
      nextContext = { ...context, section: 'memory', deviceName: text };
    } else if (/hdd\.png|ssd\.png/i.test(img)) {
      nextContext = { ...context, section: 'drive', deviceName: text };
    } else if (/^temperatures$/i.test(text)) {
      nextContext = { ...context, inTemperatures: true };
    } else if (
      context.inTemperatures &&
      /^(voltages|powers|clocks|loads|fans|controls|data|throughput|factors|levels)$/i.test(text)
    ) {
      nextContext = { ...context, inTemperatures: false };
    }

    if (nextContext.inTemperatures && node.Value && children.length === 0) {
      const temp = parseTempString(node.Value);
      if (temp !== null) {
        if (nextContext.section === 'cpu') {
          if (/package|tctl|tdie/i.test(text)) {
            cpuTemp = temp;
          } else if (cpuTemp === null && /core/i.test(text)) {
            cpuTemp = temp;
          }
        } else if (nextContext.section === 'gpu') {
          if (/core/i.test(text) && gpuTemp === null) {
            gpuTemp = temp;
          } else if (/hot\s*spot|junction/i.test(text)) {
            gpuHotspot = temp;
          } else if (/mem/i.test(text)) {
            extras.push({ name: 'GPU Memory', category: 'gpu', temp });
          }
        } else if (nextContext.section === 'memory') {
          memoryTemps.push(temp);
          extras.push({
            name: `RAM DIMM ${memoryTemps.length}`,
            category: 'memory',
            temp,
          });
        } else if (nextContext.section === 'drive') {
          if (/^temperature$/i.test(text) || /composite/i.test(text)) {
            drives.push({
              name: nextContext.deviceName || `Drive ${drives.length}`,
              temp,
            });
          }
        }
      }
    }

    for (const child of children) {
      walk(child, nextContext);
    }
  }

  walk(tree, {});

  if (gpuHotspot !== null) {
    extras.unshift({ name: 'GPU Junction', category: 'gpu', temp: gpuHotspot });
  }

  const memoryTemp =
    memoryTemps.length > 0 ? round1(Math.max(...memoryTemps)) : null;

  return {
    cpuTemp,
    gpuTemp,
    memoryTemp,
    drives,
    extras,
    source: 'lhm',
    updatedAt: Date.now(),
  };
}

async function readLibreHardwareMonitor(url = 'http://localhost:8085/data.json') {
  const res = await fetch(url, { signal: AbortSignal.timeout(800) });
  if (!res.ok) throw new Error(`LHM HTTP ${res.status}`);
  const data = await res.json();
  return parseLhmJson(data);
}

async function readSystemInformation() {
  const si = require('systeminformation');
  const [cpuData, gpuData, diskData] = await Promise.all([
    si.cpuTemperature().catch(() => null),
    si.graphics().catch(() => null),
    si.diskLayout().catch(() => []),
  ]);

  let cpuTemp = null;
  if (cpuData) {
    cpuTemp = round1(cpuData.main);
    if (cpuTemp === null && Array.isArray(cpuData.cores) && cpuData.cores.length > 0) {
      cpuTemp = round1(cpuData.cores.find((t) => round1(t) !== null));
    }
  }

  let gpuTemp = null;
  if (gpuData && Array.isArray(gpuData.controllers)) {
    const withTemp = gpuData.controllers.find((c) => round1(c.temperatureGpu) !== null);
    if (withTemp) gpuTemp = round1(withTemp.temperatureGpu);
  }

  const drives = [];
  if (Array.isArray(diskData)) {
    diskData.forEach((disk, idx) => {
      const temp = round1(disk.temperature);
      if (temp !== null) {
        drives.push({ name: disk.name || `Drive ${idx}`, temp });
      }
    });
  }

  return {
    cpuTemp,
    gpuTemp,
    memoryTemp: null,
    drives,
    extras: [],
    source: 'systeminformation',
    updatedAt: Date.now(),
  };
}

function emptyReading() {
  return {
    cpuTemp: null,
    gpuTemp: null,
    memoryTemp: null,
    drives: [],
    extras: [],
    source: 'unavailable',
    updatedAt: Date.now(),
  };
}

async function getTemperatures() {
  try {
    if (process.platform === 'linux') {
      try {
        const { stdout } = await execFilePromise('sensors', ['-j'], { timeout: 2000 });
        const parsed = parseSensorsJson(stdout);
        if (hasAnyReading(parsed)) return parsed;
      } catch {
        // sensors CLI unavailable or failed; fall through to hwmon
      }

      try {
        const hwmon = await readLinuxHwmon();
        if (hasAnyReading(hwmon)) return hwmon;
      } catch {
        // hwmon failed; fall through to systeminformation
      }

      try {
        const siResult = await readSystemInformation();
        if (hasAnyReading(siResult)) return siResult;
      } catch {
        // fall through to unavailable
      }

      return emptyReading();
    }

    if (process.platform === 'win32') {
      let siResult = emptyReading();
      try {
        siResult = await readSystemInformation();
      } catch {
        siResult = emptyReading();
      }

      if (siResult.cpuTemp === null || siResult.gpuTemp === null || siResult.memoryTemp === null) {
        try {
          const lhm = await readLibreHardwareMonitor();
          if (hasAnyReading(lhm)) {
            return {
              cpuTemp: siResult.cpuTemp !== null ? siResult.cpuTemp : lhm.cpuTemp,
              gpuTemp: siResult.gpuTemp !== null ? siResult.gpuTemp : lhm.gpuTemp,
              memoryTemp: siResult.memoryTemp !== null ? siResult.memoryTemp : lhm.memoryTemp,
              drives: siResult.drives.length > 0 ? siResult.drives : lhm.drives,
              extras: lhm.extras.length > 0 ? lhm.extras : siResult.extras,
              source: 'lhm',
              updatedAt: Date.now(),
            };
          }
        } catch {
          // LHM not running; return systeminformation result
        }
      }

      return hasAnyReading(siResult) ? siResult : emptyReading();
    }

    try {
      const siResult = await readSystemInformation();
      return hasAnyReading(siResult) ? siResult : emptyReading();
    } catch {
      return emptyReading();
    }
  } catch {
    return emptyReading();
  }
}

module.exports = {
  getTemperatures,
  parseSensorsJson,
  readLinuxHwmon,
  parseLhmJson,
};
