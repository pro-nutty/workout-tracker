/**
 * Cross-platform hardware & OS adapter contracts shared between
 * Web (Web Bluetooth, Web Audio, Screen Wake Lock) and
 * React Native Expo (react-native-ble-plx, native audio session, expo-keep-awake).
 */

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

export interface HeartRateTransport {
  setWorkoutActive(active: boolean): void;
  connectPolarBle(): Promise<void>;
  startSimulator(): void;
  startMindSimulator(mode: 'breath' | 'meditation', breathBpm?: number): void;
  updateMindSimulator(mode: 'breath' | 'meditation', breathBpm: number): void;
  disconnect(): void;
}

export interface WakeLockAdapter {
  acquire(): Promise<void>;
  release(): Promise<void>;
}

export interface EmomAudioCuePlayer {
  muted: boolean;
  unlock(): void;
  playCountdownTick(): void;
  playRoundTurnover(): void;
  playSessionComplete(): void;
}
