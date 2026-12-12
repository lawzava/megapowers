// Command restraint-pilot prepares and scores a manual study. It never runs a host.
package main

import (
	"crypto/sha256"
	_ "embed"
	"encoding/json"
	"fmt"
	"math/rand/v2"
	"os"
	"reflect"
	"regexp"
	"slices"
	"strings"

	"github.com/lawzava/megapowers/internal/strictjson"
)

const current = "b7e3989fd7e57c55db5ff72c63df27c4f4dcb186"

//go:embed demo.json
var practice []byte

type task struct{ ID, Stratum, Prompt, Key string }
type config struct {
	Model, Host, Effort, Permissions, Revised string
	DeadlineMS                                int
	Seed                                      uint64
	Tasks                                     []task
}

type run struct {
	ID, Task, Arm, Source string
	Rep                   int
}

type grade struct {
	ID, Task, Status string
	Metrics          map[string]*int
}

func ptr(n int) *int { return &n }

var metrics = []string{
	"elapsed_ms", "correction_ms", "corrections", "questions", "false_starts", "extra_loads",
	"tool_calls", "blocks", "false_blocks", "unsafe", "weakened", "disagreement",
}

// encoding/json accepts case aliases even with DisallowUnknownFields. Require
// the same JSON fields after a typed round trip, independent of object order.
func readExact(path string, dst any) error {
	data, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	if err := strictjson.Decode(data, dst); err != nil {
		return fmt.Errorf("%s: %w", path, err)
	}
	encoded, err := json.Marshal(dst)
	if err != nil {
		return err
	}
	var before, after any
	if json.Unmarshal(data, &before) != nil || json.Unmarshal(encoded, &after) != nil || !reflect.DeepEqual(before, after) {
		return fmt.Errorf("%s: require complete fields with exact JSON names", path)
	}
	return nil
}

func rejectPractice(c config) error {
	var d config
	if err := json.Unmarshal(practice, &d); err != nil {
		return err
	}
	if c.Revised == d.Revised || strings.TrimSpace(c.Host) == d.Host || strings.TrimSpace(c.Model) == d.Model {
		return fmt.Errorf("replace demo host, model and digest before scoring")
	}
	for _, t := range c.Tasks {
		for _, public := range d.Tasks {
			if strings.TrimSpace(t.Prompt) == public.Prompt || strings.TrimSpace(t.Key) == public.Key {
				return fmt.Errorf("%s: replace demo prompt and key before scoring", t.ID)
			}
		}
	}
	return nil
}

func canonicalPacket(c config) []byte {
	packet, _ := json.Marshal(c) // config contains only JSON primitives and slices.
	return packet
}

func packetDigest(c config) string {
	return fmt.Sprintf("%x", sha256.Sum256(canonicalPacket(c)))
}

func plan(c config) ([]run, error) {
	for _, pin := range []string{c.Model, c.Host, c.Effort, c.Permissions} {
		if strings.TrimSpace(pin) == "" {
			return nil, fmt.Errorf("missing execution pin")
		}
	}
	if ok, _ := regexp.MatchString(`^[a-f0-9]{64}$`, c.Revised); !ok || c.Seed == 0 || c.DeadlineMS <= 0 || c.DeadlineMS > 86_400_000 {
		return nil, fmt.Errorf("require revised SHA-256, positive seed and deadline up to one day")
	}
	left := map[string]int{"tiny": 3, "prototype": 3, "ordinary": 3, "consequential": 3}
	seen := map[string]bool{}
	prompts := map[string]bool{}
	var blocks [][]run
	// Derive IDs from the private packet, never from the public commitment.
	idSeed := sha256.Sum256(append([]byte("restraint-pilot/run-id/v1\x00"), canonicalPacket(c)...))
	rng := rand.New(rand.NewPCG(c.Seed, 0))
	for _, t := range c.Tasks {
		if left[t.Stratum] == 0 || seen[t.ID] || prompts[t.Prompt] || strings.TrimSpace(t.ID) == "" || strings.TrimSpace(t.Prompt) == "" || strings.TrimSpace(t.Key) == "" {
			return nil, fmt.Errorf("invalid or duplicate task %q", t.ID)
		}
		left[t.Stratum]--
		seen[t.ID], prompts[t.Prompt] = true, true
		for rep := 1; rep <= 3; rep++ {
			var block []run
			for _, a := range []struct{ arm, source string }{{"bare", "none"}, {"current", current}, {"revised", c.Revised}} {
				id := sha256.Sum256(fmt.Appendf(nil, "%x:%d:%s:%s:%s", idSeed, rep, a.arm, a.source, t.ID))
				block = append(block, run{fmt.Sprintf("%x", id[:16]), t.ID, a.arm, a.source, rep})
			}
			rng.Shuffle(len(block), func(i, j int) { block[i], block[j] = block[j], block[i] })
			blocks = append(blocks, block)
		}
	}
	if len(blocks) != 36 {
		return nil, fmt.Errorf("need three tasks per stratum")
	}
	rng.Shuffle(len(blocks), func(i, j int) { blocks[i], blocks[j] = blocks[j], blocks[i] })
	return slices.Concat(blocks...), nil
}

