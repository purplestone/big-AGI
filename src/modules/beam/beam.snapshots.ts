/**
 * Beam workspace snapshots: the rays, fusions and input history a Beam is made of, so a page refresh can put the
 * same beam back (as an idle workspace, never re-running anything by itself).
 *
 * Kept out of the chat store on purpose: a Beam is a per-conversation overlay (vanilla store), and its outputs only
 * reach the chat when the user applies them. One IndexedDB record per conversation, versioned, with a TTL for records
 * whose beam was never closed (tab killed, conversation deleted).
 *
 * Not persisted: AbortControllers, React nodes, input waits and the success callback - all are rebuilt on restore.
 */
import type { StoreApi } from 'zustand';
import { createStore, del, get, keys, set } from 'idb-keyval';

import type { DBlobAssetId } from '~/common/stores/blob/dblobs-portability';
import type { DConversationId } from '~/common/stores/chat/chat.conversation';
import { collectFragmentAssetIds, gcRegisterAssetCollector } from '~/common/stores/chat/chat.gc';
import { duplicateDMessage } from '~/common/stores/chat/chat.message';
import type { DMessage, DMessageId } from '~/common/stores/chat/chat.message';
import { useChatStore } from '~/common/stores/chat/store-chats';
import type { DLLMId } from '~/common/stores/llms/llms.types';
import { isBrowser } from '~/common/util/pwaUtils';

import type { BeamStatus } from './beam.status';
import type { BFusion } from './gather/beam.gather';
import type { FFactoryId } from './gather/instructions/beam.gather.factories';
import type { Instruction } from './gather/instructions/beam.gather.execution';
import type { BRay } from './scatter/beam.scatter';
import type { BeamRestore, BeamStore, BeamSuccessCallback } from './store-beam_vanilla';


// configuration

const SNAPSHOT_VERSION = 1 as const;
const SNAPSHOT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000; // a beam left open for longer is stale, not restored
const SNAPSHOT_SAVE_THROTTLE_MS = 1000;             // streaming updates arrive per token, checkpoint this often
const IDB_DB_NAME = 'big-agi-beam';                 // separate from the chats' keyval-store, and from the image DB
const IDB_STORE_NAME = 'snapshots';


// types

interface BeamSnapshotRay {
  rayId: BRay['rayId'];
  status: BeamStatus;
  message: DMessage;
  rayLlmId: DLLMId | null;
  scatterIssue?: string;
  userSelected: boolean;
  imported: boolean;
}

interface BeamSnapshotFusion {
  fusionId: BFusion['fusionId'];
  factoryId: FFactoryId;
  instructions: Instruction[];
  llmId: DLLMId | null;
  stage: BeamStatus;
  fusedInputsCount?: number;
  errorText?: string;
  outputDMessage?: DMessage;
}

interface BeamSnapshot {
  version: typeof SNAPSHOT_VERSION;
  savedAt: number;
  isEditMode: boolean;
  isMaximized: boolean;
  destReplaceMessageId: DMessageId | null;
  inputHistory: DMessage[];
  rays: BeamSnapshotRay[];
  fusions: BeamSnapshotFusion[];
  currentGatherLlmId: DLLMId | null;
  currentFactoryId: FFactoryId | null;
}


// idb (lazy: createStore opens the database immediately, and this module is also evaluated on the server)

let _idbStore: ReturnType<typeof createStore> | null = null;

function _store() {
  if (!_idbStore)
    _idbStore = createStore(IDB_DB_NAME, IDB_STORE_NAME);
  return _idbStore;
}

function _idbAvailable(): boolean {
  return isBrowser && typeof indexedDB !== 'undefined';
}


// capture / restore shapes

const _settleStatus = (status: BeamStatus): BeamStatus =>
  status === 'running' ? 'aborted' : status; // a refresh interrupts the run; nothing reconnects on its own

const _settleMessage = (message: DMessage): DMessage =>
  message.pendingIncomplete ? { ...message, pendingIncomplete: undefined } : message;

function _snapshotFromStore(state: BeamStore): BeamSnapshot {
  return {
    version: SNAPSHOT_VERSION,
    savedAt: Date.now(),
    isEditMode: state.isEditMode,
    isMaximized: state.isMaximized,
    destReplaceMessageId: state.destReplaceMessageId,
    inputHistory: state.inputHistory ?? [],
    rays: state.rays.map((ray): BeamSnapshotRay => ({
      rayId: ray.rayId,
      status: _settleStatus(ray.status),
      message: _settleMessage(ray.message),
      rayLlmId: ray.rayLlmId,
      ...(ray.scatterIssue ? { scatterIssue: ray.scatterIssue } : {}),
      userSelected: ray.userSelected,
      imported: ray.imported,
    })),
    fusions: state.fusions.map((fusion): BeamSnapshotFusion => ({
      fusionId: fusion.fusionId,
      factoryId: fusion.factoryId,
      instructions: fusion.instructions,
      llmId: fusion.llmId,
      stage: _settleStatus(fusion.stage),
      ...(fusion.fusedInputsCount !== undefined ? { fusedInputsCount: fusion.fusedInputsCount } : {}),
      ...(fusion.errorText ? { errorText: fusion.errorText } : {}),
      ...(fusion.outputDMessage ? { outputDMessage: _settleMessage(fusion.outputDMessage) } : {}),
    })),
    currentGatherLlmId: state.currentGatherLlmId,
    currentFactoryId: state.currentFactoryId,
  };
}

