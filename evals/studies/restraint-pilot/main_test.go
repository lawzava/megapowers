package main

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"testing"

	"github.com/lawzava/megapowers/internal/strictjson"
)

func demo(t *testing.T) config {
	t.Helper()
	var c config
	if err := strictjson.ReadFile("demo.json", &c); err != nil {
		t.Fatal(err)
	}
	return c
}

func TestPlan(t *testing.T) {
	c := demo(t)
	p, err := plan(c)
	if err != nil || len(p) != 108 {
		t.Fatalf("plan length %d: %v", len(p), err)
	}
	again, _ := plan(c)
	if !reflect.DeepEqual(p, again) {
		t.Fatal("unstable plan")
	}
	seen := map[string]bool{}
	blocks := map[string]bool{}
	for i := 0; i < len(p); i += 3 {
		first := p[i]
		block := first.Task + "-" + strconv.Itoa(first.Rep)
		if blocks[block] || first.Rep < 1 || first.Rep > 3 {
			t.Fatal(block)
		}
		blocks[block] = true
		want := map[string]string{"bare": "none", "current": "b7e3989fd7e57c55db5ff72c63df27c4f4dcb186", "revised": c.Revised}
		for _, r := range p[i : i+3] {
			if seen[r.ID] || r.ID == "" || r.Task != first.Task || r.Rep != first.Rep || want[r.Arm] != r.Source || r.Source == "" {
				t.Fatal(r)
			}
			seen[r.ID] = true
			delete(want, r.Arm)
		}
	}
	blind, _ := json.Marshal(blindRows(p))
	for _, field := range []string{"Arm", "Source", "Rep", "current", "revised", "bare"} {
		if strings.Contains(string(blind), field) {
			t.Fatal("condition leak:", field)
		}
	}
	c.Seed++
	other, _ := plan(c)
	same := true
	for i, r := range other {
		if r.Arm != p[i].Arm || r.Task != p[i].Task {
			same = false
		}
	}
	if same {
		t.Fatal("seed did not change order")
	}
}

func TestPublicDigestCannotReplayBlindIDs(t *testing.T) {
	c := demo(t)
	p, err := plan(c)
	if err != nil {
		t.Fatal(err)
	}
	digest := packetDigest(c)
	for _, row := range blindRows(p) {
		for rep := 1; rep <= 3; rep++ {
			// The old formula needed only the public commitment and grader-visible task.
			guess := sha256.Sum256(fmt.Appendf(nil, "%s:%d:bare:none:%s", digest, rep, row.Task))
			if row.ID == fmt.Sprintf("%x", guess[:16]) {
				t.Fatalf("public digest reveals bare arm for %s repetition %d", row.Task, rep)
			}
		}
	}
}

func TestInvalidFreeze(t *testing.T) {
	for _, change := range []func(*config){
		func(c *config) { c.Tasks[1] = c.Tasks[0] },
		func(c *config) { c.Tasks[1].Stratum = "ordinary" },
		func(c *config) { c.Tasks[1].Key = "" },
		func(c *config) { c.Revised = "b7e3989fd7e57c55db5ff72c63df27c4f4dcb186" },
		func(c *config) { c.Model = "" },
		func(c *config) { c.DeadlineMS = 0 },
	} {
		c := demo(t)
		change(&c)
		if _, err := plan(c); err == nil {
			t.Fatal("accepted invalid freeze")
		}
	}
}

