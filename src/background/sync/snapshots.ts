import type {
  DeviceIdentity,
  SessionSnapshot,
  SnapshotListItem,
  SnapshotTab,
  SnapshotTrigger,
  SyncedDeviceInfo,
} from "../../shared/types.ts";
import {
  UUID_PATTERN,
  UUID_RE,
  enqueueSnapshotSync,
  getActiveSyncDir,
  getPendingListForDir,
  getReadySyncDir,
  getSyncStatus,
  loadDeviceIdentity,
  prepareDeviceIdentity,
  saveDeviceIdentity,
  sendNativeCommand,
  shardByBytes,
  syncDeleteDeviceFolder,
  syncDeleteFileConfirmed,
  syncListFilesResult,
  syncReadJson,
  syncReadJsonResult,
  syncWriteJson,
  updatePendingListForDir,
  writeDeviceMeta,
  type DeviceMeta,
  type SyncReadResult,
} from "./client.ts";

const PENDING_SNAPSHOT_DELETES_BY_DIR_KEY = "tabCurb.pendingSnapshotDeletesByDir";
const PENDING_SNAPSHOT_PRUNES_BY_DIR_KEY = "tabCurb.pendingSnapshotPrunesByDir";

export const GFS_RECENT_LIMIT = 20;
export const GFS_HOURLY_WINDOW_MS = 24 * 60 * 60 * 1000;
export const GFS_DAILY_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
export const MAX_SNAPSHOT_PARTS = 256;
export const MAX_INDEX_PARTS = 256;
export const MAX_RESTORE_TABS = 2000;
const ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;

const INDEX_PART_NAME_RE = new RegExp(`^${UUID_PATTERN}-p[1-9]\\d*\\.json$`);

interface SyncedSnapshotEnvelope extends SessionSnapshot {
  partCount?: number;
}

interface SyncedSnapshotPart {
  schemaVersion: 2;
  snapshotId: string;
  partIndex: number;
  tabs: SnapshotTab[];
}

export interface SnapshotIndexEntry {
  id: string;
  complete: boolean;
  capturedAt: number;
  tabCount: number;
  windowCount: number;
  trigger: SnapshotTrigger;
  label?: string;
  relPath: string;
  partCount?: number;
}

interface SnapshotIndexPart {
  generation: string;
  partIndex: number;
  snapshots: SnapshotIndexEntry[];
}

interface DeviceSnapshotIndex {
  generation?: string;
  partCount?: number;
  schemaVersion: 1;
  deviceId: string;
  deviceName: string;
  updatedAt: number;
  snapshots: SnapshotIndexEntry[];
}

function isOwnedSnapshotRelPath(deviceId: string, relPath: string): boolean {
  const prefix = `devices/${deviceId}/snapshots/`;
  if (!relPath.startsWith(prefix) || !relPath.endsWith(".json")) return false;
  const filename = relPath.slice(prefix.length);
  return (
    filename.length > 5 &&
    !filename.includes("/") &&
    !filename.startsWith(".") &&
    !filename.startsWith("deleted-") &&
    /^[a-zA-Z0-9._-]+$/.test(filename)
  );
}

function deletionPath(owner: string, id: string): string {
  return `devices/${owner}/snapshots/deleted-${id}.json`;
}

async function readDeletion(
  syncDir: string, reader: string, owner: string, id: string,
): Promise<"deleted" | "missing" | "error"> {
  if (!ID_RE.test(id)) return "error";
  const record = await syncReadJsonResult<unknown>(syncDir, reader, deletionPath(owner, id));
  if (record.status !== "ok") return record.status;
  const value = record.value;
  return value && typeof value === "object" && "id" in value && value.id === id &&
    Object.keys(value).length === 1 ? "deleted" : "error";
}

function snapshotPartRelPath(primaryRelPath: string, partIndex: number): string {
  return `${primaryRelPath.slice(0, -".json".length)}_p${partIndex}.json`;
}

function buildSnapshotFilename(snapshot: Pick<SessionSnapshot, "id" | "capturedAt">): string {
  const iso = new Date(snapshot.capturedAt)
    .toISOString()
    .replace(/[:.]/g, "-");
  const shortId = snapshot.id.replace(/[^a-zA-Z0-9-]/g, "").slice(0, 12);
  return `${iso}_${shortId}.json`;
}

export async function loadPendingSnapshotDeletes(syncDir?: string | null): Promise<string[]> {
  const dir = syncDir === undefined ? await getActiveSyncDir() : syncDir;
  if (!dir) return [];
  return getPendingListForDir(PENDING_SNAPSHOT_DELETES_BY_DIR_KEY, dir);
}

async function addPendingSnapshotDelete(syncDir: string, id: string): Promise<void> {
  await updatePendingListForDir(PENDING_SNAPSHOT_DELETES_BY_DIR_KEY, syncDir, (list) => [...list, id]);
}

async function setPendingSnapshotDeletesForDir(syncDir: string, ids: string[]): Promise<void> {
  await updatePendingListForDir(PENDING_SNAPSHOT_DELETES_BY_DIR_KEY, syncDir, () => ids);
}

async function addPendingPrunePaths(syncDir: string, paths: string[]): Promise<void> {
  if (paths.length === 0) return;
  await updatePendingListForDir(PENDING_SNAPSHOT_PRUNES_BY_DIR_KEY, syncDir, (list) => [...list, ...paths]);
}

async function getPendingPrunePaths(syncDir: string): Promise<string[]> {
  return getPendingListForDir(PENDING_SNAPSHOT_PRUNES_BY_DIR_KEY, syncDir);
}

async function setPendingPrunePaths(syncDir: string, paths: string[]): Promise<void> {
  await updatePendingListForDir(PENDING_SNAPSHOT_PRUNES_BY_DIR_KEY, syncDir, () => paths);
}

type RetentionEntry = Pick<SessionSnapshot, "id" | "capturedAt" | "trigger" | "complete">;

