// The Durable Object that holds the index of the appearance cache (rules: skinindex.js). ONE instance for the whole cache
// (named "main"): the cap is global, all sessions together, and a single object serialises every reservation and eviction.
// SQLite-backed (the only kind the free plan allows). Needs the binding SKININDEX and a migration, both described in
// docs/tech/skin-share.md section 3.5 and NOT in wrangler.toml until the owner enables the feature.
import { DurableObject } from "cloudflare:workers";
import { SkinIndexCore, skinLimits } from "./skinindex.js";

export class SkinIndex extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.core = new SkinIndexCore(ctx.storage.sql, (fn) => ctx.storage.transactionSync(fn), skinLimits(env));
  }
  async plan(req, nowS) {
    return this.core.plan(req, nowS);
  }
  async commit(hash, size, nowS, who) {
    return this.core.commit(hash, size, nowS, who);
  }
  async sanction(req, nowS) {
    return this.core.sanction(req, nowS);
  }
  async orphan(hash, nowS) {
    return this.core.orphan(hash, nowS);
  }
  async journal(limit) {
    return this.core.journal(limit);
  }
  async abort(hash, nowS) {
    return this.core.abort(hash, nowS);
  }
  async forget(hash) {
    return this.core.forget(hash);
  }
  async purged(hashes) {
    this.core.purged(hashes);
  }
  async stats() {
    return this.core.stats();
  }
}