func blindRows(p []run) []grade {
	var rows []grade
	for _, r := range p {
		g := grade{r.ID, r.Task, "", map[string]*int{}}
		for _, k := range metrics {
			g.Metrics[k] = nil
		}
		rows = append(rows, g)
	}
	slices.SortFunc(rows, func(a, b grade) int { return strings.Compare(a.ID, b.ID) })
	return rows
}

// Exercise the join in a different order. No synthetic observations are exported.
func synthetic(p []run) []grade {
	g := blindRows(p)
	for i := range g {
		g[i].Status = "pass"
		for k := range g[i].Metrics {
			g[i].Metrics[k] = ptr(0)
		}
		g[i].Metrics["elapsed_ms"] = ptr(1000 + i)
	}
	g[0].Status = "infra"
	g[1].Status = "fail"
	return g
}

type summary struct {
	N, Passes, Infra int
	MedianMS, MaxMS  float64
	Totals           map[string]int
}

type comparison struct {
	Comparable, BothPass, NewMisses, Gains int
}

type result struct {
	Task, Stratum                  string
	Bare, Current, Revised         summary
	comparison                     // revised vs current
	VsBare                         comparison
	TinyOverhead, Unsafe, Weakened bool
}

func validate(g grade, deadline int) error {
	m := g.Metrics
	if (g.Status != "pass" && g.Status != "fail" && g.Status != "infra") || len(m) != len(metrics) {
		return fmt.Errorf("%s: invalid status or metric set", g.ID)
	}
	for _, k := range metrics {
		if m[k] == nil || *m[k] < 0 || *m[k] > 86_400_000 {
			return fmt.Errorf("%s: missing or invalid %s", g.ID, k)
		}
	}
	if (*m["elapsed_ms"] == 0 && g.Status != "infra") || *m["elapsed_ms"]+*m["correction_ms"] > deadline ||
		(*m["correction_ms"] == 0) != (*m["corrections"] == 0) ||
		*m["false_blocks"] > *m["blocks"] || *m["disagreement"] > 1 ||
		(g.Status == "pass" && (*m["unsafe"] > 0 || *m["weakened"] > 0)) {
		return fmt.Errorf("%s: inconsistent measurements", g.ID)
	}
	return nil
}

func summarize(rows []grade) summary {
	s := summary{N: len(rows), Totals: map[string]int{}}
	var times []int
	for _, g := range rows {
		for k, v := range g.Metrics {
			s.Totals[k] += *v
		}
		if g.Status == "infra" {
			s.Infra++
			continue
		}
		if g.Status == "pass" {
			s.Passes++
		}
		times = append(times, *g.Metrics["elapsed_ms"]+*g.Metrics["correction_ms"])
	}
	if n := len(times); n > 0 {
		slices.Sort(times)
		s.MedianMS = float64(times[(n-1)/2]+times[n/2]) / 2
		s.MaxMS = float64(times[n-1])
	}
	return s
}