function _isSnapshot(value: unknown): value is BeamSnapshot {
  const snapshot = value as BeamSnapshot | null;
  return !!snapshot
    && snapshot.version === SNAPSHOT_VERSION
    && typeof snapshot.savedAt === 'number'
    && Array.isArray(snapshot.inputHistory)
    && Array.isArray(snapshot.rays)
    && Array.isArray(snapshot.fusions);
}

function _sanitizeSnapshot(snapshot: BeamSnapshot): BeamSnapshot {
  return {
    ...snapshot,
    rays: snapshot.rays.map(ray => ({ ...ray, status: _settleStatus(ray.status), message: _settleMessage(ray.message) })),
    fusions: snapshot.fusions.map(fusion => ({
      ...fusion,
      stage: _settleStatus(fusion.stage),
      ...(fusion.outputDMessage ? { outputDMessage: _settleMessage(fusion.outputDMessage) } : {}),
    })),
  };
}

/**
 * An independent, naturally-settled copy of a live beam, for a branched conversation (Branch Beam): the source keeps
 * running while the clone is idle. Messages are new objects (and ids), so the two workspaces never share state; live
 * execution fields (controllers, input waits, React nodes) are dropped.
 */
export function beamCloneFromStore(state: BeamStore): Omit<BeamRestore, 'onSuccessCallback'> | null {
  const inputHistory = state.inputHistory;
  if (!inputHistory?.length)
    return null; // nothing to restore as a beam

  return {
    isEditMode: state.isEditMode,
    isMaximized: state.isMaximized,
    destReplaceMessageId: state.destReplaceMessageId, // remapped to the branch by the caller
    inputHistory: [...inputHistory], // shallow array copy: the history is only replaced, never mutated in place

    rays: state.rays.map((ray): BRay => ({
      rayId: ray.rayId,
      status: _settleStatus(ray.status),
      message: duplicateDMessage(ray.message, false),
      rayLlmId: ray.rayLlmId,
      ...(ray.scatterIssue ? { scatterIssue: ray.scatterIssue } : {}),
      userSelected: ray.userSelected,
      imported: ray.imported,
      // no genAbortController
    })),

    fusions: state.fusions.map((fusion): BFusion => ({
      fusionId: fusion.fusionId,
      factoryId: fusion.factoryId,
      instructions: structuredClone(fusion.instructions),
      llmId: fusion.llmId,
      stage: _settleStatus(fusion.stage),
      ...(fusion.fusedInputsCount !== undefined ? { fusedInputsCount: fusion.fusedInputsCount } : {}),
      ...(fusion.errorText ? { errorText: fusion.errorText } : {}),
      ...(fusion.outputDMessage ? { outputDMessage: duplicateDMessage(fusion.outputDMessage, false) } : {}),
      // no inputsWait / fusingAbortController / fusingProgressComponent / fusingInstructionComponent
    })),

    currentGatherLlmId: state.currentGatherLlmId,
    currentFactoryId: state.currentFactoryId,
  };
}


// storage

export async function beamSnapshotSave(conversationId: DConversationId, state: BeamStore): Promise<void> {
  if (!_idbAvailable()) return;
  const snapshot = _snapshotFromStore(state); // capture synchronously, before the async write
  try {
    await set(conversationId, snapshot, _store());
  } catch (error) {
    console.warn('[beam] snapshot save failed:', error);
  }
}

export async function beamSnapshotDelete(conversationId: DConversationId): Promise<void> {
  if (!_idbAvailable()) return;
  try {
    await del(conversationId, _store());
  } catch (error) {
    console.warn('[beam] snapshot delete failed:', error);
  }
}

export async function beamSnapshotLoad(conversationId: DConversationId): Promise<BeamSnapshot | null> {
  if (!_idbAvailable()) return null;
  try {
    const value = await get(conversationId, _store());
    if (!_isSnapshot(value)) {
      if (value !== undefined) void beamSnapshotDelete(conversationId); // stale format: drop it
      return null;
    }
    if (Date.now() - value.savedAt > SNAPSHOT_MAX_AGE_MS) {
      void beamSnapshotDelete(conversationId);
      return null;
    }
    return _sanitizeSnapshot(value);
  } catch (error) {
    console.warn('[beam] snapshot load failed:', error);
    return null;
  }
}


// watch / restore

/**
 * Persists this beam as it changes (throttled) and removes it when the beam closes, keeping the on-disk state equal to
 * "a beam the user left open". `shouldPersist` gates incognito conversations.
 */
