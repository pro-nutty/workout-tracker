import type { EmomAudioCuePlayer } from '../../shared/platform.ts';

class EmomAudioEngine implements EmomAudioCuePlayer {
  private ctx: AudioContext | null = null;
  muted = false;

  unlock(): void {
    if (typeof window === 'undefined') return;
    if (!this.ctx) {
      const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (AudioCtx) {
        this.ctx = new AudioCtx();
      }
    }
    if (this.ctx && this.ctx.state === 'suspended') {
      void this.ctx.resume();
    }
  }

  playCountdownTick(): void {
    if (this.muted) return;
    this.playTone(660, 0.085, 'triangle', 0.22);
  }

  playRoundTurnover(): void {
    if (this.muted) return;
    this.playTone(987.77, 0.1, 'sine', 0.28, 0);
    this.playTone(1318.51, 0.2, 'sine', 0.32, 0.09);
  }

  playSessionComplete(): void {
    if (this.muted) return;
    const notes = [523.25, 659.25, 783.99, 1046.5];
    notes.forEach((freq, idx) => {
      this.playTone(freq, 0.18, 'sine', 0.28, idx * 0.11);
    });
  }

  private playTone(
    frequency: number,
    durationSec: number,
    type: OscillatorType,
    peakGain: number,
    delaySec = 0,
  ): void {
    this.unlock();
    if (!this.ctx) return;

    const now = this.ctx.currentTime + delaySec;
    const osc = this.ctx.createOscillator();
    const gain = this.ctx.createGain();

    osc.type = type;
    osc.frequency.setValueAtTime(frequency, now);

    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(peakGain, now + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + durationSec);

    osc.connect(gain);
    gain.connect(this.ctx.destination);

    osc.start(now);
    osc.stop(now + durationSec + 0.02);
  }
}

export const emomAudio = new EmomAudioEngine();
