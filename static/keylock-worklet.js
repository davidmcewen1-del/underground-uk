// Keylock for the Decks: a pitch shifter on the audio thread. The deck plays its track faster
// or slower (which moves the pitch, like vinyl); this shifts the pitch back by `ratio`.
// How: the sound goes into a short delay line and is read out at `ratio` times the speed it's
// written. The read point drifts; before it runs out of room it hops a few milliseconds back
// or forward, to the spot where the waveform matches best (found by correlation), with a short
// crossfade, so the splice is smooth. ratio = 1 passes the sound through, just delayed.
// It reports its current delay to the page, so the decks can allow for it when syncing.
class Keylock extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [{ name: "ratio", defaultValue: 1, minValue: 0.5, maxValue: 2, automationRate: "k-rate" }];
  }

  constructor() {
    super();
    const k = sampleRate / 44100;
    this.N = 8192;                                  // delay line length (a power of two)
    this.buf = [new Float32Array(this.N), new Float32Array(this.N)];
    this.W = Math.round(256 * k);                   // correlation window
    this.X = Math.round(384 * k);                   // crossfade
    this.Jmin = Math.round(220 * k);                // hop sizes to try (5-20 ms)
    this.Jmax = Math.round(880 * k);
    this.dLow = this.W + this.X + 64;               // the read point stays this far behind...
    this.dHigh = this.dLow + this.Jmax + this.X;    // ...and no further than this
    this.w = 0;                                     // samples written so far
    this.r = -(this.dLow + (this.Jmax >> 1));       // read point (fractional, same count)
    this.r2 = 0; this.fade = 0;                     // second read point during a crossfade
    this.blocks = 0;
    this.port.onmessage = (e) => { if (e.data === "reset") this.r = this.w - (this.dLow + (this.Jmax >> 1)); };
  }

  read(ch, pos) {
    const i = Math.floor(pos), f = pos - i, m = this.N - 1, b = this.buf[ch];
    return b[i & m] + (b[(i + 1) & m] - b[i & m]) * f;
  }

  // The hop (in samples, + forward / - back) whose sound best matches what's playing now.
  bestHop(dir) {
    const m = this.N - 1, a = this.buf[0], b = this.buf[1], from = Math.floor(this.r);
    let best = dir * this.Jmin, bestScore = -Infinity;
    for (let j = this.Jmin; j <= this.Jmax; j += 2) {
      const to = from + dir * j;
      if (dir > 0 && this.w - (to + this.W + this.X) < 64) break;   // not written yet
      let dot = 0, energy = 1e-9;
      for (let i = 0; i < this.W; i += 2) {
        const x = a[(from + i) & m] + b[(from + i) & m], y = a[(to + i) & m] + b[(to + i) & m];
        dot += x * y; energy += y * y;
      }
      const score = dot / Math.sqrt(energy);
      if (score > bestScore) { bestScore = score; best = dir * j; }
    }
    return best;
  }

  process(inputs, outputs, params) {
    const input = inputs[0], output = outputs[0];
    const n = output[0].length, ratio = params.ratio[0], m = this.N - 1;
    const inL = input[0], inR = input[1] || input[0];
    for (let i = 0; i < n; i++) {
      this.buf[0][this.w & m] = inL ? inL[i] : 0;
      this.buf[1][this.w & m] = inR ? inR[i] : 0;
      this.w++;
      if (!this.fade) {
        const d = this.w - this.r;
        if (d < this.dLow && ratio > 1) { this.r2 = this.r + this.bestHop(-1); this.fade = this.X; }
        else if (d > this.dHigh && ratio < 1) { this.r2 = this.r + this.bestHop(1); this.fade = this.X; }
        else if (d < 8 || d > this.N - 8) this.r = this.w - (this.dLow + (this.Jmax >> 1)); // safety
      }
      for (let c = 0; c < output.length; c++) {
        const ch = Math.min(c, 1);
        let v = this.read(ch, this.r);
        if (this.fade) { const g = this.fade / this.X; v = v * g + this.read(ch, this.r2) * (1 - g); }
        output[c][i] = v;
      }
      this.r += ratio;
      if (this.fade) {
        this.r2 += ratio;
        if (--this.fade === 0) this.r = this.r2;
      }
    }
    if (++this.blocks % 4 === 0) this.port.postMessage({ d: this.w - this.r, frame: currentFrame + n, ratio });
    return true;
  }
}
registerProcessor("keylock", Keylock);

// The mix recorder's tap: passes the master's sound to the page in blocks of 8192 frames (left, right),
// which hands them to the MP3 encoder (mp3-worker.js).
class RecTap extends AudioWorkletProcessor {
  constructor() {
    super();
    this.on = true; this.n = 0; this.size = 8192;
    this.l = new Float32Array(this.size); this.r = new Float32Array(this.size);
    this.port.onmessage = (e) => { if (e.data === "stop") { this.send(); this.on = false; this.port.postMessage({ t: "end" }); } };
  }
  send() {
    if (!this.n) return;
    const l = this.l.slice(0, this.n), r = this.r.slice(0, this.n);
    this.port.postMessage({ t: "pcm", l, r }, [l.buffer, r.buffer]);
    this.n = 0;
  }
  process(inputs) {
    if (!this.on) return false;
    const inp = inputs[0];
    const L = inp[0], R = inp[1] || inp[0];
    const len = L ? L.length : 128;
    for (let i = 0; i < len; i++) {
      this.l[this.n] = L ? L[i] : 0; this.r[this.n] = R ? R[i] : 0;
      if (++this.n === this.size) this.send();
    }
    return true;
  }
}
registerProcessor("rec-tap", RecTap);
