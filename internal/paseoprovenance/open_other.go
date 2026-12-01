//go:build !unix

package paseoprovenance

import "os"

func openNonBlocking(root *os.Root, rel string) (*os.File, error) {
	return root.Open(rel)
}
