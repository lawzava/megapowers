// Package paseoprovenance reads local Paseo agent and schedule records
// (read-only) to identify sessions whose initial root prompt was supplied by a
// scheduler or parent agent rather than a human typing in the session.
package paseoprovenance

import (
	"encoding/json"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"strings"
)

const maxRecordBytes = 8 << 20

// Summary reports how many Paseo agent records were examined, linked, or unreadable.
type Summary struct {
	Records    int    `json:"records"`    // Agent records examined, including unreadable ones.
	Linked     int    `json:"linked"`     // Unique provider-qualified sessions for selected sources.
	Unreadable int    `json:"unreadable"` // Agent or schedule records that could not be read or decoded.
	Note       string `json:"note,omitempty"`
}

func readDirNonBlocking(root *os.Root, rel string) ([]fs.DirEntry, error) {
	f, err := openNonBlocking(root, rel)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || !info.IsDir() {
		return nil, fs.ErrInvalid
	}
	return f.ReadDir(-1)
}

// Load reads local Paseo schedule and agent records under ~/.paseo and returns
// provider-qualified session keys ("<provider>:<sessionId>") for machine-created
// sessions whose provider is accepted by includeProvider.
func Load(includeProvider func(string) bool) (map[string]bool, Summary) {
	ids := map[string]bool{}
	var p Summary
	finalize := func() (map[string]bool, Summary) {
		p.Linked = len(ids)
		if p.Records == 0 {
			p.Note = "Paseo prompt provenance: no agent records found; initial prompts keep transcript classification"
		} else if p.Unreadable > 0 {
			p.Note = "Paseo prompt provenance: unreadable or invalid records; unlinked prompts keep transcript classification"
		}
		return ids, p
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return finalize()
	}
	paseoDir := filepath.Join(home, ".paseo")
	paseoRoot, err := os.OpenRoot(paseoDir)
	if err != nil {
		return finalize()
	}
	defer paseoRoot.Close()

	// Enumerate directories and open every record strictly through os.Root using
	// non-blocking open, then check the opened handle's mode and size to prevent
	// symlink escape, directory swap TOCTOU, or FIFO blocking.
	readContained := func(subRoot *os.Root, rel string, value any) bool {
		f, err := openNonBlocking(subRoot, rel)
		if err != nil {
			p.Unreadable++
			return false
		}
		defer f.Close()
		info, err := f.Stat()
		if err != nil || !info.Mode().IsRegular() || info.Size() > maxRecordBytes {
			p.Unreadable++
			return false
		}
		data, err := io.ReadAll(io.LimitReader(f, maxRecordBytes+1))
		if err != nil || int64(len(data)) > maxRecordBytes || json.Unmarshal(data, value) != nil {
			p.Unreadable++
			return false
		}
		return true
	}

	scheduledAgents := map[string]bool{}
	if schedRoot, err := paseoRoot.OpenRoot("schedules"); err == nil {
		defer schedRoot.Close()
		if entries, err := readDirNonBlocking(schedRoot, "."); err == nil {
			for _, entry := range entries {
				if !strings.HasSuffix(entry.Name(), ".json") {
					continue
				}
				var schedule struct {
					Target struct {
						Type string `json:"type"`
					} `json:"target"`
					Runs []struct {
						AgentID string `json:"agentId"`
					} `json:"runs"`
				}
				if readContained(schedRoot, entry.Name(), &schedule) && schedule.Target.Type == "new-agent" {
					for _, run := range schedule.Runs {
						if run.AgentID != "" {
							scheduledAgents[run.AgentID] = true
						}
					}
				}
			}
		}
	}

	if agentsRoot, err := paseoRoot.OpenRoot("agents"); err == nil {
		defer agentsRoot.Close()
		if subdirs, err := readDirNonBlocking(agentsRoot, "."); err == nil {
			for _, sub := range subdirs {
				entries, err := readDirNonBlocking(agentsRoot, sub.Name())
				if err != nil {
					continue
				}
				for _, entry := range entries {
					if !strings.HasSuffix(entry.Name(), ".json") {
						continue
					}
					p.Records++
					var agent struct {
						ID          string            `json:"id"`
						Provider    string            `json:"provider"`
						Labels      map[string]string `json:"labels"`
						Persistence struct {
							SessionID string `json:"sessionId"`
						} `json:"persistence"`
					}
					rel := path.Join(sub.Name(), entry.Name())
					if !readContained(agentsRoot, rel, &agent) || agent.Persistence.SessionID == "" {
						continue
					}
					provider := agent.Provider
					if includeProvider == nil || !includeProvider(provider) {
						continue
					}
					if scheduledAgents[agent.ID] || agent.Labels["paseo.schedule-id"] != "" || agent.Labels["paseo.parent-agent-id"] != "" {
						ids[provider+":"+agent.Persistence.SessionID] = true
					}
				}
			}
		}
	}
	return finalize()
}
