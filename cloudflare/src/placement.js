// Where a Durable Object is first created: the DO_LOCATION_HINT setting ("weur", "enam", ... ; empty = Cloudflare's
// default, near the first caller). Best effort, honoured only by the FIRST get() of an object. Every ROOM / REGISTRY
// stub of the Worker comes through here (docs/tech/cloudflare.md, "Europe").
export const hintOptions = (env) => {
  const h = String((env && env.DO_LOCATION_HINT) || "").trim();
  return h ? { locationHint: h } : undefined;
};

/** The stub of the object named `name` in `ns`, with the location hint when the setting is set. */
export function stub(env, ns, name) {
  const o = hintOptions(env);
  const id = ns.idFromName(name);
  return o ? ns.get(id, o) : ns.get(id);
}

export const roomStub = (env, code) => stub(env, env.ROOM, code);
export const registryStub = (env) => stub(env, env.REGISTRY, "main");
