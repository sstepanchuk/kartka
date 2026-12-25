// One card's state inside its Durable Object (ARCHITECTURE 5.2): the storage and the parts that every RPC group
// shares (index.ts hands this to each group). The env and the clock are read from the DO at each call: tests swap both.
//
// Concurrency: a DO lets other events in at every `await`. Every check-then-write runs synchronously (SQL is
// synchronous) with no await between the check and the write; awaits come before it (minting a content token,
// after which commitVersion checks again) or after it, for R2. Space calls queue in the run of the write and run in
// the background (space-sync.ts).

import type { Revision } from "@kartka/proto/ids";
import { QUOTAS } from "../../contracts/quotas.ts";
import { RollingLimit } from "../../lib/rolling.ts";
import type { Minted } from "../../tokens/mac.ts";
import { ARTIFACT_MIGRATIONS, markGone, migrate, storedState } from "../schema.ts";
import { DocStore, type Store } from "../store.ts";
import { DailyBudget } from "./budget.ts";
import { Follows } from "./follow.ts";
import { MetaRepo } from "./meta.ts";
import { CardRows } from "./rows.ts";
import { Sockets } from "./sockets/protocol.ts";
import { SpaceSync } from "./space-sync.ts";

/**
 * The card's SQL and what is stored: `blank`, no table at all (an id never created, item B10: nothing may make one but
 * create()); `gone`, the trash alarm purged it (only `meta` is left, and nothing may re-create the rest). A read of a
 * blank or gone card answers "no card" without SQL where it can; `sql` and `db()` throw for a blank one.
 */
export interface Tables {
  readonly sql: SqlStorage;
  readonly blank: boolean;
  readonly gone: boolean;
}

/** What the background parts read at call time: the runtime's handle, the bindings and the clock. */
export interface Host {
  readonly ctx: DurableObjectState;
  readonly env: Env;
  now(): number;
}

export class Card implements Tables, Host {
  readonly ctx: DurableObjectState;
  readonly meta: MetaRepo;
  readonly rows: CardRows;
  readonly sockets: Sockets;
  readonly budget: DailyBudget;
  readonly space: SpaceSync;
  readonly follows: Follows;
  // The strict count per link or member (9.10 step 10), one key per budget (decision 114): its reads (data.json and
  // the text view), the follows through it, its preview title: QUOTAS link_read. Memory only.
  readonly pathRate = new RollingLimit(QUOTAS.link_read.max, QUOTAS.link_read.window);
  // Set while the alarm deletes; a restore in that window would revive a half-deleted artifact.
  purging = false;
  blank = false;
  gone = false;
  // The content token commitVersion minted for the rev it made current (sockets/protocol.ts tokenFor).
  revToken: { rev: Revision; ct: Minted } | null = null;
  // null until opened, and again after the alarm's deleteAll() wiped the tables.
  #store: Store | null = null;
  readonly #env: () => Env;
  readonly #now: () => number;

  constructor(ctx: DurableObjectState, env: () => Env, now: () => number) {
    this.ctx = ctx;
    this.#env = env;
    this.#now = now;
    this.meta = new MetaRepo(this);
    this.rows = new CardRows(this);
    this.sockets = new Sockets(ctx, now);
    this.budget = new DailyBudget(ctx, this, this.meta);
    this.space = new SpaceSync(this);
    this.follows = new Follows(this);
  }

  get env(): Env {
    return this.#env();
  }

  now(): number {
    return this.#now();
  }

  /**
   * On wake, inside blockConcurrencyWhile: a blank card stays blank and a purged one purged, writing nothing; a card's
   * tables come up to date (migrate() throws for a schema newer than this code).
   */
  wake(): void {
    const state = storedState(this.ctx.storage);
    this.blank = state === "blank";
    this.gone = state === "gone";
    if (state === "tables") this.open();
  }

  /** The card's tables, made or brought up to date: on wake, and by create() for a blank card. */
  open(): Store {
    migrate(this.ctx.storage, ARTIFACT_MIGRATIONS);
    this.blank = false;
    this.#store = new DocStore(this.ctx.storage, this.#now);
    return this.#store;
  }

  db(): Store {
    if (this.gone) throw new Error("artifact purged");
    if (this.blank || this.#store === null) throw new Error("artifact not created");
    return this.#store;
  }

  // A purged DO keeps only `meta` (the card then reads as none, so every caller stops at not_found).
  get sql(): SqlStorage {
    if (!this.gone) this.db();
    return this.ctx.storage.sql;
  }

  /** One SQL transaction. A rollback also drops what the meta cache read inside it. */
  transaction(fn: () => void): void {
    try {
      this.ctx.storage.transactionSync(fn);
    } catch (e) {
      this.meta.forget();
      throw e;
    }
  }

  /** After the purge's deleteAll(): the marker instead of an empty database, so a later wake never migrates again. */
  purged(at: number): void {
    markGone(this.ctx.storage, at);
    this.gone = true;
    this.#store = null;
    this.meta.forget();
    this.budget.reset();
    this.revToken = null;
  }
}