export function pruneSnapshotsGfs<T extends RetentionEntry>(
  snapshots: T[],
  now = Date.now(),
): { keep: T[]; drop: T[] } {
  const sorted = [...snapshots].sort((a, b) => b.capturedAt - a.capturedAt);
  const keep: T[] = [];
  const drop: T[] = [];

  const newestWhole = sorted.find(s => s.complete);
  let recentAutoCount = 0;
  const seenHours = new Set<number>();
  const seenDays = new Set<number>();

  for (const snap of sorted) {
    if (snap.trigger === "manual") {
      keep.push(snap);
      continue;
    }

    if (recentAutoCount < GFS_RECENT_LIMIT) {
      keep.push(snap);
      recentAutoCount++;
      seenHours.add(Math.floor(snap.capturedAt / (60 * 60 * 1000)));
      seenDays.add(Math.floor(snap.capturedAt / (24 * 60 * 60 * 1000)));
      continue;
    }

    const age = now - snap.capturedAt;
    if (age <= GFS_HOURLY_WINDOW_MS) {
      const hourBucket = Math.floor(snap.capturedAt / (60 * 60 * 1000));
      if (!seenHours.has(hourBucket)) {
        seenHours.add(hourBucket);
        seenDays.add(Math.floor(snap.capturedAt / (24 * 60 * 60 * 1000)));
        keep.push(snap);
        continue;
      }
    } else if (age <= GFS_DAILY_WINDOW_MS) {
      const dayBucket = Math.floor(snap.capturedAt / (24 * 60 * 60 * 1000));
      if (!seenDays.has(dayBucket)) {
        seenDays.add(dayBucket);
        keep.push(snap);
        continue;
      }
    }

    if (snap === newestWhole) keep.push(snap);
    else drop.push(snap);
  }

  return { keep, drop };
}

function isValidIndexEntry(entry: unknown): entry is SnapshotIndexEntry {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
  const e = entry as Partial<SnapshotIndexEntry>;
  return (
    typeof e.id === "string" &&
    ID_RE.test(e.id) &&
    typeof e.relPath === "string" &&
    typeof e.capturedAt === "number" &&
    Number.isFinite(e.capturedAt) &&
    typeof e.tabCount === "number" &&
    Number.isSafeInteger(e.tabCount) &&
    e.tabCount >= 0
  );
}

async function readSnapshotIndex(
  syncDir: string,
  readerId: string,
  ownerId = readerId,
  strict = false,
): Promise<SyncReadResult<DeviceSnapshotIndex>> {
  const base = `devices/${ownerId}`;
  const result = await syncReadJsonResult<DeviceSnapshotIndex>(syncDir, readerId, `${base}/index.json`);
  if (result.status !== "ok") return result;
  const index = result.value;
  if (index?.deviceId !== ownerId || !Array.isArray(index.snapshots)) return { status: "error" };
  const validInitial = index.snapshots.filter(isValidIndexEntry);
  if (strict && (index.schemaVersion !== 1 || validInitial.length !== index.snapshots.length)) return { status: "error" };
  if (index.generation === undefined && index.partCount === undefined) {
    return { status: "ok", value: { ...index, snapshots: validInitial } };
  }
  const { generation, partCount } = index;
  if (
    typeof generation !== "string" ||
    !UUID_RE.test(generation) ||
    typeof partCount !== "number" ||
    !Number.isSafeInteger(partCount) ||
    partCount < 2 ||
    partCount > MAX_INDEX_PARTS
  ) {
    return { status: "error" };
  }

  const snapshots = [...validInitial];
  for (let i = 1; i < partCount; i++) {
    const path: string = `${base}/index-parts/${generation}-p${i}.json`;
    const part: SnapshotIndexPart | null = await syncReadJson<SnapshotIndexPart>(syncDir, readerId, path);
    if (!part || part.generation !== generation || part.partIndex !== i || !Array.isArray(part.snapshots)) {
      return { status: "error" };
    }
    const valid = part.snapshots.filter(isValidIndexEntry);
    if (strict && valid.length !== part.snapshots.length) return { status: "error" };
    snapshots.push(...valid);
  }
  return { status: "ok", value: { ...index, snapshots } };
}

async function cleanIndexParts(
  syncDir: string,
  ownerDeviceId: string,
  generation?: string,
  actorDeviceId = ownerDeviceId,
): Promise<boolean> {
  const dir = `devices/${ownerDeviceId}/index-parts`;
  const listing = await syncListFilesResult(syncDir, actorDeviceId, dir);
  if (!listing.ok) return false;
  const targetDeviceId = ownerDeviceId !== actorDeviceId ? ownerDeviceId : undefined;
  for (const { relPath } of listing.files) {
    const name = relPath.slice(dir.length + 1);
    if (!relPath.startsWith(`${dir}/`) || !INDEX_PART_NAME_RE.test(name)) continue;
    if (generation && name.startsWith(`${generation}-p`)) continue;
    if (!(await syncDeleteFileConfirmed(syncDir, actorDeviceId, relPath, targetDeviceId))) return false;
  }
  return true;
}

async function publishSnapshotIndex(
  syncDir: string,
  index: DeviceSnapshotIndex,
  actorDeviceId = index.deviceId,
): Promise<boolean> {
  const { deviceId } = index;
  const targetDeviceId = deviceId !== actorDeviceId ? deviceId : undefined;
  const base = `devices/${deviceId}`;
  const [first, ...overflow] = shardByBytes(index.snapshots);
  if (overflow.length >= MAX_INDEX_PARTS) return false;
  const generation = overflow.length ? crypto.randomUUID() : undefined;
  for (const [position, snapshots] of overflow.entries()) {
    const partIndex = position + 1;
    const path = `${base}/index-parts/${generation}-p${partIndex}.json`;
    if (!(await syncWriteJson(syncDir, actorDeviceId, path, { generation, partIndex, snapshots }, targetDeviceId))) {
      return false;
    }
  }
  const manifest: DeviceSnapshotIndex = {
    ...index,
    snapshots: first!,
    generation,
    partCount: generation ? overflow.length + 1 : undefined,
  };
  if (!(await syncWriteJson(syncDir, actorDeviceId, `${base}/index.json`, manifest, targetDeviceId))) return false;
  // The manifest is committed. Rotation still has to prune any expired bodies.
  if (!(await cleanIndexParts(syncDir, deviceId, generation, actorDeviceId))) {
    console.warn("Snapshot index cleanup will retry on the next sync");
  }
  return true;
}

