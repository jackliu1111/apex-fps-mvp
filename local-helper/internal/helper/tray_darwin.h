//go:build darwin && cgo && desktop_menu

#pragma once

#include <stdint.h>
#include <stdlib.h>

void apexMenuRun(uintptr_t handle, const char *tooltip);
void apexMenuStop(void);
void *apexMenuAdd(void *menu, const char *title, int tag);
int apexMenuAlert(const char *title, const char *message, const char *confirm);

extern void apexMenuPopulate(uintptr_t handle, void *menu);
extern void apexMenuAction(uintptr_t handle, int tag);
