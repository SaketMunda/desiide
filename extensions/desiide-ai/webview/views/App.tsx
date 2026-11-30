import { useCallback, useEffect, useState } from 'preact/hooks';
import type { ExtensionToWebview, PageId } from '../../shared/messages.ts';
import { post, useBridge } from '../bridge.ts';
import { PromptBox } from '../prompt/PromptBox.tsx';
import { useTranscript } from '../transcript/store.ts';
import { TaskStream } from '../transcript/TaskStream.tsx';
import { SettingsPage } from '../settings/SettingsPage.tsx';
import { Showcase } from './Showcase.tsx';
import { DecisionsPage, decisionsStore } from '../decisions/DecisionsPage.tsx';

export interface AppProps {
  view: PageId;
}

// The Decisions view's store must listen before the first render (state can arrive right after init).
if (document.getElementById('root')?.dataset['view'] === 'decisions') decisionsStore();

export function App({ view }: AppProps) {
  const [showcase, setShowcase] = useState(false);

  const onMessage = useCallback((m: ExtensionToWebview) => {
    if (m.type === 'init') {
      setShowcase(m.showcase);
    } else if (m.type === 'showcase') {
      setShowcase(m.enabled);
    }
  }, []);
  useBridge(onMessage);

  useEffect(() => post({ type: 'ready', view }), [view]);

  if (view === 'settings') return <SettingsPage />;
  if (showcase) return <Showcase />;
  if (view === 'panel') return <Panel />;
  return <DecisionsPage />;
}

function Panel() {
  const { state } = useTranscript();
  return <PromptBox stream={<TaskStream />} hasTasks={state.order.length > 0} />;
}
