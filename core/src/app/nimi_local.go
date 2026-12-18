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

package app

import (
	"crypto/subtle"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"strings"

	"github.com/clidey/whodb/core/src/log"
	"github.com/clidey/whodb/core/src/plugins/sqlite3"
)

const (
	nimiHostKeyEnv    = "WHODB_NIMI_HOST_KEY"
	nimiReadyEnv      = "WHODB_NIMI_READY_STDOUT"
	nimiListenAddrEnv = "WHODB_NIMI_LISTEN_ADDR"
	nimiHostKeyHeader = "X-Nimi-Host-Key"
	nimiReadyPrefix   = "__NIMI_WHODB_READY__="
	nimiBootstrapPath = "/api/nimi/bootstrap"
)

func nimiHostKey() string {
	return strings.TrimSpace(os.Getenv(nimiHostKeyEnv))
}

func nimiListenAddr() string {
	return strings.TrimSpace(os.Getenv(nimiListenAddrEnv))
}

func isNimiCompanionMode() bool {
	return nimiHostKey() != "" || nimiListenAddr() != "" || os.Getenv(nimiReadyEnv) == "1"
}

func emitNimiReadyPort(port int) {
	if os.Getenv(nimiReadyEnv) != "1" {
		return
	}
	_, _ = fmt.Fprintf(os.Stdout, "%s{\"ready\":%d}\n", nimiReadyPrefix, port)
}

func wrapWithNimiHostKey(next http.Handler, expectedKey string) http.Handler {
	if expectedKey == "" {
		return next
	}
	expectedBytes := []byte(expectedKey)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		provided := r.Header.Get(nimiHostKeyHeader)
		if len(provided) == 0 || subtle.ConstantTimeCompare([]byte(provided), expectedBytes) != 1 {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusForbidden)
			_, _ = w.Write([]byte(`{"error":"Forbidden"}`))
			return
		}
		next.ServeHTTP(w, r)
	})
}

type nimiSampleProfileResponse struct {
	ID          string `json:"id"`
	DisplayName string `json:"displayName"`
	SourceType  string `json:"sourceType"`
	Database    string `json:"database"`
	Source      string `json:"source"`
}

type nimiBootstrapResponse struct {
	Ready         bool                      `json:"ready"`
	SampleProfile nimiSampleProfileResponse `json:"sampleProfile"`
}

func configureNimiCompanionApp(config *AppConfig) {
	if !isNimiCompanionMode() {
		return
	}

	// Ensure the persistent sample SQLite database is materialized on startup
	// when running inside Electron userData.
	if samplePath := sqlite3.SampleDatabaseFilePath(); samplePath != "" {
		if db, err := sqlite3.EnsurePersistentSampleDatabase(samplePath); err != nil {
			log.Warnf("Failed to pre-initialize sample SQLite database at %s: %v", samplePath, err)
		} else if sqlDB, sqlErr := db.DB(); sqlErr == nil {
			_ = sqlDB.Close()
		}
	}

	if config.HTTPHandlers == nil {
		config.HTTPHandlers = map[string]http.Handler{}
	}
	config.HTTPHandlers[nimiBootstrapPath] = http.HandlerFunc(handleNimiBootstrap)
	config.PublicPaths = append(config.PublicPaths, nimiBootstrapPath)
}

func handleNimiBootstrap(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodPost {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}

	if samplePath := sqlite3.SampleDatabaseFilePath(); samplePath != "" {
		db, err := sqlite3.EnsurePersistentSampleDatabase(samplePath)
		if err != nil {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusInternalServerError)
			_, _ = w.Write([]byte(`{"ready":false,"error":"Failed to initialize local sample SQLite database"}`))
			return
		}
		if sqlDB, sqlErr := db.DB(); sqlErr == nil {
			_ = sqlDB.Close()
		}
	}

	profile := sqlite3.GetSampleProfile()
	payload := nimiBootstrapResponse{
		Ready: true,
		SampleProfile: nimiSampleProfileResponse{
			ID:          profile.Alias,
			DisplayName: profile.Alias,
			SourceType:  string(profile.Type),
			Database:    profile.Database,
			Source:      profile.Source,
		},
	}

	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	_ = json.NewEncoder(w).Encode(payload)
}
