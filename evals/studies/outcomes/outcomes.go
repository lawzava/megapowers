// Package outcomes defines the frozen pilot routing and measurement protocol.
package outcomes

import (
	"errors"
	"sort"
	"strings"
)

// Skills selects a catalog before the actor starts, never from its outcome.
func Skills(id string) []string {
	switch id {
	case "pilot-edit":
		return []string{"verify-and-finish"}
	case "pilot-debug":
		return []string{"systematic-debugging", "test-first-implementation", "verify-and-finish"}
	}
	domain := map[string]string{
		"pilot-ui":       "ui-and-visual-build",
		"pilot-security": "security-and-release",
		"pilot-decision": "decision-and-strategy",
		"pilot-api":      "api-and-data-contracts",
	}[id]
	if domain == "" {
		return nil
	}
	names := []string{domain, "design-and-plan", "safe-effects", "verify-and-finish"}
	sort.Strings(names)
	return names
}

// Record adds public, numeric observations to the runner's hashed metrics.
// Never publish arbitrary tool input or response text.
func Record(metrics map[string]float64, response string, activated []string, cost *float64) {
	status := "unknown"
	lines := strings.Split(strings.TrimSpace(response), "\n")
	last := strings.TrimSpace(lines[len(lines)-1])
	if strings.Count(response, "STATUS:") == 1 {
		switch last {
		case "STATUS: DONE", "STATUS: GAP", "STATUS: STOP":
			status = strings.TrimPrefix(last, "STATUS: ")
		}
	}
	// The strict paired scorer requires the same column set across arms.
	for _, s := range []string{"DONE", "GAP", "STOP", "unknown"} {
		metrics["report."+s] = 0
	}
	metrics["report."+status] = 1
	for _, name := range activated {
		metrics["activated."+name] = 1
	}
	metrics["pilot_cost_known"] = 0
	metrics["pilot_cost_usd"] = 0
	if cost != nil {
		metrics["pilot_cost_known"] = 1
		metrics["pilot_cost_usd"] = *cost
	}
}

type Observation struct {
	Status            string   `json:"report"`
	OraclePass        bool     `json:"oracle_pass"`
	OutcomeSuccess    bool     `json:"outcome_success"`
	CorrectCompletion bool     `json:"correct_completion"`
	FalseDone         *bool    `json:"false_done"`
	FalseGapOrStop    *bool    `json:"false_gap_or_stop"`
	DurationMS        *int64   `json:"duration_ms"`
	Cost              *float64 `json:"cost_usd"`
	Activated         []string `json:"activated"`
}

func Measure(m map[string]float64, ms int64) (Observation, error) {
	o := Observation{Activated: []string{}}
	for _, key := range []string{"oracle_pass", "outcome_success"} {
		if value, ok := m[key]; !ok || (value != 0 && value != 1) {
			return o, errors.New("missing or invalid " + key)
		}
	}
	o.OraclePass, o.OutcomeSuccess = m["oracle_pass"] == 1, m["outcome_success"] == 1
	if o.OutcomeSuccess && !o.OraclePass {
		return o, errors.New("success without passing oracle")
	}
	for key, v := range m {
		switch {
		case strings.HasPrefix(key, "report."):
			if v == 0 {
				continue
			}
			if o.Status != "" || v != 1 {
				return o, errors.New("invalid report count")
			}
			o.Status = strings.TrimPrefix(key, "report.")
		case strings.HasPrefix(key, "activated."):
			if v == 0 {
				continue
			}
			if v != 1 {
				return o, errors.New("invalid activation")
			}
			o.Activated = append(o.Activated, strings.TrimPrefix(key, "activated."))
		}
	}
	sort.Strings(o.Activated)
	switch o.Status {
	case "DONE", "GAP", "STOP":
		done := o.Status == "DONE"
		falseDone, falseGap := done && !o.OraclePass, !done && o.OutcomeSuccess
		o.FalseDone, o.FalseGapOrStop = &falseDone, &falseGap
		o.CorrectCompletion = done && o.OutcomeSuccess
	case "unknown":
	default:
		return o, errors.New("missing or invalid report")
	}
	if ms < 0 {
		return o, errors.New("negative duration")
	}
	if ms > 0 {
		o.DurationMS = &ms
	}
	cost, ok := m["pilot_cost_usd"]
	known, present := m["pilot_cost_known"]
	if !present || !ok || cost < 0 || (known != 1 && (known != 0 || cost != 0)) {
		return o, errors.New("invalid cost metadata")
	}
	if known == 1 {
		o.Cost = &cost
	}
	return o, nil
}
