'use strict';

const { execFile, spawn } = require('child_process');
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

const LHM_HTTP_COOLDOWN_MS = 15_000;
const WIN_POLL_TIMEOUT_MS = 3_500;
let lhmHttpSkipUntil = 0;
let nvidiaSmiPathCache = null;
let winWorker = null;
let winWorkerBuffer = '';
let winWorkerPending = null;

function parseNvidiaSmiCsv(csvText) {
  const empty = { gpuTemp: null, gpuMemTemp: null, name: '' };
  if (typeof csvText !== 'string' || !csvText.trim()) return empty;

  const lines = csvText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  for (const line of lines) {
    const parts = line.split(',').map((p) => p.trim());
    if (parts.length < 2) continue;
    const name = parts[0] || '';
    const parseCell = (val) => {
      if (!val || /n\/a|not supported|unknown/i.test(val)) return null;
      const num = Number(val);
      return Number.isFinite(num) ? round1(num) : null;
    };
    const gpuTemp = parseCell(parts[1]);
    const gpuMemTemp = parts.length >= 3 ? parseCell(parts[2]) : null;
    if (gpuTemp !== null || gpuMemTemp !== null) {
      return { gpuTemp, gpuMemTemp, name };
    }
  }

  return empty;
}

function classifyWmiHardware(hwType, identifier, name) {
  const combined = `${hwType || ''} ${identifier || ''} ${name || ''}`.toLowerCase();
  if (/cpunvidia|gpunvidia|gpuamd|gpuintel|\bgpu\b|radeon|geforce|rtx|gtx|arc /.test(combined)) {
    return 'gpu';
  }
  if (/\bcpu\b|ryzen|intel core|processor/.test(combined)) {
    return 'cpu';
  }
  if (/\bmemory\b|\bram\b|\bddr\b|dimm/.test(combined)) {
    return 'memory';
  }
  if (/\bstorage\b|\bhdd\b|\bssd\b|nvme/.test(combined)) {
    return 'drive';
  }
  return 'other';
}

