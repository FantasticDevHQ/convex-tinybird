import type { DeliveryError, FailureCategory } from "./contract.js";
import type { Doc } from "./_generated/dataModel.js";
import type { MutationCtx, QueryCtx } from "./_generated/server.js";

type SettingsPatch = Partial<Omit<Doc<"settings">, "_id" | "_creationTime">>;
type Settings = Doc<"settings"> | Doc<"datasourceSettings"> | null;

export async function readSettings(ctx: QueryCtx, datasource?: string): Promise<Settings> {
  return datasource === undefined
    ? ctx.db.query("settings").first()
    : ctx.db
        .query("datasourceSettings")
        .withIndex("by_datasource", (q) => q.eq("datasource", datasource))
        .unique();
}

/** Omitted datasource addresses the original singleton; scoped writes have their own row. */
export async function patchSettings(
  ctx: MutationCtx,
  patch: SettingsPatch,
  datasource?: string,
): Promise<void> {
  const settings = await readSettings(ctx, datasource);
  if (settings !== null) {
    await ctx.db.patch(settings._id, patch);
    return;
  }
  if (datasource === undefined) await ctx.db.insert("settings", { paused: false, ...patch });
  else await ctx.db.insert("datasourceSettings", { datasource, paused: false, ...patch });
}

/**
 * The delivery-health row for a scope: `null` is the mount, a string is one datasource.
 *
 * Delivery health lives in its own table rather than on `settings` / `datasourceSettings`
 * because `enqueue` reads those two documents on every call (`scheduleDelivery` ->
 * `readPause`). Convex aborts a transaction when a document it read is written by one that
 * commits first, so while delivery outcomes patched `lastDeliveredAt` / `lastError` onto the
 * settings rows, every delivery that landed during a host's batch admission invalidated it,
 * and sustained delivery exhausted the host mutation's retries (OSS-66). Nothing on the
 * admission path reads this table; only delivery outcomes write it and only `health` /
 * `heartbeat` read it.
 */
export async function readDeliveryHealth(ctx: QueryCtx, datasource: string | null) {
  return ctx.db
    .query("deliveryHealth")
    .withIndex("by_datasource", (q) => q.eq("datasource", datasource))
    .unique();
}

type DeliveryHealthPatch = { lastDeliveredAt?: number; lastError?: DeliveryError };

/**
 * Delivery signals update both the mount summary and this datasource's summary (only the
 * mount's when the event that produced the signal is gone).
 *
 * Writes only `deliveryHealth`. The first outcome for a scope after an upgrade from 0.2.8 or
 * earlier creates its row seeded from the legacy fields on the settings document, so `health`
 * keeps reporting the previous delivery or error instead of forgetting it; that one-off read
 * of settings is harmless because the delivery path never writes settings.
 */
export async function recordDeliveryHealth(
  ctx: MutationCtx,
  datasource: string | undefined,
  patch: DeliveryHealthPatch,
): Promise<void> {
  for (const scope of datasource === undefined ? [null] : [null, datasource]) {
    const row = await readDeliveryHealth(ctx, scope);
    if (row !== null) {
      await ctx.db.patch(row._id, patch);
      continue;
    }
    const legacy = await readSettings(ctx, scope ?? undefined);
    await ctx.db.insert("deliveryHealth", {
      datasource: scope,
      ...(legacy?.lastDeliveredAt === undefined ? {} : { lastDeliveredAt: legacy.lastDeliveredAt }),
      ...(legacy?.lastError === undefined ? {} : { lastError: legacy.lastError }),
      ...patch,
    });
  }
}

/**
 * What `health` reports for a scope's last delivery and newest failure.
 *
 * The health row is authoritative once it exists. Before the first delivery outcome after an
 * upgrade it does not, and the legacy fields still on the settings document are the answer.
 */
export function deliverySignals(
  health: Doc<"deliveryHealth"> | null,
  settings: Settings,
): DeliveryHealthPatch {
  const source = health ?? settings;
  return { lastDeliveredAt: source?.lastDeliveredAt, lastError: source?.lastError };
}

export function effectivePause(global: Settings, scoped: Settings) {
  if (global?.paused) return { paused: true, pausedReason: global.pausedReason };
  if (scoped?.paused && (scoped.pauseGeneration ?? 0) === (global?.pauseGeneration ?? 0)) {
    return { paused: true, pausedReason: scoped.pausedReason };
  }
  return { paused: false, pausedReason: undefined };
}

export async function readPause(ctx: QueryCtx, datasource: string) {
  const [global, scoped] = await Promise.all([readSettings(ctx), readSettings(ctx, datasource)]);
  return effectivePause(global, scoped);
}

/** All failures in a scope, oldest update first. */
export function failedEvents(ctx: QueryCtx, datasource?: string) {
  return datasource === undefined
    ? ctx.db.query("events").withIndex("by_state_updatedAt", (q) => q.eq("state", "failed"))
    : ctx.db
        .query("events")
        .withIndex("by_datasource_state_updatedAt", (q) =>
          q.eq("datasource", datasource).eq("state", "failed"),
        );
}

/** An undefined category selects legacy rows for the upgrade readiness check. */
export function failedEventsByCategory(
  ctx: QueryCtx,
  category: FailureCategory | undefined,
  datasource?: string,
) {
  return datasource === undefined
    ? ctx.db
        .query("events")
        .withIndex("by_state_lastErrorCategory_updatedAt", (q) =>
          q.eq("state", "failed").eq("lastErrorCategory", category),
        )
    : ctx.db
        .query("events")
        .withIndex("by_datasource_state_lastErrorCategory_updatedAt", (q) =>
          q.eq("datasource", datasource).eq("state", "failed").eq("lastErrorCategory", category),
        );
}
