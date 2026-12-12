# Preview three synthetic rows

From the repository root with Go 1.25 or newer:

```bash
go run ./examples/csv-preview
```

```text
Pear: 2
Tea, green: 1
Plum: 4
```

The quoted comma belongs to the item. The program uses only the standard
library and a built-in sample. It prints to stdout, reads no user files and
never saves or imports data. No plugin or account required.

```bash
go test -count=1 ./examples/csv-preview
```

`TestPreview` checks the header, quoted comma, wrong field count, empty
item, bad quantities and broken quoting. Record numbers count the header
as 1, not physical lines. A short record shouldn't hide later valid items.
Unclosed quotes can swallow the next record, so the preview stops.

**Reproduce the regression** in a disposable copy: in `main.go`, change the
`csv.ErrFieldCount` branch to return immediately after printing its warning
(`return out.String()`). Run the test again. `keep_going` should fail because
`Lime: 3` disappeared. Remove only that early return and rerun the test.
The [field guide](../../docs/field-guide.md) explains why this check matters.