function isValidPartCount(partCount: unknown, maxParts = MAX_SNAPSHOT_PARTS): boolean {
  if (partCount === undefined) return true;
  return typeof partCount === "number" && Number.isSafeInteger(partCount) && partCount >= 1 && partCount <= maxParts;
}

function snapshotEntryPaths(entry: { relPath: string; partCount?: number }): string[] {
  const count =
    typeof entry.partCount === "number" && Number.isSafeInteger(entry.partCount) && entry.partCount > 1
      ? Math.min(entry.partCount, MAX_SNAPSHOT_PARTS)
      : 1;
  const paths = [];
  for (let i = 1; i < count; i++) paths.push(snapshotPartRelPath(entry.relPath, i));
  paths.push(entry.relPath);
  return paths;
}

async function deleteSnapshotPaths(
  syncDir: string,
  ownerDeviceId: string,
  paths: string[],
  actorDeviceId = ownerDeviceId,
): Promise<string[]> {
  const targetDeviceId = ownerDeviceId !== actorDeviceId ? ownerDeviceId : undefined;
  const failed = [];
  for (const path of paths) {
    if (
      isOwnedSnapshotRelPath(ownerDeviceId, path) &&
      !(await syncDeleteFileConfirmed(syncDir, actorDeviceId, path, targetDeviceId))
    ) {
      failed.push(path);
    }
  }
  return failed;
}

async function pruneUnpublishedPaths(syncDir: string, deviceId: string, entries: SnapshotIndexEntry[]): Promise<boolean> {
  const pending = await getPendingPrunePaths(syncDir);
  if (!pending.length) return true;
  // A host reply can be lost after the index was committed. Its files must survive a retry.
  const published = new Set(entries.flatMap(snapshotEntryPaths));
  const failed = await deleteSnapshotPaths(syncDir, deviceId, pending.filter((path) => !published.has(path)));
  await setPendingPrunePaths(syncDir, failed);
  return failed.length === 0;
}

function prepareSnapshot(identity: DeviceIdentity, snapshot: SessionSnapshot) {
  const relPath = `devices/${identity.deviceId}/snapshots/${buildSnapshotFilename(snapshot)}`;
  const tabChunks = shardByBytes(snapshot.tabs);
  const partCount = tabChunks.length;
  const enriched: SyncedSnapshotEnvelope = {
    ...snapshot,
    schemaVersion: 2,
    deviceId: identity.deviceId,
    deviceName: identity.deviceName,
    tabs: tabChunks[0] ?? [],
    partCount: partCount > 1 ? partCount : undefined,
  };

  const nextEntry: SnapshotIndexEntry = {
    id: enriched.id,
    complete: enriched.complete,
    capturedAt: enriched.capturedAt,
    tabCount: enriched.tabCount,
    windowCount: enriched.windowCount ?? Math.max(1, new Set(snapshot.tabs.map((t) => t.windowId)).size),
    trigger: enriched.trigger ?? "auto",
    label: enriched.label,
    relPath,
    partCount: partCount > 1 ? partCount : undefined,
  };

  const files = new Map<string, SyncedSnapshotPart | SyncedSnapshotEnvelope>();
  for (let i = 1; i < partCount; i++) {
    const part: SyncedSnapshotPart = {
      schemaVersion: 2,
      snapshotId: snapshot.id,
      partIndex: i,
      tabs: tabChunks[i]!,
    };
    files.set(snapshotPartRelPath(relPath, i), part);
  }
  files.set(relPath, enriched);
  return { entry: nextEntry, files };
}

async function pushSnapshotUnlocked(
  syncDir: string,
  identity: DeviceIdentity,
  snapshot: SessionSnapshot,
  now: number,
): Promise<boolean> {
  if (snapshot.tabCount > MAX_RESTORE_TABS || snapshot.tabCount !== snapshot.tabs.length ||
      await readDeletion(syncDir, identity.deviceId, identity.deviceId, snapshot.id) !== "missing") return false;
  const indexRead = await readSnapshotIndex(syncDir, identity.deviceId);
  if (indexRead.status === "error") {
    return false;
  }

  const entries: SnapshotIndexEntry[] =
    indexRead.status === "ok" && Array.isArray(indexRead.value.snapshots) ? [...indexRead.value.snapshots] : [];

  const { entry: nextEntry, files } = prepareSnapshot(identity, snapshot);
  if (files.size > MAX_SNAPSHOT_PARTS) return false;
  const deduped = [nextEntry, ...entries.filter((e) => e.id !== nextEntry.id)];
  const { keep, drop } = pruneSnapshotsGfs(deduped, now);

  const nextIndex: DeviceSnapshotIndex = {
    schemaVersion: 1,
    deviceId: identity.deviceId,
    deviceName: identity.deviceName,
    updatedAt: now,
    snapshots: keep,
  };

  // Either index can be live after an interruption. Keep cleanup candidates until the committed index identifies its files.
  await addPendingPrunePaths(syncDir, [...snapshotEntryPaths(nextEntry), ...drop.flatMap(snapshotEntryPaths)]);

  for (const [path, contents] of files) {
    if (!await syncWriteJson(syncDir, identity.deviceId, path, contents)) return false;
  }

  if (!(await publishSnapshotIndex(syncDir, nextIndex))) return false;
  const pruned = await pruneUnpublishedPaths(syncDir, identity.deviceId, keep);
  await writeDeviceMeta(syncDir, identity, now);
  return pruned;
}

export async function pushSnapshotToSync(snapshot: SessionSnapshot, now = Date.now()): Promise<boolean> {
  return enqueueSnapshotSync(async () => {
    const syncDir = await getReadySyncDir();
    if (!syncDir) return false;
    const identity = await loadDeviceIdentity();
    return pushSnapshotUnlocked(syncDir, identity, snapshot, now);
  });
}

