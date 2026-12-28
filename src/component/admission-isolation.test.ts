import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { enqueue } from "./lib";
import {
  markAttemptFailed,
  markDelivered,
  markFailed,
  markPaused,
  onDeliveryComplete,
} from "./lifecycle";
import { installComponentTestHooks, row, seedEvent, setup } from "../testing/fixtures";

/**
 * OSS-66: event admission must not read any document a delivery outcome writes.
 *
 * Convex OCC aborts a transaction when a document (or index range) in its read set is written
 * by a transaction that commits first. Up to 0.2.8 every `enqueue` read the `settings` and
 * `datasourceSettings` documents for pause state, and every delivery outcome patched
 * `lastDeliveredAt` / `lastError` onto those same documents. A host admitting a batch while
 * deliveries landed kept losing that race until Convex gave up retrying (TOP-605).
 *
 * convex-test runs transactions one at a time and does not model OCC, so this suite checks the
 * precondition for a conflict directly: it runs the real handlers through a database proxy
 * that records what each side reads and writes, and asserts the two sets are disjoint. It is
 * deterministic, and it fails on 0.2.8 with exactly `{settings._id, datasourceSettings._id}`.
 */

installComponentTestHooks();

type Recorder = {
  /** Document ids returned by any read. */
  reads: Set<string>;
  /** Tables queried by any index or table scan. */
  queried: Set<string>;
  /** Document ids patched, replaced, deleted or inserted. */
  writes: Set<string>;
  /** Tables inserted into, which would land in a range a query of that table reads. */
  inserted: Set<string>;
};

