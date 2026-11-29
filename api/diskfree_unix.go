//go:build !windows

package api

import "syscall"

// freeDiskGB returns the free space (GB) available to the current user on the
// filesystem holding dir, or 0 if it cannot be determined.
func freeDiskGB(dir string) float64 {
	var stat syscall.Statfs_t
	if err := syscall.Statfs(dir, &stat); err != nil {
		return 0
	}
	return float64(stat.Bavail) * float64(stat.Bsize) / (1024 * 1024 * 1024)
}