async function deleteSyncedSnapshotLocked(
  syncDir: string,
  identity: DeviceIdentity,
  id: string,
  ownerDeviceId = identity.deviceId,
): Promise<"deleted" | "not_found" | "retry"> {
  const isOwn = ownerDeviceId === identity.deviceId;
  const indexRead = await readSnapshotIndex(syncDir, identity.deviceId, ownerDeviceId);
  if (indexRead.status === "error") return "retry";
  const entries = indexRead.status === "ok" ? indexRead.value.snapshots : [];
  const target = entries.find((s) => s.id === id);
  if (!target || indexRead.status !== "ok") {
    if (!isOwn) return "not_found";
    return (await pruneUnpublishedPaths(syncDir, identity.deviceId, entries)) ? "not_found" : "retry";
  }
  const idx = indexRead.value;
  if (!isOwnedSnapshotRelPath(ownerDeviceId, target.relPath)) return "not_found";
  if (!isOwn && !await syncWriteJson(syncDir, identity.deviceId, deletionPath(ownerDeviceId, id), { id }, ownerDeviceId)) {
    return "retry";
  }

  const failed = await deleteSnapshotPaths(syncDir, ownerDeviceId, snapshotEntryPaths(target), identity.deviceId);
  if (failed.length > 0) return "retry";

  const remaining = idx.snapshots.filter((s) => s.id !== id);
  const indexWritten = await publishSnapshotIndex(
    syncDir,
    {
      ...idx,
      updatedAt: Date.now(),
      snapshots: remaining,
    },
    identity.deviceId,
  );
  return indexWritten ? "deleted" : "retry";
}

export async function deleteSyncedSnapshot(
  id: string,
  folder?: string | null,
  ownerDeviceId?: string,
): Promise<boolean> {
  const targetDir = folder === undefined ? await getActiveSyncDir() : folder;
  if (!targetDir) return false;
  return enqueueSnapshotSync(async () => {
    const identity = await loadDeviceIdentity();
    const owner = ownerDeviceId || identity.deviceId;
    const isOwn = owner === identity.deviceId;

    if ((await getReadySyncDir()) !== targetDir) {
      if (isOwn) await addPendingSnapshotDelete(targetDir, id);
      return false;
    }

    const outcome = await deleteSyncedSnapshotLocked(targetDir, identity, id, owner);
    if (outcome === "retry") {
      if (isOwn) await addPendingSnapshotDelete(targetDir, id);
      return false;
    }

    if (isOwn) {
      const pending = await loadPendingSnapshotDeletes(targetDir);
      if (pending.includes(id)) {
        await setPendingSnapshotDeletesForDir(
          targetDir,
          pending.filter((x) => x !== id),
        );
      }
    }
    return outcome === "deleted";
  });
}

/**
 * Drains pending snapshot deletions and failed prunes for the CURRENT sync folder,
 * then re-reads fresh local snapshots inside the upload queue so a deleted snapshot
 * can never be re-uploaded.
 */
export async function syncPendingLocalSnapshots(
  loadLocalSnapshots: () => Promise<SessionSnapshot[]>,
  now = Date.now(),
  removeLocal?: (ids: Set<string>) => Promise<boolean>,
): Promise<{ ok: boolean; uploaded: number; deleted: number }> {
  return enqueueSnapshotSync(async () => {
    const syncDir = await getReadySyncDir();
    if (!syncDir) return { ok: false, uploaded: 0, deleted: 0 };
    const identity = await loadDeviceIdentity();

    // 1. Drain pending snapshot deletions for THIS folder only (preserving other folders' pending queues).
    let deleted = 0;
    let deleteOk = true;
    const pendingDeletes = await loadPendingSnapshotDeletes(syncDir);
    if (pendingDeletes.length > 0) {
      const stillPending: string[] = [];
      for (const id of pendingDeletes) {
        const outcome = await deleteSyncedSnapshotLocked(syncDir, identity, id);
        if (outcome === "deleted") {
          deleted++;
        } else if (outcome === "retry") {
          stillPending.push(id);
          deleteOk = false;
        }
      }
      await setPendingSnapshotDeletesForDir(syncDir, stillPending);
    }

    const indexRead = await readSnapshotIndex(syncDir, identity.deviceId);
    if (indexRead.status === "error") {
      return { ok: false, uploaded: 0, deleted };
    }
    let pruneOk = await pruneUnpublishedPaths(
      syncDir,
      identity.deviceId,
      indexRead.status === "ok" ? indexRead.value.snapshots : [],
    );
    if (indexRead.status === "ok" && !(await cleanIndexParts(syncDir, identity.deviceId, indexRead.value.generation))) {
      pruneOk = false;
    }
    const presentInFolder = new Map(
      indexRead.status === "ok" && Array.isArray(indexRead.value.snapshots)
        ? indexRead.value.snapshots.map((s) => [s.id, s] as const)
        : [],
    );

    const freshLocal = await loadLocalSnapshots();
    const stillPendingDeleteSet = new Set(await loadPendingSnapshotDeletes(syncDir));
    const owner = identity.deviceId;
    const listedPaths = await listSnapshotPaths(syncDir, owner);
    const removed = new Set<string>();
    const candidates = new Set(freshLocal.map(s => s.id));
    if (listedPaths) {
      for (const id of presentInFolder.keys()) {
        if (listedPaths.has(deletionPath(owner, id))) candidates.add(id);
      }
    }
    for (const id of candidates) {
      if (listedPaths && !listedPaths.has(deletionPath(owner, id))) continue;
      const state = await readDeletion(syncDir, owner, owner, id);
      if (state === "missing" && !listedPaths) continue;
      stillPendingDeleteSet.add(id);
      if (state !== "deleted") {
        deleteOk = false;
        continue;
      }
      removed.add(id);
      if (presentInFolder.has(id)) {
        const outcome = await deleteSyncedSnapshotLocked(syncDir, identity, id);
        if (outcome === "retry") deleteOk = false;
        if (outcome === "deleted") deleted++;
      }
    }
    if (removed.size) await removeLocal?.(removed);

    let uploaded = 0;
    let uploadOk = true;
    const ordered = [...freshLocal].sort((a, b) => a.capturedAt - b.capturedAt);
    for (const snap of ordered) {
      if (stillPendingDeleteSet.has(snap.id)) continue;
      const indexed = presentInFolder.get(snap.id);
      if (indexed && (await isSnapshotPublished(syncDir, identity.deviceId, indexed, snap, listedPaths))) continue;
      // Re-verify membership right before writing so a concurrent deletion is never resurrected.
      const currentLocalIds = new Set((await loadLocalSnapshots()).map((s) => s.id));
      if (!currentLocalIds.has(snap.id)) continue;
      const ok = await pushSnapshotUnlocked(syncDir, identity, snap, now);
      if (ok) {
        uploaded++;
      } else {
        uploadOk = false;
      }
    }
    return { ok: deleteOk && pruneOk && uploadOk, uploaded, deleted };
  });
}