export function beamSnapshotWatch(conversationId: DConversationId, beamStore: StoreApi<BeamStore>, shouldPersist: () => boolean): () => void {
  if (!_idbAvailable()) return () => { /* no-op */ };

  let wasOpen = beamStore.getState().isOpen;
  let timer: ReturnType<typeof setTimeout> | null = null;

  // saves and the close-time delete are ordered through one chain: a slow save can never resurrect a closed snapshot
  let writeChain: Promise<void> = Promise.resolve();
  const enqueue = (operation: () => Promise<void>) => {
    writeChain = writeChain.then(operation).catch(() => { /* the operations log their own failures */ });
  };

  // function declarations: they reference each other and hoist
  function writeNow() {
    if (timer) { clearTimeout(timer); timer = null; }
    const state = beamStore.getState();
    if (!state.isOpen || !shouldPersist()) return;
    enqueue(() => beamSnapshotSave(conversationId, state));
  }

  function schedule() {
    if (timer) return; // throttle, not debounce: a long stream must still checkpoint instead of never firing
    timer = setTimeout(writeNow, SNAPSHOT_SAVE_THROTTLE_MS);
  }

  const unsubscribe = beamStore.subscribe(state => {
    if (state.isOpen !== wasOpen) {
      wasOpen = state.isOpen;
      if (!state.isOpen) {
        if (timer) { clearTimeout(timer); timer = null; }
        enqueue(() => beamSnapshotDelete(conversationId)); // closed, applied or terminated: nothing to restore
        return;
      }
      schedule();
      return;
    }
    if (state.isOpen) schedule();
  });

  // a refresh or tab close may not wait for the debounce
  const flush = () => { if (beamStore.getState().isOpen && shouldPersist()) writeNow(); };
  const onVisibilityChange = () => { if (document.visibilityState === 'hidden') flush(); };
  window.addEventListener('pagehide', flush);
  document.addEventListener('visibilitychange', onVisibilityChange);

  return () => {
    unsubscribe();
    window.removeEventListener('pagehide', flush);
    document.removeEventListener('visibilitychange', onVisibilityChange);
    if (timer) clearTimeout(timer);
  };
}

/**
 * Restores the snapshot into an idle beam, unless a live beam already took over. The callback is rebuilt by the caller:
 * it is a live function, never persisted.
 */
export async function beamSnapshotRestore(
  conversationId: DConversationId,
  beamStore: StoreApi<BeamStore>,
  createCallback: (destReplaceMessageId: DMessageId | null) => BeamSuccessCallback,
  shouldRestore: () => boolean,
): Promise<void> {
  const snapshot = await beamSnapshotLoad(conversationId);
  if (!snapshot || beamStore.getState().isOpen || !shouldRestore()) return;
  beamStore.getState().restore({
    isEditMode: snapshot.isEditMode,
    isMaximized: snapshot.isMaximized,
    destReplaceMessageId: snapshot.destReplaceMessageId,
    inputHistory: snapshot.inputHistory,
    rays: snapshot.rays,
    fusions: snapshot.fusions,
    currentGatherLlmId: snapshot.currentGatherLlmId,
    currentFactoryId: snapshot.currentFactoryId,
    onSuccessCallback: createCallback(snapshot.destReplaceMessageId),
  });
}


// asset GC: keep DBlobs referenced only by a persisted beam (e.g. generated images) alive across a refresh

let _persistedAssetIds: DBlobAssetId[] | null = null;

function _collectSnapshotAssets(snapshot: BeamSnapshot, assetIds: Set<DBlobAssetId>) {
  for (const message of snapshot.inputHistory)
    collectFragmentAssetIds(message.fragments, assetIds);
  for (const ray of snapshot.rays)
    collectFragmentAssetIds(ray.message.fragments, assetIds);
  for (const fusion of snapshot.fusions)
    if (fusion.outputDMessage)
      collectFragmentAssetIds(fusion.outputDMessage.fragments, assetIds);
}

async function _collectPersistedSnapshotAssetIds(): Promise<DBlobAssetId[]> {
  if (_persistedAssetIds) return _persistedAssetIds; // one IDB pass per page load; over-protection is harmless
  if (!_idbAvailable()) return [];
  try {
    const assetIds = new Set<DBlobAssetId>();
    const conversationIds = new Set(useChatStore.getState().conversations.map(conversation => conversation.id));
    for (const key of await keys(_store())) {
      const value = await get(key, _store());
      const conversationId = String(key);
      const orphaned = conversationIds.size > 0 && !conversationIds.has(conversationId);
      if (!_isSnapshot(value) || Date.now() - value.savedAt > SNAPSHOT_MAX_AGE_MS || orphaned) {
        if (value !== undefined)
          void beamSnapshotDelete(conversationId); // stale format, expired, or the conversation is gone
        continue;
      }
      _collectSnapshotAssets(value, assetIds);
    }
    _persistedAssetIds = Array.from(assetIds);
    return _persistedAssetIds;
  } catch (error) {
    console.warn('[beam] snapshot asset collection failed:', error);
    return [];
  }
}

if (isBrowser)
  gcRegisterAssetCollector(_collectPersistedSnapshotAssetIds);