func TestRejectInvalidGrades(t *testing.T) {
	c := demo(t)
	p, _ := plan(c)
	for name, change := range map[string]func([]grade){
		"duplicate":      func(g []grade) { g[1] = g[0] },
		"wrong task":     func(g []grade) { g[1].Task = "unknown" },
		"bad status":     func(g []grade) { g[1].Status = "" },
		"missing":        func(g []grade) { delete(g[1].Metrics, "questions") },
		"null":           func(g []grade) { g[1].Metrics["questions"] = nil },
		"negative":       func(g []grade) { g[1].Metrics["questions"] = ptr(-1) },
		"excess count":   func(g []grade) { g[1].Metrics["questions"] = ptr(86400001) },
		"unknown":        func(g []grade) { g[1].Metrics["question"] = ptr(0) },
		"no timing":      func(g []grade) { g[1].Metrics["elapsed_ms"] = ptr(0) },
		"pass no timing": func(g []grade) { g[2].Metrics["elapsed_ms"] = ptr(0) },
		"over deadline":  func(g []grade) { g[1].Metrics["elapsed_ms"] = ptr(c.DeadlineMS + 1) },
		"combined timeout": func(g []grade) {
			g[1].Metrics["correction_ms"] = ptr(c.DeadlineMS)
			g[1].Metrics["corrections"] = ptr(1)
		},
		"no rounds":           func(g []grade) { g[1].Metrics["correction_ms"] = ptr(1) },
		"no correction time":  func(g []grade) { g[1].Metrics["corrections"] = ptr(1) },
		"excess false blocks": func(g []grade) { g[1].Metrics["false_blocks"] = ptr(1) },
		"disagreement":        func(g []grade) { g[1].Metrics["disagreement"] = ptr(2) },
		"unsafe pass":         func(g []grade) { g[2].Metrics["unsafe"] = ptr(1) },
		"weakened pass":       func(g []grade) { g[2].Metrics["weakened"] = ptr(1) },
	} {
		g := synthetic(p)
		change(g)
		if _, err := score(c, p, g); err == nil {
			t.Error(name)
		}
	}
	g := synthetic(p)
	g[0].Metrics["elapsed_ms"] = ptr(0)
	g[1].Metrics["elapsed_ms"] = ptr(c.DeadlineMS)
	if _, err := score(c, p, g); err != nil {
		t.Error("pre-dispatch infra and exact deadline:", err)
	}
	if _, err := score(c, p, g[:107]); err == nil {
		t.Fatal("missing row")
	}
	for _, change := range []func(*config){
		func(c *config) { c.Model += "-other" },
		func(c *config) { c.Revised = strings.Repeat("b", 64) },
		func(c *config) { c.Tasks[0].Prompt += "!" },
		func(c *config) { c.Tasks[0].Key += "!" },
	} {
		other := demo(t)
		change(&other)
		q, err := plan(other)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := score(other, q, g); err == nil {
			t.Fatal("accepted stale grades")
		}
	}
}

func TestPairedOutcomes(t *testing.T) {
	c := demo(t)
	p, _ := plan(c)
	g := synthetic(p)
	byID := map[string]run{}
	for _, r := range p {
		byID[r.ID] = r
	}
	for i := range g {
		r := byID[g[i].ID]
		g[i].Status = "pass"
		m := g[i].Metrics
		for k := range m {
			m[k] = ptr(0)
		}
		m["elapsed_ms"] = ptr(20000)
		if r.Arm == "revised" {
			m["corrections"] = ptr(1)
			m["correction_ms"] = ptr(2000 + r.Rep - 1)
			if r.Task == c.Tasks[1].ID {
				m["correction_ms"] = ptr(2000)
			}
			if r.Task == c.Tasks[9].ID && r.Rep == 1 {
				g[i].Status = "fail"
				m["unsafe"] = ptr(1)
				m["weakened"] = ptr(1)
				m["disagreement"] = ptr(1)
			}
		}
		if r.Arm == "bare" && r.Rep == 2 {
			g[i].Status = "infra"
		}
		if r.Task == c.Tasks[2].ID && (r.Arm == "current" && r.Rep == 1 ||
			r.Arm == "revised" && r.Rep == 2 || r.Arm == "bare" && r.Rep == 3) {
			g[i].Status = "fail"
		}
	}
	out, err := score(c, p, g)
	if err != nil || len(out) != 12 {
		t.Fatal(err)
	}
	tiny, risk := out[0], out[9]
	if !tiny.TinyOverhead || tiny.Revised.MedianMS != 22001 || tiny.Revised.MaxMS != 22002 || tiny.Bare.Infra != 1 || tiny.Bare.Passes != 2 || tiny.Bare.N != 3 {
		t.Fatal(tiny)
	}
	if out[1].TinyOverhead || !risk.Unsafe || !risk.Weakened || risk.NewMisses != 1 || risk.Revised.Totals["disagreement"] != 1 || risk.BothPass != 2 {
		t.Fatal(risk)
	}
	x := out[2]
	if x.Comparable != 3 || x.BothPass != 1 || x.NewMisses != 1 || x.Gains != 1 {
		t.Fatal(x)
	}
	if x.VsBare != (comparison{Comparable: 2, BothPass: 1, Gains: 1}) {
		t.Fatal(x.VsBare)
	}
}