function recorder(): Recorder {
  return { reads: new Set(), queried: new Set(), writes: new Set(), inserted: new Set() };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function recording(ctx: any, rec: Recorder) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const note = (doc: any) => {
    if (doc && typeof doc === "object" && "_id" in doc) rec.reads.add(String(doc._id));
    return doc;
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const wrapQuery = (q: any): any =>
    new Proxy(q, {
      get(target, prop) {
        const value = target[prop];
        if (typeof value !== "function") return value;
        if (prop === Symbol.asyncIterator) {
          // `for await` over a query: record each document it yields.
          return async function* () {
            for await (const doc of target) yield note(doc);
          };
        }
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        return (...args: any[]) => {
          const result = value.apply(target, args);
          if (result && typeof result.then === "function")
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            return result.then((x: any) => (Array.isArray(x) ? x.map(note) : note(x)));
          return result && typeof result === "object" ? wrapQuery(result) : result;
        };
      },
    });
  const db = new Proxy(ctx.db, {
    get(target, prop) {
      if (prop === "get")
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        return async (...args: any[]) => note(await target.get(...args));
      if (prop === "query")
        return (table: string) => {
          rec.queried.add(table);
          return wrapQuery(target.query(table));
        };
      if (prop === "insert")
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        return async (table: string, value: any) => {
          rec.inserted.add(table);
          const id = await target.insert(table, value);
          rec.writes.add(String(id));
          return id;
        };
      if (prop === "patch" || prop === "replace" || prop === "delete")
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        return async (id: any, ...rest: any[]) => {
          rec.writes.add(String(id));
          return target[prop](id, ...rest);
        };
      const value = target[prop];
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { ...ctx, db };
}

const DATASOURCE = "revenue_events";
const BATCH = 25;
const error = { category: "server_error" as const, httpStatus: 503, message: "upstream", at: 1 };

type Outcome = {
  name: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  run: (ctx: any, eventId: Id<"events">) => Promise<unknown>;
};

/* eslint-disable @typescript-eslint/no-explicit-any */
const outcomes: Outcome[] = [
  {
    name: "markDelivered",
    run: (ctx, eventId) => (markDelivered as any)._handler(ctx, { eventId }),
  },
  {
    name: "markFailed (dead letter)",
    run: (ctx, eventId) => (markFailed as any)._handler(ctx, { eventId, error }),
  },
  {
    name: "markAttemptFailed (retry bookkeeping)",
    run: (ctx, eventId) => (markAttemptFailed as any)._handler(ctx, { eventId, error }),
  },
  {
    name: "onDeliveryComplete (retries exhausted)",
    run: (ctx, eventId) =>
      (onDeliveryComplete as any)._handler(ctx, {
        workId: `work_${eventId}`,
        context: { eventId },
        result: { kind: "failed", error: "budget exhausted" },
      }),
  },
];
/* eslint-enable @typescript-eslint/no-explicit-any */

describe("admission is isolated from delivery bookkeeping", () => {
  it.each(outcomes)(
    "$name writes nothing that 25 enqueues read",
    async ({ run }) => {
      const t = setup();
      // Steady state of a live mount: deliveries have already landed, so both settings rows
      // exist (with the 0.2.8 delivery fields on them) and, on a fixed build, so do the
      // delivery-health rows the warm-up outcome creates.
      const [warmUp, inFlight] = await t.run(async (ctx) => {
        await ctx.db.insert("settings", { paused: false, lastDeliveredAt: 1 });
        await ctx.db.insert("datasourceSettings", {
          datasource: DATASOURCE,
          paused: false,
          lastDeliveredAt: 1,
        });
        const seed = (eventId: string) =>
          seedEvent(ctx, {
            datasource: DATASOURCE,
            eventId,
            state: "delivering",
            attempts: 1,
            createdAt: Date.now(),
            updatedAt: Date.now(),
          });
        const ids = [await seed("evt_warm_up"), await seed("evt_in_flight")];
        for (const id of ids) await ctx.db.patch(id, { workId: `work_${id}` });
        return ids;
      });
      await t.run(async (ctx) => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        await (markDelivered as any)._handler(ctx, { eventId: warmUp });
      });
      const settingsIds = await t.run(async (ctx) => [
        String((await ctx.db.query("settings").first())!._id),
        String((await ctx.db.query("datasourceSettings").first())!._id),
      ]);

      const admission = recorder();
      await t.run(async (ctx) => {
        const c = recording(ctx, admission);
        for (let i = 0; i < BATCH; i++) {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          await (enqueue as any)._handler(c, {
            datasource: DATASOURCE,
            eventId: `evt_${i}`,
            payload: { ...row, event_id: `evt_${i}` },
          });
        }
      });
      const delivery = recorder();
      await t.run(async (ctx) => {
        await run(recording(ctx, delivery), inFlight);
      });

      // The probe is not vacuous: admission still reads both settings documents, which is how
      // it keeps observing pause state, and the outcome really wrote something.
      expect([...admission.reads]).toEqual(expect.arrayContaining(settingsIds));
      expect(delivery.writes.size).toBeGreaterThan(0);

      const conflict = [...delivery.writes].filter((id) => admission.reads.has(id));
      expect(conflict).toEqual([]);
      const rangeConflict = [...delivery.inserted].filter((table) => admission.queried.has(table));
      expect(rangeConflict).toEqual([]);
    },
  );
});

describe("a credential pause", () => {
  it("writes only pause state to the settings document admission reads", async () => {
    // markPaused must still write `settings`: a pause has to reach admission (REQ-002). What
    // it must not do is put delivery health back on that document as well.
    const t = setup();
    const eventId = await t.run(async (ctx) => {
      await ctx.db.insert("settings", { paused: false });
      return seedEvent(ctx, {
        datasource: DATASOURCE,
        eventId: "evt_unauthorized",
        state: "delivering",
        attempts: 1,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
    });
    const unauthorized = { ...error, category: "unauthorized" as const, httpStatus: 401 };
    await t.run(async (ctx) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await (markPaused as any)._handler(ctx, {
        eventId,
        reason: "unauthorized",
        error: unauthorized,
      });
    });
    const settings = await t.run((ctx) => ctx.db.query("settings").first());
    expect(settings).toMatchObject({ paused: true, pausedReason: "unauthorized" });
    expect(settings?.lastError).toBeUndefined();
    expect((await t.query(api.lib.health, {})).lastError).toEqual(unauthorized);
    expect((await t.query(api.lib.health, { datasource: DATASOURCE })).lastError).toEqual(
      unauthorized,
    );
  });
});

describe("delivery health across the 0.2.8 upgrade", () => {
  const legacyError = { category: "unauthorized" as const, httpStatus: 401, message: "old", at: 5 };

  async function legacyMount() {
    const t = setup();
    // A 0.2.8 install: delivery health lives on the settings documents, no health rows yet.
    const ids = await t.run(async (ctx) => {
      await ctx.db.insert("settings", {
        paused: false,
        lastDeliveredAt: 100,
        lastError: legacyError,
      });
      await ctx.db.insert("datasourceSettings", {
        datasource: DATASOURCE,
        paused: false,
        lastDeliveredAt: 90,
        lastError: legacyError,
      });
      await ctx.db.insert("datasourceSettings", {
        datasource: "other",
        paused: false,
        lastDeliveredAt: 80,
      });
      const seed = (eventId: string) =>
        seedEvent(ctx, {
          datasource: DATASOURCE,
          eventId,
          state: "delivering",
          attempts: 1,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        });
      return [await seed("evt_a"), await seed("evt_b")];
    });
    return { t, ids };
  }

  it("reports the legacy fields before any delivery outcome after upgrade", async () => {
    const { t } = await legacyMount();
    const mount = await t.query(api.lib.health, {});
    expect(mount.lastDeliveredAt).toBe(100);
    expect(mount.lastError).toEqual(legacyError);
    const scoped = await t.query(api.lib.health, { datasource: DATASOURCE });
    expect(scoped.lastDeliveredAt).toBe(90);
    expect(scoped.lastError).toEqual(legacyError);
    expect((await t.query(api.lib.heartbeat, {})).lastDeliveredAt).toBe(100);
  });

  it("carries the legacy fields into the health rows and updates them from then on", async () => {
    const { t, ids } = await legacyMount();
    // convex-test pins transaction time and never moves it backwards, so step forward from now.
    const deliveredAt = Date.now() + 1_000;
    vi.setSystemTime(deliveredAt);
    await t.run(async (ctx) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await (markDelivered as any)._handler(ctx, { eventId: ids[0] });
    });

    for (const args of [{}, { datasource: DATASOURCE }]) {
      const health = await t.query(api.lib.health, args);
      expect(health.lastDeliveredAt).toBe(deliveredAt);
      // Not lost: the newest failure is still the one recorded before the upgrade.
      expect(health.lastError).toEqual(legacyError);
    }
    // A datasource with no outcome since the upgrade keeps reporting its legacy fields.
    expect((await t.query(api.lib.health, { datasource: "other" })).lastDeliveredAt).toBe(80);

    vi.setSystemTime(deliveredAt + 1_000);
    await t.run(async (ctx) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await (markFailed as any)._handler(ctx, { eventId: ids[1], error });
    });
    for (const args of [{}, { datasource: DATASOURCE }]) {
      const health = await t.query(api.lib.health, args);
      expect(health.lastDeliveredAt).toBe(deliveredAt);
      expect(health.lastError).toEqual(error);
    }

    // Delivery outcomes never write the settings documents again.
    const settings = await t.run(async (ctx) => ({
      global: await ctx.db.query("settings").first(),
      scoped: await ctx.db
        .query("datasourceSettings")
        .withIndex("by_datasource", (q) => q.eq("datasource", DATASOURCE))
        .unique(),
    }));
    expect(settings.global?.lastDeliveredAt).toBe(100);
    expect(settings.scoped?.lastDeliveredAt).toBe(90);
    expect(await t.run((ctx) => ctx.db.query("deliveryHealth").collect())).toHaveLength(2);
  });
});
