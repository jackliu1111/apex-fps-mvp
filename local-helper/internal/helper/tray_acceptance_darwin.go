//go:build darwin && cgo && desktop_menu && tray_acceptance

package helper

/*
#include <stdlib.h>
char *apexTestMenu(int parent, int action);
*/
import "C"

import "unsafe"

// cgo imports are unavailable from _test.go files.
func appKitMenu(parent, action int) string {
	reply := C.apexTestMenu(C.int(parent), C.int(action))
	if reply == nil {
		return ""
	}
	defer C.free(unsafe.Pointer(reply))
	return C.GoString(reply)
}