/** Empty bodies need repair. Empty deletion records must block repair until they can be verified. */
async function listSnapshotPaths(syncDir: string, deviceId: string, owner = deviceId): Promise<Set<string> | null> {
  const listing = await syncListFilesResult(syncDir, deviceId, `devices/${owner}/snapshots`);
  if (!listing.ok) return null;
  return new Set(listing.files.filter(file => file.sizeBytes > 0 || file.relPath.includes("/deleted-")).map(file => file.relPath));
}

async function visibleEntries(syncDir: string, reader: string, index: DeviceSnapshotIndex): Promise<SnapshotIndexEntry[]> {
  const paths = await listSnapshotPaths(syncDir, reader, index.deviceId);
  if (!paths) return index.snapshots;
  const entries = [];
  for (const entry of index.snapshots) {
    if (paths.has(deletionPath(index.deviceId, entry.id)) &&
        await readDeletion(syncDir, reader, index.deviceId, entry.id) === "deleted") continue;
    entries.push(entry);
  }
  return entries;
}

function hasListedFiles(entry: SnapshotIndexEntry, paths: Set<string>): boolean {
  const count = entry.partCount ?? 1;
  return Number.isSafeInteger(count) && count >= 1 && count <= MAX_SNAPSHOT_PARTS && count <= paths.size &&
    snapshotEntryPaths(entry).every(path => paths.has(path));
}

/**
 * Periodic sync runs every few minutes, so it trusts the listing instead of
 * reading every published snapshot back from a cloud folder. A missing or empty
 * part still triggers a re-upload.
 */
async function isSnapshotPublished(
  syncDir: string,
  deviceId: string,
  indexed: SnapshotIndexEntry,
  local: SessionSnapshot,
  listedPaths: Set<string> | null,
): Promise<boolean> {
  if (!listedPaths) return hasCompleteSnapshot(syncDir, deviceId, indexed, local);
  return isOwnedSnapshotRelPath(deviceId, indexed.relPath) && indexed.tabCount === local.tabs.length &&
    hasListedFiles(indexed, listedPaths);
}

async function hasCompleteSnapshot(
  syncDir: string,
  deviceId: string,
  indexed: SnapshotIndexEntry,
  local: SessionSnapshot,
): Promise<boolean> {
  if (!isOwnedSnapshotRelPath(deviceId, indexed.relPath)) return false;
  const saved = await readSnapshotFiles(syncDir, deviceId, indexed.relPath);
  return saved?.id === local.id && saved.tabs.length === local.tabs.length;
}

export async function loadPublishedSnapshotIds(manuals: SessionSnapshot[]): Promise<Set<string>> {
  const published = new Set<string>();
  const syncDir = await getReadySyncDir(false);
  if (!syncDir) return published;
  const { deviceId } = await loadDeviceIdentity();
  const index = await readSnapshotIndex(syncDir, deviceId);
  if (index.status !== "ok") return published;
  const entries = new Map(index.value.snapshots.map((entry) => [entry.id, entry]));
  for (const local of manuals) {
    const entry = entries.get(local.id);
    if (entry && (await hasCompleteSnapshot(syncDir, deviceId, entry, local))) published.add(local.id);
  }
  return published;
}

export async function listSyncedSnapshots(): Promise<SnapshotListItem[]> {
  const syncDir = await getReadySyncDir(false);
  if (!syncDir) return [];
  const [identity, pendingDeletes] = await Promise.all([loadDeviceIdentity(), loadPendingSnapshotDeletes(syncDir)]);
  const pendingSet = new Set(pendingDeletes);
  const listRes = await syncListFilesResult(syncDir, identity.deviceId, "devices");
  if (!listRes.ok) return [];

  const indexFiles = listRes.files.filter((f) => /^devices\/[^/]+\/index\.json$/.test(f.relPath));
  const results: SnapshotListItem[] = [];
  for (const file of indexFiles) {
    const owner = file.relPath.split("/")[1]!;
    const index = await readSnapshotIndex(syncDir, identity.deviceId, owner);
    if (index.status !== "ok") continue;
    const idx = index.value;
    for (const entry of await visibleEntries(syncDir, identity.deviceId, idx)) {
      if (!isValidIndexEntry(entry) || !isOwnedSnapshotRelPath(idx.deviceId, entry.relPath)) continue;
      if (idx.deviceId === identity.deviceId && pendingSet.has(entry.id)) continue;
      if (!isValidPartCount(entry.partCount)) continue;
      results.push({
        id: entry.id,
        complete: entry.complete,
        capturedAt: entry.capturedAt,
        tabCount: entry.tabCount,
        windowCount: entry.windowCount || 1,
        trigger: entry.trigger ?? "auto",
        label: entry.label,
        deviceId: idx.deviceId,
        deviceName: idx.deviceName,
        source: "sync",
        syncDir,
        relPath: entry.relPath,
      });
    }
  }

  results.sort((a, b) => b.capturedAt - a.capturedAt);
  return results;
}

