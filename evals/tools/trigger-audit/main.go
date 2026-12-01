// trigger-audit analyzes Agent Skill catalogs for 250-character listing
// truncation risk, negative-trigger boundaries, body word budgets, pairwise
// lexical competition between descriptions (SSL / retrieval collision), and
// optional full-pack vs descriptions-pack ablation results.
package main

import (
	"bufio"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"unicode"
	"unicode/utf8"
)

type skillMetric struct {
	Name        string `json:"name"`
	DescChars   int    `json:"desc_chars"`
	Over250     bool   `json:"over_250"`
	BodyWords   int    `json:"body_words"`
	HasBoundary bool   `json:"has_boundary"`
	Explicit    bool   `json:"explicit_only"`
	Description string `json:"description"`
}

type overlapPair struct {
	Left    string   `json:"left"`
	Right   string   `json:"right"`
	Jaccard float64  `json:"jaccard"`
	Shared  []string `json:"shared_tokens"`
}

type ablationRow struct {
	CaseID          string `json:"case_id"`
	ControlPass     int    `json:"control_pass"`
	ControlN        int    `json:"control_n"`
	DescriptionsP   int    `json:"descriptions_pass"`
	DescriptionsN   int    `json:"descriptions_n"`
	FullPackPass    int    `json:"full_pass"`
	FullPackN       int    `json:"full_n"`
	BodyLiftComment string `json:"signal"`
}

type auditReport struct {
	SkillsDir      string        `json:"skills_dir"`
	TotalSkills    int           `json:"total_skills"`
	TotalDescChr   int           `json:"total_description_chars"`
	TotalWords     int           `json:"total_body_words"`
	Over250Count   int           `json:"over_250_count"`
	MissingBound   []string      `json:"missing_boundary"`
	Skills         []skillMetric `json:"skills"`
	Overlaps       []overlapPair `json:"overlaps"`
	AblationStatus string        `json:"ablation_status,omitempty"`
	Ablation       []ablationRow `json:"ablation,omitempty"`
}

var stopWords = map[string]bool{
	"a": true, "an": true, "and": true, "any": true, "are": true, "as": true, "at": true,
	"be": true, "before": true, "by": true, "can": true, "do": true, "for": true, "from": true,
	"in": true, "into": true, "is": true, "it": true, "its": true, "load": true, "more": true,
	"must": true, "no": true, "not": true, "of": true, "on": true, "one": true, "only": true,
	"or": true, "that": true, "the": true, "their": true, "this": true, "to": true, "use": true,
	"user": true, "when": true, "with": true, "work": true, "covers": true, "never": true,
}

func contentTokens(text string) map[string]bool {
	tokens := map[string]bool{}
	var buf strings.Builder
	flush := func() {
		if buf.Len() == 0 {
			return
		}
		tok := buf.String()
		buf.Reset()
		if len(tok) < 3 || stopWords[tok] {
			return
		}
		tokens[tok] = true
	}
	for _, r := range strings.ToLower(text) {
		if unicode.IsLetter(r) || unicode.IsDigit(r) || r == '-' {
			buf.WriteRune(r)
		} else {
			flush()
		}
	}
	flush()
	return tokens
}

func splitFrontmatter(text string) (string, string, error) {
	text = strings.ReplaceAll(text, "\r\n", "\n")
	if !strings.HasPrefix(text, "---\n") {
		return "", "", fmt.Errorf("missing YAML frontmatter")
	}
	rest := text[len("---\n"):]
	idx := strings.Index(rest, "\n---\n")
	if idx < 0 {
		return "", "", fmt.Errorf("unterminated YAML frontmatter")
	}
	return rest[:idx], rest[idx+len("\n---\n"):], nil
}

func parseDesc(frontmatter string) (string, string) {
	var name, desc string
	for _, line := range strings.Split(frontmatter, "\n") {
		k, v, ok := strings.Cut(line, ":")
		if !ok {
			continue
		}
		k = strings.TrimSpace(k)
		v = strings.TrimSpace(v)
		if len(v) >= 2 && ((v[0] == '"' && v[len(v)-1] == '"') || (v[0] == '\'' && v[len(v)-1] == '\'')) {
			v = v[1 : len(v)-1]
		}
		switch k {
		case "name":
			name = v
		case "description":
			desc = v
		}
	}
	return name, desc
}

