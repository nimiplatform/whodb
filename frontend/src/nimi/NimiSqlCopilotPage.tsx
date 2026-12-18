import type { FC } from 'react';
import { InternalPage } from '../components/page';
import { InternalRoutes } from '../config/routes';
import { NimiSqlCopilotPanel } from './NimiSqlCopilotPanel';

export const NimiSqlCopilotPage: FC = () => {
  return (
    <InternalPage routes={[InternalRoutes.Chat]}>
      <NimiSqlCopilotPanel />
    </InternalPage>
  );
};
