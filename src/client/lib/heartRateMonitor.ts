import { parseHeartRateMeasurement } from '../../shared/bleHeartRate.ts';

export type HrConnectionStatus =
  | 'disconnected'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'simulated';

export interface LiveHrSampleEvent {
  bpm: number;
  rrIntervalsMs: number[];
  sensorContactDetected: boolean | null;
  timestampMs: number;
}

export interface HeartRateListenerCallbacks {
  onStatusChange: (status: HrConnectionStatus, deviceName: string | null, error?: string) => void;
  onSample: (sample: LiveHrSampleEvent) => void;
}

// Minimal Web Bluetooth DOM interfaces so TypeScript compiles cleanly without extra @types packages
interface BluetoothRemoteGATTCharacteristicLike extends EventTarget {
  value?: DataView;
  startNotifications(): Promise<BluetoothRemoteGATTCharacteristicLike>;
  stopNotifications(): Promise<BluetoothRemoteGATTCharacteristicLike>;
}

interface BluetoothRemoteGATTServiceLike {
  getCharacteristic(characteristic: string | number): Promise<BluetoothRemoteGATTCharacteristicLike>;
}

interface BluetoothRemoteGATTServerLike {
  connected: boolean;
  connect(): Promise<BluetoothRemoteGATTServerLike>;
  disconnect(): void;
  getPrimaryService(service: string | number): Promise<BluetoothRemoteGATTServiceLike>;
}

interface BluetoothDeviceLike extends EventTarget {
  id: string;
  name?: string;
  gatt?: BluetoothRemoteGATTServerLike;
}

interface NavigatorWithBluetooth extends Navigator {
  bluetooth?: {
    requestDevice(options: {
      filters: Array<{ services: Array<string | number> }>;
      optionalServices?: Array<string | number>;
    }): Promise<BluetoothDeviceLike>;
  };
}

export function isWebBluetoothSupported(): boolean {
  return typeof navigator !== 'undefined' && 'bluetooth' in navigator;
}

export class HeartRateController {
  private callbacks: HeartRateListenerCallbacks;
  private device: BluetoothDeviceLike | null = null;
  private characteristic: BluetoothRemoteGATTCharacteristicLike | null = null;
  private intentionalDisconnect = false;
  private reconnectTimer: number | null = null;
  private simTimer: number | null = null;
  private simStartMs = 0;
  private simInWorkout = false;

  constructor(callbacks: HeartRateListenerCallbacks) {
    this.callbacks = callbacks;
  }

  setWorkoutActive(active: boolean): void {
    this.simInWorkout = active;
    if (active) {
      this.simStartMs = performance.now();
    }
  }

  async connectPolarBle(): Promise<void> {
    this.stopSimulator();
    this.intentionalDisconnect = false;

    const nav = navigator as NavigatorWithBluetooth;
    if (!nav.bluetooth) {
      this.callbacks.onStatusChange(
        'disconnected',
        null,
        'Web Bluetooth is unavailable. Open BeatYield in desktop Chrome or Edge on http://localhost.',
      );
      return;
    }

    try {
      this.callbacks.onStatusChange('connecting', null);
      const device = await nav.bluetooth.requestDevice({
        filters: [{ services: ['heart_rate'] }],
      });

      this.device = device;
      device.addEventListener('gattserverdisconnected', this.handleGattDisconnected);
      await this.establishGattSubscription(device);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Bluetooth connection cancelled';
      this.callbacks.onStatusChange('disconnected', null, msg);
    }
  }

