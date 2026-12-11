export interface ParsedHeartRatePacket {
  bpm: number;
  sensorContactDetected: boolean | null;
  energyExpendedKj?: number;
  /** Raw RR intervals in 1/1024 second units as transmitted by Polar H9/H10 */
  rrIntervalsRaw1024: number[];
  /** RR intervals converted to milliseconds */
  rrIntervalsMs: number[];
}

/**
 * Parses a standard Bluetooth GATT Heart Rate Measurement packet (Characteristic 0x2A37).
 * Compliant with Bluetooth SIG GATT Specification Supplement for Polar H9/H10 and other BLE HR straps.
 */
export function parseHeartRateMeasurement(view: DataView): ParsedHeartRatePacket {
  if (view.byteLength < 2) {
    throw new Error(`Invalid Heart Rate Measurement packet length: ${view.byteLength}`);
  }

  const flags = view.getUint8(0);
  const isUint16Bpm = (flags & 0x01) !== 0;
  const sensorContactSupported = (flags & 0x04) !== 0;
  const sensorContactDetected = sensorContactSupported ? (flags & 0x02) !== 0 : null;
  const hasEnergyExpended = (flags & 0x08) !== 0;
  const hasRrIntervals = (flags & 0x10) !== 0;

  let offset = 1;
  let bpm: number;

  if (isUint16Bpm) {
    if (view.byteLength < offset + 2) {
      throw new Error('Truncated uint16 BPM in Heart Rate packet');
    }
    bpm = view.getUint16(offset, true);
    offset += 2;
  } else {
    bpm = view.getUint8(offset);
    offset += 1;
  }

  let energyExpendedKj: number | undefined;
  if (hasEnergyExpended) {
    if (view.byteLength >= offset + 2) {
      energyExpendedKj = view.getUint16(offset, true);
      offset += 2;
    }
  }

  const rrIntervalsRaw1024: number[] = [];
  const rrIntervalsMs: number[] = [];

  if (hasRrIntervals) {
    while (offset + 2 <= view.byteLength) {
      const raw = view.getUint16(offset, true);
      offset += 2;
      if (raw > 0) {
        rrIntervalsRaw1024.push(raw);
        rrIntervalsMs.push(Number(((raw / 1024) * 1000).toFixed(2)));
      }
    }
  }

  return {
    bpm,
    sensorContactDetected,
    energyExpendedKj,
    rrIntervalsRaw1024,
    rrIntervalsMs,
  };
}