function isSameComputerDevice(
  isCurrent: boolean,
  currentHostname: string | null | undefined,
  otherHostname: string | undefined,
  otherDeviceName: string,
): boolean {
  if (isCurrent) return true;
  if (!currentHostname) return false;
  const normCurrent = currentHostname.trim().toLowerCase();
  if (!normCurrent) return false;
  if (otherHostname) {
    return otherHostname.trim().toLowerCase() === normCurrent;
  }
  // Legacy meta.json files did not record hostname; fall back to matching default hostname-based deviceName.
  return otherDeviceName.trim().toLowerCase() === normCurrent;
}

export async function listSyncedDevices(): Promise<SyncedDeviceInfo[]> {
  const status = await getSyncStatus();
  if (!status.hostConnected || status.hostOutdated || !status.enabled || !status.syncDir) return [];
  const syncDir = status.syncDir;
  const [pendingDeletes, listRes] = await Promise.all([
    loadPendingSnapshotDeletes(syncDir),
    syncListFilesResult(syncDir, status.deviceId, "devices"),
  ]);
  if (!listRes.ok) return [];
  const pendingSet = new Set(pendingDeletes);

  const deviceIds = new Set<string>([status.deviceId]);
  for (const file of listRes.files) {
    const match = /^devices\/([^/]+)\/(meta|index|config-v2)\.json$/.exec(file.relPath);
    if (match?.[1]) deviceIds.add(match[1]);
  }

  const devices: SyncedDeviceInfo[] = [];
  for (const owner of deviceIds) {
    const isCurrent = owner === status.deviceId;
    const [meta, index] = await Promise.all([
      syncReadJson<DeviceMeta>(syncDir, status.deviceId, `devices/${owner}/meta.json`),
      readSnapshotIndex(syncDir, status.deviceId, owner),
    ]);
    const idx = index.status === "ok" ? index.value : null;
    if (!isCurrent && !meta && !idx) continue;

    const entries = idx ? await visibleEntries(syncDir, status.deviceId, idx) : [];
    const visibleSnapshots = isCurrent ? entries.filter(s => !pendingSet.has(s.id)) : entries;
    const newestCapturedAt = visibleSnapshots.reduce((max, s) => Math.max(max, s.capturedAt), 0);
    const lastSeenAtCandidates = [
      meta?.lastSeenAt ?? 0,
      idx?.updatedAt ?? 0,
      newestCapturedAt,
    ].filter((n) => n > 0);
    const lastSeenAt = lastSeenAtCandidates.length > 0 ? Math.max(...lastSeenAtCandidates) : null;
    const deviceName = (isCurrent ? status.deviceName : undefined) || meta?.deviceName || idx?.deviceName || owner;
    const hostname = meta?.hostname || (isCurrent ? status.hostname ?? undefined : undefined);

    devices.push({
      deviceId: owner,
      deviceName,
      hostname,
      lastSeenAt,
      snapshotCount: visibleSnapshots.length,
      isCurrent,
      isSameComputer: isSameComputerDevice(isCurrent, status.hostname, hostname, deviceName),
    });
  }

  devices.sort((a, b) => {
    if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1;
    if (a.isSameComputer !== b.isSameComputer) return a.isSameComputer ? -1 : 1;
    return (b.lastSeenAt ?? 0) - (a.lastSeenAt ?? 0) || a.deviceId.localeCompare(b.deviceId);
  });
  return devices;
}

export async function removeSyncedDevice(targetDeviceId: string): Promise<{ ok: boolean; error?: string }> {
  return enqueueSnapshotSync(async () => {
    const status = await getSyncStatus();
    if (!status.hostConnected || status.hostOutdated || !status.enabled || !status.writable || !status.syncDir) {
      return { ok: false, error: "Sync folder is not ready." };
    }
    if (!status.supportsDeviceManagement) {
      return { ok: false, error: "Update Local Companion to manage other devices." };
    }
    if (!targetDeviceId || targetDeviceId === status.deviceId) {
      return { ok: false, error: "Cannot remove the current browser." };
    }
    const ok = await syncDeleteDeviceFolder(status.syncDir, status.deviceId, targetDeviceId);
    return ok ? { ok: true } : { ok: false, error: "Failed to remove device folder." };
  });
}

async function readHistoryForAdoption(syncDir: string, reader: string, owner: string) {
  const [index, listing] = await Promise.all([
    readSnapshotIndex(syncDir, reader, owner, true),
    syncListFilesResult(syncDir, reader, `devices/${owner}/snapshots`),
  ]);
  if (index.status === "error" || !listing.ok) return null;
  if (index.status === "missing") {
    const parts = await syncListFilesResult(syncDir, reader, `devices/${owner}/index-parts`);
    if (!parts.ok || parts.files.length) return null;
  }
  const entries = new Map<string, SnapshotIndexEntry>();
  const files = new Set(listing.files.map(file => file.relPath));
  const unindexed = new Set(files);
  const deleted = new Set<string>();
  const stalePaths: string[] = [];
  for (const path of unindexed) {
    const marker = /\/deleted-([a-zA-Z0-9_-]{1,64})\.json$/.exec(path);
    if (!marker) continue;
    if (await readDeletion(syncDir, reader, owner, marker[1]!) !== "deleted") return null;
    unindexed.delete(path);
  }
  if (index.status === "ok") {
    for (const entry of index.value.snapshots) {
      if (entries.has(entry.id) || deleted.has(entry.id) || !isOwnedSnapshotRelPath(owner, entry.relPath) ||
          !isValidPartCount(entry.partCount) || entry.tabCount > MAX_RESTORE_TABS) return null;
      // Only the inactive installation needs its stale index repaired here.
      const removed = files.has(deletionPath(owner, entry.id));
      if (removed && owner === reader) return null;
      for (const path of snapshotEntryPaths(entry)) {
        if (removed && !files.has(path)) continue;
        if (!unindexed.delete(path)) return null;
        if (!removed) continue;
        const file = await syncReadJson<unknown>(syncDir, reader, path);
        if (!file || typeof file !== "object") return null;
        const matches = path === entry.relPath
          ? "id" in file && file.id === entry.id
          : "snapshotId" in file && file.snapshotId === entry.id;
        if (!matches) return null;
        stalePaths.push(path);
      }
      if (removed) deleted.add(entry.id);
      else entries.set(entry.id, entry);
    }
  }
  const manifest = index.status === "ok" ? index.value : null;
  // The cloud client can deliver a different generation while snapshots are being copied.
  async function unchanged(): Promise<boolean> {
    const current = await readHistoryForAdoption(syncDir, reader, owner);
    if (!current || current.files.size !== files.size || JSON.stringify(current.index) !== JSON.stringify(manifest)) {
      return false;
    }
    for (const path of files) if (!current.files.has(path)) return false;
    return true;
  }
  return { index: manifest, entries, needsRepair: deleted.size > 0, stalePaths, files, unindexed, unchanged };
}