function parseWindowsNativePayload(payload, nvidiaResult = null) {
  const data = payload && typeof payload === 'object' ? payload : {};
  let cpuTemp = null;
  let gpuTemp = null;
  let gpuHotspot = null;
  let gpuMemory = null;
  const memoryTemps = [];
  const drives = [];
  const extras = [];
  let hasWmiReading = false;
  let hasNativeReading = false;
  let hasNvidiaReading = false;

  const wmiHardware = Array.isArray(data.wmiHardware) ? data.wmiHardware : [];
  const wmiSensors = Array.isArray(data.wmiSensors) ? data.wmiSensors : [];
  const hwMap = new Map();
  for (const hw of wmiHardware) {
    if (!hw || !hw.identifier) continue;
    hwMap.set(String(hw.identifier), {
      name: String(hw.name || ''),
      hardwareType: String(hw.hardwareType || ''),
      kind: classifyWmiHardware(hw.hardwareType, hw.identifier, hw.name),
    });
  }

  for (const sensor of wmiSensors) {
    if (!sensor || typeof sensor !== 'object') continue;
    const type = String(sensor.sensorType || '');
    if (type && !/temperature/i.test(type)) continue;
    const temp = round1(Number(sensor.value));
    if (temp === null) continue;

    const parent = hwMap.get(String(sensor.parent || ''));
    const kind = parent
      ? parent.kind
      : classifyWmiHardware('', sensor.parent || sensor.identifier, sensor.name);
    const label = String(sensor.name || '');

    if (kind === 'cpu') {
      hasWmiReading = true;
      const isCcd = /\bccd\d*/i.test(label);
      if (!isCcd && /package|tctl/i.test(label)) {
        cpuTemp = temp;
      } else if (!isCcd && /\btdie\b/i.test(label) && cpuTemp === null) {
        cpuTemp = temp;
      } else if (/core\s*(average|max)/i.test(label) && cpuTemp === null) {
        cpuTemp = temp;
      } else if (cpuTemp === null && /core/i.test(label)) {
        cpuTemp = temp;
      } else if (label && !/distance to tjmax/i.test(label)) {
        extras.push({ name: formatCpuExtraLabel(label), category: 'cpu', temp });
      }
    } else if (kind === 'gpu') {
      hasWmiReading = true;
      if (/mem/i.test(label)) {
        gpuMemory = temp;
      } else if (/hot\s*spot|junction/i.test(label)) {
        gpuHotspot = temp;
      } else if (/core|edge|gpu/i.test(label) && gpuTemp === null) {
        gpuTemp = temp;
      }
    } else if (kind === 'memory') {
      hasWmiReading = true;
      memoryTemps.push(temp);
      extras.push({
        name: `RAM DIMM ${memoryTemps.length}`,
        category: 'memory',
        temp,
      });
    } else if (kind === 'drive') {
      hasWmiReading = true;
      if (/^temperature$/i.test(label) || /composite|drive/i.test(label)) {
        drives.push({
          name: (parent && parent.name) || `Drive ${drives.length}`,
          temp,
        });
      }
    }
  }

  if (gpuHotspot !== null) {
    extras.unshift({ name: 'GPU Junction', category: 'gpu', temp: gpuHotspot });
  }
  if (gpuMemory !== null) {
    extras.push({ name: 'GPU Memory', category: 'gpu', temp: gpuMemory });
  }

  // Merge nvidia-smi result
  if (nvidiaResult && typeof nvidiaResult === 'object') {
    const nvGpu = round1(nvidiaResult.gpuTemp);
    const nvMem = round1(nvidiaResult.gpuMemTemp);
    if (nvGpu !== null && gpuTemp === null) {
      gpuTemp = nvGpu;
      hasNvidiaReading = true;
    }
    if (nvMem !== null && gpuMemory === null) {
      gpuMemory = nvMem;
      extras.push({ name: 'GPU Memory', category: 'gpu', temp: nvMem });
      hasNvidiaReading = true;
    }
  }

  // Merge Windows Task Manager D3DKMT GPU temperatures
  const d3dkmtTemps = Array.isArray(data.d3dkmtGpuTemps) ? data.d3dkmtGpuTemps : [];
  if (gpuTemp === null && d3dkmtTemps.length > 0) {
    const valid = d3dkmtTemps
      .map((v) => round1(Number(v)))
      .filter((v) => v !== null && v > 0 && v < 150);
    if (valid.length > 0) {
      gpuTemp = Math.max(...valid);
      hasNativeReading = true;
    }
  }

  // Merge unprivileged thermal zones as CPU fallback
  const thermalZones = Array.isArray(data.thermalZones) ? data.thermalZones : [];
  if (cpuTemp === null && thermalZones.length > 0) {
    const validZones = thermalZones
      .map((z) => ({
        name: String((z && z.name) || ''),
        temp: round1(Number(z && z.tempC)),
      }))
      .filter((z) => z.temp !== null && z.temp > 10 && z.temp < 130);
    if (validZones.length > 0) {
      const preferred = validZones.find((z) => /cpu|proc|pkg|tz0/i.test(z.name));
      cpuTemp = preferred ? preferred.temp : Math.max(...validZones.map((z) => z.temp));
      hasNativeReading = true;
    }
  }

  // Merge PhysicalDisk / StorageReliabilityCounter drives if WMI had none
  const nativeDrives = Array.isArray(data.drives) ? data.drives : [];
  if (drives.length === 0 && nativeDrives.length > 0) {
    nativeDrives.forEach((d, idx) => {
      const temp = round1(Number(d && d.temp));
      if (temp !== null && temp > 0 && temp < 120) {
        drives.push({ name: String((d && d.name) || `Drive ${idx}`), temp });
        hasNativeReading = true;
      }
    });
  }

  const memoryTemp =
    memoryTemps.length > 0 ? round1(Math.max(...memoryTemps)) : null;

  let source = 'unavailable';
  if (hasWmiReading) {
    source = 'lhm-wmi';
  } else if (hasNativeReading) {
    source = 'win-native';
  } else if (hasNvidiaReading) {
    source = 'nvidia-smi';
  }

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

async function resolveNvidiaSmiPath() {
  if (nvidiaSmiPathCache !== null) return nvidiaSmiPathCache;
  const candidates = [
    'nvidia-smi',
    'C:\\Windows\\System32\\nvidia-smi.exe',
    'C:\\Program Files\\NVIDIA Corporation\\NVSMI\\nvidia-smi.exe',
  ];
  for (const bin of candidates) {
    try {
      await execFilePromise(bin, ['--version'], { timeout: 1000, windowsHide: true });
      nvidiaSmiPathCache = bin;
      return bin;
    } catch {
      // Try next candidate
    }
  }
  nvidiaSmiPathCache = 'none';
  return 'none';
}

async function readNvidiaSmi() {
  const bin = await resolveNvidiaSmiPath();
  if (!bin || bin === 'none') return null;
  try {
    const { stdout } = await execFilePromise(
      bin,
      ['--query-gpu=name,temperature.gpu,temperature.memory', '--format=csv,noheader,nounits'],
      { timeout: 1500, windowsHide: true }
    );
    return parseNvidiaSmiCsv(stdout);
  } catch {
    return null;
  }
}

const WIN_SENSOR_WORKER_SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
$ProgressPreference = 'SilentlyContinue'

$d3dCode = @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public static class D3DKMTGpuTemp {
    [StructLayout(LayoutKind.Sequential)]
    public struct LUID {
        public uint LowPart;
        public int HighPart;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct D3DKMT_ADAPTERINFO {
        public uint hAdapter;
        public LUID AdapterLuid;
        public uint NumOfSources;
        public int bPresentMoveRegionsPreferred;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct D3DKMT_ENUMADAPTERS2 {
        public uint NumAdapters;
        public IntPtr pAdapters;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct D3DKMT_CLOSEADAPTER {
        public uint hAdapter;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct D3DKMT_QUERYADAPTERINFO {
        public uint hAdapter;
        public int Type;
        public IntPtr pPrivateDriverData;
        public uint PrivateDriverDataSize;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct D3DKMT_ADAPTER_PERFDATA {
        public uint PhysicalAdapterIndex;
        public ulong MemoryFrequency;
        public ulong MaxMemoryFrequency;
        public ulong MaxMemoryFrequencyOC;
        public ulong MemoryBandwidth;
        public ulong PCIEBandwidth;
        public uint FanRPM;
        public uint Power;
        public uint Temperature;
        public byte PowerStateOverride;
    }

    [DllImport("gdi32.dll")]
    private static extern int D3DKMTEnumAdapters2(ref D3DKMT_ENUMADAPTERS2 pData);

    [DllImport("gdi32.dll")]
    private static extern int D3DKMTQueryAdapterInfo(ref D3DKMT_QUERYADAPTERINFO pData);

    [DllImport("gdi32.dll")]
    private static extern int D3DKMTCloseAdapter(ref D3DKMT_CLOSEADAPTER pData);

    public static double[] GetTemps() {
        var temps = new List<double>();
        var enumData = new D3DKMT_ENUMADAPTERS2();
        if (D3DKMTEnumAdapters2(ref enumData) != 0 || enumData.NumAdapters == 0) {
            return temps.ToArray();
        }
        int itemSize = Marshal.SizeOf(typeof(D3DKMT_ADAPTERINFO));
        int count = (int)enumData.NumAdapters;
        IntPtr buf = Marshal.AllocHGlobal(itemSize * count);
        try {
            enumData.pAdapters = buf;
            if (D3DKMTEnumAdapters2(ref enumData) != 0) {
                return temps.ToArray();
            }
            int perfSize = Marshal.SizeOf(typeof(D3DKMT_ADAPTER_PERFDATA));
            IntPtr perfBuf = Marshal.AllocHGlobal(perfSize);
            try {
                for (int i = 0; i < (int)enumData.NumAdapters; i++) {
                    IntPtr entryPtr = IntPtr.Add(buf, i * itemSize);
                    var info = (D3DKMT_ADAPTERINFO)Marshal.PtrToStructure(entryPtr, typeof(D3DKMT_ADAPTERINFO));
                    if (info.hAdapter == 0) continue;
                    try {
                        var query = new D3DKMT_QUERYADAPTERINFO {
                            hAdapter = info.hAdapter,
                            Type = 62,
                            pPrivateDriverData = perfBuf,
                            PrivateDriverDataSize = (uint)perfSize
                        };
                        if (D3DKMTQueryAdapterInfo(ref query) == 0) {
                            var perf = (D3DKMT_ADAPTER_PERFDATA)Marshal.PtrToStructure(perfBuf, typeof(D3DKMT_ADAPTER_PERFDATA));
                            if (perf.Temperature > 0) {
                                temps.Add(Math.Round(perf.Temperature / 10.0, 1));
                            }
                        }
                    } finally {
                        var closeData = new D3DKMT_CLOSEADAPTER { hAdapter = info.hAdapter };
                        D3DKMTCloseAdapter(ref closeData);
                    }
                }
            } finally {
                Marshal.FreeHGlobal(perfBuf);
            }
        } finally {
            Marshal.FreeHGlobal(buf);
        }
        return temps.ToArray();
    }
}
"@

try { Add-Type -TypeDefinition $d3dCode -Language CSharp | Out-Null } catch {}

$cachedDrives = @()
$lastDrivesAt = [DateTime]::MinValue

while ($true) {
    $line = [Console]::In.ReadLine()
    if ($null -eq $line -or $line -eq 'QUIT') { break }

    $wmiSource = ''
    $wmiHardware = @()
    $wmiSensors = @()

    foreach ($ns in @('root\\LibreHardwareMonitor', 'root\\OpenHardwareMonitor')) {
        $sensors = Get-CimInstance -Namespace $ns -ClassName Sensor -Filter "SensorType='Temperature'" -ErrorAction SilentlyContinue
        if ($sensors) {
            $wmiSource = $ns
            $hw = Get-CimInstance -Namespace $ns -ClassName Hardware -ErrorAction SilentlyContinue
            if ($hw) {
                $wmiHardware = @($hw | ForEach-Object {
                    @{
                        identifier = [string]$_.Identifier
                        name = [string]$_.Name
                        hardwareType = [string]$_.HardwareType
                    }
                })
            }
            $wmiSensors = @($sensors | ForEach-Object {
                @{
                    identifier = [string]$_.Identifier
                    name = [string]$_.Name
                    parent = [string]$_.Parent
                    sensorType = [string]$_.SensorType
                    value = [double]$_.Value
                }
            })
            break
        }
    }

    $d3dTemps = @()
    try {
        $rawD3d = [D3DKMTGpuTemp]::GetTemps()
        if ($rawD3d) { $d3dTemps = @($rawD3d) }
    } catch {}

    $tzList = @()
    if ($wmiSensors.Count -eq 0) {
        $perfTz = Get-CimInstance -ClassName Win32_PerfFormattedData_Counters_ThermalZoneInformation -ErrorAction SilentlyContinue
        if ($perfTz) {
            foreach ($z in $perfTz) {
                if ($z.Temperature -gt 0) {
                    $tzList += @{ name = [string]$z.Name; tempC = [math]::Round(([double]$z.Temperature) - 273.15, 1) }
                }
            }
        }
        if ($tzList.Count -eq 0) {
            $acpiTz = Get-CimInstance -Namespace 'root\\WMI' -ClassName MSAcpi_ThermalZoneTemperature -ErrorAction SilentlyContinue
            if ($acpiTz) {
                foreach ($z in $acpiTz) {
                    if ($z.CurrentTemperature -gt 0) {
                        $tzList += @{ name = [string]$z.InstanceName; tempC = [math]::Round(([double]$z.CurrentTemperature / 10.0) - 273.15, 1) }
                    }
                }
            }
        }
    }

    if (([DateTime]::UtcNow - $lastDrivesAt).TotalSeconds -ge 15) {
        $lastDrivesAt = [DateTime]::UtcNow
        $newDrives = @()
        $disks = Get-PhysicalDisk -ErrorAction SilentlyContinue
        if ($disks) {
            foreach ($d in $disks) {
                $rc = $d | Get-StorageReliabilityCounter -ErrorAction SilentlyContinue
                if ($rc -and $null -ne $rc.Temperature -and $rc.Temperature -gt 0) {
                    $newDrives += @{ name = [string]$d.FriendlyName; temp = [double]$rc.Temperature }
                }
            }
        }
        $cachedDrives = $newDrives
    }

    $out = @{
        wmiSource = $wmiSource
        wmiHardware = $wmiHardware
        wmiSensors = $wmiSensors
        d3dkmtGpuTemps = $d3dTemps
        thermalZones = $tzList
        drives = $cachedDrives
    }
    [Console]::Out.WriteLine(($out | ConvertTo-Json -Compress -Depth 4))
    [Console]::Out.Flush()
}
`;

let winExitHookRegistered = false;

function refWinWorker(child) {
  if (!child) return;
  if (typeof child.ref === 'function') child.ref();
  if (child.stdin && typeof child.stdin.ref === 'function') child.stdin.ref();
  if (child.stdout && typeof child.stdout.ref === 'function') child.stdout.ref();
}

function unrefWinWorker(child) {
  if (!child) return;
  if (typeof child.unref === 'function') child.unref();
  if (child.stdin && typeof child.stdin.unref === 'function') child.stdin.unref();
  if (child.stdout && typeof child.stdout.unref === 'function') child.stdout.unref();
}

function settleWinWorkerPending(err, value = null) {
  if (!winWorkerPending) return;
  const pending = winWorkerPending;
  winWorkerPending = null;
  if (pending.timer) {
    clearTimeout(pending.timer);
  }
  unrefWinWorker(winWorker);
  if (err) {
    pending.reject(err);
  } else {
    pending.resolve(value);
  }
}

function stopSensors() {
  settleWinWorkerPending(new Error('Sensor worker stopped'));
  winWorkerBuffer = '';
  if (winWorker) {
    const child = winWorker;
    winWorker = null;
    try {
      if (child.stdin && !child.stdin.destroyed) {
        child.stdin.write('QUIT\n');
        child.stdin.end();
      }
    } catch {
      // Ignore write failure on shutdown
    }
    try {
      child.kill();
    } catch {
      // Already exited
    }
  }
}

function ensureWinSensorWorker() {
  if (winWorker && !winWorker.killed) return winWorker;
  const encoded = Buffer.from(WIN_SENSOR_WORKER_SCRIPT, 'utf16le').toString('base64');
  const child = spawn(
    'powershell.exe',
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
    {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
    }
  );
  winWorker = child;
  winWorkerBuffer = '';

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    winWorkerBuffer += chunk;
    const nlIndex = winWorkerBuffer.indexOf('\n');
    if (nlIndex === -1) return;
    const line = winWorkerBuffer.slice(0, nlIndex).trim();
    winWorkerBuffer = winWorkerBuffer.slice(nlIndex + 1);
    if (!line) return;
    try {
      settleWinWorkerPending(null, JSON.parse(line));
    } catch (err) {
      settleWinWorkerPending(err);
    }
  });

  const handleExit = () => {
    if (winWorker === child) {
      winWorker = null;
      winWorkerBuffer = '';
    }
    settleWinWorkerPending(new Error('Windows sensor worker exited'));
  };
  child.on('exit', handleExit);
  child.on('error', handleExit);
  unrefWinWorker(child);
  if (!winExitHookRegistered) {
    winExitHookRegistered = true;
    process.once('exit', stopSensors);
  }

  return child;
}

function readWindowsNativeSensors() {
  if (winWorkerPending) {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    let child = null;
    try {
      child = ensureWinSensorWorker();
    } catch {
      resolve(null);
      return;
    }
    const timer = setTimeout(() => {
      settleWinWorkerPending(null, null);
    }, WIN_POLL_TIMEOUT_MS);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
    winWorkerPending = {
      timer,
      resolve,
      reject: () => resolve(null),
    };
    try {
      refWinWorker(child);
      child.stdin.write('POLL\n');
    } catch {
      settleWinWorkerPending(null, null);
    }
  });
}

async function readLibreHardwareMonitor(url = 'http://localhost:8085/data.json') {
  if (Date.now() < lhmHttpSkipUntil) {
    throw new Error('LHM HTTP cooldown');
  }
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(500) });
    if (!res.ok) throw new Error(`LHM HTTP ${res.status}`);
    const data = await res.json();
    return parseLhmJson(data);
  } catch (err) {
    lhmHttpSkipUntil = Date.now() + LHM_HTTP_COOLDOWN_MS;
    throw err;
  }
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
      const [lhmRes, nativePayload, nvidiaRes] = await Promise.all([
        readLibreHardwareMonitor().catch(() => null),
        readWindowsNativeSensors().catch(() => null),
        readNvidiaSmi().catch(() => null),
      ]);

      const nativeResult = parseWindowsNativePayload(nativePayload, nvidiaRes);
      if (lhmRes && hasAnyReading(lhmRes)) {
        return {
          cpuTemp: lhmRes.cpuTemp !== null ? lhmRes.cpuTemp : nativeResult.cpuTemp,
          gpuTemp: lhmRes.gpuTemp !== null ? lhmRes.gpuTemp : nativeResult.gpuTemp,
          memoryTemp:
            lhmRes.memoryTemp !== null ? lhmRes.memoryTemp : nativeResult.memoryTemp,
          drives: lhmRes.drives.length > 0 ? lhmRes.drives : nativeResult.drives,
          extras: lhmRes.extras.length > 0 ? lhmRes.extras : nativeResult.extras,
          source: 'lhm',
          updatedAt: Date.now(),
        };
      }

      if (hasAnyReading(nativeResult)) {
        return nativeResult;
      }

      try {
        const siResult = await readSystemInformation();
        if (hasAnyReading(siResult)) return siResult;
      } catch {
        // fall through to unavailable
      }

      return emptyReading();
    }

    return emptyReading();
  } catch {
    return emptyReading();
  }
}

module.exports = {
  getTemperatures,
  stopSensors,
  parseSensorsJson,
  readLinuxHwmon,
  parseLhmJson,
  parseNvidiaSmiCsv,
  parseWindowsNativePayload,
};
