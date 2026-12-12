// Command csv-preview displays synthetic data only. It never imports records.
package main

import (
	"encoding/csv"
	"errors"
	"fmt"
	"io"
	"strconv"
	"strings"
)

func main() {
	fmt.Print(preview("item,quantity\nPear,2\n\"Tea, green\",1\nPlum,4\n"))
}

func preview(input string) string {
	r := csv.NewReader(strings.NewReader(input))
	header, err := r.Read()
	if err != nil || len(header) != 2 || header[0] != "item" || header[1] != "quantity" {
		return "Expected header: item,quantity\n"
	}

	var out strings.Builder
	for row := 2; ; row++ {
		fields, err := r.Read()
		switch {
		case err == io.EOF:
			return out.String()
		case errors.Is(err, csv.ErrFieldCount):
			fmt.Fprintf(&out, "Row %d: expected two fields\n", row)
		case err != nil:
			fmt.Fprintf(&out, "Row %d: malformed CSV, stopped\n", row)
			return out.String()
		case strings.TrimSpace(fields[0]) == "":
			fmt.Fprintf(&out, "Row %d: missing item\n", row)
		default:
			quantity, err := strconv.Atoi(fields[1])
			if err != nil || quantity <= 0 {
				fmt.Fprintf(&out, "Row %d: expected positive quantity\n", row)
				continue
			}
			fmt.Fprintf(&out, "%s: %d\n", fields[0], quantity)
		}
	}
}
