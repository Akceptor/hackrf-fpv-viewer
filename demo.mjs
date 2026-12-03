import { SAMPLE_RATE } from './decoder.mjs';

export function makeDemoField(field, standard = 'PAL', polarity = 1) {
  const scale = SAMPLE_RATE / 20_000_000;
  const lineLength = standard === 'PAL' ? SAMPLE_RATE / 15625 : SAMPLE_RATE * 1001 / (525 * 30000);
  const fieldLength = lineLength * (standard === 'PAL' ? 312.5 : 262.5);
  const base = Math.round(field * fieldLength);
  const iq = Buffer.allocUnsafe(2 * (Math.round((field + 1) * fieldLength) - base));
  let phase = 0;
  for (let index = 0; index < iq.length / 2; index++) {
    const line = Math.floor(index / lineLength);
    const column = (index - line * lineLength) / scale;
    let level = -0.12;
    if (index < lineLength * 2.5) {
      if (index % (lineLength / 2) < 540 * scale) level = -0.60;
    } else if (column < 94) {
      level = -0.60;
    } else if (column > 215 && column < 1240) {
      const stripe = Math.min(7, Math.floor((column - 215) * 8 / 1025));
      const box = line > 97 && line < 176 && Math.abs(column - 720 - 185 * Math.sin(field / 14)) < 100;
      level += box ? 0.6 : stripe * 0.16;
    }
    phase += polarity * level;
    iq[index * 2] = Math.round(75 * Math.cos(phase));
    iq[index * 2 + 1] = Math.round(75 * Math.sin(phase));
  }
  return iq;
}
