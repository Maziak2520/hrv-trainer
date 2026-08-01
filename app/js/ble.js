// Web Bluetooth client for the standard Heart Rate Service.
//
// CorSense implements the standard profile, so this is not device-specific -- except for one
// quirk that is: CorSense reports an internal status code in the Energy Expended field. If the
// flags byte is misread, that value is consumed as an RR interval and one garbage interval
// enters EVERY packet. That failure mode looks like stable data and would silently inflate
// RMSSD forever, so the parser is a pure function with byte-level tests.

import { SESSION } from './config.js';

export const HEART_RATE_SERVICE = 0x180d;
export const HEART_RATE_MEASUREMENT = 0x2a37;
export const BATTERY_SERVICE = 0x180f;
export const BATTERY_LEVEL = 0x2a19;

/**
 * Parse a Heart Rate Measurement characteristic value.
 *
 * Layout per the Bluetooth SIG specification:
 *   byte 0      flags
 *                 bit 0  heart rate is uint16 (else uint8)
 *                 bit 1  sensor contact detected
 *                 bit 2  sensor contact supported
 *                 bit 3  energy expended field present
 *                 bit 4  one or more RR interval fields present
 *   then        heart rate (uint8 or uint16 LE)
 *   then        energy expended (uint16 LE) if bit 3
 *   then        RR intervals (uint16 LE each), in units of 1/1024 s
 *
 * @param {DataView} value
 */
export function parseHeartRateMeasurement(value) {
  if (!value || value.byteLength < 2) {
    return { ok: false, reason: 'packet too short', rrIntervalsMs: [] };
  }
  const flags = value.getUint8(0);
  const hrIs16 = (flags & 0x01) !== 0;
  const contactSupported = (flags & 0x04) !== 0;
  const contactDetected = (flags & 0x02) !== 0;
  const energyPresent = (flags & 0x08) !== 0;
  const rrPresent = (flags & 0x10) !== 0;

  let offset = 1;
  let heartRate;
  if (hrIs16) {
    if (value.byteLength < offset + 2) return { ok: false, reason: 'truncated heart rate', rrIntervalsMs: [] };
    heartRate = value.getUint16(offset, true);
    offset += 2;
  } else {
    heartRate = value.getUint8(offset);
    offset += 1;
  }

  // Consumed and kept separate. On CorSense this carries a device status code, not kilojoules,
  // and under no circumstances is it an RR interval.
  let energyExpended = null;
  if (energyPresent) {
    if (value.byteLength < offset + 2) return { ok: false, reason: 'truncated energy field', rrIntervalsMs: [] };
    energyExpended = value.getUint16(offset, true);
    offset += 2;
  }

  const rrIntervalsMs = [];
  if (rrPresent) {
    // An odd number of bytes left where 16-bit intervals should be means the packet
    // boundary was lost, so nothing after the heart rate can be trusted to be aligned --
    // including the intervals already decoded. Refusing the whole packet is the same call
    // as for a truncated energy field: a wrong RR interval is far worse than a dropped one,
    // because it enters the record looking like a real beat. The caller logs a bad packet.
    if ((value.byteLength - offset) % 2 !== 0) {
      return { ok: false, reason: 'truncated RR field', rrIntervalsMs: [] };
    }
    while (offset + 2 <= value.byteLength) {
      const raw = value.getUint16(offset, true);
      offset += 2;
      rrIntervalsMs.push((raw * 1000) / 1024);
    }
  }

  return {
    ok: true,
    flags,
    heartRate,
    energyExpended,
    rrIntervalsMs,
    rrPresent,
    contactSupported,
    contactDetected,
    trailingBytes: value.byteLength - offset
  };
}

/**
 * Live sensor connection.
 *
 * Emits: 'rr' {intervalsMs, heartRate, receivedAt}, 'status' {state, detail},
 * 'stall' when no packet has arrived for SESSION.rrTimeoutSec, 'battery' {level}.
 *
 * Reconnection needs a user gesture the first time; afterwards `navigator.bluetooth.getDevices()`
 * can return the remembered device, so a dropout mid-session can be recovered without another
 * chooser dialog in most cases.
 */
export class HeartRateSensor extends EventTarget {
  constructor() {
    super();
    this.device = null;
    this.characteristic = null;
    this.state = 'disconnected';
    this._stallTimer = null;
    this._reconnectAttempt = 0;
    this._intentionalDisconnect = false;
    this._onDisconnected = this._onDisconnected.bind(this);
    this._onValueChanged = this._onValueChanged.bind(this);
  }

  static get supported() {
    return typeof navigator !== 'undefined' && !!navigator.bluetooth;
  }