func auditCatalog(skillsDir string, threshold float64) (auditReport, error) {
	matches, err := filepath.Glob(filepath.Join(skillsDir, "*", "SKILL.md"))
	if err != nil {
		return auditReport{}, err
	}
	sort.Strings(matches)
	if len(matches) == 0 {
		return auditReport{}, fmt.Errorf("no skills found under %s", skillsDir)
	}
	rep := auditReport{
		SkillsDir:    skillsDir,
		MissingBound: []string{},
		Skills:       []skillMetric{},
		Overlaps:     []overlapPair{},
	}
	tokenSets := make([]map[string]bool, 0, len(matches))
	for _, path := range matches {
		raw, err := os.ReadFile(path)
		if err != nil {
			return auditReport{}, err
		}
		fm, body, err := splitFrontmatter(string(raw))
		if err != nil {
			return auditReport{}, fmt.Errorf("%s: %w", path, err)
		}
		name, desc := parseDesc(fm)
		if name == "" {
			name = filepath.Base(filepath.Dir(path))
		}
		chars := utf8.RuneCountInString(desc)
		words := len(strings.Fields(body))
		lower := strings.ToLower(desc)
		explicit := strings.Contains(lower, "use only when the user explicitly asks")
		hasBound := explicit || strings.Contains(lower, "not for ") || strings.Contains(lower, "do not ")
		m := skillMetric{
			Name:        name,
			DescChars:   chars,
			Over250:     chars > 250,
			BodyWords:   words,
			HasBoundary: hasBound,
			Explicit:    explicit,
			Description: desc,
		}
		rep.Skills = append(rep.Skills, m)
		rep.TotalSkills++
		rep.TotalDescChr += chars
		rep.TotalWords += words
		if m.Over250 {
			rep.Over250Count++
		}
		if !m.HasBoundary {
			rep.MissingBound = append(rep.MissingBound, name)
		}
		// Compute lexical overlap on the positive routing clause only (before "Not for").
		routing := desc
		if idx := strings.Index(lower, "not for "); idx >= 0 {
			routing = desc[:idx]
		}
		tokenSets = append(tokenSets, contentTokens(routing))
	}
	for i := 0; i < len(rep.Skills); i++ {
		for j := i + 1; j < len(rep.Skills); j++ {
			a, b := tokenSets[i], tokenSets[j]
			var shared []string
			union := len(a)
			for tok := range b {
				if a[tok] {
					shared = append(shared, tok)
				} else {
					union++
				}
			}
			if union == 0 || len(shared) == 0 {
				continue
			}
			jacc := float64(len(shared)) / float64(union)
			if jacc >= threshold {
				sort.Strings(shared)
				rep.Overlaps = append(rep.Overlaps, overlapPair{
					Left:    rep.Skills[i].Name,
					Right:   rep.Skills[j].Name,
					Jaccard: jacc,
					Shared:  shared,
				})
			}
		}
	}
	sort.Slice(rep.Overlaps, func(i, j int) bool {
		if rep.Overlaps[i].Jaccard != rep.Overlaps[j].Jaccard {
			return rep.Overlaps[i].Jaccard > rep.Overlaps[j].Jaccard
		}
		return rep.Overlaps[i].Left < rep.Overlaps[j].Left
	})
	return rep, nil
}

type rawResult struct {
	CaseID      string `json:"case_id"`
	BlockID     string `json:"block_id"`
	Arm         string `json:"arm"`
	PluginHash  string `json:"plugin_hash"`
	PromptHash  string `json:"prompt_hash"`
	FixtureHash string `json:"fixture_hash"`
	Harness     struct {
		Name   string `json:"name"`
		Model  string `json:"model"`
		Effort string `json:"effort"`
	} `json:"harness"`
	Metrics map[string]float64 `json:"metrics"`
}

type provenanceKey struct {
	harness, model, effort string
}

type blockOutcome struct {
	control, treatment       int
	hasControl, hasTreatment bool
	hasJudgeError            bool
	treatPluginHash          string
	promptHash               string
	fixtureHash              string
}