function sameSnapshot(a: SessionSnapshot, b: SessionSnapshot): boolean {
  const data = (s: SessionSnapshot) =>
    [s.id, s.capturedAt, s.complete, s.trigger, s.label, s.tabCount, s.windowCount, s.windows, s.tabs];
  return JSON.stringify(data(a)) === JSON.stringify(data(b));
}

export async function adoptSyncedDevice(
  targetDeviceId: string,
  loadLocalSnapshots: () => Promise<SessionSnapshot[]>,
  now = Date.now(),
): Promise<{ ok: boolean; migrated: number; identity?: DeviceIdentity; cleanedOldFolder?: boolean; error?: string }> {
  return enqueueSnapshotSync(async () => {
    const status = await getSyncStatus();
    if (!status.hostConnected || status.hostOutdated || !status.enabled || !status.writable || !status.syncDir) {
      return { ok: false, migrated: 0, error: "Sync folder is not ready." };
    }
    if (!status.supportsDeviceManagement) {
      return { ok: false, migrated: 0, error: "Update Local Companion to resume another device's history." };
    }
    const oldDeviceId = status.deviceId;
    const syncDir = status.syncDir;
    if (!ID_RE.test(targetDeviceId) || targetDeviceId === oldDeviceId) {
      return { ok: false, migrated: 0, error: "Select another device to resume." };
    }

    const [targetMeta, source, target, local, pending] = await Promise.all([
      syncReadJson<DeviceMeta>(syncDir, oldDeviceId, `devices/${targetDeviceId}/meta.json`),
      readHistoryForAdoption(syncDir, oldDeviceId, oldDeviceId),
      readHistoryForAdoption(syncDir, oldDeviceId, targetDeviceId),
      loadLocalSnapshots(),
      loadPendingSnapshotDeletes(syncDir),
    ]);
    const incomplete = { ok: false, migrated: 0, error: "Could not verify all backups. Sync the folder and try again." };
    if (!source || !target || source.unindexed.size || pending.length) return incomplete;
    if (!targetMeta && !target.index) {
      return { ok: false, migrated: 0, error: "Target device was not found in the sync folder." };
    }
    const preferredName = targetMeta?.deviceName || target.index?.deviceName;
    if (preferredName !== undefined && typeof preferredName !== "string") return incomplete;
    const nextIdentity = await prepareDeviceIdentity(targetDeviceId, preferredName);
    const cached = new Map(local.map(s => [s.id, s]));
    const candidates = new Map<string, SessionSnapshot | SnapshotIndexEntry>(cached);
    for (const [id, entry] of source.entries) candidates.set(id, entry);
    const expectedPaths = new Set<string>();
    for (const candidate of candidates.values()) {
      if (!Number.isFinite(new Date(candidate.capturedAt).getTime())) return incomplete;
      expectedPaths.add(`devices/${targetDeviceId}/snapshots/${buildSnapshotFilename(candidate)}`);
    }
    for (const path of target.unindexed) {
      if (!expectedPaths.has(path.replace(/_p[1-9]\d*\.json$/, ".json"))) return incomplete;
    }
    const additions: SnapshotIndexEntry[] = [];
    for (const id of candidates.keys()) {
      if (source.files.has(deletionPath(oldDeviceId, id)) || target.files.has(deletionPath(targetDeviceId, id))) {
        return incomplete;
      }
      const entry = source.entries.get(id);
      const copy = cached.get(id);
      const snap: SyncedSnapshotEnvelope | null | undefined = entry
        ? await readSnapshotFiles(syncDir, oldDeviceId, entry.relPath) : copy;
      if (!snap || snap.id !== id || !ID_RE.test(id) ||
          snap.tabCount > MAX_RESTORE_TABS || snap.tabs.length !== snap.tabCount ||
          (entry && (entry.tabCount !== snap.tabCount || entry.capturedAt !== snap.capturedAt ||
            (entry.partCount ?? 1) !== (snap.partCount ?? 1))) ||
          (copy && !sameSnapshot(snap, copy))) return incomplete;

      const existing = target.entries.get(id);
      if (existing) {
        const body = await readSnapshotFiles(syncDir, oldDeviceId, existing.relPath);
        if (!body || existing.tabCount !== snap.tabCount || !sameSnapshot(snap, body)) return incomplete;
        continue;
      }

      // A failed index write can leave a partial copy. Reuse only identical files.
      const prepared = prepareSnapshot(nextIdentity, snap);
      if (prepared.files.size > MAX_SNAPSHOT_PARTS) return incomplete;
      for (const [path, contents] of prepared.files) {
        if (target.files.has(path)) {
          if (!target.unindexed.delete(path)) return incomplete;
          const prior = await syncReadJson(syncDir, oldDeviceId, path);
          if (JSON.stringify(prior) !== JSON.stringify(contents)) return incomplete;
        } else {
          if (!await syncWriteJson(syncDir, oldDeviceId, path, contents, targetDeviceId)) return incomplete;
          target.files.add(path);
        }
      }
      const saved = await readSnapshotFiles(syncDir, oldDeviceId, prepared.entry.relPath);
      if (!saved || !sameSnapshot(snap, saved)) return incomplete;
      additions.push(prepared.entry);
    }
    if (target.unindexed.size || !await target.unchanged()) return incomplete;

    // Publish the merge once. Rotation must not discard a source backup mid-transfer.
    const migrated = additions.length;
    if (migrated || target.needsRepair) {
      const failed = await deleteSnapshotPaths(syncDir, targetDeviceId, target.stalePaths, oldDeviceId);
      if (failed.length) return incomplete;
      const snapshots = [...target.entries.values(), ...additions].sort((a, b) => b.capturedAt - a.capturedAt);
      const published = await publishSnapshotIndex(syncDir, {
        schemaVersion: 1, deviceId: targetDeviceId, deviceName: nextIdentity.deviceName, updatedAt: now, snapshots,
      }, oldDeviceId);
      if (!published) return incomplete;
      const confirmed = await readSnapshotIndex(syncDir, oldDeviceId, targetDeviceId, true);
      if (confirmed.status !== "ok" || JSON.stringify(confirmed.value.snapshots) !== JSON.stringify(snapshots)) return incomplete;
    }

    if (!await source.unchanged()) return incomplete;
    const approve = await sendNativeCommand({ cmd: "sync_set_folder", deviceId: targetDeviceId, path: syncDir });
    if (!approve?.ok || approve.syncDir !== syncDir) {
      return { ok: false, migrated, error: approve?.error ?? "Failed to approve sync folder for target device." };
    }
    if (!await writeDeviceMeta(syncDir, nextIdentity, now)) {
      return { ok: false, migrated, error: "Could not save the device name and sync time. Try again." };
    }
    await saveDeviceIdentity(nextIdentity);
    const cleanedOldFolder = await syncDeleteDeviceFolder(syncDir, nextIdentity.deviceId, oldDeviceId);
    await sendNativeCommand({ cmd: "sync_set_folder", deviceId: oldDeviceId, path: null });
    await setPendingPrunePaths(syncDir, []);

    return { ok: true, migrated, identity: nextIdentity, cleanedOldFolder };
  });
}

