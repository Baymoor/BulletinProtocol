import React, { useEffect, useState } from 'react';
import ForgeReconciler, { Button, SectionMessage, Text } from '@forge/react';
import { makeInvoke } from '@forge/bridge';
import type { PanelData, PanelResolvers } from '../contracts';
import DirectionOverview from './DirectionOverview';

const invoke = makeInvoke<PanelResolvers>();

const App = () => {
  const [data, setData] = useState<PanelData | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const refresh = () => setAttempt(current => current + 1);

  useEffect(() => {
    // Never let an earlier request restore protected content after a failed retry.
    let active = true;
    setRefreshing(true);
    invoke('getPanelData')
      .then(result => { if (active) setData(result); })
      .catch(() => { if (active) setData({ ready: false }); })
      .finally(() => { if (active) setRefreshing(false); });
    return () => { active = false; };
  }, [attempt]);

  if (!data) return <Text>Loading handoffs...</Text>;

  if (!data.ready) {
    return (
      <SectionMessage appearance="warning">
        <Text>Unable to load this issue. Check your Jira access and app connection.</Text>
        <Button isDisabled={refreshing} onClick={refresh}>Try again</Button>
      </SectionMessage>
    );
  }

  return (
    <DirectionOverview
      direction={data.direction}
      handoffs={data.handoffs}
      refreshing={refreshing}
      onRefresh={refresh}
    />
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
