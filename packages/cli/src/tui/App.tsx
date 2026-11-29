import React, { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { Box, Static, useStdin, useStdout } from 'ink';

import {
  ApprovalDialog,
  CompletionList,
  LiveRegion,
  PromptBox,
  StatusLine,
  TodoPanel,
  TranscriptRow,
  UiContext,
  makeUi,
} from './components.js';
import { TuiController } from './controller.js';
import { parseKeys } from './keys.js';
import { Glyphs, Theme } from './theme.js';

function useTerminalSize(): { columns: number; rows: number } {
  const { stdout } = useStdout();
  const read = () => ({ columns: stdout.columns || 80, rows: stdout.rows || 24 });
  const [size, setSize] = useState(read);
  useEffect(() => {
    let timer: NodeJS.Timeout | null = null;
    const onResize = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => setSize(read()), 50);
    };
    stdout.on('resize', onResize);
    return () => {
      stdout.off('resize', onResize);
      if (timer) clearTimeout(timer);
    };
  }, [stdout]);
  return size;
}

export interface AppProps {
  controller: TuiController;
  theme: Theme;
  glyphs: Glyphs;
  version: string;
  cwd: string;
}

export function App({ controller, theme, glyphs, version, cwd }: AppProps) {
  const state = useSyncExternalStore(controller.subscribe, controller.getState);
  const { columns, rows } = useTerminalSize();
  const { internal_eventEmitter: emitter, setRawMode, isRawModeSupported } = useStdin();

  useEffect(() => {
    if (isRawModeSupported) setRawMode(true);
    const onInput = (data: string | Buffer) => controller.handleKeys(parseKeys(String(data)));
    emitter.on('input', onInput);
    return () => {
      emitter.removeListener('input', onInput);
      if (isRawModeSupported) setRawMode(false);
    };
  }, [controller, emitter, isRawModeSupported, setRawMode]);

  // One column of slack avoids terminals wrapping lines that exactly fill the width.
  const width = Math.max(30, columns - 1);
  const ui = useMemo(
    () =>
      makeUi({
        theme,
        glyphs,
        width,
        cwd,
        version,
        reducedMotion: process.env.SHELL_AI_REDUCED_MOTION === '1',
      }),
    [theme, glyphs, width, cwd, version]
  );

  return (
    <UiContext.Provider value={ui}>
      <Static key={state.epoch} items={state.items}>
        {item => (
          <Box key={item.id} flexDirection="column" width={width}>
            <TranscriptRow
              item={item}
              model={state.model}
              verbose={state.verbose}
              showThinking={state.showThinking}
            />
          </Box>
        )}
      </Static>
      <Box flexDirection="column" width={width}>
        <LiveRegion
          busy={state.busy}
          streaming={state.streaming}
          thinking={state.thinking}
          running={state.running}
          status={state.status}
          turnStartedAt={state.turnStartedAt}
          verbose={state.verbose}
          showThinking={state.showThinking}
          rows={rows}
        />
        <TodoPanel items={state.todos} />
        {state.approval ? (
          <ApprovalDialog
            approval={state.approval}
            options={controller.approvalOptions()}
            choice={state.approvalChoice}
            feedback={state.approvalFeedback}
          />
        ) : (
          <>
            <PromptBox editor={state.editor} busy={state.busy} mode={state.mode} />
            {state.completion && <CompletionList completion={state.completion} />}
            <StatusLine
              model={state.model}
              mode={state.mode}
              usage={state.usage}
              branch={state.branch}
              hint={state.hint}
              queued={state.queued.length}
            />
          </>
        )}
      </Box>
    </UiContext.Provider>
  );
}
