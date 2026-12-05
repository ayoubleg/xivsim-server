// Location hint of the Durable Objects: with DO_LOCATION_HINT every get() receives it, without none. Fake namespace.
import { registryStub, roomStub } from '../src/placement.js';

let failed = 0;
const ok = (c, n) => { if (!c) failed++; console.log(`${c ? 'PASS' : 'FAIL'}  ${n}`); };
const fake = () => {
  const calls = [];
  return { calls, idFromName: (n) => ({ n }), get: (id, ...rest) => (calls.push({ id, args: rest }), { id }) };
};
const mk = (hint) => ({ ROOM: fake(), REGISTRY: fake(), ...(hint === undefined ? {} : { DO_LOCATION_HINT: hint }) });

for (const hint of ['weur', ' weur ']) {
  const e = mk(hint);
  roomStub(e, 'ABC'); registryStub(e);
  ok(e.ROOM.calls[0].args[0]?.locationHint === 'weur' && e.ROOM.calls[0].id.n === 'ABC', `room get carries the hint (${JSON.stringify(hint)})`);
  ok(e.REGISTRY.calls[0].args[0]?.locationHint === 'weur' && e.REGISTRY.calls[0].id.n === 'main', 'registry get carries the hint');
}
for (const hint of ['', '  ', undefined]) {
  const e = mk(hint);
  roomStub(e, 'ABC'); registryStub(e);
  ok(e.ROOM.calls[0].args.length === 0 && e.REGISTRY.calls[0].args.length === 0, `no hint when the setting is ${JSON.stringify(hint)}`);
}
console.log(failed ? 'placement: FAILED' : 'placement: ok');
process.exit(failed ? 1 : 0);
