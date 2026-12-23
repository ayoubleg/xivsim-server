// One index for the private bucket ("main"). The public relay keeps bytes and index in
// a separate SQLite Durable Object per session, with expiry after an hour of inactivity.
import { DurableObject } from "cloudflare:workers";
import { SkinIndexCore, skinLimits } from "./skinindex.js";

export class SkinIndex extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.#initCore();
  }
  #initCore() {
    const storage = this.ctx.storage;
    this.core = new SkinIndexCore(storage.sql, (fn) => storage.transactionSync(fn), skinLimits(this.env));
  }
  async plan(req, nowS) {
    if (this.core.lim.sessionCache) {
      // Only a live session can plan. Drop the whole cache after an hour without plans.
      await this.ctx.storage.setAlarm(Date.now() + 3600000);
    }
    return this.core.plan(req, nowS);
  }
  async alarm() {
    if (!this.core.lim.sessionCache) return;
    await this.ctx.blockConcurrencyWhile(async () => {
      await this.ctx.storage.deleteAll();
      this.#initCore();
    });
  }
  async commit(hash, size, nowS, who, bytes) {
    return this.core.commit(hash, size, nowS, who, bytes);
  }
  async readFile(hash, range) {
    return this.core.readFile(hash, range);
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
