export const MACHINE = 'A';

export const Comparison = Object.freeze({
  Same: 'same',
  Older: 'older',
  Newer: 'newer',
  Clash: 'clash',
});

export function counterOf(version, machine) {
  return Object.hasOwn(version, machine) ? version[machine] : 0;
}

function machinesOf(basedOn, stored) {
  return [...new Set([...Object.keys(basedOn), ...Object.keys(stored)])]
    .sort((left, right) => left < right ? -1 : left > right ? 1 : 0);
}

export function compare(basedOn, stored) {
  const pairs = machinesOf(basedOn, stored)
    .map(machine => [counterOf(basedOn, machine), counterOf(stored, machine)]);
  if (pairs.every(([mine, theirs]) => mine === theirs)) return Comparison.Same;
  if (pairs.every(([mine, theirs]) => mine <= theirs)) return Comparison.Older;
  if (pairs.every(([mine, theirs]) => mine >= theirs)) return Comparison.Newer;
  return Comparison.Clash;
}

export function advance(basedOn, stored, machine = MACHINE) {
  const merged = new Map(machinesOf(basedOn, stored).map(name => [
    name,
    Math.max(counterOf(basedOn, name), counterOf(stored, name)),
  ]));
  merged.set(machine, (merged.get(machine) ?? 0) + 1);
  return Object.fromEntries([...merged].sort(([left], [right]) =>
    left < right ? -1 : left > right ? 1 : 0
  ));
}
