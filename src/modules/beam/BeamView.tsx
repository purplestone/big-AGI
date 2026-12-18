import * as React from 'react';
import { useShallow } from 'zustand/react/shallow';

import { Alert, Box, Button } from '@mui/joy';
import ContentCopyIcon from '@mui/icons-material/ContentCopy';
import DownloadIcon from '@mui/icons-material/Download';
import ForkRightIcon from '@mui/icons-material/ForkRight';
import TelegramIcon from '@mui/icons-material/Telegram';

import { ShortcutKey, useGlobalShortcuts } from '~/common/components/shortcuts/useGlobalShortcuts';
import { animationEnterScaleUp } from '~/common/util/animUtils';
import { applyAIBlockStripToFragments } from '~/common/stores/chat/apply/history.apply.ai-block-policies';
import { copyToClipboard } from '~/common/util/clipboardUtils';
import { downloadBlob } from '~/common/util/downloadUtils';
import { findLLMOrThrow } from '~/common/stores/llms/store-llms';
import { getLLMLabel } from '~/common/stores/llms/llms.types';
import { messageFragmentsReduceText } from '~/common/stores/chat/chat.message';
import { useUICounter } from '~/common/stores/store-ui';

import { BeamExplainer } from './BeamExplainer';
import { BeamFusionGrid } from './gather/BeamFusionGrid';
import { BeamGatherPane } from './gather/BeamGatherPane';
import { BeamRayGrid } from './scatter/BeamRayGrid';
import { RenderDecayZone } from '~/common/render-decay/RenderDecayZone';
import { BeamScatterInput } from './scatter/BeamScatterInput';
import { BeamScatterPane } from './scatter/BeamScatterPane';
import { BeamStoreApi, useBeamStore } from './store-beam.hooks';
import { useModuleBeamStore } from './store-module-beam';
import { rayHasMergeableContent } from './scatter/beam.scatter';
import type { BRay } from './scatter/beam.scatter';


