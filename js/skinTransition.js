// Stage 3: match the two *visible* sides of the original cut before cropping.
// Filter the color difference, never the portrait. No hidden overlap is required.
(function (global) {
  'use strict';
  const { rgbToOklabInto, oklabToRgbTuple } = global.SplitMergeSkinPost;
  const CHANNELS = 8; // total contacts, supported contacts, source Lab, target - source Lab
  const widths = new Map([['off', 0], ['narrow', .6], ['auto', 1], ['wide', 1.55]]);
  const modeFor = value => widths.has(value) ? value : 'auto';

  function smooth(lo, hi, value) {
    const t = Math.max(0, Math.min(1, (value - lo) / (hi - lo)));
    return t * t * (3 - 2 * t);
  }

  // A soft chromaticity prior for seeding the field, not a target skin color.
  // In particular, neither side has to be lighter nor match the other side's L.
  function skinEvidence(L, a, b) {
    const c2 = a * a + b * b;
    if (c2 < .000025 || c2 > .037) return 0;
    const c = Math.sqrt(c2);
    const warmth = smooth(-.85, -.18, b / c) * smooth(-.20, .16, a / c);
    const saturation = smooth(.005, .016, c) * (1 - smooth(.125, .19, c));
    const red = smooth(.085, .14, a) * (1 - smooth(.23, .68, b / c));
    return warmth * saturation * (1 - red) * smooth(.09, .18, L);
  }

  function grid(w, h, step) {
    return { w, h, step, data: new Float32Array(w * h * CHANNELS) };
  }

  // Accumulate adjacent skin pairs at their midpoint, including the unsupported
  // contacts in the denominator so the correction dies out at a shirt or hair.
  function collect(rgba, reference, mask, w, h, spacing) {
    const level = grid(Math.ceil(w / spacing) + 1, Math.ceil(h / spacing) + 1, spacing);
    const { data, w: cols } = level;
    const lab = new Float32Array(12);
    let support = 0;
    function add(index, weight, confidence) {
      const at = index * CHANNELS, m = weight * confidence;
      data[at] += weight;
      data[at + 1] += m;
      for (let c = 0; c < 3; c++) {
        data[at + 2 + c] += m * lab[c];
        data[at + 5 + c] += m * (lab[c + 3] - lab[c]);
      }
    }
    function contact(i, j, x, y) {
      const face = (mask[i] ? i : j) * 4, body = (mask[i] ? j : i) * 4;
      let confidence = 0;
      if (rgba[face + 3] >= 250 && reference[body + 3] >= 250) {
        rgbToOklabInto(rgba[face], rgba[face + 1], rgba[face + 2], lab, 0);
        rgbToOklabInto(reference[body], reference[body + 1], reference[body + 2], lab, 3);
        confidence = Math.sqrt(skinEvidence(lab[0], lab[1], lab[2]) * skinEvidence(lab[3], lab[4], lab[5]));
        // Compare the same coordinates when both sources cover the cut. This
        // subtracts a shared natural gradient instead of flattening a shadow.
        // Ignore hidden colors if the two photos have different silhouettes.
        if (confidence && rgba[body + 3] >= 250 && reference[face + 3] >= 250) {
          rgbToOklabInto(rgba[body], rgba[body + 1], rgba[body + 2], lab, 6);
          rgbToOklabInto(reference[face], reference[face + 1], reference[face + 2], lab, 9);
          const slope = Math.max(Math.abs(lab[6] - lab[0]), Math.abs(lab[9] - lab[3]));
          const mismatch = Math.abs((lab[6] - lab[0]) - (lab[3] - lab[9]));
          const useOverlap = 1 - smooth(.04, .16, mismatch);
          for (let c = 0; c < 3; c++) {
            lab[c] += (lab[c + 6] - lab[c]) * .5 * useOverlap;
            lab[c + 3] += (lab[c + 9] - lab[c + 3]) * .5 * useOverlap;
          }
          confidence *= 1 - smooth(.12, .32, slope);
        }
      }
      support += confidence;
      const gx = x / spacing, gy = y / spacing;
      const u = Math.floor(gx), v = Math.floor(gy), fx = gx - u, fy = gy - v;
      const k = v * cols + u;
      add(k, (1 - fx) * (1 - fy), confidence);
      add(k + 1, fx * (1 - fy), confidence);
      add(k + cols, (1 - fx) * fy, confidence);
      add(k + cols + 1, fx * fy, confidence);
    }
    for (let y = 0; y < h; y++) {
      for (let x = 0, i = y * w; x < w; x++, i++) {
        if (x && mask[i] !== mask[i - 1]) contact(i, i - 1, x - .5, y);
        if (y && mask[i] !== mask[i - w]) contact(i, i - w, x, y - .5);
      }
    }
    return support >= 3 ? level : null;
  }

  // Binomial filtering on a small grid. Keep sums and weights together until
  // sampling so empty cells and transparent pixels cannot pull colors to black.
  function filter(source, stride) {
    const { data, w, h } = source;
    const out = grid(Math.ceil(w / stride) + 1, Math.ceil(h / stride) + 1, source.step * stride);
    const taps = stride === 1 ? [1, 2, 1] : [1, 4, 6, 4, 1];
    const norm = stride === 1 ? 1 / 16 : 1 / 256;
    for (let y = 0; y < out.h; y++) {
      for (let x = 0; x < out.w; x++) {
        const dest = (y * out.w + x) * CHANNELS;
        for (let dy = -stride; dy <= stride; dy++) {
          const sy = y * stride + dy;
          if (sy < 0 || sy >= h) continue;
          for (let dx = -stride; dx <= stride; dx++) {
            const sx = x * stride + dx;
            if (sx < 0 || sx >= w) continue;
            const src = (sy * w + sx) * CHANNELS;
            if (!data[src]) continue;
            const kernel = taps[dy + stride] * taps[dx + stride] * norm;
            for (let c = 0; c < CHANNELS; c++) out.data[dest + c] += data[src + c] * kernel;
          }
        }
      }
    }
    return out;
  }

  function sample(level, x, y, out, blend) {
    const { data, step, w } = level;
    const gx = x / step, gy = y / step, x0 = Math.floor(gx), y0 = Math.floor(gy);
    const fx = gx - x0, fy = gy - y0;
    const a = (y0 * w + x0) * CHANNELS, b = a + CHANNELS, c = a + w * CHANNELS, d = c + CHANNELS;
    const wa = (1 - fx) * (1 - fy), wb = fx * (1 - fy), wc = (1 - fx) * fy, wd = fx * fy;
    for (let j = 0; j < CHANNELS; j++) {
      const value = data[a + j] * wa + data[b + j] * wb + data[c + j] * wc + data[d + j] * wd;
      out[j] = (1 - blend) * out[j] + blend * value;
    }
  }

  function apply(rgba, reference, mask, w, h, insideSq, mode = 'auto') {
    const width = widths.get(modeFor(mode));
    if (!width || w < 2 || h < 2) return 0;
    const spacing = Math.max(2, Math.round(Math.max(w, h) / 260));
    const contacts = collect(rgba, reference, mask, w, h, spacing);
    if (!contacts) return 0;
    const distances = insideSq || global.SplitMergeGeometry.computeEDT2DSq(mask, 0, w, h);
    const radius = Math.max(10, Math.min(w, h) * .115) * width;
    const maxRadius = radius * 1.48, limitSq = (maxRadius + 1) ** 2;
    const levels = [filter(contacts, 1)];
    while (levels.length < 2 || levels[levels.length - 1].step < maxRadius * 1.5) {
      levels.push(filter(levels[levels.length - 1], 2));
    }

    const ok = new Float32Array(3), field = new Float32Array(CHANNELS);
    let changed = 0;
    for (let y = 0; y < h; y++) {
      for (let x = 0, i = y * w; x < w; x++, i++) {
        if (!mask[i] || distances[i] >= limitSq) continue;
        const p = i * 4;
        if (rgba[p + 3] < 250) continue;
        const distance = Math.max(0, Math.sqrt(distances[i]) - 1);
        // Grow the neighborhood smoothly going inward. At the join use the
        // nearest pairs, farther in use their average across a longer arc.
        const lod = Math.max(0, Math.log2((distance + .5) / spacing * 1.2));
        const lower = Math.min(levels.length - 2, Math.floor(lod));
        sample(levels[lower], x, y, field, 1);
        sample(levels[lower + 1], x, y, field, Math.min(1, lod - lower));
        if (field[1] < .001) continue;
        const confidence = smooth(.09, .55, field[1] / field[0]);
        if (!confidence) continue;
        const inv = 1 / field[1];
        const dL = field[5] * inv, da = field[6] * inv, db = field[7] * inv;
        const magnitude = Math.sqrt(dL * dL + da * da + db * db);
        const reach = radius * (.78 + .70 * smooth(.035, .32, magnitude));
        if (distance >= reach || magnitude < .003) continue;
        rgbToOklabInto(rgba[p], rgba[p + 1], rgba[p + 2], ok, 0);
        const L = ok[0], a = ok[1], b = ok[2];
        // Guide by the source side alone. A large difference *across* the
        // seam is precisely what needs correction, not a reason to reject it.
        const srcL = field[2] * inv;
        const deltaL = (L - srcL) / (.08 + srcL * .19);
        const deltaA = (a - field[3] * inv) / .073, deltaB = (b - field[4] * inv) / .088;
        const similarity = 1 - smooth(.32, 1.32, deltaL * deltaL + deltaA * deltaA + deltaB * deltaB);
        if (!similarity) continue;
        // Once a local skin pair is established, allow reflected blue light
        // within that material. Reclassifying every pore by hue makes spots.
        const c2 = a * a + b * b;
        const material = smooth(.000005, .00008, c2) * (1 - smooth(.016, .034, c2)) *
          smooth(-.09, -.023, b) * smooth(-.024, .002, a) * smooth(.09, .18, L);
        const gain = confidence * similarity * material * smooth(.003, .018, magnitude) * (1 - smooth(0, reach, distance));
        if (gain < .001) continue;
        const rgb = oklabToRgbTuple(L + gain * dL, a + gain * da, b + gain * db);
        rgba[p] = rgb[0];
        rgba[p + 1] = rgb[1];
        rgba[p + 2] = rgb[2];
        changed++;
      }
    }
    return changed;
  }

  function compose(face, body, mask, insideSq, mode) {
    const adjust = mode === 'off' ? undefined : (rgba, reference) =>
      apply(rgba, reference, mask, body.width, body.height, insideSq, mode);
    return global.SplitMergeImageOps.uniteByComplementaryMask(face, body, mask, adjust);
  }

  global.SplitMergeSkinTransition = { apply, compose, modeFor };
})(typeof self !== 'undefined' ? self : window);
