import React, { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Box, DOMElement, Static, measureElement, useStdin, useStdout } from 'ink';
import { logger } from '@shell-ai/core';

import {
  ApprovalDialog,
  CompletionList,
  LiveRegion,
  LogLine,
  LogScreen,
  PickerView,
  PromptBox,
  StatusLine,
  TodoPanel,
  TranscriptRow,
  UiContext,
  makeUi,
} from './components.js';
import { TuiController } from './controller.js';
import { parseKeys } from './keys.js';
import { Glyphs, resolveTheme } from './theme.js';

/** Live log entries for the log screen. */
function useLogs(active: boolean): LogLine[] {
  const [logs, setLogs] = useState<LogLine[]>(() => logger.getLogs());
  useEffect(() => {
    if (!active) return;
    setLogs(logger.getLogs());
    return logger.addListener(entries => setLogs(entries));
  }, [active]);
  return logs;
}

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
  glyphs: Glyphs;
  version: string;
  cwd: string;
}

export function App({ controller, glyphs, version, cwd }: AppProps) {
  const state = useSyncExternalStore(controller.subscribe, controller.getState);
  const theme = useMemo(() => resolveTheme(state.themeName), [state.themeName]);
  const logs = useLogs(state.screen === 'logs');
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
        rows,
        cwd,
        version,
        reducedMotion: process.env.SHELL_AI_REDUCED_MOTION === '1',
      }),
    [theme, glyphs, width, rows, cwd, version]
  );

  // The live region (everything below the scrollback) is redrawn on every frame. If it
  // reaches the terminal height, Ink clears the screen and reprints the whole transcript
  // each frame: the terminal shakes and scrollback jumps. Measure the bottom section
  // (todos, prompt, dialogs) and give the streaming area only what is left.
  const bottomRef = useRef<DOMElement>(null);
  const [bottomHeight, setBottomHeight] = useState(6);
  useEffect(() => {
    if (!bottomRef.current) return;
    const { height } = measureElement(bottomRef.current);
    if (height !== bottomHeight) setBottomHeight(height);
  });
  const liveHeight = rows - bottomHeight - 2;

  return (
    <UiContext.Provider value={ui}>
      <Static key={state.epoch} items={state.items}>
        {item => (
          <Box key={item.id} flexDirection="column" width={width}>
            <TranscriptRow
              item={item}
              model={state.model}
              mode={state.mode}
              branch={state.branch}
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
          maxHeight={liveHeight}
        />
      </Box>
      <Box ref={bottomRef} flexDirection="column" width={width}>
        <TodoPanel items={state.todos} />
        {state.approval ? (
          <ApprovalDialog
            approval={state.approval}
            options={controller.approvalOptions()}
            choice={state.approvalChoice}
            feedback={state.approvalFeedback}
          />
        ) : state.screen === 'logs' ? (
          <LogScreen
            logs={logs}
            filter={state.logFilter}
            scroll={state.logScroll}
            rows={rows}
            file={logger.getLogFilePath()}
          />
        ) : state.picker ? (
          <PickerView
            title={state.picker.title}
            items={controller.pickerItems()}
            selected={state.picker.selected}
            filter={state.picker.filter}
          />
        ) : (
          <>
            <PromptBox editor={state.editor} busy={state.busy} mode={state.mode} />
            {state.completion && <CompletionList completion={state.completion} />}
            <StatusLine
              model={state.model}
              mode={state.mode}
              usage={state.usage}
              contextWindow={state.contextWindow}
              branch={state.branch}
              hint={state.hint}
              queued={state.queued.length}
              agent={state.agentStatus}
            />
          </>
        )}
      </Box>
    </UiContext.Provider>
  );
}