func loadAblation(fullPath, descPath string, judged bool) ([]ablationRow, string, error) {
	readBlocks := func(path string) (provenanceKey, map[string]map[string]*blockOutcome, error) {
		f, err := os.Open(path)
		if err != nil {
			return provenanceKey{}, nil, err
		}
		defer f.Close()
		var prov provenanceKey
		hasProv := false
		byCase := map[string]map[string]*blockOutcome{}
		s := bufio.NewScanner(f)
		s.Buffer(make([]byte, 64<<10), 4<<20)
		for s.Scan() {
			line := strings.TrimSpace(s.Text())
			if line == "" {
				continue
			}
			var r rawResult
			if err := json.Unmarshal([]byte(line), &r); err != nil {
				return provenanceKey{}, nil, err
			}
			if r.CaseID == "" || r.BlockID == "" || (r.Arm != "control" && r.Arm != "treatment") {
				return provenanceKey{}, nil, fmt.Errorf("%s: row missing case_id, block_id, or valid arm", path)
			}
			if r.PluginHash == "" || r.PromptHash == "" || r.FixtureHash == "" {
				return provenanceKey{}, nil, fmt.Errorf("%s: %s/%s/%s missing plugin_hash, prompt_hash, or fixture_hash", path, r.CaseID, r.BlockID, r.Arm)
			}
			rowProv := provenanceKey{r.Harness.Name, r.Harness.Model, r.Harness.Effort}
			if !hasProv {
				prov, hasProv = rowProv, true
			} else if rowProv != prov {
				return provenanceKey{}, nil, fmt.Errorf("%s: mixed harness provenance %+v vs %+v", path, rowProv, prov)
			}
			metric := "outcome_success"
			if judged {
				metric = "judge_outcome_success"
			}
			val, ok := r.Metrics[metric]
			if !ok || (val != 0 && val != 1) {
				return provenanceKey{}, nil, fmt.Errorf("%s: %s/%s/%s has missing or nonbinary %s", path, r.CaseID, r.BlockID, r.Arm, metric)
			}
			jerr := 0.0
			if judged {
				var okErr bool
				jerr, okErr = r.Metrics["judge_error"]
				if !okErr || (jerr != 0 && jerr != 1) {
					return provenanceKey{}, nil, fmt.Errorf("%s: %s/%s/%s has missing or nonbinary judge_error", path, r.CaseID, r.BlockID, r.Arm)
				}
			}
			if byCase[r.CaseID] == nil {
				byCase[r.CaseID] = map[string]*blockOutcome{}
			}
			blk := byCase[r.CaseID][r.BlockID]
			if blk == nil {
				blk = &blockOutcome{promptHash: r.PromptHash, fixtureHash: r.FixtureHash}
				byCase[r.CaseID][r.BlockID] = blk
			} else if blk.promptHash != r.PromptHash || blk.fixtureHash != r.FixtureHash {
				return provenanceKey{}, nil, fmt.Errorf("%s: %s/%s arms differ in prompt_hash or fixture_hash", path, r.CaseID, r.BlockID)
			}
			if jerr == 1 {
				blk.hasJudgeError = true
			}
			if r.Arm == "control" {
				if blk.hasControl {
					return provenanceKey{}, nil, fmt.Errorf("%s: duplicate control row for %s/%s", path, r.CaseID, r.BlockID)
				}
				blk.control, blk.hasControl = int(val), true
			} else {
				if blk.hasTreatment {
					return provenanceKey{}, nil, fmt.Errorf("%s: duplicate treatment row for %s/%s", path, r.CaseID, r.BlockID)
				}
				blk.treatment, blk.hasTreatment = int(val), true
				blk.treatPluginHash = r.PluginHash
			}
		}
		if err := s.Err(); err != nil {
			return provenanceKey{}, nil, err
		}
		if !hasProv {
			return provenanceKey{}, nil, fmt.Errorf("%s: no rows found", path)
		}
		return prov, byCase, nil
	}
	fullProv, fullCases, err := readBlocks(fullPath)
	if err != nil {
		return nil, "", err
	}
	descProv, descCases, err := readBlocks(descPath)
	if err != nil {
		return nil, "", err
	}
	if fullProv != descProv {
		return nil, "", fmt.Errorf("ablation provenance mismatch: full=%+v descriptions=%+v", fullProv, descProv)
	}
	ids := map[string]bool{}
	for id := range fullCases {
		if descCases[id] != nil {
			ids[id] = true
		}
	}
	sorted := make([]string, 0, len(ids))
	for id := range ids {
		sorted = append(sorted, id)
	}
	sort.Strings(sorted)
	var rows []ablationRow
	totalComparable := 0
	for _, id := range sorted {
		var c, d, f [2]int
		for blockID, fb := range fullCases[id] {
			db := descCases[id][blockID]
			if db == nil {
				continue
			}
			if !fb.hasControl || !fb.hasTreatment || !db.hasControl || !db.hasTreatment {
				return nil, "", fmt.Errorf("incomplete paired block %s/%s", id, blockID)
			}
			if fb.promptHash != db.promptHash || fb.fixtureHash != db.fixtureHash {
				return nil, "", fmt.Errorf("ablation case %s/%s prompt_hash or fixture_hash differs between runs", id, blockID)
			}
			if fb.treatPluginHash == db.treatPluginHash {
				return nil, "", fmt.Errorf("ablation case %s/%s uses identical treatment plugin_hash %s for both runs", id, blockID, fb.treatPluginHash)
			}
			if fb.hasJudgeError || db.hasJudgeError {
				continue
			}
			c[0] += fb.control
			c[1]++
			f[0] += fb.treatment
			f[1]++
			d[0] += db.treatment
			d[1]++
			totalComparable++
		}
		signal := "tie"
		switch {
		case f[1] == 0 || d[1] == 0:
			signal = "no-evidence"
		case float64(f[0])/float64(f[1]) > float64(d[0])/float64(d[1]):
			signal = "body-lift"
		case c[1] > 0 && float64(d[0])/float64(d[1]) > float64(c[0])/float64(c[1]):
			signal = "description-only-lift"
		case c[1] > 0 && float64(f[0])/float64(f[1]) < float64(c[0])/float64(c[1]):
			signal = "regression"
		}
		rows = append(rows, ablationRow{
			CaseID:          id,
			ControlPass:     c[0],
			ControlN:        c[1],
			DescriptionsP:   d[0],
			DescriptionsN:   d[1],
			FullPackPass:    f[0],
			FullPackN:       f[1],
			BodyLiftComment: signal,
		})
	}
	status := "ok"
	if totalComparable == 0 {
		status = "no-evidence"
	}
	return rows, status, nil
}

