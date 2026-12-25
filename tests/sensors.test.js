'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  parseSensorsJson,
  parseLhmJson,
  getTemperatures,
} = require('../electron/sensors');

test('parseSensorsJson normalizes k10temp, amdgpu, nvme, spd5118, and mt7925_phy0', () => {
  const mock = {
    'nvme-pci-0100': {
      Adapter: 'PCI adapter',
      Composite: { temp1_input: 40.85 },
    },
    'k10temp-pci-00c3': {
      Adapter: 'PCI adapter',
      Tctl: { temp1_input: 49.25 },
      Tccd1: { temp3_input: 33.25 },
    },
    'amdgpu-pci-0300': {
      Adapter: 'PCI adapter',
      edge: { temp1_input: 54.0 },
      junction: { temp2_input: 57.0 },
      mem: { temp3_input: 76.0 },
    },
    'spd5118-i2c-0-50': {
      Adapter: 'SMBus adapter',
      temp1: { temp1_input: 32.0 },
    },
    'spd5118-i2c-0-51': {
      Adapter: 'SMBus adapter',
      temp1: { temp1_input: 32.5 },
    },
    'mt7925_phy0-virtual-0': {
      Adapter: 'Virtual device',
      temp1: { temp1_input: 50.0 },
    },
  };

  const result = parseSensorsJson(mock);

  assert.equal(result.source, 'sensors');
  assert.equal(result.cpuTemp, 49.3);
  assert.equal(result.gpuTemp, 54.0);
  assert.equal(result.memoryTemp, 32.5);
  assert.deepEqual(result.drives, [{ name: 'NVMe 0', temp: 40.9 }]);
  assert.deepEqual(result.extras, [
    { name: 'CPU Tccd1', category: 'cpu', temp: 33.3 },
    { name: 'GPU Junction', category: 'gpu', temp: 57.0 },
    { name: 'GPU Memory', category: 'gpu', temp: 76.0 },
    { name: 'RAM DIMM 1', category: 'memory', temp: 32.0 },
    { name: 'RAM DIMM 2', category: 'memory', temp: 32.5 },
    { name: 'Wi-Fi', category: 'network', temp: 50.0 },
  ]);
  assert.equal(typeof result.updatedAt, 'number');
});

test('parseLhmJson extracts CPU, GPU, and drive temps from LibreHardwareMonitor tree', () => {
  const tree = {
    Text: 'Sensor',
    Children: [
      {
        Text: 'DESKTOP',
        Children: [
          {
            Text: 'AMD Ryzen 7 7800X3D',
            ImageURL: 'images_icon/cpu.png',
            Children: [
              {
                Text: 'Temperatures',
                Children: [
                  { Text: 'Core (Tctl/Tdie)', Value: '58.4 °C', Children: [] },
                ],
              },
            ],
          },
          {
            Text: 'AMD Radeon RX 7900 XT',
            ImageURL: 'images_icon/amd.png',
            Children: [
              {
                Text: 'Temperatures',
                Children: [
                  { Text: 'GPU Core', Value: '47.0 °C', Children: [] },
                  { Text: 'GPU Hot Spot', Value: '61.5 °C', Children: [] },
                  { Text: 'GPU Memory', Value: '68.0 °C', Children: [] },
                ],
              },
            ],
          },
          {
            Text: 'Samsung SSD 990 PRO',
            ImageURL: 'images_icon/hdd.png',
            Children: [
              {
                Text: 'Temperatures',
                Children: [
                  { Text: 'Temperature', Value: '39.0 °C', Children: [] },
                ],
              },
            ],
          },
        ],
      },
    ],
  };

  const result = parseLhmJson(tree);
  assert.equal(result.source, 'lhm');
  assert.equal(result.cpuTemp, 58.4);
  assert.equal(result.gpuTemp, 47.0);
  assert.deepEqual(result.drives, [{ name: 'Samsung SSD 990 PRO', temp: 39.0 }]);
  assert.deepEqual(result.extras, [
    { name: 'GPU Junction', category: 'gpu', temp: 61.5 },
    { name: 'GPU Memory', category: 'gpu', temp: 68.0 },
  ]);
});

function listLinuxHwmonNames() {
  if (process.platform !== 'linux' || !fs.existsSync('/sys/class/hwmon')) {
    return new Set();
  }
  const names = new Set();
  try {
    for (const entry of fs.readdirSync('/sys/class/hwmon')) {
      const namePath = path.join('/sys/class/hwmon', entry, 'name');
      try {
        names.add(fs.readFileSync(namePath, 'utf8').trim().toLowerCase());
      } catch {
        // Ignore unreadable hwmon entries
      }
    }
  } catch {
    // Ignore unreadable hwmon directory
  }
  return names;
}

test('getTemperatures returns valid unified schema and live readings on Linux hwmon', async () => {
  const result = await getTemperatures();
  assert.equal(typeof result, 'object');
  assert.equal(typeof result.updatedAt, 'number');
  assert.ok(Array.isArray(result.drives));
  assert.ok(Array.isArray(result.extras));
  assert.ok(
    ['sensors', 'hwmon', 'systeminformation', 'lhm', 'unavailable'].includes(result.source)
  );
  assert.ok(
    result.cpuTemp === null ||
      (typeof result.cpuTemp === 'number' && Number.isFinite(result.cpuTemp))
  );
  assert.ok(
    result.gpuTemp === null ||
      (typeof result.gpuTemp === 'number' && Number.isFinite(result.gpuTemp))
  );
  assert.ok(
    result.memoryTemp === null ||
      (typeof result.memoryTemp === 'number' && Number.isFinite(result.memoryTemp))
  );

  const hwmonNames = listLinuxHwmonNames();
  const hasCpuSensor = ['k10temp', 'coretemp', 'zenpower', 'cpu_thermal'].some((n) =>
    hwmonNames.has(n)
  );
  const hasGpuSensor = ['amdgpu', 'nouveau', 'radeon'].some((n) => hwmonNames.has(n));

  if (hasCpuSensor) {
    assert.equal(typeof result.cpuTemp, 'number');
    assert.ok(Number.isFinite(result.cpuTemp));
  }
  if (hasGpuSensor) {
    assert.equal(typeof result.gpuTemp, 'number');
    assert.ok(Number.isFinite(result.gpuTemp));
  }
});