  startSimulator(): void {
    this.disconnectBleOnly();
    this.simStartMs = performance.now();
    this.callbacks.onStatusChange('simulated', 'Polar H10 Simulator');

    const emitSimTick = () => {
      const elapsedSec = (performance.now() - this.simStartMs) / 1000;
      let targetBpm: number;

      if (!this.simInWorkout) {
        // Idle pre-workout resting pulse ~74 BPM
        targetBpm = 74 + Math.sin(elapsedSec * 0.7) * 2.5;
      } else {
        // Realistic EMOM sawtooth wave: work spike first 24s of minute + exponential recovery + slight cardiac drift
        const secInMin = elapsedSec % 60;
        const roundIndex = Math.floor(elapsedSec / 60);
        const drift = Math.min(14, roundIndex * 0.65);
        const workWave =
          secInMin < 24
            ? 122 + (secInMin / 24) * 26
            : 148 * Math.exp(-(secInMin - 24) / 95) + 120 * (1 - Math.exp(-(secInMin - 24) / 95));
        targetBpm = workWave + drift + Math.sin(elapsedSec * 1.1) * 1.6;
      }

      const bpm = Math.round(Math.max(55, Math.min(190, targetBpm)));
      const baseRr = (60 / bpm) * 1000;
      const jitter = (Math.random() - 0.5) * 18;

      this.callbacks.onSample({
        bpm,
        rrIntervalsMs: [Number((baseRr + jitter).toFixed(1))],
        sensorContactDetected: true,
        timestampMs: performance.now(),
      });
    };

    emitSimTick();
    this.simTimer = window.setInterval(emitSimTick, 1000);
  }

  disconnect(): void {
    this.stopSimulator();
    this.disconnectBleOnly();
    this.callbacks.onStatusChange('disconnected', null);
  }

  private stopSimulator(): void {
    if (this.simTimer !== null) {
      window.clearInterval(this.simTimer);
      this.simTimer = null;
    }
  }

  private disconnectBleOnly(): void {
    this.intentionalDisconnect = true;
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.characteristic) {
      this.characteristic.removeEventListener(
        'characteristicvaluechanged',
        this.handleCharacteristicValueChanged,
      );
      this.characteristic = null;
    }
    if (this.device) {
      this.device.removeEventListener('gattserverdisconnected', this.handleGattDisconnected);
      if (this.device.gatt?.connected) {
        this.device.gatt.disconnect();
      }
      this.device = null;
    }
  }

  private async establishGattSubscription(device: BluetoothDeviceLike): Promise<void> {
    if (!device.gatt) {
      throw new Error('Selected Bluetooth device does not expose a GATT server.');
    }
    const server = await device.gatt.connect();
    const service = await server.getPrimaryService('heart_rate');
    const characteristic = await service.getCharacteristic('heart_rate_measurement');

    characteristic.addEventListener(
      'characteristicvaluechanged',
      this.handleCharacteristicValueChanged,
    );
    await characteristic.startNotifications();
    this.characteristic = characteristic;
    this.callbacks.onStatusChange('connected', device.name || 'Polar HR Strap');
  }

  private handleCharacteristicValueChanged = (event: Event): void => {
    const target = event.target as BluetoothRemoteGATTCharacteristicLike | null;
    if (!target?.value) return;
    try {
      const parsed = parseHeartRateMeasurement(target.value);
      if (parsed.bpm > 0) {
        this.callbacks.onSample({
          bpm: parsed.bpm,
          rrIntervalsMs: parsed.rrIntervalsMs,
          sensorContactDetected: parsed.sensorContactDetected,
          timestampMs: performance.now(),
        });
      }
    } catch {
      // Ignore malformed single BLE packet
    }
  };

  private handleGattDisconnected = (): void => {
    if (this.intentionalDisconnect || !this.device) return;
    const name = this.device.name || 'Polar HR Strap';
    this.callbacks.onStatusChange('reconnecting', name);
    this.scheduleReconnect(0);
  };

  private scheduleReconnect(attempt: number): void {
    if (this.intentionalDisconnect || !this.device) return;
    const delayMs = Math.min(4000, 600 * 1.6 ** Math.min(attempt, 5));
    this.reconnectTimer = window.setTimeout(async () => {
      if (this.intentionalDisconnect || !this.device) return;
      try {
        await this.establishGattSubscription(this.device);
      } catch {
        this.scheduleReconnect(attempt + 1);
      }
    }, delayMs);
  }
}