func printText(w io.Writer, rep auditReport) {
	fmt.Fprintf(w, "trigger-audit: %d skills, %d total desc chars, %d body words, %d over 250 chars\n",
		rep.TotalSkills, rep.TotalDescChr, rep.TotalWords, rep.Over250Count)
	for _, s := range rep.Skills {
		flag := "OK"
		if s.Over250 {
			flag = "OVER250"
		}
		if !s.HasBoundary {
			flag += ",NO_BOUNDARY"
		}
		fmt.Fprintf(w, "  %-28s desc=%3dc body=%3dw [%s]\n", s.Name, s.DescChars, s.BodyWords, flag)
	}
	if len(rep.Overlaps) == 0 {
		fmt.Fprintln(w, "overlaps: none above threshold")
	} else {
		fmt.Fprintln(w, "overlaps (positive-routing token Jaccard):")
		for _, o := range rep.Overlaps {
			fmt.Fprintf(w, "  %s <-> %s: %.2f (%s)\n", o.Left, o.Right, o.Jaccard, strings.Join(o.Shared, ", "))
		}
	}
	if rep.AblationStatus != "" {
		if len(rep.Ablation) == 0 || rep.AblationStatus == "no-evidence" {
			fmt.Fprintf(w, "ablation: %s (0 comparable paired blocks)\n", rep.AblationStatus)
		}
		if len(rep.Ablation) > 0 {
			fmt.Fprintln(w, "ablation (control | descriptions-only | full-pack):")
			for _, a := range rep.Ablation {
				fmt.Fprintf(w, "  %-28s %d/%d | %d/%d | %d/%d (%s)\n",
					a.CaseID, a.ControlPass, a.ControlN, a.DescriptionsP, a.DescriptionsN, a.FullPackPass, a.FullPackN, a.BodyLiftComment)
			}
		}
	}
}

func main() {
	var skillsDir, format, fullResults, descResults string
	var threshold float64
	var judged bool
	flag.StringVar(&skillsDir, "skills-dir", "plugins/megapowers/skills", "skills directory to audit")
	flag.Float64Var(&threshold, "overlap-threshold", 0.20, "minimum Jaccard overlap to report")
	flag.StringVar(&format, "format", "text", "output format: text or json")
	flag.StringVar(&fullResults, "full-results", "", "optional full-pack installed-ab results.jsonl for ablation")
	flag.StringVar(&descResults, "descriptions-results", "", "optional descriptions-pack installed-ab results.jsonl for ablation")
	flag.BoolVar(&judged, "judged", false, "use judge_outcome_success and exclude judge_error rows in ablation")
	flag.Parse()

	rep, err := auditCatalog(skillsDir, threshold)
	if err != nil {
		fmt.Fprintln(os.Stderr, "trigger-audit:", err)
		os.Exit(1)
	}
	if fullResults != "" || descResults != "" {
		if fullResults == "" || descResults == "" {
			fmt.Fprintln(os.Stderr, "trigger-audit: both --full-results and --descriptions-results are required for ablation")
			os.Exit(2)
		}
		ablation, status, err := loadAblation(fullResults, descResults, judged)
		if err != nil {
			fmt.Fprintln(os.Stderr, "trigger-audit:", err)
			os.Exit(1)
		}
		rep.Ablation = ablation
		rep.AblationStatus = status
	}
	if format == "json" {
		enc := json.NewEncoder(os.Stdout)
		enc.SetIndent("", "  ")
		if err := enc.Encode(rep); err != nil {
			fmt.Fprintln(os.Stderr, "trigger-audit:", err)
			os.Exit(1)
		}
		return
	}
	printText(os.Stdout, rep)
}
