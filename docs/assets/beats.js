// Beat tracking for the Decks, run in the browser on the whole decoded track.
// 1. Onset strength: rises in loudness, full band plus a low band (kick drums), ~5.8 ms frames.
// 2. Tempo: the analysed BPM if there is one, else autocorrelation (70-180 BPM), then refined
//    with a comb over the whole track.
// 3. Beats: dynamic programming (Ellis 2007), so the beats follow a live drummer's drift, then
//    smoothed with a running straight-line fit to take out frame jitter.
// 4. Bar 1: the beat position (of four) with the most kick.
(function (root) {
  "use strict";

  // Band-pass biquad (RBJ), as coefficients for direct form I.
  function bandpass(sr, f, q) {
    const w = (2 * Math.PI * f) / sr, al = Math.sin(w) / (2 * q), a0 = 1 + al;
    return [al / a0, 0, -al / a0, (-2 * Math.cos(w)) / a0, (1 - al) / a0];
  }

  // Onset strength: half-wave rectified rise in log energy in five bands (a cheap spectral
  // flux), worked on a 4x downsampled mono signal. Also the kick band's own rise, for bar 1.
  function onsets(channels, sr, hop) {
    const down = 4, dsr = sr / down, n = Math.floor(channels[0].length / down);
    const x = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      let v = 0;
      for (let k = 0; k < down; k++) for (let c = 0; c < channels.length; c++) v += channels[c][i * down + k];
      x[i] = v / (down * channels.length);
    }
    const centres = [70, 200, 600, 1800, 4000];
    const bands = centres.map((f) => bandpass(dsr, Math.min(f, dsr * 0.45), 1.0));
    const dhop = hop / down, frames = Math.floor(n / dhop);
    const energy = centres.map(() => new Float32Array(frames));
    bands.forEach((co, bi) => {
      const [b0, b1, b2, a1, a2] = co, e = energy[bi];
      let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
      for (let f = 0; f < frames; f++) {
        let sum = 0;
        for (let i = Math.round(f * dhop), end = Math.round((f + 1) * dhop); i < end; i++) {
          const v = x[i], y = b0 * v + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
          x2 = x1; x1 = v; y2 = y1; y1 = y;
          sum += y * y;
        }
        e[f] = Math.log(1 + 10000 * sum);
      }
    });
    const on = new Float32Array(frames), kick = new Float32Array(frames);
    for (let f = 1; f < frames; f++) {
      let s = 0;
      for (let bi = 0; bi < bands.length; bi++) s += Math.max(0, energy[bi][f] - energy[bi][f - 1]);
      on[f] = s;
      kick[f] = Math.max(0, energy[0][f] - energy[0][f - 1]);
    }
    const w = Math.round((0.5 * sr) / hop), out = new Float32Array(frames);
    let sum = 0;
    for (let f = 0; f < frames; f++) {
      sum += on[f];
      if (f >= w) sum -= on[f - w];
      out[f] = Math.max(0, on[f] - sum / Math.min(f + 1, w));
    }
    let sd = 0;
    for (let f = 0; f < frames; f++) sd += out[f] * out[f];
    sd = Math.sqrt(sd / frames) || 1;
    for (let f = 0; f < frames; f++) out[f] /= sd;
    return { on: out, kick };
  }

  // How well a straight grid of period P (frames) fits, at its best phase.
  function comb(on, P) {
    let best = -1, bestPhase = 0;
    const steps = Math.max(1, Math.floor(P));
    for (let ph = 0; ph < steps; ph++) {
      let s = 0;
      for (let t = ph; t < on.length - 1; t += P) {
        const i = Math.floor(t), fr = t - i;
        s += on[i] * (1 - fr) + on[i + 1] * fr;
      }
      if (s > best) { best = s; bestPhase = ph; }
    }
    return { score: best, phase: bestPhase };
  }

  function tempo(on, fps, prior) {
    const toP = (bpm) => (fps * 60) / bpm;
    let P;
    if (prior) P = toP(prior);
    else {
      // Autocorrelation over 70-180 BPM, leaning gently towards 120.
      let best = -Infinity;
      const N = on.length;
      for (let lag = Math.floor(toP(180)); lag <= Math.ceil(toP(70)); lag++) {
        let s = 0;
        for (let i = 0; i + lag < N; i++) s += on[i] * on[i + lag];
        const bpm = (fps * 60) / lag, lean = Math.exp(-0.5 * Math.pow(Math.log2(bpm / 120) / 0.9, 2));
        if (s * lean > best) { best = s * lean; P = lag; }
      }
    }
    // Follow the beats loosely and take the typical gap: robust when the tempo wanders.
    const loose = track(on, P, 100);
    if (loose.length > 16) {
      const gaps = loose.slice(1).map((f, i) => f - loose[i]).sort((x, y) => x - y);
      const typical = gaps[Math.floor(gaps.length / 2)];
      if (typical > P * 0.6 && typical < P * 1.6) P = typical;
    }
    // Then the best straight grid near it: ±1.5% in 0.02-frame steps, then ±0.03 in 0.002.
    let bestP = P, bestS = -1;
    for (let p = P * 0.985; p <= P * 1.015; p += 0.02) { const c = comb(on, p).score; if (c > bestS) { bestS = c; bestP = p; } }
    const coarse = bestP;
    for (let p = coarse - 0.03; p <= coarse + 0.03; p += 0.002) { const c = comb(on, p).score; if (c > bestS) { bestS = c; bestP = p; } }
    return bestP;
  }

  function track(on, P, tightness) {
    const N = on.length, C = new Float32Array(N), back = new Int32Array(N).fill(-1);
    const lo = Math.max(1, Math.round(P / 2)), hi = Math.round(P * 2);
    const pen = new Float32Array(hi + 1);
    for (let d = lo; d <= hi; d++) pen[d] = -tightness * Math.pow(Math.log(d / P), 2);
    for (let t = 0; t < N; t++) {
      let best = -Infinity, arg = -1;
      for (let d = lo; d <= hi && t - d >= 0; d++) {
        const v = C[t - d] + pen[d];
        if (v > best) { best = v; arg = t - d; }
      }
      if (arg >= 0 && best > 0) { C[t] = on[t] + best; back[t] = arg; } else C[t] = on[t];
    }
    // End on the best-scoring beat in the last beat's worth of frames.
    let end = N - 1;
    for (let t = Math.max(0, N - Math.round(P)); t < N; t++) if (C[t] > C[end]) end = t;
    const beats = [];
    for (let t = end; t >= 0; t = back[t]) { beats.push(t); if (back[t] < 0) break; }
    return beats.reverse();
  }

  // Sub-frame position of each beat (parabola through the onset peak), then a running
  // straight-line fit over 9 beats.
  function refine(on, frames, half) {
    half = half || 4;
    const raw = frames.map((f) => {
      const a = on[f - 1] || 0, b = on[f] || 0, c = on[f + 1] || 0, den = a - 2 * b + c;
      return den < 0 ? f + Math.max(-0.5, Math.min(0.5, (0.5 * (a - c)) / den)) : f;
    });
    const out = new Float64Array(raw.length);
    for (let i = 0; i < raw.length; i++) {
      const s = Math.max(0, i - half), e = Math.min(raw.length - 1, i + half), n = e - s + 1;
      let mx = 0, my = 0;
      for (let k = s; k <= e; k++) { mx += k; my += raw[k]; }
      mx /= n; my /= n;
      let sxy = 0, sxx = 0;
      for (let k = s; k <= e; k++) { sxy += (k - mx) * (raw[k] - my); sxx += (k - mx) * (k - mx); }
      out[i] = my + (sxx ? sxy / sxx : 0) * (i - mx);
    }
    return out;
  }

  // How well beats (in seconds) land on the onsets: the average onset strength at them.
  function fitScore(on, fps, beats) {
    let s = 0;
    for (const b of beats) {
      const f = b * fps, i = Math.floor(f), fr = f - i;
      s += (on[i] || 0) * (1 - fr) + (on[i + 1] || 0) * fr;
    }
    return beats.length ? s / beats.length : 0;
  }

  // From a straight grid, let each beat move to the nearest strong onset within ±6% of a
  // beat, then smooth over ±8 beats: follows a drummer's drift without frame-to-frame jitter.
  function follow(on, P, phase) {
    const out = [];
    const reach = Math.max(1, Math.round(P * 0.06));
    for (let t = phase; t < on.length - 1; t += P) {
      const c = Math.round(t);
      let best = c, bv = -1;
      for (let f = c - reach; f <= c + reach; f++) if ((on[f] || 0) > bv) { bv = on[f] || 0; best = f; }
      out.push(bv > 0.5 ? best : t); // weak onsets: keep the grid position
    }
    return out;
  }

  // channels: array of Float32Array (one per channel); prior: BPM from the analysis, or 0.
  function analyse(channels, sr, prior) {
    const hop = Math.round(sr / 172);
    const fps = sr / hop;
    const { on, kick } = onsets(channels, sr, hop);
    // Tempo from the analysis and from scratch: keep the one whose grid fits the track better.
    const options = [tempo(on, fps, 0)];
    if (prior) options.push(tempo(on, fps, prior));
    const gridFit = (p) => { const c = comb(on, p); return c.score / Math.max(1, (on.length - c.phase) / p); };
    const P = options.reduce((best, p) => (gridFit(p) > gridFit(best) ? p : best));
    const phase = comb(on, P).phase;
    // Straight grid (programmed music) ...
    const straight = [];
    for (let t = phase; t < on.length - 1; t += P) straight.push(t);
    // ... or one that follows the playing (live drums). Keep whichever lands on the hits better,
    // with a small preference for the straight grid.
    let frames = straight, kind = "straight";
    // Live playing: beat-by-beat tracking (dynamic programming), smoothed over ±8 beats.
    const followed = Array.from(refine(on, track(on, P, 400), 8));
    if (fitScore(on, 1, followed) > fitScore(on, 1, straight) * 1.05) { frames = followed; kind = "follows the playing"; }
    // Fine phase for the straight grid: sub-frame offset with the best fit.
    if (kind === "straight") {
      let bestOff = 0, bestS = -1;
      for (let off = -0.5; off <= 0.5; off += 0.05) {
        const sc = fitScore(on, 1, straight.map((t) => t + off));
        if (sc > bestS) { bestS = sc; bestOff = off; }
      }
      frames = straight.map((t) => t + bestOff);
    }
    if (frames.length < 8) return null;
    const beats = frames.map((f) => f / fps);
    const score = [0, 0, 0, 0];
    frames.forEach((f, i) => { const k = Math.round(f); score[i % 4] += (kick[k] || 0) + (kick[k + 1] || 0); });
    const bar0 = score.indexOf(Math.max(...score));
    const gaps = beats.slice(1).map((b, i) => b - beats[i]).sort((x, y) => x - y);
    const bpm = 60 / gaps[Math.floor(gaps.length / 2)];
    return { beats: Float64Array.from(beats), bar0, bpm, kind, fit: fitScore(on, fps, beats) };
  }

  // For testing: score any list of beat times against this track's onsets.
  function score(channels, sr, beats) {
    const hop = Math.round(sr / 172), fps = sr / hop;
    return fitScore(onsets(channels, sr, hop).on, fps, beats);
  }

  root.BeatTrack = { analyse, score };
  if (typeof module !== "undefined") module.exports = root.BeatTrack;
})(typeof window !== "undefined" ? window : globalThis);