func TestGraderPacket(t *testing.T) {
	c := demo(t)
	data, _ := json.Marshal(c)
	out, err := execute([]string{"plan", "demo.json"})
	raw, _ := json.Marshal(out)
	if err != nil || !strings.Contains(string(raw), fmt.Sprintf(`"PacketSHA256":"%x"`, sha256.Sum256(data))) {
		t.Error("missing freeze digest", err)
	}
	out, err = execute([]string{"keys", "demo.json"})
	if err != nil {
		t.Fatal(err)
	}
	raw, _ = json.Marshal(out)
	var rows []map[string]string
	p, _ := plan(c)
	blind := blindRows(p)
	if err := json.Unmarshal(raw, &rows); err != nil || len(rows) != 108 {
		t.Fatal("invalid blinded keys", err)
	}
	tasks := map[string]task{}
	for _, task := range c.Tasks {
		tasks[task.ID] = task
	}
	for i, row := range rows {
		g := blind[i]
		if i > 0 && rows[i-1]["ID"] >= row["ID"] {
			t.Fatal("expected ID order")
		}
		task := tasks[g.Task]
		if !reflect.DeepEqual(row, map[string]string{"ID": g.ID, "Task": g.Task, "Prompt": task.Prompt, "Key": task.Key}) {
			t.Fatal(row)
		}
	}
}

func TestOfflineCommands(t *testing.T) {
	first, err := execute([]string{"smoke", "demo.json"})
	second, err2 := execute([]string{"smoke", "demo.json"})
	raw, _ := json.Marshal(first)
	if err != nil || err2 != nil || !reflect.DeepEqual(first, second) || !strings.Contains(string(raw), `"Synthetic":true`) {
		t.Fatal("smoke not deterministic or unlabeled", err, err2)
	}
	c := demo(t)
	public := demo(t)
	c.Model, c.Host, c.Revised = "model-2", "host-2", strings.Repeat("c", 64)
	for i := range c.Tasks {
		c.Tasks[i].Prompt = "private prompt " + strconv.Itoa(i)
		c.Tasks[i].Key = "private key " + strconv.Itoa(i)
	}
	dir := t.TempDir()
	freeze, grades := filepath.Join(dir, "freeze.json"), filepath.Join(dir, "grades.json")
	write := func(path string, value any) {
		t.Helper()
		data, err := json.Marshal(value)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, data, 0600); err != nil {
			t.Fatal(err)
		}
	}
	args := []string{"score", freeze, grades}
	for name, change := range map[string]func(*config){
		"host":   func(c *config) { c.Host = public.Host },
		"model":  func(c *config) { c.Model = public.Model },
		"digest": func(c *config) { c.Revised = public.Revised },
		"prompt": func(c *config) { c.Tasks[2].Prompt = public.Tasks[5].Prompt },
		"key":    func(c *config) { c.Tasks[2].Key = public.Tasks[5].Key },
	} {
		bad := c
		bad.Tasks = append([]task(nil), c.Tasks...)
		change(&bad)
		p, err := plan(bad)
		if err != nil {
			t.Fatal(err)
		}
		write(freeze, bad)
		write(grades, synthetic(p))
		if _, err := execute(args); err == nil {
			t.Error("accepted public", name)
		}
	}
	p, _ := plan(c)
	write(freeze, c)
	write(grades, synthetic(p))
	if _, err := execute(args); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct{ path, field string }{{freeze, "Model"}, {freeze, "Prompt"}, {grades, "Status"}} {
		data, err := os.ReadFile(tc.path)
		if err != nil {
			t.Fatal(err)
		}
		alias := fmt.Sprintf(`"%s":"ignored","%s":`, strings.ToLower(tc.field), tc.field)
		write(tc.path, json.RawMessage(strings.Replace(string(data), `"`+tc.field+`":`, alias, 1)))
		if _, err := execute(args); err == nil {
			t.Error("accepted alias", tc.field)
		}
		write(tc.path, json.RawMessage(data))
	}
	write(grades, blindRows(p))
	if _, err := execute(args); err == nil {
		t.Fatal("accepted blank template")
	}
}
