// Equal power, so two songs crossing don't dip in loudness halfway.
const curve = (gain) => Math.sin(gain * Math.PI / 2);

export function createFader(apply, level) {
  let gain = 1;
  let run = 0;
  const self = {
    apply: () => apply(level() * curve(gain)),
    /** Fades to `target` in `ms` for the whole way (part of the way takes part of the time). True once there, false if overtaken. */
    to(target, ms) {
      const my = ++run;
      const from = gain;
      const span = ms * Math.abs(target - from);
      const began = performance.now();
      return new Promise((resolve) => {
        // Worked out from the clock, so a late timer only makes the fade coarser, never longer.
        const step = () => {
          if (my !== run) return resolve(false);
          const t = span > 0 ? Math.min(1, (performance.now() - began) / span) : 1;
          gain = from + (target - from) * t;
          self.apply();
          if (t < 1) setTimeout(step, 10);
          else resolve(true);
        };
        step();
      });
    },
  };
  return self;
}
