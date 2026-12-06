import type { StoreApi } from 'zustand';
import { createStore as createVanillaStore, StateCreator } from 'zustand/vanilla';

import type { DLLMId } from '~/common/stores/llms/llms.types';
import type { DMessage, DMessageId } from '~/common/stores/chat/chat.message';
import type { DMessageFragment } from '~/common/stores/chat/chat.fragments';
import { llmsHeuristicGetTopDiverseLlmIds } from '~/common/stores/llms/store-llms-domains_slice';

import { BeamConfigSnapshot, useModuleBeamStore } from './store-module-beam';
import { SCATTER_RAY_DEF } from './beam.config';
import type { BFusion } from './gather/beam.gather';
import { createGatherSlice, GatherStoreSlice, reInitGatherStateSlice } from './gather/beam.gather';
import type { FFactoryId } from './gather/instructions/beam.gather.factories';
import type { BRay } from './scatter/beam.scatter';
import { createScatterSlice, rayHasMergeableContent, rayIsScattering, reInitScatterStateSlice, ScatterStoreSlice } from './scatter/beam.scatter';


/// Beam Store (vanilla, creator function) ///
// Uses the Slices pattern, described in: https://docs.pmnd.rs/zustand/guides/typescript#slices-pattern

export type BeamStore = RootStoreSlice & GatherStoreSlice & ScatterStoreSlice;

export const createBeamVanillaStore = (): StoreApi<BeamStore> => createVanillaStore<BeamStore>()((...a) => ({

  ...createRootSlice(...a),
  ...createScatterSlice(...a),
  ...createGatherSlice(...a),

}));


/// Common Store Slice ///

type BeamSuccessCallback = (messageUpdate: Pick<DMessage, 'fragments' | 'generator'>) => void;

export type { BeamSuccessCallback };

interface RootStateSlice {

  isOpen: boolean;
  isEditMode: boolean;
  isMaximized: boolean;
  inputHistory: DMessage[] | null;
  inputIssues: string | null;
  inputReady: boolean;
  destReplaceMessageId: DMessageId | null;
  onSuccessCallback: BeamSuccessCallback | null;

}

const initRootStateSlice = (): RootStateSlice => ({

  isOpen: false,
  isEditMode: false,
  isMaximized: false,
  inputHistory: null,
  inputIssues: null,
  inputReady: false,
  destReplaceMessageId: null,
  onSuccessCallback: null,

});

export interface BeamRestore {
  isEditMode: boolean;
  isMaximized: boolean;
  destReplaceMessageId: DMessageId | null;
  inputHistory: DMessage[];
  rays: BRay[];
  fusions: BFusion[];
  currentGatherLlmId: DLLMId | null;
  currentFactoryId: FFactoryId | null;
  onSuccessCallback: BeamSuccessCallback;
}

export interface RootStoreSlice extends RootStateSlice {

  // lifecycle
  open: (chatHistory: Readonly<DMessage[]>, initialChatLlmId: DLLMId | null, isEditMode: boolean, destReplaceMessageId: DMessageId | null, callback: BeamSuccessCallback) => void;
  restore: (restore: BeamRestore) => void;
  terminateKeepingSettings: () => void;
  loadBeamConfig: (preset: BeamConfigSnapshot | null) => void;

  setIsMaximized: (maximized: boolean) => void;
  inputHistoryReplaceMessageFragments: (messageId: DMessageId, fragments: DMessageFragment[]) => void;

}


