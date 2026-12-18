/**
 * Copyright 2025 Clidey, Inc.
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

import { Suspense, type FC } from "react";
import { Navigate } from "react-router-dom";
import { getSurfaceFallbackPath } from "../../config/route-registry";
import { getComponent } from "../../config/component-registry";

/**
 * Opens directly into the connected database's tables/storage-unit view so
 * first launch presents real live data immediately and keeps AI SQL Copilot
 * strictly on demand.
 */
export const NavigateToDefault: FC = () => {
  const DefaultNavigateOverride = getComponent('default-navigate');

  if (DefaultNavigateOverride) {
    return <Suspense fallback={null}><DefaultNavigateOverride /></Suspense>;
  }

  return <Navigate to={getSurfaceFallbackPath()} replace />;
};