  _setState(state, detail = null) {
    this.state = state;
    this.dispatchEvent(new CustomEvent('status', { detail: { state, detail } }));
  }

  /** Must be called from a user gesture. */
  async connect() {
    if (!HeartRateSensor.supported) {
      throw new Error('Web Bluetooth is not available. Use Chrome or Edge on desktop or Android — Safari and Firefox do not support it.');
    }
    this._intentionalDisconnect = false;
    this._setState('requesting');

    this.device = await navigator.bluetooth.requestDevice({
      filters: [{ services: [HEART_RATE_SERVICE] }],
      optionalServices: [BATTERY_SERVICE]
    });
    this.device.addEventListener('gattserverdisconnected', this._onDisconnected);
    await this._attach();
    try {
      localStorage.setItem('hrv.lastDeviceName', this.device.name ?? '');
    } catch { /* private mode, not important */ }
    return this.device;
  }

  /** Reconnect to an already-permitted device without the chooser, where the browser allows it. */
  async reconnectKnown() {
    if (!navigator.bluetooth?.getDevices) return false;
    const known = await navigator.bluetooth.getDevices();
    if (!known.length) return false;
    const wanted = localStorage.getItem('hrv.lastDeviceName');
    this.device = known.find((d) => d.name === wanted) ?? known[0];
    this.device.addEventListener('gattserverdisconnected', this._onDisconnected);
    await this._attach();
    return true;
  }

  async _attach() {
    this._setState('connecting', this.device?.name ?? null);
    const server = await this.device.gatt.connect();
    const service = await server.getPrimaryService(HEART_RATE_SERVICE);
    this.characteristic = await service.getCharacteristic(HEART_RATE_MEASUREMENT);
    await this.characteristic.startNotifications();
    this.characteristic.addEventListener('characteristicvaluechanged', this._onValueChanged);
    this._reconnectAttempt = 0;
    this._setState('connected', this.device?.name ?? null);
    this._armStallTimer();
    this._readBattery(server).catch(() => {});
  }

  async _readBattery(server) {
    const service = await server.getPrimaryService(BATTERY_SERVICE);
    const ch = await service.getCharacteristic(BATTERY_LEVEL);
    const v = await ch.readValue();
    this.dispatchEvent(new CustomEvent('battery', { detail: { level: v.getUint8(0) } }));
  }

  _onValueChanged(event) {
    const parsed = parseHeartRateMeasurement(event.target.value);
    this._armStallTimer();
    if (!parsed.ok) {
      this.dispatchEvent(new CustomEvent('status', { detail: { state: this.state, detail: `bad packet: ${parsed.reason}` } }));
      return;
    }
    this.dispatchEvent(new CustomEvent('rr', {
      detail: {
        intervalsMs: parsed.rrIntervalsMs,
        heartRate: parsed.heartRate,
        contactDetected: parsed.contactSupported ? parsed.contactDetected : null,
        receivedAt: performance.now()
      }
    }));
  }

  _armStallTimer() {
    clearTimeout(this._stallTimer);
    this._stallTimer = setTimeout(() => {
      // No beats means the clip moved or the finger is cold. Better to stop and say so than to
      // accumulate a hole and keep reporting confident numbers over it.
      this.dispatchEvent(new CustomEvent('stall', { detail: { afterSec: SESSION.rrTimeoutSec } }));
    }, SESSION.rrTimeoutSec * 1000);
  }

  _onDisconnected() {
    clearTimeout(this._stallTimer);
    this.characteristic = null;
    if (this._intentionalDisconnect) {
      this._setState('disconnected');
      return;
    }
    this._setState('reconnecting');
    this._scheduleReconnect();
  }

  _scheduleReconnect() {
    const backoff = SESSION.reconnectBackoffMs;
    if (this._reconnectAttempt >= backoff.length) {
      this._setState('disconnected', 'gave up reconnecting — press connect');
      return;
    }
    const wait = backoff[this._reconnectAttempt++];
    setTimeout(async () => {
      if (this._intentionalDisconnect) return;
      try {
        await this._attach();
      } catch (err) {
        this._setState('reconnecting', err.message);
        this._scheduleReconnect();
      }
    }, wait);
  }

  async disconnect() {
    this._intentionalDisconnect = true;
    clearTimeout(this._stallTimer);
    try {
      if (this.characteristic) {
        this.characteristic.removeEventListener('characteristicvaluechanged', this._onValueChanged);
        await this.characteristic.stopNotifications().catch(() => {});
      }
      if (this.device?.gatt?.connected) this.device.gatt.disconnect();
    } finally {
      this.characteristic = null;
      this._setState('disconnected');
    }
  }
}
