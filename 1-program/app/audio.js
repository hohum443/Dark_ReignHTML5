// AudioWorklet: plays the emulator's mix from a shared ring of 16-bit stereo frames (written by worker.js).
// hdr[0] = frames written, hdr[1] = frames read. If the context runs at another rate, frames are stepped.
class DkrtAudio extends AudioWorkletProcessor {
  constructor(o) {
    super();
    this.ring = o.processorOptions.ring; this.hdr = o.processorOptions.hdr;
    this.step = o.processorOptions.rate / sampleRate; this.frac = 0;
  }
  process(_in, out) {
    const L = out[0][0], R = out[0][1] || out[0][0], cap = this.ring.length / 2;
    let w = Atomics.load(this.hdr, 0), r = Atomics.load(this.hdr, 1);
    for (let i = 0; i < L.length; i++) {
      if (r >= w) { L[i] = R[i] = 0; continue; }          // underrun: silence
      const k = (r % cap) * 2;
      L[i] = this.ring[k] / 32768; R[i] = this.ring[k + 1] / 32768;
      this.frac += this.step;
      while (this.frac >= 1) { this.frac -= 1; r++; }
    }
    if (w - r > cap) r = w - cap;                           // writer lapped us: skip ahead
    Atomics.store(this.hdr, 1, r);
    return true;
  }
}
registerProcessor('dkrt-audio', DkrtAudio);
