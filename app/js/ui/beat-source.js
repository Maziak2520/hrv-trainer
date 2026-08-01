// One place that produces beats, whatever they come from.
//
// Either the real sensor over Web Bluetooth, or the simulator. The rest of the UI never has to
// know which — but the user always does: `simulated` is surfaced on every screen that shows a
// number derived from it, because a synthetic heart rate that looked real would make the whole
// record worthless.

import { HeartRateSensor } from '../ble.js';
import { playSimulation } from '../sim.js';

const SIM_BASE = Object.freeze({
  durationSec: 5400,        // longer than any protocol, so the beats do not run out mid-session
  meanHR: 62,               // this subject's resting rate, mid-July 2026
  breathingRateBpm: 5.5,
  resonanceRateBpm: 5.5,
  rsaAmplitudeMs: 90,
  pttAmplitudeMs: 12,       // the finger-PPG transit-time artifact, plan section 2
  missedBeatRate: 0.003,    // a few flagged beats, so the artifact marks are exercised
  seed: 20260731
});

export class BeatSource extends EventTarget {
  constructor() {
    super();
    this.mode = 'none';               // 'none' | 'sensor' | 'sim'
    this.sensor = null;
    this.state = 'disconnected';
    this.detail = null;
    this.lastHeartRate = null;
    this.lastBeatAt = null;
    this.batteryLevel = null;
    this.deviceName = null;
    this.simProfile = { ...SIM_BASE };
    this._stopSim = null;
  }

  static get bluetoothSupported() { return HeartRateSensor.supported; }

  get simulated() { return this.mode === 'sim'; }

  /** Are beats actually arriving (or about to)? */
  get live() {
    if (this.mode === 'sim') return true;
    return this.mode === 'sensor' && this.state === 'connected';
  }

  _emitStatus(state, detail = null) {
    this.state = state;
    this.detail = detail;
    this.dispatchEvent(new CustomEvent('status', { detail: { state, detail, mode: this.mode, simulated: this.simulated } }));
  }

  _emitBeat(packet) {
    if (Number.isFinite(packet.heartRate)) this.lastHeartRate = packet.heartRate;
    this.lastBeatAt = performance.now();
    this.dispatchEvent(new CustomEvent('rr', { detail: packet }));
  }

  // --- sensor ---------------------------------------------------------------

  async connectSensor() {
    this.stopSimulation();
    if (!this.sensor) {
      this.sensor = new HeartRateSensor();
      this.sensor.addEventListener('rr', (e) => this._emitBeat(e.detail));
      this.sensor.addEventListener('status', (e) => {
        if (this.mode !== 'sensor') return;
        this.deviceName = this.sensor.device?.name ?? this.deviceName;
        this._emitStatus(e.detail.state, e.detail.detail);
      });
      this.sensor.addEventListener('battery', (e) => {
        this.batteryLevel = e.detail.level;
        this.dispatchEvent(new CustomEvent('battery', { detail: e.detail }));
      });
      this.sensor.addEventListener('stall', (e) => {
        if (this.mode === 'sensor') this.dispatchEvent(new CustomEvent('stall', { detail: e.detail }));
      });
    }
    this.mode = 'sensor';
    await this.sensor.connect();
    this.deviceName = this.sensor.device?.name ?? null;
    return this.sensor.device;
  }

  async disconnectSensor() {
    if (this.sensor) await this.sensor.disconnect();
    if (this.mode === 'sensor') {
      this.mode = 'none';
      this._emitStatus('disconnected');
    }
  }

  // --- simulation ----------------------------------------------------------

  startSimulation(profile = {}) {
    if (this.mode === 'sensor') this.disconnectSensor().catch(() => {});
    this.simProfile = { ...SIM_BASE, ...profile };
    this._restartSim();
    this.mode = 'sim';
    this._emitStatus('simulating', 'synthetic beats, not from a body');
  }

  /** Change what the simulated body is doing — used when a session sets a different pace. */
  setSimProfile(profile) {
    this.simProfile = { ...this.simProfile, ...profile };
    if (this.mode !== 'sim') return;
    this._restartSim();
  }

  _restartSim() {
    if (this._stopSim) this._stopSim();
    this._stopSim = playSimulation((packet) => this._emitBeat(packet), this.simProfile);
  }

  stopSimulation() {
    if (this._stopSim) this._stopSim();
    this._stopSim = null;
    if (this.mode === 'sim') {
      this.mode = 'none';
      this._emitStatus('disconnected');
    }
  }

  describe() {
    if (this.mode === 'sim') return 'Simulated data';
    if (this.mode === 'sensor') {
      switch (this.state) {
        case 'connected': return this.deviceName ? `Connected: ${this.deviceName}` : 'Connected';
        case 'connecting': return 'Connecting…';
        case 'requesting': return 'Choose your sensor in the browser dialog';
        case 'reconnecting': return 'Connection dropped — reconnecting';
        default: return 'Not connected';
      }
    }
    return 'No sensor';
  }
}
