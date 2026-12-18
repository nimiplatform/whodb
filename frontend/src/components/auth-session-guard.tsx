/*
 * Copyright 2026 Clidey, Inc.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import { useLazyQuery } from '@apollo/client/react';
import { LoadingPage } from './loading';
import type { FC, ReactNode } from 'react';
import { useEffect, useState } from 'react';
import { Navigate } from 'react-router-dom';
import { SourceSessionDocument } from '@graphql';
import { AuthActions } from '../store/auth';
import { useAppDispatch, useAppSelector } from '../store/hooks';
import { isDesktopApp } from '../utils/external-links';
import { isDesktopScheme } from '../utils/auth-headers';
import {
  ensureLocalSampleDatabaseSession,
  hasExplicitlyLoggedOut,
} from '../nimi/local-session';

interface AuthSessionGuardProps {
  children: ReactNode;
}

export const AuthSessionGuard: FC<AuthSessionGuardProps> = ({ children }) => {
  const dispatch = useAppDispatch();
  const loggedIn = useAppSelector(state => state.auth.status === 'logged-in');
  const desktopApp = isDesktopApp();
  const desktopScheme = isDesktopScheme();
  const [checking, setChecking] = useState(true);
  const [loadSourceSession] = useLazyQuery(SourceSessionDocument, { fetchPolicy: 'no-cache' });

  useEffect(() => {
    if (loggedIn) {
      setChecking(false);
      return;
    }

    let mounted = true;

    // In Nimi native Electron mode, first launch auto-opens the ready-to-explore
    // local SQLite sample database stored in Electron userData (unless the user
    // explicitly clicked Disconnect to switch databases).
    if (desktopScheme) {
      if (hasExplicitlyLoggedOut()) {
        setChecking(false);
        return;
      }
      void ensureLocalSampleDatabaseSession().then((result) => {
        if (!mounted) return;
        if (result.ready && result.profile) {
          dispatch(AuthActions.login(result.profile));
        }
        setChecking(false);
      }).catch(() => {
        if (mounted) {
          setChecking(false);
        }
      });
      return () => {
        mounted = false;
      };
    }

    if (desktopApp) {
      setChecking(false);
      return;
    }

    void loadSourceSession().then(({ data }) => {
      if (!mounted) {
        return;
      }
      const session = data?.SourceSession;
      if (!session) {
        dispatch(AuthActions.logout());
        setChecking(false);
        return;
      }

      dispatch(AuthActions.login({
        Id: session.id ?? `session:${session.sourceType}`,
        SourceType: session.sourceType,
        Values: session.database ? [{ Key: 'Database', Value: session.database }] : [],
      }));
      setChecking(false);
    }).catch(() => {
      if (!mounted) {
        return;
      }
      dispatch(AuthActions.logout());
      setChecking(false);
    });

    return () => {
      mounted = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- intentionally excludes `loggedIn`
  }, [desktopApp, desktopScheme, dispatch, loadSourceSession]);

  if (checking) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-background">
        <LoadingPage />
      </div>
    );
  }

  if (!loggedIn) {
    return <Navigate to="/login" replace />;
  }

  return children;
};
