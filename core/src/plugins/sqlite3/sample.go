/*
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

package sqlite3

import (
	_ "embed"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"gorm.io/gorm"
	"gorm.io/gorm/logger"

	"github.com/clidey/whodb/core/src/engine"
	"github.com/clidey/whodb/core/src/log"
	"github.com/clidey/whodb/core/src/plugins"
	"github.com/clidey/whodb/core/src/types"
)

//go:embed whodb-sample.sql
var sampleSQL string

const SampleDatabaseName = "whodb-sample"

const sampleDatabaseURI = "file:" + SampleDatabaseName + "?mode=memory&cache=shared"

var (
	sampleDBOnce       sync.Once
	sampleDBErr        error
	sampleFileInitMu   sync.Mutex
	sampleFileReadyFor string
)

func IsSampleDatabase(name string) bool {
	return name == SampleDatabaseName
}

// SampleDatabaseFilePath returns the optional persistent SQLite file path used
// when running inside the Nimi native desktop app.
func SampleDatabaseFilePath() string {
	return strings.TrimSpace(os.Getenv("WHODB_NIMI_SAMPLE_DB_PATH"))
}

func GetSampleProfile() types.DatabaseCredentials {
	return types.DatabaseCredentials{
		Alias:     "Sample SQLite Database",
		Database:  SampleDatabaseName,
		Type:      engine.DatabaseType_Sqlite3,
		IsProfile: true,
		Source:    "builtin",
	}
}

// EnsurePersistentSampleDatabase initializes the persistent sample SQLite
// database at samplePath once (when the users table does not yet exist) and
// returns an open GORM handle to it.
func EnsurePersistentSampleDatabase(samplePath string) (*gorm.DB, error) {
	sampleFileInitMu.Lock()
	defer sampleFileInitMu.Unlock()

	if err := os.MkdirAll(filepath.Dir(samplePath), 0o700); err != nil {
		return nil, err
	}

	db, err := gorm.Open(sourceSQLiteDialector(samplePath, false), &gorm.Config{
		Logger: logger.Default.LogMode(plugins.GetGormLogConfig()),
	})
	if err != nil {
		log.WithError(err).Error("Failed to open persistent sample SQLite database")
		return nil, err
	}

	_ = db.Exec("PRAGMA busy_timeout = 5000").Error
	_ = db.Exec("PRAGMA foreign_keys = ON").Error

	if sampleFileReadyFor != samplePath {
		var tableCount int64
		if err := db.Raw("SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'users'").Scan(&tableCount).Error; err != nil {
			return nil, err
		}
		if tableCount == 0 {
			if err := db.Exec(sampleSQL).Error; err != nil {
				log.WithError(err).Error("Failed to initialize persistent sample SQLite database schema")
				return nil, err
			}
		}
		sampleFileReadyFor = samplePath
	}

	return db, nil
}

func GetSampleDatabase() (*gorm.DB, error) {
	if samplePath := SampleDatabaseFilePath(); samplePath != "" {
		return EnsurePersistentSampleDatabase(samplePath)
	}

	sampleDBOnce.Do(func() {
		db, err := gorm.Open(sourceSQLiteDialector(sampleDatabaseURI, false), &gorm.Config{
			Logger: logger.Default.LogMode(plugins.GetGormLogConfig()),
		})
		if err != nil {
			log.WithError(err).Error("Failed to create sample in-memory database")
			sampleDBErr = err
			return
		}

		if err := db.Exec(sampleSQL).Error; err != nil {
			log.WithError(err).Error("Failed to initialize sample database schema")
			sampleDBErr = err
			return
		}
	})

	if sampleDBErr != nil {
		return nil, sampleDBErr
	}

	db, err := gorm.Open(sourceSQLiteDialector(sampleDatabaseURI, true), &gorm.Config{
		Logger: logger.Default.LogMode(plugins.GetGormLogConfig()),
	})
	if err != nil {
		return nil, err
	}
	_ = db.Exec("PRAGMA query_only = ON").Error
	return db, nil
}