export function BeamView(props: {
  beamStore: BeamStoreApi,
  conversationTitle?: string,
  onBeamBranch?: () => void,
  isFocused: boolean,
  isMobile: boolean,
  showExplainer?: boolean,
  // sx?: SxProps,
}) {

  // state
  const [hasAutoMerged, setHasAutoMerged] = React.useState(false);

  // external state
  const { novel: explainerUnseen, touch: explainerCompleted, forget: explainerShow } = useUICounter('beam-wizard');
  const { cardAdd, gatherAutoStartAfterScatter } = useModuleBeamStore(useShallow(state => ({
    cardAdd: state.cardAdd,
    gatherAutoStartAfterScatter: state.gatherAutoStartAfterScatter,
  })));
  const {
    /* root */ inputHistoryReplaceMessageFragments,
    /* scatter */ setRayCount, startScatteringAll, stopScatteringAll,
  } = props.beamStore.getState();
  const {
    /* root */ inputHistory, inputIssues, inputReady,
    /* scatter */ hadImportedRays, isScattering, raysReady,
    /* gather (composite) */ canGather,
  } = useBeamStore(props.beamStore, useShallow(state => ({
    // input
    inputHistory: state.inputHistory,
    inputIssues: state.inputIssues,
    inputReady: state.inputReady,
    // scatter
    hadImportedRays: state.hadImportedRays,
    isScattering: state.isScattering,
    raysReady: state.raysReady,
    // gather (composite)
    canGather: state.raysReady >= 2 && state.currentFactoryId !== null && state.currentGatherLlmId !== null,
  })));
  // the following are independent because of useShallow, which would break in the above call
  const rayIds = useBeamStore(props.beamStore, useShallow(state => state.rays.map(ray => ray.rayId)));
  const fusionIds = useBeamStore(props.beamStore, useShallow(state => state.fusions.map(fusion => fusion.fusionId)));

  // derived state
  const raysCount = rayIds.length;
  const onBeamBranch = props.onBeamBranch; // narrowed for the action bar


  // handlers

  const handleRaySetCount = React.useCallback((n: number) => setRayCount(n), [setRayCount]);

  const handleRayIncreaseCount = React.useCallback(() => setRayCount(raysCount + 1), [setRayCount, raysCount]);

  const handleRaysOperation = React.useCallback((operation: 'copy' | 'use') => {
    const { rays, onSuccessCallback } = props.beamStore.getState();

    // Use Ray[]: cross-stitching multiple rays' (potentially different-model) reasoning contexts is incoherent - #1112
    const isMultiRay = rays.length > 1;
    const allFragments = rays.flatMap(ray => {
      const fragments = ray.message.fragments;
      return isMultiRay ? applyAIBlockStripToFragments(fragments, { dropReasoningContinuity: true }) : fragments;
    });

    if (allFragments.length) {
      switch (operation) {
        case 'copy':
          const combinedText = messageFragmentsReduceText(allFragments, '\n\n\n---\n\n\n');
          copyToClipboard(combinedText, 'All Beams');
          break;
        case 'use':
          // named generator: a replaced message must not keep its former model and metrics
          onSuccessCallback?.({ fragments: allFragments, generator: { mgt: 'named', name: rays.length > 1 ? `${rays.length} Beams` : 'Beam' } });
          break;
      }
    }
  }, [props.beamStore]);

  const handleDownloadRays = React.useCallback(() => {
    const files = props.beamStore.getState().rays
      .filter(rayHasMergeableContent)
      .map(ray => ({
        modelName: _rayModelName(ray),
        text: messageFragmentsReduceText(ray.message.fragments),
      }))
      .filter(file => !!file.text.trim());
    if (!files.length) return;

    const title = _filenamePart(props.conversationTitle || 'Beam');
    files.forEach((file, index) => {
      const filename = `${title} - ${_filenamePart(file.modelName)} - ${index + 1}.md`;
      // stagger the anchors: browsers treat each click as a separate download
      window.setTimeout(() => downloadBlob(new Blob([file.text], { type: 'text/markdown;charset=utf-8' }), filename), index * 250);
    });
  }, [props.beamStore, props.conversationTitle]);

  const handleScatterStart = React.useCallback((restart: boolean) => {
    setHasAutoMerged(false);
    startScatteringAll(restart);
  }, [startScatteringAll]);

  const handleScatterStop = React.useCallback(() => {
    setHasAutoMerged(true); // a manual stop never starts a merge
    stopScatteringAll();
  }, [stopScatteringAll]);


  const handleCreateFusion = React.useCallback(() => {
    // while replies are still generating, a started merge waits for them on its own card
    props.beamStore.getState().createFusion();
  }, [props.beamStore]);


  // auto-merge
  const shallAutoMerge = gatherAutoStartAfterScatter && canGather && !isScattering && !hasAutoMerged;
  React.useEffect(() => {
    if (shallAutoMerge) {
      setHasAutoMerged(true);
      handleCreateFusion();
    }
  }, [handleCreateFusion, shallAutoMerge]);


  // runnning

  // [effect] pre-populate a default number of rays
  // const bootup = raysCount < SCATTER_RAY_DEF;
  // React.useEffect(() => {
  //   bootup && handleRaySetCount(SCATTER_RAY_DEF);
  // }, [bootup, handleRaySetCount]);


  // intercept ctrl+enter and esc
  useGlobalShortcuts('BeamView', React.useMemo(() => !props.isFocused ? [] : [
    { key: ShortcutKey.Enter, ctrl: true, action: () => handleScatterStart(false), disabled: isScattering, level: 1 },
    ...(isScattering ? [{ key: ShortcutKey.Esc, action: handleScatterStop, level: 10 + 1 /* becasuse > ChatBarAltBeam */ }] : []),
  ], [handleScatterStart, handleScatterStop, isScattering, props.isFocused]));


  // Explainer, if unseen
  if (props.showExplainer && explainerUnseen)
    return <BeamExplainer onWizardComplete={explainerCompleted} />;

  return <>

    <Box role='beam-list' sx={{
      // scroller fill
      minHeight: '100%',
      // ...props.sx,

      // enter animation
      // NOTE: disabled: off-putting/confusing when the beam content is large - things won't combine nicely
      // animation: `${animationEnterScaleUp} 5s cubic-bezier(.17,.84,.44,1)`,

      // config
      '--Pad': { xs: '1rem', md: '1.5rem' },
      '--Pad_2': 'calc(var(--Pad) / 2)',

      // layout
      display: 'flex',
      flexDirection: 'column',
      gap: 'var(--Pad)',
    }}>

      {/* Config Issues */}
      {!!inputIssues && <Alert>{inputIssues}</Alert>}


      {/* User Message */}
      <BeamScatterInput
        isMobile={props.isMobile}
        history={inputHistory}
        onMessageFragmentsReplace={inputHistoryReplaceMessageFragments}
      />

      {/* Scatter Controls */}
      <BeamScatterPane
        beamStore={props.beamStore}
        isMobile={props.isMobile}
        rayCount={raysCount}
        setRayCount={handleRaySetCount}
        showRayAdd={!cardAdd}
        startEnabled={inputReady}
        startBusy={isScattering}
        startRestart={!props.isMobile && raysReady >= 1 && raysReady < raysCount && !isScattering}
        onStart={handleScatterStart}
        onStop={handleScatterStop}
        onExplainerShow={explainerShow}
      />


      {/* Rays Grid - BeamRay[] > <ChatMessage /> - one render decay zone */}
      <RenderDecayZone><BeamRayGrid
        beamStore={props.beamStore}
        isMobile={props.isMobile}
        rayIds={rayIds}
        showRayAdd={cardAdd}
        hadImportedRays={hadImportedRays}
        onIncreaseRayCount={handleRayIncreaseCount}
        // linkedLlmId={currentGatherLlmId}
      /></RenderDecayZone>

      {/* Rays Action Bar (2+ ready beams) - sibling of the grid (NOT a grid child); an in-grid spanning element with gridColumn:'1/-1' pins all auto-fit tracks open and leaves dead whitespace when raysCount < tracksCount. Fixes #1073. */}
      {(!isScattering && raysReady >= 2) && (
        <Box sx={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'center', gap: 2, mx: 'var(--Pad)' }}>
          <Button size='sm' variant='outlined' color='neutral' onClick={() => handleRaysOperation('copy')} endDecorator={<ContentCopyIcon sx={{ fontSize: 'md' }} />} sx={{
            backgroundColor: 'background.surface',
            '&:hover': { backgroundColor: 'background.popup' },
          }}>
            Copy {raysReady}
          </Button>
          <Button size='sm' variant='outlined' color='neutral' onClick={handleDownloadRays} endDecorator={<DownloadIcon sx={{ fontSize: 'md' }} />} sx={{
            backgroundColor: 'background.surface',
            '&:hover': { backgroundColor: 'background.popup' },
          }}>
            Download {raysReady}
          </Button>
          {onBeamBranch && (
            <Button size='sm' variant='outlined' color='neutral' onClick={onBeamBranch} endDecorator={<ForkRightIcon sx={{ fontSize: 'md' }} />} sx={{
              backgroundColor: 'background.surface',
              '&:hover': { backgroundColor: 'background.popup' },
            }}>
              Branch Beam
            </Button>
          )}
          <Button size='sm' variant='outlined' color='success' onClick={() => handleRaysOperation('use')} endDecorator={<TelegramIcon sx={{ fontSize: 'xl' }} />} sx={{
            justifyContent: 'space-between',
            backgroundColor: 'background.surface',
            '&:hover': { backgroundColor: 'background.popup' },
          }}>
            Use {raysReady === 2 ? 'both' : 'all ' + raysReady} messages
          </Button>
        </Box>
      )}


      {/* Gapper between Rays and Merge, without compromising the auto margin of the Ray Grid */}
      <Box />


      {/* Gather Controls */}
      <BeamGatherPane
        beamStore={props.beamStore}
        canGather={canGather}
        isMobile={props.isMobile}
        // onAddFusion={handleCreateFusion}
        raysReady={raysReady}
      />

      {/* Fusion Grid - Fusion[] > <ChatMessage /> - one render decay zone for the merges */}
      <RenderDecayZone><BeamFusionGrid
        beamStore={props.beamStore}
        canGather={canGather}
        fusionIds={fusionIds}
        isMobile={props.isMobile}
        onAddFusion={handleCreateFusion}
        raysCount={raysCount}
      /></RenderDecayZone>

    </Box>


  </>;
}


/** The ray's model name, for the download filename: the live LLM label, else what the generator recorded. */
function _rayModelName(ray: BRay): string {
  const generator = ray.message.generator;
  const llmId = ray.rayLlmId ?? (generator?.mgt === 'aix' ? generator.aix.mId : null);
  if (llmId) {
    try {
      return getLLMLabel(findLLMOrThrow(llmId));
    } catch {
      // the model is gone from the store: use the name recorded on the message
    }
  }
  return generator?.name || 'model';
}

/** Filesystem-safe filename part: drop separators and reserved characters, collapse whitespace, cap the length. */
function _filenamePart(text: string): string {
  const cleaned = text
    .replace(/[\\/:*?"<>|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/, '');
  return cleaned.slice(0, 80).trim() || 'untitled';
}


/* Commented code with a callout box to explain the first message
  <Box>
    <CalloutTopRightIcon sx={{ color: 'primary.solidBg', fontSize: '2.53rem', rotate: '-10deg' }} />
    <Chip
      color='primary'
      variant='solid'
      endDecorator={<ChipDelete onClick={() => alert('aa')} />}
      sx={{
        mx: -2,
        py: 1,
        px: 2,
      }}
    >
      Last message in the conversation
    </Chip>
  </Box>
*/