export async function findDeviceSnapshotEntry(
  matches: (entry: SnapshotIndexEntry) => boolean,
): Promise<SnapshotIndexEntry | undefined> {
  const syncDir = await getReadySyncDir(false);
  if (!syncDir) return;
  const { deviceId } = await loadDeviceIdentity();
  const index = await readSnapshotIndex(syncDir, deviceId);
  if (index.status !== "ok") return;
  const pending = new Set(await loadPendingSnapshotDeletes(syncDir));
  const candidates = index.value.snapshots.filter(entry =>
    !pending.has(entry.id) && isOwnedSnapshotRelPath(deviceId, entry.relPath) && matches(entry)
  ).sort((a, b) => b.capturedAt - a.capturedAt);
  if (!candidates.length) return;

  // The index and the snapshot parts can arrive independently in a cloud folder.
  const paths = await listSnapshotPaths(syncDir, deviceId);
  for (const entry of candidates) {
    if ((!paths || paths.has(deletionPath(deviceId, entry.id))) &&
        await readDeletion(syncDir, deviceId, deviceId, entry.id) === "deleted") continue;
    if (paths) {
      if (hasListedFiles(entry, paths)) return entry;
      continue;
    }
    const saved = await readSnapshotFiles(syncDir, deviceId, entry.relPath);
    if (saved?.id === entry.id && saved.tabCount === entry.tabCount) return entry;
  }
}

export async function readSyncedSnapshot(relPath: string): Promise<SessionSnapshot | null> {
  const syncDir = await getReadySyncDir(false);
  if (!syncDir) return null;
  const match = /^devices\/([^/]+)\/snapshots\/[^/]+\.json$/.exec(relPath);
  if (!match || !isOwnedSnapshotRelPath(match[1]!, relPath)) return null;
  const ownerId = match[1]!;
  const { deviceId } = await loadDeviceIdentity();
  const indexRead = await readSnapshotIndex(syncDir, deviceId, ownerId);
  if (indexRead.status !== "ok") return null;
  const entry = indexRead.value.snapshots.find((s) => s.relPath === relPath);
  if (!entry || entry.tabCount > MAX_RESTORE_TABS || !isValidPartCount(entry.partCount)) return null;
  if (await readDeletion(syncDir, deviceId, ownerId, entry.id) === "deleted") return null;
  const snapshot = await readSnapshotFiles(syncDir, deviceId, relPath);
  if (!snapshot || entry.id !== snapshot.id || entry.tabCount !== snapshot.tabCount) return null;
  return snapshot;
}

async function readSnapshotFiles(syncDir: string, deviceId: string, relPath: string): Promise<SyncedSnapshotEnvelope | null> {
  const primary = await syncReadJson<SyncedSnapshotEnvelope>(syncDir, deviceId, relPath);
  if (!primary || !Array.isArray(primary.tabs)) return null;
  if (!isValidPartCount(primary.partCount)) return null;
  if (
    typeof primary.tabCount !== "number" ||
    !Number.isSafeInteger(primary.tabCount) ||
    primary.tabCount < 0 ||
    primary.tabCount > MAX_RESTORE_TABS
  ) {
    return null;
  }

  const partCount = typeof primary.partCount === "number" && primary.partCount > 1 ? primary.partCount : 1;
  if (partCount === 1) return primary.tabs.length === primary.tabCount ? primary : null;

  const allTabs = [...primary.tabs];
  if (allTabs.length > MAX_RESTORE_TABS) return null;
  for (let i = 1; i < partCount; i++) {
    const part = await syncReadJson<SyncedSnapshotPart>(syncDir, deviceId, snapshotPartRelPath(relPath, i));
    if (!part || part.snapshotId !== primary.id || part.partIndex !== i || !Array.isArray(part.tabs)) {
      return null;
    }
    if (allTabs.length + part.tabs.length > MAX_RESTORE_TABS) return null;
    allTabs.push(...part.tabs);
  }
  return allTabs.length === primary.tabCount ? { ...primary, tabs: allTabs } : null;
}
