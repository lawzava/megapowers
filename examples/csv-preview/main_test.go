package main

import "testing"

func TestPreview(t *testing.T) {
	for _, tt := range []struct {
		name, input, want string
	}{
		{"three rows", "item,quantity\nPear,2\n\"Tea, green\",1\nPlum,4\n", "Pear: 2\nTea, green: 1\nPlum: 4\n"},
		{"keep going", "item,quantity\nPear,2\nPlum\nLime,3\n", "Pear: 2\nRow 3: expected two fields\nLime: 3\n"},
		{"invalid values", "item,quantity\n,2\nPlum,0\nLime,many\n", "Row 2: missing item\nRow 3: expected positive quantity\nRow 4: expected positive quantity\n"},
		{"broken quoting", "item,quantity\n\"Pear,2\n", "Row 2: malformed CSV, stopped\n"},
		{"wrong header", "name,count\nPear,2\n", "Expected header: item,quantity\n"},
	} {
		t.Run(tt.name, func(t *testing.T) {
			if got := preview(tt.input); got != tt.want {
				t.Fatalf("preview = %q, want %q", got, tt.want)
			}
		})
	}
}