const createRootSlice: StateCreator<BeamStore, [], [], RootStoreSlice> = (_set, _get) => ({

  // init state
  ...initRootStateSlice(),


  open: (chatHistory: Readonly<DMessage[]>, initialChatLlmId: DLLMId | null, isEditMode: boolean, destReplaceMessageId: DMessageId | null, callback: BeamSuccessCallback) => {
    const { isOpen: wasAlreadyOpen, terminateKeepingSettings, loadBeamConfig, hadImportedRays, setRayLlmIds, setCurrentGatherLlmId } = _get();

    // if already open, preserve the live state (rays, fusions, callback) - re-invocation must never wipe an ongoing beam
    if (wasAlreadyOpen) {
      console.warn('[DEV] Beam is already open');
      return;
    }

    // reset pending operations
    terminateKeepingSettings();

    // validate history
    const history = [...chatHistory];
    const isValidHistory = history.length >= 1 && history[history.length - 1].role === 'user';

    // show and set input
    _set({
      // input
      isOpen: true,
      isEditMode,
      inputHistory: isValidHistory ? history : null,
      inputIssues: isValidHistory ? null : 'Invalid conversation history: missing user message',
      inputReady: isValidHistory,
      destReplaceMessageId,
      onSuccessCallback: callback,

      // rays already reset
      hadImportedRays,

      // update the model only if the dialog was not already open
      ...(!wasAlreadyOpen && initialChatLlmId && {
        currentGatherLlmId: initialChatLlmId,
      } satisfies Partial<GatherStoreSlice>),
    });

    // if not empty (recycle an existing open beam for this chat), we're done
    if (_get().rays.length)
      return;

    // if empty, initialize from the persisted config, if any
    loadBeamConfig(useModuleBeamStore.getState().lastConfig);
    if (_get().rays.length)
      return;

    // it no config (first-time): Heuristic: auto-pick the best models for the user, based on their ELO and variety
    const autoLlmIds = llmsHeuristicGetTopDiverseLlmIds(SCATTER_RAY_DEF, true, initialChatLlmId ?? undefined);
    if (autoLlmIds.length > 0) {
      setRayLlmIds(autoLlmIds);
      setCurrentGatherLlmId(autoLlmIds[0]);
    }
  },

  restore: (restore: BeamRestore) => {
    // a beam the user opened while the snapshot was loading wins
    if (_get().isOpen)
      return;

    const history = restore.inputHistory;
    const isValidHistory = history.length >= 1 && history[history.length - 1].role === 'user';
    const raysReady = restore.rays.filter(ray => rayIsScattering(ray) || rayHasMergeableContent(ray)).length;

    _set({
      ...initRootStateSlice(),
      isOpen: true,
      isEditMode: restore.isEditMode,
      isMaximized: restore.isMaximized,
      destReplaceMessageId: restore.destReplaceMessageId,
      inputHistory: isValidHistory ? [...history] : null,
      inputIssues: isValidHistory ? null : 'Invalid conversation history: missing user message',
      inputReady: isValidHistory,
      onSuccessCallback: restore.onSuccessCallback,

      rays: restore.rays,
      hadImportedRays: restore.rays.some(ray => ray.imported),
      isScattering: false,
      raysReady,

      fusions: restore.fusions,
      currentGatherLlmId: restore.currentGatherLlmId,
      currentFactoryId: restore.currentFactoryId,
      isGatheringAny: false,
    });
  },

  terminateKeepingSettings: () =>
    _set(state => ({
      ...initRootStateSlice(),
      ...reInitScatterStateSlice(state.rays),
      ...reInitGatherStateSlice(state.fusions, state.currentGatherLlmId),  // remember after termination
    })),


  loadBeamConfig: (preset: BeamConfigSnapshot | null) => {
    if (preset) {
      const { setRayLlmIds, setCurrentGatherLlmId, setCurrentFactoryId } = _get();
      preset.rayLlmIds?.length && setRayLlmIds(preset.rayLlmIds);
      preset.gatherLlmId && setCurrentGatherLlmId(preset.gatherLlmId);
      preset.gatherFactoryId && setCurrentFactoryId(preset.gatherFactoryId);
    }
  },


  setIsMaximized: (maximized: boolean) =>
    _set({
      isMaximized: maximized,
    }),

  inputHistoryReplaceMessageFragments: (messageId: DMessageId, fragments: DMessageFragment[]) =>
    _set(state => ({
      inputHistory: state.inputHistory?.map((message): DMessage => message.id !== messageId ? message : { ...message, fragments, updated: Date.now() }),
    })),

});