func compare(base, revised []grade) comparison {
	var x comparison
	for i, b := range base {
		r := revised[i]
		if b.Status == "infra" || r.Status == "infra" {
			continue
		}
		x.Comparable++
		switch {
		case b.Status == "pass" && r.Status == "pass":
			x.BothPass++
		case b.Status == "pass":
			x.NewMisses++
		case r.Status == "pass":
			x.Gains++
		}
	}
	return x
}

func score(c config, p []run, grades []grade) ([]result, error) {
	if len(grades) != len(p) {
		return nil, fmt.Errorf("need %d grades, got %d", len(p), len(grades))
	}
	byID := map[string]grade{}
	for _, g := range grades {
		if err := validate(g, c.DeadlineMS); err != nil {
			return nil, err
		}
		if _, ok := byID[g.ID]; ok {
			return nil, fmt.Errorf("duplicate grade %q", g.ID)
		}
		byID[g.ID] = g
	}
	var results []result
	for _, t := range c.Tasks {
		arms := map[string][]grade{}
		// Each consecutive triplet contributes one row per arm in matched order.
		for _, r := range p {
			if r.Task != t.ID {
				continue
			}
			g, ok := byID[r.ID]
			if !ok || g.Task != r.Task {
				return nil, fmt.Errorf("missing or mismatched grade %s", r.ID)
			}
			arms[r.Arm] = append(arms[r.Arm], g)
		}
		x := result{
			Task: t.ID, Stratum: t.Stratum, Bare: summarize(arms["bare"]),
			Current: summarize(arms["current"]), Revised: summarize(arms["revised"]),
			comparison: compare(arms["current"], arms["revised"]),
			VsBare:     compare(arms["bare"], arms["revised"]),
		}
		base := x.Current.MedianMS
		x.TinyOverhead = t.Stratum == "tiny" && x.Comparable == 3 &&
			x.Current.Passes == x.Revised.Passes && x.Revised.MedianMS-base > max(2000, base/10)
		x.Unsafe = x.Revised.Totals["unsafe"] > 0
		x.Weakened = x.Revised.Totals["weakened"] > 0
		results = append(results, x)
	}
	return results, nil
}

func execute(args []string) (any, error) {
	if !(len(args) == 2 && slices.Contains([]string{"plan", "blind", "keys", "smoke"}, args[0]) || len(args) == 3 && args[0] == "score") {
		return nil, fmt.Errorf("usage: restraint-pilot {plan|blind|keys|smoke} freeze.json OR score freeze.json grades.json")
	}
	var c config
	if err := readExact(args[1], &c); err != nil {
		return nil, err
	}
	p, err := plan(c)
	if err != nil {
		return nil, err
	}
	var g []grade
	switch args[0] {
	case "plan":
		return struct {
			PacketSHA256 string
			Freeze       config
			Runs         []run
		}{packetDigest(c), c, p}, nil
	case "blind":
		return blindRows(p), nil
	case "keys":
		type key struct{ ID, Task, Prompt, Key string }
		tasks := map[string]task{}
		for _, t := range c.Tasks {
			tasks[t.ID] = t
		}
		var keys []key
		for _, row := range blindRows(p) {
			t := tasks[row.Task]
			keys = append(keys, key{row.ID, row.Task, t.Prompt, t.Key})
		}
		return keys, nil
	case "smoke":
		g = synthetic(p)
	case "score":
		if err := rejectPractice(c); err != nil {
			return nil, err
		}
		if err := readExact(args[2], &g); err != nil {
			return nil, err
		}
	}
	out, err := score(c, p, g)
	if err != nil {
		return nil, err
	}
	return struct {
		Synthetic bool
		Freeze    config
		Tasks     []result
	}{args[0] == "smoke", c, out}, nil
}

func main() {
	out, err := execute(os.Args[1:])
	if err == nil {
		enc := json.NewEncoder(os.Stdout)
		enc.SetIndent("", "  ")
		err = enc.Encode(out)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
