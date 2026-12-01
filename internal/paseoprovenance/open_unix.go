//go:build unix

package paseoprovenance

import (
	"os"
	"syscall"
)

func openNonBlocking(root *os.Root, rel string) (*os.File, error) {
	return root.OpenFile(rel, os.O_RDONLY|syscall.O_NONBLOCK, 0)
}
