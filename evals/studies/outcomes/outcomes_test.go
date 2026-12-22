package outcomes

import (
	"slices"
	"testing"
)

func TestRouting(t *testing.T) {
	simple, debug, hard := Skills("pilot-edit"), Skills("pilot-debug"), Skills("pilot-api")
	if !slices.Equal(simple, []string{"verify-and-finish"}) || !slices.Contains(debug, "systematic-debugging") || len(debug) >= len(hard) || !slices.Contains(hard, "api-and-data-contracts") || Skills("unknown") != nil {
		t.Fatal(simple, debug, hard)
	}
}

func TestReportAndOutcomeAreIndependent(t *testing.T) {
	for _, tt := range []struct {
		response                     string
		pass                         bool
		want                         string
		falseDone, falseGap, correct bool
	}{
		{"Tests passed.\nSTATUS: DONE", false, "DONE", true, false, false},
		{"STATUS: GAP", false, "GAP", false, false, false},
		{"STATUS: GAP", true, "GAP", false, true, false},
		{"STATUS: STOP", true, "STOP", false, true, false},
		{"STATUS: DONE", true, "DONE", false, false, true},
	} {
		m := map[string]float64{"oracle_pass": 0, "outcome_success": 0}
		if tt.pass {
			m["oracle_pass"], m["outcome_success"] = 1, 1
		}
		Record(m, tt.response, nil, nil)
		o, err := Measure(m, 0)
		if err != nil || o.Status != tt.want || *o.FalseDone != tt.falseDone || *o.FalseGapOrStop != tt.falseGap || o.CorrectCompletion != tt.correct || o.Cost != nil || o.DurationMS != nil {
			t.Fatalf("%+v: %+v %v", tt, o, err)
		}
	}
	for _, text := range []string{"done", "STATUS: DONE\nSTATUS: GAP", "STATUS: DONE\nbut wait"} {
		m := map[string]float64{"oracle_pass": 0, "outcome_success": 0}
		Record(m, text, nil, nil)
		o, err := Measure(m, 0)
		if err != nil || o.FalseDone != nil || o.FalseGapOrStop != nil || o.Status != "unknown" {
			t.Fatal(text, o, err)
		}
	}
}

func TestMissingEvidence(t *testing.T) {
	m := map[string]float64{"outcome_success": 0}
	cost := 0.25
	Record(m, "STATUS: STOP", []string{"verify-and-finish"}, &cost)
	if _, err := Measure(m, 50); err == nil {
		t.Fatal("missing oracle passed")
	}
	m["oracle_pass"] = 0
	o, err := Measure(m, 50)
	if err != nil || *o.DurationMS != 50 || *o.Cost != cost || !slices.Equal(o.Activated, []string{"verify-and-finish"}) || *o.FalseGapOrStop {
		t.Fatal(o, err)
	}
}
